import { TextDecoder } from 'node:util'
import { toMarkdownBytes, formatFromExtension } from '@firecrawl/anydoc'
import { writeAuditLog, type Db } from './db.js'
import { computeBusinessFp, normalizeName } from './dedup.js'
import { loadEntityAliases, resolveCanonicalName, resolveCanonicalNameWithAliases } from './matcher.js'
import type { BankTransactionRow, BranchManagementFeeRow, ContractProgressRow } from './types.js'

export interface ParsedBankFlow {
  tx_no: string
  account_name: string
  direction: 'in' | 'out'
  amount: number
  counterparty_name: string
  tx_date: string
  summary: string
}

export interface ImportBankFlowsOptions {
  createdBy: string
  accountName?: string
}

export interface ImportBankFlowsResult {
  imported: number
  skippedDuplicates: number
  errors: string[]
  rows: BankTransactionRow[]
}

export interface ListBankFlowsOptions {
  status?: string
  direction?: string
  search?: string
  limit?: number
}

export interface ReconcileCandidate {
  type: 'contract_payment' | 'branch_fee'
  recordId: number
  label: string
  remainingAmount: number
  score: number
  reasons: string[]
}

export interface ReconcileBankFlowInput {
  type: 'contract_payment' | 'branch_fee' | 'other_expense'
  recordId?: number | null
  note?: string
  username: string
}

export interface IgnoreBankFlowInput {
  note?: string
  username: string
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function pick(obj: any, keys: string[]): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  for (const k of keys) {
    if (hasOwn(obj, k)) return obj[k]
  }
  return undefined
}

function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function normalizeBankDate(value: unknown): string {
  const raw = asText(value)
  if (!raw) return ''
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})(?:\D.*)?$/)
  let y: number
  let m: number
  let d: number
  if (compact) {
    y = Number(compact[1])
    m = Number(compact[2])
    d = Number(compact[3])
  } else {
    const m2 = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw)
    if (!m2) return ''
    y = Number(m2[1])
    m = Number(m2[2])
    d = Number(m2[3])
  }
  const text = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  return isValidDate(text) ? text : ''
}

function parseMoney(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const raw = asText(value)
  if (!raw) return null
  const cleaned = raw.replace(/[,，\s¥￥$]/g, '')
  if (!cleaned) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function parseDirection(value: unknown): 'in' | 'out' | null {
  const raw = asText(value).toLowerCase().replace(/\s+/g, '')
  if (!raw) return null
  if (/(收入|收款|进账|转入|存入|贷|^in$|credit|inflow|^收$|^入$)/.test(raw)) return 'in'
  if (/(支出|付款|出账|转出|取出|借|^out$|debit|outflow|^付$|^出$)/.test(raw)) return 'out'
  return null
}

function decodeText(buffer: Buffer): string {
  let text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) {
    try {
      text = new TextDecoder('gbk').decode(buffer)
    } catch {
      /* keep utf8 */
    }
  }
  return text.replace(/^\uFEFF/, '')
}

// 轻量 RFC4180 CSV 解析：支持引号字段、转义双引号、字段内换行与 CRLF/LF
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  const src = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((c) => c.trim() !== '')) rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    if (row.some((c) => c.trim() !== '')) rows.push(row)
  }
  return rows
}

function normHeader(h: string): string {
  return h
    .trim()
    .toLowerCase()
    .replace(/[\s()[\]{}（）【】《》「」:：_\-/\\]+/g, '')
}

interface HeaderMap {
  txNo: number
  accountName: number
  direction: number
  amount: number
  income: number
  expense: number
  counterparty: number
  txDate: number
  summary: number
}

function mapHeaders(headers: string[]): HeaderMap {
  const map: HeaderMap = {
    txNo: -1,
    accountName: -1,
    direction: -1,
    amount: -1,
    income: -1,
    expense: -1,
    counterparty: -1,
    txDate: -1,
    summary: -1,
  }
  for (let i = 0; i < headers.length; i++) {
    const h = normHeader(headers[i])
    if (!h) continue
    if (map.counterparty < 0) {
      if (
        h.includes('对方') ||
        h.includes('对手') ||
        h.includes('付款方') ||
        h.includes('收款方') ||
        h === 'counterparty' ||
        h === 'counterpartyname' ||
        h === 'payee' ||
        h === 'payer'
      ) {
        map.counterparty = i
        continue
      }
    }
    if (map.accountName < 0) {
      if (
        h.includes('本方账户') ||
        h.includes('本方账号') ||
        h.includes('本方户名') ||
        h === '账户' ||
        h === '账号' ||
        h === '账户名称' ||
        h === 'account' ||
        h === 'accountname' ||
        h === 'accountno'
      ) {
        map.accountName = i
        continue
      }
    }
    if (map.txNo < 0) {
      if (
        h.includes('流水号') ||
        h.includes('交易号') ||
        h.includes('交易编号') ||
        h.includes('交易流水') ||
        h === 'txno' ||
        h === 'tx_no' ||
        h === 'serialno' ||
        h === 'serial' ||
        h === 'transactionno'
      ) {
        map.txNo = i
        continue
      }
    }
    if (map.txDate < 0) {
      if (
        h.includes('日期') ||
        h.includes('交易时间') ||
        h === 'txdate' ||
        h === 'date' ||
        h === 'transactiondate'
      ) {
        map.txDate = i
        continue
      }
    }
    if (map.direction < 0) {
      if (
        h === '收支' ||
        h.includes('借贷') ||
        h === '方向' ||
        h === '收支方向' ||
        h === '收支类型' ||
        h === 'direction' ||
        h === 'debitcredit' ||
        h === 'inout'
      ) {
        map.direction = i
        continue
      }
    }
    if (map.summary < 0) {
      if (
        h.includes('摘要') ||
        h.includes('附言') ||
        h.includes('用途') ||
        h === '备注' ||
        h === 'summary' ||
        h === 'memo' ||
        h === 'note' ||
        h === 'description'
      ) {
        map.summary = i
        continue
      }
    }
    if (map.income < 0 && (h === '收入' || h === '收入金额' || h.includes('存入') || h === '贷方' || h === 'credit')) {
      map.income = i
      continue
    }
    if (map.expense < 0 && (h === '支出' || h === '支出金额' || h.includes('取出') || h === '借方' || h === 'debit')) {
      map.expense = i
      continue
    }
    if (map.amount < 0) {
      if (
        h.includes('金额') ||
        h.includes('发生额') ||
        h === 'amount' ||
        h === 'money'
      ) {
        map.amount = i
        continue
      }
    }
  }
  return map
}

function hasAmountColumns(map: HeaderMap): boolean {
  return map.amount >= 0 || map.income >= 0 || map.expense >= 0
}

function cellAt(row: string[], idx: number): string {
  if (idx < 0 || idx >= row.length) return ''
  return String(row[idx] ?? '').trim()
}

function rowToFlow(row: string[], map: HeaderMap): ParsedBankFlow | null {
  const txNo = cellAt(row, map.txNo)
  const accountName = cellAt(row, map.accountName)
  const counterparty = cellAt(row, map.counterparty)
  const txDate = normalizeBankDate(cellAt(row, map.txDate))
  const summary = cellAt(row, map.summary)
  let amount: number | null = null
  let direction: 'in' | 'out' | null = null

  if (map.amount >= 0) {
    amount = parseMoney(cellAt(row, map.amount))
    const negativeAmount = amount !== null && amount < 0
    if (negativeAmount && amount !== null) {
      direction = 'out'
      amount = Math.abs(amount)
    }
    if (map.direction >= 0 && !negativeAmount) {
      direction = parseDirection(cellAt(row, map.direction)) ?? direction
    }
  } else {
    const income = map.income >= 0 ? parseMoney(cellAt(row, map.income)) : null
    const expense = map.expense >= 0 ? parseMoney(cellAt(row, map.expense)) : null
    if (income !== null && income > 0) {
      amount = income
      direction = 'in'
    } else if (expense !== null && expense > 0) {
      amount = expense
      direction = 'out'
    }
  }
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return null
  if (!txDate) return null
  if (!direction) direction = 'in'
  return {
    tx_no: txNo,
    account_name: accountName,
    direction,
    amount: round2(amount),
    counterparty_name: counterparty,
    tx_date: txDate,
    summary,
  }
}

function tableToFlows(rows: string[][]): ParsedBankFlow[] {
  let headerIndex = -1
  let map: HeaderMap | null = null
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const candidate = mapHeaders(rows[i] ?? [])
    if (hasAmountColumns(candidate) && (candidate.counterparty >= 0 || candidate.txDate >= 0)) {
      headerIndex = i
      map = candidate
      break
    }
  }
  if (headerIndex < 0 || !map) {
    throw new Error('无法识别银行流水表头（需包含金额、日期或对方户名等列）')
  }
  const out: ParsedBankFlow[] = []
  for (let i = headerIndex + 1; i < rows.length; i++) {
    const row = rows[i] ?? []
    if (row.every((c) => String(c ?? '').trim() === '')) continue
    if (row.every((c) => /^:?-{2,}:?$/.test(String(c ?? '').trim()))) continue
    const flow = rowToFlow(row, map)
    if (flow) out.push(flow)
  }
  return out
}

function markdownToTableRows(markdown: string): string[][] {
  const lines = String(markdown ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  const tableRows: string[][] = []
  for (const line of lines) {
    if (line.startsWith('|') && line.includes('|')) {
      const stripped = line.replace(/^\|/, '').replace(/\|$/, '')
      const cells = stripped.split('|').map((c) => c.trim())
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue
      tableRows.push(cells)
    }
  }
  if (tableRows.length > 0) return tableRows
  // 非 Markdown 表格：尝试 TSV / 多空格分隔的文本行
  const fallback: string[][] = []
  for (const line of lines) {
    if (line.includes('\t')) fallback.push(line.split('\t').map((c) => c.trim()))
    else if (/\s{2,}/.test(line)) fallback.push(line.split(/\s{2,}/).map((c) => c.trim()))
  }
  return fallback
}

export async function parseBankFlowFile(
  buffer: Buffer,
  filename: string,
): Promise<ParsedBankFlow[]> {
  const name = String(filename ?? '').trim()
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(name)
  const ext = extMatch ? extMatch[1].toLowerCase() : ''
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('银行流水文件为空')
  }
  if (ext === 'csv' || ext === 'txt') {
    const rows = parseCsvRows(decodeText(buffer))
    return tableToFlows(rows)
  }
  if (ext === 'xlsx' || ext === 'xls') {
    let md = ''
    try {
      const format = ext ? formatFromExtension(ext) : null
      md = await toMarkdownBytes(buffer, format ?? null)
    } catch (err: any) {
      throw new Error(`无法解析 ${ext.toUpperCase()} 文件：${String(err?.message ?? err)}`)
    }
    const rows = markdownToTableRows(md)
    if (rows.length === 0) throw new Error('无法从表格文件中解析银行流水数据')
    return tableToFlows(rows)
  }
  throw new Error(`不支持的银行流水文件格式：${ext ? `.${ext}` : '未知格式'}（仅支持 CSV/TXT/XLSX/XLS）`)
}

export function normalizeBankFlowRow(raw: any): ParsedBankFlow {
  const txNo = asText(pick(raw, ['tx_no', 'txNo', '交易流水号', '流水号', '交易号']))
  const accountName = asText(pick(raw, ['account_name', 'accountName', '本方账户', '账户', '本方账号']))
  const counterparty = asText(
    pick(raw, ['counterparty_name', 'counterpartyName', '对方户名', '付款方', '收款方', '对方名称']),
  )
  const txDate = normalizeBankDate(pick(raw, ['tx_date', 'txDate', '交易日期', '日期']))
  if (!txDate) throw new Error('交易日期缺失或格式无效')
  const rawAmount = parseMoney(pick(raw, ['amount', '金额', '交易金额']))
  if (rawAmount === null || !Number.isFinite(rawAmount) || rawAmount === 0) {
    throw new Error('金额无效')
  }
  const amount = Math.abs(rawAmount)
  let direction = parseDirection(pick(raw, ['direction', '收支', '借贷', '方向']))
  if (rawAmount < 0) direction = 'out'
  if (!direction) direction = 'in'
  return {
    tx_no: txNo,
    account_name: accountName,
    direction,
    amount: round2(amount),
    counterparty_name: counterparty,
    tx_date: txDate,
    summary: asText(pick(raw, ['summary', '摘要', '附言', '用途', '备注'])),
  }
}

export function importBankFlows(
  db: Db,
  rows: Array<ParsedBankFlow | Record<string, unknown>>,
  opts: ImportBankFlowsOptions,
  now: number = Date.now(),
): ImportBankFlowsResult {
  const createdBy = String(opts.createdBy ?? '').trim() || 'system'
  const defaultAccount = String(opts.accountName ?? '').trim()
  const errors: string[] = []
  const insertedRows: BankTransactionRow[] = []
  let skippedDuplicates = 0

  const insertWithNo = db.prepare(
    `INSERT OR IGNORE INTO bank_transactions
       (tx_no, account_name, direction, amount, counterparty_name, tx_date, summary,
        reconcile_status, reconcile_type, linked_record_id, note, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'unmatched', '', NULL, '', ?, ?)`,
  )
  const insertWithoutNo = db.prepare(
    `INSERT INTO bank_transactions
       (tx_no, account_name, direction, amount, counterparty_name, tx_date, summary,
        reconcile_status, reconcile_type, linked_record_id, note, created_by, created_at)
     VALUES (NULL, ?, ?, ?, ?, ?, ?, 'unmatched', '', NULL, '', ?, ?)`,
  )
  const getRow = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`)

  const run = db.transaction(() => {
    for (let i = 0; i < rows.length; i++) {
      try {
        const flow = normalizeBankFlowRow(rows[i])
        const accountName = defaultAccount || flow.account_name
        if (flow.tx_no) {
          const info = insertWithNo.run(
            flow.tx_no,
            accountName,
            flow.direction,
            flow.amount,
            flow.counterparty_name,
            flow.tx_date,
            flow.summary,
            createdBy,
            now,
          )
          if (info.changes === 0) {
            skippedDuplicates++
            continue
          }
          const row = getRow.get(Number(info.lastInsertRowid)) as BankTransactionRow
          insertedRows.push(row)
        } else {
          const info = insertWithoutNo.run(
            accountName,
            flow.direction,
            flow.amount,
            flow.counterparty_name,
            flow.tx_date,
            flow.summary,
            createdBy,
            now,
          )
          const row = getRow.get(Number(info.lastInsertRowid)) as BankTransactionRow
          insertedRows.push(row)
        }
      } catch (err: any) {
        errors.push(`第 ${i + 1} 行：${String(err?.message ?? err)}`)
      }
    }
  })
  run()
  return {
    imported: insertedRows.length,
    skippedDuplicates,
    errors,
    rows: insertedRows,
  }
}

export function listBankFlows(db: Db, opts: ListBankFlowsOptions = {}): BankTransactionRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  const status = (opts.status ?? '').trim()
  if (status) {
    if (!['unmatched', 'matched', 'ignored'].includes(status)) {
      throw new Error('无效的核销状态')
    }
    conditions.push('reconcile_status = ?')
    params.push(status)
  }
  const direction = (opts.direction ?? '').trim()
  if (direction) {
    if (direction !== 'in' && direction !== 'out') throw new Error('无效的收支方向')
    conditions.push('direction = ?')
    params.push(direction)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    conditions.push(
      `(COALESCE(tx_no, '') LIKE ? ESCAPE '\\' OR counterparty_name LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR account_name LIKE ? ESCAPE '\\')`,
    )
    params.push(like, like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const limitRaw = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 200
  const limit = Math.max(1, Math.min(500, limitRaw))
  params.push(limit)
  return db
    .prepare(
      `SELECT * FROM bank_transactions ${where}
       ORDER BY tx_date DESC, id DESC LIMIT ?`,
    )
    .all(...params) as BankTransactionRow[]
}

function loadAliasRows(db: Db): Array<{ canonical_name: string; alias_name: string }> {
  return loadEntityAliases(db)
}

function resolveWithAliases(
  aliases: Array<{ canonical_name: string; alias_name: string }>,
  name: string,
): string {
  return resolveCanonicalNameWithAliases(aliases, name)
}

function nameKeysWithAliases(
  aliases: Array<{ canonical_name: string; alias_name: string }>,
  rawName: string,
): Set<string> {
  const keys = new Set<string>()
  const raw = String(rawName ?? '').trim()
  if (!raw) return keys
  const canonical = resolveWithAliases(aliases, raw)
  for (const n of [raw, canonical]) {
    const k = normalizeName(n)
    if (k) keys.add(k)
  }
  const canonicalKey = normalizeName(canonical)
  if (canonicalKey) {
    for (const row of aliases) {
      if (normalizeName(row.canonical_name) === canonicalKey) {
        const k = normalizeName(row.alias_name)
        if (k) keys.add(k)
      }
    }
  }
  return keys
}

function scoreNameMatch(txKeys: Set<string>, targetKeys: Set<string>): { score: number; reasons: string[] } {
  if (txKeys.size === 0 || targetKeys.size === 0) return { score: 0, reasons: [] }
  const txList = [...txKeys]
  const targetList = [...targetKeys]
  if (txList.some((k) => targetList.includes(k))) {
    return { score: 60, reasons: ['name_exact'] }
  }
  if (txList.some((k) => k.length >= 2 && targetList.some((t) => t.includes(k) || k.includes(t)))) {
    return { score: 30, reasons: ['name_contains'] }
  }
  return { score: 0, reasons: [] }
}

function scoreAmountMatch(amount: number, remaining: number): { score: number; reasons: string[] } {
  const amountCents = Math.round(amount * 100)
  const remainCents = Math.round(remaining * 100)
  if (remainCents <= 0) return { score: 0, reasons: [] }
  if (amountCents === remainCents) return { score: 50, reasons: ['amount_exact'] }
  if (amountCents < remainCents) {
    const diff = remainCents - amountCents
    if (diff <= Math.max(100, Math.round(remainCents * 0.05))) {
      return { score: 25, reasons: ['amount_close'] }
    }
    return { score: 10, reasons: ['amount_within_unpaid'] }
  }
  return { score: 0, reasons: [] }
}

export function findReconcileCandidates(db: Db, txId: number): ReconcileCandidate[] {
  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(txId) as
    | BankTransactionRow
    | undefined
  if (!tx) throw new Error(`银行流水 #${txId} 不存在`)
  if (tx.direction !== 'in' || tx.reconcile_status !== 'unmatched') return []

  const aliases = loadAliasRows(db)
  const txKeys = nameKeysWithAliases(aliases, tx.counterparty_name)
  const amount = Number(tx.amount)
  const candidates: ReconcileCandidate[] = []

  const contracts = db
    .prepare(
      `SELECT * FROM v_contract_progress
       WHERE unpaid_amount > 0 AND COALESCE(exclude_from_finance, 0) = 0
       ORDER BY id DESC LIMIT 500`,
    )
    .all() as ContractProgressRow[]
  for (const contract of contracts) {
    const remaining = round2(Number(contract.unpaid_amount))
    if (remaining <= 0) continue
    const contractKeys = nameKeysWithAliases(aliases, contract.customer_name)
    const nameScore = scoreNameMatch(txKeys, contractKeys)
    const amountScore = scoreAmountMatch(amount, remaining)
    const score = nameScore.score + amountScore.score
    if (score <= 0) continue
    const reasons = [...nameScore.reasons, ...amountScore.reasons]
    const no = contract.contract_no ? `[${contract.contract_no}] ` : ''
    candidates.push({
      type: 'contract_payment',
      recordId: contract.id,
      label: `合同 ${no}${contract.customer_name} / ${contract.project_name}`,
      remainingAmount: remaining,
      score,
      reasons,
    })
  }

  const fees = db
    .prepare(
      `SELECT * FROM branch_management_fees
       WHERE status IN ('unpaid','partial')
       ORDER BY id DESC LIMIT 500`,
    )
    .all() as BranchManagementFeeRow[]
  for (const fee of fees) {
    const remaining = round2(Number(fee.receivable_amount) - Number(fee.received_amount))
    if (remaining <= 0) continue
    const feeKeys = nameKeysWithAliases(aliases, fee.branch_name)
    const nameScore = scoreNameMatch(txKeys, feeKeys)
    const amountScore = scoreAmountMatch(amount, remaining)
    const score = nameScore.score + amountScore.score
    if (score <= 0) continue
    const reasons = [...nameScore.reasons, ...amountScore.reasons]
    candidates.push({
      type: 'branch_fee',
      recordId: fee.id,
      label: `分公司管理费 ${fee.branch_name} / ${fee.period_label}`,
      remainingAmount: remaining,
      score,
      reasons,
    })
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.remainingAmount - b.remainingAmount ||
      a.recordId - b.recordId,
  )
  return candidates
}

export function reconcileBankFlow(
  db: Db,
  txId: number,
  input: ReconcileBankFlowInput,
  now: number = Date.now(),
): BankTransactionRow {
  const type = input.type
  if (type !== 'contract_payment' && type !== 'branch_fee' && type !== 'other_expense') {
    throw new Error('无效的核销类型')
  }
  const username = String(input.username ?? '').trim() || 'system'
  const recordId =
    input.recordId === undefined || input.recordId === null ? null : Number(input.recordId)
  if (type !== 'other_expense') {
    if (recordId === null || !Number.isInteger(recordId) || recordId <= 0) {
      throw new Error('缺少有效的关联记录编号')
    }
  } else if (recordId !== null && (!Number.isInteger(recordId) || recordId <= 0)) {
    throw new Error('关联记录编号无效')
  }

  const run = db.transaction((): BankTransactionRow => {
    const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(txId) as
      | BankTransactionRow
      | undefined
    if (!tx) throw new Error(`银行流水 #${txId} 不存在`)
    if (tx.reconcile_status === 'matched') throw new Error(`银行流水 #${txId} 已核销，不能重复核销`)
    if (tx.reconcile_status === 'ignored') throw new Error(`银行流水 #${txId} 已忽略，不能直接核销`)
    if ((type === 'contract_payment' || type === 'branch_fee') && tx.direction !== 'in') {
      throw new Error('支出流水不能核销为合同回款或分公司管理费收入')
    }
    const noteText = input.note !== undefined ? String(input.note ?? '').trim() : tx.note
    let linkedId: number | null = null

    if (type === 'contract_payment') {
      const contract = db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(recordId) as
        | { id: number }
        | undefined
      if (!contract) throw new Error(`指定的合同 #${recordId} 不存在`)
      const payerName = tx.counterparty_name
      const businessFp = computeBusinessFp('payment', {
        payer_name: payerName,
        amount: tx.amount,
        pay_date: tx.tx_date,
      })
      const paymentInfo = db
        .prepare(
          `INSERT INTO payments
             (contract_id, receiver_entity, payer_name, amount, pay_date, source_ref, file_hash,
              business_fp, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
        )
        .run(
          recordId,
          tx.account_name,
          payerName,
          round2(Number(tx.amount)),
          tx.tx_date,
          `bank:${tx.id}`,
          businessFp,
          noteText || tx.summary,
          username,
          now,
        )
      linkedId = Number(paymentInfo.lastInsertRowid)
    } else if (type === 'branch_fee') {
      const fee = db.prepare(`SELECT * FROM branch_management_fees WHERE id = ?`).get(recordId) as
        | BranchManagementFeeRow
        | undefined
      if (!fee) throw new Error(`分公司管理费 #${recordId} 不存在`)
      const newReceived = round2(Number(fee.received_amount) + Number(tx.amount))
      const newStatus =
        fee.status === 'waived'
          ? 'waived'
          : newReceived <= 0
            ? 'unpaid'
            : newReceived >= Number(fee.receivable_amount)
              ? 'paid'
              : 'partial'
      db.prepare(
        `UPDATE branch_management_fees SET received_amount = ?, status = ? WHERE id = ?`,
      ).run(newReceived, newStatus, recordId)
      linkedId = recordId
    } else {
      linkedId = recordId
    }

    db.prepare(
      `UPDATE bank_transactions
       SET reconcile_status = 'matched', reconcile_type = ?, linked_record_id = ?, note = ?
       WHERE id = ?`,
    ).run(type, linkedId, noteText, txId)

    writeAuditLog(
      db,
      {
        username,
        action: 'reconcile_bank_flow',
        target_type: 'bank_transaction',
        target_id: txId,
        summary: `核销银行流水 #${txId}（${type}${linkedId ? ` #${linkedId}` : ''}，金额 ${round2(Number(tx.amount))}）`,
        snapshot: {
          tx_id: txId,
          type,
          record_id: recordId,
          linked_record_id: linkedId,
          amount: Number(tx.amount),
          counterparty_name: tx.counterparty_name,
          note: noteText,
        },
      },
      now,
    )
    return db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(txId) as BankTransactionRow
  })
  return run()
}

export function ignoreBankFlow(
  db: Db,
  txId: number,
  input: IgnoreBankFlowInput,
  now: number = Date.now(),
): BankTransactionRow {
  const username = String(input.username ?? '').trim() || 'system'
  const run = db.transaction((): BankTransactionRow => {
    const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(txId) as
      | BankTransactionRow
      | undefined
    if (!tx) throw new Error(`银行流水 #${txId} 不存在`)
    if (tx.reconcile_status === 'matched') throw new Error(`银行流水 #${txId} 已核销，不能忽略`)
    const noteText = input.note !== undefined ? String(input.note ?? '').trim() : tx.note
    db.prepare(
      `UPDATE bank_transactions SET reconcile_status = 'ignored', note = ? WHERE id = ?`,
    ).run(noteText, txId)
    writeAuditLog(
      db,
      {
        username,
        action: 'ignore_bank_flow',
        target_type: 'bank_transaction',
        target_id: txId,
        summary: `忽略银行流水 #${txId}（${tx.counterparty_name}，金额 ${round2(Number(tx.amount))}）`,
        snapshot: { tx_id: txId, note: noteText },
      },
      now,
    )
    return db.prepare(`SELECT * FROM bank_transactions WHERE id = ?`).get(txId) as BankTransactionRow
  })
  return run()
}

// 保留导出以便调用方使用与 matcher 一致的别名解析
export { resolveCanonicalName }
