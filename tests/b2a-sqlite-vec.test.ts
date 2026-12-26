import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/ledger/db.js'
import {
  deleteDocument,
  insertDocumentWithChunks,
  updateDocumentMetaOnly,
  updateSingleChunk,
} from '../src/kb/db.js'
import { hybridSearch } from '../src/kb/hybrid-search.js'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getChunkVecDim, hasChunkEmbedIndexes, isSqliteVecLoaded, rebuildChunkVec } from '../src/kb/vec-index.js'
import { runVecPrewarm } from '../src/kb/vec-prewarm.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'
import { LruCache } from '../src/perf/lru-cache.js'

function createSpace(db: ReturnType<typeof openDatabase>, code: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
           allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES (?, ?, '', '', 'kb_only', 'contract', 1, 1, 0, ?)`,
      )
      .run(code, code, Date.now()).lastInsertRowid,
  )
}

function b64(vec: number[]): string {
  return float32ToBase64(toFloat32Normalized(vec))
}

describe('B2-A sqlite-vec 向量召回与字节预算缓存', () => {
  it('LruCache 支持 maxBytes 淘汰、跳过超大单条并实时维护 bytes', () => {
    const cache = new LruCache<string, string>(10, 0, Date.now, {
      maxBytes: 100,
      sizeOf: (v) => v.length,
    })
    cache.set('a', '1'.repeat(40))
    cache.set('b', '2'.repeat(40))
    expect(cache.size).toBe(2)
    expect(cache.bytes).toBe(80)

    // 刷新 a 为最近使用，再写入 c（40B）应淘汰 b 而非 a
    expect(cache.get('a')).toBe('1'.repeat(40))
    cache.set('c', '3'.repeat(40))
    expect(cache.has('b')).toBe(false)
    expect(cache.has('a')).toBe(true)
    expect(cache.has('c')).toBe(true)
    expect(cache.bytes).toBe(80)

    // 单条超过预算直接跳过缓存
    cache.set('huge', 'x'.repeat(101))
    expect(cache.has('huge')).toBe(false)
    expect(cache.bytes).toBe(80)

    cache.delete('a')
    expect(cache.bytes).toBe(40)
    cache.clear()
    expect(cache.bytes).toBe(0)
  })

  it('2,000+ 切片 sqlite-vec KNN 召回、部门与历史版本零感知隔离', () => {
    const db = openDatabase(':memory:')
    expect(isSqliteVecLoaded(db)).toBe(true)

    const s1 = createSpace(db, 'vec_s1')
    const s2 = createSpace(db, 'vec_s2')
    const dim = 8

    // 批量插入 2,000 个背景切片（无全库 JS 向量缓存）
    for (let d = 0; d < 200; d++) {
      const chunks = Array.from({ length: 10 }, (_, c) => {
        const idx = d * 10 + c
        const vec = Array.from({ length: dim }, (_, k) =>
          k === 0 ? 0.05 : Math.sin(idx * 0.13 + k * 0.9),
        )
        return {
          chunk_index: c,
          heading_path: `D${d}`,
          content: `背景文档 ${idx}`,
          context_text: `背景文档 ${idx}`,
          embedding: b64(vec),
          embed_dim: dim,
        }
      })
      insertDocumentWithChunks(db, {
        space_id: s1,
        department_id: null,
        title: `bg-${d}`,
        content_md: 'bg',
        content_hash: `bg-${d}`,
        chunks,
      })
    }

    // 精确插入 4 个带不同部门/空间/版本标签的目标文档，向量均接近 [1,0,...]
    const targetVec = b64([1, 0, 0, 0, 0, 0, 0, 0])
    const pubDoc = insertDocumentWithChunks(db, {
      space_id: s1,
      department_id: null,
      title: 'pub',
      content_md: '公共目标文档',
      content_hash: 'h-pub',
      chunks: [{ chunk_index: 0, content: '公共目标文档', context_text: '公共目标文档', embedding: targetVec, embed_dim: dim }],
    })
    const dept5Doc = insertDocumentWithChunks(db, {
      space_id: s1,
      department_id: 5,
      title: 'd5',
      content_md: '部门5私密文档',
      content_hash: 'h-d5',
      chunks: [{ chunk_index: 0, content: '部门5私密文档', context_text: '部门5私密文档', embedding: targetVec, embed_dim: dim }],
    })
    const dept9Doc = insertDocumentWithChunks(db, {
      space_id: s1,
      department_id: 9,
      title: 'd9',
      content_md: '部门9私密文档',
      content_hash: 'h-d9',
      chunks: [{ chunk_index: 0, content: '部门9私密文档', context_text: '部门9私密文档', embedding: targetVec, embed_dim: dim }],
    })
    const otherSpaceDoc = insertDocumentWithChunks(db, {
      space_id: s2,
      department_id: null,
      title: 's2',
      content_md: '其他空间文档',
      content_hash: 'h-s2',
      chunks: [{ chunk_index: 0, content: '其他空间文档', context_text: '其他空间文档', embedding: targetVec, embed_dim: dim }],
    })

    expect(getChunkVecDim(db)).toBe(dim)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunk_vec`).get() as any).c).toBe(2004)

    const q = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0])

    // 仅公共权限（allowedDeptIds=[]）只能命中 pubDoc，绝不见 dept5/dept9/s2
    const pubHits = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      allowedDeptIds: [],
      queryVector: q,
      limit: 5,
      expandWindow: false,
    })
    expect(pubHits[0].doc_id).toBe(pubDoc)
    expect(pubHits.some((h) => h.doc_id === dept5Doc)).toBe(false)
    expect(pubHits.some((h) => h.doc_id === dept9Doc)).toBe(false)
    expect(pubHits.some((h) => h.doc_id === otherSpaceDoc)).toBe(false)

    // 授权 dept 5 可命中 pub + dept5，但仍不可见 dept9 / s2
    const d5Hits = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      allowedDeptIds: [5],
      queryVector: q,
      limit: 5,
      expandWindow: false,
    })
    const d5Docs = new Set(d5Hits.map((h) => h.doc_id))
    expect(d5Docs.has(pubDoc)).toBe(true)
    expect(d5Docs.has(dept5Doc)).toBe(true)
    expect(d5Docs.has(dept9Doc)).toBe(false)
    expect(d5Docs.has(otherSpaceDoc)).toBe(false)

    // 元数据迁移（dept5 -> dept9）后立刻生效
    updateDocumentMetaOnly(db, dept5Doc, { space_id: s1, department_id: 9, title: 'd5-moved' })
    const afterMove = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      allowedDeptIds: [5],
      queryVector: q,
      limit: 5,
      expandWindow: false,
    })
    expect(afterMove.some((h) => h.doc_id === dept5Doc)).toBe(false)

    // 删除文档同步清理 kb_chunk_vec
    deleteDocument(db, dept9Doc)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunk_vec`).get() as any).c).toBe(2003)

    // 单块编辑同步更新向量索引
    const pubChunk = db.prepare(`SELECT id FROM kb_chunks WHERE doc_id = ?`).get(pubDoc) as { id: number }
    updateSingleChunk(db, pubChunk.id, {
      content: '公共文档已翻转向量',
      embedding: b64([0, 0, 0, 0, 0, 0, 0, 1]),
      embed_dim: dim,
    })
    const afterEdit = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      allowedDeptIds: [],
      queryVector: new Float32Array([0, 0, 0, 0, 0, 0, 0, 1]),
      limit: 1,
      expandWindow: false,
    })
    expect(afterEdit[0].doc_id).toBe(pubDoc)
    db.close()
  })

  it('维度混存触发提示并拒绝错误召回，rebuildChunkVec 重建后恢复', () => {
    const db = openDatabase(':memory:')
    const s1 = createSpace(db, 'vec_dim')
    const d1 = insertDocumentWithChunks(db, {
      space_id: s1,
      title: 'dim4',
      content_md: '4维文档',
      content_hash: 'h-4',
      chunks: [{ chunk_index: 0, content: '4维文档', context_text: '4维文档', embedding: b64([1, 0, 0, 0]), embed_dim: 4 }],
    })
    insertDocumentWithChunks(db, {
      space_id: s1,
      title: 'dim2',
      content_md: '2维文档',
      content_hash: 'h-2',
      chunks: [{ chunk_index: 0, content: '2维文档', context_text: '2维文档', embedding: b64([1, 0]), embed_dim: 2 }],
    })
    const notices: string[] = []
    const hits = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      queryVector: new Float32Array([1, 0, 0, 0]),
      onNotice: (m) => notices.push(m),
    })
    expect(hits).toEqual([])
    expect(notices.some((m) => m.includes('需重建索引'))).toBe(true)

    // 统一为 4 维并 rebuild 后恢复召回
    const d2Chunk = db.prepare(`SELECT id FROM kb_chunks WHERE doc_id != ?`).get(d1) as { id: number }
    updateSingleChunk(db, d2Chunk.id, {
      content: '已统一4维',
      embedding: b64([0.9, 0.1, 0, 0]),
      embed_dim: 4,
    })
    expect(rebuildChunkVec(db, 4)).toBe(2)
    const recovered = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [s1],
      queryVector: new Float32Array([1, 0, 0, 0]),
      limit: 2,
      expandWindow: false,
    })
    expect(recovered.length).toBe(2)
    expect(recovered[0].doc_id).toBe(d1)
    expect(hasChunkEmbedIndexes(db)).toBe(true)
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT DISTINCT embed_dim FROM kb_chunks
         WHERE space_id IN (1) AND embedding IS NOT NULL AND embed_dim > 0`,
      )
      .all() as Array<{ detail: string }>
    expect(plan.some((p) => p.detail.includes('idx_kb_chunks_space_embed'))).toBe(true)
    db.close()
  })

  it('runVecPrewarm 可幂等补建部分索引并分批预热 sqlite-vec 虚拟表', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-prewarm-'))
    const dbPath = join(dir, 'test.sqlite')
    try {
      const db = openDatabase(dbPath)
      const s1 = createSpace(db, 'pw')
      insertDocumentWithChunks(db, {
        space_id: s1,
        title: 'pw-doc',
        content_md: '预热测试',
        content_hash: 'h-pw',
        chunks: [{ chunk_index: 0, content: '预热测试', context_text: '预热测试', embedding: b64([1, 0, 0, 0]), embed_dim: 4 }],
      })
      // 模拟旧库缺少部分索引和 kb_chunk_vec
      db.exec(`DROP INDEX IF EXISTS idx_kb_chunks_embed_dim; DROP INDEX IF EXISTS idx_kb_chunks_space_embed; DROP TABLE IF EXISTS kb_chunk_vec;`)
      db.close()

      const res = await runVecPrewarm({ dbPath, batchSize: 100, log: () => {} })
      expect(res.indexesCreated).toBe(true)
      expect(res.dims).toEqual([4])
      expect(res.syncedChunks).toBe(1)

      const res2 = await runVecPrewarm({ dbPath, batchSize: 100, log: () => {} })
      expect(res2.indexesCreated).toBe(false)
      expect(res2.syncedChunks).toBe(1)
    } finally {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          unlinkSync(`${dbPath}${suffix}`)
        } catch {
          /* ignore */
        }
      }
      try {
        rmdirSync(dir)
      } catch {
        /* ignore */
      }
    }
  })
})
