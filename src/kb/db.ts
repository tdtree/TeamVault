// kb_documents / kb_chunks / kb_chunks_fts DAO
import type Database from 'better-sqlite3'
import { cachedStatement, idListJson } from '../perf/sqlite-stmt.js'
import type { ChunkDraft } from './chunker.js'
import { segmentText, tokenizeZh } from './tokenizer.js'
import {
  deleteChunkVecByDoc,
  deleteChunkVecByDocs,
  deleteChunkVecById,
  updateChunkVecMetaByDoc,
  upsertChunkVec,
} from './vec-index.js'

export { cachedStatement }

export type Db = Database.Database

export interface ChunkWriteInput extends ChunkDraft {
  embedding?: string | Uint8Array | null
  embed_dim?: number
}

export interface DocumentWriteInput {
  space_id: number
  indexed_file_id?: number | null
  department_id?: number | null
  doc_source?: 'nas' | 'web' | 'upload'
  title: string
  category?: string
  source_path?: string
  file_mtime_date?: string
  content_md: string
  content_hash: string
  created_by?: string
  enabled?: number
  toc_json?: string
  chunks: ChunkWriteInput[]
}

export interface KbDocumentRow {
  id: number
  space_id: number
  indexed_file_id: number | null
  department_id?: number | null
  doc_source?: 'nas' | 'web' | 'upload' | string
  title: string
  category: string
  source_path: string
  file_mtime_date: string
  content_md: string
  content_hash: string
  chunk_count: number
  enabled: number
  created_by: string
  updated_at: number
  version_group_id?: string
  version_label?: string
  is_latest?: number
  toc_json?: string
}

export interface KbDocumentMeta {
  id: number
  space_id: number
  indexed_file_id: number | null
  department_id?: number | null
  doc_source?: 'nas' | 'web' | 'upload' | string
  title: string
  category: string
  source_path: string
  file_mtime_date: string
  content_hash: string
  chunk_count: number
  enabled: number
  created_by: string
  updated_at: number
  version_group_id?: string
  version_label?: string
  is_latest?: number
}

export interface KbChunkRow {
  id: number
  doc_id: number
  space_id: number
  chunk_index: number
  heading_path: string
  page_hint: string
  content: string
  context_text: string
  segmented_text: string
  embedding: Buffer | null
  embed_dim: number
  updated_at: number
}

export interface FtsHit {
  chunk_id: number
  score: number
}

// ---------- 向量缓存纪元（每连接 WeakMap + 全局计数器兼容无连接调用） ----------

const kbVectorEpochs = new WeakMap<object, number>()
let kbVectorEpochGlobal = 0

export function getKbVectorEpoch(db?: Db): number {
  if (db && typeof db === 'object') return kbVectorEpochs.get(db) ?? 0
  return kbVectorEpochGlobal
}

export function bumpKbVectorEpoch(db?: Db): void {
  if (db && typeof db === 'object') {
    kbVectorEpochs.set(db, (kbVectorEpochs.get(db) ?? 0) + 1)
    return
  }
  kbVectorEpochGlobal += 1
}

// ---------- 预处理语句缓存统一复用 src/perf/sqlite-stmt.ts ----------

function resolveEmbeddingBlob(embedding: string | Uint8Array | null | undefined): Buffer | null {
  if (embedding === null || embedding === undefined) return null
  if (typeof embedding === 'string') {
    const text = embedding.trim()
    if (!text) return null
    const buf = Buffer.from(text, 'base64')
    return buf.byteLength > 0 ? buf : null
  }
  if (embedding instanceof Uint8Array) {
    if (embedding.byteLength === 0) return null
    return Buffer.from(embedding)
  }
  return null
}

function resolveEmbedDim(blob: Buffer | null, embedDim: number | undefined): number {
  if (!blob) return 0
  const given = Number(embedDim)
  if (Number.isFinite(given) && given > 0) return Math.floor(given)
  return Math.floor(blob.byteLength / 4)
}

function insertChunkRows(
  db: Db,
  docId: number,
  spaceId: number,
  chunks: ChunkWriteInput[],
  now: number,
  deptId: number | null = null,
  isLatest: number = 1,
): number {
  const stmtChunk = db.prepare(
    `INSERT INTO kb_chunks (
       doc_id, space_id, chunk_index, heading_path, page_hint, content, context_text,
       segmented_text, embedding, embed_dim, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const stmtFts = db.prepare(
    `INSERT INTO kb_chunks_fts (rowid, chunk_id, space_id, segmented_text) VALUES (?, ?, ?, ?)`,
  )

  let count = 0
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    const chunkIndex = Number.isInteger(c.chunk_index) ? c.chunk_index : i
    const headingPath = c.heading_path ?? ''
    const pageHint = c.page_hint ?? ''
    const content = c.content ?? ''
    const contextText = c.context_text || content
    const segmented =
      typeof c.segmented_text === 'string' && c.segmented_text.trim()
        ? c.segmented_text
        : segmentText(contextText)
    const blob = resolveEmbeddingBlob(c.embedding)
    const dim = resolveEmbedDim(blob, c.embed_dim)

    const info = stmtChunk.run(
      docId,
      spaceId,
      chunkIndex,
      headingPath,
      pageHint,
      content,
      contextText,
      segmented,
      blob,
      dim,
      now,
    )
    const chunkId = Number(info.lastInsertRowid)
    // FTS 行 rowid 与 kb_chunks.id 对齐，便于按 rowid 精确删除与 join
    stmtFts.run(chunkId, chunkId, spaceId, segmented)
    if (blob && dim > 0) {
      upsertChunkVec(db, { chunkId, spaceId, deptId, isLatest, blob, dim })
    }
    count++
  }
  return count
}

function normalizeDeptId(raw: number | null | undefined): number | null {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

function resolveDocSource(
  explicit: string | undefined,
  indexedFileId: number | null | undefined,
): 'nas' | 'web' | 'upload' {
  if (explicit === 'nas' || explicit === 'web' || explicit === 'upload') return explicit
  return indexedFileId !== null && indexedFileId !== undefined ? 'nas' : 'web'
}

export function insertDocumentWithChunks(
  db: Db,
  input: DocumentWriteInput,
  now: number = Date.now(),
): number {
  const chunks = Array.isArray(input.chunks) ? input.chunks : []
  const docSource = resolveDocSource(input.doc_source, input.indexed_file_id)
  const deptId = normalizeDeptId(input.department_id)
  const tocJson = typeof input.toc_json === 'string' ? input.toc_json : ''
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO kb_documents (
           space_id, indexed_file_id, department_id, doc_source, title, category, source_path, file_mtime_date,
           content_md, content_hash, chunk_count, enabled, created_by, updated_at, toc_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.space_id,
        input.indexed_file_id ?? null,
        deptId,
        docSource,
        input.title ?? '',
        input.category ?? '通用',
        input.source_path ?? '',
        input.file_mtime_date ?? '',
        input.content_md ?? '',
        input.content_hash ?? '',
        chunks.length,
        Number(input.enabled ?? 1),
        input.created_by ?? 'system',
        now,
        tocJson,
      )
    const docId = Number(info.lastInsertRowid)
    insertChunkRows(db, docId, input.space_id, chunks, now, deptId, 1)
    return docId
  })
  const docId = tx()
  bumpKbVectorEpoch(db)
  return docId
}

export function updateDocumentWithChunks(
  db: Db,
  docId: number,
  input: DocumentWriteInput,
  now: number = Date.now(),
): number {
  const chunks = Array.isArray(input.chunks) ? input.chunks : []
  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT id, department_id, doc_source, is_latest, toc_json FROM kb_documents WHERE id = ?`)
      .get(docId) as { id: number; department_id?: number | null; doc_source?: string; is_latest?: number; toc_json?: string } | undefined
    if (!existing) throw new Error(`kb_documents 不存在：${docId}`)
    const deptId =
      input.department_id !== undefined
        ? normalizeDeptId(input.department_id)
        : normalizeDeptId(existing.department_id)
    const docSource =
      input.doc_source !== undefined
        ? resolveDocSource(input.doc_source, input.indexed_file_id)
        : resolveDocSource(existing.doc_source, input.indexed_file_id)
    const tocJson = input.toc_json !== undefined ? input.toc_json : String(existing.toc_json ?? '')

    deleteChunkVecByDoc(db, docId)
    db.prepare(
      `DELETE FROM kb_chunks_fts WHERE rowid IN (SELECT id FROM kb_chunks WHERE doc_id = ?)`,
    ).run(docId)
    db.prepare(`DELETE FROM kb_chunks WHERE doc_id = ?`).run(docId)
    db.prepare(
      `UPDATE kb_documents SET
         space_id = ?, indexed_file_id = ?, department_id = ?, doc_source = ?, title = ?, category = ?, source_path = ?,
         file_mtime_date = ?, content_md = ?, content_hash = ?, chunk_count = ?,
         enabled = ?, created_by = ?, updated_at = ?, toc_json = ?
       WHERE id = ?`,
    ).run(
      input.space_id,
      input.indexed_file_id ?? null,
      deptId,
      docSource,
      input.title ?? '',
      input.category ?? '通用',
      input.source_path ?? '',
      input.file_mtime_date ?? '',
      input.content_md ?? '',
      input.content_hash ?? '',
      chunks.length,
      Number(input.enabled ?? 1),
      input.created_by ?? 'system',
      now,
      tocJson,
      docId,
    )
    insertChunkRows(db, docId, input.space_id, chunks, now, deptId, Number(existing.is_latest ?? 1))
    return docId
  })
  const updatedDocId = tx()
  bumpKbVectorEpoch(db)
  return updatedDocId
}

// 仅更新文档元数据（不重建切片）：正文哈希未变时复用现有切片与向量；空间变动时同步切片与 FTS 的 space_id
export function updateDocumentMetaOnly(
  db: Db,
  docId: number,
  input: {
    space_id: number
    department_id?: number | null
    title: string
    category?: string
    source_path?: string
    enabled?: number
  },
  now: number = Date.now(),
): void {
  let spaceChanged = false
  let deptChanged = false
  const tx = db.transaction(() => {
    const existing = db
      .prepare(`SELECT id, space_id, department_id, chunk_count FROM kb_documents WHERE id = ?`)
      .get(docId) as { id: number; space_id: number; department_id?: number | null; chunk_count: number } | undefined
    if (!existing) throw new Error(`kb_documents 不存在：${docId}`)
    const oldSpaceId = Number(existing.space_id)
    const newSpaceId = Number(input.space_id)
    const oldDeptId = normalizeDeptId(existing.department_id)
    const newDeptId =
      input.department_id !== undefined ? normalizeDeptId(input.department_id) : oldDeptId
    spaceChanged = oldSpaceId !== newSpaceId
    deptChanged = oldDeptId !== newDeptId

    db.prepare(
      `UPDATE kb_documents SET space_id = ?, department_id = ?, title = ?, category = ?, source_path = ?, enabled = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      newSpaceId,
      newDeptId,
      input.title ?? '',
      input.category ?? '通用',
      input.source_path ?? '',
      Number(input.enabled ?? 1),
      now,
      docId,
    )

    if (oldSpaceId !== newSpaceId) {
      // 先记下 FTS 行（rowid 与 kb_chunks.id 对齐），改完切片空间后原样回写
      const ftsRows = db
        .prepare(
          `SELECT rowid AS rid, chunk_id, segmented_text FROM kb_chunks_fts
           WHERE rowid IN (SELECT id FROM kb_chunks WHERE doc_id = ?)`,
        )
        .all(docId) as Array<{ rid: number; chunk_id: number; segmented_text: string }>
      db.prepare(
        `DELETE FROM kb_chunks_fts WHERE rowid IN (SELECT id FROM kb_chunks WHERE doc_id = ?)`,
      ).run(docId)
      db.prepare(`UPDATE kb_chunks SET space_id = ? WHERE doc_id = ?`).run(newSpaceId, docId)
      const ins = db.prepare(
        `INSERT INTO kb_chunks_fts (rowid, chunk_id, space_id, segmented_text) VALUES (?, ?, ?, ?)`,
      )
      for (const row of ftsRows) {
        ins.run(Number(row.rid), Number(row.chunk_id), newSpaceId, row.segmented_text ?? '')
      }
    }
    if (spaceChanged || deptChanged) {
      updateChunkVecMetaByDoc(db, docId, newSpaceId, newDeptId)
    }
  })
  tx()
  // 空间或部门归属变动会改变检索隔离，此时失效向量缓存
  if (spaceChanged || deptChanged) bumpKbVectorEpoch(db)
}

export function deleteDocument(db: Db, docId: number): void {
  const tx = db.transaction(() => {
    deleteChunkVecByDoc(db, docId)
    cachedStatement(
      db,
      `DELETE FROM kb_chunks_fts WHERE rowid IN (SELECT id FROM kb_chunks WHERE doc_id = ?)`,
    ).run(docId)
    cachedStatement(db, `DELETE FROM kb_chunks WHERE doc_id = ?`).run(docId)
    cachedStatement(db, `DELETE FROM kb_documents WHERE id = ?`).run(docId)
  })
  tx()
  bumpKbVectorEpoch(db)
}

// 批量删除文档及其切片/FTS/向量：单事务执行，避免上万次逐文档提交阻塞事件循环与 HDD WAL
export function deleteDocumentsBatch(db: Db, docIds: number[]): number {
  const unique = Array.from(new Set(docIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)))
  if (unique.length === 0) return 0
  const json = idListJson(unique)
  const tx = db.transaction(() => {
    deleteChunkVecByDocs(db, unique)
    cachedStatement(
      db,
      `DELETE FROM kb_chunks_fts WHERE rowid IN (SELECT id FROM kb_chunks WHERE doc_id IN (SELECT value FROM json_each(?)))`,
    ).run(json)
    cachedStatement(
      db,
      `DELETE FROM kb_chunks WHERE doc_id IN (SELECT value FROM json_each(?))`,
    ).run(json)
    const info = cachedStatement(
      db,
      `DELETE FROM kb_documents WHERE id IN (SELECT value FROM json_each(?))`,
    ).run(json)
    return Number(info.changes ?? 0)
  })
  const deleted = tx()
  bumpKbVectorEpoch(db)
  return deleted
}

export interface ListDocumentsOptions {
  space_id?: number
  allowedSpaceIds?: number[]
  allowedDeptIds?: number[] | null
  department_id?: number | null | 'public'
  doc_source?: 'nas' | 'web' | 'upload' | 'non_nas'
  category?: string
  enabled?: 0 | 1 | 'all'
  search?: string
  /** 是否包含历史版本（默认仅 is_latest = 1） */
  includeHistorical?: boolean
  /** 分页上限（默认 200，上限 1000） */
  limit?: number
  offset?: number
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

function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`)
}

export function listDocuments(db: Db, opts: ListDocumentsOptions = {}): KbDocumentMeta[] {
  const where: string[] = []
  const params: Array<string | number> = []

  if (opts.includeHistorical !== true) where.push('is_latest = 1')

  if (opts.space_id !== undefined && opts.space_id !== null) {
    where.push('space_id = ?')
    params.push(Number(opts.space_id))
  }
  if (opts.allowedSpaceIds !== undefined) {
    const ids = normalizeSpaceIds(opts.allowedSpaceIds)
    if (ids.length === 0) return []
    where.push(`space_id IN (${ids.map(() => '?').join(', ')})`)
    params.push(...ids)
  }
  if (opts.allowedDeptIds !== undefined && opts.allowedDeptIds !== null) {
    const dIds = normalizeSpaceIds(opts.allowedDeptIds)
    if (dIds.length === 0) {
      where.push('department_id IS NULL')
    } else {
      where.push(`(department_id IS NULL OR department_id IN (${dIds.map(() => '?').join(', ')}))`)
      params.push(...dIds)
    }
  }
  if (opts.department_id === 'public' || opts.department_id === null) {
    where.push('department_id IS NULL')
  } else if (typeof opts.department_id === 'number' && Number.isInteger(opts.department_id) && opts.department_id > 0) {
    where.push('department_id = ?')
    params.push(opts.department_id)
  }
  if (opts.doc_source === 'nas') {
    where.push(`(doc_source = 'nas' OR indexed_file_id IS NOT NULL)`)
  } else if (opts.doc_source === 'web') {
    where.push(`(doc_source = 'web' AND indexed_file_id IS NULL)`)
  } else if (opts.doc_source === 'upload') {
    where.push(`(doc_source = 'upload' AND indexed_file_id IS NULL)`)
  } else if (opts.doc_source === 'non_nas') {
    where.push(`(indexed_file_id IS NULL AND doc_source IN ('web', 'upload'))`)
  }
  const category = (opts.category ?? '').trim()
  if (category) {
    where.push('category = ?')
    params.push(category)
  }
  if (opts.enabled === 0 || opts.enabled === 1) {
    where.push('enabled = ?')
    params.push(opts.enabled)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const pattern = `%${escapeLikePattern(search)}%`
    where.push(
      `(title LIKE ? ESCAPE '\\' OR source_path LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR content_hash LIKE ? ESCAPE '\\')`,
    )
    params.push(pattern, pattern, pattern, pattern)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rawLimit = Number(opts.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
  const rawOffset = Number(opts.offset)
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
  const sql = `SELECT id, space_id, indexed_file_id, department_id, doc_source, title, category, source_path, file_mtime_date,
                      content_hash, chunk_count, enabled, created_by, updated_at,
                      version_group_id, version_label, is_latest
               FROM kb_documents ${whereSql}
               ORDER BY updated_at DESC, id DESC
               LIMIT ? OFFSET ?`
  return db.prepare(sql).all(...params, limit, offset) as KbDocumentMeta[]
}

export function getDocument(
  db: Db,
  docId: number,
  opts?: { includeEmbedding?: boolean },
): { doc: KbDocumentRow; chunks: KbChunkRow[] } | null {
  const doc = cachedStatement(db, `SELECT * FROM kb_documents WHERE id = ?`).get(docId) as
    | KbDocumentRow
    | undefined
  if (!doc) return null
  const cols = opts?.includeEmbedding ? '*' : CHUNK_META_COLUMNS
  const chunks = cachedStatement(
    db,
    `SELECT ${cols} FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC, id ASC`,
  ).all(docId) as KbChunkRow[]
  return { doc, chunks }
}

export interface GetChunkRowsOptions {
  doc_id?: number
  docIds?: number[]
  space_id?: number
  allowedSpaceIds?: number[]
  chunkIds?: number[]
  includeEmbedding?: boolean
  limit?: number
  offset?: number
}

export function getChunkRows(db: Db, opts: GetChunkRowsOptions = {}): KbChunkRow[] {
  const where: string[] = []
  const params: Array<number> = []

  if (opts.doc_id !== undefined && opts.doc_id !== null) {
    where.push('doc_id = ?')
    params.push(Number(opts.doc_id))
  }
  if (opts.docIds !== undefined) {
    const ids = opts.docIds.map(Number).filter((n) => Number.isInteger(n))
    if (ids.length === 0) return []
    where.push(`doc_id IN (${ids.map(() => '?').join(', ')})`)
    params.push(...ids)
  }
  if (opts.space_id !== undefined && opts.space_id !== null) {
    where.push('space_id = ?')
    params.push(Number(opts.space_id))
  }
  if (opts.allowedSpaceIds !== undefined) {
    const ids = normalizeSpaceIds(opts.allowedSpaceIds)
    if (ids.length === 0) return []
    where.push(`space_id IN (${ids.map(() => '?').join(', ')})`)
    params.push(...ids)
  }
  if (opts.chunkIds !== undefined) {
    const ids = opts.chunkIds.map(Number).filter((n) => Number.isInteger(n))
    if (ids.length === 0) return []
    where.push(`id IN (${ids.map(() => '?').join(', ')})`)
    params.push(...ids)
  }

  const columns = `id, doc_id, space_id, chunk_index, heading_path, page_hint, content,
                    context_text, segmented_text, embed_dim, updated_at${
                      opts.includeEmbedding ? ', embedding' : ''
                    }`
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  let sql = `SELECT ${columns} FROM kb_chunks ${whereSql} ORDER BY doc_id ASC, chunk_index ASC, id ASC`
  if (opts.limit !== undefined) {
    sql += ` LIMIT ?`
    params.push(Math.max(0, Math.floor(Number(opts.limit))))
    if (opts.offset !== undefined) {
      sql += ` OFFSET ?`
      params.push(Math.max(0, Math.floor(Number(opts.offset))))
    }
  }
  return db.prepare(sql).all(...params) as KbChunkRow[]
}

function buildFtsMatchQuery(query: string): string {
  const tokens = tokenizeZh(query)
  const unique: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const t = token.trim()
    if (!t || t.length > 64) continue
    if (seen.has(t)) continue
    seen.add(t)
    unique.push(t)
  }
  if (unique.length === 0) return ''
  // 每个词元用双引号包裹并转义内部引号，绝不把原始用户串直接拼进 MATCH
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

export interface UpdateSingleChunkInput {
  content: string
  heading_path?: string
  page_hint?: string
  embedding?: Uint8Array | string | null
  embed_dim?: number
}

const CHUNK_META_COLUMNS = `id, doc_id, space_id, chunk_index, heading_path, page_hint, content,
                    context_text, segmented_text, embed_dim, updated_at`

// 单切片在线编辑：事务内更新 kb_chunks + 对齐重建 kb_chunks_fts 行 + 刷新文档 updated_at
export function updateSingleChunk(
  db: Db,
  chunkId: number,
  input: UpdateSingleChunkInput,
  now: number = Date.now(),
): KbChunkRow | null {
  const id = Number(chunkId)
  if (!Number.isInteger(id) || id <= 0) return null
  const tx = db.transaction((): KbChunkRow | null => {
    const existing = db.prepare(`SELECT * FROM kb_chunks WHERE id = ?`).get(id) as
      | KbChunkRow
      | undefined
    if (!existing) return null

    const doc = db
      .prepare(`SELECT title, source_path, file_mtime_date, department_id, is_latest FROM kb_documents WHERE id = ?`)
      .get(Number(existing.doc_id)) as
      | { title: string; source_path: string; file_mtime_date: string; department_id?: number | null; is_latest?: number }
      | undefined

    const content = String(input.content ?? '')
    const headingPath = input.heading_path ?? existing.heading_path ?? ''
    const pageHint = input.page_hint ?? existing.page_hint ?? ''
    // 与 chunkMarkdown 保持一致的上下文头部格式，保证检索命中片段可读
    const sourceLabel = doc?.source_path || doc?.title || ''
    const mtimeDate = doc?.file_mtime_date ?? ''
    const contextText = `[${sourceLabel} | ${mtimeDate}] ${headingPath}\n${content}`
    const segmented = segmentText(contextText)

    if (input.embedding !== undefined) {
      const blob = resolveEmbeddingBlob(input.embedding)
      const dim = resolveEmbedDim(blob, input.embed_dim)
      db.prepare(
        `UPDATE kb_chunks SET
           content = ?, heading_path = ?, page_hint = ?, context_text = ?, segmented_text = ?,
           embedding = ?, embed_dim = ?, updated_at = ?
         WHERE id = ?`,
      ).run(content, headingPath, pageHint, contextText, segmented, blob, dim, now, id)
      if (blob && dim > 0) {
        upsertChunkVec(db, {
          chunkId: id,
          spaceId: Number(existing.space_id),
          deptId: doc?.department_id ?? null,
          isLatest: Number(doc?.is_latest ?? 1),
          blob,
          dim,
        })
      } else {
        deleteChunkVecById(db, id)
      }
    } else {
      db.prepare(
        `UPDATE kb_chunks SET
           content = ?, heading_path = ?, page_hint = ?, context_text = ?, segmented_text = ?,
           updated_at = ?
         WHERE id = ?`,
      ).run(content, headingPath, pageHint, contextText, segmented, now, id)
    }

    // FTS 行 rowid 与 kb_chunks.id 对齐：整体替换保证 tokenize 结果与正文一致
    db.prepare(`DELETE FROM kb_chunks_fts WHERE rowid = ?`).run(id)
    db.prepare(
      `INSERT INTO kb_chunks_fts (rowid, chunk_id, space_id, segmented_text) VALUES (?, ?, ?, ?)`,
    ).run(id, id, Number(existing.space_id), segmented)
    db.prepare(`UPDATE kb_documents SET updated_at = ? WHERE id = ?`).run(now, Number(existing.doc_id))

    return db
      .prepare(`SELECT ${CHUNK_META_COLUMNS} FROM kb_chunks WHERE id = ?`)
      .get(id) as KbChunkRow
  })
  const updated = tx()
  if (updated) bumpKbVectorEpoch(db)
  return updated
}

export function searchFts(
  db: Db,
  query: string,
  allowedSpaceIds: number[],
  limit: number = 20,
  includeHistorical: boolean = false,
  allowedDeptIds?: number[] | null,
): FtsHit[] {
  const matchQuery = buildFtsMatchQuery(query ?? '')
  if (!matchQuery) return []
  const spaceIds = normalizeSpaceIds(allowedSpaceIds)
  if (spaceIds.length === 0) return []
  const lim = Math.max(1, Math.floor(Number(limit) || 20))

  const latestSql = includeHistorical ? '' : ' AND d.is_latest = 1'
  let deptSql = ''
  const params: Array<string | number> = [matchQuery, idListJson(spaceIds)]
  if (Array.isArray(allowedDeptIds)) {
    const dIds = normalizeSpaceIds(allowedDeptIds)
    if (dIds.length === 0) {
      deptSql = ' AND d.department_id IS NULL'
    } else {
      deptSql = ` AND (d.department_id IS NULL OR d.department_id IN (SELECT value FROM json_each(?)))`
      params.push(idListJson(dIds))
    }
  }
  params.push(lim)
  const sql = `SELECT c.id AS chunk_id, (-bm25(kb_chunks_fts)) AS score
               FROM kb_chunks_fts
               JOIN kb_chunks c ON c.id = kb_chunks_fts.rowid
               JOIN kb_documents d ON d.id = c.doc_id
               WHERE kb_chunks_fts MATCH ?
                 AND d.enabled = 1
                 AND c.space_id IN (SELECT value FROM json_each(?))${latestSql}${deptSql}
               ORDER BY bm25(kb_chunks_fts) ASC, c.id ASC
               LIMIT ?`
  try {
    const rows = cachedStatement(db, sql).all(...params) as FtsHit[]
    return rows.map((r) => ({ chunk_id: Number(r.chunk_id), score: Number(r.score) }))
  } catch {
    return []
  }
}
