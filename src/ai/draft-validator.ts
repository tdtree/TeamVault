// 草稿宽进 / 入库严出校验拆层 + Asia/Shanghai 日期兜底补全

export type DraftValidationStatus = 'draft_ready' | 'draft_needs_info'

export interface DraftValidationResult {
  record_type: string
  status: DraftValidationStatus
  fields: Record<string, any>
  missing_fields: string[]
  assumptions: string[]
  department: string
  warnings: string[]
}

export interface CommitValidationResult {
  ok: boolean
  record_type: string
  fields: Record<string, any>
  missing_fields: string[]
  errors: string[]
}

export interface DraftValidateOptions {
  department?: string
  today?: string
  assumptions?: string[]
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const DEFAULT_QUOTE_DATE_ASSUMPTION = '报价日期未注明，已默认今日'

export const FIELD_LABELS: Record<string, string> = {
  contract_no: '合同编号',
  customer_name: '客户名称',
  project_name: '项目名称',
  signing_entity: '签约主体',
  total_amount: '合同总额',
  sign_date: '签约日期',
  invoice_no: '发票号',
  issuer_entity: '开票主体',
  buyer_name: '购买方名称',
  amount: '金额',
  issue_date: '开票日期',
  payer_name: '付款方名称',
  pay_date: '收款日期',
  receiver_entity: '收款主体',
  project_or_product: '项目或产品',
  quoted_date: '报价日期',
  tax_note: '税率备注',
  owner_name: '负责人',
  target_name: '到期对象',
  category: '类别',
  expire_date: '到期日期',
  remind_days: '提醒天数',
  title: '文档标题',
  content_md: '文档内容',
  department: '所属部门',
  note: '备注',
}

export function fieldLabel(key: string): string {
  return FIELD_LABELS[key] ?? key
}

// 按 Asia/Shanghai 时区返回 YYYY-MM-DD（不依赖宿主机 TZ）
export function shanghaiTodayString(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now)
    const y = parts.find((p) => p.type === 'year')?.value
    const m = parts.find((p) => p.type === 'month')?.value
    const d = parts.find((p) => p.type === 'day')?.value
    if (y && m && d) return `${y}-${m}-${d}`
  } catch {
    /* 兜底 UTC+8 */
  }
  const shifted = new Date(now.getTime() + 8 * 3600_000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

export function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function normalizeDateValue(raw: unknown): string {
  const s = textOf(raw)
  if (!s) return ''
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
  if (!m) return s
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

export function normalizeAmountValue(raw: unknown): number | null {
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

function positiveIntOf(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : Number(textOf(raw))
  return Number.isInteger(n) && n > 0 ? n : null
}

function resolveToday(explicit?: string): string {
  const t = textOf(explicit)
  return isValidDateString(t) ? t : shanghaiTodayString()
}

function pickValue(raw: Record<string, any>, keys: string[]): unknown {
  for (const k of keys) {
    const v = raw[k]
    if (v !== undefined && v !== null && textOf(v) !== '') return v
  }
  return undefined
}

interface FieldSpec {
  key: string
  label: string
  kind: 'text' | 'amount' | 'date' | 'pos_int'
  required: boolean
  aliases?: string[]
}

const SCHEMA_BY_TYPE: Record<string, FieldSpec[]> = {
  contract: [
    { key: 'contract_no', label: '合同编号', kind: 'text', required: false, aliases: ['contractNo', 'contract_number'] },
    { key: 'signing_entity', label: '签约主体', kind: 'text', required: false, aliases: ['signingEntity'] },
    { key: 'customer_name', label: '客户名称', kind: 'text', required: true, aliases: ['customerName', 'customer'] },
    { key: 'project_name', label: '项目名称', kind: 'text', required: true, aliases: ['projectName', 'project'] },
    { key: 'total_amount', label: '合同总额', kind: 'amount', required: true, aliases: ['totalAmount', 'amount'] },
    { key: 'sign_date', label: '签约日期', kind: 'date', required: false, aliases: ['signDate'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  invoice: [
    { key: 'invoice_no', label: '发票号', kind: 'text', required: true, aliases: ['invoiceNo'] },
    { key: 'issuer_entity', label: '开票主体', kind: 'text', required: false, aliases: ['issuerEntity'] },
    { key: 'buyer_name', label: '购买方名称', kind: 'text', required: true, aliases: ['buyerName', 'customer_name', 'customerName', 'customer'] },
    { key: 'amount', label: '开票金额', kind: 'amount', required: true, aliases: ['total_amount'] },
    { key: 'issue_date', label: '开票日期', kind: 'date', required: true, aliases: ['issueDate'] },
    { key: 'contract_no', label: '合同编号', kind: 'text', required: false, aliases: ['contractNo'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  payment: [
    { key: 'receiver_entity', label: '收款主体', kind: 'text', required: false, aliases: ['receiverEntity'] },
    { key: 'payer_name', label: '付款方名称', kind: 'text', required: true, aliases: ['payerName', 'payer', 'customer_name', 'customerName'] },
    { key: 'amount', label: '收款金额', kind: 'amount', required: true, aliases: ['total_amount'] },
    { key: 'pay_date', label: '收款日期', kind: 'date', required: true, aliases: ['payDate'] },
    { key: 'contract_no', label: '合同编号', kind: 'text', required: false, aliases: ['contractNo'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  quote: [
    { key: 'customer_name', label: '客户名称', kind: 'text', required: true, aliases: ['customerName', 'customer'] },
    { key: 'project_or_product', label: '项目或产品', kind: 'text', required: true, aliases: ['projectOrProduct', 'product', 'project'] },
    { key: 'amount', label: '报价金额', kind: 'amount', required: true, aliases: ['total_amount'] },
    { key: 'quoted_date', label: '报价日期', kind: 'date', required: true, aliases: ['quotedDate', 'business_date', 'date'] },
    { key: 'tax_note', label: '税率备注', kind: 'text', required: false, aliases: ['taxNote'] },
    { key: 'owner_name', label: '负责人', kind: 'text', required: false, aliases: ['ownerName'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  expiration: [
    { key: 'target_name', label: '到期对象', kind: 'text', required: true, aliases: ['targetName', 'name'] },
    { key: 'category', label: '类别', kind: 'text', required: false },
    { key: 'expire_date', label: '到期日期', kind: 'date', required: true, aliases: ['expireDate'] },
    { key: 'remind_days', label: '提醒天数', kind: 'pos_int', required: false, aliases: ['remindDays'] },
    { key: 'owner_name', label: '负责人', kind: 'text', required: false, aliases: ['ownerName'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  kb_doc: [
    { key: 'title', label: '文档标题', kind: 'text', required: true },
    { key: 'content_md', label: '文档内容', kind: 'text', required: true },
    { key: 'category', label: '分类', kind: 'text', required: false },
  ],
}

export function getRequiredFieldKeys(type: string): string[] {
  const specs = SCHEMA_BY_TYPE[type] ?? []
  return specs.filter((s) => s.required).map((s) => s.key)
}

export function autoFillDraftDefaults(
  type: string,
  rawFields: Record<string, any>,
  opts: DraftValidateOptions = {},
): { fields: Record<string, any>; assumptions: string[]; department: string } {
  const fields: Record<string, any> = { ...(rawFields ?? {}) }
  const assumptions = new Set<string>(Array.isArray(opts.assumptions) ? opts.assumptions.filter(Boolean) : [])
  const today = resolveToday(opts.today)

  // quoted_date 自动兜底补全（按 Asia/Shanghai 当日）
  if (type === 'quote') {
    const rawDate = pickValue(fields, ['quoted_date', 'quotedDate', 'business_date', 'date'])
    const norm = normalizeDateValue(rawDate)
    if (!norm || !isValidDateString(norm)) {
      fields.quoted_date = today
      assumptions.add(DEFAULT_QUOTE_DATE_ASSUMPTION)
    } else {
      fields.quoted_date = norm
      // 如果本次已明确有日期，则移除默认日期假设
      assumptions.delete(DEFAULT_QUOTE_DATE_ASSUMPTION)
    }
  }

  // department 自动兜底补全（取当前请求传入的 department）
  const existingDept = textOf(fields.department)
  const fallbackDept = textOf(opts.department)
  const department = existingDept || fallbackDept
  if (department) fields.department = department

  return { fields, assumptions: [...assumptions], department }
}

/**
 * Draft 阶段宽进校验：
 * 1. 先执行自动兜底补全（quoted_date 默认今日 + assumptions，department 默认当前部门）
 * 2. 缺失必填字段不打回、不抛错，显式置为 null 并写入 missing_fields
 * 3. 返回 draft_ready / draft_needs_info 状态
 */
export function validateDraft(
  type: string,
  rawFields: Record<string, any>,
  opts: DraftValidateOptions = {},
): DraftValidationResult {
  const specs = SCHEMA_BY_TYPE[type]
  const filled = autoFillDraftDefaults(type, rawFields, opts)
  const src = filled.fields
  const fields: Record<string, any> = {}
  const missing: string[] = []
  const warnings: string[] = []

  if (!specs) {
    return {
      record_type: type,
      status: 'draft_needs_info',
      fields: src,
      missing_fields: [],
      assumptions: filled.assumptions,
      department: filled.department,
      warnings: [`不支持的台账类型：${type}`],
    }
  }

  for (const spec of specs) {
    const raw = pickValue(src, [spec.key, ...(spec.aliases ?? [])])
    if (spec.kind === 'text') {
      const v = textOf(raw)
      if (v) fields[spec.key] = v
      else if (spec.required) {
        fields[spec.key] = null
        missing.push(spec.key)
      }
    } else if (spec.kind === 'amount') {
      const n = normalizeAmountValue(raw)
      if (n !== null && n >= 0) {
        fields[spec.key] = n
      } else {
        if (n !== null && n < 0) warnings.push(`${spec.label}不能为负数，已置空待补`)
        else if (raw !== undefined && textOf(raw) !== '') warnings.push(`${spec.label}「${textOf(raw)}」不是有效数字，已置空待补`)
        if (spec.required) {
          fields[spec.key] = null
          missing.push(spec.key)
        }
      }
    } else if (spec.kind === 'date') {
      const s = normalizeDateValue(raw)
      if (s && isValidDateString(s)) {
        fields[spec.key] = s
      } else {
        if (s) warnings.push(`${spec.label}「${s}」格式无效，应为 YYYY-MM-DD`)
        if (spec.required) {
          fields[spec.key] = null
          missing.push(spec.key)
        }
      }
    } else if (spec.kind === 'pos_int') {
      const n = positiveIntOf(raw)
      if (n !== null) fields[spec.key] = n
    }
  }

  // 发票/收款允许保留 contract_id
  if (type === 'invoice' || type === 'payment') {
    const cid = positiveIntOf(src.contract_id ?? src.contractId)
    if (cid !== null) fields.contract_id = cid
  }
  // 保留部门元数据（若存在）
  if (filled.department) fields.department = filled.department
  // 允许合同保留合法状态
  if (type === 'contract') {
    const st = textOf(src.status)
    if (['active', 'completed', 'terminated'].includes(st)) fields.status = st
  }

  return {
    record_type: type,
    status: missing.length === 0 ? 'draft_ready' : 'draft_needs_info',
    fields,
    missing_fields: missing,
    assumptions: filled.assumptions,
    department: filled.department,
    warnings,
  }
}

/**
 * Commit 阶段严出校验（确认入库底线）：
 * 校验所有必填项完整、数值合法且非负、日期符合 YYYY-MM-DD。
 */
export function validateCommit(
  type: string,
  rawFields: Record<string, any>,
): CommitValidationResult {
  const specs = SCHEMA_BY_TYPE[type]
  const src = rawFields && typeof rawFields === 'object' && !Array.isArray(rawFields) ? rawFields : {}
  const fields: Record<string, any> = { ...src }
  const missing: string[] = []
  const errors: string[] = []

  if (!specs) {
    return {
      ok: false,
      record_type: type,
      fields,
      missing_fields: [],
      errors: [`未知的台账类型：${String(type)}`],
    }
  }

  for (const spec of specs) {
    const raw = src[spec.key]
    if (spec.kind === 'text') {
      const v = textOf(raw)
      if (spec.required && !v) {
        missing.push(spec.key)
        errors.push(`${spec.label}（${spec.key}）不能为空`)
      } else if (v) {
        fields[spec.key] = v
      }
    } else if (spec.kind === 'amount') {
      if (raw === undefined || raw === null || textOf(raw) === '') {
        if (spec.required) {
          missing.push(spec.key)
          errors.push(`${spec.label}必须为有效数字`)
        }
        continue
      }
      const n = normalizeAmountValue(raw)
      if (n === null) {
        missing.push(spec.key)
        errors.push(`${spec.label}必须为有效数字`)
      } else if (n < 0) {
        errors.push(`${spec.label}不能为负数`)
      } else {
        fields[spec.key] = n
      }
    } else if (spec.kind === 'date') {
      const v = textOf(raw)
      if (!v) {
        if (spec.required) {
          missing.push(spec.key)
          errors.push(`${spec.label}（${spec.key}）不能为空`)
        }
      } else if (!isValidDateString(v)) {
        errors.push(`${spec.label}格式应为 YYYY-MM-DD`)
      } else {
        fields[spec.key] = v
      }
    } else if (spec.kind === 'pos_int') {
      if (raw === undefined || raw === null || textOf(raw) === '') continue
      const n = typeof raw === 'number' ? raw : Number(textOf(raw))
      if (Number.isFinite(n)) fields[spec.key] = Math.max(0, Math.floor(n))
    }
  }

  return {
    ok: errors.length === 0,
    record_type: type,
    fields,
    missing_fields: missing,
    errors,
  }
}
