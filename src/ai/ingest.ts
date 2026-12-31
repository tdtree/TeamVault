// 统一台账草稿入口：一句话 / 上传文件 / NAS 自动扫描 -> 只写 pending_drafts
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import type { Db } from '../ledger/db.js'
import { writeAuditLog } from '../ledger/db.js'
import { confirmDraft, createDraft, updateDraftContent } from '../ledger/drafts.js'
import { exportAiLedgerWorkbooks, isAiAutoCommitEnabled } from '../ledger/ai-ledger-export.js'
import { todayDateString } from '../ledger/queries.js'
import { scoreContractsForRecord } from '../ledger/matcher.js'
import { saveBlobStream, sha256Buffer } from '../perf/stream-blob.js'
import { parseBufferToMarkdown, type ParseOptions, type ParseResult } from '../ingest-fs/parser.js'
import { buildDraftUpdateMessages, buildExtractionMessages } from './prompts.js'
import {
  createLlmClient,
  loadLlmConfig,
  parseJsonLoose,
  type LlmClient,
} from './llm-client.js'
import {
  fieldLabel,
  normalizeAmountValue,
  normalizeDateValue,
  isValidDateString,
  shanghaiTodayString,
  validateDraft,
  type DraftValidationStatus,
} from './draft-validator.js'
import { mergeDraftFields, type PendingDraftState } from './pending-draft-state.js'
import { listCustomCategories, normalizeExtraFields, normalizeLineItems } from '../ledger/custom-records.js'

// ==================== 对外类型（跨 agent 契约） ====================

export interface IngestOptions {
  llm?: LlmClient
  secretKey?: Buffer | null
  fetchImpl?: typeof fetch
  today?: string
  userName?: string
  /** 当前业务部门（用于 Draft 自动兜底补全） */
  department?: string
  /** 是否允许生成字段不全的草稿（chat/upload 默认 true，nas_auto 默认 false） */
  allowIncomplete?: boolean
  /** 数据目录（用于 AI 自动直写台账时同步导出 Excel 到 data/ai-ledger/） */
  dataDir?: string
}

export interface IngestResult {
  draft: any | null
  skipped: boolean
  reason?: string
  record_type?: string
  error?: string
  status?: DraftValidationStatus
  missing_fields?: string[]
  assumptions?: string[]
  department?: string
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
  department?: string
  allowIncomplete?: boolean
  dataDir?: string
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

const VALID_EXTRACT_TYPES = new Set([
  'contract',
  'invoice',
  'payment',
  'quote',
  'expiration',
  'custom',
  'deposit',
  'subcontract',
  'project_track',
  'project_change',
  'bank_flow',
  'branch_fee',
  'registered_staff',
  'company_cert',
])
const DEFAULT_DATA_DIR = 'data'

function resolveDataDir(explicit?: string): string {
  const explicitTrim = typeof explicit === 'string' ? explicit.trim() : ''
  if (explicitTrim) return explicitTrim
  const envMain = typeof process.env.DATA_DIR === 'string' ? process.env.DATA_DIR.trim() : ''
  if (envMain) return envMain
  const envDir = typeof process.env.TEAMVAULT_DATA_DIR === 'string' ? process.env.TEAMVAULT_DATA_DIR.trim() : ''
  return envDir || DEFAULT_DATA_DIR
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function clampConfidence(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(textOf(raw))
  if (!Number.isFinite(n)) return 0
  const norm = n > 1 && n <= 100 ? n / 100 : n
  return Math.max(0, Math.min(1, Math.round(norm * 1000) / 1000))
}

function fallbackSummary(type: string, fields: Record<string, any>, missing: string[] = []): string {
  const label = type === 'custom' ? (textOf(fields.custom_category_name) || textOf(fields.category) || '自定义业务') : (RECORD_LABEL[type] ?? type)
  const subject =
    textOf(fields.customer_name) ||
    textOf(fields.buyer_name) ||
    textOf(fields.payer_name) ||
    textOf(fields.payee_name) ||
    textOf(fields.vendor_name) ||
    textOf(fields.counterparty_name) ||
    textOf(fields.branch_name) ||
    textOf(fields.person_name) ||
    textOf(fields.cert_name) ||
    textOf(fields.target_name) ||
    textOf(fields.counterparty) ||
    textOf(fields.title) ||
    textOf(fields.project_name) ||
    ''
  const extra =
    textOf(fields.project_name) ||
    textOf(fields.project_or_product) ||
    textOf(fields.change_summary) ||
    textOf(fields.period_label) ||
    textOf(fields.cert_no) ||
    (textOf(fields.counterparty) && textOf(fields.title) ? textOf(fields.title) : '') ||
    (typeof fields.amount === 'number' ? `金额 ${fields.amount}` : '') ||
    (typeof fields.total_amount === 'number' ? `金额 ${fields.total_amount}` : '') ||
    (typeof fields.paid_amount === 'number' ? `金额 ${fields.paid_amount}` : '') ||
    (typeof fields.receivable_amount === 'number' ? `应收 ${fields.receivable_amount}` : '') ||
    (typeof fields.subcontract_amount === 'number' ? `金额 ${fields.subcontract_amount}` : '') ||
    textOf(fields.expire_date) ||
    ''
  const joined = [subject, extra].filter(Boolean).join(' / ')
  const suffix = missing.length > 0 ? `（待补充：${missing.map(fieldLabel).join('、')}）` : ''
  return joined ? `${label}：${joined}${suffix}` : `识别到一条${label}记录${suffix}`
}

function resolveToday(raw?: string): string {
  const t = textOf(raw)
  return isValidDateString(t) ? t : shanghaiTodayString()
}

function offsetDateDays(baseDate: string, days: number): string {
  const [y, m, d] = baseDate.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

// 离线/兜底轻量补丁抽取（用于多轮草稿补充时没有模型或模型未给出完整字段）
function heuristicPatchFields(draftType: string, text: string, today: string, missing: string[]): Record<string, any> {
  const patch: Record<string, any> = {}
  const t = String(text ?? '').trim()
  if (!t) return patch

  // 日期关键词
  if (/今天|今日/.test(t)) {
    if (draftType === 'quote') patch.quoted_date = today
    else if (draftType === 'invoice') patch.issue_date = today
    else if (draftType === 'payment') patch.pay_date = today
    else if (draftType === 'contract') patch.sign_date = today
  } else if (/明天|明日/.test(t)) {
    const d = offsetDateDays(today, 1)
    if (draftType === 'quote') patch.quoted_date = d
    else if (draftType === 'expiration') patch.expire_date = d
  } else if (/昨天|昨日/.test(t)) {
    const d = offsetDateDays(today, -1)
    if (draftType === 'quote') patch.quoted_date = d
    else if (draftType === 'invoice') patch.issue_date = d
    else if (draftType === 'payment') patch.pay_date = d
  } else {
    const dm = /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/.exec(t)
    if (dm) {
      const norm = normalizeDateValue(dm[1])
      if (isValidDateString(norm)) {
        if (draftType === 'quote') patch.quoted_date = norm
        else if (draftType === 'invoice') patch.issue_date = norm
        else if (draftType === 'payment') patch.pay_date = norm
        else if (draftType === 'expiration') patch.expire_date = norm
        else if (draftType === 'contract') patch.sign_date = norm
      }
    }
  }

  // 金额提取（支持 3500 / 3500元 / 1.83万 / 2.5w / 一万八千三）
  const wanMatch = /(\d+(?:\.\d+)?)\s*(?:万|w|W)(?:元|圆|块)?/.exec(t)
  const yuanMatch = /(?:金额|总价|总额|总费用|报价|价格|￥|¥)?\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:元|圆|块)/.exec(t)
  const pureNumMatch = /^\s*￥?¥?\s*(\d+(?:,\d{3})*(?:\.\d+)?|[零〇一壹二贰两三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟万]+)\s*(?:元|圆|块)?\s*$/.exec(t)
  let amount: number | null = null
  if (wanMatch) {
    const n = Number(wanMatch[1])
    if (Number.isFinite(n)) amount = Math.round(n * 10000 * 100) / 100
  } else if (yuanMatch) {
    amount = normalizeAmountValue(yuanMatch[1])
  } else if (pureNumMatch && (missing.includes('amount') || missing.includes('total_amount'))) {
    amount = normalizeAmountValue(pureNumMatch[1])
  }
  if (amount !== null && amount >= 0) {
    if (draftType === 'contract') patch.total_amount = amount
    else if (draftType !== 'expiration') patch.amount = amount
  }

  // 显式字段标签
  const custM = /(?:客户|甲方|买方|购买方|付款方)(?:名|名称)?(?:改成|改为|是|为|[:：])\s*([^\s，,。；;]+)/.exec(t)
  if (custM) {
    const val = custM[1].trim()
    if (draftType === 'invoice') patch.buyer_name = val
    else if (draftType === 'payment') patch.payer_name = val
    else patch.customer_name = val
  }
  const projM = /(?:项目|产品|内容)(?:名称)?(?:改成|改为|是|为|[:：])\s*([^，,。；;]+)/.exec(t)
  if (projM) {
    const val = projM[1].trim()
    if (draftType === 'contract') patch.project_name = val
    else if (draftType === 'quote') patch.project_or_product = val
  }
  const invM = /(?:发票号|票号)(?:改成|改为|是|为|[:：])?\s*([A-Za-z0-9-]{4,})/.exec(t)
  if (invM && draftType === 'invoice') patch.invoice_no = invM[1].trim()
  const cnoM = /(?:合同号|合同编号)(?:改成|改为|是|为|[:：])?\s*([A-Za-z0-9-]{3,})/.exec(t)
  if (cnoM) patch.contract_no = cnoM[1].trim()
  const taxM = /(不含税|含税(?:\s*\d+(?:\.\d+)?%)?)/.exec(t)
  if (taxM && draftType === 'quote') patch.tax_note = taxM[1].trim()
  const noteM = /备注(?:改成|改为|加上|增加|为|是|[:：])\s*(.+)/.exec(t)
  if (noteM) patch.note = noteM[1].trim()

  // 如果仍未匹配且正好只缺 1 个文本类字段，直接把短句填入该字段
  if (Object.keys(patch).length === 0 && missing.length === 1 && t.length <= 40) {
    const only = missing[0]
    if (['customer_name', 'buyer_name', 'payer_name', 'project_name', 'project_or_product', 'invoice_no', 'target_name'].includes(only)) {
      patch[only] = t
    }
  }
  return patch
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
  const today = resolveToday(opts?.today)
  const department = textOf(input.department) || textOf(opts?.department)
  const allowIncomplete =
    typeof input.allowIncomplete === 'boolean'
      ? input.allowIncomplete
      : typeof opts?.allowIncomplete === 'boolean'
        ? opts.allowIncomplete
        : input.source_origin !== 'nas_auto'
  const rawText = typeof input.text === 'string' ? input.text.trim() : ''
  if (!rawText) {
    return { draft: null, skipped: true, reason: '待识别文本为空' }
  }
  const text =
    rawText.length > MAX_PROMPT_TEXT_CHARS
      ? `${rawText.slice(0, MAX_PROMPT_TEXT_CHARS)}\n\n…（原文过长，已截断至前 ${MAX_PROMPT_TEXT_CHARS} 字符）`
      : rawText

  const { llm, ready } = resolveLlm(db, opts)
  if (!ready) {
    return { draft: null, skipped: true, reason: 'LLM 未配置' }
  }

  let raw: string
  try {
    let existingCategories: string[] = []
    try {
      existingCategories = listCustomCategories(db).map((c) => c.name)
    } catch {
      existingCategories = []
    }
    const messages = buildExtractionMessages({
      text,
      today,
      hints: input.hints,
      fileName: input.fileName,
      existingCategories,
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
      ? ({ ...(parsed.fields as Record<string, any>) } as Record<string, any>)
      : {}
  const note = textOf(parsed.note)
  if (note && !rawFields.note) rawFields.note = note
  // 透传顶层明细项次、扩展项次与自动归类结果
  const topLineItems = normalizeLineItems(parsed.line_items ?? parsed.lineItems ?? rawFields.line_items ?? rawFields.items)
  if (topLineItems.length > 0) rawFields.line_items = topLineItems
  const topExtraFields = normalizeExtraFields(
    parsed.extra_fields ?? parsed.extraFields ?? rawFields.extra_fields ?? rawFields.custom_fields,
  )
  if (Object.keys(topExtraFields).length > 0) rawFields.extra_fields = topExtraFields
  const topCategory = textOf(parsed.custom_category_name) || textOf(parsed.category) || textOf(rawFields.category)
  if (topCategory && !rawFields.category) rawFields.category = topCategory
  if (recordType === 'custom' && topCategory && !rawFields.custom_category_name) {
    rawFields.custom_category_name = topCategory
  }
  if (recordType === 'custom' && !textOf(rawFields.title)) {
    rawFields.title = textOf(parsed.title) || textOf(parsed.summary) || text.slice(0, 30)
  }

  // Draft 宽进校验（自动兜底补全 quoted_date / department；缺项置 null 写入 missing_fields）
  const validated = validateDraft(recordType, rawFields, { department, today })
  const fields = validated.fields

  // 后台 NAS 扫描保留严格过滤，避免无关文件刷屏草稿箱
  if (!allowIncomplete && validated.missing_fields.length > 0) {
    const missingText = validated.missing_fields.map((k) => `${fieldLabel(k)}（${k}）`).join('；')
    return {
      draft: null,
      skipped: true,
      reason: `字段校验失败：缺少${missingText}`,
      record_type: recordType,
      error: `缺少${missingText}`,
      status: validated.status,
      missing_fields: validated.missing_fields,
      assumptions: validated.assumptions,
      department: validated.department,
    }
  }

  const summary =
    validated.missing_fields.length > 0
      ? fallbackSummary(recordType, fields, validated.missing_fields)
      : textOf(parsed.summary) || fallbackSummary(recordType, fields)
  const confidence = clampConfidence(parsed.confidence)

  // 发票/收款/分包/保证金：合同自动匹配打分，高置信度自动预选
  let candidates: unknown[] = []
  let suggestedContractId: number | null = null
  if (
    recordType === 'invoice' ||
    recordType === 'payment' ||
    recordType === 'subcontract' ||
    recordType === 'deposit'
  ) {
    const matchFields: Record<string, any> =
      recordType === 'deposit'
        ? {
            ...fields,
            customer_name: fields.customer_name || fields.payee_name,
            amount: fields.amount ?? fields.paid_amount,
          }
        : recordType === 'subcontract'
          ? {
              ...fields,
              amount: fields.amount ?? fields.subcontract_amount,
            }
          : fields
    const matched = scoreContractsForRecord(db, {
      record_type:
        recordType === 'payment' ? 'payment' : 'invoice',
      fields: matchFields,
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

  const draft = {
    ...created.draft,
    draft_id: String(created.draft.id),
    draft_type: recordType,
    draft_status: validated.status,
    missing_fields: validated.missing_fields,
    assumptions: validated.assumptions,
    department: validated.department,
    raw_inputs: trimRawInputs([text]),
  }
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
        draft_status: validated.status,
        missing_fields: validated.missing_fields,
        assumptions: validated.assumptions,
        suggested_contract_id: suggestedContractId,
      },
    })
  } catch {
    /* 审计失败不影响草稿返回 */
  }

  // 若开启 AI 自动直写正式台账：字段齐全且无重复警告时直接确认入账并导出 Excel 到专用目录 data/ai-ledger/
  if (isAiAutoCommitEnabled(db)) {
    const dupWarn = String(draft.duplicate_warning ?? '').trim()
    if (validated.missing_fields.length === 0 && !dupWarn) {
      try {
        const committed = confirmDraft(db, Number(draft.id), { username: 'ai_auto' })
        const exportDir = resolveDataDir(input.dataDir || opts?.dataDir)
        let exportOk = false
        try {
          exportAiLedgerWorkbooks(db, exportDir)
          exportOk = true
        } catch (expErr: any) {
          try {
            writeAuditLog(db, {
              username: 'ai_auto',
              action: 'ai_auto_export_failed',
              target_type: 'ai_ledger',
              target_id: draft.id,
              summary: `AI 自动入账已写入正式台账，但导出 Excel 失败：${String(expErr?.message ?? expErr)}`,
            })
          } catch {
            /* ignore */
          }
        }
        try {
          writeAuditLog(db, {
            username: 'ai_auto',
            action: 'ai_auto_commit',
            target_type: 'pending_draft',
            target_id: draft.id,
            summary: `AI 自动直写正式台账：${RECORD_LABEL[recordType] ?? recordType} #${committed.record_id}（来源：${input.source_origin}）`,
            snapshot: {
              record_type: recordType,
              source_origin: input.source_origin,
              committed_record_id: committed.record_id,
              export_ok: exportOk,
            },
          })
        } catch {
          /* ignore */
        }
        ;(draft as any).status = 'confirmed'
        ;(draft as any).confirmed_record_id = committed.record_id
        ;(draft as any).auto_committed = true
        ;(draft as any).committed_record_type = committed.record_type
        ;(draft as any).committed_record_id = committed.record_id
        ;(draft as any).export_ok = exportOk
      } catch (autoErr: any) {
        ;(draft as any).auto_committed = false
        ;(draft as any).auto_commit_skipped_reason = String(autoErr?.message ?? autoErr)
      }
    } else {
      ;(draft as any).auto_committed = false
      ;(draft as any).auto_commit_skipped_reason = dupWarn
        ? `存在疑似重复警告（${dupWarn}），已转入待确认`
        : '存在缺失必填项，已转入待确认'
    }
  }

  return {
    draft,
    skipped: false,
    record_type: recordType,
    status: validated.status,
    missing_fields: validated.missing_fields,
    assumptions: validated.assumptions,
    department: validated.department,
  }
}

// ==================== 多轮草稿补充合并（Pending Draft 续填） ====================

export interface ApplyDraftUpdateInput {
  pending: PendingDraftState
  newMessage: string
  department?: string
}

export interface ApplyDraftUpdateResult {
  draft: any | null
  fields: Record<string, any>
  status: DraftValidationStatus
  missing_fields: string[]
  assumptions: string[]
  department: string
  summary: string
  raw_inputs: string[]
  updated_keys: string[]
}

const MAX_RAW_INPUTS = 8
const MAX_RAW_INPUT_CHARS = 2000

function trimRawInputs(inputs: string[]): string[] {
  const tail = inputs.slice(-MAX_RAW_INPUTS)
  return tail.map((s) => {
    const str = String(s ?? '')
    return str.length > MAX_RAW_INPUT_CHARS ? str.slice(0, MAX_RAW_INPUT_CHARS) : str
  })
}

export async function applyDraftSupplement(
  db: Db,
  input: ApplyDraftUpdateInput,
  opts?: IngestOptions,
): Promise<ApplyDraftUpdateResult> {
  const { pending, newMessage } = input
  const today = resolveToday(opts?.today)
  const department = textOf(input.department) || textOf(opts?.department) || pending.department
  const rawInputs = trimRawInputs([...pending.raw_inputs, newMessage])
  const { llm, ready } = resolveLlm(db, opts)

  let patch: Record<string, any> = {}
  if (ready) {
    try {
      const messages = buildDraftUpdateMessages({
        draftType: pending.draft_type,
        currentFields: pending.fields,
        missingFields: pending.missing_fields,
        rawInputs,
        newMessage,
        today,
        department,
      })
      const raw = await llm.chat(messages, { temperature: 0, maxTokens: 1200 })
      const parsed: any = parseJsonLoose(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const candidate =
          parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)
            ? { ...parsed.fields }
            : { ...parsed }
        if (Array.isArray(parsed.line_items) && parsed.line_items.length > 0) {
          candidate.line_items = parsed.line_items
        }
        if (parsed.extra_fields && typeof parsed.extra_fields === 'object' && !Array.isArray(parsed.extra_fields)) {
          candidate.extra_fields = {
            ...(pending.fields.extra_fields ?? {}),
            ...parsed.extra_fields,
          }
        }
        if (candidate && typeof candidate === 'object') patch = candidate
      }
    } catch {
      /* 降级到本地轻量字段识别 */
    }
  }
  if (Object.keys(patch).length === 0) {
    patch = heuristicPatchFields(pending.draft_type, newMessage, today, pending.missing_fields)
  }

  // 如果用户本次显式填了日期，合并时优先覆盖默认日期
  const merged = mergeDraftFields(pending.fields, patch)
  const validated = validateDraft(pending.draft_type, merged, {
    department,
    today,
    assumptions: pending.assumptions,
  })
  const updatedKeys = Object.keys(patch).filter((k) => patch[k] !== null && patch[k] !== undefined && textOf(patch[k]) !== '')
  const summary = fallbackSummary(pending.draft_type, validated.fields, validated.missing_fields)

  let dbDraft: any = null
  if (pending.db_draft_id) {
    const synced = updateDraftContent(db, pending.db_draft_id, {
      fields: validated.fields,
      summary,
    })
    if (synced) {
      dbDraft = {
        ...synced,
        draft_id: pending.draft_id,
        draft_type: pending.draft_type,
        draft_status: validated.status,
        missing_fields: validated.missing_fields,
        assumptions: validated.assumptions,
        department: validated.department,
        raw_inputs: rawInputs,
      }
    }
  }

  if (!dbDraft) {
    dbDraft = {
      id: pending.db_draft_id ?? pending.draft_id,
      draft_id: pending.draft_id,
      record_type: pending.draft_type,
      draft_type: pending.draft_type,
      source_origin: 'chat',
      summary,
      fields: validated.fields,
      status: 'pending',
      draft_status: validated.status,
      missing_fields: validated.missing_fields,
      assumptions: validated.assumptions,
      department: validated.department,
      raw_inputs: rawInputs,
    }
  }

  return {
    draft: dbDraft,
    fields: validated.fields,
    status: validated.status,
    missing_fields: validated.missing_fields,
    assumptions: validated.assumptions,
    department: validated.department,
    summary,
    raw_inputs: rawInputs,
    updated_keys: updatedKeys,
  }
}

// 契约中提到的语义化别名（供对话路由调用）
export const ingestTextToDraft = extractLedgerFromText

// ==================== 文件缓冲区入口（上传 / 聊天回形针） ====================

export const MAX_INGEST_FILE_BYTES = 20 * 1024 * 1024
export const MAX_INGEST_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_PROMPT_TEXT_CHARS = 80_000
const INGEST_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif'])

function extOfIngestFilename(name: string): string {
  const base = String(name ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const idx = base.lastIndexOf('.')
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : ''
}

export async function ingestFileBuffer(
  db: Db,
  input: IngestFileInput,
  opts?: IngestOptions & { parse?: ParseOptions },
): Promise<IngestFileResult> {
  let buffer: Buffer | null = input.buffer
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { draft: null, skipped: true, reason: '上传文件内容为空' }
  }
  const filename = textOf(input.filename) || '未命名文件'
  const ext = extOfIngestFilename(opts?.parse?.fileExt ? `a.${opts.parse.fileExt}` : filename)
  if (INGEST_IMAGE_EXTS.has(ext) && buffer.length > MAX_INGEST_IMAGE_BYTES) {
    return { draft: null, skipped: true, reason: '图片超过大小上限（8MB），已跳过自动识别' }
  }
  if (buffer.length > MAX_INGEST_FILE_BYTES) {
    return { draft: null, skipped: true, reason: '文件超过大小上限（20MB），已跳过自动识别' }
  }

  // 1) 按 sha256 分桶落盘 data/blobs（同内容去重复用）
  const dataDir = resolveDataDir(input.dataDir)
  let hash: string
  try {
    const saved = await saveBlobStream(Readable.from([buffer]), dataDir, {
      maxBytes: MAX_INGEST_FILE_BYTES,
    })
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
    maxFileBytes: Math.min(opts?.parse?.maxFileBytes ?? MAX_INGEST_FILE_BYTES, MAX_INGEST_FILE_BYTES),
    maxImageBytes: Math.min(opts?.parse?.maxImageBytes ?? MAX_INGEST_IMAGE_BYTES, MAX_INGEST_IMAGE_BYTES),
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
  } finally {
    // 尽早释放原始 Buffer 引用，避免与 markdown/prompt/JSON 序列化同时驻留堆内
    buffer = null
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

  // 3) 走统一文本提取流程（file_hash 使用内容哈希，prompt 文本截断 ≤ 80,000 字符）
  const extractText =
    parsed.markdown.length > MAX_PROMPT_TEXT_CHARS
      ? `${parsed.markdown.slice(0, MAX_PROMPT_TEXT_CHARS)}\n\n…（原文过长，已截断至前 ${MAX_PROMPT_TEXT_CHARS} 字符）`
      : parsed.markdown
  const result = await extractLedgerFromText(
    db,
    {
      text: extractText,
      source_origin: sourceOrigin,
      space_id: input.space_id ?? null,
      source_ref: sourceRef,
      file_hash: parsed.contentHash || hash,
      created_by: input.created_by,
      hints: input.hints,
      fileName: filename,
      dataDir,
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
  const rawSourceRef = textOf(input.sourceRef)
  const hasValidSpaceId = Number.isFinite(spaceId) && spaceId > 0
  const sourceRef = rawSourceRef
    ? /^(nas:|blob:|output:)/.test(rawSourceRef) || !hasValidSpaceId
      ? rawSourceRef
      : `nas:${spaceId}:${rawSourceRef}`
    : `nas:${Number.isFinite(spaceId) ? spaceId : 0}:${relPath || 'unknown'}`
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
      dataDir: opts?.dataDir,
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
