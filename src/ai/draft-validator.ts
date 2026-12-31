// 草稿宽进 / 入库严出校验拆层 + Asia/Shanghai 日期兜底补全

import { normalizeExtraFields, normalizeLineItems } from '../ledger/custom-records.js'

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
  customer_name: '甲方 / 客户名称',
  project_name: '项目名称',
  signing_entity: '乙方 / 签约主体',
  total_amount: '合同金额',
  sign_date: '签订日期',
  delivery_date: '交付日期',
  has_seal: '签章状态',
  key_clauses: '重点条款',
  milestones: '付款节点',
  party_a: '甲方',
  party_b: '乙方',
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
  title: '标题',
  content_md: '文档内容',
  custom_category_name: '分类名称',
  counterparty: '对方单位/联系人',
  record_date: '日期',
  department: '所属部门',
  line_items: '明细项次',
  extra_fields: '扩展项次',
  note: '备注',
  deposit_type: '保证金类型',
  payee_name: '收款单位',
  payer_entity: '付款主体',
  paid_amount: '缴纳金额',
  paid_date: '缴纳日期',
  expected_return_date: '预计退回日期',
  return_condition: '退回条件',
  returned_amount: '已退金额',
  returned_date: '实际退回日期',
  vendor_name: '分包单位',
  specialty: '专业方向',
  subcontract_amount: '分包金额',
  invoiced_amount: '已收进项发票金额',
  client_name: '甲方名称',
  lead_owner: '项目负责人',
  stage: '当前阶段',
  progress_pct: '进度百分比',
  overview: '项目概况',
  client_requirements: '甲方要求',
  staffing_plan: '人员安排计划',
  next_milestone: '下一里程碑',
  change_no: '变更批次号',
  change_date: '变更日期',
  initiator: '发起方',
  change_summary: '变更摘要',
  requirement_diff: '要求变化对比',
  impact_schedule: '工期影响',
  impact_amount: '费用影响',
  tx_no: '交易流水号',
  account_name: '本方账户',
  direction: '收支方向',
  counterparty_name: '对方户名',
  tx_date: '交易日期',
  summary: '摘要',
  branch_name: '分公司名称',
  period_label: '账期标签',
  calc_rule: '计提规则',
  receivable_amount: '应收管理费',
  received_amount: '已收管理费',
  due_date: '应收日期',
  person_name: '注册人员姓名',
  id_card: '身份证号',
  cert_no: '证书编号',
  reg_unit: '注册单位',
  social_security_status: '社保状态',
  contract_start: '合同开始日期',
  contract_end: '合同结束日期',
  continuing_edu_due: '继续教育到期日',
  cert_name: '证照名称',
  cert_category: '证照类别',
  holder_entity: '持证主体',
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

const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 贰: 2, 两: 2, 三: 3, 叁: 3,
  四: 4, 肆: 4, 五: 5, 伍: 5, 六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9,
}
const CN_UNIT: Record<string, number> = { 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000 }

function parseSimpleChineseNumber(raw: string): number | null {
  const s = raw.replace(/[圆元整块人民币\s,，￥¥$]/g, '')
  if (!s || !/^[零〇一壹二贰两三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟万亿点.0-9]+$/.test(s)) return null
  const parseSection = (sec: string): number | null => {
    let total = 0
    let num = 0
    let lastUnit = 10000
    let sawAny = false
    for (let i = 0; i < sec.length; i++) {
      const ch = sec[i]
      if (ch in CN_DIGIT) {
        num = CN_DIGIT[ch]
        sawAny = true
      } else if (/\d/.test(ch)) {
        let j = i
        while (j < sec.length && /[\d.]/.test(sec[j])) j++
        const parsed = Number(sec.slice(i, j))
        if (!Number.isFinite(parsed)) return null
        num = parsed
        i = j - 1
        sawAny = true
      } else if (ch in CN_UNIT) {
        const u = CN_UNIT[ch]
        total += (num === 0 && u === 10 && !sawAny ? 1 : num) * u
        lastUnit = u
        num = 0
        sawAny = true
      } else {
        return null
      }
    }
    if (num > 0) {
      if (lastUnit >= 100 && lastUnit <= 10000 && num < 10 && total > 0) total += num * (lastUnit / 10)
      else total += num
    }
    return sawAny ? total : null
  }
  if (s.includes('万')) {
    const [hi, lo] = s.split('万')
    if (hi === undefined) return null
    const hiNum = hi ? parseSection(hi) : 1
    if (hiNum === null) return null
    if (!lo) return hiNum * 10000
    const loNum = parseSection(lo)
    if (loNum === null) return null
    const add = /^[一壹二贰两三叁四肆五伍六陆七柒八捌九玖]$/.test(lo) ? loNum * 1000 : loNum
    return hiNum * 10000 + add
  }
  return parseSection(s)
}

export function normalizeAmountValue(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const wanM = /^[,，\s¥￥$]*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:万|w|W)(?:元|圆|块)?\s*$/.exec(trimmed)
  if (wanM) {
    const n = Number(wanM[1].replace(/,/g, ''))
    return Number.isFinite(n) ? Math.round(n * 10000 * 100) / 100 : null
  }
  const qianM = /^[,，\s¥￥$]*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:千|k|K)(?:元|圆|块)?\s*$/.exec(trimmed)
  if (qianM) {
    const n = Number(qianM[1].replace(/,/g, ''))
    return Number.isFinite(n) ? Math.round(n * 1000 * 100) / 100 : null
  }
  const cleaned = trimmed.replace(/[,，\s¥￥$元圆块整]/g, '')
  if (!cleaned) return null
  const n = Number(cleaned)
  if (Number.isFinite(n)) return Math.round(n * 100) / 100
  const cn = parseSimpleChineseNumber(trimmed)
  return cn !== null && Number.isFinite(cn) ? Math.round(cn * 100) / 100 : null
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
    { key: 'signing_entity', label: '乙方/签约主体', kind: 'text', required: false, aliases: ['signingEntity', 'party_b', 'partyB', '乙方'] },
    { key: 'customer_name', label: '甲方/客户名称', kind: 'text', required: true, aliases: ['customerName', 'customer', 'party_a', 'partyA', '甲方'] },
    { key: 'project_name', label: '项目名称', kind: 'text', required: true, aliases: ['projectName', 'project'] },
    { key: 'total_amount', label: '合同总额', kind: 'amount', required: true, aliases: ['totalAmount', 'amount'] },
    { key: 'sign_date', label: '签订日期', kind: 'date', required: false, aliases: ['signDate', '签订日期'] },
    { key: 'delivery_date', label: '交付日期', kind: 'text', required: false, aliases: ['deliveryDate', '交付日期', '工期截止日'] },
    { key: 'has_seal', label: '签章状态', kind: 'text', required: false, aliases: ['seal_status', 'sealStatus', 'signed_and_sealed', '签章状态', '有没有签章'] },
    { key: 'key_clauses', label: '重点条款', kind: 'text', required: false, aliases: ['keyClauses', '重点条款'] },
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
  custom: [
    { key: 'title', label: '记录标题', kind: 'text', required: true, aliases: ['project_name', 'project_or_product', 'name'] },
    { key: 'counterparty', label: '对方单位/联系人', kind: 'text', required: false, aliases: ['customer_name', 'customer', 'payer_name', 'buyer_name'] },
    { key: 'amount', label: '金额', kind: 'amount', required: false, aliases: ['total_amount'] },
    { key: 'record_date', label: '日期', kind: 'date', required: false, aliases: ['date', 'quoted_date', 'sign_date'] },
    { key: 'category', label: '业务分类', kind: 'text', required: false, aliases: ['custom_category_name'] },
    { key: 'custom_category_name', label: '分类名称', kind: 'text', required: false },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  deposit: [
    { key: 'deposit_type', label: '保证金类型', kind: 'text', required: false, aliases: ['depositType', 'category'] },
    { key: 'project_name', label: '项目名称', kind: 'text', required: true, aliases: ['projectName', 'project'] },
    { key: 'payee_name', label: '收款单位', kind: 'text', required: true, aliases: ['payeeName', 'payee', 'customer_name'] },
    { key: 'payer_entity', label: '付款主体', kind: 'text', required: false, aliases: ['payerEntity', 'payer_name'] },
    { key: 'paid_amount', label: '缴纳金额', kind: 'amount', required: true, aliases: ['paidAmount', 'amount'] },
    { key: 'paid_date', label: '缴纳日期', kind: 'date', required: false, aliases: ['paidDate', 'pay_date'] },
    { key: 'expected_return_date', label: '预计退回日期', kind: 'date', required: false, aliases: ['expectedReturnDate', 'return_due_date'] },
    { key: 'return_condition', label: '退回条件', kind: 'text', required: false, aliases: ['returnCondition'] },
    { key: 'returned_amount', label: '已退金额', kind: 'amount', required: false, aliases: ['returnedAmount'] },
    { key: 'returned_date', label: '实际退回日期', kind: 'date', required: false, aliases: ['returnedDate'] },
    { key: 'contract_id', label: '关联合同ID', kind: 'pos_int', required: false, aliases: ['contractId'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  subcontract: [
    { key: 'contract_id', label: '关联合同ID', kind: 'pos_int', required: false, aliases: ['contractId'] },
    { key: 'project_name', label: '项目名称', kind: 'text', required: false, aliases: ['projectName', 'project'] },
    { key: 'vendor_name', label: '分包单位', kind: 'text', required: true, aliases: ['vendorName', 'vendor', 'subcontractor'] },
    { key: 'specialty', label: '专业方向', kind: 'text', required: false },
    { key: 'subcontract_amount', label: '分包金额', kind: 'amount', required: true, aliases: ['subcontractAmount', 'amount'] },
    { key: 'paid_amount', label: '已付分包款', kind: 'amount', required: false, aliases: ['paidAmount'] },
    { key: 'invoiced_amount', label: '已收进项发票金额', kind: 'amount', required: false, aliases: ['invoicedAmount'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  project_track: [
    { key: 'project_name', label: '项目名称', kind: 'text', required: true, aliases: ['projectName', 'project', 'title'] },
    { key: 'project_code', label: '项目编号', kind: 'text', required: false, aliases: ['projectCode'] },
    { key: 'client_name', label: '甲方名称', kind: 'text', required: false, aliases: ['clientName', 'customer_name'] },
    { key: 'lead_owner', label: '项目负责人', kind: 'text', required: false, aliases: ['leadOwner', 'owner_name'] },
    { key: 'stage', label: '当前阶段', kind: 'text', required: false },
    { key: 'progress_pct', label: '进度百分比', kind: 'pos_int', required: false, aliases: ['progressPct'] },
    { key: 'overview', label: '项目概况', kind: 'text', required: false },
    { key: 'client_requirements', label: '甲方要求', kind: 'text', required: false, aliases: ['clientRequirements'] },
    { key: 'staffing_plan', label: '人员安排计划', kind: 'text', required: false, aliases: ['staffingPlan'] },
    { key: 'next_milestone', label: '下一里程碑', kind: 'text', required: false, aliases: ['nextMilestone'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  project_change: [
    { key: 'project_id', label: '项目ID', kind: 'pos_int', required: false, aliases: ['projectId'] },
    { key: 'project_name', label: '项目名称', kind: 'text', required: true, aliases: ['projectName', 'project'] },
    { key: 'change_no', label: '变更批次号', kind: 'text', required: false, aliases: ['changeNo'] },
    { key: 'change_date', label: '变更日期', kind: 'date', required: false, aliases: ['changeDate'] },
    { key: 'initiator', label: '发起方', kind: 'text', required: false },
    { key: 'change_summary', label: '变更摘要', kind: 'text', required: true, aliases: ['changeSummary', 'summary'] },
    { key: 'requirement_diff', label: '要求变化对比', kind: 'text', required: false, aliases: ['requirementDiff'] },
    { key: 'impact_schedule', label: '工期影响', kind: 'text', required: false, aliases: ['impactSchedule'] },
    { key: 'impact_amount', label: '费用影响', kind: 'amount', required: false, aliases: ['impactAmount'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  bank_flow: [
    { key: 'tx_no', label: '交易流水号', kind: 'text', required: false, aliases: ['txNo'] },
    { key: 'account_name', label: '本方账户', kind: 'text', required: false, aliases: ['accountName'] },
    { key: 'direction', label: '收支方向', kind: 'text', required: false, aliases: ['收支', '借贷'] },
    { key: 'amount', label: '交易金额', kind: 'amount', required: true, aliases: ['tx_amount', 'total_amount'] },
    { key: 'counterparty_name', label: '对方户名', kind: 'text', required: false, aliases: ['counterpartyName', 'counterparty', 'payer_name', 'payee_name'] },
    { key: 'tx_date', label: '交易日期', kind: 'date', required: true, aliases: ['txDate', 'date'] },
    { key: 'summary', label: '摘要', kind: 'text', required: false, aliases: ['用途', '附言'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  branch_fee: [
    { key: 'branch_name', label: '分公司名称', kind: 'text', required: true, aliases: ['branchName'] },
    { key: 'period_label', label: '账期标签', kind: 'text', required: true, aliases: ['periodLabel', 'period'] },
    { key: 'contract_id', label: '关联合同ID', kind: 'pos_int', required: false, aliases: ['contractId'] },
    { key: 'calc_rule', label: '计提规则', kind: 'text', required: false, aliases: ['calcRule'] },
    { key: 'receivable_amount', label: '应收管理费', kind: 'amount', required: true, aliases: ['receivableAmount', 'amount'] },
    { key: 'received_amount', label: '已收管理费', kind: 'amount', required: false, aliases: ['receivedAmount'] },
    { key: 'due_date', label: '应收日期', kind: 'date', required: false, aliases: ['dueDate'] },
    { key: 'status', label: '状态', kind: 'text', required: false },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  registered_staff: [
    { key: 'person_name', label: '注册人员姓名', kind: 'text', required: true, aliases: ['personName', 'name'] },
    { key: 'id_card', label: '身份证号', kind: 'text', required: false, aliases: ['idCard', 'id_card_masked'] },
    { key: 'specialty', label: '专业方向', kind: 'text', required: false },
    { key: 'cert_no', label: '证书编号', kind: 'text', required: false, aliases: ['certNo'] },
    { key: 'reg_unit', label: '注册单位', kind: 'text', required: false, aliases: ['regUnit'] },
    { key: 'social_security_status', label: '社保状态', kind: 'text', required: false, aliases: ['socialSecurityStatus'] },
    { key: 'contract_start', label: '合同开始日期', kind: 'date', required: false, aliases: ['contractStart'] },
    { key: 'contract_end', label: '合同结束日期', kind: 'date', required: false, aliases: ['contractEnd', 'expire_date'] },
    { key: 'continuing_edu_due', label: '继续教育到期日', kind: 'date', required: false, aliases: ['continuingEduDue'] },
    { key: 'remind_days', label: '提醒天数', kind: 'pos_int', required: false, aliases: ['remindDays'] },
    { key: 'status', label: '状态', kind: 'text', required: false },
    { key: 'note', label: '备注', kind: 'text', required: false },
  ],
  company_cert: [
    { key: 'cert_name', label: '证照名称', kind: 'text', required: true, aliases: ['certName', 'name'] },
    { key: 'cert_category', label: '证照类别', kind: 'text', required: false, aliases: ['certCategory', 'category'] },
    { key: 'cert_no', label: '证书编号', kind: 'text', required: false, aliases: ['certNo'] },
    { key: 'holder_entity', label: '持证主体', kind: 'text', required: false, aliases: ['holderEntity', 'entity_name'] },
    { key: 'issue_date', label: '发证日期', kind: 'date', required: false, aliases: ['issueDate'] },
    { key: 'expire_date', label: '到期日期', kind: 'date', required: false, aliases: ['expireDate'] },
    { key: 'remind_days', label: '提醒天数', kind: 'pos_int', required: false, aliases: ['remindDays'] },
    { key: 'status', label: '状态', kind: 'text', required: false },
    { key: 'entity_relation', label: '单位关系', kind: 'text', required: false, aliases: ['entityRelation'] },
    { key: 'note', label: '备注', kind: 'text', required: false },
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

  // 银行流水：归一化收支方向
  if (type === 'bank_flow') {
    const d = textOf(fields.direction).toLowerCase()
    if (/^(out|支出|支|付款|借|debit|expense|-)$/.test(d)) fields.direction = 'out'
    else if (/^(in|收入|收|收款|贷|credit|income|\+)$/.test(d)) fields.direction = 'in'
    else if (!d) fields.direction = 'in'
  }
  // 发票/收款允许保留 contract_id
  if (type === 'invoice' || type === 'payment') {
    const cid = positiveIntOf(src.contract_id ?? src.contractId)
    if (cid !== null) fields.contract_id = cid
  }
  // 保留部门元数据（若存在）
  if (filled.department) fields.department = filled.department
  // 保留自动归类 / 自定义分类名
  const catText = textOf(src.category) || textOf(src.custom_category_name)
  if (catText) fields.category = catText
  if (type === 'custom' && catText) fields.custom_category_name = textOf(src.custom_category_name) || catText
  // 保留明细项次（报价 / 合同 / 发票 / 自定义记录均可自由增减）
  const lineItems = normalizeLineItems(src.line_items ?? src.lineItems ?? src.items)
  if (lineItems.length > 0) fields.line_items = lineItems
  // 保留自由自定义扩展项次（key -> value）
  const extraFields = normalizeExtraFields(src.extra_fields ?? src.extraFields ?? src.custom_fields)
  if (Object.keys(extraFields).length > 0) fields.extra_fields = extraFields
  // 允许合同保留合法状态与付款节点，并把 7 项重点字段同步镜像进 extra_fields 便于抽屉直观查看
  if (type === 'contract') {
    const st = textOf(src.status)
    if (['active', 'completed', 'terminated'].includes(st)) fields.status = st
    const rawMilestones = src.milestones ?? src.payment_milestones ?? src['付款节点']
    if (Array.isArray(rawMilestones) && rawMilestones.length > 0) {
      const cleanedMilestones = rawMilestones
        .filter((m) => m && typeof m === 'object')
        .slice(0, 20)
        .map((m: any) => ({
          stage_name: textOf(m.stage_name ?? m.stage ?? m.name),
          ratio_pct:
            m.ratio_pct !== undefined && m.ratio_pct !== null && Number.isFinite(Number(m.ratio_pct))
              ? Number(m.ratio_pct)
              : null,
          planned_amount: normalizeAmountValue(m.planned_amount ?? m.amount),
          due_date: normalizeDateValue(m.due_date ?? m.date),
          trigger_condition: textOf(m.trigger_condition ?? m.condition ?? m.note),
        }))
        .filter((m) => m.stage_name || m.planned_amount !== null || m.trigger_condition)
      if (cleanedMilestones.length > 0) fields.milestones = cleanedMilestones
    }
    const mergedExtra: Record<string, string> = { ...(fields.extra_fields ?? {}) }
    if (fields.customer_name && !mergedExtra['甲方']) mergedExtra['甲方'] = String(fields.customer_name)
    if (fields.signing_entity && !mergedExtra['乙方']) mergedExtra['乙方'] = String(fields.signing_entity)
    if (fields.delivery_date && !mergedExtra['交付日期']) mergedExtra['交付日期'] = String(fields.delivery_date)
    if (fields.sign_date && !mergedExtra['签订日期']) mergedExtra['签订日期'] = String(fields.sign_date)
    if (fields.has_seal && !mergedExtra['签章状态']) mergedExtra['签章状态'] = String(fields.has_seal)
    if (fields.key_clauses && !mergedExtra['重点条款']) mergedExtra['重点条款'] = String(fields.key_clauses)
    if (Array.isArray(fields.milestones) && fields.milestones.length > 0 && !mergedExtra['付款节点']) {
      mergedExtra['付款节点'] = fields.milestones
        .map((m: any) =>
          [
            m.stage_name,
            m.ratio_pct !== null ? `${m.ratio_pct}%` : '',
            m.planned_amount !== null ? `${m.planned_amount}元` : '',
            m.due_date,
            m.trigger_condition,
          ]
            .filter(Boolean)
            .join(' / '),
        )
        .join('；')
    }
    if (Object.keys(mergedExtra).length > 0) fields.extra_fields = mergedExtra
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

  // 分包草稿：contract_id 或 project_name 至少填一项
  if (type === 'subcontract') {
    const hasContractId = positiveIntOf(fields.contract_id) !== null
    const hasProjName = Boolean(textOf(fields.project_name))
    if (!hasContractId && !hasProjName) {
      missing.push('contract_id')
      errors.push('委外分包须提供关联合同ID（contract_id）或项目名称（project_name）')
    }
  }
  if (type === 'bank_flow') {
    const d = textOf(fields.direction).toLowerCase()
    if (/^(out|支出|支|付款|借|debit|expense|-)$/.test(d)) fields.direction = 'out'
    else if (/^(in|收入|收|收款|贷|credit|income|\+)$/.test(d)) fields.direction = 'in'
    else if (!d) fields.direction = 'in'
  }

  return {
    ok: errors.length === 0,
    record_type: type,
    fields,
    missing_fields: missing,
    errors,
  }
}
