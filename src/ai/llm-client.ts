// 原生 fetch 调用 OpenAI 兼容接口：普通 JSON / SSE 流式 / Vision / Embedding
import { decryptSecret, isEncryptedSecret } from '../auth/crypto.js'
import type { Db } from '../ledger/db.js'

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
}

export interface LlmChatOptions {
  model?: string
  temperature?: number
  maxTokens?: number
}

export interface LlmEmbedOptions {
  model?: string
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

export interface CreateLlmClientOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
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
}

// 去首尾空白与末尾多余斜杠（保留协议与路径）
export function normalizeBaseUrl(raw: string): string {
  return String(raw ?? '').trim().replace(/\/+$/, '')
}

/**
 * 统一拼接模型接口完整 URL：
 * chat/vision → /chat/completions，embed → /embeddings，rerank → /rerank。
 * base 已以对应后缀结尾（忽略大小写）时不再重复拼接。
 */
export function buildModelUrl(baseUrl: string, kind: 'chat' | 'vision' | 'embed' | 'rerank'): string {
  const base = normalizeBaseUrl(baseUrl)
  const suffix =
    kind === 'embed' ? '/embeddings' : kind === 'rerank' ? '/rerank' : '/chat/completions'
  if (!base) return base
  const lower = base.toLowerCase()
  const suffixLower = suffix.toLowerCase()
  // 同时兼容已带后缀（可能大小写不同/带尾斜杠）的输入
  if (lower.endsWith(suffixLower)) return base
  return `${base}${suffix}`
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
 * 检索精排（可选）运行时配置：默认关闭；sameAsEmbed 默认 true 复用向量端点，
 * 否则使用独立 rerank_base_url / rerank_api_key_enc。
 */
export function loadRerankConfig(db: Db, secretKey?: Buffer | null): RerankRuntimeConfig {
  const row = readSettingsRow(db)
  const configs = buildModelConfigs(row, secretKey)
  return buildRerankRuntime(row, configs)
}

/**
 * 兼容旧调用方的配置入口：baseUrl/apiKey 指向对话端点，同时把独立视觉/向量端点一并传出。
 */
export function loadLlmConfig(db: Db, secretKey?: Buffer | null): LlmConfig {
  const configs = loadModelConfigs(db, secretKey)
  return {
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
  const fetchImpl: typeof fetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
  // 显式传入的正数 timeoutMs 作为统一覆盖；否则按端点类型使用默认超时
  const overrideTimeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : null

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

  async function doFetch(ep: ResolvedEndpoint, body: unknown): Promise<Response> {
    requireConfigured(ep)
    const timeoutMs = timeoutFor(ep)
    const t = buildTimeoutSignal(timeoutMs)
    const url = buildModelUrl(ep.baseUrl, ep.kind)
    try {
      return (await fetchImpl(url, {
        method: 'POST',
        headers: headersFor(ep),
        body: JSON.stringify(body),
        signal: t.signal,
      })) as Response
    } catch (err: any) {
      if (t.timedOut()) throw new Error(`${ep.label}请求超时（${timeoutMs}ms）`)
      const msg = scrubKey(String(err?.message ?? err), ep.apiKey)
      throw new Error(`${ep.label}网络请求失败：${msg}`)
    } finally {
      t.cleanup()
    }
  }

  async function assertOk(res: any, action: string): Promise<void> {
    if (isOkResponse(res)) return
    const status = statusOf(res)
    const snippet = await readErrorSnippet(res)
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
    const res = await doFetch(ep, body)
    await assertOk(res, ep.label === '视觉模型' ? '视觉识别' : '对话')
    return res
  }

  async function chat(
    messages: Array<{ role: string; content: string }>,
    options?: LlmChatOptions,
  ): Promise<string> {
    const res = await chatRequest(chatEndpoint, messages, options, false)
    let payload: any
    try {
      payload = typeof (res as any).json === 'function' ? await (res as any).json() : JSON.parse(await (res as any).text())
    } catch (err: any) {
      throw new Error(`LLM 对话响应解析失败：${String(err?.message ?? err)}`)
    }
    const text = contentFromMessagePayload(payload)
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('LLM 返回内容为空或格式异常')
    }
    return text
  }

  async function chatStream(
    messages: Array<{ role: string; content: string }>,
    onDelta: (text: string) => void | Promise<void>,
    options?: LlmChatOptions,
  ): Promise<string> {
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
      }
      if (!finished) {
        buffer += decoder.decode()
        if (buffer.trim()) await handleLine(buffer)
      }
      try {
        if (finished && typeof reader.cancel === 'function') await reader.cancel()
      } catch {
        /* ignore */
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
      }
      if (!finished && buffer.trim()) await handleLine(buffer)
    } else if (typeof (res as any).text === 'function') {
      await consumeText(await (res as any).text())
    }

    return full
  }

  async function vision(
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
    requireConfigured(embedEndpoint)
    const inputs = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : []
    if (inputs.length === 0) return []
    const body = { model: options?.model || embedEndpoint.model, input: inputs }
    const res = await doFetch(embedEndpoint, body)
    await assertOk(res, '向量化')
    let payload: any
    try {
      payload = typeof (res as any).json === 'function' ? await (res as any).json() : JSON.parse(await (res as any).text())
    } catch (err: any) {
      throw new Error(`向量模型响应解析失败：${String(err?.message ?? err)}`)
    }
    const data = payload?.data
    if (!Array.isArray(data)) throw new Error('向量模型返回格式异常：缺少 data 数组')
    const ordered = data
      .map((item: any, i: number) => ({
        index: Number.isInteger(item?.index) ? Number(item.index) : i,
        embedding: item?.embedding,
      }))
      .sort((a: any, b: any) => a.index - b.index)
    const vectors: number[][] = []
    for (const item of ordered) {
      if (!Array.isArray(item.embedding)) throw new Error('向量模型返回格式异常：embedding 不是数组')
      vectors.push(item.embedding.map((v: any) => Number(v)))
    }
    if (vectors.length !== inputs.length) {
      throw new Error(`向量模型返回数量不匹配：期望 ${inputs.length}，实际 ${vectors.length}`)
    }
    return vectors
  }

  function isConfigured(): boolean {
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
