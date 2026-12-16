// 混合检索：空间前置过滤 + FTS5/向量 RRF 融合 + 相邻切片 ±1 窗口扩展
import type Database from 'better-sqlite3'
import { endianness } from 'node:os'
import { LruCache } from '../perf/lru-cache.js'
import { cachedStatement, searchFts } from './db.js'
import { dotProduct, toFloat32Normalized } from './vector.js'

export type Db = Database.Database

export interface HybridSearchOptions {
  query: string
  allowedSpaceIds: number[]
  limit?: number
  ftsLimit?: number
  vectorLimit?: number
  rrfK?: number
  expandWindow?: boolean
  maxExpandedChars?: number
  queryVector?: number[] | Float32Array
}

export interface HybridHit {
  chunk_id: number
  doc_id: number
  space_id: number
  chunk_index: number
  heading_path: string
  page_hint: string
  source_path: string
  file_mtime_date: string
  content: string
  expanded_context: string
  score: number
  ftsRank: number | null
  vecRank: number | null
}

const DEFAULT_LIMIT = 6
const DEFAULT_FTS_LIMIT = 20
const DEFAULT_VECTOR_LIMIT = 20
const DEFAULT_RRF_K = 60
const DEFAULT_MAX_EXPANDED_CHARS = 1400
const VECTOR_CACHE_TTL_MS = 15 * 60 * 1000
const IS_LITTLE_ENDIAN = endianness() === 'LE'

interface CachedVector {
  chunk_id: number
  space_id: number
  dim: number
  vec: Float32Array
}

interface ChunkMetaRow {
  chunk_id: number
  doc_id: number
  space_id: number
  chunk_index: number
  heading_path: string
  page_hint: string
  content: string
  source_path: string
  file_mtime_date: string
}

interface NeighborRow {
  chunk_id: number
  doc_id: number
  chunk_index: number
  heading_path: string
  content: string
}

// 15 分钟闲置淘汰的向量缓存（key 带写操作版本号，任何写入后自动失效重载）
const vectorCache = new LruCache<string, CachedVector[]>(24, VECTOR_CACHE_TTL_MS)

export function clearHybridVectorCache(): void {
  vectorCache.clear()
}

function normalizeSpaceIds(ids: number[] | undefined): number[] {
  if (!Array.isArray(ids)) return []
  const set = new Set<number>()
  for (const raw of ids) {
    const n = Number(raw)
    if (Number.isInteger(n) && n > 0) set.add(n)
  }
  return Array.from(set).sort((a, b) => a - b)
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function blobToFloat32(blob: Uint8Array, embedDim: number): Float32Array {
  const byteDim = Math.floor(blob.byteLength / 4)
  const dim = Number.isFinite(embedDim) && embedDim > 0 ? Math.min(Math.floor(embedDim), byteDim) : byteDim
  if (dim <= 0) return new Float32Array(0)
  const out = new Float32Array(dim)
  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(out.buffer).set(blob.subarray(0, dim * 4))
  } else {
    const view = new DataView(blob.buffer, blob.byteOffset, dim * 4)
    for (let i = 0; i < dim; i++) out[i] = view.getFloat32(i * 4, true)
  }
  return out
}

function getTotalChanges(db: Db): number {
  const row = cachedStatement(db, `SELECT total_changes() AS c`).get() as { c: number } | undefined
  return Number(row?.c ?? 0)
}

function loadSpaceVectors(db: Db, spaceIds: number[]): CachedVector[] {
  const version = getTotalChanges(db)
  const cacheKey = `${version}:${spaceIds.join(',')}`
  const cached = vectorCache.get(cacheKey)
  if (cached) {
    // 命中后刷新为新的 15 分钟闲置（滑动过期）
    vectorCache.set(cacheKey, cached)
    return cached
  }

  const sql = `SELECT id AS chunk_id, space_id, embedding, embed_dim
               FROM kb_chunks
               WHERE space_id IN (${spaceIds.map(() => '?').join(', ')})
                 AND embedding IS NOT NULL
                 AND embed_dim > 0`
  const rows = cachedStatement(db, sql).all(...spaceIds) as Array<{
    chunk_id: number
    space_id: number
    embedding: Buffer | Uint8Array
    embed_dim: number
  }>

  const vectors: CachedVector[] = []
  for (const row of rows) {
    if (!row.embedding) continue
    const raw = blobToFloat32(row.embedding, Number(row.embed_dim))
    if (raw.length === 0) continue
    vectors.push({
      chunk_id: Number(row.chunk_id),
      space_id: Number(row.space_id),
      dim: raw.length,
      vec: toFloat32Normalized(raw),
    })
  }
  vectorCache.set(cacheKey, vectors)
  return vectors
}

function vectorRecall(
  queryVec: Float32Array,
  vectors: CachedVector[],
  limit: number,
): Array<{ chunk_id: number; score: number }> {
  const qLen = queryVec.length
  const scored: Array<{ chunk_id: number; score: number }> = []
  for (let i = 0; i < vectors.length; i++) {
    const v = vectors[i]
    if (v.dim !== qLen) continue
    const score = dotProduct(queryVec, v.vec)
    if (!Number.isFinite(score)) continue
    scored.push({ chunk_id: v.chunk_id, score })
  }
  scored.sort((a, b) => b.score - a.score || a.chunk_id - b.chunk_id)
  return scored.slice(0, limit)
}

export function hybridSearch(db: Db, opts: HybridSearchOptions): HybridHit[] {
  const spaceIds = normalizeSpaceIds(opts?.allowedSpaceIds)
  if (spaceIds.length === 0) return []

  const query = (opts?.query ?? '').trim()
  const limit = clampInt(opts?.limit, DEFAULT_LIMIT, 1, 100)
  const ftsLimit = clampInt(opts?.ftsLimit, DEFAULT_FTS_LIMIT, 1, 200)
  const vectorLimit = clampInt(opts?.vectorLimit, DEFAULT_VECTOR_LIMIT, 1, 200)
  const rrfK = clampInt(opts?.rrfK, DEFAULT_RRF_K, 1, 10000)
  const expandWindow = opts?.expandWindow !== false
  const maxExpandedChars = clampInt(
    opts?.maxExpandedChars,
    DEFAULT_MAX_EXPANDED_CHARS,
    1,
    100000,
  )

  // 1) FTS5 召回（SQL 内已前置 space_id IN 过滤）
  const ftsHits = query ? searchFts(db, query, spaceIds, ftsLimit) : []

  // 2) 向量召回（内存点积，按空间缓存 embeddings）
  let vecHits: Array<{ chunk_id: number; score: number }> = []
  if (opts?.queryVector && opts.queryVector.length > 0) {
    const queryVec = toFloat32Normalized(opts.queryVector)
    let nonZero = false
    for (let i = 0; i < queryVec.length; i++) {
      if (queryVec[i] !== 0) {
        nonZero = true
        break
      }
    }
    if (nonZero) {
      const vectors = loadSpaceVectors(db, spaceIds)
      vecHits = vectorRecall(queryVec, vectors, vectorLimit)
    }
  }

  // 3) RRF 融合：1/(rrfK + rank)，缺失项计 0，rank 从 1 开始
  const ftsRank = new Map<number, number>()
  for (let i = 0; i < ftsHits.length; i++) {
    const id = ftsHits[i].chunk_id
    if (!ftsRank.has(id)) ftsRank.set(id, i + 1)
  }
  const vecRank = new Map<number, number>()
  for (let i = 0; i < vecHits.length; i++) {
    const id = vecHits[i].chunk_id
    if (!vecRank.has(id)) vecRank.set(id, i + 1)
  }

  const candidates = new Set<number>()
  for (const id of ftsRank.keys()) candidates.add(id)
  for (const id of vecRank.keys()) candidates.add(id)
  if (candidates.size === 0) return []

  const rrfScore = new Map<number, number>()
  for (const id of candidates) {
    let score = 0
    const fr = ftsRank.get(id)
    const vr = vecRank.get(id)
    if (fr !== undefined) score += 1 / (rrfK + fr)
    if (vr !== undefined) score += 1 / (rrfK + vr)
    rrfScore.set(id, score)
  }

  const rankedIds = Array.from(candidates)
    .sort((a, b) => {
      const diff = (rrfScore.get(b) ?? 0) - (rrfScore.get(a) ?? 0)
      if (diff !== 0) return diff
      return a - b
    })
    .slice(0, limit)
  if (rankedIds.length === 0) return []

  // 4) 批量取命中块 + 文档元信息（再次带空间过滤兜底）
  const metaSql = `SELECT c.id AS chunk_id, c.doc_id, c.space_id, c.chunk_index, c.heading_path,
                          c.page_hint, c.content, d.source_path, d.file_mtime_date
                   FROM kb_chunks c
                   JOIN kb_documents d ON d.id = c.doc_id
                   WHERE c.id IN (${rankedIds.map(() => '?').join(', ')})
                     AND c.space_id IN (${spaceIds.map(() => '?').join(', ')})`
  const metaRows = cachedStatement(db, metaSql).all(...rankedIds, ...spaceIds) as ChunkMetaRow[]
  const metaById = new Map<number, ChunkMetaRow>()
  for (const row of metaRows) metaById.set(Number(row.chunk_id), row)

  const hitRows: ChunkMetaRow[] = []
  for (const id of rankedIds) {
    const row = metaById.get(id)
    if (row) hitRows.push(row)
  }
  if (hitRows.length === 0) return []

  // 5) 相邻块一次性批量查询（仅同文档 chunk_index ± 1）
  const neighborMap = new Map<string, NeighborRow>()
  if (expandWindow) {
    const conds: string[] = []
    const params: number[] = []
    for (const row of hitRows) {
      conds.push(`(doc_id = ? AND chunk_index IN (?, ?))`)
      params.push(Number(row.doc_id), Number(row.chunk_index) - 1, Number(row.chunk_index) + 1)
    }
    const neighborSql = `SELECT id AS chunk_id, doc_id, chunk_index, heading_path, content
                         FROM kb_chunks
                         WHERE (${conds.join(' OR ')})
                           AND space_id IN (${spaceIds.map(() => '?').join(', ')})`
    const neighborRows = cachedStatement(db, neighborSql).all(
      ...params,
      ...spaceIds,
    ) as NeighborRow[]
    for (const r of neighborRows) {
      neighborMap.set(`${r.doc_id}:${r.chunk_index}`, {
        chunk_id: Number(r.chunk_id),
        doc_id: Number(r.doc_id),
        chunk_index: Number(r.chunk_index),
        heading_path: r.heading_path ?? '',
        content: r.content ?? '',
      })
    }
  }

  // 6) 组装结果（含窗口扩展上下文，超长截断末尾）
  const hits: HybridHit[] = []
  for (const row of hitRows) {
    const chunkId = Number(row.chunk_id)
    const docId = Number(row.doc_id)
    const chunkIndex = Number(row.chunk_index)
    const headingPath = row.heading_path ?? ''
    const content = row.content ?? ''

    let expandedContext = content
    if (expandWindow) {
      const collected: NeighborRow[] = []
      const prev = neighborMap.get(`${docId}:${chunkIndex - 1}`)
      if (prev) collected.push(prev)
      collected.push({
        chunk_id: chunkId,
        doc_id: docId,
        chunk_index: chunkIndex,
        heading_path: headingPath,
        content,
      })
      const next = neighborMap.get(`${docId}:${chunkIndex + 1}`)
      if (next) collected.push(next)

      const seen = new Set<number>()
      const ordered = collected
        .filter((c) => {
          if (seen.has(c.chunk_id)) return false
          seen.add(c.chunk_id)
          return true
        })
        .sort((a, b) => a.chunk_index - b.chunk_index || a.chunk_id - b.chunk_id)

      const parts: string[] = []
      let lastHeading = ''
      for (const piece of ordered) {
        let block = piece.content
        if (piece.heading_path && piece.heading_path !== lastHeading) {
          block = `[${piece.heading_path}]\n${block}`
          lastHeading = piece.heading_path
        }
        parts.push(block)
      }
      expandedContext = parts.join('\n')
      if (expandedContext.length > maxExpandedChars) {
        expandedContext = expandedContext.slice(0, maxExpandedChars)
      }
    }

    hits.push({
      chunk_id: chunkId,
      doc_id: docId,
      space_id: Number(row.space_id),
      chunk_index: chunkIndex,
      heading_path: headingPath,
      page_hint: row.page_hint ?? '',
      source_path: row.source_path ?? '',
      file_mtime_date: row.file_mtime_date ?? '',
      content,
      expanded_context: expandedContext,
      score: rrfScore.get(chunkId) ?? 0,
      ftsRank: ftsRank.get(chunkId) ?? null,
      vecRank: vecRank.get(chunkId) ?? null,
    })
  }
  return hits
}
