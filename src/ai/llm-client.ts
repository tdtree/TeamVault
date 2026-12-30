// 原生 fetch 调用 OpenAI 兼容接口：普通 JSON / SSE 流式 / Vision / Embedding
import { decryptSecret, isEncryptedSecret } from '../auth/crypto.js'
import type { Db } from '../ledger/db.js'
import {
  loadModelConfigV2,
  MAX_FALLBACK_MODELS,
  resolveNodeBinding,
  suggestFullEndpointUrl,
  type NodeBindingKey,
  type RuntimeModelConfigV2,
  type RuntimeProviderEntry,
  type ThinkingLevel,
} from './model-config.js'
import { fetchWithOptionalProxy, maskUrlSecrets, resolveEffectiveProxy } from './proxy-fetch.js'

// ==================== 对外类型（跨 agent 契约） ====================

export interface ModelEndpointConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export interface ModelConfigs {
  chat: ModelEndpointConfig
  vision: ModelEndpointConfig
  embed: ModelEndpointConfig
  rerank: ModelEndpointConfig
}

// 检索精排（可选）运行时配置
export interface RerankRuntimeConfig {
  enabled: boolean
  sameAsEmbed: boolean
  baseUrl: string
  apiKey: string
  model: string
  topN: number
  /** V2 多提供商精排配置（已解密，仅内部使用） */
  providers?: RuntimeProviderEntry[]
}

export interface LlmConfig {
  baseUrl: string
  apiKey: string
  chatModel: string
  visionModel: string
  embedModel: string
  visionBaseUrl?: string
  visionApiKey?: string
  embedBaseUrl?: string
  embedApiKey?: string
  /** 多提供商 V2 运行时配置（仅内部使用，绝不直接返回客户端） */
  modelConfigV2?: RuntimeModelConfigV2
  chatProviders?: RuntimeProviderEntry[]
  visionProviders?: RuntimeProviderEntry[]
  embedProviders?: RuntimeProviderEntry[]
}

export interface LlmCallMeta {
  model: string
  providerId?: string
  providerName?: string
  nodeKey?: NodeBindingKey
  thinkingLevel?: ThinkingLevel
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  latencyMs: number
  responseFormatFallback?: boolean
}

export interface LlmChatOptions {
  model?: string
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
  /** 按业务节点路由到对应绑定通道与默认思考档位 */
  nodeKey?: NodeBindingKey
  /** 显式覆盖思考档位（仅在提供商 supportsThinking 时下发） */
  thinkingLevel?: ThinkingLevel
  /** 要求上游返回合法 JSON 对象（不支持时自动降级重试一次） */
  responseFormat?: 'json_object'
  /** 可观测用量回调（不影响 chat() 字符串返回契约） */
  onUsage?: (meta: LlmCallMeta) => void
}

const MAX_NON_STREAM_BODY_BYTES = 512 * 1024
const MAX_SSE_BUFFER_CHARS = 1024 * 1024
const MAX_SSE_FULL_CHARS = 2 * 1024 * 1024

// 非流式响应体字节硬上限（≤512KB），防止异常大响应直接打爆堆内存
async function readLimitedText(res: any, maxBytes = MAX_NON_STREAM_BODY_BYTES): Promise<string> {
  const body: any = res?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
        total += chunk.byteLength
        if (total > maxBytes) {
          throw new Error(`响应体超过大小上限（${maxBytes} 字节）`)
        }
        chunks.push(chunk)
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* ignore */
      }
    }
    return Buffer.concat(chunks, total).toString('utf8')
  }
  if (typeof res?.text === 'function') {
    const text = String((await res.text()) ?? '')
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`响应体超过大小上限（${maxBytes} 字节）`)
    }
    return text
  }
  return ''
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b])
  return a ?? b
}

export interface LlmEmbedOptions {
  model?: string
  /** 非对称向量模型（如 NVIDIA）的输入类型：文档 passage / 查询 query */
  inputType?: 'passage' | 'query'
}

export interface LlmClient {
  chat(
    messages: Array<{ role: string; content: string }>,
    opts?: LlmChatOptions,
  ): Promise<string>
  chatStream(
    messages: Array<{ role: string; content: string }>,
    onDelta: (text: string) => void | Promise<void>,
    opts?: LlmChatOptions,
  ): Promise<string>
  vision(prompt: string, imageBase64: string, mimeType: string, opts?: LlmChatOptions): Promise<string>
  embed(texts: string[], opts?: LlmEmbedOptions): Promise<number[][]>
  isConfigured(): boolean
}

export interface LlmFallbackAttempt {
  name: string
  endpointUrl: string
  httpStatus: number | null
  errorDetail: string
}

export class LlmFallbackError extends Error {
  attempts: LlmFallbackAttempt[]
  constructor(attempts: LlmFallbackAttempt[], message?: string) {
    super(
      message ??
        `模型调用失败（已尝试 ${attempts.length} 次）${
          attempts.length > 0 ? `：${attempts[attempts.length - 1].errorDetail}` : ''
        }`,
    )
    this.name = 'LlmFallbackError'
    this.attempts = attempts
  }
}

export interface CreateLlmClientOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  totalTimeoutMs?: number
  now?: () => number
  db?: Db
  secretKey?: Buffer | null
  modelConfigV2?: RuntimeModelConfigV2
}

/** 展开主模型 + 最多 MAX_FALLBACK_MODELS 个去重 fallbackModels。 */
export function expandProviderModels(provider: {
  model?: string
  fallbackModels?: string[]
}): string[] {
  const out: string[] = []
  const push = (raw: unknown): void => {
    const m = String(raw ?? '').trim()
    if (!m || out.includes(m)) return
    if (out.length >= MAX_FALLBACK_MODELS + 1) return
    out.push(m)
  }
  push(provider?.model)
  if (Array.isArray(provider?.fallbackModels)) {
    for (const fm of provider.fallbackModels) {
      if (out.length >= MAX_FALLBACK_MODELS + 1) break
      push(fm)
    }
  }
  return out
}

export interface FailureDescription {
  retryable: boolean
  channelAuthFailure: boolean
}

/** 与 OMC c8d21fc 对齐的错误分类。 */
export function describeFailure(httpStatus: number | null, bodyText: string): FailureDescription {
  const status = typeof httpStatus === 'number' && Number.isFinite(httpStatus) ? httpStatus : null
  const text = String(bodyText ?? '').toLowerCase()
  const authKey =
    /invalid[_\s-]?api[_\s-]?key|api[_\s-]?key[^\n]{0,24}(?:invalid|incorrect)/i.test(text)
  if (status === 401 || authKey) return { retryable: false, channelAuthFailure: true }
  if (status === 404 || status === 408 || status === 429 || (status !== null && status >= 500 && status <= 599)) {
    return { retryable: true, channelAuthFailure: false }
  }
  const mentionsModel = /\bmodel\b|invalid_model/.test(text)
  if (
    (status === 400 || status === 422) &&
    mentionsModel &&
    /(not found|does not exist|unknown|deprecated|invalid_model|unsupported)/.test(text)
  ) {
    return { retryable: true, channelAuthFailure: false }
  }
  if (
    status === 403 &&
    mentionsModel &&
    /(permission|access denied|forbidden|not allowed|no access)/.test(text)
  ) {
    return { retryable: true, channelAuthFailure: false }
  }
  return { retryable: false, channelAuthFailure: false }
}

// ==================== 默认值 ====================

const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1'
const DEFAULT_CHAT_MODEL = 'Qwen/Qwen2.5-32B-Instruct'
const DEFAULT_VISION_MODEL = 'Qwen/Qwen2.5-VL-72B-Instruct'
const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3'
const DEFAULT_RERANK_TOP_N = 6
const RERANK_TOP_N_MIN = 1
const RERANK_TOP_N_MAX = 50

// 端点级超时（调用方显式传 timeoutMs 时仍作为统一覆盖）
export const CHAT_TIMEOUT_MS = 60_000
export const VISION_TIMEOUT_MS = 60_000
export const EMBED_TIMEOUT_MS = 15_000
export const RERANK_TIMEOUT_MS = 15_000

// ==================== 配置读取 ====================

interface AppSettingsLite {
  base_url?: string | null
  api_key_enc?: string | null
  chat_model?: string | null
  vision_model?: string | null
  embed_model?: string | null
  chat_base_url?: string | null
  chat_api_key_enc?: string | null
  vision_same_as_chat?: number | null
  vision_base_url?: string | null
  vision_api_key_enc?: string | null
  embed_same_as_chat?: number | null
  embed_base_url?: string | null
  embed_api_key_enc?: string | null
  rerank_enabled?: number | null
  rerank_same_as_embed?: number | null
  rerank_base_url?: string | null
  rerank_api_key_enc?: string | null
  rerank_model?: string | null
  rerank_top_n?: number | null
  model_config_v2_json?: string | null
}

// 去首尾空白与末尾多余斜杠（保留协议与路径）
export function normalizeBaseUrl(raw: string): string {
  return String(raw ?? '').trim().replace(/\/+$/, '')
}

/**
 * 统一拼接模型接口完整 URL：
 * chat/vision → /v1/chat/completions，embed → /v1/embeddings，rerank → /v1/rerank。
 * - base 已以对应后缀结尾（忽略大小写）时不再重复拼接
 * - base 只有域名/端口（无路径）时自动补 /v1（兼容 llama.cpp llama-server、OpenAI）
 * - TEI 的 /embed、NVIDIA 的 /reranking、DashScope 的 /reranks 原样保留
 */
export function buildModelUrl(baseUrl: string, kind: 'chat' | 'vision' | 'embed' | 'rerank'): string {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) return base
  const lower = base.toLowerCase()
  const m = base.match(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i)
  const basePath = (m && m[2] ? m[2] : '').replace(/\/+$/, '')

  if (kind === 'embed') {
    if (lower.endsWith('/embeddings') || lower.endsWith('/embedding') || lower.endsWith('/embed')) {
      return base
    }
    if (!basePath || basePath === '/') return `${base}/v1/embeddings`
    return `${base}/embeddings`
  }
  if (kind === 'rerank') {
    if (
      lower.endsWith('/rerank') ||
      lower.endsWith('/reranks') ||
      lower.endsWith('/reranking')
    ) {
      return base
    }
    if (!basePath || basePath === '/') return `${base}/v1/rerank`
    return `${base}/rerank`
  }
  // chat / vision
  if (lower.endsWith('/chat/completions')) return base
  if (!basePath || basePath === '/') return `${base}/v1/chat/completions`
  return `${base}/chat/completions`
}

/** 是否已指向 TEI 原生 embedding 端点（/embed） */
export function isTeiEmbedUrl(baseUrl: string): boolean {
  const base = normalizeBaseUrl(baseUrl).toLowerCase()
  return base.endsWith('/embed')
}

/** 推导 TEI 原生 embedding 端点：{base 去掉 /v1 或 /embeddings} + /embed */
export function buildTeiEmbedUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl)
  if (!base) return base
  if (/\/embed$/i.test(base)) return base
  let stripped = base.replace(/\/(v1|v1beta\/openai)$/i, '')
  stripped = stripped.replace(/\/embeddings?$/i, '')
  return `${stripped}/embed`
}

/** 解析各种向量响应：OpenAI data、llama.cpp/TEI 顶层数组或对象数组、单对象 embedding */
export function parseEmbeddingPayload(payload: any, expectedCount?: number): number[][] {
  const toVec = (raw: any): number[] | null => {
    const arr = raw && typeof raw === 'object' && Array.isArray(raw.values) ? raw.values : raw
    if (!Array.isArray(arr) || arr.length === 0) return null
    const vec = arr.map((v: any) => Number(v))
    if (!vec.every((v) => Number.isFinite(v))) return null
    return vec
  }
  const fromObjects = (list: any[]): number[][] => {
    const mapped = list.map((item, i) => {
      const idx = Number.isInteger(item?.index) ? Number(item.index) : i
      const vec = toVec(item?.embedding ?? item)
      return { idx, vec }
    })
    if (mapped.some((m) => m.vec === null)) {
      throw new Error('向量模型返回格式异常：embedding 不是有效数值数组')
    }
    mapped.sort((a, b) => a.idx - b.idx)
    return mapped.map((m) => m.vec as number[])
  }

  let vectors: number[][] | null = null
  if (Array.isArray(payload)) {
    if (payload.length === 0) throw new Error('向量模型返回空数组')
    if (Array.isArray(payload[0]) || (payload[0] && Array.isArray(payload[0].values))) {
      vectors = payload.map((item) => {
        const vec = toVec(item)
        if (!vec) throw new Error('向量模型返回格式异常：顶层数组元素不是向量')
        return vec
      })
    } else if (typeof payload[0] === 'number') {
      vectors = [payload]
    } else {
      vectors = fromObjects(payload)
    }
  } else if (payload && Array.isArray(payload.data)) {
    vectors = fromObjects(payload.data)
  } else if (payload && Array.isArray(payload.embeddings)) {
    vectors =
      Array.isArray(payload.embeddings[0]) ? payload.embeddings : fromObjects(payload.embeddings)
  } else if (payload && Array.isArray(payload.output?.embeddings)) {
    vectors =
      Array.isArray(payload.output.embeddings[0])
        ? payload.output.embeddings
        : fromObjects(payload.output.embeddings)
  } else if (payload && Array.isArray(payload.output?.data)) {
    vectors = fromObjects(payload.output.data)
  } else if (payload && (Array.isArray(payload.embedding) || Array.isArray(payload.embedding?.values))) {
    const vec = toVec(payload.embedding)
    vectors = vec ? [vec] : null
  }
  if (!vectors) throw new Error('向量模型返回格式异常：缺少 data 数组')
  if (typeof expectedCount === 'number' && vectors.length !== expectedCount) {
    throw new Error(`向量模型返回数量不匹配：期望 ${expectedCount}，实际 ${vectors.length}`)
  }
  return vectors
}

function decryptStoredSecret(enc: string | null | undefined, secretKey?: Buffer | null): string {
  const text = String(enc ?? '').trim()
  if (!text) return ''
  if (isEncryptedSecret(text)) {
    if (!secretKey) return ''
    try {
      return decryptSecret(text, secretKey)
    } catch {
      return ''
    }
  }
  // 兼容历史明文配置
  return text
}

function flagIsOn(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && value.trim() === '') return fallback
  const n = Number(value)
  if (Number.isFinite(n)) return n === 1
  return fallback
}

function clampTopN(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_RERANK_TOP_N
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_RERANK_TOP_N
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_RERANK_TOP_N
  const i = Math.floor(n)
  return Math.min(RERANK_TOP_N_MAX, Math.max(RERANK_TOP_N_MIN, i))
}

function readSettingsRow(db: Db): AppSettingsLite {
  try {
    return (
      (db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as AppSettingsLite | undefined) ??
      {}
    )
  } catch {
    return {}
  }
}

/**
 * 解析三模型独立配置：chat / vision / embed（含可选 rerank）各自可独立设置地址、密钥与模型。
 * same_as_chat=1 时复用对话端点；未开启独立配置且字段为空时也不抛错（由调用方报未配置）。
 */
function buildModelConfigs(row: AppSettingsLite, secretKey?: Buffer | null): ModelConfigs {
  const chatModel = String(row.chat_model ?? '').trim() || DEFAULT_CHAT_MODEL
  const visionModel = String(row.vision_model ?? '').trim() || DEFAULT_VISION_MODEL
  const embedModel = String(row.embed_model ?? '').trim() || DEFAULT_EMBED_MODEL
  const rerankModel = String(row.rerank_model ?? '').trim() || DEFAULT_RERANK_MODEL

  const chatBaseUrl = normalizeBaseUrl(
    String(row.chat_base_url ?? '').trim() ||
      String(row.base_url ?? '').trim() ||
      DEFAULT_BASE_URL,
  )
  const chatEnc =
    String(row.chat_api_key_enc ?? '').trim() || String(row.api_key_enc ?? '').trim()
  const chatApiKey = decryptStoredSecret(chatEnc, secretKey)
  const chat: ModelEndpointConfig = { baseUrl: chatBaseUrl, apiKey: chatApiKey, model: chatModel }

  const visionSame = flagIsOn(row.vision_same_as_chat, true)
  const visionRawBase = normalizeBaseUrl(String(row.vision_base_url ?? '').trim())
  const visionRawKey = decryptStoredSecret(row.vision_api_key_enc, secretKey)
  const vision: ModelEndpointConfig = visionSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: visionModel }
    : { baseUrl: visionRawBase, apiKey: visionRawKey, model: visionModel }

  const embedSame = flagIsOn(row.embed_same_as_chat, true)
  const embedRawBase = normalizeBaseUrl(String(row.embed_base_url ?? '').trim())
  const embedRawKey = decryptStoredSecret(row.embed_api_key_enc, secretKey)
  const embed: ModelEndpointConfig = embedSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: embedModel }
    : { baseUrl: embedRawBase, apiKey: embedRawKey, model: embedModel }

  // 精排默认共用向量端点（embed 若共用对话则间接复用对话）
  const rerankSame = flagIsOn(row.rerank_same_as_embed, true)
  const rerankRawBase = normalizeBaseUrl(String(row.rerank_base_url ?? '').trim())
  const rerankRawKey = decryptStoredSecret(row.rerank_api_key_enc, secretKey)
  const rerank: ModelEndpointConfig = rerankSame
    ? { baseUrl: embed.baseUrl, apiKey: embed.apiKey, model: rerankModel }
    : { baseUrl: rerankRawBase, apiKey: rerankRawKey, model: rerankModel }

  return { chat, vision, embed, rerank }
}

function buildRerankRuntime(
  row: AppSettingsLite,
  configs: ModelConfigs,
): RerankRuntimeConfig {
  return {
    enabled: flagIsOn(row.rerank_enabled, false),
    sameAsEmbed: flagIsOn(row.rerank_same_as_embed, true),
    baseUrl: configs.rerank.baseUrl,
    apiKey: configs.rerank.apiKey,
    model: configs.rerank.model,
    topN: clampTopN(row.rerank_top_n),
  }
}

export function loadModelConfigs(db: Db, secretKey?: Buffer | null): ModelConfigs {
  return buildModelConfigs(readSettingsRow(db), secretKey)
}

/**
 * 检索精排（可选）运行时配置：默认关闭；优先读取 V2 配置，否则兼容旧版扁平列。
 */
export function loadRerankConfig(db: Db, secretKey?: Buffer | null): RerankRuntimeConfig {
  const row = readSettingsRow(db)
  if (String(row.model_config_v2_json ?? '').trim()) {
    try {
      const v2 = loadModelConfigV2(db, secretKey)
      const allProviders = Array.isArray(v2.rerank?.providers) ? v2.rerank.providers : []
      const enabledProviders = allProviders.filter(
        (p) => p && p.enabled !== false && String(p.endpointUrl ?? '').trim(),
      )
      const primary = enabledProviders[0] ?? allProviders[0]
      return {
        enabled: Boolean(v2.rerank?.enabled),
        sameAsEmbed: flagIsOn(row.rerank_same_as_embed, true),
        baseUrl: primary ? String(primary.endpointUrl ?? '').trim() : '',
        apiKey: primary ? String(primary.apiKey ?? '').trim() : '',
        model: primary
          ? String(primary.model ?? '').trim()
          : String(row.rerank_model ?? '').trim() || DEFAULT_RERANK_MODEL,
        topN: clampTopN(v2.rerank?.topN ?? row.rerank_top_n),
        providers: enabledProviders.length > 0 ? enabledProviders : allProviders,
      }
    } catch {
      /* 回退旧版解析 */
    }
  }
  const configs = buildModelConfigs(row, secretKey)
  return buildRerankRuntime(row, configs)
}

/**
 * 兼容旧调用方的配置入口：baseUrl/apiKey 指向对话端点，同时把独立视觉/向量端点一并传出。
 */
export function loadLlmConfig(db: Db, secretKey?: Buffer | null): LlmConfig {
  const row = readSettingsRow(db)
  const configs = buildModelConfigs(row, secretKey)
  const out: LlmConfig = {
    baseUrl: configs.chat.baseUrl,
    apiKey: configs.chat.apiKey,
    chatModel: configs.chat.model,
    visionModel: configs.vision.model,
    embedModel: configs.embed.model,
    visionBaseUrl: configs.vision.baseUrl,
    visionApiKey: configs.vision.apiKey,
    embedBaseUrl: configs.embed.baseUrl,
    embedApiKey: configs.embed.apiKey,
  }
  if (String(row.model_config_v2_json ?? '').trim()) {
    try {
      out.modelConfigV2 = loadModelConfigV2(db, secretKey)
    } catch {
      /* 忽略非法 V2 JSON，回退旧版配置 */
    }
  }
  return out
}

// ==================== 响应解析工具 ====================

function isOkResponse(res: any): boolean {
  if (typeof res?.ok === 'boolean') return res.ok
  const status = Number(res?.status)
  return !Number.isFinite(status) || status < 400
}

function statusOf(res: any): number {
  const status = Number(res?.status)
  return Number.isFinite(status) ? status : 200
}

async function readErrorSnippet(res: any): Promise<string> {
  try {
    if (typeof res?.text === 'function') {
      const text = await res.text()
      return String(text ?? '').slice(0, 300)
    }
  } catch {
    /* ignore */
  }
  return ''
}

function contentFromMessagePayload(payload: any): string {
  const choice = payload?.choices?.[0]
  const content = choice?.message?.content ?? choice?.delta?.content ?? choice?.text
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    // 部分兼容接口返回分段内容数组
    return content
      .map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function buildTimeoutSignal(timeoutMs: number): { signal?: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { cleanup: () => {}, timedOut: () => false }
  }
  const controller = new AbortController()
  let timeoutHit = false
  const timer = setTimeout(() => {
    timeoutHit = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
    timedOut: () => timeoutHit,
  }
}

// ==================== 客户端实现 ====================

interface ImageMessagePart {
  type: 'text' | 'image_url'
  text?: string
  image_url?: { url: string }
}

type AnyMessage = { role: string; content: string | ImageMessagePart[] }

export function createLlmClient(config: LlmConfig, opts: CreateLlmClientOptions = {}): LlmClient {
  const customFetchImpl = opts.fetchImpl
  const fetchImpl: typeof fetch = customFetchImpl ?? globalThis.fetch.bind(globalThis)
  // 显式传入的正数 timeoutMs 作为统一覆盖；否则按端点类型使用默认超时
  const overrideTimeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : null
  const totalTimeoutMsRaw = opts.totalTimeoutMs ?? (config as any)?.totalTimeoutMs
  const totalTimeoutMs =
    typeof totalTimeoutMsRaw === 'number' && Number.isFinite(totalTimeoutMsRaw) && totalTimeoutMsRaw > 0
      ? totalTimeoutMsRaw
      : null
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  let runDeadlineAt: number | null = null

  type EndpointKind = 'chat' | 'vision' | 'embed' | 'rerank'

  interface ResolvedEndpoint {
    label: string
    baseUrl: string
    apiKey: string
    model: string
    kind: EndpointKind
  }

  function timeoutFor(ep: ResolvedEndpoint): number {
    if (overrideTimeoutMs !== null) return overrideTimeoutMs
    if (ep.kind === 'embed') return EMBED_TIMEOUT_MS
    if (ep.kind === 'rerank') return RERANK_TIMEOUT_MS
    if (ep.kind === 'vision') return VISION_TIMEOUT_MS
    return CHAT_TIMEOUT_MS
  }

  const chatEndpoint: ResolvedEndpoint = {
    label: '对话模型',
    baseUrl: normalizeBaseUrl(String(config?.baseUrl ?? '')),
    apiKey: String(config?.apiKey ?? '').trim(),
    model: String(config?.chatModel ?? '').trim() || DEFAULT_CHAT_MODEL,
    kind: 'chat',
  }
  const visionBaseGiven =
    config?.visionBaseUrl !== undefined && config?.visionBaseUrl !== null
  const visionKeyGiven = config?.visionApiKey !== undefined && config?.visionApiKey !== null
  const visionEndpoint: ResolvedEndpoint = {
    label: '视觉模型',
    baseUrl: visionBaseGiven ? normalizeBaseUrl(String(config?.visionBaseUrl ?? '')) : chatEndpoint.baseUrl,
    apiKey: visionKeyGiven ? String(config?.visionApiKey ?? '').trim() : chatEndpoint.apiKey,
    model: String(config?.visionModel ?? '').trim() || DEFAULT_VISION_MODEL,
    kind: 'vision',
  }
  const embedBaseGiven = config?.embedBaseUrl !== undefined && config?.embedBaseUrl !== null
  const embedKeyGiven = config?.embedApiKey !== undefined && config?.embedApiKey !== null
  const embedEndpoint: ResolvedEndpoint = {
    label: '向量模型',
    baseUrl: embedBaseGiven ? normalizeBaseUrl(String(config?.embedBaseUrl ?? '')) : chatEndpoint.baseUrl,
    apiKey: embedKeyGiven ? String(config?.embedApiKey ?? '').trim() : chatEndpoint.apiKey,
    model: String(config?.embedModel ?? '').trim() || DEFAULT_EMBED_MODEL,
    kind: 'embed',
  }

  function requireConfigured(ep: ResolvedEndpoint): void {
    if (!ep.baseUrl) throw new Error(`${ep.label}未配置：缺少接口地址`)
    if (!ep.apiKey) throw new Error(`${ep.label}未配置：缺少 API Key，请在设置页配置`)
  }

  function headersFor(ep: ResolvedEndpoint): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    if (ep.apiKey) h.Authorization = `Bearer ${ep.apiKey}`
    return h
  }

  function scrubKey(msg: string, apiKey: string): string {
    const key = String(apiKey ?? '').trim()
    if (!key) return msg
    return msg.split(key).join('***')
  }

  // ==================== V2 多提供商：精确 endpointUrl + 顺序回退 ====================
  type V2AttemptResult<T> =
    | { ok: true; value: T }
    | {
        ok: false
        httpStatus: number | null
        errorDetail: string
        retryable: boolean
        channelAuthFailure?: boolean
      }

  const v2Config: RuntimeModelConfigV2 | null = (() => {
    if (opts.modelConfigV2) return opts.modelConfigV2
    const anyCfg = config as any
    if (anyCfg?.modelConfigV2) return anyCfg.modelConfigV2 as RuntimeModelConfigV2
    if (anyCfg?.v2 && typeof anyCfg.v2 === 'object') return anyCfg.v2 as RuntimeModelConfigV2
    if (anyCfg?.chatProviders || anyCfg?.visionProviders || anyCfg?.embedProviders) {
      return {
        version: 2,
        chat: Array.isArray(anyCfg.chatProviders) ? anyCfg.chatProviders : [],
        vision: Array.isArray(anyCfg.visionProviders) ? anyCfg.visionProviders : [],
        embed: Array.isArray(anyCfg.embedProviders) ? anyCfg.embedProviders : [],
        rerank: { enabled: false, topN: DEFAULT_RERANK_TOP_N, providers: [] },
      }
    }
    if (opts.db) {
      try {
        const row = opts.db
          .prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`)
          .get() as { model_config_v2_json?: string } | undefined
        if (String(row?.model_config_v2_json ?? '').trim()) {
          return loadModelConfigV2(opts.db, opts.secretKey ?? null)
        }
      } catch {
        /* 无 V2 配置则回退旧版逻辑 */
      }
    }
    return null
  })()

  function v2EnabledProviders(list: RuntimeProviderEntry[] | undefined): RuntimeProviderEntry[] {
    if (!Array.isArray(list)) return []
    return list.filter(
      (p) => p && p.enabled !== false && String(p.endpointUrl ?? '').trim().length > 0,
    )
  }

  function v2ModelsFor(provider: RuntimeProviderEntry): string[] {
    return expandProviderModels(provider)
  }

  function v2TimeoutFor(
    provider: RuntimeProviderEntry,
    kind: 'chat' | 'vision' | 'embed',
  ): number {
    let base = overrideTimeoutMs
    if (base === null) {
      const pTimeout = Number((provider as any).timeoutMs)
      if (Number.isFinite(pTimeout) && pTimeout > 0) base = pTimeout
      else if (kind === 'embed') base = EMBED_TIMEOUT_MS
      else if (kind === 'vision') base = VISION_TIMEOUT_MS
      else base = CHAT_TIMEOUT_MS
    }
    if (runDeadlineAt !== null) {
      const remaining = runDeadlineAt - nowFn()
      base = Math.min(base, Math.max(1, Math.floor(remaining)))
    }
    return base
  }

  async function v2Fetch(
    provider: RuntimeProviderEntry,
    url: string,
    body: unknown,
    kind: 'chat' | 'vision' | 'embed',
    gemini = false,
    userSignal?: AbortSignal,
    serializedBody?: string,
  ): Promise<{
    res: any
    status: number
    ok: boolean
    timedOut: boolean
    timeoutMs: number
    error?: string
  }> {
    const timeoutMs = v2TimeoutFor(provider, kind)
    const t = buildTimeoutSignal(timeoutMs)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const key = String(provider.apiKey ?? '').trim()
    if (gemini) {
      if (key) headers['x-goog-api-key'] = key
    } else if (key) {
      headers.Authorization = `Bearer ${key}`
    }
    try {
      const proxyUrl = resolveEffectiveProxy(
        url,
        (provider as any).proxyUrl,
        v2Config?.geminiBypass,
      )
      const res: any = await fetchWithOptionalProxy(
        url,
        {
          method: 'POST',
          headers,
          body: serializedBody ?? JSON.stringify(body),
          signal: combineSignals(t.signal, userSignal),
        },
        { proxyUrl, fetchImpl: customFetchImpl, timeoutMs },
      )
      const status = statusOf(res)
      return { res, status, ok: isOkResponse(res), timedOut: false, timeoutMs }
    } catch (err: any) {
      if (t.timedOut()) {
        return {
          res: null,
          status: 0,
          ok: false,
          timedOut: true,
          timeoutMs,
          error: `请求超时（${timeoutMs}ms）`,
        }
      }
      return {
        res: null,
        status: 0,
        ok: false,
        timedOut: false,
        timeoutMs,
        error: maskUrlSecrets(
          `网络请求失败：${scrubKey(String(err?.message ?? err), key)}`,
        ),
      }
    } finally {
      t.cleanup()
    }
  }

  async function v2ReadBody(res: any): Promise<{ text: string; payload: any }> {
    let text = ''
    let payload: any = null
    try {
      text = await readLimitedText(res, MAX_NON_STREAM_BODY_BYTES)
    } catch (err: any) {
      return { text: String(err?.message ?? err), payload: null }
    }
    if (text.trim()) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
    }
    if (!text.trim() && typeof res?.json === 'function') {
      try {
        payload = await res.json()
        try {
          text = JSON.stringify(payload) ?? ''
        } catch {
          text = ''
        }
      } catch {
        payload = null
      }
    }
    return { text, payload }
  }

  function v2NetworkFailure(f: { error?: string }): V2AttemptResult<never> {
    return {
      ok: false,
      httpStatus: null,
      errorDetail: String(f.error ?? '网络请求失败').slice(0, 300),
      retryable: true,
    }
  }

  function v2HttpFailure(
    f: { status: number },
    bodyText: string,
    provider: RuntimeProviderEntry,
    kind?: 'chat' | 'vision' | 'embed',
  ): V2AttemptResult<never> {
    const status = Number(f.status)
    const httpStatus = Number.isFinite(status) && status > 0 ? status : null
    const snippet = scrubKey(String(bodyText ?? ''), String(provider.apiKey ?? ''))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
    const failure = describeFailure(httpStatus, String(bodyText ?? ''))
    const suggested =
      httpStatus === 404 && kind
        ? suggestFullEndpointUrl(kind, String(provider.endpointUrl ?? ''))
        : null
    const suffix = suggested
      ? `（疑似缺少路径后缀，建议改为 ${maskUrlSecrets(suggested)}）`
      : ''
    return {
      ok: false,
      httpStatus,
      errorDetail: `HTTP ${httpStatus ?? '未知'}${snippet ? `：${snippet}` : ''}${suffix}`.slice(0, 300),
      retryable: failure.retryable,
      channelAuthFailure: failure.channelAuthFailure,
    }
  }

  function missingKeyFailure(provider: RuntimeProviderEntry): V2AttemptResult<never> {
    const hasEnc = Boolean(String(provider.apiKeyEnc ?? '').trim())
    return {
      ok: false,
      httpStatus: null,
      errorDetail: hasEnc
        ? '已保存的 API Key 解密失败（请检查 APP_SECRET 或 data/.secret.key，或重新填写密钥）'
        : '未配置 API Key',
      retryable: false,
      channelAuthFailure: true,
    }
  }

  async function consumeV2Stream(
    res: any,
    onDelta: (text: string) => void | Promise<void>,
  ): Promise<string> {
    let full = ''
    const handleLine = async (rawLine: string): Promise<boolean> => {
      const line = rawLine.replace(/\r$/, '').trim()
      if (!line || !line.startsWith('data:')) return false
      const payloadText = line.slice(5).trim()
      if (!payloadText) return false
      if (payloadText === '[DONE]') return true
      let json: any
      try {
        json = JSON.parse(payloadText)
      } catch {
        return false
      }
      const delta = contentFromMessagePayload(json)
      if (typeof delta === 'string' && delta.length > 0) {
        if (full.length + delta.length > MAX_SSE_FULL_CHARS) {
          throw new Error(`流式输出超过上限（${MAX_SSE_FULL_CHARS} 字符）`)
        }
        full += delta
        await onDelta(delta)
      }
      return false
    }
    const consumeText = async (text: string): Promise<void> => {
      for (const line of text.split(/\r?\n/)) {
        if (await handleLine(line)) return
      }
    }
    const body: any = res?.body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let finished = false
      try {
        while (!finished) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value as Uint8Array, { stream: true })
          let idx = buffer.indexOf('\n')
          while (idx >= 0) {
            const line = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 1)
            if (await handleLine(line)) {
              finished = true
              break
            }
            idx = buffer.indexOf('\n')
          }
          if (!finished && buffer.length > MAX_SSE_BUFFER_CHARS) {
            throw new Error(`流式响应单行超过上限（${MAX_SSE_BUFFER_CHARS} 字符）`)
          }
        }
        if (!finished) {
          buffer += decoder.decode()
          if (buffer.trim()) await handleLine(buffer)
        }
      } finally {
        try {
          if (typeof reader.cancel === 'function') await reader.cancel()
        } catch {
          /* ignore */
        }
      }
    } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
      const decoder = new TextDecoder()
      let buffer = ''
      let finished = false
      for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
        buffer +=
          typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx >= 0) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          if (await handleLine(line)) {
            finished = true
            break
          }
          idx = buffer.indexOf('\n')
        }
        if (finished) break
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new Error(`流式响应单行超过上限（${MAX_SSE_BUFFER_CHARS} 字符）`)
        }
      }
      if (!finished && buffer.trim()) await handleLine(buffer)
    } else if (typeof res?.text === 'function') {
      await consumeText(await readLimitedText(res, MAX_SSE_FULL_CHARS))
    } else if (typeof res?.json === 'function') {
      const payload: any = await res.json()
      const text = contentFromMessagePayload(payload)
      if (typeof text === 'string' && text.length > 0) {
        full += text.slice(0, MAX_SSE_FULL_CHARS)
        await onDelta(full)
      }
    }
    return full
  }

  async function v2ChatOnce(
    provider: RuntimeProviderEntry,
    model: string,
    messages: AnyMessage[],
    options: LlmChatOptions | undefined,
    stream: boolean,
    kind: 'chat' | 'vision',
    onDelta?: (text: string) => void | Promise<void>,
    serializedMessagesJson?: string,
  ): Promise<V2AttemptResult<string>> {
    const apiKey = String(provider.apiKey ?? '').trim()
    if (!apiKey) return missingKeyFailure(provider)
    const url = String(provider.endpointUrl ?? '').trim()
    const extraFields: Record<string, unknown> = {
      model,
      stream: Boolean(stream),
    }
    if (typeof options?.temperature === 'number' && Number.isFinite(options.temperature)) {
      extraFields.temperature = options.temperature
    }
    const optionMax =
      typeof options?.maxTokens === 'number' &&
      Number.isFinite(options.maxTokens) &&
      options.maxTokens > 0
        ? Math.max(1, Math.floor(options.maxTokens))
        : undefined
    const providerMax = Number(provider.maxOutputTokens)
    const maxTokens =
      optionMax ??
      (Number.isFinite(providerMax) && providerMax > 0
        ? Math.max(1, Math.floor(providerMax))
        : undefined)
    if (maxTokens !== undefined) extraFields.max_tokens = maxTokens
    const effThinking: ThinkingLevel | undefined = options?.thinkingLevel ?? provider.defaultThinkingLevel
    if (provider.supportsThinking && effThinking && effThinking !== 'off') {
      extraFields.reasoning_effort = effThinking
    }
    const wantJsonObj = options?.responseFormat === 'json_object' && !stream
    if (wantJsonObj) extraFields.response_format = { type: 'json_object' }
    const callStarted = nowFn()
    const buildBody = (withJsonFmt: boolean): string => {
      const fields = withJsonFmt ? extraFields : (() => {
        const clone = { ...extraFields }
        delete clone.response_format
        return clone
      })()
      return serializedMessagesJson
        ? `${JSON.stringify(fields).slice(0, -1)},"messages":${serializedMessagesJson}}`
        : JSON.stringify({ ...fields, messages })
    }
    let responseFormatFallback = false
    let f = await v2Fetch(provider, url, undefined, kind, false, options?.signal, buildBody(wantJsonObj))
    if (!f.res) return v2NetworkFailure(f)
    if (!f.ok && wantJsonObj && (f.status === 400 || f.status === 422)) {
      const firstErr = await v2ReadBody(f.res)
      if (/response_format|json_object|json schema|unsupported|unknown field|extra inputs/i.test(firstErr.text)) {
        responseFormatFallback = true
        f = await v2Fetch(provider, url, undefined, kind, false, options?.signal, buildBody(false))
        if (!f.res) return v2NetworkFailure(f)
      } else {
        return v2HttpFailure(f, firstErr.text, provider, kind)
      }
    }
    if (!f.ok) {
      const b = await v2ReadBody(f.res)
      return v2HttpFailure(f, b.text, provider, kind)
    }
    if (stream) {
      let full = ''
      try {
        full = await consumeV2Stream(f.res, async (delta) => {
          if (onDelta) await onDelta(delta)
        })
      } catch (err: any) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: `流式响应读取失败：${scrubKey(
            String(err?.message ?? err),
            apiKey,
          )}`.slice(0, 300),
          retryable: full.length === 0,
        }
      }
      if (!full) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: '响应内容为空或格式异常',
          retryable: true,
        }
      }
      return { ok: true, value: full }
    }
    const parsed = await v2ReadBody(f.res)
    if (parsed.payload === null) {
      return {
        ok: false,
        httpStatus: f.status,
        errorDetail: parsed.text.trim() ? '响应不是合法 JSON' : '响应内容为空或格式异常',
        retryable: true,
      }
    }
    const text = contentFromMessagePayload(parsed.payload)
    if (typeof text !== 'string' || text.length === 0) {
      return {
        ok: false,
        httpStatus: f.status,
        errorDetail: 'LLM 返回内容为空或格式异常',
        retryable: true,
      }
    }
    if (options?.onUsage) {
      const u = parsed.payload?.usage
      options.onUsage({
        model,
        providerId: provider.id,
        providerName: provider.name || provider.id,
        nodeKey: options.nodeKey,
        thinkingLevel: effThinking,
        promptTokens: Number.isFinite(Number(u?.prompt_tokens)) ? Number(u.prompt_tokens) : undefined,
        completionTokens: Number.isFinite(Number(u?.completion_tokens)) ? Number(u.completion_tokens) : undefined,
        totalTokens: Number.isFinite(Number(u?.total_tokens)) ? Number(u.total_tokens) : undefined,
        latencyMs: Math.max(0, nowFn() - callStarted),
        responseFormatFallback,
      })
    }
    return { ok: true, value: text }
  }

  function isGeminiEmbedUrl(url: string): boolean {
    if (/:embedContent\b|:batchEmbedContents\b/i.test(url)) return true
    return (
      /(?:generativelanguage|aiplatform)\.googleapis\.com/i.test(url) &&
      /:embed/i.test(url)
    )
  }

  async function v2GeminiEmbedOnce(
    provider: RuntimeProviderEntry,
    model: string,
    inputs: string[],
  ): Promise<V2AttemptResult<number[][]>> {
    const apiKey = String(provider.apiKey ?? '').trim()
    if (!apiKey) return missingKeyFailure(provider)
    const url = String(provider.endpointUrl ?? '').trim()
    const modelName = model.startsWith('models/') ? model : `models/${model}`
    const dims = Number(provider.dimensions)
    const extra =
      Number.isFinite(dims) && dims > 0 ? { outputDimensionality: Math.floor(dims) } : {}
    if (/:batchEmbedContents\b/i.test(url)) {
      const body = {
        requests: inputs.map((text) => ({
          model: modelName,
          content: { parts: [{ text }] },
          ...extra,
        })),
      }
      const f = await v2Fetch(provider, url, body, 'embed', true)
      if (!f.res) return v2NetworkFailure(f)
      if (!f.ok) {
        const b = await v2ReadBody(f.res)
        return v2HttpFailure(f, b.text, provider, 'embed')
      }
      const parsed = await v2ReadBody(f.res)
      if (parsed.payload === null) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: parsed.text.trim() ? '响应不是合法 JSON' : '响应内容为空或格式异常',
          retryable: true,
        }
      }
      try {
        const vectors = parseEmbeddingPayload(parsed.payload, inputs.length)
        return { ok: true, value: vectors }
      } catch (err: any) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: scrubKey(String(err?.message ?? err), apiKey).slice(0, 300),
          retryable: true,
        }
      }
    }
    const out: number[][] = []
    for (const text of inputs) {
      const body = { model: modelName, content: { parts: [{ text }] }, ...extra }
      const f = await v2Fetch(provider, url, body, 'embed', true)
      if (!f.res) return v2NetworkFailure(f)
      if (!f.ok) {
        const b = await v2ReadBody(f.res)
        return v2HttpFailure(f, b.text, provider, 'embed')
      }
      const parsed = await v2ReadBody(f.res)
      if (parsed.payload === null) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: parsed.text.trim() ? '响应不是合法 JSON' : '响应内容为空或格式异常',
          retryable: true,
        }
      }
      try {
        const vecs = parseEmbeddingPayload(parsed.payload, 1)
        out.push(vecs[0])
      } catch (err: any) {
        return {
          ok: false,
          httpStatus: f.status,
          errorDetail: scrubKey(String(err?.message ?? err), apiKey).slice(0, 300),
          retryable: true,
        }
      }
    }
    return { ok: true, value: out }
  }

  async function v2EmbedOnce(
    provider: RuntimeProviderEntry,
    model: string,
    inputs: string[],
    options?: LlmEmbedOptions,
  ): Promise<V2AttemptResult<number[][]>> {
    const apiKey = String(provider.apiKey ?? '').trim()
    if (!apiKey) return missingKeyFailure(provider)
    const url = String(provider.endpointUrl ?? '').trim()
    if (isGeminiEmbedUrl(url)) return v2GeminiEmbedOnce(provider, model, inputs)
    const teiMode = isTeiEmbedUrl(url)
    const dims = Number(provider.dimensions)
    const buildBody = (inputTypeOverride?: 'passage' | 'query'): Record<string, unknown> => {
      if (teiMode) return { inputs }
      const body: Record<string, unknown> = { model, input: inputs }
      if (Number.isFinite(dims) && dims > 0) body.dimensions = Math.floor(dims)
      if (provider.asymmetric === true || inputTypeOverride !== undefined) {
        body.input_type =
          inputTypeOverride ?? (options?.inputType === 'query' ? 'query' : 'passage')
      }
      return body
    }
    let f = await v2Fetch(provider, url, buildBody(), 'embed')
    if (!f.res) return v2NetworkFailure(f)
    if (!f.ok) {
      const firstBody = await v2ReadBody(f.res)
      if (
        !teiMode &&
        provider.asymmetric !== true &&
        f.status !== 401 &&
        f.status !== 403 &&
        /input_type|asymmetric/i.test(firstBody.text)
      ) {
        f = await v2Fetch(provider, url, buildBody('passage'), 'embed')
        if (!f.res) return v2NetworkFailure(f)
        if (!f.ok) {
          const b2 = await v2ReadBody(f.res)
          return v2HttpFailure(f, b2.text, provider, 'embed')
        }
      } else {
        return v2HttpFailure(f, firstBody.text, provider, 'embed')
      }
    }
    const parsed = await v2ReadBody(f.res)
    if (parsed.payload === null) {
      return {
        ok: false,
        httpStatus: f.status,
        errorDetail: parsed.text.trim() ? '响应不是合法 JSON' : '响应内容为空或格式异常',
        retryable: true,
      }
    }
    try {
      const vectors = parseEmbeddingPayload(parsed.payload, inputs.length)
      return { ok: true, value: vectors }
    } catch (err: any) {
      return {
        ok: false,
        httpStatus: f.status,
        errorDetail: scrubKey(String(err?.message ?? err), apiKey).slice(0, 300),
        retryable: true,
      }
    }
  }

  async function v2Run<T>(
    label: string,
    providers: RuntimeProviderEntry[],
    attemptFn: (provider: RuntimeProviderEntry, model: string) => Promise<V2AttemptResult<T>>,
  ): Promise<T> {
    const attempts: LlmFallbackAttempt[] = []
    let lastDetail = ''
    const allSecrets = [
      ...v2EnabledProviders(v2Config?.chat),
      ...v2EnabledProviders(v2Config?.vision),
      ...v2EnabledProviders(v2Config?.embed),
    ]
      .map((p) => String(p.apiKey ?? '').trim())
      .filter(Boolean)
    const scrubAll = (text: string): string =>
      allSecrets.reduce(
        (acc, key) => acc.split(key).join('***'),
        maskUrlSecrets(String(text ?? '')),
      )
    const degradedHint = (detail: string): string =>
      /DEGRADED function cannot be invoked/i.test(detail)
        ? `${detail}（NVIDIA 接口降级：DEGRADED function cannot be invoked，请检查模型名或稍后重试）`
        : detail
    const startedAt = nowFn()
    runDeadlineAt = totalTimeoutMs !== null ? startedAt + totalTimeoutMs : null
    try {
      for (let pi = 0; pi < providers.length; pi++) {
        const provider = providers[pi]
        const models = v2ModelsFor(provider)
        let skipChannel = false
        for (const model of models) {
          if (runDeadlineAt !== null && nowFn() >= runDeadlineAt) {
            const detail = `总超时预算（${totalTimeoutMs}ms）已用尽`
            attempts.push({
              name: String(provider.name || provider.id || model),
              endpointUrl: maskUrlSecrets(String(provider.endpointUrl ?? '').trim()),
              httpStatus: null,
              errorDetail: detail,
            })
            throw new LlmFallbackError(
              attempts,
              `${label}调用失败（已尝试 ${attempts.length} 次）：${detail}`,
            )
          }
          const result = await attemptFn(provider, model)
          if (result.ok) return result.value
          const detail = degradedHint(scrubAll(String(result.errorDetail ?? '调用失败'))).slice(
            0,
            360,
          )
          lastDetail = detail
          attempts.push({
            name: String(provider.name || provider.id || model),
            endpointUrl: maskUrlSecrets(String(provider.endpointUrl ?? '').trim()),
            httpStatus: result.httpStatus,
            errorDetail: detail,
          })
          if (result.channelAuthFailure) {
            // 401 / invalid api key：跳过同通道剩余 fallbackModels，直接跳到下一个独立备用通道
            if (pi >= providers.length - 1) {
              throw new LlmFallbackError(attempts, `${label}调用失败：${detail}`)
            }
            skipChannel = true
            break
          }
          if (!result.retryable) {
            throw new LlmFallbackError(attempts, `${label}调用失败：${detail}`)
          }
          if (runDeadlineAt !== null && nowFn() >= runDeadlineAt) {
            throw new LlmFallbackError(
              attempts,
              `${label}调用失败（已尝试 ${attempts.length} 次）：总超时预算（${totalTimeoutMs}ms）已用尽（${detail}）`,
            )
          }
        }
        if (skipChannel) continue
      }
      throw new LlmFallbackError(
        attempts,
        `${label}调用失败（已尝试 ${attempts.length} 次）${lastDetail ? `：${lastDetail}` : ''}`,
      )
    } finally {
      runDeadlineAt = null
    }
  }

  function resolveChatProvidersAndOpts(options?: LlmChatOptions): {
    providers: RuntimeProviderEntry[]
    opts: LlmChatOptions | undefined
    preferredModel?: string
  } {
    const enabled = v2EnabledProviders(v2Config?.chat)
    if (!options?.nodeKey || !v2Config) return { providers: enabled, opts: options }
    const { binding, provider } = resolveNodeBinding(v2Config, options.nodeKey)
    const effectiveThinking = options.thinkingLevel ?? binding.thinkingLevel
    const preferredModel = binding.modelId?.trim() || undefined
    let ordered = enabled
    if (provider) {
      const match = enabled.find((p) => p.id === provider.id)
      if (match) ordered = [match, ...enabled.filter((p) => p.id !== match.id)]
    }
    return {
      providers: ordered,
      preferredModel,
      opts: { ...options, thinkingLevel: effectiveThinking },
    }
  }

  async function v2DoChat(
    messages: Array<{ role: string; content: string }>,
    options?: LlmChatOptions,
  ): Promise<string> {
    const resolved = resolveChatProvidersAndOpts(options)
    return v2Run('LLM 对话', resolved.providers, (provider, model) => {
      const useModel =
        resolved.preferredModel &&
        resolved.providers[0]?.id === provider.id &&
        model === provider.model
          ? resolved.preferredModel
          : model
      return v2ChatOnce(provider, useModel, messages, resolved.opts, false, 'chat')
    })
  }

  async function v2DoChatStream(
    messages: Array<{ role: string; content: string }>,
    onDelta: (text: string) => void | Promise<void>,
    options?: LlmChatOptions,
  ): Promise<string> {
    const resolved = resolveChatProvidersAndOpts(options)
    return v2Run('LLM 对话', resolved.providers, (provider, model) => {
      const useModel =
        resolved.preferredModel &&
        resolved.providers[0]?.id === provider.id &&
        model === provider.model
          ? resolved.preferredModel
          : model
      return v2ChatOnce(provider, useModel, messages, resolved.opts, true, 'chat', onDelta)
    })
  }

  async function v2DoVision(
    prompt: string,
    imageBase64: string,
    mimeType: string,
    options?: LlmChatOptions,
  ): Promise<string> {
    const rawBase64 = String(imageBase64 ?? '').trim()
    if (!rawBase64) throw new Error('视觉识别缺少图片数据')
    const mime = String(mimeType ?? '').trim() || 'image/png'
    const imageUrl = rawBase64.startsWith('data:') ? rawBase64 : `data:${mime};base64,${rawBase64}`
    const messages: AnyMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: String(prompt ?? '') },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ]
    const visionProviders = v2EnabledProviders(v2Config?.vision)
    const providers =
      visionProviders.length > 0
        ? visionProviders
        : v2EnabledProviders(v2Config?.chat).filter((p) => p.supportsVision === true)
    const serializedMessagesJson = JSON.stringify(messages)
    return v2Run('视觉模型', providers, (provider, model) =>
      v2ChatOnce(provider, model, messages, options, false, 'vision', undefined, serializedMessagesJson),
    )
  }

  async function v2DoEmbed(texts: string[], options?: LlmEmbedOptions): Promise<number[][]> {
    const inputs = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : []
    if (inputs.length === 0) return []
    const providers = v2EnabledProviders(v2Config?.embed)
    return v2Run('向量模型', providers, (provider, model) =>
      v2EmbedOnce(provider, model, inputs, options),
    )
  }

  async function doFetch(
    ep: ResolvedEndpoint,
    body: unknown,
    urlOverride?: string,
    userSignal?: AbortSignal,
  ): Promise<Response> {
    requireConfigured(ep)
    const timeoutMs = timeoutFor(ep)
    const t = buildTimeoutSignal(timeoutMs)
    const url = urlOverride || buildModelUrl(ep.baseUrl, ep.kind)
    try {
      return (await fetchImpl(url, {
        method: 'POST',
        headers: headersFor(ep),
        body: JSON.stringify(body),
        signal: combineSignals(t.signal, userSignal),
      })) as Response
    } catch (err: any) {
      if (t.timedOut()) throw new Error(`${ep.label}请求超时（${timeoutMs}ms）`)
      const msg = scrubKey(String(err?.message ?? err), ep.apiKey)
      throw new Error(`${ep.label}网络请求失败：${msg}`)
    } finally {
      t.cleanup()
    }
  }

  async function assertOk(res: any, action: string, apiKey = ''): Promise<void> {
    if (isOkResponse(res)) return
    const status = statusOf(res)
    const snippet = scrubKey(await readErrorSnippet(res), apiKey)
    throw new Error(`LLM ${action}失败（HTTP ${status}）${snippet ? `：${snippet}` : ''}`)
  }

  async function chatRequest(
    ep: ResolvedEndpoint,
    messages: AnyMessage[],
    options: LlmChatOptions = {},
    stream: boolean,
  ): Promise<any> {
    const body: Record<string, unknown> = {
      model: options.model || ep.model,
      messages,
      stream,
    }
    if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
      body.temperature = options.temperature
    }
    if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) {
      body.max_tokens = Math.max(1, Math.floor(options.maxTokens))
    }
    if (options.responseFormat === 'json_object' && !stream) {
      body.response_format = { type: 'json_object' }
    }
    let res = await doFetch(ep, body, undefined, options.signal)
    if (options.responseFormat === 'json_object' && !stream && !isOkResponse(res)) {
      const st = statusOf(res)
      if (st === 400 || st === 422) {
        const snippet = await readErrorSnippet(res)
        if (/response_format|json_object|json schema|unsupported|unknown field|extra inputs/i.test(snippet)) {
          delete body.response_format
          res = await doFetch(ep, body, undefined, options.signal)
        } else {
          throw new Error(`LLM 对话失败（HTTP ${st}）${snippet ? `：${scrubKey(snippet, ep.apiKey)}` : ''}`)
        }
      }
    }
    await assertOk(res, ep.label === '视觉模型' ? '视觉识别' : '对话', ep.apiKey)
    return res
  }

  async function chat(
    messages: Array<{ role: string; content: string }>,
    options?: LlmChatOptions,
  ): Promise<string> {
    if (v2Config && v2EnabledProviders(v2Config.chat).length > 0) {
      return v2DoChat(messages, options)
    }
    const callStarted = nowFn()
    const res = await chatRequest(chatEndpoint, messages, options, false)
    let payload: any
    try {
      const text = await readLimitedText(res, MAX_NON_STREAM_BODY_BYTES)
      payload = text ? JSON.parse(text) : await (res as any).json()
    } catch (err: any) {
      throw new Error(`LLM 对话响应解析失败：${String(err?.message ?? err)}`)
    }
    const text = contentFromMessagePayload(payload)
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('LLM 返回内容为空或格式异常')
    }
    if (options?.onUsage) {
      const u = payload?.usage
      options.onUsage({
        model: options.model || chatEndpoint.model,
        nodeKey: options.nodeKey,
        thinkingLevel: options.thinkingLevel,
        promptTokens: Number.isFinite(Number(u?.prompt_tokens)) ? Number(u.prompt_tokens) : undefined,
        completionTokens: Number.isFinite(Number(u?.completion_tokens)) ? Number(u.completion_tokens) : undefined,
        totalTokens: Number.isFinite(Number(u?.total_tokens)) ? Number(u.total_tokens) : undefined,
        latencyMs: Math.max(0, nowFn() - callStarted),
      })
    }
    return text
  }

  async function chatStream(
    messages: Array<{ role: string; content: string }>,
    onDelta: (text: string) => void | Promise<void>,
    options?: LlmChatOptions,
  ): Promise<string> {
    if (v2Config && v2EnabledProviders(v2Config.chat).length > 0) {
      return v2DoChatStream(messages, onDelta, options)
    }
    const res = await chatRequest(chatEndpoint, messages, options, true)
    let full = ''

    const handleLine = async (rawLine: string): Promise<boolean> => {
      const line = rawLine.replace(/\r$/, '').trim()
      if (!line || !line.startsWith('data:')) return false
      const payloadText = line.slice(5).trim()
      if (!payloadText) return false
      if (payloadText === '[DONE]') return true
      let json: any
      try {
        json = JSON.parse(payloadText)
      } catch {
        return false
      }
      const delta = contentFromMessagePayload(json)
      if (typeof delta === 'string' && delta.length > 0) {
        if (full.length + delta.length > MAX_SSE_FULL_CHARS) {
          throw new Error(`流式输出超过上限（${MAX_SSE_FULL_CHARS} 字符）`)
        }
        full += delta
        await onDelta(delta)
      }
      return false
    }

    const consumeText = async (text: string): Promise<void> => {
      for (const line of text.split(/\r?\n/)) {
        const done = await handleLine(line)
        if (done) return
      }
    }

    const body: any = (res as any).body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let finished = false
      try {
        while (!finished) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value as Uint8Array, { stream: true })
          let idx = buffer.indexOf('\n')
          while (idx >= 0) {
            const line = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 1)
            if (await handleLine(line)) {
              finished = true
              break
            }
            idx = buffer.indexOf('\n')
          }
          if (!finished && buffer.length > MAX_SSE_BUFFER_CHARS) {
            throw new Error(`流式响应单行超过上限（${MAX_SSE_BUFFER_CHARS} 字符）`)
          }
        }
        if (!finished) {
          buffer += decoder.decode()
          if (buffer.trim()) await handleLine(buffer)
        }
      } finally {
        try {
          if (typeof reader.cancel === 'function') await reader.cancel()
        } catch {
          /* ignore */
        }
      }
    } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
      const decoder = new TextDecoder()
      let buffer = ''
      let finished = false
      for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx >= 0) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          if (await handleLine(line)) {
            finished = true
            break
          }
          idx = buffer.indexOf('\n')
        }
        if (finished) break
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new Error(`流式响应单行超过上限（${MAX_SSE_BUFFER_CHARS} 字符）`)
        }
      }
      if (!finished && buffer.trim()) await handleLine(buffer)
    } else if (typeof (res as any).text === 'function') {
      await consumeText(await readLimitedText(res, MAX_SSE_FULL_CHARS))
    }

    return full
  }

  async function vision(
    prompt: string,
    imageBase64: string,
    mimeType: string,
    options?: LlmChatOptions,
  ): Promise<string> {
    if (v2Config) {
      const visionProviders = v2EnabledProviders(v2Config.vision)
      const visionFromChat =
        visionProviders.length === 0
          ? v2EnabledProviders(v2Config.chat).filter((p) => p.supportsVision === true)
          : []
      if (visionProviders.length > 0 || visionFromChat.length > 0) {
        return v2DoVision(prompt, imageBase64, mimeType, options)
      }
    }
    const rawBase64 = String(imageBase64 ?? '').trim()
    if (!rawBase64) throw new Error('视觉识别缺少图片数据')
    const mime = String(mimeType ?? '').trim() || 'image/png'
    const imageUrl = rawBase64.startsWith('data:') ? rawBase64 : `data:${mime};base64,${rawBase64}`
    const messages: AnyMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: String(prompt ?? '') },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ]
    const res = await chatRequest(visionEndpoint, messages, options, false)
    let payload: any
    try {
      payload = typeof (res as any).json === 'function' ? await (res as any).json() : JSON.parse(await (res as any).text())
    } catch (err: any) {
      throw new Error(`视觉识别响应解析失败：${String(err?.message ?? err)}`)
    }
    const text = contentFromMessagePayload(payload)
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('视觉模型返回内容为空或格式异常')
    }
    return text
  }

  async function embed(texts: string[], options?: LlmEmbedOptions): Promise<number[][]> {
    if (v2Config && v2EnabledProviders(v2Config.embed).length > 0) {
      return v2DoEmbed(texts, options)
    }
    requireConfigured(embedEndpoint)
    const inputs = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : []
    if (inputs.length === 0) return []
    const model = options?.model || embedEndpoint.model

    const requestEmbed = async (
      url: string,
      body: Record<string, unknown>,
    ): Promise<{
      ok: boolean
      status: number
      text: string
      payload: any
      url: string
    }> => {
      const res: any = await doFetch(embedEndpoint, body, url)
      const status = statusOf(res)
      const ok = isOkResponse(res)
      let text = ''
      let payload: any = null
      try {
        if (typeof res?.text === 'function') {
          text = String((await res.text()) ?? '')
          if (text.trim()) {
            try {
              payload = JSON.parse(text)
            } catch {
              payload = null
            }
          }
        }
        if (!text && typeof res?.json === 'function') {
          payload = await res.json()
          try {
            text = JSON.stringify(payload) ?? ''
          } catch {
            text = ''
          }
        }
      } catch {
        /* 正文读取失败交给上层报错 */
      }
      return { ok, status, text, payload, url }
    }

    type EmbedAttempt = Awaited<ReturnType<typeof requestEmbed>>
    const teiMode = isTeiEmbedUrl(embedEndpoint.baseUrl)
    let attempt: EmbedAttempt
    if (teiMode) {
      // TEI 原生协议：POST {base}/embed，请求 {inputs} 不含 model，响应顶层数组
      attempt = await requestEmbed(buildTeiEmbedUrl(embedEndpoint.baseUrl), { inputs })
    } else {
      const primaryUrl = buildModelUrl(embedEndpoint.baseUrl, 'embed')
      // 首个请求保持 OpenAI/硅基流动最简标准体 {model, input}
      attempt = await requestEmbed(primaryUrl, { model, input: inputs })
      // NVIDIA 非对称模型要求 input_type：仅针对该错误自动重试
      if (!attempt.ok && /input_type|asymmetric/i.test(attempt.text)) {
        attempt = await requestEmbed(primaryUrl, {
          model,
          input: inputs,
          input_type: options?.inputType === 'query' ? 'query' : 'passage',
        })
      }
      // TEI / 路由不匹配兜底：404/405 或明确提示 inputs/TEI 时改走 /embed + {inputs}
      if (
        !attempt.ok &&
        (attempt.status === 404 ||
          attempt.status === 405 ||
          /(?:require|missing|expected|unknown)[^\n]{0,30}inputs|"inputs"|unknown field[^\n]{0,20}model|route not found/i.test(
            attempt.text,
          )) &&
        !isTeiEmbedUrl(primaryUrl)
      ) {
        attempt = await requestEmbed(buildTeiEmbedUrl(embedEndpoint.baseUrl), { inputs })
      }
    }

    if (!attempt.ok) {
      const snippet = scrubKey(attempt.text, embedEndpoint.apiKey).slice(0, 300)
      throw new Error(`LLM 向量化失败（HTTP ${attempt.status}）${snippet ? `：${snippet}` : ''}`)
    }
    let payload = attempt.payload
    if (payload === null) {
      try {
        payload = JSON.parse(attempt.text)
      } catch (err: any) {
        throw new Error(`向量模型响应解析失败：${String(err?.message ?? err)}`)
      }
    }
    return parseEmbeddingPayload(payload, inputs.length)
  }

  function isConfigured(): boolean {
    if (v2Config) {
      const enabledChat = v2EnabledProviders(v2Config.chat)
      if (enabledChat.length > 0) {
        return enabledChat.some((p) => String(p.apiKey ?? '').trim().length > 0)
      }
    }
    return Boolean(chatEndpoint.baseUrl && chatEndpoint.apiKey)
  }

  return { chat, chatStream, vision, embed, isConfigured }
}

function findBalancedEnd(text: string, start: number): number {
  const open = text[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) {
        return ch === close ? i : -1
      }
    }
  }
  return -1
}

// 去掉字符串外的尾随逗号（对象/数组末尾多余逗号）
function stripTrailingCommas(input: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < input.length && /\s/.test(input[j])) j++
      const next = input[j]
      if (next === '}' || next === ']') continue
      out += ch
      continue
    }
    out += ch
  }
  return out
}

// 去除行首注释（// 或 # 开头的整行）
function stripLeadingComments(input: string): string {
  return input.replace(/^[ \t]*(?:\/\/|#)[^\r\n]*/gm, '')
}

function tryParseCandidate(candidate: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch {
    /* 尝试去尾随逗号 */
  }
  const relaxed = stripTrailingCommas(candidate)
  if (relaxed !== candidate) {
    try {
      return { ok: true, value: JSON.parse(relaxed) }
    } catch {
      /* ignore */
    }
  }
  return { ok: false }
}

function scanBalancedJson(text: string): { ok: true; value: unknown } | { ok: false } {
  for (let start = 0; start < text.length; start++) {
    const ch = text[start]
    if (ch !== '{' && ch !== '[') continue
    const end = findBalancedEnd(text, start)
    if (end < 0) continue
    const candidate = text.slice(start, end + 1)
    const parsed = tryParseCandidate(candidate)
    if (parsed.ok) return parsed
  }
  return { ok: false }
}

/**
 * 从模型输出中剥离 Markdown 代码围栏与前后噪音，解析首个 JSON 对象/数组。
 * 兼容：任意位置围栏（json / 无语言标签 / 多个围栏）、前后说明文字、
 * 尾随逗号、行首注释；全部失败抛中文错误。
 */
export function parseJsonLoose(raw: string): unknown {
  if (typeof raw !== 'string') throw new Error('模型输出不是文本')
  const text = raw.replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('模型输出为空，无法解析 JSON')

  const unfenced = text.replace(/```[a-zA-Z0-9_+-]*/g, '').replace(/```/g, '')
  const variants: string[] = []
  const push = (value: string): void => {
    const t = String(value ?? '').trim()
    if (t && !variants.includes(t)) variants.push(t)
  }
  push(text)
  push(unfenced)
  // 逐个提取围栏代码块内容
  const fenceRe = /```[a-zA-Z0-9_+-]*\s*([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(text)) !== null) push(match[1] ?? '')
  // 去行首注释后的变体
  push(stripLeadingComments(unfenced))
  push(stripLeadingComments(text))
  // 去尾随逗号后的变体
  for (const v of variants.slice()) push(stripTrailingCommas(v))

  // 1) 整体解析（含围栏剥离 / 去注释 / 去尾随逗号）
  for (const v of variants) {
    const parsed = tryParseCandidate(v)
    if (parsed.ok) return parsed.value
  }

  // 2) 扫描首个平衡 JSON 对象/数组（跳过字符串内括号与转义）
  for (const v of variants) {
    const scanned = scanBalancedJson(v)
    if (scanned.ok) return scanned.value
  }

  throw new Error('无法从模型输出中解析出 JSON')
}
