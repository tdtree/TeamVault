// Stage 0 零 Token 语料画像、智能关键窗口切片与确定性防幻觉核验器
import { createHash } from 'node:crypto'

export interface DigestableDoc {
  id: number
  space_id: number
  space_name?: string
  department_id?: number | null
  title: string
  category?: string
  source_path: string
  rel_path?: string | null
  file_mtime_date?: string
  content_md: string
  content_hash: string
}

export interface DocDigest {
  doc_id: number
  path: string
  title: string
  mtime: string
  chars: number
  headings: string[]
  signals: string[]
  excerpt: string
  text: string
}

export function sha1Short(input: string, len = 12): string {
  return createHash('sha1').update(String(input ?? '')).digest('hex').slice(0, len)
}

export function normalizeEntityKey(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_—–·()（）\[\]【】《》""''“”‘’]/g, '')
    .slice(0, 80)
}

export function extractDocSourceRef(doc: {
  id: number
  space_id?: number
  source_path?: string
  rel_path?: string | null
}): string {
  const sp = String(doc.source_path ?? '').trim()
  if (/^(nas:|blob:|output:)/.test(sp)) return sp
  if (doc.space_id && doc.rel_path) return `nas:${doc.space_id}:${doc.rel_path}`
  return sp || `doc:${doc.id}`
}

function cleanInline(s: string, maxLen: number): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

export function buildDocDigest(doc: DigestableDoc, excerptMax = 180): DocDigest {
  const content = String(doc.content_md ?? '').replace(/\r\n/g, '\n')
  const headings: string[] = []
  const lines = content.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (/^#{1,4}\s+/.test(line)) {
      const h = cleanInline(line.replace(/^#{1,4}\s+/, ''), 36)
      if (h && headings.length < 6) headings.push(h)
    }
  }
  const signals: string[] = []
  if (/[0-9]+(?:\.[0-9]+)?\s*(?:万|亿)?(?:元|圆)/.test(content) || /[¥￥]\s*[0-9]/.test(content)) signals.push('含金额')
  if (/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(content)) signals.push('含日期')
  if (/\d+(?:\.\d+)?\s*%/.test(content)) signals.push('含比例')
  if (/^\|.+\|.+\|$/m.test(content)) signals.push('含表格')
  if (/签章|盖章|签字/.test(content)) signals.push('含签章')

  const plainBody = content
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/[`>*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const excerpt = plainBody.slice(0, excerptMax)
  const displayPath = String(doc.rel_path || doc.source_path || doc.title || '').replace(/\\/g, '/')
  const parts = [
    `[#${doc.id}] ${displayPath}`,
    `标题:${cleanInline(doc.title, 48)}`,
    doc.file_mtime_date ? `日期:${doc.file_mtime_date}` : '',
    `${content.length}字`,
    headings.length ? `章节:${headings.join('/')}` : '',
    signals.length ? `信号:${signals.join(',')}` : '',
    excerpt ? `摘要:${excerpt}` : '',
  ].filter(Boolean)
  return {
    doc_id: Number(doc.id),
    path: displayPath,
    title: doc.title,
    mtime: String(doc.file_mtime_date ?? ''),
    chars: content.length,
    headings,
    signals,
    excerpt,
    text: parts.join(' | '),
  }
}

export interface CorpusProfile {
  totalDocs: number
  folderStats: Array<{ folder: string; count: number; sampleTitles: string[] }>
  samples: DocDigest[]
  promptText: string
}

function folderPrefixOf(doc: DigestableDoc): string {
  const raw = String(doc.rel_path || doc.source_path || '').replace(/\\/g, '/')
  const stripped = raw.startsWith('nas:') ? raw.slice(raw.indexOf(':', 4) + 1) : raw
  const segs = stripped.split('::')[0].split('/').filter(Boolean)
  if (segs.length <= 1) return doc.category || '根目录'
  return segs.slice(0, Math.min(2, segs.length - 1)).join('/')
}

/**
 * 分层抽样构造轻量语料画像：覆盖每一个目录分支，避免 1000 份文件只看最新 20 份。
 */
export function buildCorpusProfile(docs: DigestableDoc[], maxSamples = 60): CorpusProfile {
  const groups = new Map<string, DigestableDoc[]>()
  for (const doc of docs) {
    const key = folderPrefixOf(doc)
    const arr = groups.get(key)
    if (arr) arr.push(doc)
    else groups.set(key, [doc])
  }
  const folderEntries = Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length)
  const folderStats = folderEntries.slice(0, 40).map(([folder, arr]) => ({
    folder,
    count: arr.length,
    sampleTitles: arr.slice(0, 3).map((d) => cleanInline(d.title, 30)),
  }))

  // 轮询分层抽样，确保每个目录都有代表性样本
  const picked: DigestableDoc[] = []
  const pickedIds = new Set<number>()
  let round = 0
  while (picked.length < maxSamples) {
    let added = 0
    for (const [, arr] of folderEntries) {
      if (picked.length >= maxSamples) break
      if (round < arr.length) {
        const d = arr[round]
        if (!pickedIds.has(d.id)) {
          picked.push(d)
          pickedIds.add(d.id)
          added++
        }
      }
    }
    if (added === 0) break
    round++
  }

  const samples = picked.map((d) => buildDocDigest(d, 140))
  const folderLines = folderStats.map(
    (f) => `- ${f.folder}（${f.count} 篇，例：${f.sampleTitles.join('、')}）`,
  )
  const promptText = [
    `知识库已授权可分析文档总数：${docs.length} 篇（涉及 ${folderEntries.length} 个目录分组）`,
    '目录分布概览：',
    folderLines.join('\n') || '- 无',
    '',
    `分层抽样代表文档指纹（共 ${samples.length} 篇）：`,
    samples.map((s) => s.text).join('\n'),
  ].join('\n')

  return { totalDocs: docs.length, folderStats, samples, promptText }
}

/**
 * 智能关键窗口切片：保留头部元数据 + 按关键词/金额/日期密度打分的中间高价值段落 + 尾部签章/汇总。
 */
export function sliceDocForExtraction(
  contentMd: string,
  keywords: string[],
  maxChars = 12000,
): string {
  const text = String(contentMd ?? '').replace(/\r\n/g, '\n').trim()
  if (text.length <= maxChars) return text

  const headBudget = Math.min(3500, Math.floor(maxChars * 0.35))
  const tailBudget = Math.min(2500, Math.floor(maxChars * 0.22))
  const midBudget = Math.max(0, maxChars - headBudget - tailBudget - 120)

  const head = text.slice(0, headBudget)
  const tail = text.slice(text.length - tailBudget)
  const middle = text.slice(headBudget, text.length - tailBudget)
  if (midBudget < 200 || middle.length <= midBudget) {
    return `${head}\n${middle}\n${tail}`
  }

  const normKws = Array.from(
    new Set(
      keywords
        .flatMap((k) => String(k || '').split(/[\s,，、；;|/]+/))
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2),
    ),
  )

  // 按段落分块打分
  const chunks = middle.split(/\n{2,}/)
  const scored = chunks.map((chunk, idx) => {
    const lower = chunk.toLowerCase()
    let score = 0
    for (const kw of normKws) {
      if (lower.includes(kw)) score += 4
    }
    if (/[0-9]+(?:\.[0-9]+)?\s*(?:万|亿)?元/.test(chunk)) score += 2.5
    if (/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(chunk)) score += 2
    if (/^\|.+\|.+\|$/m.test(chunk)) score += 1.5
    if (/^#{1,4}\s+/.test(chunk.trim())) score += 1
    if (/变更|要求|条款|责任|期限|节点|金额|验收|整改|风险|结论|决议/.test(chunk)) score += 1.8
    return { idx, chunk, score }
  })

  const chosen = new Set<number>()
  let used = 0
  for (const item of [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx)) {
    if (item.score <= 0 && used > midBudget * 0.6) continue
    if (used + item.chunk.length + 12 > midBudget) continue
    chosen.add(item.idx)
    used += item.chunk.length + 12
  }
  const midParts: string[] = []
  let prev = -2
  for (let i = 0; i < scored.length; i++) {
    if (!chosen.has(i)) continue
    if (i > prev + 1) midParts.push('…[已略无关段落]…')
    midParts.push(scored[i].chunk)
    prev = i
  }
  return [head, midParts.length ? midParts.join('\n\n') : '…[中段已按长度精简]…', tail].join('\n\n')
}

export interface EvidenceEntry {
  field: string
  quote: string
  doc_id?: number
  source_ref?: string
}

export interface VerificationResult {
  status: 'verified' | 'partial' | 'unverified'
  unverifiedFields: string[]
}

function normalizeForMatch(s: string): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\s,，￥¥"'“”‘’()（）\[\]【】]/g, '')
}

function numberVariants(val: number): string[] {
  const out = new Set<string>()
  const abs = Math.abs(val)
  const raw = String(abs)
  out.add(raw)
  out.add(abs.toFixed(0))
  out.add(abs.toFixed(2).replace(/\.00$/, ''))
  if (abs >= 10000) {
    const wan = abs / 10000
    out.add(`${Number(wan.toFixed(4))}万`)
    out.add(`${Number(wan.toFixed(2))}万`)
    out.add(`${Number(wan.toFixed(1))}万`)
    out.add(`${wan.toFixed(0)}万`)
  }
  return Array.from(out)
}

function dateVariants(val: string): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(val ?? '').trim())
  if (!m) return [val]
  const y = m[1]
  const mo = m[2]
  const moNo = String(Number(mo))
  const d = m[3]
  const dNo = String(Number(d))
  return [
    `${y}-${mo}-${d}`,
    `${y}-${moNo}-${dNo}`,
    `${y}/${mo}/${d}`,
    `${y}/${moNo}/${dNo}`,
    `${y}.${mo}.${d}`,
    `${y}.${moNo}.${dNo}`,
    `${y}年${mo}月${d}日`,
    `${y}年${moNo}月${dNo}日`,
  ]
}

/**
 * 确定性防幻觉核验：逐字检查抽取值（数字/日期/百分比）和 evidence_quote 是否真实出现在源文档中。
 */
export function verifyExtractedEvidence(
  sourceText: string,
  rowData: Record<string, unknown>,
  columnTypes: Record<string, string>,
  evidence: EvidenceEntry[],
): VerificationResult {
  const normSource = normalizeForMatch(sourceText)
  if (!normSource) return { status: 'unverified', unverifiedFields: ['source'] }

  const unverified: string[] = []
  let checkedCount = 0
  let matchedCount = 0

  for (const [key, val] of Object.entries(rowData ?? {})) {
    if (val === null || val === undefined || val === '') continue
    const type = columnTypes[key] || 'text'
    if (type === 'money' || type === 'percent' || type === 'count') {
      const n = Number(String(val).replace(/[,，\s¥￥%]/g, ''))
      if (!Number.isFinite(n) || n === 0) continue
      checkedCount++
      const variants = type === 'percent'
        ? [String(Math.abs(n)), `${Number(Math.abs(n).toFixed(2))}%`, `${Math.round(Math.abs(n))}%`]
        : numberVariants(n)
      if (variants.some((v) => normSource.includes(normalizeForMatch(v)))) matchedCount++
      else unverified.push(key)
    } else if (type === 'date') {
      const s = String(val).trim().slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) continue
      checkedCount++
      if (dateVariants(s).some((v) => normSource.includes(normalizeForMatch(v)))) matchedCount++
      else unverified.push(key)
    }
  }

  let quoteChecked = 0
  let quoteMatched = 0
  for (const ev of Array.isArray(evidence) ? evidence : []) {
    const q = normalizeForMatch(String(ev?.quote ?? '').replace(/…|\.\.\./g, ''))
    if (q.length < 4) continue
    quoteChecked++
    const probe = q.length > 24 ? q.slice(0, 24) : q
    if (normSource.includes(probe)) quoteMatched++
  }

  if (unverified.length === 0 && (checkedCount > 0 || (quoteChecked > 0 && quoteMatched > 0))) {
    return { status: 'verified', unverifiedFields: [] }
  }
  if (unverified.length === 0 && checkedCount === 0 && quoteChecked === 0) {
    return { status: 'partial', unverifiedFields: [] }
  }
  if (matchedCount > 0 || quoteMatched > 0) {
    return { status: 'partial', unverifiedFields: unverified }
  }
  return { status: 'unverified', unverifiedFields: unverified }
}
