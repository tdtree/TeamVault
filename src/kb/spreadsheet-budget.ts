// 多工作表电子表格公平配额（水注入）与工作簿总览切片工具
// 避免单个大工作表吃满 500k 字符 / 1500 切片上限，导致后续工作表完全无法入库

export interface SpreadsheetBudgetOptions {
  totalMaxChars?: number
  totalMaxChunks?: number
  chunkMaxChars?: number
}

interface ParsedSheetSection {
  headingLine: string
  name: string
  rawBody: string
  fullText: string
  preamble: string[]
  tableHeader: string
  tableSep: string
  dataRows: string[]
  epilogue: string[]
  hasTable: boolean
}

const DEFAULT_TOTAL_MAX_CHARS = 500_000
const DEFAULT_TOTAL_MAX_CHUNKS = 1_500
const DEFAULT_CHUNK_MAX_CHARS = 500
const HEAD_RATIO = 0.8

/**
 * 公平水注入配额分配：需求低于均分的子项足额满足，剩余额度循环均分给未满足的大项。
 */
export function allocateWaterFill(needs: number[], budget: number): number[] {
  const n = needs.length
  const alloc = new Array<number>(n).fill(0)
  if (n === 0 || budget <= 0) return alloc
  let remaining = Math.floor(budget)
  let pool: number[] = []
  for (let i = 0; i < n; i++) {
    if (Math.floor(needs[i]) > 0) pool.push(i)
  }
  while (pool.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / pool.length)
    if (share <= 0) {
      for (let k = 0; k < pool.length && remaining > 0; k++) {
        alloc[pool[k]] += 1
        remaining -= 1
      }
      break
    }
    const next: number[] = []
    let used = 0
    for (const idx of pool) {
      const want = Math.max(0, Math.floor(needs[idx])) - alloc[idx]
      if (want <= share) {
        alloc[idx] += want
        used += want
      } else {
        alloc[idx] += share
        used += share
        next.push(idx)
      }
    }
    remaining -= used
    if (used === 0) break
    pool = next
  }
  return alloc
}

/**
 * 按行切分超长工作簿摘要（保证第 0 块包含总表数与完整工作表目录）。
 */
export function splitSummaryText(summaryText: string, maxChars = 700): string[] {
  const text = String(summaryText ?? '').trim()
  if (!text) return []
  const cap = Math.max(200, Math.floor(maxChars))
  if (text.length <= cap) return [text]
  const lines = text.split('\n')
  const out: string[] = []
  let buf = ''
  for (const line of lines) {
    if (!buf) {
      if (line.length <= cap) {
        buf = line
      } else {
        for (let p = 0; p < line.length; p += cap) {
          out.push(line.slice(p, p + cap).trim())
        }
      }
      continue
    }
    if (buf.length + 1 + line.length <= cap) {
      buf += '\n' + line
    } else {
      out.push(buf)
      if (line.length <= cap) {
        buf = line
      } else {
        buf = ''
        for (let p = 0; p < line.length; p += cap) {
          out.push(line.slice(p, p + cap).trim())
        }
      }
    }
  }
  if (buf) out.push(buf)
  return out.filter(Boolean)
}

function isSepLine(line: string): boolean {
  const t = line.trim()
  if (!t.startsWith('|')) return false
  let hasDash = false
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (ch === '-') hasDash = true
    else if (ch !== '|' && ch !== ':' && ch !== ' ' && ch !== '\t') return false
  }
  return hasDash
}

function splitSheetsByH2(markdown: string): { prefix: string; sections: ParsedSheetSection[] } {
  const raw = String(markdown ?? '').replace(/\r\n?/g, '\n')
  const starts: number[] = []
  if (raw.startsWith('## ')) starts.push(0)
  let pos = 0
  while (pos < raw.length) {
    const hit = raw.indexOf('\n## ', pos)
    if (hit < 0) break
    starts.push(hit + 1)
    pos = hit + 4
  }
  if (starts.length < 2) return { prefix: '', sections: [] }

  const prefix = starts[0] > 0 ? raw.slice(0, starts[0]).trimEnd() : ''
  const sections: ParsedSheetSection[] = []
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]
    const e = i + 1 < starts.length ? starts[i + 1] : raw.length
    const block = raw.slice(s, e).trimEnd()
    const nl = block.indexOf('\n')
    const headingLine = nl >= 0 ? block.slice(0, nl).trim() : block.trim()
    const rawBody = nl >= 0 ? block.slice(nl + 1) : ''
    const name = headingLine.replace(/^##\s+/, '').trim()
    sections.push(parseSectionStructure(headingLine, name, rawBody, block))
  }
  return { prefix, sections }
}

function parseSectionStructure(
  headingLine: string,
  name: string,
  rawBody: string,
  fullText: string,
): ParsedSheetSection {
  const preamble: string[] = []
  const dataRows: string[] = []
  const epilogue: string[] = []
  let tableHeader = ''
  let tableSep = ''
  let hasTable = false
  let state: 'pre' | 'table' | 'post' = 'pre'

  let pos = 0
  while (pos <= rawBody.length) {
    const nl = rawBody.indexOf('\n', pos)
    const line = nl >= 0 ? rawBody.slice(pos, nl) : rawBody.slice(pos)
    const trimmed = line.trim()
    if (state === 'pre') {
      if (trimmed.startsWith('|')) {
        const nextNl = nl >= 0 ? rawBody.indexOf('\n', nl + 1) : -1
        const nextLine =
          nl >= 0 ? (nextNl >= 0 ? rawBody.slice(nl + 1, nextNl) : rawBody.slice(nl + 1)) : ''
        if (isSepLine(nextLine)) {
          hasTable = true
          tableHeader = trimmed
          tableSep = nextLine.trim()
          state = 'table'
          if (nextNl < 0) break
          pos = nextNl + 1
          continue
        }
        hasTable = true
        dataRows.push(trimmed)
        state = 'table'
      } else {
        preamble.push(line)
      }
    } else if (state === 'table') {
      if (trimmed.startsWith('|')) {
        dataRows.push(trimmed)
      } else {
        state = 'post'
        epilogue.push(line)
      }
    } else {
      epilogue.push(line)
    }
    if (nl < 0) break
    pos = nl + 1
  }

  while (preamble.length > 0 && preamble[preamble.length - 1].trim() === '') preamble.pop()
  while (preamble.length > 0 && preamble[0].trim() === '') preamble.shift()
  while (epilogue.length > 0 && epilogue[epilogue.length - 1].trim() === '') epilogue.pop()

  return { headingLine, name, rawBody, fullText, preamble, tableHeader, tableSep, dataRows, epilogue, hasTable }
}

/**
 * 与 chunker.ts splitTable 的 0.6 阈值对齐的零分配切片数估算。
 */
export function estimateSectionChunks(sec: ParsedSheetSection, chunkMaxChars: number): number {
  const maxC = Math.max(32, Math.floor(chunkMaxChars))
  let chunks = 0
  if (sec.preamble.length > 0) {
    const preLen = sec.preamble.reduce((sum, l) => sum + l.length + 1, 0)
    chunks += Math.max(1, Math.ceil(preLen / maxC))
  }
  if (sec.hasTable && sec.tableHeader && sec.tableSep) {
    const baseLen = sec.tableHeader.length + 1 + sec.tableSep.length
    if (baseLen > Math.floor(maxC * 0.6)) {
      chunks += Math.max(1, Math.ceil(baseLen / maxC))
      for (const r of sec.dataRows) chunks += Math.max(1, Math.ceil(r.length / maxC))
    } else {
      let curRows = 0
      let curLen = baseLen
      for (const r of sec.dataRows) {
        if (baseLen + 1 + r.length > maxC) {
          if (curRows > 0) {
            chunks += 1
            curRows = 0
            curLen = baseLen
          }
          const budget = Math.max(1, maxC - baseLen - 1)
          chunks += Math.max(1, Math.ceil(r.length / budget))
        } else if (curRows > 0 && curLen + 1 + r.length > maxC) {
          chunks += 1
          curRows = 1
          curLen = baseLen + 1 + r.length
        } else {
          curRows += 1
          curLen += 1 + r.length
        }
      }
      if (curRows > 0) chunks += 1
      if (sec.dataRows.length === 0) chunks += 1
    }
  } else {
    chunks += Math.max(1, Math.ceil(sec.rawBody.length / maxC))
  }
  if (sec.epilogue.length > 0) {
    const epiLen = sec.epilogue.reduce((sum, l) => sum + l.length + 1, 0)
    chunks += Math.max(1, Math.ceil(epiLen / maxC))
  }
  return Math.max(1, chunks)
}

function estimateRowChunks(rowLen: number, baseLen: number, maxC: number, repeatsHeader: boolean): number {
  if (repeatsHeader) {
    const budget = Math.max(1, maxC - baseLen - 1)
    return Math.max(1, Math.ceil(rowLen / budget))
  }
  return Math.max(1, Math.ceil(rowLen / maxC))
}

function sliceTableSection(
  sec: ParsedSheetSection,
  charQuota: number,
  chunkQuota: number,
  chunkMaxChars: number,
): string {
  const maxC = Math.max(32, Math.floor(chunkMaxChars))
  const totalRows = sec.dataRows.length
  const preText = sec.preamble.length > 0 ? sec.preamble.slice(0, 3).join('\n').slice(0, 300) : ''
  const hasHdr = Boolean(sec.tableHeader && sec.tableSep)
  const baseLen = hasHdr ? sec.tableHeader.length + 1 + sec.tableSep.length : 0
  const repeatsHeader = hasHdr && baseLen <= Math.floor(maxC * 0.6)
  const noticeTemplate = (h: number, t: number) =>
    `> [工作表较长，共约 ${totalRows} 行，已按配额保留前 ${h} 行与末 ${t} 行；完整明细请预览或下载原文件]`
  const minNoticeLen = noticeTemplate(totalRows, totalRows).length + 4
  const fixedChars = sec.headingLine.length + (preText ? preText.length + 2 : 0) + baseLen + minNoticeLen + 8
  const bodyCharBudget = Math.max(0, charQuota - fixedChars)

  const preChunks = preText ? Math.max(1, Math.ceil(preText.length / maxC)) : 0
  const headerChunks = hasHdr && !repeatsHeader ? Math.max(1, Math.ceil(baseLen / maxC)) : 0
  const fixedChunks = preChunks + headerChunks + 1 // 预留 1 块给截断说明
  const bodyChunkBudget = Math.max(0, chunkQuota - fixedChunks)

  if (totalRows === 0 || (bodyCharBudget <= 0 && bodyChunkBudget <= 0)) {
    const notice = `> [工作表较长，共约 ${totalRows} 行，本表仅保留表头概览；完整明细请预览或下载原文件]`
    const parts = [sec.headingLine]
    if (preText) parts.push('', preText)
    if (hasHdr) parts.push('', sec.tableHeader, sec.tableSep)
    parts.push('', notice)
    return parts.join('\n')
  }

  // 在行级预算下切分：80% 头部行 + 20% 尾部行（保留最新记录与合计行）
  const headCharBudget = Math.floor(bodyCharBudget * HEAD_RATIO)
  const tailCharBudget = bodyCharBudget - headCharBudget
  const headChunkBudget = Math.max(1, Math.floor(bodyChunkBudget * HEAD_RATIO))
  const tailChunkBudget = Math.max(0, bodyChunkBudget - headChunkBudget)

  const packSlice = (
    indices: number[],
    charLimit: number,
    chunkLimit: number,
  ): { picked: number; usedChars: number; usedChunks: number } => {
    let usedChars = 0
    let usedChunks = 0
    let curLen = baseLen
    let curRows = 0
    let picked = 0
    for (const idx of indices) {
      const rLen = sec.dataRows[idx].length + 1
      let addChunks = 0
      if (!hasHdr || !repeatsHeader) {
        addChunks = estimateRowChunks(sec.dataRows[idx].length, baseLen, maxC, false)
      } else if (baseLen + 1 + sec.dataRows[idx].length > maxC) {
        addChunks = (curRows > 0 ? 1 : 0) + estimateRowChunks(sec.dataRows[idx].length, baseLen, maxC, true)
      } else if (curRows === 0 || curLen + rLen > maxC) {
        addChunks = 1
      }
      if (picked > 0 && (usedChars + rLen > charLimit || usedChunks + addChunks > chunkLimit)) break
      if (picked === 0 && rLen > charLimit + 200 && chunkLimit <= 0) break
      usedChars += rLen
      if (!hasHdr || !repeatsHeader) {
        usedChunks += addChunks
      } else if (baseLen + 1 + sec.dataRows[idx].length > maxC) {
        usedChunks += addChunks
        curRows = 0
        curLen = baseLen
      } else if (curRows === 0 || curLen + rLen > maxC) {
        usedChunks += 1
        curRows = 1
        curLen = baseLen + rLen
      } else {
        curRows += 1
        curLen += rLen
      }
      picked += 1
    }
    return { picked, usedChars, usedChunks }
  }

  const headIndices = Array.from({ length: totalRows }, (_, i) => i)
  const headRes = packSlice(headIndices, headCharBudget, headChunkBudget)
  const headCount = Math.min(headRes.picked, totalRows)

  let tailCount = 0
  if (headCount < totalRows && tailChunkBudget > 0 && tailCharBudget > 0) {
    const tailIndices: number[] = []
    for (let i = totalRows - 1; i >= headCount; i--) tailIndices.push(i)
    const spareChars = Math.max(0, headCharBudget - headRes.usedChars)
    const spareChunks = Math.max(0, headChunkBudget - headRes.usedChunks)
    const tailRes = packSlice(tailIndices, tailCharBudget + spareChars, tailChunkBudget + spareChunks)
    tailCount = Math.min(tailRes.picked, totalRows - headCount)
  }

  if (headCount + tailCount >= totalRows) return sec.fullText

  const parts = [sec.headingLine]
  if (preText) parts.push('', preText)
  parts.push('')
  if (hasHdr) parts.push(sec.tableHeader, sec.tableSep)
  for (let i = 0; i < headCount; i++) parts.push(sec.dataRows[i])
  parts.push('', noticeTemplate(headCount, tailCount))
  if (tailCount > 0) {
    parts.push('')
    if (hasHdr) parts.push(sec.tableHeader, sec.tableSep)
    for (let i = totalRows - tailCount; i < totalRows; i++) parts.push(sec.dataRows[i])
  }
  return parts.join('\n')
}

function sliceTextSection(sec: ParsedSheetSection, charQuota: number): string {
  const notice = `\n\n> [工作表内容较长，已按配额保留首尾摘要；完整内容请预览或下载原文件]\n\n`
  const budget = Math.max(0, charQuota - sec.headingLine.length - notice.length - 4)
  if (budget <= 0) {
    return `${sec.headingLine}\n\n> [工作表数量较多，仅保留标题；完整内容请预览或下载原文件]`
  }
  const headLen = Math.floor(budget * HEAD_RATIO)
  const tailLen = budget - headLen
  const body = sec.rawBody.trim()
  if (body.length <= budget) return sec.fullText
  const headCut = body.lastIndexOf('\n', headLen)
  const head = body.slice(0, headCut > headLen * 0.5 ? headCut : headLen).trimEnd()
  const tailStart = Math.max(head.length, body.length - tailLen)
  const tailNl = body.indexOf('\n', tailStart)
  const tail = body.slice(tailNl >= 0 && tailNl < body.length - 1 ? tailNl + 1 : tailStart).trimStart()
  return `${sec.headingLine}\n\n${head}${notice}${tail}`
}

/**
 * 多工作表公平配额裁剪：当多表总字符数或总切片估算超过上限时，
 * 预留完整工作簿总览额度，并用「水注入」算法给每张表分配独立字符与切片配额，
 * 让所有小表/汇总表 100% 完整保留，大明细表保留表头 + 首部 + 尾部行。
 */
export function applySpreadsheetSheetBudget(
  contentMd: string,
  opts: SpreadsheetBudgetOptions = {},
): string {
  const raw = String(contentMd ?? '').replace(/\r\n?/g, '\n')
  if (!raw.trim()) return raw
  const totalMaxChars = Math.max(2000, Math.floor(opts.totalMaxChars ?? DEFAULT_TOTAL_MAX_CHARS))
  const totalMaxChunks = Math.max(20, Math.floor(opts.totalMaxChunks ?? DEFAULT_TOTAL_MAX_CHUNKS))
  const chunkMaxChars = Math.max(32, Math.floor(opts.chunkMaxChars ?? DEFAULT_CHUNK_MAX_CHARS))

  const { prefix, sections } = splitSheetsByH2(raw)
  if (sections.length < 2) return raw

  const charNeeds = sections.map((s) => s.fullText.length + 2)
  const chunkNeeds = sections.map((s) => estimateSectionChunks(s, chunkMaxChars))
  const totalCharNeed = charNeeds.reduce((a, b) => a + b, 0) + (prefix ? prefix.length + 2 : 0)
  const totalChunkNeed = chunkNeeds.reduce((a, b) => a + b, 0)

  // 预留总览切片额度（保证后续 buildExcelSheetSummary 不挤爆 maxChunks）
  const overviewChunkReserve = Math.min(
    Math.max(2, Math.ceil(sections.length / 4)),
    Math.floor(totalMaxChunks * 0.08),
  )
  const overviewCharReserve = Math.min(
    Math.max(600, sections.length * 180 + 300),
    Math.floor(totalMaxChars * 0.06),
  )
  if (
    totalCharNeed <= totalMaxChars &&
    totalChunkNeed + overviewChunkReserve <= totalMaxChunks
  ) {
    return raw
  }

  const sheetCharPool = Math.max(
    sections.length * 120,
    totalMaxChars - overviewCharReserve - (prefix ? Math.min(prefix.length + 2, 2000) : 0),
  )
  const sheetChunkPool = Math.max(sections.length * 2, totalMaxChunks - overviewChunkReserve)
  const charAlloc = allocateWaterFill(charNeeds, sheetCharPool)
  const chunkAlloc = allocateWaterFill(chunkNeeds, sheetChunkPool)

  const parts: string[] = []
  if (prefix) parts.push(prefix.slice(0, 2000))
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]
    if (charNeeds[i] <= charAlloc[i] && chunkNeeds[i] <= chunkAlloc[i]) {
      parts.push(sec.fullText)
    } else if (sec.hasTable) {
      parts.push(sliceTableSection(sec, charAlloc[i], chunkAlloc[i], chunkMaxChars))
    } else {
      parts.push(sliceTextSection(sec, charAlloc[i]))
    }
  }
  return parts.join('\n\n')
}
