import { describe, expect, it } from 'vitest'
import {
  buildModelUrl,
  buildTeiEmbedUrl,
  createLlmClient,
  parseEmbeddingPayload,
} from '../src/ai/llm-client.js'
import { buildRerankCandidates, callRerank } from '../src/kb/rerank.js'
import { openDatabase } from '../src/ledger/db.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { segmentText } from '../src/kb/tokenizer.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'
import {
  checkEmbedDimConsistency,
  hybridSearchAsync,
} from '../src/kb/hybrid-search.js'
import { executeTool } from '../src/ai/chat-router.js'
import type { AuthUser } from '../src/auth/permissions.js'

function jsonResponse(status: number, payload: unknown): any {
  const text = JSON.stringify(payload)
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => text,
    json: async () => payload,
  }
}

function textResponse(status: number, body: string): any {
  return {
    ok: status >= 200 && status < 400,
    status,
    text: async () => body,
  }
}

// ==================== 1) URL 拼接与多协议向量响应解析 ====================

describe('多协议 URL 与响应解析', () => {
  it('bare host 自动补 /v1，已带后缀幂等，TEI 推导 /embed', () => {
    expect(buildModelUrl('http://llama.local:8080', 'embed')).toBe(
      'http://llama.local:8080/v1/embeddings',
    )
    expect(buildModelUrl('http://llama.local:8080/v1', 'embed')).toBe(
      'http://llama.local:8080/v1/embeddings',
    )
    expect(buildModelUrl('http://llama.local:8080', 'chat')).toBe(
      'http://llama.local:8080/v1/chat/completions',
    )
    expect(buildModelUrl('http://llama.local:8080/v1/reranks', 'rerank')).toBe(
      'http://llama.local:8080/v1/reranks',
    )
    expect(buildModelUrl('http://tei.local:8080/embed', 'embed')).toBe(
      'http://tei.local:8080/embed',
    )
    expect(buildTeiEmbedUrl('http://tei.local:8080')).toBe('http://tei.local:8080/embed')
    expect(buildTeiEmbedUrl('http://tei.local:8080/v1')).toBe('http://tei.local:8080/embed')
    expect(buildTeiEmbedUrl('http://tei.local:8080/embed')).toBe('http://tei.local:8080/embed')
  })

  it('parseEmbeddingPayload 兼容 OpenAI / 顶层二维数组 / 对象数组 / 单对象', () => {
    expect(parseEmbeddingPayload({ data: [{ embedding: [0.1, 0.2] }] })).toEqual([[0.1, 0.2]])
    expect(parseEmbeddingPayload([[0.1, 0.2], [0.3, 0.4]], 2)).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ])
    expect(
      parseEmbeddingPayload([{ index: 1, embedding: [0.3, 0.4] }, { index: 0, embedding: [0.1, 0.2] }]),
    ).toEqual([[0.1, 0.2], [0.3, 0.4]])
    expect(parseEmbeddingPayload({ embedding: { values: [0.5, 0.6] } })).toEqual([[0.5, 0.6]])
    expect(() => parseEmbeddingPayload({ data: [{ embedding: [0.1] }] }, 2)).toThrow(/数量不匹配/)
  })
})

// ==================== 2) LlmClient.embed 的 TEI / llama.cpp 兼容 ====================

describe('LlmClient.embed 多协议兼容', () => {
  it('TEI 端点使用 {inputs} 且不发 model，响应顶层二维数组可解析', async () => {
    const calls: Array<{ url: string; body: any; auth: string }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: String(init?.headers?.Authorization ?? ''),
      })
      return jsonResponse(200, [
        [0.1, 0.2],
        [0.3, 0.4],
      ])
    }) as unknown as typeof fetch
    const client = createLlmClient(
      {
        baseUrl: 'http://chat.local/v1',
        apiKey: 'sk-chat',
        chatModel: 'chat',
        visionModel: 'vision',
        embedBaseUrl: 'http://tei.local:8080/embed',
        embedApiKey: 'sk-tei-key',
        embedModel: 'BAAI/bge-m3',
      } as any,
      { fetchImpl },
    )
    const vectors = await client.embed(['第一段', '第二段'])
    expect(vectors).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://tei.local:8080/embed')
    expect(calls[0].body).toEqual({ inputs: ['第一段', '第二段'] })
    expect(calls[0].auth).toBe('Bearer sk-tei-key')
  })

  it('标准 /v1/embeddings 返回 404 时自动兜底 TEI /embed', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
      if (String(url).endsWith('/v1/embeddings')) return textResponse(404, '{"error":"Not Found"}')
      return jsonResponse(200, [[0.7, 0.8]])
    }) as unknown as typeof fetch
    const client = createLlmClient(
      {
        baseUrl: 'http://chat.local/v1',
        apiKey: 'sk-chat',
        chatModel: 'chat',
        visionModel: 'vision',
        embedBaseUrl: 'http://tei.local:8080',
        embedApiKey: 'sk-tei',
        embedModel: 'BAAI/bge-m3',
      } as any,
      { fetchImpl },
    )
    const vectors = await client.embed(['测试'])
    expect(vectors).toEqual([[0.7, 0.8]])
    expect(calls.map((c) => c.url)).toEqual([
      'http://tei.local:8080/v1/embeddings',
      'http://tei.local:8080/embed',
    ])
    expect(calls[1].body).toEqual({ inputs: ['测试'] })
  })

  it('llama.cpp bare host 自动落到 /v1/embeddings 并兼容标准响应', async () => {
    const calls: string[] = []
    const fetchImpl = (async (url: any) => {
      calls.push(String(url))
      return jsonResponse(200, { data: [{ index: 0, embedding: [0.2, 0.4, 0.6] }] })
    }) as unknown as typeof fetch
    const client = createLlmClient(
      {
        baseUrl: 'http://chat.local/v1',
        apiKey: 'sk-chat',
        chatModel: 'chat',
        visionModel: 'vision',
        embedBaseUrl: 'http://llama.local:8080',
        embedApiKey: 'sk-llama',
        embedModel: 'nomic-embed-text',
      } as any,
      { fetchImpl },
    )
    expect(await client.embed(['文本'])).toEqual([[0.2, 0.4, 0.6]])
    expect(calls).toEqual(['http://llama.local:8080/v1/embeddings'])
  })
})

// ==================== 3) Rerank 多协议（NVIDIA / DashScope / TEI / llama.cpp） ====================

describe('callRerank 多协议兼容', () => {
  it('NVIDIA NIM：路径 /v1/retrieval/nvidia/{model}/reranking，rankings.logit 经 sigmoid', async () => {
    const calls: Array<{ url: string; body: any; auth: string }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: String(init?.headers?.Authorization ?? ''),
      })
      return jsonResponse(200, {
        rankings: [
          { index: 1, logit: 2 },
          { index: 0, logit: -1 },
        ],
      })
    }) as unknown as typeof fetch
    const out = await callRerank({
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: 'nvapi-rerank-key',
      model: 'nvidia/llama-3_2-nv-rerankqa-1b-v2',
      query: '差旅标准',
      documents: ['文档甲', '文档乙'],
      topN: 2,
      fetchImpl,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(
      'https://integrate.api.nvidia.com/v1/retrieval/nvidia/llama-3_2-nv-rerankqa-1b-v2/reranking',
    )
    expect(calls[0].body).toEqual({
      model: 'nvidia/llama-3_2-nv-rerankqa-1b-v2',
      query: { text: '差旅标准' },
      passages: [{ text: '文档甲' }, { text: '文档乙' }],
    })
    expect(calls[0].auth).toBe('Bearer nvapi-rerank-key')
    expect(out?.map((r) => r.index)).toEqual([1, 0])
    expect(out?.[0].score).toBeCloseTo(1 / (1 + Math.exp(-2)), 6)
    expect(out?.[1].score).toBeCloseTo(1 / (1 + Math.exp(1)), 6)
  })

  it('NVIDIA 完整 reranking URL 原样使用，不重复拼接 nvidia 前缀', async () => {
    const spec = buildRerankCandidates({
      baseUrl: 'https://ai.api.nvidia.com/v1/retrieval/nvidia/llama-3_2-nv-rerankqa-1b-v2/reranking',
      model: 'nvidia/llama-3_2-nv-rerankqa-1b-v2',
      query: 'q',
      documents: ['d'],
      topN: 2,
    })
    expect(spec).toHaveLength(1)
    expect(spec[0].protocol).toBe('nvidia')
    expect(spec[0].url).toBe(
      'https://ai.api.nvidia.com/v1/retrieval/nvidia/llama-3_2-nv-rerankqa-1b-v2/reranking',
    )
  })

  it('DashScope 原生：/api/v1/services/rerank/text-rerank/text-rerank 请求体与 output.results 解析', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
      return jsonResponse(200, {
        output: {
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.12 },
          ],
        },
      })
    }) as unknown as typeof fetch
    const out = await callRerank({
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: 'sk-dash',
      model: 'gte-rerank',
      query: '报销',
      documents: ['差旅报销制度', '考勤制度'],
      topN: 2,
      fetchImpl,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
    )
    expect(calls[0].body).toEqual({
      model: 'gte-rerank',
      input: { query: '报销', documents: ['差旅报销制度', '考勤制度'] },
      parameters: { return_documents: false },
    })
    expect(out).toEqual([
      { index: 1, score: 0.91 },
      { index: 0, score: 0.12 },
    ])
  })

  it('DashScope 工作空间兼容端点走 /reranks，并在错误响应时返回 null', async () => {
    const urls: string[] = []
    const okFetch = (async (url: any) => {
      urls.push(String(url))
      return jsonResponse(200, {
        results: [
          { index: 1, relevance_score: 0.8 },
          { index: 0, relevance_score: 0.2 },
        ],
      })
    }) as unknown as typeof fetch
    const out = await callRerank({
      baseUrl: 'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-ws',
      model: 'qwen3-rerank',
      query: '合同',
      documents: ['甲', '乙'],
      topN: 2,
      fetchImpl: okFetch,
    })
    expect(urls).toEqual([
      'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/reranks',
    ])
    expect(out?.[0].index).toBe(1)

    const errFetch = (async () =>
      jsonResponse(200, { code: 'InvalidParameter', message: 'bad input' })) as unknown as typeof fetch
    const bad = await callRerank({
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: 'sk-dash',
      model: 'gte-rerank',
      query: '合同',
      documents: ['甲'],
      topN: 1,
      fetchImpl: errFetch,
    })
    expect(bad).toBeNull()
  })

  it('TEI 精排：先标准 /v1/rerank 404 → 根路径标准 400 → TEI {query,texts,truncate} 成功', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = (async (url: any, init: any) => {
      const u = String(url)
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ url: u, body })
      if (u.endsWith('/v1/rerank')) return textResponse(404, '{"error":"Not Found"}')
      if (body.model) return textResponse(400, '{"error":"model not supported"}')
      return jsonResponse(200, [
        { index: 0, score: 0.8 },
        { index: 1, score: 0.3 },
      ])
    }) as unknown as typeof fetch
    const out = await callRerank({
      baseUrl: 'http://tei.local:8080',
      apiKey: 'sk-tei',
      model: 'BAAI/bge-reranker-v2-m3',
      query: '税率',
      documents: ['文档一', '文档二'],
      topN: 2,
      fetchImpl,
    })
    expect(calls.map((c) => c.url)).toEqual([
      'http://tei.local:8080/v1/rerank',
      'http://tei.local:8080/rerank',
      'http://tei.local:8080/rerank',
    ])
    expect(calls[2].body).toEqual({ query: '税率', texts: ['文档一', '文档二'], truncate: true })
    expect('model' in calls[2].body).toBe(false)
    expect(out).toEqual([
      { index: 0, score: 0.8 },
      { index: 1, score: 0.3 },
    ])
  })

  it('llama.cpp 根路径 /rerank 兜底；HTTP 500 不重试直接降级返回 null', async () => {
    const urls: string[] = []
    const llamaFetch = (async (url: any, init: any) => {
      const u = String(url)
      urls.push(u)
      if (u.endsWith('/v1/rerank')) return textResponse(404, '{"error":"Not Found"}')
      const body = JSON.parse(String(init?.body ?? '{}'))
      expect(body.model).toBe('bge-reranker')
      return jsonResponse(200, { results: [{ index: 0, relevance_score: 0.7 }] })
    }) as unknown as typeof fetch
    const out = await callRerank({
      baseUrl: 'http://llama.local:8080',
      apiKey: 'sk-llama',
      model: 'bge-reranker',
      query: 'q',
      documents: ['d1'],
      topN: 1,
      fetchImpl: llamaFetch,
    })
    expect(urls).toEqual(['http://llama.local:8080/v1/rerank', 'http://llama.local:8080/rerank'])
    expect(out).toEqual([{ index: 0, score: 0.7 }])

    let errCalls = 0
    const errFetch = (async () => {
      errCalls++
      return textResponse(500, '{"error":"boom"}')
    }) as unknown as typeof fetch
    const degraded = await callRerank({
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-sf',
      model: 'BAAI/bge-reranker-v2-m3',
      query: 'q',
      documents: ['d1'],
      topN: 1,
      fetchImpl: errFetch,
    })
    expect(degraded).toBeNull()
    expect(errCalls).toBe(1)
  })
})

// ==================== 4) embed_dim 一致性校验与检索提示 ====================

function makeSpace(db: ReturnType<typeof openDatabase>, code: string, name: string): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at)
       VALUES (?, ?, '', '', 'kb_only', 'contract,invoice,payment,quote,expiration', 1, 1, 0, ?)`,
    )
    .run(code, name, Date.now())
  return Number(info.lastInsertRowid)
}

function vec(values: number[]): string {
  return float32ToBase64(toFloat32Normalized(values))
}

describe('向量维度一致性校验与「需重建索引」提示', () => {
  it('混存维度时跳过向量通道、FTS 仍返回命中，并通过 onNotice / executeTool 透出提示', async () => {
    const db = openDatabase(':memory:')
    try {
      const spaceId = makeSpace(db, 'dimtest', '维度测试空间')
      const addChunk = (content: string, values: number[], dim: number) => {
        insertDocumentWithChunks(db, {
          space_id: spaceId,
          title: `文档-${dim}`,
          category: '通用',
          source_path: '',
          file_mtime_date: '2025-09-09',
          content_md: content,
          content_hash: `hash-${content}`,
          chunks: [
            {
              chunk_index: 0,
              heading_path: '',
              page_hint: '',
              content,
              context_text: content,
              segmented_text: segmentText(content),
              embedding: vec(values),
              embed_dim: dim,
            },
          ],
        })
      }
      // 同一授权空间内混存 4 维与 8 维向量切片
      addChunk('差旅住宿费报销标准说明', [1, 0, 0, 0], 4)
      addChunk('合同付款节点注意事项', [0.5, 0.5, 0, 0, 0, 0, 0, 0], 8)

      expect(checkEmbedDimConsistency(db, [spaceId])).toMatchObject({
        consistent: false,
        dims: [4, 8],
      })
      expect(checkEmbedDimConsistency(db, [spaceId]).message).toContain('需重建索引')

      const notices: string[] = []
      const hits = await hybridSearchAsync(db, {
        query: '差旅住宿费',
        allowedSpaceIds: [spaceId],
        queryVector: [1, 0, 0, 0],
        limit: 5,
        onNotice: (m) => notices.push(m),
      })
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0].content).toContain('差旅住宿费')
      expect(notices.join('')).toContain('需重建索引')

      const admin: AuthUser = {
        id: 1,
        username: 'admin',
        is_admin: 1,
        can_view_finance: 1,
        can_view_all_quotes: 1,
        can_edit_ledger: 1,
        can_manage_kb: 1,
        active: 1,
      }
      const toolRes = await executeTool(db, admin, 'search_kb', {
        query: '差旅住宿费',
        queryVector: [1, 0, 0, 0],
      })
      expect(toolRes.ok).toBe(true)
      expect(String(toolRes.data?.warning ?? '')).toContain('需重建索引')
    } finally {
      db.close()
    }
  })

  it('索引维度单一但查询向量维度不符时同样提示需重建索引', () => {
    const db = openDatabase(':memory:')
    try {
      const spaceId = makeSpace(db, 'dimcheck', '单一维度空间')
      insertDocumentWithChunks(db, {
        space_id: spaceId,
        title: '文档',
        category: '通用',
        source_path: '',
        file_mtime_date: '2025-09-09',
        content_md: '付款节点说明',
        content_hash: 'hash-single',
        chunks: [
          {
            chunk_index: 0,
            heading_path: '',
            page_hint: '',
            content: '付款节点说明',
            context_text: '付款节点说明',
            segmented_text: segmentText('付款节点说明'),
            embedding: vec([1, 0, 0, 0]),
            embed_dim: 4,
          },
        ],
      })
      expect(checkEmbedDimConsistency(db, [spaceId], [1, 0, 0, 0]).consistent).toBe(true)
      const mismatch = checkEmbedDimConsistency(db, [spaceId], [1, 0, 0, 0, 0, 0, 0, 0])
      expect(mismatch.consistent).toBe(false)
      expect(mismatch.message).toContain('查询向量维度（8 维）')
      expect(mismatch.message).toContain('需重建索引')
    } finally {
      db.close()
    }
  })
})
