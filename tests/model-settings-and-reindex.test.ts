import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import Database from 'better-sqlite3'
import { decryptSecret, isEncryptedSecret, loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { hybridSearch } from '../src/kb/hybrid-search.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { float32ToBase64 } from '../src/kb/vector.js'
import { ensureInitialAdmin, getManualPublicSpace, openDatabase, type Db } from '../src/ledger/db.js'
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

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-model-settings')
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
  opts: { cookie?: string; body?: any } = {},
): Promise<ApiResponse> {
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
  opts: { canViewFinance?: number } = {},
): Promise<{ id: number; cookie: string }> {
  const password = 'member123'
  const res = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username,
      password,
      display_name: `成员-${username}`,
      is_admin: 0,
      can_view_finance: opts.canViewFinance ?? 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 1,
      can_manage_kb: 1,
      space_ids: [],
    },
  })
  expect(res.status).toBe(200)
  return { id: Number(res.json?.data?.id), cookie: await login(w.base, username, password) }
}

const SECRET_CHAT = 'sk-chat-SECRET-1111'
const SECRET_VISION = 'sk-vis-SECRET-2222'
const SECRET_EMBED = 'sk-emb-SECRET-3333'

const DECOUPLED_SETTINGS = {
  chat_base_url: 'http://mock-a.local/v1',
  chat_api_key: SECRET_CHAT,
  chat_model: 'chat-model-A',
  vision_same_as_chat: false,
  vision_base_url: 'http://mock-b.local/v1',
  vision_api_key: SECRET_VISION,
  vision_model: 'vision-model-B',
  embed_same_as_chat: false,
  embed_base_url: 'http://mock-c.local/v1',
  embed_api_key: SECRET_EMBED,
  embed_model: 'embed-model-C',
}

interface CapturedCall {
  url: string
  headers: Record<string, string>
  body: any
}

function recorderFetch(opts: {
  embedDim?: number
  failModels?: Set<string>
  throwModels?: Set<string>
} = {}): { calls: CapturedCall[]; fetchImpl: typeof fetch } {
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
    calls.push({ url, headers, body })
    const model = String(body?.model ?? '')
    if (opts.throwModels && opts.throwModels.has(model)) {
      throw new Error(`网络连接中断 ${headers.Authorization ?? ''}`)
    }
    if (opts.failModels && opts.failModels.has(model)) {
      return { ok: false, status: 500, text: async () => 'mock server error' }
    }
    if (url.endsWith('/embeddings')) {
      const dim = opts.embedDim ?? 6
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ index: 0, embedding: new Array(dim).fill(0.25) }] }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ id: 'mock-ok' }) }
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function decodeFloat32(blob: Buffer): number[] {
  const out: number[] = []
  for (let i = 0; i + 4 <= blob.byteLength; i += 4) out.push(blob.readFloatLE(i))
  return out
}

function l2Norm(values: number[]): number {
  return Math.sqrt(values.reduce((sum, v) => sum + v * v, 0))
}

describe('model-settings · 三组模型独立配置与密钥加密', () => {
  it('PUT /api/settings 分别保存三组 baseURL/密钥/模型，密文落库，GET 仅返回掩码', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')

    const putRes = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_SETTINGS,
    })
    expect(putRes.status).toBe(200)
    expect(putRes.json?.ok).toBe(true)
    const data = putRes.json?.data ?? {}
    expect(data.chat_base_url).toBe('http://mock-a.local/v1')
    expect(data.vision_base_url).toBe('http://mock-b.local/v1')
    expect(data.embed_base_url).toBe('http://mock-c.local/v1')
    expect(data.vision_same_as_chat).toBe(false)
    expect(data.embed_same_as_chat).toBe(false)
    expect(data.chat_model).toBe('chat-model-A')
    expect(data.vision_model).toBe('vision-model-B')
    expect(data.embed_model).toBe('embed-model-C')
    expect(data.chat_api_key_set).toBe(true)
    expect(data.vision_api_key_set).toBe(true)
    expect(data.embed_api_key_set).toBe(true)
    expect(String(data.chat_api_key_masked)).toContain('****')
    expect(String(data.vision_api_key_masked)).toContain('****')
    expect(String(data.embed_api_key_masked)).toContain('****')
    expect(String(data.chat_api_key_masked)).not.toContain(SECRET_CHAT)
    expect(String(data.vision_api_key_masked)).not.toContain(SECRET_VISION)
    expect(String(data.embed_api_key_masked)).not.toContain(SECRET_EMBED)
    expect(putRes.text).not.toContain(SECRET_CHAT)
    expect(putRes.text).not.toContain(SECRET_VISION)
    expect(putRes.text).not.toContain(SECRET_EMBED)
    expect(data.chat_api_key_enc).toBeUndefined()
    expect(data.api_key_enc).toBeUndefined()

    // 数据库原始列：三组密文 + 旧列兼容同步
    const row = w.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(isEncryptedSecret(row.chat_api_key_enc)).toBe(true)
    expect(isEncryptedSecret(row.vision_api_key_enc)).toBe(true)
    expect(isEncryptedSecret(row.embed_api_key_enc)).toBe(true)
    expect(decryptSecret(row.chat_api_key_enc, w.secretKey)).toBe(SECRET_CHAT)
    expect(decryptSecret(row.vision_api_key_enc, w.secretKey)).toBe(SECRET_VISION)
    expect(decryptSecret(row.embed_api_key_enc, w.secretKey)).toBe(SECRET_EMBED)
    expect(isEncryptedSecret(row.api_key_enc)).toBe(true)
    expect(decryptSecret(row.api_key_enc, w.secretKey)).toBe(SECRET_CHAT)
    expect(row.base_url).toBe('http://mock-a.local/v1')
    expect(String(row.chat_api_key_enc)).not.toContain(SECRET_CHAT)
    expect(String(row.vision_api_key_enc)).not.toContain(SECRET_VISION)
    expect(String(row.embed_api_key_enc)).not.toContain(SECRET_EMBED)

    // GET 仅返回掩码，不泄漏明文或密文
    const getRes = await api(w.base, 'GET', '/api/settings', { cookie: adminCookie })
    expect(getRes.status).toBe(200)
    expect(getRes.text).not.toContain(SECRET_CHAT)
    expect(getRes.text).not.toContain(SECRET_VISION)
    expect(getRes.text).not.toContain(SECRET_EMBED)
    expect(getRes.text).not.toContain(String(row.chat_api_key_enc))
    expect(getRes.text).not.toContain(String(row.vision_api_key_enc))
    expect(getRes.text).not.toContain(String(row.embed_api_key_enc))
    const g = getRes.json?.data ?? {}
    expect(String(g.chat_api_key_masked)).toContain('****')
    expect(String(g.vision_api_key_masked)).toContain('****')
    expect(String(g.embed_api_key_masked)).toContain('****')
    expect(g.chat_api_key_enc).toBeUndefined()
    expect(g.vision_api_key_enc).toBeUndefined()
    expect(g.embed_api_key_enc).toBeUndefined()
    expect(g.api_key_enc).toBeUndefined()

    // SQLite 主文件与 WAL 均不含任何明文密钥
    w.db.pragma('wal_checkpoint(TRUNCATE)')
    const dbBytes = readFileSync(w.dbPath).toString('utf8')
    for (const secret of [SECRET_CHAT, SECRET_VISION, SECRET_EMBED]) {
      expect(dbBytes).not.toContain(secret)
    }
    const walPath = `${w.dbPath}-wal`
    if (existsSync(walPath)) {
      const walBytes = readFileSync(walPath).toString('utf8')
      for (const secret of [SECRET_CHAT, SECRET_VISION, SECRET_EMBED]) {
        expect(walBytes).not.toContain(secret)
      }
    }
  })

  it('旧库迁移：补齐会话 view_as_user_id 与三模型设置新列并复制旧配置', () => {
    const dataDir = makeTempDir('tv-legacy-migrate')
    const dbPath = join(dataDir, 'legacy.sqlite')
    const legacy = new Database(dbPath)
    legacy.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        can_view_finance INTEGER NOT NULL DEFAULT 0,
        can_view_all_quotes INTEGER NOT NULL DEFAULT 0,
        can_edit_ledger INTEGER NOT NULL DEFAULT 1,
        can_manage_kb INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        must_change_pwd INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE sessions (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE app_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        base_url TEXT NOT NULL DEFAULT '',
        api_key_enc TEXT NOT NULL DEFAULT '',
        chat_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-32B-Instruct',
        vision_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-VL-72B-Instruct',
        embed_model TEXT NOT NULL DEFAULT 'BAAI/bge-m3',
        similarity_threshold REAL NOT NULL DEFAULT 0.52,
        max_ocr_pages_per_file INTEGER NOT NULL DEFAULT 20,
        daily_ocr_page_budget INTEGER NOT NULL DEFAULT 200,
        ocr_pages_today INTEGER NOT NULL DEFAULT 0,
        ocr_budget_date TEXT NOT NULL DEFAULT '',
        ar_aging_alert_days INTEGER NOT NULL DEFAULT 60,
        scan_interval_min INTEGER NOT NULL DEFAULT 3,
        webhook_type TEXT NOT NULL DEFAULT 'none',
        webhook_url_enc TEXT NOT NULL DEFAULT '',
        remind_hour INTEGER NOT NULL DEFAULT 9,
        updated_at INTEGER NOT NULL
      );
    `)
    legacy
      .prepare(
        `INSERT INTO app_settings (id, base_url, api_key_enc, chat_model, vision_model, embed_model, updated_at)
         VALUES (1, 'http://legacy.local/v1', 'legacy-cipher-text', 'legacy-chat', 'legacy-vision', 'legacy-embed', 1700000000000)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, created_at)
         VALUES ('legacy_admin', '旧管理员', 'hash', 1700000000000)`,
      )
      .run()
    legacy
      .prepare(
        `INSERT INTO sessions (token, user_id, expires_at, created_at)
         VALUES ('legacy-session', 1, 9900000000000, 1700000000000)`,
      )
      .run()
    legacy.close()

    const migrated = openDatabase(dbPath)
    try {
      const sessionCols = (
        migrated.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(sessionCols).toContain('view_as_user_id')
      const sessionRow = migrated
        .prepare(`SELECT view_as_user_id FROM sessions WHERE token = 'legacy-session'`)
        .get() as any
      expect(sessionRow.view_as_user_id).toBe('')

      const settingCols = (
        migrated.prepare(`PRAGMA table_info(app_settings)`).all() as Array<{ name: string }>
      ).map((c) => c.name)
      for (const col of [
        'chat_base_url',
        'chat_api_key_enc',
        'vision_same_as_chat',
        'vision_base_url',
        'vision_api_key_enc',
        'embed_same_as_chat',
        'embed_base_url',
        'embed_api_key_enc',
      ]) {
        expect(settingCols).toContain(col)
      }
      const settingRow = migrated.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
      expect(settingRow.chat_base_url).toBe('http://legacy.local/v1')
      expect(settingRow.chat_api_key_enc).toBe('legacy-cipher-text')
      expect(Number(settingRow.vision_same_as_chat)).toBe(1)
      expect(Number(settingRow.embed_same_as_chat)).toBe(1)
    } finally {
      migrated.close()
    }
  })

  it('普通成员与财务成员访问设置均 403，me 等响应不含密钥', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const save = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_SETTINGS,
    })
    expect(save.status).toBe(200)

    const member = await createMember(w, adminCookie, 'member_settings', { canViewFinance: 0 })
    const finance = await createMember(w, adminCookie, 'finance_settings', { canViewFinance: 1 })

    for (const [label, cookie] of [
      ['普通成员', member.cookie],
      ['财务成员', finance.cookie],
    ] as const) {
      const getRes = await api(w.base, 'GET', '/api/settings', { cookie })
      expect(getRes.status, label).toBe(403)
      expect(getRes.text).not.toContain(SECRET_CHAT)
      expect(getRes.text).not.toContain(SECRET_VISION)
      expect(getRes.text).not.toContain(SECRET_EMBED)
      const putRes = await api(w.base, 'PUT', '/api/settings', {
        cookie,
        body: { ar_aging_alert_days: 7, chat_api_key: 'sk-member-should-not-save' },
      })
      expect(putRes.status, label).toBe(403)
      expect(putRes.text).not.toContain(SECRET_CHAT)
      expect(putRes.text).not.toContain('sk-member-should-not-save')
      const meRes = await api(w.base, 'GET', '/api/auth/me', { cookie })
      expect(meRes.status, label).toBe(200)
      expect(meRes.text).not.toContain(SECRET_CHAT)
      expect(meRes.text).not.toContain(SECRET_VISION)
      expect(meRes.text).not.toContain(SECRET_EMBED)
    }
    const adminMe = await api(w.base, 'GET', '/api/auth/me', { cookie: adminCookie })
    expect(adminMe.status).toBe(200)
    expect(adminMe.text).not.toContain(SECRET_CHAT)
    expect(adminMe.text).not.toContain(SECRET_VISION)
    expect(adminMe.text).not.toContain(SECRET_EMBED)

    // 设置未被越权修改
    const row = w.db.prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`).get() as any
    expect(Number(row.ar_aging_alert_days)).toBe(60)
  })
})

describe('model-settings · 三路连通测试 /api/settings/test-ai', () => {
  it('共用对话配置时 vision/embed 复用 chat 地址与密钥，仍使用各自模型名', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_SETTINGS,
    })
    expect(saved.status).toBe(200)
    const shared = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { vision_same_as_chat: true, embed_same_as_chat: true },
    })
    expect(shared.status).toBe(200)

    const rec = recorderFetch({ embedDim: 6 })
    w.mockFetch = rec.fetchImpl
    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: {},
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    for (const key of ['chat', 'vision', 'embed']) {
      expect(data[key]?.ok, `${key}.ok`).toBe(true)
      expect(typeof data[key]?.ms, `${key}.ms`).toBe('number')
    }
    expect(data.chat.model).toBe('chat-model-A')
    expect(data.vision.model).toBe('vision-model-B')
    expect(data.embed.model).toBe('embed-model-C')
    expect(data.embed.dimension).toBe(6)
    expect(res.text).not.toContain(SECRET_CHAT)
    expect(res.text).not.toContain(SECRET_VISION)
    expect(res.text).not.toContain(SECRET_EMBED)

    expect(rec.calls.length).toBe(3)
    const chatReq = rec.calls.find((c) => c.body?.model === 'chat-model-A')
    const visionReq = rec.calls.find((c) => c.body?.model === 'vision-model-B')
    const embedReq = rec.calls.find((c) => c.body?.model === 'embed-model-C')
    expect(chatReq).toBeTruthy()
    expect(visionReq).toBeTruthy()
    expect(embedReq).toBeTruthy()
    expect(chatReq!.url).toBe('http://mock-a.local/v1/chat/completions')
    expect(chatReq!.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)
    expect(visionReq!.url).toBe('http://mock-a.local/v1/chat/completions')
    expect(visionReq!.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)
    expect(embedReq!.url).toBe('http://mock-a.local/v1/embeddings')
    expect(embedReq!.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)

    // 关闭共用后三路分别命中各自 URL / Authorization / model
    const decoupled = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { vision_same_as_chat: false, embed_same_as_chat: false },
    })
    expect(decoupled.status).toBe(200)
    const rec2 = recorderFetch({ embedDim: 8 })
    w.mockFetch = rec2.fetchImpl
    const res2 = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: {},
    })
    expect(res2.status).toBe(200)
    const data2 = res2.json?.data ?? {}
    expect(data2.chat.ok).toBe(true)
    expect(data2.vision.ok).toBe(true)
    expect(data2.embed.ok).toBe(true)
    expect(data2.embed.dimension).toBe(8)
    expect(typeof data2.embed.ms).toBe('number')

    expect(rec2.calls.length).toBe(3)
    const chatReq2 = rec2.calls.find((c) => c.body?.model === 'chat-model-A')!
    const visionReq2 = rec2.calls.find((c) => c.body?.model === 'vision-model-B')!
    const embedReq2 = rec2.calls.find((c) => c.body?.model === 'embed-model-C')!
    expect(chatReq2.url).toBe('http://mock-a.local/v1/chat/completions')
    expect(chatReq2.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)
    expect(visionReq2.url).toBe('http://mock-b.local/v1/chat/completions')
    expect(visionReq2.headers.Authorization).toBe(`Bearer ${SECRET_VISION}`)
    expect(embedReq2.url).toBe('http://mock-c.local/v1/embeddings')
    expect(embedReq2.headers.Authorization).toBe(`Bearer ${SECRET_EMBED}`)
    expect(embedReq2.body.model).toBe('embed-model-C')

    // 未保存的 body 覆写：仅本次测试复用对话端点
    const rec3 = recorderFetch({ embedDim: 4 })
    w.mockFetch = rec3.fetchImpl
    const res3 = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: { vision_same_as_chat: true, embed_same_as_chat: true },
    })
    expect(res3.status).toBe(200)
    const visionReq3 = rec3.calls.find((c) => c.body?.model === 'vision-model-B')!
    const embedReq3 = rec3.calls.find((c) => c.body?.model === 'embed-model-C')!
    expect(visionReq3.url).toBe('http://mock-a.local/v1/chat/completions')
    expect(visionReq3.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)
    expect(embedReq3.url).toBe('http://mock-a.local/v1/embeddings')
    expect(embedReq3.headers.Authorization).toBe(`Bearer ${SECRET_CHAT}`)
    // 未保存的覆写不落库
    const row = w.db.prepare(`SELECT vision_same_as_chat, embed_same_as_chat FROM app_settings WHERE id = 1`).get() as any
    expect(Number(row.vision_same_as_chat)).toBe(0)
    expect(Number(row.embed_same_as_chat)).toBe(0)
  })

  it('某一路失败时该路 ok:false 并带错误信息，不泄漏密钥，其余两路仍成功', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: DECOUPLED_SETTINGS,
    })
    expect(saved.status).toBe(200)

    const rec = recorderFetch({ embedDim: 10, failModels: new Set(['vision-model-B']) })
    w.mockFetch = rec.fetchImpl
    const res = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: {},
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    expect(data.chat.ok).toBe(true)
    expect(data.vision.ok).toBe(false)
    expect(typeof data.vision.error).toBe('string')
    expect(String(data.vision.error).length).toBeGreaterThan(0)
    expect(String(data.vision.error)).not.toContain(SECRET_VISION)
    expect(data.embed.ok).toBe(true)
    expect(data.embed.dimension).toBe(10)
    expect(typeof data.embed.ms).toBe('number')
    expect(res.text).not.toContain(SECRET_CHAT)
    expect(res.text).not.toContain(SECRET_VISION)
    expect(res.text).not.toContain(SECRET_EMBED)

    // 网络抛错信息中的密钥同样被抹除
    const rec2 = recorderFetch({ embedDim: 10, throwModels: new Set(['vision-model-B']) })
    w.mockFetch = rec2.fetchImpl
    const res2 = await api(w.base, 'POST', '/api/settings/test-ai', {
      cookie: adminCookie,
      body: {},
    })
    expect(res2.status).toBe(200)
    const data2 = res2.json?.data ?? {}
    expect(data2.vision.ok).toBe(false)
    expect(String(data2.vision.error)).not.toContain(SECRET_VISION)
    expect(data2.chat.ok).toBe(true)
    expect(data2.embed.ok).toBe(true)

    // 旧接口 POST /api/settings/test 仍可用
    const rec3 = recorderFetch()
    w.mockFetch = rec3.fetchImpl
    const legacy = await api(w.base, 'POST', '/api/settings/test', {
      cookie: adminCookie,
      body: { type: 'chat' },
    })
    expect(legacy.status).toBe(200)
    expect(legacy.json?.data?.ok).toBe(true)
    expect(legacy.text).not.toContain(SECRET_CHAT)
  })
})

describe('reindex · POST /api/kb/reindex 向量索引重建', () => {
  it('普通成员与财务成员调用返回 403', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const member = await createMember(w, adminCookie, 'member_reindex', { canViewFinance: 0 })
    const finance = await createMember(w, adminCookie, 'finance_reindex', { canViewFinance: 1 })
    for (const [label, cookie] of [
      ['普通成员', member.cookie],
      ['财务成员', finance.cookie],
    ] as const) {
      const res = await api(w.base, 'POST', '/api/kb/reindex', { cookie, body: {} })
      expect(res.status, label).toBe(403)
      expect(res.json?.ok, label).toBe(false)
      expect(res.text).not.toContain(SECRET_EMBED)
    }
  })

  it('管理员重建索引：分批调用独立 embed 端点、刷新向量与 parse_cache、写审计并可被混合检索命中', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const embedModel = 'embed-v2'
    const embedBase = 'http://mock-embed.local/v1'
    const embedKey = 'sk-embed-REINDEX-9999'
    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        chat_base_url: 'http://mock-chat.local/v1',
        chat_api_key: 'sk-chat-REINDEX-0000',
        chat_model: 'chat-v2',
        embed_same_as_chat: false,
        embed_base_url: embedBase,
        embed_api_key: embedKey,
        embed_model: embedModel,
      },
    })
    expect(saved.status).toBe(200)

    const spaceId = Number(getManualPublicSpace(w.db).id)
    const seedNow = w.now
    const oldEmbedding = float32ToBase64(new Float32Array([1, 0, 0, 0]))
    const chunks = Array.from({ length: 18 }, (_, i) => ({
      chunk_index: i,
      heading_path: `# 章节 ${i}`,
      page_hint: '',
      content: `第 ${i} 条知识内容 token-${i}`,
      context_text: `第 ${i} 条知识内容 token-${i}`,
      segmented_text: `第 ${i} 条知识内容 token${i}`,
      embedding: oldEmbedding,
      embed_dim: 4,
    }))
    const docId = insertDocumentWithChunks(
      w.db,
      {
        space_id: spaceId,
        indexed_file_id: null,
        title: '重建索引测试文档',
        category: '测试',
        source_path: 'manual',
        file_mtime_date: '2026-01-01',
        content_md: '# 重建索引测试文档\n\n' + chunks.map((c) => c.content).join('\n'),
        content_hash: 'reindex-doc-hash',
        created_by: 'admin',
        chunks,
      },
      seedNow,
    )
    const chunkRowsBefore = w.db
      .prepare(`SELECT id, embedding, embed_dim, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
      .all(docId) as Array<{ id: number; embedding: Buffer; embed_dim: number; updated_at: number }>
    expect(chunkRowsBefore.length).toBe(18)
    expect(chunkRowsBefore.every((r) => Number(r.embed_dim) === 4)).toBe(true)
    const firstChunkId = Number(chunkRowsBefore[0].id)

    w.db
      .prepare(
        `INSERT INTO parse_cache (content_hash, parsed_md, ocr_pages, chunks_json, embed_model, updated_at)
         VALUES (?, ?, 0, ?, ?, ?)`,
      )
      .run(
        'reindex-cache-hash',
        '# 旧解析文本',
        JSON.stringify([{ chunk_index: 0, content: '旧切片', embedding: oldEmbedding, embed_dim: 4 }]),
        'old-embed-model',
        seedNow,
      )

    // 预热旧向量缓存（4 维）
    const primed = hybridSearch(w.db, {
      query: '',
      allowedSpaceIds: [spaceId],
      queryVector: [1, 0, 0, 0],
      limit: 2,
    })
    expect(primed.length).toBeGreaterThan(0)

    const embedCalls: CapturedCall[] = []
    w.mockFetch = (async (input: any, init: any = {}) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input)
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k] = String(v)
      const parsed = JSON.parse(String(init?.body ?? '{}'))
      embedCalls.push({ url, headers, body: parsed })
      const inputs: string[] = Array.isArray(parsed.input) ? parsed.input.map(String) : []
      const vectors = inputs.map((text) => {
        const m = /token-(\d+)/.exec(text)
        const idx = m ? Number(m[1]) : -1
        const vec = new Array(8).fill(0)
        if (idx === 0) vec[0] = 1
        else vec[1] = 1
        return vec
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: vectors.map((embedding, index) => ({ index, embedding })),
        }),
      }
    }) as unknown as typeof fetch

    const res = await api(w.base, 'POST', '/api/kb/reindex', {
      cookie: adminCookie,
      body: {},
    })
    expect(res.status).toBe(200)
    const data = res.json?.data ?? {}
    expect(data.totalChunks).toBe(18)
    expect(data.updatedChunks).toBe(18)
    expect(data.dimension).toBe(8)
    expect(data.model).toBe(embedModel)
    expect(typeof data.ms).toBe('number')
    expect(data.batches).toBe(2)
    expect(res.text).not.toContain(embedKey)

    // 分批请求：2 批共 18 条，均命中独立 embed 地址 + Bearer + 模型名
    expect(embedCalls.length).toBe(2)
    let totalInputs = 0
    for (const call of embedCalls) {
      expect(call.url).toBe(`${embedBase}/embeddings`)
      expect(call.headers.Authorization).toBe(`Bearer ${embedKey}`)
      expect(call.body.model).toBe(embedModel)
      expect(Array.isArray(call.body.input)).toBe(true)
      totalInputs += call.body.input.length
    }
    expect(totalInputs).toBe(18)

    // 切片向量与维度更新，向量为 L2 归一化
    const chunkRowsAfter = w.db
      .prepare(`SELECT id, embedding, embed_dim, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
      .all(docId) as Array<{ id: number; embedding: Buffer; embed_dim: number; updated_at: number }>
    expect(chunkRowsAfter.length).toBe(18)
    for (const row of chunkRowsAfter) {
      expect(Number(row.embed_dim)).toBe(8)
      expect(row.embedding.byteLength).toBe(8 * 4)
      const vec = decodeFloat32(row.embedding)
      expect(vec.length).toBe(8)
      expect(l2Norm(vec)).toBeCloseTo(1, 4)
    }
    const firstVec = decodeFloat32(chunkRowsAfter[0].embedding)
    expect(firstVec[0]).toBeCloseTo(1, 5)
    expect(firstVec[1]).toBeCloseTo(0, 5)

    // parse_cache：模型更新、旧 chunks_json 清空、parsed_md 保留
    const cacheRow = w.db
      .prepare(`SELECT * FROM parse_cache WHERE content_hash = ?`)
      .get('reindex-cache-hash') as any
    expect(cacheRow).toBeTruthy()
    expect(cacheRow.embed_model).toBe(embedModel)
    expect(JSON.parse(String(cacheRow.chunks_json))).toEqual([])
    expect(cacheRow.parsed_md).toBe('# 旧解析文本')

    // 审计日志新增 reindex_kb
    const audit = w.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'reindex_kb' ORDER BY id DESC LIMIT 1`)
      .get() as any
    expect(audit).toBeTruthy()
    expect(audit.username).toBe('admin')
    expect(audit.target_type).toBe('kb_chunks')
    const snapshot = JSON.parse(String(audit.snapshot_json))
    expect(snapshot.model).toBe(embedModel)
    expect(snapshot.updatedChunks).toBe(18)
    expect(snapshot.dimension).toBe(8)

    // 缓存已刷新：用新 8 维 queryVector 命中新向量
    const hits = hybridSearch(w.db, {
      query: '',
      allowedSpaceIds: [spaceId],
      queryVector: [1, 0, 0, 0, 0, 0, 0, 0],
      limit: 1,
    })
    expect(hits.length).toBe(1)
    expect(hits[0].chunk_id).toBe(firstChunkId)
  })

  it('向量模型未配置或 mock 失败时返回 400 中文错误且不崩溃', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    // 默认配置下没有任何 API Key
    const unconfigured = await api(w.base, 'POST', '/api/kb/reindex', {
      cookie: adminCookie,
      body: {},
    })
    expect(unconfigured.status).toBe(400)
    expect(unconfigured.json?.ok).toBe(false)
    expect(String(unconfigured.json?.error ?? '')).toMatch(/向量模型|未配置/)

    const saved = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        embed_same_as_chat: false,
        embed_base_url: 'http://mock-embed-fail.local/v1',
        embed_api_key: embedKeyFixture(),
        embed_model: 'embed-fail-model',
      },
    })
    expect(saved.status).toBe(200)

    const spaceId = Number(getManualPublicSpace(w.db).id)
    const docId = insertDocumentWithChunks(w.db, {
      space_id: spaceId,
      indexed_file_id: null,
      title: '失败场景文档',
      category: '测试',
      source_path: 'manual',
      file_mtime_date: '2026-01-01',
      content_md: '# 失败场景文档\n\n内容 token-0',
      content_hash: 'fail-doc-hash',
      created_by: 'admin',
      chunks: [
        {
          chunk_index: 0,
          heading_path: '# 失败场景文档',
          page_hint: '',
          content: '内容 token-0',
          context_text: '内容 token-0',
          segmented_text: '内容 token0',
          embedding: float32ToBase64(new Float32Array([1, 0, 0, 0])),
          embed_dim: 4,
        },
      ],
    })
    w.mockFetch = (async () => ({
      ok: false,
      status: 503,
      text: async () => 'upstream unavailable',
    })) as unknown as typeof fetch
    const failed = await api(w.base, 'POST', '/api/kb/reindex', {
      cookie: adminCookie,
      body: {},
    })
    expect(failed.status).toBe(400)
    expect(failed.json?.ok).toBe(false)
    expect(String(failed.json?.error ?? '')).toMatch(/向量模型|503/)
    // 失败后旧切片未被破坏
    const chunk = w.db.prepare(`SELECT embed_dim FROM kb_chunks WHERE doc_id = ?`).get(docId) as any
    expect(Number(chunk.embed_dim)).toBe(4)
  })
})

function embedKeyFixture(): string {
  return 'sk-embed-FAIL-5555'
}
