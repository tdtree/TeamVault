// Markdown 切片：标题栈 + 时效注入 + 长表格自动续表头 + chunk_index 编排
import { basename } from 'node:path'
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
  maxChars?: number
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

// 长表格拆块：每个子块顶部复制原表格前两行（表头行 + 分隔行）
function splitTable(tableText: string, maxChars: number, overlap: number): string[] {
  const lines = tableText.split('\n').filter((l) => l.trim() !== '')
  if (lines.length <= 2) return splitLongText(tableText, maxChars, overlap)

  const headerLines = lines.slice(0, 2)
  const base = headerLines.join('\n')
  const rows = lines.slice(2)
  if (rows.length === 0) return splitLongText(tableText, maxChars, overlap)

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
      // 单行本身超限：先刷出已有行，再按表头 + 行片段切分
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

  function* flushSection(): Generator<ChunkDraft> {
    if (!currentLines.some((l) => l.trim() !== '')) {
      currentLines = []
      return
    }
    const headingPath = currentHeading
    const pageHint = currentPage
    const units = linesToUnits(currentLines)
    currentLines = []
    let buffer = ''

    const buildDraft = (content: string): ChunkDraft => {
      const header = `[${sourceLabel} | ${mtimeDate}] ${headingPath}`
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
      if (unit.kind === 'table' && unit.text.length > maxChars) {
        if (buffer.trim()) {
          yield buildDraft(buffer.trim())
          buffer = ''
        }
        for (const piece of splitTable(unit.text, maxChars, overlap)) {
          const text = piece.trim()
          if (text) yield buildDraft(text)
        }
        continue
      }

      if (unit.text.length > maxChars) {
        if (buffer.trim()) {
          yield buildDraft(buffer.trim())
          buffer = ''
        }
        for (const piece of splitLongText(unit.text, maxChars, overlap)) {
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
        buffer = unit.text
      }
    }
    if (buffer.trim()) yield buildDraft(buffer.trim())
  }

  let pageStart = 0
  let pageIdx = 0
  while (pageStart <= raw.length) {
    const ffPos = hasFormFeed ? raw.indexOf('\f', pageStart) : -1
    const pageText = ffPos >= 0 ? raw.slice(pageStart, ffPos) : raw.slice(pageStart)
    const pageNo = hasFormFeed ? String(pageIdx + 1) : ''
    const lines = pageText.split('\n')

    for (const line of lines) {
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
