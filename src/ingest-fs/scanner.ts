import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { assertSafeArchiveEntryPath, isInsideRoot, resolveRealInsideRoot } from '../auth/permissions.js'
import { createSemaphore } from '../perf/concurrency.js'
import {
  createScanSeenSession,
  hasWorkerBinary,
  runWorkerJsonl,
  type ScanSeenRow,
} from '../perf/worker-bridge.js'
import type { FileParseStatus, IndexedFileRow, IndexLevel, MountSpaceRow } from '../ledger/types.js'
import {
  deleteDocument,
  insertDocumentWithChunks,
  updateDocumentWithChunks,
  type ChunkWriteInput,
} from '../kb/db.js'
import { chunkMarkdown } from '../kb/chunker.js'
import { hydrateChunkEmbeddingsFromDb } from '../kb/vec-prewarm.js'
import { base64ToFloat32 } from '../kb/vector.js'
import { isArchivePath, listArchiveEntries } from './archive.js'
import { isIgnored, loadIgnoreRules, loadRagIgnoreRules, toWorkerExcludeGlobs, type IgnoreRules } from './ignore.js'
import {
  compileSpaceRules,
  isImageCandidateExt,
  isUnsupportedMetaOnlyExt,
  loadDetailedTagMapForSpace,
  loadSpaceIndexRules,
  MAX_DOC_SCAN_BYTES,
  resolveIndexPolicy,
  resolveTagCodesFromMap,
  toPolicySpaceInput,
  type ResolvedIndexPolicy,
} from './index-policy.js'
import {
  clearPoisonFileRecord,
  getPoisonFileRecord,
  listPoisonFileRecords,
  recordPoisonFileFailure,
  shouldSkipPoisonFile,
} from './job-queue.js'
import { markFileOutOfScope, restoreFileInScope } from './rag-retention.js'
import { autoTagFiles } from '../ledger/file-tagger.js'
import { autoSyncSectorReportsAfterScan } from '../ledger/sector-reports.js'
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
// 跨空间全局串行锁：防止后台定时扫描与入库队列同时扫描不同空间，导致机械盘打爆与进度抽屉来回跳动
const globalSpaceScanMutex = createSemaphore(1)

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
const DEFAULT_MAX_SCAN_FILE_BYTES = MAX_DOC_SCAN_BYTES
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

export function resolveScannedFileOutcome(
  parsed: Pick<ParseResult, 'status' | 'errorMsg' | 'notice'>,
  policyLevel: IndexLevel,
): { status: 'indexed' | 'ocr_capped' | 'error'; parseStatus: FileParseStatus; errorMsg: string } {
  const l2SkippedOcr =
    policyLevel === 'text_only' &&
    (parsed.status === 'ocr_capped' || parsed.status === 'ocr_deferred')
  const status =
    parsed.status === 'error'
      ? 'error'
      : l2SkippedOcr
        ? 'indexed'
        : parsed.status === 'ocr_capped' || parsed.status === 'ocr_deferred'
          ? 'ocr_capped'
          : 'indexed'
  const parseStatus: FileParseStatus =
    status === 'error'
      ? 'failed'
      : l2SkippedOcr
        ? 'indexed_l2'
        : parsed.status === 'ocr_deferred'
          ? 'ocr_deferred'
          : parsed.status === 'ocr_capped'
            ? 'ocr_capped'
            : policyLevel === 'full_rag'
              ? 'indexed_l3'
              : 'indexed_l2'
  const errorMsg = l2SkippedOcr
    ? '已按 L2 仅提取可用文本层（跳过扫描页识字；如需识别扫描页请改为 L3）'
    : (parsed.errorMsg ?? parsed.notice ?? '')
  return { status, parseStatus, errorMsg }
}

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
    effective_index_level?: IndexLevel
    parse_status?: FileParseStatus
    index_level_override?: IndexLevel | null
    error_msg: string
    updated_at: number
  },
): number {
  const effectiveLevel: IndexLevel = input.effective_index_level ?? 'meta_only'
  const parseStatus: FileParseStatus =
    input.parse_status ??
    (input.status === 'ocr_capped'
      ? 'ocr_capped'
      : input.status === 'error'
        ? 'failed'
        : input.status === 'indexed'
          ? effectiveLevel === 'full_rag'
            ? 'indexed_l3'
            : 'indexed_l2'
          : 'meta_only')
  const hasOverride = input.index_level_override !== undefined
  db.prepare(
    `INSERT INTO indexed_files
       (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at, effective_index_level, parse_status${hasOverride ? ', index_level_override' : ''})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${hasOverride ? ', ?' : ''})
     ON CONFLICT(space_id, rel_path) DO UPDATE SET
       archive_parent = excluded.archive_parent,
       file_ext = excluded.file_ext,
       mtime_ms = excluded.mtime_ms,
       file_size = excluded.file_size,
       content_hash = excluded.content_hash,
       ocr_pages_used = excluded.ocr_pages_used,
       status = excluded.status,
       error_msg = excluded.error_msg,
       updated_at = excluded.updated_at,
       effective_index_level = excluded.effective_index_level,
       parse_status = excluded.parse_status${hasOverride ? ',\n       index_level_override = excluded.index_level_override' : ''}`,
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
    effectiveLevel,
    parseStatus,
    ...(hasOverride ? [input.index_level_override ?? null] : []),
  )
  const row = db
    .prepare(`SELECT id FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
    .get(input.space_id, input.rel_path) as { id: number } | undefined
  return row ? Number(row.id) : 0
}

function deleteIndexedFileAndDocs(
  db: Database.Database,
  spaceId: number,
  relPath: string,
): void {
  const existing = db
    .prepare(`SELECT id FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
    .get(spaceId, relPath) as { id: number } | undefined
  deleteKbDocsForFile(db, existing ? Number(existing.id) : null, spaceId, relPath)
  if (existing) {
    db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(Number(existing.id))
  }
}

function metaOnlyReason(policy: ResolvedIndexPolicy, ext: string): string {
  if (policy.matchedRuleSource === 'ragignore') return '命中 .ragignore，仅登记元数据（L1 极速文件索引）'
  if (policy.matchedRuleSource === 'file_override') return '手动设为仅登记元数据（L1 极速文件索引）'
  if (policy.matchedRuleSource === 'space_rule') return '命中目录规则，仅登记元数据（L1 极速文件索引）'
  if (isImageCandidateExt(ext)) return '图片默认仅登记元数据（L1），需开启图片识字或单文件触发 OCR'
  if (isUnsupportedMetaOnlyExt(ext)) return '暂不支持正文解析的格式，仅登记元数据（L1）'
  return '仅登记元数据（L1 极速文件索引），不解析正文或生成向量'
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

// ==================== Rust tv-worker 流式扫盘 + SQLite _scan_seen 零内存 Diff ====================

type WorkerScanEvent =
  | { t: 'file'; rel: string; size: number; mtime_ms: number; ext: string; tier: string }
  | { t: 'deferred'; rel: string; size: number; mtime_ms: number }
  | { t: 'warn'; rel: string; code: string; msg: string }
  | { t: 'summary'; files: number; deferred: number; ignored: number; warnings: number; elapsed_ms: number }

function scanMinAgeMs(): number {
  const v = Number(process.env.TV_SCAN_MIN_AGE_MS)
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 3000
}

function scanMaxPdfMb(): number {
  const v = Number(process.env.TV_MAX_PDF_SCAN_MB)
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20
}

function scanMaxDocMb(): number {
  const v = Number(process.env.TV_MAX_DOC_SCAN_MB)
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20
}

function scanMaxImgMb(): number {
  const v = Number(process.env.TV_MAX_IMG_SCAN_MB)
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 6
}

function resolveSpaceDepartmentName(db: Database.Database, space: MountSpaceRow): string {
  const deptId = Number((space as any).department_id)
  if (!Number.isInteger(deptId) || deptId <= 0) return ''
  try {
    const row = db.prepare(`SELECT name FROM departments WHERE id = ?`).get(deptId) as { name?: string } | undefined
    return String(row?.name ?? '').trim()
  } catch {
    return ''
  }
}

async function scanSpaceWithWorker(
  db: Database.Database,
  space: MountSpaceRow,
  rootReal: string,
  opts: ScanOptions,
  nowMs: number,
  result: ScanSpaceResult,
  myOwner: number,
): Promise<void> {
  const spaceId = Number(space.id)
  const rules = loadIgnoreRules(rootReal)
  const ragIgnoreRules = loadRagIgnoreRules(rootReal)
  const compiledSpaceRules = compileSpaceRules(loadSpaceIndexRules(db, spaceId))
  const tagMap = loadDetailedTagMapForSpace(db, spaceId)
  const mode = space.ingest_mode
  const baseAllowCloudOcr = opts.parserOptions?.allowCloudOcr ?? Number(space.allow_cloud_ocr) === 1
  const policySpace = toPolicySpaceInput(space, baseAllowCloudOcr, db)
  const spaceDepartmentName = resolveSpaceDepartmentName(db, space)
  const limits = readScanLimits(db, opts)
  const parseSlots = createSemaphore(limits.ocrConcurrency)
  const archiveLimitBytes = maxScanArchiveBytes()
  const skipArchives = shouldSkipArchiveScan()
  const poisonBatch = listPoisonFileRecords(db, spaceId, 1000)
  const findPoisonRow = (relPath: string) => {
    const hit = poisonBatch.records.get(relPath)
    if (hit) return hit
    return poisonBatch.truncated ? getPoisonFileRecord(db, spaceId, relPath) : null
  }
  const existingStmt = db.prepare(
    `SELECT id, mtime_ms, file_size, index_level_override, effective_index_level, parse_status,
            out_of_scope_since, out_of_scope_prev_level
     FROM indexed_files WHERE space_id = ? AND rel_path = ?`,
  )
  const docByFileStmt = db.prepare(
    `SELECT id FROM kb_documents
     WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
     ORDER BY id ASC LIMIT 1`,
  )

  const recordWorkerError = (
    relPath: string,
    fileExt: string,
    mtimeMs: number,
    size: number,
    err: unknown,
  ): void => {
    const msg = String((err as any)?.message ?? err)
    result.errors++
    pushProgressError(`${relPath}: ${msg}`)
    try {
      upsertIndexedFile(db, {
        space_id: spaceId,
        rel_path: relPath,
        archive_parent: '',
        file_ext: fileExt,
        mtime_ms: mtimeMs,
        file_size: size,
        content_hash: '',
        ocr_pages_used: 0,
        status: 'error',
        error_msg: msg,
        updated_at: nowMs,
      })
    } catch {
      /* ignore */
    }
    recordPoisonFileFailure(db, { spaceId, relPath, errorMsg: msg, nowMs, createdBy: 'system' })
  }

  const upsertMetaDoc = (
    relPath: string,
    indexedFileId: number,
    markdown: string,
    contentHash: string,
    mtimeDate: string,
    category: string,
  ): void => {
    if (mode !== 'kb_only' && mode !== 'both') {
      deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, relPath)
      return
    }
    const docTitle = titleOf(relPath)
    const existingDoc = docByFileStmt.get(indexedFileId, spaceId, relPath) as { id: number } | undefined
    const chunks = chunkMarkdown({ title: docTitle, contentMd: markdown, relPath, mtimeDate, category })
    const docInput = {
      space_id: spaceId,
      indexed_file_id: indexedFileId > 0 ? indexedFileId : null,
      department_id: (space as any).department_id ?? null,
      doc_source: 'nas' as const,
      title: docTitle,
      category,
      source_path: relPath,
      file_mtime_date: mtimeDate,
      content_md: markdown,
      content_hash: contentHash,
      created_by: 'system',
      enabled: 1,
      chunks,
    }
    if (existingDoc) updateDocumentWithChunks(db, Number(existingDoc.id), docInput, nowMs)
    else insertDocumentWithChunks(db, docInput, nowMs)
  }

  const diff = createScanSeenSession(db)
  diff.prepare()
  try {
    const minAge = scanMinAgeMs()
    const maxPdfMb = scanMaxPdfMb()
    const maxDocMb = scanMaxDocMb()
    const maxImgMb = scanMaxImgMb()
    const excludeGlobs = toWorkerExcludeGlobs(rules)
    const workerArgs = [
      'scan',
      rootReal,
      '--min-age-ms',
      String(minAge),
      '--threads',
      '2',
      '--max-pdf-mb',
      String(maxPdfMb),
      '--max-doc-mb',
      String(maxDocMb),
      '--max-img-mb',
      String(maxImgMb),
    ]
    for (const g of excludeGlobs) {
      workerArgs.push('--exclude-glob', g)
    }
    const scanRes = await runWorkerJsonl<WorkerScanEvent>(
      workerArgs,
      { pool: 'scan', timeoutMs: 600_000 },
      (batch) => {
        const rows: ScanSeenRow[] = []
        for (const ev of batch) {
          if (ev.t === 'file') {
            if (isIgnored(ev.rel, false, rules)) {
              result.skipped++
              continue
            }
            rows.push({
              rel_path: ev.rel,
              file_size: Number(ev.size) || 0,
              mtime_ms: Number(ev.mtime_ms) || 0,
              ext: String(ev.ext ?? ''),
              tier: String(ev.tier ?? 'meta_only'),
            })
          } else if (ev.t === 'deferred') {
            result.skipped++
            // 写入 deferred 标记，防止 deleteRemoved 误删 SMB 拷贝中的已有索引
            rows.push({
              rel_path: ev.rel,
              file_size: Number(ev.size) || 0,
              mtime_ms: Number(ev.mtime_ms) || 0,
              ext: '',
              tier: 'deferred',
            })
          } else if (ev.t === 'warn') {
            pushProgressError(`${ev.rel || rootReal}: ${ev.msg}`)
          } else if (ev.t === 'summary') {
            result.skipped += Number(ev.ignored) || 0
          }
        }
        diff.insertBatch(rows)
      },
      500,
    )
    void scanRes

    // 分批清理已消失文件（跳过 deferred_writing 与 _scan_seen 中的 deferred 半写文件）
    for (;;) {
      const vanished = db
        .prepare(
          `SELECT id, rel_path FROM indexed_files
           WHERE space_id = ? AND status != 'deferred_writing'
             AND NOT EXISTS (SELECT 1 FROM _scan_seen s WHERE s.rel_path = indexed_files.rel_path)
           LIMIT 200`,
        )
        .all(spaceId) as Array<{ id: number; rel_path: string }>
      if (vanished.length === 0) break
      for (const row of vanished) {
        deleteKbDocsForFile(db, Number(row.id), spaceId, row.rel_path)
        db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(Number(row.id))
        if (findPoisonRow(row.rel_path)) {
          clearPoisonFileRecord(db, spaceId, row.rel_path, nowMs)
          poisonBatch.records.delete(row.rel_path)
        }
      }
    }

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM _scan_seen s
         LEFT JOIN indexed_files f ON f.space_id = ? AND f.rel_path = s.rel_path
         WHERE s.tier != 'deferred'
           AND (f.id IS NULL OR f.file_size != s.file_size OR f.mtime_ms != s.mtime_ms OR f.parse_status = 'pending')`,
      )
      .get(spaceId) as { cnt?: number } | undefined
    const totalChanged = Number(totalRow?.cnt ?? 0)
    if (currentProgressOwner === myOwner) {
      progressState.total = totalChanged
    }

    let ledgerIngestCount = 0
    let finishedCount = 0
    let afterRelPath = ''
    let inFlight: Array<Promise<void>> = []

    const flushInFlight = async (): Promise<void> => {
      if (inFlight.length === 0) return
      const pending = inFlight
      inFlight = []
      await Promise.all(pending)
    }

    for (;;) {
      const batch = diff.listChangedBatch(spaceId, 200, afterRelPath, { includePending: true })
      if (batch.length === 0) break
      afterRelPath = batch[batch.length - 1].rel_path

      for (const row of batch) {
        if (row.tier === 'deferred') continue
        result.processed++
        finishedCount++
        if (currentProgressOwner === myOwner) {
          progressState.processed = Math.min(finishedCount, Math.max(totalChanged, finishedCount))
        }

        const existing = existingStmt.get(spaceId, row.rel_path) as
          | {
              id: number
              mtime_ms: number
              file_size: number
              index_level_override?: string | null
              effective_index_level?: string
              parse_status?: string
              out_of_scope_since?: number
              out_of_scope_prev_level?: string
            }
          | undefined
        const poisonRow = findPoisonRow(row.rel_path)
        const fileChanged =
          !existing ||
          Number(existing.mtime_ms) !== row.mtime_ms ||
          Number(existing.file_size) !== row.file_size
        const needsPolicyReeval = existing?.parse_status === 'pending'

        if (poisonRow) {
          if (!existing || (!fileChanged && !needsPolicyReeval)) {
            if (shouldSkipPoisonFile(poisonRow, nowMs)) {
              result.skipped++
              continue
            }
          } else {
            clearPoisonFileRecord(db, spaceId, row.rel_path, nowMs)
            poisonBatch.records.delete(row.rel_path)
          }
        }

        const policy = resolveIndexPolicy(
          {
            relPath: row.rel_path,
            fileExt: row.ext,
            fileSize: row.file_size,
            indexLevelOverride: existing?.index_level_override ?? null,
            tagCodes: resolveTagCodesFromMap(tagMap, row.rel_path, row.ext),
          },
          policySpace,
          compiledSpaceRules,
          ragIgnoreRules,
        )
        if (policy.level === 'ignore') {
          deleteIndexedFileAndDocs(db, spaceId, row.rel_path)
          result.skipped++
          continue
        }

        let physicalPath: string
        try {
          physicalPath = resolveRealInsideRoot(rootReal, row.rel_path)
        } catch (err) {
          recordWorkerError(row.rel_path, row.ext, row.mtime_ms, row.file_size, err)
          continue
        }

        const mtimeDate = formatLocalDate(row.mtime_ms)
        const docTitle = titleOf(row.rel_path)

        // Tier 1：压缩包仅列中心目录元数据（绝不解压内容）
        if (row.tier === 'archive') {
          if (policy.level === 'meta_only' || skipArchives || row.file_size > archiveLimitBytes) {
            const reason =
              policy.level === 'meta_only'
                ? metaOnlyReason(policy, row.ext)
                : skipArchives
                  ? '已配置跳过压缩包扫描，仅保留文件名登记'
                  : `压缩包超过 ${formatByteSize(archiveLimitBytes)} 扫描上限，仅登记目录信息`
            const skipId = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: row.rel_path,
              archive_parent: '',
              file_ext: row.ext,
              mtime_ms: row.mtime_ms,
              file_size: row.file_size,
              content_hash: '',
              ocr_pages_used: 0,
              status: 'skipped',
              effective_index_level: 'meta_only',
              parse_status: 'meta_only',
              error_msg: reason,
              updated_at: nowMs,
            })
            markFileOutOfScope(db, {
              indexedFileId: skipId > 0 ? skipId : null,
              spaceId,
              relPath: row.rel_path,
              prevLevel: existing?.effective_index_level,
              nowMs,
            })
            result.skipped++
            continue
          }
          try {
            const listing = await listArchiveEntries(physicalPath, { maxEntries: MAX_ARCHIVE_LIST_ENTRIES })
            if (listing.encrypted && listing.entries.length === 0) {
              const id = upsertIndexedFile(db, {
                space_id: spaceId,
                rel_path: row.rel_path,
                archive_parent: '',
                file_ext: row.ext,
                mtime_ms: row.mtime_ms,
                file_size: row.file_size,
                content_hash: '',
                ocr_pages_used: 0,
                status: 'encrypted_skipped',
                effective_index_level: 'meta_only',
                parse_status: 'meta_only',
                error_msg: '压缩包已加密，无法读取目录',
                updated_at: nowMs,
              })
              deleteKbDocsForFile(db, id > 0 ? id : null, spaceId, row.rel_path)
              result.encrypted++
              continue
            }
            if (listing.error && listing.entries.length === 0) {
              recordWorkerError(row.rel_path, row.ext, row.mtime_ms, row.file_size, listing.error)
              continue
            }
            const md = buildArchiveListingMarkdown({
              title: docTitle,
              relPath: row.rel_path,
              format: listing.format,
              size: row.file_size,
              mtimeDate,
              entries: listing.entries.filter((e) => !e.isDirectory),
              truncated: listing.entries.length >= MAX_ARCHIVE_LIST_ENTRIES,
            })
            const hash = createHash('sha256').update(md, 'utf8').digest('hex')
            const id = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: row.rel_path,
              archive_parent: '',
              file_ext: row.ext,
              mtime_ms: row.mtime_ms,
              file_size: row.file_size,
              content_hash: hash,
              ocr_pages_used: 0,
              status: 'indexed',
              effective_index_level: 'text_only',
              parse_status: 'indexed_l2',
              error_msg: '',
              updated_at: nowMs,
            })
            upsertMetaDoc(row.rel_path, id, md, hash, mtimeDate, '压缩包目录')
            if (poisonRow) {
              clearPoisonFileRecord(db, spaceId, row.rel_path, nowMs)
              poisonBatch.records.delete(row.rel_path)
            }
            result.indexed++
          } catch (err) {
            recordWorkerError(row.rel_path, row.ext, row.mtime_ms, row.file_size, err)
          }
          continue
        }

        // Tier 1：CAD 图纸与超阈值/非文本二进制文件仅登记元数据
        if (row.tier === 'meta_only') {
          if (isCadMetadataExt(row.ext) && policy.level !== 'meta_only') {
            const md = buildCadMetadataMarkdown({
              title: docTitle,
              relPath: row.rel_path,
              fileExt: row.ext,
              size: row.file_size,
              mtimeDate,
            })
            const hash = createHash('sha256').update(md, 'utf8').digest('hex')
            const id = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: row.rel_path,
              archive_parent: '',
              file_ext: row.ext,
              mtime_ms: row.mtime_ms,
              file_size: row.file_size,
              content_hash: hash,
              ocr_pages_used: 0,
              status: 'indexed',
              effective_index_level: 'text_only',
              parse_status: 'indexed_l2',
              error_msg: '',
              updated_at: nowMs,
            })
            upsertMetaDoc(row.rel_path, id, md, hash, mtimeDate, '工程图纸')
            result.indexed++
          } else {
            const skipId = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: row.rel_path,
              archive_parent: '',
              file_ext: row.ext,
              mtime_ms: row.mtime_ms,
              file_size: row.file_size,
              content_hash: '',
              ocr_pages_used: 0,
              status: 'skipped',
              effective_index_level: 'meta_only',
              parse_status: 'meta_only',
              error_msg:
                isCadMetadataExt(row.ext) || isUnsupportedMetaOnlyExt(row.ext)
                  ? metaOnlyReason(policy, row.ext)
                  : '仅登记元数据（格式或文件大小超出自动正文解析上限），可按需预览或下载',
              updated_at: nowMs,
            })
            markFileOutOfScope(db, {
              indexedFileId: skipId > 0 ? skipId : null,
              spaceId,
              relPath: row.rel_path,
              prevLevel: existing?.effective_index_level,
              nowMs,
            })
            result.skipped++
          }
          continue
        }

        // 0 字节空文件：跳过调用外部解析器并给出明确中文原因（保留 error 状态以便人工核查原件）
        if (row.file_size === 0 && policy.level !== 'meta_only') {
          const emptyMsg = '文件为空（0 字节），可能是损坏或未传输完成的空文件，请核查 NAS 原件；暂不补件可设为 L1 消除提示'
          upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: row.rel_path,
            archive_parent: '',
            file_ext: row.ext,
            mtime_ms: row.mtime_ms,
            file_size: 0,
            content_hash: '',
            ocr_pages_used: 0,
            status: 'error',
            effective_index_level: 'meta_only',
            parse_status: 'failed',
            error_msg: emptyMsg,
            updated_at: nowMs,
          })
          result.errors++
          pushProgressError(`${row.rel_path}: ${emptyMsg}`)
          continue
        }

        // L1 meta_only（含默认降级的图片渲染图/现场照与命中 .ragignore 的文档）：软停用旧索引等待宽限期自动清理
        if (policy.level === 'meta_only') {
          const skipId = upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: row.rel_path,
            archive_parent: '',
            file_ext: row.ext,
            mtime_ms: row.mtime_ms,
            file_size: row.file_size,
            content_hash: '',
            ocr_pages_used: 0,
            status: 'skipped',
            effective_index_level: 'meta_only',
            parse_status: 'meta_only',
            error_msg: metaOnlyReason(policy, row.ext),
            updated_at: nowMs,
          })
          markFileOutOfScope(db, {
            indexedFileId: skipId > 0 ? skipId : null,
            spaceId,
            relPath: row.rel_path,
            prevLevel: existing?.effective_index_level,
            nowMs,
          })
          result.skipped++
          continue
        }

        // 宽限期内重新纳入 RAG 且原文件未变更：直接恢复 enabled=1（0 重解析/重向量成本）
        if (
          existing &&
          !fileChanged &&
          Number(existing.out_of_scope_since ?? 0) > 0 &&
          (policy.level === 'text_only' || existing.out_of_scope_prev_level === 'full_rag')
        ) {
          const restored = restoreFileInScope(db, {
            indexedFileId: Number(existing.id),
            spaceId,
            relPath: row.rel_path,
          })
          if (restored > 0) {
            db.prepare(
              `UPDATE indexed_files SET status = 'indexed', effective_index_level = ?, parse_status = ?, error_msg = '', updated_at = ? WHERE id = ?`,
            ).run(
              policy.level,
              policy.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2',
              nowMs,
              Number(existing.id),
            )
            result.indexed++
            continue
          }
        }

        // Tier 2 / Tier 3：有界并发流式解析，按策略开关 OCR / Embedding / 台账提取
        const parseOpts: ParseOptions = {
          ...(opts.parserOptions ?? {}),
          db,
          relPath: row.rel_path,
          mtimeDate,
          title: docTitle,
          fileExt: row.ext,
          departmentName: spaceDepartmentName,
          spaceName: space.name,
          contextNote: policy.contextNote,
          allowCloudOcr: policy.allowOcr,
          allowEmbed: policy.allowEmbed,
          embed: policy.allowEmbed ? opts.parserOptions?.embed : undefined,
          embedModel: policy.allowEmbed ? opts.parserOptions?.embedModel : '',
          autoRaiseOcrLimit: opts.parserOptions?.autoRaiseOcrLimit ?? false,
          nowMs,
        }
        const task = parseSlots.run(async () => {
          try {
            const parsed = await parseFileToMarkdown(physicalPath, parseOpts)
            const { status, parseStatus, errorMsg } = resolveScannedFileOutcome(parsed, policy.level)
            const indexedFileId = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: row.rel_path,
              archive_parent: '',
              file_ext: row.ext,
              mtime_ms: row.mtime_ms,
              file_size: row.file_size,
              content_hash: parsed.contentHash,
              ocr_pages_used: parsed.ocrPagesUsed,
              status,
              effective_index_level: policy.level,
              parse_status: parseStatus,
              error_msg: errorMsg,
              updated_at: nowMs,
            })
            if (status === 'error') {
              result.errors++
              if (parsed.errorMsg) pushProgressError(`${row.rel_path}: ${parsed.errorMsg}`)
              recordPoisonFileFailure(db, {
                spaceId,
                relPath: row.rel_path,
                errorMsg: parsed.errorMsg || '文件解析失败',
                nowMs,
                createdBy: 'system',
              })
              deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, row.rel_path)
              return
            }
            if (poisonRow) {
              clearPoisonFileRecord(db, spaceId, row.rel_path, nowMs)
              poisonBatch.records.delete(row.rel_path)
            }
            if (status === 'ocr_capped') result.capped++
            if (mode === 'kb_only' || mode === 'both') {
              const existingDoc = docByFileStmt.get(indexedFileId, spaceId, row.rel_path) as
                | { id: number }
                | undefined
              const hydratedChunks =
                policy.level === 'full_rag' && parsed.chunks.some((c) => !c.embedding)
                  ? hydrateChunkEmbeddingsFromDb(
                      db,
                      parsed.contentHash,
                      parsed.chunks,
                      existingDoc ? Number(existingDoc.id) : null,
                    ).chunks
                  : parsed.chunks
              const docInput = {
                space_id: spaceId,
                indexed_file_id: indexedFileId > 0 ? indexedFileId : null,
                department_id: (space as any).department_id ?? null,
                doc_source: 'nas' as const,
                title: docTitle,
                category: '通用',
                source_path: row.rel_path,
                file_mtime_date: mtimeDate,
                content_md: parsed.markdown,
                content_hash: parsed.contentHash,
                created_by: 'system',
                enabled: 1,
                toc_json: parsed.tocJson ?? '',
                chunks: mapChunksForDb(hydratedChunks),
              }
              if (existingDoc) updateDocumentWithChunks(db, Number(existingDoc.id), docInput)
              else insertDocumentWithChunks(db, docInput)
              restoreFileInScope(db, {
                indexedFileId: indexedFileId > 0 ? indexedFileId : null,
                spaceId,
                relPath: row.rel_path,
              })
            } else {
              deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, row.rel_path)
            }

            let skippedByLedger = false
            const ledgerQuotaReached =
              limits.maxLedgerIngestPerScan > 0 &&
              ledgerIngestCount >= limits.maxLedgerIngestPerScan
            if (
              policy.allowLedgerExtract &&
              String(space.source_type ?? 'local') !== 'output_workspace' &&
              typeof opts.onLedgerCandidate === 'function' &&
              !ledgerQuotaReached
            ) {
              const cbResult = await opts.onLedgerCandidate({
                spaceId,
                spaceName: space.name,
                relPath: row.rel_path,
                virtualPath: row.rel_path,
                sourceRef: normalizeNasSourceRef(spaceId, row.rel_path),
                markdown: parsed.markdown,
                contentHash: parsed.contentHash,
                fileHash: parsed.contentHash,
                mtimeMs: row.mtime_ms,
                fileExt: row.ext,
                ingestMode: mode,
              })
              if (cbResult && cbResult.skipped) skippedByLedger = true
              else ledgerIngestCount++
            }
            if (skippedByLedger) result.skipped++
            else result.indexed++
          } catch (err) {
            recordWorkerError(row.rel_path, row.ext, row.mtime_ms, row.file_size, err)
          }
        })
        inFlight.push(task)
        if (inFlight.length >= limits.ocrConcurrency) {
          await flushInFlight()
          if (finishedCount % 20 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
        }
      }
      await flushInFlight()
    }
  } finally {
    diff.dispose()
  }
}

// ==================== 单空间扫描 ====================

function normalizeNasSourceRef(spaceId: number, relPath: string): string {
  const raw = String(relPath ?? '').trim()
  if (!raw) return ''
  if (/^(nas:|blob:|output:)/.test(raw)) return raw
  return `nas:${spaceId}:${raw}`
}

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
    const run = globalSpaceScanMutex
      .run(() => runScanSpace(db, spaceId, opts))
      .finally(() => {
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

    // 全量扫描优先走 Rust tv-worker 流式 JSONL + SQLite _scan_seen 零内存 Diff
    if (!onlyRelRaw && hasWorkerBinary()) {
      await scanSpaceWithWorker(db, space, rootReal, opts, nowMs, result, myOwner)
      markLastScanAt()
      try {
        autoTagFiles(db, { spaceId, now: nowMs })
      } catch (err: any) {
        console.warn(`[auto-tag] 空间 #${spaceId} 自动打标失败：${String(err?.message ?? err)}`)
      }
      if (result.indexed > 0) {
        await autoSyncSectorReportsAfterScan(db, { spaceId })
      }
      return result
    }

    const rules = loadIgnoreRules(rootReal)
    const ragIgnoreRules = loadRagIgnoreRules(rootReal)
    const compiledSpaceRules = compileSpaceRules(loadSpaceIndexRules(db, spaceId))
    const tagMap = loadDetailedTagMapForSpace(db, spaceId)
    const items: ScanItem[] = []
    const counters: CollectCounters = { ignored: 0 }
    let scopedItems: ScanItem[]

    // onlyRelPath 普通单文件短路：直接 stat 目标文件，跳过整树遍历
    if (onlyRelRaw && !onlyRelRaw.includes('::') && !isArchivePath(onlyRelRaw)) {
      try {
        const abs = resolveRealInsideRoot(rootReal, onlyRelRaw)
        const st = statSync(abs)
        if (st.isFile()) {
          scopedItems = [
            {
              relPath: onlyRelRaw,
              archiveParent: '',
              fileExt: extOf(onlyRelRaw),
              mtimeMs: Math.floor(st.mtimeMs),
              size: st.size,
              isArchiveInner: false,
              physicalPath: abs,
            },
          ]
        } else {
          scopedItems = []
        }
      } catch {
        scopedItems = []
      }
    } else {
      await collectItems(rootReal, rootReal, '', rules, items, counters)
      result.skipped += counters.ignored
      scopedItems = onlyRelRaw
        ? items.filter((it) => it.relPath.replace(/\\/g, '/') === onlyRelRaw)
        : items
    }

    if (currentProgressOwner === myOwner) {
      progressState.total = scopedItems.length
    }

    const existingRows = !onlyRelRaw
      ? (db
          .prepare(
            `SELECT id, rel_path, mtime_ms, file_size, index_level_override, effective_index_level, parse_status,
                    out_of_scope_since, out_of_scope_prev_level
             FROM indexed_files WHERE space_id = ?`,
          )
          .all(spaceId) as Array<{
          id: number
          rel_path: string
          mtime_ms: number
          file_size: number
          index_level_override?: string | null
          effective_index_level?: string
          parse_status?: string
          out_of_scope_since?: number
          out_of_scope_prev_level?: string
        }>)
      : []
    const existingByPath = new Map<
      string,
      {
        id: number
        rel_path: string
        mtime_ms: number
        file_size: number
        index_level_override?: string | null
        effective_index_level?: string
        parse_status?: string
        out_of_scope_since?: number
        out_of_scope_prev_level?: string
      }
    >()
    for (const row of existingRows) existingByPath.set(row.rel_path, row)
    if (onlyRelRaw && scopedItems.length > 0) {
      const single = db
        .prepare(
          `SELECT id, rel_path, mtime_ms, file_size, index_level_override, effective_index_level, parse_status,
                  out_of_scope_since, out_of_scope_prev_level
           FROM indexed_files WHERE space_id = ? AND rel_path = ?`,
        )
        .get(spaceId, scopedItems[0].relPath) as
        | {
            id: number
            rel_path: string
            mtime_ms: number
            file_size: number
            index_level_override?: string | null
            effective_index_level?: string
            parse_status?: string
            out_of_scope_since?: number
            out_of_scope_prev_level?: string
          }
        | undefined
      if (single) existingByPath.set(single.rel_path, single)
    }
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
    const policySpace = toPolicySpaceInput(space, baseAllowCloudOcr, db)
    const spaceDepartmentName = resolveSpaceDepartmentName(db, space)
    const limits = readScanLimits(db, opts)
    const parseSlots = createSemaphore(limits.ocrConcurrency)
    // 压缩包内条目强制单并发解压，避免多份大 Buffer 同时驻留导致 RSS 飙升
    const archiveExtractSlots = createSemaphore(1)
    const regularFileLimit = maxScanFileBytes()

    // 有界在途解析池：边遍历边派发，彻底避免大目录树下 jobs[] 持有全量闭包与 ParseResult
    const activeTasks = new Set<Promise<void>>()
    let ledgerIngestCount = 0
    let finishedJobs = 0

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

    for (let itemIdx = 0; itemIdx < scopedItems.length; itemIdx++) {
      const item = scopedItems[itemIdx]
      // 提前释放数组槽位，便于 GC 及时回收已分派项的元数据引用
      scopedItems[itemIdx] = undefined as unknown as ScanItem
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
      const needsPolicyReeval = existing?.parse_status === 'pending'

      if (!onlyRelRaw && poisonRow) {
        if (!existing || (!fileChanged && !needsPolicyReeval)) {
          if (shouldSkipPoisonFile(poisonRow, nowMs)) {
            result.skipped++
            continue
          }
          // 退避期已过，放行重试
        } else {
          // 文件已在磁盘更新（mtime/size 变更）或策略待重评，重置毒丸熔断并允许重新解析
          clearPoisonFileRecord(db, spaceId, item.relPath, nowMs)
          poisonBatch?.records.delete(item.relPath)
        }
      } else if (!onlyRelRaw && existing && !item.forcedStatus && !fileChanged && !needsPolicyReeval) {
        // 未变更：0 读取跳过
        result.skipped++
        continue
      }

      const policy = resolveIndexPolicy(
        {
          relPath: item.relPath,
          fileExt: item.fileExt,
          fileSize: item.size,
          indexLevelOverride: existing?.index_level_override ?? null,
          tagCodes: resolveTagCodesFromMap(tagMap, item.relPath, item.fileExt),
        },
        policySpace,
        compiledSpaceRules,
        ragIgnoreRules,
      )
      if (policy.level === 'ignore') {
        deleteIndexedFileAndDocs(db, spaceId, item.relPath)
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

        // 压缩包目录索引（L1 meta_only 空间仅登记元数据；L2/L3 空间写入目录清单进 FTS，不调向量接口）
        if (item.archiveListingMd) {
          if (policy.level === 'meta_only') {
            const skipId = upsertIndexedFile(db, {
              space_id: spaceId,
              rel_path: item.relPath,
              archive_parent: '',
              file_ext: item.fileExt,
              mtime_ms: item.mtimeMs,
              file_size: item.size,
              content_hash: '',
              ocr_pages_used: 0,
              status: 'skipped',
              effective_index_level: 'meta_only',
              parse_status: 'meta_only',
              error_msg: metaOnlyReason(policy, item.fileExt),
              updated_at: nowMs,
            })
            markFileOutOfScope(db, {
              indexedFileId: skipId > 0 ? skipId : null,
              spaceId,
              relPath: item.relPath,
              prevLevel: existing?.effective_index_level,
              nowMs,
            })
            result.skipped++
            continue
          }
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
            effective_index_level: 'text_only',
            parse_status: 'indexed_l2',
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

        // CAD 图纸（.dwg/.dxf）：L1 空间仅写 indexed_files；L2/L3 空间写入元数据目录条目（绝不读二进制或 OCR）
        if (isCadMetadataExt(item.fileExt)) {
          if (policy.level === 'meta_only') {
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
              effective_index_level: 'meta_only',
              parse_status: 'meta_only',
              error_msg: metaOnlyReason(policy, item.fileExt),
              updated_at: nowMs,
            })
            markFileOutOfScope(db, {
              indexedFileId: skipId > 0 ? skipId : null,
              spaceId,
              relPath: item.relPath,
              prevLevel: existing?.effective_index_level,
              nowMs,
            })
            result.skipped++
            continue
          }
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
            effective_index_level: 'text_only',
            parse_status: 'indexed_l2',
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

        // 0 字节空文件：跳过调用外部解析器并给出明确中文原因（保留 error 状态以便人工核查原件）
        if (!item.isArchiveInner && item.size === 0 && policy.level !== 'meta_only') {
          const emptyMsg = '文件为空（0 字节），可能是损坏或未传输完成的空文件，请核查 NAS 原件；暂不补件可设为 L1 消除提示'
          upsertIndexedFile(db, {
            space_id: spaceId,
            rel_path: item.relPath,
            archive_parent: item.archiveParent,
            file_ext: item.fileExt,
            mtime_ms: item.mtimeMs,
            file_size: 0,
            content_hash: '',
            ocr_pages_used: 0,
            status: 'error',
            effective_index_level: 'meta_only',
            parse_status: 'failed',
            error_msg: emptyMsg,
            updated_at: nowMs,
          })
          result.errors++
          pushProgressError(`${item.relPath}: ${emptyMsg}`)
          continue
        }

        // L1 meta_only（含不支持的格式、默认降级的图片与命中 .ragignore 的文档）：软停用旧索引等待宽限期自动清理
        if (policy.level === 'meta_only' || isUnsupportedMetaOnlyExt(item.fileExt)) {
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
            effective_index_level: 'meta_only',
            parse_status: 'meta_only',
            error_msg: metaOnlyReason(policy, item.fileExt),
            updated_at: nowMs,
          })
          markFileOutOfScope(db, {
            indexedFileId: skipId > 0 ? skipId : null,
            spaceId,
            relPath: item.relPath,
            prevLevel: existing?.effective_index_level,
            nowMs,
          })
          result.skipped++
          continue
        }

        // 宽限期内重新纳入 RAG 且原文件未变更：直接恢复 enabled=1（0 重解析/重向量成本）
        if (
          existing &&
          !fileChanged &&
          Number(existing.out_of_scope_since ?? 0) > 0 &&
          (policy.level === 'text_only' || existing.out_of_scope_prev_level === 'full_rag')
        ) {
          const restored = restoreFileInScope(db, {
            indexedFileId: Number(existing.id),
            spaceId,
            relPath: item.relPath,
          })
          if (restored > 0) {
            db.prepare(
              `UPDATE indexed_files SET status = 'indexed', effective_index_level = ?, parse_status = ?, error_msg = '', updated_at = ? WHERE id = ?`,
            ).run(
              policy.level,
              policy.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2',
              nowMs,
              Number(existing.id),
            )
            result.indexed++
            continue
          }
        }

        const parseOpts: ParseOptions = {
          ...(opts.parserOptions ?? {}),
          db,
          relPath: item.relPath,
          mtimeDate: formatLocalDate(item.mtimeMs),
          title: titleOf(item.relPath),
          fileExt: item.fileExt,
          departmentName: spaceDepartmentName,
          spaceName: space.name,
          contextNote: policy.contextNote,
          allowCloudOcr: policy.allowOcr,
          allowEmbed: policy.allowEmbed,
          embed: policy.allowEmbed ? opts.parserOptions?.embed : undefined,
          embedModel: policy.allowEmbed ? opts.parserOptions?.embedModel : '',
          autoRaiseOcrLimit: opts.parserOptions?.autoRaiseOcrLimit ?? false,
          nowMs,
        }

        let ledgerReserved = false
        let task!: Promise<void>
        task = (async (): Promise<void> => {
          const parseResult = await parseSlots.run(async (): Promise<ParseResult> => {
            try {
              if (item.isArchiveInner && typeof item.extract === 'function') {
                const extractFn = item.extract
                item.extract = undefined
                return await archiveExtractSlots.run(async () => {
                  const buffer = await extractFn()
                  return await parseBufferToMarkdown(buffer, parseOpts)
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
          })

          try {
            const { status, parseStatus, errorMsg } = resolveScannedFileOutcome(parseResult, policy.level)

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
              effective_index_level: policy.level,
              parse_status: parseStatus,
              error_msg: errorMsg,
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

            const existingDocForReuse =
              mode === 'kb_only' || mode === 'both'
                ? (db
                    .prepare(
                      `SELECT id FROM kb_documents
                       WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
                       ORDER BY id ASC LIMIT 1`,
                    )
                    .get(indexedFileId, spaceId, item.relPath) as { id: number } | undefined)
                : undefined
            const chunksForReuse =
              policy.level === 'full_rag' && parseResult.chunks.some((c) => !c.embedding)
                ? hydrateChunkEmbeddingsFromDb(
                    db,
                    parseResult.contentHash,
                    parseResult.chunks,
                    existingDocForReuse ? Number(existingDocForReuse.id) : null,
                  ).chunks
                : parseResult.chunks
            const chunksForDb = mapChunksForDb(chunksForReuse)

            // 知识库写入：kb_only / both
            if (mode === 'kb_only' || mode === 'both') {
              const existingDoc = existingDocForReuse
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
                toc_json: parseResult.tocJson ?? '',
                chunks: chunksForDb,
              }
              if (existingDoc) {
                updateDocumentWithChunks(db, Number(existingDoc.id), docInput)
              } else {
                insertDocumentWithChunks(db, docInput)
              }
              restoreFileInScope(db, {
                indexedFileId: indexedFileId > 0 ? indexedFileId : null,
                spaceId,
                relPath: item.relPath,
              })
            } else {
              // ledger_inbox 模式不写知识库；若此前是 kb 模式留下的文档则清理
              deleteKbDocsForFile(db, indexedFileId > 0 ? indexedFileId : null, spaceId, item.relPath)
            }

            // 台账收件箱回调：ledger_inbox / both（部门成果库不回灌台账，避免自生成草稿循环）
            // 单次同步入账识别数上限：0 表示不限制，达到上限后仅停回调，知识库索引照常完成
            let skippedByLedger = false
            const canReserveLedger =
              policy.allowLedgerExtract &&
              String(space.source_type ?? 'local') !== 'output_workspace' &&
              typeof opts.onLedgerCandidate === 'function' &&
              (limits.maxLedgerIngestPerScan === 0 || ledgerIngestCount < limits.maxLedgerIngestPerScan)
            if (canReserveLedger) {
              // 同步预占名额，避免并发 task 同时越过 maxLedgerIngestPerScan
              ledgerReserved = true
              ledgerIngestCount++
              try {
                const cbResult = await opts.onLedgerCandidate!({
                  spaceId: Number(space.id),
                  spaceName: space.name,
                  relPath: item.relPath,
                  virtualPath: item.relPath,
                  sourceRef: normalizeNasSourceRef(Number(space.id), item.relPath),
                  markdown: parseResult.markdown,
                  contentHash: parseResult.contentHash,
                  fileHash: parseResult.contentHash,
                  mtimeMs: item.mtimeMs,
                  fileExt: item.fileExt,
                  ingestMode: mode,
                })
                if (cbResult && cbResult.skipped) {
                  skippedByLedger = true
                  ledgerIngestCount--
                }
                ledgerReserved = false
              } catch (cbErr) {
                ledgerIngestCount--
                ledgerReserved = false
                throw cbErr
              }
            }

            if (skippedByLedger) result.skipped++
            else result.indexed++
          } catch (err: any) {
            if (ledgerReserved) {
              ledgerIngestCount--
              ledgerReserved = false
            }
            recordItemError(item, err)
          } finally {
            finishedJobs++
            activeTasks.delete(task)
          }
        })()
        activeTasks.add(task)
        if (activeTasks.size >= limits.ocrConcurrency) {
          await Promise.race(activeTasks)
          if (finishedJobs % 20 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve))
          }
        }
      } catch (err: any) {
        recordItemError(item, err)
      }
    }

    if (activeTasks.size > 0) {
      await Promise.all(activeTasks)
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
    if (!onlyRelRaw || result.indexed > 0) {
      try {
        autoTagFiles(db, { spaceId, now: nowMs })
      } catch (err: any) {
        console.warn(`[auto-tag] 空间 #${spaceId} 自动打标失败：${String(err?.message ?? err)}`)
      }
    }
    if (result.indexed > 0) {
      await autoSyncSectorReportsAfterScan(db, { spaceId })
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
