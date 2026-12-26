// Phase 2：ZBJY 高密级私账记账工作簿 DAO（严格按 department_id 隔离，全 SQL 聚合）
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'

export interface PrivateLedgerEntryRow {
  id: number
  department_id: number
  entry_date: string
  direction: 'in' | 'out'
  account_name: string
  category: string
  amount: number
  counterparty: string
  summary: string
  project_tag: string
  source_ref: string
  note: string
  created_by: string
  created_at: number
  updated_at: number
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function parseDate(v: unknown): string {
  const s = asText(v)
  if (!DATE_RE.test(s)) throw new Error('日期格式应为 YYYY-MM-DD')
  return s
}

function parseAmount(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(asText(v).replace(/[,，\s¥￥]/g, ''))
  if (!Number.isFinite(n) || n < 0) throw new Error('金额必须为非负数字')
  return Math.round(n * 100) / 100
}

function csvSafeCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export interface PrivateLedgerQueryOpts {
  search?: string
  direction?: 'in' | 'out' | ''
  accountName?: string
  category?: string
  projectTag?: string
  dateFrom?: string
  dateTo?: string
  limit?: number
}

export function getPrivateLedgerWorkbook(
  db: Db,
  departmentId: number,
  opts: PrivateLedgerQueryOpts = {},
) {
  const where: string[] = ['department_id = ?']
  const params: unknown[] = [departmentId]

  if (opts.direction === 'in' || opts.direction === 'out') {
    where.push('direction = ?')
    params.push(opts.direction)
  }
  const acct = asText(opts.accountName)
  if (acct) {
    where.push('account_name = ?')
    params.push(acct)
  }
  const cat = asText(opts.category)
  if (cat) {
    where.push('category = ?')
    params.push(cat)
  }
  const tag = asText(opts.projectTag)
  if (tag) {
    where.push('project_tag = ?')
    params.push(tag)
  }
  const from = asText(opts.dateFrom)
  if (DATE_RE.test(from)) {
    where.push('entry_date >= ?')
    params.push(from)
  }
  const to = asText(opts.dateTo)
  if (DATE_RE.test(to)) {
    where.push('entry_date <= ?')
    params.push(to)
  }
  const search = asText(opts.search)
  if (search) {
    const pat = `%${search.replace(/[\\%_]/g, '\\$&')}%`
    where.push(
      `(counterparty LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR project_tag LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR account_name LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    )
    params.push(pat, pat, pat, pat, pat, pat)
  }

  const whereSql = `WHERE ${where.join(' AND ')}`
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(opts.limit) || 500)))

  const entries = db
    .prepare(
      `SELECT * FROM private_ledger_entries ${whereSql} ORDER BY entry_date DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit) as PrivateLedgerEntryRow[]

  const accounts = db
    .prepare(
      `SELECT account_name,
              ROUND(COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END), 0), 2) AS total_in,
              ROUND(COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0), 2) AS total_out,
              ROUND(COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0), 2) AS balance,
              COUNT(*) AS entry_count
       FROM private_ledger_entries
       WHERE department_id = ?
       GROUP BY account_name
       ORDER BY balance DESC, account_name ASC`,
    )
    .all(departmentId) as Array<{
    account_name: string
    total_in: number
    total_out: number
    balance: number
    entry_count: number
  }>

  const categories = db
    .prepare(
      `SELECT category,
              direction,
              ROUND(COALESCE(SUM(amount), 0), 2) AS total_amount,
              COUNT(*) AS entry_count
       FROM private_ledger_entries
       WHERE department_id = ?
       GROUP BY category, direction
       ORDER BY direction ASC, total_amount DESC`,
    )
    .all(departmentId) as Array<{
    category: string
    direction: 'in' | 'out'
    total_amount: number
    entry_count: number
  }>

  const totalsRow = db
    .prepare(
      `SELECT ROUND(COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END), 0), 2) AS total_in,
              ROUND(COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0), 2) AS total_out,
              ROUND(COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0), 2) AS net_balance,
              COUNT(*) AS entry_count
       FROM private_ledger_entries
       ${whereSql}`,
    )
    .get(...params) as any

  return {
    entries,
    accounts,
    categories,
    totals: {
      total_in: Number(totalsRow?.total_in ?? 0),
      total_out: Number(totalsRow?.total_out ?? 0),
      net_balance: Number(totalsRow?.net_balance ?? 0),
      entry_count: Number(totalsRow?.entry_count ?? 0),
    },
  }
}

export function createPrivateLedgerEntry(
  db: Db,
  departmentId: number,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): PrivateLedgerEntryRow {
  const entryDate = parseDate(input.entry_date ?? input.entryDate)
  const direction = asText(input.direction)
  if (direction !== 'in' && direction !== 'out') throw new Error('收支类型只能为收入（in）或支出（out）')
  const amount = parseAmount(input.amount)
  const accountName = asText(input.account_name ?? input.accountName) || '默认账户'
  const category = asText(input.category) || '日常'
  const counterparty = asText(input.counterparty)
  const summary = asText(input.summary)
  const projectTag = asText(input.project_tag ?? input.projectTag)
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)

  const info = db
    .prepare(
      `INSERT INTO private_ledger_entries
         (department_id, entry_date, direction, account_name, category, amount,
          counterparty, summary, project_tag, source_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      departmentId,
      entryDate,
      direction,
      accountName,
      category,
      amount,
      counterparty,
      summary,
      projectTag,
      sourceRef,
      note,
      username,
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  // 审计仅记操作ID与部门，绝不泄露私账明细与金额到全局审计日志
  writeAuditLog(
    db,
    {
      username,
      action: 'create_private_ledger',
      target_type: 'private_ledger_entry',
      target_id: id,
      summary: `部门 #${departmentId} 新增私账记录 #${id}`,
    },
    now,
  )
  return db.prepare(`SELECT * FROM private_ledger_entries WHERE id = ?`).get(id) as PrivateLedgerEntryRow
}

export function updatePrivateLedgerEntry(
  db: Db,
  departmentId: number,
  id: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): PrivateLedgerEntryRow | null {
  const existing = db
    .prepare(`SELECT * FROM private_ledger_entries WHERE id = ? AND department_id = ?`)
    .get(id, departmentId) as PrivateLedgerEntryRow | undefined
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)
  const entryDate =
    has('entry_date') || has('entryDate')
      ? parseDate(patch.entry_date ?? patch.entryDate)
      : existing.entry_date
  const direction = has('direction') ? asText(patch.direction) : existing.direction
  if (direction !== 'in' && direction !== 'out') throw new Error('收支类型只能为收入（in）或支出（out）')
  const amount = has('amount') ? parseAmount(patch.amount) : Number(existing.amount)
  const accountName =
    has('account_name') || has('accountName')
      ? asText(patch.account_name ?? patch.accountName) || '默认账户'
      : existing.account_name
  const category = has('category') ? asText(patch.category) || '日常' : existing.category
  const counterparty = has('counterparty') ? asText(patch.counterparty) : existing.counterparty
  const summary = has('summary') ? asText(patch.summary) : existing.summary
  const projectTag =
    has('project_tag') || has('projectTag')
      ? asText(patch.project_tag ?? patch.projectTag)
      : existing.project_tag
  const sourceRef =
    has('source_ref') || has('sourceRef')
      ? asText(patch.source_ref ?? patch.sourceRef)
      : existing.source_ref
  const note = has('note') ? asText(patch.note) : existing.note

  db.prepare(
    `UPDATE private_ledger_entries
     SET entry_date = ?, direction = ?, account_name = ?, category = ?, amount = ?,
         counterparty = ?, summary = ?, project_tag = ?, source_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(
    entryDate,
    direction,
    accountName,
    category,
    amount,
    counterparty,
    summary,
    projectTag,
    sourceRef,
    note,
    now,
    id,
    departmentId,
  )
  writeAuditLog(
    db,
    {
      username,
      action: 'update_private_ledger',
      target_type: 'private_ledger_entry',
      target_id: id,
      summary: `部门 #${departmentId} 更新私账记录 #${id}`,
    },
    now,
  )
  return db
    .prepare(`SELECT * FROM private_ledger_entries WHERE id = ? AND department_id = ?`)
    .get(id, departmentId) as PrivateLedgerEntryRow
}

export function deletePrivateLedgerEntry(
  db: Db,
  departmentId: number,
  id: number,
  username: string,
  now: number = Date.now(),
): boolean {
  const existing = db
    .prepare(`SELECT id FROM private_ledger_entries WHERE id = ? AND department_id = ?`)
    .get(id, departmentId)
  if (!existing) return false
  db.prepare(`DELETE FROM private_ledger_entries WHERE id = ? AND department_id = ?`).run(id, departmentId)
  writeAuditLog(
    db,
    {
      username,
      action: 'delete_private_ledger',
      target_type: 'private_ledger_entry',
      target_id: id,
      summary: `部门 #${departmentId} 删除私账记录 #${id}`,
    },
    now,
  )
  return true
}

export function exportPrivateLedgerCsv(
  db: Db,
  departmentId: number,
  opts: PrivateLedgerQueryOpts = {},
): string {
  const wb = getPrivateLedgerWorkbook(db, departmentId, { ...opts, limit: 1000 })
  const header = ['日期', '收支类型', '账户', '分类', '金额', '经手人/对方', '事由', '所属项目/标签', '凭证附件', '备注']
  const lines = [header.map(csvSafeCell).join(',')]
  for (const r of wb.entries) {
    lines.push(
      [
        r.entry_date,
        r.direction === 'in' ? '收入' : '支出',
        r.account_name,
        r.category,
        Number(r.amount).toFixed(2),
        r.counterparty,
        r.summary,
        r.project_tag,
        r.source_ref,
        r.note,
      ]
        .map(csvSafeCell)
        .join(','),
    )
  }
  return `\uFEFF${lines.join('\r\n')}`
}
