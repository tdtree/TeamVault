// 可选「检索精排模型」调用：标准 /rerank 接口（兼容硅基流动 / Jina / Cohere / 百炼）
import { buildModelUrl } from '../ai/llm-client.js'

export interface RerankCallInput {
  baseUrl: string
  apiKey: string
  model: string
  query: string
  documents: string[]
  topN: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface RerankCallResult {
  index: number
  score: number
}

const DEFAULT_RERANK_TIMEOUT_MS = 6000

/** 从各家响应结构中提取结果数组：results / data / output.results */
function extractResultArray(payload: any): any[] | null {
  if (Array.isArray(payload?.results)) return payload.results
  if (Array.isArray(payload?.data)) return payload.data
  if (Array.isArray(payload?.output?.results)) return payload.output.results
  return null
}

function pickScore(item: any): number {
  const raw = item?.relevance_score ?? item?.score ?? item?.relevance ?? 0
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

export async function callRerank(input: RerankCallInput): Promise<RerankCallResult[] | null> {
  const baseUrl = String(input?.baseUrl ?? '').trim()
  const apiKey = String(input?.apiKey ?? '').trim()
  const query = String(input?.query ?? '').trim()
  const documents = Array.isArray(input?.documents) ? input.documents.map((d) => String(d ?? '')) : []
  if (!baseUrl || !apiKey || !query || documents.length === 0) return null

  const timeoutMs =
    typeof input?.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_RERANK_TIMEOUT_MS
  const fetchImpl = input?.fetchImpl ?? globalThis.fetch
  const url = buildModelUrl(baseUrl, 'rerank')
  const topN = Number.isFinite(Number(input?.topN)) ? Math.max(1, Math.floor(Number(input.topN))) : 6

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()

  let res: Response | any
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: String(input?.model ?? '').trim(),
        query,
        documents,
        top_n: topN,
      }),
      signal: controller.signal,
    })
  } catch (err: any) {
    const reason = timedOut
      ? `请求超时（${timeoutMs}ms）`
      : String(err?.name === 'AbortError' ? '请求已中止' : (err?.message ?? err))
    // 错误信息严禁回显 API Key
    throw new Error(reason.split(apiKey).join('***'))
  } finally {
    clearTimeout(timer)
  }

  if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return null

  let payload: any
  try {
    payload = typeof res.json === 'function' ? await res.json() : JSON.parse(String(await res.text()))
  } catch {
    return null
  }
  if (payload && payload.ok === false) return null

  const rawList = extractResultArray(payload)
  if (!rawList) return null

  const byIndex = new Map<number, number>()
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const idx = item.index === undefined || item.index === null ? i : Number(item.index)
    if (!Number.isInteger(idx) || idx < 0 || idx >= documents.length) continue
    const score = pickScore(item)
    const prev = byIndex.get(idx)
    if (prev === undefined || score > prev) byIndex.set(idx, score)
  }
  if (byIndex.size === 0) return null

  return Array.from(byIndex.entries())
    .map(([index, score]) => ({ index, score }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
}
