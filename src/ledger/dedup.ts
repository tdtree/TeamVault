import { createHash } from 'node:crypto'
import type { Db } from './db.js'
import type { RecordType } from './types.js'

// ==================== 归一化工具 ====================

// 全角字符转半角（含全角空格 U+3000）
export function toHalfWidth(input: string): string {
  let out = ''
  for (const ch of String(input ?? '')) {
    const code = ch.codePointAt(0) as number
    if (code === 0x3000) out += ' '
    else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0)
    else out += ch
  }
  return out
}

// 常见空白与中英文标点、括号全部剔除
const PUNCT_RE = /[\s()[\]{}<>（）【】《》「」『』〈〉,，.。、;；:：!！?？"'“”‘’`~·\-—–_/\\|@#$%^&*+=]/g

// 名称归一化：全角转半角 → 去空白与标点括号 → 英文小写
export function normalizeName(s: string): string {
  if (s === null || s === undefined) return ''
  return toHalfWidth(String(s)).trim().replace(PUNCT_RE, '').toLowerCase()
}

// 合同号归一化：忽略空白与大小写（保留标点差异由 normalizeName 处理）
export function normalizeContractNo(s: string | null | undefined): string {
  return normalizeName(s ?? '')
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function pickText(fields: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const t = textOf(fields[k])
    if (t) return t
  }
  return ''
}

// 金额统一为两位小数字符串；空值/非法值稳定落到 0.00
function amountFixed(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return value.toFixed(2)
  const cleaned = toHalfWidth(textOf(value)).replace(/[,，\s¥￥$]/g, '')
  if (!cleaned) return '0.00'
  const n = Number(cleaned)
  return Number.isFinite(n) ? n.toFixed(2) : '0.00'
}

// 日期轻量归一化：2024/1/2 → 2024-01-02；非日期原样 trim
function normalizeDate(value: unknown): string {
  const raw = toHalfWidth(textOf(value)).trim()
  if (!raw) return ''
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  return raw
}

function stableValue(value: unknown): unknown {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? value.toFixed(2) : '0'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return normalizeName(value)
  if (Array.isArray(value)) return value.map(stableValue)
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src).sort()) out[k] = stableValue(src[k])
    return out
  }
  return String(value)
}

// ==================== 业务指纹 ====================

// payment: norm(payer_name)|amount|pay_date；quote: norm(customer_name)|amount|quoted_date；
// 其他类型：关键字段排序稳定序列化后取 sha256 hex（空字段同样稳定）
export function computeBusinessFp(recordType: string, fields: Record<string, any> | null | undefined): string {
  const f = (fields ?? {}) as Record<string, any>
  const type = String(recordType ?? '').trim().toLowerCase()
  if (type === 'payment') {
    const payer = pickText(f, ['payer_name', 'payerName', 'payer'])
    return `${normalizeName(payer)}|${amountFixed(f.amount)}|${normalizeDate(pickText(f, ['pay_date', 'payDate', 'date']))}`
  }
  if (type === 'quote') {
    const customer = pickText(f, ['customer_name', 'customerName', 'customer'])
    return `${normalizeName(customer)}|${amountFixed(f.amount)}|${normalizeDate(pickText(f, ['quoted_date', 'quotedDate', 'date']))}`
  }
  const normalized: Record<string, unknown> = {}
  for (const k of Object.keys(f).sort()) normalized[k] = stableValue(f[k])
  const payload = JSON.stringify({ type, fields: normalized })
  return createHash('sha256').update(payload).digest('hex')
}

// ==================== 三层防重检测 ====================

export interface DupCheckInput {
  source_origin: 'chat' | 'upload' | 'nas_auto'
  record_type: RecordType
  file_hash?: string
  business_fp?: string
  fields?: Record<string, any>
}

export interface DupResult {
  action: 'ok' | 'warn' | 'skip' | 'block'
  message?: string
  existingId?: number
  duplicate_warning?: string
}

// 静态 SQL：按 record_type 命中同类型正式表的 file_hash
const FILE_HASH_FORMAL_SQL: Record<string, string> = {
  contract: `SELECT id FROM contracts WHERE file_hash = ? AND file_hash != '' ORDER BY id ASC LIMIT 1`,
  invoice: `SELECT id FROM invoices WHERE file_hash = ? AND file_hash != '' ORDER BY id ASC LIMIT 1`,
  payment: `SELECT id FROM payments WHERE file_hash = ? AND file_hash != '' ORDER BY id ASC LIMIT 1`,
}

const PENDING_FILE_HASH_SQL = `SELECT id FROM pending_drafts WHERE status = 'pending' AND file_hash = ? AND file_hash != '' ORDER BY id ASC LIMIT 1`

const INVOICE_NO_FORMAL_SQL = `SELECT id FROM invoices WHERE TRIM(IFNULL(invoice_no, '')) = ? COLLATE NOCASE ORDER BY id ASC LIMIT 1`
const CONTRACT_NO_FORMAL_SQL = `SELECT id FROM contracts WHERE TRIM(IFNULL(contract_no, '')) = ? COLLATE NOCASE ORDER BY id ASC LIMIT 1`
const PAYMENT_FP_SQL = `SELECT id FROM payments WHERE business_fp = ? AND business_fp != '' ORDER BY id ASC LIMIT 1`
const QUOTE_FP_SQL = `SELECT id FROM quotes WHERE business_fp = ? AND business_fp != '' ORDER BY id ASC LIMIT 1`

export function detectDuplicate(db: Db, input: DupCheckInput): DupResult {
  const recordType = input.record_type
  const fields = (input.fields ?? {}) as Record<string, any>
  const warnings: string[] = []
  let warnExistingId: number | undefined

  // ---------- 第一层：文件哈希 ----------
  const fileHash = textOf(input.file_hash)
  if (fileHash) {
    let formalHitId: number | undefined
    const formalSql = FILE_HASH_FORMAL_SQL[recordType]
    if (formalSql) {
      const hit = db.prepare(formalSql).get(fileHash) as { id: number } | undefined
      if (hit) formalHitId = hit.id
    }
    let draftHitId: number | undefined
    if (formalHitId === undefined) {
      const hit = db.prepare(PENDING_FILE_HASH_SQL).get(fileHash) as { id: number } | undefined
      if (hit) draftHitId = hit.id
    }
    if (formalHitId !== undefined || draftHitId !== undefined) {
      const existingId = (formalHitId ?? draftHitId) as number
      const text =
        formalHitId !== undefined
          ? `该文件此前已处理过（记录 #${formalHitId}）`
          : `该文件此前已处理过（草稿 #${draftHitId}）`
      // NAS 自动扫描：静默跳过，不重复建草稿（最高优先级）
      if (input.source_origin === 'nas_auto') {
        return { action: 'skip', message: text, existingId, duplicate_warning: text }
      }
      // 人工来源：保留草稿但标红提醒
      warnings.push(text)
      warnExistingId = existingId
    }
  }

  // ---------- 第二层：唯一票号（强警告，禁止覆盖入库） ----------
  if (recordType === 'invoice') {
    const invoiceNo = pickText(fields, ['invoice_no', 'invoiceNo'])
    if (invoiceNo) {
      const hit = db.prepare(INVOICE_NO_FORMAL_SQL).get(invoiceNo) as { id: number } | undefined
      if (hit) {
        const msg = `发票号 ${invoiceNo} 已存在（记录 #${hit.id}），请改号或放弃`
        return { action: 'block', message: msg, duplicate_warning: msg, existingId: hit.id }
      }
      // 同类型 pending 草稿已有同号也提示
      const pending = findPendingDraftWithNumber(db, 'invoice', ['invoice_no', 'invoiceNo'], invoiceNo)
      if (pending) {
        const msg = `发票号 ${invoiceNo} 已在待确认草稿 #${pending} 中，请勿重复录入`
        warnings.push(msg)
        if (warnExistingId === undefined) warnExistingId = pending
      }
    }
  } else if (recordType === 'contract') {
    const contractNo = pickText(fields, ['contract_no', 'contractNo'])
    if (contractNo) {
      const hit = db.prepare(CONTRACT_NO_FORMAL_SQL).get(contractNo) as { id: number } | undefined
      if (hit) {
        const msg = `合同号 ${contractNo} 已存在（记录 #${hit.id}），请改号或放弃`
        return { action: 'block', message: msg, duplicate_warning: msg, existingId: hit.id }
      }
      const pending = findPendingDraftWithNumber(db, 'contract', ['contract_no', 'contractNo'], contractNo)
      if (pending) {
        const msg = `合同号 ${contractNo} 已在待确认草稿 #${pending} 中，请勿重复录入`
        warnings.push(msg)
        if (warnExistingId === undefined) warnExistingId = pending
      }
    }
  }

  // ---------- 第三层：业务指纹（payment / quote） ----------
  if (recordType === 'payment' || recordType === 'quote') {
    const fp = textOf(input.business_fp) || computeBusinessFp(recordType, fields)
    if (fp) {
      const sql = recordType === 'payment' ? PAYMENT_FP_SQL : QUOTE_FP_SQL
      const hit = db.prepare(sql).get(fp) as { id: number } | undefined
      if (hit) {
        const msg = `疑似同日同金额重复记录（记录 #${hit.id}）`
        warnings.push(msg)
        if (warnExistingId === undefined) warnExistingId = hit.id
      }
    }
  }

  if (warnings.length > 0) {
    const msg = warnings.join('；')
    return { action: 'warn', message: msg, duplicate_warning: msg, existingId: warnExistingId }
  }
  return { action: 'ok' }
}

// 查同类型 pending 草稿中是否已有相同票号（JSON 解析在 JS 层完成，避免依赖 JSON1 扩展）
function findPendingDraftWithNumber(
  db: Db,
  recordType: RecordType,
  keys: string[],
  targetNo: string,
): number | undefined {
  const target = normalizeContractNo(targetNo)
  if (!target) return undefined
  const rows = db
    .prepare(
      `SELECT id, fields_json FROM pending_drafts
       WHERE status = 'pending' AND record_type = ?
       ORDER BY id DESC LIMIT 500`,
    )
    .all(recordType) as { id: number; fields_json: string }[]
  for (const row of rows) {
    let parsed: Record<string, any> = {}
    try {
      const p = JSON.parse(row.fields_json)
      if (p && typeof p === 'object' && !Array.isArray(p)) parsed = p as Record<string, any>
    } catch {
      parsed = {}
    }
    const no = pickText(parsed, keys)
    if (no && normalizeContractNo(no) === target) return row.id
  }
  return undefined
}

// ==================== 确认入库前重查 ====================

export interface ConfirmCheckDraft {
  record_type: string
  fields?: Record<string, any>
  fields_json?: string
}

// 确认入库前对唯一票号正式表重查，命中则禁止覆盖
export function assertCanConfirm(
  db: Db,
  draftRow: ConfirmCheckDraft,
): { ok: true } | { ok: false; error: string } {
  const type = draftRow.record_type
  let fields: Record<string, any> = draftRow.fields ?? {}
  if ((!draftRow.fields || Object.keys(draftRow.fields).length === 0) && draftRow.fields_json) {
    try {
      const parsed = JSON.parse(draftRow.fields_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fields = parsed as Record<string, any>
    } catch {
      fields = {}
    }
  }

  if (type === 'invoice') {
    const invoiceNo = pickText(fields, ['invoice_no', 'invoiceNo'])
    if (invoiceNo) {
      const hit = db.prepare(INVOICE_NO_FORMAL_SQL).get(invoiceNo) as { id: number } | undefined
      if (hit) {
        return {
          ok: false,
          error: `发票号 ${invoiceNo} 已存在（记录 #${hit.id}），禁止覆盖已有记录，请改号或放弃`,
        }
      }
    }
  } else if (type === 'contract') {
    const contractNo = pickText(fields, ['contract_no', 'contractNo'])
    if (contractNo) {
      const hit = db.prepare(CONTRACT_NO_FORMAL_SQL).get(contractNo) as { id: number } | undefined
      if (hit) {
        return {
          ok: false,
          error: `合同号 ${contractNo} 已存在（记录 #${hit.id}），禁止覆盖已有记录，请改号或放弃`,
        }
      }
    }
  }
  return { ok: true }
}
