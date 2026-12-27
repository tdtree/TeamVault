// 可选「检索精排模型」调用：自动兼容标准 /rerank、TEI、DashScope 原生与 NVIDIA NIM 协议
// 参考 hivemtk 的协议判定与请求/响应转换，仅保留极简纯 TypeScript 实现。
import { buildModelUrl, normalizeBaseUrl } from '../ai/llm-client.js'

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

export type RerankProtocol = 'standard' | 'tei' | 'dashscope' | 'nvidia'

export interface RerankCandidateRequest {
  protocol: RerankProtocol
  url: string
  payload: Record<string, unknown>
}

const DEFAULT_RERANK_TIMEOUT_MS = 6000

function parseUrlParts(raw: string): { origin: string; host: string; path: string } {
  const base = normalizeBaseUrl(raw)
  try {
    const u = new URL(base)
    return {
      origin: `${u.protocol}//${u.host}`,
      host: u.hostname.toLowerCase(),
      path: u.pathname.replace(/\/+$/, ''),
    }
  } catch {
    return { origin: base, host: '', path: '' }
  }
}

function isDashscopeNative(base: string, model: string): boolean {
  const { host, path } = parseUrlParts(base)
  if (!host) return false
  if (path.includes('/services/rerank/')) return true
  if (host === 'dashscope.aliyuncs.com') return true
  if (host.endsWith('.maas.aliyuncs.com')) {
    // 工作空间 MaaS 域名：带 compatible-mode/compatible-api 走 OpenAI 兼容（/reranks），否则原生
    if (/compatible-(mode|api)/i.test(path)) return false
    return true
  }
  return false
}

function isNvidiaRerank(base: string, model: string): boolean {
  const { host, path } = parseUrlParts(base)
  if (path.includes('/retrieval/')) return true
  if (host === 'ai.api.nvidia.com' || host === 'integrate.api.nvidia.com') {
    if (/rerank/i.test(model) || path.includes('/retrieval')) return true
  }
  return false
}

function completeDashscopeNativeEndpoint(base: string): string {
  const { origin, path } = parseUrlParts(base)
  if (path.includes('/services/rerank/')) return normalizeBaseUrl(base)
  if (path.endsWith('/api/v1')) {
    return `${origin}${path}/services/rerank/text-rerank/text-rerank`
  }
  return `${origin}/api/v1/services/rerank/text-rerank/text-rerank`
}

function nvidiaEndpoint(base: string, model: string): string {
  const normalized = normalizeBaseUrl(base)
  const { origin, path } = parseUrlParts(normalized)
  if (/\/reranking$/i.test(path)) return normalized
  if (path.includes('/retrieval/')) return `${normalized}/reranking`
  const slug = String(model ?? '').trim().replace(/^nvidia\//i, '')
  // base 可能只到域名或带 /v1，统一落到 {origin}/v1/retrieval/nvidia/{model}/reranking
  return `${origin}/v1/retrieval/nvidia/${slug}/reranking`
}

/**
 * 生成按优先级排列的重排请求候选：
 * 1) 标准 /rerank（OpenAI / 硅基流动 / Jina / Cohere / llama.cpp / 百炼兼容）
 * 2) llama.cpp 根路径 /rerank（当主候选被补了 /v1 时）
 * 3) TEI 原生 {query,texts,truncate}（同路径）
 * DashScope 原生与 NVIDIA NIM 直接生成对应单一协议请求。
 */
export function buildRerankCandidates(input: {
  baseUrl: string
  model: string
  query: string
  documents: string[]
  topN: number
}): RerankCandidateRequest[] {
  const baseUrl = normalizeBaseUrl(input.baseUrl)
  const model = String(input.model ?? '').trim()
  const query = String(input.query ?? '')
  const documents = Array.isArray(input.documents) ? input.documents : []
  const topN = Math.max(1, Math.floor(Number(input.topN) || 6))

  if (isDashscopeNative(baseUrl, model)) {
    const url = completeDashscopeNativeEndpoint(baseUrl)
    return [
      {
        protocol: 'dashscope',
        url,
        payload: {
          model,
          input: { query, documents },
          parameters: { return_documents: false },
        },
      },
    ]
  }

  if (isNvidiaRerank(baseUrl, model)) {
    return [
      {
        protocol: 'nvidia',
        url: nvidiaEndpoint(baseUrl, model),
        payload: {
          model,
          query: { text: query },
          passages: documents.map((text) => ({ text })),
        },
      },
    ]
  }

  let primaryUrl = buildModelUrl(baseUrl, 'rerank')
  const parts = parseUrlParts(baseUrl)
  // 工作空间 MaaS 的 OpenAI 兼容精排端点为复数 /reranks
  if (
    parts.host.endsWith('.maas.aliyuncs.com') &&
    /compatible-(mode|api)/i.test(parts.path) &&
    /\/rerank$/i.test(primaryUrl)
  ) {
    primaryUrl = `${primaryUrl}s`
  }

  const standardBody = { model, query, documents, top_n: topN }
  const teiBody = { query, texts: documents, truncate: true }
  const candidates: RerankCandidateRequest[] = [
    { protocol: 'standard', url: primaryUrl, payload: standardBody },
  ]
  // 仅当主候选是以 /v1/rerank 结尾时，补充根路径候选（llama.cpp server 根 /rerank / TEI 无 /v1）
  if (/\/v1\/rerank$/i.test(primaryUrl)) {
    const altRoot = primaryUrl.replace(/\/v1\/rerank$/i, '/rerank')
    candidates.push({ protocol: 'standard', url: altRoot, payload: standardBody })
    candidates.push({ protocol: 'tei', url: altRoot, payload: teiBody })
  } else {
    candidates.push({ protocol: 'tei', url: primaryUrl, payload: teiBody })
  }
  return candidates
}

export function resolveRerankRequest(input: {
  baseUrl: string
  model: string
  query: string
  documents: string[]
  topN: number
}): RerankCandidateRequest {
  return buildRerankCandidates(input)[0]
}

function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return 0
  if (x >= 0) return 1 / (1 + Math.exp(-x))
  const e = Math.exp(x)
  return e / (1 + e)
}

// 统一将不同精排模型分数归一化到 [0, 1] 区间；若原始输出越界（如原始 logit）则经 sigmoid 映射
export function normalizeRerankScores(results: RerankCallResult[]): RerankCallResult[] {
  if (!Array.isArray(results) || results.length === 0) return []
  const hasOutOfUnit = results.some(
    (r) => !Number.isFinite(r.score) || r.score < 0 || r.score > 1,
  )
  return results.map((r) => {
    const raw = Number.isFinite(r.score) ? r.score : 0
    const normalized = hasOutOfUnit ? sigmoid(raw) : Math.max(0, Math.min(1, raw))
    return { index: r.index, score: normalized }
  })
}

function pickScore(item: any, protocol: RerankProtocol): number {
  if (protocol === 'nvidia') {
    if (item?.logit !== undefined && item?.logit !== null) {
      const n = Number(item.logit)
      return Number.isFinite(n) ? sigmoid(n) : 0
    }
    if (item?.relevance_score !== undefined) {
      const n = Number(item.relevance_score)
      return Number.isFinite(n) ? n : 0
    }
  }
  const raw = item?.relevance_score ?? item?.score ?? item?.relevance ?? item?.logit ?? 0
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

function extractResultArray(payload: any, protocol: RerankProtocol): any[] | null {
  if (protocol === 'dashscope') {
    if (Array.isArray(payload?.output?.results)) return payload.output.results
    return null
  }
  if (protocol === 'nvidia') {
    if (Array.isArray(payload?.rankings)) return payload.rankings
    return null
  }
  if (Array.isArray(payload)) return payload
  if (Array.isArray(payload?.results)) return payload.results
  if (Array.isArray(payload?.data)) return payload.data
  if (Array.isArray(payload?.output?.results)) return payload.output.results
  return null
}

function parseRerankPayload(
  protocol: RerankProtocol,
  payload: any,
  documentsLength: number,
): RerankCallResult[] | null {
  if (!payload || typeof payload !== 'object') {
    // 顶层数组也是合法响应
    if (!Array.isArray(payload)) return null
  }
  if (protocol === 'dashscope' && typeof payload?.code === 'string' && payload.code.trim()) {
    return null
  }
  if (protocol === 'nvidia' && payload?.error && payload.error.message) return null
  if (payload?.error && typeof payload.error === 'object' && payload.error.message) return null
  if (payload?.ok === false) return null

  const rawList = extractResultArray(payload, protocol)
  if (!rawList) return null

  const byIndex = new Map<number, number>()
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const idx = item.index === undefined || item.index === null ? i : Number(item.index)
    if (!Number.isInteger(idx) || idx < 0 || idx >= documentsLength) continue
    const score = pickScore(item, protocol)
    const prev = byIndex.get(idx)
    if (prev === undefined || score > prev) byIndex.set(idx, score)
  }
  if (byIndex.size === 0) return null

  const normalized = normalizeRerankScores(
    Array.from(byIndex.entries()).map(([index, score]) => ({ index, score })),
  )
  return normalized.sort((a, b) => b.score - a.score || a.index - b.index)
}

function canRetryRerankStatus(status: number): boolean {
  return status === 400 || status === 404 || status === 405 || status === 415 || status === 422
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
  const topN = Number.isFinite(Number(input?.topN)) ? Math.max(1, Math.floor(Number(input.topN))) : 6
  const candidates = buildRerankCandidates({
    baseUrl,
    model: String(input?.model ?? '').trim(),
    query,
    documents,
    topN,
  })

  let lastReason = '无可用响应'
  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci]
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    if (typeof (timer as any).unref === 'function') (timer as any).unref()

    let res: any
    let status = 0
    try {
      res = await fetchImpl(cand.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(cand.payload),
        signal: controller.signal,
      })
      status = Number(res?.status) || (res?.ok === false ? 0 : 200)
    } catch (err: any) {
      const reason = timedOut
        ? `请求超时（${timeoutMs}ms）`
        : String(err?.name === 'AbortError' ? '请求已中止' : (err?.message ?? err))
      // 网络错误 / 超时不重试、不中断；错误信息严禁回显 API Key
      throw new Error(reason.split(apiKey).join('***'))
    } finally {
      clearTimeout(timer)
    }

    const ok =
      Boolean(res?.ok) || (Number.isFinite(status) && status >= 200 && status < 400)
    if (!ok) {
      lastReason = `HTTP ${status || '未知'}`
      if (canRetryRerankStatus(status) && ci < candidates.length - 1) continue
      return null
    }

    let payload: any
    try {
      if (typeof res.json === 'function') payload = await res.json()
      else payload = JSON.parse(String(await res.text()))
    } catch {
      lastReason = '响应不是合法 JSON'
      if (ci < candidates.length - 1) continue
      return null
    }
    const parsed = parseRerankPayload(cand.protocol, payload, documents.length)
    if (parsed && parsed.length > 0) return parsed
    lastReason = '响应无可用精排结果'
    if (ci < candidates.length - 1) continue
    return null
  }
  throw new Error(lastReason)
}

export interface RerankProvider {
  id?: string
  name?: string
  endpointUrl: string
  apiKey: string
  model: string
  enabled?: boolean
  fallbackModels?: string[]
  timeoutMs?: number
}

export interface RerankProvidersInput {
  query: string
  documents: string[]
  topN: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * V2 多提供商精排：严格请求 provider.endpointUrl（绝不补全/追加后缀），
 * 同提供商内依次尝试 [model, ...fallbackModels]，失败后顺序切换下一个提供商。
 */
export async function callRerankProviders(
  providers: RerankProvider[],
  input: RerankProvidersInput,
): Promise<RerankCallResult[] | null> {
  const list = Array.isArray(providers) ? providers : []
  const query = String(input?.query ?? '').trim()
  const documents = Array.isArray(input?.documents)
    ? input.documents.map((d) => String(d ?? ''))
    : []
  if (!query || documents.length === 0) return null
  const topN = Number.isFinite(Number(input?.topN))
    ? Math.max(1, Math.floor(Number(input.topN)))
    : 6
  const defaultTimeout =
    typeof input?.timeoutMs === 'number' &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_RERANK_TIMEOUT_MS
  const fetchImpl = input?.fetchImpl ?? globalThis.fetch

  for (const provider of list) {
    if (!provider || provider.enabled === false) continue
    const endpointUrl = String(provider.endpointUrl ?? '').trim()
    if (!endpointUrl) continue
    const apiKey = String(provider.apiKey ?? '').trim()
    const models: string[] = []
    const pushModel = (raw: unknown): void => {
      const m = String(raw ?? '').trim()
      if (m && !models.includes(m)) models.push(m)
    }
    pushModel(provider.model)
    if (Array.isArray(provider.fallbackModels)) {
      for (const fm of provider.fallbackModels) pushModel(fm)
    }
    if (models.length === 0) continue

    const pTimeoutRaw = Number(provider.timeoutMs)
    const timeoutMs =
      Number.isFinite(pTimeoutRaw) && pTimeoutRaw > 0 ? pTimeoutRaw : defaultTimeout

    const dashscope = isDashscopeNative(endpointUrl, models[0]) ||
      endpointUrl.includes('/services/rerank/')
    const nvidia = !dashscope && (isNvidiaRerank(endpointUrl, models[0]) ||
      endpointUrl.includes('/retrieval/'))

    for (const model of models) {
      type Attempt = { protocol: RerankProtocol; payload: Record<string, unknown> }
      const attempts: Attempt[] = []
      if (dashscope) {
        attempts.push({
          protocol: 'dashscope',
          payload: {
            model,
            input: { query, documents },
            parameters: { return_documents: false },
          },
        })
      } else if (nvidia) {
        attempts.push({
          protocol: 'nvidia',
          payload: {
            model,
            query: { text: query },
            passages: documents.map((text) => ({ text })),
          },
        })
      } else {
        attempts.push({
          protocol: 'standard',
          payload: { model, query, documents, top_n: topN },
        })
        attempts.push({
          protocol: 'tei',
          payload: { query, texts: documents, truncate: true },
        })
      }

      for (let ai = 0; ai < attempts.length; ai++) {
        const attempt = attempts[ai]
        const controller = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
        if (typeof (timer as any).unref === 'function') (timer as any).unref()
        let res: any
        try {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`
          res = await fetchImpl(endpointUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(attempt.payload),
            signal: controller.signal,
          })
        } catch {
          // 网络错误 / 超时：顺序尝试下一个模型或提供商
          void timedOut
          break
        } finally {
          clearTimeout(timer)
        }

        const status = Number(res?.status) || (res?.ok === false ? 0 : 200)
        const ok =
          Boolean(res?.ok) || (Number.isFinite(status) && status >= 200 && status < 400)
        if (!ok) {
          // 仅协议不匹配类 4xx 在同 URL 尝试下一协议；429/5xx/鉴权错误直接切下一模型/提供商
          if (canRetryRerankStatus(status) && ai < attempts.length - 1) continue
          break
        }

        let payload: any
        try {
          if (typeof res.json === 'function') payload = await res.json()
          else payload = JSON.parse(String(await res.text()))
        } catch {
          if (ai < attempts.length - 1) continue
          break
        }
        const parsed = parseRerankPayload(attempt.protocol, payload, documents.length)
        if (parsed && parsed.length > 0) return parsed
        if (ai < attempts.length - 1) continue
      }
    }
  }
  return null
}
