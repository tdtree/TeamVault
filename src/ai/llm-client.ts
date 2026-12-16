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
const DEFAULT_TIMEOUT_MS = 60_000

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
}

function normalizeBaseUrl(raw: string): string {
  return String(raw ?? '').trim().replace(/\/+$/, '')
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
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const n = Number(value)
  if (Number.isFinite(n)) return n === 1
  return fallback
}

/**
 * 解析三模型独立配置：chat / vision / embed 各自可独立设置地址、密钥与模型。
 * same_as_chat=1 时复用对话端点；未开启独立配置且字段为空时也不抛错（由调用方报未配置）。
 */
export function loadModelConfigs(db: Db, secretKey?: Buffer | null): ModelConfigs {
  let row: AppSettingsLite | undefined
  try {
    row = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as
      | AppSettingsLite
      | undefined
  } catch {
    row = undefined
  }

  const chatModel = String(row?.chat_model ?? '').trim() || DEFAULT_CHAT_MODEL
  const visionModel = String(row?.vision_model ?? '').trim() || DEFAULT_VISION_MODEL
  const embedModel = String(row?.embed_model ?? '').trim() || DEFAULT_EMBED_MODEL

  const chatBaseUrl = normalizeBaseUrl(
    String(row?.chat_base_url ?? '').trim() ||
      String(row?.base_url ?? '').trim() ||
      DEFAULT_BASE_URL,
  )
  const chatEnc =
    String(row?.chat_api_key_enc ?? '').trim() || String(row?.api_key_enc ?? '').trim()
  const chatApiKey = decryptStoredSecret(chatEnc, secretKey)
  const chat: ModelEndpointConfig = { baseUrl: chatBaseUrl, apiKey: chatApiKey, model: chatModel }

  const visionSame = flagIsOn(row?.vision_same_as_chat, true)
  const visionRawBase = normalizeBaseUrl(String(row?.vision_base_url ?? '').trim())
  const visionRawKey = decryptStoredSecret(row?.vision_api_key_enc, secretKey)
  const vision: ModelEndpointConfig = visionSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: visionModel }
    : { baseUrl: visionRawBase, apiKey: visionRawKey, model: visionModel }

  const embedSame = flagIsOn(row?.embed_same_as_chat, true)
  const embedRawBase = normalizeBaseUrl(String(row?.embed_base_url ?? '').trim())
  const embedRawKey = decryptStoredSecret(row?.embed_api_key_enc, secretKey)
  const embed: ModelEndpointConfig = embedSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: embedModel }
    : { baseUrl: embedRawBase, apiKey: embedRawKey, model: embedModel }

  return { chat, vision, embed }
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
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS

  interface ResolvedEndpoint {
    label: string
    baseUrl: string
    apiKey: string
    model: string
  }

  const chatEndpoint: ResolvedEndpoint = {
    label: '对话模型',
    baseUrl: normalizeBaseUrl(String(config?.baseUrl ?? '')),
    apiKey: String(config?.apiKey ?? '').trim(),
    model: String(config?.chatModel ?? '').trim() || DEFAULT_CHAT_MODEL,
  }
  const visionBaseGiven =
    config?.visionBaseUrl !== undefined && config?.visionBaseUrl !== null
  const visionKeyGiven = config?.visionApiKey !== undefined && config?.visionApiKey !== null
  const visionEndpoint: ResolvedEndpoint = {
    label: '视觉模型',
    baseUrl: visionBaseGiven ? normalizeBaseUrl(String(config?.visionBaseUrl ?? '')) : chatEndpoint.baseUrl,
    apiKey: visionKeyGiven ? String(config?.visionApiKey ?? '').trim() : chatEndpoint.apiKey,
    model: String(config?.visionModel ?? '').trim() || DEFAULT_VISION_MODEL,
  }
  const embedBaseGiven = config?.embedBaseUrl !== undefined && config?.embedBaseUrl !== null
  const embedKeyGiven = config?.embedApiKey !== undefined && config?.embedApiKey !== null
  const embedEndpoint: ResolvedEndpoint = {
    label: '向量模型',
    baseUrl: embedBaseGiven ? normalizeBaseUrl(String(config?.embedBaseUrl ?? '')) : chatEndpoint.baseUrl,
    apiKey: embedKeyGiven ? String(config?.embedApiKey ?? '').trim() : chatEndpoint.apiKey,
    model: String(config?.embedModel ?? '').trim() || DEFAULT_EMBED_MODEL,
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

  async function doFetch(ep: ResolvedEndpoint, path: string, body: unknown): Promise<Response> {
    requireConfigured(ep)
    const t = buildTimeoutSignal(timeoutMs)
    try {
      return (await fetchImpl(`${ep.baseUrl}${path}`, {
        method: 'POST',
        headers: headersFor(ep),
        body: JSON.stringify(body),
        signal: t.signal,
      })) as Response
    } catch (err: any) {
      if (t.timedOut()) throw new Error(`${ep.label}请求超时（${timeoutMs}ms）`)
      const msg = String(err?.message ?? err)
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
    const res = await doFetch(ep, '/chat/completions', body)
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
    const res = await doFetch(embedEndpoint, '/embeddings', body)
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

// ==================== 宽松 JSON 解析 ====================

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

/**
 * 从模型输出中剥离 Markdown 代码围栏与前后噪音，解析首个 JSON 对象/数组。
 */
export function parseJsonLoose(raw: string): unknown {
  if (typeof raw !== 'string') throw new Error('模型输出不是文本')
  const text = raw.replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('模型输出为空，无法解析 JSON')

  const cleaned = text
    .replace(/```[a-zA-Z0-9_-]*/g, '')
    .replace(/```/g, '')
    .trim()

  // 1) 直接整体解析（覆盖纯 JSON 与仅含围栏的情况）
  try {
    return JSON.parse(cleaned)
  } catch {
    /* 继续尝试提取 */
  }

  // 2) 扫描首个可平衡解析的 JSON 对象/数组
  for (let start = 0; start < cleaned.length; start++) {
    const ch = cleaned[start]
    if (ch !== '{' && ch !== '[') continue
    const end = findBalancedEnd(cleaned, start)
    if (end < 0) continue
    const candidate = cleaned.slice(start, end + 1)
    try {
      return JSON.parse(candidate)
    } catch {
      /* 继续向后找下一个起始符号 */
    }
  }

  throw new Error('无法从模型输出中解析出 JSON')
}
