import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { hashPassword } from '../src/auth/password.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { canAccessDepartment, listDepartments } from '../src/departments/service.js'
import { parseBufferToMarkdown } from '../src/ingest-fs/parser.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

// ==================== 临时目录与库工具（逐个文件清理，不使用递归删除命令） ====================

const tempDirs: string[] = []
const openDbs: Db[] = []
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

function trackDb(db: Db): Db {
  openDbs.push(db)
  return db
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
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function writeFileAt(root: string, rel: string, content: string | Buffer): string {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

// ==================== 最小 PDF 夹具（缺字页需 OCR） ====================

function buildPdf(pageContents: Array<string | null>): Buffer {
  const objs: string[] = []
  const n = pageContents.length
  objs.push('<< /Type /Catalog /Pages 2 0 R >>')
  const kids: string[] = []
  for (let i = 0; i < n; i++) kids.push(`${4 + i * 2} 0 R`)
  objs.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`)
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  for (let i = 0; i < n; i++) {
    const body = pageContents[i] ?? ''
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    )
    objs.push(`<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`)
  }
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`
  }
  const xrefPos = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

// ==================== 服务端测试夹具（零外网） ====================

interface World {
  db: Db
  dataDir: string
  server: ServerType.Server
  base: string
  now: number
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-v6')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const w: World = {
    db,
    dataDir,
    server: null as any,
    base: '',
    now: 1_760_000_000_000,
  }
  const offline = (async () => {
    throw new Error('测试环境禁止访问真实外网')
  }) as unknown as typeof fetch
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
    fetchImpl: offline,
    nowMs: () => w.now,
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

function insertSpace(
  db: Db,
  input: { code: string; name: string; hostPath: string; mode?: string; allowOcr?: number; indexMode?: string },
): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
       VALUES (?, ?, ?, '', ?, 'contract,invoice,payment,quote,expiration', ?, 1, 0, ?, ?, 1, 1)`,
    )
    .run(input.code, input.name, input.hostPath, input.mode ?? 'kb_only', input.allowOcr ?? 1, Date.now(), input.indexMode ?? 'full_rag')
  return Number(info.lastInsertRowid)
}

// 模拟旧版数据库：users 无 primary_department_id，app_settings 无新限流列
function createLegacyDb(dbPath: string): void {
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
    CREATE TABLE app_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      base_url TEXT NOT NULL DEFAULT 'https://api.siliconflow.cn/v1',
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
  legacy.close()
}

function columnNames(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

// ==================== 需求 4：解除 200 份识别上限（可配置） ====================

describe('V6 · 识别上限可配置化', () => {
  it('app_settings 新列默认值与旧库幂等迁移（daily_ocr_page_budget=2000 / 入账上限 0 / 并发 3）', () => {
    const db = trackDb(openDatabase(':memory:'))
    const s = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(s.daily_ocr_page_budget).toBe(2000)
    expect(s.max_ledger_ingest_per_scan).toBe(0)
    expect(s.ocr_concurrency).toBe(3)
    expect(s.max_ocr_pages_per_file).toBe(20)
    expect(columnNames(db, 'users').has('primary_department_id')).toBe(true)

    // 旧库：缺列自动补齐且不丢现有值
    const dir = makeTempDir('tv-v6-legacy')
    const dbPath = join(dir, 'legacy.sqlite')
    createLegacyDb(dbPath)
    const migrated = trackDb(openDatabase(dbPath))
    expect(columnNames(migrated, 'users').has('primary_department_id')).toBe(true)
    const cols = columnNames(migrated, 'app_settings')
    expect(cols.has('max_ledger_ingest_per_scan')).toBe(true)
    expect(cols.has('ocr_concurrency')).toBe(true)
    const row = migrated.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(row.daily_ocr_page_budget).toBe(2000)
    expect(row.max_ledger_ingest_per_scan).toBe(0)
    expect(row.ocr_concurrency).toBe(3)
  })

  it('每日预算与单文件上限为 0 时视为不限制（全部缺字页均 OCR）', async () => {
    const db = trackDb(openDatabase(':memory:'))
    db.prepare(`UPDATE app_settings SET daily_ocr_page_budget = 0, max_ocr_pages_per_file = 0 WHERE id = 1`).run()
    const pdf = buildPdf([null, null, null])
    let visionCalls = 0
    const res = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'unlimited.pdf',
      allowCloudOcr: true,
      today: '2025-04-02',
      nowMs: 1_744_000_000_000,
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        visionCalls++
        return `OCR文本-${visionCalls}`
      },
    })
    expect(res.status).toBe('indexed')
    expect(res.ocrPagesUsed).toBe(3)
    expect(visionCalls).toBe(3)
    expect(res.errorMsg ?? '').toBe('')
    // 累计写回不受 0 影响
    const s = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(s.ocr_pages_today).toBe(3)
    expect(s.ocr_budget_date).toBe('2025-04-02')
  })

  it('正数预算熔断行为保持兼容（单文件上限 2 / 每日剩余 1 页）', async () => {
    const db = trackDb(openDatabase(':memory:'))
    db.prepare(`UPDATE app_settings SET max_ocr_pages_per_file = 2 WHERE id = 1`).run()
    const pdf = buildPdf([null, null, null])
    let calls = 0
    const capped = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'capped.pdf',
      allowCloudOcr: true,
      today: '2025-04-03',
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        calls++
        return `OCR-${calls}`
      },
    })
    expect(capped.status).toBe('ocr_capped')
    expect(capped.ocrPagesUsed).toBe(2)
    expect(calls).toBe(2)
    expect(String(capped.errorMsg ?? '')).toContain('超出单文件识字页数上限')

    const db2 = trackDb(openDatabase(':memory:'))
    db2
      .prepare(
        `UPDATE app_settings SET daily_ocr_page_budget = 5, max_ocr_pages_per_file = 20, ocr_pages_today = 4, ocr_budget_date = '2025-04-04' WHERE id = 1`,
      )
      .run()
    let calls2 = 0
    const budgetCapped = await parseBufferToMarkdown(pdf, {
      db: db2,
      relPath: 'budget.pdf',
      allowCloudOcr: true,
      today: '2025-04-04',
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        calls2++
        return `OCR2-${calls2}`
      },
    })
    expect(budgetCapped.status).toBe('ocr_capped')
    expect(budgetCapped.ocrPagesUsed).toBe(1)
    expect(calls2).toBe(1)
    expect(String(budgetCapped.errorMsg ?? '')).toContain('超出每日总识字页数预算')
  })

  it('settings API 读写 max_ledger_ingest_per_scan / ocr_concurrency 并校验范围', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')

    const got = await api(w.base, 'GET', '/api/settings', { cookie: adminCookie })
    expect(got.status).toBe(200)
    expect(got.json.data.daily_ocr_page_budget).toBe(2000)
    expect(got.json.data.max_ledger_ingest_per_scan).toBe(0)
    expect(got.json.data.ocr_concurrency).toBe(3)

    const put = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { maxLedgerIngestPerScan: 5, ocrConcurrency: 8 },
    })
    expect(put.status).toBe(200)
    expect(put.json.data.max_ledger_ingest_per_scan).toBe(5)
    expect(put.json.data.ocr_concurrency).toBe(8)
    const row = w.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(row.max_ledger_ingest_per_scan).toBe(5)
    expect(row.ocr_concurrency).toBe(8)
    const audit = w.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'update_settings' ORDER BY id DESC LIMIT 1`)
      .get() as any
    expect(audit.summary).toContain('max_ledger_ingest_per_scan')
    expect(audit.summary).toContain('ocr_concurrency')

    // 0 = 不限制可写回；并发度 1..10 边界外一律 400
    const zero = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { max_ledger_ingest_per_scan: 0, ocr_concurrency: 1 },
    })
    expect(zero.status).toBe(200)
    expect(zero.json.data.max_ledger_ingest_per_scan).toBe(0)
    expect(zero.json.data.ocr_concurrency).toBe(1)

    const badCodes: Array<[string, any]> = [
      ['ocr_concurrency', 0],
      ['ocr_concurrency', 11],
      ['ocr_concurrency', 2.5],
      ['ocrConcurrency', 'abc'],
      ['max_ledger_ingest_per_scan', -1],
      ['max_ledger_ingest_per_scan', 1.5],
    ]
    for (const [key, value] of badCodes) {
      const bad = await api(w.base, 'PUT', '/api/settings', {
        cookie: adminCookie,
        body: { [key]: value },
      })
      expect(bad.status).toBe(400)
    }
  })

  it('scanner 应用单次入账上限（0=不限制）且知识库索引照常完成', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const mount = makeTempDir('tv-v6-ingest')
    for (const name of ['合同_a.md', '合同_b.md', '合同_c.md', '合同_d.md']) {
      writeFileAt(mount, name, `# ${name}\n合同金额 1000 元，发票号 FP-${name}`)
    }
    const spaceId = insertSpace(db, {
      code: 'v6_limit_space',
      name: 'V6 入账上限空间',
      hostPath: mount,
      mode: 'both',
    })
    db.prepare(`UPDATE app_settings SET max_ledger_ingest_per_scan = 2, ocr_concurrency = 4 WHERE id = 1`).run()

    const seen: string[] = []
    const res = await scanSpace(db, spaceId, {
      nowMs: 1_790_000_000_000,
      onLedgerCandidate: async (input) => {
        seen.push(input.relPath)
        return { draftId: seen.length }
      },
    })
    expect(res.errors).toBe(0)
    expect(seen.length).toBe(2)
    expect(res.indexed).toBe(4)
    const docs = db
      .prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE space_id = ?`)
      .get(spaceId) as any
    expect(docs.c).toBe(4)
    const indexedFiles = db
      .prepare(`SELECT COUNT(*) AS c FROM indexed_files WHERE space_id = ? AND status = 'indexed'`)
      .get(spaceId) as any
    expect(indexedFiles.c).toBe(4)

    // 0 = 不限制：全部候选项都进入台账识别
    const mount2 = makeTempDir('tv-v6-unlimited')
    for (const name of ['合同_e.md', '合同_f.md', '合同_g.md']) {
      writeFileAt(mount2, name, `# ${name}\n合同金额 2000 元，发票号 FP-${name}`)
    }
    const space2 = insertSpace(db, {
      code: 'v6_unlimited_space',
      name: 'V6 不限制空间',
      hostPath: mount2,
      mode: 'both',
    })
    db.prepare(`UPDATE app_settings SET max_ledger_ingest_per_scan = 0 WHERE id = 1`).run()
    const seen2: string[] = []
    const res2 = await scanSpace(db, space2, {
      nowMs: 1_790_000_100_000,
      onLedgerCandidate: async (input) => {
        seen2.push(input.relPath)
        return { draftId: seen2.length }
      },
    })
    expect(res2.errors).toBe(0)
    expect(seen2.length).toBe(3)
    expect(res2.indexed).toBe(3)
  })

  it('scanner 按 ocr_concurrency 调度解析：并发 1 与并发 4 结果一致，可用 ScanOptions 覆盖', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const mount = makeTempDir('tv-v6-conc')
    for (let i = 0; i < 6; i++) {
      writeFileAt(mount, `doc-${i}.md`, `# 文档 ${i}\n报销标准说明 ${i}`)
    }

    db.prepare(`UPDATE app_settings SET ocr_concurrency = 1, max_ledger_ingest_per_scan = 0 WHERE id = 1`).run()
    const seqSpace = insertSpace(db, {
      code: 'v6_seq',
      name: 'V6 顺序空间',
      hostPath: mount,
      mode: 'both',
    })
    const seqSeen: string[] = []
    const seq = await scanSpace(db, seqSpace, {
      nowMs: 1_790_000_200_000,
      onLedgerCandidate: async (input) => {
        seqSeen.push(input.relPath)
        return { draftId: seqSeen.length }
      },
    })
    expect(seq.errors).toBe(0)
    expect(seq.indexed).toBe(6)

    db.prepare(`UPDATE app_settings SET ocr_concurrency = 4 WHERE id = 1`).run()
    const parSpace = insertSpace(db, {
      code: 'v6_par',
      name: 'V6 并发空间',
      hostPath: mount,
      mode: 'both',
    })
    const parSeen: string[] = []
    const par = await scanSpace(db, parSpace, {
      nowMs: 1_790_000_300_000,
      onLedgerCandidate: async (input) => {
        parSeen.push(input.relPath)
        return { draftId: parSeen.length }
      },
    })
    expect(par.errors).toBe(0)
    expect(par.indexed).toBe(6)
    expect(par.processed).toBe(seq.processed)
    // 回调顺序与落库顺序保持稳定（按路径排序）
    expect(parSeen).toEqual(seqSeen)
    const parDocs = db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE space_id = ?`).get(parSpace) as any
    expect(parDocs.c).toBe(6)

    // ScanOptions 覆盖：并发度与入账上限
    const mount3 = makeTempDir('tv-v6-override')
    for (const name of ['合同_x.md', '合同_y.md', '合同_z.md']) {
      writeFileAt(mount3, name, `# ${name}\n合同条款说明`)
    }
    const ovSpace = insertSpace(db, {
      code: 'v6_override',
      name: 'V6 覆盖空间',
      hostPath: mount3,
      mode: 'both',
    })
    const ovSeen: string[] = []
    const ov = await scanSpace(db, ovSpace, {
      nowMs: 1_790_000_400_000,
      ocrConcurrency: 4,
      maxLedgerIngestPerScan: 1,
      onLedgerCandidate: async (input) => {
        ovSeen.push(input.relPath)
        return { draftId: ovSeen.length }
      },
    })
    expect(ov.errors).toBe(0)
    expect(ovSeen.length).toBe(1)
    expect(ov.indexed).toBe(3)
  })
})

// ==================== 需求 3：成员与部门权限一体化 API ====================

describe('V6 · 成员主部门与 4 档部门角色', () => {
  it('POST/PUT /api/users 写入主部门与部门角色并正确回显，GET /api/departments 立即生效', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const depts = listDepartments(w.db)
    const finance = depts.find((d) => d.code === 'finance')!
    const design = depts.find((d) => d.code === 'design')!

    const created = await api(w.base, 'POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: 'm_roles',
        password: 'member123',
        display_name: '角色成员',
        primaryDepartmentId: finance.id,
        departmentRoles: { [String(finance.id)]: 'lead', [String(design.id)]: 'read' },
      },
    })
    expect(created.status).toBe(200)
    const userId = Number(created.json.data.id)
    expect(created.json.data.primary_department_id).toBe(finance.id)
    expect(created.json.data.department_roles[String(finance.id)]).toBe('lead')
    expect(created.json.data.department_roles[String(design.id)]).toBe('read')

    // 主库落盘：users.primary_department_id + user_departments(can_edit_memory 同步)
    const userRow = w.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as any
    expect(userRow.primary_department_id).toBe(finance.id)
    const grants = w.db
      .prepare(`SELECT department_id, role, can_edit_memory FROM user_departments WHERE user_id = ? ORDER BY department_id`)
      .all(userId) as any[]
    expect(grants).toEqual([
      { department_id: finance.id, role: 'lead', can_edit_memory: 1 },
      { department_id: design.id, role: 'read', can_edit_memory: 0 },
    ])

    // 列表回显
    const list = await api(w.base, 'GET', '/api/users', { cookie: adminCookie })
    expect(list.status).toBe(200)
    const listed = list.json.data.find((u: any) => u.id === userId)
    expect(listed.primary_department_id).toBe(finance.id)
    expect(listed.department_roles[String(finance.id)]).toBe('lead')
    expect(listed.department_roles[String(design.id)]).toBe('read')

    // 成员视角：/api/auth/me 透出主部门；可见部门为 finance + design
    const memberCookie = await login(w.base, 'm_roles', 'member123')
    const me = await api(w.base, 'GET', '/api/auth/me', { cookie: memberCookie })
    expect(me.status).toBe(200)
    expect(me.json.data.user.primary_department_id).toBe(finance.id)
    const visible = await api(w.base, 'GET', '/api/departments', { cookie: memberCookie })
    expect(visible.status).toBe(200)
    expect(visible.json.data.map((d: any) => d.id).sort()).toEqual([finance.id, design.id].sort())

    // PUT：finance 降为 write，design 设为 none（删除授权行），主部门清空
    const updated = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: adminCookie,
      body: {
        department_roles: { [String(finance.id)]: 'write', [String(design.id)]: 'none' },
        primary_department_id: 0,
      },
    })
    expect(updated.status).toBe(200)
    expect(updated.json.data.primary_department_id).toBeNull()
    expect(updated.json.data.department_roles[String(finance.id)]).toBe('write')
    expect(updated.json.data.department_roles[String(design.id)]).toBeUndefined()
    const grants2 = w.db
      .prepare(`SELECT department_id, role, can_edit_memory FROM user_departments WHERE user_id = ?`)
      .all(userId) as any[]
    expect(grants2).toEqual([{ department_id: finance.id, role: 'write', can_edit_memory: 0 }])
    const row2 = w.db.prepare(`SELECT primary_department_id FROM users WHERE id = ?`).get(userId) as any
    expect(row2.primary_department_id).toBeNull()

    // 被设为 none 的部门立即不可见 / 不可访问
    const visible2 = await api(w.base, 'GET', '/api/departments', { cookie: memberCookie })
    expect(visible2.status).toBe(200)
    expect(visible2.json.data.map((d: any) => d.id)).toEqual([finance.id])
    const memberRow = w.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as any
    expect(canAccessDepartment(w.db, memberRow, design.id)).toBe(false)
    expect(canAccessDepartment(w.db, memberRow, finance.id)).toBe(true)

    // 主部门重新指定与审计快照
    const restored = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: adminCookie,
      body: { primary_department_id: design.id, departmentRoles: { [String(design.id)]: 'lead' } },
    })
    expect(restored.status).toBe(200)
    expect(restored.json.data.primary_department_id).toBe(design.id)
    expect(restored.json.data.department_roles[String(design.id)]).toBe('lead')
    const audit = w.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'role_change' AND target_id = ? ORDER BY id DESC LIMIT 1`)
      .get(String(userId)) as any
    const snapshot = JSON.parse(audit.snapshot_json)
    expect(snapshot.after.primary_department_id).toBe(design.id)
    expect(snapshot.after.department_roles[String(design.id)]).toBe('lead')
  })

  it('非法部门角色 / 不存在的部门 / 非管理员调用一律 400 或 403', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const finance = listDepartments(w.db).find((d) => d.code === 'finance')!

    const badCreate = async (body: any): Promise<number> =>
      (await api(w.base, 'POST', '/api/users', { cookie: adminCookie, body })).status

    expect(
      await badCreate({
        username: 'bad_role',
        password: 'member123',
        departmentRoles: { [String(finance.id)]: 'boss' },
      }),
    ).toBe(400)
    expect(
      await badCreate({
        username: 'bad_dept',
        password: 'member123',
        department_roles: { '9999': 'read' },
      }),
    ).toBe(400)
    expect(
      await badCreate({ username: 'bad_primary', password: 'member123', primary_department_id: 9999 }),
    ).toBe(400)
    expect(
      await badCreate({ username: 'bad_shape', password: 'member123', department_roles: ['read'] }),
    ).toBe(400)
    // 校验失败不得留下半成品用户
    const leftover = w.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE username IN ('bad_role','bad_dept','bad_primary','bad_shape')`).get() as any
    expect(leftover.c).toBe(0)

    const ok = await api(w.base, 'POST', '/api/users', {
      cookie: adminCookie,
      body: { username: 'm_plain', password: 'member123', primary_department_id: null },
    })
    expect(ok.status).toBe(200)
    const userId = Number(ok.json.data.id)
    expect(ok.json.data.primary_department_id).toBeNull()
    expect(ok.json.data.department_roles).toEqual({})

    const putBad = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: adminCookie,
      body: { primary_department_id: 'abc' },
    })
    expect(putBad.status).toBe(400)
    const putBadRole = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: adminCookie,
      body: { department_roles: { [String(finance.id)]: 'owner' } },
    })
    expect(putBadRole.status).toBe(400)
    // '' 视为清空
    const cleared = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: adminCookie,
      body: { primary_department_id: '' },
    })
    expect(cleared.status).toBe(200)
    expect(cleared.json.data.primary_department_id).toBeNull()

    // 普通成员不能改成员权限
    const memberCookie = await login(w.base, 'm_plain', 'member123')
    const forbiddenCreate = await api(w.base, 'POST', '/api/users', {
      cookie: memberCookie,
      body: { username: 'evil', password: 'member123' },
    })
    expect(forbiddenCreate.status).toBe(403)
    const forbiddenUpdate = await api(w.base, 'PUT', `/api/users/${userId}`, {
      cookie: memberCookie,
      body: { department_roles: { [String(finance.id)]: 'lead' } },
    })
    expect(forbiddenUpdate.status).toBe(403)
    const forbiddenList = await api(w.base, 'GET', '/api/users', { cookie: memberCookie })
    expect(forbiddenList.status).toBe(403)
  })
})
