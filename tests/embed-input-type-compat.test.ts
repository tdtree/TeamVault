import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { createLlmClient } from '../src/ai/llm-client.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { reindexKnowledgeBase } from '../src/kb/reindex.js'
import { chunkMarkdown } from '../src/kb/chunker.js'
import { createApp } from '../src/server/http.js'

// ==================== 临时目录与测试基座（逐项清理，不递归命令） ====================

const tempDirs: string[] = []
const servers: Array<{ server: ServerType.Server; db: Db }> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) cleanupDir(full)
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

afterAll(async () => {
  for (const s of servers) {
    try {
      await new Promise<void>((resolve) => s.server.close(() => resolve()))
    } catch {
      /* ignore */
    }
    try {
      s.db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

function jsonResponse(status: number, payload: unknown): any {
  const text = JSON.stringify(payload)
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => text,
    json: async () => payload,
  }
}

function textResponse(status: number, body: string): any {
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => body,
  }
}

// ==================== 1) LlmClient embed 对 NVIDIA 非对称模型的 input_type 自动兼容 ====================

describe('NVIDIA 非对称向量模型兼容 · LlmClient.embed', () => {
  const baseConfig = {
    baseUrl: 'http://chat.local/v1',
    apiKey: 'sk-chat-unused',
    chatModel: 'chat-model',
    visionModel: 'vision-model',
    embedModel: 'nvidia/nemotron-3.5-embed-8b',
    embedBaseUrl: 'https://integrate.api.nvidia.com/v1',
    embedApiKey: 'nvapi-test-key-123',
  }

  it('首个最简请求报 input_type 缺失时自动重试 passage 并返回向量', async () => {
    const calls: Array<{ url: string; body: any; auth: string }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: String(init?.headers?.Authorization ?? ''),
      })
      if (calls.length === 1) {
        return textResponse(
          400,
          JSON.stringify({
            object: 'error',
            message: "'input_type' parameter is required for asymmetric models",
            type: 'invalid_request_error',
          }),
        )
      }
      return jsonResponse(200, { object: 'list', data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] })
    }) as unknown as typeof fetch

    const client = createLlmClient(baseConfig as any, { fetchImpl })
    const vectors = await client.embed(['差旅住宿费标准'])

    expect(vectors).toEqual([[0.1, 0.2, 0.3, 0.4]])
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe('https://integrate.api.nvidia.com/v1/embeddings')
    expect(calls[0].auth).toBe('Bearer nvapi-test-key-123')
    // 第一次必须是最简标准体（无 input_type 等扩展参数）
    expect(calls[0].body).toEqual({
      model: 'nvidia/nemotron-3.5-embed-8b',
      input: ['差旅住宿费标准'],
    })
    // 第二次自动带上 input_type=passage
    expect(calls[1].body).toEqual({
      model: 'nvidia/nemotron-3.5-embed-8b',
      input: ['差旅住宿费标准'],
      input_type: 'passage',
    })
    expect(calls[1].url).toBe('https://integrate.api.nvidia.com/v1/embeddings')
  })

  it('查询向量可指定 inputType=query；标准服务首次成功不触发重试', async () => {
    const calls: Array<{ body: any }> = []
    const fetchImpl = (async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ body })
      if (calls.length === 1) {
        return textResponse(400, '{"message":"input_type required for asymmetric models"}')
      }
      return jsonResponse(200, { data: [{ index: 0, embedding: [1, 0, 0] }] })
    }) as unknown as typeof fetch
    const client = createLlmClient(baseConfig as any, { fetchImpl })
    const queryVec = await client.embed(['问题'], { inputType: 'query' })
    expect(queryVec).toEqual([[1, 0, 0]])
    expect(calls).toHaveLength(2)
    expect(calls[1].body.input_type).toBe('query')

    const standardCalls: any[] = []
    const standardFetch = (async (_url: any, init: any) => {
      standardCalls.push(JSON.parse(String(init?.body ?? '{}')))
      return jsonResponse(200, { data: [{ index: 0, embedding: [0.5, 0.5] }] })
    }) as unknown as typeof fetch
    const client2 = createLlmClient(
      {
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: 'sk-standard-key',
        chatModel: 'chat',
        visionModel: 'vision',
        embedModel: 'BAAI/bge-m3',
      } as any,
      { fetchImpl: standardFetch },
    )
    const v = await client2.embed(['测试连通'])
    expect(v).toEqual([[0.5, 0.5]])
    expect(standardCalls).toHaveLength(1)
    expect(standardCalls[0]).toEqual({ model: 'BAAI/bge-m3', input: ['测试连通'] })
  })

  it('重试后仍失败时抛出中文错误且不泄漏密钥', async () => {
    let n = 0
    const fetchImpl = (async () => {
      n++
      if (n === 1) return textResponse(400, 'input_type parameter is required for asymmetric models')
      return textResponse(400, '{"message":"invalid request (Bearer nvapi-test-key-123)"}')
    }) as unknown as typeof fetch
    const client = createLlmClient(baseConfig as any, { fetchImpl })
    await expect(client.embed(['内容'])).rejects.toThrow(/向量化|HTTP 400/)
  })
})

// ==================== 2) /api/settings/test-ai 对 NVIDIA 自动重试 + 诊断字段 ====================

interface World {
  db: Db
  dataDir: string
  server: ServerType.Server
  base: string
  mockFetch: typeof fetch
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-embed-compat')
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
    server: null as any,
    base: '',
    mockFetch: offline,
  }
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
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
  servers.push({ server, db })
  return w
}

async function callApi(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any } = {},
): Promise<{ status: number; text: string; json: any; headers: Headers }> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: string | undefined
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
  return { status: res.status, text, json, headers: res.headers }
}

async function loginAdmin(base: string): Promise<string> {
  const res = await callApi(base, 'POST', '/api/auth/login', {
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

describe('NVIDIA 非对称向量模型兼容 · /api/settings/test-ai', () => {
  it('embed 首个最简请求 400(input_type) 后自动重试，返回 dim/targetUrl/keySource 等诊断字段', async () => {
    const w = await createWorld()
    const cookie = await loginAdmin(w.base)
    const embedKey = 'nvapi-SECRET-embed-key-9876'
    const calls: Array<{ url: string; body: any; auth: string }> = []
    w.mockFetch = (async (url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({
        url: String(url),
        body,
        auth: String(init?.headers?.Authorization ?? init?.headers?.authorization ?? ''),
      })
      if (!body.input_type) {
        return textResponse(
          400,
          JSON.stringify({
            object: 'error',
            message: "'input_type' parameter is required for asymmetric models",
            type: 'invalid_request_error',
          }),
        )
      }
      return jsonResponse(200, {
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, -0.2, 0.3, 0.4] }],
      })
    }) as unknown as typeof fetch

    // 故意填入完整路径 + 尾部斜杠，验证不会被重复拼接成 /embeddings/embeddings
    const putRes = await callApi(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        chat_base_url: 'http://chat.local/v1',
        chat_api_key: 'sk-chat-key',
        chat_model: 'chat-m',
        embed_same_as_chat: false,
        embed_base_url: 'https://integrate.api.nvidia.com/v1/embeddings/',
        embed_api_key: embedKey,
        embed_model: 'nvidia/nemotron-3.5-embed-8b',
      },
    })
    expect(putRes.status).toBe(200)

    const res = await callApi(w.base, 'POST', '/api/settings/test-ai', {
      cookie,
      body: { targets: ['embed'] },
    })
    expect(res.status).toBe(200)
    expect(res.json.ok).toBe(true)
    const r = res.json.data.embed
    expect(r.ok).toBe(true)
    expect(r.httpStatus).toBe(200)
    expect(r.dim).toBe(4)
    expect(r.dimension).toBe(4)
    expect(r.targetUrl).toBe('https://integrate.api.nvidia.com/v1/embeddings')
    expect(r.keySource).toBe('stored')
    expect(typeof r.latencyMs).toBe('number')
    expect(typeof r.ms).toBe('number')
    expect(r.errorDetail).toBe('')
    expect(String(r)).not.toContain(embedKey)

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe('https://integrate.api.nvidia.com/v1/embeddings')
    // 第一次保持最简标准体：字符串 input，无任何扩展字段
    expect(calls[0].body).toEqual({
      model: 'nvidia/nemotron-3.5-embed-8b',
      input: '测试连通',
    })
    expect(calls[0].auth).toBe(`Bearer ${embedKey}`)
    // 自动重试带上 input_type=passage
    expect(calls[1].body).toEqual({
      model: 'nvidia/nemotron-3.5-embed-8b',
      input: ['测试连通'],
      input_type: 'passage',
    })
    expect(calls[1].auth).toBe(`Bearer ${embedKey}`)
  })

  it('重试仍失败时返回截断脱敏的 errorDetail 与 httpStatus', async () => {
    const w = await createWorld()
    const cookie = await loginAdmin(w.base)
    const embedKey = 'nvapi-SECRET-TO-SCRUB-5555'
    const longBody = JSON.stringify({
      error: {
        message: `invalid input for key ${embedKey} ` + 'x'.repeat(400),
      },
    })
    w.mockFetch = (async () => textResponse(401, longBody)) as unknown as typeof fetch
    const putRes = await callApi(w.base, 'PUT', '/api/settings', {
      cookie,
      body: {
        chat_base_url: 'http://chat.local/v1',
        chat_api_key: 'sk-chat-key',
        chat_model: 'chat-m',
        embed_same_as_chat: false,
        embed_base_url: 'https://integrate.api.nvidia.com/v1',
        embed_api_key: embedKey,
        embed_model: 'nvidia/nemotron-3.5-embed-8b',
      },
    })
    expect(putRes.status).toBe(200)
    const res = await callApi(w.base, 'POST', '/api/settings/test-ai', {
      cookie,
      body: { targets: ['embed'] },
    })
    expect(res.status).toBe(200)
    const r = res.json.data.embed
    expect(r.ok).toBe(false)
    expect(r.httpStatus).toBe(401)
    expect(typeof r.errorDetail).toBe('string')
    expect(r.errorDetail.length).toBeGreaterThan(0)
    expect(r.errorDetail.length).toBeLessThanOrEqual(240)
    expect(r.errorDetail).toContain('invalid input')
    expect(r.errorDetail).not.toContain(embedKey)
    expect(String(r.error)).not.toContain(embedKey)
  })
})

// ==================== 3) reindex 同样兼容 NVIDIA 非对称向量模型 ====================

describe('NVIDIA 非对称向量模型兼容 · reindex', () => {
  it('批量向量化首个请求报 input_type 时自动重试 passage 并成功落库', async () => {
    const dataDir = makeTempDir('tv-reindex-compat')
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    const secretKey = loadOrCreateSecretKey(dataDir)
    servers.push({ server: { close: (cb?: any) => cb && cb() } as any, db })
    db.prepare(
      `UPDATE app_settings SET chat_base_url = ?, chat_api_key_enc = ?, chat_model = ?,
         embed_same_as_chat = 0, embed_base_url = ?, embed_api_key_enc = ?, embed_model = ? WHERE id = 1`,
    ).run(
      'http://chat.local/v1',
      '',
      'chat-m',
      'https://integrate.api.nvidia.com/v1',
      '',
      'nvidia/nemotron-3.5-embed-8b',
    )
    // 用真实密钥加密存储
    const { encryptSecret } = await import('../src/auth/crypto.js')
    db.prepare(`UPDATE app_settings SET embed_api_key_enc = ? WHERE id = 1`).run(
      encryptSecret('nvapi-reindex-key-0001', secretKey),
    )
    const space = db.prepare(`SELECT id FROM mount_spaces WHERE code = 'manual_public'`).get() as any
    const chunks = chunkMarkdown({
      title: '测试文档',
      contentMd: '# 标题\n\n差旅住宿费标准为每晚 500 元。',
      relPath: 'test.md',
      mtimeDate: '2026-12-16',
    })
    insertDocumentWithChunks(db, {
      space_id: Number(space.id),
      title: '测试文档',
      category: '通用',
      source_path: 'test.md',
      file_mtime_date: '2026-12-16',
      content_md: '# 标题\n\n差旅住宿费标准为每晚 500 元。',
      content_hash: 'hash-test-1',
      chunks,
    } as any)

    const calls: Array<{ url: string; body: any; auth: string }> = []
    const fetchImpl = (async (url: any, init: any) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({
        url: String(url),
        body,
        auth: String(init?.headers?.Authorization ?? init?.headers?.authorization ?? ''),
      })
      if (!body.input_type) {
        return textResponse(400, JSON.stringify({ message: "input_type is required for asymmetric models" }))
      }
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)]
      return jsonResponse(200, {
        data: inputs.map((_t, i) => ({ index: i, embedding: [0.1, 0.2, 0.3] })),
      })
    }) as unknown as typeof fetch

    const result = await reindexKnowledgeBase(db, {
      fetchImpl,
      secretKey,
      dataDir,
      nowMs: () => 1_760_000_000_000,
    })
    expect(result.totalChunks).toBeGreaterThan(0)
    expect(result.updatedChunks).toBe(result.totalChunks)
    expect(result.dimension).toBe(3)
    expect(result.model).toBe('nvidia/nemotron-3.5-embed-8b')
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls[0].url).toBe('https://integrate.api.nvidia.com/v1/embeddings')
    expect(calls[0].auth).toBe('Bearer nvapi-reindex-key-0001')
    expect(calls[0].body.input_type).toBeUndefined()
    expect(calls[0].body).toEqual({
      model: 'nvidia/nemotron-3.5-embed-8b',
      input: expect.any(Array),
    })
    expect(calls[1].body.input_type).toBe('passage')
    const row = db.prepare(`SELECT embed_dim, embedding FROM kb_chunks LIMIT 1`).get() as any
    expect(Number(row.embed_dim)).toBe(3)
    expect(row.embedding).toBeTruthy()
  })
})
