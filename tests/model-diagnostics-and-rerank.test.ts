import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { decryptSecret, isEncryptedSecret, loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import {
  buildModelUrl,
  normalizeBaseUrl,
  parseJsonLoose,
} from '../src/ai/llm-client.js'
import { executeTool, handleChatSend } from '../src/ai/chat-router.js'
import { clearHybridVectorCache, hybridSearch, hybridSearchAsync } from '../src/kb/hybrid-search.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'
import { segmentText } from '../src/kb/tokenizer.js'
import {
  ensureInitialAdmin,
  getManualPublicSpace,
  openDatabase,
  type Db,
} from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

// ==================== 测试基建：临时目录（仅显式逐项清理） ====================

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
  dbPath: string
  dataDir: string
  secretKey: Buffer
  server: ServerType.Server
  base: string
  mockFetch: typeof fetch
  now: number
}

async function createWorld(opts: { llm?: any } = {}): Promise<World> {
  const dataDir = makeTempDir('tv-model-diag')
  const dbPath = join(dataDir, 'teamvault.sqlite')
  const db = openDatabase(dbPath)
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
    dbPath,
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
    llm: opts.llm,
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

interface ApiResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any; headers?: Record<string, string> } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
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

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await api(base, 'POST', '/api/auth/login', { body: { username, password } })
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

async function createMember(
  w: World,
  adminCookie: string,
  username: string,
): Promise<{ id: number; cookie: string }> {
  const password = 'member123'
  const res = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username,
      password,
      display_name: `成员-${username}`,
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 1,
      can_manage_kb: 1,
      space_ids: [],
    },
  })
  expect(res.status).toBe(200)
  return { id: Number(res.json?.data?.id), cookie: await login(w.base, username, password) }
}

interface CapturedCall {
  url: string
  headers: Record<string, string>
  body: any
}

function recordFetch(
  handler: (call: CapturedCall) => any,
): { calls: CapturedCall[]; fetchImpl: typeof fetch } {
  const calls: CapturedCall[] = []
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input)
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers)) headers[k] = String(v)
    }
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    let body: any = null
    try {
      body = rawBody ? JSON.parse(rawBody) : null
    } catch {
      body = null
    }
    const call: CapturedCall = { url, headers, body }
    calls.push(call)
    return await handler(call)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function jsonResponse(payload: any, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }
}

function textResponse(text: string, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  }
}

function parseSse(text: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim()
    if (!trimmed) continue
    let event = 'message'
    const dataLines: string[] = []
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    const raw = dataLines.join('\n')
    let data: any = null
    try {
      data = JSON.parse(raw)
    } catch {
      data = raw
    }
    out.push({ event, data })
  }
  return out
}

const CHAT_KEY = 'sk-chat-real-1111'
const VISION_KEY = 'sk-vision-real-2222'
const EMBED_KEY = 'sk-embed-real-3333'
const RERANK_KEY = 'sk-rerank-real-4444'
const ALL_KEYS = [CHAT_KEY, VISION_KEY, EMBED_KEY, RERANK_KEY]

const DECOUPLED_WITH_RERANK = {
  chat_base_url: 'http://diag-chat.local/v1',
  chat_api_key: CHAT_KEY,
  chat_model: 'chat-diag',
  vision_same_as_chat: false,
  vision_base_url: 'http://diag-vision.local/v1',
  vision_api_key: VISION_KEY,
  vision_model: 'vision-diag',
  embed_same_as_chat: false,
  embed_base_url: 'http://diag-embed.local/v1',
  embed_api_key: EMBED_KEY,
  embed_model: 'embed-diag',
  rerank_enabled: true,
  rerank_same_as_embed: false,
  rerank_base_url: 'http://diag-rerank.local/v1',
  rerank_api_key: RERANK_KEY,
  rerank_model: 'rerank-diag',
  rerank_top_n: 3,
}

// ==================== ① 脱敏密钥保护 ====================

describe('model-diagnostics · 脱敏密钥不覆盖真密钥、不当真密钥发送', () => {
  it('PUT/GET 保存四组真实密钥并仅返回掩码；掩码与空串回填不覆盖数据库密文', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')

    const putRes = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_WITH_RERANK,
    })
    expect(putRes.status).toBe(200)
    for (const key of ALL_KEYS) expect(putRes.text).not.toContain(key)

    const assertDbSecretsIntact = (): void => {
      const row = w.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
      expect(isEncryptedSecret(row.chat_api_key_enc)).toBe(true)
      expect(isEncryptedSecret(row.vision_api_key_enc)).toBe(true)
      expect(isEncryptedSecret(row.embed_api_key_enc)).toBe(true)
      expect(isEncryptedSecret(row.rerank_api_key_enc)).toBe(true)
      expect(decryptSecret(row.chat_api_key_enc, w.secretKey)).toBe(CHAT_KEY)
      expect(decryptSecret(row.vision_api_key_enc, w.secretKey)).toBe(VISION_KEY)
      expect(decryptSecret(row.embed_api_key_enc, w.secretKey)).toBe(EMBED_KEY)
      expect(decryptSecret(row.rerank_api_key_enc, w.secretKey)).toBe(RERANK_KEY)
      expect(decryptSecret(row.api_key_enc, w.secretKey)).toBe(CHAT_KEY)
    }
    assertDbSecretsIntact()

    const getRes = await api(w.base, 'GET', '/api/settings', { cookie: adminCookie })
    expect(getRes.status).toBe(200)
    for (const key of ALL_KEYS) expect(getRes.text).not.toContain(key)
    const g = getRes.json?.data ?? {}
    for (const field of [
      'chat_api_key_masked',
      'vision_api_key_masked',
      'embed_api_key_masked',
      'rerank_api_key_masked',
      'api_key_masked',
    ]) {
      expect(String(g[field]), field).toContain('****')
      for (const key of ALL_KEYS) expect(String(g[field])).not.toContain(key)
    }
    for (const encField of [
      'chat_api_key_enc',
      'vision_api_key_enc',
      'embed_api_key_enc',
      'rerank_api_key_enc',
      'api_key_enc',
    ]) {
      expect(g[encField]).toBeUndefined()
    }

    // 掩码占位符回填（含 GET 拿到的掩码、'sk-****xxxx'、'***'）不得覆盖真实密钥
    const maskedPut = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_api_key: g.chat_api_key_masked,
        vision_api_key: 'sk-****xxxx',
        embed_api_key: '***',
        rerank_api_key: g.rerank_api_key_masked,
        api_key: g.api_key_masked,
      },
    })
    expect(maskedPut.status).toBe(200)
    assertDbSecretsIntact()

    // 空字符串回填同样视为「不修改」
    const emptyPut = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_api_key: '',
        vision_api_key: '',
        embed_api_key: '',
        rerank_api_key: '',
        api_key: '',
      },
    })
    expect(emptyPut.status).toBe(200)
    assertDbSecretsIntact()
  })

  it('test-ai 携带掩码占位符时仍用保存的真实密钥发送，keySource 不为 request，响应不泄漏掩码或明文', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_WITH_RERANK,
    })
    expect(saved.status).toBe(200)
    const g =
      (await api(w.base, 'GET', '/api/settings', { cookie: adminCookie })).json?.data ?? {}

    const rec = recordFetch((call) => {
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(6).fill(0.5) }] })
      }
      return jsonResponse({ id: 'mock-ok' })
    })
    w.mockFetch = rec.fetchImpl

    const body = {
      targets: ['chat', 'vision', 'embed', 'rerank'],
      chat_api_key: g.chat_api_key_masked,
      vision_api_key: g.vision_api_key_masked,
      embed_api_key: g.embed_api_key_masked,
      rerank_api_key: g.rerank_api_key_masked,
    }
    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body,
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    for (const target of ['chat', 'vision', 'embed', 'rerank']) {
      expect(data[target]?.ok, target).toBe(true)
      expect(typeof data[target]?.keySource, `${target}.keySource`).toBe('string')
      expect(data[target].keySource, `${target}.keySource`).not.toBe('request')
      expect(['stored', 'shared_chat', 'shared_embed']).toContain(data[target].keySource)
      expect(String(data[target]?.errorDetail ?? '')).not.toContain('****')
    }

    expect(rec.calls.length).toBe(4)
    const expected: Array<[string, string]> = [
      ['chat-diag', CHAT_KEY],
      ['vision-diag', VISION_KEY],
      ['embed-diag', EMBED_KEY],
      ['rerank-diag', RERANK_KEY],
    ]
    for (const [model, realKey] of expected) {
      const call = rec.calls.find((c) => c.body?.model === model)
      expect(call, `缺少模型请求：${model}`).toBeTruthy()
      expect(call!.headers.Authorization).toBe(`Bearer ${realKey}`)
      expect(call!.headers.Authorization).not.toContain('*')
    }

    // 响应任何字段都不含掩码占位符或真实密钥
    for (const key of ALL_KEYS) expect(res.text).not.toContain(key)
    for (const masked of Object.values(body)) {
      if (typeof masked === 'string') expect(res.text).not.toContain(masked)
    }
    expect(res.text).not.toContain('Bearer')
  })
})

// ==================== ② URL 归一化与最简请求体 ====================

describe('model-diagnostics · URL 归一化与最简请求体', () => {
  it('normalizeBaseUrl 与 buildModelUrl 不重复拼接后缀', () => {
    expect(normalizeBaseUrl('https://h/v1/')).toBe('https://h/v1')
    expect(normalizeBaseUrl('https://h/v1///')).toBe('https://h/v1')
    expect(buildModelUrl('https://h/v1/', 'chat')).toBe('https://h/v1/chat/completions')
    expect(buildModelUrl('https://h/v1/', 'vision')).toBe('https://h/v1/chat/completions')
    expect(buildModelUrl('https://h/v1/', 'embed')).toBe('https://h/v1/embeddings')
    expect(buildModelUrl('https://h/v1/', 'rerank')).toBe('https://h/v1/rerank')

    expect(buildModelUrl('https://h/v1/embeddings', 'embed')).toBe('https://h/v1/embeddings')
    expect(buildModelUrl('https://h/v1/embeddings/', 'embed')).toBe('https://h/v1/embeddings')
    expect(buildModelUrl('https://h/v1/chat/completions/', 'chat')).toBe(
      'https://h/v1/chat/completions',
    )
    expect(buildModelUrl('https://h/v1/chat/completions', 'vision')).toBe(
      'https://h/v1/chat/completions',
    )
    expect(buildModelUrl('https://h/v1/rerank', 'rerank')).toBe('https://h/v1/rerank')
    expect(buildModelUrl('https://h/v1/rerank/', 'rerank')).toBe('https://h/v1/rerank')
    expect(buildModelUrl('', 'chat')).toBe('')
  })

  it('已带后缀的配置地址在 test-ai 中保持唯一后缀；embed/chat/rerank 请求体最简且字段正确', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const chatBase = 'http://mock-a.local/v1/chat/completions/'
    const embedBase = 'http://mock-c.local/v1/embeddings'
    const rerankBase = 'http://mock-r.local/v1/rerank'
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: chatBase,
        chat_api_key: 'sk-chat-url-1111',
        chat_model: 'chat-url-model',
        vision_same_as_chat: true,
        embed_same_as_chat: false,
        embed_base_url: embedBase,
        embed_api_key: 'sk-embed-url-2222',
        embed_model: 'embed-url-model',
        rerank_enabled: true,
        rerank_same_as_embed: false,
        rerank_base_url: rerankBase,
        rerank_api_key: 'sk-rerank-url-3333',
        rerank_model: 'rerank-url-model',
        rerank_top_n: 4,
      },
    })
    expect(save.status).toBe(200)
    const savedData = save.json?.data ?? {}
    expect(savedData.chat_base_url).toBe('http://mock-a.local/v1/chat/completions')
    expect(savedData.embed_base_url).toBe(embedBase)
    expect(savedData.rerank_base_url).toBe(rerankBase)

    const rec = recordFetch((call) => {
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(5).fill(0.25) }] })
      }
      return jsonResponse({ id: 'mock-ok' })
    })
    w.mockFetch = rec.fetchImpl

    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: { targets: ['chat', 'embed', 'rerank'] },
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    expect(data.chat.ok).toBe(true)
    expect(data.embed.ok).toBe(true)
    expect(data.rerank.ok).toBe(true)

    expect(rec.calls.length).toBe(3)
    const chatCall = rec.calls.find((c) => c.body?.model === 'chat-url-model')!
    const embedCall = rec.calls.find((c) => c.body?.model === 'embed-url-model')!
    const rerankCall = rec.calls.find((c) => c.body?.model === 'rerank-url-model')!
    expect(chatCall).toBeTruthy()
    expect(embedCall).toBeTruthy()
    expect(rerankCall).toBeTruthy()

    expect(chatCall.url).toBe('http://mock-a.local/v1/chat/completions')
    expect(embedCall.url).toBe('http://mock-c.local/v1/embeddings')
    expect(rerankCall.url).toBe('http://mock-r.local/v1/rerank')
    expect(chatCall.url).not.toContain('completions/chat')
    expect(embedCall.url).not.toContain('/embeddings/embeddings')
    expect(rerankCall.url).not.toContain('/rerank/rerank')

    // chat 请求体：max_tokens === 16
    expect(chatCall.body.max_tokens).toBe(16)
    expect(chatCall.body.stream).toBe(false)
    expect(Array.isArray(chatCall.body.messages)).toBe(true)

    // embed 请求体严格只有 model + input 字符串，无 dimensions / encoding_format
    expect(embedCall.body).toEqual({ model: 'embed-url-model', input: '测试连通' })
    expect(Object.keys(embedCall.body).sort()).toEqual(['input', 'model'])
    expect(typeof embedCall.body.input).toBe('string')
    expect(embedCall.body.dimensions).toBeUndefined()
    expect(embedCall.body.encoding_format).toBeUndefined()

    // rerank 请求体包含 model / query / documents / top_n
    expect(rerankCall.body.model).toBe('rerank-url-model')
    expect(typeof rerankCall.body.query).toBe('string')
    expect(Array.isArray(rerankCall.body.documents)).toBe(true)
    expect(rerankCall.body.documents.length).toBeGreaterThan(0)
    expect(rerankCall.body.top_n).toBe(4)
    expect(Object.keys(rerankCall.body).sort()).toEqual(['documents', 'model', 'query', 'top_n'])

    // 成功路径诊断字段齐备
    for (const target of ['chat', 'embed', 'rerank']) {
      const r = data[target]
      expect(typeof r.latencyMs, `${target}.latencyMs`).toBe('number')
      expect(typeof r.targetUrl, `${target}.targetUrl`).toBe('string')
      expect(r.httpStatus, `${target}.httpStatus`).toBe(200)
      expect(typeof r.keySource, `${target}.keySource`).toBe('string')
      expect(typeof r.errorDetail, `${target}.errorDetail`).toBe('string')
      expect(r.errorDetail.length).toBeLessThanOrEqual(240)
    }
    expect(data.embed.dim).toBe(5)
    expect(data.embed.dimension).toBe(5)
  })
})

// ==================== ③ embed_same_as_chat=0 不误打对话地址 ====================

describe('model-diagnostics · 向量模型取消共用后绝不误打对话地址', () => {
  it('保存解耦配置后 chat/embed 各打各的地址与密钥；body 覆写同理；缺地址或密钥 PUT 400', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const CHAT_A = 'sk-chat-A-1111'
    const EMBED_B = 'sk-embed-B-2222'
    const EMBED_B2 = 'sk-embed-B2-3333'
    const chatBase = 'http://chat-a.local/v1'
    const embedBase = 'http://embed-b.local/v1'
    const embedBase2 = 'http://embed-b2.local/v1'

    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: chatBase,
        chat_api_key: CHAT_A,
        chat_model: 'chat-A',
        embed_same_as_chat: false,
        embed_base_url: embedBase,
        embed_api_key: EMBED_B,
        embed_model: 'embed-B',
      },
    })
    expect(saved.status).toBe(200)

    const rec = recordFetch((call) => {
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(4).fill(0.25) }] })
      }
      return jsonResponse({ id: 'ok' })
    })
    w.mockFetch = rec.fetchImpl
    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: { targets: ['chat', 'embed'] },
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    expect(data.chat.ok).toBe(true)
    expect(data.embed.ok).toBe(true)
    expect(rec.calls.length).toBe(2)
    const chatCall = rec.calls.find((c) => c.url.includes('chat-a.local'))!
    const embedCall = rec.calls.find((c) => c.url.endsWith('/embeddings'))!
    expect(chatCall).toBeTruthy()
    expect(embedCall).toBeTruthy()
    expect(chatCall.url).toBe('http://chat-a.local/v1/chat/completions')
    expect(chatCall.headers.Authorization).toBe(`Bearer ${CHAT_A}`)
    expect(embedCall.url).toBe('http://embed-b.local/v1/embeddings')
    expect(embedCall.headers.Authorization).toBe(`Bearer ${EMBED_B}`)
    expect(embedCall.body.model).toBe('embed-B')
    expect(embedCall.url.startsWith(chatBase)).toBe(false)
    expect(embedCall.headers.Authorization).not.toBe(`Bearer ${CHAT_A}`)

    // 保存态为 same=1 时，用 body 临时覆写 same=0 + 新地址/新密钥：只打 B2，不打对话地址
    const sameOn = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { embed_same_as_chat: true },
    })
    expect(sameOn.status).toBe(200)
    expect(sameOn.json?.data?.embed_same_as_chat).toBe(true)

    const rec2 = recordFetch((call) => {
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(4).fill(0.25) }] })
      }
      return jsonResponse({ id: 'ok' })
    })
    w.mockFetch = rec2.fetchImpl
    const res2 = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: {
        targets: ['embed'],
        embed_same_as_chat: 0,
        embed_base_url: embedBase2,
        embed_api_key: EMBED_B2,
        embed_model: 'embed-B2',
      },
    })
    expect(res2.status).toBe(200)
    expect(res2.json?.data?.embed?.ok).toBe(true)
    expect(rec2.calls.length).toBe(1)
    const embedCall2 = rec2.calls[0]
    expect(embedCall2.url).toBe(`${embedBase2}/embeddings`)
    expect(embedCall2.headers.Authorization).toBe(`Bearer ${EMBED_B2}`)
    expect(embedCall2.body.model).toBe('embed-B2')
    expect(embedCall2.url.startsWith(chatBase)).toBe(false)
    expect(embedCall2.url).not.toContain('chat-a.local')
    expect(JSON.stringify(embedCall2)).not.toContain(CHAT_A)

    // 未保存的 body 覆写不落库
    const row = w.db
      .prepare(`SELECT embed_same_as_chat FROM app_settings WHERE id = 1`)
      .get() as any
    expect(Number(row.embed_same_as_chat)).toBe(1)

    // 保存 embed_same_as_chat=0 但缺 base/key → 400（使用全新库避免已有值干扰）
    const w2 = await createWorld()
    const admin2 = await login(w2.base, 'admin', 'admin123')
    const missing = await api(w2.base, 'PUT', '/api/settings', {
      cookie: admin2,
      body: { embed_same_as_chat: false },
    })
    expect(missing.status).toBe(400)
    expect(missing.json?.ok).toBe(false)
    expect(String(missing.json?.error ?? '')).toMatch(/向量模型|共用/)

    const missingKey = await api(w2.base, 'PUT', '/api/settings', {
      cookie: admin2,
      body: { embed_same_as_chat: false, embed_base_url: 'http://only-base.local/v1' },
    })
    expect(missingKey.status).toBe(400)
    const missingBase = await api(w2.base, 'PUT', '/api/settings', {
      cookie: admin2,
      body: { embed_same_as_chat: false, embed_api_key: 'sk-only-key-9999' },
    })
    expect(missingBase.status).toBe(400)
  })
})

// ==================== ④ 诊断字段与精排配置安全 ====================

describe('model-diagnostics · 诊断字段完整、脱敏与失败隔离', () => {
  it('成功/HTTP 失败/网络异常三类结果均带诊断字段，错误详情截断 240 且不含密钥', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_WITH_RERANK,
    })
    expect(saved.status).toBe(200)

    const longBody =
      `invalid api key: ${VISION_KEY} ` + 'x'.repeat(400) + ' trailing-error-detail'
    const rec = recordFetch((call) => {
      if (call.body?.model === 'vision-diag') return textResponse(longBody, 401)
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(7).fill(0.1) }] })
      }
      return jsonResponse({ id: 'ok' })
    })
    w.mockFetch = rec.fetchImpl

    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: { targets: ['chat', 'vision', 'embed'] },
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}

    const checkShape = (target: string): any => {
      const r = data[target]
      expect(r, target).toBeTruthy()
      expect(typeof r.ok, `${target}.ok`).toBe('boolean')
      expect(typeof r.latencyMs, `${target}.latencyMs`).toBe('number')
      expect(Number.isFinite(r.latencyMs), `${target}.latencyMs finite`).toBe(true)
      expect(r.latencyMs).toBeGreaterThanOrEqual(0)
      expect(typeof r.targetUrl, `${target}.targetUrl`).toBe('string')
      expect(r.targetUrl.length).toBeGreaterThan(0)
      expect(r.httpStatus === null || typeof r.httpStatus === 'number', `${target}.httpStatus`).toBe(
        true,
      )
      expect(typeof r.keySource, `${target}.keySource`).toBe('string')
      expect(typeof r.errorDetail, `${target}.errorDetail`).toBe('string')
      expect(r.errorDetail.length, `${target}.errorDetail length`).toBeLessThanOrEqual(240)
      for (const key of ALL_KEYS) {
        expect(r.errorDetail).not.toContain(key)
        if (typeof r.error === 'string') expect(r.error).not.toContain(key)
      }
      for (const masked of ['sk-****1111', 'sk-****xxxx', 'sk-****4444']) {
        expect(r.errorDetail).not.toContain(masked)
      }
      expect(r.errorDetail).not.toContain('****')
      return r
    }

    const chat = checkShape('chat')
    expect(chat.ok).toBe(true)
    expect(chat.targetUrl).toBe('http://diag-chat.local/v1/chat/completions')
    expect(chat.httpStatus).toBe(200)
    expect(chat.keySource).toBe('stored')

    const vision = checkShape('vision')
    expect(vision.ok).toBe(false)
    expect(vision.targetUrl).toBe('http://diag-vision.local/v1/chat/completions')
    expect(vision.httpStatus).toBe(401)
    expect(vision.keySource).toBe('stored')
    expect(vision.errorDetail).toContain('invalid api key')
    expect(vision.errorDetail).not.toContain(VISION_KEY)
    expect(typeof vision.error).toBe('string')
    expect(vision.error.length).toBeGreaterThan(0)
    expect(vision.error).not.toContain(VISION_KEY)

    const embed = checkShape('embed')
    expect(embed.ok).toBe(true)
    expect(embed.targetUrl).toBe('http://diag-embed.local/v1/embeddings')
    expect(embed.httpStatus).toBe(200)
    expect(embed.dim).toBe(7)
    expect(embed.dimension).toBe(7)

    for (const key of ALL_KEYS) expect(res.text).not.toContain(key)

    // 网络异常：httpStatus 为 null，errorDetail 与 legacy error 均抹除密钥
    const rec2 = recordFetch((call) => {
      if (call.body?.model === 'chat-diag') {
        throw new Error(`socket hang up while calling ${CHAT_KEY}`)
      }
      if (call.url.endsWith('/embeddings')) {
        return jsonResponse({ data: [{ index: 0, embedding: new Array(3).fill(0.2) }] })
      }
      return jsonResponse({ id: 'ok' })
    })
    w.mockFetch = rec2.fetchImpl
    const res2 = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: { targets: ['chat', 'embed'] },
    })
    expect(res2.status).toBe(200)
    const data2 = res2.json?.data ?? {}
    const netFail = data2.chat
    expect(netFail.ok).toBe(false)
    expect(netFail.httpStatus).toBeNull()
    expect(netFail.targetUrl).toBe('http://diag-chat.local/v1/chat/completions')
    expect(typeof netFail.errorDetail).toBe('string')
    expect(netFail.errorDetail.length).toBeLessThanOrEqual(240)
    expect(netFail.errorDetail).toContain('socket hang up')
    expect(netFail.errorDetail).not.toContain(CHAT_KEY)
    expect(typeof netFail.error).toBe('string')
    expect(netFail.error.length).toBeGreaterThan(0)
    expect(netFail.error).not.toContain(CHAT_KEY)
    expect(data2.embed.ok).toBe(true)
    expect(res2.text).not.toContain(CHAT_KEY)
  })

  it('精排配置序列化/加密/脱敏正确，普通成员 GET/PUT 设置均 403', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://rr-chat.local/v1',
        chat_api_key: 'sk-rr-chat-1111',
        chat_model: 'rr-chat',
        embed_same_as_chat: false,
        embed_base_url: 'http://rr-embed.local/v1',
        embed_api_key: 'sk-rr-embed-2222',
        embed_model: 'rr-embed',
        rerank_enabled: true,
        rerank_same_as_embed: false,
        rerank_base_url: 'http://rr-rerank.local/v1',
        rerank_api_key: RERANK_KEY,
        rerank_model: 'rr-rerank-model',
        rerank_top_n: 4,
      },
    })
    expect(save.status).toBe(200)
    const s = save.json?.data ?? {}
    expect(s.rerank_enabled).toBe(true)
    expect(s.rerank_same_as_embed).toBe(false)
    expect(s.rerank_base_url).toBe('http://rr-rerank.local/v1')
    expect(s.rerank_model).toBe('rr-rerank-model')
    expect(s.rerank_top_n).toBe(4)
    expect(s.rerank_api_key_set).toBe(true)
    expect(String(s.rerank_api_key_masked)).toContain('****')
    expect(String(s.rerank_api_key_masked)).not.toContain(RERANK_KEY)
    expect(save.text).not.toContain(RERANK_KEY)
    expect(s.rerank_api_key_enc).toBeUndefined()

    const row = w.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(isEncryptedSecret(row.rerank_api_key_enc)).toBe(true)
    expect(decryptSecret(row.rerank_api_key_enc, w.secretKey)).toBe(RERANK_KEY)
    expect(String(row.rerank_api_key_enc)).not.toContain(RERANK_KEY)
    expect(Number(row.rerank_enabled)).toBe(1)
    expect(Number(row.rerank_same_as_embed)).toBe(0)
    expect(row.rerank_base_url).toBe('http://rr-rerank.local/v1')
    expect(row.rerank_model).toBe('rr-rerank-model')
    expect(Number(row.rerank_top_n)).toBe(4)

    const getRes = await api(w.base, 'GET', '/api/settings', { cookie: adminCookie })
    expect(getRes.status).toBe(200)
    const g = getRes.json?.data ?? {}
    expect(g.rerank_enabled).toBe(true)
    expect(g.rerank_same_as_embed).toBe(false)
    expect(g.rerank_base_url).toBe('http://rr-rerank.local/v1')
    expect(g.rerank_model).toBe('rr-rerank-model')
    expect(g.rerank_top_n).toBe(4)
    expect(String(g.rerank_api_key_masked)).toContain('****')
    expect(getRes.text).not.toContain(RERANK_KEY)
    expect(getRes.text).not.toContain(String(row.rerank_api_key_enc))
    expect(g.rerank_api_key_enc).toBeUndefined()

    const member = await createMember(w, adminCookie, 'member_diag')
    const forbiddenGet = await api(w.base, 'GET', '/api/settings', { cookie: member.cookie })
    expect(forbiddenGet.status).toBe(403)
    expect(forbiddenGet.text).not.toContain(RERANK_KEY)
    const forbiddenPut = await api(w.base, 'PUT', '/api/settings', {
      cookie: member.cookie,
      body: { rerank_enabled: false, rerank_api_key: 'sk-member-should-not-save' },
    })
    expect(forbiddenPut.status).toBe(403)
    expect(forbiddenPut.text).not.toContain(RERANK_KEY)
    expect(forbiddenPut.text).not.toContain('sk-member-should-not-save')

    const after = w.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(Number(after.rerank_enabled)).toBe(1)
    expect(decryptSecret(after.rerank_api_key_enc, w.secretKey)).toBe(RERANK_KEY)
  })
})

// ==================== ⑤ JSON 解析加固与对话路由适配 ====================

describe('model-diagnostics · parseJsonLoose 与对话路由 maxTokens/首事件', () => {
  it('parseJsonLoose 支持中文前后说明、围栏、多代码块与字符串内嵌套花括号', () => {
    const fenced = [
      '这是路由结果：',
      '```json',
      '{"intent":"query","tool":"search_kb","args":{"query":"差旅报销"}}',
      '```',
      '请按此执行。',
    ].join('\n')
    expect(parseJsonLoose(fenced)).toEqual({
      intent: 'query',
      tool: 'search_kb',
      args: { query: '差旅报销' },
    })

    const multiBlock = [
      '先看示例代码：',
      '```js',
      'const demo = { a: 1 }',
      '```',
      '最终结果：',
      '```json',
      '{"intent":"ingest","confidence":0.8}',
      '```',
      '完成',
    ].join('\n')
    expect(parseJsonLoose(multiBlock)).toEqual({ intent: 'ingest', confidence: 0.8 })

    const nested =
      '模型回答：{"intent":"query","tool":"search_kb","args":{"query":"合同模板 {甲方} 与 [附件] 及 \\"引号\\""}} 完毕'
    const nestedParsed: any = parseJsonLoose(nested)
    expect(nestedParsed.intent).toBe('query')
    expect(nestedParsed.args.query).toBe('合同模板 {甲方} 与 [附件] 及 "引号"')

    expect(parseJsonLoose('{"a":1,"b":[1,2]}')).toEqual({ a: 1, b: [1, 2] })
  })

  it('chat-router 路由决策 maxTokens===256，且首个 status(routing) 事件在 LLM 调用前同步发出', async () => {
    const w = await createWorld()
    const adminRow = w.db
      .prepare(`SELECT * FROM users WHERE username = ?`)
      .get('admin') as any
    const pubSpace = getManualPublicSpace(w.db)
    insertDocumentWithChunks(w.db, {
      space_id: pubSpace.id,
      title: '差旅报销制度',
      content_md: '差旅报销按住宿费与交通费实报实销。',
      content_hash: 'hash-diag-travel-001',
      created_by: 'admin',
      chunks: [
        {
          chunk_index: 0,
          heading_path: '差旅报销',
          page_hint: '第1页',
          content: '差旅报销按住宿费与交通费实报实销。',
          context_text: '差旅报销按住宿费与交通费实报实销。',
        },
      ],
    })
    const emitted: any[] = []
    const observedOpts: any[] = []
    let emittedAtCall = -1
    const mockLlm = {
      isConfigured: () => true,
      async chat(_messages: any[], opts: any) {
        emittedAtCall = emitted.length
        observedOpts.push(opts)
        return JSON.stringify({ intent: 'query', tool: 'search_kb', args: { query: '差旅报销' } })
      },
      async chatStream(_messages: any[], onDelta: (text: string) => any) {
        await onDelta('根据制度规定 [1]。')
        return '根据制度规定 [1]。'
      },
    }
    const pending = handleChatSend({
      db: w.db,
      user: adminRow,
      message: '知识库里差旅报销怎么规定？',
      llm: mockLlm as any,
      fetchImpl: w.mockFetch,
      secretKey: w.secretKey,
      onEvent: (ev: any) => emitted.push(ev),
    })
    // 尚未 await：首个事件已同步回调
    expect(emitted.length).toBe(1)
    expect(emitted[0].event).toBe('status')
    expect(emitted[0].data.step).toBe('routing')
    const result = await pending
    expect(result.events[0].event).toBe('status')
    expect(result.events[0].data.step).toBe('routing')
    expect(result.events.some((e) => e.event === 'done')).toBe(true)
    expect(result.reply).toContain('根据制度规定')
    expect(observedOpts.length).toBe(1)
    expect(observedOpts[0].maxTokens).toBe(256)
    expect(observedOpts[0].temperature).toBe(0)
    expect(emittedAtCall).toBe(1)
  })

  it('HTTP SSE 路由首个事件为 status 且 data.step==="routing"', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      headers: { Accept: 'text/event-stream' },
      body: { message: '知识库里差旅报销怎么规定？' },
    })
    expect(res.status).toBe(200)
    expect(String(res.headers.get('content-type') ?? '')).toContain('text/event-stream')
    const events = parseSse(res.text)
    expect(events.length).toBeGreaterThan(0)
    expect(events[0].event).toBe('status')
    expect(events[0].data.step).toBe('routing')
    expect(events.some((e) => e.event === 'done')).toBe(true)
  })
})

// ==================== ⑥ 检索精排与降级 ====================

function seedRerankKb(
  w: World,
  count = 8,
): { spaceId: number; docId: number; chunks: Array<{ chunk_index: number; content: string }> } {
  const spaceId = Number(getManualPublicSpace(w.db).id)
  const chunks = Array.from({ length: count }, (_, i) => {
    const content = `切片${i} 差旅报销 差旅 报销 标准 审批 流程 第${i}段说明`
    const vec = new Array(8).fill(0)
    vec[i % 8] = 1
    return {
      chunk_index: i,
      heading_path: `第 ${i} 节`,
      page_hint: '',
      content,
      context_text: content,
      segmented_text: segmentText(content),
      embedding: float32ToBase64(toFloat32Normalized(vec)),
      embed_dim: 8,
    }
  })
  const docId = insertDocumentWithChunks(
    w.db,
    {
      space_id: spaceId,
      indexed_file_id: null,
      title: '差旅报销制度',
      category: '制度',
      source_path: 'manual/demo.md',
      file_mtime_date: '2026-01-01',
      content_md: chunks.map((c) => c.content).join('\n'),
      content_hash: 'rerank-doc-hash',
      created_by: 'admin',
      chunks,
    },
    w.now,
  )
  return {
    spaceId,
    docId,
    chunks: chunks.map((c) => ({ chunk_index: c.chunk_index, content: c.content })),
  }
}

describe('model-diagnostics · 检索精排模型（可选）与失败降级', () => {
  it('same=1 复用向量端点：请求体正确、按精排分数重排、受 top_n 限制并保留 ±1 相邻切片', async () => {
    clearHybridVectorCache()
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const EMBED_SHARED_KEY = 'sk-embed-shared-7777'
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://rr-chat.local/v1',
        chat_api_key: 'sk-rr-chat-1111',
        chat_model: 'chat-model',
        embed_same_as_chat: false,
        embed_base_url: 'http://rr-embed.local/v1',
        embed_api_key: EMBED_SHARED_KEY,
        embed_model: 'embed-model',
        rerank_enabled: true,
        rerank_same_as_embed: true,
        rerank_model: 'rerank-model-same',
        rerank_top_n: 3,
      },
    })
    expect(save.status).toBe(200)
    expect(save.json?.data?.rerank_same_as_embed).toBe(true)

    const { spaceId, docId } = seedRerankKb(w)
    const query = '差旅报销'
    const queryVector = [1, 0, 0, 0, 0, 0, 0, 0]
    const allowedSpaceIds = [spaceId]
    const baseline = hybridSearch(w.db, {
      query,
      allowedSpaceIds,
      queryVector,
      limit: 6,
    })
    expect(baseline.length).toBe(6)
    const targetHit = baseline[5]
    expect(targetHit.chunk_index).toBeGreaterThanOrEqual(1)
    expect(targetHit.chunk_index).toBeLessThanOrEqual(6)
    const topHit = baseline[0]
    const midHit = baseline[2]

    const rec = recordFetch((call) => {
      if (call.url === 'http://rr-embed.local/v1/rerank') {
        const docs: string[] = Array.isArray(call.body?.documents)
          ? call.body.documents.map(String)
          : []
        const idxTarget = docs.indexOf(targetHit.content)
        const idxTop = docs.indexOf(topHit.content)
        const idxMid = docs.indexOf(midHit.content)
        const idxExtra = docs.length - 1
        return jsonResponse({
          results: [
            { index: idxTarget, relevance_score: 0.99 },
            { index: idxTop, relevance_score: 0.51 },
            { index: idxMid, relevance_score: 0.27 },
            { index: idxExtra, relevance_score: 0.1 },
            { index: 0, relevance_score: 0.01 },
          ],
        })
      }
      throw new Error(`unexpected request: ${call.url}`)
    })

    const hits = await hybridSearchAsync(w.db, {
      query,
      allowedSpaceIds,
      queryVector,
      limit: 6,
      secretKey: w.secretKey,
      fetchImpl: rec.fetchImpl,
    })

    expect(rec.calls.length).toBe(1)
    const call = rec.calls[0]
    expect(call.url).toBe(buildModelUrl('http://rr-embed.local/v1', 'rerank'))
    expect(call.url).toBe('http://rr-embed.local/v1/rerank')
    expect(call.headers.Authorization).toBe(`Bearer ${EMBED_SHARED_KEY}`)
    expect(call.body.model).toBe('rerank-model-same')
    expect(call.body.query).toBe(query)
    // Position-Aware Blending 需对整个候选池打分后再按 rerank_top_n 截断
    expect(call.body.top_n).toBe(8)
    expect(Object.keys(call.body).sort()).toEqual(['documents', 'model', 'query', 'top_n'])
    expect(Array.isArray(call.body.documents)).toBe(true)
    expect(call.body.documents.length).toBe(8)
    expect(call.body.documents).toContain(targetHit.content)

    // Phase 3 Position-Aware Blending：数量受 top_n 限制（3）；RRF #1 精确命中受 0.75/0.25 权重强保护，语义高分目标保留在前 3 且带 rerank_score
    expect(hits.length).toBe(3)
    expect(hits[0].chunk_id).toBe(topHit.chunk_id)
    expect(hits[0].rerank_score).toBeCloseTo(0.51, 6)
    expect(hits[0].score).toBeCloseTo(0.75 * 1 + 0.25 * 0.51, 6)
    const rerankedTarget = hits.find((h) => h.chunk_id === targetHit.chunk_id)
    expect(rerankedTarget).toBeTruthy()
    expect(rerankedTarget!.rerank_score).toBeCloseTo(0.99, 6)

    // 命中项仍保留 ±1 相邻切片窗口扩展
    const rows = w.db
      .prepare(`SELECT chunk_index, content FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index`)
      .all(docId) as Array<{ chunk_index: number; content: string }>
    const ci = targetHit.chunk_index
    const prev = rows.find((r) => Number(r.chunk_index) === ci - 1)
    const next = rows.find((r) => Number(r.chunk_index) === ci + 1)
    expect(prev).toBeTruthy()
    expect(next).toBeTruthy()
    expect(rerankedTarget!.expanded_context).toContain(targetHit.content)
    expect(rerankedTarget!.expanded_context).toContain(prev!.content)
    expect(rerankedTarget!.expanded_context).toContain(next!.content)
  })

  it('same=0 使用独立 rerank_base_url 与 rerank_api_key，URL 不重复拼接', async () => {
    clearHybridVectorCache()
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const OWN_KEY = 'sk-rerank-own-5555'
    const EMBED_KEY2 = 'sk-embed-only-6666'
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://rr-chat2.local/v1',
        chat_api_key: 'sk-rr-chat2-1111',
        chat_model: 'chat-model',
        embed_same_as_chat: false,
        embed_base_url: 'http://rr-embed2.local/v1',
        embed_api_key: EMBED_KEY2,
        embed_model: 'embed-model',
        rerank_enabled: true,
        rerank_same_as_embed: false,
        rerank_base_url: 'http://rr-own.local/v1/rerank',
        rerank_api_key: OWN_KEY,
        rerank_model: 'rerank-model-own',
        rerank_top_n: 2,
      },
    })
    expect(save.status).toBe(200)
    const { spaceId } = seedRerankKb(w)
    const rec = recordFetch((call) => {
      if (call.url === 'http://rr-own.local/v1/rerank') {
        return jsonResponse({ results: [{ index: 0, relevance_score: 0.77 }] })
      }
      throw new Error(`unexpected request: ${call.url}`)
    })
    const hits = await hybridSearchAsync(w.db, {
      query: '差旅报销',
      allowedSpaceIds: [spaceId],
      queryVector: [1, 0, 0, 0, 0, 0, 0, 0],
      limit: 6,
      secretKey: w.secretKey,
      fetchImpl: rec.fetchImpl,
    })
    expect(rec.calls.length).toBe(1)
    const call = rec.calls[0]
    expect(call.url).toBe(buildModelUrl('http://rr-own.local/v1/rerank', 'rerank'))
    expect(call.url).toBe('http://rr-own.local/v1/rerank')
    expect(call.headers.Authorization).toBe(`Bearer ${OWN_KEY}`)
    expect(call.headers.Authorization).not.toBe(`Bearer ${EMBED_KEY2}`)
    expect(call.body.model).toBe('rerank-model-own')
    // Position-Aware Blending 需对整个候选池打分后再截断 top_n
    expect(call.body.top_n).toBe(call.body.documents.length)
    expect(hits.length).toBe(1)
    expect(hits[0].rerank_score).toBeCloseTo(0.77, 6)
    expect(hits[0].score).toBeCloseTo(0.75 * 1 + 0.25 * 0.77, 6)
  })

  it('超时与 HTTP 500 均静默回退 RRF，rerank_enabled=0 时不发起任何请求', async () => {
    clearHybridVectorCache()
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://fb-chat.local/v1',
        chat_api_key: 'sk-fb-chat-1111',
        chat_model: 'chat-model',
        embed_same_as_chat: false,
        embed_base_url: 'http://fb-embed.local/v1',
        embed_api_key: 'sk-fb-embed-2222',
        embed_model: 'embed-model',
        rerank_enabled: true,
        rerank_same_as_embed: false,
        rerank_base_url: 'http://fb-rerank.local/v1',
        rerank_api_key: 'sk-fb-rerank-3333',
        rerank_model: 'rerank-model-fb',
        rerank_top_n: 3,
      },
    })
    expect(save.status).toBe(200)
    const { spaceId } = seedRerankKb(w)
    const query = '差旅报销'
    const queryVector = [1, 0, 0, 0, 0, 0, 0, 0]
    const allowedSpaceIds = [spaceId]
    const syncBaseline = hybridSearch(w.db, { query, allowedSpaceIds, queryVector, limit: 6 })
    expect(syncBaseline.length).toBe(6)
    const fingerprint = (hits: ReturnType<typeof hybridSearch>): any[] =>
      hits.map((h) => ({
        id: h.chunk_id,
        score: h.score,
        expanded: h.expanded_context,
      }))
    const expected = fingerprint(syncBaseline)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 1) 超时：mock fetch 只监听 signal abort，由 rerankTimeoutMs 触发中止
      let timeoutCalls = 0
      const timeoutFetch = ((_input: any, init: any = {}) => {
        timeoutCalls++
        return new Promise((_resolve, reject) => {
          const signal = init?.signal
          if (signal) {
            if (signal.aborted) {
              reject(new Error('The operation was aborted'))
              return
            }
            signal.addEventListener('abort', () =>
              reject(new Error('The operation was aborted')),
            )
          }
        })
      }) as unknown as typeof fetch
      const started = Date.now()
      const timed = await hybridSearchAsync(w.db, {
        query,
        allowedSpaceIds,
        queryVector,
        limit: 6,
        secretKey: w.secretKey,
        fetchImpl: timeoutFetch,
        rerankTimeoutMs: 40,
      })
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(1500)
      expect(timeoutCalls).toBe(1)
      expect(fingerprint(timed)).toEqual(expected)
      expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

      // 2) HTTP 500 响应同样回退
      warnSpy.mockClear()
      let calls500 = 0
      const failFetch = (async () => {
        calls500++
        return textResponse('{"error":"upstream unavailable"}', 500)
      }) as unknown as typeof fetch
      const failed = await hybridSearchAsync(w.db, {
        query,
        allowedSpaceIds,
        queryVector,
        limit: 6,
        secretKey: w.secretKey,
        fetchImpl: failFetch,
        rerankTimeoutMs: 1000,
      })
      expect(calls500).toBe(1)
      expect(fingerprint(failed)).toEqual(expected)
      expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

      // 3) 关闭精排后 fetch 绝不被调用，结果与同步版一致
      const disable = await api(w.base, 'PUT', '/api/settings', {
        cookie: adminCookie,
        body: { rerank_enabled: false },
      })
      expect(disable.status).toBe(200)
      let disabledCalls = 0
      const disabledFetch = (async () => {
        disabledCalls++
        throw new Error('精排关闭时不应发起请求')
      }) as unknown as typeof fetch
      const off = await hybridSearchAsync(w.db, {
        query,
        allowedSpaceIds,
        queryVector,
        limit: 6,
        secretKey: w.secretKey,
        fetchImpl: disabledFetch,
      })
      expect(disabledCalls).toBe(0)
      expect(fingerprint(off)).toEqual(expected)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('search_kb 工具与 /api/chat/send 走混合检索，精排失败仍正常返回答案', async () => {
    clearHybridVectorCache()
    const routeLlm = {
      isConfigured: () => true,
      async chat() {
        return JSON.stringify({ intent: 'query', tool: 'search_kb', args: { query: '差旅报销' } })
      },
      async chatStream(_messages: any[], onDelta: (text: string) => any) {
        const text = '制度规定差旅报销需按流程审批 [1]。'
        await onDelta(text)
        return text
      },
    }
    const w = await createWorld({ llm: routeLlm })
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://int-chat.local/v1',
        chat_api_key: 'sk-int-chat-1111',
        chat_model: 'chat-model',
        embed_same_as_chat: false,
        embed_base_url: 'http://int-embed.local/v1',
        embed_api_key: 'sk-int-embed-2222',
        embed_model: 'embed-model',
        rerank_enabled: true,
        rerank_same_as_embed: false,
        rerank_base_url: 'http://int-rerank.local/v1',
        rerank_api_key: 'sk-int-rerank-3333',
        rerank_model: 'rerank-model-int',
        rerank_top_n: 3,
      },
    })
    expect(save.status).toBe(200)
    const { spaceId } = seedRerankKb(w)
    const rec = recordFetch((call) => {
      if (call.url === 'http://int-rerank.local/v1/rerank') {
        return textResponse('{"error":"rerank down"}', 500)
      }
      throw new Error(`unexpected request: ${call.url}`)
    })
    w.mockFetch = rec.fetchImpl

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const adminRow = w.db
        .prepare(`SELECT * FROM users WHERE username = ?`)
        .get('admin') as any
      const toolRes = await executeTool(
        w.db,
        adminRow,
        'search_kb',
        { query: '差旅报销', limit: 3 },
        { fetchImpl: w.mockFetch, secretKey: w.secretKey },
      )
      expect(toolRes.ok).toBe(true)
      expect(Array.isArray(toolRes.citations)).toBe(true)
      expect(toolRes.citations!.length).toBeGreaterThan(0)
      expect(rec.calls.some((c) => c.url === 'http://int-rerank.local/v1/rerank')).toBe(true)
      expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

      // /api/chat/send（非 SSE）走 mock LLM 路由 search_kb，精排失败不中断回答
      rec.calls.length = 0
      const res = await api(w.base, 'POST', '/api/chat/send', {
        cookie: adminCookie,
        body: { message: '知识库差旅报销怎么规定？' },
      })
      expect(res.status).toBe(200)
      const data = res.json?.data ?? {}
      expect(String(data.reply ?? '')).toContain('[1]')
      expect(Array.isArray(data.citations)).toBe(true)
      expect(data.citations.length).toBeGreaterThan(0)
      expect(data.citations.every((c: any) => c.type === 'kb')).toBe(true)
      expect(rec.calls.some((c) => c.url === 'http://int-rerank.local/v1/rerank')).toBe(true)
      expect(data.sessionId).toBeGreaterThan(0)
      expect(data.citations[0].space_id).toBe(spaceId)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
