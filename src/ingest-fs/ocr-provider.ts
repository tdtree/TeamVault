// 无状态 OCR Provider 抽象：支持 rapidocr | vision_api | hybrid 三种模式
// 零新增依赖，基于 Node 22 原生 fetch / FormData / Blob 实现，支持 PC 存量与 NAS 增量无缝切换。
import { createSemaphore } from '../perf/concurrency.js'

export type OcrProviderMode = 'rapidocr' | 'vision_api' | 'hybrid'

export interface OcrEnvConfig {
  mode: OcrProviderMode
  endpoint: string
  timeoutMs: number
  concurrency: number
  fallbackMinConfidence: number
}

export interface OcrRecognitionInput {
  imageBuffer: Buffer
  mimeType: string
  prompt: string
  filename?: string
}

export interface OcrRecognitionResult {
  text: string
  avgConfidence: number | null
  source: 'rapidocr' | 'vision_api'
  lineCount: number
}

export type VisionFallbackFn = (input: {
  imageBase64: string
  mimeType: string
  prompt: string
}) => Promise<string>

export interface OcrProvider {
  readonly mode: OcrProviderMode
  readonly endpoint: string
  recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult>
}

// RapidOCR 端点不可达/超时错误：上层据此标为 ocr_deferred，严禁计入永久毒丸
export class OcrDeferredError extends Error {
  readonly code = 'OCR_DEFERRED'

  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'OcrDeferredError'
  }
}

export function isOcrDeferredError(err: unknown): err is OcrDeferredError {
  return err instanceof OcrDeferredError || (err as any)?.code === 'OCR_DEFERRED'
}

const DEFAULT_OCR_TIMEOUT_MS = 30_000
const DEFAULT_OCR_CONCURRENCY = 2
const DEFAULT_FALLBACK_MIN_CONFIDENCE = 0.75

function clampNumber(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function loadOcrEnvConfig(env: NodeJS.ProcessEnv = process.env): OcrEnvConfig {
  const endpoint = String(env.OCR_ENDPOINT ?? '').trim()
  const rawMode = String(env.OCR_PROVIDER ?? '').trim().toLowerCase()
  let mode: OcrProviderMode
  if (rawMode === 'rapidocr' || rawMode === 'vision_api' || rawMode === 'hybrid') {
    mode = rawMode
  } else {
    mode = endpoint ? 'rapidocr' : 'vision_api'
  }
  const timeoutMs = Math.floor(clampNumber(env.OCR_TIMEOUT_MS, DEFAULT_OCR_TIMEOUT_MS, 1000, 180_000))
  const concurrency = Math.floor(clampNumber(env.OCR_CONCURRENCY, DEFAULT_OCR_CONCURRENCY, 1, 8))
  const fallbackMinConfidence = clampNumber(
    env.OCR_FALLBACK_MIN_CONFIDENCE,
    DEFAULT_FALLBACK_MIN_CONFIDENCE,
    0,
    1,
  )
  return { mode, endpoint, timeoutMs, concurrency, fallbackMinConfidence }
}

export function hasConfiguredRapidOcr(env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = loadOcrEnvConfig(env)
  return (cfg.mode === 'rapidocr' || cfg.mode === 'hybrid') && cfg.endpoint.length > 0
}

// 兼容 RapidAI/RapidOCRAPI 多版本响应格式（字典 / 数组 / data / results / text）
export function parseRapidOcrResponse(payload: unknown): {
  text: string
  avgConfidence: number | null
  lineCount: number
} {
  if (typeof payload === 'string') {
    const clean = payload.trim()
    return { text: clean, avgConfidence: null, lineCount: clean ? clean.split(/\r?\n/).length : 0 }
  }
  if (!payload || typeof payload !== 'object') {
    return { text: '', avgConfidence: null, lineCount: 0 }
  }

  const lines: string[] = []
  const scores: number[] = []
  const pushEntry = (item: unknown): void => {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) lines.push(t)
      return
    }
    if (Array.isArray(item)) {
      // [boxes, text, score] 或 [boxes, [text, score]]
      if (item.length >= 2 && typeof item[1] === 'string') {
        const t = item[1].trim()
        if (t) lines.push(t)
        const sc = Number(item[2])
        if (Number.isFinite(sc) && sc >= 0 && sc <= 1) scores.push(sc)
      } else if (item.length >= 2 && Array.isArray(item[1])) {
        const t = String(item[1][0] ?? '').trim()
        if (t) lines.push(t)
        const sc = Number(item[1][1])
        if (Number.isFinite(sc) && sc >= 0 && sc <= 1) scores.push(sc)
      }
      return
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const rawText = obj.rec_txt ?? obj.text ?? obj.txt ?? obj.content ?? ''
      const t = String(rawText ?? '').trim()
      if (t) lines.push(t)
      const rawScore = obj.score ?? obj.confidence ?? obj.prob
      if (rawScore !== undefined && rawScore !== null && rawScore !== '') {
        const sc = Number(rawScore)
        if (Number.isFinite(sc) && sc >= 0 && sc <= 1) scores.push(sc)
      }
    }
  }

  if (Array.isArray(payload)) {
    for (const item of payload) pushEntry(item)
  } else {
    const obj = payload as Record<string, unknown>
    if (Array.isArray(obj.data)) {
      for (const item of obj.data) pushEntry(item)
    } else if (Array.isArray(obj.results)) {
      for (const item of obj.results) pushEntry(item)
    } else if (Array.isArray(obj.result)) {
      for (const item of obj.result) pushEntry(item)
    } else if (typeof obj.text === 'string' && obj.text.trim()) {
      lines.push(obj.text.trim())
      const sc = Number(obj.confidence ?? obj.score)
      if (Number.isFinite(sc) && sc >= 0 && sc <= 1) scores.push(sc)
    } else if (typeof obj.raw === 'string' && obj.raw.trim()) {
      lines.push(obj.raw.trim())
    } else {
      // RapidOCRAPI 常见字典返回：{ "0": { rec_txt, score, dt_boxes }, "1": ... }
      const numericKeys = Object.keys(obj)
        .filter((k) => /^\d+$/.test(k))
        .sort((a, b) => Number(a) - Number(b))
      for (const k of numericKeys) pushEntry(obj[k])
    }
  }

  const avgConfidence =
    scores.length > 0 ? scores.reduce((sum, v) => sum + v, 0) / scores.length : null
  return {
    text: lines.join('\n').trim(),
    avgConfidence,
    lineCount: lines.length,
  }
}

function isUnreachableError(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? '')
  const code = String((err as any)?.code ?? (err as any)?.cause?.code ?? '')
  return (
    (err as any)?.name === 'AbortError' ||
    /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(code) ||
    /fetch failed|aborted|timeout|timed out|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|network/i.test(msg)
  )
}

async function callRapidOcrOnce(
  endpoint: string,
  input: OcrRecognitionInput,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ text: string; avgConfidence: number | null; lineCount: number }> {
  const form = new FormData()
  const ext = input.mimeType === 'image/png' ? 'png' : input.mimeType === 'image/webp' ? 'webp' : 'jpg'
  const filename = input.filename || `page.${ext}`
  const bytes = new Uint8Array(
    input.imageBuffer.buffer,
    input.imageBuffer.byteOffset,
    input.imageBuffer.byteLength,
  )
  form.append('image_file', new Blob([bytes], { type: input.mimeType || 'image/png' }), filename)

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()

  let res: Response
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      body: form,
      signal: controller.signal,
    })
  } catch (err) {
    if (timedOut) {
      throw new OcrDeferredError(`RapidOCR 请求超时（${timeoutMs}ms）：${endpoint}`, err)
    }
    if (isUnreachableError(err)) {
      throw new OcrDeferredError(`RapidOCR 服务暂不可达：${endpoint}`, err)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }

  if (res.status >= 500) {
    throw new OcrDeferredError(`RapidOCR 服务暂不可用（HTTP ${res.status}）：${endpoint}`)
  }
  if (!res.ok) {
    throw new Error(`RapidOCR 请求失败（HTTP ${res.status}）`)
  }
  const textRaw = await res.text()
  let parsedJson: unknown = textRaw
  try {
    parsedJson = JSON.parse(textRaw)
  } catch {
    /* 若服务端直接返回纯文本则交由 parseRapidOcrResponse 兜底 */
  }
  return parseRapidOcrResponse(parsedJson)
}

export interface CreateOcrProviderOptions {
  config?: Partial<OcrEnvConfig>
  visionFallback?: VisionFallbackFn
  fetchImpl?: typeof fetch
}

export function createOcrProvider(opts: CreateOcrProviderOptions = {}): OcrProvider {
  const envCfg = loadOcrEnvConfig()
  const cfg: OcrEnvConfig = {
    mode: opts.config?.mode ?? envCfg.mode,
    endpoint: String(opts.config?.endpoint ?? envCfg.endpoint).trim(),
    timeoutMs: Math.floor(clampNumber(opts.config?.timeoutMs, envCfg.timeoutMs, 1000, 180_000)),
    concurrency: Math.floor(clampNumber(opts.config?.concurrency, envCfg.concurrency, 1, 8)),
    fallbackMinConfidence: clampNumber(
      opts.config?.fallbackMinConfidence,
      envCfg.fallbackMinConfidence,
      0,
      1,
    ),
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const sem = createSemaphore(cfg.concurrency)

  const runVision = async (input: OcrRecognitionInput): Promise<OcrRecognitionResult> => {
    if (typeof opts.visionFallback !== 'function') {
      throw new Error('未配置视觉识字模型，无法执行视觉回退 OCR')
    }
    const text = String(
      await opts.visionFallback({
        imageBase64: input.imageBuffer.toString('base64'),
        mimeType: input.mimeType,
        prompt: input.prompt,
      }),
    ).trim()
    return {
      text,
      avgConfidence: null,
      source: 'vision_api',
      lineCount: text ? text.split(/\r?\n/).length : 0,
    }
  }

  const runRapidWithRetry = async (
    input: OcrRecognitionInput,
  ): Promise<{ text: string; avgConfidence: number | null; lineCount: number }> => {
    if (!cfg.endpoint) {
      throw new OcrDeferredError('未配置 OCR_ENDPOINT，暂缓识字（ocr_deferred）')
    }
    let lastErr: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await callRapidOcrOnce(cfg.endpoint, input, cfg.timeoutMs, fetchImpl)
      } catch (err) {
        lastErr = err
        // 仅对暂时性不可达/5xx 重试 1 次；4xx 直接抛出
        if (!isUnreachableError(err) && !isOcrDeferredError(err)) throw err
      }
    }
    if (isOcrDeferredError(lastErr)) throw lastErr
    throw new OcrDeferredError(`RapidOCR 服务暂不可达：${cfg.endpoint}`, lastErr)
  }

  return {
    mode: cfg.mode,
    endpoint: cfg.endpoint,
    async recognize(input: OcrRecognitionInput): Promise<OcrRecognitionResult> {
      return sem.run(async () => {
        if (cfg.mode === 'vision_api') return runVision(input)

        const rapid = await runRapidWithRetry(input)
        const lowConf =
          rapid.text.length === 0 ||
          (rapid.avgConfidence !== null && rapid.avgConfidence < cfg.fallbackMinConfidence)
        if (cfg.mode === 'hybrid' && lowConf && typeof opts.visionFallback === 'function') {
          return runVision(input)
        }
        return {
          text: rapid.text,
          avgConfidence: rapid.avgConfidence,
          source: 'rapidocr',
          lineCount: rapid.lineCount,
        }
      })
    },
  }
}
