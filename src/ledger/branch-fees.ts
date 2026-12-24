import { writeAuditLog, type Db } from './db.js'
import type { BranchManagementFeeRow } from './types.js'

export type BranchFeeStatus = 'unpaid' | 'partial' | 'paid' | 'waived'

const BRANCH_FEE_STATUSES: BranchFeeStatus[] = ['unpaid', 'partial', 'paid', 'waived']
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function field(obj: any, snake: string, camel: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  if (hasOwn(obj, snake)) return obj[snake]
  if (hasOwn(obj, camel)) return obj[camel]
  return undefined
}

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function parseDate(value: unknown, label: string): string {
  const text = asText(value)
  if (!text) return ''
  if (!isValidDate(text)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return text
}

function parseAmount(value: unknown, label: string, fallback?: number): number {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) {
    return round2(fallback)
  }
  let n: number
  if (typeof value === 'number') n = value
  else {
    const text = asText(value).replace(/[,，\s¥￥]/g, '')
    n = text === '' ? NaN : Number(text)
  }
  if (!Number.isFinite(n)) throw new Error(`${label}必须为有效数字`)
  if (n < 0) throw new Error(`${label}不能为负数`)
  return round2(n)
}

function parseContractId(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error('关联合同编号无效')
  return n
}

function computeStatus(receivable: number, received: number, explicit?: unknown): BranchFeeStatus {
  const raw = asText(explicit)
  if (raw) {
    if (!BRANCH_FEE_STATUSES.includes(raw as BranchFeeStatus)) throw new Error('管理费状态取值无效')
    if (raw === 'waived') return 'waived'
  }
  if (received <= 0) return 'unpaid'
  if (received >= receivable) return 'paid'
  return 'partial'
}

export interface CreateBranchFeeInput {
  branch_name?: string
  branchName?: string
  period_label?: string
  periodLabel?: string
  contract_id?: number | string | null
  contractId?: number | string | null
  calc_rule?: string
  calcRule?: string
  receivable_amount?: number | string
  receivableAmount?: number | string
  received_amount?: number | string
  receivedAmount?: number | string
  due_date?: string
  dueDate?: string
  status?: string
  note?: string
  created_by?: string
  createdBy?: string
}

export type UpdateBranchFeeInput = Partial<CreateBranchFeeInput>

export interface ListBranchFeesOptions {
  branchName?: string
  status?: string
  search?: string
  limit?: number
}

export interface BranchFeeSummaryRow {
  branch_name: string
  receivable: number
  received: number
  unpaid: number
  count: number
}

export function getBranchFee(db: Db, id: number): BranchManagementFeeRow | null {
  const row = db.prepare(`SELECT * FROM branch_management_fees WHERE id = ?`).get(id) as
    | BranchManagementFeeRow
    | undefined
  return row ?? null
}

export function listBranchFees(
  db: Db,
  opts: ListBranchFeesOptions = {},
): BranchManagementFeeRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  const branch = (opts.branchName ?? '').trim()
  if (branch) {
    conditions.push(`branch_name LIKE ? ESCAPE '\\'`)
    params.push(`%${branch.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)
  }
  const status = (opts.status ?? '').trim()
  if (status) {
    if (!BRANCH_FEE_STATUSES.includes(status as BranchFeeStatus)) {
      throw new Error('管理费状态取值无效')
    }
    conditions.push('status = ?')
    params.push(status)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    conditions.push(
      `(branch_name LIKE ? ESCAPE '\\' OR period_label LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    )
    params.push(like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const limitRaw = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 200
  const limit = Math.max(1, Math.min(500, limitRaw))
  params.push(limit)
  return db
    .prepare(
      `SELECT * FROM branch_management_fees ${where}
       ORDER BY (due_date = '') ASC, due_date ASC, id DESC LIMIT ?`,
    )
    .all(...params) as BranchManagementFeeRow[]
}

export function createBranchFee(
  db: Db,
  input: CreateBranchFeeInput,
  username?: string,
  now: number = Date.now(),
): BranchManagementFeeRow {
  const branchName = asText(field(input, 'branch_name', 'branchName'))
  if (!branchName) throw new Error('分公司名称不能为空')
  const periodLabel = asText(field(input, 'period_label', 'periodLabel'))
  if (!periodLabel) throw new Error('账期标签不能为空')
  const contractId = parseContractId(field(input, 'contract_id', 'contractId'))
  if (contractId !== null) {
    const contract = db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)
    if (!contract) throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const receivable = parseAmount(
    field(input, 'receivable_amount', 'receivableAmount'),
    '应收管理费',
  )
  const received = parseAmount(
    field(input, 'received_amount', 'receivedAmount') ?? 0,
    '已收管理费',
  )
  const dueDate = parseDate(field(input, 'due_date', 'dueDate'), '到期日期')
  const status = computeStatus(receivable, received, input.status)
  const calcRule = asText(field(input, 'calc_rule', 'calcRule'))
  const note = asText(input.note)
  const createdBy = username ?? asText(field(input, 'created_by', 'createdBy')) ?? ''
  const info = db
    .prepare(
      `INSERT INTO branch_management_fees
         (branch_name, period_label, contract_id, calc_rule, receivable_amount, received_amount,
          due_date, status, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      branchName,
      periodLabel,
      contractId,
      calcRule,
      receivable,
      received,
      dueDate,
      status,
      note,
      createdBy || 'system',
      now,
    )
  const id = Number(info.lastInsertRowid)
  if (createdBy) {
    writeAuditLog(
      db,
      {
        username: createdBy,
        action: 'create_branch_fee',
        target_type: 'branch_management_fee',
        target_id: id,
        summary: `新建分公司管理费 #${id}：${branchName} / ${periodLabel}（应收 ${receivable}，已收 ${received}，${status}）`,
        snapshot: { branch_name: branchName, period_label: periodLabel, receivable_amount: receivable, received_amount: received, status },
      },
      now,
    )
  }
  return getBranchFee(db, id) as BranchManagementFeeRow
}

export function updateBranchFee(
  db: Db,
  id: number,
  patch: UpdateBranchFeeInput,
  username?: string,
  now: number = Date.now(),
): BranchManagementFeeRow {
  const existing = getBranchFee(db, id)
  if (!existing) throw new Error(`分公司管理费 #${id} 不存在`)

  const branchName =
    hasOwn(patch, 'branch_name') || hasOwn(patch, 'branchName')
      ? asText(field(patch, 'branch_name', 'branchName'))
      : existing.branch_name
  if (!branchName) throw new Error('分公司名称不能为空')
  const periodLabel =
    hasOwn(patch, 'period_label') || hasOwn(patch, 'periodLabel')
      ? asText(field(patch, 'period_label', 'periodLabel'))
      : existing.period_label
  if (!periodLabel) throw new Error('账期标签不能为空')
  const contractId =
    hasOwn(patch, 'contract_id') || hasOwn(patch, 'contractId')
      ? parseContractId(field(patch, 'contract_id', 'contractId'))
      : existing.contract_id
  if (contractId !== null) {
    const contract = db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)
    if (!contract) throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const receivable =
    hasOwn(patch, 'receivable_amount') || hasOwn(patch, 'receivableAmount')
      ? parseAmount(field(patch, 'receivable_amount', 'receivableAmount'), '应收管理费')
      : Number(existing.receivable_amount)
  const received =
    hasOwn(patch, 'received_amount') || hasOwn(patch, 'receivedAmount')
      ? parseAmount(field(patch, 'received_amount', 'receivedAmount'), '已收管理费')
      : Number(existing.received_amount)
  const dueDate =
    hasOwn(patch, 'due_date') || hasOwn(patch, 'dueDate')
      ? parseDate(field(patch, 'due_date', 'dueDate'), '到期日期')
      : existing.due_date
  const statusExplicit = hasOwn(patch, 'status')
    ? patch.status
    : existing.status === 'waived'
      ? 'waived'
      : undefined
  const status = computeStatus(receivable, received, statusExplicit)
  const calcRule =
    hasOwn(patch, 'calc_rule') || hasOwn(patch, 'calcRule')
      ? asText(field(patch, 'calc_rule', 'calcRule'))
      : existing.calc_rule
  const note = hasOwn(patch, 'note') ? asText(patch.note) : existing.note

  db.prepare(
    `UPDATE branch_management_fees
     SET branch_name = ?, period_label = ?, contract_id = ?, calc_rule = ?,
         receivable_amount = ?, received_amount = ?, due_date = ?, status = ?, note = ?
     WHERE id = ?`,
  ).run(
    branchName,
    periodLabel,
    contractId,
    calcRule,
    round2(receivable),
    round2(received),
    dueDate,
    status,
    note,
    id,
  )
  const updated = getBranchFee(db, id) as BranchManagementFeeRow
  if (username) {
    writeAuditLog(
      db,
      {
        username,
        action: 'update_branch_fee',
        target_type: 'branch_management_fee',
        target_id: id,
        summary: `更新分公司管理费 #${id}（${branchName} / ${periodLabel}，${status}）`,
        snapshot: { before: existing, after: updated },
      },
      now,
    )
  }
  return updated
}

export function deleteBranchFee(
  db: Db,
  id: number,
  username?: string,
  now: number = Date.now(),
): boolean {
  const existing = getBranchFee(db, id)
  if (!existing) return false
  const info = db.prepare(`DELETE FROM branch_management_fees WHERE id = ?`).run(id)
  if (username && info.changes > 0) {
    writeAuditLog(
      db,
      {
        username,
        action: 'delete_branch_fee',
        target_type: 'branch_management_fee',
        target_id: id,
        summary: `删除分公司管理费 #${id}（${existing.branch_name} / ${existing.period_label}）`,
        snapshot: existing,
      },
      now,
    )
  }
  return info.changes > 0
}

export function summarizeBranchFees(
  db: Db,
  opts: { includeWaived?: boolean } = {},
): BranchFeeSummaryRow[] {
  const rows = db
    .prepare(`SELECT branch_name, receivable_amount, received_amount, status FROM branch_management_fees`)
    .all() as Array<{
    branch_name: string
    receivable_amount: number
    received_amount: number
    status: string
  }>
  const map = new Map<string, { receivable: number; received: number; unpaid: number; count: number }>()
  for (const row of rows) {
    if (!opts.includeWaived && row.status === 'waived') continue
    const key = row.branch_name
    const cur = map.get(key) ?? { receivable: 0, received: 0, unpaid: 0, count: 0 }
    const receivable = Number(row.receivable_amount) || 0
    const received = Number(row.received_amount) || 0
    cur.receivable += receivable
    cur.received += received
    cur.unpaid += receivable - received
    cur.count += 1
    map.set(key, cur)
  }
  return [...map.entries()]
    .map(([branch_name, v]) => ({
      branch_name,
      receivable: round2(v.receivable),
      received: round2(v.received),
      unpaid: round2(v.unpaid),
      count: v.count,
    }))
    .sort((a, b) => a.branch_name.localeCompare(b.branch_name, 'zh-CN'))
}
