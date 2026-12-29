// .xlsx 合并单元格元数据流式读取与 Markdown 表格展开填充（配合 @firecrawl/anydoc 使用）
import { posix } from 'node:path'
import { fromBuffer as yauzlFromBuffer, open as yauzlOpen, type Entry, type ZipFile } from 'yauzl'
import { assertSafeArchiveEntryPath } from '../auth/permissions.js'

export type XlsxMergeSource =
  | { kind: 'file'; filePath: string }
  | { kind: 'buffer'; buffer: Buffer }

export interface MergeRect {
  /** 1-based Excel 坐标 */
  r1: number
  c1: number
  r2: number
  c2: number
}

export interface SheetMergeMeta {
  name: string
  target: string
  minRow: number
  minCol: number
  maxRow: number
  maxCol: number
  merges: MergeRect[]
}

const MAX_META_XML_BYTES = 512 * 1024
const MAX_SHEET_XML_STREAM_BYTES = 64 * 1024 * 1024
const MAX_MERGES_PER_SHEET = 2000
const MAX_CELLS_PER_MERGE = 500
const MAX_FILL_COLS = 64
const MAX_BANNER_ROWS = 3
const MAX_TAIL_BUFFER = 64 * 1024

const NUMERIC_CELL_RE = /^[-+]?[\d,，¥￥$€]+(?:\.\d+)?%?$/

function decodeXmlEntities(text: string): string {
  return String(text ?? '').replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (m, entity: string) => {
      if (entity === 'amp') return '&'
      if (entity === 'lt') return '<'
      if (entity === 'gt') return '>'
      if (entity === 'quot') return '"'
      if (entity === 'apos') return "'"
      if (entity.startsWith('#x')) {
        const cp = Number.parseInt(entity.slice(2), 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      }
      if (entity.startsWith('#')) {
        const cp = Number.parseInt(entity.slice(1), 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      }
      return m
    },
  )
}

function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m: RegExpExecArray | null
  while ((m = re.exec(String(attrText ?? '')))) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '')
  }
  return attrs
}

function parseCellCoord(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(String(ref ?? '').trim())
  if (!m) return null
  let col = 0
  const letters = m[1].toUpperCase()
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  const row = Number(m[2])
  if (!Number.isInteger(row) || row <= 0 || !Number.isInteger(col) || col <= 0) return null
  return { row, col }
}

function parseMergeRef(ref: string): MergeRect | null {
  const parts = String(ref ?? '').split(':')
  if (parts.length !== 2) return null
  const a = parseCellCoord(parts[0])
  const b = parseCellCoord(parts[1])
  if (!a || !b) return null
  const r1 = Math.min(a.row, b.row)
  const r2 = Math.max(a.row, b.row)
  const c1 = Math.min(a.col, b.col)
  const c2 = Math.max(a.col, b.col)
  if (r1 === r2 && c1 === c2) return null
  if ((r2 - r1 + 1) * (c2 - c1 + 1) > MAX_CELLS_PER_MERGE) return null
  return { r1, c1, r2, c2 }
}

function resolveWorkbookTarget(target: string): string {
  let t = String(target ?? '').trim().replace(/\\/g, '/')
  if (!t) return ''
  if (t.startsWith('/')) t = t.replace(/^\/+/, '')
  else if (!t.toLowerCase().startsWith('xl/')) t = posix.join('xl', t)
  const normalized = posix.normalize(t).replace(/^\.\//, '')
  try {
    return assertSafeArchiveEntryPath(normalized)
  } catch {
    return ''
  }
}

function openZip(source: XlsxMergeSource): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    // 必须关闭 autoClose：需在枚举完 entry 列表后继续按需读取 workbook.xml 与工作表 XML，finally 中显式 close()
    const opts = { lazyEntries: true, autoClose: false, validateEntrySizes: false }
    const cb = (err: Error | null, zf?: ZipFile) => {
      if (err || !zf) reject(err ?? new Error('无法打开 xlsx'))
      else resolve(zf)
    }
    if (source.kind === 'file') yauzlOpen(source.filePath, opts, cb)
    else yauzlFromBuffer(source.buffer, opts, cb)
  })
}

function readEntryText(zipfile: ZipFile, entry: Entry, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error('无法读取条目'))
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      let done = false
      stream.on('data', (chunk: Buffer) => {
        if (done) return
        total += chunk.length
        if (total > maxBytes) {
          done = true
          stream.destroy()
          reject(new Error('XML 条目超过大小上限'))
          return
        }
        chunks.push(chunk)
      })
      stream.on('error', (e) => {
        if (!done) {
          done = true
          reject(e)
        }
      })
      stream.on('end', () => {
        if (!done) {
          done = true
          resolve(Buffer.concat(chunks, total).toString('utf8'))
        }
      })
    })
  })
}

function scanWorksheetXmlMeta(
  zipfile: ZipFile,
  entry: Entry,
): Promise<{ minRow: number; minCol: number; maxRow: number; maxCol: number; merges: MergeRect[] }> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error('无法读取工作表'))
        return
      }
      let totalBytes = 0
      let tail = ''
      let minRow = Number.POSITIVE_INFINITY
      let minCol = Number.POSITIVE_INFINITY
      let maxRow = 0
      let maxCol = 0
      const merges: MergeRect[] = []
      let inCell = false
      let cellCoord: { row: number; col: number } | null = null
      let cellHasContent = false
      let inValOrText = false
      let textBuf = ''
      let done = false

      const markNonEmptyCell = (): void => {
        if (!cellCoord || cellHasContent) return
        cellHasContent = true
        if (cellCoord.row < minRow) minRow = cellCoord.row
        if (cellCoord.row > maxRow) maxRow = cellCoord.row
        if (cellCoord.col < minCol) minCol = cellCoord.col
        if (cellCoord.col > maxCol) maxCol = cellCoord.col
      }

      const processToken = (token: string): void => {
        if (token.startsWith('<')) {
          if (token.startsWith('</')) {
            const name = token.slice(2, -1).trim().replace(/^[A-Za-z0-9_-]+:/, '')
            if (name === 'v' || name === 't') {
              if (inValOrText && textBuf.trim().length > 0) markNonEmptyCell()
              inValOrText = false
              textBuf = ''
            } else if (name === 'c') {
              inCell = false
              cellCoord = null
              cellHasContent = false
              inValOrText = false
              textBuf = ''
            }
            return
          }
          if (token.startsWith('<?') || token.startsWith('<!')) return
          const selfClosing = token.endsWith('/>')
          const inner = token.slice(1, selfClosing ? -2 : -1)
          const sp = inner.search(/[\s/]/)
          const rawName = (sp >= 0 ? inner.slice(0, sp) : inner).replace(/^[A-Za-z0-9_-]+:/, '')
          const attrStr = sp >= 0 ? inner.slice(sp) : ''
          if (rawName === 'c') {
            if (selfClosing) return
            const attrs = parseXmlAttrs(attrStr)
            cellCoord = attrs.r ? parseCellCoord(attrs.r) : null
            cellHasContent = false
            inCell = true
          } else if (inCell && (rawName === 'v' || rawName === 't')) {
            if (!selfClosing) {
              inValOrText = true
              textBuf = ''
            }
          } else if (rawName === 'mergeCell' && merges.length < MAX_MERGES_PER_SHEET) {
            const attrs = parseXmlAttrs(attrStr)
            const rect = attrs.ref ? parseMergeRef(attrs.ref) : null
            if (rect) merges.push(rect)
          }
        } else if (inValOrText && !cellHasContent) {
          textBuf += token
          if (textBuf.length > 64) {
            if (textBuf.trim().length > 0) markNonEmptyCell()
            textBuf = ''
          }
        }
      }

      const consumeText = (chunkText: string, flushAll: boolean): void => {
        const s = tail + chunkText
        tail = ''
        let i = 0
        while (i < s.length) {
          const lt = s.indexOf('<', i)
          if (lt < 0) {
            if (inValOrText) processToken(s.slice(i))
            else if (!flushAll && s.length - i > MAX_TAIL_BUFFER) {
              /* discard irrelevant text */
            }
            return
          }
          if (lt > i && inValOrText) processToken(s.slice(i, lt))
          const gt = s.indexOf('>', lt)
          if (gt < 0) {
            if (!flushAll && s.length - lt <= MAX_TAIL_BUFFER) tail = s.slice(lt)
            return
          }
          processToken(s.slice(lt, gt + 1))
          i = gt + 1
        }
      }

      stream.on('data', (chunk: Buffer) => {
        if (done) return
        totalBytes += chunk.length
        if (totalBytes > MAX_SHEET_XML_STREAM_BYTES) {
          done = true
          stream.destroy()
          reject(new Error('工作表 XML 超过流式扫描上限'))
          return
        }
        consumeText(chunk.toString('utf8'), false)
      })
      stream.on('error', (e) => {
        if (!done) {
          done = true
          reject(e)
        }
      })
      stream.on('end', () => {
        if (!done) {
          done = true
          consumeText('', true)
          resolve({
            minRow: Number.isFinite(minRow) ? minRow : 1,
            minCol: Number.isFinite(minCol) ? minCol : 1,
            maxRow,
            maxCol,
            merges,
          })
        }
      })
    })
  })
}

async function readXlsxMergeMetas(source: XlsxMergeSource): Promise<SheetMergeMeta[]> {
  const zf = await openZip(source)
  try {
    const entries = await new Promise<Map<string, Entry>>((resolve, reject) => {
      const map = new Map<string, Entry>()
      let settled = false
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve(map)
      }
      zf.on('entry', (entry: Entry) => {
        const name = entry.fileName.replace(/\\/g, '/').replace(/^\/+/, '')
        if (
          name === 'xl/workbook.xml' ||
          name === 'xl/_rels/workbook.xml.rels' ||
          /^xl\/worksheets\/[^/]+\.xml$/i.test(name)
        ) {
          map.set(name, entry)
        }
        zf.readEntry()
      })
      zf.on('end', () => done())
      zf.on('error', (e: Error) => done(e))
      zf.readEntry()
    })

    const wbEntry = entries.get('xl/workbook.xml')
    if (!wbEntry) return []
    const wbXml = await readEntryText(zf, wbEntry, MAX_META_XML_BYTES)
    const relsEntry = entries.get('xl/_rels/workbook.xml.rels')
    const relsXml = relsEntry ? await readEntryText(zf, relsEntry, MAX_META_XML_BYTES) : ''

    const rels = new Map<string, string>()
    const relRe = /<Relationship\b([^>]*?)\/?>/g
    let relM: RegExpExecArray | null
    while ((relM = relRe.exec(relsXml))) {
      const attrs = parseXmlAttrs(relM[1] ?? '')
      const id = attrs.Id ?? attrs.id
      const target = attrs.Target ?? attrs.target
      if (id && target) {
        const resolved = resolveWorkbookTarget(target)
        if (resolved) rels.set(id, resolved)
      }
    }

    const sheetDefs: Array<{ name: string; target: string }> = []
    const sheetRe = /<sheet\b([^>]*?)\/?>/g
    let sm: RegExpExecArray | null
    let idx = 0
    while ((sm = sheetRe.exec(wbXml))) {
      const attrs = parseXmlAttrs(sm[1] ?? '')
      const rid = attrs['r:id'] ?? attrs.id ?? ''
      const target = (rid && rels.get(rid)) || `xl/worksheets/sheet${idx + 1}.xml`
      sheetDefs.push({ name: attrs.name || `Sheet${idx + 1}`, target })
      idx++
    }

    const out: SheetMergeMeta[] = []
    for (const def of sheetDefs) {
      const entry = entries.get(def.target)
      if (!entry) continue
      const meta = await scanWorksheetXmlMeta(zf, entry)
      if (meta.merges.length === 0 || meta.maxRow <= 0 || meta.maxCol <= 0) continue
      out.push({ name: def.name, target: def.target, ...meta })
    }
    return out
  } finally {
    try {
      zf.close()
    } catch {
      /* ignore */
    }
  }
}

function splitMdCells(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return []
  const body = trimmed.endsWith('|') ? trimmed.slice(1, -1) : trimmed.slice(1)
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\' && body[i + 1] === '|') {
      cur += '\\|'
      i++
    } else if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(cur.trim())
  return cells
}

function isSepRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c))
}

function isAllEmptyRow(cells: string[]): boolean {
  return cells.every((c) => c === '')
}

function nonEmptyCount(cells: string[]): number {
  let n = 0
  for (let i = 0; i < cells.length; i++) if (cells[i] !== '') n++
  return n
}

function formatMdRow(cells: string[]): string {
  return `| ${cells.join(' | ')} |`
}

function makeSepRow(colCount: number): string {
  return `| ${Array(Math.max(1, colCount)).fill('---').join(' | ')} |`
}

function normalizeSheetTableWithMerges(tableLines: string[], meta: SheetMergeMeta): string[] {
  const parsed = tableLines.map(splitMdCells)
  if (parsed.length < 2) return tableLines

  let dataRows: string[][]
  if (isSepRow(parsed[1])) {
    dataRows = isAllEmptyRow(parsed[0]) ? parsed.slice(2) : [parsed[0], ...parsed.slice(2)]
  } else {
    dataRows = parsed
  }
  if (dataRows.length === 0) return tableLines

  let width = Math.max(1, meta.maxCol - meta.minCol + 1)
  for (const r of dataRows) {
    if (r.length > width) width = r.length
  }
  width = Math.min(width, MAX_FILL_COLS)
  const sheetSpan = Math.max(1, meta.maxCol - meta.minCol + 1)

  for (const rect of meta.merges) {
    const r1 = rect.r1 - meta.minRow
    const r2 = rect.r2 - meta.minRow
    const c1 = rect.c1 - meta.minCol
    const c2 = rect.c2 - meta.minCol
    // 跳过单行整表宽标题横幅（如 A1:E1 报表大标题），避免标题被复制 N 遍
    if (r1 === r2 && c2 - c1 + 1 >= sheetSpan && r1 <= MAX_BANNER_ROWS) continue
    if (r1 < 0 || c1 < 0 || r1 >= dataRows.length || c1 >= width) continue
    const src = (dataRows[r1][c1] ?? '').trim()
    if (!src) continue
    const endR = Math.min(r2, dataRows.length - 1)
    const endC = Math.min(c2, width - 1)
    for (let r = r1; r <= endR; r++) {
      const row = dataRows[r]
      while (row.length <= endC) row.push('')
      for (let c = c1; c <= endC; c++) {
        if (r === r1 && c === c1) continue
        if ((row[c] ?? '').trim() === '') row[c] = src
      }
    }
  }

  // 提升顶部单单元格标题横幅（最多 3 行）为独立文本行，确保表头行处于表格第一行
  const banners: string[] = []
  let start = 0
  while (
    start < dataRows.length - 1 &&
    banners.length < MAX_BANNER_ROWS &&
    nonEmptyCount(dataRows[start]) === 1 &&
    nonEmptyCount(dataRows[start + 1]) >= 2
  ) {
    const only = dataRows[start].find((c) => c !== '') ?? ''
    if (only) banners.push(only)
    start++
  }

  const body = dataRows.slice(start)
  if (body.length === 0) return banners

  // 多级合并表头折叠：若首行存在横向合并且次行在合并列下为非纯数字子表头，则合成「父表头-子表头」
  const headerExcelRow = meta.minRow + start
  const hasHorizHeaderMerge = meta.merges.some(
    (rect) =>
      rect.r1 === headerExcelRow &&
      rect.c2 > rect.c1 &&
      rect.c2 - rect.c1 + 1 < sheetSpan,
  )
  if (hasHorizHeaderMerge && body.length >= 2) {
    const top = body[0]
    const sub = body[1]
    const cols = Math.min(width, Math.max(top.length, sub.length))
    const mergedCols = new Set<number>()
    for (const rect of meta.merges) {
      if (rect.r1 === headerExcelRow && rect.c2 > rect.c1 && rect.c2 - rect.c1 + 1 < sheetSpan) {
        for (let c = rect.c1 - meta.minCol; c <= rect.c2 - meta.minCol; c++) {
          if (c >= 0 && c < cols) mergedCols.add(c)
        }
      }
    }
    let looksLikeSubHeader = mergedCols.size > 0
    for (const c of mergedCols) {
      const sv = (sub[c] ?? '').trim()
      if (!sv || NUMERIC_CELL_RE.test(sv)) {
        looksLikeSubHeader = false
        break
      }
    }
    if (looksLikeSubHeader) {
      for (let c = 0; c < cols; c++) {
        const sv = (sub[c] ?? '').trim()
        if (sv && NUMERIC_CELL_RE.test(sv)) {
          looksLikeSubHeader = false
          break
        }
      }
    }
    if (looksLikeSubHeader) {
      const combined: string[] = []
      for (let c = 0; c < cols; c++) {
        const tv = (top[c] ?? '').trim()
        const sv = (sub[c] ?? '').trim()
        if (tv && sv && tv !== sv) combined.push(`${tv}-${sv}`)
        else combined.push(tv || sv)
      }
      const out: string[] = []
      if (banners.length > 0) {
        out.push(...banners, '')
      }
      out.push(formatMdRow(combined), makeSepRow(combined.length))
      for (let r = 2; r < body.length; r++) out.push(formatMdRow(body[r]))
      return out
    }
  }

  const out: string[] = []
  if (banners.length > 0) {
    out.push(...banners, '')
  }
  const headCols = Math.max(1, body[0].length)
  out.push(formatMdRow(body[0]), makeSepRow(headCols))
  for (let r = 1; r < body.length; r++) out.push(formatMdRow(body[r]))
  return out
}

/**
 * 读取 .xlsx 工作表中的 <mergeCells> 区间，对 @firecrawl/anydoc 生成的 Markdown 表格做合并填充、
 * 横幅提升与二级表头折叠；任何异常均静默回退原文，不阻断解析。
 */
export async function fillXlsxMergedCellsInMarkdown(
  source: XlsxMergeSource,
  markdown: string,
): Promise<string> {
  if (!markdown || !markdown.includes('|')) return markdown
  let metas: SheetMergeMeta[]
  try {
    metas = await readXlsxMergeMetas(source)
  } catch {
    return markdown
  }
  if (metas.length === 0) return markdown

  const byName = new Map<string, SheetMergeMeta>()
  for (const m of metas) byName.set(m.name.trim(), m)

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const hasSheetHeadings = lines.some((l) => /^##\s+/.test(l))
  const singleFallback = !hasSheetHeadings && metas.length === 1 ? metas[0] : null

  const out: string[] = []
  let activeMeta: SheetMergeMeta | null = singleFallback
  let appliedToSection = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const hm = /^##\s+(.+?)\s*$/.exec(line)
    if (hm) {
      activeMeta = byName.get(hm[1].trim()) ?? null
      appliedToSection = false
      out.push(line)
      i++
      continue
    }
    if (activeMeta && !appliedToSection && line.trim().startsWith('|')) {
      const tableLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        tableLines.push(lines[i])
        i++
      }
      appliedToSection = true
      out.push(...normalizeSheetTableWithMerges(tableLines, activeMeta))
      continue
    }
    out.push(line)
    i++
  }
  return out.join('\n')
}
