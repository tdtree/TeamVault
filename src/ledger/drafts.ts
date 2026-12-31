import { createHash } from 'node:crypto'
import type { Db } from './db.js'
import { getManualPublicSpace, writeAuditLog } from './db.js'
import { assertCanConfirm, computeBusinessFp, detectDuplicate, type DupResult } from './dedup.js'
import { learnAlias, scoreContractsForRecord } from './matcher.js'
import { validateCommit } from '../ai/draft-validator.js'
import { createCustomRecord, normalizeExtraFields, normalizeLineItems } from './custom-records.js'
import { createDeposit } from './deposits.js'
import { createProjectChange, upsertProjectTrack } from './project-tracks.js'
import { createSubcontract } from './workbook.js'
import { importBankFlows } from './bank-flows.js'
import { createBranchFee } from './branch-fees.js'
import { createCompanyCert, createRegisteredStaff } from './certs-staff.js'

export { validateCommit }
import type {
  DraftRecordType,
  DraftRow,
  DraftSourceOrigin,
  DraftStatus,
  ExpirationRow,
  InvoiceRow,
  PendingDraftRow,
} from './types.js'

export const DRAFT_RECORD_TYPES: DraftRecordType[] = [
  'contract',
  'invoice',
  'payment',
  'quote',
  'expiration',
  'kb_doc',
  'custom',
  'deposit',
  'subcontract',
  'project_track',
  'project_change',
  'bank_flow' as DraftRecordType,
  'branch_fee' as DraftRecordType,
  'registered_staff' as DraftRecordType,
  'company_cert' as DraftRecordType,
]
export const DRAFT_SOURCE_ORIGINS: DraftSourceOrigin[] = ['chat', 'upload', 'nas_auto']
export const UNDO_WINDOW_MS = 10_000

// 静态白名单删除语句（撤销确认时按 record_type 选择，绝不拼接表名）
const DELETE_RECORD_SQL: Record<string, string> = {
  contract: `DELETE FROM contracts WHERE id = ?`,
  invoice: `DELETE FROM invoices WHERE id = ?`,
  payment: `DELETE FROM payments WHERE id = ?`,
  quote: `DELETE FROM quotes WHERE id = ?`,
  expiration: `DELETE FROM expirations WHERE id = ?`,
  kb_doc: `DELETE FROM kb_documents WHERE id = ?`,
  custom: `DELETE FROM custom_records WHERE id = ?`,
  deposit: `DELETE FROM contract_deposits WHERE id = ?`,
  subcontract: `DELETE FROM contract_subcontracts WHERE id = ?`,
  project_track: `DELETE FROM project_tracks WHERE id = ?`,
  project_change: `DELETE FROM project_changes WHERE id = ?`,
  bank_flow: `DELETE FROM bank_transactions WHERE id = ?`,
  branch_fee: `DELETE FROM branch_management_fees WHERE id = ?`,
  registered_staff: `DELETE FROM registered_staff WHERE id = ?`,
  company_cert: `DELETE FROM company_certs WHERE id = ?`,
}

const RECORD_TYPE_LABEL: Record<string, string> = {
  contract: '合同',
  invoice: '发票',
  payment: '收款',
  quote: '报价',
  expiration: '到期',
  kb_doc: '知识库文档',
  custom: '自定义业务记录',
  deposit: '保证金',
  subcontract: '委外分包',
  project_track: '项目跟进',
  project_change: '项目变更',
  bank_flow: '银行流水',
  branch_fee: '分公司管理费',
  registered_staff: '注册人员',
  company_cert: '企业证照',
}

// ==================== 字段读取与校验 ====================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function optionalText(fields: Record<string, any>, key: string, fallback = ''): string {
  return asText(fields[key]) || fallback
}

function requireText(fields: Record<string, any>, key: string, label: string): string {
  const v = asText(fields[key])
  if (!v) throw new Error(`${label}（${key}）不能为空`)
  return v
}

function parseNumberValue(value: unknown, label: string): number {
  let n: number
  if (typeof value === 'number') n = value
  else {
    const cleaned = asText(value).replace(/[,，\s¥￥]/g, '')
    n = cleaned === '' ? NaN : Number(cleaned)
  }
  if (!Number.isFinite(n)) throw new Error(`${label}必须为有效数字`)
  return Math.round(n * 100) / 100
}

function requireAmount(fields: Record<string, any>, key: string, label: string): number {
  const n = parseNumberValue(fields[key], label)
  if (n < 0) throw new Error(`${label}不能为负数`)
  return n
}

function optionalAmount(fields: Record<string, any>, key: string, fallback: number): number {
  const raw = fields[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  return parseNumberValue(raw, key)
}

function requireDate(fields: Record<string, any>, key: string, label: string): string {
  const v = asText(fields[key])
  if (!v) throw new Error(`${label}（${key}）不能为空`)
  if (!isValidDateString(v)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return v
}

function optionalDate(fields: Record<string, any>, key: string, label: string): string {
  const v = asText(fields[key])
  if (!v) return ''
  if (!isValidDateString(v)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return v
}

function optionalPositiveInt(fields: Record<string, any>, key: string, fallback: number): number {
  const raw = fields[key]
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = typeof raw === 'number' ? raw : Number(asText(raw))
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.floor(n))
}

function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim())
    if (Number.isInteger(n) && n > 0) return n
  }
  return null
}

// ==================== 草稿行解析 ====================

export function parseDraftRow(row: PendingDraftRow): DraftRow {
  let fields: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.fields_json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fields = parsed as Record<string, unknown>
    }
  } catch {
    fields = {}
  }
  let candidates: unknown[] = []
  try {
    const parsed = JSON.parse(row.candidates_json)
    if (Array.isArray(parsed)) candidates = parsed
  } catch {
    candidates = []
  }
  return { ...row, fields, candidates }
}

function getDraftRaw(db: Db, id: number): PendingDraftRow | undefined {
  return db.prepare(`SELECT * FROM pending_drafts WHERE id = ?`).get(id) as PendingDraftRow | undefined
}

export function getDraft(db: Db, id: number): DraftRow | null {
  const row = getDraftRaw(db, id)
  return row ? parseDraftRow(row) : null
}

// 兜底 JSON 解析（供可能需要原始行的调用方）
export function parseDraftFields(fieldsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fieldsJson)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* ignore */
  }
  return {}
}

// ==================== 创建草稿（强制三层防重） ====================

export interface CreateDraftInput {
  source_origin: DraftSourceOrigin
  space_id?: number | null
  source_ref?: string
  record_type: DraftRecordType
  summary: string
  fields: Record<string, any>
  candidates?: unknown[]
  suggested_contract_id?: number | null
  confidence?: number
  created_by: string
  file_hash?: string
  business_fp?: string
  duplicate_warning?: string
}

export interface CreateDraftResult {
  draft: DraftRow | null
  skipped: boolean
  reason?: string
  existingId?: number
  duplicate?: DupResult
}

export function createDraft(db: Db, input: CreateDraftInput): CreateDraftResult {
  if (!DRAFT_SOURCE_ORIGINS.includes(input.source_origin)) {
    throw new Error(`无效的草稿来源: ${String(input.source_origin)}`)
  }
  if (!DRAFT_RECORD_TYPES.includes(input.record_type)) {
    throw new Error(`无效的台账类型: ${String(input.record_type)}`)
  }
  const summary = (input.summary ?? '').trim()
  if (!summary) throw new Error('草稿摘要不能为空')
  const fields =
    input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields) ? input.fields : {}

  const fileHash = asText(input.file_hash)
  let businessFp = asText(input.business_fp)
  if (!businessFp && (input.record_type === 'payment' || input.record_type === 'quote')) {
    businessFp = computeBusinessFp(input.record_type, fields)
  }

  // 三层防重：文件哈希 → 唯一票号 → 业务指纹
  const dup = detectDuplicate(db, {
    source_origin: input.source_origin,
    record_type: input.record_type,
    file_hash: fileHash || undefined,
    business_fp: businessFp || undefined,
    fields,
  })

  // NAS 自动扫描命中文件哈希：静默跳过，不建草稿
  if (dup.action === 'skip') {
    return {
      draft: null,
      skipped: true,
      reason: dup.message ?? dup.duplicate_warning,
      existingId: dup.existingId,
      duplicate: dup,
    }
  }

  // block / warn：仍插入草稿，但写入标红提示（block 详细提示进 duplicate_warning）
  const warning =
    asText(input.duplicate_warning) ||
    (dup.action === 'block' || dup.action === 'warn'
      ? asText(dup.duplicate_warning) || asText(dup.message)
      : '')

  const now = Date.now()
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO pending_drafts (
           source_origin, space_id, source_ref, file_hash, business_fp, duplicate_warning,
           record_type, summary, fields_json, candidates_json, suggested_contract_id, confidence,
           status, confirmed_record_id, created_by, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`,
      )
      .run(
        input.source_origin,
        input.space_id ?? null,
        input.source_ref ?? '',
        fileHash,
        businessFp,
        warning,
        input.record_type,
        summary,
        JSON.stringify(fields),
        JSON.stringify(Array.isArray(input.candidates) ? input.candidates : []),
        input.suggested_contract_id ?? null,
        typeof input.confidence === 'number' && Number.isFinite(input.confidence) ? input.confidence : 0,
        input.created_by,
        now,
      )
    const draftId = Number(info.lastInsertRowid)
    writeAuditLog(
      db,
      {
        username: input.created_by,
        action: 'create_draft',
        target_type: 'pending_draft',
        target_id: draftId,
        summary: `创建${RECORD_TYPE_LABEL[input.record_type] ?? input.record_type}草稿 #${draftId}：${summary}`,
        snapshot: {
          record_type: input.record_type,
          source_origin: input.source_origin,
          fields,
          duplicate_warning: warning,
        },
      },
      now,
    )
    return draftId
  })

  const draftId = tx()
  const draft = getDraft(db, draftId)
  return { draft, skipped: false, duplicate: dup }
}

// ==================== 草稿列表 ====================

export interface ListDraftsOptions {
  status?: DraftStatus
  record_type?: DraftRecordType
  limit?: number
  offset?: number
}

export function listDrafts(db: Db, opts: ListDraftsOptions = {}): DraftRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.status) {
    if (!['pending', 'confirmed', 'discarded'].includes(opts.status)) throw new Error('无效的草稿状态')
    conditions.push(`status = ?`)
    params.push(opts.status)
  }
  if (opts.record_type) {
    if (!DRAFT_RECORD_TYPES.includes(opts.record_type)) throw new Error('无效的台账类型')
    conditions.push(`record_type = ?`)
    params.push(opts.record_type)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(500, Math.floor(opts.limit)))
      : 200
  const offset =
    typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0
  const rows = db
    .prepare(`SELECT * FROM pending_drafts ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as PendingDraftRow[]
  return rows.map(parseDraftRow)
}

// ==================== 确认入库 ====================

export interface ConfirmDraftOptions {
  username: string
  fields?: Record<string, any>
  overrideContractId?: number | null
  rememberAlias?: { canonical_name: string; alias_name: string } | null
}

export interface ConfirmDraftResult {
  ok: true
  draft: DraftRow
  record_id: number
  record_type: string
}

function resolveContractId(
  db: Db,
  merged: Record<string, any>,
  draft: DraftRow,
  overrideContractId: number | null | undefined,
): number | null {
  let candidate: number | null = null
  if (overrideContractId === null) candidate = null
  else if (typeof overrideContractId === 'number') candidate = overrideContractId
  else candidate = numOrNull(merged.contract_id) ?? draft.suggested_contract_id ?? null

  if (candidate === null) return null
  const exists = db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(candidate) as
    | { id: number }
    | undefined
  if (!exists) throw new Error(`指定的合同 #${candidate} 不存在`)
  return candidate
}

function insertContractRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
): number {
  const contractNo = optionalText(merged, 'contract_no')
  const rawStatus = optionalText(merged, 'status')
  const status = ['active', 'completed', 'terminated'].includes(rawStatus) ? rawStatus : 'active'
  const lineItemsJson = JSON.stringify(normalizeLineItems(merged.line_items ?? merged.items))
  const extraFieldsJson = JSON.stringify(normalizeExtraFields(merged.extra_fields ?? merged.custom_fields))
  const category = optionalText(merged, 'category')
  const info = db
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
         sign_date, status, source_ref, file_hash, note, category, line_items_json, extra_fields_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      contractNo || null,
      requireText(merged, 'customer_name', '客户名称'),
      requireText(merged, 'project_name', '项目名称'),
      optionalText(merged, 'signing_entity'),
      requireAmount(merged, 'total_amount', '合同总额'),
      optionalDate(merged, 'sign_date', '签订日期'),
      status,
      optionalText(merged, 'source_ref', draft.source_ref),
      optionalText(merged, 'file_hash', draft.file_hash),
      optionalText(merged, 'note'),
      category,
      lineItemsJson,
      extraFieldsJson,
      username,
      now,
    )
  const contractId = Number(info.lastInsertRowid)
  if (Array.isArray(merged.milestones) && merged.milestones.length > 0) {
    const insMs = db.prepare(
      `INSERT INTO contract_milestones
         (contract_id, stage_name, planned_amount, due_date, trigger_condition, status, last_reminded_date, note, ratio_pct, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?, ?)`,
    )
    for (const m of merged.milestones.slice(0, 20)) {
      if (!m || typeof m !== 'object') continue
      const stageName = asText(m.stage_name ?? m.stage ?? m.name)
      if (!stageName) continue
      const rawPlanned = m.planned_amount ?? m.amount
      let planned = 0
      if (rawPlanned !== undefined && rawPlanned !== null && asText(rawPlanned) !== '') {
        try {
          planned = Math.max(0, parseNumberValue(rawPlanned, '节点金额'))
        } catch {
          planned = 0
        }
      }
      const ratioRaw = m.ratio_pct
      const ratio =
        ratioRaw !== undefined && ratioRaw !== null && Number.isFinite(Number(ratioRaw))
          ? Math.max(0, Math.min(100, Math.round(Number(ratioRaw) * 100) / 100))
          : null
      const dueDate = optionalDate(m, 'due_date', '节点到期日')
      const cond = asText(m.trigger_condition ?? m.condition)
      const msNote = asText(m.note)
      insMs.run(contractId, stageName, planned, dueDate, cond, msNote, ratio, now)
    }
  }
  return contractId
}

function insertInvoiceRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
  opts: ConfirmDraftOptions,
): number {
  const contractId = resolveContractId(db, merged, draft, opts.overrideContractId)
  const invoiceNo = optionalText(merged, 'invoice_no')
  const info = db
    .prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date,
         status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'valid', ?, ?, ?, ?, ?)`,
    )
    .run(
      contractId,
      invoiceNo || null,
      optionalText(merged, 'issuer_entity'),
      optionalText(merged, 'buyer_name', optionalText(merged, 'customer_name')),
      requireAmount(merged, 'amount', '开票金额'),
      requireDate(merged, 'issue_date', '开票日期'),
      optionalText(merged, 'source_ref', draft.source_ref),
      optionalText(merged, 'file_hash', draft.file_hash),
      optionalText(merged, 'note'),
      username,
      now,
    )
  return Number(info.lastInsertRowid)
}

function insertPaymentRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
  opts: ConfirmDraftOptions,
): number {
  const contractId = resolveContractId(db, merged, draft, opts.overrideContractId)
  const businessFp =
    optionalText(merged, 'business_fp') || draft.business_fp || computeBusinessFp('payment', merged)
  const info = db
    .prepare(
      `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date,
         source_ref, file_hash, business_fp, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      contractId,
      optionalText(merged, 'receiver_entity'),
      optionalText(merged, 'payer_name', optionalText(merged, 'customer_name')),
      requireAmount(merged, 'amount', '收款金额'),
      requireDate(merged, 'pay_date', '收款日期'),
      optionalText(merged, 'source_ref', draft.source_ref),
      optionalText(merged, 'file_hash', draft.file_hash),
      businessFp,
      optionalText(merged, 'note'),
      username,
      now,
    )
  return Number(info.lastInsertRowid)
}

function insertQuoteRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
): number {
  const businessFp = optionalText(merged, 'business_fp') || computeBusinessFp('quote', merged)
  const lineItemsJson = JSON.stringify(normalizeLineItems(merged.line_items ?? merged.items))
  const extraFieldsJson = JSON.stringify(normalizeExtraFields(merged.extra_fields ?? merged.custom_fields))
  const category = optionalText(merged, 'category')
  const info = db
    .prepare(
      `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date,
         owner_name, source_ref, business_fp, note, category, line_items_json, extra_fields_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      requireText(merged, 'customer_name', '客户名称'),
      requireText(merged, 'project_or_product', '项目或产品'),
      requireAmount(merged, 'amount', '报价金额'),
      optionalText(merged, 'tax_note'),
      requireDate(merged, 'quoted_date', '报价日期'),
      optionalText(merged, 'owner_name'),
      optionalText(merged, 'source_ref', draft.source_ref),
      businessFp,
      optionalText(merged, 'note'),
      category,
      lineItemsJson,
      extraFieldsJson,
      username,
      now,
    )
  return Number(info.lastInsertRowid)
}

function insertExpirationRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
): number {
  const info = db
    .prepare(
      `INSERT INTO expirations (target_name, category, expire_date, remind_days, owner_name,
         status, last_reminded_date, source_ref, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', '', ?, ?, ?, ?)`,
    )
    .run(
      requireText(merged, 'target_name', '到期对象'),
      optionalText(merged, 'category', '人员证书'),
      requireDate(merged, 'expire_date', '到期日期'),
      optionalPositiveInt(merged, 'remind_days', 30),
      optionalText(merged, 'owner_name'),
      optionalText(merged, 'source_ref', draft.source_ref),
      optionalText(merged, 'note'),
      username,
      now,
    )
  return Number(info.lastInsertRowid)
}

function insertKbDocRecord(
  db: Db,
  draft: DraftRow,
  merged: Record<string, any>,
  username: string,
  now: number,
): number {
  const title = requireText(merged, 'title', '文档标题')
  const contentMd = requireText(merged, 'content_md', '文档内容')
  const spaceId = draft.space_id ?? getManualPublicSpace(db).id
  const contentHash = createHash('sha256').update(contentMd).digest('hex')
  const info = db
    .prepare(
      `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date,
         content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, NULL, ?, ?, ?, '', ?, ?, 0, 1, ?, ?)`,
    )
    .run(
      spaceId,
      title,
      optionalText(merged, 'category', '通用'),
      optionalText(merged, 'source_ref', draft.source_ref),
      contentMd,
      contentHash,
      username,
      now,
    )
  return Number(info.lastInsertRowid)
}

export function confirmDraft(
  db: Db,
  draftId: number,
  opts: ConfirmDraftOptions,
): ConfirmDraftResult {
  const username = (opts.username ?? '').trim()
  if (!username) throw new Error('确认人不能为空')

  const tx = db.transaction((): { record_id: number; record_type: string } => {
    const raw = getDraftRaw(db, draftId)
    if (!raw) throw new Error(`草稿 #${draftId} 不存在`)
    if (raw.status !== 'pending') {
      throw new Error(
        raw.status === 'confirmed' ? `草稿 #${draftId} 已确认入库，不能重复确认` : `草稿 #${draftId} 已丢弃，不能确认`,
      )
    }
    const draft = parseDraftRow(raw)
    const merged: Record<string, any> = { ...(draft.fields as Record<string, any>), ...(opts.fields ?? {}) }

    // 确认入库阶段强制执行 validateCommit 强校验（严出底线）
    const commitCheck = validateCommit(draft.record_type, merged)
    if (!commitCheck.ok) throw new Error(commitCheck.errors.join('；'))

    // 确认前重查唯一票号，命中正式表则禁止覆盖
    const check = assertCanConfirm(db, { record_type: draft.record_type, fields: merged })
    if (!check.ok) throw new Error(check.error)

    const now = Date.now()
    let recordId: number
    switch (draft.record_type) {
      case 'contract':
        recordId = insertContractRecord(db, draft, merged, username, now)
        break
      case 'invoice':
        recordId = insertInvoiceRecord(db, draft, merged, username, now, opts)
        break
      case 'payment':
        recordId = insertPaymentRecord(db, draft, merged, username, now, opts)
        break
      case 'quote':
        recordId = insertQuoteRecord(db, draft, merged, username, now)
        break
      case 'expiration':
        recordId = insertExpirationRecord(db, draft, merged, username, now)
        break
      case 'kb_doc':
        recordId = insertKbDocRecord(db, draft, merged, username, now)
        break
      case 'custom': {
        const created = createCustomRecord(
          db,
          {
            category_name: optionalText(merged, 'custom_category_name') || optionalText(merged, 'category') || '其他业务记录',
            title: requireText(merged, 'title', '记录标题'),
            summary: draft.summary,
            amount:
              merged.amount === undefined || merged.amount === null || asText(merged.amount) === ''
                ? null
                : parseNumberValue(merged.amount, '金额'),
            record_date: optionalDate(merged, 'record_date', '日期'),
            counterparty: optionalText(merged, 'counterparty'),
            fields: normalizeExtraFields(merged.extra_fields ?? merged.custom_fields),
            line_items: normalizeLineItems(merged.line_items ?? merged.items),
            note: optionalText(merged, 'note'),
            source_ref: optionalText(merged, 'source_ref', draft.source_ref),
            created_by: username,
            auto_create_category: true,
          },
          now,
        )
        recordId = created.id
        break
      }
      case 'deposit': {
        let contractId = resolveContractId(db, merged, draft, opts.overrideContractId)
        if (!contractId && opts.overrideContractId !== null) {
          const pname = optionalText(merged, 'project_name')
          if (pname) {
            const hits = db
              .prepare(`SELECT id FROM contracts WHERE project_name = ? ORDER BY id DESC LIMIT 2`)
              .all(pname) as Array<{ id: number }>
            if (hits.length === 1) contractId = Number(hits[0].id)
          }
          if (!contractId) {
            const matched = scoreContractsForRecord(db, {
              record_type: 'invoice',
              fields: {
                ...merged,
                customer_name: merged.customer_name || merged.payee_name,
                amount: merged.amount ?? merged.paid_amount,
              },
            })
            if (matched.auto_selected && matched.suggested_contract_id !== null) {
              contractId = matched.suggested_contract_id
            }
          }
        }
        const created = createDeposit(
          db,
          {
            ...merged,
            contract_id: contractId,
            paid_source_ref: optionalText(merged, 'paid_source_ref', optionalText(merged, 'source_ref', draft.source_ref)),
            file_hash: optionalText(merged, 'file_hash', draft.file_hash),
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      case 'subcontract': {
        let contractId = resolveContractId(db, merged, draft, opts.overrideContractId)
        if (!contractId && opts.overrideContractId !== null) {
          const pname = optionalText(merged, 'project_name')
          if (pname) {
            const hit = db
              .prepare(`SELECT id FROM contracts WHERE project_name = ? ORDER BY id DESC LIMIT 1`)
              .get(pname) as { id: number } | undefined
            if (hit) contractId = Number(hit.id)
          }
          if (!contractId) {
            const matched = scoreContractsForRecord(db, {
              record_type: 'invoice',
              fields: {
                ...merged,
                amount: merged.amount ?? merged.subcontract_amount,
              },
            })
            if (matched.auto_selected && matched.suggested_contract_id !== null) {
              contractId = matched.suggested_contract_id
            }
          }
        }
        if (!contractId) throw new Error('未能匹配到关联合同，请先选择合同后再确认分包入库')
        const created = createSubcontract(
          db,
          {
            contract_id: contractId,
            vendor_name: requireText(merged, 'vendor_name', '分包单位'),
            specialty: optionalText(merged, 'specialty'),
            subcontract_amount: merged.subcontract_amount ?? merged.amount ?? 0,
            paid_amount: merged.paid_amount ?? 0,
            invoiced_amount: merged.invoiced_amount ?? 0,
            contract_source_ref: optionalText(merged, 'contract_source_ref', optionalText(merged, 'source_ref', draft.source_ref)),
            note: optionalText(merged, 'note'),
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      case 'project_track': {
        const created = upsertProjectTrack(
          db,
          {
            ...merged,
            source_ref: optionalText(merged, 'source_ref', draft.source_ref),
          },
          username,
          now,
          { fillEmptyOnly: true },
        )
        recordId = created.id
        break
      }
      case 'project_change': {
        const created = createProjectChange(
          db,
          {
            ...merged,
            source_ref: optionalText(merged, 'source_ref', draft.source_ref),
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      case 'bank_flow' as string: {
        const srcRef = optionalText(merged, 'source_ref', draft.source_ref)
        const baseNote = optionalText(merged, 'note')
        const fullNote = srcRef && !baseNote.includes(srcRef) ? [baseNote, `来源：${srcRef}`].filter(Boolean).join('；') : baseNote
        const imported = importBankFlows(
          db,
          [
            {
              tx_no: optionalText(merged, 'tx_no'),
              account_name: optionalText(merged, 'account_name'),
              direction: optionalText(merged, 'direction', 'in'),
              amount: requireAmount(merged, 'amount', '交易金额'),
              counterparty_name: optionalText(merged, 'counterparty_name'),
              tx_date: requireDate(merged, 'tx_date', '交易日期'),
              summary: optionalText(merged, 'summary'),
            },
          ],
          { createdBy: username, accountName: optionalText(merged, 'account_name') },
          now,
        )
        if (imported.errors.length > 0) throw new Error(imported.errors.join('；'))
        if (imported.skippedDuplicates > 0 || imported.rows.length === 0) {
          throw new Error('银行流水号已存在，跳过重复入账')
        }
        recordId = imported.rows[0].id
        if (fullNote) {
          db.prepare(`UPDATE bank_transactions SET note = ? WHERE id = ?`).run(fullNote, recordId)
        }
        break
      }
      case 'branch_fee' as string: {
        const srcRef = optionalText(merged, 'source_ref', draft.source_ref)
        const baseNote = optionalText(merged, 'note')
        const fullNote = srcRef && !baseNote.includes(srcRef) ? [baseNote, `来源：${srcRef}`].filter(Boolean).join('；') : baseNote
        const created = createBranchFee(
          db,
          {
            branch_name: requireText(merged, 'branch_name', '分公司名称'),
            period_label: requireText(merged, 'period_label', '账期标签'),
            contract_id: resolveContractId(db, merged, draft, opts.overrideContractId),
            calc_rule: optionalText(merged, 'calc_rule'),
            receivable_amount: requireAmount(merged, 'receivable_amount', '应收管理费'),
            received_amount: optionalAmount(merged, 'received_amount', 0),
            due_date: optionalDate(merged, 'due_date', '应收日期'),
            status: optionalText(merged, 'status') as any || undefined,
            note: fullNote,
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      case 'registered_staff' as string: {
        const srcRef = optionalText(merged, 'source_ref', draft.source_ref)
        const baseNote = optionalText(merged, 'note')
        const fullNote = srcRef && !baseNote.includes(srcRef) ? [baseNote, `来源：${srcRef}`].filter(Boolean).join('；') : baseNote
        const created = createRegisteredStaff(
          db,
          {
            person_name: requireText(merged, 'person_name', '注册人员姓名'),
            id_card: optionalText(merged, 'id_card') || undefined,
            specialty: optionalText(merged, 'specialty'),
            cert_no: optionalText(merged, 'cert_no'),
            reg_unit: optionalText(merged, 'reg_unit'),
            social_security_status: optionalText(merged, 'social_security_status'),
            contract_start: optionalDate(merged, 'contract_start', '合同开始日期'),
            contract_end: optionalDate(merged, 'contract_end', '合同结束日期'),
            continuing_edu_due: optionalDate(merged, 'continuing_edu_due', '继续教育到期日'),
            remind_days: optionalPositiveInt(merged, 'remind_days', 60),
            status: (optionalText(merged, 'status') || 'active') as any,
            note: fullNote,
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      case 'company_cert' as string: {
        const created = createCompanyCert(
          db,
          {
            cert_name: requireText(merged, 'cert_name', '证照名称'),
            cert_category: optionalText(merged, 'cert_category', '资质证书'),
            cert_no: optionalText(merged, 'cert_no'),
            holder_entity: optionalText(merged, 'holder_entity'),
            issue_date: optionalDate(merged, 'issue_date', '发证日期'),
            expire_date: optionalDate(merged, 'expire_date', '到期日期'),
            remind_days: optionalPositiveInt(merged, 'remind_days', 60),
            status: (optionalText(merged, 'status') || 'active') as any,
            entity_relation: optionalText(merged, 'entity_relation') || undefined,
            source_ref: optionalText(merged, 'source_ref', draft.source_ref),
            note: optionalText(merged, 'note'),
          },
          username,
          now,
        )
        recordId = created.id
        break
      }
      default:
        throw new Error(`未知的台账类型: ${String(draft.record_type)}`)
    }

    // 别名自动学习（人工确认时附带）
    if (opts.rememberAlias && opts.rememberAlias.canonical_name && opts.rememberAlias.alias_name) {
      learnAlias(db, {
        canonical_name: opts.rememberAlias.canonical_name,
        alias_name: opts.rememberAlias.alias_name,
        entity_type: 'customer',
        created_by: username,
      })
    }

    const fileHash = optionalText(merged, 'file_hash', draft.file_hash)
    const businessFp =
      draft.record_type === 'payment' || draft.record_type === 'quote'
        ? optionalText(merged, 'business_fp', draft.business_fp) ||
          computeBusinessFp(draft.record_type, merged)
        : draft.business_fp

    const updated = db
      .prepare(
        `UPDATE pending_drafts
         SET status = 'confirmed', confirmed_record_id = ?, resolved_at = ?, fields_json = ?,
             file_hash = ?, business_fp = ?, duplicate_warning = ''
         WHERE id = ? AND status = 'pending'`,
      )
      .run(recordId, now, JSON.stringify(merged), fileHash, businessFp, draftId)
    if (updated.changes === 0) throw new Error(`草稿 #${draftId} 状态已变化，确认失败`)

    writeAuditLog(
      db,
      {
        username,
        action: 'confirm_draft',
        target_type: 'pending_draft',
        target_id: draftId,
        summary: `确认${RECORD_TYPE_LABEL[draft.record_type] ?? draft.record_type}草稿 #${draftId} 入库（记录 #${recordId}）`,
        snapshot: {
          draft_id: draftId,
          record_type: draft.record_type,
          record_id: recordId,
          override_contract_id: opts.overrideContractId ?? null,
          fields: merged,
        },
      },
      now,
    )
    return { record_id: recordId, record_type: draft.record_type }
  })

  const result = tx()
  const draft = getDraft(db, draftId)
  if (!draft) throw new Error(`草稿 #${draftId} 确认后读取失败`)
  return { ok: true, draft, record_id: result.record_id, record_type: result.record_type }
}

// ==================== 更新待确认草稿内容（多轮补充） ====================

export function updateDraftContent(
  db: Db,
  draftId: number,
  patch: { fields: Record<string, any>; summary?: string; confidence?: number },
): DraftRow | null {
  const raw = getDraftRaw(db, draftId)
  if (!raw || raw.status !== 'pending') return null
  const fields =
    patch.fields && typeof patch.fields === 'object' && !Array.isArray(patch.fields) ? patch.fields : {}
  const summary = typeof patch.summary === 'string' && patch.summary.trim() ? patch.summary.trim() : raw.summary
  const confidence =
    typeof patch.confidence === 'number' && Number.isFinite(patch.confidence) ? patch.confidence : raw.confidence
  const businessFp =
    raw.record_type === 'payment' || raw.record_type === 'quote'
      ? computeBusinessFp(raw.record_type, fields)
      : raw.business_fp
  db.prepare(
    `UPDATE pending_drafts
     SET fields_json = ?, summary = ?, confidence = ?, business_fp = ?
     WHERE id = ? AND status = 'pending'`,
  ).run(JSON.stringify(fields), summary, confidence, businessFp, draftId)
  return getDraft(db, draftId)
}

// ==================== 丢弃草稿 ====================

export function discardDraft(db: Db, draftId: number, username: string): DraftRow {
  const tx = db.transaction(() => {
    const raw = getDraftRaw(db, draftId)
    if (!raw) throw new Error(`草稿 #${draftId} 不存在`)
    if (raw.status !== 'pending') {
      throw new Error(
        raw.status === 'confirmed' ? `草稿 #${draftId} 已确认入库，不能丢弃` : `草稿 #${draftId} 已被丢弃`,
      )
    }
    const now = Date.now()
    db.prepare(`UPDATE pending_drafts SET status = 'discarded', resolved_at = ? WHERE id = ?`).run(now, draftId)
    writeAuditLog(
      db,
      {
        username,
        action: 'discard_draft',
        target_type: 'pending_draft',
        target_id: draftId,
        summary: `丢弃${RECORD_TYPE_LABEL[raw.record_type] ?? raw.record_type}草稿 #${draftId}`,
        snapshot: { draft_id: draftId, record_type: raw.record_type, fields_json: raw.fields_json },
      },
      now,
    )
  })
  tx()
  const after = getDraft(db, draftId)
  if (!after) throw new Error(`草稿 #${draftId} 丢弃后读取失败`)
  return after
}

// ==================== 10 秒撤销确认 ====================

export interface UndoConfirmOptions {
  nowMs?: number
  windowMs?: number
}

export function undoConfirm(
  db: Db,
  draftId: number,
  username: string,
  opts: UndoConfirmOptions = {},
): DraftRow {
  const windowMs =
    typeof opts.windowMs === 'number' && Number.isFinite(opts.windowMs) && opts.windowMs >= 0
      ? opts.windowMs
      : UNDO_WINDOW_MS
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()

  const tx = db.transaction(() => {
    const raw = getDraftRaw(db, draftId)
    if (!raw) throw new Error(`草稿 #${draftId} 不存在`)
    if (raw.status !== 'confirmed') throw new Error(`草稿 #${draftId} 未确认入库，无法撤销`)
    if (raw.resolved_at === null || raw.resolved_at === undefined) {
      throw new Error(`草稿 #${draftId} 缺少确认时间，无法撤销`)
    }
    if (nowMs - raw.resolved_at > windowMs) {
      throw new Error('已超过 10 秒撤销时限，无法撤销；已入账记录请通过作废/红冲或手工调整处理')
    }

    // 单条 DELETE 回滚对应正式表记录（表名来自静态白名单）
    const recordId = raw.confirmed_record_id
    if (recordId !== null) {
      const delSql = DELETE_RECORD_SQL[raw.record_type]
      if (!delSql) throw new Error(`不支持撤销的台账类型: ${String(raw.record_type)}`)
      db.prepare(delSql).run(recordId)
    }

    db.prepare(
      `UPDATE pending_drafts
       SET status = 'pending', confirmed_record_id = NULL, resolved_at = NULL
       WHERE id = ?`,
    ).run(draftId)

    writeAuditLog(
      db,
      {
        username,
        action: 'undo_confirm',
        target_type: 'pending_draft',
        target_id: draftId,
        summary: `撤销确认：${RECORD_TYPE_LABEL[raw.record_type] ?? raw.record_type}记录 #${recordId ?? ''} 已回退，草稿 #${draftId} 恢复待确认`,
        snapshot: {
          draft_id: draftId,
          record_type: raw.record_type,
          record_id: recordId,
          restored_fields: parseDraftFields(raw.fields_json),
        },
      },
      nowMs,
    )
  })
  tx()
  const after = getDraft(db, draftId)
  if (!after) throw new Error(`草稿 #${draftId} 撤销后读取失败`)
  return after
}

// ==================== 发票作废 / 红冲（绝不物理删票） ====================

export function setInvoiceStatus(
  db: Db,
  invoiceId: number,
  status: 'voided' | 'red_offset',
  username: string,
  note?: string,
): InvoiceRow {
  if (status !== 'voided' && status !== 'red_offset') {
    throw new Error('发票状态只能是 voided（作废）或 red_offset（红冲）')
  }
  const tx = db.transaction((): InvoiceRow => {
    const old = db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invoiceId) as InvoiceRow | undefined
    if (!old) throw new Error(`发票 #${invoiceId} 不存在`)
    const now = Date.now()
    const nextNote = note !== undefined ? note : old.note
    db.prepare(`UPDATE invoices SET status = ?, note = ? WHERE id = ?`).run(status, nextNote, invoiceId)
    writeAuditLog(
      db,
      {
        username,
        action: status === 'voided' ? 'void_invoice' : 'red_offset_invoice',
        target_type: 'invoice',
        target_id: invoiceId,
        summary: `${status === 'voided' ? '作废' : '红冲'}发票 ${old.invoice_no ?? '#' + invoiceId}（原金额 ${old.amount}，原状态 ${old.status}）`,
        snapshot: old,
      },
      now,
    )
    return db.prepare(`SELECT * FROM invoices WHERE id = ?`).get(invoiceId) as InvoiceRow
  })
  return tx()
}

// ==================== 到期续期 ====================

export function renewExpiration(
  db: Db,
  id: number,
  newExpireDate: string,
  username: string,
): ExpirationRow {
  const next = (newExpireDate ?? '').trim()
  if (!isValidDateString(next)) throw new Error('新的到期日期格式应为 YYYY-MM-DD')
  const tx = db.transaction((): ExpirationRow => {
    const old = db.prepare(`SELECT * FROM expirations WHERE id = ?`).get(id) as ExpirationRow | undefined
    if (!old) throw new Error(`到期记录 #${id} 不存在`)
    const now = Date.now()
    db.prepare(
      `UPDATE expirations SET expire_date = ?, status = 'active', last_reminded_date = '' WHERE id = ?`,
    ).run(next, id)
    writeAuditLog(
      db,
      {
        username,
        action: 'renew_expiration',
        target_type: 'expiration',
        target_id: id,
        summary: `到期续期：${old.target_name} 到期日 ${old.expire_date} → ${next}`,
        snapshot: old,
      },
      now,
    )
    return db.prepare(`SELECT * FROM expirations WHERE id = ?`).get(id) as ExpirationRow
  })
  return tx()
}
