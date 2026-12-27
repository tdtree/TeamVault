// 移出 RAG 范围后的软停用与宽限期自动清理（L2 默认 14 天，L3 默认 30 天；仅删切片/向量，保留 L1 文件索引）
import type Database from 'better-sqlite3'
import { bumpKbVectorEpoch, deleteDocument } from '../kb/db.js'

export const DAY_MS = 86_400_000
export const DEFAULT_L2_CLEANUP_DAYS = 14
export const DEFAULT_L3_CLEANUP_DAYS = 30
const DEFAULT_LOOP_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface RagCleanupPolicy {
  l2Days: number
  l3Days: number
}

export interface PendingOutOfScopeItem {
  id: number
  space_id: number
  space_name: string
  rel_path: string
  prev_level: 'text_only' | 'full_rag'
  out_of_scope_since: number
  expires_at: number
  days_left: number
  expired: boolean
  doc_count: number
}

export interface PendingOutOfScopeResult {
  policy: RagCleanupPolicy
  total: number
  expiredCount: number
  items: PendingOutOfScopeItem[]
}

function clampDays(raw: unknown, fallback: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.max(1, Math.min(365, Math.floor(n)))
}

export function readRagCleanupPolicy(db: Database.Database): RagCleanupPolicy {
  try {
    const row = db
      .prepare(`SELECT rag_cleanup_l2_days, rag_cleanup_l3_days FROM app_settings WHERE id = 1`)
      .get() as { rag_cleanup_l2_days?: number; rag_cleanup_l3_days?: number } | undefined
    return {
      l2Days: clampDays(row?.rag_cleanup_l2_days, DEFAULT_L2_CLEANUP_DAYS),
      l3Days: clampDays(row?.rag_cleanup_l3_days, DEFAULT_L3_CLEANUP_DAYS),
    }
  } catch {
    return { l2Days: DEFAULT_L2_CLEANUP_DAYS, l3Days: DEFAULT_L3_CLEANUP_DAYS }
  }
}

export function updateRagCleanupPolicy(
  db: Database.Database,
  input: { l2Days?: unknown; l3Days?: unknown },
  nowMs: number = Date.now(),
): RagCleanupPolicy {
  const cur = readRagCleanupPolicy(db)
  const l2Days = input.l2Days !== undefined ? clampDays(input.l2Days, cur.l2Days) : cur.l2Days
  const l3Days = input.l3Days !== undefined ? clampDays(input.l3Days, cur.l3Days) : cur.l3Days
  db.prepare(
    `INSERT INTO app_settings (id, rag_cleanup_l2_days, rag_cleanup_l3_days, updated_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       rag_cleanup_l2_days = excluded.rag_cleanup_l2_days,
       rag_cleanup_l3_days = excluded.rag_cleanup_l3_days,
       updated_at = excluded.updated_at`,
  ).run(l2Days, l3Days, nowMs)
  return { l2Days, l3Days }
}

export function computeCleanupDaysLeft(
  row: { out_of_scope_since?: number; out_of_scope_prev_level?: string },
  policy: RagCleanupPolicy,
  nowMs: number = Date.now(),
): number | null {
  const since = Number(row.out_of_scope_since ?? 0)
  if (!Number.isFinite(since) || since <= 0) return null
  const graceDays = row.out_of_scope_prev_level === 'full_rag' ? policy.l3Days : policy.l2Days
  const expiresAt = since + graceDays * DAY_MS
  return Math.max(0, Math.ceil((expiresAt - nowMs) / DAY_MS))
}

function findMatchingDocIds(
  db: Database.Database,
  indexedFileId: number | null,
  spaceId: number,
  relPath: string,
): number[] {
  const rows = db
    .prepare(
      `SELECT id FROM kb_documents
       WHERE (? IS NOT NULL AND ? > 0 AND indexed_file_id = ?)
          OR (space_id = ? AND source_path = ?)`,
    )
    .all(indexedFileId, indexedFileId, indexedFileId, spaceId, relPath) as Array<{ id: number }>
  const out = new Set<number>()
  for (const r of rows) out.add(Number(r.id))
  return Array.from(out)
}

// 判定某文件历史 RAG 产物是否属于 L3（含向量或 OCR 页），决定 30 天还是 14 天宽限期
function inferPrevRagLevel(
  db: Database.Database,
  indexedFileId: number | null,
  docIds: number[],
  hintLevel?: string | null,
): 'text_only' | 'full_rag' {
  if (hintLevel === 'full_rag') return 'full_rag'
  if (indexedFileId && indexedFileId > 0) {
    try {
      const f = db
        .prepare(`SELECT ocr_pages_used, out_of_scope_prev_level FROM indexed_files WHERE id = ?`)
        .get(indexedFileId) as { ocr_pages_used?: number; out_of_scope_prev_level?: string } | undefined
      if (f?.out_of_scope_prev_level === 'full_rag') return 'full_rag'
      if (Number(f?.ocr_pages_used ?? 0) > 0) return 'full_rag'
    } catch {
      /* ignore */
    }
  }
  if (docIds.length > 0) {
    try {
      const placeholders = docIds.map(() => '?').join(', ')
      const hit = db
        .prepare(
          `SELECT 1 FROM kb_chunks WHERE doc_id IN (${placeholders}) AND embedding IS NOT NULL LIMIT 1`,
        )
        .get(...docIds)
      if (hit) return 'full_rag'
    } catch {
      /* ignore */
    }
  }
  return 'text_only'
}

// 移出 RAG 范围：立即置 kb_documents.enabled = 0（问答/搜索立刻排除），保留旧切片与向量直到宽限期到期
export function markFileOutOfScope(
  db: Database.Database,
  input: {
    indexedFileId: number | null
    spaceId: number
    relPath: string
    prevLevel?: string | null
    nowMs?: number
  },
): boolean {
  const nowMs = input.nowMs ?? Date.now()
  const fid = input.indexedFileId && input.indexedFileId > 0 ? input.indexedFileId : null
  const docIds = findMatchingDocIds(db, fid, input.spaceId, input.relPath)
  if (docIds.length === 0) {
    if (fid) {
      db.prepare(
        `UPDATE indexed_files SET out_of_scope_since = 0, out_of_scope_prev_level = '' WHERE id = ? AND out_of_scope_since != 0`,
      ).run(fid)
    }
    return false
  }
  const prevLevel = inferPrevRagLevel(db, fid, docIds, input.prevLevel)
  const placeholders = docIds.map(() => '?').join(', ')
  db.prepare(`UPDATE kb_documents SET enabled = 0 WHERE id IN (${placeholders}) AND enabled != 0`).run(...docIds)
  if (fid) {
    db.prepare(
      `UPDATE indexed_files
       SET out_of_scope_since = CASE WHEN out_of_scope_since > 0 THEN out_of_scope_since ELSE ? END,
           out_of_scope_prev_level = CASE WHEN out_of_scope_prev_level = 'full_rag' THEN 'full_rag' ELSE ? END
       WHERE id = ?`,
    ).run(nowMs, prevLevel, fid)
  } else {
    db.prepare(
      `UPDATE indexed_files
       SET out_of_scope_since = CASE WHEN out_of_scope_since > 0 THEN out_of_scope_since ELSE ? END,
           out_of_scope_prev_level = CASE WHEN out_of_scope_prev_level = 'full_rag' THEN 'full_rag' ELSE ? END
       WHERE space_id = ? AND rel_path = ?`,
    ).run(nowMs, prevLevel, input.spaceId, input.relPath)
  }
  bumpKbVectorEpoch(db)
  return true
}

// 宽限期内重新纳入 RAG：恢复 kb_documents.enabled = 1 并清零倒计时（0 重解析/重向量成本）
export function restoreFileInScope(
  db: Database.Database,
  input: {
    indexedFileId: number | null
    spaceId: number
    relPath: string
  },
): number {
  const fid = input.indexedFileId && input.indexedFileId > 0 ? input.indexedFileId : null
  const docIds = findMatchingDocIds(db, fid, input.spaceId, input.relPath)
  if (fid) {
    db.prepare(
      `UPDATE indexed_files SET out_of_scope_since = 0, out_of_scope_prev_level = '' WHERE id = ?`,
    ).run(fid)
  } else {
    db.prepare(
      `UPDATE indexed_files SET out_of_scope_since = 0, out_of_scope_prev_level = '' WHERE space_id = ? AND rel_path = ?`,
    ).run(input.spaceId, input.relPath)
  }
  if (docIds.length === 0) return 0
  const placeholders = docIds.map(() => '?').join(', ')
  const res = db
    .prepare(`UPDATE kb_documents SET enabled = 1 WHERE id IN (${placeholders}) AND enabled != 1`)
    .run(...docIds)
  if (Number(res.changes ?? 0) > 0) bumpKbVectorEpoch(db)
  return Number(res.changes ?? 0)
}

export function listPendingOutOfScopeRag(
  db: Database.Database,
  opts: { spaceId?: number; nowMs?: number; limit?: number } = {},
): PendingOutOfScopeResult {
  const nowMs = opts.nowMs ?? Date.now()
  const policy = readRagCleanupPolicy(db)
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit ?? 200))))
  const where = ['f.out_of_scope_since > 0']
  const params: Array<number | string> = []
  if (opts.spaceId && Number.isInteger(opts.spaceId) && opts.spaceId > 0) {
    where.push('f.space_id = ?')
    params.push(opts.spaceId)
  }
  const whereSql = where.join(' AND ')
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM indexed_files f WHERE ${whereSql}`)
    .get(...params) as { cnt?: number } | undefined
  const total = Number(totalRow?.cnt ?? 0)
  const l2Cutoff = nowMs - policy.l2Days * DAY_MS
  const l3Cutoff = nowMs - policy.l3Days * DAY_MS
  const expiredRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM indexed_files f
       WHERE ${whereSql}
         AND (
           (f.out_of_scope_prev_level = 'full_rag' AND f.out_of_scope_since <= ?)
           OR (f.out_of_scope_prev_level != 'full_rag' AND f.out_of_scope_since <= ?)
         )`,
    )
    .get(...params, l3Cutoff, l2Cutoff) as { cnt?: number } | undefined
  const expiredCount = Number(expiredRow?.cnt ?? 0)

  const rows = db
    .prepare(
      `SELECT f.id, f.space_id, s.name AS space_name, f.rel_path,
              f.out_of_scope_since, f.out_of_scope_prev_level,
              (SELECT COUNT(*) FROM kb_documents d
                WHERE d.indexed_file_id = f.id OR (d.space_id = f.space_id AND d.source_path = f.rel_path)
              ) AS doc_count
       FROM indexed_files f
       LEFT JOIN mount_spaces s ON s.id = f.space_id
       WHERE ${whereSql}
       ORDER BY f.out_of_scope_since ASC, f.id ASC
       LIMIT ?`,
    )
    .all(...params, limit) as Array<{
    id: number
    space_id: number
    space_name?: string
    rel_path: string
    out_of_scope_since: number
    out_of_scope_prev_level: string
    doc_count: number
  }>

  const items: PendingOutOfScopeItem[] = rows.map((r) => {
    const prevLevel: 'text_only' | 'full_rag' =
      r.out_of_scope_prev_level === 'full_rag' ? 'full_rag' : 'text_only'
    const graceDays = prevLevel === 'full_rag' ? policy.l3Days : policy.l2Days
    const since = Number(r.out_of_scope_since)
    const expiresAt = since + graceDays * DAY_MS
    const daysLeft = Math.max(0, Math.ceil((expiresAt - nowMs) / DAY_MS))
    return {
      id: Number(r.id),
      space_id: Number(r.space_id),
      space_name: String(r.space_name ?? ''),
      rel_path: String(r.rel_path ?? ''),
      prev_level: prevLevel,
      out_of_scope_since: since,
      expires_at: expiresAt,
      days_left: daysLeft,
      expired: nowMs >= expiresAt,
      doc_count: Number(r.doc_count ?? 0),
    }
  })
  return { policy, total, expiredCount, items }
}

// 物理清除已过宽限期的 RAG 产物（kb_documents/chunks/fts/vec），绝不删除 indexed_files（L1 元数据）
export function purgeExpiredOutOfScopeRag(
  db: Database.Database,
  opts: { spaceId?: number; nowMs?: number; includeNotExpired?: boolean } = {},
): { purgedFiles: number; purgedDocs: number; policy: RagCleanupPolicy } {
  const nowMs = opts.nowMs ?? Date.now()
  const policy = readRagCleanupPolicy(db)
  const l2Cutoff = nowMs - policy.l2Days * DAY_MS
  const l3Cutoff = nowMs - policy.l3Days * DAY_MS
  const where = ['out_of_scope_since > 0']
  const params: Array<number | string> = []
  if (opts.spaceId && Number.isInteger(opts.spaceId) && opts.spaceId > 0) {
    where.push('space_id = ?')
    params.push(opts.spaceId)
  }
  if (!opts.includeNotExpired) {
    where.push(
      `((out_of_scope_prev_level = 'full_rag' AND out_of_scope_since <= ?) OR (out_of_scope_prev_level != 'full_rag' AND out_of_scope_since <= ?))`,
    )
    params.push(l3Cutoff, l2Cutoff)
  }
  const whereSql = where.join(' AND ')

  let purgedFiles = 0
  let purgedDocs = 0
  for (;;) {
    const batch = db
      .prepare(
        `SELECT id, space_id, rel_path FROM indexed_files
         WHERE ${whereSql}
         ORDER BY out_of_scope_since ASC, id ASC
         LIMIT 200`,
      )
      .all(...params) as Array<{ id: number; space_id: number; rel_path: string }>
    if (batch.length === 0) break
    for (const row of batch) {
      const fid = Number(row.id)
      const docIds = findMatchingDocIds(db, fid, Number(row.space_id), String(row.rel_path ?? ''))
      for (const docId of docIds) {
        deleteDocument(db, docId)
        purgedDocs++
      }
      db.prepare(
        `UPDATE indexed_files
         SET out_of_scope_since = 0, out_of_scope_prev_level = '',
             parse_status = CASE WHEN effective_index_level = 'meta_only' THEN 'meta_only' ELSE parse_status END
         WHERE id = ?`,
      ).run(fid)
      purgedFiles++
    }
  }
  return { purgedFiles, purgedDocs, policy }
}

export function startRagCleanupLoop(
  db: Database.Database,
  opts: { intervalMs?: number } = {},
): () => void {
  const intervalMs =
    typeof opts.intervalMs === 'number' && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
      ? opts.intervalMs
      : DEFAULT_LOOP_INTERVAL_MS
  let stopped = false
  const tick = (): void => {
    if (stopped) return
    try {
      const res = purgeExpiredOutOfScopeRag(db)
      if (res.purgedFiles > 0) {
        console.log(
          `[TeamVault] 超期 RAG 自动清理完成：处理 ${res.purgedFiles} 个文件，清除 ${res.purgedDocs} 份旧索引（保留文件搜索元数据）`,
        )
      }
    } catch (err: any) {
      console.warn(`[TeamVault] 超期 RAG 自动清理异常：${String(err?.message ?? err)}`)
    }
  }
  // 延迟 60 秒做首次检查，避免拖慢启动
  const bootTimer = setTimeout(tick, 60_000)
  ;(bootTimer as any).unref?.()
  const timer = setInterval(tick, intervalMs)
  ;(timer as any).unref?.()
  return () => {
    stopped = true
    clearTimeout(bootTimer)
    clearInterval(timer)
  }
}
