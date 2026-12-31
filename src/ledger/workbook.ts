// Phase 2：合同台账 4-Sheet 联动工作簿与委外分包成本 DAO（全参数化查询，0 裸 SQL）
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'
import { listDeposits } from './deposits.js'
import { getContractDetails, listContractProgress, type ContractQueryOptions } from './queries.js'

export interface ContractSubcontractRow {
  id: number
  contract_id: number
  vendor_name: string
  specialty: string
  subcontract_amount: number
  paid_amount: number
  invoiced_amount: number
  status: 'active' | 'completed' | 'terminated'
  contract_source_ref: string
  invoice_source_ref: string
  note: string
  created_by: string
  created_at: number
  updated_at: number
  contract_no?: string | null
  customer_name?: string
  project_name?: string
  missing_invoice_amount?: number
}

const SUBCONTRACT_STATUSES = ['active', 'completed', 'terminated']

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function parseMoney(v: unknown, label: string, fallback?: number): number {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback
  const n =
    typeof v === 'number' ? v : Number(asText(v).replace(/[,，\s¥￥]/g, ''))
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label}必须为非负数字`)
  return Math.round(n * 100) / 100
}

function requirePositiveInt(v: unknown, label: string): number {
  const n = Number(v)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`无效的${label}`)
  return n
}

function enrichSubcontract(row: any): ContractSubcontractRow {
  const amt = Number(row.subcontract_amount ?? 0) || 0
  const inv = Number(row.invoiced_amount ?? 0) || 0
  const missing = Math.max(0, Math.round((amt - inv) * 100) / 100)
  return { ...row, missing_invoice_amount: missing }
}

export function listSubcontracts(
  db: Db,
  opts: { contractId?: number; search?: string; limit?: number } = {},
): ContractSubcontractRow[] {
  const where: string[] = []
  const params: unknown[] = []
  if (opts.contractId && Number.isInteger(opts.contractId) && opts.contractId > 0) {
    where.push('s.contract_id = ?')
    params.push(opts.contractId)
  }
  const s = asText(opts.search)
  if (s) {
    const pat = `%${s.replace(/[\\%_]/g, '\\$&')}%`
    where.push(
      `(s.vendor_name LIKE ? ESCAPE '\\' OR s.specialty LIKE ? ESCAPE '\\' OR c.project_name LIKE ? ESCAPE '\\' OR c.customer_name LIKE ? ESCAPE '\\' OR IFNULL(c.contract_no,'') LIKE ? ESCAPE '\\')`,
    )
    params.push(pat, pat, pat, pat, pat)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 300)))
  const rows = db
    .prepare(
      `SELECT s.*, c.contract_no AS contract_no, c.customer_name AS customer_name, c.project_name AS project_name
       FROM contract_subcontracts s
       JOIN contracts c ON c.id = s.contract_id
       ${whereSql}
       ORDER BY s.updated_at DESC, s.id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as any[]
  return rows.map(enrichSubcontract)
}

export function createSubcontract(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ContractSubcontractRow {
  const contractId = requirePositiveInt(input.contract_id ?? input.contractId, '关联合同编号')
  const exists = db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)
  if (!exists) throw new Error(`指定的合同 #${contractId} 不存在`)
  const vendorName = asText(input.vendor_name ?? input.vendorName)
  if (!vendorName) throw new Error('委外/分包单位名称不能为空')
  const specialty = asText(input.specialty)
  const subcontractAmount = parseMoney(input.subcontract_amount ?? input.subcontractAmount, '分包金额', 0)
  const paidAmount = parseMoney(input.paid_amount ?? input.paidAmount, '已付分包款', 0)
  const invoicedAmount = parseMoney(input.invoiced_amount ?? input.invoicedAmount, '已收进项发票金额', 0)
  const status = asText(input.status) || 'active'
  if (!SUBCONTRACT_STATUSES.includes(status)) throw new Error('分包状态无效')
  const contractSourceRef = asText(input.contract_source_ref ?? input.contractSourceRef)
  const invoiceSourceRef = asText(input.invoice_source_ref ?? input.invoiceSourceRef)
  const note = asText(input.note)

  const info = db
    .prepare(
      `INSERT INTO contract_subcontracts
         (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount,
          status, contract_source_ref, invoice_source_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      contractId,
      vendorName,
      specialty,
      subcontractAmount,
      paidAmount,
      invoicedAmount,
      status,
      contractSourceRef,
      invoiceSourceRef,
      note,
      username,
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username,
      action: 'create_subcontract',
      target_type: 'contract_subcontract',
      target_id: id,
      summary: `为合同 #${contractId} 新增委外分包：${vendorName}（${subcontractAmount}）`,
    },
    now,
  )
  const row = db
    .prepare(
      `SELECT s.*, c.contract_no AS contract_no, c.customer_name AS customer_name, c.project_name AS project_name
       FROM contract_subcontracts s JOIN contracts c ON c.id = s.contract_id WHERE s.id = ?`,
    )
    .get(id)
  return enrichSubcontract(row)
}

export function updateSubcontract(
  db: Db,
  id: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ContractSubcontractRow | null {
  const existing = db.prepare(`SELECT * FROM contract_subcontracts WHERE id = ?`).get(id) as any
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)
  const contractId =
    has('contract_id') || has('contractId')
      ? requirePositiveInt(patch.contract_id ?? patch.contractId, '关联合同编号')
      : Number(existing.contract_id)
  if (!db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)) {
    throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const vendorName =
    has('vendor_name') || has('vendorName')
      ? asText(patch.vendor_name ?? patch.vendorName)
      : String(existing.vendor_name)
  if (!vendorName) throw new Error('委外/分包单位名称不能为空')
  const specialty = has('specialty') ? asText(patch.specialty) : String(existing.specialty)
  const subcontractAmount =
    has('subcontract_amount') || has('subcontractAmount')
      ? parseMoney(patch.subcontract_amount ?? patch.subcontractAmount, '分包金额')
      : Number(existing.subcontract_amount)
  const paidAmount =
    has('paid_amount') || has('paidAmount')
      ? parseMoney(patch.paid_amount ?? patch.paidAmount, '已付分包款')
      : Number(existing.paid_amount)
  const invoicedAmount =
    has('invoiced_amount') || has('invoicedAmount')
      ? parseMoney(patch.invoiced_amount ?? patch.invoicedAmount, '已收进项发票金额')
      : Number(existing.invoiced_amount)
  const status = has('status') ? asText(patch.status) : String(existing.status)
  if (!SUBCONTRACT_STATUSES.includes(status)) throw new Error('分包状态无效')
  const contractSourceRef =
    has('contract_source_ref') || has('contractSourceRef')
      ? asText(patch.contract_source_ref ?? patch.contractSourceRef)
      : String(existing.contract_source_ref)
  const invoiceSourceRef =
    has('invoice_source_ref') || has('invoiceSourceRef')
      ? asText(patch.invoice_source_ref ?? patch.invoiceSourceRef)
      : String(existing.invoice_source_ref)
  const note = has('note') ? asText(patch.note) : String(existing.note)

  db.prepare(
    `UPDATE contract_subcontracts
     SET contract_id = ?, vendor_name = ?, specialty = ?, subcontract_amount = ?, paid_amount = ?,
         invoiced_amount = ?, status = ?, contract_source_ref = ?, invoice_source_ref = ?, note = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    contractId,
    vendorName,
    specialty,
    subcontractAmount,
    paidAmount,
    invoicedAmount,
    status,
    contractSourceRef,
    invoiceSourceRef,
    note,
    now,
    id,
  )
  writeAuditLog(
    db,
    {
      username,
      action: 'update_subcontract',
      target_type: 'contract_subcontract',
      target_id: id,
      summary: `更新委外分包 #${id}（${vendorName}）`,
    },
    now,
  )
  const row = db
    .prepare(
      `SELECT s.*, c.contract_no AS contract_no, c.customer_name AS customer_name, c.project_name AS project_name
       FROM contract_subcontracts s JOIN contracts c ON c.id = s.contract_id WHERE s.id = ?`,
    )
    .get(id)
  return enrichSubcontract(row)
}

export function deleteSubcontract(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = db.prepare(`SELECT id, vendor_name, contract_id FROM contract_subcontracts WHERE id = ?`).get(id) as any
  if (!existing) return false
  db.prepare(`DELETE FROM contract_subcontracts WHERE id = ?`).run(id)
  writeAuditLog(
    db,
    {
      username,
      action: 'delete_subcontract',
      target_type: 'contract_subcontract',
      target_id: id,
      summary: `删除委外分包 #${id}（${existing.vendor_name}）`,
    },
    now,
  )
  return true
}

export function getContractWorkbook(db: Db, opts: ContractQueryOptions = {}) {
  const baseContracts = listContractProgress(db, { ...opts, limit: opts.limit ?? 300 })
  const contractIds = baseContracts.map((c) => Number(c.id))

  const subMap = new Map<
    number,
    { contract_id: number; subcontract_amount: number; subcontract_paid: number; subcontract_invoiced: number }
  >()
  if (contractIds.length > 0) {
    const subAggRows = db
      .prepare(
        `SELECT contract_id,
                ROUND(COALESCE(SUM(subcontract_amount), 0), 2) AS subcontract_amount,
                ROUND(COALESCE(SUM(paid_amount), 0), 2) AS subcontract_paid,
                ROUND(COALESCE(SUM(invoiced_amount), 0), 2) AS subcontract_invoiced
         FROM contract_subcontracts
         WHERE contract_id IN (${contractIds.map(() => '?').join(', ')})
         GROUP BY contract_id`,
      )
      .all(...contractIds) as Array<{
      contract_id: number
      subcontract_amount: number
      subcontract_paid: number
      subcontract_invoiced: number
    }>
    for (const r of subAggRows) subMap.set(Number(r.contract_id), r)
  }

  const depAggMap = new Map<
    number,
    {
      contract_id: number
      deposit_count: number
      deposit_paid: number
      deposit_returned: number
      deposit_unreturned: number
      deposit_forfeited_count: number
    }
  >()
  const msAggMap = new Map<
    number,
    { contract_id: number; milestone_total_count: number; milestone_paid_count: number; next_milestone_stage: string }
  >()
  if (contractIds.length > 0) {
    const ph = contractIds.map(() => '?').join(', ')
    const depRows = db
      .prepare(
        `SELECT contract_id,
                COUNT(*) AS deposit_count,
                ROUND(COALESCE(SUM(paid_amount), 0), 2) AS deposit_paid,
                ROUND(COALESCE(SUM(returned_amount), 0), 2) AS deposit_returned,
                ROUND(COALESCE(SUM(CASE WHEN status = 'forfeited' THEN 0 ELSE MAX(0, paid_amount - returned_amount) END), 0), 2) AS deposit_unreturned,
                SUM(CASE WHEN status = 'forfeited' THEN 1 ELSE 0 END) AS deposit_forfeited_count
         FROM contract_deposits
         WHERE contract_id IN (${ph})
         GROUP BY contract_id`,
      )
      .all(...contractIds) as Array<{
      contract_id: number
      deposit_count: number
      deposit_paid: number
      deposit_returned: number
      deposit_unreturned: number
      deposit_forfeited_count: number
    }>
    for (const r of depRows) depAggMap.set(Number(r.contract_id), r)

    const msRows = db
      .prepare(
        `SELECT contract_id, stage_name, status, due_date, id
         FROM contract_milestones
         WHERE contract_id IN (${ph})
         ORDER BY (due_date = '') ASC, due_date ASC, id ASC`,
      )
      .all(...contractIds) as Array<{
      contract_id: number
      stage_name: string
      status: string
    }>
    for (const r of msRows) {
      const cid = Number(r.contract_id)
      let agg = msAggMap.get(cid)
      if (!agg) {
        agg = { contract_id: cid, milestone_total_count: 0, milestone_paid_count: 0, next_milestone_stage: '' }
        msAggMap.set(cid, agg)
      }
      agg.milestone_total_count++
      if (r.status === 'paid') agg.milestone_paid_count++
      else if (r.status === 'pending' && !agg.next_milestone_stage) agg.next_milestone_stage = String(r.stage_name ?? '')
    }
  }

  const summary = baseContracts.map((c) => {
    const agg = subMap.get(Number(c.id))
    const dep = depAggMap.get(Number(c.id))
    const ms = msAggMap.get(Number(c.id))
    const subTotal = Number(agg?.subcontract_amount ?? 0)
    const subPaid = Number(agg?.subcontract_paid ?? 0)
    const subInv = Number(agg?.subcontract_invoiced ?? 0)
    return {
      ...c,
      subcontract_amount: subTotal,
      subcontract_paid: subPaid,
      subcontract_invoiced: subInv,
      missing_input_invoice: Math.max(0, Math.round((subTotal - subInv) * 100) / 100),
      deposit_count: Number(dep?.deposit_count ?? 0),
      deposit_paid: Number(dep?.deposit_paid ?? 0),
      deposit_returned: Number(dep?.deposit_returned ?? 0),
      deposit_unreturned: Number(dep?.deposit_unreturned ?? 0),
      deposit_forfeited_count: Number(dep?.deposit_forfeited_count ?? 0),
      milestone_total_count: Number(ms?.milestone_total_count ?? 0),
      milestone_paid_count: Number(ms?.milestone_paid_count ?? 0),
      next_milestone_stage: ms?.next_milestone_stage ?? '',
    }
  })

  const idSet = new Set(contractIds)
  const filterByContracts = opts.search || opts.customer || opts.signingEntity || opts.onlyOverdueMilestones || opts.onlyInvoicedUnpaid

  const allMilestones = db
    .prepare(
      `SELECT m.*, c.contract_no AS contract_no, c.customer_name AS customer_name,
              c.project_name AS project_name, c.total_amount AS total_amount
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
       ORDER BY (CASE WHEN COALESCE(m.paid_date,'') != '' THEN m.paid_date WHEN COALESCE(m.due_date,'') != '' THEN m.due_date ELSE '' END) = '' ASC,
                (CASE WHEN COALESCE(m.paid_date,'') != '' THEN m.paid_date ELSE m.due_date END) DESC,
                m.id DESC
       LIMIT 500`,
    )
    .all() as any[]
  const allInvoices = db
    .prepare(
      `SELECT i.*, c.contract_no AS contract_no, c.customer_name AS customer_name, c.project_name AS project_name
       FROM invoices i
       LEFT JOIN contracts c ON c.id = i.contract_id
       ORDER BY i.issue_date DESC, i.id DESC
       LIMIT 500`,
    )
    .all() as any[]
  const allPayments = db
    .prepare(
      `SELECT p.*, c.contract_no AS contract_no, c.customer_name AS customer_name, c.project_name AS project_name
       FROM payments p
       LEFT JOIN contracts c ON c.id = p.contract_id
       ORDER BY p.pay_date DESC, p.id DESC
       LIMIT 500`,
    )
    .all() as any[]
  const allSubcontracts = listSubcontracts(db, { limit: 500 })
  const depositResult = listDeposits(db, { limit: 500 })
  const allDeposits = depositResult.items

  const milestones = filterByContracts ? allMilestones.filter((r) => idSet.has(Number(r.contract_id))) : allMilestones
  const invoices = filterByContracts ? allInvoices.filter((r) => r.contract_id && idSet.has(Number(r.contract_id))) : allInvoices
  const payments = filterByContracts ? allPayments.filter((r) => r.contract_id && idSet.has(Number(r.contract_id))) : allPayments
  const subcontracts = filterByContracts ? allSubcontracts.filter((r) => idSet.has(Number(r.contract_id))) : allSubcontracts
  const deposits = filterByContracts ? allDeposits.filter((r) => r.contract_id && idSet.has(Number(r.contract_id))) : allDeposits

  const kpiRow = db
    .prepare(
      `SELECT ROUND(COALESCE(SUM(total_amount), 0), 2) AS contract_amount,
              ROUND(COALESCE(SUM(paid_amount), 0), 2) AS paid_amount,
              ROUND(COALESCE(SUM(unpaid_amount), 0), 2) AS unpaid_amount,
              ROUND(COALESCE(SUM(invoiced_amount), 0), 2) AS invoiced_amount,
              ROUND(COALESCE(SUM(invoiced_unpaid), 0), 2) AS invoiced_unpaid
       FROM v_contract_progress
       WHERE COALESCE(exclude_from_finance, 0) = 0`,
    )
    .get() as any
  const subKpi = db
    .prepare(
      `SELECT ROUND(COALESCE(SUM(s.subcontract_amount), 0), 2) AS subcontract_amount,
              ROUND(COALESCE(SUM(s.paid_amount), 0), 2) AS subcontract_paid,
              ROUND(COALESCE(SUM(s.invoiced_amount), 0), 2) AS subcontract_invoiced
       FROM contract_subcontracts s
       JOIN contracts c ON c.id = s.contract_id
       WHERE COALESCE(c.exclude_from_finance, 0) = 0`,
    )
    .get() as any

  const excludedCids = new Set<number>(
    (db.prepare(`SELECT id FROM contracts WHERE COALESCE(exclude_from_finance, 0) = 1`).all() as Array<{ id: number }>).map(
      (r) => Number(r.id),
    ),
  )
  const kpiDeposits = allDeposits.filter((d) => !d.contract_id || !excludedCids.has(Number(d.contract_id)))
  const depPaidKpi = Math.round(kpiDeposits.reduce((s, d) => s + Number(d.paid_amount || 0), 0) * 100) / 100
  const depRetKpi = Math.round(kpiDeposits.reduce((s, d) => s + Number(d.returned_amount || 0), 0) * 100) / 100
  const depUnretKpi =
    Math.round(
      kpiDeposits.reduce(
        (s, d) => s + (d.status === 'forfeited' ? 0 : Math.max(0, Number(d.paid_amount || 0) - Number(d.returned_amount || 0))),
        0,
      ) * 100,
    ) / 100
  const depOverdueItems = kpiDeposits.filter((d) => Boolean(d.is_overdue))
  const depOverdueAmtKpi =
    Math.round(depOverdueItems.reduce((s, d) => s + Math.max(0, Number(d.unreturned_amount || 0)), 0) * 100) / 100

  const subAmt = Number(subKpi?.subcontract_amount ?? 0)
  const subInvAmt = Number(subKpi?.subcontract_invoiced ?? 0)

  return {
    summary,
    milestones,
    invoices,
    payments,
    subcontracts,
    deposits,
    kpis: {
      contract_amount: Number(kpiRow?.contract_amount ?? 0),
      paid_amount: Number(kpiRow?.paid_amount ?? 0),
      unpaid_amount: Number(kpiRow?.unpaid_amount ?? 0),
      invoiced_amount: Number(kpiRow?.invoiced_amount ?? 0),
      invoiced_unpaid: Number(kpiRow?.invoiced_unpaid ?? 0),
      subcontract_amount: subAmt,
      subcontract_paid: Number(subKpi?.subcontract_paid ?? 0),
      subcontract_invoiced: subInvAmt,
      missing_input_invoice: Math.max(0, Math.round((subAmt - subInvAmt) * 100) / 100),
      deposit_paid: depPaidKpi,
      deposit_returned: depRetKpi,
      deposit_unreturned: depUnretKpi,
      deposit_overdue_amount: depOverdueAmtKpi,
      deposit_overdue_count: depOverdueItems.length,
    },
  }
}

export function getContractWorkbookDetail(db: Db, contractId: number) {
  const base = getContractDetails(db, contractId)
  if (!base) return null
  const subcontracts = listSubcontracts(db, { contractId, limit: 200 })
  const deposits = listDeposits(db, { contractId, limit: 200 }).items
  const subTotal = Math.round(subcontracts.reduce((s, r) => s + Number(r.subcontract_amount || 0), 0) * 100) / 100
  const subPaid = Math.round(subcontracts.reduce((s, r) => s + Number(r.paid_amount || 0), 0) * 100) / 100
  const subInv = Math.round(subcontracts.reduce((s, r) => s + Number(r.invoiced_amount || 0), 0) * 100) / 100
  return {
    ...base,
    contract: {
      ...base.contract,
      subcontract_amount: subTotal,
      subcontract_paid: subPaid,
      subcontract_invoiced: subInv,
    },
    subcontracts,
    deposits,
  }
}
