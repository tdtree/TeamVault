import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  loadOrCreateSecretKey,
  maskSecret,
} from '../../auth/crypto.js'
import { PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { reindexKnowledgeBase } from '../../kb/reindex.js'
import { writeAuditLog } from '../../ledger/db.js'
import { listBackups } from '../../ops/backup.js'
import type { AppSettingsRow, AuditLogRow, QaFeedbackRow } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const WEBHOOK_TYPES = ['none', 'wecom', 'feishu', 'dingtalk', 'custom']
const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1'
const DEFAULT_CHAT_MODEL = 'Qwen/Qwen2.5-32B-Instruct'
const DEFAULT_VISION_MODEL = 'Qwen/Qwen2.5-VL-72B-Instruct'
const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'
const AI_TEST_TARGETS = ['chat', 'vision', 'embed'] as const
// 1x1 透明 PNG，用于视觉模型连通性探测
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function requireAdmin(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function secretKeyOf(ctx: ApiContext): Buffer {
  if (ctx.secretKey && Buffer.isBuffer(ctx.secretKey)) return ctx.secretKey
  const key = loadOrCreateSecretKey(ctx.dataDir)
  ctx.secretKey = key
  return key
}

function loadSettings(ctx: ApiContext): AppSettingsRow {
  const row = ctx.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as
    | AppSettingsRow
    | undefined
  if (row) return row
  const now = ctx.nowMs()
  ctx.db
    .prepare(
      `INSERT OR IGNORE INTO app_settings (id, base_url, api_key_enc, chat_model, vision_model, embed_model,
         chat_base_url, chat_api_key_enc, vision_same_as_chat, vision_base_url, vision_api_key_enc,
         embed_same_as_chat, embed_base_url, embed_api_key_enc,
         similarity_threshold, max_ocr_pages_per_file, daily_ocr_page_budget,
         ar_aging_alert_days, scan_interval_min, webhook_type, webhook_url_enc, remind_hour, updated_at)
       VALUES (1, 'https://api.siliconflow.cn/v1', '', 'Qwen/Qwen2.5-32B-Instruct',
         'Qwen/Qwen2.5-VL-72B-Instruct', 'BAAI/bge-m3',
         'https://api.siliconflow.cn/v1', '', 1, '', '',
         1, '', '',
         0.52, 20, 200, 60, 3, 'none', '', 9, ?)`,
    )
    .run(now)
  return ctx.db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as AppSettingsRow
}

function normalizeBaseUrlText(raw: unknown): string {
  return asText(raw).replace(/\/+$/, '')
}

function decryptStoredSecret(enc: unknown, key: Buffer): string | null {
  const text = String(enc ?? '').trim()
  if (!text) return ''
  if (isEncryptedSecret(text)) {
    try {
      return decryptSecret(text, key)
    } catch {
      return null
    }
  }
  // 兼容历史明文配置
  return text
}

function secretIsSet(enc: unknown): boolean {
  return Boolean(String(enc ?? '').trim())
}

function maskedSecret(enc: unknown, key: Buffer): string {
  if (!secretIsSet(enc)) return ''
  const plain = decryptStoredSecret(enc, key)
  if (plain === null || plain === '') return '****'
  const masked = maskSecret(plain)
  return masked.includes('****') ? masked : '****'
}

function parseBoolFlag(value: unknown, label: string): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') {
    if (value === 1) return 1
    if (value === 0) return 0
    throw new Error(`${label}必须为布尔值`)
  }
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase()
    if (t === '1' || t === 'true') return 1
    if (t === '0' || t === 'false') return 0
  }
  throw new Error(`${label}必须为布尔值`)
}

interface ProbeEndpoint {
  baseUrl: string
  apiKey: string
  model: string
}

interface ResolvedEndpoints {
  chat: ProbeEndpoint
  vision: ProbeEndpoint
  embed: ProbeEndpoint
}

interface RawEndpointSet extends ResolvedEndpoints {
  visionSame: boolean
  embedSame: boolean
}

function readRawEndpoints(ctx: ApiContext, row: any): RawEndpointSet {
  const key = secretKeyOf(ctx)
  const chatBase =
    normalizeBaseUrlText(row?.chat_base_url) ||
    normalizeBaseUrlText(row?.base_url) ||
    DEFAULT_BASE_URL
  const chatEnc =
    String(row?.chat_api_key_enc ?? '').trim() || String(row?.api_key_enc ?? '').trim()
  const chatKey = decryptStoredSecret(chatEnc, key) ?? ''
  const chatModel = asText(row?.chat_model) || DEFAULT_CHAT_MODEL
  const visionModel = asText(row?.vision_model) || DEFAULT_VISION_MODEL
  const embedModel = asText(row?.embed_model) || DEFAULT_EMBED_MODEL
  const visionSame =
    row?.vision_same_as_chat === undefined || row?.vision_same_as_chat === null
      ? true
      : Number(row.vision_same_as_chat) === 1
  const embedSame =
    row?.embed_same_as_chat === undefined || row?.embed_same_as_chat === null
      ? true
      : Number(row.embed_same_as_chat) === 1
  return {
    chat: { baseUrl: chatBase, apiKey: chatKey, model: chatModel },
    vision: {
      baseUrl: normalizeBaseUrlText(row?.vision_base_url),
      apiKey: decryptStoredSecret(row?.vision_api_key_enc, key) ?? '',
      model: visionModel,
    },
    embed: {
      baseUrl: normalizeBaseUrlText(row?.embed_base_url),
      apiKey: decryptStoredSecret(row?.embed_api_key_enc, key) ?? '',
      model: embedModel,
    },
    visionSame,
    embedSame,
  }
}

function resolveProbeEndpoints(ctx: ApiContext, row: any, body: any): ResolvedEndpoints {
  const saved = readRawEndpoints(ctx, row)
  const b = body && typeof body === 'object' ? body : {}
  const overrideText = (keys: string[]): string => {
    for (const k of keys) {
      if (!hasOwn(b, k)) continue
      const v = asText(b[k])
      if (v) return v
    }
    return ''
  }

  const chatBaseOv = normalizeBaseUrlText(
    overrideText(['chat_base_url', 'chatBaseUrl', 'base_url', 'baseUrl']),
  )
  const chatModelOv = overrideText(['chat_model', 'chatModel'])
  const chatKeyOv = overrideText(['chat_api_key', 'chatApiKey', 'api_key', 'apiKey'])
  const chat: ProbeEndpoint = {
    baseUrl: chatBaseOv || saved.chat.baseUrl,
    apiKey: chatKeyOv || saved.chat.apiKey,
    model: chatModelOv || saved.chat.model,
  }

  const visionSameHit = ['vision_same_as_chat', 'visionSameAsChat'].find((k) => hasOwn(b, k))
  const visionSame =
    visionSameHit !== undefined
      ? parseBoolFlag(b[visionSameHit], '视觉模型是否共用对话配置') === 1
      : saved.visionSame
  const visionModel = overrideText(['vision_model', 'visionModel']) || saved.vision.model
  const visionBaseOv = normalizeBaseUrlText(
    overrideText(['vision_base_url', 'visionBaseUrl']),
  )
  const visionKeyOv = overrideText(['vision_api_key', 'visionApiKey'])
  const vision: ProbeEndpoint = visionSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: visionModel }
    : {
        baseUrl: visionBaseOv || saved.vision.baseUrl,
        apiKey: visionKeyOv || saved.vision.apiKey,
        model: visionModel,
      }

  const embedSameHit = ['embed_same_as_chat', 'embedSameAsChat'].find((k) => hasOwn(b, k))
  const embedSame =
    embedSameHit !== undefined
      ? parseBoolFlag(b[embedSameHit], '向量模型是否共用对话配置') === 1
      : saved.embedSame
  const embedModel = overrideText(['embed_model', 'embedModel']) || saved.embed.model
  const embedBaseOv = normalizeBaseUrlText(overrideText(['embed_base_url', 'embedBaseUrl']))
  const embedKeyOv = overrideText(['embed_api_key', 'embedApiKey'])
  const embed: ProbeEndpoint = embedSame
    ? { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: embedModel }
    : {
        baseUrl: embedBaseOv || saved.embed.baseUrl,
        apiKey: embedKeyOv || saved.embed.apiKey,
        model: embedModel,
      }

  return { chat, vision, embed }
}

function serializeSettings(ctx: ApiContext, row: AppSettingsRow): Record<string, unknown> {
  const key = secretKeyOf(ctx)
  const r: any = row
  const chatEnc =
    String(r.chat_api_key_enc ?? '').trim() || String(r.api_key_enc ?? '').trim()
  const chatBase =
    normalizeBaseUrlText(r.chat_base_url) ||
    normalizeBaseUrlText(r.base_url) ||
    DEFAULT_BASE_URL
  const chatSet = secretIsSet(chatEnc)
  const chatMasked = chatSet ? maskedSecret(chatEnc, key) : ''
  const visionSame =
    r.vision_same_as_chat === undefined || r.vision_same_as_chat === null
      ? true
      : Number(r.vision_same_as_chat) === 1
  const embedSame =
    r.embed_same_as_chat === undefined || r.embed_same_as_chat === null
      ? true
      : Number(r.embed_same_as_chat) === 1
  const visionEnc = r.vision_api_key_enc
  const embedEnc = r.embed_api_key_enc
  const visionSet = secretIsSet(visionEnc)
  const embedSet = secretIsSet(embedEnc)
  const webhookPlain = decryptStoredSecret(r.webhook_url_enc, key)
  const webhookSet = secretIsSet(r.webhook_url_enc)
  const webhookMasked = webhookSet
    ? webhookPlain
      ? maskSecret(webhookPlain)
      : '****'
    : ''
  return {
    // 对话模型
    base_url: chatBase,
    chat_base_url: chatBase,
    chat_api_key_set: chatSet,
    chat_api_key_masked: chatMasked,
    chat_model: asText(r.chat_model) || DEFAULT_CHAT_MODEL,
    // 视觉模型
    vision_same_as_chat: visionSame,
    vision_base_url: normalizeBaseUrlText(r.vision_base_url),
    vision_api_key_set: visionSet,
    vision_api_key_masked: visionSet ? maskedSecret(visionEnc, key) : '',
    vision_model: asText(r.vision_model) || DEFAULT_VISION_MODEL,
    // 向量模型
    embed_same_as_chat: embedSame,
    embed_base_url: normalizeBaseUrlText(r.embed_base_url),
    embed_api_key_set: embedSet,
    embed_api_key_masked: embedSet ? maskedSecret(embedEnc, key) : '',
    embed_model: asText(r.embed_model) || DEFAULT_EMBED_MODEL,
    // 旧字段兼容
    api_key_set: chatSet,
    api_key_masked: chatMasked,
    similarity_threshold: r.similarity_threshold,
    max_ocr_pages_per_file: r.max_ocr_pages_per_file,
    daily_ocr_page_budget: r.daily_ocr_page_budget,
    ocr_pages_today: r.ocr_pages_today,
    ocr_budget_date: r.ocr_budget_date,
    ar_aging_alert_days: r.ar_aging_alert_days,
    scan_interval_min: r.scan_interval_min,
    webhook_type: r.webhook_type,
    remind_hour: r.remind_hour,
    updated_at: r.updated_at,
    webhook_url_set: webhookSet,
    webhook_url_masked: webhookMasked,
  }
}

function elapsedMs(started: number): number {
  const diff = performance.now() - started
  if (!Number.isFinite(diff) || diff < 0) return 0
  return Math.round(diff * 1000) / 1000
}

async function extractEmbedDimension(resp: any): Promise<number | null> {
  try {
    let payload: any
    if (typeof resp?.json === 'function') payload = await resp.json()
    else if (typeof resp?.text === 'function') {
      const text = await resp.text()
      if (text) payload = JSON.parse(text)
    }
    const first = Array.isArray(payload?.data) ? payload.data[0] : undefined
    if (first && Array.isArray(first.embedding)) return first.embedding.length
  } catch {
    /* 维度解析失败返回 null */
  }
  return null
}

function collectProbeSecrets(endpoints: ResolvedEndpoints, row: any, body: any): string[] {
  const set = new Set<string>()
  for (const ep of [endpoints.chat, endpoints.vision, endpoints.embed]) {
    if (ep.apiKey) set.add(ep.apiKey)
  }
  if (body && typeof body === 'object') {
    for (const k of [
      'api_key', 'apiKey', 'chat_api_key', 'chatApiKey',
      'vision_api_key', 'visionApiKey', 'embed_api_key', 'embedApiKey',
    ]) {
      const v = body[k]
      if (typeof v === 'string' && v.length > 0) set.add(v)
    }
  }
  for (const k of [
    'api_key_enc', 'chat_api_key_enc', 'vision_api_key_enc', 'embed_api_key_enc',
    'webhook_url_enc',
  ]) {
    const v = row?.[k]
    if (typeof v === 'string' && v.length > 0) set.add(v)
  }
  return Array.from(set)
}

async function probeAiEndpoint(
  target: 'chat' | 'vision' | 'embed',
  endpoint: ProbeEndpoint,
  fetchImpl: typeof fetch,
  secrets: string[],
): Promise<Record<string, unknown>> {
  const started = performance.now()
  const baseResult = (): Record<string, unknown> => ({
    ok: false,
    ms: elapsedMs(started),
    model: endpoint.model,
    ...(target === 'embed' ? { dimension: null } : {}),
  })

  if (!endpoint.baseUrl) {
    return { ...baseResult(), error: '未配置接口地址' }
  }
  if (!endpoint.apiKey) {
    return { ...baseResult(), error: '未配置 API Key' }
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${endpoint.apiKey}`,
  }
  let url: string
  let payload: Record<string, unknown>
  if (target === 'embed') {
    url = `${endpoint.baseUrl}/embeddings`
    payload = { model: endpoint.model, input: ['ping'] }
  } else if (target === 'vision') {
    url = `${endpoint.baseUrl}/chat/completions`
    payload = {
      model: endpoint.model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'ping' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } },
          ],
        },
      ],
      max_tokens: 8,
      stream: false,
    }
  } else {
    url = `${endpoint.baseUrl}/chat/completions`
    payload = {
      model: endpoint.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8,
      stream: false,
    }
  }

  try {
    const resp: any = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    const statusNum = Number(resp?.status)
    const hasStatus = Number.isFinite(statusNum) && statusNum > 0
    const ok = Boolean(resp?.ok) || (hasStatus && statusNum >= 200 && statusNum < 400)
    const result: Record<string, unknown> = {
      ok,
      ms: elapsedMs(started),
      model: endpoint.model,
    }
    if (hasStatus) result.status = statusNum
    if (target === 'embed') {
      result.dimension = ok ? await extractEmbedDimension(resp) : null
    }
    if (!ok) {
      result.error = hasStatus ? `接口返回异常（HTTP ${statusNum}）` : '接口返回异常'
    }
    return result
  } catch (err: any) {
    const safe = scrubSecrets(String(err?.message ?? '网络异常'), secrets)
    return {
      ...baseResult(),
      error: `连通测试失败：${safe || '网络异常或服务不可达'}`,
    }
  }
}

function parseNumberField(value: unknown, label: string): number {
  const n = typeof value === 'number' ? value : Number(asText(value))
  if (!Number.isFinite(n)) throw new Error(`${label}必须为有效数字`)
  return n
}

function scrubSecrets(message: string, secrets: string[]): string {
  let out = message
  for (const s of secrets) {
    if (s && s.length > 0) out = out.split(s).join('***')
  }
  // 清理可能出现在异常信息里的 URL 查询串/地址
  out = out.replace(/https?:\/\/[^\s"']+/gi, '[链接已隐藏]')
  return out.slice(0, 200)
}

function localDateCompact(nowMs: number): string {
  const d = new Date(nowMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

/* ---------- 使用说明（docs/HELP.md）：按登录身份过滤管理员专属区块 ---------- */
const HELP_ADMIN_BLOCK_RE = /<admin-only\s*>[\s\S]*?<\/admin-only\s*>/gi
const HELP_ADMIN_OPEN_RE = /<admin-only\s*>/gi
const HELP_ADMIN_CLOSE_RE = /<\/admin-only\s*>/gi
const HELP_STRIP_TAG_RE = /<\/?admin-only\s*>/gi
const moduleDir = dirname(fileURLToPath(import.meta.url))
let helpMarkdownCache: string | null = null

function helpFileCandidates(): string[] {
  const out: string[] = []
  const envPath = typeof process.env.HELP_MD_PATH === 'string' ? process.env.HELP_MD_PATH.trim() : ''
  if (envPath) out.push(resolve(envPath))
  out.push(resolve(process.cwd(), 'docs', 'HELP.md'))
  // 相对模块位置向上查找：同时兼容 src/server/routes 与 dist/server/routes（容器内 /app/docs/HELP.md）
  let dir = moduleDir
  for (let i = 0; i < 6; i++) {
    out.push(resolve(dir, 'docs', 'HELP.md'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

function loadHelpMarkdown(): string | null {
  if (helpMarkdownCache !== null) return helpMarkdownCache
  for (const candidate of helpFileCandidates()) {
    try {
      if (!existsSync(candidate)) continue
      const text = readFileSync(candidate, 'utf8')
      if (text.trim().length > 0) {
        helpMarkdownCache = text
        return text
      }
    } catch {
      /* 当前候选路径不可读时继续尝试下一个 */
    }
  }
  return null
}

function buildHelpMarkdown(raw: string, isAdmin: boolean): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!isAdmin) {
    // 普通成员：彻底移除管理员专属区块，绝不残留标签或内容
    const stripped = normalized.replace(HELP_ADMIN_BLOCK_RE, '').replace(HELP_STRIP_TAG_RE, '')
    return stripped.replace(/\n{3,}/g, '\n\n').trim()
  }
  // 管理员：把专属区块转换为前端可识别的高亮容器标记行（不残留裸标签）
  const converted = normalized
    .replace(HELP_ADMIN_OPEN_RE, '\n\n:::admin-only\n')
    .replace(HELP_ADMIN_CLOSE_RE, '\n:::\n\n')
  return converted.replace(/\n{3,}/g, '\n\n').trim()
}

export function registerSystemRoutes(router: Router, _appCtx: AppContext): void {
  // 使用说明：登录即可访问（不受管理员拦截），内容按当前用户身份过滤
  router.add('GET', '/api/help', async (ctx) => {
    const user = ctx.requireUser()
    const raw = loadHelpMarkdown()
    if (raw === null) throw ctx.fail(500, '使用说明暂时不可用，请联系管理员')
    const isAdmin = Number(user.is_admin) === 1
    ctx.ok({ markdown: buildHelpMarkdown(raw, isAdmin), isAdmin })
  })

  router.add('GET', '/api/settings', async (ctx) => {
    requireAdmin(ctx)
    const row = loadSettings(ctx)
    ctx.ok(serializeSettings(ctx, row))
  })

  router.add('PUT', '/api/settings', async (ctx) => {
    const admin = requireAdmin(ctx)
    const rawBody = await ctx.readJson()
    const body: any = rawBody && typeof rawBody === 'object' ? rawBody : {}
    const existing = loadSettings(ctx)
    const key = secretKeyOf(ctx)
    try {
      const now = ctx.nowMs()
      const next: any = { ...existing }
      if (!String(next.chat_base_url ?? '').trim()) {
        next.chat_base_url =
          normalizeBaseUrlText(next.base_url) || DEFAULT_BASE_URL
      }
      if (!String(next.chat_api_key_enc ?? '').trim()) {
        next.chat_api_key_enc = String(next.api_key_enc ?? '')
      }
      if (next.vision_same_as_chat === undefined || next.vision_same_as_chat === null) {
        next.vision_same_as_chat = 1
      }
      if (next.embed_same_as_chat === undefined || next.embed_same_as_chat === null) {
        next.embed_same_as_chat = 1
      }
      next.chat_base_url = normalizeBaseUrlText(next.chat_base_url)
      next.base_url = normalizeBaseUrlText(next.base_url)
      next.vision_base_url = normalizeBaseUrlText(next.vision_base_url)
      next.embed_base_url = normalizeBaseUrlText(next.embed_base_url)

      const changed: string[] = []
      const mark = (name: string): void => {
        if (!changed.includes(name)) changed.push(name)
      }
      let apiKeyChanged = false
      let chatApiKeyChanged = false
      let visionApiKeyChanged = false
      let embedApiKeyChanged = false
      let webhookChanged = false

      // 接口地址（旧 base_url 与 chat_base_url 同步；视觉/向量可留空由共用校验兜底）
      if (hasOwn(body, 'base_url') || hasOwn(body, 'baseUrl')) {
        const val = normalizeBaseUrlText(body.base_url ?? body.baseUrl)
        if (!val) throw new Error('接口地址不能为空')
        next.chat_base_url = val
        next.base_url = val
        mark('base_url')
      }
      if (hasOwn(body, 'chat_base_url') || hasOwn(body, 'chatBaseUrl')) {
        const val = normalizeBaseUrlText(body.chat_base_url ?? body.chatBaseUrl)
        if (!val) throw new Error('对话模型接口地址不能为空')
        next.chat_base_url = val
        next.base_url = val
        mark('chat_base_url')
      }
      if (hasOwn(body, 'vision_base_url') || hasOwn(body, 'visionBaseUrl')) {
        next.vision_base_url = normalizeBaseUrlText(
          body.vision_base_url ?? body.visionBaseUrl,
        )
        mark('vision_base_url')
      }
      if (hasOwn(body, 'embed_base_url') || hasOwn(body, 'embedBaseUrl')) {
        next.embed_base_url = normalizeBaseUrlText(body.embed_base_url ?? body.embedBaseUrl)
        mark('embed_base_url')
      }

      // 模型名称
      const modelFields: Array<[string, string[], string]> = [
        ['chat_model', ['chat_model', 'chatModel'], '对话模型'],
        ['vision_model', ['vision_model', 'visionModel'], '视觉模型'],
        ['embed_model', ['embed_model', 'embedModel'], '向量模型'],
      ]
      for (const [field, keys, label] of modelFields) {
        const hit = keys.find((k) => hasOwn(body, k))
        if (hit === undefined) continue
        const val = asText(body[hit])
        if (!val) throw new Error(`${label}不能为空`)
        next[field] = val
        mark(field)
      }

      // 是否与对话模型共用端点
      const visionSameHit = ['vision_same_as_chat', 'visionSameAsChat'].find((k) =>
        hasOwn(body, k),
      )
      if (visionSameHit !== undefined) {
        next.vision_same_as_chat = parseBoolFlag(
          body[visionSameHit],
          '视觉模型是否共用对话配置',
        )
        mark('vision_same_as_chat')
      }
      const embedSameHit = ['embed_same_as_chat', 'embedSameAsChat'].find((k) =>
        hasOwn(body, k),
      )
      if (embedSameHit !== undefined) {
        next.embed_same_as_chat = parseBoolFlag(
          body[embedSameHit],
          '向量模型是否共用对话配置',
        )
        mark('embed_same_as_chat')
      }

      // 密钥：仅非空字符串时加密写入；空或未提供保持原值
      const applySecret = (
        encField: string,
        legacyField: string | null,
        valueKeys: string[],
        changedName: string,
      ): boolean => {
        for (const k of valueKeys) {
          if (!hasOwn(body, k)) continue
          const raw = body[k]
          if (typeof raw !== 'string') continue
          const plain = raw.trim()
          if (!plain) continue
          const enc = encryptSecret(plain, key)
          next[encField] = enc
          if (legacyField) next[legacyField] = enc
          mark(changedName)
          return true
        }
        return false
      }
      if (applySecret('chat_api_key_enc', 'api_key_enc', ['api_key', 'apiKey'], 'api_key')) {
        chatApiKeyChanged = true
        apiKeyChanged = true
      }
      if (
        applySecret(
          'chat_api_key_enc',
          'api_key_enc',
          ['chat_api_key', 'chatApiKey'],
          'chat_api_key',
        )
      ) {
        chatApiKeyChanged = true
        apiKeyChanged = true
      }
      if (
        applySecret(
          'vision_api_key_enc',
          null,
          ['vision_api_key', 'visionApiKey'],
          'vision_api_key',
        )
      ) {
        visionApiKeyChanged = true
      }
      if (
        applySecret(
          'embed_api_key_enc',
          null,
          ['embed_api_key', 'embedApiKey'],
          'embed_api_key',
        )
      ) {
        embedApiKeyChanged = true
      }

      if (hasOwn(body, 'similarity_threshold') || hasOwn(body, 'similarityThreshold')) {
        const v = parseNumberField(
          body.similarity_threshold ?? body.similarityThreshold,
          '相似度阈值',
        )
        if (v < 0 || v > 1) throw new Error('相似度阈值应在 0 到 1 之间')
        next.similarity_threshold = v
        mark('similarity_threshold')
      }
      if (hasOwn(body, 'max_ocr_pages_per_file') || hasOwn(body, 'maxOcrPagesPerFile')) {
        const v = parseNumberField(
          body.max_ocr_pages_per_file ?? body.maxOcrPagesPerFile,
          '单文件 OCR 页数上限',
        )
        if (v < 0) throw new Error('单文件 OCR 页数上限不能为负数')
        next.max_ocr_pages_per_file = Math.floor(v)
        mark('max_ocr_pages_per_file')
      }
      if (hasOwn(body, 'daily_ocr_page_budget') || hasOwn(body, 'dailyOcrPageBudget')) {
        const v = parseNumberField(
          body.daily_ocr_page_budget ?? body.dailyOcrPageBudget,
          '每日 OCR 预算',
        )
        if (v < 0) throw new Error('每日 OCR 预算不能为负数')
        next.daily_ocr_page_budget = Math.floor(v)
        mark('daily_ocr_page_budget')
      }
      if (hasOwn(body, 'ar_aging_alert_days') || hasOwn(body, 'arAgingAlertDays')) {
        const v = parseNumberField(
          body.ar_aging_alert_days ?? body.arAgingAlertDays,
          '发票账龄预警天数',
        )
        if (v < 0) throw new Error('发票账龄预警天数不能为负数')
        next.ar_aging_alert_days = Math.floor(v)
        mark('ar_aging_alert_days')
      }
      if (hasOwn(body, 'scan_interval_min') || hasOwn(body, 'scanIntervalMin')) {
        const v = parseNumberField(body.scan_interval_min ?? body.scanIntervalMin, '扫描间隔')
        if (v < 1) throw new Error('扫描间隔至少 1 分钟')
        next.scan_interval_min = Math.floor(v)
        mark('scan_interval_min')
      }
      if (hasOwn(body, 'remind_hour') || hasOwn(body, 'remindHour')) {
        const v = parseNumberField(body.remind_hour ?? body.remindHour, '提醒时间')
        if (v < 0 || v > 23) throw new Error('提醒时间应在 0 到 23 之间')
        next.remind_hour = Math.floor(v)
        mark('remind_hour')
      }
      if (hasOwn(body, 'webhook_type') || hasOwn(body, 'webhookType')) {
        const v = asText(body.webhook_type ?? body.webhookType) || 'none'
        if (!WEBHOOK_TYPES.includes(v)) throw new Error('无效的 Webhook 类型')
        next.webhook_type = v as any
        mark('webhook_type')
      }

      const rawWebhook = body?.webhook_url ?? body?.webhookUrl
      if (typeof rawWebhook === 'string' && rawWebhook.trim().length > 0) {
        next.webhook_url_enc = encryptSecret(rawWebhook.trim(), key)
        webhookChanged = true
        mark('webhook_url')
      }

      // 取消共用后必须已具备独立接口地址与密钥
      if (Number(next.vision_same_as_chat) !== 1) {
        if (
          !normalizeBaseUrlText(next.vision_base_url) ||
          !String(next.vision_api_key_enc ?? '').trim()
        ) {
          throw new Error('已取消共用，请填写视觉模型接口地址与密钥')
        }
      }
      if (Number(next.embed_same_as_chat) !== 1) {
        if (
          !normalizeBaseUrlText(next.embed_base_url) ||
          !String(next.embed_api_key_enc ?? '').trim()
        ) {
          throw new Error('已取消共用，请填写向量模型接口地址与密钥')
        }
      }

      // 同步旧列与最终端点
      next.chat_base_url =
        normalizeBaseUrlText(next.chat_base_url) ||
        normalizeBaseUrlText(next.base_url) ||
        DEFAULT_BASE_URL
      next.base_url = next.chat_base_url
      next.api_key_enc = next.chat_api_key_enc
      next.updated_at = now

      ctx.db
        .prepare(
          `UPDATE app_settings SET
             base_url = ?, api_key_enc = ?, chat_model = ?, vision_model = ?, embed_model = ?,
             chat_base_url = ?, chat_api_key_enc = ?, vision_same_as_chat = ?,
             vision_base_url = ?, vision_api_key_enc = ?,
             embed_same_as_chat = ?, embed_base_url = ?, embed_api_key_enc = ?,
             similarity_threshold = ?, max_ocr_pages_per_file = ?, daily_ocr_page_budget = ?,
             ar_aging_alert_days = ?, scan_interval_min = ?, webhook_type = ?,
             webhook_url_enc = ?, remind_hour = ?, updated_at = ?
           WHERE id = 1`,
        )
        .run(
          next.base_url,
          next.api_key_enc,
          next.chat_model,
          next.vision_model,
          next.embed_model,
          next.chat_base_url,
          next.chat_api_key_enc,
          Number(next.vision_same_as_chat) === 1 ? 1 : 0,
          next.vision_base_url,
          next.vision_api_key_enc,
          Number(next.embed_same_as_chat) === 1 ? 1 : 0,
          next.embed_base_url,
          next.embed_api_key_enc,
          next.similarity_threshold,
          next.max_ocr_pages_per_file,
          next.daily_ocr_page_budget,
          next.ar_aging_alert_days,
          next.scan_interval_min,
          next.webhook_type,
          next.webhook_url_enc,
          next.remind_hour,
          now,
        )

      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'update_settings',
          target_type: 'app_settings',
          target_id: 1,
          summary: `更新系统设置（${changed.join('、') || '无变更'}）`,
          snapshot: {
            changed,
            api_key_changed: apiKeyChanged,
            chat_api_key_changed: chatApiKeyChanged,
            vision_api_key_changed: visionApiKeyChanged,
            embed_api_key_changed: embedApiKeyChanged,
            webhook_url_changed: webhookChanged,
          },
        },
        now,
      )
      const updated = loadSettings(ctx)
      ctx.ok(serializeSettings(ctx, updated))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新系统设置失败'))
    }
  })

  router.add('POST', '/api/settings/test', async (ctx) => {
    requireAdmin(ctx)
    const body: any = (await ctx.readJson()) ?? {}
    const type = asText(body?.type) || 'chat'
    if (!['chat', 'vision', 'embed', 'webhook'].includes(type)) {
      throw ctx.fail(400, '测试类型仅支持 chat、vision、embed、webhook')
    }
    const row = loadSettings(ctx)
    const key = secretKeyOf(ctx)
    const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
    const endpoints = resolveProbeEndpoints(ctx, row, body)
    const overrideKey =
      typeof (body?.api_key ?? body?.apiKey) === 'string'
        ? String(body?.api_key ?? body?.apiKey).trim()
        : ''
    const secrets = collectProbeSecrets(endpoints, row, body)
    const saveWebhook = decryptStoredSecret(row.webhook_url_enc, key) ?? ''
    const overrideWebhook =
      typeof (body?.webhook_url ?? body?.webhookUrl) === 'string'
        ? String(body?.webhook_url ?? body?.webhookUrl)
        : ''
    const webhookUrl = overrideWebhook.trim() || saveWebhook || ''
    if (webhookUrl) secrets.push(webhookUrl)

    const makeResult = (success: boolean, message: string, status?: number) => ({
      type,
      ok: success,
      ...(status !== undefined ? { status } : {}),
      message,
    })

    try {
      if (type === 'webhook') {
        if (!webhookUrl) {
          ctx.ok(makeResult(false, '未配置 Webhook 地址'))
          return
        }
        const resp = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msgtype: 'text',
            text: { content: 'TeamVault 连通性测试' },
          }),
        })
        const status = Number((resp as any)?.status ?? 0)
        const ok = Boolean((resp as any)?.ok) || (status >= 200 && status < 400)
        ctx.ok(
          makeResult(
            ok,
            ok ? 'Webhook 连通成功' : `Webhook 接口返回异常（HTTP ${status || '未知'}）`,
            status || undefined,
          ),
        )
        return
      }

      const baseEndpoint = type === 'vision' ? endpoints.vision : type === 'embed' ? endpoints.embed : endpoints.chat
      const endpoint =
        overrideKey && type !== 'chat'
          ? { ...baseEndpoint, apiKey: overrideKey }
          : baseEndpoint
      if (!endpoint.apiKey) {
        ctx.ok(makeResult(false, '未配置 API Key'))
        return
      }
      const base = normalizeBaseUrlText(endpoint.baseUrl)
      if (!base) {
        ctx.ok(makeResult(false, '未配置接口地址'))
        return
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.apiKey}`,
      }
      let url: string
      let payload: Record<string, unknown>
      if (type === 'embed') {
        url = `${base}/embeddings`
        payload = { model: endpoint.model, input: 'ping' }
      } else {
        url = `${base}/chat/completions`
        payload = {
          model: endpoint.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 8,
          stream: false,
        }
      }
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      })
      const status = Number((resp as any)?.status ?? 0)
      const ok = Boolean((resp as any)?.ok) || (status >= 200 && status < 400)
      const label = type === 'chat' ? '对话模型' : type === 'vision' ? '视觉模型' : '向量模型'
      ctx.ok(
        makeResult(
          ok,
          ok ? `${label}连通成功` : `${label}接口返回异常（HTTP ${status || '未知'}）`,
          status || undefined,
        ),
      )
    } catch (err: any) {
      const safe = scrubSecrets(String(err?.message ?? '网络异常'), secrets)
      ctx.ok(makeResult(false, `连通测试失败：${safe || '网络异常或服务不可达'}`))
    }
  })

  router.add('POST', '/api/settings/test-ai', async (ctx) => {
    requireAdmin(ctx)
    const rawBody = await ctx.readJson()
    const body: any = rawBody && typeof rawBody === 'object' ? rawBody : {}
    let targets: Array<'chat' | 'vision' | 'embed'>
    if (body.targets !== undefined) {
      if (!Array.isArray(body.targets)) throw ctx.fail(400, '测试目标格式不正确')
      const list = body.targets.map((t: unknown) => asText(t)).filter(Boolean)
      for (const t of list) {
        if (!AI_TEST_TARGETS.includes(t as any)) {
          throw ctx.fail(400, '测试目标仅支持 chat、vision、embed')
        }
      }
      const uniq = Array.from(new Set(list)) as Array<'chat' | 'vision' | 'embed'>
      targets = uniq.length > 0 ? uniq : [...AI_TEST_TARGETS]
    } else {
      targets = [...AI_TEST_TARGETS]
    }

    const row = loadSettings(ctx)
    let endpoints: ResolvedEndpoints
    try {
      endpoints = resolveProbeEndpoints(ctx, row, body)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '配置参数不正确'))
    }
    const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
    const secrets = collectProbeSecrets(endpoints, row, body)
    const data: Record<string, unknown> = {}
    for (const target of targets) {
      const endpoint =
        target === 'chat' ? endpoints.chat : target === 'vision' ? endpoints.vision : endpoints.embed
      data[target] = await probeAiEndpoint(target, endpoint, fetchImpl, secrets)
    }
    ctx.ok(data)
  })

  router.add('POST', '/api/kb/reindex', async (ctx) => {
    const admin = requireAdmin(ctx)
    await ctx.readJson()
    const now = ctx.nowMs()
    try {
      const result = await reindexKnowledgeBase(ctx.db, {
        fetchImpl: ctx.fetchImpl,
        secretKey: secretKeyOf(ctx),
        dataDir: ctx.dataDir,
        nowMs: ctx.nowMs,
      })
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'reindex_kb',
          target_type: 'kb_chunks',
          target_id: '',
          summary: `重建知识库向量索引：${result.updatedChunks}/${result.totalChunks} 条切片，维度 ${result.dimension}`,
          snapshot: {
            model: result.model,
            updatedChunks: result.updatedChunks,
            dimension: result.dimension,
          },
        },
        now,
      )
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '重建向量索引失败'))
    }
  })

  router.add('GET', '/api/system/feedback', async (ctx) => {
    requireAdmin(ctx)
    const ratingParam = (ctx.query.get('rating') ?? '').trim()
    const all = ctx.query.get('all') === '1' || ctx.query.get('all') === 'true'
    const conditions: string[] = []
    const params: unknown[] = []
    if (!all && ratingParam !== 'all') {
      if (ratingParam === 'up' || ratingParam === 'down') {
        conditions.push('rating = ?')
        params.push(ratingParam)
      } else {
        conditions.push(`rating = 'down'`)
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = ctx.db
      .prepare(`SELECT * FROM qa_feedback ${where} ORDER BY created_at DESC, id DESC LIMIT 500`)
      .all(...params) as QaFeedbackRow[]
    ctx.ok(rows)
  })

  router.add('POST', '/api/system/feedback/:id/resolve', async (ctx) => {
    const admin = requireAdmin(ctx)
    const raw = ctx.params.id ?? ''
    if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的反馈编号')
    const id = Number(raw)
    const row = ctx.db.prepare(`SELECT * FROM qa_feedback WHERE id = ?`).get(id) as
      | QaFeedbackRow
      | undefined
    if (!row) throw ctx.fail(404, `反馈 #${id} 不存在`)
    const now = ctx.nowMs()
    ctx.db.prepare(`UPDATE qa_feedback SET resolved = 1 WHERE id = ?`).run(id)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'resolve_feedback',
        target_type: 'qa_feedback',
        target_id: id,
        summary: `标记反馈 #${id} 已处理`,
      },
      now,
    )
    ctx.ok(ctx.db.prepare(`SELECT * FROM qa_feedback WHERE id = ?`).get(id))
  })

  router.add('GET', '/api/system/audit', async (ctx) => {
    requireAdmin(ctx)
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200
    const rows = ctx.db
      .prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(limit) as AuditLogRow[]
    const out = rows.map((row) => {
      let snapshot: unknown = {}
      try {
        snapshot = JSON.parse(row.snapshot_json || '{}')
      } catch {
        snapshot = {}
      }
      return { ...row, snapshot }
    })
    ctx.ok(out)
  })

  // 管理员查看自动热备列表（复用 ops/backup 的 listBackups，仅元信息）
  router.add('GET', '/api/system/backups', async (ctx) => {
    requireAdmin(ctx)
    const backups = listBackups(ctx.dataDir).map((b) => ({
      ...b,
      mtime: Math.round(b.mtimeMs),
    }))
    ctx.ok({ backups })
  })

  router.add('GET', '/api/system/backup', async (ctx) => {
    const admin = requireAdmin(ctx)
    const now = ctx.nowMs()
    const tmpRoot = join(tmpdir(), 'teamvault')
    await mkdir(tmpRoot, { recursive: true })
    const tmpPath = join(tmpRoot, `teamvault-backup-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`)
    try {
      await (ctx.db as any).backup(tmpPath)
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'backup',
          target_type: 'database',
          target_id: 1,
          summary: '管理员下载 SQLite 热备文件（不含独立密钥文件）',
        },
        now,
      )
      const info = await stat(tmpPath)
      const filename = `teamvault-${localDateCompact(now)}.sqlite`
      ctx.res.statusCode = 200
      ctx.res.setHeader('Content-Type', 'application/octet-stream')
      ctx.res.setHeader('Content-Length', String(info.size))
      ctx.res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      ctx.res.setHeader('Cache-Control', 'no-store')
      try {
        await pipeline(createReadStream(tmpPath), ctx.res)
      } catch {
        if (!ctx.res.writableEnded) ctx.res.end()
      }
    } catch (err: any) {
      if (!ctx.res.headersSent) throw ctx.fail(500, `备份失败：${String(err?.message ?? err)}`)
      else if (!ctx.res.writableEnded) ctx.res.end()
    } finally {
      try {
        unlinkSync(tmpPath)
      } catch {
        /* ignore */
      }
    }
  })
}
