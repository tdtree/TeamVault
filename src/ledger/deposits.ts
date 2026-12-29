// 保证金与押金收退追踪 DAO（全参数化查询，自动计算未退金额与逾期预警）
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'
import { todayDateString } from './queries.js'
import type { ContractDepositRow, DepositStatus, DepositType } from './types.js'

export const DEPOSIT_TYPES: DepositType[] = [
  '投标保证金',
  '履约保证金',
  '质量保证金',
  '农民工工资保证金',
  '押金',
  '其他保证金',
]

export const DEPOSIT_STATUSES: DepositStatus[] = ['unreturned', 'partial', 'returned', 'forfeited']

export interface ContractDepositView extends ContractDepositRow {
  contract_no?: string | null
  customer_name?: string | null
  unreturned_amount: number
  is_overdue: boolean
  overdue_days: number
}

export interface DepositKpis {
  total_paid: number
  total_returned: number
  total_unreturned: number
  overdue_unreturned_amount: number
  unreturned_count: number
  overdue_count: number
}

export interface ListDepositsOptions {
  search?: string
  status?: string
  onlyUnreturned?: boolean
  onlyOverdue?: boolean
  depositType?: string
  contractId?: number
  departmentId?: number
  today?: string
  limit?: number
}

export interface ListDepositsResult {
  items: ContractDepositView[]
  kpis: DepositKpis
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function parseMoney(v: unknown, label: string, fallback?: number): number {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback
  const n = typeof v === 'number' ? v : Number(asText(v).replace(/[,，\s¥￥元$]/g, ''))
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label}必须为非负数字`)
  return round2(n)
}

function normalizeDate(v: unknown, label: string): string {
  const s = asText(v)
  if (!s) return ''
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
  const norm = m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : s
  if (!DATE_RE.test(norm)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  const [y, mo, d] = norm.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error(`${label}不是有效日期`)
  }
  return norm
}

function normalizeOptionalId(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

function normalizeDepositType(v: unknown, fallback: DepositType = '投标保证金'): DepositType {
  const raw = asText(v)
  if (!raw) return fallback
  if ((DEPOSIT_TYPES as string[]).includes(raw)) return raw as DepositType
  if (/投标/.test(raw)) return '投标保证金'
  if (/履约/.test(raw)) return '履约保证金'
  if (/质保|质量/.test(raw)) return '质量保证金'
  if (/农民工|工资/.test(raw)) return '农民工工资保证金'
  if (/押金/.test(raw)) return '押金'
  return '其他保证金'
}

export function normalizeDepositStatus(
  paidAmount: number,
  returnedAmount: number,
  explicitStatus?: string,
): DepositStatus {
  if (explicitStatus === 'forfeited') return 'forfeited'
  if (paidAmount > 0 && returnedAmount >= paidAmount) return 'returned'
  if (returnedAmount > 0) return 'partial'
  return 'unreturned'
}

function daysBetween(fromDate: string, toDate: string): number {
  const t1 = Date.parse(`${fromDate}T00:00:00Z`)
  const t2 = Date.parse(`${toDate}T00:00:00Z`)
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 0
  return Math.round((t2 - t1) / 86400000)
}

function enrichDeposit(row: any, today: string): ContractDepositView {
  const paid = round2(Number(row.paid_amount ?? 0))
  const returned = round2(Number(row.returned_amount ?? 0))
  const unreturned = row.status === 'forfeited' ? 0 : Math.max(0, round2(paid - returned))
  const due = asText(row.expected_return_date)
  const isActiveUnreturned =
    (row.status === 'unreturned' || row.status === 'partial') && unreturned > 0
  const isOverdue = isActiveUnreturned && Boolean(due) && due < today
  const overdueDays = isOverdue ? Math.max(0, daysBetween(due, today)) : 0
  return {
    ...row,
    id: Number(row.id),
    contract_id: row.contract_id === null || row.contract_id === undefined ? null : Number(row.contract_id),
    department_id: row.department_id === null || row.department_id === undefined ? null : Number(row.department_id),
    paid_amount: paid,
    returned_amount: returned,
    unreturned_amount: unreturned,
    is_overdue: isOverdue,
    overdue_days: overdueDays,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  }
}

export function computeDepositKpis(items: ContractDepositView[]): DepositKpis {
  let totalPaid = 0
  let totalReturned = 0
  let totalUnreturned = 0
  let overdueUnreturnedAmount = 0
  let unreturnedCount = 0
  let overdueCount = 0

  for (const item of items) {
    totalPaid += item.paid_amount
    totalReturned += item.returned_amount
    if (item.status !== 'forfeited') {
      totalUnreturned += item.unreturned_amount
      if (item.unreturned_amount > 0 && (item.status === 'unreturned' || item.status === 'partial')) {
        unreturnedCount++
      }
      if (item.is_overdue) {
        overdueUnreturnedAmount += item.unreturned_amount
        overdueCount++
      }
    }
  }

  return {
    total_paid: round2(totalPaid),
    total_returned: round2(totalReturned),
    total_unreturned: round2(totalUnreturned),
    overdue_unreturned_amount: round2(overdueUnreturnedAmount),
    unreturned_count: unreturnedCount,
    overdue_count: overdueCount,
  }
}

function getDepositJoined(db: Db, id: number, today: string): ContractDepositView | null {
  const row = db
    .prepare(
      `SELECT d.*, c.contract_no AS contract_no, c.customer_name AS customer_name
       FROM contract_deposits d
       LEFT JOIN contracts c ON c.id = d.contract_id
       WHERE d.id = ?`,
    )
    .get(id) as any
  return row ? enrichDeposit(row, today) : null
}

export function listDeposits(db: Db, opts: ListDepositsOptions = {}): ListDepositsResult {
  const today = asText(opts.today) && DATE_RE.test(asText(opts.today)) ? asText(opts.today) : todayDateString()
  const where: string[] = []
  const params: unknown[] = []

  if (opts.contractId && Number.isInteger(opts.contractId) && opts.contractId > 0) {
    where.push('d.contract_id = ?')
    params.push(opts.contractId)
  }
  if (opts.departmentId && Number.isInteger(opts.departmentId) && opts.departmentId > 0) {
    where.push('d.department_id = ?')
    params.push(opts.departmentId)
  }
  const depositType = asText(opts.depositType)
  if (depositType) {
    where.push('d.deposit_type = ?')
    params.push(depositType)
  }
  const status = asText(opts.status)
  if (status && (DEPOSIT_STATUSES as string[]).includes(status)) {
    where.push('d.status = ?')
    params.push(status)
  }
  if (opts.onlyUnreturned) {
    where.push(`d.status IN ('unreturned','partial') AND (d.paid_amount - d.returned_amount) > 0`)
  }
  if (opts.onlyOverdue) {
    where.push(
      `d.status IN ('unreturned','partial') AND (d.paid_amount - d.returned_amount) > 0 AND d.expected_return_date != '' AND d.expected_return_date < ?`,
    )
    params.push(today)
  }
  const search = asText(opts.search)
  if (search) {
    const pat = `%${search.replace(/[\\%_]/g, '\\$&')}%`
    where.push(
      `(d.project_name LIKE ? ESCAPE '\\' OR d.payee_name LIKE ? ESCAPE '\\' OR d.payer_entity LIKE ? ESCAPE '\\' OR d.note LIKE ? ESCAPE '\\' OR IFNULL(c.contract_no,'') LIKE ? ESCAPE '\\')`,
    )
    params.push(pat, pat, pat, pat, pat)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 300)))
  const rows = db
    .prepare(
      `SELECT d.*, c.contract_no AS contract_no, c.customer_name AS customer_name
       FROM contract_deposits d
       LEFT JOIN contracts c ON c.id = d.contract_id
       ${whereSql}
       ORDER BY (d.status IN ('unreturned','partial')) DESC,
                (d.expected_return_date = '') ASC,
                d.expected_return_date ASC,
                d.updated_at DESC,
                d.id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as any[]

  const items = rows.map((r) => enrichDeposit(r, today))
  return { items, kpis: computeDepositKpis(items) }
}

export function createDeposit(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ContractDepositView {
  const projectName = asText(input.project_name ?? input.projectName)
  if (!projectName) throw new Error('项目名称不能为空')
  const payeeName = asText(input.payee_name ?? input.payeeName)
  if (!payeeName) throw new Error('收款单位不能为空')

  const contractId = normalizeOptionalId(input.contract_id ?? input.contractId)
  if (contractId !== null && !db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)) {
    throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const departmentId = normalizeOptionalId(input.department_id ?? input.departmentId)
  const depositType = normalizeDepositType(input.deposit_type ?? input.depositType)
  const payerEntity = asText(input.payer_entity ?? input.payerEntity)
  const paidAmount = parseMoney(input.paid_amount ?? input.paidAmount, '缴纳金额')
  const returnedAmount = parseMoney(input.returned_amount ?? input.returnedAmount, '已退金额', 0)
  const paidDate = normalizeDate(input.paid_date ?? input.paidDate, '缴纳日期')
  const expectedReturnDate = normalizeDate(
    input.expected_return_date ?? input.expectedReturnDate,
    '预计退回日期',
  )
  const returnedDate = normalizeDate(input.returned_date ?? input.returnedDate, '实际退回日期')
  const returnCondition = asText(input.return_condition ?? input.returnCondition)
  const explicitStatus = asText(input.status)
  if (explicitStatus && !(DEPOSIT_STATUSES as string[]).includes(explicitStatus)) {
    throw new Error('保证金状态无效')
  }
  const status = normalizeDepositStatus(paidAmount, returnedAmount, explicitStatus)
  const paidSourceRef = asText(input.paid_source_ref ?? input.paidSourceRef ?? input.source_ref)
  const returnSourceRef = asText(input.return_source_ref ?? input.returnSourceRef)
  const fileHash = asText(input.file_hash ?? input.fileHash)
  const note = asText(input.note)

  const info = db
    .prepare(
      `INSERT INTO contract_deposits (
         contract_id, department_id, deposit_type, project_name, payee_name, payer_entity,
         paid_amount, paid_date, expected_return_date, return_condition,
         returned_amount, returned_date, status, paid_source_ref, return_source_ref,
         file_hash, note, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      contractId,
      departmentId,
      depositType,
      projectName,
      payeeName,
      payerEntity,
      paidAmount,
      paidDate,
      expectedReturnDate,
      returnCondition,
      returnedAmount,
      returnedDate,
      status,
      paidSourceRef,
      returnSourceRef,
      fileHash,
      note,
      username || 'system',
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'create_deposit',
      target_type: 'contract_deposit',
      target_id: id,
      summary: `新增${depositType}：${projectName}（${payeeName}，¥${paidAmount}）`,
      snapshot: { contract_id: contractId, deposit_type: depositType, project_name: projectName, payee_name: payeeName, paid_amount: paidAmount, status },
    },
    now,
  )
  return getDepositJoined(db, id, todayDateString()) as ContractDepositView
}

export function updateDeposit(
  db: Db,
  id: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ContractDepositView | null {
  const existing = db.prepare(`SELECT * FROM contract_deposits WHERE id = ?`).get(id) as any
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)

  const contractId =
    has('contract_id') || has('contractId')
      ? normalizeOptionalId(patch.contract_id ?? patch.contractId)
      : (existing.contract_id === null ? null : Number(existing.contract_id))
  if (contractId !== null && !db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)) {
    throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const departmentId =
    has('department_id') || has('departmentId')
      ? normalizeOptionalId(patch.department_id ?? patch.departmentId)
      : (existing.department_id === null ? null : Number(existing.department_id))
  const depositType =
    has('deposit_type') || has('depositType')
      ? normalizeDepositType(patch.deposit_type ?? patch.depositType, existing.deposit_type)
      : (existing.deposit_type as DepositType)
  const projectName =
    has('project_name') || has('projectName')
      ? asText(patch.project_name ?? patch.projectName)
      : String(existing.project_name)
  if (!projectName) throw new Error('项目名称不能为空')
  const payeeName =
    has('payee_name') || has('payeeName')
      ? asText(patch.payee_name ?? patch.payeeName)
      : String(existing.payee_name)
  if (!payeeName) throw new Error('收款单位不能为空')
  const payerEntity =
    has('payer_entity') || has('payerEntity')
      ? asText(patch.payer_entity ?? patch.payerEntity)
      : String(existing.payer_entity)
  const paidAmount =
    has('paid_amount') || has('paidAmount')
      ? parseMoney(patch.paid_amount ?? patch.paidAmount, '缴纳金额')
      : Number(existing.paid_amount)
  const returnedAmount =
    has('returned_amount') || has('returnedAmount')
      ? parseMoney(patch.returned_amount ?? patch.returnedAmount, '已退金额')
      : Number(existing.returned_amount)
  const paidDate =
    has('paid_date') || has('paidDate')
      ? normalizeDate(patch.paid_date ?? patch.paidDate, '缴纳日期')
      : String(existing.paid_date)
  const expectedReturnDate =
    has('expected_return_date') || has('expectedReturnDate')
      ? normalizeDate(patch.expected_return_date ?? patch.expectedReturnDate, '预计退回日期')
      : String(existing.expected_return_date)
  const returnedDate =
    has('returned_date') || has('returnedDate')
      ? normalizeDate(patch.returned_date ?? patch.returnedDate, '实际退回日期')
      : String(existing.returned_date)
  const returnCondition =
    has('return_condition') || has('returnCondition')
      ? asText(patch.return_condition ?? patch.returnCondition)
      : String(existing.return_condition)
  const explicitStatus = has('status') ? asText(patch.status) : undefined
  if (explicitStatus !== undefined && explicitStatus !== '' && !(DEPOSIT_STATUSES as string[]).includes(explicitStatus)) {
    throw new Error('保证金状态无效')
  }
  const effectiveExplicit =
    explicitStatus === 'forfeited'
      ? 'forfeited'
      : explicitStatus === undefined && existing.status === 'forfeited' && !has('returned_amount') && !has('returnedAmount')
        ? 'forfeited'
        : undefined
  const status = normalizeDepositStatus(paidAmount, returnedAmount, effectiveExplicit)
  const paidSourceRef =
    has('paid_source_ref') || has('paidSourceRef')
      ? asText(patch.paid_source_ref ?? patch.paidSourceRef)
      : String(existing.paid_source_ref)
  const returnSourceRef =
    has('return_source_ref') || has('returnSourceRef')
      ? asText(patch.return_source_ref ?? patch.returnSourceRef)
      : String(existing.return_source_ref)
  const note = has('note') ? asText(patch.note) : String(existing.note)

  db.prepare(
    `UPDATE contract_deposits
     SET contract_id = ?, department_id = ?, deposit_type = ?, project_name = ?, payee_name = ?,
         payer_entity = ?, paid_amount = ?, paid_date = ?, expected_return_date = ?,
         return_condition = ?, returned_amount = ?, returned_date = ?, status = ?,
         paid_source_ref = ?, return_source_ref = ?, note = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    contractId,
    departmentId,
    depositType,
    projectName,
    payeeName,
    payerEntity,
    paidAmount,
    paidDate,
    expectedReturnDate,
    returnCondition,
    returnedAmount,
    returnedDate,
    status,
    paidSourceRef,
    returnSourceRef,
    note,
    now,
    id,
  )
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'update_deposit',
      target_type: 'contract_deposit',
      target_id: id,
      summary: `更新保证金 #${id}（${projectName}，状态 ${status}，已退 ¥${returnedAmount}）`,
    },
    now,
  )
  return getDepositJoined(db, id, todayDateString())
}

export function markDepositReturned(
  db: Db,
  id: number,
  input: {
    returned_amount?: number | string
    returnedAmount?: number | string
    returned_date?: string
    returnedDate?: string
    return_source_ref?: string
    returnSourceRef?: string
    note?: string
  },
  username: string,
  now: number = Date.now(),
): ContractDepositView | null {
  const existing = db.prepare(`SELECT * FROM contract_deposits WHERE id = ?`).get(id) as any
  if (!existing) return null
  const paidAmount = round2(Number(existing.paid_amount ?? 0))
  const rawReturned = input.returned_amount ?? input.returnedAmount
  const returnedAmount =
    rawReturned === undefined || rawReturned === null || rawReturned === ''
      ? paidAmount
      : parseMoney(rawReturned, '退回金额')
  const rawDate = input.returned_date ?? input.returnedDate
  const returnedDate = asText(rawDate)
    ? normalizeDate(rawDate, '退回日期')
    : todayDateString()
  const returnSourceRef =
    input.return_source_ref !== undefined || input.returnSourceRef !== undefined
      ? asText(input.return_source_ref ?? input.returnSourceRef)
      : String(existing.return_source_ref)
  const note = input.note !== undefined ? asText(input.note) : String(existing.note)
  const status = normalizeDepositStatus(paidAmount, returnedAmount)

  db.prepare(
    `UPDATE contract_deposits
     SET returned_amount = ?, returned_date = ?, return_source_ref = ?, note = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  ).run(returnedAmount, returnedDate, returnSourceRef, note, status, now, id)

  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'return_deposit',
      target_type: 'contract_deposit',
      target_id: id,
      summary: `登记保证金退回 #${id}（${existing.project_name}，退回 ¥${returnedAmount}，状态 ${status}）`,
      snapshot: { returned_amount: returnedAmount, returned_date: returnedDate, status },
    },
    now,
  )
  return getDepositJoined(db, id, todayDateString())
}

export function deleteDeposit(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = db
    .prepare(`SELECT id, project_name, payee_name, paid_amount FROM contract_deposits WHERE id = ?`)
    .get(id) as any
  if (!existing) return false
  db.prepare(`DELETE FROM contract_deposits WHERE id = ?`).run(id)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'delete_deposit',
      target_type: 'contract_deposit',
      target_id: id,
      summary: `删除保证金 #${id}（${existing.project_name} / ${existing.payee_name}，¥${existing.paid_amount}）`,
      snapshot: existing,
    },
    now,
  )
  return true
}
