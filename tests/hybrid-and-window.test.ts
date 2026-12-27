import { describe, expect, it } from 'vitest'
import { performance } from 'node:perf_hooks'
import { openDatabase } from '../src/ledger/db.js'
import { getSpaceScope, getUserSpaceIds, canAccessSpace, type AuthUser } from '../src/auth/permissions.js'
import { segmentText, tokenizeZh } from '../src/kb/tokenizer.js'
import { chunkMarkdown } from '../src/kb/chunker.js'
import {
  base64ToFloat32,
  dotProduct,
  float32ToBase64,
  toFloat32Normalized,
} from '../src/kb/vector.js'
import {
  deleteDocument,
  getChunkRows,
  getDocument,
  insertDocumentWithChunks,
  listDocuments,
  searchFts,
  updateDocumentWithChunks,
  type ChunkWriteInput,
} from '../src/kb/db.js'
import { clearHybridVectorCache, hybridSearch } from '../src/kb/hybrid-search.js'

// ==================== 测试辅助 ====================

type Db = ReturnType<typeof openDatabase>

function createSpace(db: Db, code: string, name: string, enabled = 1): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at)
       VALUES (?, ?, '', '', 'kb_only', 'contract,invoice,payment,quote,expiration', 1, ?, 0, ?)`,
    )
    .run(code, name, enabled, Date.now())
  return Number(info.lastInsertRowid)
}

function vecBase64(vec: number[]): string {
  return float32ToBase64(toFloat32Normalized(vec))
}

interface SimpleChunkInput {
  content: string
  chunk_index?: number
  heading_path?: string
  page_hint?: string
  context_text?: string
  segmented_text?: string
  embedding?: string | null
  embed_dim?: number
}

function insertDoc(
  db: Db,
  spaceId: number,
  title: string,
  chunks: SimpleChunkInput[],
  opts: { source_path?: string; category?: string; content_hash?: string } = {},
): { docId: number; chunkIds: number[] } {
  const writeChunks: ChunkWriteInput[] = chunks.map((c, i) => ({
    chunk_index: c.chunk_index ?? i,
    heading_path: c.heading_path ?? '',
    page_hint: c.page_hint ?? '',
    content: c.content,
    context_text: c.context_text ?? c.content,
    segmented_text: c.segmented_text ?? segmentText(c.content),
    embedding: c.embedding ?? null,
    embed_dim: c.embed_dim ?? 0,
  }))
  const docId = insertDocumentWithChunks(db, {
    space_id: spaceId,
    title,
    category: opts.category ?? '通用',
    source_path: opts.source_path ?? '',
    file_mtime_date: '2025-09-09',
    content_md: chunks.map((c) => c.content).join('\n\n'),
    content_hash: opts.content_hash ?? `hash-${title}`,
    chunks: writeChunks,
  })
  const chunkIds = getChunkRows(db, { doc_id: docId }).map((r) => Number(r.id))
  return { docId, chunkIds }
}

function expectSortedByRrf(
  hits: ReturnType<typeof hybridSearch>,
  expectedScore: (chunkId: number) => number,
): void {
  for (const hit of hits) {
    expect(hit.score).toBeCloseTo(expectedScore(hit.chunk_id), 10)
  }
  const sorted = [...hits].sort((a, b) => {
    const diff = expectedScore(b.chunk_id) - expectedScore(a.chunk_id)
    return diff !== 0 ? diff : a.chunk_id - b.chunk_id
  })
  expect(hits.map((h) => h.chunk_id)).toEqual(sorted.map((h) => h.chunk_id))
}

// ==================== 分词与切片互补 ====================

describe('tokenizer 与 chunker 基础能力', () => {
  it('Intl.Segmenter 中文分词并过滤纯标点/空白', () => {
    const text = '采购合同编号HT-2025-001，金额100,000元。  \n\t发票！'
    const tokens = tokenizeZh(text)
    expect(tokens).toContain('采购')
    expect(tokens).toContain('合同')
    expect(tokens).toContain('发票')
    expect(tokens).toContain('100,000')
    expect(tokens).not.toContain('，')
    expect(tokens).not.toContain('。')
    expect(tokens).not.toContain('-')
    expect(tokens).not.toContain('！')
    for (const token of tokens) {
      expect(token).toMatch(/[\p{L}\p{N}]/u)
    }
    expect(tokens.some((t) => t.trim() !== t)).toBe(false)
    expect(segmentText(text)).toBe(tokens.join(' '))
    expect(segmentText('，。！？  \r\n')).toBe('')
    expect(tokenizeZh('')).toEqual([])
    expect(tokenizeZh('，。！？')).toEqual([])
  })

  it('chunker 标题栈重置与 context_text 头部格式互补校验', () => {
    const md = [
      '# 主标题',
      '',
      '## 第一节',
      '',
      '### 子节',
      '',
      '内容 A',
      '',
      '# 新主标题',
      '',
      '内容 B',
    ].join('\n')
    const chunks = chunkMarkdown({
      title: '备用标题',
      contentMd: md,
      relPath: 'docs/a.md',
      mtimeDate: '2025-08-08',
    })
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0].heading_path).toBe('主标题 > 第一节 > 子节')
    expect(
      chunks[0].context_text.startsWith('[docs/a.md | 2025-08-08] 主标题 > 第一节 > 子节\n'),
    ).toBe(true)
    expect(chunks.some((c) => c.heading_path === '新主标题' && c.content.includes('内容 B'))).toBe(
      true,
    )
    expect(chunks.map((c) => c.chunk_index)).toEqual(chunks.map((_, i) => i))
    expect(chunks.every((c) => c.content.length <= 500)).toBe(true)
    expect(chunks.every((c) => c.segmented_text.length > 0)).toBe(true)

    // 无 relPath 时 context_text 以 title 作为来源标签
    const noRel = chunkMarkdown({
      title: '标题X',
      contentMd: '# 标题X\n\n正文内容',
      mtimeDate: '2025-01-01',
    })
    expect(noRel.length).toBe(1)
    expect(noRel[0].context_text.startsWith('[标题X | 2025-01-01] 标题X\n')).toBe(true)
  })
})

// ==================== 权限前置隔离 ====================

describe('混合检索权限前置隔离', () => {
  it('仅授权空间 1 时，空间 2 的关键词与向量不会泄露', () => {
    const db = openDatabase(':memory:')
    const space1 = createSpace(db, 's1', '授权空间', 1)
    const space2 = createSpace(db, 's2', '未授权空间', 1)
    const spaceDisabled = createSpace(db, 's3', '停用空间', 0)

    const vec = vecBase64([1, 0, 0])
    const s1Doc = insertDoc(db, space1, '授权文档', [
      { content: '发票 报销 流程说明', segmented_text: segmentText('发票 报销 流程说明'), embedding: vec, embed_dim: 3 },
    ], { source_path: 's1/invoice.md' })
    const s2Doc = insertDoc(db, space2, '未授权文档', [
      { content: '发票 报销 流程说明', segmented_text: segmentText('发票 报销 流程说明'), embedding: vec, embed_dim: 3 },
    ], { source_path: 's2/secret.md' })
    insertDoc(db, spaceDisabled, '停用空间文档', [
      { content: '发票 报销 流程说明', embedding: vec, embed_dim: 3 },
    ])

    // 用户 alice：普通用户，仅授权 space1（space2 未授权，spaceDisabled 已停用）
    const userId = Number(
      db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
             can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
           VALUES ('alice', 'Alice', 'x', 0, 1, 1, 1, 1, 1, 0, ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(userId, space1)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(userId, spaceDisabled)

    const user: AuthUser = {
      id: userId,
      username: 'alice',
      is_admin: 0,
      can_view_finance: 1,
      can_view_all_quotes: 1,
      can_edit_ledger: 1,
      can_manage_kb: 1,
      active: 1,
    }
    expect(getUserSpaceIds(db, userId)).toEqual([space1])
    expect(getSpaceScope(db, user)).toEqual([space1])
    expect(canAccessSpace(db, user, space1)).toBe(true)
    expect(canAccessSpace(db, user, space2)).toBe(false)
    expect(canAccessSpace(db, user, spaceDisabled)).toBe(false)

    const allowed = getSpaceScope(db, user)
    const queryVector = new Float32Array([1, 0, 0])
    const hits = hybridSearch(db, {
      query: '发票',
      allowedSpaceIds: allowed,
      queryVector,
      limit: 10,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.space_id === space1)).toBe(true)
    expect(hits.every((h) => h.source_path.startsWith('s1/'))).toBe(true)
    expect(hits.some((h) => h.chunk_id === s2Doc.chunkIds[0])).toBe(false)
    expect(hits.some((h) => h.chunk_id === s1Doc.chunkIds[0])).toBe(true)

    // FTS 原始召回同样带前置空间过滤，即便查询词完全相同
    const fts1 = searchFts(db, '发票', [space1])
    expect(fts1.length).toBe(1)
    expect(fts1[0].chunk_id).toBe(s1Doc.chunkIds[0])
    expect(searchFts(db, '发票', [space2]).map((h) => h.chunk_id)).toEqual(s2Doc.chunkIds)
    expect(searchFts(db, '发票', [])).toEqual([])
    expect(searchFts(db, '发票', [0, -1])).toEqual([])

    // 确证空间 2 数据本身可被检索，但授权过滤后绝不出现
    const s2Hits = hybridSearch(db, {
      query: '发票',
      allowedSpaceIds: [space2],
      queryVector,
      limit: 10,
    })
    expect(s2Hits.length).toBeGreaterThan(0)
    expect(s2Hits.every((h) => h.space_id === space2)).toBe(true)
    expect(s2Hits.some((h) => h.source_path.startsWith('s2/'))).toBe(true)

    // 空授权 / 非法授权：直接返回空，不执行越权查询
    expect(hybridSearch(db, { query: '发票', allowedSpaceIds: [], queryVector })).toEqual([])
    expect(hybridSearch(db, { query: '发票', allowedSpaceIds: [0, -3], queryVector })).toEqual([])
  })
})

// ==================== FTS + 向量 RRF 融合 ====================

describe('FTS5 + 向量召回 RRF 融合', () => {
  it('按 1/(k+rank) 融合排序，且单通道缺失时优雅降级', () => {
    const db = openDatabase(':memory:')
    const spaceId = createSpace(db, 'rrf', 'RRF 空间', 1)

    const docA = insertDoc(db, spaceId, '文档A', [
      {
        content: '发票 发票 报销结算说明',
        segmented_text: segmentText('发票 发票 报销结算说明'),
        embedding: vecBase64([1, 0, 0, 0]),
        embed_dim: 4,
      },
    ])
    const docB = insertDoc(db, spaceId, '文档B', [
      {
        content: '发票 合同 付款',
        segmented_text: segmentText('发票 合同 付款'),
        embedding: vecBase64([0.8, 0.6, 0, 0]),
        embed_dim: 4,
      },
    ])
    const docC = insertDoc(db, spaceId, '文档C', [
      {
        content: '发票 备忘',
        segmented_text: segmentText('发票 备忘'),
        embedding: vecBase64([0, 1, 0, 0]),
        embed_dim: 4,
      },
    ])
    const docD = insertDoc(db, spaceId, '文档D', [
      {
        content: '货物运输说明',
        segmented_text: segmentText('货物运输说明'),
        embedding: vecBase64([0, 0, 1, 0]),
        embed_dim: 4,
      },
    ])

    const idA = docA.chunkIds[0]
    const idB = docB.chunkIds[0]
    const idC = docC.chunkIds[0]
    const idD = docD.chunkIds[0]

    // 预置向量已 L2 归一化并可解码回原始字节序
    const storedA = getChunkRows(db, { doc_id: docA.docId, includeEmbedding: true })[0]
    expect(storedA.embed_dim).toBe(4)
    expect(Buffer.isBuffer(storedA.embedding)).toBe(true)
    const decodedA = base64ToFloat32(vecBase64([1, 0, 0, 0]))
    expect(Array.from(decodedA)).toEqual([1, 0, 0, 0])
    expect(dotProduct(decodedA, new Float32Array([1, 0, 0, 0]))).toBeCloseTo(1, 5)

    const rrfK = 60
    const queryVector = new Float32Array([1, 0, 0, 0])

    const ftsHits = searchFts(db, '发票', [spaceId], 20)
    expect(ftsHits.map((h) => h.chunk_id).sort()).toEqual([idA, idB, idC].sort())
    const ftsRank = new Map<number, number>()
    ftsHits.forEach((h, i) => ftsRank.set(h.chunk_id, i + 1))

    // 独立计算向量通道排名（点积降序，同分按 chunk_id 升序）
    const dotA = 1
    const dotB = 0.8
    const dotC = 0
    const dotD = 0
    const vectorRanked = [
      { id: idA, score: dotA },
      { id: idB, score: dotB },
      { id: idC, score: dotC },
      { id: idD, score: dotD },
    ].sort((a, b) => b.score - a.score || a.id - b.id)
    const vecRank = new Map<number, number>()
    vectorRanked.forEach((v, i) => vecRank.set(v.id, i + 1))

    const hits = hybridSearch(db, {
      query: '发票',
      allowedSpaceIds: [spaceId],
      queryVector,
      rrfK,
      limit: 6,
      expandWindow: false,
    })
    expect(hits.length).toBe(4)
    expect(hits.map((h) => h.chunk_id).sort()).toEqual([idA, idB, idC, idD].sort())

    const expectedScore = (id: number): number => {
      let score = 0
      const fr = ftsRank.get(id)
      const vr = vecRank.get(id)
      if (fr !== undefined) score += 1 / (rrfK + fr)
      if (vr !== undefined) score += 1 / (rrfK + vr)
      const bestRank = Math.min(fr ?? Number.POSITIVE_INFINITY, vr ?? Number.POSITIVE_INFINITY)
      if (bestRank === 1) score += 0.05
      else if (bestRank <= 3) score += 0.02
      return score
    }
    expectSortedByRrf(hits, expectedScore)

    for (const hit of hits) {
      expect(hit.ftsRank).toBe(ftsRank.get(hit.chunk_id) ?? null)
      expect(hit.vecRank).toBe(vecRank.get(hit.chunk_id) ?? null)
    }
    // 双通道命中的文档 A/B 应排在仅向量命中的 D 之前
    const order = new Map(hits.map((h, i) => [h.chunk_id, i]))
    expect(order.get(idA)!).toBeLessThan(order.get(idD)!)
    expect(order.get(idB)!).toBeLessThan(order.get(idD)!)
    const hitD = hits.find((h) => h.chunk_id === idD)!
    expect(hitD.ftsRank).toBeNull()
    expect(hitD.vecRank).toBe(4)

    // 缺失向量通道：仅 FTS 也能降级出结果
    const ftsOnly = hybridSearch(db, {
      query: '发票',
      allowedSpaceIds: [spaceId],
      rrfK,
      limit: 6,
      expandWindow: false,
    })
    expect(ftsOnly.length).toBe(3)
    expect(ftsOnly.every((h) => h.vecRank === null)).toBe(true)
    expect(ftsOnly.every((h) => h.ftsRank !== null)).toBe(true)
    expectSortedByRrf(ftsOnly, (id) => {
      const r = ftsRank.get(id) as number
      return 1 / (rrfK + r) + (r === 1 ? 0.05 : r <= 3 ? 0.02 : 0)
    })

    // 缺失 FTS 通道（空查询）：仅向量召回
    const vecOnly = hybridSearch(db, {
      query: '',
      allowedSpaceIds: [spaceId],
      queryVector,
      rrfK,
      limit: 6,
      expandWindow: false,
    })
    expect(vecOnly.length).toBe(4)
    expect(vecOnly.every((h) => h.ftsRank === null)).toBe(true)
    expect(vecOnly.every((h) => h.vecRank !== null)).toBe(true)
    expectSortedByRrf(vecOnly, (id) => {
      const r = vecRank.get(id) as number
      return 1 / (rrfK + r) + (r === 1 ? 0.05 : r <= 3 ? 0.02 : 0)
    })
    expect(vecOnly[0].chunk_id).toBe(idA)

    // 双空输入返回空
    expect(hybridSearch(db, { query: '不存在的词XYZ', allowedSpaceIds: [spaceId] })).toEqual([])
  })
})

// ==================== 相邻切片 ±1 窗口扩展 ====================

describe('相邻切片 ±1 窗口扩展', () => {
  it('命中中间块时按顺序拼入前后块并去重，不同文档互不串', () => {
    const db = openDatabase(':memory:')
    const spaceId = createSpace(db, 'win', '窗口空间', 1)

    const docMain = insertDoc(db, spaceId, '主文档', [
      { content: 'ZERO_MARK 起始内容', heading_path: '合同 > 条款', context_text: 'ctx0' },
      { content: 'ONE_MARK 前置内容', heading_path: '合同 > 条款', context_text: 'ctx1' },
      {
        content: 'TWO_MARK 核心命中 违约金 说明',
        heading_path: '合同 > 条款',
        context_text: 'ctx2',
      },
      { content: 'THREE_MARK 后续内容', heading_path: '合同 > 条款', context_text: 'ctx3' },
      { content: 'FOUR_MARK 结尾内容', heading_path: '合同 > 条款', context_text: 'ctx4' },
    ])
    const hits = hybridSearch(db, {
      query: '违约金',
      allowedSpaceIds: [spaceId],
      limit: 6,
    })
    expect(hits.length).toBe(1)
    const hit = hits[0]
    expect(hit.doc_id).toBe(docMain.docId)
    expect(hit.chunk_index).toBe(2)
    const exp = hit.expanded_context
    expect(exp).toContain('ONE_MARK')
    expect(exp).toContain('TWO_MARK')
    expect(exp).toContain('THREE_MARK')
    expect(exp).not.toContain('ZERO_MARK')
    expect(exp).not.toContain('FOUR_MARK')

    const posOne = exp.indexOf('ONE_MARK')
    const posTwo = exp.indexOf('TWO_MARK')
    const posThree = exp.indexOf('THREE_MARK')
    expect(posOne).toBeGreaterThanOrEqual(0)
    expect(posOne).toBeLessThan(posTwo)
    expect(posTwo).toBeLessThan(posThree)
    // 去重：每个切片文本只出现一次
    for (const marker of ['ONE_MARK', 'TWO_MARK', 'THREE_MARK']) {
      expect(exp.split(marker).length - 1).toBe(1)
    }
  })

  it('首块 / 尾块只扩展存在一侧，跨文档相邻块不串联', () => {
    const db = openDatabase(':memory:')
    const spaceId = createSpace(db, 'win2', '窗口边界空间', 1)

    const docFirst = insertDoc(db, spaceId, '首块文档', [
      { content: 'FIRST_ZERO UNIQFIRSTTERM', heading_path: '首 > 节' },
      { content: 'FIRST_ONE 内容', heading_path: '首 > 节' },
      { content: 'FIRST_TWO 内容', heading_path: '首 > 节' },
    ])
    const docLast = insertDoc(db, spaceId, '尾块文档', [
      { content: 'LAST_ZERO 内容', heading_path: '尾 > 节' },
      { content: 'LAST_ONE 内容', heading_path: '尾 > 节' },
      { content: 'LAST_TWO UNIQLASTTERM', heading_path: '尾 > 节' },
    ])

    const firstHits = hybridSearch(db, {
      query: 'UNIQFIRSTTERM',
      allowedSpaceIds: [spaceId],
      limit: 6,
    })
    expect(firstHits.length).toBe(1)
    expect(firstHits[0].doc_id).toBe(docFirst.docId)
    expect(firstHits[0].chunk_index).toBe(0)
    expect(firstHits[0].expanded_context).toContain('FIRST_ZERO')
    expect(firstHits[0].expanded_context).toContain('FIRST_ONE')
    expect(firstHits[0].expanded_context).not.toContain('FIRST_TWO')

    const lastHits = hybridSearch(db, {
      query: 'UNIQLASTTERM',
      allowedSpaceIds: [spaceId],
      limit: 6,
    })
    expect(lastHits.length).toBe(1)
    expect(lastHits[0].doc_id).toBe(docLast.docId)
    expect(lastHits[0].chunk_index).toBe(2)
    expect(lastHits[0].expanded_context).toContain('LAST_ONE')
    expect(lastHits[0].expanded_context).toContain('LAST_TWO')
    expect(lastHits[0].expanded_context).not.toContain('LAST_ZERO')

    // 跨文档同位置块互不串联
    insertDoc(db, spaceId, '跨档甲', [
      { content: 'DOCA_ZERO 内容' },
      { content: 'DOCA_ONE 跨档术语 甲' },
      { content: 'DOCA_TWO 内容' },
    ])
    insertDoc(db, spaceId, '跨档乙', [
      { content: 'DOCB_ZERO 内容' },
      { content: 'DOCB_ONE 跨档术语 乙' },
      { content: 'DOCB_TWO 内容' },
    ])
    const crossHits = hybridSearch(db, {
      query: '跨档术语',
      allowedSpaceIds: [spaceId],
      limit: 6,
    })
    expect(crossHits.length).toBe(2)
    const hitA = crossHits.find((h) => h.expanded_context.includes('DOCA_ONE'))!
    const hitB = crossHits.find((h) => h.expanded_context.includes('DOCB_ONE'))!
    expect(hitA).toBeTruthy()
    expect(hitB).toBeTruthy()
    expect(hitA.expanded_context).toContain('DOCA_ZERO')
    expect(hitA.expanded_context).toContain('DOCA_TWO')
    expect(hitA.expanded_context).not.toContain('DOCB_')
    expect(hitB.expanded_context).toContain('DOCB_ZERO')
    expect(hitB.expanded_context).toContain('DOCB_TWO')
    expect(hitB.expanded_context).not.toContain('DOCA_')
  })

  it('expanded_context 受 maxExpandedChars 与默认 1400 字上限约束', () => {
    const db = openDatabase(':memory:')
    const spaceId = createSpace(db, 'win3', '窗口上限空间', 1)

    insertDoc(db, spaceId, '长文文档', [
      { content: 'LONG_ZERO ' + '甲'.repeat(400), segmented_text: segmentText('普通内容零') },
      { content: 'LONG_ONE 上限命中词 ' + '乙'.repeat(400), segmented_text: segmentText('上限命中词') },
      { content: 'LONG_TWO ' + '丙'.repeat(400), segmented_text: segmentText('普通内容二') },
    ])

    const defaultHits = hybridSearch(db, {
      query: '上限命中词',
      allowedSpaceIds: [spaceId],
      limit: 6,
    })
    expect(defaultHits.length).toBe(1)
    expect(defaultHits[0].expanded_context).toContain('LONG_ZERO')
    expect(defaultHits[0].expanded_context).toContain('LONG_ONE')
    expect(defaultHits[0].expanded_context).toContain('LONG_TWO')
    expect(defaultHits[0].expanded_context.length).toBeLessThanOrEqual(1400)

    const shortHits = hybridSearch(db, {
      query: '上限命中词',
      allowedSpaceIds: [spaceId],
      limit: 6,
      maxExpandedChars: 60,
    })
    expect(shortHits.length).toBe(1)
    expect(shortHits[0].expanded_context.length).toBeLessThanOrEqual(60)
  })
})

// ==================== CRUD / listDocuments / FTS 同步 ====================

describe('kb_documents CRUD 与 FTS 同步清理', () => {
  it('insert / update / delete 同步维护 kb_chunks 与 kb_chunks_fts；listDocuments 过滤搜索', () => {
    const db = openDatabase(':memory:')
    const s1 = createSpace(db, 'crud1', 'CRUD 空间一', 1)
    const s2 = createSpace(db, 'crud2', 'CRUD 空间二', 1)

    const created = insertDoc(
      db,
      s1,
      '采购合同管理办法',
      [
        {
          content: 'oldtokenzzz 旧条款甲乙丙',
          heading_path: '制度 > 总则',
          context_text: '[kb/policy.md | 2025-09-09] 制度 > 总则\noldtokenzzz 旧条款甲乙丙',
          embedding: vecBase64([1, 0]),
          embed_dim: 2,
        },
        {
          content: '第二条 付款条款',
          heading_path: '制度 > 付款',
          embedding: vecBase64([0, 1]),
          embed_dim: 2,
        },
      ],
      { source_path: 'kb/policy.md', category: '制度', content_hash: 'hash-policy' },
    )
    const docId = created.docId
    expect(docId).toBeGreaterThan(0)

    const loaded = getDocument(db, docId, { includeEmbedding: true })
    expect(loaded).not.toBeNull()
    expect(loaded!.doc.title).toBe('采购合同管理办法')
    expect(loaded!.doc.category).toBe('制度')
    expect(loaded!.doc.source_path).toBe('kb/policy.md')
    expect(loaded!.doc.chunk_count).toBe(2)
    expect(loaded!.chunks.map((c) => c.chunk_index)).toEqual([0, 1])
    expect(loaded!.chunks[0].heading_path).toBe('制度 > 总则')
    expect(Buffer.isBuffer(loaded!.chunks[0].embedding)).toBe(true)
    expect(loaded!.chunks[0].embed_dim).toBe(2)
    expect(getDocument(db, 999999)).toBeNull()

    // getChunkRows 维度过滤
    expect(getChunkRows(db, { doc_id: docId }).length).toBe(2)
    expect(getChunkRows(db, { doc_id: docId, includeEmbedding: true })[0].embedding).toBeTruthy()
    expect(getChunkRows(db, { space_id: s1, allowedSpaceIds: [s2] })).toEqual([])
    expect(getChunkRows(db, { docIds: [] })).toEqual([])
    expect(getChunkRows(db, { chunkIds: [] })).toEqual([])

    // listDocuments 过滤：space_id / allowedSpaceIds / search（标题/路径/分类/哈希）
    const other = insertDoc(db, s2, '另一空间文档', [{ content: '其他内容' }], {
      source_path: 'other/doc.md',
      category: '通用',
      content_hash: 'hash-other',
    })
    expect(listDocuments(db, { space_id: s1 }).map((d) => d.id)).toEqual([docId])
    expect(listDocuments(db, { allowedSpaceIds: [s1] }).map((d) => d.id)).toEqual([docId])
    expect(listDocuments(db, { allowedSpaceIds: [] })).toEqual([])
    expect(listDocuments(db, { allowedSpaceIds: undefined }).map((d) => d.id).sort()).toEqual(
      [docId, other.docId].sort(),
    )
    expect(listDocuments(db, { search: '管理办法' }).map((d) => d.id)).toEqual([docId])
    expect(listDocuments(db, { search: 'policy' }).map((d) => d.id)).toEqual([docId])
    expect(listDocuments(db, { search: '制度' }).map((d) => d.id)).toEqual([docId])
    expect(listDocuments(db, { search: 'hash-other' }).map((d) => d.id)).toEqual([other.docId])
    expect(listDocuments(db, { search: '%' })).toEqual([]) // LIKE 通配符被转义
    expect(listDocuments(db, { space_id: s1, search: '不匹配词' })).toEqual([])

    // FTS：插入后可检索
    expect(searchFts(db, 'oldtokenzzz', [s1]).length).toBe(1)
    expect(searchFts(db, 'oldtokenzzz', [s2])).toEqual([])
    expect(searchFts(db, 'oldtokenzzz', [])).toEqual([])

    // 更新：旧 FTS 行必须清除，新内容可检索，切片整体替换
    const updated = updateDocumentWithChunks(db, docId, {
      space_id: s1,
      title: '采购合同管理办法（修订）',
      category: '制度',
      source_path: 'kb/policy-v2.md',
      file_mtime_date: '2025-10-10',
      content_md: '新术语丁戊己\n\n更新后的付款条款',
      content_hash: 'hash-policy-v2',
      chunks: [
        {
          chunk_index: 0,
          heading_path: '制度 > 总则',
          page_hint: '',
          content: 'newtokenzzz 新条款丁戊己',
          context_text: '[kb/policy-v2.md | 2025-10-10] 制度 > 总则\nnewtokenzzz 新条款丁戊己',
          segmented_text: segmentText('newtokenzzz 新条款丁戊己'),
          embedding: vecBase64([0, 0, 1]),
          embed_dim: 3,
        },
        {
          chunk_index: 1,
          heading_path: '制度 > 付款',
          page_hint: '',
          content: '更新后的付款条款',
          context_text: '[kb/policy-v2.md | 2025-10-10] 制度 > 付款\n更新后的付款条款',
          segmented_text: segmentText('更新后的付款条款'),
          embedding: vecBase64([0, 0, 0]),
          embed_dim: 3,
        },
        {
          chunk_index: 2,
          heading_path: '制度 > 附则',
          page_hint: '',
          content: '第三条 附则',
          context_text: '[kb/policy-v2.md | 2025-10-10] 制度 > 附则\n第三条 附则',
          segmented_text: segmentText('第三条 附则'),
          embedding: null,
          embed_dim: 0,
        },
      ],
    })
    expect(updated).toBe(docId)
    const afterUpdate = getDocument(db, docId)!
    expect(afterUpdate.doc.title).toBe('采购合同管理办法（修订）')
    expect(afterUpdate.doc.source_path).toBe('kb/policy-v2.md')
    expect(afterUpdate.doc.chunk_count).toBe(3)
    expect(afterUpdate.chunks.map((c) => c.chunk_index)).toEqual([0, 1, 2])
    expect(searchFts(db, 'oldtokenzzz', [s1])).toEqual([])
    expect(searchFts(db, 'newtokenzzz', [s1]).length).toBe(1)
    expect(searchFts(db, '附则', [s1]).length).toBe(1)
    const ftsRowsAfterUpdate = db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts`).get() as any
    const chunkRowsAfterUpdate = db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks`).get() as any
    expect(ftsRowsAfterUpdate.c).toBe(chunkRowsAfterUpdate.c)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid NOT IN (SELECT id FROM kb_chunks)`).get() as any).c,
    ).toBe(0)

    // 删除：文档/切片/FTS 全部同步清理，无孤儿行
    deleteDocument(db, docId)
    expect(getDocument(db, docId)).toBeNull()
    expect(searchFts(db, 'newtokenzzz', [s1])).toEqual([])
    expect(searchFts(db, '附则', [s1])).toEqual([])
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks WHERE doc_id = ?`).get(docId) as any).c).toBe(0)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE chunk_id = ?`).get(docId) as any).c).toBe(0)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid NOT IN (SELECT id FROM kb_chunks)`).get() as any).c,
    ).toBe(0)
    // 其他空间文档不受影响；更新不存在文档时报错
    expect(getDocument(db, other.docId)).not.toBeNull()
    expect(() =>
      updateDocumentWithChunks(db, 999999, {
        space_id: s1,
        title: '不存在',
        content_md: '',
        content_hash: 'missing',
        chunks: [],
      }),
    ).toThrow()
  })
})

// ==================== 1,000 切片混合检索性能 ====================

describe('1,000 条切片混合检索性能', () => {
  it('批量插入 1000 切片（带 embedding）后单次 hybridSearch 中位数 < 10ms', () => {
    const db = openDatabase(':memory:')
    const spaceId = createSpace(db, 'perf', '性能空间', 1)
    const dim = 8

    const docCount = 100
    const chunksPerDoc = 10
    let totalChunks = 0
    for (let d = 0; d < docCount; d++) {
      const chunks: ChunkWriteInput[] = []
      for (let c = 0; c < chunksPerDoc; c++) {
        const idx = d * chunksPerDoc + c
        const content =
          idx % 10 === 0
            ? `第${idx}条 报销 差旅 标准说明 合同 金额 ${idx}`
            : `第${idx}条 会议 纪要 归档 资料 编号 ${idx}`
        const vec = Array.from({ length: dim }, (_, k) => Math.sin(idx * 0.11 + k * 0.7) + (k === 0 ? 0.25 : 0))
        chunks.push({
          chunk_index: c,
          heading_path: `文档${d} > 节${c}`,
          page_hint: '',
          content,
          context_text: `[perf/${d}.md | 2025-09-09] 文档${d} > 节${c}\n${content}`,
          segmented_text: segmentText(content),
          embedding: vecBase64(vec),
          embed_dim: dim,
        })
        totalChunks++
      }
      insertDocumentWithChunks(db, {
        space_id: spaceId,
        title: `性能文档 ${d}`,
        category: '通用',
        source_path: `perf/${d}.md`,
        file_mtime_date: '2025-09-09',
        content_md: chunks.map((c) => c.content).join('\n'),
        content_hash: `hash-perf-${d}`,
        chunks,
      })
    }
    expect(totalChunks).toBe(1000)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks WHERE space_id = ?`).get(spaceId) as any).c).toBe(1000)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts`).get() as any).c).toBe(1000)

    const queryVector = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0])
    const runOnce = () =>
      hybridSearch(db, {
        query: '报销',
        allowedSpaceIds: [spaceId],
        queryVector,
        limit: 6,
      })

    // 热身一次：加载向量缓存与编译预处理语句
    clearHybridVectorCache()
    const warm = runOnce()
    expect(warm.length).toBeGreaterThan(0)
    expect(warm.length).toBeLessThanOrEqual(6)
    expect(warm.every((h) => h.space_id === spaceId)).toBe(true)

    const durations: number[] = []
    for (let i = 0; i < 9; i++) {
      const start = performance.now()
      const hits = runOnce()
      durations.push(performance.now() - start)
      expect(hits.length).toBeGreaterThan(0)
    }
    durations.sort((a, b) => a - b)
    const median = durations[Math.floor(durations.length / 2)]
    expect(median).toBeLessThan(10)
    // 结果稳定性与窗口扩展仍生效
    const detail = runOnce()
    expect(detail.length).toBe(warm.length)
    for (const hit of detail) {
      expect(hit.expanded_context.length).toBeLessThanOrEqual(1400)
    }
  })
})
