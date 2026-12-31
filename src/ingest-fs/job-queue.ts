import { createHash } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { classifyPdf } from '@firecrawl/pdf-inspector'
import { createLlmClient, loadLlmConfig } from '../ai/llm-client.js'
import { createNasLedgerCallback } from '../ai/ingest.js'
import { chunkMarkdown } from '../kb/chunker.js'
import { bumpKbVectorEpoch, deleteDocument, insertDocumentWithChunks } from '../kb/db.js'
import {
  updateChunkVecLatestByDoc,
  updateChunkVecLatestForGroup,
  upsertChunkVec,
} from '../kb/vec-index.js'
import { float32ToBlob, toFloat32Normalized } from '../kb/vector.js'
import { getManualPublicSpace } from '../ledger/db.js'
import { autoTagFiles } from '../ledger/file-tagger.js'
import { autoSyncSectorReportsAfterScan } from '../ledger/sector-reports.js'
import type { IngestJobRow, IngestJobStatus, IngestJobType, MountSpaceRow } from '../ledger/types.js'
import { resolveBlobPath, sha256Buffer } from '../perf/stream-blob.js'
import { cachedStatement } from '../perf/sqlite-stmt.js'
import { runExternalCli } from '../perf/worker-bridge.js'
import { parseFileToMarkdown, type ParseOptions } from './parser.js'
import { loadSpaceIndexRules, resolveIndexPolicy, toPolicySpaceInput } from './index-policy.js'
import {
  buildCadMetadataMarkdown,
  isCadMetadataExt,
  scanSpace,
} from './scanner.js'

// ==================== 对外类型 ====================

export interface EnqueueIngestJobInput {
  job_type?: IngestJobType | string
  jobType?: IngestJobType | string
  space_id?: number | null
  spaceId?: number | null
  department_id?: number | null
  departmentId?: number | null
  blob_hash?: string
  blobHash?: string
  rel_path?: string
  relPath?: string
  original_name?: string
  originalName?: string
  ingest_mode?: string
  ingestMode?: string
  version_group_id?: string
  versionGroupId?: string
  version_label?: string
  versionLabel?: string
  priority?: number
  est_ocr_pages?: number
  estOcrPages?: number
  created_by?: string
  createdBy?: string
  nowMs?: number
}

export interface ListIngestJobsOptions {
  status?: string
  limit?: number
  spaceId?: number
  space_id?: number
}

export interface IngestJobStats {
  queued: number
  running: number
  done: number
  ocr_held: number
  failed: number
  cancelled: number
  skipped_poison: number
  total: number
}

export interface ProcessNextIngestJobOptions {
  dataDir: string
  secretKey?: Buffer | null
  llm?: any
  fetchImpl?: typeof fetch
  parserOptions?: Partial<ParseOptions>
  ocrHoldThreshold?: number
  /** 超页时自动给出提示并临时放宽页数上限（后台默认开启，显式传入 ocrHoldThreshold 时保持原暂挂行为） */
  autoRaiseOcrLimit?: boolean
  autoRaiseOcrCeiling?: number
}

export interface StartIngestJobLoopOptions extends ProcessNextIngestJobOptions {
  intervalMs?: number
}

// ==================== 常量与工具 ====================

const JOB_TYPES: IngestJobType[] = ['blob_import', 'space_scan', 'file_reindex']
const JOB_STATUSES: IngestJobStatus[] = [
  'queued',
  'running',
  'done',
  'ocr_held',
  'failed',
  'cancelled',
  'skipped_poison',
]
const OCR_CONFIRM_TOKEN = 'ocr_confirmed'
const DEFAULT_OCR_HOLD_PAGES = 20
const DEFAULT_MAX_PDF_SCAN_BYTES = 20 * 1024 * 1024

function maxPdfScanBytes(): number {
  const mb = Number(process.env.TV_MAX_PDF_SCAN_MB)
  if (Number.isFinite(mb) && mb > 0) return Math.floor(mb * 1024 * 1024)
  return DEFAULT_MAX_PDF_SCAN_BYTES
}

async function sniffFileHeader(filePath: string, length = 5): Promise<Buffer> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await fh.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

// 毒丸文件指数退避：5m → 30m → 6h → 停扫（next_retry_at = 0）
export const POISON_BACKOFF_MS = [
  5 * 60 * 1000,
  30 * 60 * 1000,
  6 * 60 * 60 * 1000,
] as const
export const POISON_MAX_RETRIES = POISON_BACKOFF_MS.length

export function computePoisonBackoff(
  prevRetryCount: number,
  nowMs: number = Date.now(),
): { retryCount: number; nextRetryAt: number; permanent: boolean } {
  const prev = Math.max(0, Math.floor(Number(prevRetryCount) || 0))
  const retryCount = prev + 1
  if (retryCount <= POISON_BACKOFF_MS.length) {
    return {
      retryCount,
      nextRetryAt: nowMs + POISON_BACKOFF_MS[retryCount - 1],
      permanent: false,
    }
  }
  return { retryCount, nextRetryAt: 0, permanent: true }
}

export function shouldSkipPoisonFile(
  row: Partial<IngestJobRow> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!row || row.status !== 'skipped_poison') return false
  const retries = Math.max(0, Math.floor(Number(row.retry_count) || 0))
  const nextRetryAt = Number(row.next_retry_at) || 0
  if (retries > POISON_BACKOFF_MS.length || nextRetryAt <= 0) return true
  return nextRetryAt > nowMs
}

export function getPoisonFileRecord(
  db: any,
  spaceId: number,
  relPath: string,
): IngestJobRow | null {
  const sid = asId(spaceId)
  const rel = asText(relPath)
  if (sid === null || !rel) return null
  try {
    const row = cachedStatement(
      db,
      `SELECT * FROM ingest_jobs
        WHERE job_type = 'file_reindex' AND space_id = ? AND rel_path = ? AND status = 'skipped_poison'
        ORDER BY id DESC LIMIT 1`,
    ).get(sid, rel) as IngestJobRow | undefined
    return row ?? null
  } catch {
    return null
  }
}

export function listPoisonFileRecords(
  db: any,
  spaceId: number,
  limit = 1000,
): { records: Map<string, IngestJobRow>; truncated: boolean } {
  const records = new Map<string, IngestJobRow>()
  const sid = asId(spaceId)
  if (sid === null) return { records, truncated: false }
  const cap = Math.max(1, Math.min(5000, Math.floor(limit)))
  try {
    const rows = db
      .prepare(
        `SELECT * FROM ingest_jobs
          WHERE job_type = 'file_reindex' AND space_id = ? AND status = 'skipped_poison'
          ORDER BY id DESC LIMIT ?`,
      )
      .all(sid, cap) as IngestJobRow[]
    for (const row of rows) {
      const rel = asText(row.rel_path)
      if (rel && !records.has(rel)) records.set(rel, row)
    }
    return { records, truncated: rows.length >= cap }
  } catch {
    return { records, truncated: false }
  }
}

function formatPoisonError(errorMsg: string, retryCount: number, permanent: boolean): string {
  const base = sanitizeError(errorMsg || '文件解析失败')
  const suffix = permanent
    ? `（已失败 ${retryCount} 次，已停扫；替换文件或手动重解析后恢复）`
    : `（第 ${retryCount} 次失败，已按退避暂跳过）`
  const maxBase = Math.max(0, 500 - suffix.length)
  return `${base.slice(0, maxBase)}${suffix}`
}

export function recordPoisonFileFailure(
  db: any,
  input: {
    spaceId: number
    relPath: string
    errorMsg: string
    nowMs?: number
    createdBy?: string
  },
): IngestJobRow | null {
  const sid = asId(input.spaceId)
  const rel = asText(input.relPath)
  if (sid === null || !rel) return null
  const now = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now()
  try {
    const existing = getPoisonFileRecord(db, sid, rel)
    const backoff = computePoisonBackoff(existing?.retry_count ?? 0, now)
    const msg = formatPoisonError(input.errorMsg, backoff.retryCount, backoff.permanent)
    if (existing) {
      db.prepare(
        `UPDATE ingest_jobs
            SET status = 'skipped_poison', retry_count = ?, next_retry_at = ?, error_msg = ?, updated_at = ?
          WHERE id = ?`,
      ).run(backoff.retryCount, backoff.nextRetryAt, msg, now, Number(existing.id))
      return getIngestJobRow(db, Number(existing.id))
    }
    const info = db
      .prepare(
        `INSERT INTO ingest_jobs (
           job_type, space_id, rel_path, status, priority, est_ocr_pages,
           crash_retries, retry_count, next_retry_at, error_msg, created_by, created_at, updated_at
         ) VALUES ('file_reindex', ?, ?, 'skipped_poison', 10, 0, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sid,
        rel,
        backoff.retryCount,
        backoff.nextRetryAt,
        msg,
        asText(input.createdBy) || 'system',
        now,
        now,
      )
    return getIngestJobRow(db, Number(info.lastInsertRowid))
  } catch {
    return null
  }
}

export function clearPoisonFileRecord(
  db: any,
  spaceId: number,
  relPath: string,
  nowMs: number = Date.now(),
): number {
  const sid = asId(spaceId)
  const rel = asText(relPath)
  if (sid === null || !rel) return 0
  try {
    const info = db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'done', next_retry_at = 0, error_msg = '', updated_at = ?
          WHERE job_type = 'file_reindex' AND space_id = ? AND rel_path = ? AND status = 'skipped_poison'`,
      )
      .run(nowMs, sid, rel)
    return Number(info?.changes ?? 0)
  } catch {
    return 0
  }
}

export function markJobSkippedPoison(
  db: any,
  jobId: number,
  errorMsg: string,
  nowMs: number = Date.now(),
): IngestJobRow | null {
  const id = asId(jobId)
  if (id === null) return null
  const existing = getIngestJobRow(db, id)
  if (!existing) return null
  const backoff = computePoisonBackoff(existing.retry_count ?? 0, nowMs)
  const msg = formatPoisonError(errorMsg, backoff.retryCount, backoff.permanent)
  try {
    db.prepare(
      `UPDATE ingest_jobs
          SET status = 'skipped_poison', retry_count = ?, next_retry_at = ?, error_msg = ?, updated_at = ?
        WHERE id = ?`,
    ).run(backoff.retryCount, backoff.nextRetryAt, msg, nowMs, id)
    return getIngestJobRow(db, id)
  } catch {
    return null
  }
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function asInt(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.floor(n)
}

function asId(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

function localDate(nowMs: number): string {
  const d = new Date(nowMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function extOfPath(p: string): string {
  const clean = String(p ?? '').replace(/\\/g, '/')
  const base = clean.split('/').pop() ?? ''
  const idx = base.lastIndexOf('.')
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : ''
}

function titleOfPath(p: string): string {
  const clean = String(p ?? '').replace(/\\/g, '/')
  const base = clean.split('/').pop() ?? clean
  const idx = base.lastIndexOf('.')
  return idx > 0 ? base.slice(0, idx) : base || '未命名文档'
}

function isOcrConfirmed(job: IngestJobRow): boolean {
  return String(job.version_label ?? '').includes(OCR_CONFIRM_TOKEN)
}

function cleanVersionLabel(raw: unknown): string {
  return String(raw ?? '')
    .split('|')
    .map((s) => s.trim())
    .filter((s) => s && s !== OCR_CONFIRM_TOKEN)
    .join('|')
}

export function getIngestJobRow(db: any, jobId: number): IngestJobRow | null {
  const row = cachedStatement(db, `SELECT * FROM ingest_jobs WHERE id = ?`).get(jobId) as IngestJobRow | undefined
  return row ?? null
}

// ==================== 队列运行时状态（按 db 隔离） ====================

interface QueueRuntimeState {
  processingJobId: number | null
  processingTargetKey: string | null
  dirtySet: Set<string>
}

const queueStates = new WeakMap<object, QueueRuntimeState>()

function getQueueState(db: any): QueueRuntimeState {
  const key = db as object
  let state = queueStates.get(key)
  if (!state) {
    state = { processingJobId: null, processingTargetKey: null, dirtySet: new Set<string>() }
    queueStates.set(key, state)
  }
  return state
}

export function jobTargetKey(job: Partial<IngestJobRow> | any): string {
  const jobType = asText(job?.job_type)
  const spaceId = asId(job?.space_id)
  const spaceKey = spaceId === null ? '' : String(spaceId)
  if (jobType === 'file_reindex') return `file:${spaceKey}:${asText(job?.rel_path)}`
  if (jobType === 'space_scan') return `space:${spaceKey}`
  const groupId = asText(job?.version_group_id)
  if (groupId) return `group:${spaceKey}:${groupId}`
  const tail = asText(job?.rel_path) || asText(job?.original_name) || asText(job?.blob_hash)
  return `blob:${spaceKey}:${tail}`
}

export function markJobTargetDirty(db: any, targetKey: string): void {
  const key = String(targetKey ?? '').trim()
  if (!key) return
  getQueueState(db).dirtySet.add(key)
}

export function sanitizeError(err: unknown): string {
  let text: string
  if (typeof err === 'string') text = err
  else if (err instanceof Error) text = err.message
  else if (err && typeof err === 'object' && 'message' in (err as any)) {
    text = String((err as any).message ?? '')
  } else if (err === null || err === undefined) text = ''
  else text = String(err)

  // URL 内嵌口令：user:pass@host -> user:***@host
  text = text.replace(/(\/\/[^/\s:@]+:)([^@\s/]+)@/g, '$1***@')
  // 敏感查询参数值脱敏（长名称优先，避免 api_key 被 key 抢先匹配）
  text = text.replace(
    /([?&](?:access_token|api_key|apikey|secret|token|key)=)([^&#\s"'`]+)/gi,
    '$1***',
  )
  return text.slice(0, 500)
}

export interface TargetDocSnapshot {
  id: number
  content_hash: string
  updated_at: number
  is_latest: number
}

export interface JobSnapshot {
  jobId: number
  targetKey: string
  spaceId: number | null
  groupId: string
  sourcePath: string
  job: {
    blob_hash: string
    rel_path: string
    version_group_id: string
    version_label: string
    status: string
    updated_at: number
  }
  targetDoc: TargetDocSnapshot | null
  ownDocId?: number | null
  ownDocHash?: string | null
}

type StaleCheckResult = 'ok' | 'aborted' | 'stale'

function queryTargetDoc(
  db: any,
  spaceId: number | null,
  groupId: string,
  sourcePath: string,
): TargetDocSnapshot | null {
  if (spaceId === null) return null
  try {
    if (groupId) {
      const row = db
        .prepare(
          `SELECT id, content_hash, updated_at, is_latest FROM kb_documents
            WHERE space_id = ? AND version_group_id = ?
            ORDER BY is_latest DESC, updated_at DESC, id DESC LIMIT 1`,
        )
        .get(spaceId, groupId) as TargetDocSnapshot | undefined
      return row ?? null
    }
    if (sourcePath) {
      const row = db
        .prepare(
          `SELECT id, content_hash, updated_at, is_latest FROM kb_documents
            WHERE space_id = ? AND source_path = ?
            ORDER BY is_latest DESC, updated_at DESC, id DESC LIMIT 1`,
        )
        .get(spaceId, sourcePath) as TargetDocSnapshot | undefined
      return row ?? null
    }
  } catch {
    /* 表/列缺失时按无快照处理 */
  }
  return null
}

function effectiveDocSourcePath(job: Partial<IngestJobRow> | any): string {
  const relPath = asText(job?.rel_path)
  const originalName = asText(job?.original_name)
  if (relPath) return relPath
  if (originalName) return originalName
  const hash = asText(job?.blob_hash)
  return hash ? `file-${hash.slice(0, 8)}` : ''
}

function captureJobSnapshot(db: any, job: IngestJobRow, targetKey: string): JobSnapshot {
  const spaceId = asId(job.space_id)
  const groupId = asText(job.version_group_id)
  const sourcePath =
    job.job_type === 'file_reindex' ? asText(job.rel_path) : effectiveDocSourcePath(job)
  let targetDoc: TargetDocSnapshot | null = null
  if (job.job_type === 'blob_import') {
    targetDoc = queryTargetDoc(db, spaceId, groupId, sourcePath)
  } else if (job.job_type === 'file_reindex') {
    targetDoc = queryTargetDoc(db, spaceId, '', sourcePath)
  }
  return {
    jobId: Number(job.id),
    targetKey,
    spaceId,
    groupId,
    sourcePath,
    job: {
      blob_hash: asText(job.blob_hash),
      rel_path: asText(job.rel_path),
      version_group_id: asText(job.version_group_id),
      version_label: asText(job.version_label),
      status: asText(job.status) || 'running',
      updated_at: Number(job.updated_at) || Date.now(),
    },
    targetDoc,
    ownDocId: null,
    ownDocHash: null,
  }
}

function docChanged(a: TargetDocSnapshot | null, b: TargetDocSnapshot | null): boolean {
  if (!a && !b) return false
  if (!a || !b) return true
  return (
    Number(a.id) !== Number(b.id) ||
    String(a.content_hash ?? '') !== String(b.content_hash ?? '') ||
    Number(a.updated_at) !== Number(b.updated_at)
  )
}

export function isStale(
  db: any,
  jobId: number,
  targetKey: string,
  snapshot: JobSnapshot,
): StaleCheckResult {
  const id = Number(jobId)
  if (!Number.isInteger(id) || id <= 0) return 'aborted'
  let row: IngestJobRow | null = null
  try {
    row = getIngestJobRow(db, id)
  } catch {
    row = null
  }
  if (!row) return 'aborted'
  if (row.status === 'cancelled') return 'aborted'

  const state = getQueueState(db)
  if (state.dirtySet.has(targetKey)) return 'stale'

  const js = snapshot?.job
  if (js) {
    if (asText(row.blob_hash) !== asText(js.blob_hash)) return 'stale'
    if (asText(row.version_group_id) !== asText(js.version_group_id)) return 'stale'
    if (asText(row.rel_path) !== asText(js.rel_path)) return 'stale'
  }

  let currentDoc: TargetDocSnapshot | null = null
  try {
    currentDoc = queryTargetDoc(db, snapshot.spaceId, snapshot.groupId, snapshot.sourcePath)
  } catch {
    currentDoc = null
  }
  if (snapshot.ownDocId) {
    if (!currentDoc || Number(currentDoc.id) !== Number(snapshot.ownDocId)) return 'stale'
    if (snapshot.ownDocHash && String(currentDoc.content_hash ?? '') !== snapshot.ownDocHash) {
      return 'stale'
    }
    return 'ok'
  }
  if (docChanged(snapshot.targetDoc ?? null, currentDoc)) return 'stale'
  return 'ok'
}

function discardDraftIfAny(db: any, draftId: number | null): void {
  if (draftId === null || !Number.isFinite(Number(draftId)) || Number(draftId) <= 0) return
  try {
    db.prepare(
      `UPDATE pending_drafts SET status = 'discarded', resolved_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(Date.now(), Number(draftId))
  } catch {
    /* ignore */
  }
}

function restorePreviousLatest(db: any, snapshot: JobSnapshot): void {
  if (!snapshot.groupId || snapshot.spaceId === null) return
  if (!snapshot.targetDoc?.id) return
  try {
    const latest = db
      .prepare(
        `SELECT id FROM kb_documents WHERE space_id = ? AND version_group_id = ? AND is_latest = 1 LIMIT 1`,
      )
      .get(snapshot.spaceId, snapshot.groupId) as { id: number } | undefined
    if (!latest) {
      db.prepare(
        `UPDATE kb_documents SET is_latest = 1 WHERE id = ? AND space_id = ? AND version_group_id = ?`,
      ).run(Number(snapshot.targetDoc.id), snapshot.spaceId, snapshot.groupId)
      updateChunkVecLatestByDoc(db, Number(snapshot.targetDoc.id), 1)
    }
  } catch {
    /* ignore */
  }
}

const JOB_TARGET_KEY_COLS = `id, job_type, space_id, rel_path, original_name, blob_hash, version_group_id`

function findQueuedReplacement(
  db: any,
  targetKey: string,
  jobId: number,
  currentBlobHash: string,
): Partial<IngestJobRow> | null {
  try {
    const rows = cachedStatement(
      db,
      `SELECT ${JOB_TARGET_KEY_COLS} FROM ingest_jobs WHERE status = 'queued' AND id != ? ORDER BY id ASC`,
    ).all(jobId) as Array<Partial<IngestJobRow>>
    for (const row of rows) {
      if (jobTargetKey(row) !== targetKey) continue
      if (Number(row.id) > jobId || asText(row.blob_hash) !== currentBlobHash) return row
    }
  } catch {
    /* ignore */
  }
  return null
}

function cancelSupersededQueuedJobs(db: any, targetKey: string, doneJobId: number): void {
  try {
    const rows = cachedStatement(
      db,
      `SELECT ${JOB_TARGET_KEY_COLS} FROM ingest_jobs WHERE status = 'queued' AND id < ? ORDER BY id ASC`,
    ).all(doneJobId) as Array<Partial<IngestJobRow>>
    const now = Date.now()
    const upd = cachedStatement(
      db,
      `UPDATE ingest_jobs SET status = 'cancelled', error_msg = ?, updated_at = ? WHERE id = ?`,
    )
    for (const row of rows) {
      if (jobTargetKey(row) !== targetKey) continue
      try {
        upd.run('已被更新任务替代', now, Number(row.id))
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function resolveStaleJob(db: any, jobId: number, targetKey: string): IngestJobRow | null {
  getQueueState(db).dirtySet.delete(targetKey)
  let current: IngestJobRow | null = null
  try {
    current = getIngestJobRow(db, jobId)
  } catch {
    current = null
  }
  const replacement = findQueuedReplacement(db, targetKey, jobId, asText(current?.blob_hash))
  const now = Date.now()
  if (replacement) {
    try {
      db.prepare(
        `UPDATE ingest_jobs SET status = 'cancelled', error_msg = ?, updated_at = ? WHERE id = ?`,
      ).run('已被更新任务替代', now, jobId)
    } catch {
      /* ignore */
    }
  } else {
    try {
      db.prepare(
        `UPDATE ingest_jobs SET status = 'queued', error_msg = '', updated_at = ? WHERE id = ?`,
      ).run(now, jobId)
    } catch {
      /* ignore */
    }
  }
  return getIngestJobRow(db, jobId)
}

// ==================== 入队 / 查询 / 统计 ====================

export function enqueueIngestJob(db: any, input: EnqueueIngestJobInput): IngestJobRow {
  const rawType = asText(input?.job_type ?? input?.jobType ?? 'blob_import') || 'blob_import'
  if (!JOB_TYPES.includes(rawType as IngestJobType)) {
    throw new Error(`不支持的入库任务类型：${rawType}`)
  }
  const jobType = rawType as IngestJobType
  const now = Number.isFinite(Number(input?.nowMs)) ? Number(input?.nowMs) : Date.now()
  const priority = asInt(input?.priority, 10)
  const estOcrPages = Math.max(
    0,
    asInt(input?.est_ocr_pages ?? input?.estOcrPages, 0),
  )
  const info = db
    .prepare(
      `INSERT INTO ingest_jobs (
         job_type, space_id, department_id, blob_hash, rel_path, original_name, ingest_mode,
         version_group_id, version_label, status, priority, est_ocr_pages, error_msg,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, '', ?, ?, ?)`,
    )
    .run(
      jobType,
      asId(input?.space_id ?? input?.spaceId),
      asId(input?.department_id ?? input?.departmentId),
      asText(input?.blob_hash ?? input?.blobHash),
      asText(input?.rel_path ?? input?.relPath),
      asText(input?.original_name ?? input?.originalName),
      asText(input?.ingest_mode ?? input?.ingestMode) || 'kb_only',
      asText(input?.version_group_id ?? input?.versionGroupId),
      asText(input?.version_label ?? input?.versionLabel),
      priority,
      estOcrPages,
      asText(input?.created_by ?? input?.createdBy) || 'system',
      now,
      now,
    )
  const row = getIngestJobRow(db, Number(info.lastInsertRowid)) as IngestJobRow
  const targetKey = jobTargetKey(row)
  const state = getQueueState(db)
  let sameTargetActive = state.processingTargetKey === targetKey
  if (!sameTargetActive) {
    try {
      const activeRows = cachedStatement(
        db,
        `SELECT ${JOB_TARGET_KEY_COLS} FROM ingest_jobs WHERE status IN ('queued','running') AND id != ?`,
      ).all(Number(row.id)) as Array<Partial<IngestJobRow>>
      sameTargetActive = activeRows.some((item) => jobTargetKey(item) === targetKey)
    } catch {
      /* ignore */
    }
  }
  if (sameTargetActive) markJobTargetDirty(db, targetKey)
  return row
}

export function listIngestJobs(db: any, opts: ListIngestJobsOptions = {}): IngestJobRow[] {
  const where: string[] = []
  const params: unknown[] = []
  const status = asText(opts?.status)
  if (status) {
    if (!JOB_STATUSES.includes(status as IngestJobStatus)) return []
    where.push('status = ?')
    params.push(status)
  }
  const spaceId = asId(opts?.spaceId ?? opts?.space_id)
  if (spaceId !== null) {
    where.push('space_id = ?')
    params.push(spaceId)
  }
  const limitRaw = asInt(opts?.limit, 100)
  const limit = Math.max(1, Math.min(500, limitRaw > 0 ? limitRaw : 100))
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  return db
    .prepare(`SELECT * FROM ingest_jobs ${whereSql} ORDER BY priority DESC, id ASC LIMIT ?`)
    .all(...params, limit) as IngestJobRow[]
}

export function getIngestJobStats(db: any): IngestJobStats {
  const stats: IngestJobStats = {
    queued: 0,
    running: 0,
    done: 0,
    ocr_held: 0,
    failed: 0,
    cancelled: 0,
    skipped_poison: 0,
    total: 0,
  }
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM ingest_jobs GROUP BY status`)
    .all() as Array<{ status: string; cnt: number }>
  for (const row of rows) {
    const count = Number(row.cnt) || 0
    if (JOB_STATUSES.includes(row.status as IngestJobStatus)) {
      stats[row.status as IngestJobStatus] = count
    }
    stats.total += count
  }
  return stats
}

export function confirmOcrJob(db: any, jobId: number): IngestJobRow | null {
  const id = asId(jobId)
  if (id === null) return null
  const existing = getIngestJobRow(db, id)
  if (!existing || existing.status !== 'ocr_held') return null
  const baseLabel = cleanVersionLabel(existing.version_label)
  const nextLabel = baseLabel ? `${baseLabel}|${OCR_CONFIRM_TOKEN}` : OCR_CONFIRM_TOKEN
  db.prepare(
    `UPDATE ingest_jobs
        SET status = 'queued', priority = 20, version_label = ?, error_msg = '', updated_at = ?
      WHERE id = ?`,
  ).run(nextLabel, Date.now(), id)
  return getIngestJobRow(db, id)
}

export function cancelIngestJob(db: any, jobId: number): IngestJobRow | null {
  const id = asId(jobId)
  if (id === null) return null
  const existing = getIngestJobRow(db, id)
  if (!existing) return null
  if (
    existing.status === 'queued' ||
    existing.status === 'ocr_held' ||
    existing.status === 'running'
  ) {
    db.prepare(`UPDATE ingest_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(
      Date.now(),
      id,
    )
  }
  const state = getQueueState(db)
  const targetKey = jobTargetKey(existing)
  if (
    existing.status === 'running' ||
    state.processingJobId === id ||
    state.processingTargetKey === targetKey
  ) {
    markJobTargetDirty(db, targetKey)
  }
  return getIngestJobRow(db, id)
}

export function resetStuckRunningJobs(db: any): number {
  const now = Date.now()
  let total = 0
  try {
    // 毒丸单文件任务熔断：file_reindex 连续异常中断写入 skipped_poison 并指数退避（5m → 30m → 6h → 停扫）
    const poisonFiles = db
      .prepare(
        `SELECT id, error_msg FROM ingest_jobs
          WHERE status = 'running' AND job_type = 'file_reindex' AND COALESCE(crash_retries, 0) >= 1
          LIMIT 200`,
      )
      .all() as Array<{ id: number; error_msg?: string }>
    for (const row of poisonFiles) {
      if (
        markJobSkippedPoison(
          db,
          Number(row.id),
          row.error_msg || '单文件解析连续异常中断，已自动熔断跳过防止死循环',
          now,
        )
      ) {
        total += 1
      }
    }
    // 毒丸任务熔断：同一任务连续异常中断（如 OOM）超过 1 次则自动标记失败，终止无限重启循环
    const halted = db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'failed',
                error_msg = '任务连续异常中断（可能因大压缩包或内存不足），已自动中止防止重启循环；请检查对应空间后手动重试',
                updated_at = ?
          WHERE status = 'running' AND COALESCE(crash_retries, 0) >= 1`,
      )
      .run(now)
    total += Number(halted?.changes ?? 0)
    const retried = db
      .prepare(
        `UPDATE ingest_jobs
            SET status = 'queued',
                crash_retries = COALESCE(crash_retries, 0) + 1,
                error_msg = '',
                updated_at = ?
          WHERE status = 'running' AND COALESCE(crash_retries, 0) < 1`,
      )
      .run(now)
    total += Number(retried?.changes ?? 0)
    return total
  } catch {
    // 兼容无 crash_retries 列的旧单元测试库
    const info = db
      .prepare(`UPDATE ingest_jobs SET status = 'queued', error_msg = '', updated_at = ? WHERE status = 'running'`)
      .run(now)
    return Number(info?.changes ?? 0)
  }
}

export function recoverStaleRunningJobs(db: any): number {
  return resetStuckRunningJobs(db)
}

// ==================== 任务执行 ====================

function readOcrHoldThreshold(db: any, opts: ProcessNextIngestJobOptions): number {
  if (opts?.ocrHoldThreshold !== undefined && Number.isFinite(Number(opts.ocrHoldThreshold))) {
    return Math.max(0, Math.floor(Number(opts.ocrHoldThreshold)))
  }
  try {
    const row = db
      .prepare(`SELECT max_ocr_pages_per_file FROM app_settings WHERE id = 1`)
      .get() as { max_ocr_pages_per_file?: number } | undefined
    const value = Number(row?.max_ocr_pages_per_file)
    if (Number.isFinite(value) && value >= 0) return Math.floor(value)
  } catch {
    /* ignore */
  }
  return DEFAULT_OCR_HOLD_PAGES
}

// 零字符串分配的 PDF 页数字节扫描兜底（仅当 pdfinfo 不可用且 classifyPdf 失败时使用，彻底替代 latin1 整包解码）
const PDF_TYPE_TOKEN = Buffer.from('/Type')
const PDF_PAGE_TOKEN = Buffer.from('/Page')

function countPdfPagesInBuffer(buffer: Buffer): number {
  let count = 0
  let pos = 0
  while (pos < buffer.length) {
    const idx = buffer.indexOf(PDF_TYPE_TOKEN, pos)
    if (idx < 0) break
    let p = idx + PDF_TYPE_TOKEN.length
    while (p < buffer.length && (buffer[p] === 0x20 || buffer[p] === 0x09 || buffer[p] === 0x0a || buffer[p] === 0x0d)) {
      p++
    }
    if (
      p + PDF_PAGE_TOKEN.length <= buffer.length &&
      buffer.subarray(p, p + PDF_PAGE_TOKEN.length).equals(PDF_PAGE_TOKEN)
    ) {
      const next = buffer[p + PDF_PAGE_TOKEN.length]
      // 排除 /Pages 对象
      const isBoundary =
        next === undefined ||
        !(
          (next >= 0x41 && next <= 0x5a) ||
          (next >= 0x61 && next <= 0x7a) ||
          (next >= 0x30 && next <= 0x39) ||
          next === 0x5f
        )
      if (isBoundary) count++
    }
    pos = idx + PDF_TYPE_TOKEN.length
  }
  return count
}

async function inspectPdfFile(pdfPath: string): Promise<{ pageCount: number; needOcr: number }> {
  try {
    const { stdout } = await runExternalCli('pdfinfo', [pdfPath], {
      pool: 'preview',
      timeoutMs: 15_000,
      maxStdoutBytes: 256 * 1024,
    })
    const m = /^Pages:\s*(\d+)/m.exec(stdout.toString('utf8'))
    if (m) {
      return { pageCount: Math.max(0, Number(m[1]) || 0), needOcr: 0 }
    }
  } catch {
    /* pdfinfo 不可用（如本地 Windows 无 poppler-utils）时回退 classifyPdf / 字节扫描 */
  }
  let buf: Buffer | null = null
  try {
    const st = await stat(pdfPath)
    if (st.size > maxPdfScanBytes()) {
      return { pageCount: 0, needOcr: 0 }
    }
    buf = await readFile(pdfPath)
    return inspectPdfBuffer(buf)
  } catch {
    return { pageCount: 0, needOcr: 0 }
  } finally {
    buf = null
  }
}

function inspectPdfBuffer(buffer: Buffer): { pageCount: number; needOcr: number } {
  try {
    const cls = classifyPdf(buffer)
    const pageCount = Math.max(0, Number(cls?.pageCount) || 0)
    const needOcr = Array.isArray(cls?.pagesNeedingOcr) ? cls.pagesNeedingOcr.length : 0
    return { pageCount, needOcr }
  } catch {
    return { pageCount: countPdfPagesInBuffer(buffer), needOcr: 0 }
  }
}

function resolveJobSpace(db: any, job: IngestJobRow): MountSpaceRow {
  const spaceId = asId(job.space_id)
  if (spaceId !== null) {
    const row = cachedStatement(db, `SELECT * FROM mount_spaces WHERE id = ?`).get(spaceId) as
      | MountSpaceRow
      | undefined
    if (row) return row
  }
  return getManualPublicSpace(db)
}

async function resolveOcrHoldByPath(
  db: any,
  job: IngestJobRow,
  pdfPath: string,
  opts: ProcessNextIngestJobOptions,
): Promise<{ hold: boolean; estPages: number; pageCount: number; needOcr: number; threshold: number }> {
  if (isOcrConfirmed(job)) return { hold: false, estPages: 0, pageCount: 0, needOcr: 0, threshold: 0 }
  const threshold = readOcrHoldThreshold(db, opts)
  const { pageCount, needOcr } = await inspectPdfFile(pdfPath)
  const estPages = needOcr > 0 ? needOcr : pageCount
  const hold = pageCount > threshold || needOcr > threshold
  return { hold, estPages, pageCount, needOcr, threshold }
}

function chunkTextHash(content: string): string {
  return createHash('sha256').update(String(content ?? '')).digest('hex')
}

interface ReusedEmbedding {
  embedding: Buffer
  embed_dim: number
}

function loadExistingEmbeddingMap(
  db: any,
  spaceId: number,
  groupId: string,
  sourcePath: string,
): Map<string, ReusedEmbedding> {
  const map = new Map<string, ReusedEmbedding>()
  const doc = queryTargetDoc(db, spaceId, groupId, sourcePath)
  if (!doc) return map
  let stmt: any
  try {
    stmt = db.prepare(
      `SELECT id, content, embedding, embed_dim FROM kb_chunks
        WHERE doc_id = ? AND id > ? AND embedding IS NOT NULL
        ORDER BY id ASC LIMIT 200`,
    )
  } catch {
    return map
  }
  let cursor = 0
  let expectedDim = 0
  while (true) {
    let rows: Array<{ id: number; content: string; embedding: unknown; embed_dim: number }> = []
    try {
      rows = stmt.all(Number(doc.id), cursor) as typeof rows
    } catch {
      return new Map()
    }
    if (rows.length === 0) break
    cursor = Number(rows[rows.length - 1].id)
    for (const row of rows) {
      const blob = Buffer.isBuffer(row.embedding)
        ? row.embedding
        : row.embedding instanceof Uint8Array
          ? Buffer.from(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength)
          : null
      if (!blob || blob.byteLength === 0) continue
      let dim = Number(row.embed_dim) || 0
      if (!Number.isFinite(dim) || dim <= 0) dim = Math.floor(blob.byteLength / 4)
      if (dim <= 0) continue
      // 向量维度不一致时立刻放弃复用并释放已累积映射
      if (expectedDim === 0) expectedDim = dim
      else if (expectedDim !== dim) {
        map.clear()
        return map
      }
      map.set(chunkTextHash(String(row.content ?? '')), { embedding: blob, embed_dim: dim })
    }
  }
  return map
}

function resolveEmbedFn(
  db: any,
  opts: ProcessNextIngestJobOptions,
  suppliedParserEmbed?: ParseOptions['embed'],
): ((texts: string[]) => Promise<number[][]>) | null {
  if (typeof suppliedParserEmbed === 'function') {
    return (texts) => suppliedParserEmbed(texts)
  }
  if (opts.llm && typeof (opts.llm as any).embed === 'function') {
    return (texts) => (opts.llm as any).embed(texts)
  }
  try {
    const cfg = loadLlmConfig(db, opts.secretKey ?? null) as any
    const v2EmbedProviders = Array.isArray(cfg?.modelConfigV2?.embed)
      ? cfg.modelConfigV2.embed
      : Array.isArray(cfg?.modelConfigV2?.embed?.providers)
        ? cfg.modelConfigV2.embed.providers
        : Array.isArray(cfg?.embedProviders)
        ? cfg.embedProviders
        : []
    const hasV2Embed = v2EmbedProviders.some(
      (p: any) => p && p.enabled !== false && String(p.endpointUrl ?? '').trim().length > 0,
    )
    const hasLegacyEmbed = Boolean(cfg?.apiKey || cfg?.embedApiKey)
    if (hasV2Embed || hasLegacyEmbed) {
      const client = createLlmClient(cfg, { fetchImpl: opts.fetchImpl })
      return (texts) => client.embed(texts)
    }
  } catch {
    /* 未配置向量模型时跳过 */
  }
  return null
}

async function fillMissingChunkEmbeddings(
  db: any,
  docId: number,
  chunks: any[],
  missingIndexes: number[],
  embedFn: (texts: string[]) => Promise<number[][]>,
): Promise<void> {
  if (missingIndexes.length === 0) return
  const docMeta = db
    .prepare(`SELECT space_id, department_id, is_latest FROM kb_documents WHERE id = ?`)
    .get(docId) as { space_id: number; department_id?: number | null; is_latest?: number } | undefined
  const insertedRows = db
    .prepare(`SELECT id FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
    .all(docId) as Array<{ id: number }>
  const batchSize = 32
  for (let start = 0; start < missingIndexes.length; start += batchSize) {
    const batch = missingIndexes.slice(start, start + batchSize)
    const texts = batch.map((idx) => {
      const chunk = chunks[idx] ?? {}
      return String(chunk.context_text || chunk.content || '')
    })
    const vectors = await embedFn(texts)
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
      throw new Error(
        `embedding 返回数量不匹配：期望 ${texts.length}，实际 ${Array.isArray(vectors) ? vectors.length : 0}`,
      )
    }
    const now = Date.now()
    const updateStmt = db.prepare(
      `UPDATE kb_chunks SET embedding = ?, embed_dim = ?, updated_at = ? WHERE id = ?`,
    )
    const tx = db.transaction(() => {
      for (let j = 0; j < batch.length; j++) {
        const chunkIdx = batch[j]
        const rawVec: any = vectors[j]
        if (!Array.isArray(rawVec) && !(rawVec instanceof Float32Array)) {
          throw new Error('embedding 返回格式异常')
        }
        const normalized = toFloat32Normalized(rawVec as number[])
        if (normalized.length === 0) throw new Error('embedding 返回空向量')
        const blob = float32ToBlob(normalized)
        const row = insertedRows[chunkIdx]
        if (!row) continue
        updateStmt.run(blob, normalized.length, now, Number(row.id))
        upsertChunkVec(db, {
          chunkId: Number(row.id),
          spaceId: Number(docMeta?.space_id ?? 0),
          deptId: docMeta?.department_id ?? null,
          isLatest: Number(docMeta?.is_latest ?? 1),
          blob,
          dim: normalized.length,
        })
      }
    })
    tx()
    bumpKbVectorEpoch(db)
  }
}

async function processBlobImport(
  db: any,
  job: IngestJobRow,
  opts: ProcessNextIngestJobOptions,
  targetKey: string,
  snapshot: JobSnapshot,
): Promise<'done' | 'ocr_held' | 'stale' | 'aborted'> {
  const hash = asText(job.blob_hash)
  if (!hash) throw new Error('入库任务缺少文件哈希')
  let blobPath: string
  let fileSize = 0
  let header: Buffer
  try {
    blobPath = resolveBlobPath(opts.dataDir, hash)
    const st = await stat(blobPath)
    fileSize = st.size
    header = await sniffFileHeader(blobPath, 5)
  } catch (err: any) {
    throw new Error(`读取上传文件失败：${String(err?.message ?? err)}`)
  }

  const fileName = asText(job.original_name) || asText(job.rel_path) || `file-${hash.slice(0, 8)}`
  const relPath = asText(job.rel_path) || fileName
  const ext = extOfPath(fileName) || extOfPath(relPath)
  const looksPdf = ext === 'pdf' || header.toString('latin1') === '%PDF-'
  const now = Date.now()
  const jobId = Number(job.id)
  const pdfLimitBytes = maxPdfScanBytes()

  const applyCheckpoint = (docId: number | null, draftId: number | null): StaleCheckResult => {
    const status = isStale(db, jobId, targetKey, snapshot)
    if (status === 'ok') return 'ok'
    if (docId !== null) {
      try {
        deleteDocument(db, docId)
      } catch {
        /* ignore */
      }
      restorePreviousLatest(db, snapshot)
    }
    discardDraftIfAny(db, draftId)
    if (status === 'aborted') {
      getQueueState(db).dirtySet.delete(targetKey)
    } else {
      resolveStaleJob(db, jobId, targetKey)
    }
    return status
  }

  // 大 PDF 先 OCR 暂挂；开启 autoRaiseOcrLimit 且未显式指定 ocrHoldThreshold 时，改为提示并临时放宽页数上限自动识别
  let autoRaiseNotice = ''
  let tempMaxOcrPages: number | undefined
  if (looksPdf && !isCadMetadataExt(ext) && !isOcrConfirmed(job)) {
    if (fileSize > pdfLimitBytes) {
      const holdCheck = isStale(db, jobId, targetKey, snapshot)
      if (holdCheck !== 'ok') {
        if (holdCheck === 'aborted') getQueueState(db).dirtySet.delete(targetKey)
        else resolveStaleJob(db, jobId, targetKey)
        return holdCheck
      }
      const limitMb = Math.max(1, Math.round(pdfLimitBytes / (1024 * 1024)))
      const msg = `PDF 文件大小（${(fileSize / (1024 * 1024)).toFixed(1)}MB）超过 ${limitMb}MB 自动解析上限，已暂挂等待人工确认`
      db.prepare(
        `UPDATE ingest_jobs
            SET status = 'ocr_held', est_ocr_pages = 0, error_msg = ?, updated_at = ?
          WHERE id = ?`,
      ).run(msg, now, jobId)
      return 'ocr_held'
    }
    const decision = await resolveOcrHoldByPath(db, job, blobPath, opts)
    if (decision.hold) {
      const canAutoRaise =
        opts.autoRaiseOcrLimit === true && opts.ocrHoldThreshold === undefined
      if (canAutoRaise) {
        const ceiling = Math.max(
          decision.threshold || 20,
          Math.floor(Number(opts.autoRaiseOcrCeiling) || 200),
        )
        tempMaxOcrPages = Math.min(ceiling, Math.max(decision.estPages, decision.needOcr, decision.threshold))
        autoRaiseNotice = `提示：PDF 共 ${decision.pageCount} 页（需识字 ${decision.needOcr} 页），超过默认上限 ${decision.threshold} 页，已临时放宽至 ${tempMaxOcrPages} 页自动识别`
        console.warn(`[ingest_jobs] 任务 #${jobId} ${autoRaiseNotice}`)
        db.prepare(`UPDATE ingest_jobs SET est_ocr_pages = ?, error_msg = ?, updated_at = ? WHERE id = ?`).run(
          decision.estPages,
          autoRaiseNotice,
          now,
          jobId,
        )
      } else {
        const holdCheck = isStale(db, jobId, targetKey, snapshot)
        if (holdCheck !== 'ok') {
          if (holdCheck === 'aborted') getQueueState(db).dirtySet.delete(targetKey)
          else resolveStaleJob(db, jobId, targetKey)
          return holdCheck
        }
        const msg = `PDF 共 ${decision.pageCount} 页（需 OCR ${decision.needOcr} 页），超过慢解析阈值，已暂挂等待人工确认`
        db.prepare(
          `UPDATE ingest_jobs
              SET status = 'ocr_held', est_ocr_pages = ?, error_msg = ?, updated_at = ?
            WHERE id = ?`,
        ).run(decision.estPages, msg, now, jobId)
        return 'ocr_held'
      }
    }
  }

  const space = resolveJobSpace(db, job)
  const spaceId = Number(space.id)
  const mode = asText(job.ingest_mode) || asText(space.ingest_mode) || 'kb_only'
  const title = titleOfPath(fileName)
  const mtimeDate = localDate(now)
  const allowCloudOcr =
    opts.parserOptions?.allowCloudOcr ?? Number(space.allow_cloud_ocr) === 1

  const {
    embed: suppliedParserEmbed,
    embedModel: _suppliedEmbedModel,
    ...baseParserOptions
  } = opts.parserOptions ?? {}
  const embedFn = resolveEmbedFn(db, opts, suppliedParserEmbed)

  let markdown = ''
  let contentHash = ''
  let category = '通用'
  let chunks: any[] = []
  let draftId: number | null = null

  if (isCadMetadataExt(ext)) {
    // CAD 图纸：仅元数据目录条目，不尝试解析二进制/OCR
    markdown = buildCadMetadataMarkdown({
      title,
      relPath,
      fileExt: ext,
      size: fileSize,
      mtimeDate,
    })
    contentHash = sha256Buffer(markdown)
    category = '工程图纸'
    chunks = chunkMarkdown({ title, contentMd: markdown, relPath, mtimeDate, category })
  } else {
    // 向量交由 job-queue 在落库后统一增量补齐，解析阶段不批量重复调用 embed；
    // 按路径调用 parseFileToMarkdown 流式计算哈希，避免整包 Buffer 长期驻留堆内
    const parseOpts: ParseOptions = {
      ...baseParserOptions,
      db,
      relPath,
      mtimeDate,
      title,
      fileExt: ext,
      allowCloudOcr,
      nowMs: now,
      ...(opts.autoRaiseOcrLimit !== undefined ? { autoRaiseOcrLimit: opts.autoRaiseOcrLimit } : {}),
      ...(opts.autoRaiseOcrCeiling !== undefined ? { autoRaiseOcrCeiling: opts.autoRaiseOcrCeiling } : {}),
      ...(tempMaxOcrPages !== undefined ? { maxOcrPagesPerFile: tempMaxOcrPages } : {}),
    }
    const parsed = await parseFileToMarkdown(blobPath, parseOpts)
    if (parsed.status === 'error') {
      throw new Error(parsed.errorMsg || '文件解析失败')
    }
    if (parsed.notice && !autoRaiseNotice) autoRaiseNotice = parsed.notice
    markdown = parsed.markdown
    contentHash = parsed.contentHash || sha256Buffer(markdown)
    chunks = parsed.chunks

    const parsedCheck = applyCheckpoint(null, null)
    if (parsedCheck !== 'ok') return parsedCheck

    const uploadPolicy = resolveIndexPolicy(
      { relPath, fileExt: ext, fileSize },
      toPolicySpaceInput(space, allowCloudOcr, db),
      loadSpaceIndexRules(db, spaceId),
    )
    if (uploadPolicy.allowLedgerExtract) {
      try {
        const callback = createNasLedgerCallback(db, {
          dataDir: opts.dataDir,
          llm: opts.llm,
          fetchImpl: opts.fetchImpl,
          secretKey: opts.secretKey,
          userName: asText(job.created_by) || 'system',
        })
        const cbResult = await callback({
          spaceId,
          spaceName: space.name,
          relPath,
          virtualPath: relPath,
          sourceRef: `blob:${hash}`,
          markdown,
          contentHash,
          fileHash: hash,
          mtimeMs: now,
          fileExt: ext,
          ingestMode: mode,
        })
        if (cbResult && cbResult.draftId) draftId = Number(cbResult.draftId)
      } catch (err: any) {
        console.warn(`[ingest-job] 上传文件 #${jobId} 台账提取失败（不阻断知识库入库）：${String(err?.message ?? err)}`)
      }
    }
  }

  // Stage ①：写入 kb_documents / kb_chunks / 草稿落库前的陈旧校验
  const stage1 = applyCheckpoint(null, draftId)
  if (stage1 !== 'ok') return stage1

  const groupId = asText(job.version_group_id)
  const versionLabel = cleanVersionLabel(job.version_label)

  // 复用同空间同版本组/同路径旧文档中内容未变切片的向量
  const existingEmbeddingMap = loadExistingEmbeddingMap(db, spaceId, groupId, relPath)
  const missingIndexes: number[] = []
  const preparedChunks = chunks.map((chunk, idx) => {
    const rawEmbedding = chunk?.embedding
    const hasEmbedding =
      (typeof rawEmbedding === 'string' && rawEmbedding.trim().length > 0) ||
      rawEmbedding instanceof Uint8Array
    if (hasEmbedding) {
      return {
        ...chunk,
        embedding: rawEmbedding,
        embed_dim: Number(chunk?.embed_dim) || 0,
      }
    }
    const reused = existingEmbeddingMap.get(chunkTextHash(String(chunk?.content ?? '')))
    if (reused) {
      return {
        ...chunk,
        embedding: reused.embedding,
        embed_dim: reused.embed_dim,
      }
    }
    if (embedFn) missingIndexes.push(idx)
    return { ...chunk, embedding: null, embed_dim: 0 }
  })

  // 上传前内容哈希去重：非显式换版且同空间同部门已有完全一致文档时，直接复用，避免重复切片与向量费用
  const targetDeptId = asId(job.department_id) ?? asId((space as any).department_id) ?? null
  if (!groupId && contentHash) {
    const dupRow = db
      .prepare(
        `SELECT id FROM kb_documents
          WHERE space_id = ? AND content_hash = ? AND enabled = 1 AND is_latest = 1
            AND ((? IS NULL AND department_id IS NULL) OR department_id = ?)
          ORDER BY id ASC LIMIT 1`,
      )
      .get(spaceId, contentHash, targetDeptId, targetDeptId) as { id: number } | undefined
    if (dupRow) {
      const reusedDocId = Number(dupRow.id)
      db.prepare(
        `UPDATE ingest_jobs
            SET status = 'done', result_doc_id = ?, result_draft_id = ?, error_msg = ?, updated_at = ?
          WHERE id = ?`,
      ).run(reusedDocId, draftId, '已检测到相同内容文档，已自动去重复用', Date.now(), jobId)
      cancelSupersededQueuedJobs(db, targetKey, jobId)
      return 'done'
    }
  }

  const docId = db.transaction(() => {
    if (groupId) {
      db.prepare(
        `UPDATE kb_documents SET is_latest = 0
          WHERE space_id = ? AND version_group_id = ? AND is_latest = 1`,
      ).run(spaceId, groupId)
      updateChunkVecLatestForGroup(db, spaceId, groupId, 0)
    }
    const id = insertDocumentWithChunks(
      db,
      {
        space_id: spaceId,
        indexed_file_id: null,
        department_id: targetDeptId,
        doc_source: 'upload',
        title,
        category,
        source_path: relPath,
        file_mtime_date: mtimeDate,
        content_md: markdown,
        content_hash: contentHash,
        created_by: asText(job.created_by) || 'system',
        enabled: 1,
        chunks: preparedChunks,
      },
      now,
    )
    if (groupId) {
      db.prepare(
        `UPDATE kb_documents SET version_group_id = ?, version_label = ?, is_latest = 1 WHERE id = ?`,
      ).run(groupId, versionLabel, id)
    } else if (versionLabel) {
      db.prepare(`UPDATE kb_documents SET version_label = ? WHERE id = ?`).run(versionLabel, id)
    }
    return id
  })()

  snapshot.ownDocId = docId
  snapshot.ownDocHash = contentHash

  // 落库后再补齐缺失向量：失败时保留切块与 FTS5 全文检索，优雅降级
  let embedWarning = ''
  if (embedFn && missingIndexes.length > 0) {
    try {
      await fillMissingChunkEmbeddings(db, docId, preparedChunks, missingIndexes, embedFn)
    } catch (err: any) {
      embedWarning = `向量生成失败，已保留全文检索：${String(err?.message ?? err)}`
    }
  }

  // Stage ②：计算向量后、写 done 前的二次陈旧校验
  const stage2 = applyCheckpoint(docId, draftId)
  if (stage2 !== 'ok') return stage2

  try {
    autoTagFiles(db, { spaceId, limit: 100, now: Date.now() })
  } catch (err: any) {
    console.warn(`[auto-tag] 上传任务 #${jobId} 自动打标失败：${String(err?.message ?? err)}`)
  }
  const finalParts = [autoRaiseNotice, embedWarning].filter(Boolean)
  const finalErrorMsg = finalParts.length > 0 ? sanitizeError(finalParts.join('；')) : ''
  db.prepare(
    `UPDATE ingest_jobs
        SET status = 'done', result_doc_id = ?, result_draft_id = ?, error_msg = ?, updated_at = ?
      WHERE id = ?`,
  ).run(docId, draftId, finalErrorMsg, Date.now(), jobId)
  cancelSupersededQueuedJobs(db, targetKey, jobId)
  return 'done'
}

async function processSpaceScan(
  db: any,
  job: IngestJobRow,
  opts: ProcessNextIngestJobOptions,
  targetKey: string,
  snapshot: JobSnapshot,
): Promise<void> {
  const spaceId = asId(job.space_id)
  if (spaceId === null) throw new Error('空间扫描任务缺少空间编号')
  const callback = createNasLedgerCallback(db, {
    dataDir: opts.dataDir,
    llm: opts.llm,
    fetchImpl: opts.fetchImpl,
    secretKey: opts.secretKey,
    userName: asText(job.created_by) || 'system',
  })
  await scanSpace(db, spaceId, {
    ...(opts.parserOptions ? { parserOptions: opts.parserOptions } : {}),
    onLedgerCandidate: callback,
  })
  const finalStatus = isStale(db, Number(job.id), targetKey, snapshot)
  if (finalStatus === 'aborted') {
    getQueueState(db).dirtySet.delete(targetKey)
    return
  }
  if (finalStatus === 'stale') {
    resolveStaleJob(db, Number(job.id), targetKey)
    return
  }
  db.prepare(`UPDATE ingest_jobs SET status = 'done', error_msg = '', updated_at = ? WHERE id = ?`).run(
    Date.now(),
    Number(job.id),
  )
  cancelSupersededQueuedJobs(db, targetKey, Number(job.id))
}

async function processFileReindex(
  db: any,
  job: IngestJobRow,
  opts: ProcessNextIngestJobOptions,
  targetKey: string,
  snapshot: JobSnapshot,
): Promise<void> {
  const spaceId = asId(job.space_id)
  const relPath = asText(job.rel_path)
  if (spaceId === null) throw new Error('单文件重索引任务缺少空间编号')
  if (!relPath) throw new Error('单文件重索引任务缺少文件路径')

  const row = db
    .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
    .get(spaceId, relPath) as
    | { id: number; content_hash?: string }
    | undefined
  if (row) {
    // 保留 indexed_files 行（及 index_level_override 设定），仅清除旧缓存并标记 pending，交由 onlyRelPath 精准重扫
    if (row.content_hash) {
      db.prepare(`DELETE FROM parse_cache WHERE content_hash = ?`).run(row.content_hash)
    }
    db.prepare(`UPDATE indexed_files SET parse_status = 'pending' WHERE id = ?`).run(Number(row.id))
  }

  const callback = createNasLedgerCallback(db, {
    dataDir: opts.dataDir,
    llm: opts.llm,
    fetchImpl: opts.fetchImpl,
    secretKey: opts.secretKey,
    userName: asText(job.created_by) || 'system',
  })
  await scanSpace(db, spaceId, {
    onlyRelPath: relPath,
    ...(opts.parserOptions ? { parserOptions: opts.parserOptions } : {}),
    onLedgerCandidate: callback,
  })
  // 扫描已由本任务改写目标文档，刷新期望快照后再做陈旧校验
  snapshot.targetDoc = queryTargetDoc(db, snapshot.spaceId, '', relPath)
  const finalStatus = isStale(db, Number(job.id), targetKey, snapshot)
  if (finalStatus === 'aborted') {
    getQueueState(db).dirtySet.delete(targetKey)
    return
  }
  if (finalStatus === 'stale') {
    resolveStaleJob(db, Number(job.id), targetKey)
    return
  }
  db.prepare(`UPDATE ingest_jobs SET status = 'done', error_msg = '', updated_at = ? WHERE id = ?`).run(
    Date.now(),
    Number(job.id),
  )
  cancelSupersededQueuedJobs(db, targetKey, Number(job.id))
}

export async function processNextIngestJob(
  db: any,
  opts: ProcessNextIngestJobOptions,
): Promise<IngestJobRow | null> {
  let job: IngestJobRow | undefined
  try {
    job = db
      .prepare(
        `SELECT * FROM ingest_jobs
          WHERE status = 'queued' AND COALESCE(next_retry_at, 0) <= ?
          ORDER BY priority DESC, id ASC LIMIT 1`,
      )
      .get(Date.now()) as IngestJobRow | undefined
  } catch {
    return null
  }
  if (!job) return null

  const jobId = Number(job.id)
  try {
    db.prepare(
      `UPDATE ingest_jobs SET status = 'running', error_msg = '', updated_at = ? WHERE id = ?`,
    ).run(Date.now(), jobId)
  } catch {
    return null
  }

  const runningJob = getIngestJobRow(db, jobId) ?? job
  const targetKey = jobTargetKey(runningJob)
  const state = getQueueState(db)
  // 仅当本任务不是同目标中较旧的任务时，清除入队阶段产生的历史 dirty 标记；
  // 若存在更新的同目标排队/运行任务，则保留标记让本任务在检查点自动让位。
  try {
    const peers = cachedStatement(
      db,
      `SELECT ${JOB_TARGET_KEY_COLS} FROM ingest_jobs WHERE status IN ('queued','running') AND id != ?`,
    ).all(jobId) as Array<Partial<IngestJobRow>>
    const hasNewerPeer = peers.some(
      (peer) => Number(peer.id) > jobId && jobTargetKey(peer) === targetKey,
    )
    if (!hasNewerPeer) state.dirtySet.delete(targetKey)
  } catch {
    /* ignore */
  }
  const snapshot = captureJobSnapshot(db, runningJob, targetKey)
  state.processingJobId = jobId
  state.processingTargetKey = targetKey

  try {
    if (runningJob.job_type === 'blob_import') {
      await processBlobImport(db, runningJob, opts, targetKey, snapshot)
    } else if (runningJob.job_type === 'space_scan') {
      await processSpaceScan(db, runningJob, opts, targetKey, snapshot)
    } else if (runningJob.job_type === 'file_reindex') {
      await processFileReindex(db, runningJob, opts, targetKey, snapshot)
    } else {
      throw new Error(`不支持的入库任务类型：${String(runningJob.job_type)}`)
    }
    const finished = getIngestJobRow(db, jobId)
    if (
      finished &&
      finished.status === 'done' &&
      (runningJob.job_type === 'blob_import' || runningJob.job_type === 'file_reindex')
    ) {
      await autoSyncSectorReportsAfterScan(db, {
        spaceId: finished.space_id ?? undefined,
        dataDir: opts.dataDir,
      })
    }
    return finished
  } catch (err: any) {
    const current = getIngestJobRow(db, jobId)
    if (current && current.status !== 'cancelled') {
      const nowErr = Date.now()
      const message = sanitizeError(`入库处理失败：${String(err?.message ?? err)}`)
      if (runningJob.job_type === 'file_reindex') {
        markJobSkippedPoison(db, jobId, message, nowErr)
      } else {
        try {
          db.prepare(
            `UPDATE ingest_jobs SET status = 'failed', error_msg = ?, updated_at = ? WHERE id = ?`,
          ).run(message, nowErr, jobId)
        } catch {
          /* ignore */
        }
      }
    }
    return getIngestJobRow(db, jobId)
  } finally {
    if (state.processingJobId === jobId) {
      state.processingJobId = null
      state.processingTargetKey = null
    }
  }
}

// ==================== 后台单并发轮询循环 ====================

export function startIngestJobLoop(
  db: any,
  opts: StartIngestJobLoopOptions,
): () => void {
  try {
    // 首要步骤：自愈上次异常退出的遗留 running 任务
    resetStuckRunningJobs(db)
  } catch {
    /* ignore */
  }
  const intervalMsRaw = Number(opts?.intervalMs)
  const intervalMs =
    Number.isFinite(intervalMsRaw) && intervalMsRaw > 0 ? Math.max(10, Math.floor(intervalMsRaw)) : 1500
  let stopped = false
  let running = false
  const loopOpts: ProcessNextIngestJobOptions = {
    ...opts,
    autoRaiseOcrLimit: opts?.autoRaiseOcrLimit ?? false,
  }

  const tick = async (): Promise<void> => {
    if (stopped || running) return
    running = true
    try {
      for (;;) {
        if (stopped) break
        const job = await processNextIngestJob(db, loopOpts)
        if (!job) break
        if (job.status === 'queued' || job.status === 'running') break
        // 让出事件循环，保证前台 HTTP / 对话响应不被后台入库阻塞
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    } catch {
      /* 轮询异常不终止循环 */
    } finally {
      running = false
      if (!stopped) {
        try {
          const pending = db
            .prepare(
              `SELECT 1 FROM ingest_jobs
                WHERE status = 'queued' AND COALESCE(next_retry_at, 0) <= ?
                LIMIT 1`,
            )
            .get(Date.now())
          if (pending) {
            // 仍有排队任务：零等待续跑，但让出一轮事件循环
            setImmediate(() => {
              if (!stopped) void tick()
            })
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()
  void tick()

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
