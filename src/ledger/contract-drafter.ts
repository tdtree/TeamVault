import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveRealInsideRoot } from '../auth/permissions.js'
import { readDepartmentMemory } from '../departments/service.js'
import type { Db } from './db.js'
import { createDraft, type CreateDraftResult } from './drafts.js'
import { fillDocxTemplate, scanDocxVariables } from './docx-template.js'
import { resolveCanonicalName } from './matcher.js'
import { readZipEntries } from '../perf/zip-util.js'
import type { DocTemplateRow } from './types.js'

// ==================== 中文财务大写金额 ====================

const CN_DIGITS = '零壹贰叁肆伍陆柒捌玖'
const CN_UNITS = ['', '拾', '佰', '仟']
const CN_SECTIONS = ['', '万', '亿', '万亿']

function sectionToChinese(sec: number): string {
  const str = String(sec).padStart(4, '0')
  let out = ''
  let zeroPending = false
  let started = false
  for (let i = 0; i < 4; i++) {
    const d = Number(str[i])
    if (d === 0) {
      if (started) zeroPending = true
      continue
    }
    if (zeroPending) {
      out += '零'
      zeroPending = false
    }
    out += CN_DIGITS[d] + CN_UNITS[3 - i]
    started = true
  }
  return out
}

function intToChinese(n: number): string {
  if (n === 0) return '零'
  const sections: number[] = []
  let x = n
  while (x > 0) {
    sections.push(x % 10000)
    x = Math.floor(x / 10000)
  }
  let out = ''
  let needZero = false
  for (let i = sections.length - 1; i >= 0; i--) {
    const sec = sections[i]
    if (sec === 0) {
      if (out !== '') needZero = true
      continue
    }
    if (out !== '' && (needZero || sec < 1000)) out += '零'
    needZero = false
    out += sectionToChinese(sec) + CN_SECTIONS[i]
  }
  return out
}

export function amountToChineseUpper(amount: number): string {
  if (!Number.isFinite(amount)) throw new Error('金额无效')
  if (amount < 0) throw new Error('金额不能为负数')
  const cents = Math.round(amount * 100)
  const yuan = Math.floor(cents / 100)
  const jiao = Math.floor((cents % 100) / 10)
  const fen = cents % 10
  if (yuan === 0 && jiao === 0 && fen === 0) return '零元整'
  if (yuan === 0) {
    if (jiao === 0) return `${CN_DIGITS[fen]}分`
    return `${CN_DIGITS[jiao]}角${fen > 0 ? `${CN_DIGITS[fen]}分` : ''}`
  }
  const yuanPart = `${intToChinese(yuan)}元`
  if (jiao === 0 && fen === 0) return `${yuanPart}整`
  if (jiao === 0) return `${yuanPart}零${CN_DIGITS[fen]}分`
  return `${yuanPart}${CN_DIGITS[jiao]}角${fen > 0 ? `${CN_DIGITS[fen]}分` : ''}`
}

// ==================== 模板存储 CRUD ====================

export interface DocTemplateView {
  id: number
  departmentId: number | null
  name: string
  category: string
  variables: string[]
  sampleValues: Record<string, string>
  fileName: string
  createdBy: string
  updatedAt: number
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    const parsed = JSON.parse(raw)
    return parsed === null || parsed === undefined ? fallback : (parsed as T)
  } catch {
    return fallback
  }
}

function toView(row: DocTemplateRow): DocTemplateView {
  const vars = parseJsonSafe<unknown>(row.variables_json, [])
  const samples = parseJsonSafe<Record<string, unknown>>(row.sample_values_json, {})
  return {
    id: Number(row.id),
    departmentId: row.department_id === null || row.department_id === undefined ? null : Number(row.department_id),
    name: row.name,
    category: row.category,
    variables: Array.isArray(vars) ? vars.map((v) => String(v)) : [],
    sampleValues: Object.fromEntries(Object.entries(samples ?? {}).map(([k, v]) => [k, String(v ?? '')])),
    fileName: row.file_blob_path,
    createdBy: row.created_by,
    updatedAt: Number(row.updated_at),
  }
}

function getRow(db: Db, id: number): DocTemplateRow | undefined {
  return db.prepare(`SELECT * FROM doc_templates WHERE id = ?`).get(id) as DocTemplateRow | undefined
}

export function listDocTemplates(db: Db, opts: { departmentId?: number } = {}): DocTemplateView[] {
  const rows = opts.departmentId !== undefined
    ? (db.prepare(`SELECT * FROM doc_templates WHERE department_id = ? ORDER BY id DESC`).all(opts.departmentId) as DocTemplateRow[])
    : (db.prepare(`SELECT * FROM doc_templates ORDER BY id DESC`).all() as DocTemplateRow[])
  return rows.map(toView)
}

export function getDocTemplate(db: Db, id: number): DocTemplateView | null {
  const row = getRow(db, id)
  return row ? toView(row) : null
}

function ensureTemplatesDir(dataDir: string): string {
  const dir = join(dataDir, 'templates')
  mkdirSync(dir, { recursive: true })
  return dir
}

function templateFilePath(dataDir: string, fileName: string): string {
  const dir = ensureTemplatesDir(dataDir)
  return resolveRealInsideRoot(dir, fileName)
}

export interface CreateDocTemplateInput {
  name: string
  buffer: Buffer
  category?: string
  departmentId?: number | null
  sampleValues?: Record<string, string | number>
  createdBy: string
}

export async function createDocTemplate(
  db: Db,
  dataDir: string,
  input: CreateDocTemplateInput,
): Promise<DocTemplateView> {
  const name = (input.name ?? '').trim()
  if (!name) throw new Error('模板名称不能为空')
  if (!Buffer.isBuffer(input.buffer) || input.buffer.length === 0) throw new Error('模板文件为空')

  let entries: Awaited<ReturnType<typeof readZipEntries>>
  try {
    entries = await readZipEntries(input.buffer)
  } catch {
    throw new Error('模板文件不是有效的 .docx 压缩包')
  }
  if (!entries.some((e) => e.name === 'word/document.xml')) {
    throw new Error('模板文件缺少 word/document.xml，不是有效的 .docx')
  }
  const variables = await scanDocxVariables(input.buffer)

  const fileName = `tpl-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.docx`
  const target = templateFilePath(dataDir, fileName)
  writeFileSync(target, input.buffer)

  const now = Date.now()
  try {
    const info = db
      .prepare(
        `INSERT INTO doc_templates (department_id, name, category, file_blob_path, variables_json, sample_values_json, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.departmentId ?? null,
        name,
        (input.category ?? '').trim() || '业务合同',
        fileName,
        JSON.stringify(variables),
        JSON.stringify(input.sampleValues ?? {}),
        input.createdBy,
        now,
      )
    const view = getDocTemplate(db, Number(info.lastInsertRowid))
    if (!view) throw new Error('模板写入后读取失败')
    return view
  } catch (err) {
    try {
      unlinkSync(target)
    } catch {
      /* ignore */
    }
    throw err
  }
}

export function deleteDocTemplate(db: Db, dataDir: string, id: number): DocTemplateView | null {
  const row = getRow(db, id)
  if (!row) return null
  const target = templateFilePath(dataDir, row.file_blob_path)
  try {
    unlinkSync(target)
  } catch {
    /* 文件不存在也继续删除记录 */
  }
  db.prepare(`DELETE FROM doc_templates WHERE id = ?`).run(id)
  return toView(row)
}

function readTemplateBuffer(dataDir: string, row: DocTemplateRow): Buffer {
  return readFileSync(templateFilePath(dataDir, row.file_blob_path))
}

export function resolveEntityCanonicalName(db: Db, name: string): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return ''
  return resolveCanonicalName(db, trimmed) || trimmed
}

// ==================== 出库合规核验 ====================

export interface LintResult {
  ok: boolean
  errors: string[]
  warnings: string[]
}

const LOWER_AMOUNT_KEYS = ['合同金额', '小写金额', '合同总价', '合同金额小写', '总金额']
const UPPER_AMOUNT_KEYS = ['金额大写', '合同金额大写', '大写金额', '人民币大写']
const PLACEHOLDER_IN_VALUE = /\{[^{}\r\n]{1,64}\}/
const UPPER_AMOUNT_RE = /^[零壹贰叁肆伍陆柒捌玖拾佰仟万亿元角分整]+$/

function parseAmountValue(value: string | number | undefined | null): number | null {
  if (value === undefined || value === null) return null
  const cleaned = String(value).replace(/[,\s￥¥]/g, '')
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

function firstPresent(keys: string[], values: Record<string, string | number>): [string, string | number] | null {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      const v = values[key]
      if (v !== undefined && v !== null && String(v).trim() !== '') return [key, v]
    }
  }
  return null
}

export function lintContractValues(
  variables: string[],
  values: Record<string, string | number>,
  opts: { milestones?: number[] } = {},
): LintResult {
  const errors: string[] = []
  const warnings: string[] = []

  for (const variable of variables) {
    const has = Object.prototype.hasOwnProperty.call(values, variable)
    const raw = has ? values[variable] : undefined
    const text = raw === undefined || raw === null ? '' : String(raw).trim()
    if (!text) {
      errors.push(`缺少必填变量：${variable}`)
      continue
    }
    if (PLACEHOLDER_IN_VALUE.test(text)) {
      errors.push(`变量「${variable}」仍残留占位符：${text}`)
    }
  }

  const lower = firstPresent(LOWER_AMOUNT_KEYS, values)
  const upper = firstPresent(UPPER_AMOUNT_KEYS, values)
  if (upper) {
    const upperText = String(upper[1]).trim()
    if (!UPPER_AMOUNT_RE.test(upperText)) {
      errors.push(`金额大写格式不规范：${upperText}`)
    }
  }
  if (lower && upper) {
    const num = parseAmountValue(lower[1])
    if (num === null) {
      errors.push(`合同金额无法识别为数字：${lower[1]}`)
    } else if (num < 0) {
      errors.push(`合同金额不能为负数：${lower[1]}`)
    } else {
      const expected = amountToChineseUpper(num)
      const actual = String(upper[1]).trim()
      if (actual !== expected) {
        errors.push(`金额大小写不一致：小写 ${String(lower[1])} 应对应「${expected}」，实际为「${actual}」`)
      }
    }
  } else if (lower && !upper) {
    warnings.push('未提供金额大写变量，建议补充以防篡改')
  } else if (upper && !lower) {
    warnings.push('未提供小写金额变量，无法核对大写金额')
  }

  if (opts.milestones && opts.milestones.length > 0) {
    const total = lower ? parseAmountValue(lower[1]) : null
    if (total === null) {
      warnings.push('未提供合同总额，无法校验分期金额之和')
    } else {
      const sum = opts.milestones.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0)
      if (Math.abs(sum - total) > 0.01) {
        errors.push(`分期金额合计 ${Number(sum.toFixed(2))} 与合同总额 ${total} 不一致`)
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

// ==================== 模板填充出库 ====================

function todayString(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || 'contract'
}

export async function renderContractDocx(
  db: Db,
  dataDir: string,
  templateId: number,
  values: Record<string, string | number>,
  opts: { strict?: boolean; milestones?: number[] } = {},
): Promise<{ buffer: Buffer; filename: string; lint: LintResult }> {
  const row = getRow(db, templateId)
  if (!row) throw new Error(`模板 #${templateId} 不存在`)
  const template = toView(row)
  const lint = lintContractValues(template.variables, values, { milestones: opts.milestones })
  if (opts.strict !== false && !lint.ok) {
    throw new Error(`合同合规校验未通过：${lint.errors.join('；')}`)
  }
  const stringValues: Record<string, string> = {}
  for (const [key, val] of Object.entries(values)) {
    if (val !== undefined && val !== null) stringValues[key] = String(val)
  }
  const raw = readTemplateBuffer(dataDir, row)
  const filled = await fillDocxTemplate(raw, stringValues)
  if (filled.leftoverPlaceholders.length > 0) {
    throw new Error(`填充后仍残留占位符：${filled.leftoverPlaceholders.join('、')}`)
  }
  const filename = `${sanitizeFileName(template.name)}-${todayString()}.docx`
  return { buffer: filled.buffer, filename, lint }
}

// ==================== 一句话写合同（交互式追问补全） ====================

export interface DraftContractInput {
  prompt: string
  values?: Record<string, string | number>
  departmentId?: number
}

export interface DraftContractResult {
  template: DocTemplateView
  filledValues: Record<string, string>
  missingVariables: string[]
  followUpQuestions: string[]
  compliance: LintResult
}

const PARTY_VARS = ['甲方', '甲方全称', '甲方名称', '客户名称', '委托方', '发包方', '乙方', '乙方全称']
const DATE_VARS = ['签约日期', '签订日期', '合同日期', '签署日期', '日期']
const PROJECT_VARS = ['项目名称', '项目', '工程名称', '合同名称', '标的']
const MILESTONE_COUNT_VARS = ['付款期数', '分期期数', '期数']
const CLAUSE_HINTS: Array<[string[], string]> = [
  [['违约条款', '违约责任'], '违约'],
  [['开票条款', '发票条款'], '开票'],
  [['付款条款', '付款方式'], '付款'],
  [['争议解决'], '争议'],
]

function extractAmount(prompt: string): number | null {
  const hit =
    /(?:总价|合同金额|合同总价|总金额|价款|金额|报价)\s*(?:为|是|[:：])?\s*([0-9]+(?:\.[0-9]+)?)\s*(万元|万|元)?/.exec(prompt) ??
    /([0-9]+(?:\.[0-9]+)?)\s*(万元|万|元)/.exec(prompt)
  if (!hit) return null
  const n = Number(hit[1])
  if (!Number.isFinite(n)) return null
  const unit = hit[2] ?? ''
  return unit.startsWith('万') ? Math.round(n * 10000 * 100) / 100 : n
}

function formatAmountValue(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2)
}

function extractMilestoneCount(prompt: string): number | null {
  const hit = /(?:分|按|分\s*为)?\s*(\d+)\s*期/.exec(prompt)
  if (!hit) return null
  const n = Number(hit[1])
  return Number.isInteger(n) && n > 0 ? n : null
}

function extractProjectName(prompt: string): string | null {
  const hit = /(?:写|起草|拟|生成|签)(?:一份|一个|份)?([^，,。；;]{1,40}?)(?:合同|协议)/.exec(prompt)
  if (!hit) return null
  const name = hit[1].trim()
  return name || null
}

export async function draftContractFromPrompt(
  db: Db,
  dataDir: string,
  templateId: number,
  input: DraftContractInput,
): Promise<DraftContractResult> {
  const row = getRow(db, templateId)
  if (!row) throw new Error(`模板 #${templateId} 不存在`)
  const template = toView(row)
  const prompt = (input.prompt ?? '').trim()

  const filled: Record<string, string> = {}
  for (const variable of template.variables) {
    // 优先采用调用方显式传入的值
    if (input.values && Object.prototype.hasOwnProperty.call(input.values, variable)) {
      const raw = input.values[variable]
      if (raw !== undefined && raw !== null && String(raw).trim() !== '') filled[variable] = String(raw).trim()
    }
  }

  const aliasRows = db
    .prepare(`SELECT alias_name, canonical_name FROM entity_aliases ORDER BY LENGTH(alias_name) DESC`)
    .all() as Array<{ alias_name: string; canonical_name: string }>
  let matchedCanonical = ''
  for (const alias of aliasRows) {
    if (alias.alias_name && prompt.includes(alias.alias_name)) {
      matchedCanonical = alias.canonical_name
      break
    }
  }
  if (matchedCanonical) {
    for (const variable of template.variables) {
      if (!filled[variable] && PARTY_VARS.includes(variable)) filled[variable] = matchedCanonical
    }
  }

  const amount = extractAmount(prompt)
  const milestoneCount = extractMilestoneCount(prompt)
  const projectName = extractProjectName(prompt)
  const today = todayString()

  for (const variable of template.variables) {
    if (filled[variable]) continue
    if (amount !== null && (LOWER_AMOUNT_KEYS.includes(variable) || variable === '合同金额（小写）')) {
      filled[variable] = formatAmountValue(amount)
    } else if (DATE_VARS.includes(variable)) {
      filled[variable] = today
    } else if (milestoneCount !== null && MILESTONE_COUNT_VARS.includes(variable)) {
      filled[variable] = String(milestoneCount)
    } else if (projectName && PROJECT_VARS.includes(variable)) {
      filled[variable] = projectName
    }
  }

  // 金额大写依据已确定的小写金额自动换算
  let resolvedTotal = amount
  const lowerFilled = firstPresent(LOWER_AMOUNT_KEYS, filled)
  if (lowerFilled) {
    const parsed = parseAmountValue(lowerFilled[1])
    if (parsed !== null && parsed >= 0) resolvedTotal = parsed
  }
  for (const variable of template.variables) {
    if (filled[variable]) continue
    if (UPPER_AMOUNT_KEYS.includes(variable) && resolvedTotal !== null && resolvedTotal >= 0) {
      filled[variable] = amountToChineseUpper(resolvedTotal)
    }
  }

  // 部门 MEMORY.md 补全默认条款上下文
  if (input.departmentId !== undefined && input.departmentId !== null) {
    try {
      const memory = readDepartmentMemory(db, dataDir, input.departmentId, { maxChars: 4000 })
      const lines = memory.contentMd.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0)
      for (const [vars, keyword] of CLAUSE_HINTS) {
        const target = template.variables.find((v) => vars.includes(v) && !filled[v])
        if (!target) continue
        const line = lines.find((l) => l.includes(keyword))
        if (line) filled[target] = line.replace(/^[-*#>\s]+/, '').slice(0, 500)
      }
    } catch {
      /* 部门不存在或无记忆文件时忽略 */
    }
  }

  const missingVariables = template.variables.filter((v) => !filled[v] || !String(filled[v]).trim())
  const followUpQuestions = missingVariables.map((v) => `请补充「${v}」的具体内容？`)
  const compliance = lintContractValues(template.variables, filled)

  return { template, filledValues: filled, missingVariables, followUpQuestions, compliance }
}

// ==================== 同步生成待确认合同草稿（HITL） ====================

const FIELD_ALIAS_MAP: Array<[string, string]> = [
  ['合同编号', 'contract_no'],
  ['甲方全称', 'customer_name'],
  ['客户名称', 'customer_name'],
  ['甲方', 'customer_name'],
  ['项目名称', 'project_name'],
  ['合同名称', 'project_name'],
  ['合同金额', 'total_amount'],
  ['合同总价', 'total_amount'],
  ['小写金额', 'total_amount'],
  ['签订日期', 'sign_date'],
  ['签约日期', 'sign_date'],
]

export interface SyncContractDraftInput {
  templateName: string
  templateId?: number
  values: Record<string, string | number>
  username: string
}

export function syncContractToDraft(db: Db, input: SyncContractDraftInput): CreateDraftResult {
  const stringValues: Record<string, string> = {}
  for (const [key, val] of Object.entries(input.values ?? {})) {
    if (val !== undefined && val !== null) stringValues[key] = String(val).trim()
  }
  const fields: Record<string, any> = { template_name: input.templateName, ...stringValues }
  for (const [cn, en] of FIELD_ALIAS_MAP) {
    if (fields[en] !== undefined) continue
    const value = stringValues[cn]
    if (!value) continue
    if (en === 'total_amount') {
      const num = parseAmountValue(value)
      if (num !== null) fields[en] = num
    } else {
      fields[en] = value
    }
  }
  const customer = fields.customer_name ?? ''
  const summary = `${input.templateName} 合同草稿${customer ? `（${customer}）` : ''}`

  return createDraft(db, {
    source_origin: 'chat',
    record_type: 'contract',
    summary,
    fields,
    source_ref: input.templateId ? `doc_template:${input.templateId}` : `doc_template:${input.templateName}`,
    confidence: 0.8,
    created_by: input.username,
  })
}
