// Markdown 切片：标题栈 + 时效注入 + 长表格自动续表头 + chunk_index 编排
import { basename } from 'node:path'
import { splitSummaryText } from './spreadsheet-budget.js'
import { segmentText } from './tokenizer.js'

export interface ChunkDraft {
  chunk_index: number
  heading_path: string
  page_hint: string
  content: string
  context_text: string
  segmented_text: string
}

export interface ChunkMarkdownInput {
  title: string
  contentMd: string
  relPath?: string
  mtimeDate?: string
  category?: string
  departmentName?: string
  spaceName?: string
  contextNote?: string
  maxChars?: number
  /** 单文档最大切片数上限（防止超大型表格/日志产生数万切片撑爆内存与数据库） */
  maxChunks?: number
}

export interface ChunkHeaderContext {
  sourceLabel: string
  mtimeDate?: string
  headingPath: string
  departmentName?: string
  spaceName?: string
  contextNote?: string
}

export interface TocEntry {
  level: number
  title: string
  pageHint: string
}

const EXCEL_EXT_RE = /\.(xlsx|xls|ods|csv)$/i
const AMOUNT_HEADER_RE = /金额|单价|总价|合计|小计|税额|含税|未税|未收|已收|应收|实付|余额|报价|费用|款项/

// 构造切片面包屑头：未传部门/空间/说明时保持旧格式兼容；传入时执行 0-LLM Contextual Retrieval 前缀注入
export function formatChunkHeader(ctx: ChunkHeaderContext): string {
  const dept = String(ctx.departmentName ?? '').trim()
  const space = String(ctx.spaceName ?? '').trim()
  const note = String(ctx.contextNote ?? '').trim()
  const sourceLabel = String(ctx.sourceLabel ?? '').trim()
  const mtimeDate = String(ctx.mtimeDate ?? '').trim()
  const headingPath = String(ctx.headingPath ?? '').trim()
  if (!dept && !space && !note) {
    return `[${sourceLabel} | ${mtimeDate}] ${headingPath}`
  }
  const parts: string[] = []
  if (dept) parts.push(`部门:${dept}`)
  if (space) parts.push(`空间:${space}`)
  if (sourceLabel) parts.push(`路径:${sourceLabel}`)
  if (mtimeDate) parts.push(mtimeDate)
  if (note) parts.push(`说明:${note}`)
  return `[${parts.join(' | ')}] ${headingPath}`
}

// 缓存命中时用最新目录上下文刷新切片 context_text 与 segmented_text
export function applyChunkContextPrefix<T extends { heading_path: string; content: string; context_text: string; segmented_text: string }>(
  chunks: T[],
  ctx: { relPath?: string; title?: string; mtimeDate?: string; departmentName?: string; spaceName?: string; contextNote?: string },
): T[] {
  const dept = String(ctx.departmentName ?? '').trim()
  const space = String(ctx.spaceName ?? '').trim()
  const note = String(ctx.contextNote ?? '').trim()
  if (!dept && !space && !note) return chunks
  const sourceLabel = String(ctx.relPath ?? ctx.title ?? '').trim()
  const mtimeDate = String(ctx.mtimeDate ?? '').trim()
  return chunks.map((c) => {
    const header = formatChunkHeader({
      sourceLabel,
      mtimeDate,
      headingPath: c.heading_path,
      departmentName: dept,
      spaceName: space,
      contextNote: note,
    })
    const context_text = `${header}\n${c.content}`
    return {
      ...c,
      context_text,
      segmented_text: segmentText(context_text),
    }
  })
}

const MAX_SUMMARY_SCAN_CHARS = 500_000
const MAX_SUMMARY_SHEETS = 100
const MAX_COMPACT_SEP_COLS = 40
const SHEET_TRUNC_NOTE_RE = /^>\s*\[工作表较长，共约\s*(\d+)\s*行，已按配额保留前\s*(\d+)\s*行与末\s*(\d+)\s*行/
const SHEET_HDR_ONLY_RE = /^>\s*\[工作表较长，共约\s*(\d+)\s*行，本表仅保留表头概览/

function countMdRowNonEmpty(slim: string): number {
  const body = slim.endsWith('|') ? slim.slice(1, -1) : slim.slice(1)
  let count = 0
  let hasChar = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\' && body[i + 1] === '|') {
      hasChar = true
      i++
    } else if (ch === '|') {
      if (hasChar) count++
      hasChar = false
    } else if (ch !== ' ' && ch !== '\t') {
      hasChar = true
    }
  }
  if (hasChar) count++
  return count
}

function liftSingleCellText(slim: string): string {
  const body = slim.endsWith('|') ? slim.slice(1, -1) : slim.slice(1)
  return body.replace(/\\\|/g, '|').trim()
}

// 压缩电子表格 Markdown：逐行扫描（不 split 整文），剥离尾部空列与全空数据行，
// 并修复因空表头被剥离导致的孤立 | --- | 行（提升单单元格标题横幅并补齐真实表头分隔行）
export function compactSpreadsheetMarkdown(contentMd: string): string {
  const raw = normalizeContent(contentMd ?? '')
  if (!raw) return ''
  const out: string[] = []
  let pos = 0
  let prevHeaderCols = 0
  let inTable = false
  let pendingOrphanSep = false
  let bannerBuf: string[] = []
  let blankRun = 0

  const flushBannerAsTable = (): void => {
    if (bannerBuf.length === 0) return
    out.push(bannerBuf[0])
    out.push('| --- |')
    for (let i = 1; i < bannerBuf.length; i++) out.push(bannerBuf[i])
    bannerBuf = []
    pendingOrphanSep = false
    inTable = true
  }

  while (pos <= raw.length) {
    const nl = raw.indexOf('\n', pos)
    const line = nl >= 0 ? raw.slice(pos, nl) : raw.slice(pos)
    const trimmed = line.trim()
    if (trimmed.startsWith('|')) {
      blankRun = 0
      // 剥离末尾连续空单元格（|  |  | ...）
      let end = trimmed.length
      while (end > 0) {
        let p = end - 1
        while (p >= 0 && trimmed.charCodeAt(p) <= 32) p--
        if (p < 0 || trimmed[p] !== '|') break
        let q = p - 1
        while (q >= 0 && trimmed.charCodeAt(q) <= 32) q--
        if (q >= 0 && trimmed[q] === '|') {
          end = q + 1
          continue
        }
        break
      }
      const slim = trimmed.slice(0, end).trim()
      if (!slim || slim === '|') {
        if (nl < 0) break
        pos = nl + 1
        continue
      }
      // 判定是否为纯分隔行（只含 | - : 空白）或空行（只含 | 空白）
      let isSepOrEmpty = true
      let hasDash = false
      let cols = 0
      for (let i = 0; i < slim.length; i++) {
        const ch = slim[i]
        if (ch === '|') {
          cols++
        } else if (ch === '-') {
          hasDash = true
        } else if (ch !== ':' && ch !== ' ' && ch !== '\t') {
          isSepOrEmpty = false
        }
      }
      const cellCols = Math.max(0, cols - 1)
      if (isSepOrEmpty) {
        if (hasDash) {
          if (prevHeaderCols > 0) {
            const targetCols = Math.min(MAX_COMPACT_SEP_COLS, Math.max(1, prevHeaderCols))
            out.push(`| ${Array(targetCols).fill('---').join(' | ')} |`)
            prevHeaderCols = 0
            inTable = true
          } else if (!inTable) {
            pendingOrphanSep = true
          }
        }
      } else if (pendingOrphanSep) {
        const nonEmpty = countMdRowNonEmpty(slim)
        if (nonEmpty === 1 && bannerBuf.length < 3) {
          bannerBuf.push(slim)
        } else if (nonEmpty >= 2) {
          if (bannerBuf.length > 0) {
            for (const b of bannerBuf) {
              const t = liftSingleCellText(b)
              if (t) out.push(t)
            }
            out.push('')
            bannerBuf = []
          }
          out.push(slim)
          const targetCols = Math.min(MAX_COMPACT_SEP_COLS, Math.max(1, cellCols))
          out.push(`| ${Array(targetCols).fill('---').join(' | ')} |`)
          pendingOrphanSep = false
          inTable = true
          prevHeaderCols = 0
        } else {
          flushBannerAsTable()
          out.push(slim)
          prevHeaderCols = Math.max(1, cellCols)
        }
      } else {
        out.push(slim)
        prevHeaderCols = Math.max(1, cellCols)
      }
    } else if (trimmed === '') {
      flushBannerAsTable()
      pendingOrphanSep = false
      inTable = false
      prevHeaderCols = 0
      blankRun++
      if (blankRun <= 1) out.push('')
    } else {
      flushBannerAsTable()
      pendingOrphanSep = false
      inTable = false
      prevHeaderCols = 0
      blankRun = 0
      out.push(line)
    }
    if (nl < 0) break
    pos = nl + 1
  }
  flushBannerAsTable()
  return out.join('\n').trim()
}

// 为 Excel / CSV 工作簿生成轻量 Sheet 摘要块（提升台账表召回率，按游标扫描防大表 split 爆堆）
export function buildExcelSheetSummary(input: {
  title: string
  relPath?: string
  contentMd: string
}): string | null {
  const rel = String(input.relPath ?? '').trim()
  const raw = normalizeContent(input.contentMd ?? '')
  if (!raw.trim()) return null
  if (!EXCEL_EXT_RE.test(rel) && !EXCEL_EXT_RE.test(input.title ?? '')) return null

  const scanEnd = Math.min(raw.length, MAX_SUMMARY_SCAN_CHARS)
  const readLineAt = (start: number): { line: string; next: number } | null => {
    if (start >= scanEnd) return null
    const nl = raw.indexOf('\n', start)
    if (nl < 0 || nl >= scanEnd) return { line: raw.slice(start, scanEnd), next: scanEnd }
    return { line: raw.slice(start, nl), next: nl + 1 }
  }

  const sheets: Array<{
    name: string
    columns: string[]
    rows: number
    amountCols: string[]
    statusNote: string
  }> = []
  const seenNames = new Set<string>()
  let currentName = input.title || basename(rel) || '默认工作表'
  let inFence = false
  let pos = 0
  while (pos < scanEnd && sheets.length < MAX_SUMMARY_SHEETS) {
    const cur = readLineAt(pos)
    if (!cur) break
    pos = cur.next
    const line = cur.line
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) {
      const hm = HEADING_RE.exec(line)
      if (hm && hm[1].length <= 3) {
        currentName = hm[2].trim() || currentName
        continue
      }
      if (isTableLine(line) && !seenNames.has(currentName)) {
        const sep = readLineAt(pos)
        if (sep && isTableLine(sep.line) && sep.line.includes('---')) {
          const cols = line
            .split('|')
            .map((c) => c.trim())
            .filter(Boolean)
          let dataRows = 0
          pos = sep.next
          let statusNote = ''
          while (pos < scanEnd) {
            const row = readLineAt(pos)
            if (!row) break
            if (!isTableLine(row.line)) {
              const peek = row.line.trim() === '' ? readLineAt(row.next) : row
              const ptxt = peek?.line.trim() ?? ''
              const tm = SHEET_TRUNC_NOTE_RE.exec(ptxt)
              const hm2 = SHEET_HDR_ONLY_RE.exec(ptxt)
              if (tm) statusNote = `共约 ${tm[1]} 行（已按配额保留前 ${tm[2]} 行 + 末 ${tm[3]} 行）`
              else if (hm2) statusNote = `共约 ${hm2[1]} 行（仅保留表头概览）`
              break
            }
            dataRows++
            pos = row.next
          }
          const amountCols = cols.filter((c) => AMOUNT_HEADER_RE.test(c))
          const compactCols = cols
            .slice(0, 12)
            .map((c) => (c.length > 22 ? `${c.slice(0, 20)}…` : c))
          const compactAmountCols = amountCols
            .slice(0, 8)
            .map((c) => (c.length > 22 ? `${c.slice(0, 20)}…` : c))
          seenNames.add(currentName)
          sheets.push({
            name: currentName,
            columns: compactCols,
            rows: dataRows,
            amountCols: compactAmountCols,
            statusNote: statusNote || `约 ${dataRows} 行`,
          })
          continue
        }
      }
    }
  }
  if (sheets.length === 0) return null
  const out = [`表格工作簿摘要：${input.title || basename(rel)}`, `工作表数量：${sheets.length}`]
  if (sheets.length >= 2) {
    out.push(`工作表目录：${sheets.map((s) => s.name).join('、')}`)
  }
  for (const sh of sheets) {
    const parts = [`- 工作表「${sh.name}」：${sh.statusNote}`]
    if (sh.columns.length > 0) parts.push(`列名：${sh.columns.join('、')}`)
    if (sh.amountCols.length > 0) parts.push(`关键金额列：${sh.amountCols.join('、')}`)
    out.push(parts.join('；'))
  }
  return out.join('\n')
}

// 抽取 Markdown H1–H4 目录树（供 kb_documents.toc_json 预留）
export function extractMarkdownToc(contentMd: string, maxEntries = 120): TocEntry[] {
  const raw = normalizeContent(contentMd ?? '')
  if (!raw.trim()) return []
  const lines = raw.split('\n')
  const entries: TocEntry[] = []
  let inFence = false
  let currentPage = raw.includes('\f') ? '1' : ''
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (line.includes('\f')) {
      const n = Number(currentPage) || 1
      currentPage = String(n + 1)
    }
    const pm = PAGE_MARKER_RE.exec(line)
    if (pm) {
      currentPage = pm[1]
      continue
    }
    const hm = HEADING_RE.exec(line)
    if (!hm) continue
    const level = hm[1].length
    if (level > 4) continue
    const title = hm[2].trim()
    if (!title) continue
    entries.push({ level, title: title.slice(0, 120), pageHint: currentPage })
    if (entries.length >= maxEntries) break
  }
  return entries
}

const DEFAULT_MAX_CHARS = 500
const MAX_OVERLAP_CHARS = 50

interface Section {
  headingPath: string
  pageHint: string
  lines: string[]
}

interface PreparedChunk {
  headingPath: string
  pageHint: string
  content: string
}

interface Unit {
  kind: 'text' | 'code' | 'table'
  text: string
}

const FENCE_RE = /^\s*(```|~~~)/
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/
const PAGE_MARKER_RE = /^\s*<!--\s*page\s*[:：]?\s*(\d+)\s*-->\s*$/i

function isTableLine(line: string): boolean {
  return line.trim().startsWith('|')
}

// 将同一节内的行解析为文本段 / 代码块 / 表格三类单元（代码块内 # 不当作标题在更外层已处理）
function linesToUnits(lines: string[]): Unit[] {
  const units: Unit[] = []
  let textBuf: string[] = []

  const flushText = (): void => {
    if (textBuf.length === 0) return
    const joined = textBuf.join('\n')
    for (const part of joined.split(/\n\s*\n/)) {
      const trimmed = part.trim()
      if (trimmed) units.push({ kind: 'text', text: trimmed })
    }
    textBuf = []
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (FENCE_RE.test(line)) {
      flushText()
      const marker = FENCE_RE.exec(line)?.[1] ?? '```'
      const codeLines: string[] = [line]
      i++
      while (i < lines.length) {
        codeLines.push(lines[i])
        if (lines[i].trim().startsWith(marker)) {
          i++
          break
        }
        i++
      }
      units.push({ kind: 'code', text: codeLines.join('\n') })
      continue
    }

    if (isTableLine(line)) {
      flushText()
      const tableLines: string[] = [line]
      i++
      while (i < lines.length && isTableLine(lines[i])) {
        tableLines.push(lines[i])
        i++
      }
      units.push({ kind: 'table', text: tableLines.join('\n') })
      continue
    }

    if (trimmed === '') {
      flushText()
      i++
      continue
    }

    textBuf.push(line)
    i++
  }
  flushText()
  return units
}

// 硬切超长文本，尽量在换行/句末截断；相邻块保留 50 字符重叠
function splitLongText(text: string, maxChars: number, overlap: number): string[] {
  const pieces: string[] = []
  const n = text.length
  let pos = 0
  while (pos < n) {
    let end = Math.min(n, pos + maxChars)
    if (end < n) {
      const minCut = pos + Math.max(1, Math.floor(maxChars * 0.6))
      const tail = text.slice(minCut, end)
      const candidates = [
        tail.lastIndexOf('\n'),
        tail.lastIndexOf('。'),
        tail.lastIndexOf('；'),
        tail.lastIndexOf('！'),
        tail.lastIndexOf('？'),
        tail.lastIndexOf('. '),
      ]
      let best = -1
      for (const c of candidates) {
        if (c > best) best = c
      }
      if (best >= 0) {
        end = minCut + best + 1
      }
    }
    const piece = text.slice(pos, end).trim()
    if (piece) pieces.push(piece)
    if (end >= n) break
    pos = Math.max(end - overlap, pos + 1)
  }
  return pieces
}

// 长表格拆块：正常宽表头在每个子块顶部复制前两行；超宽表头（>60% maxChars）仅输出一次，防止 budget=1 逐字符放大爆堆
function splitTable(tableText: string, maxChars: number, overlap: number): string[] {
  const lines = tableText.split('\n').filter((l) => l.trim() !== '')
  if (lines.length <= 2) return splitLongText(tableText, maxChars, overlap)

  const headerLines = lines.slice(0, 2)
  const base = headerLines.join('\n')
  const rows = lines.slice(2)
  if (rows.length === 0) return splitLongText(tableText, maxChars, overlap)

  if (base.length > Math.floor(maxChars * 0.6)) {
    const pieces: string[] = [...splitLongText(base, maxChars, overlap)]
    for (const row of rows) {
      for (const part of splitLongText(row, maxChars, overlap)) pieces.push(part)
    }
    return pieces
  }

  const pieces: string[] = []
  let currentRows: string[] = []
  let currentLen = base.length

  const emit = (): void => {
    if (currentRows.length === 0) return
    pieces.push([base, ...currentRows].join('\n'))
    currentRows = []
    currentLen = base.length
  }

  for (const row of rows) {
    if (base.length + 1 + row.length > maxChars) {
      // 单行本身超限：先刷出已有行，再按表头 + 行片段切分（base <= 60% maxChars，budget >= 40% maxChars）
      emit()
      const budget = Math.max(1, maxChars - base.length - 1)
      for (let p = 0; p < row.length; p += budget) {
        pieces.push(base + '\n' + row.slice(p, p + budget))
      }
      continue
    }
    if (currentRows.length > 0 && currentLen + 1 + row.length > maxChars) {
      emit()
    }
    currentRows.push(row)
    currentLen += 1 + row.length
  }
  emit()
  return pieces
}

function normalizeContent(raw: string): string {
  return (raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

// 逐页流式切块生成器：按分页符 \f 逐页产出并立即释放页文本，避免大文档同时持有全部 sections/prepared 数组
export function* chunkMarkdownStream(input: ChunkMarkdownInput): Generator<ChunkDraft> {
  const raw = normalizeContent(input?.contentMd ?? '')
  if (!raw.trim()) return

  const maxChars = Math.max(32, Math.floor(Number(input.maxChars) || DEFAULT_MAX_CHARS))
  const maxChunks =
    Number.isFinite(Number(input.maxChunks)) && Number(input.maxChunks) > 0
      ? Math.floor(Number(input.maxChunks))
      : Number.POSITIVE_INFINITY
  // 超长文本硬切时保留 50 字符重叠（maxChars 很小时按一半收缩，保证切分始终前进）
  const overlap = Math.min(MAX_OVERLAP_CHARS, Math.floor(maxChars / 2))
  const relPath = (input.relPath ?? '').trim()
  const title = (input.title ?? '').trim()
  const rootTitle = title || (relPath ? basename(relPath) : '') || '未命名文档'
  const sourceLabel = relPath || title || rootTitle
  const mtimeDate = input.mtimeDate ?? ''

  const hasFormFeed = raw.includes('\f')
  let stack: string[] = [rootTitle]
  let currentHeading = rootTitle
  let currentPage = hasFormFeed ? '1' : ''
  let currentLines: string[] = []
  let inFence = false
  let fenceMarker = ''
  let chunkIndex = 0

  const buildSummaryDraft = (summaryText: string): ChunkDraft => {
    const header = formatChunkHeader({
      sourceLabel,
      mtimeDate,
      headingPath: `${rootTitle} > 工作簿摘要`,
      departmentName: input.departmentName,
      spaceName: input.spaceName,
      contextNote: input.contextNote,
    })
    const context_text = `${header}\n${summaryText}`
    return {
      chunk_index: chunkIndex++,
      heading_path: `${rootTitle} > 工作簿摘要`,
      page_hint: '',
      content: summaryText,
      context_text,
      segmented_text: segmentText(context_text),
    }
  }

  const excelSummary = buildExcelSheetSummary({ title: rootTitle, relPath, contentMd: raw })
  if (excelSummary && chunkIndex < maxChunks) {
    const summaryCap = Math.max(maxChars, 700)
    const parts = splitSummaryText(excelSummary, summaryCap)
    for (const part of parts) {
      if (chunkIndex >= maxChunks) break
      yield buildSummaryDraft(part)
    }
  }
  if (chunkIndex >= maxChunks) return

  function* flushSection(): Generator<ChunkDraft> {
    if (chunkIndex >= maxChunks || !currentLines.some((l) => l.trim() !== '')) {
      currentLines = []
      return
    }
    const headingPath = currentHeading
    const pageHint = currentPage
    const units = linesToUnits(currentLines)
    currentLines = []
    let buffer = ''

    const buildDraft = (content: string): ChunkDraft => {
      const header = formatChunkHeader({
        sourceLabel,
        mtimeDate,
        headingPath,
        departmentName: input.departmentName,
        spaceName: input.spaceName,
        contextNote: input.contextNote,
      })
      const context_text = `${header}\n${content}`
      return {
        chunk_index: chunkIndex++,
        heading_path: headingPath,
        page_hint: pageHint,
        content,
        context_text,
        segmented_text: segmentText(context_text),
      }
    }

    for (const unit of units) {
      if (chunkIndex >= maxChunks) return
      if (unit.kind === 'table' && unit.text.length > maxChars) {
        if (buffer.trim()) {
          yield buildDraft(buffer.trim())
          buffer = ''
          if (chunkIndex >= maxChunks) return
        }
        for (const piece of splitTable(unit.text, maxChars, overlap)) {
          if (chunkIndex >= maxChunks) return
          const text = piece.trim()
          if (text) yield buildDraft(text)
        }
        continue
      }

      if (unit.text.length > maxChars) {
        if (buffer.trim()) {
          yield buildDraft(buffer.trim())
          buffer = ''
          if (chunkIndex >= maxChunks) return
        }
        for (const piece of splitLongText(unit.text, maxChars, overlap)) {
          if (chunkIndex >= maxChunks) return
          const text = piece.trim()
          if (text) yield buildDraft(text)
        }
        continue
      }

      if (!buffer) {
        buffer = unit.text
      } else if (buffer.length + 1 + unit.text.length <= maxChars) {
        buffer += '\n' + unit.text
      } else {
        const text = buffer.trim()
        if (text) yield buildDraft(text)
        if (chunkIndex >= maxChunks) return
        buffer = unit.text
      }
    }
    if (chunkIndex < maxChunks && buffer.trim()) yield buildDraft(buffer.trim())
  }

  let pageStart = 0
  let pageIdx = 0
  while (pageStart <= raw.length && chunkIndex < maxChunks) {
    const ffPos = hasFormFeed ? raw.indexOf('\f', pageStart) : -1
    const pageText = ffPos >= 0 ? raw.slice(pageStart, ffPos) : raw.slice(pageStart)
    const pageNo = hasFormFeed ? String(pageIdx + 1) : ''
    const lines = pageText.split('\n')

    for (const line of lines) {
      if (chunkIndex >= maxChunks) return
      const trimmed = line.trim()

      if (inFence) {
        currentLines.push(line)
        if (trimmed.startsWith(fenceMarker)) {
          inFence = false
          fenceMarker = ''
        }
        continue
      }

      if (FENCE_RE.test(line)) {
        inFence = true
        fenceMarker = FENCE_RE.exec(line)?.[1] ?? '```'
        currentLines.push(line)
        continue
      }

      const pageMatch = PAGE_MARKER_RE.exec(line)
      if (pageMatch) {
        const markerPage = pageMatch[1]
        if (markerPage !== currentPage && currentLines.some((l) => l.trim() !== '')) {
          yield* flushSection()
        }
        currentPage = markerPage
        continue
      }

      const headingMatch = HEADING_RE.exec(line)
      if (headingMatch) {
        const level = headingMatch[1].length
        const text = headingMatch[2].trim()
        if (level === 1) {
          stack = [text || rootTitle]
        } else if (level === 2) {
          stack = [stack[0] || rootTitle, text]
        } else if (level === 3) {
          stack = [stack[0] || rootTitle, stack[1] || '', text]
        } else {
          if (hasFormFeed) currentPage = pageNo
          currentLines.push(line)
          continue
        }
        yield* flushSection()
        currentHeading = stack.filter((s) => s && s.trim() !== '').join(' > ')
        if (hasFormFeed) currentPage = pageNo
        continue
      }

      if (hasFormFeed) currentPage = pageNo
      currentLines.push(line)
    }

    if (ffPos < 0) break
    pageStart = ffPos + 1
    pageIdx += 1
  }
  yield* flushSection()
}

export function chunkMarkdown(input: ChunkMarkdownInput): ChunkDraft[] {
  return Array.from(chunkMarkdownStream(input))
}
