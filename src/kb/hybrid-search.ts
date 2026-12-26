// 混合检索：空间前置过滤 + FTS5/向量 RRF 融合 + 相邻切片 ±1 窗口扩展 + 可选检索精排
import type Database from 'better-sqlite3'
import { endianness } from 'node:os'
import { loadRerankConfig } from '../ai/llm-client.js'
import { LruCache } from '../perf/lru-cache.js'
import { bumpKbVectorEpoch, cachedStatement, getKbVectorEpoch, searchFts } from './db.js'
import { callRerank } from './rerank.js'
import { dotProduct, toFloat32Normalized } from './vector.js'

export type Db = Database.Database

export interface HybridSearchOptions {
  query: string
  allowedSpaceIds: number[]
  /** 可访问部门 id 列表；null/undefined 为不额外限部门，数组则只返回公共或授权部门文档 */
  allowedDeptIds?: number[] | null
  limit?: number
  ftsLimit?: number
  vectorLimit?: number
  rrfK?: number
  expandWindow?: boolean
  maxExpandedChars?: number
  queryVector?: number[] | Float32Array
  /** 是否包含历史版本文档（默认仅 is_latest = 1） */
  includeHistorical?: boolean
  /** 维度混存 / 查询维度不一致时的提示回调（如「需重建索引」） */
  onNotice?: (message: string) => void
}

export interface EmbedDimCheckResult {
  consistent: boolean
  dims: number[]
  message: string
}

export interface HybridSearchAsyncOptions extends HybridSearchOptions {
  fetchImpl?: typeof fetch
  secretKey?: Buffer | null
  rerankTimeoutMs?: number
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
// 精排候选池与默认参数
const RERANK_POOL_SIZE = 20
const RERANK_DEFAULT_TOP_N = 6
const RERANK_DEFAULT_TIMEOUT_MS = 6000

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

interface CandidateCore {
  row: ChunkMetaRow
  ftsRank: number | null
  vecRank: number | null
  rrfScore: number
}

interface SelectedHit {
  row: ChunkMetaRow
  score: number
  ftsRank: number | null
  vecRank: number | null
}

// 15 分钟闲置淘汰的向量缓存（key 带写操作版本号，任何写入后自动失效重载）
const vectorCache = new LruCache<string, CachedVector[]>(24, VECTOR_CACHE_TTL_MS)

export function clearHybridVectorCache(): void {
  vectorCache.clear()
  // 兼容重建索引路径：同时推进全局纪元，确保旧 key 不再命中
  bumpKbVectorEpoch()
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

function deptFilterClause(allowedDeptIds: number[] | null | undefined, alias = 'd'): { sql: string; params: number[]; key: string } {
  if (!Array.isArray(allowedDeptIds)) return { sql: '', params: [], key: 'all' }
  const ids = normalizeSpaceIds(allowedDeptIds)
  if (ids.length === 0) return { sql: ` AND ${alias}.department_id IS NULL`, params: [], key: 'pub' }
  return {
    sql: ` AND (${alias}.department_id IS NULL OR ${alias}.department_id IN (${ids.map(() => '?').join(', ')}))`,
    params: ids,
    key: ids.join(','),
  }
}

function loadSpaceVectors(
  db: Db,
  spaceIds: number[],
  includeHistorical: boolean,
  allowedDeptIds?: number[] | null,
): CachedVector[] {
  // 写操作纪元 + 部门范围作缓存 key：任何 KB 写入/空间或部门变动即失效，且不同部门视角绝不串缓存
  const version = getKbVectorEpoch(db)
  const dept = deptFilterClause(allowedDeptIds, 'd')
  const cacheKey = `${version}:${includeHistorical ? 1 : 0}:${spaceIds.join(',')}:${dept.key}`
  const cached = vectorCache.get(cacheKey)
  if (cached) {
    // 命中后刷新为新的 15 分钟闲置（滑动过期）
    vectorCache.set(cacheKey, cached)
    return cached
  }

  const latestSql = includeHistorical ? '' : ' AND d.is_latest = 1'
  const sql = `SELECT c.id AS chunk_id, c.space_id, c.embedding, c.embed_dim
               FROM kb_chunks c
               JOIN kb_documents d ON d.id = c.doc_id
               WHERE c.space_id IN (${spaceIds.map(() => '?').join(', ')})
                 AND c.embedding IS NOT NULL
                 AND c.embed_dim > 0${latestSql}${dept.sql}`
  const rows = cachedStatement(db, sql).all(...spaceIds, ...dept.params) as Array<{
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

const warnedDimNotices = new Set<string>()

/**
 * 检索前校验授权空间内向量维度一致性：
 * - 多维度混存（如换过向量模型但只重建了部分切片）→ consistent=false 并返回「需重建索引」提示
 * - 传入 queryVector 且与索引维度不一致同样视为不一致
 */
export function checkEmbedDimConsistency(
  db: Db,
  allowedSpaceIds: number[],
  queryVector?: number[] | Float32Array,
): EmbedDimCheckResult {
  const spaceIds = normalizeSpaceIds(allowedSpaceIds)
  if (spaceIds.length === 0) return { consistent: true, dims: [], message: '' }
  let rows: Array<{ dim: number }> = []
  try {
    const sql = `SELECT DISTINCT embed_dim AS dim FROM kb_chunks
                 WHERE space_id IN (${spaceIds.map(() => '?').join(', ')})
                   AND embedding IS NOT NULL AND embed_dim > 0
                 ORDER BY embed_dim ASC`
    rows = cachedStatement(db, sql).all(...spaceIds) as Array<{ dim: number }>
  } catch {
    return { consistent: true, dims: [], message: '' }
  }
  const dims = rows.map((r) => Number(r.dim)).filter((n) => Number.isFinite(n) && n > 0)
  if (dims.length === 0) return { consistent: true, dims, message: '' }
  if (dims.length > 1) {
    return {
      consistent: false,
      dims,
      message: `检测到知识库向量维度不一致（${dims.join(' / ')} 维混存），需重建索引`,
    }
  }
  const qLen = queryVector && queryVector.length > 0 ? queryVector.length : 0
  if (qLen > 0 && dims[0] !== qLen) {
    return {
      consistent: false,
      dims,
      message: `当前查询向量维度（${qLen} 维）与索引维度（${dims[0]} 维）不一致，需重建索引`,
    }
  }
  return { consistent: true, dims, message: '' }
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

/**
 * 召回 + RRF 融合并取元信息（不做窗口扩展），按 RRF 分数降序返回候选池。
 * 同步与异步检索共用该逻辑，保证关闭精排时两者结果完全一致。
 */
function collectCandidates(
  db: Db,
  opts: HybridSearchOptions,
  spaceIds: number[],
  poolLimit: number,
): CandidateCore[] {
  const query = (opts?.query ?? '').trim()
  const ftsLimit = clampInt(opts?.ftsLimit, DEFAULT_FTS_LIMIT, 1, 200)
  const vectorLimit = clampInt(opts?.vectorLimit, DEFAULT_VECTOR_LIMIT, 1, 200)
  const rrfK = clampInt(opts?.rrfK, DEFAULT_RRF_K, 1, 10000)
  const includeHistorical = opts?.includeHistorical === true

  // 1) FTS5 召回（SQL 内已前置 space_id 与部门隔离过滤）
  const ftsHits = query ? searchFts(db, query, spaceIds, ftsLimit, includeHistorical, opts?.allowedDeptIds) : []

  // 2) 向量召回（内存点积，按空间+部门缓存 embeddings）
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
      // 检索前校验 embed_dim 一致性：混存或查询维度不一致时跳过向量通道并给出重建提示（不中断 FTS 检索）
      const dimCheck = checkEmbedDimConsistency(db, spaceIds, queryVec)
      if (!dimCheck.consistent) {
        opts.onNotice?.(dimCheck.message)
        if (!warnedDimNotices.has(dimCheck.message)) {
          warnedDimNotices.add(dimCheck.message)
          console.warn(`[检索] ${dimCheck.message}`)
        }
      } else {
        const vectors = loadSpaceVectors(db, spaceIds, includeHistorical, opts?.allowedDeptIds)
        vecHits = vectorRecall(queryVec, vectors, vectorLimit)
      }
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
    .slice(0, poolLimit)
  if (rankedIds.length === 0) return []

  // 4) 批量取命中块 + 文档元信息（再次带空间与部门过滤兜底）
  const latestSql = includeHistorical ? '' : ' AND d.is_latest = 1'
  const dept = deptFilterClause(opts?.allowedDeptIds, 'd')
  const metaSql = `SELECT c.id AS chunk_id, c.doc_id, c.space_id, c.chunk_index, c.heading_path,
                          c.page_hint, c.content, d.source_path, d.file_mtime_date
                   FROM kb_chunks c
                   JOIN kb_documents d ON d.id = c.doc_id
                   WHERE c.id IN (${rankedIds.map(() => '?').join(', ')})
                     AND c.space_id IN (${spaceIds.map(() => '?').join(', ')})${latestSql}${dept.sql}`
  const metaRows = cachedStatement(db, metaSql).all(...rankedIds, ...spaceIds, ...dept.params) as ChunkMetaRow[]
  const metaById = new Map<number, ChunkMetaRow>()
  for (const row of metaRows) metaById.set(Number(row.chunk_id), row)

  const cores: CandidateCore[] = []
  for (const id of rankedIds) {
    const row = metaById.get(id)
    if (!row) continue
    const chunkId = Number(row.chunk_id)
    cores.push({
      row,
      ftsRank: ftsRank.get(chunkId) ?? null,
      vecRank: vecRank.get(chunkId) ?? null,
      rrfScore: rrfScore.get(chunkId) ?? 0,
    })
  }
  return cores
}

/** 对已选中的命中块批量做相邻 ±1 切片窗口扩展，并组装成 HybridHit */
function buildHits(
  db: Db,
  selected: SelectedHit[],
  spaceIds: number[],
  expandWindow: boolean,
  maxExpandedChars: number,
): HybridHit[] {
  if (selected.length === 0) return []
  const hitRows = selected.map((s) => s.row)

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
  for (let i = 0; i < selected.length; i++) {
    const { row, score, ftsRank, vecRank } = selected[i]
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
      score,
      ftsRank,
      vecRank,
    })
  }
  return hits
}

export function hybridSearch(db: Db, opts: HybridSearchOptions): HybridHit[] {
  const spaceIds = normalizeSpaceIds(opts?.allowedSpaceIds)
  if (spaceIds.length === 0) return []

  const limit = clampInt(opts?.limit, DEFAULT_LIMIT, 1, 100)
  const expandWindow = opts?.expandWindow !== false
  const maxExpandedChars = clampInt(
    opts?.maxExpandedChars,
    DEFAULT_MAX_EXPANDED_CHARS,
    1,
    100000,
  )

  const cores = collectCandidates(db, opts, spaceIds, limit)
  if (cores.length === 0) return []

  const selected: SelectedHit[] = cores.map((c) => ({
    row: c.row,
    score: c.rrfScore,
    ftsRank: c.ftsRank,
    vecRank: c.vecRank,
  }))
  return buildHits(db, selected, spaceIds, expandWindow, maxExpandedChars)
}

/**
 * 异步混合检索：在同步 RRF 基础上，如已开启「检索精排模型」，对 Top-20 候选调用 /rerank 重排；
 * 精排未开启 / 未配置 / 报错 / 超时一律静默回退 RRF 排序，绝不中断对话。
 */
export async function hybridSearchAsync(
  db: Db,
  opts: HybridSearchAsyncOptions,
): Promise<HybridHit[]> {
  const spaceIds = normalizeSpaceIds(opts?.allowedSpaceIds)
  if (spaceIds.length === 0) return []
  const query = (opts?.query ?? '').trim()
  if (!query) return []

  const limit = clampInt(opts?.limit, DEFAULT_LIMIT, 1, 100)
  const expandWindow = opts?.expandWindow !== false
  const maxExpandedChars = clampInt(
    opts?.maxExpandedChars,
    DEFAULT_MAX_EXPANDED_CHARS,
    1,
    100000,
  )

  // 先生成 Top-20 候选池（暂不做窗口扩展）
  const cores = collectCandidates(db, opts, spaceIds, Math.max(limit, RERANK_POOL_SIZE))
  if (cores.length === 0) return []

  // 默认（未开启精排或精排失败）走 RRF Top-N
  let selected: SelectedHit[] = cores.slice(0, limit).map((c) => ({
    row: c.row,
    score: c.rrfScore,
    ftsRank: c.ftsRank,
    vecRank: c.vecRank,
  }))

  let rerankConfig: ReturnType<typeof loadRerankConfig> | null = null
  try {
    rerankConfig = loadRerankConfig(db, opts.secretKey ?? null)
  } catch {
    rerankConfig = null
  }

  if (rerankConfig && rerankConfig.enabled === true) {
    const baseUrl = String(rerankConfig.baseUrl ?? '').trim()
    const apiKey = String(rerankConfig.apiKey ?? '').trim()
    const model = String(rerankConfig.model ?? '').trim()
    const pool = cores.slice(0, RERANK_POOL_SIZE)
    if (baseUrl && apiKey && pool.length > 0) {
      const configuredTopN = clampInt(
        rerankConfig.topN,
        RERANK_DEFAULT_TOP_N,
        1,
        RERANK_POOL_SIZE,
      )
      const explicitLimit =
        typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      let finalTopN = Math.max(1, Math.min(pool.length, configuredTopN))
      if (explicitLimit && limit <= configuredTopN) finalTopN = Math.max(1, Math.min(finalTopN, limit))

      try {
        const results = await callRerank({
          baseUrl,
          apiKey,
          model,
          query,
          documents: pool.map((c) => c.row.content ?? ''),
          topN: finalTopN,
          timeoutMs: opts.rerankTimeoutMs ?? RERANK_DEFAULT_TIMEOUT_MS,
          fetchImpl: opts.fetchImpl,
        })
        if (results && results.length > 0) {
          const used = new Set<number>()
          const picked: SelectedHit[] = []
          for (const r of results) {
            if (picked.length >= finalTopN) break
            if (used.has(r.index)) continue
            const cand = pool[r.index]
            if (!cand) continue
            used.add(r.index)
            // 精排命中的 score 设为精排分数，保留原 RRF 的 ftsRank/vecRank
            picked.push({
              row: cand.row,
              score: r.score,
              ftsRank: cand.ftsRank,
              vecRank: cand.vecRank,
            })
          }
          if (picked.length > 0) {
            selected = picked
          } else {
            console.warn('[rerank] 精排失败，回退 RRF 排序：无有效命中')
          }
        } else {
          console.warn('[rerank] 精排失败，回退 RRF 排序：响应无可用结果')
        }
      } catch (err: any) {
        const raw = String(err?.message ?? err)
        // 日志严禁包含 API Key
        const safe = (apiKey ? raw.split(apiKey).join('***') : raw).slice(0, 200)
        console.warn(`[rerank] 精排失败，回退 RRF 排序：${safe}`)
      }
    }
  }

  // 对最终选中的 Top-N 做 ±1 相邻切片窗口扩展
  return buildHits(db, selected, spaceIds, expandWindow, maxExpandedChars)
}
