import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDefaultMemberUser, type AuthUser } from '../src/auth/permissions.js'
import {
  DEFAULT_DEPARTMENT_TEMPLATES,
  PLUGIN_CATALOG,
  canAccessDepartment,
  canEditDepartmentMemory,
  computeLineDiff,
  createDepartment,
  deleteDepartment,
  ensureDefaultDepartmentMemories,
  listDepartmentMemoryHistory,
  listDepartments,
  listDepartmentsForUser,
  readDepartmentMemory,
  resolveMemoryFilePath,
  rollbackDepartmentMemory,
  saveDepartmentMemory,
  setDepartmentUsers,
  updateDepartment,
} from '../src/departments/service.js'
import { initSchema, openDatabase, seedDefaults, type Db } from '../src/ledger/db.js'
import { createZipBuffer, readZipEntries } from '../src/perf/zip-util.js'
import { registerDepartmentsRoutes } from '../src/server/routes/departments.js'
import type { ApiContext, Router } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

// 逐个文件清理临时目录（不使用递归删除 shell 命令）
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

afterAll(() => {
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function tableNames(db: Db): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view')`)
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function columnNames(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

// 模拟 NAS 旧版数据库（V1.1 之前已有 users / contracts / invoices / payments / app_settings / chat_sessions）
function createLegacyDatabase(dbPath: string): void {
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
    CREATE TABLE contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_no TEXT UNIQUE,
      customer_name TEXT NOT NULL,
      project_name TEXT NOT NULL,
      signing_entity TEXT NOT NULL DEFAULT '',
      total_amount REAL NOT NULL,
      sign_date TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','terminated')),
      source_ref TEXT NOT NULL DEFAULT '',
      file_hash TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_contracts_customer ON contracts(customer_name);
    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
      invoice_no TEXT UNIQUE,
      issuer_entity TEXT NOT NULL DEFAULT '',
      buyer_name TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL,
      issue_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid','voided','red_offset')),
      source_ref TEXT NOT NULL DEFAULT '',
      file_hash TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_invoices_contract ON invoices(contract_id);
    CREATE TABLE payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
      receiver_entity TEXT NOT NULL DEFAULT '',
      payer_name TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL,
      pay_date TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      file_hash TEXT NOT NULL DEFAULT '',
      business_fp TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_payments_contract ON payments(contract_id);
    CREATE TABLE chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '新对话',
      updated_at INTEGER NOT NULL,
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
      webhook_type TEXT NOT NULL DEFAULT 'none' CHECK(webhook_type IN ('none','wecom','feishu','dingtalk','custom')),
      webhook_url_enc TEXT NOT NULL DEFAULT '',
      remind_hour INTEGER NOT NULL DEFAULT 9,
      updated_at INTEGER NOT NULL
    );
  `)
  legacy
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, active, must_change_pwd, created_at)
       VALUES ('legacy_admin', '旧库管理员', 'hash-old', 1, 1, 0, 1000)`,
    )
    .run()
  legacy
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, note, created_by, created_at)
       VALUES ('HT-2025-001', '城投集团', '老城改造设计', '总公司', 450000, '2025-01-10', 'active', '旧库数据不可丢', 'legacy_admin', 1001)`,
    )
    .run()
  legacy
    .prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, note, created_by, created_at)
       VALUES (1, 'FP-0001', '总公司', '城投集团', 150000, '2025-02-01', 'valid', '首期发票', 'legacy_admin', 1002)`,
    )
    .run()
  legacy
    .prepare(
      `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date, note, created_by, created_at)
       VALUES (1, '总公司', '城投集团', 100000, '2025-02-15', '首笔回款', 'legacy_admin', 1003)`,
    )
    .run()
  legacy
    .prepare(
      `INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (1, '旧会话', 1004, 1004)`,
    )
    .run()
  legacy
    .prepare(
      `INSERT INTO app_settings (id, base_url, api_key_enc, chat_model, updated_at)
       VALUES (1, 'https://legacy.example/v1', 'enc-key-old', 'legacy-chat-model', 1005)`,
    )
    .run()
  legacy.close()
}

describe('旧库平滑迁移与幂等性', () => {
  it('旧库两次 initSchema + seedDefaults 零数据丢失，新增 9 表 + 4 预置部门 + 新列齐全', () => {
    const dir = makeTempDir('tv-legacy')
    const dbPath = join(dir, 'teamvault.sqlite')
    createLegacyDatabase(dbPath)

    const db = trackDb(new Database(dbPath))
    db.pragma('foreign_keys = ON')
    initSchema(db, 2_000_000)
    seedDefaults(db, 2_000_000)
    // 二次执行验证幂等
    initSchema(db, 2_000_001)
    seedDefaults(db, 2_000_001)

    const tables = tableNames(db)
    for (const name of [
      'departments',
      'user_departments',
      'department_memory_history',
      'bank_transactions',
      'branch_management_fees',
      'company_certs',
      'registered_staff',
      'employees',
      'doc_templates',
    ]) {
      expect(tables.has(name), `缺少表 ${name}`).toBe(true)
    }

    // 旧数据完整保留
    const user = db.prepare(`SELECT * FROM users WHERE username = 'legacy_admin'`).get() as any
    expect(user.display_name).toBe('旧库管理员')
    const contract = db.prepare(`SELECT * FROM contracts WHERE contract_no = 'HT-2025-001'`).get() as any
    expect(contract.customer_name).toBe('城投集团')
    expect(contract.total_amount).toBe(450000)
    expect(contract.note).toBe('旧库数据不可丢')
    const invoice = db.prepare(`SELECT * FROM invoices WHERE invoice_no = 'FP-0001'`).get() as any
    expect(invoice.amount).toBe(150000)
    const payment = db.prepare(`SELECT * FROM payments WHERE note = '首笔回款'`).get() as any
    expect(payment.amount).toBe(100000)
    const settings = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(settings.base_url).toBe('https://legacy.example/v1')
    expect(settings.api_key_enc).toBe('enc-key-old')
    expect(settings.chat_model).toBe('legacy-chat-model')
    expect(settings.chat_base_url).toBe('https://legacy.example/v1')
    expect(settings.model_config_v2_json).toBe('')

    // 视图仍可用且金额计算正确
    const progress = db.prepare(`SELECT * FROM v_contract_progress WHERE id = 1`).get() as any
    expect(progress.invoiced_amount).toBe(150000)
    expect(progress.paid_amount).toBe(100000)

    // 新列存在并回填默认值
    const appCols = columnNames(db, 'app_settings')
    expect(appCols.has('model_config_v2_json')).toBe(true)
    const chatCols = columnNames(db, 'chat_sessions')
    expect(chatCols.has('department_id')).toBe(true)
    expect(chatCols.has('chat_mode')).toBe(true)
    const oldSession = db.prepare(`SELECT * FROM chat_sessions WHERE id = 1`).get() as any
    expect(oldSession.title).toBe('旧会话')
    expect(oldSession.department_id).toBeNull()
    expect(oldSession.chat_mode).toBe('strict_kb')

    // 4 个预置部门仅初始化一次、字段完整
    const depts = listDepartments(db)
    expect(depts.map((d) => d.code)).toEqual(['finance', 'design', 'business', 'admin_ops'])
    expect(depts[0].enabledPlugins).toEqual([
      'contracts',
      'invoices',
      'bank_flows',
      'branch_fees',
      'registered_staff',
      'company_certs',
    ])
    expect(depts[1].enabledPlugins).toEqual(['kb_docs', 'nas_spaces', 'doc_templates'])
    expect(depts[2].enabledPlugins).toEqual(['quotes', 'aliases', 'contract_drafter', 'contracts'])
    expect(depts[3].enabledPlugins).toEqual([
      'company_certs',
      'registered_staff',
      'employees',
      'kb_docs',
      'cert_packager',
    ])
    expect(depts.map((d) => d.memoryFilePath)).toEqual([
      'departments/finance/MEMORY.md',
      'departments/design/MEMORY.md',
      'departments/business/MEMORY.md',
      'departments/admin_ops/MEMORY.md',
    ])
    expect(depts.map((d) => d.sortOrder)).toEqual([10, 20, 30, 40])
    expect((db.prepare(`SELECT COUNT(*) AS c FROM departments`).get() as any).c).toBe(4)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM mount_spaces WHERE code = 'manual_public'`).get() as any).c).toBe(1)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM users`).get() as any).c).toBe(1)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM contracts`).get() as any).c).toBe(1)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM invoices`).get() as any).c).toBe(1)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM payments`).get() as any).c).toBe(1)
  })
})

describe('zip-util 零依赖 ZIP 读写', () => {
  it('store & deflate 往返一致、中文文件名 UTF-8 标记、docx 路径可读', async () => {
    const xml = '<w:document><w:body>合同正文</w:body></w:document>'
    const buf = createZipBuffer([
      { name: 'word/document.xml', data: Buffer.from(xml, 'utf8'), method: 'deflate' },
      { name: '中文目录/说明.txt', data: Buffer.from('你好，TeamVault', 'utf8'), method: 'store' },
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), method: 'deflate' },
      { name: '_rels/.rels', data: Buffer.from('<Relationships/>', 'utf8'), method: 'store' },
    ])
    expect(buf.readUInt32LE(0)).toBe(0x04034b50)
    expect(buf.readUInt16LE(6) & 0x0800).toBe(0x0800)

    const entries = await readZipEntries(buf)
    expect(entries.map((e) => e.name)).toEqual([
      'word/document.xml',
      '中文目录/说明.txt',
      '[Content_Types].xml',
      '_rels/.rels',
    ])
    const byName = new Map(entries.map((e) => [e.name, e]))
    expect(byName.get('word/document.xml')!.data.toString('utf8')).toBe(xml)
    expect(byName.get('word/document.xml')!.method).toBe(8)
    expect(byName.get('中文目录/说明.txt')!.data.toString('utf8')).toBe('你好，TeamVault')
    expect(byName.get('中文目录/说明.txt')!.method).toBe(0)
    expect(byName.get('[Content_Types].xml')!.data.toString('utf8')).toBe('<Types/>')
    expect(byName.get('_rels/.rels')!.data.toString('utf8')).toBe('<Relationships/>')
  })

  it('写入时拒绝非法路径：..、绝对路径、空字符、目录名', () => {
    const data = Buffer.from('x')
    expect(() => createZipBuffer([{ name: '../evil.txt', data }])).toThrow()
    expect(() => createZipBuffer([{ name: 'a/../../evil.txt', data }])).toThrow()
    expect(() => createZipBuffer([{ name: '/abs/evil.txt', data }])).toThrow()
    expect(() => createZipBuffer([{ name: 'bad\0name.txt', data }])).toThrow()
    expect(() => createZipBuffer([{ name: 'dir/', data }])).toThrow()
    expect(() => createZipBuffer([{ name: '', data }])).toThrow()
  })

  it('读取时拦截路径穿越条目并强制执行条目数/大小上限', async () => {
    const safe = createZipBuffer([
      { name: 'aa/evil.txt', data: Buffer.from('pwned'), method: 'store' },
      { name: 'ok.txt', data: Buffer.from('ok-content'), method: 'store' },
    ])
    // 等长替换文件名 aa/ -> ../ 构造恶意压缩包
    const malicious = Buffer.from(safe)
    const from = Buffer.from('aa/evil.txt', 'utf8')
    const to = Buffer.from('../evil.txt', 'utf8')
    let idx = malicious.indexOf(from)
    let patched = 0
    while (idx >= 0) {
      to.copy(malicious, idx)
      patched++
      idx = malicious.indexOf(from, idx + 1)
    }
    expect(patched).toBe(2) // 本地头 + 中央目录
    await expect(readZipEntries(malicious)).rejects.toThrow()

    const two = createZipBuffer([
      { name: 'a.txt', data: Buffer.from('aaaa') },
      { name: 'b.txt', data: Buffer.from('bbbb') },
    ])
    await expect(readZipEntries(two, { maxEntries: 1 })).rejects.toThrow(/条目数量超过上限/)
    await expect(readZipEntries(two, { maxEntryBytes: 2 })).rejects.toThrow(/大小上限/)
    await expect(readZipEntries(two, { maxTotalBytes: 4 })).rejects.toThrow(/总大小超过上限/)
  })
})

function makeUserRow(
  db: Db,
  username: string,
  isAdmin: number,
  extra: Partial<AuthUser> = {},
): AuthUser {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, 0, 0, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username, isAdmin)
  const row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as any
  return { ...row, ...extra }
}

describe('自定义部门板块、权限隔离与部门记忆', () => {
  it('预置记忆文件初始化、编辑/历史/Diff/回滚与路径穿越防护', () => {
    const dataDir = makeTempDir('tv-dept-memory')
    const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
    const finance = listDepartments(db)[0]

    // 初始种子：4 个 MEMORY.md 按模板生成
    ensureDefaultDepartmentMemories(db, dataDir)
    for (const [code, template] of Object.entries(DEFAULT_DEPARTMENT_TEMPLATES)) {
      const filePath = join(dataDir, 'departments', code, 'MEMORY.md')
      expect(existsSync(filePath)).toBe(true)
      expect(readFileSync(filePath, 'utf8')).toBe(template)
    }
    const read0 = readDepartmentMemory(db, dataDir, finance.id)
    expect(read0.contentMd).toBe(DEFAULT_DEPARTMENT_TEMPLATES.finance)
    expect(read0.truncated).toBe(false)
    expect(read0.code).toBe('finance')

    // 不覆盖已有文件
    const financePath = resolveMemoryFilePath(dataDir, 'finance')
    const custom = '# 财务部 · 部门记忆\n\n- 结算口径：按节点收款\n'
    const saved1 = saveDepartmentMemory(db, dataDir, finance.id, {
      contentMd: custom,
      changeSummary: '首次补充',
      source: 'manual',
      editedBy: 'alice',
    })
    expect(saved1.diff.some((d) => d.kind === 'add' && d.line.includes('结算口径'))).toBe(true)
    ensureDefaultDepartmentMemories(db, dataDir)
    expect(readFileSync(financePath, 'utf8')).toBe(custom)
    expect(readDepartmentMemory(db, dataDir, finance.id).contentMd).toBe(custom)

    // 编辑 + Diff + 历史
    const updated = '# 财务部 · 部门记忆\n\n- 结算口径：按节点收款\n- 审批红线：双人复核\n'
    const saved2 = saveDepartmentMemory(db, dataDir, finance.id, {
      contentMd: updated,
      changeSummary: '新增审批红线',
      source: 'chat_iteration',
      editedBy: 'bob',
    })
    expect(saved2.historyId).toBeGreaterThan(saved1.historyId)
    expect(saved2.diff.some((d) => d.kind === 'add' && d.line.includes('审批红线'))).toBe(true)
    expect(readFileSync(financePath, 'utf8')).toBe(updated)

    const history = listDepartmentMemoryHistory(db, finance.id, 10)
    expect(history.length).toBe(2)
    expect(history[0].source).toBe('chat_iteration')
    expect(history[0].edited_by).toBe('bob')
    expect(history[1].content_md).toBe(custom)

    // 回滚到历史版本 #1（重新恢复 custom，并生成 rollback 历史）
    const rolled = rollbackDepartmentMemory(db, dataDir, finance.id, saved1.historyId, 'admin')
    expect(rolled.contentMd).toBe(custom)
    expect(readFileSync(financePath, 'utf8')).toBe(custom)
    const history3 = listDepartmentMemoryHistory(db, finance.id, 10)
    expect(history3.length).toBe(3)
    expect(history3[0].source).toBe('rollback')
    expect(history3[0].content_md).toBe(custom)
    expect(rolled.diff.some((d) => d.kind === 'del' && d.line.includes('审批红线'))).toBe(true)

    // 截断读取
    const truncated = readDepartmentMemory(db, dataDir, finance.id, { maxChars: 10 })
    expect(truncated.contentMd.length).toBe(10)
    expect(truncated.truncated).toBe(true)

    // 行 Diff：删除 + 新增
    const diff = computeLineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')
    expect(diff.filter((d) => d.kind === 'same').map((d) => d.line)).toEqual(['a', 'c'])
    expect(diff.some((d) => d.kind === 'del' && d.line === 'b')).toBe(true)
    expect(diff.some((d) => d.kind === 'add' && d.line === 'B')).toBe(true)
    expect(diff.some((d) => d.kind === 'add' && d.line === 'd')).toBe(true)

    // 路径穿越编码全部拒绝
    for (const bad of ['../evil', 'a/b', 'Finance', '..', '', 'x'.repeat(41), 'bad\\code', '/abs']) {
      expect(() => resolveMemoryFilePath(dataDir, bad), `应拒绝非法部门编码 ${bad}`).toThrow()
    }
    expect(() => createDepartment(db, { code: '../evil', name: '越权部门' })).toThrow()
    expect(() => rollbackDepartmentMemory(db, dataDir, finance.id, 99999, 'admin')).toThrow()
  })

  it('部门 CRUD、插件校验、默认成员与 user_departments 权限隔离', () => {
    const dataDir = makeTempDir('tv-dept-crud')
    const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
    ensureDefaultDepartmentMemories(db, dataDir)

    // 插件目录覆盖全部预置插件与新增板块报表插件
    const catalogCodes = new Set(PLUGIN_CATALOG.map((p) => p.code))
    expect(catalogCodes.size).toBe(23)
    expect(catalogCodes.has('private_ledger')).toBe(true)
    expect(catalogCodes.has('deposits')).toBe(true)
    expect(catalogCodes.has('project_tracking')).toBe(true)
    for (const c of ['design_standards', 'design_deliverables', 'design_vendors', 'design_issues', 'design_schedule']) {
      expect(catalogCodes.has(c)).toBe(true)
    }
    for (const dept of listDepartments(db)) {
      for (const plugin of dept.enabledPlugins) expect(catalogCodes.has(plugin)).toBe(true)
    }

    // 新建自定义部门：非法插件被拒
    expect(() =>
      createDepartment(db, { code: 'legal', name: '法务部', enabledPlugins: ['not_a_plugin'] }),
    ).toThrow()
    const legal = createDepartment(db, {
      code: 'legal',
      name: '法务部',
      icon: 'scale',
      description: '合同审查',
      enabledPlugins: ['kb_docs', 'contracts', 'doc_templates'],
      nasSpaceIds: [1],
      sortOrder: 50,
    })
    expect(legal.memoryFilePath).toBe('departments/legal/MEMORY.md')
    expect(legal.enabledPlugins).toEqual(['kb_docs', 'contracts', 'doc_templates'])
    expect(legal.nasSpaceIds).toEqual([1])
    // 重复编码拒绝
    expect(() => createDepartment(db, { code: 'legal', name: '重复法务部' })).toThrow(/已存在/)

    const updated = updateDepartment(db, legal.id, {
      name: '法务合规部',
      enabledPlugins: ['kb_docs', 'doc_templates'],
      sortOrder: 55,
    })
    expect(updated.name).toBe('法务合规部')
    expect(updated.enabledPlugins).toEqual(['kb_docs', 'doc_templates'])
    expect(updated.sortOrder).toBe(55)
    expect(() => updateDepartment(db, legal.id, { enabledPlugins: ['bogus'] })).toThrow()

    // 无引用直接删除
    const deleted = deleteDepartment(db, legal.id)
    expect(deleted.deleted).toBe(true)
    expect(listDepartments(db, { includeDisabled: true }).some((d) => d.id === legal.id)).toBe(false)

    // 被 doc_templates 引用时软停用
    const extra = createDepartment(db, { code: 'legal_two', name: '法务二部' })
    db.prepare(
      `INSERT INTO doc_templates (department_id, name, category, file_blob_path, created_by, updated_at)
       VALUES (?, '标准合同模板', '业务合同', 'blobs/t.docx', 'admin', 1)`,
    ).run(extra.id)
    const soft = deleteDepartment(db, extra.id)
    expect(soft.deleted).toBe(false)
    expect(soft.disabled).toBe(true)
    const disabledRow = listDepartments(db, { includeDisabled: true }).find((d) => d.id === extra.id)
    expect(disabledRow?.enabled).toBe(false)
    expect(listDepartments(db).some((d) => d.id === extra.id)).toBe(false)

    // 权限隔离
    const admin = makeUserRow(db, 'admin_u', 1)
    const alice = makeUserRow(db, 'alice', 0)
    const bob = makeUserRow(db, 'bob', 0)
    const finance = listDepartments(db).find((d) => d.code === 'finance')!
    const design = listDepartments(db).find((d) => d.code === 'design')!

    // 未授权：不可访问、不可编辑、列表为空
    expect(canAccessDepartment(db, bob, finance.id)).toBe(false)
    expect(canEditDepartmentMemory(db, bob, finance.id)).toBe(false)
    expect(listDepartmentsForUser(db, bob)).toEqual([])

    // 授权只读（can_edit_memory=0）
    setDepartmentUsers(db, finance.id, [{ userId: alice.id, canEditMemory: false }])
    expect(canAccessDepartment(db, alice, finance.id)).toBe(true)
    expect(canEditDepartmentMemory(db, alice, finance.id)).toBe(false)
    expect(canAccessDepartment(db, alice, design.id)).toBe(false)
    expect(canEditDepartmentMemory(db, alice, design.id)).toBe(false)
    const aliceDepts = listDepartmentsForUser(db, alice)
    expect(aliceDepts.map((d) => d.code)).toEqual(['finance'])
    expect(aliceDepts[0].canEditMemory).toBe(false)

    // 授权可编辑（can_edit_memory=1，全量替换授权）
    setDepartmentUsers(db, finance.id, [
      { userId: alice.id, canEditMemory: true },
      { userId: bob.id, canEditMemory: false },
    ])
    expect(canEditDepartmentMemory(db, alice, finance.id)).toBe(true)
    expect(canAccessDepartment(db, bob, finance.id)).toBe(true)
    expect(canEditDepartmentMemory(db, bob, finance.id)).toBe(false)

    // 管理员：全部启用部门且可编辑
    expect(listDepartmentsForUser(db, admin).every((d) => d.canEditMemory)).toBe(true)
    expect(listDepartmentsForUser(db, admin).length).toBe(listDepartments(db).length)
    expect(canEditDepartmentMemory(db, admin, finance.id)).toBe(true)

    // 默认普通成员：无部门访问权
    const defaultMember: AuthUser = {
      id: 0,
      username: 'default_member',
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 0,
      can_manage_kb: 0,
      __default_member: 1,
    }
    expect(isDefaultMemberUser(defaultMember)).toBe(true)
    expect(listDepartmentsForUser(db, defaultMember)).toEqual([])
    expect(canAccessDepartment(db, defaultMember, finance.id)).toBe(false)
    expect(canEditDepartmentMemory(db, defaultMember, finance.id)).toBe(false)
  })

  it('路由层：权限校验、审计日志与部门记忆接口完整闭环', async () => {
    const dataDir = makeTempDir('tv-dept-routes')
    const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
    ensureDefaultDepartmentMemories(db, dataDir)

    const handlers = new Map<string, (ctx: any) => any>()
    const router: Router = {
      add(method: string, path: string, handler: any) {
        handlers.set(`${method.toUpperCase()} ${path}`, handler)
      },
    }
    registerDepartmentsRoutes(router, { db, dataDir })

    const admin = makeUserRow(db, 'admin_r', 1)
    const member = makeUserRow(db, 'member_r', 0)
    const outsider = makeUserRow(db, 'outsider_r', 0)
    const finance = listDepartments(db).find((d) => d.code === 'finance')!

    class FailError extends Error {
      status: number
      constructor(status: number, message: string) {
        super(message)
        this.status = status
      }
    }

    async function call(
      method: string,
      path: string,
      opts: { user: AuthUser; params?: Record<string, string>; query?: string; body?: any },
    ): Promise<{ status: number; data: any }> {
      const handler = handlers.get(`${method} ${path}`)
      if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
      let result: { status: number; data: any } | null = null
      const ctx = {
        db,
        dataDir,
        params: opts.params ?? {},
        query: new URLSearchParams(opts.query ?? ''),
        user: opts.user,
        nowMs: () => 5_000_000,
        requireUser() {
          return opts.user
        },
        async readJson() {
          return opts.body ?? {}
        },
        ok(data: any, status = 200) {
          result = { status, data }
        },
        fail(status: number, error: string): never {
          throw new FailError(status, error)
        },
      } as unknown as ApiContext
      await handler(ctx)
      if (!result) throw new Error('路由未返回数据')
      return result
    }

    async function expectFail(
      method: string,
      path: string,
      opts: Parameters<typeof call>[2],
      status: number,
    ): Promise<void> {
      try {
        await call(method, path, opts)
        throw new Error(`期望失败（${status}），实际成功：${method} ${path}`)
      } catch (err: any) {
        if (err instanceof FailError) {
          expect(err.status).toBe(status)
          return
        }
        throw err
      }
    }

    // 插件目录：登录用户可读
    const plugins = await call('GET', '/api/departments/plugins', { user: member })
    expect(plugins.data.length).toBe(PLUGIN_CATALOG.length)

    // 非管理员不能新建 / 修改 / 删除 / 改授权
    await expectFail('POST', '/api/departments', { user: member, body: { code: 'evil', name: '越权' } }, 403)
    await expectFail('PUT', '/api/departments/:id', { user: member, params: { id: String(finance.id) }, body: { name: 'x' } }, 403)
    await expectFail('DELETE', '/api/departments/:id', { user: member, params: { id: String(finance.id) } }, 403)
    await expectFail('GET', '/api/departments/:id/users', { user: member, params: { id: String(finance.id) } }, 403)
    await expectFail('PUT', '/api/departments/:id/users', { user: member, params: { id: String(finance.id) }, body: { users: [] } }, 403)

    // 管理员新建部门 + 审计日志
    const created = await call('POST', '/api/departments', {
      user: admin,
      body: {
        code: 'research',
        name: '研发部',
        enabledPlugins: ['kb_docs', 'doc_templates'],
        nasSpaceIds: [2],
        sortOrder: 60,
      },
    })
    expect(created.data.code).toBe('research')
    const deptId = created.data.id as number
    const createAudit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'department_create' AND target_id = ?`)
      .get(String(deptId)) as any
    expect(createAudit.username).toBe('admin_r')

    // 非法插件 -> 400
    await expectFail('POST', '/api/departments', {
      user: admin,
      body: { code: 'bad_plugin', name: '坏插件部', enabledPlugins: ['nope'] },
    }, 400)

    // 管理员列表（含停用）与成员列表
    const adminAll = await call('GET', '/api/departments', { user: admin, query: 'all=1' })
    expect(adminAll.data.length).toBeGreaterThanOrEqual(5)
    const outsiderList = await call('GET', '/api/departments', { user: outsider })
    expect(outsiderList.data).toEqual([])

    // 未授权成员读取部门记忆 -> 403
    await expectFail('GET', '/api/departments/:id/memory', { user: outsider, params: { id: String(deptId) } }, 403)

    // 授权只读成员：可读不可写，历史可读
    const setUsers = await call('PUT', '/api/departments/:id/users', {
      user: admin,
      params: { id: String(deptId) },
      body: { users: [{ userId: member.id, canEditMemory: false }] },
    })
    expect(setUsers.data).toEqual([
      { userId: member.id, username: 'member_r', displayName: 'member_r', canEditMemory: false },
    ])
    const usersList = await call('GET', '/api/departments/:id/users', {
      user: admin,
      params: { id: String(deptId) },
    })
    expect(usersList.data.length).toBe(1)

    const readOnly = await call('GET', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
    })
    expect(readOnly.data.canEditMemory).toBe(false)
    expect(readOnly.data.contentMd).toContain('研发部')
    await expectFail('PUT', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
      body: { contentMd: '# 篡改' },
    }, 403)
    await expectFail('POST', '/api/departments/:id/memory/rollback', {
      user: member,
      params: { id: String(deptId) },
      body: { historyId: 1 },
    }, 403)

    // 授权可编辑成员：可写 + 审计 + 历史 + 回滚
    await call('PUT', '/api/departments/:id/users', {
      user: admin,
      params: { id: String(deptId) },
      body: { users: [{ userId: member.id, canEditMemory: true }] },
    })
    const editPerm = await call('GET', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
    })
    expect(editPerm.data.canEditMemory).toBe(true)

    const v1 = '# 研发部 · 部门记忆\n\n- 代码规范：ESM + .js 后缀\n'
    const saved1 = await call('PUT', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
      body: { contentMd: v1, changeSummary: '补充代码规范' },
    })
    expect(saved1.data.historyId).toBeGreaterThan(0)
    expect(saved1.data.diff.some((d: any) => d.kind === 'add' && d.line.includes('代码规范'))).toBe(true)
    const saveAudit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'department_memory_save' AND target_id = ?`)
      .get(String(deptId)) as any
    expect(saveAudit.username).toBe('member_r')

    const v2 = '# 研发部 · 部门记忆\n\n- 代码规范：ESM + .js 后缀\n- 发布：先跑全量单测\n'
    await call('PUT', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
      body: { contentMd: v2, changeSummary: '补充发布要求' },
    })

    const history = await call('GET', '/api/departments/:id/memory/history', {
      user: member,
      params: { id: String(deptId) },
    })
    expect(history.data.length).toBe(2)
    expect(history.data[0].content_md).toBe(v2)

    const rollback = await call('POST', '/api/departments/:id/memory/rollback', {
      user: admin,
      params: { id: String(deptId) },
      body: { historyId: saved1.data.historyId },
    })
    expect(rollback.data.contentMd).toBe(v1)
    const rollbackAudit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'department_memory_rollback' AND target_id = ?`)
      .get(String(deptId)) as any
    expect(rollbackAudit.username).toBe('admin_r')

    const afterRollback = await call('GET', '/api/departments/:id/memory', {
      user: member,
      params: { id: String(deptId) },
    })
    expect(afterRollback.data.contentMd).toBe(v1)
    expect(existsSync(resolveMemoryFilePath(dataDir, 'research'))).toBe(true)

    // 管理员更新 + 删除
    const updated = await call('PUT', '/api/departments/:id', {
      user: admin,
      params: { id: String(deptId) },
      body: { name: '研发中心', enabledPlugins: ['kb_docs'], enabled: true },
    })
    expect(updated.data.name).toBe('研发中心')
    const updateAudit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'department_update' AND target_id = ?`)
      .get(String(deptId)) as any
    expect(updateAudit.username).toBe('admin_r')

    const removed = await call('DELETE', '/api/departments/:id', {
      user: admin,
      params: { id: String(deptId) },
    })
    expect(removed.data.deleted).toBe(true)
    const deleteAudit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'department_delete' AND target_id = ?`)
      .get(String(deptId)) as any
    expect(deleteAudit.username).toBe('admin_r')
  })
})
