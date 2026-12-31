import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { cachedStatement } from '../../perf/sqlite-stmt.js'
import { exportCardsCsv, exportContractsCsv } from '../../ledger/csv-export.js'
import { computeBusinessFp } from '../../ledger/dedup.js'
import {
  addAlias,
  deleteAlias,
  getContractDetails,
  listAliases,
  listContractProgress,
  listExpirations,
  listOverdueReceivables,
  listQuotes,
  summarizeFinance,
  updateAlias,
  type ContractSortKey,
  type FinanceGroupBy,
  type QuoteQueryOptions,
} from '../../ledger/queries.js'
import { renewExpiration, setInvoiceStatus } from '../../ledger/drafts.js'
import { maybeRefreshAiLedgerWorkbooks } from '../../ledger/ai-ledger-export.js'
import { normalizeExtraFields, normalizeLineItems } from '../../ledger/custom-records.js'
import { writeAuditLog } from '../../ledger/db.js'
import type {
  ContractMilestoneRow,
  ContractRow,
  EntityAliasRow,
  ExpirationRow,
  InvoiceRow,
  PaymentRow,
  QuoteRow,
} from '../../ledger/types.js'
import type { SessionUserRow } from '../../auth/session.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function requireFinance(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_view_finance')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireEditor(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function pick(body: any, keys: string[]): unknown {
  for (const k of keys) {
    if (hasOwn(body, k)) return body[k]
  }
  return undefined
}

function parseAmount(value: unknown, label: string): number {
  let n: number
  if (typeof value === 'number') n = value
  else {
    const text = asText(value).replace(/[,，\s¥￥]/g, '')
    n = text === '' ? NaN : Number(text)
  }
  if (!Number.isFinite(n)) throw new Error(`${label}必须为有效数字`)
  if (n < 0) throw new Error(`${label}不能为负数`)
  return Math.round(n * 100) / 100
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function parseDate(value: unknown, label: string, required: boolean): string {
  const text = asText(value)
  if (!text) {
    if (required) throw new Error(`${label}不能为空`)
    return ''
  }
  if (!isValidDate(text)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return text
}

function parsePositiveId(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error('关联合同编号无效')
  return n
}

function parseNonNegInt(value: unknown, label: string, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`${label}必须为数字`)
  return Math.max(0, Math.floor(n))
}

function parseQueryInt(ctx: ApiContext, key: string): number | undefined {
  const raw = ctx.query.get(key)
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function queryBool(ctx: ApiContext, key: string): boolean {
  const raw = (ctx.query.get(key) ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function sendCsv(ctx: ApiContext, csv: string, filename: string): void {
  ctx.res.statusCode = 200
  ctx.res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  ctx.res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  ctx.res.setHeader('Cache-Control', 'no-store')
  ctx.res.end(csv)
}

const CONTRACT_STATUSES = ['active', 'completed', 'terminated']
const INVOICE_STATUSES = ['valid', 'voided', 'red_offset']
const MILESTONE_STATUSES = ['pending', 'paid', 'waived']
const EXPIRATION_STATUSES = ['active', 'renewed', 'archived']

function requireContractExists(ctx: ApiContext, contractId: number | null): void {
  if (contractId === null) return
  const row = cachedStatement(ctx.db, `SELECT id FROM contracts WHERE id = ?`).get(contractId)
  if (!row) throw new Error(`指定的合同 #${contractId} 不存在`)
}

export function registerLedgerRoutes(router: Router, _appCtx: AppContext): void {
  // ==================== 合同 ====================

  router.add('GET', '/api/contracts/export.csv', async (ctx) => {
    const user = requireFinance(ctx)
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const sortBy = (ctx.query.get('sortBy') ?? ctx.query.get('sort_by') ?? undefined) as
      | ContractSortKey
      | undefined
    const sortDir = (ctx.query.get('sortDir') ?? ctx.query.get('sort_dir') ?? undefined) as
      | 'asc'
      | 'desc'
      | undefined
    const csv = exportContractsCsv(ctx.db, {
      search: ctx.query.get('search') ?? undefined,
      customer: ctx.query.get('customer') ?? undefined,
      signingEntity: ctx.query.get('signingEntity') ?? ctx.query.get('signing_entity') ?? undefined,
      onlyOverdueMilestones: queryBool(ctx, 'onlyOverdueMilestones') || queryBool(ctx, 'only_overdue_milestones'),
      onlyInvoicedUnpaid: queryBool(ctx, 'onlyInvoicedUnpaid') || queryBool(ctx, 'only_invoiced_unpaid'),
      sortBy,
      sortDir: sortDir === 'asc' || sortDir === 'desc' ? sortDir : undefined,
      limit: parseQueryInt(ctx, 'limit'),
      offset: parseQueryInt(ctx, 'offset'),
    })
    void user
    sendCsv(ctx, csv, 'contracts.csv')
  })

  router.add('GET', '/api/contracts', async (ctx) => {
    requireFinance(ctx)
    const limit = parseQueryInt(ctx, 'limit')
    const offset = parseQueryInt(ctx, 'offset')
    const sortBy = (ctx.query.get('sortBy') ?? ctx.query.get('sort_by') ?? undefined) as
      | ContractSortKey
      | undefined
    const sortDir = (ctx.query.get('sortDir') ?? ctx.query.get('sort_dir') ?? undefined) as
      | 'asc'
      | 'desc'
      | undefined
    const rows = listContractProgress(ctx.db, {
      search: ctx.query.get('search') ?? undefined,
      customer: ctx.query.get('customer') ?? undefined,
      signingEntity: ctx.query.get('signingEntity') ?? ctx.query.get('signing_entity') ?? undefined,
      onlyOverdueMilestones:
        queryBool(ctx, 'onlyOverdueMilestones') || queryBool(ctx, 'only_overdue_milestones'),
      onlyInvoicedUnpaid:
        queryBool(ctx, 'onlyInvoicedUnpaid') || queryBool(ctx, 'only_invoiced_unpaid'),
      limit: limit !== undefined ? limit : undefined,
      offset: offset !== undefined ? offset : undefined,
      sortBy,
      sortDir: sortDir === 'asc' || sortDir === 'desc' ? sortDir : undefined,
    })
    ctx.ok(rows)
  })

  router.add('GET', '/api/contracts/:id/details', async (ctx) => {
    requireFinance(ctx)
    const id = parseId(ctx)
    const details = getContractDetails(ctx.db, id)
    if (!details) throw ctx.fail(404, `合同 #${id} 不存在`)
    ctx.ok(details)
  })

  router.add('POST', '/api/contracts', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const customerName = asText(body?.customer_name ?? body?.customerName)
      const projectName = asText(body?.project_name ?? body?.projectName)
      if (!customerName) throw new Error('客户名称不能为空')
      if (!projectName) throw new Error('项目名称不能为空')
      const totalAmount = parseAmount(pick(body, ['total_amount', 'totalAmount']), '合同总额')
      const statusRaw = asText(body?.status) || 'active'
      if (!CONTRACT_STATUSES.includes(statusRaw)) throw new Error('合同状态取值无效')
      const contractNo = asText(body?.contract_no ?? body?.contractNo)
      const signDate = parseDate(pick(body, ['sign_date', 'signDate']), '签订日期', false)
      const rawExcl = pick(body, ['exclude_from_finance', 'excludeFromFinance'])
      const excludeFromFinance = rawExcl === true || rawExcl === 1 || rawExcl === '1' || rawExcl === 'true' ? 1 : 0
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
             sign_date, status, exclude_from_finance, source_ref, file_hash, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          contractNo || null,
          customerName,
          projectName,
          asText(body?.signing_entity ?? body?.signingEntity),
          totalAmount,
          signDate,
          statusRaw,
          excludeFromFinance,
          asText(body?.source_ref ?? body?.sourceRef),
          asText(body?.file_hash ?? body?.fileHash),
          asText(body?.note),
          user.username,
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_contract',
          target_type: 'contract',
          target_id: id,
          summary: `新建合同 #${id}：${customerName} / ${projectName}`,
          snapshot: { customer_name: customerName, project_name: projectName, total_amount: totalAmount },
        },
        now,
      )
      const row = cachedStatement(ctx.db, `SELECT * FROM contracts WHERE id = ?`).get(id) as ContractRow
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建合同失败'))
    }
  })

  router.add('PUT', '/api/contracts/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM contracts WHERE id = ?`).get(id) as
      | ContractRow
      | undefined
    if (!existing) throw ctx.fail(404, `合同 #${id} 不存在`)
    const body = await ctx.readJson()
    try {
      const customerName = hasOwn(body, 'customer_name') || hasOwn(body, 'customerName')
        ? asText(body?.customer_name ?? body?.customerName)
        : existing.customer_name
      const projectName = hasOwn(body, 'project_name') || hasOwn(body, 'projectName')
        ? asText(body?.project_name ?? body?.projectName)
        : existing.project_name
      if (!customerName) throw new Error('客户名称不能为空')
      if (!projectName) throw new Error('项目名称不能为空')
      const totalAmount =
        hasOwn(body, 'total_amount') || hasOwn(body, 'totalAmount')
          ? parseAmount(pick(body, ['total_amount', 'totalAmount']), '合同总额')
          : Number(existing.total_amount)
      const status = hasOwn(body, 'status') ? asText(body?.status) : existing.status
      if (!CONTRACT_STATUSES.includes(status)) throw new Error('合同状态取值无效')
      const contractNo =
        hasOwn(body, 'contract_no') || hasOwn(body, 'contractNo')
          ? asText(body?.contract_no ?? body?.contractNo)
          : existing.contract_no ?? ''
      const signDate =
        hasOwn(body, 'sign_date') || hasOwn(body, 'signDate')
          ? parseDate(pick(body, ['sign_date', 'signDate']), '签订日期', false)
          : existing.sign_date
      const signingEntity =
        hasOwn(body, 'signing_entity') || hasOwn(body, 'signingEntity')
          ? asText(body?.signing_entity ?? body?.signingEntity)
          : existing.signing_entity
      const note = hasOwn(body, 'note') ? asText(body?.note) : existing.note
      const sourceRef =
        hasOwn(body, 'source_ref') || hasOwn(body, 'sourceRef')
          ? asText(body?.source_ref ?? body?.sourceRef)
          : existing.source_ref
      const fileHash =
        hasOwn(body, 'file_hash') || hasOwn(body, 'fileHash')
          ? asText(body?.file_hash ?? body?.fileHash)
          : existing.file_hash
      const hasExcl = hasOwn(body, 'exclude_from_finance') || hasOwn(body, 'excludeFromFinance')
      const excludeFromFinance = hasExcl
        ? (() => {
            const raw = pick(body, ['exclude_from_finance', 'excludeFromFinance'])
            return raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0
          })()
        : Number(existing.exclude_from_finance ?? 0)
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE contracts SET contract_no = ?, customer_name = ?, project_name = ?,
             signing_entity = ?, total_amount = ?, sign_date = ?, status = ?, exclude_from_finance = ?, source_ref = ?,
             file_hash = ?, note = ?
           WHERE id = ?`,
        )
        .run(
          contractNo || null,
          customerName,
          projectName,
          signingEntity,
          totalAmount,
          signDate,
          status,
          excludeFromFinance,
          sourceRef,
          fileHash,
          note,
          id,
        )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_contract',
          target_type: 'contract',
          target_id: id,
          summary: `更新合同 #${id}`,
          snapshot: { before: existing, after: { customer_name: customerName, project_name: projectName, total_amount: totalAmount, status, exclude_from_finance: excludeFromFinance } },
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM contracts WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新合同失败'))
    }
  })

  // ==================== 合同收款节点 ====================

  router.add('POST', '/api/contracts/:id/milestones', async (ctx) => {
    const user = requireEditor(ctx)
    const contractId = parseId(ctx)
    const contract = cachedStatement(ctx.db, `SELECT id FROM contracts WHERE id = ?`).get(contractId)
    if (!contract) throw ctx.fail(404, `合同 #${contractId} 不存在`)
    const body = await ctx.readJson()
    try {
      const stageName = asText(body?.stage_name ?? body?.stageName)
      if (!stageName) throw new Error('收款节点名称不能为空')
      const plannedAmount = parseAmount(
        pick(body, ['planned_amount', 'plannedAmount']),
        '节点金额',
      )
      const dueDate = parseDate(pick(body, ['due_date', 'dueDate']), '预计收款日', false)
      const statusRaw = asText(body?.status) || 'pending'
      if (!MILESTONE_STATUSES.includes(statusRaw)) throw new Error('节点状态取值无效')
      const ratioRaw = pick(body, ['ratio_pct', 'ratioPct'])
      const ratioPct = ratioRaw !== undefined && ratioRaw !== null && ratioRaw !== '' ? parseAmount(ratioRaw, '约定比例') : null
      const actualRaw = pick(body, ['actual_amount', 'actualAmount'])
      const actualAmount = actualRaw !== undefined && actualRaw !== null && actualRaw !== '' ? parseAmount(actualRaw, '实际收款金额') : null
      const paidDate = parseDate(pick(body, ['paid_date', 'paidDate']), '实际收款日期', false)
      const sourceRef = asText(pick(body, ['source_ref', 'sourceRef']))
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date,
             trigger_condition, status, ratio_pct, actual_amount, paid_date, source_ref, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          contractId,
          stageName,
          plannedAmount,
          dueDate,
          asText(body?.trigger_condition ?? body?.triggerCondition),
          statusRaw,
          ratioPct,
          actualAmount,
          paidDate,
          sourceRef,
          asText(body?.note),
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'add_milestone',
          target_type: 'contract_milestone',
          target_id: id,
          summary: `为合同 #${contractId} 新增收款节点：${stageName}`,
        },
        now,
      )
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM contract_milestones WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增收款节点失败'))
    }
  })

  router.add('PUT', '/api/contracts/milestones/:mid', async (ctx) => {
    const user = requireEditor(ctx)
    const mid = parseId(ctx, 'mid')
    const existing = cachedStatement(ctx.db, `SELECT * FROM contract_milestones WHERE id = ?`).get(mid) as ContractMilestoneRow | undefined
    if (!existing) throw ctx.fail(404, `收款节点 #${mid} 不存在`)
    const body = await ctx.readJson()
    try {
      const stageName = hasOwn(body, 'stage_name') || hasOwn(body, 'stageName')
        ? asText(body?.stage_name ?? body?.stageName)
        : existing.stage_name
      if (!stageName) throw new Error('收款节点名称不能为空')
      const plannedAmount =
        hasOwn(body, 'planned_amount') || hasOwn(body, 'plannedAmount')
          ? parseAmount(pick(body, ['planned_amount', 'plannedAmount']), '节点金额')
          : Number(existing.planned_amount)
      const dueDate =
        hasOwn(body, 'due_date') || hasOwn(body, 'dueDate')
          ? parseDate(pick(body, ['due_date', 'dueDate']), '预计收款日', false)
          : existing.due_date
      const status = hasOwn(body, 'status') ? asText(body?.status) : existing.status
      if (!MILESTONE_STATUSES.includes(status)) throw new Error('节点状态取值无效')
      const triggerCondition =
        hasOwn(body, 'trigger_condition') || hasOwn(body, 'triggerCondition')
          ? asText(body?.trigger_condition ?? body?.triggerCondition)
          : existing.trigger_condition
      const note = hasOwn(body, 'note') ? asText(body?.note) : existing.note
      const ratioPct = hasOwn(body, 'ratio_pct') || hasOwn(body, 'ratioPct')
        ? (() => { const r = pick(body, ['ratio_pct', 'ratioPct']); return r === null || r === '' ? null : parseAmount(r, '约定比例') })()
        : ((existing as any).ratio_pct ?? null)
      const actualAmount = hasOwn(body, 'actual_amount') || hasOwn(body, 'actualAmount')
        ? (() => { const r = pick(body, ['actual_amount', 'actualAmount']); return r === null || r === '' ? null : parseAmount(r, '实际收款金额') })()
        : ((existing as any).actual_amount ?? null)
      const paidDate = hasOwn(body, 'paid_date') || hasOwn(body, 'paidDate')
        ? parseDate(pick(body, ['paid_date', 'paidDate']), '实际收款日期', false)
        : ((existing as any).paid_date ?? '')
      const sourceRef = hasOwn(body, 'source_ref') || hasOwn(body, 'sourceRef')
        ? asText(pick(body, ['source_ref', 'sourceRef']))
        : ((existing as any).source_ref ?? '')
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE contract_milestones
           SET stage_name = ?, planned_amount = ?, due_date = ?, trigger_condition = ?, status = ?,
               ratio_pct = ?, actual_amount = ?, paid_date = ?, source_ref = ?, note = ?
           WHERE id = ?`,
        )
        .run(stageName, plannedAmount, dueDate, triggerCondition, status, ratioPct, actualAmount, paidDate, sourceRef, note, mid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_milestone',
          target_type: 'contract_milestone',
          target_id: mid,
          summary: `更新收款节点 #${mid}（状态 ${existing.status} → ${status}）`,
          snapshot: { before: existing, after: { stage_name: stageName, planned_amount: plannedAmount, due_date: dueDate, status } },
        },
        now,
      )
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM contract_milestones WHERE id = ?`).get(mid))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新收款节点失败'))
    }
  })

  // ==================== 发票 ====================

  router.add('GET', '/api/invoices', async (ctx) => {
    requireFinance(ctx)
    const conditions: string[] = []
    const params: unknown[] = []
    const contractIdRaw = ctx.query.get('contract_id') ?? ctx.query.get('contractId')
    if (contractIdRaw) {
      const cid = Number(contractIdRaw)
      if (Number.isInteger(cid) && cid > 0) {
        conditions.push('contract_id = ?')
        params.push(cid)
      }
    }
    const status = (ctx.query.get('status') ?? '').trim()
    if (status) {
      if (!INVOICE_STATUSES.includes(status)) throw ctx.fail(400, '无效的发票状态')
      conditions.push('status = ?')
      params.push(status)
    }
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
    const rawOffset = Number(ctx.query.get('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = Number(
      (ctx.db.prepare(`SELECT COUNT(*) AS c FROM invoices ${where}`).get(...params) as { c?: number } | undefined)?.c ?? 0,
    )
    const rows = ctx.db
      .prepare(`SELECT * FROM invoices ${where} ORDER BY issue_date DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
    ctx.res.setHeader('X-Total-Count', String(total))
    ctx.res.setHeader('X-Has-More', String(offset + rows.length < total))
    ctx.ok(rows)
  })

  router.add('POST', '/api/invoices', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const amount = parseAmount(body?.amount, '开票金额')
      const issueDate = parseDate(pick(body, ['issue_date', 'issueDate']), '开票日期', true)
      const contractId = parsePositiveId(pick(body, ['contract_id', 'contractId']))
      requireContractExists(ctx, contractId)
      const statusRaw = asText(body?.status) || 'valid'
      if (!INVOICE_STATUSES.includes(statusRaw)) throw new Error('发票状态取值无效')
      const invoiceNo = asText(body?.invoice_no ?? body?.invoiceNo)
      const invoiceType = asText(pick(body, ['invoice_type', 'invoiceType'])) || '普通发票'
      const taxRate = asText(pick(body, ['tax_rate', 'taxRate']))
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date,
             invoice_type, tax_rate, status, source_ref, file_hash, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          contractId,
          invoiceNo || null,
          asText(body?.issuer_entity ?? body?.issuerEntity),
          asText(body?.buyer_name ?? body?.buyerName),
          amount,
          issueDate,
          invoiceType,
          taxRate,
          statusRaw,
          asText(body?.source_ref ?? body?.sourceRef),
          asText(body?.file_hash ?? body?.fileHash),
          asText(body?.note),
          user.username,
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_invoice',
          target_type: 'invoice',
          target_id: id,
          summary: `新建发票 #${id}（金额 ${amount}，日期 ${issueDate}）`,
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM invoices WHERE id = ?`).get(id) as InvoiceRow)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建发票失败'))
    }
  })

  router.add('PUT', '/api/invoices/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM invoices WHERE id = ?`).get(id) as
      | InvoiceRow
      | undefined
    if (!existing) throw ctx.fail(404, `发票 #${id} 不存在`)
    const body = await ctx.readJson()
    try {
      const amount = hasOwn(body, 'amount')
        ? parseAmount(body.amount, '开票金额')
        : Number(existing.amount)
      const issueDate =
        hasOwn(body, 'issue_date') || hasOwn(body, 'issueDate')
          ? parseDate(pick(body, ['issue_date', 'issueDate']), '开票日期', true)
          : existing.issue_date
      const contractId =
        hasOwn(body, 'contract_id') || hasOwn(body, 'contractId')
          ? parsePositiveId(pick(body, ['contract_id', 'contractId']))
          : existing.contract_id
      requireContractExists(ctx, contractId)
      const status = hasOwn(body, 'status') ? asText(body?.status) : existing.status
      if (!INVOICE_STATUSES.includes(status)) throw new Error('发票状态取值无效')
      const invoiceNo =
        hasOwn(body, 'invoice_no') || hasOwn(body, 'invoiceNo')
          ? asText(body?.invoice_no ?? body?.invoiceNo)
          : existing.invoice_no ?? ''
      const issuerEntity =
        hasOwn(body, 'issuer_entity') || hasOwn(body, 'issuerEntity')
          ? asText(body?.issuer_entity ?? body?.issuerEntity)
          : existing.issuer_entity
      const buyerName =
        hasOwn(body, 'buyer_name') || hasOwn(body, 'buyerName')
          ? asText(body?.buyer_name ?? body?.buyerName)
          : existing.buyer_name
      const note = hasOwn(body, 'note') ? asText(body?.note) : existing.note
      const sourceRef =
        hasOwn(body, 'source_ref') || hasOwn(body, 'sourceRef')
          ? asText(body?.source_ref ?? body?.sourceRef)
          : existing.source_ref
      const fileHash =
        hasOwn(body, 'file_hash') || hasOwn(body, 'fileHash')
          ? asText(body?.file_hash ?? body?.fileHash)
          : existing.file_hash
      const invoiceType =
        hasOwn(body, 'invoice_type') || hasOwn(body, 'invoiceType')
          ? asText(pick(body, ['invoice_type', 'invoiceType'])) || '普通发票'
          : ((existing as any).invoice_type ?? '普通发票')
      const taxRate =
        hasOwn(body, 'tax_rate') || hasOwn(body, 'taxRate')
          ? asText(pick(body, ['tax_rate', 'taxRate']))
          : ((existing as any).tax_rate ?? '')
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE invoices SET contract_id = ?, invoice_no = ?, issuer_entity = ?, buyer_name = ?,
             amount = ?, issue_date = ?, invoice_type = ?, tax_rate = ?, status = ?, source_ref = ?, file_hash = ?, note = ?
           WHERE id = ?`,
        )
        .run(
          contractId,
          invoiceNo || null,
          issuerEntity,
          buyerName,
          amount,
          issueDate,
          invoiceType,
          taxRate,
          status,
          sourceRef,
          fileHash,
          note,
          id,
        )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_invoice',
          target_type: 'invoice',
          target_id: id,
          summary: `更新发票 #${id}`,
          snapshot: { before: existing, after: { amount, issue_date: issueDate, status } },
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM invoices WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新发票失败'))
    }
  })

  router.add('POST', '/api/invoices/:id/status', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const status = asText(body?.status)
    if (status !== 'voided' && status !== 'red_offset') {
      throw ctx.fail(400, '发票状态只能为 voided（作废）或 red_offset（红冲）')
    }
    const note = hasOwn(body, 'note') ? asText(body.note) : undefined
    try {
      const row = setInvoiceStatus(ctx.db, id, status, user.username, note)
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新发票状态失败'))
    }
  })

  // ==================== 实收款 ====================

  router.add('GET', '/api/payments', async (ctx) => {
    requireFinance(ctx)
    const conditions: string[] = []
    const params: unknown[] = []
    const contractIdRaw = ctx.query.get('contract_id') ?? ctx.query.get('contractId')
    if (contractIdRaw) {
      const cid = Number(contractIdRaw)
      if (Number.isInteger(cid) && cid > 0) {
        conditions.push('contract_id = ?')
        params.push(cid)
      }
    }
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
    const rawOffset = Number(ctx.query.get('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = Number(
      (ctx.db.prepare(`SELECT COUNT(*) AS c FROM payments ${where}`).get(...params) as { c?: number } | undefined)?.c ?? 0,
    )
    const rows = ctx.db
      .prepare(`SELECT * FROM payments ${where} ORDER BY pay_date DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
    ctx.res.setHeader('X-Total-Count', String(total))
    ctx.res.setHeader('X-Has-More', String(offset + rows.length < total))
    ctx.ok(rows)
  })

  router.add('POST', '/api/payments', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const amount = parseAmount(body?.amount, '收款金额')
      const payDate = parseDate(pick(body, ['pay_date', 'payDate']), '收款日期', true)
      const contractId = parsePositiveId(pick(body, ['contract_id', 'contractId']))
      requireContractExists(ctx, contractId)
      const payerName = asText(body?.payer_name ?? body?.payerName)
      const receiverEntity = asText(body?.receiver_entity ?? body?.receiverEntity)
      const businessFp =
        asText(body?.business_fp ?? body?.businessFp) ||
        computeBusinessFp('payment', { payer_name: payerName, amount, pay_date: payDate })
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date,
             source_ref, file_hash, business_fp, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          contractId,
          receiverEntity,
          payerName,
          amount,
          payDate,
          asText(body?.source_ref ?? body?.sourceRef),
          asText(body?.file_hash ?? body?.fileHash),
          businessFp,
          asText(body?.note),
          user.username,
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_payment',
          target_type: 'payment',
          target_id: id,
          summary: `新建收款 #${id}（金额 ${amount}，日期 ${payDate}）`,
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM payments WHERE id = ?`).get(id) as PaymentRow)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建收款失败'))
    }
  })

  router.add('PUT', '/api/payments/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM payments WHERE id = ?`).get(id) as
      | PaymentRow
      | undefined
    if (!existing) throw ctx.fail(404, `收款记录 #${id} 不存在`)
    const body = await ctx.readJson()
    try {
      const amount = hasOwn(body, 'amount')
        ? parseAmount(body.amount, '收款金额')
        : Number(existing.amount)
      const payDate =
        hasOwn(body, 'pay_date') || hasOwn(body, 'payDate')
          ? parseDate(pick(body, ['pay_date', 'payDate']), '收款日期', true)
          : existing.pay_date
      const contractId =
        hasOwn(body, 'contract_id') || hasOwn(body, 'contractId')
          ? parsePositiveId(pick(body, ['contract_id', 'contractId']))
          : existing.contract_id
      requireContractExists(ctx, contractId)
      const payerName =
        hasOwn(body, 'payer_name') || hasOwn(body, 'payerName')
          ? asText(body?.payer_name ?? body?.payerName)
          : existing.payer_name
      const receiverEntity =
        hasOwn(body, 'receiver_entity') || hasOwn(body, 'receiverEntity')
          ? asText(body?.receiver_entity ?? body?.receiverEntity)
          : existing.receiver_entity
      const note = hasOwn(body, 'note') ? asText(body?.note) : existing.note
      const sourceRef =
        hasOwn(body, 'source_ref') || hasOwn(body, 'sourceRef')
          ? asText(body?.source_ref ?? body?.sourceRef)
          : existing.source_ref
      const fileHash =
        hasOwn(body, 'file_hash') || hasOwn(body, 'fileHash')
          ? asText(body?.file_hash ?? body?.fileHash)
          : existing.file_hash
      const businessFp =
        asText(body?.business_fp ?? body?.businessFp) ||
        computeBusinessFp('payment', { payer_name: payerName, amount, pay_date: payDate })
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE payments SET contract_id = ?, receiver_entity = ?, payer_name = ?, amount = ?,
             pay_date = ?, source_ref = ?, file_hash = ?, business_fp = ?, note = ?
           WHERE id = ?`,
        )
        .run(
          contractId,
          receiverEntity,
          payerName,
          amount,
          payDate,
          sourceRef,
          fileHash,
          businessFp,
          note,
          id,
        )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_payment',
          target_type: 'payment',
          target_id: id,
          summary: `更新收款 #${id}`,
          snapshot: { before: existing, after: { amount, pay_date: payDate, payer_name: payerName } },
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM payments WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新收款失败'))
    }
  })

  // ==================== 财务汇总 / 逾期应收 ====================

  router.add('GET', '/api/finance/summary', async (ctx) => {
    requireFinance(ctx)
    const groupRaw = (ctx.query.get('groupBy') ?? ctx.query.get('group_by') ?? 'none').trim()
    const groupBy: FinanceGroupBy =
      groupRaw === 'signing_entity' || groupRaw === 'issuer_entity' || groupRaw === 'receiver_entity'
        ? groupRaw
        : 'none'
    const result = summarizeFinance(ctx.db, {
      groupBy,
      signingEntity: ctx.query.get('signingEntity') ?? ctx.query.get('signing_entity') ?? undefined,
      customer: ctx.query.get('customer') ?? undefined,
    })
    ctx.ok(result)
  })

  router.add('GET', '/api/finance/overdue', async (ctx) => {
    requireFinance(ctx)
    const today = (ctx.query.get('today') ?? '').trim() || undefined
    const result = listOverdueReceivables(ctx.db, today ? { today } : {})
    ctx.ok(result)
  })

  // ==================== 报价（行级隔离） ====================

  router.add('GET', '/api/quotes', async (ctx) => {
    const user = ctx.requireUser()
    const opts: QuoteQueryOptions = {
      search: ctx.query.get('search') ?? undefined,
      customer: ctx.query.get('customer') ?? undefined,
      limit: parseQueryInt(ctx, 'limit'),
      offset: parseQueryInt(ctx, 'offset'),
    }
    const rows = listQuotes(
      ctx.db,
      {
        username: user.username,
        is_admin: user.is_admin,
        can_view_all_quotes: user.can_view_all_quotes,
      },
      opts,
    )
    const hydrated = rows.map((r: any) => {
      let lineItems: unknown[] = []
      let extraFields: Record<string, string> = {}
      try {
        const parsed = JSON.parse(String(r.line_items_json || '[]'))
        if (Array.isArray(parsed)) lineItems = parsed
      } catch { /* ignore */ }
      try {
        const parsed = JSON.parse(String(r.extra_fields_json || '{}'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extraFields = parsed
      } catch { /* ignore */ }
      return { ...r, line_items: lineItems, extra_fields: extraFields }
    })
    ctx.ok(hydrated)
  })

  router.add('POST', '/api/quotes', async (ctx) => {
    const user = ctx.requireUser()
    const body = await ctx.readJson()
    try {
      const customerName = asText(body?.customer_name ?? body?.customerName)
      const project = asText(body?.project_or_product ?? body?.projectOrProduct)
      if (!customerName) throw new Error('客户名称不能为空')
      if (!project) throw new Error('项目或产品不能为空')
      const amount = parseAmount(body?.amount, '报价金额')
      const quotedDate = parseDate(pick(body, ['quoted_date', 'quotedDate']), '报价日期', true)
      const ownerName =
        asText(body?.owner_name ?? body?.ownerName) || user.display_name || user.username
      const businessFp =
        asText(body?.business_fp ?? body?.businessFp) ||
        computeBusinessFp('quote', { customer_name: customerName, amount, quoted_date: quotedDate })
      const category = asText(body?.category)
      const lineItemsJson = JSON.stringify(normalizeLineItems(body?.line_items ?? body?.lineItems))
      const extraFieldsJson = JSON.stringify(normalizeExtraFields(body?.extra_fields ?? body?.extraFields))
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date,
             owner_name, source_ref, business_fp, note, category, line_items_json, extra_fields_json, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          customerName,
          project,
          amount,
          asText(body?.tax_note ?? body?.taxNote),
          quotedDate,
          ownerName,
          asText(body?.source_ref ?? body?.sourceRef),
          businessFp,
          asText(body?.note),
          category,
          lineItemsJson,
          extraFieldsJson,
          user.username,
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_quote',
          target_type: 'quote',
          target_id: id,
          summary: `新建报价 #${id}：${customerName} / ${project}`,
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM quotes WHERE id = ?`).get(id) as QuoteRow)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建报价失败'))
    }
  })

  router.add('PUT', '/api/quotes/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM quotes WHERE id = ?`).get(id) as QuoteRow | undefined
    if (!existing) throw ctx.fail(404, `报价 #${id} 不存在`)
    const canEditOthers =
      hasFeature(user, 'can_view_all_quotes') || Number(user.is_admin) === 1
    if (existing.created_by !== user.username && !canEditOthers) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson()
    try {
      const customerName =
        hasOwn(body, 'customer_name') || hasOwn(body, 'customerName')
          ? asText(body?.customer_name ?? body?.customerName)
          : existing.customer_name
      const project =
        hasOwn(body, 'project_or_product') || hasOwn(body, 'projectOrProduct')
          ? asText(body?.project_or_product ?? body?.projectOrProduct)
          : existing.project_or_product
      if (!customerName) throw new Error('客户名称不能为空')
      if (!project) throw new Error('项目或产品不能为空')
      const amount = hasOwn(body, 'amount')
        ? parseAmount(body.amount, '报价金额')
        : Number(existing.amount)
      const quotedDate =
        hasOwn(body, 'quoted_date') || hasOwn(body, 'quotedDate')
          ? parseDate(pick(body, ['quoted_date', 'quotedDate']), '报价日期', true)
          : existing.quoted_date
      const ownerName =
        hasOwn(body, 'owner_name') || hasOwn(body, 'ownerName')
          ? asText(body?.owner_name ?? body?.ownerName)
          : existing.owner_name
      const taxNote =
        hasOwn(body, 'tax_note') || hasOwn(body, 'taxNote')
          ? asText(body?.tax_note ?? body?.taxNote)
          : existing.tax_note
      const note = hasOwn(body, 'note') ? asText(body?.note) : existing.note
      const sourceRef =
        hasOwn(body, 'source_ref') || hasOwn(body, 'sourceRef')
          ? asText(body?.source_ref ?? body?.sourceRef)
          : existing.source_ref
      const businessFp =
        asText(body?.business_fp ?? body?.businessFp) ||
        computeBusinessFp('quote', { customer_name: customerName, amount, quoted_date: quotedDate })
      const category = hasOwn(body, 'category') ? asText(body?.category) : String(existing.category ?? '')
      const lineItemsJson =
        hasOwn(body, 'line_items') || hasOwn(body, 'lineItems')
          ? JSON.stringify(normalizeLineItems(body?.line_items ?? body?.lineItems))
          : String(existing.line_items_json ?? '[]')
      const extraFieldsJson =
        hasOwn(body, 'extra_fields') || hasOwn(body, 'extraFields')
          ? JSON.stringify(normalizeExtraFields(body?.extra_fields ?? body?.extraFields))
          : String(existing.extra_fields_json ?? '{}')
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE quotes SET customer_name = ?, project_or_product = ?, amount = ?, tax_note = ?,
             quoted_date = ?, owner_name = ?, source_ref = ?, business_fp = ?, note = ?,
             category = ?, line_items_json = ?, extra_fields_json = ?
           WHERE id = ?`,
        )
        .run(
          customerName,
          project,
          amount,
          taxNote,
          quotedDate,
          ownerName,
          sourceRef,
          businessFp,
          note,
          category,
          lineItemsJson,
          extraFieldsJson,
          id,
        )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_quote',
          target_type: 'quote',
          target_id: id,
          summary: `更新报价 #${id}`,
          snapshot: { before: existing, after: { customer_name: customerName, amount, quoted_date: quotedDate } },
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM quotes WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新报价失败'))
    }
  })

  // ==================== 到期台账 ====================

  router.add('GET', '/api/expirations', async (ctx) => {
    ctx.requireUser()
    const limit = parseQueryInt(ctx, 'limit')
    const offset = parseQueryInt(ctx, 'offset')
    const withinDays = parseQueryInt(ctx, 'withinDays') ?? parseQueryInt(ctx, 'within_days')
    const statusParam = (ctx.query.get('status') ?? '').trim()
    const includeRaw = ctx.query.get('includeExpired') ?? ctx.query.get('include_expired')
    const includeExpired =
      includeRaw === null || includeRaw === ''
        ? true
        : ['1', 'true', 'yes', 'on'].includes(includeRaw.trim().toLowerCase())
    try {
      const rows = listExpirations(ctx.db, {
        withinDays,
        category: ctx.query.get('category') ?? undefined,
        includeExpired,
        status: statusParam ? (statusParam as any) : undefined,
        today: ctx.query.get('today') ?? undefined,
        limit,
        offset,
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询到期台账失败'))
    }
  })

  router.add('POST', '/api/expirations', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const targetName = asText(body?.target_name ?? body?.targetName)
      if (!targetName) throw new Error('到期对象名称不能为空')
      const expireDate = parseDate(pick(body, ['expire_date', 'expireDate']), '到期日期', true)
      const category = asText(body?.category) || '人员证书'
      const remindDays = parseNonNegInt(
        pick(body, ['remind_days', 'remindDays']),
        '提前提醒天数',
        30,
      )
      const statusRaw = asText(body?.status) || 'active'
      if (!EXPIRATION_STATUSES.includes(statusRaw)) throw new Error('到期状态取值无效')
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO expirations (target_name, category, expire_date, remind_days, owner_name,
             status, last_reminded_date, source_ref, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
        )
        .run(
          targetName,
          category,
          expireDate,
          remindDays,
          asText(body?.owner_name ?? body?.ownerName),
          statusRaw,
          asText(body?.source_ref ?? body?.sourceRef),
          asText(body?.note),
          user.username,
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_expiration',
          target_type: 'expiration',
          target_id: id,
          summary: `新建到期记录 #${id}：${targetName}（${expireDate}）`,
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM expirations WHERE id = ?`).get(id) as ExpirationRow)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建到期记录失败'))
    }
  })

  router.add('PUT', '/api/expirations/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM expirations WHERE id = ?`).get(id) as
      | ExpirationRow
      | undefined
    if (!existing) throw ctx.fail(404, `到期记录 #${id} 不存在`)
    const body = await ctx.readJson()
    try {
      const targetName =
        hasOwn(body, 'target_name') || hasOwn(body, 'targetName')
          ? asText(body?.target_name ?? body?.targetName)
          : existing.target_name
      if (!targetName) throw new Error('到期对象名称不能为空')
      const expireDate =
        hasOwn(body, 'expire_date') || hasOwn(body, 'expireDate')
          ? parseDate(pick(body, ['expire_date', 'expireDate']), '到期日期', true)
          : existing.expire_date
      const category = hasOwn(body, 'category') ? asText(body.category) || '人员证书' : existing.category
      const remindDays =
        hasOwn(body, 'remind_days') || hasOwn(body, 'remindDays')
          ? parseNonNegInt(pick(body, ['remind_days', 'remindDays']), '提前提醒天数', existing.remind_days)
          : existing.remind_days
      const ownerName =
        hasOwn(body, 'owner_name') || hasOwn(body, 'ownerName')
          ? asText(body?.owner_name ?? body?.ownerName)
          : existing.owner_name
      const status = hasOwn(body, 'status') ? asText(body.status) : existing.status
      if (!EXPIRATION_STATUSES.includes(status)) throw new Error('到期状态取值无效')
      const note = hasOwn(body, 'note') ? asText(body.note) : existing.note
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE expirations SET target_name = ?, category = ?, expire_date = ?, remind_days = ?,
             owner_name = ?, status = ?, note = ? WHERE id = ?`,
        )
        .run(targetName, category, expireDate, remindDays, ownerName, status, note, id)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_expiration',
          target_type: 'expiration',
          target_id: id,
          summary: `更新到期记录 #${id}`,
          snapshot: { before: existing, after: { target_name: targetName, expire_date: expireDate, status } },
        },
        now,
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(cachedStatement(ctx.db, `SELECT * FROM expirations WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新到期记录失败'))
    }
  })

  router.add('POST', '/api/expirations/:id/renew', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const newDate = asText(
      body?.expire_date ?? body?.expireDate ?? body?.new_expire_date ?? body?.newExpireDate ?? body?.date,
    )
    try {
      const row = renewExpiration(ctx.db, id, newDate, user.username)
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '到期续期失败'))
    }
  })

  // ==================== 客户别名库 ====================

  router.add('GET', '/api/aliases', async (ctx) => {
    ctx.requireUser()
    const rows = listAliases(ctx.db, ctx.query.get('search') ?? undefined)
    ctx.ok(rows)
  })

  router.add('POST', '/api/aliases', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    const canonicalName = asText(body?.canonical_name ?? body?.canonicalName)
    const aliasName = asText(body?.alias_name ?? body?.aliasName)
    if (!canonicalName || !aliasName) throw ctx.fail(400, '标准名称与别名均不能为空')
    const entityType = body?.entity_type === 'internal_entity' ? 'internal_entity' : 'customer'
    const result = addAlias(ctx.db, {
      canonical_name: canonicalName,
      alias_name: aliasName,
      entity_type: entityType,
      created_by: user.username,
    })
    if (!result.ok) throw ctx.fail(400, '别名无效（与标准名相同或形成循环）')
    let row = result.id
      ? (cachedStatement(ctx.db, `SELECT * FROM entity_aliases WHERE id = ?`).get(result.id) as any)
      : (cachedStatement(ctx.db, `SELECT * FROM entity_aliases WHERE alias_name = ?`).get(aliasName) as any)
    const created = row ?? { ok: true }
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'create_alias',
        target_type: 'entity_alias',
        target_id: created?.id ?? '',
        summary: `新增别名 ${aliasName}（标准名 ${canonicalName}）`,
        snapshot: created,
      },
      ctx.nowMs(),
    )
    ctx.ok(created)
  })

  router.add('PUT', '/api/aliases/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM entity_aliases WHERE id = ?`).get(id) as
      | EntityAliasRow
      | undefined
    if (!existing) throw ctx.fail(404, `别名 #${id} 不存在`)
    const body = await ctx.readJson()
    const canonicalName =
      hasOwn(body, 'canonical_name') || hasOwn(body, 'canonicalName')
        ? asText(body?.canonical_name ?? body?.canonicalName)
        : existing.canonical_name
    const aliasName =
      hasOwn(body, 'alias_name') || hasOwn(body, 'aliasName')
        ? asText(body?.alias_name ?? body?.aliasName)
        : existing.alias_name
    if (!canonicalName || !aliasName) throw ctx.fail(400, '标准名称与别名均不能为空')
    let entityType: 'customer' | 'internal_entity' =
      existing.entity_type === 'internal_entity' ? 'internal_entity' : 'customer'
    if (hasOwn(body, 'entity_type') || hasOwn(body, 'entityType')) {
      const rawType = asText(body?.entity_type ?? body?.entityType)
      if (rawType !== 'customer' && rawType !== 'internal_entity') {
        throw ctx.fail(400, '实体类型只能为 customer 或 internal_entity')
      }
      entityType = rawType
    }
    const result = updateAlias(ctx.db, id, {
      canonical_name: canonicalName,
      alias_name: aliasName,
      entity_type: entityType,
    })
    if (!result.ok) throw ctx.fail(400, result.error ?? '更新别名失败')
    const updated = cachedStatement(ctx.db, `SELECT * FROM entity_aliases WHERE id = ?`).get(id) as
      | EntityAliasRow
      | undefined
    if (!updated) throw ctx.fail(404, `别名 #${id} 不存在`)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'update_alias',
        target_type: 'entity_alias',
        target_id: id,
        summary: `更新别名 ${existing.alias_name} → ${updated.alias_name}（标准名 ${updated.canonical_name}）`,
        snapshot: { before: existing, after: updated },
      },
      ctx.nowMs(),
    )
    ctx.ok(updated)
  })

  router.add('DELETE', '/api/aliases/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const existing = cachedStatement(ctx.db, `SELECT * FROM entity_aliases WHERE id = ?`).get(id) as
      | { id: number; canonical_name: string; alias_name: string }
      | undefined
    if (!existing) throw ctx.fail(404, `别名 #${id} 不存在`)
    const deleted = deleteAlias(ctx.db, id)
    if (!deleted) throw ctx.fail(404, `别名 #${id} 不存在`)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'delete_alias',
        target_type: 'entity_alias',
        target_id: id,
        summary: `删除别名 ${existing.alias_name}（标准名 ${existing.canonical_name}）`,
        snapshot: existing,
      },
      ctx.nowMs(),
    )
    ctx.ok({ deleted: true, id })
  })

  // ==================== 对话卡片一键导出 CSV ====================

  router.add('POST', '/api/cards/export.csv', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson()
    const input =
      body && typeof body === 'object' && !Array.isArray(body) && hasOwn(body, 'cards')
        ? (body as any).cards
        : body
    const valid =
      Array.isArray(input) ||
      (input && typeof input === 'object' && Array.isArray((input as any).columns) && Array.isArray((input as any).rows))
    if (!valid) throw ctx.fail(400, '卡片导出需要 columns 与 rows 数组')
    let normalized = input
    if (
      input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Array.isArray((input as any).columns) &&
      Array.isArray((input as any).rows)
    ) {
      const cols = ((input as any).columns as unknown[]).map((c) =>
        typeof c === 'string' ? { key: c, label: c } : c,
      )
      normalized = { columns: cols, rows: (input as any).rows }
    }
    const csv = exportCardsCsv(normalized)
    sendCsv(ctx, csv, 'cards.csv')
  })
}
