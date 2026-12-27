import type { Db } from './db.js'
import { listContractProgress, type ContractQueryOptions } from './queries.js'
import type { ContractProgressRow } from './types.js'

const BOM = '\uFEFF'
const CRLF = '\r\n'

// CSV 单元格转义：含逗号/引号/换行时双引号包裹，内部引号翻倍
export function escapeCsvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let text: string
  if (typeof v === 'string') text = v
  else if (typeof v === 'number') text = Number.isFinite(v) ? String(v) : ''
  else if (typeof v === 'boolean') text = v ? 'true' : 'false'
  else if (v instanceof Date) text = v.toISOString()
  else {
    try {
      text = JSON.stringify(v)
    } catch {
      text = String(v)
    }
  }
  // 防 CSV 公式注入（Excel/WPS 打开 =/+/-/@/\t/\r 开头内容时可能执行公式）
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export interface CsvColumn {
  key: string
  label: string
}

// 生成 CSV 文本：UTF-8 BOM 开头、CRLF 行、表头用中文 label
export function buildCsv(columns: CsvColumn[], rows: Record<string, unknown>[]): string {
  if (!columns || columns.length === 0) return BOM
  const lines: string[] = []
  lines.push(columns.map((c) => escapeCsvCell(c.label)).join(','))
  for (const row of rows) {
    lines.push(columns.map((c) => escapeCsvCell(row ? row[c.key] : '')).join(','))
  }
  return BOM + lines.join(CRLF) + CRLF
}

function money(value: unknown): string {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n.toFixed(2) : '0.00'
}

const CONTRACT_STATUS_LABEL: Record<string, string> = {
  active: '进行中',
  completed: '已完成',
  terminated: '已终止',
}

export const CONTRACT_CSV_COLUMNS: CsvColumn[] = [
  { key: 'id', label: '合同ID' },
  { key: 'contract_no', label: '合同编号' },
  { key: 'customer_name', label: '客户名称' },
  { key: 'project_name', label: '项目名称' },
  { key: 'signing_entity', label: '签约主体' },
  { key: 'total_amount', label: '合同总额' },
  { key: 'invoiced_amount', label: '已开票金额' },
  { key: 'paid_amount', label: '已回款金额' },
  { key: 'unpaid_amount', label: '未收尾款' },
  { key: 'invoiced_unpaid', label: '已开票未回款' },
  { key: 'paid_percent', label: '已回款比例(%)' },
  { key: 'invoiced_percent', label: '已开票比例(%)' },
  { key: 'overdue_milestone_count', label: '逾期收款节点数' },
  { key: 'oldest_invoice_days', label: '最早开票账龄(天)' },
  { key: 'sign_date', label: '签订日期' },
  { key: 'status', label: '状态' },
  { key: 'note', label: '备注' },
]

// 合同对账表（中文表头，金额统一两位小数）
export function exportContractsCsv(db: Db, opts: ContractQueryOptions = {}): string {
  const progress = listContractProgress(db, opts)
  const rows = progress.map((r: ContractProgressRow) => ({
    id: r.id,
    contract_no: r.contract_no ?? '',
    customer_name: r.customer_name,
    project_name: r.project_name,
    signing_entity: r.signing_entity,
    total_amount: money(r.total_amount),
    invoiced_amount: money(r.invoiced_amount),
    paid_amount: money(r.paid_amount),
    unpaid_amount: money(r.unpaid_amount),
    invoiced_unpaid: money(r.invoiced_unpaid),
    paid_percent: money(r.paid_percent),
    invoiced_percent: money(r.invoiced_percent),
    overdue_milestone_count: r.overdue_milestone_count ?? 0,
    oldest_invoice_days: r.oldest_invoice_days ?? 0,
    sign_date: r.sign_date,
    status: CONTRACT_STATUS_LABEL[r.status] ?? r.status,
    note: r.note,
  }))
  return buildCsv(CONTRACT_CSV_COLUMNS, rows)
}

// 对话卡片常见字段的中文表头映射
const CARD_LABELS: Record<string, string> = {
  id: 'ID',
  contract_id: '合同ID',
  contract_no: '合同编号',
  customer_name: '客户名称',
  project_name: '项目名称',
  project_or_product: '项目/产品',
  signing_entity: '签约主体',
  issuer_entity: '开票主体',
  receiver_entity: '收款主体',
  total_amount: '合同总额',
  amount: '金额',
  invoiced_amount: '已开票金额',
  paid_amount: '已回款金额',
  unpaid_amount: '未收尾款',
  invoiced_unpaid: '已开票未回款',
  paid_percent: '已回款比例(%)',
  invoiced_percent: '已开票比例(%)',
  overdue_milestone_count: '逾期收款节点数',
  oldest_invoice_days: '最早开票账龄(天)',
  sign_date: '签订日期',
  issue_date: '开票日期',
  pay_date: '收款日期',
  quoted_date: '报价日期',
  expire_date: '到期日期',
  invoice_no: '发票号',
  status: '状态',
  stage_name: '收款节点',
  planned_amount: '节点金额',
  due_date: '到期日',
  overdue_days: '逾期天数',
  owner_name: '负责人',
  note: '备注',
  entity: '主体',
  contract_count: '合同数',
  contract_amount: '合同金额',
}

export interface CardsCsvInput {
  columns: CsvColumn[]
  rows: Record<string, unknown>[]
}

// 对话卡片通用导出：支持传入 {columns, rows}，或直接传对象数组（自动取并集列）
export function exportCardsCsv(cards: unknown): string {
  if (cards && typeof cards === 'object' && !Array.isArray(cards)) {
    const maybe = cards as Partial<CardsCsvInput>
    if (Array.isArray(maybe.columns) && Array.isArray(maybe.rows)) {
      return buildCsv(maybe.columns, maybe.rows)
    }
    return buildCsv([], [])
  }
  if (!Array.isArray(cards)) return BOM
  const rows = cards.map((c) =>
    c && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, unknown>) : { value: c },
  )
  const keys: string[] = []
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (!keys.includes(k)) keys.push(k)
    }
  }
  const columns: CsvColumn[] = keys.map((k) => ({ key: k, label: CARD_LABELS[k] ?? k }))
  return buildCsv(columns, rows)
}
