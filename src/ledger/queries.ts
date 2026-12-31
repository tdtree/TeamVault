import type { Db } from './db.js'
import { normalizeName } from './dedup.js'
import { learnAlias, loadEntityAliases, resolveCanonicalNameWithAliases } from './matcher.js'
import type {
  ContractMilestoneRow,
  ContractProgressRow,
  ContractRow,
  EntityAliasRow,
  EntityType,
  ExpirationRow,
  ExpirationStatus,
  ExpirationWithDays,
  InvoiceRow,
  PaymentRow,
  QuoteRow,
} from './types.js'

// 所有 SQL 均为静态模板 + ? 占位符，严禁拼接用户输入
const LIKE_ESCAPE = "ESCAPE '\\'"

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}

function clampLimit(value: number | undefined, def = 100, max = 500): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : def
  return Math.max(1, Math.min(max, n))
}

function clampOffset(value: number | undefined): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.max(0, n)
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',')
}

// 本地日期 YYYY-MM-DD
export function todayDateString(now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// 客户名展开：原名 + 标准名 + 同标准名下的全部别名（归一化后小写集合）
function customerVariants(db: Db, customer: string): string[] {
  const raw = customer.trim()
  if (!raw) return []
  const rows = loadEntityAliases(db)
  const canonical = resolveCanonicalNameWithAliases(rows, raw)
  const keys = new Set<string>()
  for (const n of [raw, canonical]) {
    const k = normalizeName(n)
    if (k) keys.add(k)
  }
  const canonicalKey = normalizeName(canonical)
  for (const r of rows) {
    if (normalizeName(r.canonical_name) === canonicalKey) {
      const k = normalizeName(r.alias_name)
      if (k) keys.add(k)
    }
  }
  return [...keys]
}

// ==================== 合同进度查询 ====================

export type ContractSortKey =
  | 'id'
  | 'contract_no'
  | 'customer_name'
  | 'total_amount'
  | 'sign_date'
  | 'unpaid_amount'
  | 'invoiced_unpaid'
  | 'paid_amount'
  | 'invoiced_amount'
  | 'paid_percent'
  | 'invoiced_percent'
  | 'overdue_milestone_count'
  | 'oldest_invoice_days'

// 静态白名单排序列（禁止把用户输入插入 SQL）
const CONTRACT_SORT_COLUMNS: Record<ContractSortKey, string> = {
  id: 'id',
  contract_no: 'contract_no',
  customer_name: 'customer_name',
  total_amount: 'total_amount',
  sign_date: 'sign_date',
  unpaid_amount: 'unpaid_amount',
  invoiced_unpaid: 'invoiced_unpaid',
  paid_amount: 'paid_amount',
  invoiced_amount: 'invoiced_amount',
  paid_percent: 'paid_percent',
  invoiced_percent: 'invoiced_percent',
  overdue_milestone_count: 'overdue_milestone_count',
  oldest_invoice_days: 'oldest_invoice_days',
}

export interface ContractQueryOptions {
  search?: string
  customer?: string
  signingEntity?: string
  onlyOverdueMilestones?: boolean
  onlyInvoicedUnpaid?: boolean
  limit?: number
  offset?: number
  sortBy?: ContractSortKey
  sortDir?: 'asc' | 'desc'
}

export function listContractProgress(db: Db, opts: ContractQueryOptions = {}): ContractProgressRow[] {
  const conditions: string[] = []
  const params: unknown[] = []

  const search = opts.search?.trim()
  if (search) {
    const pat = likePattern(search)
    conditions.push(
      `(IFNULL(contract_no, '') LIKE ? ${LIKE_ESCAPE} OR customer_name LIKE ? ${LIKE_ESCAPE} OR project_name LIKE ? ${LIKE_ESCAPE} OR signing_entity LIKE ? ${LIKE_ESCAPE} OR IFNULL(note, '') LIKE ? ${LIKE_ESCAPE})`,
    )
    params.push(pat, pat, pat, pat, pat)
  }

  const customer = opts.customer?.trim()
  if (customer) {
    const variants = customerVariants(db, customer)
    if (variants.length === 0) return []
    conditions.push(`REPLACE(LOWER(TRIM(customer_name)), ' ', '') IN (${placeholders(variants.length)})`)
    params.push(...variants)
  }

  const signingEntity = opts.signingEntity?.trim()
  if (signingEntity) {
    conditions.push(`signing_entity = ?`)
    params.push(signingEntity)
  }

  if (opts.onlyOverdueMilestones) {
    conditions.push(`overdue_milestone_count > 0`)
  }
  if (opts.onlyInvoicedUnpaid) {
    conditions.push(`invoiced_unpaid > 0`)
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const sortBy = opts.sortBy && opts.sortBy in CONTRACT_SORT_COLUMNS ? opts.sortBy : 'id'
  const sortDir = opts.sortDir === 'asc' ? 'ASC' : 'DESC'
  const orderBy = `ORDER BY ${CONTRACT_SORT_COLUMNS[sortBy]} ${sortDir}, id DESC`
  const limit = clampLimit(opts.limit)
  const offset = clampOffset(opts.offset)

  return db
    .prepare(`SELECT * FROM v_contract_progress ${where} ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as ContractProgressRow[]
}

// ==================== 合同明细 ====================

export interface ContractDetails {
  contract: ContractProgressRow
  milestones: ContractMilestoneRow[]
  invoices: InvoiceRow[]
  payments: PaymentRow[]
}

export function getContractDetails(db: Db, contractId: number): ContractDetails | null {
  const contract = db.prepare(`SELECT * FROM v_contract_progress WHERE id = ?`).get(contractId) as
    | ContractProgressRow
    | undefined
  if (!contract) return null
  const milestones = db
    .prepare(`SELECT * FROM contract_milestones WHERE contract_id = ? ORDER BY due_date ASC, id ASC LIMIT 500`)
    .all(contractId) as ContractMilestoneRow[]
  const invoices = db
    .prepare(`SELECT * FROM invoices WHERE contract_id = ? ORDER BY issue_date DESC, id DESC LIMIT 500`)
    .all(contractId) as InvoiceRow[]
  const payments = db
    .prepare(`SELECT * FROM payments WHERE contract_id = ? ORDER BY pay_date DESC, id DESC LIMIT 500`)
    .all(contractId) as PaymentRow[]
  return { contract, milestones, invoices, payments }
}

// ==================== 财务跨主体汇总（100% SQL 聚合） ====================

export type FinanceGroupBy = 'none' | 'signing_entity' | 'issuer_entity' | 'receiver_entity'

export interface FinanceSummaryRow {
  entity?: string
  contract_count?: number
  contract_amount: number
  invoiced_amount: number
  paid_amount: number
  unpaid_amount: number
  invoiced_unpaid: number
}

export interface FinanceSummaryResult {
  groupBy: FinanceGroupBy
  rows: FinanceSummaryRow[]
}

export interface SummarizeFinanceOptions {
  groupBy?: FinanceGroupBy
  signingEntity?: string
  customer?: string
}

// 构造 v_contract_progress 的筛选片段（静态片段拼接，只绑占位符）
function buildVpFilter(
  db: Db,
  opts: SummarizeFinanceOptions,
  alias = '',
): { clause: string; params: unknown[] } {
  const prefix = alias ? `${alias}.` : ''
  const parts: string[] = [`COALESCE(${prefix}exclude_from_finance, 0) = 0`]
  const params: unknown[] = []
  const signingEntity = opts.signingEntity?.trim()
  if (signingEntity) {
    parts.push(`${prefix}signing_entity = ?`)
    params.push(signingEntity)
  }
  const customer = opts.customer?.trim()
  if (customer) {
    const variants = customerVariants(db, customer)
    if (variants.length === 0) {
      parts.push('1 = 0')
    } else {
      parts.push(
        `REPLACE(LOWER(TRIM(${prefix}customer_name)), ' ', '') IN (${placeholders(variants.length)})`,
      )
      params.push(...variants)
    }
  }
  return { clause: parts.join(' AND '), params }
}

export function summarizeFinance(db: Db, opts: SummarizeFinanceOptions = {}): FinanceSummaryResult {
  const groupBy: FinanceGroupBy =
    opts.groupBy === 'signing_entity' ||
    opts.groupBy === 'issuer_entity' ||
    opts.groupBy === 'receiver_entity'
      ? opts.groupBy
      : 'none'

  const vpFilter = buildVpFilter(db, opts)
  const hasFilter = opts.signingEntity?.trim() || opts.customer?.trim()

  // ---------- 总体 / 按签约主体 ----------
  if (groupBy === 'none' || groupBy === 'signing_entity') {
    const agg = `
      ROUND(COALESCE(SUM(total_amount), 0), 2) AS contract_amount,
      ROUND(COALESCE(SUM(invoiced_amount), 0), 2) AS invoiced_amount,
      ROUND(COALESCE(SUM(paid_amount), 0), 2) AS paid_amount,
      ROUND(COALESCE(SUM(unpaid_amount), 0), 2) AS unpaid_amount,
      ROUND(COALESCE(SUM(invoiced_unpaid), 0), 2) AS invoiced_unpaid`
    if (groupBy === 'none') {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS contract_count, ${agg} FROM v_contract_progress WHERE ${vpFilter.clause}`,
        )
        .get(...vpFilter.params) as FinanceSummaryRow
      return { groupBy, rows: [normalizeFinanceRow(row)] }
    }
    const rows = db
      .prepare(
        `SELECT signing_entity AS entity, COUNT(*) AS contract_count, ${agg}
         FROM v_contract_progress WHERE ${vpFilter.clause}
         GROUP BY signing_entity
         ORDER BY contract_amount DESC, entity ASC`,
      )
      .all(...vpFilter.params) as FinanceSummaryRow[]
    return { groupBy, rows: rows.map(normalizeFinanceRow) }
  }

  // ---------- 按开票主体 ----------
  // 有效发票（status != 'voided'）按 issuer_entity 汇总开票额；
  // 合同额/回款/未收按「能关联到该开票主体的合同」去重归属（同一合同多张票不重复计）。
  if (groupBy === 'issuer_entity') {
    const invFilter = hasFilter ? `AND i.contract_id IN (SELECT id FROM vp)` : ''
    const sql = `
      WITH vp AS (SELECT * FROM v_contract_progress WHERE ${vpFilter.clause}),
      inv_agg AS (
        SELECT i.issuer_entity AS entity,
          ROUND(COALESCE(SUM(i.amount), 0), 2) AS invoiced_amount
        FROM invoices i
        WHERE i.status != 'voided' ${invFilter}
        GROUP BY i.issuer_entity
      ),
      issuer_contracts AS (
        SELECT DISTINCT i.issuer_entity AS entity, i.contract_id AS contract_id
        FROM invoices i
        WHERE i.status != 'voided' AND i.contract_id IS NOT NULL AND i.contract_id IN (SELECT id FROM vp)
      ),
      c_agg AS (
        SELECT ic.entity AS entity,
          COUNT(DISTINCT vp.id) AS contract_count,
          ROUND(COALESCE(SUM(vp.total_amount), 0), 2) AS contract_amount,
          ROUND(COALESCE(SUM(vp.paid_amount), 0), 2) AS paid_amount,
          ROUND(COALESCE(SUM(vp.unpaid_amount), 0), 2) AS unpaid_amount
        FROM issuer_contracts ic
        JOIN vp ON vp.id = ic.contract_id
        GROUP BY ic.entity
      )
      SELECT inv.entity AS entity,
        COALESCE(c.contract_count, 0) AS contract_count,
        COALESCE(c.contract_amount, 0) AS contract_amount,
        inv.invoiced_amount AS invoiced_amount,
        COALESCE(c.paid_amount, 0) AS paid_amount,
        COALESCE(c.unpaid_amount, 0) AS unpaid_amount,
        ROUND(inv.invoiced_amount - COALESCE(c.paid_amount, 0), 2) AS invoiced_unpaid
      FROM inv_agg inv
      LEFT JOIN c_agg c ON c.entity = inv.entity
      ORDER BY inv.entity ASC`
    const rows = db.prepare(sql).all(...vpFilter.params) as FinanceSummaryRow[]
    return { groupBy, rows: rows.map(normalizeFinanceRow) }
  }

  // ---------- 按收款主体 ----------
  // 回款按 payments.receiver_entity 汇总；
  // 关联合同的合同额/已开票/未收尾款按「该收款主体收到过款的合同」去重归属。
  // invoiced_unpaid = 关联合同已开票 - 该主体实收（可为负，表示超收/跨主体代收）。
  const paidFilter = hasFilter ? `WHERE p.contract_id IN (SELECT id FROM vp)` : ''
  const sql = `
    WITH vp AS (SELECT * FROM v_contract_progress WHERE ${vpFilter.clause}),
    paid_agg AS (
      SELECT p.receiver_entity AS entity,
        ROUND(COALESCE(SUM(p.amount), 0), 2) AS paid_amount
      FROM payments p
      ${paidFilter}
      GROUP BY p.receiver_entity
    ),
    recv_contracts AS (
      SELECT DISTINCT p.receiver_entity AS entity, p.contract_id AS contract_id
      FROM payments p
      WHERE p.contract_id IS NOT NULL AND p.contract_id IN (SELECT id FROM vp)
    ),
    c_agg AS (
      SELECT rc.entity AS entity,
        COUNT(DISTINCT vp.id) AS contract_count,
        ROUND(COALESCE(SUM(vp.total_amount), 0), 2) AS contract_amount,
        ROUND(COALESCE(SUM(vp.invoiced_amount), 0), 2) AS invoiced_amount,
        ROUND(COALESCE(SUM(vp.unpaid_amount), 0), 2) AS unpaid_amount
      FROM recv_contracts rc
      JOIN vp ON vp.id = rc.contract_id
      GROUP BY rc.entity
    )
    SELECT paid.entity AS entity,
      COALESCE(c.contract_count, 0) AS contract_count,
      COALESCE(c.contract_amount, 0) AS contract_amount,
      COALESCE(c.invoiced_amount, 0) AS invoiced_amount,
      paid.paid_amount AS paid_amount,
      COALESCE(c.unpaid_amount, 0) AS unpaid_amount,
      ROUND(COALESCE(c.invoiced_amount, 0) - paid.paid_amount, 2) AS invoiced_unpaid
    FROM paid_agg paid
    LEFT JOIN c_agg c ON c.entity = paid.entity
    ORDER BY paid.entity ASC`
  const rows = db.prepare(sql).all(...vpFilter.params) as FinanceSummaryRow[]
  return { groupBy, rows: rows.map(normalizeFinanceRow) }
}

// 规整聚合结果（确保数值类型稳定）
function normalizeFinanceRow(row: FinanceSummaryRow): FinanceSummaryRow {
  const out: FinanceSummaryRow = {
    contract_amount: round2(row.contract_amount),
    invoiced_amount: round2(row.invoiced_amount),
    paid_amount: round2(row.paid_amount),
    unpaid_amount: round2(row.unpaid_amount),
    invoiced_unpaid: round2(row.invoiced_unpaid),
  }
  if (row.entity !== undefined && row.entity !== null) out.entity = String(row.entity)
  if (row.contract_count !== undefined && row.contract_count !== null) {
    out.contract_count = Number(row.contract_count)
  }
  return out
}

function round2(v: unknown): number {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

// ==================== 逾期应收（逾期节点 + 超期未回款发票） ====================

export interface OverdueMilestoneItem {
  id: number
  contract_id: number
  contract_no: string | null
  customer_name: string
  project_name: string
  stage_name: string
  planned_amount: number
  due_date: string
  note: string
  overdue_days: number
}

export interface OverdueReceivables {
  milestones: OverdueMilestoneItem[]
  contracts: ContractProgressRow[]
}

export function listOverdueReceivables(
  db: Db,
  opts: { today?: string } = {},
): OverdueReceivables {
  const today = (opts.today ?? todayDateString()).trim()
  const milestones = db
    .prepare(
      `SELECT m.id AS id, m.contract_id AS contract_id, c.contract_no AS contract_no,
         c.customer_name AS customer_name, c.project_name AS project_name,
         m.stage_name AS stage_name, m.planned_amount AS planned_amount,
         m.due_date AS due_date, m.note AS note,
         CAST(julianday(?) - julianday(m.due_date) AS INTEGER) AS overdue_days
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
       WHERE m.status = 'pending' AND m.due_date != '' AND m.due_date < ?
         AND COALESCE(c.exclude_from_finance, 0) = 0
       ORDER BY m.due_date ASC, m.id ASC LIMIT 500`,
    )
    .all(today, today) as OverdueMilestoneItem[]

  const setting = db
    .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
    .get() as { ar_aging_alert_days: number } | undefined
  const alertDays =
    setting && Number.isFinite(setting.ar_aging_alert_days) ? Number(setting.ar_aging_alert_days) : 60
  const contracts = db
    .prepare(
      `SELECT * FROM v_contract_progress
       WHERE invoiced_unpaid > 0 AND oldest_invoice_days >= ?
         AND COALESCE(exclude_from_finance, 0) = 0
       ORDER BY oldest_invoice_days DESC, invoiced_unpaid DESC, id DESC LIMIT 500`,
    )
    .all(alertDays) as ContractProgressRow[]

  return { milestones, contracts }
}

// ==================== 报价（行级隔离） ====================

export interface QuoteUser {
  username: string
  is_admin?: number
  can_view_all_quotes?: number
}

export interface QuoteQueryOptions {
  search?: string
  customer?: string
  limit?: number
  offset?: number
}

export function listQuotes(db: Db, user: QuoteUser, opts: QuoteQueryOptions = {}): QuoteRow[] {
  const conditions: string[] = ['1 = 1']
  const params: unknown[] = []

  // 无全局查看权限且非管理员：强制只看自己录入的报价
  const canViewAll = Boolean(user && (user.can_view_all_quotes || user.is_admin))
  if (!canViewAll) {
    conditions.push(`created_by = ?`)
    params.push(user?.username ?? '')
  }

  const search = opts.search?.trim()
  if (search) {
    const pat = likePattern(search)
    conditions.push(
      `(customer_name LIKE ? ${LIKE_ESCAPE} OR project_or_product LIKE ? ${LIKE_ESCAPE} OR IFNULL(note, '') LIKE ? ${LIKE_ESCAPE} OR IFNULL(owner_name, '') LIKE ? ${LIKE_ESCAPE})`,
    )
    params.push(pat, pat, pat, pat)
  }

  const customer = opts.customer?.trim()
  if (customer) {
    const variants = customerVariants(db, customer)
    if (variants.length === 0) return []
    conditions.push(`REPLACE(LOWER(TRIM(customer_name)), ' ', '') IN (${placeholders(variants.length)})`)
    params.push(...variants)
  }

  const limit = clampLimit(opts.limit)
  const offset = clampOffset(opts.offset)
  return db
    .prepare(
      `SELECT * FROM quotes WHERE ${conditions.join(' AND ')} ORDER BY quoted_date DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as QuoteRow[]
}

// ==================== 到期台账 ====================

export interface ExpirationQueryOptions {
  withinDays?: number
  category?: string
  includeExpired?: boolean
  status?: ExpirationStatus
  today?: string
  limit?: number
  offset?: number
}

export function listExpirations(db: Db, opts: ExpirationQueryOptions = {}): ExpirationWithDays[] {
  const today = (opts.today ?? todayDateString()).trim()
  const conditions: string[] = []
  const params: unknown[] = []

  if (opts.category?.trim()) {
    conditions.push(`category = ?`)
    params.push(opts.category.trim())
  }
  if (opts.status) {
    if (!['active', 'renewed', 'archived'].includes(opts.status)) throw new Error('无效的到期状态')
    conditions.push(`status = ?`)
    params.push(opts.status)
  }
  if (typeof opts.withinDays === 'number' && Number.isFinite(opts.withinDays)) {
    if (opts.includeExpired) {
      conditions.push(`(julianday(expire_date) - julianday(?)) <= ?`)
      params.push(today, opts.withinDays)
    } else {
      conditions.push(`(julianday(expire_date) - julianday(?)) >= 0 AND (julianday(expire_date) - julianday(?)) <= ?`)
      params.push(today, today, opts.withinDays)
    }
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const limit = clampLimit(opts.limit, 200, 1000)
  const offset = clampOffset(opts.offset)
  return db
    .prepare(
      `SELECT *, CAST(julianday(expire_date) - julianday(?) AS INTEGER) AS days_left
       FROM expirations ${where}
       ORDER BY (expire_date = '') ASC, expire_date DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(today, ...params, limit, offset) as ExpirationWithDays[]
}

// ==================== 别名库 ====================

export function listAliases(db: Db, search?: string): EntityAliasRow[] {
  const term = (typeof search === 'string' ? search : '').trim()
  if (!term) {
    return db
      .prepare(`SELECT * FROM entity_aliases ORDER BY canonical_name ASC, alias_name ASC`)
      .all() as EntityAliasRow[]
  }
  const pat = likePattern(term)
  return db
    .prepare(
      `SELECT * FROM entity_aliases
       WHERE alias_name LIKE ? ${LIKE_ESCAPE} OR canonical_name LIKE ? ${LIKE_ESCAPE}
       ORDER BY canonical_name ASC, alias_name ASC`,
    )
    .all(pat, pat) as EntityAliasRow[]
}

export function addAlias(
  db: Db,
  input: {
    canonical_name: string
    alias_name: string
    entity_type?: EntityType
    created_by?: string
  },
): { ok: boolean; id?: number } {
  const res = learnAlias(db, input)
  if (!res.ok) return { ok: false }
  const key = normalizeName(input.alias_name)
  const hit = db
    .prepare(`SELECT id FROM entity_aliases WHERE REPLACE(LOWER(TRIM(alias_name)), ' ', '') = ? LIMIT 1`)
    .get(key) as { id: number } | undefined
  return hit ? { ok: true, id: hit.id } : { ok: true }
}

export function deleteAlias(db: Db, id: number): boolean {
  return db.prepare(`DELETE FROM entity_aliases WHERE id = ?`).run(id).changes > 0
}

// 修改已有别名（原地编辑）：校验非空、不得与自身标准名相同、不得与其他别名的标准名/别名冲突
export function updateAlias(
  db: Db,
  id: number,
  input: { canonical_name: string; alias_name: string; entity_type: EntityType },
): { ok: boolean; error?: string } {
  const canonical = (input.canonical_name ?? '').trim()
  const alias = (input.alias_name ?? '').trim()
  if (!canonical || !alias) return { ok: false, error: '标准名称与别名均不能为空' }
  const aliasKey = normalizeName(alias)
  const canonicalKey = normalizeName(canonical)
  if (!aliasKey || !canonicalKey) return { ok: false, error: '标准名称与别名均不能为空' }
  if (aliasKey === canonicalKey) return { ok: false, error: '别名不能与标准名称相同' }

  const dupAlias = db
    .prepare(
      `SELECT 1 FROM entity_aliases WHERE id != ? AND REPLACE(LOWER(TRIM(alias_name)), ' ', '') = ? LIMIT 1`,
    )
    .get(id, aliasKey)
  if (dupAlias) return { ok: false, error: '该别名已存在，请勿重复' }
  // 别名撞上其他行的标准名（或标准名撞上其他行的别名）会形成环
  const clashCanonical = db
    .prepare(
      `SELECT 1 FROM entity_aliases WHERE id != ? AND REPLACE(LOWER(TRIM(canonical_name)), ' ', '') = ? LIMIT 1`,
    )
    .get(id, aliasKey)
  if (clashCanonical) return { ok: false, error: '别名与已有标准名称冲突，不能形成循环' }
  const clashAlias = db
    .prepare(
      `SELECT 1 FROM entity_aliases WHERE id != ? AND REPLACE(LOWER(TRIM(alias_name)), ' ', '') = ? LIMIT 1`,
    )
    .get(id, canonicalKey)
  if (clashAlias) return { ok: false, error: '标准名称与已有别名冲突，不能形成循环' }

  try {
    const info = db
      .prepare(`UPDATE entity_aliases SET canonical_name = ?, alias_name = ?, entity_type = ? WHERE id = ?`)
      .run(canonical, alias, input.entity_type === 'internal_entity' ? 'internal_entity' : 'customer', id)
    if (Number(info.changes) <= 0) return { ok: false, error: '别名不存在' }
  } catch (err: any) {
    const raw = String(err?.message ?? err)
    if (/UNIQUE constraint failed/i.test(raw)) return { ok: false, error: '该别名已存在，请勿重复' }
    return { ok: false, error: raw }
  }
  return { ok: true }
}

// 供调用方复用的类型
export type { ContractRow, ExpirationRow }
