// 多提供商模型配置 V2（OpenMediaCrawl 风格）：全量端点 URL、同通道 fallbackModels、AES-256-GCM 密钥隔离
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../auth/crypto.js'
import type { Db } from '../ledger/db.js'
import { maskUrlSecrets, validateProxyUrl } from './proxy-fetch.js'

const BASE_PATH_ONLY_RE = /^\/(?:v1|v1beta\/openai|compatible-mode\/v1|openai\/v1|api\/v1|api\/v3)$/i

/**
 * 仅用于表单提示与 404 诊断建议：识别明显只填了 Base URL（裸域名或 /v1 等前缀）的地址，
 * 返回建议的完整端点 URL；对自定义路径、查询参数或已含完整后缀的地址一律返回 null。
 * 运行时请求仍严格遵循 V2「URL 零猜测」契约，绝不自动改写或补全。
 */
export function suggestFullEndpointUrl(kind: ModelKind, rawUrl: string): string | null {
  const raw = String(rawUrl ?? '').trim()
  if (!raw) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.search || u.hash) return null
  const cleanPath = u.pathname.replace(/\/+$/, '')
  if (cleanPath && !BASE_PATH_ONLY_RE.test(cleanPath)) return null
  const suffix =
    kind === 'embed' ? '/embeddings' : kind === 'rerank' ? '/rerank' : '/chat/completions'
  const prefix = cleanPath || '/v1'
  return `${u.origin}${prefix}${suffix}`
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ModelKind = 'chat' | 'vision' | 'embed' | 'rerank'

const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const MODEL_KINDS: ModelKind[] = ['chat', 'vision', 'embed', 'rerank']

export type NodeBindingKey =
  | 'strict_qa'
  | 'general_office'
  | 'vision_ocr'
  | 'batch_ingest'
  | 'memory_compile'
  | 'report_planner'
  | 'report_extract'
  | 'report_summarize'

export interface NodeBinding {
  nodeKey: NodeBindingKey
  providerId: string
  modelId?: string
  thinkingLevel: ThinkingLevel
  useVisionWhenImagesPresent: boolean
}

export interface GeminiBypassConfig {
  enabled: boolean
  proxyUrl: string
}

export const DEFAULT_NODE_THINKING_LEVELS: Record<NodeBindingKey, ThinkingLevel> = {
  strict_qa: 'low',
  general_office: 'low',
  vision_ocr: 'low',
  batch_ingest: 'minimal',
  memory_compile: 'high',
  report_planner: 'high',
  report_extract: 'low',
  report_summarize: 'medium',
}

export const MAX_FALLBACK_MODELS = 8
export const DEFAULT_GEMINI_BYPASS: GeminiBypassConfig = {
  enabled: false,
  proxyUrl: 'http://127.0.0.1:17897',
}
const NODE_BINDING_KEYS: NodeBindingKey[] = [
  'strict_qa',
  'general_office',
  'vision_ocr',
  'batch_ingest',
  'memory_compile',
  'report_planner',
  'report_extract',
  'report_summarize',
]

export interface ProviderEntry {
  id: string
  name: string
  endpointUrl: string
  apiKeyEnc: string
  model: string
  enabled: boolean
  fallbackModels?: string[]
  dimensions?: number
  asymmetric?: boolean
  timeoutMs?: number
  supportsThinking?: boolean
  supportsVision?: boolean
  contextLength?: number
  maxOutputTokens?: number
  defaultThinkingLevel?: ThinkingLevel
  proxyUrl?: string
}

export interface RuntimeProviderEntry extends ProviderEntry {
  apiKey: string
}

export interface ModelConfigV2 {
  version: 2
  chat: ProviderEntry[]
  vision: ProviderEntry[]
  embed: ProviderEntry[]
  rerank: { enabled: boolean; topN: number; providers: ProviderEntry[] }
  nodeBindings?: Record<NodeBindingKey, NodeBinding>
  geminiBypass?: GeminiBypassConfig
}

export interface RuntimeModelConfigV2 {
  version: 2
  chat: RuntimeProviderEntry[]
  vision: RuntimeProviderEntry[]
  embed: RuntimeProviderEntry[]
  rerank: { enabled: boolean; topN: number; providers: RuntimeProviderEntry[] }
  nodeBindings?: Record<NodeBindingKey, NodeBinding>
  geminiBypass?: GeminiBypassConfig
}

const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1'
const DEFAULT_CHAT_MODEL = 'Qwen/Qwen2.5-32B-Instruct'
const DEFAULT_VISION_MODEL = 'Qwen/Qwen2.5-VL-72B-Instruct'
const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3'
const DEFAULT_RERANK_TOP_N = 6

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function cloneWithoutUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: any = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out as T
}

function flagIsOn(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && value.trim() === '') return fallback
  const n = Number(value)
  if (Number.isFinite(n)) return n === 1
  return fallback
}

function clampRerankTopN(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_RERANK_TOP_N
  return Math.min(20, Math.max(1, Math.floor(n)))
}

function decryptStoredSecret(enc: unknown, secretKey?: Buffer | null): string {
  const text = asText(enc)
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

export function maskApiKey(key: string): string {
  const text = String(key ?? '').trim()
  if (!text) return ''
  return `sk-***${text.slice(-4)}`
}

export function isMaskedApiKey(v: unknown): boolean {
  if (typeof v !== 'string') return false
  const text = v.trim()
  if (!text) return false
  if (/\*{3,}/.test(text)) return true
  if (/^\*+$/.test(text)) return true
  return false
}

/**
 * 仅用于旧版扁平配置一次性迁移到 V2：把 base URL 补全为完整端点 URL。
 * V2 provider 运行时严格原样请求 endpointUrl，不再调用此函数。
 */
export function completeLegacyEndpoint(
  kind: ModelKind,
  baseUrl: string,
  _model?: string,
): string {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) return ''
  const lower = base.toLowerCase()
  const m = base.match(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i)
  const basePath = (m && m[2] ? m[2] : '').replace(/\/+$/, '')
  if (kind === 'embed') {
    if (
      lower.endsWith('/embeddings') ||
      lower.endsWith('/embedding') ||
      lower.endsWith('/embed')
    ) {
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
  if (lower.endsWith('/chat/completions')) return base
  if (!basePath || basePath === '/') return `${base}/v1/chat/completions`
  return `${base}/chat/completions`
}

function legacyProvider(input: {
  id: string
  name: string
  endpointUrl: string
  apiKeyEnc: string
  model: string
  enabled?: boolean
}): ProviderEntry {
  return {
    id: input.id,
    name: input.name,
    endpointUrl: input.endpointUrl,
    apiKeyEnc: input.apiKeyEnc,
    model: input.model,
    enabled: input.enabled !== false,
  }
}

function migrateLegacyRow(row: any): ModelConfigV2 {
  const chatBaseRaw =
    asText(row?.chat_base_url) || asText(row?.base_url) || DEFAULT_BASE_URL
  const chatEnc =
    asText(row?.chat_api_key_enc) || asText(row?.api_key_enc)
  const chatModel = asText(row?.chat_model) || DEFAULT_CHAT_MODEL
  const chatEndpoint = completeLegacyEndpoint('chat', chatBaseRaw, chatModel)
  const chat = legacyProvider({
    id: 'chat-primary',
    name: '对话模型',
    endpointUrl: chatEndpoint,
    apiKeyEnc: chatEnc,
    model: chatModel,
  })

  const visionModel = asText(row?.vision_model) || DEFAULT_VISION_MODEL
  const visionSame = flagIsOn(row?.vision_same_as_chat, true)
  const visionBaseRaw = asText(row?.vision_base_url)
  const visionEndpoint = visionSame
    ? completeLegacyEndpoint('vision', chatBaseRaw, visionModel)
    : completeLegacyEndpoint('vision', visionBaseRaw, visionModel)
  const visionEnc = visionSame ? chatEnc : asText(row?.vision_api_key_enc)
  const vision = legacyProvider({
    id: 'vision-primary',
    name: '视觉模型',
    endpointUrl: visionEndpoint,
    apiKeyEnc: visionEnc,
    model: visionModel,
  })

  const embedModel = asText(row?.embed_model) || DEFAULT_EMBED_MODEL
  const embedSame = flagIsOn(row?.embed_same_as_chat, true)
  const embedBaseRaw = asText(row?.embed_base_url)
  const embedEndpoint = embedSame
    ? completeLegacyEndpoint('embed', chatBaseRaw, embedModel)
    : completeLegacyEndpoint('embed', embedBaseRaw, embedModel)
  const embedEnc = embedSame ? chatEnc : asText(row?.embed_api_key_enc)
  const embed = legacyProvider({
    id: 'embed-primary',
    name: '向量模型',
    endpointUrl: embedEndpoint,
    apiKeyEnc: embedEnc,
    model: embedModel,
  })

  const rerankModel = asText(row?.rerank_model) || DEFAULT_RERANK_MODEL
  const rerankEnabled = flagIsOn(row?.rerank_enabled, false)
  const rerankSame = flagIsOn(row?.rerank_same_as_embed, true)
  const rerankSourceBase = rerankSame
    ? embedSame
      ? chatBaseRaw
      : embedBaseRaw
    : asText(row?.rerank_base_url)
  const rerankEndpoint = completeLegacyEndpoint('rerank', rerankSourceBase, rerankModel)
  const rerankEnc = rerankSame
    ? embedSame
      ? chatEnc
      : asText(row?.embed_api_key_enc)
    : asText(row?.rerank_api_key_enc)
  const rerankProvider = legacyProvider({
    id: 'rerank-primary',
    name: '检索精排模型',
    endpointUrl: rerankEndpoint,
    apiKeyEnc: rerankEnc,
    model: rerankModel,
  })

  return {
    version: 2,
    chat: [chat],
    vision: [vision],
    embed: [embed],
    rerank: {
      enabled: rerankEnabled,
      topN: clampRerankTopN(row?.rerank_top_n),
      providers: [rerankProvider],
    },
  }
}

function normalizeOptionals<T extends Record<string, any>>(raw: any, target: T): T {
  const out: any = { ...target }
  if (raw.fallbackModels !== undefined) {
    if (!Array.isArray(raw.fallbackModels)) {
      // 容错：忽略异常旧值
      delete out.fallbackModels
    } else {
      const list = raw.fallbackModels
        .map((v: unknown) => asText(v))
        .filter(Boolean)
        .slice(0, MAX_FALLBACK_MODELS)
      if (list.length > 0) out.fallbackModels = list
    }
  }
  if (raw.dimensions !== undefined && raw.dimensions !== null && raw.dimensions !== '') {
    const n = Number(raw.dimensions)
    if (Number.isFinite(n) && n > 0) out.dimensions = Math.floor(n)
  }
  if (raw.asymmetric !== undefined) out.asymmetric = flagIsOn(raw.asymmetric, false)
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null && raw.timeoutMs !== '') {
    const n = Number(raw.timeoutMs)
    if (Number.isFinite(n) && n > 0) out.timeoutMs = Math.floor(n)
  }
  if (raw.supportsThinking !== undefined) {
    out.supportsThinking = flagIsOn(raw.supportsThinking, false)
  }
  if (raw.supportsVision !== undefined) {
    out.supportsVision = flagIsOn(raw.supportsVision, false)
  }
  if (raw.contextLength !== undefined && raw.contextLength !== null && raw.contextLength !== '') {
    const n = Number(raw.contextLength)
    if (Number.isFinite(n) && n > 0) out.contextLength = Math.floor(n)
  }
  if (
    raw.maxOutputTokens !== undefined &&
    raw.maxOutputTokens !== null &&
    raw.maxOutputTokens !== ''
  ) {
    const n = Number(raw.maxOutputTokens)
    if (Number.isFinite(n) && n > 0) out.maxOutputTokens = Math.floor(n)
  }
  if (raw.defaultThinkingLevel !== undefined) {
    const level = asText(raw.defaultThinkingLevel)
    if (THINKING_LEVELS.includes(level as ThinkingLevel)) {
      out.defaultThinkingLevel = level as ThinkingLevel
    }
  }
  const rawProxy = raw.proxyUrl !== undefined ? raw.proxyUrl : raw.proxy_url
  if (rawProxy !== undefined && rawProxy !== null) {
    const proxyText = asText(rawProxy)
    if (!proxyText) {
      delete out.proxyUrl
    } else {
      try {
        out.proxyUrl = validateProxyUrl(proxyText)
      } catch {
        /* 忽略历史非法代理值 */
      }
    }
  }
  return cloneWithoutUndefined(out)
}

function normalizeGeminiBypass(raw: any): GeminiBypassConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_GEMINI_BYPASS }
  let proxyUrl = asText(raw.proxyUrl ?? raw.proxy_url) || DEFAULT_GEMINI_BYPASS.proxyUrl
  try {
    proxyUrl = validateProxyUrl(proxyUrl) || DEFAULT_GEMINI_BYPASS.proxyUrl
  } catch {
    proxyUrl = DEFAULT_GEMINI_BYPASS.proxyUrl
  }
  return { enabled: flagIsOn(raw.enabled, false), proxyUrl }
}

function normalizeNodeBindings(raw: any): Record<NodeBindingKey, NodeBinding> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out = {} as Record<NodeBindingKey, NodeBinding>
  for (const key of NODE_BINDING_KEYS) {
    const item = raw[key]
    if (!item || typeof item !== 'object') continue
    const providerId = asText(item.providerId)
    if (!providerId) continue
    const levelText = asText(item.thinkingLevel)
    const thinkingLevel = THINKING_LEVELS.includes(levelText as ThinkingLevel)
      ? (levelText as ThinkingLevel)
      : DEFAULT_NODE_THINKING_LEVELS[key]
    const modelId = asText(item.modelId)
    out[key] = {
      nodeKey: key,
      providerId,
      ...(modelId ? { modelId } : {}),
      thinkingLevel,
      useVisionWhenImagesPresent: flagIsOn(item.useVisionWhenImagesPresent, key === 'vision_ocr'),
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeStoredProvider(raw: any, kind: ModelKind, index: number): ProviderEntry {
  const id = asText(raw?.id) || `${kind}-${index + 1}`
  const name = asText(raw?.name) || id
  const endpointUrl = asText(raw?.endpointUrl)
  const model = asText(raw?.model)
  const apiKeyEnc = typeof raw?.apiKeyEnc === 'string' ? raw.apiKeyEnc : ''
  const enabled = raw?.enabled === undefined ? true : flagIsOn(raw.enabled, true)
  return normalizeOptionals(raw ?? {}, {
    id,
    name,
    endpointUrl,
    apiKeyEnc,
    model,
    enabled,
  } as ProviderEntry)
}

function normalizeStoredConfig(raw: any): ModelConfigV2 | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.version !== 2) return null
  if (!Array.isArray(raw.chat) || !Array.isArray(raw.vision) || !Array.isArray(raw.embed)) {
    return null
  }
  if (!raw.rerank || typeof raw.rerank !== 'object' || !Array.isArray(raw.rerank.providers)) {
    return null
  }
  const stored: ModelConfigV2 = {
    version: 2,
    chat: raw.chat.map((p: any, i: number) => normalizeStoredProvider(p, 'chat', i)),
    vision: raw.vision.map((p: any, i: number) => normalizeStoredProvider(p, 'vision', i)),
    embed: raw.embed.map((p: any, i: number) => normalizeStoredProvider(p, 'embed', i)),
    rerank: {
      enabled: flagIsOn(raw.rerank.enabled, false),
      topN: clampRerankTopN(raw.rerank.topN),
      providers: raw.rerank.providers.map((p: any, i: number) =>
        normalizeStoredProvider(p, 'rerank', i),
      ),
    },
    geminiBypass: normalizeGeminiBypass(raw.geminiBypass),
  }
  const nodeBindings = normalizeNodeBindings(raw.nodeBindings)
  if (nodeBindings) stored.nodeBindings = nodeBindings
  return stored
}

function writeModelConfigJson(db: Db, cfg: ModelConfigV2): void {
  const json = JSON.stringify(cfg)
  try {
    const info = db
      .prepare(`UPDATE app_settings SET model_config_v2_json = ? WHERE id = 1`)
      .run(json)
    if (Number(info?.changes ?? 0) === 0) {
      db.prepare(
        `INSERT OR IGNORE INTO app_settings (id, model_config_v2_json, updated_at) VALUES (1, ?, ?)`,
      ).run(json, Date.now())
    }
  } catch {
    /* 只读或尚未迁移的库忽略落盘失败 */
  }
}

function toRuntimeConfig(cfg: ModelConfigV2, secretKey?: Buffer | null): RuntimeModelConfigV2 {
  const toRuntime = (p: ProviderEntry): RuntimeProviderEntry => {
    return {
      ...p,
      apiKey: decryptStoredSecret(p.apiKeyEnc, secretKey),
    }
  }
  return {
    version: 2,
    chat: cfg.chat.map(toRuntime),
    vision: cfg.vision.map(toRuntime),
    embed: cfg.embed.map(toRuntime),
    rerank: {
      enabled: cfg.rerank.enabled,
      topN: cfg.rerank.topN,
      providers: cfg.rerank.providers.map(toRuntime),
    },
    ...(cfg.nodeBindings ? { nodeBindings: cfg.nodeBindings } : {}),
    geminiBypass: cfg.geminiBypass ? { ...cfg.geminiBypass } : { ...DEFAULT_GEMINI_BYPASS },
  }
}

/**
 * 读取 V2 配置（返回解密后的运行时结构）；为空/非法时从旧版扁平列一次性迁移并落盘。
 */
export function loadModelConfigV2(db: Db, secretKey?: Buffer | null): RuntimeModelConfigV2 {
  let row: any = {}
  try {
    row = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() ?? {}
  } catch {
    row = {}
  }
  const rawJson = String(row?.model_config_v2_json ?? '').trim()
  let stored: ModelConfigV2 | null = null
  if (rawJson) {
    try {
      stored = normalizeStoredConfig(JSON.parse(rawJson))
    } catch {
      stored = null
    }
  }
  if (!stored) {
    stored = migrateLegacyRow(row)
    writeModelConfigJson(db, stored)
  }
  return toRuntimeConfig(stored, secretKey)
}

function findExistingProvider(
  existing: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
  kind: ModelKind,
  id: string,
): ProviderEntry | RuntimeProviderEntry | undefined {
  if (!existing) return undefined
  // 仅在同类型通道内复用已有密钥，防止跨通道窃取/串用 API Key
  const list =
    kind === 'rerank'
      ? existing.rerank?.providers ?? []
      : ((existing as any)[kind] as Array<ProviderEntry | RuntimeProviderEntry>) ?? []
  return list.find((p) => p && p.id === id)
}

function parseBoolField(value: unknown, label: string): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
  }
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase()
    if (t === 'true' || t === '1') return true
    if (t === 'false' || t === '0') return false
  }
  throw new Error(`${label}必须为布尔值`)
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function validateEndpointUrl(value: string, label: string): void {
  if (!value) throw new Error(`${label}不能为空`)
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`${label}必须以 http:// 或 https:// 开头`)
  }
  try {
    const u = new URL(value)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('protocol')
    }
  } catch {
    throw new Error(`${label}格式不正确`)
  }
}

function parseOptionalInt(
  raw: any,
  key: string,
  label: string,
  min: number,
  max: number,
  fallback: number | undefined,
  preserveWhenAbsent: boolean,
): number | undefined {
  if (!hasOwn(raw, key)) return preserveWhenAbsent ? fallback : undefined
  const value = raw[key]
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label}应在 ${min} 到 ${max} 之间`)
  }
  return n
}

function sanitizeProvider(
  raw: any,
  kind: ModelKind,
  index: number,
  existing: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
  secretKey: Buffer | undefined,
  usedIds: Set<string>,
): ProviderEntry {
  const labelBase = `${kind}第 ${index + 1} 个模型配置`
  if (!raw || typeof raw !== 'object') throw new Error(`${labelBase}格式不正确`)
  const rawId = asText(raw.id)
  const rawEndpoint = asText(raw.endpointUrl ?? raw.endpoint_url ?? raw.baseUrl ?? raw.base_url)
  const rawModel = asText(raw.model)
  const matchedId = rawId || asText(raw.id)
  let existingProvider: ProviderEntry | RuntimeProviderEntry | undefined
  if (matchedId) existingProvider = findExistingProvider(existing, kind, matchedId)
  const id = matchedId || `${kind}-${index + 1}`
  if (usedIds.has(id)) throw new Error(`${labelBase}的 id 重复：${id}`)
  usedIds.add(id)

  const endpointUrl = rawEndpoint
  validateEndpointUrl(endpointUrl, `${labelBase}接口地址`)
  if (!rawModel) throw new Error(`${labelBase}模型名称不能为空`)

  const fallbackRaw = raw.fallbackModels ?? raw.fallback_models
  let fallbackModels: string[] | undefined
  if (fallbackRaw !== undefined && fallbackRaw !== null) {
    if (!Array.isArray(fallbackRaw)) throw new Error(`${labelBase} fallbackModels 必须为数组`)
    const out: string[] = []
    for (const item of fallbackRaw) {
      const m = asText(item)
      if (!m || m === rawModel) continue
      if (!out.includes(m)) out.push(m)
    }
    if (out.length > 0) fallbackModels = out.slice(0, MAX_FALLBACK_MODELS)
  } else if (existingProvider) {
    const prev = Array.isArray(existingProvider.fallbackModels)
      ? existingProvider.fallbackModels.filter((m) => asText(m) && asText(m) !== rawModel)
      : []
    const dedup = Array.from(new Set(prev))
    if (dedup.length > 0) fallbackModels = dedup
  }

  const name =
    asText(raw.name) ||
    asText(existingProvider?.name) ||
    id ||
    rawModel

  const enabled = hasOwn(raw, 'enabled')
    ? parseBoolField(raw.enabled, `${labelBase} enabled`)
    : existingProvider?.enabled !== undefined
      ? Boolean(existingProvider.enabled)
      : true

  const dimensions = parseOptionalInt(
    raw,
    'dimensions',
    `${labelBase}向量维度`,
    64,
    16384,
    existingProvider?.dimensions,
    true,
  )
  const timeoutMs = parseOptionalInt(
    raw,
    'timeoutMs',
    `${labelBase}超时时间（毫秒）`,
    100,
    600000,
    existingProvider?.timeoutMs,
    true,
  )

  const optional = (key: keyof ProviderEntry): any =>
    hasOwn(raw, key) ? raw[key] : (existingProvider as any)?.[key]

  let asymmetric: boolean | undefined
  if (hasOwn(raw, 'asymmetric')) {
    asymmetric = parseBoolField(raw.asymmetric, `${labelBase} asymmetric`)
  } else if (existingProvider?.asymmetric !== undefined) {
    asymmetric = Boolean(existingProvider.asymmetric)
  }
  let supportsThinking: boolean | undefined
  if (hasOwn(raw, 'supportsThinking')) {
    supportsThinking = parseBoolField(raw.supportsThinking, `${labelBase} supportsThinking`)
  } else if (existingProvider?.supportsThinking !== undefined) {
    supportsThinking = Boolean(existingProvider.supportsThinking)
  }
  let supportsVision: boolean | undefined
  if (hasOwn(raw, 'supportsVision')) {
    supportsVision = parseBoolField(raw.supportsVision, `${labelBase} supportsVision`)
  } else if (existingProvider?.supportsVision !== undefined) {
    supportsVision = Boolean(existingProvider.supportsVision)
  }

  const contextLength = parseOptionalInt(
    raw,
    'contextLength',
    `${labelBase}上下文长度`,
    1,
    100_000_000,
    existingProvider?.contextLength,
    true,
  )
  const maxOutputTokens = parseOptionalInt(
    raw,
    'maxOutputTokens',
    `${labelBase}最大输出 Token`,
    1,
    10_000_000,
    existingProvider?.maxOutputTokens,
    true,
  )

  let defaultThinkingLevel: ThinkingLevel | undefined
  const rawLevel = hasOwn(raw, 'defaultThinkingLevel')
    ? raw.defaultThinkingLevel
    : existingProvider?.defaultThinkingLevel
  if (rawLevel !== undefined && rawLevel !== null && rawLevel !== '') {
    const level = asText(rawLevel)
    if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
      throw new Error(`${labelBase} defaultThinkingLevel 不合法`)
    }
    defaultThinkingLevel = level as ThinkingLevel
  }

  // 每个提供商可选独立代理地址（支持含账号密码的 URL；脱敏占位符保留原值）
  const rawProxyUrl = hasOwn(raw, 'proxyUrl')
    ? raw.proxyUrl
    : hasOwn(raw, 'proxy_url')
      ? raw.proxy_url
      : existingProvider?.proxyUrl
  let proxyUrl: string | undefined
  if (rawProxyUrl !== undefined && rawProxyUrl !== null) {
    const proxyText = asText(rawProxyUrl)
    if (!proxyText) {
      proxyUrl = undefined
    } else if (proxyText.includes('***')) {
      proxyUrl = existingProvider?.proxyUrl
    } else {
      proxyUrl = validateProxyUrl(proxyText) || undefined
    }
  }

  // 密钥：空 / 脱敏占位符 / 未提供 => 仅在 origin 未变更时保留同通道已有密文；客户端直传 apiKeyEnc 须为合法密文
  const originOf = (u: string): string => {
    try { return new URL(u).origin.toLowerCase() } catch { return '' }
  }
  const sameOriginAsExisting =
    Boolean(existingProvider) &&
    originOf(String(existingProvider?.endpointUrl ?? '')) !== '' &&
    originOf(String(existingProvider?.endpointUrl ?? '')) === originOf(endpointUrl)
  const rawApiKey =
    typeof raw.apiKey === 'string'
      ? raw.apiKey.trim()
      : typeof raw.api_key === 'string'
        ? raw.api_key.trim()
        : ''
  let apiKeyEnc = ''
  if (rawApiKey && !isMaskedApiKey(rawApiKey)) {
    if (!secretKey) throw new Error('缺少密钥加密密钥，无法保存 API Key')
    apiKeyEnc = encryptSecret(rawApiKey, secretKey)
  } else if (
    typeof raw.apiKeyEnc === 'string' &&
    raw.apiKeyEnc.trim() &&
    !isMaskedApiKey(raw.apiKeyEnc) &&
    isEncryptedSecret(raw.apiKeyEnc.trim())
  ) {
    apiKeyEnc = raw.apiKeyEnc.trim()
  } else if (existingProvider && sameOriginAsExisting) {
    const existingEnc = (existingProvider as any).apiKeyEnc
    const existingPlain = (existingProvider as any).apiKey
    if (typeof existingEnc === 'string' && existingEnc.trim()) {
      apiKeyEnc = existingEnc
    } else if (typeof existingPlain === 'string' && existingPlain.trim()) {
      if (!secretKey) throw new Error('缺少密钥加密密钥，无法保存 API Key')
      apiKeyEnc = encryptSecret(existingPlain, secretKey)
    }
  }

  const entry: ProviderEntry = {
    id,
    name,
    endpointUrl,
    apiKeyEnc,
    model: rawModel,
    enabled,
  }
  if (fallbackModels && fallbackModels.length > 0) entry.fallbackModels = fallbackModels
  if (dimensions !== undefined) entry.dimensions = dimensions
  if (asymmetric !== undefined) entry.asymmetric = asymmetric
  if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs
  if (supportsThinking !== undefined) entry.supportsThinking = supportsThinking
  if (supportsVision !== undefined) entry.supportsVision = supportsVision
  if (contextLength !== undefined) entry.contextLength = contextLength
  if (maxOutputTokens !== undefined) entry.maxOutputTokens = maxOutputTokens
  if (defaultThinkingLevel !== undefined) entry.defaultThinkingLevel = defaultThinkingLevel
  if (proxyUrl) entry.proxyUrl = proxyUrl
  void optional
  return entry
}

function sanitizeNodeBindingsForSave(
  raw: any,
  existing: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
): Record<NodeBindingKey, NodeBinding> | undefined {
  if (raw === undefined) return existing?.nodeBindings
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('nodeBindings 格式不正确')
  const out = {} as Record<NodeBindingKey, NodeBinding>
  for (const key of NODE_BINDING_KEYS) {
    if (!hasOwn(raw, key)) continue
    const item = raw[key]
    if (!item || typeof item !== 'object') throw new Error(`nodeBindings.${key} 格式不正确`)
    const prev = existing?.nodeBindings?.[key]
    const providerId = asText(item.providerId) || prev?.providerId || ''
    if (!providerId) continue
    const modelId = asText(item.modelId) || prev?.modelId || ''
    const rawLevel = asText(item.thinkingLevel) || prev?.thinkingLevel || DEFAULT_NODE_THINKING_LEVELS[key]
    if (!THINKING_LEVELS.includes(rawLevel as ThinkingLevel)) {
      throw new Error(`nodeBindings.${key}.thinkingLevel 不合法`)
    }
    out[key] = {
      nodeKey: key,
      providerId,
      ...(modelId ? { modelId } : {}),
      thinkingLevel: rawLevel as ThinkingLevel,
      useVisionWhenImagesPresent: flagIsOn(
        item.useVisionWhenImagesPresent,
        prev?.useVisionWhenImagesPresent ?? key === 'vision_ocr',
      ),
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeGeminiBypassForSave(
  raw: any,
  existing: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
): GeminiBypassConfig | undefined {
  if (raw === undefined) return existing?.geminiBypass
  if (raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('geminiBypass 格式不正确')
  const prev = existing?.geminiBypass
  const proxyText = asText(raw.proxyUrl ?? raw.proxy_url)
  let proxyUrl = proxyText
  if (!proxyText) proxyUrl = prev?.proxyUrl ?? DEFAULT_GEMINI_BYPASS.proxyUrl
  else if (proxyText.includes('***')) proxyUrl = prev?.proxyUrl ?? DEFAULT_GEMINI_BYPASS.proxyUrl
  else proxyUrl = validateProxyUrl(proxyText) || DEFAULT_GEMINI_BYPASS.proxyUrl
  return {
    enabled: hasOwn(raw, 'enabled') ? parseBoolField(raw.enabled, 'geminiBypass.enabled') : Boolean(prev?.enabled),
    proxyUrl,
  }
}

/**
 * 校验并生成可落库的 ModelConfigV2（密钥仅存密文）。
 */
export function sanitizeModelConfigV2ForSave(
  input: any,
  existingCfg: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
  secretKey?: Buffer | null,
): ModelConfigV2 {
  if (!input || typeof input !== 'object') throw new Error('模型配置格式不正确')
  if (input.version !== undefined && Number(input.version) !== 2) {
    throw new Error('仅支持版本 2 的模型配置')
  }
  const key = secretKey ?? undefined

  const sanitizeList = (rawList: any, kind: ModelKind): ProviderEntry[] => {
    if (rawList === undefined || rawList === null) return []
    if (!Array.isArray(rawList)) throw new Error(`${kind} 配置必须为数组`)
    const used = new Set<string>()
    return rawList.map((p, i) => sanitizeProvider(p, kind, i, existingCfg, key, used))
  }

  const chat = sanitizeList(input.chat, 'chat')
  const vision = sanitizeList(input.vision, 'vision')
  const embed = sanitizeList(input.embed, 'embed')

  const rerankRaw = input.rerank
  if (rerankRaw !== undefined && rerankRaw !== null && typeof rerankRaw !== 'object') {
    throw new Error('rerank 配置格式不正确')
  }
  const rerankObj = rerankRaw && typeof rerankRaw === 'object' ? rerankRaw : {}
  const rerankEnabled =
    rerankObj.enabled === undefined
      ? existingCfg?.rerank?.enabled ?? false
      : parseBoolField(rerankObj.enabled, 'rerank.enabled')
  let rerankTopN = existingCfg?.rerank?.topN ?? DEFAULT_RERANK_TOP_N
  if (rerankObj.topN !== undefined && rerankObj.topN !== null && rerankObj.topN !== '') {
    const n = Number(rerankObj.topN)
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 20) {
      throw new Error('rerank.topN 应在 1 到 20 之间')
    }
    rerankTopN = n
  } else if (rerankObj.top_n !== undefined && rerankObj.top_n !== null && rerankObj.top_n !== '') {
    const n = Number(rerankObj.top_n)
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 20) {
      throw new Error('rerank.topN 应在 1 到 20 之间')
    }
    rerankTopN = n
  }
  const rerankProviders = sanitizeList(rerankObj.providers, 'rerank')
  const nodeBindings = sanitizeNodeBindingsForSave(input.nodeBindings, existingCfg)
  const geminiBypass = sanitizeGeminiBypassForSave(input.geminiBypass, existingCfg)

  return {
    version: 2,
    chat,
    vision,
    embed,
    rerank: {
      enabled: rerankEnabled,
      topN: rerankTopN,
      providers: rerankProviders,
    },
    ...(nodeBindings ? { nodeBindings } : {}),
    ...(geminiBypass ? { geminiBypass } : {}),
  }
}

function firstEnabledProvider(list: ProviderEntry[] | undefined): ProviderEntry | undefined {
  if (!Array.isArray(list)) return undefined
  return list.find((p) => p && p.enabled !== false && asText(p.endpointUrl))
}

/**
 * 持久化 V2 配置并同步主启用提供商到旧版扁平列（保持旧接口兼容）。
 * 入参应为 sanitizeModelConfigV2ForSave 产出的密文结构，严禁明文 apiKey 落库。
 */
export function saveModelConfigV2(db: Db, cfg: ModelConfigV2): void {
  if (!cfg || cfg.version !== 2) throw new Error('模型配置版本不正确')
  const stripProvider = (p: ProviderEntry): ProviderEntry => {
    if ((p as any).apiKey && !(p as any).apiKeyEnc) {
      throw new Error('模型配置包含未加密的 API Key，拒绝落库')
    }
    return {
      id: p.id,
      name: p.name,
      endpointUrl: p.endpointUrl,
      apiKeyEnc: p.apiKeyEnc ?? '',
      model: p.model,
      enabled: p.enabled !== false,
      ...(p.fallbackModels?.length ? { fallbackModels: p.fallbackModels } : {}),
      ...(p.dimensions !== undefined ? { dimensions: p.dimensions } : {}),
      ...(p.asymmetric !== undefined ? { asymmetric: p.asymmetric } : {}),
      ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
      ...(p.supportsThinking !== undefined ? { supportsThinking: p.supportsThinking } : {}),
      ...(p.supportsVision !== undefined ? { supportsVision: p.supportsVision } : {}),
      ...(p.contextLength !== undefined ? { contextLength: p.contextLength } : {}),
      ...(p.maxOutputTokens !== undefined ? { maxOutputTokens: p.maxOutputTokens } : {}),
      ...(p.defaultThinkingLevel !== undefined
        ? { defaultThinkingLevel: p.defaultThinkingLevel }
        : {}),
      ...(p.proxyUrl ? { proxyUrl: p.proxyUrl } : {}),
    }
  }
  const stored: ModelConfigV2 = {
    version: 2,
    chat: (cfg.chat ?? []).map(stripProvider),
    vision: (cfg.vision ?? []).map(stripProvider),
    embed: (cfg.embed ?? []).map(stripProvider),
    rerank: {
      enabled: Boolean(cfg.rerank?.enabled),
      topN: clampRerankTopN(cfg.rerank?.topN),
      providers: (cfg.rerank?.providers ?? []).map(stripProvider),
    },
    ...(cfg.nodeBindings ? { nodeBindings: cfg.nodeBindings } : {}),
    ...(cfg.geminiBypass ? { geminiBypass: cfg.geminiBypass } : {}),
  }
  const json = JSON.stringify(stored)

  const chat = firstEnabledProvider(stored.chat)
  const vision = firstEnabledProvider(stored.vision)
  const embed = firstEnabledProvider(stored.embed)
  const rerank = firstEnabledProvider(stored.rerank.providers)

  const sets: string[] = ['model_config_v2_json = ?']
  const params: unknown[] = [json]
  if (chat) {
    sets.push(
      'chat_base_url = ?',
      'base_url = ?',
      'chat_model = ?',
      'chat_api_key_enc = ?',
      'api_key_enc = ?',
    )
    params.push(chat.endpointUrl, chat.endpointUrl, chat.model, chat.apiKeyEnc, chat.apiKeyEnc)
  }
  if (vision) {
    sets.push(
      'vision_same_as_chat = 0',
      'vision_base_url = ?',
      'vision_model = ?',
      'vision_api_key_enc = ?',
    )
    params.push(vision.endpointUrl, vision.model, vision.apiKeyEnc)
  }
  if (embed) {
    sets.push(
      'embed_same_as_chat = 0',
      'embed_base_url = ?',
      'embed_model = ?',
      'embed_api_key_enc = ?',
    )
    params.push(embed.endpointUrl, embed.model, embed.apiKeyEnc)
  }
  if (rerank) {
    sets.push(
      'rerank_same_as_embed = 0',
      'rerank_base_url = ?',
      'rerank_model = ?',
      'rerank_api_key_enc = ?',
    )
    params.push(rerank.endpointUrl, rerank.model, rerank.apiKeyEnc)
  }
  sets.push('rerank_enabled = ?', 'rerank_top_n = ?')
  params.push(stored.rerank.enabled ? 1 : 0, stored.rerank.topN)

  const info = db.prepare(`UPDATE app_settings SET ${sets.join(', ')} WHERE id = 1`).run(...params)
  if (Number(info?.changes ?? 0) === 0) {
    db.prepare(
      `INSERT OR IGNORE INTO app_settings (id, model_config_v2_json, updated_at) VALUES (1, ?, ?)`,
    ).run(json, Date.now())
  }
}

function publicProvider(p: ProviderEntry | RuntimeProviderEntry): Record<string, unknown> {
  const anyP = p as any
  const plain = typeof anyP.apiKey === 'string' ? anyP.apiKey.trim() : ''
  const enc = typeof anyP.apiKeyEnc === 'string' ? anyP.apiKeyEnc.trim() : ''
  const hasKey = Boolean(plain || enc)
  const keyDecryptFailed = 'apiKey' in anyP && Boolean(enc) && !plain
  const out: Record<string, unknown> = {}
  for (const k of [
    'id',
    'name',
    'endpointUrl',
    'model',
    'enabled',
    'fallbackModels',
    'dimensions',
    'asymmetric',
    'timeoutMs',
    'supportsThinking',
    'supportsVision',
    'contextLength',
    'maxOutputTokens',
    'defaultThinkingLevel',
  ]) {
    if (anyP[k] !== undefined) out[k] = anyP[k]
  }
  if (anyP.proxyUrl !== undefined && asText(anyP.proxyUrl)) {
    out.proxyUrl = maskUrlSecrets(asText(anyP.proxyUrl))
  }
  out.apiKey = plain ? maskApiKey(plain) : hasKey ? 'sk-***' : ''
  out.hasKey = hasKey
  if (keyDecryptFailed) out.keyDecryptFailed = true
  return out
}

/** 对外脱敏结构：绝不包含 apiKeyEnc 或明文 apiKey。 */
export function publicModelConfigV2(
  cfg: ModelConfigV2 | RuntimeModelConfigV2,
): Record<string, unknown> {
  const bypass = cfg?.geminiBypass ?? DEFAULT_GEMINI_BYPASS
  return {
    version: 2,
    chat: (cfg?.chat ?? []).map(publicProvider),
    vision: (cfg?.vision ?? []).map(publicProvider),
    embed: (cfg?.embed ?? []).map(publicProvider),
    rerank: {
      enabled: Boolean(cfg?.rerank?.enabled),
      topN: cfg?.rerank?.topN ?? DEFAULT_RERANK_TOP_N,
      providers: (cfg?.rerank?.providers ?? []).map(publicProvider),
    },
    ...(cfg?.nodeBindings ? { nodeBindings: cfg.nodeBindings } : {}),
    geminiBypass: {
      enabled: Boolean(bypass.enabled),
      proxyUrl: maskUrlSecrets(String(bypass.proxyUrl ?? '')),
    },
  }
}

export function resolveNodeBinding(
  cfg: ModelConfigV2 | RuntimeModelConfigV2 | null | undefined,
  nodeKey: NodeBindingKey,
): { binding: NodeBinding; provider: ProviderEntry | RuntimeProviderEntry | undefined } {
  const lists: Array<Array<ProviderEntry | RuntimeProviderEntry>> = [
    cfg?.chat ?? [],
    cfg?.vision ?? [],
    cfg?.embed ?? [],
    cfg?.rerank?.providers ?? [],
  ]
  const all = lists.flat()
  const binding = cfg?.nodeBindings?.[nodeKey]
  if (binding) {
    const provider =
      all.find((p) => p && p.id === binding.providerId) ||
      lists
        .flat()
        .find((p) => p && p.enabled !== false && asText(p.endpointUrl))
    return { binding, provider }
  }
  const fallbackKeys: Partial<Record<NodeBindingKey, NodeBindingKey[]>> = {
    report_planner: ['memory_compile'],
    report_extract: ['batch_ingest', 'strict_qa'],
    report_summarize: ['memory_compile'],
  }
  for (const fk of fallbackKeys[nodeKey] ?? []) {
    const fb = cfg?.nodeBindings?.[fk]
    if (!fb) continue
    const fbProvider = all.find((p) => p && p.id === fb.providerId && p.enabled !== false && asText(p.endpointUrl))
    if (fbProvider) {
      return {
        binding: {
          nodeKey,
          providerId: fbProvider.id,
          ...(fb.modelId ? { modelId: fb.modelId } : {}),
          thinkingLevel: DEFAULT_NODE_THINKING_LEVELS[nodeKey],
          useVisionWhenImagesPresent: false,
        },
        provider: fbProvider,
      }
    }
  }
  const enabled = (list: Array<ProviderEntry | RuntimeProviderEntry>) =>
    list.find((p) => p && p.enabled !== false && asText(p.endpointUrl))
  const visionCandidates = [...(cfg?.vision ?? []), ...(cfg?.chat ?? [])].filter(
    (p) => p && p.enabled !== false && asText(p.endpointUrl),
  )
  const provider =
    nodeKey === 'vision_ocr'
      ? visionCandidates.find((p) => p.supportsVision === true) ?? visionCandidates[0]
      : enabled(cfg?.chat ?? []) ?? all.find((p) => p && p.enabled !== false && asText(p.endpointUrl))
  return {
    binding: {
      nodeKey,
      providerId: provider?.id ?? '',
      thinkingLevel: DEFAULT_NODE_THINKING_LEVELS[nodeKey],
      useVisionWhenImagesPresent: nodeKey === 'vision_ocr',
    },
    provider,
  }
}

/** 从完整端点 URL 推导上游 /models 地址（不修改原始端点）。 */
export function resolveModelsEndpoint(endpointUrl: string): string {
  const raw = String(endpointUrl ?? '').trim()
  if (!raw) return ''
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return ''
  }
  let path = u.pathname.replace(/\/+$/, '')
  if (!path || path === '/') path = '/v1'
  path = path.replace(/\/services\/rerank\/.*$/i, '')
  path = path.replace(/\/retrieval\/.*$/i, '')
  path = path.replace(/\/models\/[^/]*:(?:embedContent|batchEmbedContents|generateContent)$/i, '')
  path = path.replace(/\/(?:chat\/completions|completions|embeddings?|embed|rerank(?:s|ing)?|models)$/i, '')
  if (!path || path === '/') path = '/v1'
  return `${u.origin}${path}/models`
}

export interface FetchUpstreamModelsOptions {
  endpointUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface FetchUpstreamModelsResult {
  ok: boolean
  endpointUrl: string
  url: string
  httpStatus: number | null
  models: string[]
  count: number
  latencyMs: number
  errorDetail: string
}

function extractModelIds(payload: any): string[] {
  let list: any[] | null = null
  if (Array.isArray(payload)) list = payload
  else if (Array.isArray(payload?.data)) list = payload.data
  else if (Array.isArray(payload?.models)) list = payload.models
  else if (Array.isArray(payload?.result?.data)) list = payload.result.data
  else if (Array.isArray(payload?.data?.models)) list = payload.data.models
  if (!list) return []
  const out: string[] = []
  for (const item of list) {
    let id = ''
    if (typeof item === 'string') id = item.trim()
    else if (item && typeof item === 'object') {
      id = asText(item.id ?? item.model ?? item.name ?? item.modelId ?? item.model_id)
    }
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/** 发现上游 /models 列表（GET，响应模型 id 去重）。 */
export async function fetchUpstreamModels(
  opts: FetchUpstreamModelsOptions,
): Promise<FetchUpstreamModelsResult> {
  const started = Date.now()
  const endpointUrl = asText(opts?.endpointUrl)
  const url = resolveModelsEndpoint(endpointUrl)
  const apiKey = asText(opts?.apiKey)
  const base: FetchUpstreamModelsResult = {
    ok: false,
    endpointUrl,
    url,
    httpStatus: null,
    models: [],
    count: 0,
    latencyMs: 0,
    errorDetail: '',
  }
  const finish = (patch: Partial<FetchUpstreamModelsResult>): FetchUpstreamModelsResult => {
    const merged = { ...base, ...patch }
    merged.count = merged.models.length
    merged.latencyMs = Math.max(0, Date.now() - started)
    return merged
  }
  if (!endpointUrl) return finish({ errorDetail: '缺少接口地址' })
  if (!url) return finish({ errorDetail: '接口地址格式不正确' })
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 15_000
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()
  const scrub = (text: string): string =>
    apiKey ? text.split(apiKey).join('***') : text
  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const res: any = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })
    const statusNum = Number(res?.status)
    const httpStatus = Number.isFinite(statusNum) && statusNum > 0 ? statusNum : null
    const okStatus =
      Boolean(res?.ok) || (httpStatus !== null && httpStatus >= 200 && httpStatus < 400)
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
    } catch (err: any) {
      return finish({
        ok: false,
        httpStatus,
        errorDetail: `响应读取失败：${scrub(String(err?.message ?? err)).slice(0, 200)}`,
      })
    }
    if (!okStatus) {
      const snippet = scrub(text).slice(0, 200)
      return finish({
        ok: false,
        httpStatus,
        errorDetail: `HTTP ${httpStatus ?? '未知'}${snippet ? `：${snippet}` : ''}`,
      })
    }
    if (payload === null) {
      if (!text.trim()) return finish({ ok: true, httpStatus, models: [] })
      return finish({
        ok: false,
        httpStatus,
        errorDetail: '响应不是合法 JSON',
      })
    }
    const models = extractModelIds(payload)
    return finish({ ok: true, httpStatus, models })
  } catch (err: any) {
    const message = timedOut
      ? `请求超时（${timeoutMs}ms）`
      : scrub(String(err?.message ?? err ?? '网络异常'))
    return finish({ ok: false, httpStatus: null, errorDetail: message.slice(0, 200) })
  } finally {
    clearTimeout(timer)
  }
}
