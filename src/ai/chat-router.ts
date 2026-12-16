// 多轮对话路由：白名单工具 + 混合检索 + SSE 事件协议 + 离线确定性兜底
import type { Db } from '../ledger/db.js'
import {
  PERMISSION_DENIED_ERROR,
  getSpaceScope,
  hasFeature,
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
import { buildRouterMessages, buildSummaryMessages } from './prompts.js'
import { createLlmClient, loadLlmConfig, parseJsonLoose, type LlmClient } from './llm-client.js'
import { extractLedgerFromText, ingestFileBuffer, type IngestOptions } from './ingest.js'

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
  onEvent?: (ev: ChatEvent) => void
}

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
])

const FINANCE_TOOLS = new Set<string>([
  'search_contracts',
  'get_contract_detail',
  'summarize_finance',
  'list_overdue_receivables',
])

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
        const hits = await hybridSearchAsync(db, {
          query,
          allowedSpaceIds,
          limit,
          queryVector,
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
}

// ==================== 离线启发式：录入意图识别与工具路由 ====================

const STRONG_INGEST_RE = /(帮我|请)?\s*(录入|登记|记录一下|记一下|记下来|帮我记|建档|新建|新增|添加|保存)\s*(一条|一下|下)?/ 
const MEDIUM_INGEST_RE =
  /(开了|开具|收到|已收|签了|签订了|支付了|付了|转了).{0,14}(发票|货款|款项|款|合同|定金|预付款|尾款)|报价单[:：]?|开票给|录入系统|入账/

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
  // 4) 报价
  if (/报价/.test(q)) return { tool: 'search_quotes', args: {} }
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

// ==================== 对话主流程 ====================

export async function handleChatSend(input: ChatSendInput): Promise<ChatSendResult> {
  const { db, user } = input
  const events: ChatEvent[] = []
  const emit = (event: ChatEventType, data: any): void => {
    const ev: ChatEvent = { event, data }
    events.push(ev)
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
      : todayDateString()

  const rawMessage = typeof input.message === 'string' ? input.message.trim() : ''
  const file = input.file && Buffer.isBuffer(input.file.buffer) ? input.file : null
  const userContent = rawMessage || (file ? `上传文件：${file.filename}` : '')

  const sessionId = ensureSession(db, user, input.sessionId ?? null, now)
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
    emit('done', { messageId })
    return {
      sessionId,
      messageId,
      reply,
      citations,
      cards,
      draft: payload.draft ?? null,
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
      const warn = draft.duplicate_warning ? `注意：${draft.duplicate_warning}。` : ''
      const reply = `已识别为${label}草稿（草稿 #${draft.id}）：${draft.summary}。${warn}请在待确认草稿中核对后再确认入账。`
      emit('draft', { draft, reply })
      emit('delta', { text: reply })
      return finish(reply, { citations: [], cards: [], draft, draftId: draft.id })
    }

    const reason = ingestResult.reason || ingestResult.error || '未能从文件中识别出可入账的台账信息'
    const reply = `文件已解析，但未生成草稿：${reason}`
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [], draft: null })
  }

  // ---------- 分支 B：文本（路由 → 录入 / 查询 / 闲聊 / 拒绝） ----------
  let intent: 'query' | 'ingest' | 'smalltalk' | 'reject' = 'query'
  let routerTool: string | undefined
  let routerArgs: Record<string, any> = {}
  let routerReply = ''
  let routerUsed = false

  if (llmReady) {
    try {
      const messages = buildRouterMessages({ question: userContent, history, today })
      // 路由决策步限制输出长度，适配慢响应网关（约 2s 延迟）并加速返回
      const raw = await llm.chat(messages, { temperature: 0, maxTokens: 256 })
      const parsed: any = parseJsonLoose(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        routerUsed = true
        const it = String(parsed.intent ?? '').trim().toLowerCase()
        if (it === 'ingest' || it === 'query' || it === 'smalltalk' || it === 'reject') {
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

  if (!routerUsed) {
    if (detectIngestIntent(userContent)) {
      intent = 'ingest'
    } else {
      intent = 'query'
      const route = heuristicRoute(userContent)
      routerTool = route.tool
      routerArgs = route.args
    }
  } else if (intent !== 'ingest' && detectIngestIntent(userContent)) {
    // 文本明显录入意图时，即使路由未标 ingest 也走录入
    intent = 'ingest'
  }

  if (intent === 'query') {
    if (!routerTool || containsSql(routerTool)) {
      if (!routerTool) {
        const route = heuristicRoute(userContent)
        routerTool = route.tool
        routerArgs = route.args
      }
    }
  }

  // ---------- 录入意图 ----------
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
      },
      ingestOpts,
    )

    if (extracted.draft) {
      const draft = extracted.draft
      const label = RECORD_LABEL[draft.record_type] ?? draft.record_type
      const warn = draft.duplicate_warning ? `注意：${draft.duplicate_warning}。` : ''
      const reply = `已为您生成${label}草稿（草稿 #${draft.id}）：${draft.summary}。${warn}请到待确认草稿中核对后再确认入账。`
      emit('draft', { draft, reply })
      emit('delta', { text: reply })
      return finish(reply, { citations: [], cards: [], draft, draftId: draft.id })
    }

    const reason = extracted.reason || extracted.error || '未能识别出可入账的台账信息'
    const reply = `未能生成草稿：${reason}。您可以补充客户、金额、日期等关键信息后重试。`
    emit('delta', { text: reply })
    return finish(reply, { citations: [], cards: [], draft: null })
  }

  // ---------- 闲聊 / 拒绝 ----------
  if (intent === 'smalltalk' || intent === 'reject') {
    const fallbackReply =
      intent === 'smalltalk'
        ? '您好，我可以帮您查询合同台账、财务汇总、报价、到期信息以及企业知识库文档。'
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
        { temperature: 0.2 },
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
