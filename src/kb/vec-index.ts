// sqlite-vec 向量索引管理：封装 vec0 虚拟表的加载、维度迁移、增量同步与 Top-K KNN 召回
import type Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { float32ToBlob } from './vector.js'

export type Db = Database.Database

export interface VecSearchOptions {
  queryVec: Float32Array
  spaceIds: number[]
  allowedDeptIds?: number[] | null
  includeHistorical: boolean
  limit: number
}

export interface VecSearchHit {
  chunk_id: number
  score: number
}

const SYNC_BATCH_SIZE = 200

const vecLoaded = new WeakMap<object, boolean>()
const vecDimCache = new WeakMap<object, number>()
const syncedEpochMap = new WeakMap<object, number>()
let loadWarned = false

function normalizeIds(ids: number[] | undefined): number[] {
  if (!Array.isArray(ids)) return []
  const set = new Set<number>()
  for (const raw of ids) {
    const n = Number(raw)
    if (Number.isInteger(n) && n > 0) set.add(n)
  }
  return Array.from(set).sort((a, b) => a - b)
}

function normalizeDeptId(raw: number | null | undefined): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : 0
}

function toBigIntId(n: number): bigint {
  return BigInt(Math.trunc(n))
}

function ensureVecMetaTable(db: Db): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS kb_vec_meta (
       id INTEGER PRIMARY KEY CHECK(id = 1),
       embed_dim INTEGER NOT NULL DEFAULT 0,
       updated_at INTEGER NOT NULL DEFAULT 0
     )`,
  )
}

function vecTableExists(db: Db): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kb_chunk_vec' LIMIT 1`)
    .get() as { ok?: number } | undefined
  return Boolean(row)
}

export function loadSqliteVec(db: Db): boolean {
  const cached = vecLoaded.get(db)
  if (cached !== undefined) return cached
  try {
    sqliteVec.load(db)
    vecLoaded.set(db, true)
    return true
  } catch (err: any) {
    vecLoaded.set(db, false)
    if (!loadWarned) {
      loadWarned = true
      console.warn(`[sqlite-vec] 扩展加载失败，将退回无缓存流式向量扫描：${String(err?.message ?? err)}`)
    }
    return false
  }
}

export function isSqliteVecLoaded(db: Db): boolean {
  return loadSqliteVec(db)
}

export function invalidateChunkVecSync(db?: Db): void {
  if (db && typeof db === 'object') {
    syncedEpochMap.delete(db)
    vecDimCache.delete(db)
  }
}

export function getChunkVecDim(db: Db): number {
  if (!isSqliteVecLoaded(db)) return 0
  const cached = vecDimCache.get(db)
  if (cached !== undefined && cached > 0) return cached
  if (!vecTableExists(db)) return 0
  try {
    ensureVecMetaTable(db)
    const row = db.prepare(`SELECT embed_dim FROM kb_vec_meta WHERE id = 1`).get() as
      | { embed_dim?: number }
      | undefined
    const dim = Number(row?.embed_dim ?? 0)
    if (Number.isInteger(dim) && dim > 0) {
      vecDimCache.set(db, dim)
      return dim
    }
  } catch {
    /* ignore */
  }
  return 0
}

export function recreateChunkVecTable(db: Db, dim: number): boolean {
  const cleanDim = Math.floor(Number(dim))
  if (!Number.isInteger(cleanDim) || cleanDim <= 0) return false
  if (!isSqliteVecLoaded(db)) return false
  ensureVecMetaTable(db)
  db.exec(`DROP TABLE IF EXISTS kb_chunk_vec`)
  db.exec(
    `CREATE VIRTUAL TABLE kb_chunk_vec USING vec0(
       chunk_id integer primary key,
       space_id integer,
       dept_id integer,
       is_latest integer,
       embedding float[${cleanDim}] distance_metric=cosine
     )`,
  )
  db.prepare(
    `INSERT OR REPLACE INTO kb_vec_meta (id, embed_dim, updated_at) VALUES (1, ?, ?)`,
  ).run(cleanDim, Date.now())
  vecDimCache.set(db, cleanDim)
  syncedEpochMap.delete(db)
  return true
}

function ensureChunkVecForDim(db: Db, dim: number, excludeChunkId = 0): boolean {
  if (!isSqliteVecLoaded(db)) return false
  const cleanDim = Math.floor(Number(dim))
  if (!Number.isInteger(cleanDim) || cleanDim <= 0) return false
  const currentDim = getChunkVecDim(db)
  if (currentDim === cleanDim && vecTableExists(db)) return true
  if (currentDim === 0 || !vecTableExists(db)) {
    return recreateChunkVecTable(db, cleanDim)
  }
  // 仅当旧维度已无任何存活切片时才自动重建；混存场景保留现有表待 reindex 处理
  const stillExists = db
    .prepare(
      `SELECT 1 AS ok FROM kb_chunks
       WHERE embedding IS NOT NULL AND embed_dim = ? AND id != ?
       LIMIT 1`,
    )
    .get(currentDim, excludeChunkId) as { ok?: number } | undefined
  if (stillExists) return false
  return recreateChunkVecTable(db, cleanDim)
}

function extractVecBytes(blob: Uint8Array, dim: number): Buffer | null {
  const need = dim * 4
  if (need <= 0 || blob.byteLength < need) return null
  if (Buffer.isBuffer(blob) && blob.byteLength === need) return blob
  return Buffer.from(blob.buffer, blob.byteOffset, need)
}

export function upsertChunkVec(
  db: Db,
  input: {
    chunkId: number
    spaceId: number
    deptId?: number | null
    isLatest?: number
    blob: Uint8Array | null
    dim: number
  },
): void {
  if (!isSqliteVecLoaded(db)) return
  const chunkId = Number(input.chunkId)
  if (!Number.isInteger(chunkId) || chunkId <= 0) return
  if (!input.blob || input.dim <= 0) {
    deleteChunkVecById(db, chunkId)
    return
  }
  const vecBytes = extractVecBytes(input.blob, input.dim)
  if (!vecBytes) return
  if (!ensureChunkVecForDim(db, input.dim, chunkId)) return
  try {
    const rid = toBigIntId(chunkId)
    db.prepare(`DELETE FROM kb_chunk_vec WHERE chunk_id = ?`).run(rid)
    db.prepare(
      `INSERT INTO kb_chunk_vec (chunk_id, space_id, dept_id, is_latest, embedding)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      rid,
      toBigIntId(Number(input.spaceId) || 0),
      toBigIntId(normalizeDeptId(input.deptId)),
      toBigIntId(input.isLatest === 0 ? 0 : 1),
      vecBytes,
    )
  } catch {
    /* 索引写入失败不影响主表落库，后续检索会自动补同步 */
    syncedEpochMap.delete(db)
  }
}

export function deleteChunkVecById(db: Db, chunkId: number): void {
  if (!isSqliteVecLoaded(db) || !vecTableExists(db)) return
  try {
    db.prepare(`DELETE FROM kb_chunk_vec WHERE chunk_id = ?`).run(toBigIntId(chunkId))
  } catch {
    syncedEpochMap.delete(db)
  }
}

export function deleteChunkVecByDoc(db: Db, docId: number): void {
  deleteChunkVecByDocs(db, [docId])
}

export function deleteChunkVecByDocs(db: Db, docIds: number[]): void {
  if (!docIds.length || !isSqliteVecLoaded(db) || !vecTableExists(db)) return
  try {
    const json = JSON.stringify(docIds)
    const ids = db
      .prepare(`SELECT id FROM kb_chunks WHERE doc_id IN (SELECT value FROM json_each(?))`)
      .all(json) as Array<{ id: number }>
    if (ids.length === 0) return
    const del = db.prepare(`DELETE FROM kb_chunk_vec WHERE chunk_id = ?`)
    for (const r of ids) del.run(toBigIntId(Number(r.id)))
  } catch {
    syncedEpochMap.delete(db)
  }
}

export function updateChunkVecMetaByDoc(db: Db, docId: number, spaceId: number, deptId: number | null | undefined): void {
  if (!isSqliteVecLoaded(db) || !vecTableExists(db)) return
  try {
    const ids = db.prepare(`SELECT id FROM kb_chunks WHERE doc_id = ?`).all(docId) as Array<{ id: number }>
    if (ids.length === 0) return
    const upd = db.prepare(`UPDATE kb_chunk_vec SET space_id = ?, dept_id = ? WHERE chunk_id = ?`)
    const sid = toBigIntId(spaceId)
    const did = toBigIntId(normalizeDeptId(deptId))
    for (const r of ids) upd.run(sid, did, toBigIntId(Number(r.id)))
  } catch {
    syncedEpochMap.delete(db)
  }
}

export function updateChunkVecLatestByDoc(db: Db, docId: number, isLatest: number): void {
  if (!isSqliteVecLoaded(db) || !vecTableExists(db)) return
  try {
    const ids = db.prepare(`SELECT id FROM kb_chunks WHERE doc_id = ?`).all(docId) as Array<{ id: number }>
    if (ids.length === 0) return
    const upd = db.prepare(`UPDATE kb_chunk_vec SET is_latest = ? WHERE chunk_id = ?`)
    const flag = toBigIntId(isLatest === 0 ? 0 : 1)
    for (const r of ids) upd.run(flag, toBigIntId(Number(r.id)))
  } catch {
    syncedEpochMap.delete(db)
  }
}

export function updateChunkVecLatestForGroup(db: Db, spaceId: number, groupId: string, isLatest: number): void {
  if (!isSqliteVecLoaded(db) || !vecTableExists(db) || !groupId) return
  try {
    const ids = db
      .prepare(
        `SELECT c.id FROM kb_chunks c
         JOIN kb_documents d ON d.id = c.doc_id
         WHERE d.space_id = ? AND d.version_group_id = ?`,
      )
      .all(spaceId, groupId) as Array<{ id: number }>
    if (ids.length === 0) return
    const upd = db.prepare(`UPDATE kb_chunk_vec SET is_latest = ? WHERE chunk_id = ?`)
    const flag = toBigIntId(isLatest === 0 ? 0 : 1)
    for (const r of ids) upd.run(flag, toBigIntId(Number(r.id)))
  } catch {
    syncedEpochMap.delete(db)
  }
}

export function updateChunkVecDeptForNasSpace(db: Db, spaceId: number, deptId: number | null | undefined): void {
  if (!isSqliteVecLoaded(db) || !vecTableExists(db)) return
  try {
    const ids = db
      .prepare(
        `SELECT c.id FROM kb_chunks c
         JOIN kb_documents d ON d.id = c.doc_id
         WHERE d.space_id = ? AND (d.indexed_file_id IS NOT NULL OR d.doc_source = 'nas')`,
      )
      .all(spaceId) as Array<{ id: number }>
    if (ids.length === 0) return
    const upd = db.prepare(`UPDATE kb_chunk_vec SET dept_id = ? WHERE chunk_id = ?`)
    const did = toBigIntId(normalizeDeptId(deptId))
    for (const r of ids) upd.run(did, toBigIntId(Number(r.id)))
  } catch {
    syncedEpochMap.delete(db)
  }
}

// 按游标分批将 kb_chunks 中同维度向量全量重建进 kb_chunk_vec（内存恒定为单批 200 行）
export function rebuildChunkVec(db: Db, dim: number): number {
  if (!isSqliteVecLoaded(db)) return 0
  const cleanDim = Math.floor(Number(dim))
  if (!Number.isInteger(cleanDim) || cleanDim <= 0) return 0
  if (!recreateChunkVecTable(db, cleanDim)) return 0

  const selectBatch = db.prepare(
    `SELECT c.id AS chunk_id, c.space_id, d.department_id, d.is_latest, c.embedding, c.embed_dim
     FROM kb_chunks c
     JOIN kb_documents d ON d.id = c.doc_id
     WHERE c.id > ? AND c.embedding IS NOT NULL AND c.embed_dim = ?
     ORDER BY c.id ASC
     LIMIT ?`,
  )
  const insertStmt = db.prepare(
    `INSERT INTO kb_chunk_vec (chunk_id, space_id, dept_id, is_latest, embedding)
     VALUES (?, ?, ?, ?, ?)`,
  )
  const writeBatch = db.transaction(
    (rows: Array<{ chunk_id: number; space_id: number; department_id: number | null; is_latest: number; bytes: Buffer }>) => {
      for (const r of rows) {
        insertStmt.run(
          toBigIntId(r.chunk_id),
          toBigIntId(r.space_id),
          toBigIntId(normalizeDeptId(r.department_id)),
          toBigIntId(r.is_latest === 0 ? 0 : 1),
          r.bytes,
        )
      }
    },
  )

  let cursor = 0
  let total = 0
  while (true) {
    const rows = selectBatch.all(cursor, cleanDim, SYNC_BATCH_SIZE) as Array<{
      chunk_id: number
      space_id: number
      department_id: number | null
      is_latest: number
      embedding: Buffer | Uint8Array | null
      embed_dim: number
    }>
    if (rows.length === 0) break
    cursor = Number(rows[rows.length - 1].chunk_id)
    const batch: Array<{ chunk_id: number; space_id: number; department_id: number | null; is_latest: number; bytes: Buffer }> = []
    for (const r of rows) {
      if (!r.embedding) continue
      const bytes = extractVecBytes(r.embedding, cleanDim)
      if (!bytes) continue
      batch.push({
        chunk_id: Number(r.chunk_id),
        space_id: Number(r.space_id),
        department_id: r.department_id ?? null,
        is_latest: Number(r.is_latest ?? 1),
        bytes,
      })
    }
    if (batch.length > 0) {
      writeBatch(batch)
      total += batch.length
    }
  }
  return total
}

export function ensureChunkEmbedIndexes(db: Db): void {
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_kb_chunks_embed_dim
       ON kb_chunks(embed_dim, id)
       WHERE embedding IS NOT NULL AND embed_dim > 0;
     CREATE INDEX IF NOT EXISTS idx_kb_chunks_space_embed
       ON kb_chunks(space_id, embed_dim)
       WHERE embedding IS NOT NULL AND embed_dim > 0;`,
  )
}

export function hasChunkEmbedIndexes(db: Db): boolean {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'index' AND tbl_name = 'kb_chunks'
         AND name IN ('idx_kb_chunks_embed_dim', 'idx_kb_chunks_space_embed')`,
    )
    .all() as Array<{ name: string }>
  return rows.length === 2
}

// 异步分批重建：批间让出事件循环，供离线预热脚本低扰动执行
export async function rebuildChunkVecAsync(
  db: Db,
  dim: number,
  opts: { batchSize?: number; onProgress?: (synced: number, cursor: number) => void } = {},
): Promise<number> {
  if (!isSqliteVecLoaded(db)) return 0
  const cleanDim = Math.floor(Number(dim))
  if (!Number.isInteger(cleanDim) || cleanDim <= 0) return 0
  if (!recreateChunkVecTable(db, cleanDim)) return 0

  const batchSize = Math.max(50, Math.min(2000, Math.floor(Number(opts.batchSize) || SYNC_BATCH_SIZE)))
  const selectBatch = db.prepare(
    `SELECT c.id AS chunk_id, c.space_id, d.department_id, d.is_latest, c.embedding, c.embed_dim
     FROM kb_chunks c
     JOIN kb_documents d ON d.id = c.doc_id
     WHERE c.id > ? AND c.embedding IS NOT NULL AND c.embed_dim = ?
     ORDER BY c.id ASC
     LIMIT ?`,
  )
  const insertStmt = db.prepare(
    `INSERT INTO kb_chunk_vec (chunk_id, space_id, dept_id, is_latest, embedding)
     VALUES (?, ?, ?, ?, ?)`,
  )
  const writeBatch = db.transaction(
    (rows: Array<{ chunk_id: number; space_id: number; department_id: number | null; is_latest: number; bytes: Buffer }>) => {
      for (const r of rows) {
        insertStmt.run(
          toBigIntId(r.chunk_id),
          toBigIntId(r.space_id),
          toBigIntId(normalizeDeptId(r.department_id)),
          toBigIntId(r.is_latest === 0 ? 0 : 1),
          r.bytes,
        )
      }
    },
  )

  let cursor = 0
  let total = 0
  while (true) {
    const rows = selectBatch.all(cursor, cleanDim, batchSize) as Array<{
      chunk_id: number
      space_id: number
      department_id: number | null
      is_latest: number
      embedding: Buffer | Uint8Array | null
      embed_dim: number
    }>
    if (rows.length === 0) break
    cursor = Number(rows[rows.length - 1].chunk_id)
    const batch: Array<{ chunk_id: number; space_id: number; department_id: number | null; is_latest: number; bytes: Buffer }> = []
    for (const r of rows) {
      if (!r.embedding) continue
      const bytes = extractVecBytes(r.embedding, cleanDim)
      if (!bytes) continue
      batch.push({
        chunk_id: Number(r.chunk_id),
        space_id: Number(r.space_id),
        department_id: r.department_id ?? null,
        is_latest: Number(r.is_latest ?? 1),
        bytes,
      })
    }
    if (batch.length > 0) {
      writeBatch(batch)
      total += batch.length
      opts.onProgress?.(total, cursor)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return total
}

// 检索前惰性检查：若旧库升级或索引行数不一致则按 200 行游标补齐（同纪元只检查一次）
export function syncChunkVecIfNeeded(db: Db, epoch: number, expectedDim: number): boolean {
  if (!isSqliteVecLoaded(db)) return false
  if (expectedDim <= 0) return false
  if (syncedEpochMap.get(db) === epoch && getChunkVecDim(db) === expectedDim && vecTableExists(db)) {
    return true
  }
  const currentDim = getChunkVecDim(db)
  if (currentDim === expectedDim && vecTableExists(db)) {
    const vecCount = Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM kb_chunk_vec`).get() as { c?: number } | undefined)?.c ?? 0,
    )
    const srcCount = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM kb_chunks WHERE embedding IS NOT NULL AND embed_dim = ?`,
          )
          .get(expectedDim) as { c?: number } | undefined
      )?.c ?? 0,
    )
    if (vecCount === srcCount) {
      syncedEpochMap.set(db, epoch)
      return true
    }
  }
  rebuildChunkVec(db, expectedDim)
  syncedEpochMap.set(db, epoch)
  return getChunkVecDim(db) === expectedDim
}

export function searchChunkVec(
  db: Db,
  epoch: number,
  opts: VecSearchOptions,
): VecSearchHit[] | null {
  if (!isSqliteVecLoaded(db)) return null
  const spaceIds = normalizeIds(opts.spaceIds)
  if (spaceIds.length === 0) return []
  const dim = opts.queryVec.length
  if (dim <= 0) return []
  if (!syncChunkVecIfNeeded(db, epoch, dim)) return null

  const k = Math.min(200, Math.max(1, Math.floor(Number(opts.limit) || 20)))
  const where: string[] = [
    `embedding MATCH ?`,
    `space_id IN (${spaceIds.map(() => '?').join(', ')})`,
  ]
  const params: Array<Buffer | bigint> = [float32ToBlob(opts.queryVec), ...spaceIds.map(toBigIntId)]

  if (Array.isArray(opts.allowedDeptIds)) {
    const dIds = normalizeIds(opts.allowedDeptIds)
    if (dIds.length === 0) {
      where.push(`dept_id = 0`)
    } else {
      const allowed = [0, ...dIds]
      where.push(`dept_id IN (${allowed.map(() => '?').join(', ')})`)
      params.push(...allowed.map(toBigIntId))
    }
  }
  if (!opts.includeHistorical) {
    where.push(`is_latest = 1`)
  }
  where.push(`k = ?`)
  params.push(toBigIntId(k))

  const sql = `SELECT chunk_id, distance
               FROM kb_chunk_vec
               WHERE ${where.join(' AND ')}
               ORDER BY distance`
  const rows = db.prepare(sql).all(...params) as Array<{ chunk_id: number | bigint; distance: number | null }>
  const hits: VecSearchHit[] = []
  for (const row of rows) {
    if (row.distance === null || row.distance === undefined) continue
    const dist = Number(row.distance)
    if (!Number.isFinite(dist)) continue
    const score = 1 - dist
    if (!Number.isFinite(score)) continue
    hits.push({ chunk_id: Number(row.chunk_id), score })
  }
  hits.sort((a, b) => b.score - a.score || a.chunk_id - b.chunk_id)
  return hits.slice(0, k)
}
