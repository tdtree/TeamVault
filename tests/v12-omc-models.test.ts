import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { decryptSecret, loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import {
  DEFAULT_NODE_THINKING_LEVELS,
  loadModelConfigV2,
  publicModelConfigV2,
  resolveNodeBinding,
  type RuntimeModelConfigV2,
} from '../src/ai/model-config.js'
import { createLlmClient, LlmFallbackError } from '../src/ai/llm-client.js'
import {
  maskUrlSecrets,
  resolveEffectiveProxy,
  validateProxyUrl,
} from '../src/ai/proxy-fetch.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const worlds: Array<{ server: ServerType.Server; db: Db }> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
      else {
        try {
          unlinkSync(full)
        } catch {
          /* ignore */
        }
      }
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

function responseText(text: string, status = 200): any {
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  }
}

function responseJson(payload: any, status = 200): any {
  return responseText(JSON.stringify(payload), status)
}

function viteConfig(
  chat: RuntimeModelConfigV2['chat'],
  extra: Partial<RuntimeModelConfigV2> = {},
): RuntimeModelConfigV2 {
  return {
    version: 2,
    chat,
    vision: [],
    embed: [],
    rerank: { enabled: false, topN: 6, providers: [] },
    ...extra,
  }
}

function provider(id: string, model: string, fallbackModels?: string[]) {
  return {
    id,
    name: id,
    endpointUrl: `http://${id}.local/v1/chat/completions`,
    apiKeyEnc: '',
    apiKey: `sk-${id}-secret`,
    model,
    enabled: true,
    fallbackModels,
  }
}

function settleFailure(cfg: RuntimeModelConfigV2, fetchImpl: typeof fetch, extraOpts: any = {}) {
  return createLlmClient(
    {
      baseUrl: '',
      apiKey: '',
      chatModel: '',
      visionModel: '',
      embedModel: '',
      modelConfigV2: cfg,
    },
    { fetchImpl, modelConfigV2: cfg, ...extraOpts },
  )
}

async function createWorld() {
  const dataDir = makeTempDir('tv-v12-omc')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const w: any = { db, dataDir, secretKey, now: 1_760_000_000_000, mockFetch: null }
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
    nowMs: () => w.now,
    fetchImpl: ((input: any, init?: any) => w.mockFetch(input, init)) as typeof fetch,
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  w.server = server
  w.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  worlds.push({ server, db })
  return w
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any } = {},
): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: any
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await fetch(`${base}${path}`, { method, headers, body })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, headers: res.headers, text, json }
}

async function login(base: string): Promise<string> {
  const res = await api(base, 'POST', '/api/auth/login', {
    body: { username: 'admin', password: 'admin123' },
  })
  expect(res.status).toBe(200)
  const headerAny = res.headers as any
  const list: string[] =
    typeof headerAny.getSetCookie === 'function'
      ? headerAny.getSetCookie()
      : [res.headers.get('set-cookie') ?? '']
  const raw = list.find((c) => c.includes('tv_session=')) ?? ''
  expect(raw).not.toBe('')
  return raw.split(';')[0]
}

afterAll(async () => {
  for (const w of worlds) {
    try {
      await new Promise<void>((resolve) => w.server.close(() => resolve()))
    } catch {
      /* ignore */
    }
    try {
      w.db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

describe('v1.2 OMC · fallback rules', () => {
  it('404 and 400 model not found fall through to same-channel fallbackModels', async () => {
    for (const [status, body] of [
      [404, 'not found'],
      [400, 'model not found'],
    ] as Array<[number, string]>) {
      const calls: string[] = []
      const cfg = viteConfig([provider('p1', 'm1', ['m1-fb'])])
      const fetchImpl = (async (_input: any, init: any = {}) => {
        const parsed = JSON.parse(String(init.body ?? '{}'))
        calls.push(parsed.model)
        if (parsed.model === 'm1') return responseText(body, status)
        return responseJson({ choices: [{ message: { content: 'same-channel-ok' } }] })
      }) as unknown as typeof fetch
      const client = settleFailure(cfg, fetchImpl)
      const out = await client.chat([{ role: 'user', content: 'hi' }])
      expect(out).toBe('same-channel-ok')
      expect(calls).toEqual(['m1', 'm1-fb'])
    }
  })

  it('401 skips remaining fallbackModels in same channel and jumps to next backup channel', async () => {
    const calls: string[] = []
    const cfg = viteConfig([
      provider('a', 'a1', ['a-fb1', 'a-fb2']),
      provider('b', 'b1', ['b-fb1']),
    ])
    const fetchImpl = (async (_input: any, init: any = {}) => {
      const parsed = JSON.parse(String(init.body ?? '{}'))
      calls.push(parsed.model)
      if (String(init.headers?.Authorization ?? '').includes('sk-a-secret')) {
        return responseText('invalid api key', 401)
      }
      return responseJson({ choices: [{ message: { content: 'backup-ok' } }] })
    }) as unknown as typeof fetch
    const client = settleFailure(cfg, fetchImpl)
    const out = await client.chat([{ role: 'user', content: 'hi' }])
    expect(out).toBe('backup-ok')
    expect(calls).toEqual(['a1', 'b1'])
  })

  it('401 on last channel rethrows LlmFallbackError with single attempt', async () => {
    const calls: string[] = []
    const cfg = viteConfig([provider('a', 'a1', ['a-fb1'])])
    const fetchImpl = (async (_input: any, init: any = {}) => {
      calls.push(JSON.parse(String(init.body ?? '{}')).model)
      return responseText('invalid_api_key', 401)
    }) as unknown as typeof fetch
    const client = settleFailure(cfg, fetchImpl)
    let caught: unknown
    try {
      await client.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmFallbackError)
    expect((caught as LlmFallbackError).attempts.length).toBe(1)
    expect(calls).toEqual(['a1'])
  })

  it('totalTimeoutMs halts retries cleanly with LlmFallbackError', async () => {
    let fakeNow = 1000
    const calls: string[] = []
    const cfg = viteConfig([provider('a', 'a1', ['a-fb1']), provider('b', 'b1')])
    const fetchImpl = (async (_input: any, init: any = {}) => {
      calls.push(JSON.parse(String(init.body ?? '{}')).model)
      fakeNow += 100
      return responseText('boom', 500)
    }) as unknown as typeof fetch
    const client = settleFailure(cfg, fetchImpl, {
      totalTimeoutMs: 50,
      now: () => fakeNow,
    })
    let caught: unknown
    try {
      await client.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmFallbackError)
    const err = caught as LlmFallbackError
    expect(calls).toEqual(['a1'])
    expect(err.attempts.length).toBe(1)
    expect(err.message).toContain('总超时预算')
    expect(JSON.stringify(err.attempts)).not.toContain('sk-a-secret')
  })
})

describe('v1.2 OMC · proxy helpers & node bindings', () => {
  it('maskUrlSecrets masks key=, api_key=, token= and proxy passwords', () => {
    const masked = maskUrlSecrets(
      'http://user:supersecret@proxy.local:8080/path?key=abc123&api_key=def456&token=ghi789',
    )
    expect(masked).toContain('***')
    expect(masked).not.toContain('supersecret')
    expect(masked).not.toContain('abc123')
    expect(masked).not.toContain('def456')
    expect(masked).not.toContain('ghi789')
    expect(validateProxyUrl('')).toBe('')
    expect(validateProxyUrl('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(() => validateProxyUrl('ftp://127.0.0.1:21')).toThrow()
  })

  it('resolveEffectiveProxy routes generativelanguage through geminiBypass.proxyUrl when enabled', () => {
    const geminiUrl =
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent'
    expect(
      resolveEffectiveProxy(geminiUrl, 'http://provider-proxy.local:8080', {
        enabled: true,
        proxyUrl: 'http://127.0.0.1:17897',
      }),
    ).toBe('http://127.0.0.1:17897')
    expect(
      resolveEffectiveProxy(geminiUrl, 'http://provider-proxy.local:8080', {
        enabled: false,
        proxyUrl: 'http://127.0.0.1:17897',
      }),
    ).toBe('http://provider-proxy.local:8080')
    expect(
      resolveEffectiveProxy(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/l/publishers/google/models/m:generateContent',
        'http://provider-proxy.local:8080',
        { enabled: true, proxyUrl: 'http://127.0.0.1:17897' },
      ),
    ).toBe('http://127.0.0.1:17897')
    expect(
      resolveEffectiveProxy('https://api.openai.com/v1/chat/completions', 'http://p.local:8080', {
        enabled: true,
        proxyUrl: 'http://127.0.0.1:17897',
      }),
    ).toBe('http://p.local:8080')
  })

  it('round-trips nodeBindings, geminiBypass and masked proxyUrl with AES-256-GCM key preservation', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const secret = 'sk-omc-roundtrip-7788'
    const proxyPassword = 'proxy-pass-4455'
    const putBody = {
      modelConfig: {
        version: 2,
        chat: [
          {
            id: 'chat-1',
            name: '对话主通道',
            endpointUrl: 'http://chat.local/v1/chat/completions',
            apiKey: secret,
            model: 'chat-model',
            enabled: true,
            proxyUrl: `http://user:${proxyPassword}@proxy.local:8080`,
          },
        ],
        vision: [],
        embed: [],
        rerank: { enabled: false, topN: 6, providers: [] },
        nodeBindings: {
          strict_qa: {
            nodeKey: 'strict_qa',
            providerId: 'chat-1',
            modelId: 'chat-model',
            thinkingLevel: 'low',
            useVisionWhenImagesPresent: true,
          },
          memory_compile: {
            nodeKey: 'memory_compile',
            providerId: 'chat-1',
            thinkingLevel: DEFAULT_NODE_THINKING_LEVELS.memory_compile,
            useVisionWhenImagesPresent: false,
          },
        },
        geminiBypass: { enabled: true, proxyUrl: 'http://127.0.0.1:17897' },
      },
    }
    const put1 = await api(w.base, 'PUT', '/api/settings', { cookie, body: putBody })
    expect(put1.status).toBe(200)
    expect(put1.text).not.toContain(secret)
    expect(put1.text).not.toContain(proxyPassword)
    const mc1 = put1.json?.data?.modelConfig
    expect(mc1?.nodeBindings?.strict_qa?.providerId).toBe('chat-1')
    expect(mc1?.nodeBindings?.memory_compile?.thinkingLevel).toBe('high')
    expect(mc1?.geminiBypass?.enabled).toBe(true)
    expect(mc1?.chat?.[0]?.proxyUrl).toBe(`http://user:***@proxy.local:8080`)

    const row1 = w.db
      .prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`)
      .get() as any
    expect(row1.model_config_v2_json).not.toContain(secret)
    const parsed1 = JSON.parse(row1.model_config_v2_json)
    const storedEnc = parsed1.chat[0].apiKeyEnc
    expect(decryptSecret(storedEnc, w.secretKey)).toBe(secret)
    expect(parsed1.chat[0].proxyUrl).toBe(`http://user:${proxyPassword}@proxy.local:8080`)

    // 再次提交脱敏 proxyUrl + 脱敏 apiKey：原密文与原始代理密码均保留
    const put2 = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          ...putBody.modelConfig,
          chat: [
            {
              ...putBody.modelConfig.chat[0],
              apiKey: mc1?.chat?.[0]?.apiKey,
              proxyUrl: mc1?.chat?.[0]?.proxyUrl,
            },
          ],
        },
      },
    })
    expect(put2.status).toBe(200)
    const row2 = w.db
      .prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`)
      .get() as any
    const parsed2 = JSON.parse(row2.model_config_v2_json)
    expect(parsed2.chat[0].apiKeyEnc).toBe(storedEnc)
    expect(decryptSecret(parsed2.chat[0].apiKeyEnc, w.secretKey)).toBe(secret)
    expect(parsed2.chat[0].proxyUrl).toBe(`http://user:${proxyPassword}@proxy.local:8080`)

    const getRes = await api(w.base, 'GET', '/api/settings', { cookie })
    expect(getRes.status).toBe(200)
    expect(getRes.text).not.toContain(secret)
    expect(getRes.text).not.toContain(proxyPassword)
    const mcGet = getRes.json?.data?.modelConfig
    expect(mcGet?.nodeBindings?.strict_qa?.modelId).toBe('chat-model')
    expect(mcGet?.nodeBindings?.strict_qa?.useVisionWhenImagesPresent).toBe(true)
    expect(mcGet?.geminiBypass).toEqual({ enabled: true, proxyUrl: 'http://127.0.0.1:17897' })
    expect(mcGet?.chat?.[0]?.proxyUrl).toBe(`http://user:***@proxy.local:8080`)

    const loaded = loadModelConfigV2(w.db, w.secretKey)
    expect(loaded.chat[0].apiKey).toBe(secret)
    expect(loaded.chat[0].proxyUrl).toBe(`http://user:${proxyPassword}@proxy.local:8080`)
    const resolved = resolveNodeBinding(loaded, 'strict_qa')
    expect(resolved.binding.providerId).toBe('chat-1')
    expect(resolved.binding.modelId).toBe('chat-model')
    expect(resolved.provider?.id).toBe('chat-1')
    const fallback = resolveNodeBinding(loaded, 'batch_ingest')
    expect(fallback.binding.thinkingLevel).toBe('minimal')
    expect(fallback.provider?.id).toBe('chat-1')
    const pub = publicModelConfigV2(loaded) as any
    expect(pub.chat[0].proxyUrl).toBe('http://user:***@proxy.local:8080')
    expect(JSON.stringify(pub)).not.toContain(proxyPassword)
  })
})
