// 多轮对话路由：白名单工具 + 混合检索 + SSE 事件协议 + 离线确定性兜底
import type { Db } from '../ledger/db.js'
import {
  PERMISSION_DENIED_ERROR,
  getAccessibleDepartmentIds,
  getSpaceScope,
  hasDepartmentPlugin,
  hasFeature,
  isDefaultMemberUser,
  type AuthUser,
} from '../auth/permissions.js'
import {
  getContractDetails,
  listContractProgress,
  listExpirations,
  listOverdueReceivables,
  listQuotes,
  summarizeFinance,
  todayDateString,
} from '../ledger/queries.js'
import type {
  ContractMilestoneRow,
  ContractProgressRow,
  ExpirationWithDays,
  InvoiceRow,
  PaymentRow,
  QuoteRow,
} from '../ledger/types.js'
import { hybridSearchAsync } from '../kb/hybrid-search.js'
import { runFastSearch } from '../server/routes/search.js'
import { blobToFloat32, dotProduct, toFloat32Normalized } from '../kb/vector.js'
import {
  canAccessDepartment,
  canEditDepartmentMemory,
  computeLineDiff,
  readDepartmentMemory,
  type DepartmentMemoryView,
} from '../departments/service.js'
import {
  MEMORY_MAX_CHARS,
  buildAgentAssistantMessages,
  buildGeneralOfficeMessages,
  buildRouterMessages,
  buildSummaryMessages,
  detectMemoryUpdateIntent,
  proposeMemoryUpdate,
} from './prompts.js'
import { createLlmClient, loadLlmConfig, parseJsonLoose, type LlmClient } from './llm-client.js'
import {
  applyDraftSupplement,
  extractLedgerFromText,
  ingestFileBuffer,
  type IngestOptions,
} from './ingest.js'
import { fieldLabel, shanghaiTodayString, validateCommit } from './draft-validator.js'
import {
  DEFAULT_PENDING_DRAFT_TTL_MS,
  clearPendingDraft,
  detectDraftControlAction,
  getPendingDraft,
  looksLikeDraftSupplement,
  upsertPendingDraft,
  type PendingDraftState,
} from './pending-draft-state.js'
import { listCustomCategories, listCustomRecords } from '../ledger/custom-records.js'
import { listDeposits } from '../ledger/deposits.js'
import { listProjectTracksEnriched } from '../ledger/project-tracks.js'
import {
  addProjectQuoteEntry,
  findMatchingRecordedProjects,
  getProjectTree,
  listProjectTrees,
  suggestProjectsForText,
  type MatchedRecordedProject,
  type ProjectTreeDetail,
} from '../ledger/project-tree.js'
import { confirmDraft, discardDraft } from '../ledger/drafts.js'

// ==================== 对外类型（跨 agent 契约） ====================

export type ChatEventType = 'status' | 'draft' | 'meta' | 'delta' | 'done' | 'error'

export interface ChatEvent {
  event: ChatEventType
  data: any
}

export interface ChatSendInput {
  db: Db
  user: AuthUser
  sessionId?: number | null
  message: string
  file?: { buffer: Buffer; filename: string; mimeType?: string } | null
  llm?: LlmClient
  fetchImpl?: typeof fetch
  secretKey?: Buffer | null
  today?: string
  maxHistoryRounds?: number
  /** blob 落盘目录（默认 data，可由服务端传入临时/自定义目录） */
  dataDir?: string
  /** 对话模式：strict_kb 严格知识库（默认）/ general_office 通用办公 / auto 自动 */
  chatMode?: ChatMode
  /** 首页输入模式：auto 智能识别（默认）/ entry 记一笔（强约束入账草稿）/ query 查一下（硬禁止任何写入） */
  inputMode?: InputMode
  /** 当前部门（用于注入部门记忆与记忆更新建议卡） */
  departmentId?: number | null
  /** 当前部门名称（用于 Draft 自动兜底补全，如 业务部） */
  department?: string
  /** 短期草稿态 TTL（默认 10 分钟） */
  pendingDraftTtlMs?: number
  /** 是否注入部门记忆（默认 true） */
  useDeptMemory?: boolean
  /** 客户端断连时取消上游请求 */
  signal?: AbortSignal
  /** 是否在结果中累积 events[]；SSE 路由传 false 省内存 */
  retainEvents?: boolean
  onEvent?: (ev: ChatEvent) => void
}

export type ChatMode = 'strict_kb' | 'general_office' | 'auto'

export const CHAT_MODES: ChatMode[] = ['strict_kb', 'general_office', 'auto']

export type InputMode = 'auto' | 'entry' | 'query'

export const INPUT_MODES: InputMode[] = ['auto', 'entry', 'query']

export function normalizeInputMode(raw: unknown): InputMode {
  const v = String(raw ?? '').trim().toLowerCase()
  if (v === 'entry') return 'entry'
  if (v === 'query') return 'query'
  return 'auto'
}

/** 严格模式无依据时的确定性拒答（不让模型编造） */
export const NO_EVIDENCE_REFUSAL = '未在已授权的知识库或台账中找到依据，为避免编造已拒绝作答。'

const DEFAULT_SIMILARITY_THRESHOLD = 0.52
// 精排分数即相似度（0..1）；RRF 融合分仅 0.016~0.033，不能拿来做阈值
const RERANK_SIMILARITY_MIN = 0.1

export interface ToolResult {
  ok: boolean
  status?: number
  error?: string
  data?: any
  citations?: any[]
  cards?: any[]
}

export interface ChatSendResult {
  sessionId: number
  messageId: number | null
  reply: string
  citations: any[]
  cards: any[]
  draft?: any | null
  pending_draft?: PendingDraftState | null
  events: ChatEvent[]
}

export interface Citation {
  index: number
  type: string
  title: string
  content: string
  ref_id?: number
  source_path?: string
  page_hint?: string
  file_mtime_date?: string
  chunk_id?: number
  doc_id?: number
  space_id?: number
  heading_path?: string
  score?: number
}

export interface ChatCard {
  type: string
  title: string
  columns: Array<{ key: string; label: string }>
  rows: Array<Record<string, any>>
  detail?: any
}

// ==================== 白名单工具与安全校验 ====================

const TOOL_WHITELIST = new Set<string>([
  'search_contracts',
  'get_contract_detail',
  'summarize_finance',
  'search_quotes',
  'list_expirations',
  'search_kb',
  'list_overdue_receivables',
  'search_bank_flows',
  'search_branch_fees',
  'search_company_certs',
  'search_registered_staff',
  'search_employees',
  'list_all_expirations',
  'list_custom_categories',
  'search_custom_records',
  'search_files',
  'search_deposits',
  'search_project_tracks',
  'get_project_tree',
])

const FINANCE_TOOLS = new Set<string>([
  'search_contracts',
  'get_contract_detail',
  'summarize_finance',
  'list_overdue_receivables',
  'search_bank_flows',
  'search_branch_fees',
  'search_deposits',
])

// 仅返回脱敏身份证号，永不查询或输出末四位以外的信息
const EMPLOYEE_TOOL = 'search_employees'

// 裸 SQL / 数据库语句关键字（出现在工具名或任意参数值中一律拒绝）
const SQL_KEYWORD_RE =
  /\b(SELECT|INSERT|UPDATE|DELETE|DROP|PRAGMA|ATTACH|DETACH|ALTER|CREATE|TRUNCATE|UNION|EXEC|EXECUTE)\b|REPLACE\s+INTO/i

const SQL_REJECT_MESSAGE = '仅支持台账与知识库查询，已拒绝执行疑似 SQL 的请求'

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out, depth + 1)
  }
}

function containsSql(value: unknown): boolean {
  const strings: string[] = []
  collectStrings(value, strings)
  return strings.some((s) => SQL_KEYWORD_RE.test(s))
}

// ==================== 参数归一化工具 ====================

function argString(args: Record<string, any>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return undefined
}

function argBool(args: Record<string, any>, keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'boolean') return v
    if (v === 1 || v === '1' || v === 'true') return true
    if (v === 0 || v === '0' || v === 'false') return false
  }
  return undefined
}

function argInt(args: Record<string, any>, keys: string[], min: number, max: number): number | undefined {
  for (const k of keys) {
    const raw = args[k]
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN
    if (Number.isFinite(n)) {
      return Math.min(max, Math.max(min, Math.floor(n)))
    }
  }
  return undefined
}

function argDateString(args: Record<string, any>, keys: string[]): string | undefined {
  const s = argString(args, keys)
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined
}

function fmtAmount(value: unknown): string {
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(2) : '0.00'
}

function clipText(text: string, maxLen: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat
}

const CONTRACT_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'contract_no', label: '合同号' },
  { key: 'customer_name', label: '客户' },
  { key: 'project_name', label: '项目' },
  { key: 'signing_entity', label: '签约主体' },
  { key: 'total_amount', label: '合同总额' },
  { key: 'invoiced_amount', label: '已开票' },
  { key: 'paid_amount', label: '已回款' },
  { key: 'unpaid_amount', label: '未收尾款' },
  { key: 'invoiced_unpaid', label: '已开票未回款' },
  { key: 'overdue_milestone_count', label: '逾期节点数' },
  { key: 'oldest_invoice_days', label: '最早发票账龄(天)' },
]

const FINANCE_COLUMNS = [
  { key: 'entity', label: '主体' },
  { key: 'contract_count', label: '合同数' },
  { key: 'contract_amount', label: '合同总额' },
  { key: 'invoiced_amount', label: '已开票' },
  { key: 'paid_amount', label: '已回款' },
  { key: 'unpaid_amount', label: '未收尾款' },
  { key: 'invoiced_unpaid', label: '已开票未回款' },
]

const QUOTE_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'customer_name', label: '客户' },
  { key: 'project_or_product', label: '项目/产品' },
  { key: 'amount', label: '金额' },
  { key: 'quoted_date', label: '报价日期' },
  { key: 'owner_name', label: '负责人' },
  { key: 'tax_note', label: '税率备注' },
]

const EXPIRATION_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'target_name', label: '到期对象' },
  { key: 'category', label: '类别' },
  { key: 'expire_date', label: '到期日' },
  { key: 'days_left', label: '剩余天数' },
  { key: 'owner_name', label: '负责人' },
  { key: 'status', label: '状态' },
]

const MILESTONE_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'contract_id', label: '合同ID' },
  { key: 'contract_no', label: '合同号' },
  { key: 'customer_name', label: '客户' },
  { key: 'project_name', label: '项目' },
  { key: 'stage_name', label: '阶段' },
  { key: 'planned_amount', label: '应收金额' },
  { key: 'due_date', label: '约定收款日' },
  { key: 'overdue_days', label: '已逾期天数' },
]

// ==================== 引用构造 ====================

function contractCitation(row: ContractProgressRow, index: number): Citation {
  const no = row.contract_no || `#${row.id}`
  const parts = [
    `合同 ${no}`,
    `客户：${row.customer_name}`,
    `项目：${row.project_name}`,
  ]
  if (row.signing_entity) parts.push(`签约主体：${row.signing_entity}`)
  parts.push(`合同总额：${fmtAmount(row.total_amount)} 元`)
  parts.push(`已开票：${fmtAmount(row.invoiced_amount)} 元`)
  parts.push(`已回款：${fmtAmount(row.paid_amount)} 元`)
  parts.push(`未收尾款：${fmtAmount(row.unpaid_amount)} 元`)
  parts.push(`已开票未回款：${fmtAmount(row.invoiced_unpaid)} 元`)
  parts.push(`已回款比例：${fmtAmount(row.paid_percent)}%`)
  if (Number(row.overdue_milestone_count) > 0) parts.push(`逾期收款节点：${row.overdue_milestone_count} 个`)
  if (Number(row.oldest_invoice_days) > 0) parts.push(`最早发票账龄：${row.oldest_invoice_days} 天`)
  return {
    index,
    type: 'contract',
    title: `合同 ${no}`,
    content: parts.join('｜'),
    ref_id: row.id,
    source_path: row.source_ref || undefined,
  }
}

function milestoneCitation(m: ContractMilestoneRow, contractLabel: string, index: number): Citation {
  return {
    index,
    type: 'milestone',
    title: `收款节点：${m.stage_name}`,
    content: `收款节点（合同 ${contractLabel}）｜阶段：${m.stage_name}｜计划金额：${fmtAmount(m.planned_amount)} 元｜约定收款日：${m.due_date || '未约定'}｜状态：${m.status}${m.trigger_condition ? `｜触发条件：${m.trigger_condition}` : ''}`,
    ref_id: m.id,
  }
}

function invoiceCitation(inv: InvoiceRow, contractLabel: string, index: number): Citation {
  const statusLabel = inv.status === 'voided' ? '已作废' : inv.status === 'red_offset' ? '已红冲' : '有效'
  return {
    index,
    type: 'invoice',
    title: `发票 ${inv.invoice_no || `#${inv.id}`}`,
    content: `发票 ${inv.invoice_no || `#${inv.id}`}（合同 ${contractLabel}）｜开票主体：${inv.issuer_entity || '未填写'}｜购买方：${inv.buyer_name || '未填写'}｜开票金额：${fmtAmount(inv.amount)} 元｜开票日期：${inv.issue_date}｜状态：${statusLabel}`,
    ref_id: inv.id,
    source_path: inv.source_ref || undefined,
  }
}

function paymentCitation(pay: PaymentRow, contractLabel: string, index: number): Citation {
  return {
    index,
    type: 'payment',
    title: `回款 ${fmtAmount(pay.amount)} 元`,
    content: `回款记录（合同 ${contractLabel}）｜付款方：${pay.payer_name || '未填写'}｜收款主体：${pay.receiver_entity || '未填写'}｜金额：${fmtAmount(pay.amount)} 元｜收款日期：${pay.pay_date}`,
    ref_id: pay.id,
    source_path: pay.source_ref || undefined,
  }
}

function financeCitation(row: Record<string, any>, index: number, groupBy: string): Citation {
  const entity = row.entity ? String(row.entity) : '全部'
  const groupLabel =
    groupBy === 'signing_entity'
      ? '按签约主体'
      : groupBy === 'issuer_entity'
        ? '按开票主体'
        : groupBy === 'receiver_entity'
          ? '按收款主体'
          : '整体'
  return {
    index,
    type: 'finance',
    title: `财务汇总（${groupLabel}）：${entity}`,
    content: `${groupLabel}｜主体：${entity}｜合同数：${row.contract_count ?? 0}｜合同总额：${fmtAmount(row.contract_amount)} 元｜已开票：${fmtAmount(row.invoiced_amount)} 元｜已回款：${fmtAmount(row.paid_amount)} 元｜未收尾款：${fmtAmount(row.unpaid_amount)} 元｜已开票未回款：${fmtAmount(row.invoiced_unpaid)} 元`,
  }
}

function quoteCitation(row: QuoteRow, index: number): Citation {
  return {
    index,
    type: 'quote',
    title: `报价 #${row.id}：${row.customer_name}`,
    content: `报价 #${row.id}｜客户：${row.customer_name}｜项目/产品：${row.project_or_product}｜金额：${fmtAmount(row.amount)} 元｜报价日期：${row.quoted_date}${row.tax_note ? `｜税率备注：${row.tax_note}` : ''}${row.owner_name ? `｜负责人：${row.owner_name}` : ''}｜录入人：${row.created_by}`,
    ref_id: row.id,
    source_path: row.source_ref || undefined,
  }
}

function expirationCitation(row: ExpirationWithDays, index: number): Citation {
  const days = Number(row.days_left)
  const daysText = Number.isFinite(days) ? (days >= 0 ? `剩余 ${days} 天` : `已过期 ${Math.abs(days)} 天`) : '剩余天数未知'
  return {
    index,
    type: 'expiration',
    title: `到期：${row.target_name}`,
    content: `到期台账 #${row.id}｜对象：${row.target_name}｜类别：${row.category}｜到期日：${row.expire_date}（${daysText}）｜状态：${row.status}${row.owner_name ? `｜负责人：${row.owner_name}` : ''}`,
    ref_id: row.id,
    source_path: row.source_ref || undefined,
  }
}

// ==================== 白名单工具执行 ====================

// 两个 YYYY-MM-DD 日期相差的天数（b - a）；非法日期返回 null
function daysBetween(a: string, b: string): number | null {
  const t1 = Date.parse(`${a}T00:00:00Z`)
  const t2 = Date.parse(`${b}T00:00:00Z`)
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null
  return Math.round((t2 - t1) / 86400000)
}

const BANK_FLOW_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'tx_date', label: '交易日期' },
  { key: 'counterparty_name', label: '对方户名' },
  { key: 'direction', label: '收支方向' },
  { key: 'amount', label: '金额' },
  { key: 'account_name', label: '本方账户' },
  { key: 'summary', label: '摘要' },
  { key: 'reconcile_status', label: '对账状态' },
]

const BRANCH_FEE_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'branch_name', label: '分公司' },
  { key: 'period_label', label: '期间' },
  { key: 'calc_rule', label: '计提规则' },
  { key: 'receivable_amount', label: '应收管理费' },
  { key: 'received_amount', label: '已收管理费' },
  { key: 'due_date', label: '应收日期' },
  { key: 'status', label: '状态' },
]

const COMPANY_CERT_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'cert_name', label: '证书名称' },
  { key: 'cert_category', label: '类别' },
  { key: 'cert_no', label: '证书编号' },
  { key: 'holder_entity', label: '持有人' },
  { key: 'expire_date', label: '有效期至' },
  { key: 'days_left', label: '剩余天数' },
  { key: 'status', label: '状态' },
]

const REGISTERED_STAFF_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'person_name', label: '姓名' },
  { key: 'id_card_masked', label: '身份证号（脱敏）' },
  { key: 'specialty', label: '专业' },
  { key: 'cert_no', label: '注册证书号' },
  { key: 'reg_unit', label: '注册单位' },
  { key: 'contract_end', label: '合同到期' },
  { key: 'days_left', label: '剩余天数' },
  { key: 'status', label: '状态' },
]

const EMPLOYEE_COLUMNS = [
  { key: 'id', label: 'ID' },
  { key: 'emp_name', label: '姓名' },
  { key: 'department_code', label: '部门代码' },
  { key: 'job_title', label: '岗位' },
  { key: 'hire_date', label: '入职日期' },
  { key: 'probation_end', label: '试用期至' },
  { key: 'contract_end', label: '合同到期' },
  { key: 'days_left', label: '剩余天数' },
  { key: 'status', label: '状态' },
]

const ALL_EXPIRATION_COLUMNS = [
  { key: 'category', label: '类别' },
  { key: 'target_name', label: '对象' },
  { key: 'detail', label: '说明' },
  { key: 'due_date', label: '到期/约定日期' },
  { key: 'days_left', label: '剩余天数' },
  { key: 'status', label: '状态' },
]

export interface ExecuteToolOptions {
  fetchImpl?: typeof fetch
  secretKey?: Buffer | null
  onNotice?: (message: string) => void
}

export async function executeTool(
  db: Db,
  user: AuthUser,
  name: string,
  args: Record<string, any>,
  opts?: ExecuteToolOptions,
): Promise<ToolResult> {
  const toolName = typeof name === 'string' ? name.trim() : ''
  const safeArgs: Record<string, any> =
    args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, any>) : {}

  // 1) 裸 SQL 一律拒绝（工具名与任意参数值）
  if (containsSql(toolName) || containsSql(safeArgs)) {
    return { ok: false, error: SQL_REJECT_MESSAGE }
  }

  // 2) 白名单校验
  if (!TOOL_WHITELIST.has(toolName)) {
    return {
      ok: false,
      error: `不支持的查询工具：${toolName || '(空)'}；仅支持台账与知识库查询`,
    }
  }

  // 3) 登录态与功能权限
  if (!user || !user.username) {
    return { ok: false, status: 403, error: PERMISSION_DENIED_ERROR }
  }
  if (FINANCE_TOOLS.has(toolName) && !hasFeature(user, 'can_view_finance')) {
    return { ok: false, status: 403, error: PERMISSION_DENIED_ERROR }
  }
  if (
    toolName === EMPLOYEE_TOOL &&
    !(
      hasFeature(user, 'is_admin') ||
      hasFeature(user, 'can_view_finance') ||
      hasFeature(user, 'can_edit_ledger')
    )
  ) {
    return { ok: false, status: 403, error: PERMISSION_DENIED_ERROR }
  }
  const canUseEmployeeData =
    hasFeature(user, 'is_admin') ||
    hasFeature(user, 'can_view_finance') ||
    hasFeature(user, 'can_edit_ledger')
  const canViewFinance = hasFeature(user, 'can_view_finance')

  try {
    switch (toolName) {
      case 'search_contracts': {
        const rows = listContractProgress(db, {
          search: argString(safeArgs, ['search', 'keyword', 'query']),
          customer: argString(safeArgs, ['customer', 'customerName', 'customer_name']),
          signingEntity: argString(safeArgs, ['signingEntity', 'signing_entity']),
          onlyOverdueMilestones: argBool(safeArgs, [
            'onlyOverdueMilestones',
            'only_overdue_milestones',
          ]),
          onlyInvoicedUnpaid: argBool(safeArgs, ['onlyInvoicedUnpaid', 'only_invoiced_unpaid']),
          limit: argInt(safeArgs, ['limit'], 1, 100) ?? 20,
        })
        const citations = rows.map((row, i) => contractCitation(row, i + 1))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'contract_list', title: '合同台账', columns: CONTRACT_COLUMNS, rows }]
            : []
        return {
          ok: true,
          data: { contracts: rows, count: rows.length },
          citations,
          cards,
        }
      }

      case 'get_contract_detail': {
        const contractId = argInt(safeArgs, ['contractId', 'contract_id', 'id'], 1, Number.MAX_SAFE_INTEGER)
        if (!contractId) {
          return { ok: false, error: '缺少有效的合同 ID（contractId）' }
        }
        const details = getContractDetails(db, contractId)
        if (!details) {
          return { ok: false, status: 404, error: `未找到合同 #${contractId}` }
        }
        const contractLabel = details.contract.contract_no || `#${details.contract.id}`
        const citations: Citation[] = []
        let idx = 1
        citations.push(contractCitation(details.contract, idx++))
        for (const m of details.milestones) citations.push(milestoneCitation(m, contractLabel, idx++))
        for (const inv of details.invoices) citations.push(invoiceCitation(inv, contractLabel, idx++))
        for (const pay of details.payments) citations.push(paymentCitation(pay, contractLabel, idx++))
        const cards: ChatCard[] = [
          {
            type: 'contract_detail',
            title: `合同明细：${details.contract.customer_name} / ${details.contract.project_name}`,
            columns: CONTRACT_COLUMNS,
            rows: [details.contract as unknown as Record<string, any>],
            detail: details,
          },
        ]
        return { ok: true, data: details, citations, cards }
      }

      case 'summarize_finance': {
        const rawGroupBy = argString(safeArgs, ['groupBy', 'group_by'])
        const groupBy =
          rawGroupBy === 'signing_entity' ||
          rawGroupBy === 'issuer_entity' ||
          rawGroupBy === 'receiver_entity'
            ? rawGroupBy
            : 'none'
        const result = summarizeFinance(db, {
          groupBy,
          signingEntity: argString(safeArgs, ['signingEntity', 'signing_entity']),
          customer: argString(safeArgs, ['customer', 'customerName', 'customer_name']),
        })
        const citations = result.rows.map((row, i) =>
          financeCitation(row as unknown as Record<string, any>, i + 1, result.groupBy),
        )
        const groupTitle =
          result.groupBy === 'signing_entity'
            ? '按签约主体'
            : result.groupBy === 'issuer_entity'
              ? '按开票主体'
              : result.groupBy === 'receiver_entity'
                ? '按收款主体'
                : '整体'
        const cards: ChatCard[] = [
          {
            type: 'finance_summary',
            title: `财务汇总（${groupTitle}）`,
            columns: FINANCE_COLUMNS,
            rows: result.rows as unknown as Array<Record<string, any>>,
          },
        ]
        return {
          ok: true,
          data: { groupBy: result.groupBy, rows: result.rows },
          citations,
          cards,
        }
      }

      case 'search_quotes': {
        // 行级隔离直接复用 listQuotes（无 can_view_all_quotes 只看自己录入的）
        const rows = listQuotes(db, user, {
          search: argString(safeArgs, ['search', 'keyword', 'query']),
          customer: argString(safeArgs, ['customer', 'customerName', 'customer_name']),
          limit: argInt(safeArgs, ['limit'], 1, 100) ?? 20,
        })
        const citations = rows.map((row, i) => quoteCitation(row, i + 1))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'quote_list', title: '报价列表', columns: QUOTE_COLUMNS, rows }]
            : []
        return {
          ok: true,
          data: { quotes: rows, count: rows.length },
          citations,
          cards,
        }
      }

      case 'list_expirations': {
        const withinDaysRaw = argInt(safeArgs, ['withinDays', 'within_days'], 0, 3650)
        const today = argDateString(safeArgs, ['today'])
        const rows = listExpirations(db, {
          withinDays: withinDaysRaw,
          category: argString(safeArgs, ['category']),
          includeExpired: argBool(safeArgs, ['includeExpired', 'include_expired']),
          today,
          limit: argInt(safeArgs, ['limit'], 1, 200) ?? 100,
        })
        const citations = rows.map((row, i) => expirationCitation(row, i + 1))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'expiration_list', title: '到期台账', columns: EXPIRATION_COLUMNS, rows }]
            : []
        return {
          ok: true,
          data: { expirations: rows, count: rows.length },
          citations,
          cards,
        }
      }

      case 'search_files': {
        const query = argString(safeArgs, ['query', 'q', 'keyword', 'search'])
        const ext = argString(safeArgs, ['ext', 'extension']) || undefined
        const dept = argString(safeArgs, ['dept', 'department']) || undefined
        const spaceId = argInt(safeArgs, ['spaceId', 'space_id'], 1, 1_000_000) ?? undefined
        const sortRaw = (argString(safeArgs, ['sortBy', 'sort_by']) ?? '').toLowerCase()
        const sortBy: 'mtime' | 'relevance' = sortRaw === 'mtime' ? 'mtime' : 'relevance'
        const limit = argInt(safeArgs, ['limit'], 1, 50) ?? 20
        const includeHistorical = argBool(safeArgs, ['includeHistorical', 'include_historical']) === true
        if (!query && !ext && !dept && !spaceId) {
          return { ok: false, error: '文件检索至少需要提供关键词、扩展名、部门或空间' }
        }
        // 直查全局文件索引（0 向量调用，复用空间与部门零感知权限过滤）
        const res = runFastSearch(db, user, {
          query,
          ext,
          dept,
          spaceId,
          sortBy,
          limit,
          includeHistorical,
        })
        const citations: Citation[] = res.items.map((item, i) => ({
          index: i + 1,
          type: 'file',
          title: item.fullPath || item.title,
          content: [
            item.title,
            item.fullPath || item.relPath,
            item.ext ? item.ext.toUpperCase() : '',
            item.size > 0 ? `${item.size}B` : '',
            item.effectiveIndexLevel ? `索引:${item.effectiveIndexLevel}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
          ref_id: item.id,
          space_id: item.spaceId ?? undefined,
          source_path: item.relPath || item.sourceRef,
        }))
        return {
          ok: true,
          data: {
            files: res.items,
            count: res.items.length,
            total: res.total,
            elapsedMs: res.elapsedMs,
          },
          citations,
          cards: [],
        }
      }

      case 'search_kb': {
        const query = argString(safeArgs, ['query', 'q', 'search', 'keyword'])
        if (!query) {
          return { ok: false, error: '知识库检索缺少关键词（query）' }
        }
        // 前置空间权限过滤：只检索当前用户授权且启用的空间
        const allowedSpaceIds = getSpaceScope(db, user)
        if (allowedSpaceIds.length === 0) {
          return {
            ok: true,
            data: { hits: [], count: 0, allowed_space_ids: [] },
            citations: [],
            cards: [],
          }
        }
        const rawVec = safeArgs.queryVector
        const queryVector =
          Array.isArray(rawVec) &&
          rawVec.length > 0 &&
          rawVec.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
            ? (rawVec as number[])
            : undefined
        const limit = argInt(safeArgs, ['limit'], 1, 20) ?? 6
        const notices: string[] = []
        // 异步混合检索：已开启「检索精排模型」时先精排，失败/超时自动回退原排序
        const includeHistorical = argBool(safeArgs, ['includeHistorical', 'include_historical']) === true || /(旧版|老版|历史|历年|换证前|上一版|以往|201[89]|202[0-5])/.test(query)
        const allowedDeptIds =
          Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
            ? null
            : getAccessibleDepartmentIds(db, user)
        const hits = await hybridSearchAsync(db, {
          query,
          allowedSpaceIds,
          allowedDeptIds,
          limit,
          queryVector,
          includeHistorical,
          fetchImpl: opts?.fetchImpl,
          secretKey: opts?.secretKey ?? null,
          onNotice: (message) => {
            notices.push(message)
            opts?.onNotice?.(message)
          },
        })
        const citations: Citation[] = hits.map((hit, i) => ({
          index: i + 1,
          type: 'kb',
          title: hit.source_path || hit.heading_path || `文档 #${hit.doc_id}`,
          content: hit.expanded_context || hit.content,
          chunk_id: hit.chunk_id,
          doc_id: hit.doc_id,
          space_id: hit.space_id,
          heading_path: hit.heading_path,
          page_hint: hit.page_hint,
          source_path: hit.source_path,
          file_mtime_date: hit.file_mtime_date,
          score: hit.score,
        }))
        return {
          ok: true,
          data: {
            hits,
            count: hits.length,
            allowed_space_ids: allowedSpaceIds,
            ...(notices.length > 0 ? { warning: notices.join('；') } : {}),
          },
          citations,
          cards: [],
        }
      }

      case 'list_overdue_receivables': {
        const today = argDateString(safeArgs, ['today'])
        const result = listOverdueReceivables(db, today ? { today } : {})
        const citations: Citation[] = []
        let idx = 1
        for (const m of result.milestones) {
          citations.push({
            index: idx++,
            type: 'overdue',
            title: `逾期节点：${m.customer_name} / ${m.stage_name}`,
            content: `逾期未收节点｜合同 ${m.contract_no || `#${m.contract_id}`}｜客户：${m.customer_name}｜项目：${m.project_name}｜阶段：${m.stage_name}｜应收：${fmtAmount(m.planned_amount)} 元｜约定收款日：${m.due_date}｜已逾期：${m.overdue_days} 天`,
            ref_id: m.id,
          })
        }
        for (const c of result.contracts) {
          citations.push({
            index: idx++,
            type: 'overdue',
            title: `超期未回款合同：${c.customer_name}`,
            content: `超期未回款合同｜合同 ${c.contract_no || `#${c.id}`}｜客户：${c.customer_name}｜项目：${c.project_name}｜已开票：${fmtAmount(c.invoiced_amount)} 元｜已回款：${fmtAmount(c.paid_amount)} 元｜已开票未回款：${fmtAmount(c.invoiced_unpaid)} 元｜最早发票账龄：${c.oldest_invoice_days} 天`,
            ref_id: c.id,
            source_path: c.source_ref || undefined,
          })
        }
        const cards: ChatCard[] = []
        if (result.milestones.length > 0) {
          cards.push({
            type: 'overdue_milestones',
            title: '逾期未收款节点',
            columns: MILESTONE_COLUMNS,
            rows: result.milestones as unknown as Array<Record<string, any>>,
          })
        }
        if (result.contracts.length > 0) {
          cards.push({
            type: 'overdue_contracts',
            title: '超期未回款合同',
            columns: CONTRACT_COLUMNS,
            rows: result.contracts as unknown as Array<Record<string, any>>,
          })
        }
        return {
          ok: true,
          data: {
            milestones: result.milestones,
            contracts: result.contracts,
            milestone_count: result.milestones.length,
            contract_count: result.contracts.length,
          },
          citations,
          cards,
        }
      }

      case 'search_bank_flows': {
        const where: string[] = []
        const params: Array<string | number> = []
        const search = argString(safeArgs, ['search', 'keyword', 'query', 'counterparty', 'counterpartyName'])
        if (search) {
          where.push(
            `(instr(lower(counterparty_name), lower(?)) > 0 OR instr(lower(summary), lower(?)) > 0
              OR instr(lower(account_name), lower(?)) > 0 OR instr(lower(COALESCE(tx_no, '')), lower(?)) > 0)`,
          )
          params.push(search, search, search, search)
        }
        const direction = argString(safeArgs, ['direction'])
        if (direction === 'in' || direction === 'out') {
          where.push(`direction = ?`)
          params.push(direction)
        }
        const status = argString(safeArgs, ['reconcileStatus', 'reconcile_status', 'status'])
        if (status && ['unmatched', 'matched', 'ignored'].includes(status)) {
          where.push(`reconcile_status = ?`)
          params.push(status)
        }
        const dateFrom = argDateString(safeArgs, ['dateFrom', 'date_from', 'from'])
        if (dateFrom) {
          where.push(`tx_date >= ?`)
          params.push(dateFrom)
        }
        const dateTo = argDateString(safeArgs, ['dateTo', 'date_to', 'to'])
        if (dateTo) {
          where.push(`tx_date <= ?`)
          params.push(dateTo)
        }
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 20
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
        const rows = db
          .prepare(
            `SELECT id, tx_no, account_name, direction, amount, counterparty_name, tx_date,
                    summary, reconcile_status, reconcile_type, linked_record_id, note
             FROM bank_transactions ${whereSql}
             ORDER BY tx_date DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit) as Array<Record<string, any>>
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'bank_flow',
          title: `银行流水：${r.counterparty_name} ${fmtAmount(r.amount)} 元`,
          content: `银行流水 #${r.id}｜交易日期：${r.tx_date}｜对方户名：${r.counterparty_name}｜方向：${r.direction === 'in' ? '收入' : '支出'}｜金额：${fmtAmount(r.amount)} 元｜本方账户：${r.account_name || '未填写'}｜摘要：${r.summary || '无'}｜对账状态：${r.reconcile_status}${r.tx_no ? `｜流水号：${r.tx_no}` : ''}`,
          ref_id: Number(r.id),
        }))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'bank_flow_list', title: '银行流水', columns: BANK_FLOW_COLUMNS, rows }]
            : []
        return { ok: true, data: { transactions: rows, count: rows.length }, citations, cards }
      }

      case 'search_branch_fees': {
        const where: string[] = []
        const params: Array<string | number> = []
        const search = argString(safeArgs, ['search', 'keyword', 'query', 'branchName', 'branch_name', 'branch'])
        if (search) {
          where.push(
            `(instr(lower(branch_name), lower(?)) > 0 OR instr(lower(period_label), lower(?)) > 0
              OR instr(lower(calc_rule), lower(?)) > 0)`,
          )
          params.push(search, search, search)
        }
        const periodLabel = argString(safeArgs, ['periodLabel', 'period_label', 'period'])
        if (periodLabel) {
          where.push(`period_label = ?`)
          params.push(periodLabel)
        }
        const status = argString(safeArgs, ['status'])
        if (status && ['unpaid', 'partial', 'paid', 'waived'].includes(status)) {
          where.push(`status = ?`)
          params.push(status)
        }
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 20
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
        const rows = db
          .prepare(
            `SELECT id, branch_name, period_label, contract_id, calc_rule, receivable_amount,
                    received_amount, due_date, status, note
             FROM branch_management_fees ${whereSql}
             ORDER BY period_label DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit) as Array<Record<string, any>>
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'branch_fee',
          title: `分公司管理费：${r.branch_name}（${r.period_label}）`,
          content: `分公司管理费 #${r.id}｜分公司：${r.branch_name}｜期间：${r.period_label}｜应收：${fmtAmount(r.receivable_amount)} 元｜已收：${fmtAmount(r.received_amount)} 元｜应收日期：${r.due_date || '未约定'}｜状态：${r.status}${r.calc_rule ? `｜计提规则：${r.calc_rule}` : ''}`,
          ref_id: Number(r.id),
        }))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'branch_fee_list', title: '分公司管理费', columns: BRANCH_FEE_COLUMNS, rows }]
            : []
        return { ok: true, data: { fees: rows, count: rows.length }, citations, cards }
      }

      case 'search_company_certs': {
        const today = argDateString(safeArgs, ['today']) ?? todayDateString()
        const where: string[] = []
        const params: Array<string | number> = []
        const search = argString(safeArgs, ['search', 'keyword', 'query', 'certName', 'cert_name'])
        if (search) {
          where.push(
            `(instr(lower(cert_name), lower(?)) > 0 OR instr(lower(cert_no), lower(?)) > 0
              OR instr(lower(holder_entity), lower(?)) > 0 OR instr(lower(cert_category), lower(?)) > 0)`,
          )
          params.push(search, search, search, search)
        }
        const category = argString(safeArgs, ['category', 'certCategory', 'cert_category'])
        if (category) {
          where.push(`instr(lower(cert_category), lower(?)) > 0`)
          params.push(category)
        }
        const status = argString(safeArgs, ['status'])
        if (status && ['active', 'renewing', 'expired', 'archived'].includes(status)) {
          where.push(`status = ?`)
          params.push(status)
        }
        const withinDays = argInt(safeArgs, ['withinDays', 'within_days'], 0, 3650)
        if (withinDays !== undefined) {
          where.push(`expire_date != '' AND julianday(expire_date) - julianday(?) <= ?`)
          params.push(today, withinDays)
        }
        const includeHistCert = argBool(safeArgs, ['includeHistorical', 'include_historical']) === true || /(旧版|老版|历史|历年|换证前|上一版)/.test(search ?? '')
        if (!includeHistCert) {
          where.push(`COALESCE(is_latest, 1) = 1`)
        }
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 50
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
        const rawRows = db
          .prepare(
            `SELECT id, cert_name, cert_category, cert_no, holder_entity, issue_date, expire_date,
                    remind_days, status, version_group_id, version_label, is_latest, note
             FROM company_certs ${whereSql}
             ORDER BY (expire_date = '') ASC, expire_date ASC, id ASC LIMIT ?`,
          )
          .all(...params, limit) as Array<Record<string, any>>
        const rows: Array<Record<string, any>> = rawRows.map((r) => ({
          ...r,
          days_left: r.expire_date ? daysBetween(today, String(r.expire_date)) : null,
        }))
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'company_cert',
          title: `公司资质：${r.cert_name}`,
          content: `公司资质证书 #${r.id}｜名称：${r.cert_name}｜类别：${r.cert_category}｜编号：${r.cert_no || '未填写'}｜持有人：${r.holder_entity || '未填写'}｜有效期至：${r.expire_date || '未填写'}${r.days_left === null ? '' : `（剩余 ${r.days_left} 天）`}｜状态：${r.status}`,
          ref_id: Number(r.id),
        }))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'company_cert_list', title: '公司资质证书', columns: COMPANY_CERT_COLUMNS, rows }]
            : []
        return { ok: true, data: { certs: rows, count: rows.length }, citations, cards }
      }

      case 'search_registered_staff': {
        const today = argDateString(safeArgs, ['today']) ?? todayDateString()
        const where: string[] = []
        const params: Array<string | number> = []
        const search = argString(safeArgs, ['search', 'keyword', 'query', 'personName', 'person_name', 'name'])
        if (search) {
          where.push(
            `(instr(lower(person_name), lower(?)) > 0 OR instr(lower(specialty), lower(?)) > 0
              OR instr(lower(cert_no), lower(?)) > 0 OR instr(lower(reg_unit), lower(?)) > 0)`,
          )
          params.push(search, search, search, search)
        }
        const specialty = argString(safeArgs, ['specialty'])
        if (specialty) {
          where.push(`instr(lower(specialty), lower(?)) > 0`)
          params.push(specialty)
        }
        const status = argString(safeArgs, ['status'])
        if (status && ['active', 'renewing', 'inactive'].includes(status)) {
          where.push(`status = ?`)
          params.push(status)
        }
        const includeHistStaff = argBool(safeArgs, ['includeHistorical', 'include_historical']) === true || /(旧版|老版|历史|历年|换证前|上一版)/.test(search ?? '')
        if (!includeHistStaff) {
          where.push(`COALESCE(is_latest, 1) = 1`)
        }
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 50
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
        // 只选出脱敏字段：绝不查询、不返回完整身份证号
        const rawRows = db
          .prepare(
            `SELECT id, person_name, id_card_masked, specialty, cert_no, reg_unit,
                    social_security_status, contract_start, contract_end, continuing_edu_due, status,
                    version_group_id, version_label, is_latest, note
             FROM registered_staff ${whereSql}
             ORDER BY (contract_end = '') ASC, contract_end ASC, id ASC LIMIT ?`,
          )
          .all(...params, limit) as Array<Record<string, any>>
        const rows: Array<Record<string, any>> = rawRows.map((r) => ({
          ...r,
          days_left: r.contract_end ? daysBetween(today, String(r.contract_end)) : null,
        }))
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'registered_staff',
          title: `注册人员：${r.person_name}（${r.specialty}）`,
          content: `注册人员 #${r.id}｜姓名：${r.person_name}｜身份证（脱敏）：${r.id_card_masked || '未填写'}｜专业：${r.specialty}｜注册证书号：${r.cert_no || '未填写'}｜注册单位：${r.reg_unit || '未填写'}｜合同到期：${r.contract_end || '未填写'}${r.days_left === null ? '' : `（剩余 ${r.days_left} 天）`}｜状态：${r.status}`,
          ref_id: Number(r.id),
        }))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'registered_staff_list', title: '注册人员', columns: REGISTERED_STAFF_COLUMNS, rows }]
            : []
        return { ok: true, data: { staff: rows, count: rows.length }, citations, cards }
      }

      case 'search_employees': {
        const today = argDateString(safeArgs, ['today']) ?? todayDateString()
        const where: string[] = []
        const params: Array<string | number> = []
        const search = argString(safeArgs, ['search', 'keyword', 'query', 'name', 'empName', 'emp_name'])
        if (search) {
          where.push(
            `(instr(lower(emp_name), lower(?)) > 0 OR instr(lower(job_title), lower(?)) > 0
              OR instr(lower(department_code), lower(?)) > 0)`,
          )
          params.push(search, search, search)
        }
        const deptCode = argString(safeArgs, ['departmentCode', 'department_code', 'department'])
        if (deptCode) {
          where.push(`instr(lower(department_code), lower(?)) > 0`)
          params.push(deptCode)
        }
        const status = argString(safeArgs, ['status'])
        if (status && ['active', 'probation', 'resigned'].includes(status)) {
          where.push(`status = ?`)
          params.push(status)
        }
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 50
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
        const rawRows = db
          .prepare(
            `SELECT id, emp_name, department_code, job_title, hire_date, probation_end,
                    contract_start, contract_end, status, note
             FROM employees ${whereSql}
             ORDER BY (contract_end = '') ASC, contract_end ASC, id ASC LIMIT ?`,
          )
          .all(...params, limit) as Array<Record<string, any>>
        const rows: Array<Record<string, any>> = rawRows.map((r) => ({
          ...r,
          days_left: r.contract_end ? daysBetween(today, String(r.contract_end)) : null,
        }))
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'employee',
          title: `员工：${r.emp_name}`,
          content: `员工 #${r.id}｜姓名：${r.emp_name}｜部门：${r.department_code || '未填写'}｜岗位：${r.job_title || '未填写'}｜入职：${r.hire_date || '未填写'}｜试用期至：${r.probation_end || '未填写'}｜合同到期：${r.contract_end || '未填写'}${r.days_left === null ? '' : `（剩余 ${r.days_left} 天）`}｜状态：${r.status}`,
          ref_id: Number(r.id),
        }))
        const cards: ChatCard[] =
          rows.length > 0
            ? [{ type: 'employee_list', title: '员工花名册', columns: EMPLOYEE_COLUMNS, rows }]
            : []
        return { ok: true, data: { employees: rows, count: rows.length }, citations, cards }
      }

      case 'list_all_expirations': {
        const today = argDateString(safeArgs, ['today']) ?? todayDateString()
        const withinDays = argInt(safeArgs, ['withinDays', 'within_days'], 0, 3650) ?? 60
        const limit = argInt(safeArgs, ['limit'], 1, 200) ?? 50

        const canSeeStaff = hasDepartmentPlugin(db, user, 'registered_staff')
        const canSeeCerts = hasDepartmentPlugin(db, user, 'company_certs')
        const canSeeEmp = canUseEmployeeData && hasDepartmentPlugin(db, user, 'employees')
        const staffRows = canSeeStaff
          ? (db
              .prepare(
                `SELECT id, person_name, specialty, contract_end FROM registered_staff
                 WHERE status IN ('active','renewing') AND contract_end != ''
                   AND julianday(contract_end) - julianday(?) <= ?
                 ORDER BY contract_end ASC, id ASC LIMIT ?`,
              )
              .all(today, withinDays, limit) as Array<Record<string, any>>)
          : []
        const certRows = canSeeCerts
          ? (db
              .prepare(
                `SELECT id, cert_name, cert_category, holder_entity, expire_date FROM company_certs
                 WHERE status IN ('active','renewing') AND expire_date != ''
                   AND julianday(expire_date) - julianday(?) <= ?
                 ORDER BY expire_date ASC, id ASC LIMIT ?`,
              )
              .all(today, withinDays, limit) as Array<Record<string, any>>)
          : []
        const employeeRows = canSeeEmp
          ? (db
              .prepare(
                `SELECT id, emp_name, department_code, contract_end FROM employees
                 WHERE status IN ('active','probation') AND contract_end != ''
                   AND julianday(contract_end) - julianday(?) <= ?
                 ORDER BY contract_end ASC, id ASC LIMIT ?`,
              )
              .all(today, withinDays, limit) as Array<Record<string, any>>)
          : []
        const milestoneRows = canViewFinance
          ? (db
              .prepare(
                `SELECT m.id AS id, m.contract_id AS contract_id, m.stage_name AS stage_name,
                        m.planned_amount AS planned_amount, m.due_date AS due_date,
                        c.contract_no AS contract_no, c.customer_name AS customer_name
                 FROM contract_milestones m
                 JOIN contracts c ON c.id = m.contract_id
                 WHERE m.status = 'pending' AND m.due_date != '' AND m.due_date < ?
                 ORDER BY m.due_date ASC, m.id ASC LIMIT ?`,
              )
              .all(today, limit) as Array<Record<string, any>>)
          : []
        let agingDays = 60
        try {
          const row = db.prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`).get() as
            | { ar_aging_alert_days?: number }
            | undefined
          const v = Number(row?.ar_aging_alert_days)
          if (Number.isFinite(v) && v > 0) agingDays = Math.floor(v)
        } catch {
          /* 取默认账龄阈值 */
        }
        const receivableRows = canViewFinance
          ? (db
              .prepare(
                `SELECT id, contract_no, customer_name, project_name, invoiced_unpaid, oldest_invoice_days
                 FROM v_contract_progress
                 WHERE invoiced_unpaid > 0 AND oldest_invoice_days >= ?
                 ORDER BY oldest_invoice_days DESC, id ASC LIMIT ?`,
              )
              .all(agingDays, limit) as Array<Record<string, any>>)
          : []
        const legacyRows = listExpirations(db, { withinDays, today, limit })

        const items: Array<Record<string, any>> = []
        for (const r of staffRows) {
          items.push({
            category: 'registered_staff',
            target_name: r.person_name,
            detail: `注册人员（${r.specialty}）合同到期`,
            due_date: r.contract_end,
            days_left: daysBetween(today, String(r.contract_end)),
            status: 'active',
            ref_id: Number(r.id),
          })
        }
        for (const r of certRows) {
          items.push({
            category: 'company_certs',
            target_name: r.cert_name,
            detail: `公司资质（${r.cert_category}）有效期`,
            due_date: r.expire_date,
            days_left: daysBetween(today, String(r.expire_date)),
            status: 'active',
            ref_id: Number(r.id),
          })
        }
        for (const r of employeeRows) {
          items.push({
            category: 'employees',
            target_name: r.emp_name,
            detail: `员工（${r.department_code || '未填写部门'}）合同到期`,
            due_date: r.contract_end,
            days_left: daysBetween(today, String(r.contract_end)),
            status: 'active',
            ref_id: Number(r.id),
          })
        }
        for (const r of milestoneRows) {
          const overdue = daysBetween(String(r.due_date), today)
          items.push({
            category: 'contract_milestones',
            target_name: `${r.customer_name} / ${r.stage_name}`,
            detail: `逾期收款节点（合同 ${r.contract_no || `#${r.contract_id}`}，应收 ${fmtAmount(r.planned_amount)} 元）`,
            due_date: r.due_date,
            days_left: overdue === null ? null : -overdue,
            status: 'overdue',
            ref_id: Number(r.id),
          })
        }
        for (const r of receivableRows) {
          items.push({
            category: 'invoiced_unpaid',
            target_name: `${r.customer_name} / ${r.project_name}`,
            detail: `超期未回款合同 ${r.contract_no || `#${r.id}`}（已开票未回款 ${fmtAmount(r.invoiced_unpaid)} 元，最早发票账龄 ${r.oldest_invoice_days} 天）`,
            due_date: '',
            days_left: null,
            status: 'overdue',
            ref_id: Number(r.id),
          })
        }
        for (const r of legacyRows) {
          items.push({
            category: 'expirations',
            target_name: r.target_name,
            detail: `到期台账（${r.category}）`,
            due_date: r.expire_date,
            days_left: Number(r.days_left),
            status: r.status,
            ref_id: Number(r.id),
          })
        }

        const citations: Citation[] = items.slice(0, limit).map((it, i) => ({
          index: i + 1,
          type: 'expiration',
          title: `到期/逾期：${it.target_name}`,
          content: `类别：${it.category}｜对象：${it.target_name}｜说明：${it.detail}｜日期：${it.due_date || '—'}｜剩余天数：${it.days_left === null ? '未知' : it.days_left}｜状态：${it.status}`,
          ref_id: Number(it.ref_id),
        }))
        const counts = {
          registered_staff: staffRows.length,
          company_certs: certRows.length,
          employees: employeeRows.length,
          contract_milestones: milestoneRows.length,
          invoiced_unpaid: receivableRows.length,
          expirations: legacyRows.length,
        }
        const cards: ChatCard[] =
          items.length > 0
            ? [
                {
                  type: 'all_expirations',
                  title: '全部到期与逾期事项',
                  columns: ALL_EXPIRATION_COLUMNS,
                  rows: items,
                },
              ]
            : []
        return {
          ok: true,
          data: { items, counts, total: items.length, within_days: withinDays },
          citations,
          cards,
        }
      }

      case 'list_custom_categories': {
        const cats = listCustomCategories(db)
        const citations: Citation[] = cats.map((c, i) => ({
          index: i + 1,
          type: 'custom_category',
          title: `业务分类：${c.name}`,
          content: `分类「${c.name}」（代码：${c.code}）｜记录数：${c.record_count ?? 0}｜来源：${c.auto_created ? 'AI自动创建' : '人工创建'}${c.description ? `｜说明：${c.description}` : ''}`,
          ref_id: c.id,
        }))
        return {
          ok: true,
          data: { categories: cats, count: cats.length },
          citations,
          cards: cats.length > 0 ? [{
            type: 'custom_category_list',
            title: '自定义业务分类',
            columns: [
              { key: 'name', label: '分类名称' },
              { key: 'code', label: '代码' },
              { key: 'record_count', label: '记录数' },
            ],
            rows: cats,
          }] : [],
        }
      }

      case 'search_custom_records': {
        const category = argString(safeArgs, ['category', 'category_code', 'categoryCode'])
        const search = argString(safeArgs, ['search', 'keyword', 'query'])
        const limit = argInt(safeArgs, ['limit'], 1, 100) ?? 30
        const rows = listCustomRecords(db, { category_code: category, search, limit })
        const citations: Citation[] = rows.map((r, i) => ({
          index: i + 1,
          type: 'custom_record',
          title: `${r.category_name || r.category_code}：${r.title}`,
          content: `自定义记录 #${r.id}｜分类：${r.category_name || r.category_code}｜标题：${r.title}${r.counterparty ? `｜对方：${r.counterparty}` : ''}${r.amount !== null ? `｜金额：${fmtAmount(r.amount)} 元` : ''}${r.record_date ? `｜日期：${r.record_date}` : ''}${r.line_items.length ? `｜明细项：${r.line_items.length} 项` : ''}${r.note ? `｜备注：${r.note}` : ''}`,
          ref_id: r.id,
        }))
        return {
          ok: true,
          data: { records: rows, count: rows.length },
          citations,
          cards: rows.length > 0 ? [{
            type: 'custom_record_list',
            title: category ? `自定义记录（${category}）` : '自定义业务记录',
            columns: [
              { key: 'category_name', label: '分类' },
              { key: 'title', label: '标题' },
              { key: 'counterparty', label: '对方' },
              { key: 'amount', label: '金额' },
              { key: 'record_date', label: '日期' },
              { key: 'note', label: '备注' },
            ],
            rows,
          }] : [],
        }
      }

      case 'search_deposits': {
        const res = listDeposits(db, {
          search: argString(safeArgs, ['search', 'keyword', 'query']),
          onlyUnreturned: argBool(safeArgs, ['onlyUnreturned', 'only_unreturned']),
          onlyOverdue: argBool(safeArgs, ['onlyOverdue', 'only_overdue']),
          depositType: argString(safeArgs, ['depositType', 'deposit_type']),
          limit: argInt(safeArgs, ['limit'], 1, 100) ?? 30,
        })
        const citations: Citation[] = res.items.map((d, i) => ({
          index: i + 1,
          type: 'deposit',
          title: `${d.deposit_type}：${d.project_name}`,
          content: `${d.deposit_type} #${d.id}｜项目：${d.project_name}｜收款方：${d.payee_name}｜缴纳：${fmtAmount(d.paid_amount)} 元｜已退：${fmtAmount(d.returned_amount)} 元｜未退：${fmtAmount(d.unreturned_amount)} 元｜应退日期：${d.expected_return_date || '未约定'}｜状态：${d.status}${d.is_overdue ? `（已逾期 ${d.overdue_days} 天）` : ''}`,
          ref_id: d.id,
          source_path: d.paid_source_ref || undefined,
        }))
        return {
          ok: true,
          data: { items: res.items, kpis: res.kpis, count: res.items.length },
          citations,
          cards: res.items.length > 0 ? [{
            type: 'deposit_list',
            title: '保证金与押金台账',
            columns: [
              { key: 'deposit_type', label: '类型' },
              { key: 'project_name', label: '项目' },
              { key: 'payee_name', label: '收款方' },
              { key: 'paid_amount', label: '缴纳金额' },
              { key: 'unreturned_amount', label: '未退金额' },
              { key: 'expected_return_date', label: '应退日期' },
              { key: 'status', label: '状态' },
            ],
            rows: res.items,
          }] : [],
        }
      }

      case 'search_project_tracks': {
        const items = listProjectTracksEnriched(db, user, {
          search: argString(safeArgs, ['search', 'keyword', 'query']),
          status: argString(safeArgs, ['status']),
          limit: argInt(safeArgs, ['limit'], 1, 100) ?? 30,
        })
        const citations: Citation[] = items.map((p, i) => ({
          index: i + 1,
          type: 'project_track',
          title: `项目跟进：${p.project_name}`,
          content: `项目：${p.project_name}｜阶段：${p.stage}｜进度：${p.progress_pct}%｜状态：${p.status}${p.client_name ? `｜甲方：${p.client_name}` : ''}${p.lead_owner ? `｜负责人：${p.lead_owner}` : ''}｜变更次数：${p.change_count}${p.latest_change_summary ? `｜最新变更：${p.latest_change_summary}` : ''}${p.staffing_summary ? `｜人员：${p.staffing_summary}` : ''}${p.contract_amount !== undefined ? `｜合同额：${fmtAmount(p.contract_amount)} 元` : ''}`,
          ref_id: p.id || undefined,
          source_path: p.source_ref || undefined,
        }))
        return {
          ok: true,
          data: { items, count: items.length },
          citations,
          cards: items.length > 0 ? [{
            type: 'project_track_list',
            title: '项目持续跟进',
            columns: [
              { key: 'project_name', label: '项目名称' },
              { key: 'stage', label: '阶段' },
              { key: 'progress_pct', label: '进度%' },
              { key: 'change_count', label: '变更次数' },
              { key: 'latest_change_summary', label: '最新变更' },
              { key: 'staffing_summary', label: '人员/分包' },
            ],
            rows: items,
          }] : [],
        }
      }

      case 'get_project_tree': {
        const projectName = argString(safeArgs, ['projectName', 'project_name'])
        const search = argString(safeArgs, ['search', 'keyword', 'query'])
        const projectId = argInt(safeArgs, ['projectId', 'project_id', 'id'], 1, Number.MAX_SAFE_INTEGER)
        const trees: ProjectTreeDetail[] = []
        if (projectId || projectName) {
          const single = getProjectTree(db, user, { projectId, projectName })
          if (single) trees.push(single)
        }
        if (trees.length === 0) {
          const summaries = listProjectTrees(db, user, {
            search: search || projectName,
            limit: argInt(safeArgs, ['limit'], 1, 20) ?? 10,
          })
          for (const s of summaries) {
            const full = getProjectTree(
              db,
              user,
              s.project_id > 0 ? { projectId: s.project_id } : { projectName: s.project_name },
            )
            if (full) trees.push(full)
          }
        }
        if (trees.length === 0 && (search || projectName)) {
          const suggested = suggestProjectsForText(db, user, {
            projectName: search || projectName,
            limit: argInt(safeArgs, ['limit'], 1, 5) ?? 3,
          })
          for (const sg of suggested) {
            const full = getProjectTree(db, user, { projectId: sg.project_id })
            if (full) trees.push(full)
          }
        }
        const citations: Citation[] = trees.map((t, i) => {
          const parts = [`项目报价树：${t.project_name}`]
          if (t.client_name) parts.push(`甲方：${t.client_name}`)
          if (t.aliases && t.aliases.length > 0) {
            parts.push(`别名：${t.aliases.map((a) => a.alias_name).join('、')}`)
          }
          if (t.latest_client_quote !== null) parts.push(`最新甲方报价：${fmtAmount(t.latest_client_quote)} 元`)
          if (t.final_deal_amount !== null) parts.push(`最终成交价：${fmtAmount(t.final_deal_amount)} 元`)
          if (t.can_view_finance && t.subcontract_total !== null) {
            parts.push(`分包总价：${fmtAmount(t.subcontract_total)} 元（${t.vendor_count ?? 0} 家/人）`)
            if (t.margin !== null) parts.push(`预估毛利：${fmtAmount(t.margin)} 元`)
            if (t.linked_contracts && t.linked_contracts.length > 0) {
              parts.push(`关联合同：${t.linked_contracts.length} 份`)
            }
            if (t.linked_invoices && t.linked_invoices.length > 0) {
              parts.push(`销项发票：${fmtAmount(t.output_invoice_total ?? 0)} 元｜进项分包发票：${fmtAmount(t.input_invoice_total ?? 0)} 元`)
            }
            for (const g of t.subcontract_groups) {
              parts.push(`分包-${g.party_name}${g.specialty ? `(${g.specialty})` : ''}：${fmtAmount(g.effective_amount)} 元/${g.round_count}轮${g.cycle_label ? `/${g.cycle_label}` : ''}`)
            }
          }
          parts.push(`报价与修订总轮次：${t.revision_count}`)
          return {
            index: i + 1,
            type: 'project_tree',
            title: `报价树：${t.project_name}`,
            content: parts.join('｜'),
            ref_id: t.project_id || undefined,
          }
        })
        const cols = [
          { key: 'project_name', label: '项目名称' },
          { key: 'client_name', label: '甲方' },
          { key: 'latest_client_quote', label: '最新报价' },
          { key: 'final_deal_amount', label: '最终成交价' },
          ...(canViewFinance
            ? [
                { key: 'subcontract_total', label: '分包总价' },
                { key: 'margin', label: '预估毛利' },
                { key: 'vendor_count', label: '分包人数' },
              ]
            : []),
          { key: 'latest_cycle', label: '周期' },
          { key: 'revision_count', label: '轮次' },
        ]
        const cards: ChatCard[] =
          trees.length > 0
            ? [{ type: 'project_tree_list', title: '项目报价与分包树', columns: cols, rows: trees }]
            : []
        return { ok: true, data: { items: trees, count: trees.length }, citations, cards }
      }

      default:
        return { ok: false, error: '不支持的查询工具；仅支持台账与知识库查询' }
    }
  } catch (err: any) {
    return { ok: false, error: `查询失败：${String(err?.message ?? err)}` }
  }
}

// ==================== 对话辅助：会话 / 标题 / 历史 / 事件 ====================

const SESSION_TITLE_DEFAULT = '新对话'

function ensureSession(db: Db, user: AuthUser, sessionId: number | null | undefined, now: number): number {
  if (typeof sessionId === 'number' && Number.isInteger(sessionId) && sessionId > 0) {
    const row = db.prepare(`SELECT id, user_id FROM chat_sessions WHERE id = ?`).get(sessionId) as
      | { id: number; user_id: number }
      | undefined
    if (row && Number(row.user_id) === Number(user.id)) return Number(row.id)
  }
  const info = db
    .prepare(
      `INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (?, ?, ?, ?)`,
    )
    .run(user.id, SESSION_TITLE_DEFAULT, now, now)
  return Number(info.lastInsertRowid)
}

function loadHistoryRows(db: Db, sessionId: number, maxRounds: number): Array<{ role: string; content: string }> {
  const limit = Math.max(1, Math.min(20, Math.floor(maxRounds))) * 2
  const rows = db
    .prepare(
      `SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(sessionId, limit) as Array<{ role: string; content: string }>
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }))
}

function updateSessionTitleIfNeeded(db: Db, sessionId: number, titleSeed: string, now: number): void {
  const row = db.prepare(`SELECT title FROM chat_sessions WHERE id = ?`).get(sessionId) as
    | { title: string }
    | undefined
  if (!row) return
  const current = String(row.title ?? '').trim()
  if (current && current !== SESSION_TITLE_DEFAULT) {
    db.prepare(`UPDATE chat_sessions SET updated_at = ? WHERE id = ?`).run(now, sessionId)
    return
  }
  const seed = String(titleSeed ?? '').replace(/\s+/g, ' ').trim()
  const title = (seed || SESSION_TITLE_DEFAULT).slice(0, 30)
  db.prepare(`UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?`).run(title, now, sessionId)
}

function insertChatMessage(
  db: Db,
  input: {
    sessionId: number
    role: 'user' | 'assistant'
    content: string
    citations?: any[]
    cards?: any[]
    draftId?: number | null
    now: number
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO chat_messages (session_id, role, content, citations_json, cards_json, draft_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.sessionId,
      input.role,
      input.content,
      JSON.stringify(input.citations ?? []),
      JSON.stringify(input.cards ?? []),
      input.draftId ?? null,
      input.now,
    )
  db.prepare(`UPDATE chat_sessions SET updated_at = ? WHERE id = ?`).run(input.now, input.sessionId)
  return Number(info.lastInsertRowid)
}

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
  project_quote_entry: '项目报价树记录',
}

// ==================== 离线启发式：录入意图识别与工具路由 ====================

const STRONG_INGEST_RE = /(帮我|请)?\s*(录入|登记|记录一下|记一下|记下来|记录进去|记进去|录进去|写进去|补录|帮我记|建档|新建|新增|添加|保存)\s*(一条|一下|下)?/
const MEDIUM_INGEST_RE =
  /(开了|开具|收到|已收|签了|签订了|支付了|付了|转了).{0,14}(发票|货款|款项|款|合同|定金|预付款|尾款)|报价单[:：]?|开票给|录入系统|入账/

const FINAL_DEAL_INTENT_RE =
  /(最终[成报]?交?价|最终价格|成交价|定标价|中标价|敲定[了的]?价[格钱]?|甲方最终|甲方成交|谈妥价|合同定[价标]|确认成交|价格定在)/
const RECORD_INTO_RE =
  /(记录进去|记进去|录进去|写进去|填进去|补录进|更新进|更新到|记到.{0,8}里|记录一下|记一下|记下来|登记|录入|补录|追加|更新.{0,6}价)/
const PROJECT_SUB_QUOTE_RE = /(分包[报单]?价|委外[报单]?价|外包[报单]?价|分包费用|分包给)/
const SUBCONTRACT_INDIVIDUAL_RE = /(委外|个人分包|外请|画图人员)/
const SUBCONTRACT_ENTRY_RE = /(分包|委外|外包|个人分包|外请|画图人员)/
const PROJECT_ENTRY_NON_QUOTE_RE = /(发票|开票|进项票|销项票|回款|收款|付款|到账)/
const SPECIALTY_RE = /(建筑|结构|机电|暖通|给排水|电气|幕墙|景观|预算|室内|照明|造价|施工图|方案)/
const PROJECT_CLIENT_QUOTE_RE = /(报给甲方|给甲方的?报价|甲方报价|报给客户|客户报价)/
const PROJECT_TREE_QUERY_RE =
  /(报价树|分包报价|分包多少钱|分包总价|分包费用|最终成交价|成交价是多少|毛利|多轮报价)/

const PQ_SOURCE_LABEL: Record<string, string> = {
  project_track: '项目跟进',
  entry: '报价树',
  quote: '报价台账',
  subcontract: '分包台账',
  pending_draft: '近期草稿',
  alias: '项目别名',
  suggest: '智能相似匹配',
}

interface ParsedProjectQuoteUpdate {
  side: 'client' | 'subcontract'
  kind: 'quote' | 'revision' | 'final_deal'
  amount: number | null
  cycle_days: number | null
  period_text: string
  tax_note: string
  party_name: string
  specialty: string
  subcontract_type?: 'individual'
  agreement_type?: 'agreement' | 'contract' | 'none'
}

function parseAgreementType(text: string): 'agreement' | 'contract' | 'none' | '' {
  const t = String(text ?? '')
  if (/(协定|口头|协议)/.test(t)) return 'agreement'
  if (/(无合同|没签合同|没有合同|未签合同)/.test(t)) return 'none'
  if (/(签合同|有合同|已签合同|正式合同)/.test(t)) return 'contract'
  return ''
}

function parseQuoteAmount(text: string, allowBareNumber = false): number | null {
  const s = String(text ?? '').replace(/[,，]/g, '')
  const wan = /(\d+(?:\.\d+)?)\s*万(?:元)?/.exec(s)
  if (wan) {
    const n = Number(wan[1]) * 10000
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
  }
  const yuan = /(\d+(?:\.\d+)?)\s*(?:元|块)/.exec(s)
  if (yuan) {
    const n = Number(yuan[1])
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
  }
  const bare = /(?:价格|金额|成交价|最终价|报价|定在|改为|改成|是|为)\s*[:：]?\s*(\d{3,}(?:\.\d+)?)(?!\s*(?:天|日|周|月|年|号|期|轮|%))/.exec(s)
  if (bare) {
    const n = Number(bare[1])
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
  }
  if (allowBareNumber) {
    const stand = /(?:^|[\s，,；;])(\d{3,}(?:\.\d+)?)(?!\s*(?:年|天|日|周|月|号|期|轮|%|-|\/))(?=$|[\s，,。；;])/.exec(s)
    if (stand) {
      const n = Number(stand[1])
      if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
    }
  }
  return null
}

function parseQuoteCycle(text: string): { cycle_days: number | null; period_text: string } {
  const s = String(text ?? '')
  const dayM = /(\d{1,4})\s*(?:天|日|工作日)/.exec(s)
  if (dayM) return { cycle_days: Number(dayM[1]), period_text: dayM[0].replace(/\s+/g, '') }
  const wkM = /(\d{1,3})\s*(?:个)?(?:周|星期)/.exec(s)
  if (wkM) return { cycle_days: Number(wkM[1]) * 7, period_text: wkM[0].replace(/\s+/g, '') }
  const moM = /(\d{1,2})\s*(?:个)?月/.exec(s)
  if (moM) return { cycle_days: Number(moM[1]) * 30, period_text: moM[0].replace(/\s+/g, '') }
  return { cycle_days: null, period_text: '' }
}

function parseQuoteTaxNote(text: string): string {
  const m = /(含税\s*\d+%?|不含税|未税|专票|普票)/.exec(String(text ?? ''))
  return m ? m[1].replace(/\s+/g, '') : ''
}

function parseProjectQuoteUpdateIntent(text: string, forceEntry = false): ParsedProjectQuoteUpdate | null {
  const t = String(text ?? '').trim()
  if (!t) return null
  const isFinal = FINAL_DEAL_INTENT_RE.test(t)
  const isRecord = RECORD_INTO_RE.test(t)
  const isSub = PROJECT_SUB_QUOTE_RE.test(t)
  const isSubEntry = SUBCONTRACT_ENTRY_RE.test(t)
  const isClient = PROJECT_CLIENT_QUOTE_RE.test(t)
  if (forceEntry) {
    const matchedEntry =
      isFinal ||
      isSub ||
      isClient ||
      (isSubEntry && !PROJECT_ENTRY_NON_QUOTE_RE.test(t))
    if (!matchedEntry) return null
  } else {
    const isPureQuery = /(多少|是多少|几轮|有哪些|哪些|查一下|查询|看一下|列出|汇总|统计|[？?]$)/.test(t) && !isRecord
    if (isPureQuery) return null
    if (!((isFinal && (isRecord || parseQuoteAmount(t) !== null || t.includes('把甲方'))) || (isRecord && (isSub || isClient)))) {
      return null
    }
  }
  const side: 'client' | 'subcontract' = (isSub || (forceEntry && isSubEntry)) && !isFinal ? 'subcontract' : 'client'
  const kind: 'quote' | 'revision' | 'final_deal' = isFinal
    ? 'final_deal'
    : /(修改|调整|改价|重新报价|修订|第[一二三四五六七八九十\d]+轮|[二三四五]轮)/.test(t)
      ? 'revision'
      : 'quote'
  const amount = parseQuoteAmount(t, forceEntry)
  const cycle = parseQuoteCycle(t)
  const tax_note = parseQuoteTaxNote(t)
  let party_name = ''
  if (side === 'subcontract') {
    const baseT = t.replace(/^(?:请|帮我|麻烦)\s*/, '').replace(/^(?:记一笔|记录一下|记一下|录入|登记)\s*[:：]?\s*/, '')
    const pm = /(?:分包给|委外给|外包给|外请)\s*([^\s，,。：:]+)/.exec(baseT)
    if (pm && !/^(画图人员|个人|设计人员|人员)/.test(pm[1].trim())) {
      party_name = pm[1].trim()
    } else {
      const pBefore = /(?:^|[\s，,])([\u4e00-\u9fa5A-Za-z0-9]{2,12})(?=\s*(?:委外|个人分包|外请|画图人员|分包|外包))/.exec(baseT)
      if (pBefore && !/(项目|工程|改造|园区|大厦|中心|医院|学校|广场|道路|桥梁)$/.test(pBefore[1])) {
        party_name = pBefore[1].trim()
      } else {
        const pRole = /(?:^|[\s，,])([\u4e00-\u9fa5]{1,3}(?:工|总|师|师傅|老板|先生|女士))(?=[\s，,。]|$)/.exec(baseT)
        if (pRole) party_name = pRole[1].trim()
      }
    }
  }
  const specM = SPECIALTY_RE.exec(t)
  const agreement = parseAgreementType(t)
  const result: ParsedProjectQuoteUpdate = {
    side,
    kind,
    amount,
    cycle_days: cycle.cycle_days,
    period_text: cycle.period_text,
    tax_note,
    party_name,
    specialty: side === 'subcontract' && specM ? specM[1] : '',
  }
  if (side === 'subcontract' && SUBCONTRACT_INDIVIDUAL_RE.test(t)) {
    result.subcontract_type = 'individual'
  }
  if (agreement) {
    result.agreement_type = agreement
  }
  return result
}

function buildProjectQuoteConfirmCard(payload: Record<string, any>): ChatCard {
  const kindLabel =
    payload.kind === 'final_deal' ? '最终成交价' : payload.kind === 'revision' ? '报价修订' : '报价记录'
  const sideLabel = payload.side === 'subcontract' ? '分包' : '甲方'
  const srcText = Array.isArray(payload.matched_sources) && payload.matched_sources.length
    ? payload.matched_sources.map((s: string) => PQ_SOURCE_LABEL[s] || s).join('、')
    : '待建新项目'
  return {
    type: 'project_quote_confirm',
    title: `待确认写入项目报价树（${sideLabel}${kindLabel}）`,
    columns: [
      { key: 'project_name', label: '项目名称' },
      { key: 'side_label', label: '报价方' },
      { key: 'party_name', label: '对象/分包人' },
      { key: 'amount_text', label: '金额' },
      { key: 'cycle_label', label: '周期' },
      { key: 'source_label', label: '匹配来源' },
    ],
    rows: [
      {
        project_name: payload.project_name || '未识别项目',
        side_label: `${sideLabel}·${kindLabel}`,
        party_name: payload.party_name || (payload.side === 'client' ? '甲方' : '待补充'),
        amount_text: payload.amount !== null && payload.amount !== undefined ? `${fmtAmount(payload.amount)} 元` : '待补充金额',
        cycle_label: payload.period_text || (payload.cycle_days ? `${payload.cycle_days}天` : '-'),
        source_label: srcText,
      },
    ],
    detail: payload,
  }
}

function extractFallbackProjectName(
  text: string,
  partyName = '',
  side: 'client' | 'subcontract' = 'client',
): string {
  let cleaned = String(text ?? '')
    .replace(/^(?:请|帮我|麻烦)\s*/, '')
    .replace(/^(?:记一笔|记录一下|记一下|录入|登记)\s*[:：]?\s*/, '')
    .replace(/\s*(?:把)?(?:甲方)?(?:最终[成报]?交?价|最终价格|成交价|定标价|中标价|分包报价|委外报价|外包报价|分包给|委外给|外包给|报给甲方).*$/i, '')
    .replace(/[，,。：:\s]+$/g, '')
    .trim()
  if (side === 'subcontract') {
    cleaned = cleaned.replace(/\s*(?:委外|个人分包|外请|画图人员|分包|外包).*$/, '').trim()
    if (partyName) {
      if (cleaned === partyName) return ''
      const escaped = partyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      cleaned = cleaned.replace(new RegExp(`\\s*${escaped}$`), '').trim()
    }
  }
  return cleaned.length >= 2 && cleaned.length <= 40 ? cleaned : ''
}

function detectIngestIntent(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  if (/^(请|麻烦)?\s*(帮我)?\s*(查|检索|搜索|列出|统计|汇总|看看|显示|有哪些)/.test(t)) return false
  const hasQueryMarker = /(有哪些|哪些|多少|汇总|统计|明细|详情|列表|情况|怎么|如何|为什么|吗[？?]?|[？?])/.test(t)
  if (STRONG_INGEST_RE.test(t)) {
    // "记一下...有哪些" 更像查询
    if (hasQueryMarker && !/(录入|登记|入账|新建|新增|建档|添加)/.test(t)) return false
    return true
  }
  return MEDIUM_INGEST_RE.test(t) && !hasQueryMarker
}

interface HeuristicRoute {
  tool: string
  args: Record<string, any>
}

const AGENT_TASK_RE =
  /(帮我|请|麻烦)?\s*(安排|规划|制定|梳理|拆解|排期|起草|写一封|写一份|写个|撰写|润色|改写|翻译|头脑风暴|整理待办|做个计划|出个方案|写周报|写纪要|跟进计划|催款计划|拜访计划|沟通话术)/

function detectAgentTaskIntent(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  // 明确的查制度 / 查知识库事实问题仍然走 query -> search_kb
  if (/知识库里|制度.*怎么规定|规定是什么/.test(t)) return false
  return AGENT_TASK_RE.test(t)
}

function buildDraftReplyText(
  label: string,
  draft: any,
  opts: { isUpdate?: boolean; updatedKeys?: string[] } = {},
): string {
  const missing: string[] = Array.isArray(draft?.missing_fields) ? draft.missing_fields : []
  const assumptions: string[] = Array.isArray(draft?.assumptions) ? draft.assumptions : []
  const warn = draft?.duplicate_warning ? `注意：${draft.duplicate_warning}。` : ''
  const parts: string[] = []
  if (opts.isUpdate) {
    const updatedText =
      opts.updatedKeys && opts.updatedKeys.length > 0
        ? `（已更新：${opts.updatedKeys.map(fieldLabel).join('、')}）`
        : ''
    parts.push(`已更新${label}草稿 #${draft.id}${updatedText}：${draft.summary}。`)
  } else {
    parts.push(`已为您生成${label}草稿（草稿 #${draft.id}）：${draft.summary}。`)
  }
  if (warn) parts.push(warn)
  if (assumptions.length > 0) parts.push(`默认补全：${assumptions.join('；')}。`)
  if (missing.length > 0) {
    parts.push(
      `还差：${missing.map(fieldLabel).join('、')}。您可以直接回复补充，或在草稿卡片中补全后再确认入库。`,
    )
  } else {
    parts.push('关键信息已齐全，您可以点击「确认入库」或直接回复「确认入库」。')
  }
  return parts.join('')
}

function resolveDepartmentName(db: Db, explicit: unknown, departmentId: number | null): string {
  const direct = typeof explicit === 'string' ? explicit.trim() : ''
  if (direct) return direct
  if (!departmentId) return ''
  try {
    const row = db.prepare(`SELECT name FROM departments WHERE id = ?`).get(departmentId) as
      | { name?: string }
      | undefined
    return String(row?.name ?? '').trim()
  } catch {
    return ''
  }
}

function heuristicRoute(question: string): HeuristicRoute {
  const q = (question ?? '').trim()
  // 1) 逾期应收
  if (/(逾期|超期|催收|拖欠)/.test(q) && /(应收|节点|回款|款项|发票|未收)/.test(q)) {
    return { tool: 'list_overdue_receivables', args: {} }
  }
  // 2) 财务汇总（跨主体）
  if (/(汇总|合计|总览|账目|对账|一共|总共)/.test(q) && /(金额|财务|合同|开票|回款|收款|账|万|元)/.test(q)) {
    const args: Record<string, any> = {}
    if (/签约主体/.test(q)) args.groupBy = 'signing_entity'
    else if (/开票主体|销售方|开票方/.test(q)) args.groupBy = 'issuer_entity'
    else if (/收款主体|收款方/.test(q)) args.groupBy = 'receiver_entity'
    else args.groupBy = 'signing_entity'
    return { tool: 'summarize_finance', args }
  }
  // 3) 到期
  if (/(到期|过期|有效期|续期|证书|资质)/.test(q)) {
    const args: Record<string, any> = {}
    const m = /(\d+)\s*天[内以内]?/.exec(q)
    if (m) args.withinDays = Number(m[1])
    else if (/即将到期|快到期/.test(q)) args.withinDays = 30
    return { tool: 'list_expirations', args }
  }
  // 4) 报价树 / 分包报价 / 最终成交价查询
  if (PROJECT_TREE_QUERY_RE.test(q)) {
    const cleaned = q
      .replace(/(帮我|请|记一笔|查一下|查询|看一下|看看|报价树|分包报价|分包多少钱|分包总价|分包费用|最终成交价|成交价是多少|毛利|多轮报价|是多少|多少钱|情况)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return { tool: 'get_project_tree', args: cleaned ? { search: cleaned } : {} }
  }
  // 4.0) 报价
  if (/报价/.test(q)) return { tool: 'search_quotes', args: {} }
  // 4.1) 保证金 / 押金
  if (/(保证金|履约保函|质保金|押金|退保)/.test(q)) {
    const args: Record<string, any> = {}
    if (/(未退|没退|未收回|未返还)/.test(q)) args.onlyUnreturned = true
    if (/(逾期|超期)/.test(q)) args.onlyOverdue = true
    return { tool: 'search_deposits', args }
  }
  // 4.2) 项目跟进 / 项目变更 / 项目进度
  if (/(项目变更|变更了几次|变更次数|项目跟进|项目进度|甲方要求|项目概况)/.test(q)) {
    const cleaned = q
      .replace(/(帮我|请|查一下|查询|看一下|有哪些|变更了几次|变更次数|项目变更|项目跟进|项目进度|进度如何|怎么样|情况)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return { tool: 'search_project_tracks', args: cleaned ? { search: cleaned } : {} }
  }
  // 5) 合同明细 / 合同台账
  const detailMatch = /(?:合同|#)\s*#?(\d+)/.exec(q)
  if (detailMatch && /(明细|详情|情况|节点|发票|回款)/.test(q)) {
    return { tool: 'get_contract_detail', args: { contractId: Number(detailMatch[1]) } }
  }
  if (/合同/.test(q)) {
    const args: Record<string, any> = {}
    if (/(逾期)/.test(q)) args.onlyOverdueMilestones = true
    if (/(未回款|已开票未收|开票未回)/.test(q)) args.onlyInvoicedUnpaid = true
    return { tool: 'search_contracts', args }
  }
  // 5.1) 银行流水 / 分公司管理费 / 公司资质 / 注册人员 / 员工花名册 / 全部到期
  if (/(银行流水|流水|对账单|收付款明细)/.test(q)) return { tool: 'search_bank_flows', args: {} }
  if (/(分公司|管理费)/.test(q)) return { tool: 'search_branch_fees', args: {} }
  if (/(公司资质|资质证书|企业证书|证照)/.test(q)) return { tool: 'search_company_certs', args: {} }
  if (/(注册人员|注册师|建造师|挂证|注册证书)/.test(q)) return { tool: 'search_registered_staff', args: {} }
  if (/(员工|花名册|入职|试用期)/.test(q)) return { tool: 'search_employees', args: {} }
  if (/(全部到期|所有到期|到期事项总览|到期与逾期)/.test(q)) {
    return { tool: 'list_all_expirations', args: {} }
  }
  // 5.2) 文件定位 / 图纸 / 后缀清单 -> 极速文件索引 search_files（0 向量调用）
  const hasContentPolicyIntent = /(条款|规定|怎么写|内容|说了什么|汇总|对比|摘要|报销标准|违约金|付款比例)/.test(q)
  const extMatch = /(?:^|[\s*])\.?(dwg|dxf|rvt|skp|psd|mp4|zip|rar|7z|pdf|docx?|xlsx?|pptx?|csv|md|txt)\b/i.exec(q)
  const hasFileLookupIntent =
    /(找|查找|搜|搜索|在哪|位置|路径|目录|文件夹|文件清单|哪些.*文件|图纸|原件|渲染图|效果图|压缩包)/.test(q)
  if (!hasContentPolicyIntent && (hasFileLookupIntent || extMatch)) {
    const ext = extMatch ? extMatch[1].toLowerCase() : undefined
    const cleaned = q
      .replace(/(帮我|请|麻烦|一下|找一下|查找|搜一下|搜索|在哪[里儿]?|路径是什么|文件夹|目录|有什么|有哪些|列出|清单|最新的?|最近修改的?|的文件|图纸)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const wantsMtime = /(最新|最近|刚改|最后修改)/.test(q)
    return {
      tool: 'search_files',
      args: {
        query: cleaned || q,
        ...(ext ? { ext } : {}),
        ...(wantsMtime ? { sortBy: 'mtime' } : {}),
      },
    }
  }
  // 6) 默认走知识库混合检索
  return { tool: 'search_kb', args: { query: q } }
}

// ==================== 离线兜底回答（只复述工具结果，绝不编造金额） ====================

const TOOL_INTRO: Record<string, string> = {
  search_contracts: '已查询合同台账，结果如下：',
  get_contract_detail: '已查询合同明细，结果如下：',
  summarize_finance: '已汇总财务数据，结果如下（金额均来自台账统计）：',
  search_quotes: '已查询报价记录，结果如下：',
  list_expirations: '已查询到期台账，结果如下：',
  list_overdue_receivables: '已查询逾期应收，结果如下：',
  search_bank_flows: '已查询银行流水，结果如下：',
  search_branch_fees: '已查询分公司管理费，结果如下：',
  search_company_certs: '已查询公司资质证书，结果如下：',
  search_registered_staff: '已查询注册人员，结果如下：',
  search_employees: '已查询员工花名册，结果如下：',
  list_all_expirations: '已汇总全部到期与逾期事项，结果如下：',
  search_files: '已检索全局文件索引，匹配文件如下：',
  search_deposits: '已查询保证金与押金台账，结果如下：',
  search_project_tracks: '已查询项目持续跟进台账，结果如下：',
  get_project_tree: '已查询项目报价与分包树，结果如下：',
  search_kb: '已检索企业知识库，相关片段如下：',
}

function buildLocalAnswer(toolName: string, citations: any[]): string {
  if (!Array.isArray(citations) || citations.length === 0) {
    return '未在台账或知识库中检索到与您的问题相关的资料，请尝试更换关键词或补充信息。'
  }
  const intro = TOOL_INTRO[toolName] || '查询结果如下：'
  const maxLen = toolName === 'search_kb' ? 220 : 500
  const lines = citations.map((c) => {
    const idx = typeof c?.index === 'number' ? c.index : 1
    return `[${idx}] ${clipText(String(c?.content ?? c?.title ?? ''), maxLen)}`
  })
  return `${intro}\n${lines.join('\n')}`
}

// ==================== 对话模式：严格知识库 / 通用办公 / 自动 ====================

export function normalizeChatMode(raw: unknown): ChatMode {
  const v = String(raw ?? '').trim().toLowerCase()
  if (v === 'general_office' || v === 'general' || v === 'office') return 'general_office'
  if (v === 'auto') return 'auto'
  return 'strict_kb'
}

function resolveSimilarityThreshold(db: Db): number {
  try {
    const row = db.prepare(`SELECT similarity_threshold FROM app_settings WHERE id = 1`).get() as
      | { similarity_threshold?: number }
      | undefined
    const v = Number(row?.similarity_threshold)
    if (Number.isFinite(v) && v > 0) return v
  } catch {
    /* 旧库缺列时用默认阈值 */
  }
  return DEFAULT_SIMILARITY_THRESHOLD
}

// 知识库检索命中的最可信相似度：精排分数（0..1）或查询向量与切片向量的余弦相似度。
// RRF 融合分只有 0.016~0.033，绝不能当相似度阈值使用；无任何相似度信号时返回 null（纯词法命中视为有依据）。
function bestKbSimilarity(db: Db, hits: any[], queryVector?: number[]): number | null {
  let best: number | null = null
  const qVec =
    Array.isArray(queryVector) && queryVector.length > 0 ? toFloat32Normalized(queryVector) : null
  const needChunkIds: number[] = []
  const seenIds = new Set<number>()
  for (const hit of Array.isArray(hits) ? hits : []) {
    const score = Number(hit?.rerank_score ?? hit?.score)
    if (Number.isFinite(score) && score >= RERANK_SIMILARITY_MIN) {
      best = best === null ? score : Math.max(best, score)
      continue
    }
    if (!qVec) continue
    const chunkId = Number(hit?.chunk_id)
    if (!Number.isInteger(chunkId) || chunkId <= 0 || seenIds.has(chunkId)) continue
    seenIds.add(chunkId)
    needChunkIds.push(chunkId)
  }
  if (qVec && needChunkIds.length > 0) {
    try {
      // 批量读取 BLOB 并直接解码为 Float32Array，避免 N+1 查询与 base64 中转
      const rows = db
        .prepare(
          `SELECT id, embedding, embed_dim FROM kb_chunks
           WHERE id IN (${needChunkIds.map(() => '?').join(', ')})
             AND embedding IS NOT NULL`,
        )
        .all(...needChunkIds) as Array<{ id: number; embedding?: Uint8Array | null; embed_dim?: number }>
      for (const row of rows) {
        if (!row.embedding) continue
        const chunkVec = blobToFloat32(row.embedding, Number(row.embed_dim))
        if (chunkVec.length !== qVec.length) continue
        const sim = dotProduct(qVec, toFloat32Normalized(chunkVec))
        if (Number.isFinite(sim)) best = best === null ? sim : Math.max(best, sim)
      }
    } catch {
      /* 查询失败时沿用已知最优分 */
    }
  }
  return best
}

function hasSearchableChunks(db: Db, allowedSpaceIds: number[]): boolean {
  const ids = Array.isArray(allowedSpaceIds)
    ? allowedSpaceIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : []
  if (ids.length === 0) return false
  try {
    const row = db
      .prepare(`SELECT 1 AS ok FROM kb_chunks WHERE space_id IN (${ids.map(() => '?').join(', ')}) LIMIT 1`)
      .get(...ids) as { ok?: number } | undefined
    return Boolean(row)
  } catch {
    return false
  }
}

// 严格模式闸门：台账有行 → 有依据；知识库命中 → 看相似度；全空（含无授权空间或无文档）→ 强制拒答。
function isGroundedInStrictMode(
  db: Db,
  toolName: string,
  citations: any[],
  data: any,
  queryVector: number[] | undefined,
  threshold: number,
): boolean {
  if (toolName !== 'search_kb') return citations.length > 0
  if (citations.length === 0) return false
  const sim = bestKbSimilarity(db, Array.isArray(data?.hits) ? data.hits : [], queryVector)
  // sim === null：没有向量/精排相似度可用（如未向量化的手写文档），词法命中即视为有依据
  return sim === null || sim >= threshold
}

// ==================== 对话主流程 ====================

export async function handleChatSend(input: ChatSendInput): Promise<ChatSendResult> {
  const { db, user } = input
  const retainEvents = input.retainEvents !== false
  const events: ChatEvent[] = []
  const emit = (event: ChatEventType, data: any): void => {
    const ev: ChatEvent = { event, data }
    if (retainEvents) events.push(ev)
    try {
      input.onEvent?.(ev)
    } catch {
      /* 客户端回调异常不影响服务端流程 */
    }
  }
  const emitStatus = (step: string, text: string): void => {
    emit('status', { step, text })
  }

  // 第一时间同步推送首个 SSE 事件（在任何会话查询 / 文件解析 / 模型调用之前）
  emitStatus('routing', '正在理解您的问题...')

  const now = Date.now()
  const today =
    typeof input.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.today.trim())
      ? input.today.trim()
      : shanghaiTodayString()

  const rawMessage = typeof input.message === 'string' ? input.message.trim() : ''
  const file = input.file && Buffer.isBuffer(input.file.buffer) ? input.file : null
  const userContent = rawMessage || (file ? `上传文件：${file.filename}` : '')

  const chatMode = normalizeChatMode(input.chatMode)
  const inputMode = normalizeInputMode(input.inputMode)
  const departmentId =
    typeof input.departmentId === 'number' && Number.isInteger(input.departmentId) && input.departmentId > 0
      ? input.departmentId
      : null
  const departmentName = resolveDepartmentName(db, input.department, departmentId)
  const pendingDraftTtlMs =
    typeof input.pendingDraftTtlMs === 'number' &&
    Number.isFinite(input.pendingDraftTtlMs) &&
    input.pendingDraftTtlMs > 0
      ? Math.floor(input.pendingDraftTtlMs)
      : DEFAULT_PENDING_DRAFT_TTL_MS
  const useDeptMemory = input.useDeptMemory !== false

  const sessionId = ensureSession(db, user, input.sessionId ?? null, now)
  const activePending = getPendingDraft(db, sessionId, now)
  const maxRounds =
    typeof input.maxHistoryRounds === 'number' && Number.isFinite(input.maxHistoryRounds)
      ? Math.max(1, Math.min(20, Math.floor(input.maxHistoryRounds)))
      : 6
  // 历史在写入本轮用户消息之前读取，保证只含最近 6 轮（12 条）上下文
  const history = loadHistoryRows(db, sessionId, maxRounds)

  insertChatMessage(db, {
    sessionId,
    role: 'user',
    content: userContent,
    now,
  })
  updateSessionTitleIfNeeded(db, sessionId, userContent, now)

  const finish = (
    reply: string,
    payload: {
      citations?: any[]
      cards?: any[]
      draft?: any | null
      draftId?: number | null
      pending_draft?: PendingDraftState | null
    } = {},
  ): ChatSendResult => {
    const citations = payload.citations ?? []
    const cards = payload.cards ?? []
    const messageId = insertChatMessage(db, {
      sessionId,
      role: 'assistant',
      content: reply,
      citations,
      cards,
      draftId: payload.draftId ?? null,
      now: Date.now(),
    })
    emit('done', { messageId, sessionId })
    return {
      sessionId,
      messageId,
      reply,
      citations,
      cards,
      draft: payload.draft ?? null,
      pending_draft:
        payload.pending_draft !== undefined ? payload.pending_draft : getPendingDraft(db, sessionId),
      events,
    }
  }

  // ---------- LLM 解析（无注入则从配置加载；未配置 apiKey 降级离线） ----------
  const injectedLlm =
    input.llm && typeof (input.llm as any).chat === 'function' ? input.llm : undefined
  const llm: LlmClient =
    injectedLlm ??
    createLlmClient(loadLlmConfig(db, input.secretKey ?? null), { fetchImpl: input.fetchImpl })
  const llmReady = injectedLlm
    ? typeof injectedLlm.isConfigured === 'function'
      ? Boolean(injectedLlm.isConfigured())
      : true
    : llm.isConfigured()

  const ingestOpts: IngestOptions = {
    llm: llmReady ? llm : undefined,
    fetchImpl: input.fetchImpl,
    secretKey: input.secretKey ?? null,
    today,
    userName: user.username,
    department: departmentName,
    allowIncomplete: true,
  }

  // ---------- 部门记忆（仅在部门可访问且允许注入时读取；绝不写盘） ----------
  let deptMemory: DepartmentMemoryView | null = null
  const dataDir = typeof input.dataDir === 'string' && input.dataDir.trim() ? input.dataDir : ''
  if (departmentId && useDeptMemory && dataDir && canAccessDepartment(db, user, departmentId)) {
    try {
      deptMemory = readDepartmentMemory(db, dataDir, departmentId, { maxChars: MEMORY_MAX_CHARS })
    } catch {
      deptMemory = null
    }
  }

  const isAdminUser = Number(user.is_admin) === 1

  // 通用办公模式回答（直接调模型，不检索知识库、不做拒答拦截）
  const runGeneralOffice = async (): Promise<string> => {
    if (!llmReady) {
      return isAdminUser
        ? '未配置模型，无法进入通用办公模式。请先在设置页填写模型接口地址与 API Key，或切回严格知识库模式查询台账与文档。'
        : '未配置模型，无法进入通用办公模式。请联系管理员配置模型后重试，或切回严格知识库模式查询台账与文档。'
    }
    const messages = buildGeneralOfficeMessages({
      question: userContent,
      history,
      today,
      memoryMd: deptMemory?.contentMd,
      departmentName: deptMemory?.name,
    })
    emitStatus('generating', '正在生成回答...')
    emit('meta', { sessionId, citations: [], cards: [] })
    let streamed = ''
    try {
      if (typeof llm.chatStream === 'function') {
        const finalText = await llm.chatStream(
          messages,
          (delta) => {
            if (typeof delta === 'string' && delta.length > 0) {
              streamed += delta
              emit('delta', { text: delta })
            }
          },
          { temperature: 0.3, signal: input.signal },
        )
        const returned = typeof finalText === 'string' ? finalText.trim() : ''
        if (returned) {
          if (!streamed.trim()) emit('delta', { text: returned })
          return returned
        }
      } else {
        const text = await llm.chat(messages, { temperature: 0.3 })
        const reply = typeof text === 'string' ? text.trim() : ''
        if (reply) {
          emit('delta', { text: reply })
          return reply
        }
      }
    } catch {
      /* 模型异常时用已收到的流式内容或提示降级 */
    }
    if (streamed.trim()) return streamed.trim()
    return '模型响应失败，请稍后重试。'
  }

  // Muse 式工作助手（安排工作 / 拆解计划 / 起草文书；涉及台账数字时先查白名单工具取真实依据）
  const runAgentAssistant = async (): Promise<{ reply: string; citations: any[]; cards: any[] }> => {
    const citations: any[] = []
    const cards: any[] = []
    const needOverdue = /(催款|逾期|回款|应收|尾款)/.test(userContent) && hasFeature(user, 'can_view_finance')
    const needExp = /(到期|续期|资质|证书|续签)/.test(userContent)
    const needQuotes = /报价/.test(userContent) && /(跟进|安排|汇总|整理|计划)/.test(userContent)
    if (needOverdue) {
      const tr = await executeTool(db, user, 'list_overdue_receivables', { today }, {
        fetchImpl: input.fetchImpl,
        secretKey: input.secretKey ?? null,
      })
      if (tr.ok) {
        for (const c of tr.citations ?? []) citations.push({ ...c, index: citations.length + 1 })
        cards.push(...(tr.cards ?? []))
      }
    } else if (needExp) {
      const tr = await executeTool(db, user, 'list_all_expirations', { today, withinDays: 60 }, {
        fetchImpl: input.fetchImpl,
        secretKey: input.secretKey ?? null,
      })
      if (tr.ok) {
        for (const c of tr.citations ?? []) citations.push({ ...c, index: citations.length + 1 })
        cards.push(...(tr.cards ?? []))
      }
    } else if (needQuotes) {
      const tr = await executeTool(db, user, 'search_quotes', { limit: 15 }, {
        fetchImpl: input.fetchImpl,
        secretKey: input.secretKey ?? null,
      })
      if (tr.ok) {
        for (const c of tr.citations ?? []) citations.push({ ...c, index: citations.length + 1 })
        cards.push(...(tr.cards ?? []))
      }
    }

    if (!llmReady) {
      if (citations.length > 0) {
        const lines = citations.slice(0, 8).map((c) => `- [${c.index}] ${clipText(String(c.content ?? c.title ?? ''), 180)}`)
        const tip = isAdminUser
          ? '请在设置中配置模型后可自动生成完整的工作安排与沟通文案。'
          : '请联系管理员配置模型后可自动生成完整的工作安排与沟通文案。'
        const reply = `已为您整理相关台账依据：\n${lines.join('\n')}\n\n（当前未配置模型，${tip}）`
        emit('meta', { sessionId, citations, cards })
        emit('delta', { text: reply })
        return { reply, citations, cards }
      }
      const reply = isAdminUser
        ? '当前未配置模型，暂时无法生成工作安排或文书草稿。请在设置中配置模型后重试。'
        : '当前未配置模型，暂时无法生成工作安排或文书草稿。请联系管理员配置模型后重试。'
      emit('meta', { sessionId, citations: [], cards: [] })
      emit('delta', { text: reply })
      return { reply, citations: [], cards: [] }
    }

    const messages = buildAgentAssistantMessages({
      question: userContent,
      history,
      today,
      memoryMd: deptMemory?.contentMd,
      departmentName: deptMemory?.name || departmentName,
      groundedCitations: citations,
      pendingDraft: activePending
        ? {
            draft_type: activePending.draft_type,
            status: activePending.status,
            missing_fields: activePending.missing_fields,
            summary: activePending.summary,
          }
        : null,
    })
    emitStatus('generating', '正在帮您梳理方案与行动清单...')
    emit('meta', { sessionId, citations, cards })
    let streamed = ''
    try {
      if (typeof llm.chatStream === 'function') {
        const finalText = await llm.chatStream(
          messages,
          (delta) => {
            if (typeof delta === 'string' && delta.length > 0) {
              streamed += delta
              emit('delta', { text: delta })
            }
          },
          { temperature: 0.3, signal: input.signal },
        )
        const returned = typeof finalText === 'string' ? finalText.trim() : ''
        if (returned) {
          if (!streamed.trim()) emit('delta', { text: returned })
          return { reply: returned, citations, cards }
        }
      } else {
        const text = await llm.chat(messages, { temperature: 0.3 })
        const reply = typeof text === 'string' ? text.trim() : ''
        if (reply) {
          emit('delta', { text: reply })
          return { reply, citations, cards }
        }
      }
    } catch {
      /* 降级返回已流式内容 */
    }
    if (streamed.trim()) return { reply: streamed.trim(), citations, cards }
    const fallback = '模型响应失败，请稍后重试。'
    emit('delta', { text: fallback })
    return { reply: fallback, citations, cards }
  }

  // ---------- 路由开始 ----------
  // 空消息且无文件
  if (!userContent) {
    emit('meta', { sessionId, citations: [], cards: [] })
    const reply = '请输入您的问题，或上传需要识别的文件。'
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [] })
  }

  // ---------- 分支 A：上传文件（聊天回形针） ----------
  if (file) {
    if (inputMode === 'query') {
      const reply = '当前为「查一下」模式，不会提取或写入台账草稿。如需识别并录入该附件，请切换为「记一笔」或「智能识别」后再发送。'
      emit('meta', { sessionId, citations: [], cards: [] })
      emit('delta', { text: reply })
      return finish(reply, { citations: [], cards: [], draft: null })
    }
    let ingestResult
    try {
      ingestResult = await ingestFileBuffer(
        db,
        {
          buffer: file.buffer,
          filename: file.filename,
          source_origin: 'chat',
          created_by: user.username,
          space_id: null,
          hints: [],
          mimeType: file.mimeType,
          dataDir: input.dataDir,
        },
        ingestOpts,
      )
    } catch (err: any) {
      const msg = String(err?.message ?? err)
      emit('error', { error: msg, message: `文件处理失败：${msg}` })
      const reply = `文件处理失败：${msg}`
      emit('delta', { text: reply })
      return finish(reply, { citations: [], cards: [] })
    }

    if (ingestResult.draft) {
      const draft = ingestResult.draft
      const label = RECORD_LABEL[draft.record_type] ?? draft.record_type
      if (draft.auto_committed) {
        const reply = `已识别并自动写入正式「${label}」台账（记录 #${draft.committed_record_id ?? draft.confirmed_record_id ?? ''}）`
          + (draft.export_ok ? '，并同步导出 Excel 至专用目录 data/ai-ledger/。' : '。')
          + '（不会覆盖任何挂载的原文件，可在操作审计中核查。）'
        emit('draft', { draft, auto_committed: true, reply })
        emit('delta', { text: reply })
        return finish(reply, { citations: [], cards: [], draft, draftId: draft.id })
      }
      const pendingState = upsertPendingDraft(
        db,
        {
          session_id: sessionId,
          draft_id: String(draft.draft_id ?? draft.id),
          db_draft_id: Number(draft.id) || null,
          draft_type: String(draft.record_type),
          status: draft.draft_status === 'draft_ready' ? 'draft_ready' : 'draft_needs_info',
          summary: String(draft.summary ?? ''),
          fields: draft.fields ?? {},
          missing_fields: Array.isArray(draft.missing_fields) ? draft.missing_fields : [],
          assumptions: Array.isArray(draft.assumptions) ? draft.assumptions : [],
          raw_inputs: [userContent],
          department: departmentName,
          ttlMs: pendingDraftTtlMs,
        },
        now,
      )
      const reply = buildDraftReplyText(label, draft)
      emit('draft', { draft, pending_draft: pendingState, reply })
      emit('delta', { text: reply })
      return finish(reply, {
        citations: [],
        cards: [],
        draft,
        draftId: draft.id,
        pending_draft: pendingState,
      })
    }

    const reason = ingestResult.reason || ingestResult.error || '未能从文件中识别出可入账的台账信息'
    const reply = `文件已解析，但未生成草稿：${reason}`
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [], draft: null })
  }

  // ---------- 分支 B：文本（路由 → 录入 / 查询 / 闲聊 / 拒绝） ----------

  // 部门记忆迭代建议（HITL：只出 Diff 卡，绝不自动写 MEMORY.md）
  const memoryIntent = detectMemoryUpdateIntent(userContent)
  if (inputMode === 'auto' && deptMemory && departmentId && memoryIntent.isUpdate) {
    const proposal = proposeMemoryUpdate(deptMemory.contentMd, memoryIntent.fact)
    const diffLines = computeLineDiff(deptMemory.contentMd, proposal.proposedMd)
    const memoryCard = {
      type: 'memory_update_suggestion',
      title: '部门记忆更新建议',
      departmentId,
      departmentName: deptMemory.name,
      currentMd: deptMemory.contentMd,
      proposedMd: proposal.proposedMd,
      diffLines,
      changeSummary: proposal.changeSummary,
      canEditMemory: canEditDepartmentMemory(db, user, departmentId),
    }
    const reply = `已生成部门记忆更新建议（未写入，请确认后再保存）：${proposal.changeSummary}`
    emit('meta', { sessionId, citations: [], cards: [memoryCard] })
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [memoryCard] })
  }

  // ---------- 活跃 Pending Draft 控制指令（确认入库 / 取消草稿；「查一下」模式硬禁止） ----------
  if (inputMode !== 'query' && activePending) {
    const ctrl = detectDraftControlAction(userContent)
    if (ctrl === 'cancel') {
      clearPendingDraft(db, sessionId)
      if (activePending.db_draft_id) {
        try {
          discardDraft(db, activePending.db_draft_id, user.username)
        } catch {
          /* 草稿可能已在弹窗中处理 */
        }
      }
      const reply = `已取消当前${RECORD_LABEL[activePending.draft_type] ?? activePending.draft_type}草稿，未写入正式台账。`
      emit('meta', { sessionId, citations: [], cards: [] })
      emit('delta', { text: reply })
      return finish(reply, { citations: [], cards: [], pending_draft: null })
    }
    if (ctrl === 'confirm') {
      if (activePending.draft_type === 'project_quote_entry') {
        const pf = activePending.fields || {}
        const amt = Number(pf.amount)
        if (pf.amount === null || pf.amount === undefined || !Number.isFinite(amt) || amt < 0) {
          const reply = '还缺少金额，请直接回复金额（例如「95万」或「18300元」），我再为您确认写入报价树。'
          emit('meta', { sessionId, citations: [], cards: [buildProjectQuoteConfirmCard(pf)] })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards: [buildProjectQuoteConfirmCard(pf)], pending_draft: activePending })
        }
        if (!hasFeature(user, 'can_edit_ledger') || (pf.side === 'subcontract' && !hasFeature(user, 'can_view_finance'))) {
          const reply = PERMISSION_DENIED_ERROR
          emit('meta', { sessionId, citations: [], cards: [] })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards: [], pending_draft: activePending })
        }
        try {
          const entry = addProjectQuoteEntry(db, { ...pf, amount: amt, source_ref: `chat:${sessionId}` }, user.username, Date.now())
          clearPendingDraft(db, sessionId)
          const tree = getProjectTree(db, user, { projectId: entry.project_id })
          const kindLabel = entry.kind === 'final_deal' ? '最终成交价' : entry.kind === 'revision' ? '报价修订' : '报价'
          const sideLabel = entry.side === 'subcontract' ? '分包' : '甲方'
          const reply = `已写入项目「${tree?.project_name || pf.project_name}」报价树：${sideLabel}${kindLabel}（${entry.party_name} R${entry.round_no}）${fmtAmount(entry.amount)} 元`
            + (tree && tree.can_view_finance && tree.margin !== null && tree.subcontract_total !== null
              ? `；当前分包总价 ${fmtAmount(tree.subcontract_total)} 元，预估毛利 ${fmtAmount(tree.margin)} 元。`
              : '。')
          const treeCard = tree
            ? {
                type: 'project_tree_list',
                title: `已更新：${tree.project_name} 报价与分包树`,
                columns: [
                  { key: 'project_name', label: '项目名称' },
                  { key: 'latest_client_quote', label: '最新报价' },
                  { key: 'final_deal_amount', label: '最终成交价' },
                  ...(tree.can_view_finance
                    ? [
                        { key: 'subcontract_total', label: '分包总价' },
                        { key: 'margin', label: '预估毛利' },
                      ]
                    : []),
                  { key: 'revision_count', label: '轮次' },
                ],
                rows: [tree],
              }
            : null
          const cards = treeCard ? [treeCard] : []
          emit('meta', { sessionId, citations: [], cards })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards, pending_draft: null })
        } catch (err: any) {
          const reply = `写入报价树失败：${String(err?.message ?? err)}。`
          emit('meta', { sessionId, citations: [], cards: [] })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards: [], pending_draft: activePending })
        }
      }
      const commitCheck = validateCommit(activePending.draft_type, activePending.fields)
      if (!commitCheck.ok) {
        const reply = `还无法确认入库：${commitCheck.errors.join('；')}。请先补充缺失信息后再确认。`
        emit('meta', { sessionId, citations: [], cards: [] })
        emit('delta', { text: reply })
        return finish(reply, { citations: [], cards: [], pending_draft: activePending })
      }
      if (!hasFeature(user, 'can_edit_ledger')) {
        const reply = PERMISSION_DENIED_ERROR
        emit('meta', { sessionId, citations: [], cards: [] })
        emit('delta', { text: reply })
        return finish(reply, { citations: [], cards: [], pending_draft: activePending })
      }
      if (activePending.db_draft_id) {
        try {
          const res = confirmDraft(db, activePending.db_draft_id, {
            username: user.username,
            fields: commitCheck.fields,
          })
          clearPendingDraft(db, sessionId)
          const label = RECORD_LABEL[res.record_type] ?? res.record_type
          const reply = `已确认入库：${label}记录 #${res.record_id} 已保存至正式台账。`
          emit('meta', { sessionId, citations: [], cards: [] })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards: [], pending_draft: null })
        } catch (err: any) {
          const reply = `确认入库未通过：${String(err?.message ?? err)}。草稿已保留，请修正后重试。`
          emit('meta', { sessionId, citations: [], cards: [] })
          emit('delta', { text: reply })
          return finish(reply, { citations: [], cards: [], pending_draft: activePending })
        }
      }
    }
  }

  // 项目报价树更新优先匹配：先查刚记录的项目/报价/分包/草稿，绝不误翻挂载 NAS 文件
  const handleProjectQuoteUpdateFlow = (parsed: ParsedProjectQuoteUpdate): ChatSendResult => {
    if (parsed.side === 'subcontract' && !hasFeature(user, 'can_view_finance')) {
      emit('meta', { sessionId, citations: [], cards: [] })
      emit('delta', { text: PERMISSION_DENIED_ERROR })
      return finish(PERMISSION_DENIED_ERROR, { citations: [], cards: [] })
    }
    const matches: MatchedRecordedProject[] = findMatchingRecordedProjects(db, userContent, user, { limit: 5 })
    const top = matches[0]
    const fallbackName = extractFallbackProjectName(userContent, parsed.party_name, parsed.side)
    const projectName = top?.project_name || fallbackName
    const projectId = top?.project_id || 0
    const existingTree = projectName
      ? getProjectTree(db, user, projectId > 0 ? { projectId } : { projectName })
      : null
    const payload: Record<string, any> = {
      session_id: sessionId,
      project_id: projectId,
      project_name: projectName,
      side: parsed.side,
      kind: parsed.kind,
      party_name: parsed.party_name || top?.client_name || (parsed.side === 'client' ? '甲方' : ''),
      specialty: parsed.specialty,
      ...(parsed.subcontract_type ? { subcontract_type: parsed.subcontract_type } : {}),
      ...(parsed.agreement_type ? { agreement_type: parsed.agreement_type } : {}),
      amount: parsed.amount,
      cycle_days: parsed.cycle_days,
      period_text: parsed.period_text,
      tax_note: parsed.tax_note,
      note: userContent,
      matched_sources: top?.sources ?? [],
      status: projectName && parsed.amount !== null ? 'draft_ready' : 'draft_needs_info',
    }
    const missing: string[] = []
    if (!projectName) missing.push('project_name')
    if (parsed.amount === null) missing.push('amount')
    const pendingState = upsertPendingDraft(
      db,
      {
        session_id: sessionId,
        draft_id: `pq:${sessionId}:${now}`,
        db_draft_id: null,
        draft_type: 'project_quote_entry',
        status: missing.length === 0 ? 'draft_ready' : 'draft_needs_info',
        summary: `${projectName || '待确认项目'} ${parsed.side === 'subcontract' ? '分包' : '甲方'}${parsed.kind === 'final_deal' ? '最终成交价' : '报价'}`,
        fields: payload,
        missing_fields: missing,
        assumptions: [],
        raw_inputs: [userContent],
        department: departmentName,
        ttlMs: pendingDraftTtlMs,
      },
      now,
    )
    const card = buildProjectQuoteConfirmCard(payload)
    const lines: string[] = []
    if (top) {
      const srcDesc = top.sources.map((s) => PQ_SOURCE_LABEL[s] || s).join('、')
      lines.push(`已匹配到已记录项目「${top.project_name}」（来源：${srcDesc}）。`)
      if (existingTree) {
        const snap: string[] = []
        if (existingTree.latest_client_quote !== null) snap.push(`最新甲方报价 ${fmtAmount(existingTree.latest_client_quote)} 元`)
        if (existingTree.final_deal_amount !== null) snap.push(`当前成交价 ${fmtAmount(existingTree.final_deal_amount)} 元`)
        if (existingTree.can_view_finance && existingTree.subcontract_total !== null) {
          snap.push(`分包总价 ${fmtAmount(existingTree.subcontract_total)} 元（${existingTree.vendor_count ?? 0} 家/人）`)
        }
        if (snap.length > 0) lines.push(`当前记录：${snap.join('，')}。`)
      }
    } else if (projectName) {
      lines.push(`未在已记录的项目跟进/报价/分包台账中找到「${projectName}」，将为您新建该项目报价树节点。`)
    } else {
      lines.push('已在已记录的项目跟进、报价、分包及近期草稿中查找，暂未识别出项目名称，请补充项目名称与金额。')
    }
    if (missing.length > 0) {
      const missLabels = missing.map((m) => (m === 'amount' ? '金额' : '项目名称'))
      lines.push(`请直接回复补充${missLabels.join('、')}（例如「95万」或「95万 含税6%」），核对后即可写入报价树。`)
    } else {
      lines.push(`待写入：${parsed.side === 'subcontract' ? '分包' : '甲方'}${parsed.kind === 'final_deal' ? '最终成交价' : '报价'} ${fmtAmount(parsed.amount)} 元${parsed.period_text ? `（周期 ${parsed.period_text}）` : ''}。请点击卡片「确认写入报价树」或直接回复「确认」。`)
    }
    const metaTags: string[] = []
    if (parsed.subcontract_type === 'individual') metaTags.push('个人委外')
    if (parsed.specialty) metaTags.push(`${parsed.specialty}专业`)
    if (parsed.agreement_type === 'agreement') metaTags.push('口头/协定')
    else if (parsed.agreement_type === 'contract') metaTags.push('有合同')
    else if (parsed.agreement_type === 'none') metaTags.push('无合同')
    if (metaTags.length > 0) lines.push(`已识别属性：${metaTags.join(' · ')}。`)
    const reply = lines.join('\n')
    emit('meta', { sessionId, citations: [], cards: [card] })
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [card], pending_draft: pendingState })
  }

  // 若正在续填 project_quote_entry，优先合并金额/周期/税率/对象（「查一下」模式硬禁止）
  if (inputMode !== 'query' && activePending && activePending.draft_type === 'project_quote_entry' && looksLikeDraftSupplement(userContent, activePending)) {
    const prev: Record<string, any> = activePending.fields || {}
    const parsedAmt = parseQuoteAmount(userContent) ?? (() => {
      const bare = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(userContent)
      return bare ? Math.round(Number(bare[1]) * 100) / 100 : null
    })()
    const cyc = parseQuoteCycle(userContent)
    const tax = parseQuoteTaxNote(userContent)
    const nextFields: Record<string, any> = {
      ...prev,
      amount: parsedAmt !== null ? parsedAmt : prev.amount,
      cycle_days: cyc.cycle_days !== null ? cyc.cycle_days : prev.cycle_days,
      period_text: cyc.period_text || prev.period_text || '',
      tax_note: tax || prev.tax_note || '',
      note: [prev.note, userContent].filter(Boolean).join('；'),
    }
    if (!nextFields.project_name && userContent.length <= 40 && parsedAmt === null) {
      const matches = findMatchingRecordedProjects(db, userContent, user, { limit: 1 })
      nextFields.project_name = matches[0]?.project_name || userContent
      nextFields.project_id = matches[0]?.project_id || 0
      nextFields.matched_sources = matches[0]?.sources ?? []
    }
    const missing: string[] = []
    if (!nextFields.project_name) missing.push('project_name')
    if (nextFields.amount === null || nextFields.amount === undefined) missing.push('amount')
    nextFields.status = missing.length === 0 ? 'draft_ready' : 'draft_needs_info'
    const nextPending = upsertPendingDraft(
      db,
      {
        session_id: sessionId,
        draft_id: activePending.draft_id,
        db_draft_id: null,
        draft_type: 'project_quote_entry',
        status: missing.length === 0 ? 'draft_ready' : 'draft_needs_info',
        summary: activePending.summary,
        fields: nextFields,
        missing_fields: missing,
        assumptions: [],
        raw_inputs: [...activePending.raw_inputs, userContent],
        department: departmentName,
        ttlMs: pendingDraftTtlMs,
      },
      now,
    )
    const card = buildProjectQuoteConfirmCard(nextFields)
    const reply =
      missing.length === 0
        ? `已补齐「${nextFields.project_name}」${nextFields.side === 'subcontract' ? '分包' : '甲方'}${nextFields.kind === 'final_deal' ? '最终成交价' : '报价'}：${fmtAmount(nextFields.amount)} 元${nextFields.period_text ? `（${nextFields.period_text}）` : ''}。请点击「确认写入报价树」或回复「确认」。`
        : `已更新信息，仍缺：${missing.map((m) => (m === 'amount' ? '金额' : '项目名称')).join('、')}。`
    emit('meta', { sessionId, citations: [], cards: [card] })
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [card], pending_draft: nextPending })
  }

  // 直接拦截「<项目名> 把甲方最终价格记录进去」等项目报价树更新，绝不误走 search_kb（「查一下」模式硬禁止）
  const pqUpdateIntent =
    inputMode === 'query' ? null : parseProjectQuoteUpdateIntent(userContent, inputMode === 'entry')
  if (pqUpdateIntent) {
    return handleProjectQuoteUpdateFlow(pqUpdateIntent)
  }

  // 通用办公模式：若用户正在续填草稿则优先续填，否则直接调用通用助手（「记一笔」模式强约束走录入草稿）
  if (chatMode === 'general_office' && inputMode !== 'entry') {
    if (inputMode !== 'query' && activePending && looksLikeDraftSupplement(userContent, activePending)) {
      const updated = await applyDraftSupplement(
        db,
        { pending: activePending, newMessage: userContent, department: departmentName },
        ingestOpts,
      )
      const nextPending = upsertPendingDraft(
        db,
        {
          session_id: sessionId,
          draft_id: activePending.draft_id,
          db_draft_id: activePending.db_draft_id,
          draft_type: activePending.draft_type,
          status: updated.status,
          summary: updated.summary,
          fields: updated.fields,
          missing_fields: updated.missing_fields,
          assumptions: updated.assumptions,
          raw_inputs: updated.raw_inputs,
          department: updated.department,
          ttlMs: pendingDraftTtlMs,
        },
        now,
      )
      const label = RECORD_LABEL[activePending.draft_type] ?? activePending.draft_type
      const reply = buildDraftReplyText(label, updated.draft, {
        isUpdate: true,
        updatedKeys: updated.updated_keys,
      })
      emit('draft', { draft: updated.draft, pending_draft: nextPending, reply })
      emit('delta', { text: reply })
      return finish(reply, {
        citations: [],
        cards: [],
        draft: updated.draft,
        draftId: activePending.db_draft_id,
        pending_draft: nextPending,
      })
    }
    const reply = await runGeneralOffice()
    return finish(reply, { citations: [], cards: [] })
  }
  let intent: 'query' | 'ingest' | 'draft_update' | 'agent_task' | 'smalltalk' | 'reject' = 'query'
  let routerTool: string | undefined
  let routerArgs: Record<string, any> = {}
  let routerReply = ''
  let routerUsed = false

  if (inputMode === 'entry') {
    // 强约束「记一笔」：绝不走闲聊或知识库查询，有活跃草稿且像续填则更新，否则强制进录入抽取
    intent = activePending && looksLikeDraftSupplement(userContent, activePending) ? 'draft_update' : 'ingest'
  } else {
    if (llmReady) {
      try {
        const messages = buildRouterMessages({
          question: userContent,
          history,
          today,
          pendingDraft: activePending
            ? {
                draft_type: activePending.draft_type,
                status: activePending.status,
                missing_fields: activePending.missing_fields,
                summary: activePending.summary,
              }
            : null,
        })
        // 路由决策步限制输出长度，适配慢响应网关（约 2s 延迟）并加速返回
        const raw = await llm.chat(messages, { temperature: 0, maxTokens: 256 })
        const parsed: any = parseJsonLoose(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          routerUsed = true
          const it = String(parsed.intent ?? '').trim().toLowerCase()
          if (
            it === 'ingest' ||
            it === 'draft_update' ||
            it === 'agent_task' ||
            it === 'query' ||
            it === 'smalltalk' ||
            it === 'reject'
          ) {
            intent = it
          }
          if (typeof parsed.tool === 'string') routerTool = parsed.tool.trim()
          if (parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args)) {
            routerArgs = parsed.args as Record<string, any>
          }
          if (typeof parsed.reply === 'string') routerReply = parsed.reply.trim()
        }
      } catch {
        routerUsed = false
      }
    }

    if (inputMode === 'query') {
      // 硬约束「查一下」：即使模型返回 ingest/draft_update 或消息含「记一笔」，一律强制改为只读查询
      if (!routerUsed) {
        intent = detectAgentTaskIntent(userContent) ? 'agent_task' : 'query'
        if (intent === 'query') {
          const route = heuristicRoute(userContent)
          routerTool = route.tool
          routerArgs = route.args
        }
      } else if (intent === 'ingest' || intent === 'draft_update') {
        intent = 'query'
        routerTool = undefined
        routerArgs = {}
      }
    } else if (!routerUsed) {
      if (activePending && looksLikeDraftSupplement(userContent, activePending)) {
        intent = 'draft_update'
      } else if (detectIngestIntent(userContent)) {
        intent = 'ingest'
      } else if (detectAgentTaskIntent(userContent)) {
        intent = 'agent_task'
      } else {
        intent = 'query'
        const route = heuristicRoute(userContent)
        routerTool = route.tool
        routerArgs = route.args
      }
    } else {
      if (activePending && intent !== 'draft_update' && intent !== 'ingest' && looksLikeDraftSupplement(userContent, activePending)) {
        intent = 'draft_update'
      } else if (intent !== 'ingest' && intent !== 'draft_update' && detectIngestIntent(userContent)) {
        // 文本明显录入意图时，即使路由未标 ingest 也走录入
        intent = 'ingest'
      } else if (intent === 'reject' && !containsSql(userContent) && detectAgentTaskIntent(userContent)) {
        // 安排工作/写作等通用任务不拒答，转为工作助手
        intent = 'agent_task'
      }
    }
  }

  if (intent === 'draft_update' && !activePending) {
    intent =
      inputMode === 'query'
        ? 'query'
        : inputMode === 'entry' || detectIngestIntent(userContent)
          ? 'ingest'
          : 'agent_task'
  }

  if (intent === 'query') {
    if (!routerTool || containsSql(routerTool)) {
      if (!routerTool) {
        const route = heuristicRoute(userContent)
        routerTool = route.tool
        routerArgs = route.args
      }
    } else if (routerTool === 'search_kb' && PROJECT_TREE_QUERY_RE.test(userContent)) {
      const matched = findMatchingRecordedProjects(db, userContent, user, { limit: 1 })
      if (matched.length > 0) {
        routerTool = 'get_project_tree'
        routerArgs = matched[0].project_id > 0
          ? { projectId: matched[0].project_id }
          : { projectName: matched[0].project_name }
      }
    }
  }

  // ---------- 多轮草稿续填意图 ----------
  if (intent === 'draft_update' && activePending) {
    const updated = await applyDraftSupplement(
      db,
      { pending: activePending, newMessage: userContent, department: departmentName },
      ingestOpts,
    )
    const nextPending = upsertPendingDraft(
      db,
      {
        session_id: sessionId,
        draft_id: activePending.draft_id,
        db_draft_id: activePending.db_draft_id,
        draft_type: activePending.draft_type,
        status: updated.status,
        summary: updated.summary,
        fields: updated.fields,
        missing_fields: updated.missing_fields,
        assumptions: updated.assumptions,
        raw_inputs: updated.raw_inputs,
        department: updated.department,
        ttlMs: pendingDraftTtlMs,
      },
      now,
    )
    const label = RECORD_LABEL[activePending.draft_type] ?? activePending.draft_type
    const reply = buildDraftReplyText(label, updated.draft, {
      isUpdate: true,
      updatedKeys: updated.updated_keys,
    })
    emit('draft', { draft: updated.draft, pending_draft: nextPending, reply })
    emit('delta', { text: reply })
    return finish(reply, {
      citations: [],
      cards: [],
      draft: updated.draft,
      draftId: activePending.db_draft_id,
      pending_draft: nextPending,
    })
  }

  // ---------- 录入意图（Draft 宽进，绝不因缺单字段阻塞） ----------
  if (intent === 'ingest') {
    const extracted = await extractLedgerFromText(
      db,
      {
        text: userContent,
        source_origin: 'chat',
        space_id: null,
        source_ref: `chat:${sessionId}`,
        created_by: user.username,
        hints: [],
        department: departmentName,
        allowIncomplete: true,
        dataDir: input.dataDir,
      },
      ingestOpts,
    )

    if (extracted.draft) {
      const draft = extracted.draft
      const label = RECORD_LABEL[draft.record_type] ?? draft.record_type
      if (draft.auto_committed) {
        const reply = `已识别并自动写入正式「${label}」台账（记录 #${draft.committed_record_id ?? draft.confirmed_record_id ?? ''}）`
          + (draft.export_ok ? '，并同步导出 Excel 至专用目录 data/ai-ledger/。' : '。')
          + '（不会覆盖任何挂载的原文件，可在操作审计中核查。）'
        emit('draft', { draft, auto_committed: true, reply })
        emit('delta', { text: reply })
        return finish(reply, { citations: [], cards: [], draft, draftId: draft.id })
      }
      const pendingState = upsertPendingDraft(
        db,
        {
          session_id: sessionId,
          draft_id: String(draft.draft_id ?? draft.id),
          db_draft_id: Number(draft.id) || null,
          draft_type: String(draft.record_type),
          status: draft.draft_status === 'draft_ready' ? 'draft_ready' : 'draft_needs_info',
          summary: String(draft.summary ?? ''),
          fields: draft.fields ?? {},
          missing_fields: Array.isArray(draft.missing_fields) ? draft.missing_fields : [],
          assumptions: Array.isArray(draft.assumptions) ? draft.assumptions : [],
          raw_inputs: [userContent],
          department: departmentName,
          ttlMs: pendingDraftTtlMs,
        },
        now,
      )
      const reply = buildDraftReplyText(label, draft)
      emit('draft', { draft, pending_draft: pendingState, reply })
      emit('delta', { text: reply })
      return finish(reply, {
        citations: [],
        cards: [],
        draft,
        draftId: draft.id,
        pending_draft: pendingState,
      })
    }

    const reason = extracted.reason || extracted.error || '未能识别出可入账的台账信息'
    const reply = `暂时未能识别出明确的单据类型（${reason}）。您可以直接说明是报价、合同、发票、收款还是委外分包，或告诉我客户/项目和金额，我先帮您起草草稿。`
    emit('meta', { sessionId, citations: [], cards: [] })
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [], draft: null })
  }

  // ---------- 通用工作助手意图（Muse 式助理：安排工作 / 写邮件 / 拆解计划） ----------
  if (intent === 'agent_task') {
    const out = await runAgentAssistant()
    return finish(out.reply, { citations: out.citations, cards: out.cards })
  }

  // ---------- 闲聊 / 安全拒绝 ----------
  if (intent === 'smalltalk' || intent === 'reject') {
    const fallbackReply =
      intent === 'smalltalk'
        ? '您好，我是 TeamVault 助手。我可以帮您查合同发票和财务数据、录入并续填业务草稿，也可以帮您安排工作、起草邮件和方案。'
        : '仅支持台账与知识库查询相关问题。'
    const reply = routerReply || fallbackReply
    emit('meta', { sessionId, citations: [], cards: [] })
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [] })
  }

  // ---------- 查询意图 ----------
  const toolName = routerTool || 'search_kb'
  const execArgs: Record<string, any> = { ...routerArgs }

  // 状态提示：台账工具 / 知识库检索
  if (toolName === 'search_kb') {
    emitStatus('searching_kb', '正在检索知识库文档...')
    if (!execArgs.query || typeof execArgs.query !== 'string' || !execArgs.query.trim()) {
      execArgs.query = userContent
    }
    if (execArgs.queryVector === undefined && llmReady && typeof llm.embed === 'function') {
      try {
        const vectors = await llm.embed([String(execArgs.query)], { inputType: 'query' })
        if (Array.isArray(vectors) && Array.isArray(vectors[0]) && vectors[0].length > 0) {
          execArgs.queryVector = vectors[0]
        }
      } catch {
        /* 向量化失败时仅走 FTS 检索 */
      }
    }
  } else if (TOOL_WHITELIST.has(toolName)) {
    emitStatus('querying_ledger', '正在查询合同与收款台账...')
    if (toolName === 'list_overdue_receivables' && input.today && execArgs.today === undefined) {
      execArgs.today = today
    }
  } else {
    // 非白名单 / 疑似 SQL：交给 executeTool 统一返回拒绝提示
    emitStatus('querying_ledger', '正在查询合同与收款台账...')
  }

  const runtimeNotices: string[] = []
  const toolResult = await executeTool(db, user, toolName, execArgs, {
    fetchImpl: input.fetchImpl,
    secretKey: input.secretKey ?? null,
    onNotice: (message) => {
      if (message) runtimeNotices.push(message)
    },
  })

  if (!toolResult.ok) {
    const errorReply = toolResult.error || '查询失败，请稍后重试。'
    emit('meta', { sessionId, citations: [], cards: [] })
    emit('delta', { text: errorReply })
    return finish(errorReply, { citations: [], cards: [] })
  }

  const citations = toolResult.citations ?? []
  const cards = toolResult.cards ?? []
  const data = toolResult.data

  // ---------- 防幻觉闸门：strict_kb 无依据直接拒答，auto 回退通用办公 ----------
  const similarityThreshold = resolveSimilarityThreshold(db)
  const queryVector = Array.isArray(execArgs.queryVector) ? execArgs.queryVector : undefined
  const grounded = isGroundedInStrictMode(
    db,
    toolName,
    citations,
    data,
    queryVector,
    similarityThreshold,
  )
  if (!grounded) {
    if (chatMode === 'auto') {
      const reply = await runGeneralOffice()
      return finish(reply, { citations: [], cards: [] })
    }
    emit('meta', { sessionId, citations: [], cards: [] })
    emit('delta', { text: NO_EVIDENCE_REFUSAL })
    return finish(NO_EVIDENCE_REFUSAL, { citations: [], cards: [] })
  }

  // 生成回答前先下发 meta（引用与卡片），随后逐段 delta
  emitStatus('generating', '正在生成回答...')
  emit('meta', { sessionId, citations, cards })

  let reply = ''
  let streamed = ''
  if (llmReady && typeof llm.chatStream === 'function') {
    try {
      const isKb = toolName === 'search_kb'
      const messages = buildSummaryMessages({
        question: userContent,
        toolResults: isKb
          ? []
          : [{ name: toolName, args: execArgs, ok: true, data, citations }],
        kbHits: isKb ? citations : [],
        today,
      })
      let emittedAny = false
      const finalText = await llm.chatStream(
        messages,
        (delta) => {
          if (typeof delta === 'string' && delta.length > 0) {
            emittedAny = true
            streamed += delta
            emit('delta', { text: delta })
          }
        },
        { temperature: 0.2, signal: input.signal },
      )
      const returned = typeof finalText === 'string' ? finalText.trim() : ''
      if (returned) {
        reply = returned
        if (!emittedAny) emit('delta', { text: reply })
      } else if (streamed.trim()) {
        reply = streamed.trim()
      }
    } catch {
      /* 生成失败时走离线兜底 */
    }
  }

  if (!reply) {
    if (streamed.trim()) {
      reply = streamed.trim()
    } else {
      reply = buildLocalAnswer(toolName, citations)
      emit('delta', { text: reply })
    }
  }

  // 向量维度混存 / 查询维度不一致时，在回答末尾追加清晰的「需重建索引」提示
  const warning =
    toolName === 'search_kb'
      ? String(data?.warning ?? (runtimeNotices.length > 0 ? runtimeNotices.join('；') : '') ?? '')
      : ''
  if (warning && !reply.includes('需重建索引')) {
    const suffix = `\n\n提示：${warning}`
    reply += suffix
    emit('delta', { text: suffix })
  }

  return finish(reply, { citations, cards, draft: null })
}
