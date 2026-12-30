import { mkdirSync, unlinkSync } from 'node:fs'
import { copyFile, open, readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, extname, join, posix } from 'node:path'
import type Database from 'better-sqlite3'
import { formatFromExtension, toMarkdownBytes } from '@firecrawl/anydoc'
import {
  assertSafeArchiveEntryPath,
  canAccessSpace,
  hasFeature,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
  type AuthUser,
} from '../auth/permissions.js'
import { canAccessDepartment } from '../departments/service.js'
import { extractEntryToBuffer, isArchivePath, listArchiveEntries } from '../ingest-fs/archive.js'
import { getOutputFile, resolveStoredOutputPath, readTableFromSourceRef } from '../ledger/workspace-outputs.js'
import { resolveBlobPath } from '../perf/stream-blob.js'
import { hasWorkerBinary, runWorkerJson } from '../perf/worker-bridge.js'
import { readZipEntriesStream } from '../perf/zip-util.js'

export class PreviewError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'PreviewError'
    this.status = status
  }
}

export class PreviewTooLargeError extends PreviewError {
  maxBytes: number
  constructor(maxBytes: number) {
    const mb = Math.max(1, Math.round(maxBytes / (1024 * 1024)))
    super(413, `文件过大（超过 ${mb}MB），请下载查看`)
    this.name = 'PreviewTooLargeError'
    this.maxBytes = maxBytes
  }
}

export interface PreviewSheet {
  name: string
  columns: string[]
  rows: string[][]
  totalRows: number
}

export interface ResolvedPreviewSource {
  sourceRef: string
  kind: 'blob' | 'output' | 'nas'
  fileName: string
  ext: string
  mimeType: string
  physicalPath?: string
  archivePath?: string
  archiveFileName?: string
  innerPath?: string
  blobHash?: string
  spaceId?: number
  nasRelPath?: string
  outputId?: number
}

export interface ArchiveTreeEntry {
  innerPath: string
  name: string
  isDirectory: boolean
  size: number
  encrypted: boolean
  ext: string
  sourceRef: string
}

export interface ArchiveTreeResult {
  sourceRef: string
  fileName: string
  format: string
  encrypted: boolean
  entries: ArchiveTreeEntry[]
}

const MAX_SHEET_ROWS = 500
const MAX_SHEET_COLUMNS = 256
const MAX_TEXT_CHARS = 60000
const MAX_TEXT_HEAD_BYTES = 256 * 1024
const MAX_ARCHIVE_ENTRY_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_PREVIEW_BYTES = 32 * 1024 * 1024
export const OFD_UNSUPPORTED_NOTE = '该 OFD 文件暂不支持完整版式渲染，请下载源文件查看'

function maxPreviewBytes(): number {
  const raw = Number(process.env.TV_MAX_PREVIEW_BYTES)
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  return DEFAULT_MAX_PREVIEW_BYTES
}

async function readFileHead(
  filePath: string,
  maxBytes = MAX_TEXT_HEAD_BYTES,
): Promise<{ buffer: Buffer; size: number; truncated: boolean }> {
  const fh = await open(filePath, 'r')
  try {
    const st = await fh.stat()
    const size = st.size
    const toRead = Math.min(size, maxBytes)
    if (toRead <= 0) return { buffer: Buffer.alloc(0), size, truncated: false }
    const buf = Buffer.allocUnsafe(toRead)
    const { bytesRead } = await fh.read(buf, 0, toRead, 0)
    let slice = buf.subarray(0, bytesRead)
    const truncated = size > maxBytes
    if (truncated && slice.length > 0) {
      // 裁掉截断处可能残缺的 UTF-8 尾字节，避免误触发 decodeTextBuffer 的 GBK 回退
      let end = slice.length
      let cont = 0
      while (end > 0 && cont < 3 && (slice[end - 1] & 0xc0) === 0x80) {
        end--
        cont++
      }
      if (end > 0) {
        const lead = slice[end - 1]
        const need =
          (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1
        if (need > 1 && slice.length - (end - 1) < need) {
          slice = slice.subarray(0, end - 1)
        }
      }
    }
    return { buffer: slice, size, truncated }
  } finally {
    await fh.close()
  }
}

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ofd': 'application/ofd',
  '.zip': 'application/zip',
}

const TEXT_EXTS = new Set(['json', 'md', 'txt', 'log', 'xml', 'yaml', 'yml', 'sql'])
const OFFICE_EXTS = new Set(['doc', 'docx', 'ppt', 'pptx'])

function extOf(fileName: string): string {
  return extname(String(fileName ?? '')).replace(/^\./, '').toLowerCase()
}

function previewMimeOf(fileName: string): string {
  const ext = extname(String(fileName ?? '')).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

function decodeTextBuffer(buffer: Buffer): string {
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

function decodeXmlEntities(text: string): string {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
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
    return _m
  })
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

function colIndexFromRef(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(String(ref ?? '').trim())?.[1]
  if (!letters) return -1
  let n = 0
  for (const ch of letters.toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64)
  }
  return n - 1
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let si: RegExpExecArray | null
  while ((si = siRe.exec(xml))) {
    const inner = si[1] ?? ''
    let text = ''
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(inner))) text += decodeXmlEntities(tm[1] ?? '')
    out.push(text)
  }
  return out
}

function extractCellValue(inner: string, type: string | undefined, shared: string[]): string {
  if (type === 'inlineStr') {
    let text = ''
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(inner))) text += decodeXmlEntities(tm[1] ?? '')
    return text
  }
  const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
  const raw = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : ''
  if (type === 's') {
    const idx = Number(raw)
    return Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx] : ''
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw
  return raw
}

function parseWorksheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = []
  const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g
  let rm: RegExpExecArray | null
  while ((rm = rowRe.exec(xml))) {
    const inner = rm[1] ?? ''
    if (!inner) continue
    const cells: string[] = []
    let nextIdx = 0
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cm: RegExpExecArray | null
    while ((cm = cellRe.exec(inner))) {
      const attrs = parseXmlAttrs(cm[1] ?? '')
      const refIdx = attrs.r ? colIndexFromRef(attrs.r) : -1
      const idx = refIdx >= 0 ? refIdx : nextIdx
      nextIdx = idx + 1
      if (idx >= MAX_SHEET_COLUMNS) continue
      cells[idx] = extractCellValue(cm[2] ?? '', attrs.t, shared)
    }
    rows.push(Array.from({ length: cellReLastLength(cells) }, (_v, i) => cells[i] ?? ''))
  }
  return rows
}

// cells 可能为稀疏数组；返回实际最后有效列数（至少覆盖已赋值索引）
function cellReLastLength(cells: string[]): number {
  let len = 0
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] !== undefined) len = i + 1
  }
  return len
}

function sheetFromRows(name: string, rows: string[][]): PreviewSheet {
  const nonEmpty = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''))
  if (nonEmpty.length === 0) return { name, columns: [], rows: [], totalRows: 0 }
  let maxCol = 0
  for (const r of nonEmpty) maxCol = Math.max(maxCol, r.length)
  maxCol = Math.min(Math.max(maxCol, 1), MAX_SHEET_COLUMNS)
  const header = nonEmpty[0] ?? []
  const columns: string[] = []
  for (let i = 0; i < maxCol; i++) {
    columns.push(String(header[i] ?? '').trim() || `列${i + 1}`)
  }
  const dataRows = nonEmpty.slice(1)
  const outRows = dataRows
    .slice(0, MAX_SHEET_ROWS)
    .map((r) => columns.map((_c, i) => String(r[i] ?? '')))
  return { name, columns, rows: outRows, totalRows: dataRows.length }
}

function resolveWorkbookTarget(target: string): string {
  let t = String(target ?? '').trim().replace(/\\/g, '/')
  if (!t) return ''
  if (t.startsWith('/')) t = t.replace(/^\/+/, '')
  else if (!t.toLowerCase().startsWith('xl/')) t = posix.join('xl', t)
  return posix.normalize(t).replace(/^\.\//, '')
}

const XLSX_PREVIEW_ENTRY_RE = /^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/i

export async function parseXlsxSheets(buffer: Buffer): Promise<PreviewSheet[]> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('XLSX 文件为空')
  // 仅解压工作簿结构与工作表 XML，跳过图片/图表/样式等无关条目，且解析完即 delete 释放 Buffer
  const byName = new Map<string, Buffer>()
  await readZipEntriesStream(buffer, {
    maxEntries: 4096,
    maxEntryBytes: 8 * 1024 * 1024,
    maxTotalBytes: 16 * 1024 * 1024,
    filter: (name) => XLSX_PREVIEW_ENTRY_RE.test(String(name ?? '').replace(/\\/g, '/').replace(/^\/+/, '')),
    onEntry(entry) {
      const key = String(entry.name ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
      byName.set(key, entry.data)
    },
  })

  const sharedBuf = byName.get('xl/sharedStrings.xml')
  byName.delete('xl/sharedStrings.xml')
  const shared = sharedBuf ? parseSharedStrings(sharedBuf.toString('utf8')) : []

  const rels = new Map<string, string>()
  const relsBuf = byName.get('xl/_rels/workbook.xml.rels')
  byName.delete('xl/_rels/workbook.xml.rels')
  const relsXml = relsBuf?.toString('utf8') ?? ''
  const relRe = /<Relationship\b([^>]*?)\/?>/g
  let relM: RegExpExecArray | null
  while ((relM = relRe.exec(relsXml))) {
    const attrs = parseXmlAttrs(relM[1] ?? '')
    const id = attrs.Id ?? attrs.id
    const target = attrs.Target ?? attrs.target
    if (id && target) rels.set(id, resolveWorkbookTarget(target))
  }

  const workbookBuf = byName.get('xl/workbook.xml')
  byName.delete('xl/workbook.xml')
  const workbookXml = workbookBuf?.toString('utf8') ?? ''
  const sheetDefs: Array<{ name: string; target: string }> = []
  const sheetRe = /<sheet\b([^>]*?)\/?>/g
  let sheetM: RegExpExecArray | null
  let sheetIndex = 0
  while ((sheetM = sheetRe.exec(workbookXml))) {
    const attrs = parseXmlAttrs(sheetM[1] ?? '')
    const rid = attrs['r:id'] ?? attrs.id ?? ''
    const fallbackTarget = `xl/worksheets/sheet${sheetIndex + 1}.xml`
    const target = (rid && rels.get(rid)) || fallbackTarget
    sheetDefs.push({ name: attrs.name || `Sheet${sheetIndex + 1}`, target })
    sheetIndex++
  }

  if (sheetDefs.length === 0) {
    const worksheetNames = [...byName.keys()]
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number(/(\d+)\.xml$/i.exec(a)?.[1] ?? 0)
        const nb = Number(/(\d+)\.xml$/i.exec(b)?.[1] ?? 0)
        return na - nb
      })
    for (let i = 0; i < worksheetNames.length; i++) {
      sheetDefs.push({ name: `Sheet${i + 1}`, target: worksheetNames[i] })
    }
  }

  const sheets: PreviewSheet[] = []
  for (const def of sheetDefs) {
    const data = byName.get(def.target)
    byName.delete(def.target)
    const rows = data ? parseWorksheetRows(data.toString('utf8'), shared) : []
    sheets.push(sheetFromRows(def.name, rows))
  }
  byName.clear()
  return sheets
}

function parseCsvText(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  const input = String(text ?? '')
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell === '') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function parseMarkdownFirstTable(markdown: string): string[][] {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const rows: string[][] = []
  let started = false
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('|') && line.includes('|')) {
      const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue
      started = true
      rows.push(cells)
    } else if (started) {
      break
    }
  }
  return rows
}

async function extractOfdText(buffer: Buffer): Promise<string> {
  const parts: string[] = []
  let totalChars = 0
  try {
    await readZipEntriesStream(buffer, {
      maxEntries: 5000,
      maxEntryBytes: 8 * 1024 * 1024,
      maxTotalBytes: 16 * 1024 * 1024,
      filter: (name) => /\.xml$/i.test(name),
      onEntry(e) {
        const raw = e.data.toString('utf8')
        const stripped = decodeXmlEntities(raw.replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim()
        if (stripped) {
          parts.push(stripped)
          totalChars += stripped.length + 1
        }
        if (totalChars >= MAX_TEXT_CHARS) return false
      },
    })
  } catch {
    /* 已提取的部分仍可降级返回 */
  }
  return parts.join('\n').slice(0, MAX_TEXT_CHARS)
}

function canReadBlobMeta(
  db: Database.Database,
  user: AuthUser | null | undefined,
  meta: { space_id?: number | null; department_id?: number | null } | undefined,
): boolean {
  if (!user) return false
  if (Number(user.is_admin) === 1) return true
  const spaceId = Number(meta?.space_id ?? 0)
  const deptId = Number(meta?.department_id ?? 0)
  const checks: boolean[] = []
  if (Number.isInteger(spaceId) && spaceId > 0) checks.push(canAccessSpace(db, user, spaceId))
  if (Number.isInteger(deptId) && deptId > 0) checks.push(canAccessDepartment(db, user, deptId))
  if (checks.length > 0) return checks.every(Boolean)
  return hasFeature(user, 'can_view_finance') || hasFeature(user, 'can_edit_ledger')
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

function safeArchiveSuffix(name: string): string {
  const lower = String(name ?? '').toLowerCase()
  if (lower.endsWith('.tar.gz')) return '.tar.gz'
  if (lower.endsWith('.tgz')) return '.tgz'
  if (lower.endsWith('.zip')) return '.zip'
  if (lower.endsWith('.rar')) return '.rar'
  if (lower.endsWith('.7z')) return '.7z'
  return ''
}

async function detectArchiveSuffix(archivePath: string, archiveFileName: string): Promise<string> {
  const fromName = safeArchiveSuffix(archiveFileName)
  if (fromName) return fromName
  try {
    const fh = await open(archivePath, 'r')
    try {
      const head = Buffer.alloc(8)
      const { bytesRead } = await fh.read(head, 0, 8, 0)
      if (bytesRead >= 4 && head[0] === 0x50 && head[1] === 0x4b) return '.zip'
      if (bytesRead >= 6 && head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) {
        return '.7z'
      }
      if (bytesRead >= 4 && head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) {
        return '.rar'
      }
      if (bytesRead >= 2 && head[0] === 0x1f && head[1] === 0x8b) return '.tar.gz'
    } finally {
      await fh.close()
    }
  } catch {
    /* fallthrough */
  }
  return '.zip'
}

// blob 等无扩展名归档路径：复制到 join(tmpdir(), 'teamvault') 的临时文件补全后缀，finally 单文件删除
async function withArchivePath<T>(
  archivePath: string,
  archiveFileName: string,
  fn: (usablePath: string) => Promise<T>,
): Promise<T> {
  if (isArchivePath(archivePath)) return fn(archivePath)
  const suffix = await detectArchiveSuffix(archivePath, archiveFileName)
  const tempRoot = join(tmpdir(), 'teamvault')
  mkdirSync(tempRoot, { recursive: true })
  const tempPath = join(tempRoot, `tv-arc-${randomUUID()}${suffix}`)
  await copyFile(archivePath, tempPath)
  try {
    return await fn(tempPath)
  } finally {
    try {
      unlinkSync(tempPath)
    } catch {
      /* ignore */
    }
  }
}

export async function extractArchiveEntryBuffer(
  archivePath: string,
  innerPath: string,
  archiveFileName: string,
  maxEntryBytes: number = MAX_ARCHIVE_ENTRY_BYTES,
): Promise<Buffer> {
  return withArchivePath(archivePath, archiveFileName, (usablePath) =>
    extractEntryToBuffer(usablePath, innerPath, { maxEntryBytes }),
  )
}

export async function resolvePreviewSource(
  db: Database.Database,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
): Promise<ResolvedPreviewSource> {
  const ref = String(sourceRef ?? '').trim()
  if (!ref) throw new PreviewError(400, '缺少 source_ref 参数')
  if (!user) throw new PreviewError(401, '请先登录')

  if (ref.startsWith('blob:')) {
    const rest = ref.slice(5)
    const sep = rest.indexOf('::')
    const hashRaw = (sep >= 0 ? rest.slice(0, sep) : rest).trim()
    const innerRaw = sep >= 0 ? rest.slice(sep + 2) : ''
    if (!hashRaw) throw new PreviewError(400, '非法文件引用')
    const hash = hashRaw.toLowerCase()
    let blobPath: string
    try {
      blobPath = resolveBlobPath(dataDir, hash)
    } catch (err: any) {
      throw new PreviewError(400, String(err?.message ?? '非法文件哈希'))
    }
    const meta = db
      .prepare(`SELECT original_name, file_ext, mime_type, space_id, department_id FROM file_blobs WHERE hash = ?`)
      .get(hash) as
      | {
          original_name: string
          file_ext: string
          mime_type: string
          space_id: number | null
          department_id: number | null
        }
      | undefined
    if (!canReadBlobMeta(db, user, meta)) throw new PreviewError(403, PERMISSION_DENIED_ERROR)
    if (!(await isFile(blobPath))) throw new PreviewError(404, '文件不存在或已清理')

    if (sep >= 0) {
      if (!innerRaw) throw new PreviewError(400, '缺少压缩包内文件路径')
      let safeInner: string
      try {
        safeInner = assertSafeArchiveEntryPath(innerRaw)
      } catch {
        throw new PreviewError(403, '路径非法或越权访问')
      }
      const fileName = basename(safeInner) || 'file.bin'
      return {
        sourceRef: ref,
        kind: 'blob',
        fileName,
        ext: extOf(fileName),
        mimeType: previewMimeOf(fileName),
        archivePath: blobPath,
        archiveFileName: meta?.original_name || `blob-${hash}.bin`,
        innerPath: safeInner,
        blobHash: hash,
      }
    }

    const fileName = meta?.original_name || `blob-${hash.slice(0, 8)}.bin`
    const ext = meta?.file_ext ? String(meta.file_ext).replace(/^\./, '').toLowerCase() : extOf(fileName)
    return {
      sourceRef: ref,
      kind: 'blob',
      fileName,
      ext,
      mimeType: meta?.mime_type || previewMimeOf(fileName),
      physicalPath: blobPath,
      blobHash: hash,
    }
  }

  if (ref.startsWith('output:')) {
    const idRaw = ref.slice(7).trim()
    if (!/^\d+$/.test(idRaw)) throw new PreviewError(400, '非法成果文件引用')
    const outputId = Number(idRaw)
    let row: ReturnType<typeof getOutputFile>
    try {
      row = getOutputFile(db, user, outputId)
    } catch (err: any) {
      const status = Number(err?.status) >= 400 ? Number(err.status) : 403
      throw new PreviewError(status, String(err?.message ?? PERMISSION_DENIED_ERROR))
    }
    if (!row) throw new PreviewError(404, '成果文件不存在')
    let physicalPath: string
    try {
      physicalPath = resolveStoredOutputPath(dataDir, row)
    } catch {
      throw new PreviewError(403, '路径非法或越权访问')
    }
    if (!(await isFile(physicalPath))) throw new PreviewError(404, '成果文件不存在')
    const fileName = row.file_name
    const ext = extOf(fileName) || String(row.file_ext ?? '').replace(/^\./, '').toLowerCase()
    return {
      sourceRef: ref,
      kind: 'output',
      fileName,
      ext,
      mimeType: row.mime_type || previewMimeOf(fileName),
      physicalPath,
      outputId,
    }
  }

  if (ref.startsWith('nas:')) {
    const rest = ref.slice(4)
    const sepIdx = rest.indexOf(':')
    if (sepIdx <= 0) throw new PreviewError(400, '非法 NAS 文件引用')
    const spaceIdRaw = rest.slice(0, sepIdx)
    const relRaw = rest.slice(sepIdx + 1)
    if (!/^\d+$/.test(spaceIdRaw)) throw new PreviewError(400, '非法空间编号')
    const spaceId = Number(spaceIdRaw)
    if (!Number.isInteger(spaceId) || spaceId <= 0) throw new PreviewError(400, '非法空间编号')
    if (!relRaw) throw new PreviewError(400, '缺少文件相对路径')
    if (!canAccessSpace(db, user, spaceId)) throw new PreviewError(403, PERMISSION_DENIED_ERROR)
    const space = db
      .prepare(`SELECT id, host_mount_path FROM mount_spaces WHERE id = ?`)
      .get(spaceId) as { id: number; host_mount_path: string } | undefined
    if (!space) throw new PreviewError(404, '挂载空间不存在')
    const rootDir = String(space.host_mount_path ?? '').trim()
    if (!rootDir) throw new PreviewError(404, '该空间未配置挂载目录')

    const archiveSplit = relRaw.indexOf('::')
    if (archiveSplit >= 0) {
      const archiveRel = relRaw.slice(0, archiveSplit)
      const innerRaw = relRaw.slice(archiveSplit + 2)
      if (!archiveRel) throw new PreviewError(400, '缺少压缩包路径')
      if (!innerRaw) throw new PreviewError(400, '缺少压缩包内文件路径')
      let safeInner: string
      try {
        safeInner = assertSafeArchiveEntryPath(innerRaw)
      } catch {
        throw new PreviewError(403, '路径非法或越权访问')
      }
      let archivePath: string
      try {
        archivePath = resolveRealInsideRoot(rootDir, archiveRel)
      } catch {
        throw new PreviewError(403, '路径非法或越权访问')
      }
      if (!(await isFile(archivePath))) throw new PreviewError(404, '压缩包不存在')
      const fileName = basename(safeInner) || 'file.bin'
      return {
        sourceRef: ref,
        kind: 'nas',
        fileName,
        ext: extOf(fileName),
        mimeType: previewMimeOf(fileName),
        archivePath,
        archiveFileName: basename(archiveRel.replace(/\\/g, '/')) || 'archive.zip',
        innerPath: safeInner,
        spaceId,
        nasRelPath: relRaw,
      }
    }

    let physicalPath: string
    try {
      physicalPath = resolveRealInsideRoot(rootDir, relRaw)
    } catch {
      throw new PreviewError(403, '路径非法或越权访问')
    }
    if (!(await isFile(physicalPath))) throw new PreviewError(404, '文件不存在')
    const fileName = basename(relRaw.replace(/\\/g, '/')) || 'file.bin'
    return {
      sourceRef: ref,
      kind: 'nas',
      fileName,
      ext: extOf(fileName),
      mimeType: previewMimeOf(fileName),
      physicalPath,
      spaceId,
      nasRelPath: relRaw,
    }
  }

  throw new PreviewError(400, '不支持的 source_ref 格式')
}

export async function readPreviewSourceBuffer(
  source: ResolvedPreviewSource,
  opts: { maxEntryBytes?: number; maxBytes?: number } = {},
): Promise<Buffer> {
  const limitBytes = opts.maxBytes ?? maxPreviewBytes()
  try {
    if (source.innerPath && source.archivePath) {
      return await extractArchiveEntryBuffer(
        source.archivePath,
        source.innerPath,
        source.archiveFileName ?? '',
        opts.maxEntryBytes ?? Math.min(MAX_ARCHIVE_ENTRY_BYTES, limitBytes),
      )
    }
    if (source.physicalPath) {
      const st = await stat(source.physicalPath)
      if (st.size > limitBytes) {
        throw new PreviewTooLargeError(limitBytes)
      }
      return await readFile(source.physicalPath)
    }
  } catch (err: any) {
    if (err instanceof PreviewError) throw err
    const msg = String(err?.message ?? err)
    if (err?.code === 'ENOENT') throw new PreviewError(404, '文件不存在或已清理')
    if (/加密|password|encrypt/i.test(msg)) throw new PreviewError(400, '压缩包条目已加密，无法读取')
    if (/7Z_UNAVAILABLE/i.test(msg)) throw new PreviewError(400, '当前环境缺少解压工具，无法读取该压缩包内文件')
    throw new PreviewError(400, `读取源文件失败：${msg}`)
  }
  throw new PreviewError(404, '源文件不存在')
}

function tableResponse(source: ResolvedPreviewSource, sheets: PreviewSheet[]): Record<string, any> {
  const cappedSheets = sheets.map((s) => ({
    name: s.name,
    columns: s.columns,
    rows: s.rows.slice(0, 200),
    totalRows: s.totalRows,
  }))
  const first = cappedSheets[0] ?? {
    name: basename(source.fileName, extname(source.fileName)) || 'Sheet1',
    columns: [],
    rows: [],
    totalRows: 0,
  }
  return {
    kind: 'table',
    sourceRef: source.sourceRef,
    fileName: source.fileName,
    format: source.ext,
    mimeType: source.mimeType,
    columns: first.columns,
    rows: first.rows,
    totalRows: first.totalRows,
    sheets: cappedSheets,
  }
}

export interface StructuredPreviewOptions {
  sheet?: string
  offset?: number
  limit?: number
}

export async function buildStructuredPreview(
  db: Database.Database,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
  opts: StructuredPreviewOptions = {},
): Promise<Record<string, any>> {
  const source = await resolvePreviewSource(db, dataDir, user, sourceRef)
  const ext = source.ext

  try {
    const limitBytes = maxPreviewBytes()

    if (ext === 'csv') {
      const sheetName = basename(source.fileName, extname(source.fileName)) || 'CSV'
      if (!source.innerPath && source.physicalPath) {
        const head = await readFileHead(source.physicalPath, MAX_TEXT_HEAD_BYTES)
        let text = decodeTextBuffer(head.buffer)
        if (head.truncated) {
          const lastNl = text.lastIndexOf('\n')
          if (lastNl > 0) text = text.slice(0, lastNl)
        }
        const sheet = sheetFromRows(sheetName, parseCsvText(text))
        const resp = tableResponse(source, [sheet])
        if (head.truncated) resp.truncated = true
        return resp
      }
      const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
      const sheet = sheetFromRows(sheetName, parseCsvText(decodeTextBuffer(buffer)))
      return tableResponse(source, [sheet])
    }

    if (ext === 'xlsx' || (ext === 'xls' && !source.innerPath)) {
      if (!source.innerPath && source.physicalPath && hasWorkerBinary()) {
        const offset = Math.max(0, Math.floor(opts.offset ?? 0))
        const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 200)))
        const workerArgs = [
          'excel-preview',
          source.physicalPath,
          ...(opts.sheet ? ['--sheet', opts.sheet] : []),
          '--offset',
          String(offset),
          '--limit',
          String(limit),
          '--max-cols',
          '100',
          '--max-file-bytes',
          String(50 * 1024 * 1024),
        ]
        try {
          const { data } = await runWorkerJson<{
            sheets: Array<{ name: string; rows: number; cols: number }>
            active_sheet: string
            offset: number
            limit: number
            total_rows: number
            columns: string[]
            rows: string[][]
          }>(workerArgs, { pool: 'preview', timeoutMs: 30_000, maxStdoutBytes: 4 * 1024 * 1024 })
          const activeName = data.active_sheet || data.sheets?.[0]?.name || 'Sheet1'
          const sheets = (data.sheets ?? []).map((s) =>
            s.name === activeName
              ? {
                  name: s.name,
                  columns: data.columns ?? [],
                  rows: (data.rows ?? []).slice(0, 200),
                  totalRows: Number(data.total_rows ?? s.rows) || 0,
                }
              : { name: s.name, columns: [], rows: [], totalRows: Number(s.rows) || 0 },
          )
          return {
            kind: 'table',
            sourceRef: source.sourceRef,
            fileName: source.fileName,
            format: source.ext,
            mimeType: source.mimeType,
            activeSheet: activeName,
            columns: data.columns ?? [],
            rows: (data.rows ?? []).slice(0, 200),
            totalRows: Number(data.total_rows) || 0,
            sheets,
          }
        } catch (err: any) {
          if (err?.code === 'FILE_TOO_LARGE' || err?.code === 'WORKER_FILE_TOO_LARGE') {
            throw new PreviewTooLargeError(50 * 1024 * 1024)
          }
          throw err
        }
      }
      if (ext === 'xlsx') {
        const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
        const sheets = await parseXlsxSheets(buffer)
        return tableResponse(source, sheets)
      }
      if (source.physicalPath) {
        const st = await stat(source.physicalPath)
        if (st.size > limitBytes) throw new PreviewTooLargeError(limitBytes)
      }
      const tbl = await readTableFromSourceRef(db, dataDir, user, sourceRef)
      const sheet = sheetFromRows(
        basename(source.fileName, extname(source.fileName)) || 'Sheet1',
        [tbl.columns.map((c) => String(c ?? '')), ...tbl.rows.map((r) => r.map((c) => String(c ?? '')))],
      )
      return tableResponse(source, [sheet])
    }

    if (ext === 'xls') {
      const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
      const fmt = formatFromExtension('xls')
      const md = String(await toMarkdownBytes(buffer, fmt ?? null))
      const sheet = sheetFromRows(
        basename(source.fileName, extname(source.fileName)) || 'Sheet1',
        parseMarkdownFirstTable(md),
      )
      return tableResponse(source, [sheet])
    }

    if (TEXT_EXTS.has(ext)) {
      let text = ''
      let truncated = false
      if (!source.innerPath && source.physicalPath) {
        const head = await readFileHead(source.physicalPath, MAX_TEXT_HEAD_BYTES)
        text = decodeTextBuffer(head.buffer)
        truncated = head.truncated
      } else {
        const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
        text = decodeTextBuffer(buffer)
      }
      if (ext === 'json' && !truncated) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2)
        } catch {
          /* 保留原始文本 */
        }
      }
      const sliced = text.slice(0, MAX_TEXT_CHARS)
      if (truncated) {
        return {
          kind: 'text',
          sourceRef: source.sourceRef,
          fileName: source.fileName,
          format: ext || 'txt',
          mimeType: source.mimeType,
          text: `${sliced}\n\n…（文件较大，仅预览前部内容，请下载查看完整文件）`,
          truncated: true,
        }
      }
      return {
        kind: 'text',
        sourceRef: source.sourceRef,
        fileName: source.fileName,
        format: ext || 'txt',
        mimeType: source.mimeType,
        text: sliced,
      }
    }

    if (OFFICE_EXTS.has(ext)) {
      const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
      const fmt = formatFromExtension(ext)
      let text = ''
      try {
        text = String(await toMarkdownBytes(buffer, fmt ?? null))
      } catch (err: any) {
        throw new PreviewError(400, `无法解析 ${ext.toUpperCase()} 文件：${String(err?.message ?? err)}`)
      }
      return {
        kind: 'text',
        sourceRef: source.sourceRef,
        fileName: source.fileName,
        format: ext,
        mimeType: source.mimeType,
        text: text.slice(0, MAX_TEXT_CHARS),
      }
    }

    if (ext === 'ofd') {
      const buffer = await readPreviewSourceBuffer(source, { maxBytes: limitBytes })
      const text = await extractOfdText(buffer)
      if (text) {
        return {
          kind: 'text',
          sourceRef: source.sourceRef,
          fileName: source.fileName,
          format: 'ofd',
          mimeType: source.mimeType,
          text: text.slice(0, MAX_TEXT_CHARS),
        }
      }
      return {
        kind: 'binary',
        sourceRef: source.sourceRef,
        fileName: source.fileName,
        format: 'ofd',
        mimeType: source.mimeType,
        note: OFD_UNSUPPORTED_NOTE,
      }
    }

    if (source.kind === 'nas' && !source.innerPath && source.spaceId && source.nasRelPath) {
      const doc = db
        .prepare(
          `SELECT content_md FROM kb_documents WHERE space_id = ? AND source_path = ? ORDER BY is_latest DESC, id DESC LIMIT 1`,
        )
        .get(source.spaceId, source.nasRelPath) as { content_md?: string } | undefined
      if (doc?.content_md) {
        return {
          kind: 'text',
          sourceRef: source.sourceRef,
          fileName: source.fileName,
          format: ext || 'txt',
          mimeType: source.mimeType,
          text: String(doc.content_md).slice(0, MAX_TEXT_CHARS),
        }
      }
    }

    return {
      kind: 'binary',
      sourceRef: source.sourceRef,
      fileName: source.fileName,
      format: ext || 'bin',
      mimeType: source.mimeType,
    }
  } catch (err: any) {
    if (err instanceof PreviewTooLargeError) {
      return {
        kind: 'binary',
        sourceRef: source.sourceRef,
        fileName: source.fileName,
        format: ext || 'bin',
        mimeType: source.mimeType,
        note: err.message,
      }
    }
    if (err instanceof PreviewError) throw err
    if (err && typeof err.status === 'number') throw new PreviewError(Number(err.status), String(err.message ?? '预览失败'))
    throw new PreviewError(400, String(err?.message ?? '预览失败'))
  }
}

export async function buildArchiveTree(
  db: Database.Database,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
): Promise<ArchiveTreeResult> {
  const ref = String(sourceRef ?? '').trim()
  if (!ref) throw new PreviewError(400, '缺少 source_ref 参数')
  if (!user) throw new PreviewError(401, '请先登录')

  let archivePath = ''
  let fileName = ''
  let format = ''

  if (ref.startsWith('blob:')) {
    const hashPart = ref.slice(5).trim()
    if (!hashPart || hashPart.includes('::')) throw new PreviewError(400, '非法压缩包引用')
    const hash = hashPart.toLowerCase()
    try {
      archivePath = resolveBlobPath(dataDir, hash)
    } catch (err: any) {
      throw new PreviewError(400, String(err?.message ?? '非法文件哈希'))
    }
    const meta = db
      .prepare(`SELECT original_name, space_id, department_id FROM file_blobs WHERE hash = ?`)
      .get(hash) as
      | { original_name: string; space_id: number | null; department_id: number | null }
      | undefined
    if (!canReadBlobMeta(db, user, meta)) throw new PreviewError(403, PERMISSION_DENIED_ERROR)
    if (!(await isFile(archivePath))) throw new PreviewError(404, '压缩包不存在')
    fileName = meta?.original_name || `blob-${hash.slice(0, 8)}.bin`
    format = ''
  } else if (ref.startsWith('nas:')) {
    const rest = ref.slice(4)
    const sepIdx = rest.indexOf(':')
    if (sepIdx <= 0) throw new PreviewError(400, '非法 NAS 压缩包引用')
    const spaceIdRaw = rest.slice(0, sepIdx)
    const relRaw = rest.slice(sepIdx + 1)
    if (!/^\d+$/.test(spaceIdRaw)) throw new PreviewError(400, '非法空间编号')
    const spaceId = Number(spaceIdRaw)
    if (!Number.isInteger(spaceId) || spaceId <= 0) throw new PreviewError(400, '非法空间编号')
    if (!relRaw || relRaw.includes('::')) throw new PreviewError(400, '非法压缩包路径')
    if (!canAccessSpace(db, user, spaceId)) throw new PreviewError(403, PERMISSION_DENIED_ERROR)
    const space = db
      .prepare(`SELECT id, host_mount_path FROM mount_spaces WHERE id = ?`)
      .get(spaceId) as { id: number; host_mount_path: string } | undefined
    if (!space) throw new PreviewError(404, '挂载空间不存在')
    const rootDir = String(space.host_mount_path ?? '').trim()
    if (!rootDir) throw new PreviewError(404, '该空间未配置挂载目录')
    try {
      archivePath = resolveRealInsideRoot(rootDir, relRaw)
    } catch {
      throw new PreviewError(403, '路径非法或越权访问')
    }
    if (!(await isFile(archivePath))) throw new PreviewError(404, '压缩包不存在')
    fileName = basename(relRaw.replace(/\\/g, '/')) || 'archive.zip'
    format = ''
  } else {
    throw new PreviewError(400, '不支持的压缩包引用格式')
  }

  let listed
  try {
    listed = await withArchivePath(archivePath, fileName, (usablePath) => listArchiveEntries(usablePath))
  } catch (err: any) {
    throw new PreviewError(400, `无法读取压缩包目录：${String(err?.message ?? err)}`)
  }
  if (listed.error && listed.error !== 'ENCRYPTED' && listed.entries.length === 0) {
    throw new PreviewError(400, `无法读取压缩包目录：${listed.error}`)
  }

  const seen = new Set<string>()
  const entries: ArchiveTreeEntry[] = []
  for (const entry of listed.entries) {
    let safePath: string
    try {
      safePath = assertSafeArchiveEntryPath(entry.innerPath)
    } catch {
      continue
    }
    if (!safePath || seen.has(safePath)) continue
    seen.add(safePath)
    const isDirectory = Boolean(entry.isDirectory) || /[\\/]$/.test(String(entry.innerPath ?? ''))
    const name = basename(safePath) || safePath
    const ext = isDirectory ? '' : extOf(name)
    entries.push({
      innerPath: safePath,
      name,
      isDirectory,
      size: isDirectory ? 0 : Number.isFinite(Number(entry.size)) ? Number(entry.size) : 0,
      encrypted: Boolean(entry.encrypted),
      ext,
      sourceRef: `${ref}::${safePath}`,
    })
  }

  return {
    sourceRef: ref,
    fileName,
    format: listed.format || format || extOf(fileName) || 'archive',
    encrypted: Boolean(listed.encrypted || entries.some((e) => e.encrypted)),
    entries,
  }
}
