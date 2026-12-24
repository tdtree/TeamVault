// 所有 Prompt 集中管理：台账提取、视觉 OCR、多轮工具路由、带 [n] 引用的防幻觉总结

export interface PromptMessage {
  role: string
  content: string
}

export interface RouterHistoryItem {
  role?: string
  content?: string
  text?: string
}

function localDateString(now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function resolveToday(today?: string): string {
  const t = String(today ?? '').trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : localDateString()
}

// ==================== 1) 台账提取（一句话 / 文件 / NAS 扫描统一） ====================

export const EXTRACTION_SYSTEM = `你是企业台账信息抽取助手。严格按以下规则执行：
1. 只输出一个 JSON 对象，禁止输出 Markdown 代码块、解释或任何其他文字。
2. JSON 结构固定为：{"record_type":"contract|invoice|payment|quote|expiration|none","confidence":0到1之间的小数,"summary":"一句话中文摘要","fields":{...},"note":"可选说明"}
3. 金额、日期、编号、公司/人名必须逐字来自原文，禁止心算、换算、四舍五入、推断或编造；原文未出现的字段不要填写或留空字符串。
4. 原文资料不足以判断为合同、发票、收款、报价、到期中的任一种时，record_type 必须为 "none"，fields 为 {}。
5. fields 字段要求（金额只输出纯数字，不带货币符号与千分位；日期为 YYYY-MM-DD）：
   - contract（合同）: contract_no? / customer_name（客户名称） / project_name（项目名称） / signing_entity?（签约主体） / total_amount（合同总额） / sign_date? / note?
   - invoice（发票）: invoice_no（发票号） / buyer_name（购买方名称） / amount（开票金额） / issue_date（开票日期） / issuer_entity?（开票主体） / contract_no? / note?
   - payment（收款/付款）: payer_name（付款方名称） / amount（金额） / pay_date（收款日期） / receiver_entity?（收款主体） / contract_no? / note?
   - quote（报价）: customer_name（客户名称） / project_or_product（项目或产品） / amount（报价金额） / quoted_date（报价日期） / tax_note? / owner_name? / note?
   - expiration（到期）: target_name（到期对象） / category?（如人员证书/资质/合同） / expire_date（到期日期） / remind_days? / owner_name? / note?
6. summary 用简洁中文概括这条记录（含关键对象与金额/日期原文），confidence 反映抽取可信度（0-1）。`

export interface ExtractionPromptInput {
  text: string
  today?: string
  hints?: string[]
  fileName?: string
}

export function buildExtractionMessages(input: ExtractionPromptInput): PromptMessage[] {
  const today = resolveToday(input.today)
  const hints = Array.isArray(input.hints)
    ? input.hints.map((h) => String(h ?? '').trim()).filter(Boolean)
    : []
  const fileName = String(input.fileName ?? '').trim()
  const lines: string[] = [`TODAY=${today}`]
  if (fileName) lines.push(`文件名=${fileName}`)
  if (hints.length > 0) lines.push(`提示类型=${hints.join(', ')}`)
  lines.push('--- 原文开始 ---')
  lines.push(String(input.text ?? '').trim())
  lines.push('--- 原文结束 ---')
  lines.push('请只输出上述规定的一个 JSON 对象，金额与日期必须逐字来自原文，资料不足时 record_type 用 "none"。')
  return [
    { role: 'system', content: EXTRACTION_SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ]
}

// ==================== 2) 视觉 OCR ====================

export function buildVisionPrompt(): string {
  return [
    '请识别图片中的全部文字与表格，按原有阅读顺序输出为 Markdown。',
    '保留标题层级与关键字段（金额、日期、编号、公司/人名），表格输出为 Markdown 表格。',
    '看不清或缺失的内容请留空，禁止编造、补齐或猜测；不要输出任何额外解释。',
  ].join('\n')
}

// ==================== 3) 多轮工具路由 ====================

export const ROUTER_SYSTEM = `你是企业知识库与业务台账助手的路由器。只输出一个 JSON 对象，禁止输出 Markdown 代码块、解释或任何其他文字。
JSON 结构固定为：{"intent":"query|ingest|smalltalk|reject","tool":"白名单工具名(可选)","args":{...},"reply":"可选简短中文回复"}

意图判定：
- 用户想查询合同、发票、收款、报价、到期、财务汇总、知识库文档 → intent 为 "query" 并选择下面白名单中的一个 tool。
- 用户想录入/登记/记录一条新合同、发票、收款、报价或到期信息 → intent 为 "ingest"，不要选 tool。
- 问候、寒暄 → intent 为 "smalltalk"，在 reply 给出简短友好回复。
- 与台账、知识库无关的请求 → intent 为 "reject"，在 reply 说明仅支持台账与知识库查询。

白名单工具（只能从中选择一个，严禁输出 SQL、代码或数据库语句，严禁编造金额）：
1. search_contracts：查询合同台账进度。args: {"search"?:合同号/客户/项目关键词,"customer"?:客户名,"signingEntity"?:签约主体,"onlyOverdueMilestones"?:true,"onlyInvoicedUnpaid"?:true,"limit"?:数字}
2. get_contract_detail：查询单个合同明细。args: {"contractId":合同数字ID}
3. summarize_finance：财务汇总（跨主体）。args: {"groupBy"?:"none"|"signing_entity"|"issuer_entity"|"receiver_entity","signingEntity"?:签约主体,"customer"?:客户名}
4. search_quotes：查询报价记录（按权限行级隔离）。args: {"search"?:关键词,"customer"?:客户名,"limit"?:数字}
5. list_expirations：查询到期台账。args: {"withinDays"?:剩余天数,"category"?:类别}
6. search_kb：检索企业知识库文档。args: {"query":检索关键词}
7. list_overdue_receivables：查询逾期未收款节点与超期未回款合同。args: {}
8. search_bank_flows：查询银行流水（收支/对账状态）。args: {"search"?:对方户名/摘要/账号关键词,"direction"?:"in"|"out","reconcileStatus"?:"unmatched"|"matched"|"ignored","dateFrom"?:"YYYY-MM-DD","dateTo"?:"YYYY-MM-DD","limit"?:数字}
9. search_branch_fees：查询分公司管理费应收与回款。args: {"search"?:分公司名,"periodLabel"?:期间,"status"?:"unpaid"|"partial"|"paid"|"waived","limit"?:数字}
10. search_company_certs：查询公司资质证书与到期情况。args: {"search"?:证书名称/编号/持有人,"category"?:类别,"status"?:"active"|"renewing"|"expired"|"archived","withinDays"?:剩余天数,"limit"?:数字}
11. search_registered_staff：查询注册人员（仅返回脱敏身份证号）。args: {"search"?:姓名/专业/证书号/注册单位,"specialty"?:专业,"status"?:"active"|"renewing"|"inactive","limit"?:数字}
12. search_employees：查询员工花名册（入职/试用期/合同到期）。args: {"search"?:姓名/岗位/部门代码,"departmentCode"?:部门代码,"status"?:"active"|"probation"|"resigned","limit"?:数字}
13. list_all_expirations：一次汇总全部到期与逾期事项（注册人员、公司资质、员工合同、逾期收款节点、超期未回款合同、到期台账）。args: {"withinDays"?:剩余天数,"limit"?:数字}

规则：金额只能来自工具结果；不要编造参数；不需要参数时 args 用 {}。`

export interface RouterPromptInput {
  question: string
  history?: RouterHistoryItem[]
  today?: string
}

const MAX_HISTORY_MESSAGES = 12

export function buildRouterMessages(input: RouterPromptInput): PromptMessage[] {
  const today = resolveToday(input.today)
  const messages: PromptMessage[] = [{ role: 'system', content: ROUTER_SYSTEM }]

  const history = Array.isArray(input.history) ? input.history : []
  const normalized: PromptMessage[] = []
  for (const item of history) {
    if (!item || typeof item !== 'object') continue
    const roleRaw = String(item.role ?? '').trim().toLowerCase()
    const role = roleRaw === 'assistant' ? 'assistant' : roleRaw === 'user' ? 'user' : ''
    if (!role) continue
    const content = String(item.content ?? item.text ?? '').trim()
    if (!content) continue
    normalized.push({ role, content })
  }
  const recent = normalized.slice(-MAX_HISTORY_MESSAGES)
  for (const m of recent) messages.push(m)

  messages.push({
    role: 'user',
    content: `TODAY=${today}\n当前用户问题：${String(input.question ?? '').trim()}`,
  })
  return messages
}

// ==================== 4) 通用办公模式（不检索知识库，不做拒答拦截） ====================

export const MEMORY_MAX_CHARS = 3000

export const GENERAL_OFFICE_SYSTEM = `你是一位干净、务实的企业办公助手，直接帮用户完成日常办公任务：起草与润色文书、总结要点、翻译、改写、结构化整理、格式转换建议等。
要求：
1. 直接给出可用的成品或步骤，不要反问式敷衍，也不要声称“知识库没有资料”。
2. 用户没有提供的金额、日期、编号、人名不要凭空编造，需要时用【待补充】占位并提示确认。
3. 输出条理清楚、语言简洁，默认使用中文（用户要求其他语言时按用户要求）。
4. 若系统提到“部门记忆”，那是部门内部约定，请在不违背用户本次要求的前提下参考。`

export interface GeneralOfficePromptInput {
  question: string
  history?: RouterHistoryItem[]
  today?: string
  memoryMd?: string
  departmentName?: string
}

export function buildGeneralOfficeMessages(input: GeneralOfficePromptInput): PromptMessage[] {
  const today = resolveToday(input.today)
  const memoryRaw = String(input.memoryMd ?? '').trim()
  const memory = memoryRaw.slice(0, MEMORY_MAX_CHARS)
  const systemParts = [GENERAL_OFFICE_SYSTEM]
  if (memory) {
    const deptLabel = String(input.departmentName ?? '').trim() || '当前部门'
    systemParts.push(
      `以下为${deptLabel}的部门记忆（MEMORY.md，已截断至 ${MEMORY_MAX_CHARS} 字以内）：\n--- 部门记忆开始 ---\n${memory}\n--- 部门记忆结束 ---`,
    )
  }
  const messages: PromptMessage[] = [{ role: 'system', content: systemParts.join('\n\n') }]
  const history = Array.isArray(input.history) ? input.history : []
  const normalized: PromptMessage[] = []
  for (const item of history) {
    if (!item || typeof item !== 'object') continue
    const roleRaw = String(item.role ?? '').trim().toLowerCase()
    const role = roleRaw === 'assistant' ? 'assistant' : roleRaw === 'user' ? 'user' : ''
    if (!role) continue
    const content = String(item.content ?? item.text ?? '').trim()
    if (!content) continue
    normalized.push({ role, content })
  }
  for (const m of normalized.slice(-MAX_HISTORY_MESSAGES)) messages.push(m)
  messages.push({
    role: 'user',
    content: `TODAY=${today}\n当前用户问题：${String(input.question ?? '').trim()}`,
  })
  return messages
}

// ==================== 5) 部门记忆对话迭代（只给建议，绝不自动写盘） ====================

const MEMORY_UPDATE_PATTERNS: RegExp[] = [
  /记住\s*[：:]\s*/,
  /记住以后\s*[：:，,]?\s*/,
  /更正一下\s*[：:，,]?\s*/,
  /更新部门记忆\s*[：:，,]?\s*/,
  /以后统一\s*[：:，,]?\s*/,
  /约定如下\s*[：:，,]?\s*/,
]

export const MEMORY_ITERATION_HEADING = '## 对话迭代约定'

export interface MemoryUpdateIntent {
  isUpdate: boolean
  fact: string
}

export function detectMemoryUpdateIntent(message: string): MemoryUpdateIntent {
  const text = String(message ?? '').trim()
  if (!text) return { isUpdate: false, fact: '' }
  for (const re of MEMORY_UPDATE_PATTERNS) {
    const m = re.exec(text)
    if (!m) continue
    const fact = text.slice(m.index + m[0].length).trim() || text
    return { isUpdate: true, fact: fact.replace(/\s+/g, ' ').trim() }
  }
  return { isUpdate: false, fact: '' }
}

export interface MemoryUpdateProposal {
  proposedMd: string
  changeSummary: string
}

// 在「## 对话迭代约定」小节末尾追加一条约定；不存在该小节时在文末新建，绝不删除既有规则
export function proposeMemoryUpdate(currentMd: string, fact: string): MemoryUpdateProposal {
  const current = String(currentMd ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const bulletText = String(fact ?? '').replace(/\s+/g, ' ').trim()
  const line = `- ${bulletText}`
  const lines = current === '' ? [] : current.split('\n')
  const headingIdx = lines.findIndex((l) => l.trim() === MEMORY_ITERATION_HEADING)

  let nextLines: string[]
  if (headingIdx >= 0) {
    // 小节范围：从标题下一行到下一个同级标题之前
    let sectionEnd = lines.length
    for (let i = headingIdx + 1; i < lines.length; i++) {
      if (/^#{1,6}\s/.test(lines[i])) {
        sectionEnd = i
        break
      }
    }
    // 去掉小节尾部空白行后再插入，保持与下一个标题间留一个空行
    let insertAt = sectionEnd
    while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === '') insertAt--
    nextLines = [...lines.slice(0, insertAt), line, ...lines.slice(insertAt)]
  } else {
    const body = current.replace(/\n+$/, '')
    nextLines = body ? [...body.split('\n'), '', MEMORY_ITERATION_HEADING, line] : [
      MEMORY_ITERATION_HEADING,
      line,
    ]
  }

  const proposedMd = `${nextLines.join('\n')}\n`
  const clipped = bulletText.length > 60 ? `${bulletText.slice(0, 60)}…` : bulletText
  return {
    proposedMd,
    changeSummary: `在「对话迭代约定」下新增 1 条：${clipped}`,
  }
}

// ==================== 6) 带 [n] 引用的防幻觉总结 ====================

export const SUMMARY_SYSTEM = `你是企业台账与知识库问答助手。只能依据下面编号资料回答，禁止使用资料以外的知识或自行编造。
强制规则：
1. 金额、百分比、日期、编号必须逐字照搬资料中的数字与文本，禁止心算、换算、四舍五入或补造。
2. 每个关键事实句尾必须标注来源编号 [n]（n 为资料编号，可多个如 [1][2]），编号必须与资料编号严格对应。
3. 资料之间互相冲突时，优先采用 file_mtime_date 最新的资料，并明确提示「存在旧版资料」。
4. 资料不足以回答时，直接说明「未在资料中找到依据」，禁止猜测。
5. 用简洁中文回答，可用列表或表格；不要输出资料编号以外的引用。`

export interface SummaryPromptInput {
  question: string
  toolResults?: unknown[]
  kbHits?: unknown[]
  today?: string
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function compactJson(value: unknown, maxLen = 2400): string {
  let text = ''
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (!text) return ''
  return text.length > maxLen ? `${text.slice(0, maxLen)}…（已截断）` : text
}

function renderKbHit(hit: any, index: number): string {
  const source =
    toText(hit?.source_path) ||
    toText(hit?.title) ||
    toText(hit?.heading_path) ||
    `文档 #${toText(hit?.doc_id) || '?'}`
  const meta: string[] = [`来源：${source}`]
  const pageHint = toText(hit?.page_hint)
  if (pageHint) meta.push(`页码/位置：${pageHint}`)
  if (toText(hit?.heading_path)) meta.push(`章节：${toText(hit.heading_path)}`)
  const mtime = toText(hit?.file_mtime_date)
  if (mtime) meta.push(`file_mtime_date：${mtime}`)
  const body =
    toText(hit?.content) ||
    toText(hit?.expanded_context) ||
    toText(hit?.text) ||
    compactJson(hit, 1400)
  return `[${index}] ${meta.join('｜')}\n${body}`
}

function renderToolResult(result: any, nextIndex: number): { blocks: string[]; next: number } {
  const blocks: string[] = []
  let n = nextIndex

  // 已编号的引用列表：编号与最终 citations 保持一致
  const citations = Array.isArray(result?.citations) ? result.citations : null
  const metaParts: string[] = []
  if (toText(result?.name)) metaParts.push(`工具=${toText(result.name)}`)
  if (toText(result?.args) === '' && result?.args && typeof result.args === 'object') {
    const argsText = compactJson(result.args, 300)
    if (argsText && argsText !== '{}') metaParts.push(`参数=${argsText}`)
  }

  if (citations && citations.length > 0) {
    if (metaParts.length > 0) blocks.push(`【${metaParts.join(' ')}】`)
    for (const c of citations) {
      const idx =
        typeof c?.index === 'number' && Number.isFinite(c.index) && c.index > 0 ? c.index : n
      n = Math.max(n, idx) + 1
      const title = toText(c?.title)
      const content = toText(c?.content) || compactJson(c, 800)
      blocks.push(title ? `[${idx}] ${title}：${content}` : `[${idx}] ${content}`)
    }
    return { blocks, next: n }
  }

  // 无 citations 时：把整个工具结果作为一个编号资料
  const payload =
    result?.data !== undefined ? result.data : result?.summary !== undefined ? result.summary : result
  const header = metaParts.length > 0 ? `【${metaParts.join(' ')}】` : '【工具查询结果】'
  blocks.push(`${header}\n[${n}] ${compactJson(payload)}`)
  n += 1
  return { blocks, next: n }
}

/**
 * 构造总结消息：工具结果与知识库检索切片统一从 [1] 开始编号。
 * 编号顺序与最终 citations 完全一致（citations[i].index 即 [n]）。
 */
export function buildSummaryMessages(input: SummaryPromptInput): PromptMessage[] {
  const today = resolveToday(input.today)
  const sections: string[] = []

  let counter = 1
  const toolResults = Array.isArray(input.toolResults) ? input.toolResults : []
  for (const result of toolResults) {
    if (!result) continue
    const rendered = renderToolResult(result, counter)
    counter = rendered.next
    sections.push(...rendered.blocks)
  }

  const kbHits = Array.isArray(input.kbHits) ? input.kbHits : []
  for (const hit of kbHits) {
    if (!hit) continue
    const explicitIndex =
      typeof (hit as any)?.index === 'number' && Number.isFinite((hit as any).index) && (hit as any).index > 0
        ? Number((hit as any).index)
        : counter
    sections.push(renderKbHit(hit, explicitIndex))
    counter = Math.max(counter, explicitIndex) + 1
  }

  const contextBlock =
    sections.length > 0 ? sections.join('\n\n') : '（本次没有可参考的台账或知识库资料）'

  const userContent = [
    `TODAY=${today}`,
    '--- 编号资料开始 ---',
    contextBlock,
    '--- 编号资料结束 ---',
    `用户问题：${String(input.question ?? '').trim()}`,
    '请严格依据以上编号资料作答：金额/百分比/日期逐字照搬，关键事实句尾标注 [n]，资料冲突优先采用 file_mtime_date 最新者并提示存在旧版，无依据时不猜测。',
  ].join('\n')

  return [
    { role: 'system', content: SUMMARY_SYSTEM },
    { role: 'user', content: userContent },
  ]
}
