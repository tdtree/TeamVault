// 知识库向量索引重建：使用当前向量模型端点重算全部 kb_chunks 的归一化向量
import { performance } from 'node:perf_hooks'
import type Database from 'better-sqlite3'
import {
  buildModelUrl,
  createLlmClient,
  loadModelConfigs,
} from '../ai/llm-client.js'
import { loadModelConfigV2, type RuntimeProviderEntry } from '../ai/model-config.js'
import { loadOrCreateSecretKey } from '../auth/crypto.js'
import { clearHybridVectorCache } from './hybrid-search.js'
import { rebuildChunkVec } from './vec-index.js'
import { float32ToBlob, toFloat32Normalized } from './vector.js'

export type Db = Database.Database

export interface ReindexKbOptions {
  fetchImpl?: typeof fetch
  secretKey?: Buffer | null
  dataDir?: string
  batchSize?: number
  nowMs?: () => number
}

export interface ReindexKbResult {
  totalChunks: number
  updatedChunks: number
  batches: number
  dimension: number
  model: string
  ms: number
}

const DEFAULT_BATCH_SIZE = 16

function resolveEmbeddingPayload(payload: any, expectedCount: number): number[][] {
  const data = payload?.data
  if (!Array.isArray(data)) throw new Error('向量模型返回格式异常：缺少 data 数组')
  const ordered = data
    .map((item: any, i: number) => ({
      index: Number.isInteger(item?.index) ? Number(item.index) : i,
      embedding: item?.embedding,
    }))
    .sort((a: any, b: any) => a.index - b.index)
  if (ordered.length !== expectedCount) {
    throw new Error(`向量模型返回数量不匹配：期望 ${expectedCount}，实际 ${ordered.length}`)
  }
  return ordered.map((item: any) => {
    if (!Array.isArray(item.embedding)) {
      throw new Error('向量模型返回格式异常：embedding 不是数组')
    }
    return item.embedding.map((v: any) => Number(v))
  })
}

async function readJsonPayload(res: any): Promise<any> {
  if (typeof res?.json === 'function') return await res.json()
  if (typeof res?.text === 'function') {
    const text = await res.text()
    return JSON.parse(text)
  }
  return res
}

export async function reindexKnowledgeBase(
  db: Db,
  opts: ReindexKbOptions = {},
): Promise<ReindexKbResult> {
  const started = performance.now()
  const fetchImpl: typeof fetch = opts.fetchImpl ?? globalThis.fetch

  let secretKey = opts.secretKey ?? null
  if (secretKey === null && opts.dataDir) {
    try {
      secretKey = loadOrCreateSecretKey(opts.dataDir)
    } catch {
      secretKey = null
    }
  }

  let v2EmbedProviders: RuntimeProviderEntry[] = []
  let v2Client: ReturnType<typeof createLlmClient> | null = null
  let v2EmbedModel = ''
  const row = db.prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`).get() as
    | { model_config_v2_json?: string | null }
    | undefined
  if (String(row?.model_config_v2_json ?? '').trim()) {
    try {
      const v2 = loadModelConfigV2(db, secretKey)
      v2EmbedProviders = (v2.embed ?? []).filter(
        (p) => p && p.enabled !== false && String(p.endpointUrl ?? '').trim(),
      )
      if (v2EmbedProviders.length > 0) {
        v2EmbedModel = String(v2EmbedProviders[0].model ?? '').trim()
        v2Client = createLlmClient(
          {
            baseUrl: '',
            apiKey: '',
            chatModel: '',
            visionModel: '',
            embedModel: v2EmbedModel,
            modelConfigV2: v2,
          },
          { fetchImpl, secretKey, modelConfigV2: v2 },
        )
      }
    } catch {
      v2Client = null
      v2EmbedProviders = []
    }
  }

  const { embed } = loadModelConfigs(db, secretKey)
  if (v2Client && v2EmbedModel) {
    // V2 配置：严格请求 provider.endpointUrl 并支持多提供商 / fallbackModels 顺序回退
  } else if (!embed.baseUrl || !embed.apiKey) {
    throw new Error('向量模型未配置：请先在设置页填写接口地址与 API Key')
  }

  const rawBatch = Number(opts.batchSize)
  const batchSize =
    Number.isFinite(rawBatch) && rawBatch > 0 ? Math.floor(rawBatch) : DEFAULT_BATCH_SIZE
  const nowFn = typeof opts.nowMs === 'function' ? opts.nowMs : () => Date.now()

  const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM kb_chunks`).get() as { c: number } | undefined
  const totalChunks = Number(totalRow?.c ?? 0)

  const selectBatch = db.prepare(
    `SELECT id, context_text, content FROM kb_chunks WHERE id > ? ORDER BY id ASC LIMIT ?`,
  )
  const updateChunk = db.prepare(
    `UPDATE kb_chunks SET embedding = ?, embed_dim = ?, updated_at = ? WHERE id = ?`,
  )
  const writeBatch = db.transaction(
    (items: Array<{ id: number; blob: Buffer; dim: number; updatedAt: number }>) => {
      for (const it of items) updateChunk.run(it.blob, it.dim, it.updatedAt, it.id)
    },
  )

  let cursor = 0
  let batches = 0
  let updatedChunks = 0
  let dimension = 0

  while (true) {
    const rows = selectBatch.all(cursor, batchSize) as Array<{
      id: number
      context_text?: string | null
      content?: string | null
    }>
    if (rows.length === 0) break
    cursor = Number(rows[rows.length - 1].id)

    const texts = rows.map((row) => {
      const context = typeof row.context_text === 'string' ? row.context_text : ''
      if (context.trim()) return context
      return typeof row.content === 'string' ? row.content : ''
    })

    const embedUrl = buildModelUrl(embed.baseUrl, 'embed')
    const embedHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${embed.apiKey}`,
    }
    const postEmbed = async (payloadBody: Record<string, unknown>): Promise<any> => {
      try {
        return await fetchImpl(embedUrl, {
          method: 'POST',
          headers: embedHeaders,
          body: JSON.stringify(payloadBody),
        })
      } catch {
        throw new Error('向量模型请求失败，请检查接口地址与网络状态')
      }
    }
    const isOkRes = (resp: any): boolean => {
      const code = Number(resp?.status)
      return Boolean(resp?.ok) || (Number.isFinite(code) && code >= 200 && code < 400)
    }
    const snippetOf = async (resp: any): Promise<string> => {
      try {
        if (typeof resp?.text === 'function') return String((await resp.text()) ?? '')
        if (typeof resp?.json === 'function') return JSON.stringify(await resp.json())
      } catch {
        /* ignore */
      }
      return ''
    }

    let vectors: number[][]
    if (v2Client) {
      try {
        vectors = await v2Client.embed(texts, { inputType: 'passage' })
      } catch (err: any) {
        throw new Error(`向量模型请求失败：${String(err?.message ?? err)}`)
      }
    } else {
      let res: any = await postEmbed({ model: embed.model, input: texts })
      if (!isOkRes(res)) {
        const snippet = await snippetOf(res)
        // NVIDIA 等非对称向量模型要求 input_type：仅针对该错误自动重试一次
        if (/input_type|asymmetric/i.test(snippet)) {
          res = await postEmbed({ model: embed.model, input: texts, input_type: 'passage' })
        }
      }
      if (!isOkRes(res)) {
        const statusNum = Number(res?.status)
        const statusLabel = Number.isFinite(statusNum) && statusNum > 0 ? `（HTTP ${statusNum}）` : ''
        const rawSnippet = await snippetOf(res).catch(() => '')
        const snippet = embed.apiKey ? rawSnippet.split(embed.apiKey).join('***') : rawSnippet
        throw new Error(
          `向量模型请求失败${statusLabel}${snippet ? `：${snippet.slice(0, 160)}` : ''}`,
        )
      }

      let payload: any
      try {
        payload = await readJsonPayload(res)
      } catch {
        throw new Error('向量模型响应解析失败')
      }
      vectors = resolveEmbeddingPayload(payload, texts.length)
    }
    const normalizedVectors = vectors.map((vec) => toFloat32Normalized(vec))
    for (const vec of normalizedVectors) {
      if (vec.length === 0) continue
      if (dimension === 0) dimension = vec.length
      else if (vec.length !== dimension) {
        throw new Error(`向量重建中断：返回维度不一致（${dimension} vs ${vec.length}），请检查唯一启用的向量模型配置`)
      }
    }

    const updatedAt = nowFn()
    const writes: Array<{ id: number; blob: Buffer; dim: number; updatedAt: number }> = []
    for (let i = 0; i < rows.length; i++) {
      const normalized = normalizedVectors[i]
      writes.push({
        id: Number(rows[i].id),
        blob: float32ToBlob(normalized),
        dim: normalized.length,
        updatedAt,
      })
    }
    writeBatch(writes)
    updatedChunks += rows.length
    batches += 1
  }

  // 重建 sqlite-vec 虚拟表，确保维度与最新向量模型一致
  if (dimension > 0) rebuildChunkVec(db, dimension)
  // 旧缓存向量来自旧模型：清空 chunks_json 防止新模型复用旧向量，保留 parsed_md 免重新解析
  const effectiveModel = v2Client ? v2EmbedModel : embed.model
  db.prepare(`UPDATE parse_cache SET embed_model = ?, chunks_json = '[]'`).run(effectiveModel)
  clearHybridVectorCache(db)

  const diff = performance.now() - started
  const ms = Number.isFinite(diff) && diff >= 0 ? Math.round(diff * 1000) / 1000 : 0
  return { totalChunks, updatedChunks, batches, dimension, model: effectiveModel, ms }
}
