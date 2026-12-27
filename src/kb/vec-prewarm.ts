// 离线向量部分索引与 sqlite-vec 预热脚本：node dist/kb/vec-prewarm.js [--db <path>] [--batch-size 200] [--skip-index]
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { applySqlitePragmas } from '../perf/sqlite-pragmas.js'
import {
  ensureChunkEmbedIndexes,
  hasChunkEmbedIndexes,
  isSqliteVecLoaded,
  loadSqliteVec,
  rebuildChunkVecAsync,
} from './vec-index.js'

export interface VecPrewarmOptions {
  dbPath: string
  batchSize?: number
  skipIndex?: boolean
  log?: (line: string) => void
}

export interface VecPrewarmResult {
  indexesCreated: boolean
  dims: number[]
  syncedChunks: number
  indexMs: number
  vecMs: number
}

export interface ChunkEmbedCarrier {
  chunk_index: number
  content: string
  embedding: string | null
  embed_dim: number
}

function hashChunkText(text: string): string {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

// 复用 kb_chunks 中同 content_hash（或同 docId）的已有向量，防止 parse_cache 内存淘汰后写入空向量覆盖 kb_chunk_vec
export function hydrateChunkEmbeddingsFromDb<T extends ChunkEmbedCarrier>(
  db: Database.Database,
  contentHash: string,
  chunks: T[],
  docId?: number | null,
): { chunks: T[]; hydrated: number; missingIndexes: number[] } {
  const missingBefore = chunks.some((c) => !c.embedding)
  if (!missingBefore || chunks.length === 0) {
    return { chunks, hydrated: 0, missingIndexes: [] }
  }
  const byHash = new Map<string, { b64: string; dim: number }>()
  try {
    const collectRows = (rows: Array<{ content: string; embedding: Buffer | Uint8Array | null; embed_dim: number }>): void => {
      for (const row of rows) {
        if (!row.embedding) continue
        const dim = Number(row.embed_dim) || 0
        if (dim <= 0) continue
        const key = hashChunkText(row.content)
        if (byHash.has(key)) continue
        const buf = Buffer.isBuffer(row.embedding)
          ? row.embedding
          : Buffer.from(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength)
        if (buf.byteLength === 0) continue
        byHash.set(key, { b64: buf.toString('base64'), dim })
      }
    }
    if (contentHash) {
      const rows = db
        .prepare(
          `SELECT c.content, c.embedding, c.embed_dim
           FROM kb_chunks c
           JOIN kb_documents d ON d.id = c.doc_id
           WHERE d.content_hash = ?
             AND c.embedding IS NOT NULL AND c.embed_dim > 0
           LIMIT 500`,
        )
        .all(contentHash) as Array<{ content: string; embedding: Buffer | Uint8Array | null; embed_dim: number }>
      collectRows(rows)
    }
    if (docId && Number.isInteger(docId) && docId > 0) {
      const rows = db
        .prepare(
          `SELECT content, embedding, embed_dim
           FROM kb_chunks
           WHERE doc_id = ? AND embedding IS NOT NULL AND embed_dim > 0
           LIMIT 500`,
        )
        .all(docId) as Array<{ content: string; embedding: Buffer | Uint8Array | null; embed_dim: number }>
      collectRows(rows)
    }
  } catch {
    /* 旧库或缺表时安全降级 */
  }

  let hydrated = 0
  const missingIndexes: number[] = []
  const next = chunks.map((c, idx) => {
    if (c.embedding && c.embed_dim > 0) return c
    const hit = byHash.get(hashChunkText(c.content))
    if (hit) {
      hydrated += 1
      return { ...c, embedding: hit.b64, embed_dim: hit.dim }
    }
    missingIndexes.push(idx)
    return c
  })
  return { chunks: next, hydrated, missingIndexes }
}

export async function runVecPrewarm(opts: VecPrewarmOptions): Promise<VecPrewarmResult> {
  const log = opts.log ?? ((line: string) => console.log(line))
  const db = new Database(opts.dbPath)
  try {
    applySqlitePragmas(db)
    db.pragma('busy_timeout = 30000')
    loadSqliteVec(db)
    if (!isSqliteVecLoaded(db)) {
      throw new Error('sqlite-vec 扩展未能加载，请检查原生库环境')
    }

    let indexesCreated = false
    let indexMs = 0
    if (!opts.skipIndex) {
      if (hasChunkEmbedIndexes(db)) {
        log('[vec-prewarm] 部分向量索引已存在，跳过建索引')
      } else {
        log('[vec-prewarm] 开始创建部分向量索引（仅覆盖 embedding IS NOT NULL AND embed_dim > 0）...')
        const t0 = Date.now()
        ensureChunkEmbedIndexes(db)
        indexMs = Date.now() - t0
        indexesCreated = true
        log(`[vec-prewarm] 部分向量索引创建完成，耗时 ${indexMs}ms`)
      }
    }

    // 借助部分索引在毫秒级探测全部向量维度
    const dimRows = db
      .prepare(
        `SELECT DISTINCT embed_dim AS dim FROM kb_chunks
         WHERE embedding IS NOT NULL AND embed_dim > 0
         ORDER BY embed_dim ASC`,
      )
      .all() as Array<{ dim: number }>
    const dims = dimRows.map((r) => Number(r.dim)).filter((n) => Number.isInteger(n) && n > 0)

    if (dims.length === 0) {
      log('[vec-prewarm] 当前库无已向量化切片（0 行），无需构建 kb_chunk_vec；检索将瞬间跳过向量通道')
      return { indexesCreated, dims: [], syncedChunks: 0, indexMs, vecMs: 0 }
    }
    if (dims.length > 1) {
      log(
        `[vec-prewarm] 检测到多维度混存（${dims.join(' / ')} 维），跳过自动重建；请先在系统设置中执行「重建知识库索引」`,
      )
      return { indexesCreated, dims, syncedChunks: 0, indexMs, vecMs: 0 }
    }

    const dim = dims[0]
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS c FROM kb_chunks WHERE embedding IS NOT NULL AND embed_dim = ?`,
      )
      .get(dim) as { c?: number } | undefined
    const expected = Number(totalRow?.c ?? 0)
    log(`[vec-prewarm] 检测到维度 ${dim}，共 ${expected} 条向量切片，开始分批同步 kb_chunk_vec...`)

    const t1 = Date.now()
    let lastReport = 0
    const syncedChunks = await rebuildChunkVecAsync(db, dim, {
      batchSize: opts.batchSize ?? 200,
      onProgress: (synced) => {
        if (synced - lastReport >= 2000 || synced === expected) {
          lastReport = synced
          log(`[vec-prewarm] 已同步 ${synced} / ${expected}`)
        }
      },
    })
    const vecMs = Date.now() - t1
    log(`[vec-prewarm] kb_chunk_vec 预热完成：${syncedChunks} 条，耗时 ${vecMs}ms`)
    return { indexesCreated, dims, syncedChunks, indexMs, vecMs }
  } finally {
    db.close()
  }
}

function parseCliArgs(argv: string[]): VecPrewarmOptions {
  const dataDir = resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))
  let dbPath = join(dataDir, 'teamvault.sqlite')
  let batchSize = 200
  let skipIndex = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--db' && argv[i + 1]) {
      dbPath = resolve(argv[++i])
    } else if (arg === '--batch-size' && argv[i + 1]) {
      batchSize = Math.max(50, Math.min(2000, Math.floor(Number(argv[++i]) || 200)))
    } else if (arg === '--skip-index') {
      skipIndex = true
    }
  }
  return { dbPath, batchSize, skipIndex }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
let thisFile = ''
try {
  thisFile = fileURLToPath(import.meta.url)
} catch {
  thisFile = ''
}
if (entryPath && thisFile && entryPath === resolve(thisFile)) {
  const opts = parseCliArgs(process.argv.slice(2))
  runVecPrewarm(opts).catch((err) => {
    console.error(`[vec-prewarm] 执行失败：${String(err?.message ?? err)}`)
    process.exitCode = 1
  })
}
