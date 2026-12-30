import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { decryptSecret, encryptSecret, loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import {
  loadModelConfigV2,
  maskApiKey,
  publicModelConfigV2,
  saveModelConfigV2,
  sanitizeModelConfigV2ForSave,
  suggestFullEndpointUrl,
  type RuntimeModelConfigV2,
} from '../src/ai/model-config.js'
import { createLlmClient, LlmFallbackError } from '../src/ai/llm-client.js'
import { handleChatSend } from '../src/ai/chat-router.js'
import { settingsModelsJs } from '../src/ui/views/settings-models.js'
import vm from 'node:vm'
import { callRerankProviders } from '../src/kb/rerank.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const worlds: World[] = []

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

interface World {
  db: Db
  dataDir: string
  secretKey: Buffer
  server: ServerType.Server
  base: string
  mockFetch: typeof fetch
  now: number
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-model-v2')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const offline = (async () => {
    throw new Error('测试环境禁止访问真实外网')
  }) as unknown as typeof fetch
  const w: World = {
    db,
    dataDir,
    secretKey,
    server: null as any,
    base: '',
    mockFetch: offline,
    now: 1_760_000_000_000,
  }
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
    nowMs: () => w.now,
    fetchImpl: ((input: any, init?: any) => w.mockFetch(input, init)) as typeof fetch,
  })
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error): void => reject(err)
    server.once('error', onErr)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })
  w.server = server
  w.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  worlds.push(w)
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

function responseJson(payload: any, status = 200): any {
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  }
}

function responseText(text: string, status = 200): any {
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => text,
  }
}

describe('Model Config V2 · legacy migration & exact URL', () => {
  it('migrates legacy flat columns to full endpoint URL while preserving encrypted keys verbatim', async () => {
    const w = await createWorld()
    const chatKey = 'sk-legacy-chat-1234'
    const embedKey = 'sk-legacy-embed-5678'
    const chatEnc = encryptSecret(chatKey, w.secretKey)
    const embedEnc = encryptSecret(embedKey, w.secretKey)
    w.db
      .prepare(
        `UPDATE app_settings SET
           chat_base_url = ?, chat_api_key_enc = ?, chat_model = ?,
           vision_same_as_chat = 1, vision_model = ?,
           embed_same_as_chat = 0, embed_base_url = ?, embed_api_key_enc = ?, embed_model = ?,
           rerank_enabled = 0, rerank_same_as_embed = 0,
           rerank_base_url = ?, rerank_api_key_enc = ?, rerank_model = ?,
           model_config_v2_json = ''
         WHERE id = 1`,
      )
      .run(
        'http://legacy.local/v1',
        chatEnc,
        'legacy-chat',
        'legacy-vision',
        'http://legacy-embed.local/v1',
        embedEnc,
        'legacy-embed',
        'http://legacy-rerank.local/v1',
        chatEnc,
        'legacy-rerank',
      )

    const cfg = loadModelConfigV2(w.db, w.secretKey)
    expect(cfg.version).toBe(2)
    expect(cfg.chat[0].endpointUrl).toBe('http://legacy.local/v1/chat/completions')
    expect(cfg.chat[0].apiKey).toBe(chatKey)
    expect(cfg.chat[0].apiKeyEnc).toBe(chatEnc)
    expect(cfg.embed[0].endpointUrl).toBe('http://legacy-embed.local/v1/embeddings')
    expect(cfg.embed[0].apiKey).toBe(embedKey)
    expect(cfg.embed[0].apiKeyEnc).toBe(embedEnc)
    expect(cfg.rerank.providers[0].endpointUrl).toBe('http://legacy-rerank.local/v1/rerank')
    expect(cfg.rerank.providers[0].apiKeyEnc).toBe(chatEnc)
  })

  it('uses exact provider.endpointUrl (no suffix append) and falls back across models/providers', async () => {
    const calls: Array<{ url: string; model: string; auth: string }> = []
    const v2: RuntimeModelConfigV2 = {
      version: 2,
      chat: [
        {
          id: 'p1',
          name: '主通道',
          endpointUrl: 'http://v2-primary.local/custom/chat-entry',
          apiKeyEnc: '',
          apiKey: 'sk-primary-1111',
          model: 'm-1',
          enabled: true,
          fallbackModels: ['m-1-fallback'],
          timeoutMs: 2000,
        },
        {
          id: 'p2',
          name: '备用通道',
          endpointUrl: 'http://v2-backup.local/gateway/complete?x=1',
          apiKeyEnc: '',
          apiKey: 'sk-backup-2222',
          model: 'm-2',
          enabled: true,
          fallbackModels: ['m-2-fallback'],
          timeoutMs: 30,
        },
      ],
      vision: [],
      embed: [],
      rerank: { enabled: false, topN: 6, providers: [] },
    }
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      const body = JSON.parse(String(init?.body ?? '{}'))
      const auth = String(init?.headers?.Authorization ?? '')
      calls.push({ url, model: String(body.model ?? ''), auth })
      if (url.includes('v2-primary.local')) {
        if (body.model === 'm-1') return responseText('upstream 500', 500)
        return responseText('rate limited', 429)
      }
      if (body.model === 'm-2') {
        return await new Promise((_resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined
          if (signal) {
            signal.addEventListener('abort', () => reject(new Error('aborted')))
          }
        })
      }
      return responseJson({ choices: [{ message: { content: 'v2-ok' } }] })
    }) as unknown as typeof fetch

    const client = createLlmClient(
      {
        baseUrl: '',
        apiKey: '',
        chatModel: '',
        visionModel: '',
        embedModel: '',
        modelConfigV2: v2,
      },
      { fetchImpl, modelConfigV2: v2 },
    )
    const text = await client.chat([{ role: 'user', content: 'hi' }])
    expect(text).toBe('v2-ok')
    expect(calls.map((c) => c.url)).toEqual([
      'http://v2-primary.local/custom/chat-entry',
      'http://v2-primary.local/custom/chat-entry',
      'http://v2-backup.local/gateway/complete?x=1',
      'http://v2-backup.local/gateway/complete?x=1',
    ])
    expect(calls.map((c) => c.model)).toEqual(['m-1', 'm-1-fallback', 'm-2', 'm-2-fallback'])
    expect(calls[0].auth).toBe('Bearer sk-primary-1111')
    expect(calls[3].auth).toBe('Bearer sk-backup-2222')
  })

  it('throws LlmFallbackError with attempt details when every provider/model fails', async () => {
    const secretKey = 'sk-should-not-leak-9999'
    const v2: RuntimeModelConfigV2 = {
      version: 2,
      chat: [
        {
          id: 'p1',
          name: '通道A',
          endpointUrl: 'http://fail-a.local/exact/chat',
          apiKeyEnc: '',
          apiKey: secretKey,
          model: 'a-1',
          enabled: true,
          fallbackModels: ['a-2'],
        },
        {
          id: 'p2',
          name: '通道B',
          endpointUrl: 'http://fail-b.local/exact/chat',
          apiKeyEnc: '',
          apiKey: 'sk-b-2222',
          model: 'b-1',
          enabled: true,
        },
      ],
      vision: [],
      embed: [],
      rerank: { enabled: false, topN: 6, providers: [] },
    }
    const fetchImpl = (async () =>
      responseText(`invalid key ${secretKey}`, 500)) as unknown as typeof fetch
    const client = createLlmClient(
      {
        baseUrl: '',
        apiKey: '',
        chatModel: '',
        visionModel: '',
        embedModel: '',
        modelConfigV2: v2,
      },
      { fetchImpl, modelConfigV2: v2 },
    )
    let caught: unknown
    try {
      await client.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmFallbackError)
    const err = caught as LlmFallbackError
    expect(err.attempts.length).toBe(3)
    expect(err.attempts.map((a) => a.endpointUrl)).toEqual([
      'http://fail-a.local/exact/chat',
      'http://fail-a.local/exact/chat',
      'http://fail-b.local/exact/chat',
    ])
    expect(err.attempts.every((a) => a.httpStatus === 500)).toBe(true)
    expect(err.attempts[0].name).toBe('通道A')
    expect(err.attempts[0].errorDetail).toContain('HTTP 500')
    expect(JSON.stringify(err.attempts)).not.toContain(secretKey)
  })

  it('embed uses exact endpoint, honors dimensions/asymmetric, and falls back to next provider', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const v2: RuntimeModelConfigV2 = {
      version: 2,
      chat: [],
      vision: [],
      embed: [
        {
          id: 'e1',
          name: '向量A',
          endpointUrl: 'http://embed-a.local/custom/embed-entry',
          apiKeyEnc: '',
          apiKey: 'sk-embed-a',
          model: 'embed-a',
          enabled: true,
          dimensions: 256,
          asymmetric: true,
        },
        {
          id: 'e2',
          name: '向量B',
          endpointUrl: 'http://embed-b.local/exact/embedding',
          apiKeyEnc: '',
          apiKey: 'sk-embed-b',
          model: 'embed-b',
          enabled: true,
        },
      ],
      rerank: { enabled: false, topN: 6, providers: [] },
    }
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ url, body })
      if (url.includes('embed-a')) return responseText('boom', 503)
      return responseJson({ data: [{ index: 0, embedding: [1, 2, 3] }] })
    }) as unknown as typeof fetch
    const client = createLlmClient(
      {
        baseUrl: '',
        apiKey: '',
        chatModel: '',
        visionModel: '',
        embedModel: '',
        modelConfigV2: v2,
      },
      { fetchImpl, modelConfigV2: v2 },
    )
    const vectors = await client.embed(['hello'], { inputType: 'query' })
    expect(vectors).toEqual([[1, 2, 3]])
    expect(calls.map((c) => c.url)).toEqual([
      'http://embed-a.local/custom/embed-entry',
      'http://embed-b.local/exact/embedding',
    ])
    expect(calls[0].body).toMatchObject({ model: 'embed-a', dimensions: 256, input_type: 'query' })
  })

  it('callRerankProviders requests exact endpointUrl and falls back across providers/models', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ url, body })
      if (url.includes('rerank-a')) return responseText('fail', 500)
      return responseJson({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] })
    }) as unknown as typeof fetch
    const result = await callRerankProviders(
      [
        {
          id: 'r1',
          endpointUrl: 'http://rerank-a.local/custom/rerank-entry',
          apiKey: 'sk-r1',
          model: 'rr-1',
          fallbackModels: ['rr-1b'],
          enabled: true,
        },
        {
          id: 'r2',
          endpointUrl: 'http://rerank-b.local/v1/rerank',
          apiKey: 'sk-r2',
          model: 'rr-2',
          enabled: true,
        },
      ],
      { query: 'q', documents: ['d0', 'd1'], topN: 2, fetchImpl },
    )
    expect(result).toEqual([
      { index: 1, score: 0.9 },
      { index: 0, score: 0.2 },
    ])
    expect(calls.map((c) => c.url)).toEqual([
      'http://rerank-a.local/custom/rerank-entry',
      'http://rerank-a.local/custom/rerank-entry',
      'http://rerank-b.local/v1/rerank',
    ])
    expect(calls[2].body).toMatchObject({ model: 'rr-2', query: 'q' })
  })
})

describe('Model Config V2 · settings API behavior', () => {
  it('PUT /api/settings with modelConfig encrypts keys, masks on GET, and preserves key when masked/empty', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const secret = 'sk-preserve-WXYZ'
    const put1 = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'chat-1',
              name: '主对话',
              endpointUrl: 'http://v2-chat.local/v1/chat/completions',
              apiKey: secret,
              model: 'chat-model',
              enabled: true,
              fallbackModels: ['chat-model-fb'],
            },
          ],
          vision: [],
          embed: [
            {
              id: 'embed-1',
              name: '向量',
              endpointUrl: 'http://v2-embed.local/v1/embeddings',
              apiKey: 'sk-embed-ABCD',
              model: 'embed-model',
              enabled: true,
              dimensions: 1024,
            },
          ],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(put1.status).toBe(200)
    expect(put1.text).not.toContain(secret)
    const mc = put1.json?.data?.modelConfig
    expect(mc?.version).toBe(2)
    expect(mc?.chat?.[0]?.endpointUrl).toBe('http://v2-chat.local/v1/chat/completions')
    expect(mc?.chat?.[0]?.apiKey).toBe(maskApiKey(secret))
    expect(mc?.chat?.[0]?.hasKey).toBe(true)
    expect(mc?.chat?.[0]?.apiKeyEnc).toBeUndefined()
    expect(mc?.embed?.[0]?.dimensions).toBe(1024)
    expect(mc?.chat?.[0]?.fallbackModels).toEqual(['chat-model-fb'])

    // 原始 JSON 仅含密文
    const row1 = w.db
      .prepare(`SELECT model_config_v2_json, chat_api_key_enc, base_url FROM app_settings WHERE id = 1`)
      .get() as any
    expect(row1.model_config_v2_json).not.toContain(secret)
    const parsed1 = JSON.parse(row1.model_config_v2_json)
    const storedEnc = parsed1.chat[0].apiKeyEnc
    expect(decryptSecret(storedEnc, w.secretKey)).toBe(secret)
    // 旧版扁平列同步
    expect(row1.chat_api_key_enc).toBe(storedEnc)
    expect(row1.base_url).toBe('http://v2-chat.local/v1/chat/completions')

    // 再次提交掩码占位符：保留原密文（不改写密钥）
    const masked = mc.chat[0].apiKey
    const put2 = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'chat-1',
              name: '主对话',
              endpointUrl: 'http://v2-chat.local/v1/chat/completions',
              apiKey: masked,
              model: 'chat-model',
              enabled: true,
              fallbackModels: ['chat-model-fb'],
            },
          ],
          vision: [],
          embed: [
            {
              id: 'embed-1',
              name: '向量',
              endpointUrl: 'http://v2-embed.local/v1/embeddings',
              apiKey: '',
              model: 'embed-model',
              enabled: true,
              dimensions: 1024,
            },
          ],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(put2.status).toBe(200)
    expect(put2.json?.data?.modelConfig?.chat?.[0]?.apiKey).toBe(maskApiKey(secret))
    expect(put2.json?.data?.modelConfig?.chat?.[0]?.hasKey).toBe(true)
    expect(put2.json?.data?.modelConfig?.embed?.[0]?.hasKey).toBe(true)
    const row2 = w.db
      .prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`)
      .get() as any
    const parsed2 = JSON.parse(row2.model_config_v2_json)
    expect(parsed2.chat[0].apiKeyEnc).toBe(storedEnc)
    expect(decryptSecret(parsed2.embed[0].apiKeyEnc, w.secretKey)).toBe('sk-embed-ABCD')

    // GET 返回脱敏 modelConfig，不泄漏明文或密文
    const getRes = await api(w.base, 'GET', '/api/settings', { cookie })
    expect(getRes.status).toBe(200)
    expect(getRes.text).not.toContain(secret)
    expect(getRes.text).not.toContain('sk-embed-ABCD')
    expect(getRes.json?.data?.modelConfig?.chat?.[0]?.apiKey).toBe(maskApiKey(secret))
  })

  it('PUT /api/settings rejects invalid modelConfig URLs and dimensions', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const badUrl = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            { id: 'c1', endpointUrl: 'ftp://bad.local', apiKey: 'sk-x', model: 'm', enabled: true },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(badUrl.status).toBe(400)
    const badDim = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [],
          vision: [],
          embed: [
            {
              id: 'e1',
              endpointUrl: 'http://e.local/embeddings',
              apiKey: 'sk-x',
              model: 'm',
              enabled: true,
              dimensions: 4,
            },
          ],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(badDim.status).toBe(400)
  })

  it('POST /api/settings/list-models resolves saved key by providerId and discovers models', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const secret = 'sk-list-ABCD'
    const putRes = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'provider-chat',
              name: '对话',
              endpointUrl: 'http://list.local/v1/chat/completions',
              apiKey: secret,
              model: 'chat-model',
              enabled: true,
            },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(putRes.status).toBe(200)

    const calls: Array<{ url: string; method: string; auth: string }> = []
    w.mockFetch = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      calls.push({
        url,
        method: String(init?.method ?? 'GET'),
        auth: String(init?.headers?.Authorization ?? ''),
      })
      return responseJson({ data: [{ id: 'chat-model' }, { id: 'chat-model-mini' }] })
    }) as unknown as typeof fetch

    const listRes = await api(w.base, 'POST', '/api/settings/list-models', {
      cookie,
      body: {
        providerId: 'provider-chat',
        endpointUrl: 'http://list.local/v1/chat/completions',
        apiKey: 'sk-***ABCD',
      },
    })
    expect(listRes.status).toBe(200)
    expect(listRes.json?.data?.ok).toBe(true)
    expect(listRes.json?.data?.models).toEqual(['chat-model', 'chat-model-mini'])
    expect(calls.length).toBe(1)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe('http://list.local/v1/models')
    expect(calls[0].auth).toBe(`Bearer ${secret}`)

    // providerId 省略 endpointUrl 时也可从已保存配置补全
    const listRes2 = await api(w.base, 'POST', '/api/settings/list-models', {
      cookie,
      body: { providerId: 'provider-chat' },
    })
    expect(listRes2.status).toBe(200)
    expect(listRes2.json?.data?.models).toEqual(['chat-model', 'chat-model-mini'])
  })

  it('POST /api/settings/test-ai targets a single V2 provider with exact URL and saved key', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const secret = 'sk-single-7777'
    await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [],
          vision: [],
          embed: [
            {
              id: 'embed-single',
              name: '单通道向量',
              endpointUrl: 'http://single.local/custom/embeddings-endpoint',
              apiKey: secret,
              model: 'embed-v2',
              enabled: true,
              dimensions: 128,
            },
          ],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    const calls: Array<{ url: string; body: any; auth: string }> = []
    w.mockFetch = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: String(init?.headers?.Authorization ?? ''),
      })
      return responseJson({ data: [{ index: 0, embedding: new Array(64).fill(0.1) }] })
    }) as unknown as typeof fetch

    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie,
      body: {
        kind: 'embed',
        providerId: 'embed-single',
        provider: {
          endpointUrl: 'http://single.local/custom/embeddings-endpoint',
          model: 'embed-v2',
          apiKey: maskApiKey(secret),
        },
      },
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    expect(data.ok).toBe(true)
    expect(data.name).toBe('单通道向量')
    expect(data.endpointUrl).toBe('http://single.local/custom/embeddings-endpoint')
    expect(data.httpStatus).toBe(200)
    expect(data.keySource).toBe('stored')
    expect(data.dim).toBe(64)
    expect(typeof data.latencyMs).toBe('number')
    expect(calls[0].url).toBe('http://single.local/custom/embeddings-endpoint')
    expect(calls[0].auth).toBe(`Bearer ${secret}`)
    expect(calls[0].body).toMatchObject({ model: 'embed-v2', dimensions: 128 })
  })
})

describe('Model Config V2 · sanitize helpers', () => {
  it('dedupes fallbackModels excluding primary, validates topN and preserves encrypted key in save/load', async () => {
    const w = await createWorld()
    const key = w.secretKey
    const clean = sanitizeModelConfigV2ForSave(
      {
        version: 2,
        chat: [
          {
            id: 'c1',
            endpointUrl: 'http://c.local/chat',
            apiKey: 'sk-roundtrip-4321',
            model: 'primary',
            enabled: true,
            fallbackModels: ['primary', 'fb1', 'fb1', 'fb2'],
          },
        ],
        vision: [],
        embed: [],
        rerank: { enabled: true, topN: 8, providers: [] },
      },
      null,
      key,
    )
    expect(clean.chat[0].fallbackModels).toEqual(['fb1', 'fb2'])
    expect(clean.chat[0].apiKeyEnc).toBeTruthy()
    expect(clean.chat[0].apiKeyEnc).not.toContain('sk-roundtrip-4321')
    expect(clean.rerank).toEqual({ enabled: true, topN: 8, providers: [] })
    saveModelConfigV2(w.db, clean)

    const loaded = loadModelConfigV2(w.db, key)
    expect(loaded.chat[0].apiKey).toBe('sk-roundtrip-4321')
    expect(loaded.chat[0].endpointUrl).toBe('http://c.local/chat')
    expect(loaded.rerank.enabled).toBe(true)
    expect(loaded.rerank.topN).toBe(8)

    const pub = publicModelConfigV2(loaded)
    expect((pub as any).chat[0].apiKey).toBe(maskApiKey('sk-roundtrip-4321'))
    expect((pub as any).chat[0].hasKey).toBe(true)
    expect((pub as any).chat[0].apiKeyEnc).toBeUndefined()
    expect(JSON.stringify(pub)).not.toContain('sk-roundtrip-4321')
  })
})

describe('Model Config V2 · base URL 404 诊断、空密钥与解密失败排查', () => {
  it('suggestFullEndpointUrl 仅对裸域名与已知前缀建议完整路径，不改动自定义路径或已完整 URL', () => {
    expect(suggestFullEndpointUrl('chat', 'http://192.0.2.10:8788/v1')).toBe(
      'http://192.0.2.10:8788/v1/chat/completions',
    )
    expect(suggestFullEndpointUrl('chat', 'http://192.0.2.10:8788/v1/')).toBe(
      'http://192.0.2.10:8788/v1/chat/completions',
    )
    expect(suggestFullEndpointUrl('chat', 'http://192.0.2.10:8788')).toBe(
      'http://192.0.2.10:8788/v1/chat/completions',
    )
    expect(suggestFullEndpointUrl('embed', 'https://api.example.com/compatible-mode/v1')).toBe(
      'https://api.example.com/compatible-mode/v1/embeddings',
    )
    expect(suggestFullEndpointUrl('rerank', 'https://api.example.com/v1')).toBe(
      'https://api.example.com/v1/rerank',
    )
    expect(suggestFullEndpointUrl('chat', 'http://192.0.2.10:8788/v1/chat/completions')).toBeNull()
    expect(suggestFullEndpointUrl('chat', 'http://custom.local/custom/chat-entry')).toBeNull()
    expect(suggestFullEndpointUrl('chat', 'http://custom.local/v1?x=1')).toBeNull()
    expect(suggestFullEndpointUrl('chat', 'ftp://custom.local/v1')).toBeNull()
  })

  it('V2 test-ai 填 /v1 返回 404 时仍原样请求（URL 零猜测），并返回 suggestedEndpointUrl 与 hint', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const calls: string[] = []
    w.mockFetch = (async (input: any) => {
      calls.push(typeof input === 'string' ? input : String(input?.url ?? input))
      return responseText('{"error":{"message":"not found","type":"invalid_request_error","code":404}}', 404)
    }) as unknown as typeof fetch

    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie,
      body: {
        kind: 'chat',
        providerId: 'chat-base-404',
        provider: {
          endpointUrl: 'http://mock-base.local:8788/v1',
          model: 'deepseek-test',
          apiKey: 'sk-test-404',
        },
      },
    })
    expect(res.status).toBe(200)
    expect(calls).toEqual(['http://mock-base.local:8788/v1'])
    const data = res.json?.data ?? {}
    expect(data.ok).toBe(false)
    expect(data.httpStatus).toBe(404)
    expect(data.suggestedEndpointUrl).toBe('http://mock-base.local:8788/v1/chat/completions')
    expect(String(data.hint ?? '')).toContain('http://mock-base.local:8788/v1/chat/completions')
  })

  it('空 API Key 不重复重试同通道 fallbackModels，直接跳到备用通道；全空时 isConfigured() 为 false', async () => {
    const cfgNoKey: RuntimeModelConfigV2 = {
      version: 2,
      chat: [
        {
          id: 'p1',
          name: '空密钥通道',
          endpointUrl: 'http://no-key.local/v1/chat/completions',
          apiKeyEnc: '',
          apiKey: '',
          model: 'm1',
          fallbackModels: ['m2', 'm3', 'm4', 'm5', 'm6'],
          enabled: true,
        },
      ],
      vision: [],
      embed: [],
      rerank: { enabled: false, topN: 6, providers: [] },
    }
    const clientNoKey = createLlmClient(
      { baseUrl: '', apiKey: '', chatModel: '', visionModel: '', embedModel: '', modelConfigV2: cfgNoKey },
      { fetchImpl: (async () => { throw new Error('should not fetch') }) as any, modelConfigV2: cfgNoKey },
    )
    expect(clientNoKey.isConfigured()).toBe(false)
    let caught: unknown
    try {
      await clientNoKey.chat([{ role: 'user', content: 'hi' }])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmFallbackError)
    expect((caught as LlmFallbackError).attempts).toHaveLength(1)
    expect((caught as LlmFallbackError).message).toContain('未配置 API Key')

    // 若备用通道有密钥，立即跳过通道 1 剩余模型并命中通道 2
    const cfgWithBackup: RuntimeModelConfigV2 = {
      ...cfgNoKey,
      chat: [
        ...cfgNoKey.chat,
        {
          id: 'p2',
          name: '有密钥备用',
          endpointUrl: 'http://backup.local/v1/chat/completions',
          apiKeyEnc: '',
          apiKey: 'sk-backup-ok',
          model: 'b1',
          enabled: true,
        },
      ],
    }
    const called: string[] = []
    const clientBackup = createLlmClient(
      { baseUrl: '', apiKey: '', chatModel: '', visionModel: '', embedModel: '', modelConfigV2: cfgWithBackup },
      {
        fetchImpl: (async (url: any) => {
          called.push(String(url))
          return responseJson({ choices: [{ message: { content: 'fallback-ok' } }] })
        }) as any,
        modelConfigV2: cfgWithBackup,
      },
    )
    expect(clientBackup.isConfigured()).toBe(true)
    expect(await clientBackup.chat([{ role: 'user', content: 'hi' }])).toBe('fallback-ok')
    expect(called).toEqual(['http://backup.local/v1/chat/completions'])
  })

  it('密文存在但解密失败时：publicModelConfigV2 标记 keyDecryptFailed，运行时与 test-ai 均提示解密失败', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const otherKey = Buffer.alloc(32, 7)
    const foreignEnc = encryptSecret('sk-other-secret-9999', otherKey)
    w.db
      .prepare(`UPDATE app_settings SET model_config_v2_json = ? WHERE id = 1`)
      .run(
        JSON.stringify({
          version: 2,
          chat: [
            {
              id: 'chat-dec-fail',
              name: '解密异常通道',
              endpointUrl: 'http://dec.local/v1/chat/completions',
              apiKeyEnc: foreignEnc,
              model: 'm-dec',
              enabled: true,
            },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        }),
      )
    const loaded = loadModelConfigV2(w.db, w.secretKey)
    expect(loaded.chat[0].apiKey).toBe('')
    const pub = publicModelConfigV2(loaded) as any
    expect(pub.chat[0].keyDecryptFailed).toBe(true)

    const client = createLlmClient(
      { baseUrl: '', apiKey: '', chatModel: '', visionModel: '', embedModel: '', modelConfigV2: loaded },
      { fetchImpl: (async () => { throw new Error('should not fetch') }) as any, modelConfigV2: loaded },
    )
    expect(client.isConfigured()).toBe(false)
    await expect(client.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/解密失败/)

    const probeRes = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie,
      body: { kind: 'chat', providerId: 'chat-dec-fail' },
    })
    expect(probeRes.status).toBe(200)
    expect(probeRes.json?.data?.ok).toBe(false)
    expect(String(probeRes.json?.data?.errorDetail ?? '')).toContain('解密失败')
  })

  it('PUT /api/settings 变更通道域名/端口且未重填密钥时，安全清空原密钥并返回 warnings', async () => {
    const w = await createWorld()
    const cookie = await login(w.base)
    const put1 = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'c-origin',
              name: '主对话',
              endpointUrl: 'http://old-host.local:8000/v1/chat/completions',
              apiKey: 'sk-old-origin-key',
              model: 'm1',
              enabled: true,
            },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(put1.status).toBe(200)
    const put2 = await api(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'c-origin',
              name: '主对话',
              endpointUrl: 'http://new-host.local:8788/v1/chat/completions',
              apiKey: '',
              model: 'm1',
              enabled: true,
            },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(put2.status).toBe(200)
    expect(put2.json?.data?.modelConfig?.chat?.[0]?.hasKey).toBe(false)
    expect(Array.isArray(put2.json?.data?.warnings)).toBe(true)
    expect(String(put2.json?.data?.warnings?.[0] ?? '')).toContain('已清空原保存密钥')
  })

  it('设置页 UI 示例路径与 404 诊断卡片支持正确示例与一键补全', () => {
    const sandbox: any = {
      esc: (s: any) =>
        String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;'),
      URL,
      TV: { api: async () => ({}), toast: () => {}, confirmDialog: async () => false },
      stState: { settings: {} },
      $: () => null,
      $$: () => [],
    }
    vm.createContext(sandbox)
    vm.runInContext(settingsModelsJs, sandbox)
    expect(sandbox.stMpExample('embed')).toBe('api.example.com/v1/embeddings')
    expect(sandbox.stMpExample('rerank')).toBe('api.example.com/v1/rerank')
    expect(sandbox.stMpSuggestUrl('chat', 'http://192.0.2.10:8788/v1')).toBe(
      'http://192.0.2.10:8788/v1/chat/completions',
    )
    const card = sandbox.stDiagCardHtml('chat', {
      ok: false,
      httpStatus: 404,
      targetUrl: 'http://192.0.2.10:8788/v1',
      keySource: 'stored',
      errorDetail: '{"error":{"message":"not found"}}',
    })
    expect(card).toContain('排障建议')
    expect(card).toContain('http://192.0.2.10:8788/v1/chat/completions')
    expect(card).toContain('data-mp-apply-url=')
    expect(card).toContain('填入建议地址')
  })

  it('chat-router 未配置模型提示按管理员/普通用户区分（含通用办公与工作助手有/无依据分支）', async () => {
    const w = await createWorld()
    const offlineLlm = {
      isConfigured: () => false,
      chat: async () => { throw new Error('offline') },
      chatStream: async () => { throw new Error('offline') },
      vision: async () => { throw new Error('offline') },
      embed: async () => { throw new Error('offline') },
    }
    const adminUser: any = {
      id: 1, username: 'admin', is_admin: 1,
      can_view_finance: 1, can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1, active: 1,
    }
    const memberInfo = w.db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, created_at)
         VALUES ('member', '普通成员', ?, 0, 0, 0, 0, 0, 1, ?)`,
      )
      .run(hashPassword('member123'), w.now)
    const memberUser: any = {
      id: Number(memberInfo.lastInsertRowid), username: 'member', is_admin: 0,
      can_view_finance: 0, can_view_all_quotes: 0, can_edit_ledger: 0, can_manage_kb: 0, active: 1,
    }
    // 1) 通用办公模式
    const adminOffice = await handleChatSend({
      db: w.db, user: adminUser, message: '帮我写一封邮件', chatMode: 'general_office',
      llm: offlineLlm, nowMs: () => w.now,
    })
    const memberOffice = await handleChatSend({
      db: w.db, user: memberUser, message: '帮我写一封邮件', chatMode: 'general_office',
      llm: offlineLlm, nowMs: () => w.now,
    })
    expect(adminOffice.reply).toContain('请先在设置页填写模型接口地址与 API Key')
    expect(memberOffice.reply).toContain('请联系管理员配置模型后重试')
    expect(memberOffice.reply).not.toContain('设置页')

    // 2) 工作助手无依据分支
    const adminAgent = await handleChatSend({
      db: w.db, user: adminUser, message: '帮我起草一份放假通知', chatMode: 'strict_kb',
      llm: offlineLlm, nowMs: () => w.now,
    })
    const memberAgent = await handleChatSend({
      db: w.db, user: memberUser, message: '帮我起草一份放假通知', chatMode: 'strict_kb',
      llm: offlineLlm, nowMs: () => w.now,
    })
    expect(adminAgent.reply).toContain('请在设置中配置模型后重试')
    expect(memberAgent.reply).toContain('请联系管理员配置模型后重试')
    expect(memberAgent.reply).not.toContain('设置中')

    // 3) 工作助手带台账依据分支
    w.db.prepare(
      `INSERT INTO expirations (target_name, category, expire_date, remind_days, owner_name, status, created_by, created_at)
       VALUES ('一级建筑师注册证', '人员证书', '2025-11-01', 60, '张三', 'active', 'admin', ?)`,
    ).run(w.now)
    const adminAgentCited = await handleChatSend({
      db: w.db, user: adminUser, message: '帮我安排近期证书续期跟进计划', chatMode: 'strict_kb',
      today: '2025-10-15', llm: offlineLlm, nowMs: () => w.now,
    })
    const memberAgentCited = await handleChatSend({
      db: w.db, user: memberUser, message: '帮我安排近期证书续期跟进计划', chatMode: 'strict_kb',
      today: '2025-10-15', llm: offlineLlm, nowMs: () => w.now,
    })
    expect(adminAgentCited.citations.length).toBeGreaterThan(0)
    expect(adminAgentCited.reply).toContain('请在设置中配置模型后可自动生成')
    expect(memberAgentCited.citations.length).toBeGreaterThan(0)
    expect(memberAgentCited.reply).toContain('请联系管理员配置模型后可自动生成')
    expect(memberAgentCited.reply).not.toContain('设置中')
  })
})
