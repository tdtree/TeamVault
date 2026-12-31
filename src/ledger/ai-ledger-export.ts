import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAccessibleDepartmentIds, resolveRealInsideRoot } from '../auth/permissions.js'
import type { SessionUserRow } from '../auth/session.js'
import { writeAuditLog, type Db } from './db.js'
import { buildXlsxBuffer, type XlsxSheetInput } from './xlsx-builder.js'

const MAX_EXPORT_ROWS = 5000
const SAFE_XLSX_NAME_RE = /^[\w\u4e00-\u9fa5-]+\.xlsx$/

export const AI_LEDGER_COMBINED_FILENAME = 'AI自动入账总表.xlsx'

export interface AiLedgerSheetMeta {
  key: string
  filename: string
  label: string
  sensitive?: boolean
}

export const AI_LEDGER_SHEETS: AiLedgerSheetMeta[] = [
  { key: 'contracts', filename: '合同台账.xlsx', label: '合同台账', sensitive: true },
  { key: 'invoices', filename: '发票与账龄.xlsx', label: '发票与账龄', sensitive: true },
  { key: 'payments', filename: '回款记录.xlsx', label: '回款记录', sensitive: true },
  { key: 'quotes', filename: '报价记录.xlsx', label: '报价记录', sensitive: true },
  { key: 'expirations', filename: '到期台账.xlsx', label: '到期台账' },
  { key: 'bank_flows', filename: '银行流水.xlsx', label: '银行流水', sensitive: true },
  { key: 'branch_fees', filename: '分公司管理费.xlsx', label: '分公司管理费', sensitive: true },
  { key: 'registered_staff', filename: '注册人员.xlsx', label: '注册人员' },
  { key: 'company_certs', filename: '企业证照.xlsx', label: '企业证照' },
  { key: 'custom_records', filename: '自定义业务台账.xlsx', label: '自定义业务台账' },
  { key: 'ai_logs', filename: 'AI入账日志.xlsx', label: 'AI入账日志' },
]

export type AiLedgerDeptAcl = Record<string, number[]>

const SHEET_BY_FILENAME = new Map<string, AiLedgerSheetMeta>(
  AI_LEDGER_SHEETS.map((s) => [s.filename, s]),
)
const VALID_SHEET_KEYS = new Set<string>(AI_LEDGER_SHEETS.map((s) => s.key))

export function normalizeAiLedgerDeptAcl(raw: unknown): AiLedgerDeptAcl {
  const out: AiLedgerDeptAcl = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = VALID_SHEET_KEYS.has(k) ? k : SHEET_BY_FILENAME.get(k)?.key ?? ''
    if (!key || !Array.isArray(v)) continue
    const ids = Array.from(
      new Set(v.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0)),
    ).sort((a, b) => a - b)
    if (ids.length > 0) out[key] = ids
  }
  return out
}

export function loadAiLedgerDeptAcl(db: Db): AiLedgerDeptAcl {
  try {
    const row = db
      .prepare(`SELECT ai_ledger_dept_acl_json FROM app_settings WHERE id = 1`)
      .get() as { ai_ledger_dept_acl_json?: string } | undefined
    const text = String(row?.ai_ledger_dept_acl_json ?? '').trim()
    if (!text) return {}
    return normalizeAiLedgerDeptAcl(JSON.parse(text))
  } catch {
    return {}
  }
}

export function saveAiLedgerDeptAcl(db: Db, rawAcl: unknown, nowMs = Date.now()): AiLedgerDeptAcl {
  const clean = normalizeAiLedgerDeptAcl(rawAcl)
  db.prepare(`UPDATE app_settings SET ai_ledger_dept_acl_json = ?, updated_at = ? WHERE id = 1`).run(
    JSON.stringify(clean),
    nowMs,
  )
  return clean
}

export function canUserAccessAiLedgerFile(
  db: Db,
  user: SessionUserRow,
  filename: string,
): boolean {
  if (Number(user.is_admin) === 1) return true
  const sheet = SHEET_BY_FILENAME.get(String(filename ?? '').trim())
  if (!sheet) return false
  const acl = loadAiLedgerDeptAcl(db)
  const allowedDepts = acl[sheet.key] ?? []
  if (allowedDepts.length === 0) return false
  const userDepts = getAccessibleDepartmentIds(db, user)
  return userDepts.some((did) => allowedDepts.includes(did))
}

export function listAccessibleAiLedgerFilesForDept(
  db: Db,
  dataDir: string,
  user: SessionUserRow,
  deptId: number,
): Array<AiLedgerFileInfo & { key: string; label: string }> {
  const all = listAiLedgerFiles(dataDir)
  if (all.length === 0) return []
  const byName = new Map(all.map((f) => [f.name, f]))
  const isAdm = Number(user.is_admin) === 1
  const acl = loadAiLedgerDeptAcl(db)
  const out: Array<AiLedgerFileInfo & { key: string; label: string }> = []
  for (const sheet of AI_LEDGER_SHEETS) {
    const file = byName.get(sheet.filename)
    if (!file) continue
    const allowedDepts = acl[sheet.key] ?? []
    if (!allowedDepts.includes(deptId) && !isAdm) continue
    out.push({ ...file, key: sheet.key, label: sheet.label })
  }
  if (isAdm) {
    const combined = byName.get(AI_LEDGER_COMBINED_FILENAME)
    if (combined) out.unshift({ ...combined, key: 'all', label: 'AI自动入账总表' })
  }
  return out
}

export interface AiLedgerFileInfo {
  name: string
  size: number
  mtimeMs: number
}

export interface AiLedgerExportResult {
  dir: string
  files: Array<{ name: string; size: number; rows: number }>
  totalRows: number
}

export function isAiAutoCommitEnabled(db: Db): boolean {
  try {
    const row = db
      .prepare(`SELECT ai_auto_commit_ledger FROM app_settings WHERE id = 1`)
      .get() as { ai_auto_commit_ledger?: number } | undefined
    return Number(row?.ai_auto_commit_ledger ?? 0) === 1
  } catch {
    return false
  }
}

export function aiLedgerDirOf(dataDir: string): string {
  return join(dataDir, 'ai-ledger')
}

export function resolveAiLedgerFilePath(dataDir: string, filename: string): string {
  const clean = String(filename ?? '').trim()
  if (!clean || !SAFE_XLSX_NAME_RE.test(clean) || clean.includes('..')) {
    throw new Error('非法的台账文件名')
  }
  const dir = aiLedgerDirOf(dataDir)
  mkdirSync(dir, { recursive: true })
  return resolveRealInsideRoot(dir, clean)
}

export function listAiLedgerFiles(dataDir: string): AiLedgerFileInfo[] {
  const dir = aiLedgerDirOf(dataDir)
  if (!existsSync(dir)) return []
  const out: AiLedgerFileInfo[] = []
  for (const name of readdirSync(dir)) {
    if (!SAFE_XLSX_NAME_RE.test(name)) continue
    try {
      const full = resolveRealInsideRoot(dir, name)
      const st = lstatSync(full)
      if (!st.isFile()) continue
      out.push({ name, size: st.size, mtimeMs: Math.round(st.mtimeMs) })
    } catch {
      /* skip unsafe/transient entries */
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return out
}

function writeFileAtomic(targetPath: string, buf: Buffer): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmpPath, buf)
  try {
    renameSync(tmpPath, targetPath)
  } catch (err: any) {
    if (err?.code === 'EPERM' || err?.code === 'EEXIST') {
      try { unlinkSync(targetPath) } catch { /* ignore */ }
      renameSync(tmpPath, targetPath)
    } else {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
      throw err
    }
  }
}

function queryRows(db: Db, sql: string): Array<Record<string, any>> {
  try {
    return db.prepare(sql).all() as Array<Record<string, any>>
  } catch {
    return []
  }
}

function fmtTime(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  const p2 = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

function buildSheets(db: Db): Array<{ filename: string; sheet: XlsxSheetInput; rowCount: number }> {
  const contracts = queryRows(
    db,
    `SELECT id, contract_no, customer_name, project_name, signing_entity, total_amount,
            invoiced_amount, paid_amount, unpaid_amount, invoiced_unpaid, sign_date, status, exclude_from_finance, note, source_ref
     FROM v_contract_progress ORDER BY id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const invoices = queryRows(
    db,
    `SELECT id, contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date,
            invoice_type, tax_rate, status, note, created_by, source_ref
     FROM invoices ORDER BY issue_date DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const payments = queryRows(
    db,
    `SELECT id, contract_id, receiver_entity, payer_name, amount, pay_date, note, created_by, source_ref
     FROM payments ORDER BY pay_date DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const quotes = queryRows(
    db,
    `SELECT id, customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, note, created_by, source_ref
     FROM quotes ORDER BY quoted_date DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const expirations = queryRows(
    db,
    `SELECT id, category, target_name, expire_date, remind_days, owner_name, status, note, source_ref
     FROM expirations ORDER BY expire_date ASC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const bankFlows = queryRows(
    db,
    `SELECT id, tx_no, account_name, direction, amount, counterparty_name, tx_date, summary, reconcile_status, note, created_by
     FROM bank_transactions ORDER BY tx_date DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const branchFees = queryRows(
    db,
    `SELECT id, branch_name, period_label, contract_id, calc_rule, receivable_amount, received_amount, due_date, status, note, created_by
     FROM branch_management_fees ORDER BY due_date DESC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const registeredStaff = queryRows(
    db,
    `SELECT id, person_name, id_card_masked, specialty, cert_no, reg_unit, social_security_status, contract_start, contract_end, continuing_edu_due, status, note, created_by
     FROM registered_staff WHERE COALESCE(is_latest, 1) = 1 ORDER BY id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const companyCerts = queryRows(
    db,
    `SELECT id, cert_name, cert_category, cert_no, holder_entity, entity_relation, issue_date, expire_date, status, note, source_ref, created_by
     FROM company_certs WHERE COALESCE(is_latest, 1) = 1 ORDER BY expire_date ASC, id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const customRecords = queryRows(
    db,
    `SELECT id, category_code, title, counterparty, amount, record_date, status, note, created_by, source_ref
     FROM custom_records ORDER BY id DESC LIMIT ${MAX_EXPORT_ROWS}`,
  )
  const aiAutoDraftIds = new Set<string>(
    queryRows(db, `SELECT target_id FROM audit_logs WHERE action = 'ai_auto_commit' LIMIT 5000`).map((r) =>
      String(r.target_id ?? ''),
    ),
  )
  const aiLogs = queryRows(
    db,
    `SELECT id, record_type, source_origin, summary, status, confirmed_record_id,
            created_by, source_ref, resolved_at
     FROM pending_drafts
     WHERE status = 'confirmed'
     ORDER BY resolved_at DESC, id DESC LIMIT 2000`,
  )

  return [
    {
      filename: '合同台账.xlsx',
      rowCount: contracts.length,
      sheet: {
        name: '合同台账',
        columns: ['ID', '合同编号', '客户名称', '项目名称', '签约主体', '合同总额', '已开票', '已回款', '未收尾款', '已开票未回款', '签订日期', '状态', '是否纳入核算', '备注', '来源'],
        rows: contracts.map((r) => [
          r.id, r.contract_no, r.customer_name, r.project_name, r.signing_entity, r.total_amount,
          r.invoiced_amount, r.paid_amount, r.unpaid_amount, r.invoiced_unpaid, r.sign_date, r.status,
          Number(r.exclude_from_finance ?? 0) === 1 ? '仅展示(不计入)' : '纳入核算', r.note, r.source_ref,
        ]),
      },
    },
    {
      filename: '发票与账龄.xlsx',
      rowCount: invoices.length,
      sheet: {
        name: '发票与账龄',
        columns: ['ID', '合同ID', '发票号', '开票主体', '购买方', '金额', '开票日期', '发票类型', '税率', '状态', '备注', '入账人', '来源'],
        rows: invoices.map((r) => [
          r.id, r.contract_id ?? '', r.invoice_no, r.issuer_entity, r.buyer_name, r.amount,
          r.issue_date, r.invoice_type, r.tax_rate, r.status, r.note, r.created_by, r.source_ref,
        ]),
      },
    },
    {
      filename: '回款记录.xlsx',
      rowCount: payments.length,
      sheet: {
        name: '回款记录',
        columns: ['ID', '合同ID', '收款主体', '付款方', '金额', '收款日期', '备注', '入账人', '来源'],
        rows: payments.map((r) => [
          r.id, r.contract_id ?? '', r.receiver_entity, r.payer_name, r.amount,
          r.pay_date, r.note, r.created_by, r.source_ref,
        ]),
      },
    },
    {
      filename: '报价记录.xlsx',
      rowCount: quotes.length,
      sheet: {
        name: '报价记录',
        columns: ['ID', '客户名称', '项目/产品', '金额', '税率备注', '报价日期', '负责人', '备注', '入账人', '来源'],
        rows: quotes.map((r) => [
          r.id, r.customer_name, r.project_or_product, r.amount, r.tax_note,
          r.quoted_date, r.owner_name, r.note, r.created_by, r.source_ref,
        ]),
      },
    },
    {
      filename: '到期台账.xlsx',
      rowCount: expirations.length,
      sheet: {
        name: '到期台账',
        columns: ['ID', '类别', '对象名称', '到期日', '提前提醒天数', '负责人', '状态', '备注', '来源'],
        rows: expirations.map((r) => [
          r.id, r.category, r.target_name, r.expire_date, r.remind_days,
          r.owner_name, r.status, r.note, r.source_ref,
        ]),
      },
    },
    {
      filename: '银行流水.xlsx',
      rowCount: bankFlows.length,
      sheet: {
        name: '银行流水',
        columns: ['ID', '交易流水号', '本方账户', '收支方向', '金额', '对方户名', '交易日期', '摘要', '对账状态', '备注', '入账人'],
        rows: bankFlows.map((r) => [
          r.id, r.tx_no ?? '', r.account_name, r.direction, r.amount, r.counterparty_name,
          r.tx_date, r.summary, r.reconcile_status, r.note, r.created_by,
        ]),
      },
    },
    {
      filename: '分公司管理费.xlsx',
      rowCount: branchFees.length,
      sheet: {
        name: '分公司管理费',
        columns: ['ID', '分公司', '账期', '合同ID', '计提规则', '应收管理费', '已收管理费', '应收日期', '状态', '备注', '入账人'],
        rows: branchFees.map((r) => [
          r.id, r.branch_name, r.period_label, r.contract_id ?? '', r.calc_rule, r.receivable_amount,
          r.received_amount, r.due_date, r.status, r.note, r.created_by,
        ]),
      },
    },
    {
      filename: '注册人员.xlsx',
      rowCount: registeredStaff.length,
      sheet: {
        name: '注册人员',
        columns: ['ID', '姓名', '身份证号(脱敏)', '专业', '注册证书号', '注册单位', '社保状态', '合同开始', '合同结束', '继续教育到期', '状态', '备注', '入账人'],
        rows: registeredStaff.map((r) => [
          r.id, r.person_name, r.id_card_masked, r.specialty, r.cert_no, r.reg_unit,
          r.social_security_status, r.contract_start, r.contract_end, r.continuing_edu_due, r.status, r.note, r.created_by,
        ]),
      },
    },
    {
      filename: '企业证照.xlsx',
      rowCount: companyCerts.length,
      sheet: {
        name: '企业证照',
        columns: ['ID', '证照名称', '类别', '编号', '持证主体', '单位关系', '发证日期', '到期日期', '状态', '备注', '来源', '入账人'],
        rows: companyCerts.map((r) => [
          r.id, r.cert_name, r.cert_category, r.cert_no, r.holder_entity, r.entity_relation,
          r.issue_date, r.expire_date, r.status, r.note, r.source_ref, r.created_by,
        ]),
      },
    },
    {
      filename: '自定义业务台账.xlsx',
      rowCount: customRecords.length,
      sheet: {
        name: '自定义业务台账',
        columns: ['ID', '分类代码', '标题', '对方单位', '金额', '业务日期', '状态', '备注', '入账人', '来源'],
        rows: customRecords.map((r) => [
          r.id, r.category_code, r.title, r.counterparty, r.amount ?? '',
          r.record_date, r.status, r.note, r.created_by, r.source_ref,
        ]),
      },
    },
    {
      filename: 'AI入账日志.xlsx',
      rowCount: aiLogs.length,
      sheet: {
        name: 'AI入账日志',
        columns: ['草稿ID', '单据类型', '来源', '摘要', '状态', '入账方式', '正式记录ID', '创建人', '源文件引用', '入账时间'],
        rows: aiLogs.map((r) => [
          r.id, r.record_type, r.source_origin, r.summary, r.status,
          aiAutoDraftIds.has(String(r.id)) ? 'AI自动直写' : '人工确认',
          r.confirmed_record_id ?? '', r.created_by, r.source_ref, fmtTime(r.resolved_at),
        ]),
      },
    },
  ]
}

// 导出正式台账与 AI 入账日志到独立专用目录 data/ai-ledger/，绝不触碰或覆盖只读挂载的 NAS 文件
export function exportAiLedgerWorkbooks(db: Db, dataDir: string): AiLedgerExportResult {
  const dir = aiLedgerDirOf(dataDir)
  mkdirSync(dir, { recursive: true })
  const items = buildSheets(db)
  const files: Array<{ name: string; size: number; rows: number }> = []
  let totalRows = 0

  for (const item of items) {
    const buf = buildXlsxBuffer([item.sheet])
    const target = resolveRealInsideRoot(dir, item.filename)
    writeFileAtomic(target, buf)
    files.push({ name: item.filename, size: buf.length, rows: item.rowCount })
    if (item.filename !== 'AI入账日志.xlsx') totalRows += item.rowCount
  }

  const combinedName = 'AI自动入账总表.xlsx'
  const combinedBuf = buildXlsxBuffer(items.map((x) => x.sheet))
  const combinedTarget = resolveRealInsideRoot(dir, combinedName)
  writeFileAtomic(combinedTarget, combinedBuf)
  files.push({ name: combinedName, size: combinedBuf.length, rows: totalRows })

  return { dir, files, totalRows }
}

export function maybeRefreshAiLedgerWorkbooks(db: Db, dataDir: string, username = 'system'): void {
  if (!isAiAutoCommitEnabled(db)) return
  try {
    exportAiLedgerWorkbooks(db, dataDir)
  } catch (err: any) {
    try {
      writeAuditLog(db, {
        username,
        action: 'ai_auto_export_failed',
        target_type: 'ai_ledger',
        target_id: 0,
        summary: `台账变更后自动刷新 data/ai-ledger/ 导出失败：${String(err?.message ?? err)}`,
      })
    } catch {
      /* ignore */
    }
  }
}
