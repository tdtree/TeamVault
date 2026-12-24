import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getManualPublicSpace, openDatabase, writeAuditLog, type Db } from '../src/ledger/db.js'
import { computeBusinessFp } from '../src/ledger/dedup.js'
import {
  confirmDraft,
  createDraft,
  discardDraft,
  getDraft,
  listDrafts,
  setInvoiceStatus,
  undoConfirm,
} from '../src/ledger/drafts.js'
import {
  extractProjectKeywords,
  learnAlias,
  resolveCanonicalName,
  scoreContractsForRecord,
} from '../src/ledger/matcher.js'
import {
  getContractDetails,
  listContractProgress,
  listOverdueReceivables,
  listQuotes,
  summarizeFinance,
  todayDateString,
} from '../src/ledger/queries.js'
import {
  CONTRACT_CSV_COLUMNS,
  buildCsv,
  escapeCsvCell,
  exportCardsCsv,
  exportContractsCsv,
} from '../src/ledger/csv-export.js'
import type { ContractProgressRow, InvoiceRow, PaymentRow, QuoteRow } from '../src/ledger/types.js'

// ==================== 临时目录与测试夹具 ====================

const tempDirs: string[] = []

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

afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

function makeDb(): Db {
  return openDatabase(':memory:')
}

// 本地日期 YYYY-MM-DD，与 SQLite date('now','localtime') 对齐
function dateOffset(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function insertContract(
  db: Db,
  c: {
    contract_no?: string | null
    customer_name?: string
    project_name?: string
    signing_entity?: string
    total_amount: number
    sign_date?: string
    status?: string
    file_hash?: string
    note?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
         sign_date, status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'tester', ?)`,
    )
    .run(
      c.contract_no ?? null,
      c.customer_name ?? '测试客户',
      c.project_name ?? '测试项目',
      c.signing_entity ?? '',
      c.total_amount,
      c.sign_date ?? '2024-01-01',
      c.status ?? 'active',
      c.file_hash ?? '',
      c.note ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertInvoice(
  db: Db,
  i: {
    contract_id?: number | null
    invoice_no?: string | null
    issuer_entity?: string
    buyer_name?: string
    amount: number
    issue_date: string
    status?: string
    file_hash?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date,
         status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, '', 'tester', ?)`,
    )
    .run(
      i.contract_id ?? null,
      i.invoice_no ?? null,
      i.issuer_entity ?? '',
      i.buyer_name ?? '',
      i.amount,
      i.issue_date,
      i.status ?? 'valid',
      i.file_hash ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertPayment(
  db: Db,
  p: {
    contract_id?: number | null
    receiver_entity?: string
    payer_name?: string
    amount: number
    pay_date: string
    file_hash?: string
    business_fp?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date,
         source_ref, file_hash, business_fp, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, '', 'tester', ?)`,
    )
    .run(
      p.contract_id ?? null,
      p.receiver_entity ?? '',
      p.payer_name ?? '',
      p.amount,
      p.pay_date,
      p.file_hash ?? '',
      p.business_fp ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertMilestone(
  db: Db,
  m: {
    contract_id: number
    stage_name: string
    planned_amount: number
    due_date?: string
    status?: string
    note?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, trigger_condition, status, last_reminded_date, note, created_at)
       VALUES (?, ?, ?, ?, '', ?, '', ?, ?)`,
    )
    .run(
      m.contract_id,
      m.stage_name,
      m.planned_amount,
      m.due_date ?? '',
      m.status ?? 'pending',
      m.note ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertQuote(
  db: Db,
  q: {
    customer_name: string
    project_or_product?: string
    amount: number
    quoted_date: string
    owner_name?: string
    business_fp?: string
    created_by: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date,
         owner_name, source_ref, business_fp, note, created_by, created_at)
       VALUES (?, ?, ?, '', ?, ?, '', ?, '', ?, ?)`,
    )
    .run(
      q.customer_name,
      q.project_or_product ?? '产品',
      q.amount,
      q.quoted_date,
      q.owner_name ?? '',
      q.business_fp ?? '',
      q.created_by,
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function count(db: Db, table: 'invoices' | 'payments' | 'contracts' | 'quotes' | 'expirations' | 'pending_drafts' | 'audit_logs'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
}

// ==================== 1. 数据库初始化 ====================

const EXPECTED_TABLES = [
  'users',
  'sessions',
  'mount_spaces',
  'user_spaces',
  'parse_cache',
  'indexed_files',
  'kb_documents',
  'kb_chunks',
  'kb_chunks_fts',
  'entity_aliases',
  'quotes',
  'expirations',
  'contracts',
  'contract_milestones',
  'invoices',
  'payments',
  'pending_drafts',
  'chat_sessions',
  'chat_messages',
  'qa_feedback',
  'app_settings',
  'audit_logs',
]

function assertSchemaAndDefaults(db: Db): void {
  const objects = db
    .prepare(`SELECT name, type, sql FROM sqlite_master WHERE type IN ('table', 'view')`)
    .all() as { name: string; type: string; sql: string | null }[]

  const tableNames = new Set(objects.filter((o) => o.type === 'table').map((o) => o.name))
  for (const t of EXPECTED_TABLES) {
    expect(tableNames.has(t), `缺少表 ${t}`).toBe(true)
  }
  const viewNames = objects.filter((o) => o.type === 'view').map((o) => o.name)
  expect(viewNames).toContain('v_contract_progress')

  const fts = objects.find((o) => o.name === 'kb_chunks_fts')
  expect(fts).toBeDefined()
  expect((fts!.sql ?? '').toLowerCase()).toContain('using fts5')

  // 内置 manual_public 空间
  const manualSpaces = db.prepare(`SELECT * FROM mount_spaces WHERE code = 'manual_public'`).all() as any[]
  expect(manualSpaces).toHaveLength(1)
  expect(manualSpaces[0].name).toBe('公共知识库')
  expect(manualSpaces[0].ingest_mode).toBe('kb_only')
  expect(manualSpaces[0].enabled).toBe(1)
  const manual = getManualPublicSpace(db)
  expect(manual.code).toBe('manual_public')

  // app_settings 默认行
  const settings = db.prepare(`SELECT * FROM app_settings`).all() as any[]
  expect(settings).toHaveLength(1)
  const s = settings[0]
  expect(s.id).toBe(1)
  expect(s.base_url).toBe('https://api.siliconflow.cn/v1')
  expect(s.api_key_enc).toBe('')
  expect(s.webhook_url_enc).toBe('')
  expect(s.webhook_type).toBe('none')
  expect(s.ar_aging_alert_days).toBe(60)
  expect(s.max_ocr_pages_per_file).toBe(20)
  expect(s.daily_ocr_page_budget).toBe(2000)
  expect(s.scan_interval_min).toBe(3)
  expect(s.remind_hour).toBe(9)
  expect(s.similarity_threshold).toBeCloseTo(0.52, 4)
  expect(s.updated_at).toBeGreaterThan(0)
}

describe('数据库初始化与完整 DDL', () => {
  it('openDatabase(":memory:") 建齐全部表/视图/FTS5 虚表与内置数据', () => {
    const db = makeDb()
    assertSchemaAndDefaults(db)
    db.close()
  })

  it('os.tmpdir() 文件库建齐全部对象，重复打开幂等且数据持久', () => {
    const dir = makeTempDir('tv-ledger-db')
    const dbPath = join(dir, 'data', 'teamvault.sqlite')

    const db1 = openDatabase(dbPath)
    assertSchemaAndDefaults(db1)
    const cid = insertContract(db1, { contract_no: 'HT-PERSIST-001', total_amount: 12345.67 })
    db1.close()

    // 重新打开：表结构/内置数据保持幂等，不重复插入
    const db2 = openDatabase(dbPath)
    assertSchemaAndDefaults(db2)
    expect(count(db2, 'contracts')).toBe(1)
    const row = db2.prepare(`SELECT * FROM contracts WHERE id = ?`).get(cid) as any
    expect(row.contract_no).toBe('HT-PERSIST-001')
    expect(row.total_amount).toBeCloseTo(12345.67, 2)
    db2.close()

    // 清理该文件库产生的附属文件（wal/shm）
    for (const f of ['teamvault.sqlite', 'teamvault.sqlite-wal', 'teamvault.sqlite-shm']) {
      try {
        unlinkSync(join(dir, 'data', f))
      } catch {
        /* ignore */
      }
    }
    try {
      rmdirSync(join(dir, 'data'))
    } catch {
      /* ignore */
    }
  })
})

// ==================== 2. 合同进度视图精度 ====================

describe('v_contract_progress 进度视图精度', () => {
  it('先票后款/部分回款：金额与百分比精确到 0.01 / 0.1', () => {
    const db = makeDb()
    const cid = insertContract(db, {
      contract_no: 'HT-VIEW-001',
      customer_name: '甲方公司',
      project_name: '智慧园区',
      signing_entity: '总公司',
      total_amount: 100000,
      sign_date: '2024-01-10',
    })
    insertInvoice(db, {
      contract_id: cid,
      invoice_no: 'INV-V-001',
      issuer_entity: '总公司',
      buyer_name: '甲方公司',
      amount: 60000,
      issue_date: '2024-03-01',
    })
    insertPayment(db, {
      contract_id: cid,
      receiver_entity: '总公司',
      payer_name: '甲方公司',
      amount: 35000,
      pay_date: '2024-03-15',
    })

    const row = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cid) as ContractProgressRow
    expect(row.total_amount).toBeCloseTo(100000, 2)
    expect(row.invoiced_amount).toBeCloseTo(60000, 2)
    expect(row.paid_amount).toBeCloseTo(35000, 2)
    expect(row.unpaid_amount).toBeCloseTo(65000, 2)
    expect(row.invoiced_unpaid).toBeCloseTo(25000, 2)
    expect(row.paid_percent).toBeCloseTo(35.0, 1)
    expect(row.invoiced_percent).toBeCloseTo(60.0, 1)
    expect(row.overdue_milestone_count).toBe(0)

    // 明细查询返回关联发票与回款
    const details = getContractDetails(db, cid)!
    expect(details.contract.id).toBe(cid)
    expect(details.invoices).toHaveLength(1)
    expect(details.payments).toHaveLength(1)
    expect(details.milestones).toHaveLength(0)
    db.close()
  })

  it('voided 发票不计入 invoiced_amount/invoiced_unpaid，red_offset 仍计入（按 status != voided）', () => {
    const db = makeDb()
    const cid = insertContract(db, {
      contract_no: 'HT-VOID-001',
      customer_name: '甲方公司',
      project_name: '智慧园区',
      total_amount: 100000,
    })
    insertInvoice(db, {
      contract_id: cid,
      invoice_no: 'INV-VK-001',
      amount: 60000,
      issue_date: '2024-03-01',
    })
    insertPayment(db, { contract_id: cid, payer_name: '甲方公司', amount: 35000, pay_date: '2024-03-15' })

    // 新增 40000 发票并作废
    const voidId = insertInvoice(db, {
      contract_id: cid,
      invoice_no: 'INV-VK-002',
      amount: 40000,
      issue_date: '2024-04-01',
    })
    setInvoiceStatus(db, voidId, 'voided', 'finance', '重复开票作废')

    let row = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cid) as ContractProgressRow
    expect(row.invoiced_amount).toBeCloseTo(60000, 2)
    expect(row.invoiced_unpaid).toBeCloseTo(25000, 2)
    expect(row.invoiced_percent).toBeCloseTo(60.0, 1)

    // 作废发票仍然保留在正式表（不物理删票）
    const voidRow = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(voidId) as InvoiceRow
    expect(voidRow.status).toBe('voided')
    expect(voidRow.amount).toBe(40000)

    // 新增 10000 红冲发票：仍计入 invoiced_amount 与 invoiced_unpaid
    const redId = insertInvoice(db, {
      contract_id: cid,
      invoice_no: 'INV-VK-003',
      amount: 10000,
      issue_date: '2024-05-01',
    })
    setInvoiceStatus(db, redId, 'red_offset', 'finance', '部分红冲')

    row = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cid) as ContractProgressRow
    expect(row.invoiced_amount).toBeCloseTo(70000, 2)
    expect(row.invoiced_unpaid).toBeCloseTo(35000, 2)
    expect(row.invoiced_percent).toBeCloseTo(70.0, 1)
    expect(count(db, 'invoices')).toBe(3)

    // 列表排序按 invoiced_unpaid 正常工作
    const list = listContractProgress(db, { sortBy: 'invoiced_unpaid', sortDir: 'desc' })
    expect(list).toHaveLength(1)
    expect(list[0].invoiced_unpaid).toBeCloseTo(35000, 2)
    db.close()
  })
})

// ==================== 3. 收款节点与逾期/账龄 ====================

describe('contract_milestones 逾期节点与逾期应收', () => {
  it('v_contract_progress.overdue_milestone_count 精确统计待收且已过期的节点', () => {
    const db = makeDb()
    const cid = insertContract(db, { contract_no: 'HT-MS-001', total_amount: 100000 })

    insertMilestone(db, { contract_id: cid, stage_name: '预付款', planned_amount: 30000, due_date: dateOffset(-1), status: 'pending' })
    insertMilestone(db, { contract_id: cid, stage_name: '验收款', planned_amount: 40000, due_date: dateOffset(5), status: 'pending' })
    insertMilestone(db, { contract_id: cid, stage_name: '质保金', planned_amount: 10000, due_date: '', status: 'pending' })
    insertMilestone(db, { contract_id: cid, stage_name: '已收节点', planned_amount: 20000, due_date: dateOffset(-3), status: 'paid' })
    insertMilestone(db, { contract_id: cid, stage_name: '豁免节点', planned_amount: 5000, due_date: dateOffset(-3), status: 'waived' })

    let row = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cid) as ContractProgressRow
    expect(row.overdue_milestone_count).toBe(1)

    // 新增一个昨天到期的 pending 节点 → 计数变 2
    insertMilestone(db, { contract_id: cid, stage_name: '追加逾期', planned_amount: 2000, due_date: dateOffset(-1), status: 'pending' })
    row = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cid) as ContractProgressRow
    expect(row.overdue_milestone_count).toBe(2)

    // 仅按节点到期筛选：只返回有逾期节点的合同
    const overdueContracts = listContractProgress(db, { onlyOverdueMilestones: true })
    expect(overdueContracts.map((c) => c.id)).toEqual([cid])

    const details = getContractDetails(db, cid)!
    expect(details.milestones).toHaveLength(6)
    db.close()
  })

  it('listOverdueReceivables 返回逾期节点与超过 ar_aging_alert_days 的未回款发票合同', () => {
    const db = makeDb()
    db.prepare(`UPDATE app_settings SET ar_aging_alert_days = 30 WHERE id = 1`).run()

    const cOld = insertContract(db, {
      contract_no: 'HT-AR-OLD',
      customer_name: '老王公司',
      project_name: '旧账项目',
      total_amount: 100000,
    })
    insertInvoice(db, {
      contract_id: cOld,
      invoice_no: 'INV-AR-OLD',
      amount: 50000,
      issue_date: dateOffset(-90),
    })
    insertPayment(db, { contract_id: cOld, payer_name: '老王公司', amount: 10000, pay_date: dateOffset(-30) })
    insertMilestone(db, { contract_id: cOld, stage_name: '逾期预付款', planned_amount: 30000, due_date: dateOffset(-2), status: 'pending' })
    insertMilestone(db, { contract_id: cOld, stage_name: '未来验收款', planned_amount: 30000, due_date: dateOffset(7), status: 'pending' })
    insertMilestone(db, { contract_id: cOld, stage_name: '无到期日', planned_amount: 10000, due_date: '', status: 'pending' })

    const cNew = insertContract(db, {
      contract_no: 'HT-AR-NEW',
      customer_name: '新客户',
      project_name: '新项目',
      total_amount: 50000,
    })
    insertInvoice(db, {
      contract_id: cNew,
      invoice_no: 'INV-AR-NEW',
      amount: 20000,
      issue_date: dateOffset(-5),
    })
    insertMilestone(db, { contract_id: cNew, stage_name: '新逾期节点', planned_amount: 10000, due_date: dateOffset(-1), status: 'pending' })

    const cVoid = insertContract(db, {
      contract_no: 'HT-AR-VOID',
      customer_name: '作废公司',
      project_name: '作废项目',
      total_amount: 50000,
    })
    const voidInvId = insertInvoice(db, {
      contract_id: cVoid,
      invoice_no: 'INV-AR-VOID',
      amount: 30000,
      issue_date: dateOffset(-90),
      status: 'voided',
    })
    expect(voidInvId).toBeGreaterThan(0)
    insertMilestone(db, { contract_id: cVoid, stage_name: '已收', planned_amount: 5000, due_date: dateOffset(-3), status: 'paid' })

    const res = listOverdueReceivables(db)

    // 逾期节点：仅 pending + 有到期日 + 已过期
    expect(res.milestones).toHaveLength(2)
    const stageNames = res.milestones.map((m) => m.stage_name)
    expect(stageNames).toContain('逾期预付款')
    expect(stageNames).toContain('新逾期节点')
    expect(stageNames).not.toContain('未来验收款')
    expect(stageNames).not.toContain('无到期日')
    expect(stageNames).not.toContain('已收')
    for (const m of res.milestones) {
      expect(m.overdue_days).toBeGreaterThanOrEqual(1)
      expect(m.contract_no).toBeTruthy()
      expect(m.customer_name).toBeTruthy()
    }
    const oldMilestone = res.milestones.find((m) => m.stage_name === '逾期预付款')!
    expect(oldMilestone.contract_id).toBe(cOld)
    expect(oldMilestone.planned_amount).toBe(30000)
    expect(oldMilestone.overdue_days).toBeGreaterThanOrEqual(2)

    // 超期未回款发票合同：仅 cOld（cNew 未超 30 天，cVoid 作废不计且 invoiced_unpaid = 0）
    expect(res.contracts.map((c) => c.id)).toEqual([cOld])
    expect(res.contracts[0].invoiced_unpaid).toBeCloseTo(40000, 2)
    expect(res.contracts[0].oldest_invoice_days).toBeGreaterThanOrEqual(30)

    // 提示阈值可配置：调高后不再命中
    db.prepare(`UPDATE app_settings SET ar_aging_alert_days = 200 WHERE id = 1`).run()
    const res2 = listOverdueReceivables(db, { today: todayDateString() })
    expect(res2.contracts).toHaveLength(0)
    expect(res2.milestones).toHaveLength(2)
    db.close()
  })
})

// ==================== 4. 三层防重 ====================

describe('三层防重：文件哈希 / 唯一票号 / 业务指纹', () => {
  it('文件哈希层：nas_auto 首次生成草稿，同 file_hash 重复扫描被静默跳过', () => {
    const db = makeDb()
    const fields = {
      invoice_no: 'INV-DUP-001',
      amount: 5000,
      issue_date: '2024-06-01',
      buyer_name: '客户A',
      issuer_entity: '总公司',
    }
    const first = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'invoice',
      summary: 'NAS 扫描到发票',
      fields,
      created_by: 'scanner',
      file_hash: 'fh-dup-001',
    })
    expect(first.skipped).toBe(false)
    expect(first.draft).not.toBeNull()
    expect(first.draft!.file_hash).toBe('fh-dup-001')
    expect(first.draft!.duplicate_warning).toBe('')
    expect(first.duplicate?.action).toBe('ok')

    const second = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'invoice',
      summary: 'NAS 再次扫描同文件',
      fields,
      created_by: 'scanner',
      file_hash: 'fh-dup-001',
    })
    expect(second.skipped).toBe(true)
    expect(second.draft).toBeNull()
    expect(second.reason).toContain(`#${first.draft!.id}`)
    expect(count(db, 'pending_drafts')).toBe(1)

    // 不同 record_type 的 nas_auto 同样在 pending 草稿层被跳过
    const c1 = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'contract',
      summary: 'NAS 扫描合同',
      fields: { contract_no: 'HT-NAS-001', customer_name: '客户A', project_name: '项目A', total_amount: 1000 },
      created_by: 'scanner',
      file_hash: 'fh-nas-contract-1',
    })
    expect(c1.skipped).toBe(false)
    const c2 = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'contract',
      summary: 'NAS 再次扫描合同',
      fields: { contract_no: 'HT-NAS-001', customer_name: '客户A', project_name: '项目A', total_amount: 1000 },
      created_by: 'scanner',
      file_hash: 'fh-nas-contract-1',
    })
    expect(c2.skipped).toBe(true)
    expect(count(db, 'pending_drafts')).toBe(2)
    db.close()
  })

  it('文件哈希层：人工上传同 file_hash 仍建草稿，但 duplicate_warning 含记录号', () => {
    const db = makeDb()
    const fields = {
      invoice_no: 'INV-DUP-002',
      amount: 8000,
      issue_date: '2024-06-02',
      buyer_name: '客户B',
    }
    const first = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'invoice',
      summary: '扫描发票',
      fields,
      created_by: 'scanner',
      file_hash: 'fh-dup-002',
    })
    const confirmed = confirmDraft(db, first.draft!.id, { username: 'alice' })
    const recordId = confirmed.record_id

    // 已确认入正式表后，nas_auto 再次扫描 → 正式表命中并跳过
    const again = createDraft(db, {
      source_origin: 'nas_auto',
      record_type: 'invoice',
      summary: '再次扫描',
      fields,
      created_by: 'scanner',
      file_hash: 'fh-dup-002',
    })
    expect(again.skipped).toBe(true)
    expect(again.existingId).toBe(recordId)
    expect(again.reason).toContain('该文件此前已处理过')
    expect(again.reason).toContain(`#${recordId}`)

    // 人工上传同一文件：允许建草稿但标红警告（含记录号）
    const upload = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '人工上传同一张发票',
      fields: {
        invoice_no: 'INV-DUP-002-B',
        amount: 8000,
        issue_date: '2024-06-02',
        buyer_name: '客户B',
      },
      created_by: 'alice',
      file_hash: 'fh-dup-002',
    })
    expect(upload.skipped).toBe(false)
    expect(upload.draft).not.toBeNull()
    expect(upload.duplicate?.action).toBe('warn')
    expect(upload.draft!.duplicate_warning).not.toBe('')
    expect(upload.draft!.duplicate_warning).toContain('该文件此前已处理过')
    expect(upload.draft!.duplicate_warning).toContain(`记录 #${recordId}`)
    db.close()
  })

  it('唯一票号层：重复 invoice_no 触发 block 强警告且 confirmDraft 被拒，改号后确认成功', () => {
    const db = makeDb()
    const d1 = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '发票A',
      fields: { invoice_no: 'INV-UNIQ-001', amount: 3000, issue_date: '2024-07-01', buyer_name: '客户C' },
      created_by: 'alice',
      file_hash: 'fh-uniq-a',
    })
    const rec1 = confirmDraft(db, d1.draft!.id, { username: 'alice' })

    const dup = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '重复票号发票',
      fields: { invoice_no: 'INV-UNIQ-001', amount: 3000, issue_date: '2024-07-02', buyer_name: '客户C' },
      created_by: 'bob',
      file_hash: 'fh-uniq-b',
    })
    expect(dup.skipped).toBe(false)
    expect(dup.duplicate?.action).toBe('block')
    expect(dup.draft).not.toBeNull()
    expect(dup.draft!.duplicate_warning).toContain('发票号 INV-UNIQ-001 已存在')
    expect(dup.draft!.duplicate_warning).toContain(`#${rec1.record_id}`)

    // 未改号直接确认：被拒且不写入正式表
    expect(() => confirmDraft(db, dup.draft!.id, { username: 'bob' })).toThrow(/已存在|禁止覆盖/)
    expect(count(db, 'invoices')).toBe(1)
    expect(getDraft(db, dup.draft!.id)!.status).toBe('pending')

    // 改号后确认成功
    const fixed = confirmDraft(db, dup.draft!.id, { username: 'bob', fields: { invoice_no: 'INV-UNIQ-002' } })
    expect(fixed.record_id).toBeGreaterThan(0)
    const inv = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(fixed.record_id) as InvoiceRow
    expect(inv.invoice_no).toBe('INV-UNIQ-002')
    expect(count(db, 'invoices')).toBe(2)
    db.close()
  })

  it('唯一票号层：重复 contract_no 触发 block 强警告且确认被拒，改号后确认成功', () => {
    const db = makeDb()
    const cFields = {
      contract_no: 'HT-UNIQ-001',
      customer_name: '客户D',
      project_name: '项目D',
      total_amount: 100000,
    }
    const c1 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'contract',
      summary: '合同A',
      fields: cFields,
      created_by: 'alice',
    })
    const rec1 = confirmDraft(db, c1.draft!.id, { username: 'alice' })

    const dup = createDraft(db, {
      source_origin: 'chat',
      record_type: 'contract',
      summary: '重复合同号',
      fields: { ...cFields, project_name: '项目D二期' },
      created_by: 'bob',
    })
    expect(dup.duplicate?.action).toBe('block')
    expect(dup.draft!.duplicate_warning).toContain('合同号 HT-UNIQ-001 已存在')
    expect(dup.draft!.duplicate_warning).toContain(`#${rec1.record_id}`)

    expect(() => confirmDraft(db, dup.draft!.id, { username: 'bob' })).toThrow(/已存在|禁止覆盖/)
    expect(count(db, 'contracts')).toBe(1)

    const fixed = confirmDraft(db, dup.draft!.id, { username: 'bob', fields: { contract_no: 'HT-UNIQ-002' } })
    const row = db.prepare(`SELECT * FROM contracts WHERE id = ?`).get(fixed.record_id) as any
    expect(row.contract_no).toBe('HT-UNIQ-002')
    expect(count(db, 'contracts')).toBe(2)
    db.close()
  })

  it('业务指纹层：payments / quotes 同金额同日重复时警告「疑似同日同金额重复记录」', () => {
    const db = makeDb()

    // ---- payments ----
    const p1 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'payment',
      summary: '收款1',
      fields: { payer_name: '甲公司', amount: 12000, pay_date: '2024-05-20', receiver_entity: '总公司' },
      created_by: 'alice',
      file_hash: 'fh-pay-1',
    })
    const pRec = confirmDraft(db, p1.draft!.id, { username: 'alice' })
    const pStored = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(pRec.record_id) as PaymentRow
    expect(pStored.business_fp).toBe('甲公司|12000.00|2024-05-20')

    const p2 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'payment',
      summary: '疑似重复收款',
      fields: { payer_name: ' 甲 公司 ', amount: 12000, pay_date: '2024-05-20' },
      created_by: 'bob',
      file_hash: 'fh-pay-2',
    })
    expect(p2.skipped).toBe(false)
    expect(p2.duplicate?.action).toBe('warn')
    expect(p2.draft!.duplicate_warning).toContain('疑似同日同金额重复记录')
    expect(p2.draft!.duplicate_warning).toContain(`#${pRec.record_id}`)

    // 不同金额不告警
    const p3 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'payment',
      summary: '另一笔收款',
      fields: { payer_name: '甲公司', amount: 13000, pay_date: '2024-05-20' },
      created_by: 'bob',
      file_hash: 'fh-pay-3',
    })
    expect(p3.duplicate?.action).toBe('ok')
    expect(p3.draft!.duplicate_warning).toBe('')

    // 不同日期不告警
    const p4 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'payment',
      summary: '次日收款',
      fields: { payer_name: '甲公司', amount: 12000, pay_date: '2024-05-21' },
      created_by: 'bob',
      file_hash: 'fh-pay-4',
    })
    expect(p4.duplicate?.action).toBe('ok')
    expect(p4.draft!.duplicate_warning).toBe('')

    // ---- quotes ----
    const q1 = createDraft(db, {
      source_origin: 'upload',
      record_type: 'quote',
      summary: '报价1',
      fields: { customer_name: '乙公司', project_or_product: '设备', amount: 8800, quoted_date: '2024-04-01' },
      created_by: 'alice',
      file_hash: 'fh-q-1',
    })
    const qRec = confirmDraft(db, q1.draft!.id, { username: 'alice' })
    const qStored = db.prepare(`SELECT * FROM quotes WHERE id = ?`).get(qRec.record_id) as QuoteRow
    expect(qStored.business_fp).toBe('乙公司|8800.00|2024-04-01')

    const q2 = createDraft(db, {
      source_origin: 'upload',
      record_type: 'quote',
      summary: '疑似重复报价',
      fields: {
        customer_name: '乙公司',
        project_or_product: '设备二期',
        amount: '8,800',
        quoted_date: '2024/4/1',
      },
      created_by: 'bob',
      file_hash: 'fh-q-2',
    })
    expect(q2.skipped).toBe(false)
    expect(q2.duplicate?.action).toBe('warn')
    expect(q2.draft!.duplicate_warning).toContain('疑似同日同金额重复记录')
    expect(q2.draft!.duplicate_warning).toContain(`#${qRec.record_id}`)
    db.close()
  })

  it('computeBusinessFp 稳定性：空白/全半角/金额日期格式归一到同一指纹', () => {
    const a = computeBusinessFp('payment', { payer_name: '甲 公司', amount: '12,000', pay_date: '2024/5/20' })
    const b = computeBusinessFp('payment', { payer_name: '　甲公司　', amount: 12000, pay_date: '2024-05-20' })
    expect(a).toBe('甲公司|12000.00|2024-05-20')
    expect(b).toBe(a)

    // 字段别名（payer / date）也得到相同指纹
    const c = computeBusinessFp('payment', { payer: '甲公司', amount: 12000, date: '2024-05-20' })
    expect(c).toBe(a)

    // 任一维度不同 → 指纹不同
    expect(computeBusinessFp('payment', { payer_name: '甲公司', amount: 12000, pay_date: '2024-05-21' })).not.toBe(a)
    expect(computeBusinessFp('payment', { payer_name: '乙公司', amount: 12000, pay_date: '2024-05-20' })).not.toBe(a)
    expect(computeBusinessFp('payment', { payer_name: '甲公司', amount: 12000.01, pay_date: '2024-05-20' })).not.toBe(a)

    // quote：全角字母数字与半角归一
    const fw = computeBusinessFp('quote', {
      customer_name: 'ＡＢＣ公司',
      amount: '５０００．５',
      quoted_date: '2024-06-01',
    })
    expect(fw).toBe('abc公司|5000.50|2024-06-01')
    const hw = computeBusinessFp('quote', {
      customer_name: 'ABC 公司',
      amount: '5000.5',
      quoted_date: '2024/6/1',
    })
    expect(hw).toBe(fw)

    // 其他类型：字段顺序无关的稳定 sha256
    const fp1 = computeBusinessFp('expiration', {
      target_name: '张三',
      expire_date: '2024-12-31',
      category: '人员证书',
    })
    const fp2 = computeBusinessFp('expiration', {
      category: '人员证书',
      expire_date: '2024-12-31',
      target_name: '张三',
    })
    expect(fp1).toBe(fp2)
    expect(fp1).toMatch(/^[0-9a-f]{64}$/)
    expect(computeBusinessFp('expiration', { target_name: '李四', expire_date: '2024-12-31', category: '人员证书' })).not.toBe(fp1)

    // 空字段同样稳定
    expect(computeBusinessFp('payment', {})).toBe('|0.00|')
    expect(computeBusinessFp('payment', null)).toBe('|0.00|')
  })
})

// ==================== 5. 草稿流程（创建/确认/撤销/丢弃） ====================

describe('待确认草稿流程与 10 秒撤销', () => {
  it('createDraft → listDrafts → confirmDraft 写入正式表（合同/发票/收款/报价/到期）', () => {
    const db = makeDb()

    // 合同
    const cDraft = createDraft(db, {
      source_origin: 'chat',
      record_type: 'contract',
      summary: '合同草稿',
      fields: {
        contract_no: 'HT-FLOW-001',
        customer_name: '甲方科技',
        project_name: '智慧园区',
        signing_entity: '总公司',
        total_amount: 100000,
        sign_date: '2024-01-10',
        note: '首期款 30%',
      },
      created_by: 'alice',
    })
    expect(cDraft.draft!.status).toBe('pending')
    expect(cDraft.draft!.record_type).toBe('contract')
    expect(cDraft.draft!.created_by).toBe('alice')
    const cDraftRow = listDrafts(db, { status: 'pending' })
    expect(cDraftRow.map((d) => d.id)).toContain(cDraft.draft!.id)

    const cRes = confirmDraft(db, cDraft.draft!.id, { username: 'alice' })
    expect(cRes.ok).toBe(true)
    expect(cRes.record_type).toBe('contract')
    expect(cRes.draft.status).toBe('confirmed')
    expect(cRes.draft.confirmed_record_id).toBe(cRes.record_id)
    expect(cRes.draft.resolved_at).toBeTypeOf('number')
    expect(cRes.draft.duplicate_warning).toBe('')

    // 发票（关联合同）
    const invDraft = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '发票草稿',
      fields: {
        invoice_no: 'INV-FLOW-001',
        amount: 60000,
        issue_date: '2024-02-01',
        issuer_entity: '总公司',
        buyer_name: '甲方科技',
      },
      created_by: 'alice',
      suggested_contract_id: cRes.record_id,
      file_hash: 'fh-inv-flow',
    })
    const invRes = confirmDraft(db, invDraft.draft!.id, { username: 'alice' })
    const invRow = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invRes.record_id) as InvoiceRow
    expect(invRow.contract_id).toBe(cRes.record_id)
    expect(invRow.invoice_no).toBe('INV-FLOW-001')
    expect(invRow.amount).toBeCloseTo(60000, 2)
    expect(invRow.issue_date).toBe('2024-02-01')
    expect(invRow.status).toBe('valid')
    expect(invRow.buyer_name).toBe('甲方科技')
    expect(invRow.file_hash).toBe('fh-inv-flow')

    // 收款（关联合同）
    const payDraft = createDraft(db, {
      source_origin: 'chat',
      record_type: 'payment',
      summary: '收款草稿',
      fields: {
        payer_name: '甲方科技',
        amount: 35000,
        pay_date: '2024-02-15',
        receiver_entity: '总公司',
        contract_id: cRes.record_id,
      },
      created_by: 'bob',
    })
    const payRes = confirmDraft(db, payDraft.draft!.id, { username: 'bob' })
    const payRow = db.prepare(`SELECT * FROM payments WHERE id = ?`).get(payRes.record_id) as PaymentRow
    expect(payRow.contract_id).toBe(cRes.record_id)
    expect(payRow.amount).toBeCloseTo(35000, 2)
    expect(payRow.pay_date).toBe('2024-02-15')
    expect(payRow.business_fp).toBe('甲方科技|35000.00|2024-02-15')

    // 报价
    const quoteDraft = createDraft(db, {
      source_origin: 'chat',
      record_type: 'quote',
      summary: '报价草稿',
      fields: {
        customer_name: '甲方科技',
        project_or_product: '智慧园区二期',
        amount: 50000,
        quoted_date: '2024-03-01',
        owner_name: 'bob',
      },
      created_by: 'bob',
    })
    const quoteRes = confirmDraft(db, quoteDraft.draft!.id, { username: 'bob' })
    const quoteRow = db.prepare(`SELECT * FROM quotes WHERE id = ?`).get(quoteRes.record_id) as QuoteRow
    expect(quoteRow.customer_name).toBe('甲方科技')
    expect(quoteRow.project_or_product).toBe('智慧园区二期')
    expect(quoteRow.amount).toBeCloseTo(50000, 2)
    expect(quoteRow.quoted_date).toBe('2024-03-01')
    expect(quoteRow.owner_name).toBe('bob')
    expect(quoteRow.created_by).toBe('bob')
    expect(quoteRow.business_fp).toBe('甲方科技|50000.00|2024-03-01')

    // 到期提醒
    const expDraft = createDraft(db, {
      source_origin: 'chat',
      record_type: 'expiration',
      summary: '证书到期',
      fields: {
        target_name: '张三-一级建造师',
        category: '人员证书',
        expire_date: '2025-01-01',
        remind_days: 45,
        owner_name: 'bob',
      },
      created_by: 'bob',
    })
    const expRes = confirmDraft(db, expDraft.draft!.id, { username: 'bob' })
    const expRow = db.prepare(`SELECT * FROM expirations WHERE id = ?`).get(expRes.record_id) as any
    expect(expRow.target_name).toBe('张三-一级建造师')
    expect(expRow.category).toBe('人员证书')
    expect(expRow.expire_date).toBe('2025-01-01')
    expect(expRow.remind_days).toBe(45)
    expect(expRow.status).toBe('active')

    // 正式表进度视图联动（合同 100000 + 发票 60000 + 回款 35000）
    const progress = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(cRes.record_id) as ContractProgressRow
    expect(progress.invoiced_amount).toBeCloseTo(60000, 2)
    expect(progress.paid_amount).toBeCloseTo(35000, 2)
    expect(progress.unpaid_amount).toBeCloseTo(65000, 2)
    expect(progress.invoiced_unpaid).toBeCloseTo(25000, 2)
    expect(progress.paid_percent).toBeCloseTo(35.0, 1)
    expect(progress.invoiced_percent).toBeCloseTo(60.0, 1)

    // listDrafts 状态与类型过滤
    expect(listDrafts(db, { status: 'confirmed' })).toHaveLength(5)
    expect(listDrafts(db, { status: 'pending' })).toHaveLength(0)
    const invoiceDrafts = listDrafts(db, { record_type: 'invoice' })
    expect(invoiceDrafts).toHaveLength(1)
    expect(invoiceDrafts[0].status).toBe('confirmed')

    // 已确认草稿不能重复确认
    expect(() => confirmDraft(db, cDraft.draft!.id, { username: 'alice' })).toThrow(/已确认入库/)
    db.close()
  })

  it('10 秒内 undoConfirm 删除正式记录并恢复 pending，可再次确认', () => {
    const db = makeDb()
    const d = createDraft(db, {
      source_origin: 'chat',
      record_type: 'invoice',
      summary: '待撤销发票',
      fields: { invoice_no: 'INV-UNDO-001', amount: 12000, issue_date: '2024-06-10', buyer_name: '客户U' },
      created_by: 'alice',
    })
    const confirmed = confirmDraft(db, d.draft!.id, { username: 'alice' })
    expect(count(db, 'invoices')).toBe(1)
    expect(confirmed.draft.status).toBe('confirmed')

    const undone = undoConfirm(db, d.draft!.id, 'alice')
    expect(undone.status).toBe('pending')
    expect(undone.confirmed_record_id).toBeNull()
    expect(undone.resolved_at).toBeNull()
    // 正式表记录被删除
    expect(db.prepare(`SELECT COUNT(*) AS n FROM invoices WHERE id = ?`).get(confirmed.record_id).n).toBe(0)
    expect(count(db, 'invoices')).toBe(0)

    // 注入 nowMs：10 秒内（例如确认后 5 秒）允许撤销
    const reconfirmed = confirmDraft(db, d.draft!.id, { username: 'alice' })
    const withinWindow = undoConfirm(db, d.draft!.id, 'alice', {
      nowMs: reconfirmed.draft.resolved_at! + 5000,
    })
    expect(withinWindow.status).toBe('pending')
    expect(count(db, 'invoices')).toBe(0)

    // 合同类型同样可以撤销
    const cDraft = createDraft(db, {
      source_origin: 'chat',
      record_type: 'contract',
      summary: '待撤销合同',
      fields: { contract_no: 'HT-UNDO-001', customer_name: '客户U', project_name: '项目U', total_amount: 50000 },
      created_by: 'alice',
    })
    const cConfirmed = confirmDraft(db, cDraft.draft!.id, { username: 'alice' })
    expect(count(db, 'contracts')).toBe(1)
    const cUndone = undoConfirm(db, cDraft.draft!.id, 'alice')
    expect(cUndone.status).toBe('pending')
    expect(count(db, 'contracts')).toBe(0)
    expect(db.prepare(`SELECT COUNT(*) AS n FROM contracts WHERE id = ?`).get(cConfirmed.record_id).n).toBe(0)
    db.close()
  })

  it('超过 10 秒撤销被拒绝（opts.nowMs 注入），正式记录保留', () => {
    const db = makeDb()
    const d = createDraft(db, {
      source_origin: 'chat',
      record_type: 'invoice',
      summary: '超时发票',
      fields: { invoice_no: 'INV-UNDO-002', amount: 22000, issue_date: '2024-06-11', buyer_name: '客户T' },
      created_by: 'alice',
    })
    const confirmed = confirmDraft(db, d.draft!.id, { username: 'alice' })
    const resolvedAt = confirmed.draft.resolved_at!

    // 10 秒 + 1 毫秒 → 拒绝
    expect(() =>
      undoConfirm(db, d.draft!.id, 'alice', { nowMs: resolvedAt + 10_001 }),
    ).toThrow(/超过 10 秒/)

    // 记录未被删除，草稿仍为 confirmed
    expect(db.prepare(`SELECT COUNT(*) AS n FROM invoices WHERE id = ?`).get(confirmed.record_id).n).toBe(1)
    const still = getDraft(db, d.draft!.id)!
    expect(still.status).toBe('confirmed')
    expect(still.confirmed_record_id).toBe(confirmed.record_id)

    // 恰好 10 秒边界仍允许（未超过 windowMs）
    const boundary = undoConfirm(db, d.draft!.id, 'alice', { nowMs: resolvedAt + 10_000 })
    expect(boundary.status).toBe('pending')
    expect(count(db, 'invoices')).toBe(0)
    db.close()
  })

  it('discardDraft 丢弃草稿后不可确认或重复丢弃', () => {
    const db = makeDb()
    const d = createDraft(db, {
      source_origin: 'chat',
      record_type: 'expiration',
      summary: '证书到期草稿',
      fields: { target_name: '李四-安全员证', expire_date: '2025-06-30' },
      created_by: 'alice',
    })
    const discarded = discardDraft(db, d.draft!.id, 'alice')
    expect(discarded.status).toBe('discarded')
    expect(discarded.resolved_at).toBeTypeOf('number')

    expect(() => confirmDraft(db, d.draft!.id, { username: 'alice' })).toThrow(/已丢弃/)
    expect(() => discardDraft(db, d.draft!.id, 'alice')).toThrow(/已被丢弃/)
    expect(count(db, 'expirations')).toBe(0)
    expect(listDrafts(db, { status: 'discarded' }).map((x) => x.id)).toContain(d.draft!.id)
    db.close()
  })
})

// ==================== 6. 别名与合同匹配 ====================

describe('别名库与合同匹配打分', () => {
  it('learnAlias + resolveCanonicalName：学习、幂等、更新指向、拒绝非法输入', () => {
    const db = makeDb()

    expect(resolveCanonicalName(db, '未知公司')).toBe('未知公司')
    expect(resolveCanonicalName(db, '')).toBe('')
    expect(resolveCanonicalName(db, null)).toBe('')

    expect(learnAlias(db, { canonical_name: '甲方科技有限公司', alias_name: '甲方科技', created_by: 'alice' })).toEqual({ ok: true })
    expect(resolveCanonicalName(db, '甲方科技')).toBe('甲方科技有限公司')
    expect(resolveCanonicalName(db, ' 甲方科技 ')).toBe('甲方科技有限公司')

    // 幂等：重复学习不新增行
    expect(learnAlias(db, { canonical_name: '甲方科技有限公司', alias_name: '甲方科技' })).toEqual({ ok: true })
    expect((db.prepare(`SELECT COUNT(*) AS n FROM entity_aliases`).get() as { n: number }).n).toBe(1)

    // 标准名本身解析返回标准名
    expect(learnAlias(db, { canonical_name: '乙方贸易有限公司', alias_name: '乙方贸易' })).toEqual({ ok: true })
    expect(resolveCanonicalName(db, '乙方贸易有限公司')).toBe('乙方贸易有限公司')
    // 归一化后匹配（忽略空格/全角）
    expect(resolveCanonicalName(db, '乙方　贸易')).toBe('乙方贸易有限公司')

    // 已存在别名可更新指向
    expect(learnAlias(db, { canonical_name: '甲方集团有限公司', alias_name: '甲方科技' })).toEqual({ ok: true })
    expect(resolveCanonicalName(db, '甲方科技')).toBe('甲方集团有限公司')

    // 别名与标准名等价、空值、别名撞已有标准名 → 拒绝
    expect(learnAlias(db, { canonical_name: '甲方科技', alias_name: '甲方科技' })).toEqual({ ok: false })
    expect(learnAlias(db, { canonical_name: '', alias_name: 'x' })).toEqual({ ok: false })
    expect(learnAlias(db, { canonical_name: 'x', alias_name: '' })).toEqual({ ok: false })
    expect(learnAlias(db, { canonical_name: '丙公司', alias_name: '甲方集团有限公司' })).toEqual({ ok: false })
    db.close()
  })

  it('scoreContractsForRecord：合同号精确 / 客户名 / 别名 / 项目关键词 / 未收尾款加分', () => {
    const db = makeDb()
    const c1 = insertContract(db, {
      contract_no: 'HT-M-001',
      customer_name: '甲方科技有限公司',
      project_name: '智慧园区综合管理平台',
      total_amount: 200000,
    })
    const c2 = insertContract(db, {
      contract_no: 'HT-M-002',
      customer_name: '乙方贸易有限公司',
      project_name: '办公楼装修工程',
      total_amount: 80000,
    })

    // 1) 合同号精确（忽略大小写空格）+100，自动选中
    let res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { contract_no: '  ht-m-001 ', amount: 50000 },
    })
    expect(res.auto_selected).toBe(true)
    expect(res.suggested_contract_id).toBe(c1)
    expect(res.candidates[0].contract_id).toBe(c1)
    expect(res.candidates[0].score).toBeGreaterThanOrEqual(100)
    expect(res.candidates[0].reasons).toContain('contract_no_exact')
    // 无关合同（c2）最多只拿到“金额未超尾款”10 分，不带合同号/客户/项目命中理由
    const unrelated = res.candidates.find((c) => c.contract_id === c2)
    if (unrelated) {
      expect(unrelated.score).toBe(10)
      expect(unrelated.reasons).toEqual(['amount_within_unpaid'])
      expect(res.candidates[0].score - unrelated.score).toBeGreaterThanOrEqual(20)
    }

    // 2) 客户名精确 +40，金额未超尾款 +10 = 50（< 70 不自动选中）
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '甲方科技有限公司', amount: 1000 },
    })
    expect(res.candidates[0].contract_id).toBe(c1)
    expect(res.candidates[0].reasons).toContain('customer_exact')
    expect(res.candidates[0].reasons).toContain('amount_within_unpaid')
    expect(res.candidates[0].score).toBe(50)
    expect(res.auto_selected).toBe(false)
    expect(res.suggested_contract_id).toBeNull()

    // 3) 客户名包含关系 +20
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '甲方科技', amount: 1000 },
    })
    expect(res.candidates[0].contract_id).toBe(c1)
    expect(res.candidates[0].reasons).toContain('customer_contains')
    expect(res.candidates[0].score).toBe(30)

    // 4) 别名展开后视为客户名精确 +40
    expect(learnAlias(db, { canonical_name: '甲方科技有限公司', alias_name: '甲方科技' })).toEqual({ ok: true })
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '甲方科技', amount: 1000 },
    })
    expect(res.candidates[0].contract_id).toBe(c1)
    expect(res.candidates[0].reasons).toContain('customer_exact')
    expect(res.candidates[0].score).toBe(50)

    // 5) 项目关键词命中 +30
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { project_name: '智慧园区综合管理平台二期', amount: 1 },
    })
    expect(res.candidates[0].contract_id).toBe(c1)
    expect(res.candidates[0].reasons).toContain('project_keyword')
    expect(res.candidates[0].score).toBe(40)

    // 6) 未收尾款加分：回款后尾款 40000
    insertPayment(db, { contract_id: c1, payer_name: '甲方科技有限公司', amount: 160000, pay_date: '2024-02-01' })
    res = scoreContractsForRecord(db, {
      record_type: 'payment',
      fields: { customer_name: '甲方科技有限公司', amount: 30000 },
    })
    expect(res.candidates[0].reasons).toContain('amount_within_unpaid')
    expect(res.candidates[0].score).toBe(50)

    res = scoreContractsForRecord(db, {
      record_type: 'payment',
      fields: { customer_name: '甲方科技有限公司', amount: 50000 },
    })
    expect(res.candidates[0].reasons).not.toContain('amount_within_unpaid')
    expect(res.candidates[0].score).toBe(40)

    // 7) 显式指定 contract_id 直接锁定
    res = scoreContractsForRecord(db, { record_type: 'invoice', fields: {}, contract_id: c2 })
    expect(res.auto_selected).toBe(true)
    expect(res.suggested_contract_id).toBe(c2)
    expect(res.candidates[0].reasons).toContain('contract_id_explicit')

    // 项目关键词提取
    const keywords = extractProjectKeywords('智慧园区 综合平台', '二期工程')
    expect(keywords).toContain('智慧园区')
    expect(keywords).toContain('综合平台')
    expect(keywords).toContain('二期工程')
    db.close()
  })

  it('scoreContractsForRecord：auto_selected 需 ≥70 分且领先第二名 ≥20 分', () => {
    const db = makeDb()
    const a = insertContract(db, {
      contract_no: 'HT-TIE-A',
      customer_name: '丙公司',
      project_name: '数据中心建设项目',
      total_amount: 100000,
    })
    const b = insertContract(db, {
      contract_no: 'HT-TIE-B',
      customer_name: '丙公司',
      project_name: '数据中心建设项目',
      total_amount: 100000,
    })

    // 两家合同均为 40（客户）+30（项目关键词）+10（金额）= 80 分打平 → 不自动选中
    let res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '丙公司', project_name: '数据中心建设项目', amount: 10000 },
    })
    expect(res.candidates).toHaveLength(2)
    expect(res.candidates[0].score).toBe(80)
    expect(res.candidates[1].score).toBe(80)
    expect(res.auto_selected).toBe(false)
    expect(res.suggested_contract_id).toBeNull()

    // 拉开领先优势：B 项目改为无关名称 → A 80, B 50，领先 30 ≥ 20 → 自动选中 A
    db.prepare(`UPDATE contracts SET project_name = '办公室维修' WHERE id = ?`).run(b)
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '丙公司', project_name: '数据中心建设项目', amount: 10000 },
    })
    expect(res.candidates[0].contract_id).toBe(a)
    expect(res.candidates[0].score).toBe(80)
    expect(res.candidates[1].contract_id).toBe(b)
    expect(res.candidates[1].score).toBe(50)
    expect(res.auto_selected).toBe(true)
    expect(res.suggested_contract_id).toBe(a)

    // 最高分未达 70（仅客户名 40）→ 即使领先也不自动选中
    res = scoreContractsForRecord(db, {
      record_type: 'invoice',
      fields: { customer_name: '丙公司', amount: 1 },
    })
    expect(res.candidates[0].score).toBe(50)
    expect(res.candidates[0].score).toBeLessThan(70)
    expect(res.auto_selected).toBe(false)
    expect(res.suggested_contract_id).toBeNull()
    db.close()
  })
})

// ==================== 7. 跨主体汇总 / 报价隔离 / CSV / 审计 ====================

describe('跨主体汇总、报价行级隔离、CSV 导出与审计日志', () => {
  it('summarizeFinance：none / signing_entity / issuer_entity / receiver_entity 数值准确', () => {
    const db = makeDb()
    // 合同一：总公司
    const c1 = insertContract(db, {
      contract_no: 'HT-E-001',
      customer_name: '甲客户',
      project_name: '甲项目',
      signing_entity: '总公司',
      total_amount: 100000,
    })
    insertInvoice(db, {
      contract_id: c1,
      invoice_no: 'INV-E-001',
      issuer_entity: '总公司',
      buyer_name: '甲客户',
      amount: 60000,
      issue_date: '2024-04-01',
    })
    insertPayment(db, {
      contract_id: c1,
      receiver_entity: '总公司',
      payer_name: '甲客户',
      amount: 30000,
      pay_date: '2024-04-10',
    })
    // 合同二：分公司
    const c2 = insertContract(db, {
      contract_no: 'HT-E-002',
      customer_name: '乙客户',
      project_name: '乙项目',
      signing_entity: '分公司',
      total_amount: 50000,
    })
    insertInvoice(db, {
      contract_id: c2,
      invoice_no: 'INV-E-002',
      issuer_entity: '分公司',
      buyer_name: '乙客户',
      amount: 50000,
      issue_date: '2024-05-01',
    })
    insertPayment(db, {
      contract_id: c2,
      receiver_entity: '分公司',
      payer_name: '乙客户',
      amount: 20000,
      pay_date: '2024-05-10',
    })

    // none：总体
    const none = summarizeFinance(db)
    expect(none.groupBy).toBe('none')
    expect(none.rows).toHaveLength(1)
    expect(none.rows[0].contract_count).toBe(2)
    expect(none.rows[0].contract_amount).toBeCloseTo(150000, 2)
    expect(none.rows[0].invoiced_amount).toBeCloseTo(110000, 2)
    expect(none.rows[0].paid_amount).toBeCloseTo(50000, 2)
    expect(none.rows[0].unpaid_amount).toBeCloseTo(100000, 2)
    expect(none.rows[0].invoiced_unpaid).toBeCloseTo(60000, 2)

    // signing_entity
    const bySigning = summarizeFinance(db, { groupBy: 'signing_entity' })
    expect(bySigning.groupBy).toBe('signing_entity')
    expect(bySigning.rows).toHaveLength(2)
    const hqSign = bySigning.rows.find((r) => r.entity === '总公司')!
    expect(hqSign.contract_count).toBe(1)
    expect(hqSign.contract_amount).toBeCloseTo(100000, 2)
    expect(hqSign.invoiced_amount).toBeCloseTo(60000, 2)
    expect(hqSign.paid_amount).toBeCloseTo(30000, 2)
    expect(hqSign.unpaid_amount).toBeCloseTo(70000, 2)
    expect(hqSign.invoiced_unpaid).toBeCloseTo(30000, 2)
    const fqSign = bySigning.rows.find((r) => r.entity === '分公司')!
    expect(fqSign.contract_count).toBe(1)
    expect(fqSign.contract_amount).toBeCloseTo(50000, 2)
    expect(fqSign.invoiced_amount).toBeCloseTo(50000, 2)
    expect(fqSign.paid_amount).toBeCloseTo(20000, 2)
    expect(fqSign.unpaid_amount).toBeCloseTo(30000, 2)
    expect(fqSign.invoiced_unpaid).toBeCloseTo(30000, 2)

    // issuer_entity
    const byIssuer = summarizeFinance(db, { groupBy: 'issuer_entity' })
    expect(byIssuer.groupBy).toBe('issuer_entity')
    expect(byIssuer.rows).toHaveLength(2)
    const hqIssuer = byIssuer.rows.find((r) => r.entity === '总公司')!
    expect(hqIssuer.contract_count).toBe(1)
    expect(hqIssuer.contract_amount).toBeCloseTo(100000, 2)
    expect(hqIssuer.invoiced_amount).toBeCloseTo(60000, 2)
    expect(hqIssuer.paid_amount).toBeCloseTo(30000, 2)
    expect(hqIssuer.unpaid_amount).toBeCloseTo(70000, 2)
    expect(hqIssuer.invoiced_unpaid).toBeCloseTo(30000, 2)
    const fqIssuer = byIssuer.rows.find((r) => r.entity === '分公司')!
    expect(fqIssuer.contract_count).toBe(1)
    expect(fqIssuer.contract_amount).toBeCloseTo(50000, 2)
    expect(fqIssuer.invoiced_amount).toBeCloseTo(50000, 2)
    expect(fqIssuer.paid_amount).toBeCloseTo(20000, 2)
    expect(fqIssuer.unpaid_amount).toBeCloseTo(30000, 2)
    expect(fqIssuer.invoiced_unpaid).toBeCloseTo(30000, 2)

    // receiver_entity
    const byReceiver = summarizeFinance(db, { groupBy: 'receiver_entity' })
    expect(byReceiver.groupBy).toBe('receiver_entity')
    expect(byReceiver.rows).toHaveLength(2)
    const hqRecv = byReceiver.rows.find((r) => r.entity === '总公司')!
    expect(hqRecv.contract_count).toBe(1)
    expect(hqRecv.contract_amount).toBeCloseTo(100000, 2)
    expect(hqRecv.invoiced_amount).toBeCloseTo(60000, 2)
    expect(hqRecv.paid_amount).toBeCloseTo(30000, 2)
    expect(hqRecv.unpaid_amount).toBeCloseTo(70000, 2)
    expect(hqRecv.invoiced_unpaid).toBeCloseTo(30000, 2)
    const fqRecv = byReceiver.rows.find((r) => r.entity === '分公司')!
    expect(fqRecv.contract_count).toBe(1)
    expect(fqRecv.contract_amount).toBeCloseTo(50000, 2)
    expect(fqRecv.invoiced_amount).toBeCloseTo(50000, 2)
    expect(fqRecv.paid_amount).toBeCloseTo(20000, 2)
    expect(fqRecv.unpaid_amount).toBeCloseTo(30000, 2)
    expect(fqRecv.invoiced_unpaid).toBeCloseTo(30000, 2)

    // 签约主体筛选
    const onlyHq = summarizeFinance(db, { groupBy: 'signing_entity', signingEntity: '总公司' })
    expect(onlyHq.rows).toHaveLength(1)
    expect(onlyHq.rows[0].entity).toBe('总公司')
    expect(onlyHq.rows[0].contract_amount).toBeCloseTo(100000, 2)
    db.close()
  })

  it('listContractProgress：搜索 / 客户别名展开 / 仅已开票未回款 / 仅逾期节点 / 排序', () => {
    const db = makeDb()
    const c1 = insertContract(db, {
      contract_no: 'HT-Q-001',
      customer_name: '甲客户',
      project_name: '智慧园区',
      signing_entity: '总公司',
      total_amount: 100000,
    })
    insertInvoice(db, { contract_id: c1, invoice_no: 'INV-Q-001', amount: 30000, issue_date: dateOffset(-10) })
    insertMilestone(db, { contract_id: c1, stage_name: '预付款', planned_amount: 30000, due_date: dateOffset(-1) })
    const c2 = insertContract(db, {
      contract_no: 'HT-Q-002',
      customer_name: '乙客户',
      project_name: '装修工程',
      signing_entity: '分公司',
      total_amount: 80000,
    })

    expect(learnAlias(db, { canonical_name: '甲客户', alias_name: '小甲' })).toEqual({ ok: true })

    // 搜索命中合同编号/项目
    const bySearch = listContractProgress(db, { search: 'HT-Q-002' })
    expect(bySearch.map((c) => c.id)).toEqual([c2])

    // 客户别名展开：用别名也能查到标准名合同
    const byCustomer = listContractProgress(db, { customer: '小甲' })
    expect(byCustomer.map((c) => c.id)).toEqual([c1])

    // 仅已开票未回款 / 仅逾期节点
    expect(listContractProgress(db, { onlyInvoicedUnpaid: true }).map((c) => c.id)).toEqual([c1])
    expect(listContractProgress(db, { onlyOverdueMilestones: true }).map((c) => c.id)).toEqual([c1])

    // 签约主体筛选
    expect(listContractProgress(db, { signingEntity: '分公司' }).map((c) => c.id)).toEqual([c2])

    // 排序：按总额升序
    const sorted = listContractProgress(db, { sortBy: 'total_amount', sortDir: 'asc' })
    expect(sorted.map((c) => c.id)).toEqual([c2, c1])

    // 非法 sortBy 回落到默认 id 排序，不抛错
    const fallback = listContractProgress(db, { sortBy: 'DROP TABLE contracts' as any })
    expect(fallback).toHaveLength(2)
    db.close()
  })

  it('listQuotes 行级隔离：无 can_view_all_quotes 只看本人，管理员/授权可见全部', () => {
    const db = makeDb()
    const aliceQ1 = insertQuote(db, {
      customer_name: '客户甲',
      project_or_product: '设备A',
      amount: 10000,
      quoted_date: '2024-03-01',
      created_by: 'alice',
    })
    const aliceQ2 = insertQuote(db, {
      customer_name: '客户乙',
      project_or_product: '设备B',
      amount: 20000,
      quoted_date: '2024-04-01',
      created_by: 'alice',
    })
    const bobQ = insertQuote(db, {
      customer_name: '客户丙',
      project_or_product: '设备C',
      amount: 30000,
      quoted_date: '2024-05-01',
      created_by: 'bob',
    })

    // 普通用户 alice 只看自己录入的
    const aliceList = listQuotes(db, { username: 'alice', can_view_all_quotes: 0, is_admin: 0 })
    expect(aliceList.map((q) => q.id).sort()).toEqual([aliceQ1, aliceQ2].sort())
    expect(aliceList.every((q) => q.created_by === 'alice')).toBe(true)
    expect(aliceList.map((q) => q.id)).not.toContain(bobQ)

    // bob 只看自己的
    const bobList = listQuotes(db, { username: 'bob', can_view_all_quotes: 0, is_admin: 0 })
    expect(bobList.map((q) => q.id)).toEqual([bobQ])

    // 未提供权限字段默认按普通用户处理
    expect(listQuotes(db, { username: 'alice' })).toHaveLength(2)
    // 无用户信息看不到任何报价
    expect(listQuotes(db, {} as any)).toHaveLength(0)

    // 有 can_view_all_quotes 可见全部
    const allByFlag = listQuotes(db, { username: 'alice', can_view_all_quotes: 1, is_admin: 0 })
    expect(allByFlag).toHaveLength(3)
    expect(allByFlag.map((q) => q.id)).toContain(bobQ)

    // 管理员可见全部
    const allByAdmin = listQuotes(db, { username: 'bob', is_admin: 1 })
    expect(allByAdmin).toHaveLength(3)

    // 搜索与排序在隔离范围内生效
    const searched = listQuotes(db, { username: 'alice' }, { search: '设备B' })
    expect(searched.map((q) => q.id)).toEqual([aliceQ2])
    const ordered = listQuotes(db, { username: 'alice' })
    expect(ordered[0].quoted_date >= ordered[1].quoted_date).toBe(true)
    db.close()
  })

  it('CSV 导出：UTF-8 BOM、逗号/引号/换行正确转义、金额数值正确', () => {
    // 单元格转义单测
    expect(escapeCsvCell('plain')).toBe('plain')
    expect(escapeCsvCell('a,b')).toBe('"a,b"')
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""')
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"')
    expect(escapeCsvCell(null)).toBe('')
    expect(escapeCsvCell(undefined)).toBe('')
    expect(escapeCsvCell(12.5)).toBe('12.5')
    expect(escapeCsvCell(false)).toBe('false')

    // buildCsv：BOM + 中文表头 + CRLF + 转义
    const built = buildCsv(
      [
        { key: 'a', label: '列A' },
        { key: 'b', label: '列,B' },
      ],
      [
        { a: 'x,y', b: 1 },
        { a: '"q"', b: 2 },
      ],
    )
    expect(built.startsWith('\uFEFF')).toBe(true)
    expect(built).toBe('\uFEFF列A,"列,B"\r\n"x,y",1\r\n"""q""",2\r\n')
    expect(buildCsv([], [])).toBe('\uFEFF')

    // 合同对账表导出
    const db = makeDb()
    const cid = insertContract(db, {
      contract_no: 'HT,Csv-001',
      customer_name: '甲"客户"',
      project_name: '项目,一期',
      signing_entity: '总公司',
      total_amount: 100000,
      sign_date: '2024-01-10',
      note: '首行\n第二行,含"引号"',
    })
    insertInvoice(db, { contract_id: cid, invoice_no: 'INV-CSV-1', amount: 60000, issue_date: '2024-03-01' })
    insertPayment(db, { contract_id: cid, payer_name: '甲客户', amount: 35000, pay_date: '2024-03-15' })

    const csv = exportContractsCsv(db)
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain('\r\n')

    const lines = csv.slice(1).split('\r\n').filter((l) => l.length > 0)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe(CONTRACT_CSV_COLUMNS.map((c) => c.label).join(','))
    expect(lines[0].startsWith('合同ID,合同编号,客户名称')).toBe(true)

    const rowLine = lines[1]
    expect(rowLine.startsWith(`${cid},"HT,Csv-001","甲""客户""","项目,一期",总公司,`)).toBe(true)
    expect(rowLine).toContain('100000.00')
    expect(rowLine).toContain('60000.00')
    expect(rowLine).toContain('35000.00')
    expect(rowLine).toContain('65000.00')
    expect(rowLine).toContain('25000.00')
    expect(rowLine).toContain('35.00')
    expect(rowLine).toContain('60.00')
    expect(rowLine).toContain('2024-01-10')
    expect(rowLine).toContain('进行中')
    expect(rowLine).toContain('"首行\n第二行,含""引号"""')

    // 对话卡片导出：数组自动取列并映射中文表头
    const cardCsv = exportCardsCsv([{ id: 1, customer_name: '甲', amount: 1000, contract_no: 'HT-1' }])
    expect(cardCsv.startsWith('\uFEFF')).toBe(true)
    expect(cardCsv).toContain('ID,客户名称,金额,合同编号')
    expect(cardCsv).toContain('1,甲,1000,HT-1')

    // 显式 columns/rows 形式
    const explicit = exportCardsCsv({
      columns: [
        { key: 'entity', label: '主体' },
        { key: 'paid_amount', label: '已回款金额' },
      ],
      rows: [{ entity: '总公司', paid_amount: 1000.5 }],
    })
    expect(explicit).toContain('主体,已回款金额')
    expect(explicit).toContain('总公司,1000.5')
    db.close()
  })

  it('audit_logs 在创建/确认/作废/红冲/撤销/丢弃/权限变更后新增记录', () => {
    const db = makeDb()
    expect(count(db, 'audit_logs')).toBe(0)

    // 创建 + 确认发票
    const d1 = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '发票1',
      fields: { invoice_no: 'INV-AUD-001', amount: 10000, issue_date: '2024-06-01', buyer_name: '客户1' },
      created_by: 'alice',
      file_hash: 'fh-aud-1',
    })
    const rec1 = confirmDraft(db, d1.draft!.id, { username: 'alice' })
    // 作废
    setInvoiceStatus(db, rec1.record_id, 'voided', 'finance', '作废测试')

    // 第二张发票：确认 + 红冲
    const d2 = createDraft(db, {
      source_origin: 'upload',
      record_type: 'invoice',
      summary: '发票2',
      fields: { invoice_no: 'INV-AUD-002', amount: 20000, issue_date: '2024-06-02', buyer_name: '客户2' },
      created_by: 'alice',
      file_hash: 'fh-aud-2',
    })
    const rec2 = confirmDraft(db, d2.draft!.id, { username: 'alice' })
    setInvoiceStatus(db, rec2.record_id, 'red_offset', 'finance', '红冲测试')

    // 报价：确认后 10 秒内撤销
    const d3 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'quote',
      summary: '报价单',
      fields: { customer_name: '客户3', project_or_product: '设备', amount: 5000, quoted_date: '2024-06-03' },
      created_by: 'bob',
    })
    confirmDraft(db, d3.draft!.id, { username: 'bob' })
    undoConfirm(db, d3.draft!.id, 'bob')

    // 丢弃草稿
    const d4 = createDraft(db, {
      source_origin: 'chat',
      record_type: 'expiration',
      summary: '证书到期',
      fields: { target_name: '王五-电工证', expire_date: '2025-05-01' },
      created_by: 'bob',
    })
    discardDraft(db, d4.draft!.id, 'bob')

    // 权限变更审计
    writeAuditLog(db, {
      username: 'admin',
      action: 'role_change',
      target_type: 'user',
      target_id: 2,
      summary: '调整用户权限：授予 can_view_finance',
      snapshot: { before: { can_view_finance: 0 }, after: { can_view_finance: 1 } },
    })

    const logs = db
      .prepare(`SELECT * FROM audit_logs ORDER BY id ASC`)
      .all() as Array<{
      id: number
      username: string
      action: string
      target_type: string
      target_id: string
      summary: string
      snapshot_json: string
      created_at: number
    }>

    const actions = logs.map((l) => l.action)
    for (const expected of [
      'create_draft',
      'confirm_draft',
      'void_invoice',
      'red_offset_invoice',
      'undo_confirm',
      'discard_draft',
      'role_change',
    ]) {
      expect(actions, `缺少审计动作 ${expected}`).toContain(expected)
    }

    // 每条审计记录 snapshot 必须可解析、时间戳有效
    for (const log of logs) {
      expect(() => JSON.parse(log.snapshot_json)).not.toThrow()
      expect(log.created_at).toBeGreaterThan(0)
      expect(log.username).toBeTruthy()
      expect(log.target_type).toBeTruthy()
    }

    // 确认入库快照记录正式记录 ID
    const confirmLogs = logs.filter((l) => l.action === 'confirm_draft')
    expect(confirmLogs.length).toBe(3)
    expect(JSON.parse(confirmLogs[0].snapshot_json).record_id).toBe(rec1.record_id)

    // 作废快照保留原状态与金额
    const voidLog = logs.find((l) => l.action === 'void_invoice')!
    const voidSnap = JSON.parse(voidLog.snapshot_json)
    expect(voidSnap.status).toBe('valid')
    expect(voidSnap.amount).toBe(10000)
    expect(voidLog.target_id).toBe(String(rec1.record_id))
    expect(voidLog.username).toBe('finance')

    // 权限变更审计快照
    const roleLog = logs.find((l) => l.action === 'role_change')!
    expect(roleLog.target_type).toBe('user')
    expect(roleLog.target_id).toBe('2')
    expect(JSON.parse(roleLog.snapshot_json).after.can_view_finance).toBe(1)

    // 撤销后草稿恢复 pending，丢弃后 discarded
    expect(getDraft(db, d3.draft!.id)!.status).toBe('pending')
    expect(getDraft(db, d4.draft!.id)!.status).toBe('discarded')
    db.close()
  })
})
