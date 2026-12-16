// 统一台账草稿入口：一句话 / 上传文件 / NAS 自动扫描 -> 只写 pending_drafts
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import type { Db } from '../ledger/db.js'
import { writeAuditLog } from '../ledger/db.js'
import { createDraft } from '../ledger/drafts.js'
import { todayDateString } from '../ledger/queries.js'
import { scoreContractsForRecord } from '../ledger/matcher.js'
import { saveBlobStream, sha256Buffer } from '../perf/stream-blob.js'
import { parseBufferToMarkdown, type ParseOptions, type ParseResult } from '../ingest-fs/parser.js'
import { buildExtractionMessages } from './prompts.js'
import {
  createLlmClient,
  loadLlmConfig,
  parseJsonLoose,
  type LlmClient,
} from './llm-client.js'

// ==================== 对外类型（跨 agent 契约） ====================

export interface IngestOptions {
  llm?: LlmClient
  secretKey?: Buffer | null
  fetchImpl?: typeof fetch
  today?: string
  userName?: string
}

export interface IngestResult {
  draft: any | null
  skipped: boolean
  reason?: string
  record_type?: string
  error?: string
}

export interface ExtractTextInput {
  text: string
  source_origin: 'chat' | 'upload' | 'nas_auto'
  space_id?: number | null
  source_ref?: string
  file_hash?: string
  business_fp?: string
  created_by: string
  hints?: string[]
  fileName?: string
}

export interface IngestFileInput {
  buffer: Buffer
  filename: string
  source_origin: 'upload' | 'chat' | 'nas_auto'
  created_by: string
  space_id?: number | null
  source_ref?: string
  hints?: string[]
  mimeType?: string
  dataDir?: string
}

export interface IngestFileResult extends IngestResult {
  parsed?: ParseResult
}

export interface NasCandidateInput {
  spaceId: number
  spaceName: string
  relPath: string
  virtualPath: string
  sourceRef: string
  markdown: string
  contentHash: string
  fileHash: string
  mtimeMs: number
  fileExt: string
  ingestMode: string
  hints?: string[]
}

export interface NasLedgerCallbackResult {
  skipped?: boolean
  draftId?: number
}

// ==================== 常量与小工具 ====================

const RECORD_LABEL: Record<string, string> = {
  contract: '合同',
  invoice: '发票',
  payment: '收款',
  quote: '报价',
  expiration: '到期',
  kb_doc: '知识库文档',
}

const VALID_EXTRACT_TYPES = new Set(['contract', 'invoice', 'payment', 'quote', 'expiration'])
const DEFAULT_DATA_DIR = 'data'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function resolveDataDir(explicit?: string): string {
  const explicitTrim = typeof explicit === 'string' ? explicit.trim() : ''
  if (explicitTrim) return explicitTrim
  const envDir = typeof process.env.TEAMVAULT_DATA_DIR === 'string' ? process.env.TEAMVAULT_DATA_DIR.trim() : ''
  return envDir || DEFAULT_DATA_DIR
}

function textOf(value: unknown): string {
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

// 日期原文归一化：仅接受原文中的 YYYY-MM-DD / YYYY/M/D / YYYY.M.D，不做日期推算
function normalizeDateValue(raw: unknown): string {
  const s = textOf(raw)
  if (!s) return ''
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
  if (!m) return s
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

function normalizeAmountValue(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null
  }
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[,，\s¥￥$元]/g, '')
  if (!cleaned) return null
  const n = Number(cleaned)
  if (!Number.isFinite(n)) return null
  return Math.round(n * 100) / 100
}

function clampConfidence(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(textOf(raw))
  if (!Number.isFinite(n)) return 0
  const norm = n > 1 && n <= 100 ? n / 100 : n
  return Math.max(0, Math.min(1, Math.round(norm * 1000) / 1000))
}

function positiveIntOf(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : Number(textOf(raw))
  return Number.isInteger(n) && n > 0 ? n : null
}

// ==================== 按类型字段校验与归一化 ====================

interface NormalizedFields {
  fields: Record<string, any>
  errors: string[]
}

function normalizeExtractedFields(type: string, raw: Record<string, any>): NormalizedFields {
  const errors: string[] = []
  const f: Record<string, any> = {}

  const reqText = (key: string, label: string, aliases: string[] = []): string => {
    let v = ''
    for (const k of [key, ...aliases]) {
      const t = textOf(raw[k])
      if (t) {
        v = t
        break
      }
    }
    if (!v) errors.push(`缺少${label}（${key}）`)
    else f[key] = v
    return v
  }
  const optText = (key: string, aliases: string[] = []): string => {
    for (const k of [key, ...aliases]) {
      const t = textOf(raw[k])
      if (t) {
        f[key] = t
        return t
      }
    }
    return ''
  }
  const reqAmount = (key: string, label: string, aliases: string[] = []): void => {
    let value: unknown
    for (const k of [key, ...aliases]) {
      const candidate = raw[k]
      if (candidate !== undefined && candidate !== null && candidate !== '') {
        value = candidate
        break
      }
    }
    const n = normalizeAmountValue(value)
    if (n === null) errors.push(`${label}（${key}）缺失或不是有效数字`)
    else if (n < 0) errors.push(`${label}（${key}）不能为负数`)
    else f[key] = n
  }
  const reqDate = (key: string, label: string, aliases: string[] = []): void => {
    let value: unknown
    for (const k of [key, ...aliases]) {
      const candidate = raw[k]
      if (candidate !== undefined && candidate !== null && textOf(candidate) !== '') {
        value = candidate
        break
      }
    }
    const s = normalizeDateValue(value)
    if (!s) errors.push(`缺少${label}（${key}）`)
    else if (!isValidDateString(s)) errors.push(`${label}（${key}）应为 YYYY-MM-DD 格式的有效日期`)
    else f[key] = s
  }
  const optDate = (key: string, aliases: string[] = []): void => {
    for (const k of [key, ...aliases]) {
      const s = normalizeDateValue(raw[k])
      if (!s) continue
      if (isValidDateString(s)) {
        f[key] = s
        return
      }
      // 可选日期无法识别时直接丢弃，避免把原文噪音带入草稿
    }
  }
  const optPositiveInt = (key: string, aliases: string[] = []): void => {
    for (const k of [key, ...aliases]) {
      const n = positiveIntOf(raw[k])
      if (n !== null) {
        f[key] = n
        return
      }
    }
  }

  switch (type) {
    case 'contract': {
      optText('contract_no', ['contractNo', 'contract_number'])
      optText('signing_entity', ['signingEntity'])
      reqText('customer_name', '客户名称', ['customerName', 'customer'])
      reqText('project_name', '项目名称', ['projectName', 'project'])
      reqAmount('total_amount', '合同总额', ['totalAmount', 'amount'])
      optDate('sign_date', ['signDate'])
      optText('note')
      break
    }
    case 'invoice': {
      reqText('invoice_no', '发票号', ['invoiceNo'])
      optText('issuer_entity', ['issuerEntity'])
      reqText('buyer_name', '购买方名称', ['buyerName', 'customer_name', 'customerName', 'customer'])
      reqAmount('amount', '开票金额', ['total_amount'])
      reqDate('issue_date', '开票日期', ['issueDate'])
      optText('contract_no', ['contractNo'])
      optText('note')
      break
    }
    case 'payment': {
      optText('receiver_entity', ['receiverEntity'])
      reqText('payer_name', '付款方名称', ['payerName', 'payer', 'customer_name', 'customerName'])
      reqAmount('amount', '收款金额', ['total_amount'])
      reqDate('pay_date', '收款日期', ['payDate'])
      optText('contract_no', ['contractNo'])
      optText('note')
      break
    }
    case 'quote': {
      reqText('customer_name', '客户名称', ['customerName', 'customer'])
      reqText('project_or_product', '项目或产品', ['projectOrProduct', 'product', 'project'])
      reqAmount('amount', '报价金额', ['total_amount'])
      reqDate('quoted_date', '报价日期', ['quotedDate'])
      optText('tax_note', ['taxNote'])
      optText('owner_name', ['ownerName'])
      optText('note')
      break
    }
    case 'expiration': {
      reqText('target_name', '到期对象', ['targetName', 'name'])
      optText('category')
      reqDate('expire_date', '到期日期', ['expireDate'])
      optPositiveInt('remind_days', ['remindDays'])
      optText('owner_name', ['ownerName'])
      optText('note')
      break
    }
    default:
      errors.push(`不支持的台账类型：${type}`)
  }

  // 发票/收款允许模型给出显式 contract_id（后续还会走合同打分）
  if (type === 'invoice' || type === 'payment') {
    const cid = positiveIntOf(raw.contract_id ?? raw.contractId)
    if (cid !== null) f.contract_id = cid
  }
  // 其余未知字段一律不保留，避免模型噪音写入草稿
  return { fields: f, errors }
}

function fallbackSummary(type: string, fields: Record<string, any>): string {
  const label = RECORD_LABEL[type] ?? type
  const subject =
    textOf(fields.customer_name) ||
    textOf(fields.buyer_name) ||
    textOf(fields.payer_name) ||
    textOf(fields.target_name) ||
    ''
  const extra =
    textOf(fields.project_name) ||
    textOf(fields.project_or_product) ||
    (fields.amount !== undefined ? `金额 ${fields.amount}` : '') ||
    (fields.total_amount !== undefined ? `金额 ${fields.total_amount}` : '') ||
    textOf(fields.expire_date) ||
    ''
  const joined = [subject, extra].filter(Boolean).join(' / ')
  return joined ? `${label}：${joined}` : `识别到一条${label}记录`
}

// ==================== LLM 准备 ====================

function resolveLlm(db: Db, opts: IngestOptions | undefined): { llm: LlmClient; ready: boolean } {
  const injected = opts?.llm
  if (injected && typeof (injected as any).chat === 'function') return { llm: injected, ready: true }
  const client = createLlmClient(loadLlmConfig(db, opts?.secretKey ?? null), {
    fetchImpl: opts?.fetchImpl,
  })
  return { llm: client, ready: client.isConfigured() }
}

// ==================== 统一草稿提取（核心流程） ====================

export async function extractLedgerFromText(
  db: Db,
  input: ExtractTextInput,
  opts?: IngestOptions,
): Promise<IngestResult> {
  const createdBy = textOf(input.created_by) || textOf(opts?.userName) || 'system'
  const today = /^\d{4}-\d{2}-\d{2}$/.test(textOf(opts?.today)) ? textOf(opts?.today) : todayDateString()
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) {
    return { draft: null, skipped: true, reason: '待识别文本为空' }
  }

  const { llm, ready } = resolveLlm(db, opts)
  if (!ready) {
    return { draft: null, skipped: true, reason: 'LLM 未配置' }
  }

  let raw: string
  try {
    const messages = buildExtractionMessages({
      text,
      today,
      hints: input.hints,
      fileName: input.fileName,
    })
    raw = await llm.chat(messages, { temperature: 0, maxTokens: 2000 })
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    return { draft: null, skipped: true, reason: `模型调用失败：${msg}`, error: msg }
  }

  let parsed: any
  try {
    parsed = parseJsonLoose(raw)
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    return { draft: null, skipped: true, reason: `模型输出无法解析为 JSON：${msg}`, error: msg }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { draft: null, skipped: true, reason: '模型输出不是有效的 JSON 对象' }
  }

  const recordType = textOf(parsed.record_type).toLowerCase()
  if (recordType === 'none') {
    return {
      draft: null,
      skipped: true,
      reason: textOf(parsed.note) || '资料不足以识别为有效台账信息',
      record_type: 'none',
    }
  }
  if (!VALID_EXTRACT_TYPES.has(recordType)) {
    return {
      draft: null,
      skipped: true,
      reason: `无法识别的台账类型：${recordType || '(空)'}`,
      record_type: recordType || undefined,
    }
  }

  const rawFields =
    parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)
      ? (parsed.fields as Record<string, any>)
      : {}
  const { fields, errors } = normalizeExtractedFields(recordType, rawFields)
  if (errors.length > 0) {
    return {
      draft: null,
      skipped: true,
      reason: `字段校验失败：${errors.join('；')}`,
      record_type: recordType,
      error: errors.join('；'),
    }
  }

  const note = textOf(parsed.note)
  if (note && !fields.note) fields.note = note

  const summary = textOf(parsed.summary) || fallbackSummary(recordType, fields)
  const confidence = clampConfidence(parsed.confidence)

  // 发票/收款：合同自动匹配打分，高置信度自动预选
  let candidates: unknown[] = []
  let suggestedContractId: number | null = null
  if (recordType === 'invoice' || recordType === 'payment') {
    const matched = scoreContractsForRecord(db, {
      record_type: recordType,
      fields,
      contract_id: typeof fields.contract_id === 'number' ? fields.contract_id : undefined,
    })
    candidates = matched.candidates
    suggestedContractId = matched.suggested_contract_id
    if (matched.auto_selected && matched.suggested_contract_id !== null) {
      fields.contract_id = matched.suggested_contract_id
    }
  }

  let created
  try {
    created = createDraft(db, {
      source_origin: input.source_origin,
      space_id: input.space_id ?? null,
      source_ref: textOf(input.source_ref),
      file_hash: textOf(input.file_hash),
      business_fp: textOf(input.business_fp),
      record_type: recordType as any,
      summary,
      fields,
      candidates,
      suggested_contract_id: suggestedContractId,
      confidence,
      created_by: createdBy,
    })
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    return { draft: null, skipped: true, reason: `创建草稿失败：${msg}`, record_type: recordType, error: msg }
  }

  if (created.skipped || !created.draft) {
    return {
      draft: null,
      skipped: true,
      reason: created.reason || '已存在重复记录，已跳过',
      record_type: recordType,
    }
  }

  const draft = created.draft
  try {
    writeAuditLog(db, {
      username: createdBy,
      action: 'draft_created',
      target_type: 'pending_draft',
      target_id: draft.id,
      summary: `AI 提取生成${RECORD_LABEL[recordType] ?? recordType}草稿 #${draft.id}（来源：${input.source_origin}）：${summary}`,
      snapshot: {
        record_type: recordType,
        source_origin: input.source_origin,
        source_ref: textOf(input.source_ref),
        file_hash: textOf(input.file_hash),
        confidence,
        fields,
        suggested_contract_id: suggestedContractId,
      },
    })
  } catch {
    /* 审计失败不影响草稿返回 */
  }

  return { draft, skipped: false, record_type: recordType }
}

// 契约中提到的语义化别名（供对话路由调用）
export const ingestTextToDraft = extractLedgerFromText

// ==================== 文件缓冲区入口（上传 / 聊天回形针） ====================

export async function ingestFileBuffer(
  db: Db,
  input: IngestFileInput,
  opts?: IngestOptions & { parse?: ParseOptions },
): Promise<IngestFileResult> {
  const buffer = input.buffer
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { draft: null, skipped: true, reason: '上传文件内容为空' }
  }
  const filename = textOf(input.filename) || '未命名文件'

  // 1) 按 sha256 分桶落盘 data/blobs（同内容去重复用）
  const dataDir = resolveDataDir(input.dataDir)
  let hash: string
  try {
    const saved = await saveBlobStream(Readable.from([buffer]), dataDir)
    hash = saved.hash
  } catch (err: any) {
    // 落盘失败时仍以内容哈希继续，不阻断解析，但记录错误原因
    hash = sha256Buffer(buffer)
    try {
      writeAuditLog(db, {
        username: input.created_by || 'system',
        action: 'blob_save_failed',
        target_type: 'blob',
        target_id: hash,
        summary: `文件落盘失败（${filename}）：${String(err?.message ?? err)}`,
      })
    } catch {
      /* ignore */
    }
  }

  const sourceOrigin = input.source_origin
  const sourceRef =
    sourceOrigin === 'nas_auto'
      ? textOf(input.source_ref) || `blob:${hash}`
      : `blob:${hash}`

  // 2) 统一解析管道（含 parse_cache 复用）
  const parseOptions: ParseOptions = {
    db,
    ...(opts?.parse ?? {}),
  }
  // 扫描件/图片 OCR：接入注入的 LLM 视觉能力（未配置时保持优雅降级）
  const visionLlm = opts?.llm
  if (!parseOptions.vision && visionLlm && typeof visionLlm.vision === 'function') {
    parseOptions.vision = (input) => visionLlm.vision(input.prompt, input.imageBase64, input.mimeType)
  }
  if (!parseOptions.relPath) parseOptions.relPath = filename
  if (!parseOptions.title) parseOptions.title = filename
  if (!parseOptions.today) parseOptions.today = textOf(opts?.today) || todayDateString()

  let parsed: ParseResult
  try {
    parsed = await parseBufferToMarkdown(buffer, parseOptions)
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    return { draft: null, skipped: true, reason: `文件解析失败：${msg}`, error: msg }
  }

  if (parsed.status === 'error' || !parsed.markdown || !parsed.markdown.trim()) {
    const msg = parsed.errorMsg || '文件解析失败或内容为空'
    return {
      draft: null,
      skipped: true,
      reason: `文件解析失败：${msg}`,
      error: msg,
      parsed,
    }
  }

  // 3) 走统一文本提取流程（file_hash 使用内容哈希）
  const result = await extractLedgerFromText(
    db,
    {
      text: parsed.markdown,
      source_origin: sourceOrigin,
      space_id: input.space_id ?? null,
      source_ref: sourceRef,
      file_hash: parsed.contentHash || hash,
      created_by: input.created_by,
      hints: input.hints,
      fileName: filename,
    },
    opts,
  )
  return { ...result, parsed }
}

// ==================== NAS 自动扫描入口 ====================

export async function ingestNasCandidate(
  db: Db,
  input: NasCandidateInput,
  opts?: IngestOptions,
): Promise<IngestResult> {
  const spaceId = Number(input?.spaceId)
  const relPath = textOf(input?.relPath)
  const markdown = typeof input?.markdown === 'string' ? input.markdown.trim() : ''
  if (!markdown) {
    return { draft: null, skipped: true, reason: 'NAS 文件解析内容为空' }
  }
  const sourceRef =
    textOf(input.sourceRef) ||
    `nas:${Number.isFinite(spaceId) ? spaceId : 0}:${relPath || 'unknown'}`
  return extractLedgerFromText(
    db,
    {
      text: markdown,
      source_origin: 'nas_auto',
      space_id: Number.isFinite(spaceId) && spaceId > 0 ? spaceId : null,
      source_ref: sourceRef,
      file_hash: textOf(input.fileHash) || textOf(input.contentHash),
      created_by: textOf(opts?.userName) || 'nas_scanner',
      hints: input.hints,
      fileName: relPath ? basename(relPath) : undefined,
    },
    opts,
  )
}

// ==================== scanner.onLedgerCandidate 适配器 ====================

export function createNasLedgerCallback(
  db: Db,
  opts?: IngestOptions & { onDraft?: (r: any, input: any) => void },
): (candidate: any) => Promise<NasLedgerCallbackResult> {
  const username = textOf(opts?.userName) || 'nas_scanner'
  return async (candidate: any): Promise<NasLedgerCallbackResult> => {
    try {
      const res = await ingestNasCandidate(db, candidate as NasCandidateInput, opts)
      if (res.draft) {
        const draftId = Number(res.draft.id)
        try {
          writeAuditLog(db, {
            username,
            action: 'nas_draft_created',
            target_type: 'pending_draft',
            target_id: draftId,
            summary: `NAS 自动扫描生成草稿 #${draftId}（空间：${textOf(candidate?.spaceName)}，文件：${textOf(candidate?.relPath)}）`,
            snapshot: {
              space_id: candidate?.spaceId ?? null,
              rel_path: textOf(candidate?.relPath),
              source_ref: textOf(candidate?.sourceRef),
              record_type: res.record_type ?? null,
            },
          })
        } catch {
          /* ignore audit failure */
        }
        try {
          opts?.onDraft?.(res, candidate)
        } catch {
          /* 回调异常不影响扫描 */
        }
        return { skipped: false, draftId }
      }

      try {
        writeAuditLog(db, {
          username,
          action: 'nas_draft_skipped',
          target_type: 'pending_draft',
          target_id: '',
          summary: `NAS 自动扫描未生成草稿（文件：${textOf(candidate?.relPath)}）：${res.reason ?? '无有效台账信息'}`,
          snapshot: {
            space_id: candidate?.spaceId ?? null,
            rel_path: textOf(candidate?.relPath),
            source_ref: textOf(candidate?.sourceRef),
            record_type: res.record_type ?? null,
            reason: res.reason ?? '',
            error: res.error ?? '',
          },
        })
      } catch {
        /* ignore audit failure */
      }
      return { skipped: true }
    } catch (err: any) {
      try {
        writeAuditLog(db, {
          username,
          action: 'nas_draft_error',
          target_type: 'pending_draft',
          target_id: '',
          summary: `NAS 自动扫描处理失败（文件：${textOf(candidate?.relPath)}）：${String(err?.message ?? err)}`,
        })
      } catch {
        /* ignore */
      }
      return { skipped: true }
    }
  }
}
