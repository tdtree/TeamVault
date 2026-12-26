import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { assertSafeArchiveEntryPath, isInsideRoot } from '../auth/permissions.js'
import { createSemaphore } from '../perf/concurrency.js'
import type { IndexedFileRow, MountSpaceRow } from '../ledger/types.js'
import {
  deleteDocument,
  insertDocumentWithChunks,
  updateDocumentWithChunks,
  type ChunkWriteInput,
} from '../kb/db.js'
import { chunkMarkdown } from '../kb/chunker.js'
import { base64ToFloat32 } from '../kb/vector.js'
import { isArchivePath, listArchiveEntries } from './archive.js'
import { isIgnored, loadIgnoreRules, type IgnoreRules } from './ignore.js'
import {
  clearPoisonFileRecord,
  getPoisonFileRecord,
  listPoisonFileRecords,
  recordPoisonFileFailure,
  shouldSkipPoisonFile,
} from './job-queue.js'
import {
  parseBufferToMarkdown,
  parseFileToMarkdown,
  type CachedChunk,
  type ParseOptions,
  type ParseResult,
} from './parser.js'

// ==================== 扫描进度（供顶栏抽屉轮询） ====================

export interface ScanProgress {
  scanning: boolean
  spaceId?: number
  spaceName?: string
  processed: number
  total: number
  startedAt: number
  lastScanAt: number
  errors: string[]
}

const MAX_PROGRESS_ERRORS = 50
let nextProgressOwner = 1
let currentProgressOwner = 0
// 按 (db 实例, spaceId) 防重并发：防止定时扫描、入库队列与手动同步同时重扫同一空间导致双倍 I/O 与进度翻倍
const activeSpaceScans = new WeakMap<object, Map<number, Promise<ScanSpaceResult>>>()

const progressState: ScanProgress = {
  scanning: false,
  processed: 0,
  total: 0,
  startedAt: 0,
  lastScanAt: 0,
  errors: [],
}

export function getScanProgress(): ScanProgress {
  return {
    scanning: progressState.scanning,
    spaceId: progressState.spaceId,
    spaceName: progressState.spaceName,
    processed: progressState.processed,
    total: progressState.total,
    startedAt: progressState.startedAt,
    lastScanAt: progressState.lastScanAt,
    errors: [...progressState.errors],
  }
}

function pushProgressError(message: string): void {
  progressState.errors.push(message)
  if (progressState.errors.length > MAX_PROGRESS_ERRORS) {
    progressState.errors.splice(0, progressState.errors.length - MAX_PROGRESS_ERRORS)
  }
}

// ==================== 扫描结果 / 选项类型 ====================

export interface ScanSpaceResult {
  processed: number
  indexed: number
  skipped: number
  encrypted: number
  capped: number
  errors: number
}

export interface ScanAllSpacesResult extends ScanSpaceResult {
  spaceId: number
  spaceName: string
}

export interface LedgerCandidateInput {
  spaceId: number
  spaceName: string
  relPath: string
  virtualPath: string
  sourceRef: string
  markdown: string
  contentHash: string
  fileHash: string
  mtimeMs: number
  fileExt: string
  ingestMode: string
}

export interface ScanOptions {
  onLedgerCandidate?: (
    input: LedgerCandidateInput,
  ) => Promise<{ skipped?: boolean; draftId?: number } | void>
  parserOptions?: Partial<ParseOptions>
  /** 仅重扫指定相对路径（单文件手动识字/重解析，避免误删其余索引或把临时高页数覆盖到全空间） */
  onlyRelPath?: string
  nowMs?: number
  // 以下两项默认取自 app_settings，可用于测试/调用方覆盖
  maxLedgerIngestPerScan?: number
  ocrConcurrency?: number
}

export interface ScanLoopOptions extends ScanOptions {
  intervalMin?: number
}

type ForcedStatus = 'encrypted_skipped' | 'skipped'

interface ScanItem {
  relPath: string
  physicalPath: string | null
  isArchiveInner: boolean
  archiveParent: string
  fileExt: string
  mtimeMs: number
  size: number
  extract?: () => Promise<Buffer>
  archiveListingMd?: string
  forcedStatus?: ForcedStatus
  forcedReason?: string
}

// ==================== 小工具 ====================

function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function extOf(p: string): string {
  const clean = String(p ?? '').replace(/\\/g, '/')
  const base = clean.includes('::') ? clean.slice(clean.lastIndexOf('::') + 2) : clean
  const name = base.split('/').pop() ?? ''
  const idx = name.lastIndexOf('.')
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : ''
}

function titleOf(relPath: string): string {
  const clean = relPath.replace(/\\/g, '/')
  const base = clean.includes('::') ? clean.slice(clean.lastIndexOf('::') + 2) : clean
  const name = base.split('/').pop() ?? base
  const idx = name.lastIndexOf('.')
  return idx > 0 ? name.slice(0, idx) : name || '未命名文档'
}

// ==================== CAD 图纸元数据索引（.dwg / .dxf 绝不二进制解析或 OCR） ====================

const CAD_METADATA_EXTS = new Set(['dwg', 'dxf'])
// 后台扫描内存保护红线：超大压缩包/超大普通文件仅登记元数据，防 GB 级文件撑爆容器内存
const DEFAULT_MAX_SCAN_ARCHIVE_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_SCAN_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_MAX_SCAN_ARCHIVE_ENTRY_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_SCAN_ARCHIVE_TOTAL_BYTES = 80 * 1024 * 1024
const DEFAULT_MAX_SCAN_ARCHIVE_ENTRIES = 500

function maxScanArchiveBytes(): number {
  const mb = Number(process.env.TV_MAX_ARCHIVE_SCAN_MB)
  if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024)
  return DEFAULT_MAX_SCAN_ARCHIVE_BYTES
}

function maxScanFileBytes(): number {
  const mb = Number(process.env.TV_MAX_FILE_SCAN_MB)
  if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024)
  return DEFAULT_MAX_SCAN_FILE_BYTES
}

function shouldSkipArchiveScan(): boolean {
  return process.env.TV_SKIP_ARCHIVE_SCAN === '1'
}

function formatByteSize(bytes: number): string {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

export function buildCadMetadataMarkdown(input: {
  title: string
  relPath: string
  fileExt: string
  size: number
  mtimeDate: string
}): string {
  return [
    `# CAD 图纸：${input.title}`,
    '',
    `路径：${input.relPath}`,
    `格式：${(input.fileExt || 'dwg').toUpperCase()}`,
    `大小：${input.size} 字节（${formatByteSize(input.size)}）`,
    `更新日期：${input.mtimeDate}`,
    '',
    '> 本条目为 CAD 工程图纸的元数据索引（不解析二进制内容），可通过原始文件下载或预览。',
  ].join('\n')
}

// ==================== 压缩包纯目录索引（绝不解压内容，防 GB 级压缩包 OOM） ====================

const MAX_ARCHIVE_LIST_ENTRIES = 500
const MAX_ARCHIVE_MD_ENTRIES = 300

function buildArchiveListingMarkdown(input: {
  title: string
  relPath: string
  format: string
  size: number
  mtimeDate: string
  entries: Array<{ innerPath: string; size: number }>
  truncated: boolean
}): string {
  const shown = input.entries.slice(0, MAX_ARCHIVE_MD_ENTRIES)
  const lines = [
    `# 压缩包：${input.title}`,
    '',
    `路径：${input.relPath}`,
    `格式：${(input.format || 'archive').toUpperCase()}`,
    `压缩包大小：${input.size} 字节（${formatByteSize(input.size)}）`,
    `更新日期：${input.mtimeDate}`,
    `有效文件数：${input.entries.length}${input.truncated ? '+' : ''} 个`,
    '',
    '## 目录清单（仅读取目录，未解压内容）',
    '',
    ...shown.map((e) => `- ${e.innerPath}（${formatByteSize(e.size)}）`),
  ]
  const rest = input.entries.length - shown.length
  if (rest > 0 || input.truncated) {
    lines.push('', `> 其余 ${rest > 0 ? `${rest} 个` : '部分'}条目已省略，可通过文件浏览器按需直读浏览。`)
  }
  lines.push('', '> 本条目仅索引压缩包目录信息（后台不做解压），可在文件浏览器按需预览或下载单个文件。')
  return lines.join('\n')
}

export function isCadMetadataExt(ext: string): boolean {
  return CAD_METADATA_EXTS.has(String(ext ?? '').toLowerCase().replace(/^\./, ''))
}

function toEmbeddingBytes(b64: string | null): Uint8Array | null {
  if (!b64) return null
  const f32 = base64ToFloat32(b64)
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength).slice()
}

function mapChunksForDb(chunks: CachedChunk[]): ChunkWriteInput[] {
  return chunks.map((c) => ({
    chunk_index: c.chunk_index,
    heading_path: c.heading_path,
    page_hint: c.page_hint,
    content: c.content,
    context_text: c.context_text,
    segmented_text: c.segmented_text,
    embedding: toEmbeddingBytes(c.embedding),
    embed_dim: c.embed_dim,
  }))
}

// ==================== 文件树收集（含压缩包虚拟条目） ====================

interface CollectCounters {
  ignored: number
}

async function collectItems(
  rootReal: string,
  dirAbs: string,
  relDir: string,
  rules: IgnoreRules,
  items: ScanItem[],
  counters: CollectCounters,
): Promise<void> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch (err: any) {
    pushProgressError(`读取目录失败 ${relDir || '.'}: ${String(err?.message ?? err)}`)
    return
  }
  const sorted = [...entries].sort((a, b) => String(a.name).localeCompare(String(b.name)))

  for (const entry of sorted) {
    const name = String(entry.name)
    const rel = relDir ? `${relDir}/${name}` : name
    const abs = join(dirAbs, name)
    let isDir = Boolean(entry.isDirectory())
    let isFile = Boolean(entry.isFile())

    if (entry.isSymbolicLink()) {
      // 符号链接必须先 realpath 校验，指向挂载目录外的一律跳过；目录软链跳过防环
      let realTarget: string
      try {
        realTarget = realpathSync(abs)
      } catch {
        continue
      }
      if (!isInsideRoot(rootReal, realTarget)) continue
      try {
        const st = statSync(realTarget)
        if (st.isDirectory()) continue
        if (!st.isFile()) continue
        isFile = true
        isDir = false
      } catch {
        continue
      }
    }

    if (isDir) {
      if (isIgnored(rel, true, rules)) {
        counters.ignored++
        continue
      }
      await collectItems(rootReal, abs, rel, rules, items, counters)
      continue
    }

    if (!isFile) continue
    if (isIgnored(rel, false, rules)) {
      counters.ignored++
      continue
    }

    let st: ReturnType<typeof statSync>
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    const mtimeMs = Math.trunc(st.mtimeMs)
    const size = Number(st.size)

    if (isArchivePath(rel)) {
      if (shouldSkipArchiveScan()) {
        items.push({
          relPath: rel,
          physicalPath: abs,
          isArchiveInner: false,
          archiveParent: '',
          fileExt: extOf(rel),
          mtimeMs,
          size,
          forcedStatus: 'skipped',
          forcedReason: '已开启跳过压缩包扫描（TV_SKIP_ARCHIVE_SCAN=1），未纳入知识库',
        })
        continue
      }
      // 仅使用 yauzl / 7z -l 读取压缩包目录清单，绝不解压文件内容（支持 GB 级包零内存风险）
      let listing
      try {
        listing = await listArchiveEntries(abs, { maxEntries: MAX_ARCHIVE_LIST_ENTRIES })
      } catch (err: any) {
        items.push({
          relPath: rel,
          physicalPath: abs,
          isArchiveInner: false,
          archiveParent: '',
          fileExt: extOf(rel),
          mtimeMs,
          size,
          forcedStatus: 'skipped',
          forcedReason: `压缩包目录读取失败，未纳入知识库：${String(err?.message ?? err)}`,
        })
        continue
      }
      if (listing.encrypted || listing.error === 'ENCRYPTED') {
        items.push({
          relPath: rel,
          physicalPath: abs,
          isArchiveInner: false,
          archiveParent: '',
          fileExt: extOf(rel),
          mtimeMs,
          size,
          forcedStatus: 'encrypted_skipped',
          forcedReason: '加密压缩包，已跳过（未纳入知识库）',
        })
        continue
      }
      if (listing.error) {
        const msg =
          listing.error === '7Z_UNAVAILABLE'
            ? '服务端未安装 7z，无法读取该压缩包目录，未纳入知识库'
            : `无法读取压缩包目录，未纳入知识库：${listing.error}`
        items.push({
          relPath: rel,
          physicalPath: abs,
          isArchiveInner: false,
          archiveParent: '',
          fileExt: extOf(rel),
          mtimeMs,
          size,
          forcedStatus: 'skipped',
          forcedReason: msg,
        })
        continue
      }
      const safeFiles: Array<{ innerPath: string; size: number }> = []
      for (const entry of listing.entries) {
        if (entry.isDirectory) continue
        try {
          const safeInner = assertSafeArchiveEntryPath(entry.innerPath)
          safeFiles.push({ innerPath: safeInner, size: Number(entry.size) || 0 })
        } catch {
          pushProgressError(`${rel}: 跳过不安全条目 ${entry.innerPath}`)
        }
      }
      if (safeFiles.length === 0) {
        items.push({
          relPath: rel,
          physicalPath: abs,
          isArchiveInner: false,
          archiveParent: '',
          fileExt: extOf(rel),
          mtimeMs,
          size,
          forcedStatus: 'skipped',
          forcedReason: '压缩包内无有效可读文件条目，未纳入知识库',
        })
        continue
      }
      items.push({
        relPath: rel,
        physicalPath: abs,
        isArchiveInner: false,
        archiveParent: '',
        fileExt: extOf(rel),
        mtimeMs,
        size,
        archiveListingMd: buildArchiveListingMarkdown({
          title: titleOf(rel),
          relPath: rel,
          format: listing.format,
          size,
          mtimeDate: formatLocalDate(mtimeMs),
          entries: safeFiles,
          truncated: listing.entries.length >= MAX_ARCHIVE_LIST_ENTRIES,
        }),
      })
      continue
    }

    items.push({
      relPath: rel,
      physicalPath: abs,
      isArchiveInner: false,
      archiveParent: '',
      fileExt: extOf(rel),
      mtimeMs,
      size,
    })
  }
}

// ==================== indexed_files / kb_documents 写入辅助 ====================

function upsertIndexedFile(
  db: Database.Database,
  input: {
    space_id: number
    rel_path: string
    archive_parent: string
    file_ext: string
    mtime_ms: number
    file_size: number
    content_hash: string
    ocr_pages_used: number
    status: 'indexed' | 'skipped' | 'encrypted_skipped' | 'ocr_capped' | 'error'
    error_msg: string
    updated_at: number
  },
): number {
  db.prepare(
    `INSERT INTO indexed_files
       (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(space_id, rel_path) DO UPDATE SET
       archive_parent = excluded.archive_parent,
       file_ext = excluded.file_ext,
       mtime_ms = excluded.mtime_ms,
       file_size = excluded.file_size,
       content_hash = excluded.content_hash,
       ocr_pages_used = excluded.ocr_pages_used,
       status = excluded.status,
       error_msg = excluded.error_msg,
       updated_at = excluded.updated_at`,
  ).run(
    input.space_id,
    input.rel_path,
    input.archive_parent,
    input.file_ext,
    input.mtime_ms,
    input.file_size,
    input.content_hash,
    input.ocr_pages_used,
    input.status,
    input.error_msg,
    input.updated_at,
  )
  const row = db
    .prepare(`SELECT id FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
    .get(input.space_id, input.rel_path) as { id: number } | undefined
  return row ? Number(row.id) : 0
}

function deleteKbDocsForFile(
  db: Database.Database,
  indexedFileId: number | null,
  spaceId: number,
  sourcePath: string,
): void {
  const rows = db
    .prepare(
      `SELECT id FROM kb_documents
       WHERE (? IS NOT NULL AND indexed_file_id = ?) OR (space_id = ? AND source_path = ?)`,
    )
    .all(indexedFileId, indexedFileId, spaceId, sourcePath) as Array<{ id: number }>
  const seen = new Set<number>()
  for (const row of rows) {
    const docId = Number(row.id)
    if (seen.has(docId)) continue
    seen.add(docId)
    deleteDocument(db, docId)
  }
}

// 扫描限流参数：单次同步入账识别上限（0=不限制）与解析并发度（1..10）
function readScanLimits(
  db: Database.Database,
  opts: ScanOptions,
): { maxLedgerIngestPerScan: number; ocrConcurrency: number } {
  let maxLedgerIngestPerScan = 0
  let ocrConcurrency = 3
  try {
    const row = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as
      | Record<string, unknown>
      | undefined
    const maxIngest = Number(row?.max_ledger_ingest_per_scan)
    if (Number.isFinite(maxIngest) && maxIngest > 0) maxLedgerIngestPerScan = Math.floor(maxIngest)
    const conc = Number(row?.ocr_concurrency)
    if (Number.isFinite(conc) && conc >= 1) ocrConcurrency = Math.floor(conc)
  } catch {
    /* 缺表/缺列时使用默认值 */
  }
  if (
    opts.maxLedgerIngestPerScan !== undefined &&
    Number.isFinite(Number(opts.maxLedgerIngestPerScan)) &&
    Number(opts.maxLedgerIngestPerScan) >= 0
  ) {
    maxLedgerIngestPerScan = Math.floor(Number(opts.maxLedgerIngestPerScan))
  }
  if (
    opts.ocrConcurrency !== undefined &&
    Number.isFinite(Number(opts.ocrConcurrency)) &&
    Number(opts.ocrConcurrency) >= 1
  ) {
    ocrConcurrency = Math.floor(Number(opts.ocrConcurrency))
  }
  ocrConcurrency = Math.min(10, Math.max(1, ocrConcurrency))
  return { maxLedgerIngestPerScan, ocrConcurrency }
}

// ==================== 单空间扫描 ====================

const EMPTY_RESULT: ScanSpaceResult = { processed: 0, indexed: 0, skipped: 0, encrypted: 0, capped: 0, errors: 0 }

export async function scanSpace(
  db: Database.Database,
  spaceId: number,
  opts: ScanOptions = {},
): Promise<ScanSpaceResult> {
  const onlyRelRaw = String(opts.onlyRelPath ?? '').trim().replace(/\\/g, '/')
  if (!onlyRelRaw) {
    let bySpace = activeSpaceScans.get(db as object)
    if (!bySpace) {
      bySpace = new Map<number, Promise<ScanSpaceResult>>()
      activeSpaceScans.set(db as object, bySpace)
    }
    const existing = bySpace.get(spaceId)
    if (existing) return existing
    const run = runScanSpace(db, spaceId, opts).finally(() => {
      const m = activeSpaceScans.get(db as object)
      if (m && m.get(spaceId) === run) m.delete(spaceId)
    })
    bySpace.set(spaceId, run)
    return run
  }
  return runScanSpace(db, spaceId, opts)
}

async function runScanSpace(
  db: Database.Database,
  spaceId: number,
  opts: ScanOptions = {},
): Promise<ScanSpaceResult> {
  const space = db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(spaceId) as MountSpaceRow | undefined
  if (!space) throw new Error(`挂载空间不存在：${spaceId}`)
  if (Number(space.enabled) !== 1) return { ...EMPTY_RESULT }
  const hostPath = String(space.host_mount_path ?? '').trim()
  if (!hostPath) return { ...EMPTY_RESULT }

  const myOwner = nextProgressOwner++
  currentProgressOwner = myOwner
  let localProcessed = 0
  progressState.scanning = true
  progressState.spaceId = Number(space.id)
  progressState.spaceName = space.name
  progressState.processed = 0
  progressState.total = 0
  progressState.startedAt = opts.nowMs ?? Date.now()
  progressState.errors = []

  const result: ScanSpaceResult = { ...EMPTY_RESULT }
  const nowMs = opts.nowMs ?? Date.now()
  const onlyRelRaw = String(opts.onlyRelPath ?? '').trim().replace(/\\/g, '/')
  let lastScanUpdated = false
  const markLastScanAt = (): void => {
    if (onlyRelRaw || lastScanUpdated) return
    lastScanUpdated = true
    try {
      db.prepare(`UPDATE mount_spaces SET last_scan_at = ? WHERE id = ?`).run(nowMs, spaceId)
      progressState.lastScanAt = nowMs
    } catch {
      /* ignore */
    }
  }

  try {
    let rootReal: string
    try {
      rootReal = realpathSync(hostPath)
    } catch (err: any) {
      pushProgressError(`挂载目录不可访问：${hostPath}（${String(err?.message ?? err)}）`)
      result.errors++
      markLastScanAt()
      return result
    }

    const rules = loadIgnoreRules(rootReal)
    const items: ScanItem[] = []
    const counters: CollectCounters = { ignored: 0 }
    await collectItems(rootReal, rootReal, '', rules, items, counters)
    result.skipped += counters.ignored

    const scopedItems = onlyRelRaw
      ? items.filter((it) => it.relPath.replace(/\\/g, '/') === onlyRelRaw)
      : items

    if (currentProgressOwner === myOwner) {
      progressState.total = scopedItems.length
    }

    const existingRows = db
      .prepare(`SELECT id, rel_path, mtime_ms, file_size FROM indexed_files WHERE space_id = ?`)
      .all(spaceId) as Array<{ id: number; rel_path: string; mtime_ms: number; file_size: number }>
    const existingByPath = new Map<string, { id: number; rel_path: string; mtime_ms: number; file_size: number }>()
    for (const row of existingRows) existingByPath.set(row.rel_path, row)
    const seenPaths = new Set<string>()
    const poisonBatch = !onlyRelRaw ? listPoisonFileRecords(db, spaceId, 1000) : null
    const findPoisonRow = (relPath: string) => {
      if (!poisonBatch) return null
      const hit = poisonBatch.records.get(relPath)
      if (hit) return hit
      return poisonBatch.truncated ? getPoisonFileRecord(db, spaceId, relPath) : null
    }

    const mode = space.ingest_mode
    const baseAllowCloudOcr = opts.parserOptions?.allowCloudOcr ?? Number(space.allow_cloud_ocr) === 1
    const limits = readScanLimits(db, opts)
    const parseSlots = createSemaphore(limits.ocrConcurrency)
    // 压缩包内条目强制单并发解压，避免多份大 Buffer 同时驻留导致 RSS 飙升
    const archiveExtractSlots = createSemaphore(1)
    const regularFileLimit = maxScanFileBytes()

    interface ScanJob {
      item: ScanItem
      runParse: () => Promise<ParseResult>
      finish: (parseResult: ParseResult) => Promise<void>
    }
    const jobs: ScanJob[] = []
    let ledgerIngestCount = 0

    const recordItemError = (item: ScanItem, err: any): void => {
      result.errors++
      pushProgressError(`${item.relPath}: ${String(err?.message ?? err)}`)
      try {
        upsertIndexedFile(db, {
          space_id: spaceId,
          rel_path: item.relPath,
          archive_parent: item.archiveParent,
          file_ext: item.fileExt,
          mtime_ms: item.mtimeMs,
          file_size: item.size,
          content_hash: '',
          ocr_pages_used: 0,
          status: 'error',
          error_msg: String(err?.message ?? err),
          updated_at: nowMs,
        })
      } catch {
        /* ignore */
      }
      recordPoisonFileFailure(db, {
        spaceId,
        relPath: item.relPath,
        errorMsg: String(err?.message ?? err),
        nowMs,
        createdBy: 'system',
      })
    }

    for (const item of scopedItems) {
      localProcessed++
      if (currentProgressOwner === myOwner) {
        progressState.processed = Math.min(localProcessed, scopedItems.length)
      }
      result.processed++
      if (seenPaths.has(item.relPath)) continue
      seenPaths.add(item.relPath)

      const existing = existingByPath.get(item.relPath)
      const poisonRow = !onlyRelRaw ? findPoisonRow(item.relPath) : null
      const fileChanged =
        !existing ||
        Number(existing.mtime_ms) !== item.mtimeMs ||
        Number(existing.file_size) !== item.size

      if (!onlyRelRaw && poisonRow) {
        if (!existing || !fileChanged) {
          if (shouldSkipPoisonFile(poisonRow, nowMs)) {
            result.skipped++
            continue
          }
          // 退避期已过，放行重试
        } else {
          // 文件已在磁盘更新（mtime/size 变更），重置毒丸熔断并允许重新解析
          clearPoisonFileRecord(db, spaceId, item.relPath, nowMs)
          poisonBatch?.records.delete(item.relPath)
        }
      } else if (!onlyRelRaw && existing && !item.forcedStatus && !fileChanged) {
        // 未变更：0 读取跳过
        result.skipped++
        continue
      }

      try {
        // 强制跳过项（加密包 / 无法列举的压缩包 / 超大压缩包）
        if (item.forcedStatus) {
          const id = upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: item.relPath,
            archive_parent: item.archiveParent,
            file_ext: item.fileExt,
            mtime_ms: item.mtimeMs,
            file_size: item.size,
            content_hash: '',
            ocr_pages_used: 0,
            status: item.forcedStatus,
            error_msg: item.forcedReason ?? '',
            updated_at: nowMs,
          })
          if (item.forcedStatus === 'encrypted_skipped') result.encrypted++
          else result.skipped++
          deleteKbDocsForFile(db, id > 0 ? id : null, spaceId, item.relPath)
          continue
        }

        // 超大常规文件保护（避免 anydoc/pdf-inspector 整包加载撑爆内存）
        if (!item.isArchiveInner && !isCadMetadataExt(item.fileExt) && item.size > regularFileLimit) {
          const skipId = upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: item.relPath,
            archive_parent: item.archiveParent,
            file_ext: item.fileExt,
            mtime_ms: item.mtimeMs,
            file_size: item.size,
            content_hash: '',
            ocr_pages_used: 0,
            status: 'skipped',
            error_msg: `文件超过 ${formatByteSize(regularFileLimit)} 自动解析上限，已跳过正文解析防内存溢出，可在文件浏览器按需预览或下载`,
            updated_at: nowMs,
          })
          result.skipped++
          deleteKbDocsForFile(db, skipId > 0 ? skipId : null, spaceId, item.relPath)
          continue
        }

        const mtimeDate = formatLocalDate(item.mtimeMs)
        const docTitle = titleOf(item.relPath)

        // 压缩包目录索引（仅用目录信息入库，绝不解压文件内容，也不调用高耗向量接口）
        if (item.archiveListingMd) {
          const markdown = item.archiveListingMd
          const contentHash = createHash('sha256').update(markdown, 'utf8').digest('hex')
          const indexedFileId = upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: item.relPath,
            archive_parent: '',
            file_ext: item.fileExt,
            mtime_ms: item.mtimeMs,
            file_size: item.size,
            content_hash: contentHash,
            ocr_pages_used: 0,
            status: 'indexed',
            error_msg: '',
            updated_at: nowMs,
          })
          if (mode === 'kb_only' || mode === 'both') {
            const existingDoc = db
              .prepare(
                `SELECT id FROM kb_documents
                 WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
                 ORDER BY id ASC LIMIT 1`,
              )
              .get(indexedFileId, spaceId, item.relPath) as { id: number } | undefined
            const listChunks = chunkMarkdown({
              title: docTitle,
              contentMd: markdown,
              relPath: item.relPath,
              mtimeDate,
              category: '压缩包目录',
            })
            const docInput = {
              space_id: spaceId,
              indexed_file_id: indexedFileId > 0 ? indexedFileId : null,
              department_id: (space as any).department_id ?? null,
              doc_source: 'nas' as const,
              title: docTitle,
              category: '压缩包目录',
              source_path: item.relPath,
              file_mtime_date: mtimeDate,
              content_md: markdown,
              content_hash: contentHash,
              created_by: 'system',
              enabled: 1,
              chunks: listChunks,
            }
            if (existingDoc) updateDocumentWithChunks(db, Number(existingDoc.id), docInput, nowMs)
            else insertDocumentWithChunks(db, docInput, nowMs)
          } else {
            deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, item.relPath)
          }
          result.indexed++
          continue
        }

        // CAD 图纸（.dwg/.dxf）：仅登记元数据目录条目，绝不读取二进制内容 / OCR
        if (isCadMetadataExt(item.fileExt)) {
          const markdown = buildCadMetadataMarkdown({
            title: docTitle,
            relPath: item.relPath,
            fileExt: item.fileExt,
            size: item.size,
            mtimeDate,
          })
          const contentHash = createHash('sha256').update(markdown, 'utf8').digest('hex')
          const indexedFileId = upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: item.relPath,
            archive_parent: item.archiveParent,
            file_ext: item.fileExt,
            mtime_ms: item.mtimeMs,
            file_size: item.size,
            content_hash: contentHash,
            ocr_pages_used: 0,
            status: 'indexed',
            error_msg: '',
            updated_at: nowMs,
          })
          if (mode === 'kb_only' || mode === 'both') {
            const existingDoc = db
              .prepare(
                `SELECT id FROM kb_documents
                 WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
                 ORDER BY id ASC LIMIT 1`,
              )
              .get(indexedFileId, spaceId, item.relPath) as { id: number } | undefined
            const cadChunks = chunkMarkdown({
              title: docTitle,
              contentMd: markdown,
              relPath: item.relPath,
              mtimeDate,
              category: '工程图纸',
            })
            const docInput = {
              space_id: spaceId,
              indexed_file_id: indexedFileId > 0 ? indexedFileId : null,
              department_id: (space as any).department_id ?? null,
              doc_source: 'nas' as const,
              title: docTitle,
              category: '工程图纸',
              source_path: item.relPath,
              file_mtime_date: mtimeDate,
              content_md: markdown,
              content_hash: contentHash,
              created_by: 'system',
              enabled: 1,
              chunks: cadChunks,
            }
            if (existingDoc) updateDocumentWithChunks(db, Number(existingDoc.id), docInput, nowMs)
            else insertDocumentWithChunks(db, docInput, nowMs)
          } else {
            deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, item.relPath)
          }
          result.indexed++
          continue
        }

        const parseOpts: ParseOptions = {
          ...(opts.parserOptions ?? {}),
          db,
          relPath: item.relPath,
          mtimeDate: formatLocalDate(item.mtimeMs),
          title: titleOf(item.relPath),
          fileExt: item.fileExt,
          allowCloudOcr: baseAllowCloudOcr,
          nowMs,
        }

        jobs.push({
          item,
          runParse: () =>
            parseSlots.run(async (): Promise<ParseResult> => {
              try {
                if (item.isArchiveInner && typeof item.extract === 'function') {
                  const extractFn = item.extract
                  item.extract = undefined
                  return await archiveExtractSlots.run(async () => {
                    const buffer = await extractFn()
                    const res = await parseBufferToMarkdown(buffer, parseOpts)
                    return res
                  })
                }
                if (item.physicalPath) {
                  return await parseFileToMarkdown(item.physicalPath, parseOpts)
                }
                return {
                  contentHash: '',
                  markdown: '',
                  ocrPagesUsed: 0,
                  pagesNeedingOcr: [],
                  fromCache: false,
                  status: 'error',
                  chunks: [],
                  errorMsg: '文件源缺失',
                }
              } catch (err: any) {
                return {
                  contentHash: '',
                  markdown: '',
                  ocrPagesUsed: 0,
                  pagesNeedingOcr: [],
                  fromCache: false,
                  status: 'error',
                  chunks: [],
                  errorMsg: String(err?.message ?? err),
                }
              }
            }),
          finish: async (parseResult: ParseResult) => {
            const status =
              parseResult.status === 'error'
                ? 'error'
                : parseResult.status === 'ocr_capped'
                  ? 'ocr_capped'
                  : 'indexed'

            const indexedFileId = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: item.relPath,
              archive_parent: item.archiveParent,
              file_ext: item.fileExt,
              mtime_ms: item.mtimeMs,
              file_size: item.size,
              content_hash: parseResult.contentHash,
              ocr_pages_used: parseResult.ocrPagesUsed,
              status,
              error_msg: parseResult.errorMsg ?? '',
              updated_at: nowMs,
            })

            if (status === 'error') {
              result.errors++
              if (parseResult.errorMsg) pushProgressError(`${item.relPath}: ${parseResult.errorMsg}`)
              recordPoisonFileFailure(db, {
                spaceId,
                relPath: item.relPath,
                errorMsg: parseResult.errorMsg || '文件解析失败',
                nowMs,
                createdBy: 'system',
              })
              deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, item.relPath)
              return
            }
            if (onlyRelRaw || findPoisonRow(item.relPath)) {
              clearPoisonFileRecord(db, spaceId, item.relPath, nowMs)
              poisonBatch?.records.delete(item.relPath)
            }
            if (status === 'ocr_capped') result.capped++

            const chunksForDb = mapChunksForDb(parseResult.chunks)

            // 知识库写入：kb_only / both
            if (mode === 'kb_only' || mode === 'both') {
              const existingDoc = db
                .prepare(
                  `SELECT id FROM kb_documents
                   WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
                   ORDER BY id ASC LIMIT 1`,
                )
                .get(indexedFileId, spaceId, item.relPath) as { id: number } | undefined
              const docInput = {
                space_id: spaceId,
                indexed_file_id: indexedFileId > 0 ? indexedFileId : null,
                department_id: (space as any).department_id ?? null,
                doc_source: 'nas' as const,
                title: docTitle,
                category: '通用',
                source_path: item.relPath,
                file_mtime_date: mtimeDate,
                content_md: parseResult.markdown,
                content_hash: parseResult.contentHash,
                created_by: 'system',
                enabled: 1,
                chunks: chunksForDb,
              }
              if (existingDoc) {
                updateDocumentWithChunks(db, Number(existingDoc.id), docInput)
              } else {
                insertDocumentWithChunks(db, docInput)
              }
            } else {
              // ledger_inbox 模式不写知识库；若此前是 kb 模式留下的文档则清理
              deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, item.relPath)
            }

            // 台账收件箱回调：ledger_inbox / both（部门成果库不回灌台账，避免自生成草稿循环）
            // 单次同步入账识别数上限：0 表示不限制，达到上限后仅停回调，知识库索引照常完成
            let skippedByLedger = false
            const ledgerQuotaReached =
              limits.maxLedgerIngestPerScan > 0 &&
              ledgerIngestCount >= limits.maxLedgerIngestPerScan
            if (
              (mode === 'ledger_inbox' || mode === 'both') &&
              String(space.source_type ?? 'local') !== 'output_workspace' &&
              typeof opts.onLedgerCandidate === 'function' &&
              !ledgerQuotaReached
            ) {
              const cbResult = await opts.onLedgerCandidate({
                spaceId: Number(space.id),
                spaceName: space.name,
                relPath: item.relPath,
                virtualPath: item.relPath,
                sourceRef: item.relPath,
                markdown: parseResult.markdown,
                contentHash: parseResult.contentHash,
                fileHash: parseResult.contentHash,
                mtimeMs: item.mtimeMs,
                fileExt: item.fileExt,
                ingestMode: mode,
              })
              if (cbResult && cbResult.skipped) skippedByLedger = true
              else ledgerIngestCount++
            }

            if (skippedByLedger) result.skipped++
            else result.indexed++
          },
        })
      } catch (err: any) {
        recordItemError(item, err)
      }
    }

    // 解析调度：并发度来自 app_settings.ocr_concurrency（1..10），压缩包内条目单并发；
    // 完成后立刻释放 job 引用并定期让出事件循环，让 GC 及时回收 Buffer
    const inFlight = new Map<number, Promise<ParseResult>>()
    let nextToStart = 0
    let nextToFinish = 0
    const pump = (): void => {
      while (inFlight.size < limits.ocrConcurrency && nextToStart < jobs.length) {
        const idx = nextToStart
        nextToStart++
        inFlight.set(idx, jobs[idx].runParse())
      }
    }
    pump()
    while (nextToFinish < jobs.length) {
      const job = jobs[nextToFinish]
      const parsed = await (inFlight.get(nextToFinish) as Promise<ParseResult>)
      inFlight.delete(nextToFinish)
      jobs[nextToFinish] = undefined as unknown as ScanJob
      try {
        await job.finish(parsed)
      } catch (err: any) {
        recordItemError(job.item, err)
      }
      nextToFinish++
      pump()
      if (nextToFinish % 20 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }

    // 清理已消失文件：仅全量扫描时删除 kb 文档（含 FTS）与索引行
    if (!onlyRelRaw) {
      for (const row of existingRows) {
        if (seenPaths.has(row.rel_path)) continue
        deleteKbDocsForFile(db, Number(row.id), spaceId, row.rel_path)
        db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(Number(row.id))
        if (findPoisonRow(row.rel_path)) {
          clearPoisonFileRecord(db, spaceId, row.rel_path, nowMs)
          poisonBatch?.records.delete(row.rel_path)
        }
      }
      markLastScanAt()
    }
    return result
  } finally {
    // 即使部分文件熔断或中途异常，全量扫描也推进 last_scan_at，防止空间死循环重扫
    markLastScanAt()
    if (currentProgressOwner === myOwner) {
      progressState.scanning = false
    }
  }
}

export async function scanAllSpaces(db: Database.Database, opts: ScanOptions = {}): Promise<ScanAllSpacesResult[]> {
  const spaces = db
    .prepare(`SELECT id, name FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC`)
    .all() as Array<{ id: number; name: string }>
  const results: ScanAllSpacesResult[] = []
  for (const space of spaces) {
    try {
      const res = await scanSpace(db, Number(space.id), opts)
      results.push({ ...res, spaceId: Number(space.id), spaceName: space.name })
    } catch (err: any) {
      pushProgressError(`空间 ${space.name} 扫描失败：${String(err?.message ?? err)}`)
      results.push({ ...EMPTY_RESULT, errors: 1, spaceId: Number(space.id), spaceName: space.name })
    }
  }
  return results
}

// ==================== 定时增量扫描循环 ====================

function readScanIntervalMin(db: Database.Database): number {
  try {
    const row = db.prepare(`SELECT scan_interval_min FROM app_settings WHERE id = 1`).get() as
      | { scan_interval_min?: number }
      | undefined
    const v = Number(row?.scan_interval_min)
    if (Number.isFinite(v) && v > 0) return v
  } catch {
    /* ignore */
  }
  return 3
}

export function startScanLoop(db: Database.Database, opts: ScanLoopOptions = {}): () => void {
  const intervalMin =
    opts.intervalMin !== undefined && Number.isFinite(Number(opts.intervalMin)) && Number(opts.intervalMin) > 0
      ? Number(opts.intervalMin)
      : readScanIntervalMin(db)
  const intervalMs = Math.max(1, intervalMin) * 60_000
  let stopped = false
  let running = false

  const tick = async (): Promise<void> => {
    if (stopped || running) return
    running = true
    try {
      await scanAllSpaces(db, {
        parserOptions: opts.parserOptions,
        onLedgerCandidate: opts.onLedgerCandidate,
      })
    } catch (err: any) {
      pushProgressError(`定时扫描失败：${String(err?.message ?? err)}`)
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  // 启动时先做一次增量扫描
  void tick()

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
