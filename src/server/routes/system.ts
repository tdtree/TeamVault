import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createGzip } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  loadOrCreateSecretKey,
  maskSecret,
} from '../../auth/crypto.js'
import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canAccessDepartment } from '../../departments/service.js'
import type { SessionUserRow } from '../../auth/session.js'
import { reindexKnowledgeBase } from '../../kb/reindex.js'
import { buildModelUrl, buildTeiEmbedUrl, isTeiEmbedUrl } from '../../ai/llm-client.js'
import {
  fetchUpstreamModels,
  isMaskedApiKey,
  loadModelConfigV2,
  publicModelConfigV2,
  sanitizeModelConfigV2ForSave,
  saveModelConfigV2,
  suggestFullEndpointUrl,
  type RuntimeModelConfigV2,
  type RuntimeProviderEntry,
} from '../../ai/model-config.js'
import { fetchWithOptionalProxy, maskUrlSecrets, resolveEffectiveProxy } from '../../ai/proxy-fetch.js'
import { buildRerankCandidates, resolveRerankRequest } from '../../kb/rerank.js'
import { writeAuditLog } from '../../ledger/db.js'
import {
  AI_LEDGER_SHEETS,
  canUserAccessAiLedgerFile,
  exportAiLedgerWorkbooks,
  isAiAutoCommitEnabled,
  listAccessibleAiLedgerFilesForDept,
  listAiLedgerFiles,
  loadAiLedgerDeptAcl,
  normalizeAiLedgerDeptAcl,
  resolveAiLedgerFilePath,
  saveAiLedgerDeptAcl,
} from '../../ledger/ai-ledger-export.js'
import { backupDirOf, listBackups } from '../../ops/backup.js'
import type { AppSettingsRow, AuditLogRow, QaFeedbackRow } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const WEBHOOK_TYPES = ['none', 'wecom', 'feishu', 'dingtalk', 'custom']
const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1'
const DEFAULT_CHAT_MODEL = 'Qwen/Qwen2.5-32B-Instruct'
const DEFAULT_VISION_MODEL = 'Qwen/Qwen2.5-VL-72B-Instruct'
const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3'
const DEFAULT_RERANK_TOP_N = 6
const RERANK_TOP_N_MIN = 1
const RERANK_TOP_N_MAX = 50
const AI_TEST_TARGETS: ProbeTarget[] = ['chat', 'vision', 'embed']
const AI_TEST_ALL_TARGETS: ProbeTarget[] = ['chat', 'vision', 'embed', 'rerank']
const PROBE_TIMEOUTS: Record<ProbeTarget, number> = {
  chat: 60_000,
  vision: 60_000,
  embed: 15_000,
  rerank: 15_000,
}
const PROBE_DETAIL_MAX = 240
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
         max_ledger_ingest_per_scan, ocr_concurrency,
         ar_aging_alert_days, scan_interval_min, webhook_type, webhook_url_enc, remind_hour, updated_at)
       VALUES (1, 'https://api.siliconflow.cn/v1', '', 'Qwen/Qwen2.5-32B-Instruct',
         'Qwen/Qwen2.5-VL-72B-Instruct', 'BAAI/bge-m3',
         'https://api.siliconflow.cn/v1', '', 1, '', '',
         1, '', '',
         0.52, 20, 2000, 0, 3, 60, 3, 'none', '', 9, ?)`,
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

type ProbeTarget = 'chat' | 'vision' | 'embed' | 'rerank'
type ProbeKeySource = 'request' | 'stored' | 'shared_chat' | 'shared_embed' | 'missing'

interface ProbeEndpoint {
  baseUrl: string
  apiKey: string
  model: string
  keySource: ProbeKeySource
  topN?: number
}

interface ResolvedEndpoints {
  chat: ProbeEndpoint
  vision: ProbeEndpoint
  embed: ProbeEndpoint
  rerank: ProbeEndpoint
}

interface RawEndpointSet extends ResolvedEndpoints {
  visionSame: boolean
  embedSame: boolean
  rerankSame: boolean
  rerankEnabled: boolean
}

function flagOrDefaultOn(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && value.trim() === '') return true
  const n = Number(value)
  return Number.isFinite(n) ? n === 1 : true
}

function flagOrDefaultOff(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'string' && value.trim() === '') return false
  const n = Number(value)
  return Number.isFinite(n) ? n === 1 : false
}

function clampRerankTopN(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_RERANK_TOP_N
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_RERANK_TOP_N
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_RERANK_TOP_N
  return Math.min(RERANK_TOP_N_MAX, Math.max(RERANK_TOP_N_MIN, Math.floor(n)))
}

function savedKeySource(plain: string): ProbeKeySource {
  return plain ? 'stored' : 'missing'
}

/**
 * 识别脱敏占位符输入：空串按「未提供」返回 false；
 * 连续 3 个及以上星号 / 全星号 / 等于已保存密钥的脱敏输出 → true（视为不修改）。
 */
export function looksMaskedSecretInput(raw: unknown, savedPlain?: string | null): boolean {
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (!text) return false
  if (/\*{3,}/.test(text)) return true
  if (/^\*+$/.test(text)) return true
  const saved = String(savedPlain ?? '').trim()
  if (saved) {
    const masked = maskSecret(saved)
    if (masked && text === masked) return true
  }
  return false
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
  const rerankModel = asText(row?.rerank_model) || DEFAULT_RERANK_MODEL
  const visionKey = decryptStoredSecret(row?.vision_api_key_enc, key) ?? ''
  const embedKey = decryptStoredSecret(row?.embed_api_key_enc, key) ?? ''
  const rerankKey = decryptStoredSecret(row?.rerank_api_key_enc, key) ?? ''
  const visionSame = flagOrDefaultOn(row?.vision_same_as_chat)
  const embedSame = flagOrDefaultOn(row?.embed_same_as_chat)
  const rerankSame = flagOrDefaultOn(row?.rerank_same_as_embed)
  const rerankEnabled = flagOrDefaultOff(row?.rerank_enabled)
  return {
    chat: { baseUrl: chatBase, apiKey: chatKey, model: chatModel, keySource: savedKeySource(chatKey) },
    vision: {
      baseUrl: normalizeBaseUrlText(row?.vision_base_url),
      apiKey: visionKey,
      model: visionModel,
      keySource: savedKeySource(visionKey),
    },
    embed: {
      baseUrl: normalizeBaseUrlText(row?.embed_base_url),
      apiKey: embedKey,
      model: embedModel,
      keySource: savedKeySource(embedKey),
    },
    rerank: {
      baseUrl: normalizeBaseUrlText(row?.rerank_base_url),
      apiKey: rerankKey,
      model: rerankModel,
      keySource: savedKeySource(rerankKey),
      topN: clampRerankTopN(row?.rerank_top_n),
    },
    visionSame,
    embedSame,
    rerankSame,
    rerankEnabled,
  }
}

function sharedChatKeySource(chat: ProbeEndpoint): ProbeKeySource {
  if (!chat.apiKey) return 'missing'
  if (chat.keySource === 'request') return 'request'
  return 'shared_chat'
}

function sharedEmbedKeySource(embed: ProbeEndpoint): ProbeKeySource {
  if (!embed.apiKey) return 'missing'
  if (embed.keySource === 'request') return 'request'
  return 'shared_embed'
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
  // 请求体密钥覆盖：空串或脱敏占位符一律忽略，回落已保存解密密钥
  const overrideSecret = (
    keys: string[],
    savedPlain: string,
  ): { value: string; fromRequest: boolean } => {
    for (const k of keys) {
      if (!hasOwn(b, k)) continue
      const raw = b[k]
      if (typeof raw !== 'string') continue
      const text = raw.trim()
      if (!text) continue
      if (looksMaskedSecretInput(text, savedPlain)) continue
      return { value: text, fromRequest: true }
    }
    return { value: savedPlain, fromRequest: false }
  }

  const chatBaseOv = normalizeBaseUrlText(
    overrideText(['chat_base_url', 'chatBaseUrl', 'base_url', 'baseUrl']),
  )
  const chatModelOv = overrideText(['chat_model', 'chatModel'])
  const chatKey = overrideSecret(
    ['chat_api_key', 'chatApiKey', 'api_key', 'apiKey'],
    saved.chat.apiKey,
  )
  const chat: ProbeEndpoint = {
    baseUrl: chatBaseOv || saved.chat.baseUrl,
    apiKey: chatKey.value,
    model: chatModelOv || saved.chat.model,
    keySource: chatKey.fromRequest ? 'request' : savedKeySource(chatKey.value),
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
  const visionKey = overrideSecret(['vision_api_key', 'visionApiKey'], saved.vision.apiKey)
  const vision: ProbeEndpoint = visionSame
    ? {
        baseUrl: chat.baseUrl,
        apiKey: chat.apiKey,
        model: visionModel,
        keySource: sharedChatKeySource(chat),
      }
    : {
        baseUrl: visionBaseOv || saved.vision.baseUrl,
        apiKey: visionKey.value,
        model: visionModel,
        keySource: visionKey.fromRequest ? 'request' : savedKeySource(visionKey.value),
      }

  const embedSameHit = ['embed_same_as_chat', 'embedSameAsChat'].find((k) => hasOwn(b, k))
  const embedSame =
    embedSameHit !== undefined
      ? parseBoolFlag(b[embedSameHit], '向量模型是否共用对话配置') === 1
      : saved.embedSame
  const embedModel = overrideText(['embed_model', 'embedModel']) || saved.embed.model
  const embedBaseOv = normalizeBaseUrlText(overrideText(['embed_base_url', 'embedBaseUrl']))
  const embedKey = overrideSecret(['embed_api_key', 'embedApiKey'], saved.embed.apiKey)
  // 取消共用后仅使用 embed_base_url / embed_api_key，严禁回退对话地址或密钥
  const embed: ProbeEndpoint = embedSame
    ? {
        baseUrl: chat.baseUrl,
        apiKey: chat.apiKey,
        model: embedModel,
        keySource: sharedChatKeySource(chat),
      }
    : {
        baseUrl: embedBaseOv || saved.embed.baseUrl,
        apiKey: embedKey.value,
        model: embedModel,
        keySource: embedKey.fromRequest ? 'request' : savedKeySource(embedKey.value),
      }

  const rerankSameHit = ['rerank_same_as_embed', 'rerankSameAsEmbed'].find((k) => hasOwn(b, k))
  const rerankSame =
    rerankSameHit !== undefined
      ? parseBoolFlag(b[rerankSameHit], '精排模型是否共用向量配置') === 1
      : saved.rerankSame
  const rerankModel = overrideText(['rerank_model', 'rerankModel']) || saved.rerank.model
  const rerankBaseOv = normalizeBaseUrlText(
    overrideText(['rerank_base_url', 'rerankBaseUrl']),
  )
  const rerankKey = overrideSecret(['rerank_api_key', 'rerankApiKey'], saved.rerank.apiKey)
  const rerankTopNOv = overrideText(['rerank_top_n', 'rerankTopN'])
  const rerankTopN = rerankTopNOv
    ? clampRerankTopN(rerankTopNOv)
    : saved.rerank.topN ?? DEFAULT_RERANK_TOP_N
  // 精排共用向量端点时复用向量（若向量共用对话则间接复用对话）；独立时绝不回退
  const rerank: ProbeEndpoint = rerankSame
    ? {
        baseUrl: embed.baseUrl,
        apiKey: embed.apiKey,
        model: rerankModel,
        keySource: sharedEmbedKeySource(embed),
        topN: rerankTopN,
      }
    : {
        baseUrl: rerankBaseOv || saved.rerank.baseUrl,
        apiKey: rerankKey.value,
        model: rerankModel,
        keySource: rerankKey.fromRequest ? 'request' : savedKeySource(rerankKey.value),
        topN: rerankTopN,
      }

  return { chat, vision, embed, rerank }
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
  const rerankEnc = r.rerank_api_key_enc
  const visionSet = secretIsSet(visionEnc)
  const embedSet = secretIsSet(embedEnc)
  const rerankSet = secretIsSet(rerankEnc)
  const webhookPlain = decryptStoredSecret(r.webhook_url_enc, key)
  const webhookSet = secretIsSet(r.webhook_url_enc)
  const webhookMasked = webhookSet
    ? webhookPlain
      ? maskSecret(webhookPlain)
      : '****'
    : ''
  const modelConfig = publicModelConfigV2(loadModelConfigV2(ctx.db, key))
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
    // 检索精排模型（可选）
    rerank_enabled: flagOrDefaultOff(r.rerank_enabled),
    rerank_same_as_embed: flagOrDefaultOn(r.rerank_same_as_embed),
    rerank_base_url: normalizeBaseUrlText(r.rerank_base_url),
    rerank_api_key_set: rerankSet,
    rerank_api_key_masked: rerankSet ? maskedSecret(rerankEnc, key) : '',
    rerank_model: asText(r.rerank_model) || DEFAULT_RERANK_MODEL,
    rerank_top_n: clampRerankTopN(r.rerank_top_n),
    // 旧字段兼容
    api_key_set: chatSet,
    api_key_masked: chatMasked,
    similarity_threshold: r.similarity_threshold,
    max_ocr_pages_per_file: r.max_ocr_pages_per_file,
    daily_ocr_page_budget: r.daily_ocr_page_budget,
    ocr_pages_today: r.ocr_pages_today,
    ocr_budget_date: r.ocr_budget_date,
    max_ledger_ingest_per_scan: Number.isFinite(Number(r.max_ledger_ingest_per_scan))
      ? Number(r.max_ledger_ingest_per_scan)
      : 0,
    ocr_concurrency:
      Number.isFinite(Number(r.ocr_concurrency)) && Number(r.ocr_concurrency) >= 1
        ? Number(r.ocr_concurrency)
        : 3,
    ar_aging_alert_days: r.ar_aging_alert_days,
    scan_interval_min: r.scan_interval_min,
    webhook_type: r.webhook_type,
    remind_hour: r.remind_hour,
    updated_at: r.updated_at,
    webhook_url_set: webhookSet,
    webhook_url_masked: webhookMasked,
    ai_auto_commit_ledger: Number((r as any).ai_auto_commit_ledger) === 1 ? 1 : 0,
    allow_self_register:
      r.allow_self_register === undefined || r.allow_self_register === null
        ? 1
        : Number(r.allow_self_register) === 1
          ? 1
          : 0,
    register_require_approval: Number(r.register_require_approval ?? 0) === 1 ? 1 : 0,
    register_invite_code: String(r.register_invite_code ?? ''),
    register_default_dept_id:
      r.register_default_dept_id !== undefined &&
      r.register_default_dept_id !== null &&
      Number(r.register_default_dept_id) > 0
        ? Number(r.register_default_dept_id)
        : null,
    modelConfig,
  }
}

function elapsedMs(started: number): number {
  const diff = performance.now() - started
  if (!Number.isFinite(diff) || diff < 0) return 0
  return Math.round(diff * 1000) / 1000
}

function clampText(text: string, maxLen: number): string {
  const value = String(text ?? '')
  return value.length > maxLen ? value.slice(0, maxLen) : value
}

// 抹除密钥 / Authorization 片段；默认保留链接，legacy 场景可传 hideUrls 一并隐藏
function scrubSecrets(message: string, secrets: string[], hideUrls = false): string {
  let out = String(message ?? '')
  for (const s of secrets) {
    if (s && s.length > 0) out = out.split(s).join('***')
  }
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer ***')
  if (hideUrls) out = out.replace(/https?:\/\/[^\s"']+/gi, '[链接已隐藏]')
  return maskUrlSecrets(out)
}

function safeJsonParse(text: string): any {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 只读一次响应正文：优先 text()，仅当拿不到正文且存在 json() 时回退 json()
async function readProbeBody(resp: any): Promise<{ text: string; payload: any }> {
  let text = ''
  let payload: any = null
  if (typeof resp?.text === 'function') {
    try {
      const raw = await resp.text()
      text = String(raw ?? '')
      payload = safeJsonParse(text)
    } catch {
      /* 某些 mock 只提供 json() 或 text() 抛错 */
    }
  }
  if (!text && typeof resp?.json === 'function') {
    try {
      const obj = await resp.json()
      payload = obj
      try {
        text = JSON.stringify(obj) ?? ''
      } catch {
        text = ''
      }
    } catch {
      /* ignore */
    }
  }
  return { text, payload }
}

// 解析向量维度：兼容 OpenAI data[0].embedding / llama.cpp·TEI 顶层数组 / Base64 浮点数组
function extractEmbedDim(payload: any): number | null {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return null
    const first: any = payload[0]
    if (Array.isArray(first)) return first.length
    if (first && typeof first === 'object') {
      if (Array.isArray(first.embedding)) return first.embedding.length
      if (Array.isArray(first.embedding?.values)) return first.embedding.values.length
      if (Array.isArray(first.values)) return first.values.length
    }
    if (typeof first === 'number') return payload.length
    return null
  }
  if (!payload || typeof payload !== 'object') return null
  const candidates: unknown[] = [
    payload?.data?.[0]?.embedding,
    payload?.data?.[0]?.embedding?.values,
    payload?.data?.[0],
    payload?.embeddings?.[0]?.embedding,
    payload?.embeddings?.[0],
    payload?.embedding?.values,
    payload?.output?.embeddings?.[0]?.embedding,
    payload?.output?.embeddings?.[0],
    payload?.output?.data?.[0]?.embedding,
    payload?.result?.data?.[0]?.embedding,
  ]
  for (const cand of candidates) {
    if (Array.isArray(cand) && cand.length > 0) return cand.length
    if (typeof cand === 'string' && cand.length >= 8 && /^[A-Za-z0-9+/=]+$/.test(cand)) {
      const bytes = Buffer.from(cand, 'base64').byteLength
      if (bytes > 0 && bytes % 4 === 0) return bytes / 4
    }
  }
  return null
}

function collectProbeSecrets(endpoints: ResolvedEndpoints, row: any, body: any): string[] {
  const set = new Set<string>()
  for (const ep of [endpoints.chat, endpoints.vision, endpoints.embed, endpoints.rerank]) {
    if (ep.apiKey) set.add(ep.apiKey)
  }
  if (body && typeof body === 'object') {
    for (const k of [
      'api_key', 'apiKey', 'chat_api_key', 'chatApiKey',
      'vision_api_key', 'visionApiKey', 'embed_api_key', 'embedApiKey',
      'rerank_api_key', 'rerankApiKey',
    ]) {
      const v = body[k]
      if (typeof v === 'string' && v.trim().length > 0) set.add(v.trim())
    }
  }
  for (const k of [
    'api_key_enc', 'chat_api_key_enc', 'vision_api_key_enc', 'embed_api_key_enc',
    'rerank_api_key_enc', 'webhook_url_enc',
  ]) {
    const v = row?.[k]
    if (typeof v === 'string' && v.length > 0) set.add(v)
  }
  return Array.from(set).filter((s) => s.length > 0)
}

function buildProbeRequest(
  target: ProbeTarget,
  endpoint: ProbeEndpoint,
): { url: string; payload: Record<string, unknown> } {
  const url = buildModelUrl(endpoint.baseUrl, target)
  if (target === 'embed') {
    // TEI 原生端点：POST {base}/embed，请求 {inputs} 不含 model
    if (isTeiEmbedUrl(endpoint.baseUrl)) {
      return { url, payload: { inputs: ['测试连通'] } }
    }
    // input 必须为字符串，且不附带 dimensions / encoding_format 等额外字段
    return { url, payload: { model: endpoint.model, input: '测试连通' } }
  }
  if (target === 'rerank') {
    const spec = resolveRerankRequest({
      baseUrl: endpoint.baseUrl,
      model: endpoint.model,
      query: '测试连通',
      documents: ['测试文档一', '测试文档二'],
      topN: endpoint.topN ?? 2,
    })
    return { url: spec.url, payload: spec.payload }
  }
  if (target === 'vision') {
    return {
      url,
      payload: {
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
        max_tokens: 16,
        stream: false,
      },
    }
  }
  return {
    url,
    payload: {
      model: endpoint.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 16,
      stream: false,
    },
  }
}

async function probeAiEndpoint(
  target: ProbeTarget,
  endpoint: ProbeEndpoint,
  fetchImpl: typeof fetch,
  secrets: string[],
): Promise<Record<string, unknown>> {
  const started = performance.now()
  const isEmbed = target === 'embed'
  const base: Record<string, unknown> = {
    ok: false,
    latencyMs: 0,
    targetUrl: '',
    httpStatus: null,
    keySource: endpoint.keySource,
    errorDetail: '',
    model: endpoint.model,
    ms: 0,
    ...(isEmbed ? { dimension: null, dim: null } : {}),
  }
  const finish = (patch: Record<string, unknown>): Record<string, unknown> => {
    const ms = elapsedMs(started)
    return { ...base, ...patch, ms, latencyMs: ms }
  }

  if (!endpoint.baseUrl) {
    const error = '未配置接口地址'
    return finish({ error, errorDetail: clampText(scrubSecrets(error, secrets), PROBE_DETAIL_MAX) })
  }
  const isTeiBase = isEmbed && isTeiEmbedUrl(endpoint.baseUrl)
  type ProbeAttempt = { url: string; payload: Record<string, unknown>; protocol?: string }
  const attempts: ProbeAttempt[] =
    target === 'rerank'
      ? buildRerankCandidates({
          baseUrl: endpoint.baseUrl,
          model: endpoint.model,
          query: '测试连通',
          documents: ['测试文档一', '测试文档二'],
          topN: endpoint.topN ?? 2,
        }).map((c) => ({ url: c.url, payload: c.payload, protocol: c.protocol }))
      : [{ ...buildProbeRequest(target, endpoint) }]
  let targetUrl = attempts[0]?.url ?? buildModelUrl(endpoint.baseUrl, target)
  if (!endpoint.apiKey) {
    const error = '未配置 API Key'
    return finish({
      targetUrl,
      error,
      errorDetail: clampText(scrubSecrets(error, secrets), PROBE_DETAIL_MAX),
    })
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${endpoint.apiKey}`,
  }
  const controller = new AbortController()
  let timedOut = false
  const timeoutMs = PROBE_TIMEOUTS[target] ?? 15_000
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()

  try {
    let currentUrl = attempts[0]?.url ?? buildModelUrl(endpoint.baseUrl, target)
    const send = async (url: string, reqPayload: Record<string, unknown>): Promise<any> => {
      currentUrl = url
      targetUrl = url
      return fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqPayload),
        signal: controller.signal,
      })
    }
    const readResult = async (resp: any): Promise<{
      ok: boolean
      httpStatus: number | null
      body: { text: string; payload: any }
    }> => {
      const statusNum = Number(resp?.status)
      const httpStatus = Number.isFinite(statusNum) && statusNum > 0 ? statusNum : null
      const ok = Boolean(resp?.ok) || (httpStatus !== null && httpStatus >= 200 && httpStatus < 400)
      return { ok, httpStatus, body: await readProbeBody(resp) }
    }
    const retryableStatus = (status: number | null): boolean =>
      status === 400 || status === 404 || status === 405 || status === 415 || status === 422

    let current = await readResult(await send(attempts[0].url, attempts[0].payload))
    // NVIDIA 等非对称向量模型要求 input_type：首个最简请求明确报缺该参数时自动重试一次
    if (
      !current.ok &&
      target === 'embed' &&
      !isTeiBase &&
      /input_type|asymmetric/i.test(current.body.text || '')
    ) {
      const retryPayload = {
        model: endpoint.model,
        input: ['测试连通'],
        input_type: 'passage',
      }
      current = await readResult(await send(currentUrl, retryPayload))
    }
    // TEI / 路由不匹配兜底：标准 /embeddings 遇到 404/405 或明确报缺 inputs 时尝试 /embed + {inputs}
    if (!current.ok && target === 'embed' && !isTeiBase) {
      const status = current.httpStatus
      const text = current.body.text || ''
      const teiUrl = buildTeiEmbedUrl(endpoint.baseUrl)
      if (
        teiUrl !== currentUrl &&
        ((status !== null && (status === 404 || status === 405)) ||
          /inputs/i.test(text))
      ) {
        current = await readResult(await send(teiUrl, { inputs: ['测试连通'] }))
      }
    }
    // 精排协议兜底：标准 /rerank 失败时依次尝试根路径 /rerank 与 TEI 请求体
    if (!current.ok && target === 'rerank' && attempts.length > 1) {
      for (let i = 1; i < attempts.length; i++) {
        if (!retryableStatus(current.httpStatus)) break
        current = await readResult(await send(attempts[i].url, attempts[i].payload))
        if (current.ok) break
      }
    }
    const { ok, httpStatus, body } = current
    const failMessage = httpStatus !== null ? `接口返回异常（HTTP ${httpStatus}）` : '接口返回异常'
    // 成功时不再回显响应正文，仅在失败时提供上游错误片段（截断 240 并脱敏）
    const detailSource = ok ? '' : body.text ? body.text : failMessage
    const patch: Record<string, unknown> = {
      ok,
      targetUrl: currentUrl,
      httpStatus,
      errorDetail: clampText(scrubSecrets(detailSource, secrets), PROBE_DETAIL_MAX),
      ...(httpStatus !== null ? { status: httpStatus } : {}),
    }
    if (!ok) patch.error = clampText(scrubSecrets(failMessage, secrets), 200)
    if (isEmbed) {
      const dim = ok ? extractEmbedDim(body.payload) : null
      patch.dimension = dim
      patch.dim = dim
    }
    return finish(patch)
  } catch (err: any) {
    const rawMsg = timedOut ? `请求超时（${timeoutMs}ms）` : String(err?.message ?? '网络异常')
    const safeMsg = clampText(scrubSecrets(rawMsg, secrets), 200)
    const error = `连通测试失败：${safeMsg || '网络异常或服务不可达'}`
    return finish({
      targetUrl,
      httpStatus: null,
      error,
      errorDetail: clampText(scrubSecrets(rawMsg, secrets), PROBE_DETAIL_MAX),
    })
  } finally {
    clearTimeout(timer)
  }
}

function v2ProvidersOf(cfg: RuntimeModelConfigV2 | null, kind: ProbeTarget): RuntimeProviderEntry[] {
  if (!cfg) return []
  if (kind === 'rerank') return Array.isArray(cfg.rerank?.providers) ? cfg.rerank.providers : []
  const list = (cfg as any)[kind]
  return Array.isArray(list) ? (list as RuntimeProviderEntry[]) : []
}

function findSavedV2Provider(
  cfg: RuntimeModelConfigV2 | null,
  providerId: string,
  kind?: ProbeTarget,
): RuntimeProviderEntry | undefined {
  if (!cfg) return undefined
  const kinds: ProbeTarget[] = kind ? [kind] : ['chat', 'vision', 'embed', 'rerank']
  if (providerId) {
    for (const k of ['chat', 'vision', 'embed', 'rerank'] as ProbeTarget[]) {
      const hit = v2ProvidersOf(cfg, k).find((p) => p && p.id === providerId)
      if (hit) return hit
    }
    return undefined
  }
  for (const k of kinds) {
    const list = v2ProvidersOf(cfg, k)
    const hit = list.find((p) => p && p.enabled !== false && asText(p.endpointUrl))
    if (hit) return hit
  }
  return undefined
}

function v2ProbePathFor(
  kind: ProbeTarget,
  endpointUrl: string,
  model: string,
): { url: string; payload: Record<string, unknown>; gemini?: boolean; tei?: boolean } {
  const url = String(endpointUrl ?? '').trim()
  const lower = url.toLowerCase()
  const isGemini =
    /:embedContent\b|:batchEmbedContents\b/i.test(url) ||
    (/(?:generativelanguage|aiplatform)\.googleapis\.com/i.test(url) && /:embed/i.test(url))
  if (kind === 'embed') {
    if (isGemini) {
      const modelName = model.startsWith('models/') ? model : `models/${model}`
      return {
        url,
        gemini: true,
        payload: { model: modelName, content: { parts: [{ text: '测试连通' }] } },
      }
    }
    if (isTeiEmbedUrl(url)) return { url, tei: true, payload: { inputs: ['测试连通'] } }
    return { url, payload: { model, input: ['测试连通'] } }
  }
  if (kind === 'rerank') {
    const dashscope =
      lower.includes('/services/rerank/') ||
      /(^https?:\/\/)([^/]*\.)?dashscope\.aliyuncs\.com/i.test(url) ||
      (/(^https?:\/\/)([^/]*\.)?maas\.aliyuncs\.com/i.test(url) &&
        !/compatible-(mode|api)/i.test(url))
    if (dashscope) {
      return {
        url,
        payload: {
          model,
          input: { query: '测试连通', documents: ['测试文档一', '测试文档二'] },
          parameters: { return_documents: false },
        },
      }
    }
    const nvidia =
      lower.includes('/retrieval/') ||
      (/(?:ai|integrate)\.api\.nvidia\.com/i.test(url) &&
        (/rerank/i.test(model) || /\/reranking$/i.test(url) || lower.includes('/retrieval/')))
    if (nvidia) {
      return {
        url,
        payload: {
          model,
          query: { text: '测试连通' },
          passages: [{ text: '测试文档一' }, { text: '测试文档二' }],
        },
      }
    }
    if (/\/rerank(?:s|ing)?$/i.test(lower) && !/\/v1\//i.test(lower)) {
      // 根路径 /rerank 常见为 TEI 原生（也兼容标准响应解析）
      return { url, tei: true, payload: { query: '测试连通', texts: ['测试文档一', '测试文档二'], truncate: true } }
    }
    return { url, payload: { model, query: '测试连通', documents: ['测试文档一', '测试文档二'], top_n: 2 } }
  }
  if (kind === 'vision') {
    return {
      url,
      payload: {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'ping' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } },
            ],
          },
        ],
        max_tokens: 16,
        stream: false,
      },
    }
  }
  return {
    url,
    payload: {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 16,
      stream: false,
    },
  }
}

async function probeV2SingleProvider(
  kind: ProbeTarget,
  provider: {
    name: string
    endpointUrl: string
    model: string
    apiKey: string
    keySource: ProbeKeySource
    keyDecryptFailed?: boolean
    dimensions?: number
    asymmetric?: boolean
    supportsThinking?: boolean
    defaultThinkingLevel?: string
    maxOutputTokens?: number
    timeoutMs?: number
    proxyUrl?: string
    fallbackModels?: string[]
    geminiBypass?: { enabled?: boolean; proxyUrl?: string }
  },
  fetchImpl: typeof fetch,
  secrets: string[],
): Promise<Record<string, unknown>> {
  const started = performance.now()
  const base: Record<string, unknown> = {
    ok: false,
    name: provider.name,
    endpointUrl: provider.endpointUrl,
    httpStatus: null,
    latencyMs: 0,
    keySource: provider.keySource,
    model: provider.model,
    ms: 0,
    ...(kind === 'embed' ? { dim: null, dimension: null } : {}),
  }
  const finish = (patch: Record<string, unknown>): Record<string, unknown> => {
    const ms = elapsedMs(started)
    return { ...base, ...patch, ms, latencyMs: ms }
  }
  if (!provider.endpointUrl) {
    return finish({ errorDetail: clampText(scrubSecrets('未配置接口地址', secrets), PROBE_DETAIL_MAX) })
  }
  if (!provider.model) {
    return finish({ errorDetail: clampText(scrubSecrets('未配置模型名称', secrets), PROBE_DETAIL_MAX) })
  }
  if (!provider.apiKey && kind !== 'embed') {
    const msg = provider.keyDecryptFailed
      ? '已保存的 API Key 解密失败（请检查 APP_SECRET 或 data/.secret.key，或重新填写密钥）'
      : '未配置 API Key'
    return finish({ errorDetail: clampText(scrubSecrets(msg, secrets), PROBE_DETAIL_MAX) })
  }

  const timeoutMs =
    typeof provider.timeoutMs === 'number' &&
    Number.isFinite(provider.timeoutMs) &&
    provider.timeoutMs > 0
      ? provider.timeoutMs
      : (PROBE_TIMEOUTS[kind] ?? 15_000)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof (timer as any).unref === 'function') (timer as any).unref()

  try {
    const request = v2ProbePathFor(kind, provider.endpointUrl, provider.model)
    const payload: Record<string, unknown> = { ...request.payload }
    if (kind === 'embed' && !request.gemini && !request.tei) {
      if (Number.isFinite(Number(provider.dimensions)) && Number(provider.dimensions) > 0) {
        payload.dimensions = Math.floor(Number(provider.dimensions))
      }
      if (provider.asymmetric) payload.input_type = 'passage'
    }
    if (kind === 'chat' || kind === 'vision') {
      if (
        provider.supportsThinking &&
        provider.defaultThinkingLevel &&
        provider.defaultThinkingLevel !== 'off'
      ) {
        payload.reasoning_effort = provider.defaultThinkingLevel
      }
      if (Number.isFinite(Number(provider.maxOutputTokens)) && Number(provider.maxOutputTokens) > 0) {
        payload.max_tokens = Math.floor(Number(provider.maxOutputTokens))
      }
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (request.gemini) {
      if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey
    } else if (provider.apiKey) {
      headers.Authorization = `Bearer ${provider.apiKey}`
    }
    const send = async (reqPayload: Record<string, unknown>, model = provider.model): Promise<any> => {
      const proxyUrl = resolveEffectiveProxy(request.url, provider.proxyUrl, provider.geminiBypass)
      const bodyPayload = { ...reqPayload, ...(reqPayload.model !== undefined ? { model } : {}) }
      return await fetchWithOptionalProxy(
        request.url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyPayload),
          signal: controller.signal,
        },
        { proxyUrl, fetchImpl, timeoutMs },
      )
    }
    const readResult = async (
      resp: any,
    ): Promise<{ ok: boolean; httpStatus: number | null; body: { text: string; payload: any } }> => {
      const statusNum = Number(resp?.status)
      const httpStatus = Number.isFinite(statusNum) && statusNum > 0 ? statusNum : null
      const ok = Boolean(resp?.ok) || (httpStatus !== null && httpStatus >= 200 && httpStatus < 400)
      return { ok, httpStatus, body: await readProbeBody(resp) }
    }
    let current = await readResult(await send(payload))
    // NVIDIA 非对称向量：缺 input_type 时同 URL 自动重试一次
    if (
      !current.ok &&
      kind === 'embed' &&
      !request.gemini &&
      !request.tei &&
      !provider.asymmetric &&
      /input_type|asymmetric/i.test(current.body.text || '')
    ) {
      current = await readResult(
        await send({ model: provider.model, input: ['测试连通'], input_type: 'passage' }),
      )
    }
    // 同通道 fallbackModels 回退：仅对 400/403/404/408/422/429/5xx 等可重试错误尝试
    if (!current.ok && Array.isArray(provider.fallbackModels) && provider.fallbackModels.length > 0) {
      const ms = Number(current.httpStatus)
      const retryable =
        !Number.isFinite(ms) || [400, 403, 404, 408, 422, 429].includes(ms) || ms >= 500
      if (retryable) {
        for (const fm of provider.fallbackModels.slice(0, 8)) {
          const m = asText(fm)
          if (!m || m === provider.model) continue
          current = await readResult(await send(payload, m))
          if (current.ok) break
          const nextStatus = Number(current.httpStatus)
          if (nextStatus === 401) break
          if (Number.isFinite(nextStatus) && ![400, 403, 404, 408, 422, 429].includes(nextStatus) && nextStatus < 500) {
            break
          }
        }
      }
    }
    const { ok, httpStatus, body } = current
    if (ok) {
      const patch: Record<string, unknown> = { ok: true, httpStatus }
      if (kind === 'embed') {
        const dim = extractEmbedDim(body.payload)
        patch.dim = dim
        patch.dimension = dim
      }
      return finish(patch)
    }
    const failMessage = httpStatus !== null ? `HTTP ${httpStatus}` : '接口返回异常'
    const detail = clampText(
      scrubSecrets(body.text || failMessage, secrets),
      PROBE_DETAIL_MAX,
    )
    const suggestedEndpointUrl =
      httpStatus === 404 ? suggestFullEndpointUrl(kind, provider.endpointUrl) : null
    const patch: Record<string, unknown> = { ok: false, httpStatus, errorDetail: detail }
    if (suggestedEndpointUrl) {
      patch.suggestedEndpointUrl = suggestedEndpointUrl
      patch.hint = `当前地址疑似为基础地址（缺少完整接口路径），建议改为 ${suggestedEndpointUrl} 后重新保存并测试（系统不会自动补全路径）。`
    }
    return finish(patch)
  } catch (err: any) {
    const rawMsg = timedOut ? `请求超时（${timeoutMs}ms）` : String(err?.message ?? '网络异常')
    return finish({
      ok: false,
      httpStatus: null,
      errorDetail: clampText(scrubSecrets(rawMsg, secrets), PROBE_DETAIL_MAX),
    })
  } finally {
    clearTimeout(timer)
  }
}

function parseNumberField(value: unknown, label: string): number {
  const n = typeof value === 'number' ? value : Number(asText(value))
  if (!Number.isFinite(n)) throw new Error(`${label}必须为有效数字`)
  return n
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
    if (hasOwn(body, 'modelConfig') || hasOwn(body, 'model_config')) {
      const rawCfg = hasOwn(body, 'modelConfig') ? body.modelConfig : body.model_config
      try {
        const existingV2 = loadModelConfigV2(ctx.db, key)
        const clean = sanitizeModelConfigV2ForSave(rawCfg, existingV2, key)
        const warnings: string[] = []
        const originOf = (u: string): string => {
          try {
            return new URL(u).origin.toLowerCase()
          } catch {
            return ''
          }
        }
        for (const kind of ['chat', 'vision', 'embed', 'rerank'] as ProbeTarget[]) {
          const prevList =
            kind === 'rerank' ? existingV2.rerank?.providers ?? [] : (existingV2 as any)[kind] ?? []
          const nextList =
            kind === 'rerank' ? clean.rerank.providers : (clean as any)[kind] ?? []
          for (const nextItem of nextList) {
            const prevItem = prevList.find((p: any) => p && p.id === nextItem.id)
            if (
              prevItem &&
              String(prevItem.apiKeyEnc ?? '').trim() &&
              !String(nextItem.apiKeyEnc ?? '').trim() &&
              originOf(prevItem.endpointUrl) !== originOf(nextItem.endpointUrl)
            ) {
              warnings.push(
                `通道「${nextItem.name || nextItem.id}」变更了域名/端口，出于安全考虑已清空原保存密钥，请重新填写 API Key。`,
              )
            }
          }
        }
        saveModelConfigV2(ctx.db, clean)
        const now = ctx.nowMs()
        writeAuditLog(
          ctx.db,
          {
            username: admin.username,
            action: 'update_settings',
            target_type: 'app_settings',
            target_id: 1,
            summary: '更新系统设置（模型配置 V2）',
            snapshot: { changed: ['modelConfig'], model_config_v2: true },
          },
          now,
        )
        const updatedV2 = loadSettings(ctx)
        const serialized = serializeSettings(ctx, updatedV2)
        ctx.ok(warnings.length > 0 ? { ...serialized, warnings } : serialized)
      } catch (err: any) {
        throw ctx.fail(400, String(err?.message ?? '更新模型配置失败'))
      }
      return
    }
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
      if (next.rerank_enabled === undefined || next.rerank_enabled === null) {
        next.rerank_enabled = 0
      }
      if (next.rerank_same_as_embed === undefined || next.rerank_same_as_embed === null) {
        next.rerank_same_as_embed = 1
      }
      if (!asText(next.rerank_model)) next.rerank_model = DEFAULT_RERANK_MODEL
      next.rerank_top_n = clampRerankTopN(next.rerank_top_n)
      next.chat_base_url = normalizeBaseUrlText(next.chat_base_url)
      next.base_url = normalizeBaseUrlText(next.base_url)
      next.vision_base_url = normalizeBaseUrlText(next.vision_base_url)
      next.embed_base_url = normalizeBaseUrlText(next.embed_base_url)
      next.rerank_base_url = normalizeBaseUrlText(next.rerank_base_url)

      const changed: string[] = []
      const mark = (name: string): void => {
        if (!changed.includes(name)) changed.push(name)
      }
      let apiKeyChanged = false
      let chatApiKeyChanged = false
      let visionApiKeyChanged = false
      let embedApiKeyChanged = false
      let rerankApiKeyChanged = false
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
      if (hasOwn(body, 'rerank_base_url') || hasOwn(body, 'rerankBaseUrl')) {
        next.rerank_base_url = normalizeBaseUrlText(body.rerank_base_url ?? body.rerankBaseUrl)
        mark('rerank_base_url')
      }

      // 模型名称
      const modelFields: Array<[string, string[], string]> = [
        ['chat_model', ['chat_model', 'chatModel'], '对话模型'],
        ['vision_model', ['vision_model', 'visionModel'], '视觉模型'],
        ['embed_model', ['embed_model', 'embedModel'], '向量模型'],
        ['rerank_model', ['rerank_model', 'rerankModel'], '检索精排模型'],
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
      const rerankEnabledHit = ['rerank_enabled', 'rerankEnabled'].find((k) => hasOwn(body, k))
      if (rerankEnabledHit !== undefined) {
        next.rerank_enabled = parseBoolFlag(body[rerankEnabledHit], '是否启用检索精排模型')
        mark('rerank_enabled')
      }
      const rerankSameHit = ['rerank_same_as_embed', 'rerankSameAsEmbed'].find((k) =>
        hasOwn(body, k),
      )
      if (rerankSameHit !== undefined) {
        next.rerank_same_as_embed = parseBoolFlag(
          body[rerankSameHit],
          '精排模型是否共用向量配置',
        )
        mark('rerank_same_as_embed')
      }
      if (hasOwn(body, 'rerank_top_n') || hasOwn(body, 'rerankTopN')) {
        const v = parseNumberField(body.rerank_top_n ?? body.rerankTopN, '精排返回条数')
        if (!Number.isInteger(v)) throw new Error('精排返回条数必须为整数')
        if (v < RERANK_TOP_N_MIN || v > RERANK_TOP_N_MAX) {
          throw new Error(`精排返回条数应在 ${RERANK_TOP_N_MIN} 到 ${RERANK_TOP_N_MAX} 之间`)
        }
        next.rerank_top_n = v
        mark('rerank_top_n')
      }

      // 密钥：仅真实新值才加密写入；空或脱敏占位符保持原值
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
          // 脱敏占位符（sk-****xxxx / ****）视为「不修改」，避免覆盖真实密钥
          const savedPlain = decryptStoredSecret(next[encField], key) ?? ''
          if (looksMaskedSecretInput(plain, savedPlain)) continue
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
      if (
        applySecret(
          'rerank_api_key_enc',
          null,
          ['rerank_api_key', 'rerankApiKey'],
          'rerank_api_key',
        )
      ) {
        rerankApiKeyChanged = true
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
      if (hasOwn(body, 'max_ledger_ingest_per_scan') || hasOwn(body, 'maxLedgerIngestPerScan')) {
        const v = parseNumberField(
          body.max_ledger_ingest_per_scan ?? body.maxLedgerIngestPerScan,
          '单次同步入账上限',
        )
        if (!Number.isInteger(v)) throw new Error('单次同步入账上限必须为整数')
        if (v < 0) throw new Error('单次同步入账上限不能为负数')
        next.max_ledger_ingest_per_scan = v
        mark('max_ledger_ingest_per_scan')
      }
      if (hasOwn(body, 'ocr_concurrency') || hasOwn(body, 'ocrConcurrency')) {
        const v = parseNumberField(body.ocr_concurrency ?? body.ocrConcurrency, '识字并发数')
        if (!Number.isInteger(v)) throw new Error('识字并发数必须为整数')
        if (v < 1 || v > 10) throw new Error('识字并发数应在 1 到 10 之间')
        next.ocr_concurrency = v
        mark('ocr_concurrency')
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
        const savedWebhookPlain = decryptStoredSecret(next.webhook_url_enc, key) ?? ''
        if (!looksMaskedSecretInput(rawWebhook, savedWebhookPlain)) {
          next.webhook_url_enc = encryptSecret(rawWebhook.trim(), key)
          webhookChanged = true
          mark('webhook_url')
        }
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
      if (Number(next.rerank_enabled) === 1 && Number(next.rerank_same_as_embed) !== 1) {
        if (
          !normalizeBaseUrlText(next.rerank_base_url) ||
          !String(next.rerank_api_key_enc ?? '').trim()
        ) {
          throw new Error('已启用独立精排配置，请填写精排模型接口地址与密钥')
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

      // 新列兜底：旧库缺列时用默认值（0=不限制 / 并发 3）
      const maxLedgerIngest = Number.isFinite(Number(next.max_ledger_ingest_per_scan))
        ? Math.max(0, Math.floor(Number(next.max_ledger_ingest_per_scan)))
        : 0
      const ocrConcurrencyRaw = Number(next.ocr_concurrency)
      const ocrConcurrency = Number.isFinite(ocrConcurrencyRaw)
        ? Math.min(10, Math.max(1, Math.floor(ocrConcurrencyRaw)))
        : 3
      next.max_ledger_ingest_per_scan = maxLedgerIngest
      next.ocr_concurrency = ocrConcurrency

      const v1ModelFields = new Set([
        'base_url',
        'chat_base_url',
        'vision_base_url',
        'embed_base_url',
        'rerank_base_url',
        'chat_model',
        'vision_model',
        'embed_model',
        'rerank_model',
        'vision_same_as_chat',
        'embed_same_as_chat',
        'rerank_enabled',
        'rerank_same_as_embed',
        'rerank_top_n',
        'api_key',
        'chat_api_key',
        'vision_api_key',
        'embed_api_key',
        'rerank_api_key',
      ])
      const nextModelConfigV2 = changed.some((c) => v1ModelFields.has(c))
        ? ''
        : String(existing.model_config_v2_json ?? '')

      ctx.db
        .prepare(
          `UPDATE app_settings SET
             base_url = ?, api_key_enc = ?, chat_model = ?, vision_model = ?, embed_model = ?,
             chat_base_url = ?, chat_api_key_enc = ?, vision_same_as_chat = ?,
             vision_base_url = ?, vision_api_key_enc = ?,
             embed_same_as_chat = ?, embed_base_url = ?, embed_api_key_enc = ?,
             rerank_enabled = ?, rerank_same_as_embed = ?, rerank_base_url = ?,
             rerank_api_key_enc = ?, rerank_model = ?, rerank_top_n = ?,
             similarity_threshold = ?, max_ocr_pages_per_file = ?, daily_ocr_page_budget = ?,
             max_ledger_ingest_per_scan = ?, ocr_concurrency = ?,
             ar_aging_alert_days = ?, scan_interval_min = ?, webhook_type = ?,
             webhook_url_enc = ?, remind_hour = ?, model_config_v2_json = ?, updated_at = ?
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
          Number(next.rerank_enabled) === 1 ? 1 : 0,
          Number(next.rerank_same_as_embed) === 1 ? 1 : 0,
          normalizeBaseUrlText(next.rerank_base_url),
          String(next.rerank_api_key_enc ?? ''),
          asText(next.rerank_model) || DEFAULT_RERANK_MODEL,
          clampRerankTopN(next.rerank_top_n),
          next.similarity_threshold,
          next.max_ocr_pages_per_file,
          next.daily_ocr_page_budget,
          maxLedgerIngest,
          ocrConcurrency,
          next.ar_aging_alert_days,
          next.scan_interval_min,
          next.webhook_type,
          next.webhook_url_enc,
          next.remind_hour,
          nextModelConfigV2,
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
            rerank_api_key_changed: rerankApiKeyChanged,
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
    if (!['chat', 'vision', 'embed', 'rerank', 'webhook'].includes(type)) {
      throw ctx.fail(400, '测试类型仅支持 chat、vision、embed、rerank、webhook')
    }
    const row = loadSettings(ctx)
    const key = secretKeyOf(ctx)
    const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
    const endpoints = resolveProbeEndpoints(ctx, row, body)
    const rawOverrideKey =
      typeof (body?.api_key ?? body?.apiKey) === 'string'
        ? String(body?.api_key ?? body?.apiKey).trim()
        : ''
    const overrideKey =
      rawOverrideKey && !looksMaskedSecretInput(rawOverrideKey, endpoints.chat.apiKey)
        ? rawOverrideKey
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

      const baseEndpoint =
        type === 'vision'
          ? endpoints.vision
          : type === 'embed'
            ? endpoints.embed
            : type === 'rerank'
              ? endpoints.rerank
              : endpoints.chat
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
        url = buildModelUrl(base, 'embed')
        payload = { model: endpoint.model, input: 'ping' }
      } else if (type === 'rerank') {
        url = buildModelUrl(base, 'rerank')
        payload = {
          model: endpoint.model,
          query: 'ping',
          documents: ['ping'],
          top_n: endpoint.topN ?? 2,
        }
      } else {
        url = buildModelUrl(base, 'chat')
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
      const label =
        type === 'chat'
          ? '对话模型'
          : type === 'vision'
            ? '视觉模型'
            : type === 'rerank'
              ? '检索精排模型'
              : '向量模型'
      ctx.ok(
        makeResult(
          ok,
          ok ? `${label}连通成功` : `${label}接口返回异常（HTTP ${status || '未知'}）`,
          status || undefined,
        ),
      )
    } catch (err: any) {
      const safe = clampText(
        scrubSecrets(String(err?.message ?? '网络异常'), secrets, true),
        200,
      )
      ctx.ok(makeResult(false, `连通测试失败：${safe || '网络异常或服务不可达'}`))
    }
  })

  router.add('POST', '/api/settings/test-ai', async (ctx) => {
    requireAdmin(ctx)
    const rawBody = await ctx.readJson()
    const body: any = rawBody && typeof rawBody === 'object' ? rawBody : {}
    const row = loadSettings(ctx)
    const singleV2Mode =
      body.targets === undefined &&
      (hasOwn(body, 'provider') ||
        hasOwn(body, 'providerId') ||
        hasOwn(body, 'provider_id') ||
        hasOwn(body, 'kind') ||
        hasOwn(body, 'providerKind'))
    if (singleV2Mode) {
      const key = secretKeyOf(ctx)
      const rawProvider: any =
        body.provider && typeof body.provider === 'object' ? body.provider : {}
      let cfg: RuntimeModelConfigV2 | null = null
      try {
        cfg = loadModelConfigV2(ctx.db, key)
      } catch {
        cfg = null
      }
      const providerId = asText(body.providerId ?? body.provider_id ?? rawProvider.id)
      const rawEndpoint = asText(
        rawProvider.endpointUrl ??
          rawProvider.endpoint_url ??
          body.endpointUrl ??
          body.endpoint_url,
      )
      let kind = asText(body.kind ?? body.providerKind ?? rawProvider.kind)
      if (!kind && providerId) {
        for (const k of ['chat', 'vision', 'embed', 'rerank'] as ProbeTarget[]) {
          if (v2ProvidersOf(cfg, k).some((p) => p && p.id === providerId)) {
            kind = k
            break
          }
        }
      }
      if (!kind) kind = 'chat'
      if (!AI_TEST_ALL_TARGETS.includes(kind as ProbeTarget)) {
        throw ctx.fail(400, '测试目标仅支持 chat、vision、embed、rerank')
      }
      const targetKind = kind as ProbeTarget
      let saved = providerId ? findSavedV2Provider(cfg, providerId, targetKind) : undefined
      if (!saved && rawEndpoint) {
        saved = v2ProvidersOf(cfg, targetKind).find(
          (p) => p && asText(p.endpointUrl) === rawEndpoint,
        )
      }
      if (!saved && !providerId && !rawEndpoint) {
        saved = findSavedV2Provider(cfg, '', targetKind)
      }
      const endpointUrl = rawEndpoint || asText(saved?.endpointUrl)
      const model = asText(rawProvider.model ?? body.model) || asText(saved?.model)
      const rawKeyRaw =
        rawProvider.apiKey ??
        rawProvider.api_key ??
        body.apiKey ??
        body.api_key
      const rawKey = typeof rawKeyRaw === 'string' ? rawKeyRaw.trim() : ''
      let apiKey = ''
      let keySource: ProbeKeySource = 'missing'
      let keyDecryptFailed = false
      if (rawKey && !isMaskedApiKey(rawKey)) {
        apiKey = rawKey
        keySource = 'request'
      } else if (saved?.apiKey) {
        apiKey = String(saved.apiKey).trim()
        keySource = apiKey ? 'stored' : 'missing'
      } else if (saved && String(saved.apiKeyEnc ?? '').trim()) {
        keyDecryptFailed = true
      }
      const pickVal = (names: string[]): unknown => {
        for (const n of names) {
          if (rawProvider[n] !== undefined && rawProvider[n] !== null) return rawProvider[n]
          if (body[n] !== undefined && body[n] !== null) return body[n]
        }
        return undefined
      }
      const numOrSaved = (names: string[], savedVal: unknown): number | undefined => {
        const raw = pickVal(names)
        if (raw !== undefined && raw !== '') {
          const n = Number(raw)
          if (Number.isFinite(n) && n > 0) return Math.floor(n)
        }
        const s = Number(savedVal)
        return Number.isFinite(s) && s > 0 ? Math.floor(s) : undefined
      }
      const boolOrSaved = (names: string[], savedVal: unknown): boolean | undefined => {
        const raw = pickVal(names)
        if (raw !== undefined && raw !== '') return flagOrDefaultOn(raw)
        if (savedVal !== undefined) return Boolean(savedVal)
        return undefined
      }
      const name =
        asText(rawProvider.name) ||
        asText(saved?.name) ||
        providerId ||
        model ||
        targetKind
      const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
      const secrets = [apiKey, rawKey, saved?.apiKey, cfg?.chat?.[0]?.apiKey].filter(
        (s): s is string => typeof s === 'string' && s.length > 0,
      )
      const thinkingRaw = pickVal(['defaultThinkingLevel']) ?? (saved as any)?.defaultThinkingLevel
      const proxyRaw = pickVal(['proxyUrl', 'proxy_url'])
      const proxyUrl =
        typeof proxyRaw === 'string' && proxyRaw.trim()
          ? proxyRaw.trim()
          : (saved as any)?.proxyUrl
      const fallbackRaw = pickVal(['fallbackModels', 'fallback_models'])
      const fallbackModels = Array.isArray(fallbackRaw)
        ? fallbackRaw
        : Array.isArray((saved as any)?.fallbackModels)
          ? ((saved as any).fallbackModels as string[])
          : undefined
      const geminiBypass =
        body.geminiBypass && typeof body.geminiBypass === 'object'
          ? body.geminiBypass
          : (saved as any)?.geminiBypass ?? cfg?.geminiBypass
      const result = await probeV2SingleProvider(
        targetKind,
        {
          name,
          endpointUrl,
          model,
          apiKey,
          keySource,
          ...(keyDecryptFailed ? { keyDecryptFailed: true } : {}),
          dimensions: numOrSaved(['dimensions'], saved?.dimensions),
          asymmetric: boolOrSaved(['asymmetric'], saved?.asymmetric),
          supportsThinking: boolOrSaved(['supportsThinking'], saved?.supportsThinking),
          defaultThinkingLevel:
            typeof thinkingRaw === 'string' && thinkingRaw.trim() ? thinkingRaw.trim() : undefined,
          maxOutputTokens: numOrSaved(['maxOutputTokens'], saved?.maxOutputTokens),
          timeoutMs: numOrSaved(['timeoutMs'], saved?.timeoutMs),
          proxyUrl,
          fallbackModels,
          geminiBypass,
        },
        fetchImpl,
        secrets,
      )
      ctx.ok(result)
      return
    }
    const rerankEnabled = flagOrDefaultOff((row as any).rerank_enabled)
    const defaultTargets: ProbeTarget[] = rerankEnabled
      ? [...AI_TEST_TARGETS, 'rerank']
      : [...AI_TEST_TARGETS]
    let targets: ProbeTarget[]
    if (body.targets !== undefined) {
      if (!Array.isArray(body.targets)) throw ctx.fail(400, '测试目标格式不正确')
      const list = body.targets.map((t: unknown) => asText(t)).filter(Boolean)
      for (const t of list) {
        if (!AI_TEST_ALL_TARGETS.includes(t as ProbeTarget)) {
          throw ctx.fail(400, '测试目标仅支持 chat、vision、embed、rerank')
        }
      }
      const uniq = Array.from(new Set(list)) as ProbeTarget[]
      targets = uniq.length > 0 ? uniq : defaultTargets
    } else {
      targets = defaultTargets
    }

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
      data[target] = await probeAiEndpoint(target, endpoints[target], fetchImpl, secrets)
    }
    ctx.ok(data)
  })

  router.add('POST', '/api/settings/list-models', async (ctx) => {
    requireAdmin(ctx)
    const rawBody = await ctx.readJson()
    const body: any = rawBody && typeof rawBody === 'object' ? rawBody : {}
    const key = secretKeyOf(ctx)
    let cfg: RuntimeModelConfigV2 | null = null
    try {
      cfg = loadModelConfigV2(ctx.db, key)
    } catch {
      cfg = null
    }
    const rawProvider: any =
      body.provider && typeof body.provider === 'object' ? body.provider : {}
    const providerId = asText(body.providerId ?? body.provider_id ?? rawProvider.id)
    const kindRaw = asText(body.kind ?? rawProvider.kind)
    let kind: ProbeTarget | undefined =
      AI_TEST_ALL_TARGETS.includes(kindRaw as ProbeTarget)
        ? (kindRaw as ProbeTarget)
        : undefined
    if (!kind && providerId) {
      for (const k of ['chat', 'vision', 'embed', 'rerank'] as ProbeTarget[]) {
        if (v2ProvidersOf(cfg, k).some((p) => p && p.id === providerId)) {
          kind = k
          break
        }
      }
    }
    const saved = findSavedV2Provider(cfg, providerId, kind)
    const endpointUrl =
      asText(
        body.endpointUrl ??
          body.endpoint_url ??
          rawProvider.endpointUrl ??
          rawProvider.endpoint_url,
      ) || asText(saved?.endpointUrl)
    if (!endpointUrl) throw ctx.fail(400, '请提供接口地址')
    const rawKeyRaw = body.apiKey ?? body.api_key ?? rawProvider.apiKey ?? rawProvider.api_key
    const rawKey = typeof rawKeyRaw === 'string' ? rawKeyRaw.trim() : ''
    let apiKey = ''
    if (rawKey && !isMaskedApiKey(rawKey)) apiKey = rawKey
    else if (saved?.apiKey) apiKey = String(saved.apiKey).trim()
    const timeoutRaw = Number(body.timeoutMs ?? rawProvider.timeoutMs)
    const result = await fetchUpstreamModels({
      endpointUrl,
      apiKey,
      fetchImpl: ctx.fetchImpl,
      timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined,
    })
    ctx.ok(result)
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

  // 管理员查看自动热备列表（复用 ops/backup 的 listBackups，仅元信息；同时覆盖 .sqlite 与 .sqlite.gz）
  router.add('GET', '/api/system/backups', async (ctx) => {
    requireAdmin(ctx)
    const backups = listBackups(ctx.dataDir).map((b) => ({
      ...b,
      compressed: b.name.endsWith('.gz'),
      contentType: b.name.endsWith('.gz') ? 'application/gzip' : 'application/vnd.sqlite3',
      mtime: Math.round(b.mtimeMs),
    }))
    ctx.ok({ backups })
  })

  router.add('GET', '/api/system/backup', async (ctx) => {
    const admin = requireAdmin(ctx)
    const now = ctx.nowMs()
    const requestedName = (ctx.query.get('name') ?? '').trim()
    const wantGz = ctx.query.get('compress') === '1' || ctx.query.get('gz') === '1'
    let filePath = ''
    let tempPath = ''
    let rawTempPath = ''
    try {
      let filename = ''
      if (requestedName) {
        if (!/^teamvault-\d{8}\.sqlite(\.gz)?$/.test(requestedName)) {
          throw ctx.fail(400, '备份文件名不合法')
        }
        const candidate = join(backupDirOf(ctx.dataDir), requestedName)
        if (!existsSync(candidate)) throw ctx.fail(404, '备份文件不存在')
        filePath = candidate
        filename = requestedName
      } else {
        // 按需热备写入 dataDir/backups（真实磁盘），避免大库写满 256MB tmpfs (/tmp/tv-work)
        const tmpRoot = backupDirOf(ctx.dataDir)
        await mkdir(tmpRoot, { recursive: true })
        const suffix = wantGz ? '.sqlite.gz' : '.sqlite'
        tempPath = join(
          tmpRoot,
          `.tmp-teamvault-backup-${process.pid}-${randomBytes(6).toString('hex')}${suffix}`,
        )
        if (wantGz) {
          rawTempPath = `${tempPath}.raw`
          await (ctx.db as any).backup(rawTempPath)
          await pipeline(
            createReadStream(rawTempPath),
            createGzip({ level: 6 }),
            createWriteStream(tempPath),
          )
        } else {
          await (ctx.db as any).backup(tempPath)
        }
        filePath = tempPath
        filename = `teamvault-${localDateCompact(now)}${suffix}`
      }
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'backup',
          target_type: 'database',
          target_id: 1,
          summary: `管理员下载 SQLite 热备文件（${filename}，不含独立密钥文件）`,
        },
        now,
      )
      const info = await stat(filePath)
      const compressed = filename.endsWith('.gz')
      ctx.res.statusCode = 200
      ctx.res.setHeader(
        'Content-Type',
        compressed ? 'application/gzip' : 'application/vnd.sqlite3',
      )
      ctx.res.setHeader('Content-Length', String(info.size))
      ctx.res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      ctx.res.setHeader('Cache-Control', 'no-store')
      try {
        await pipeline(createReadStream(filePath), ctx.res)
      } catch {
        if (!ctx.res.writableEnded) ctx.res.end()
      }
    } catch (err: any) {
      if (typeof err?.statusCode === 'number') throw err
      if (!ctx.res.headersSent) throw ctx.fail(500, `备份失败：${String(err?.message ?? err)}`)
      else if (!ctx.res.writableEnded) ctx.res.end()
    } finally {
      for (const p of [tempPath, rawTempPath]) {
        if (!p) continue
        try {
          unlinkSync(p)
        } catch {
          /* ignore */
        }
      }
    }
  })

  // ==================== 自助注册与审批策略 ====================

  router.add('GET', '/api/settings/register', async (ctx) => {
    requireAdmin(ctx)
    const r: any = loadSettings(ctx)
    ctx.ok({
      allow_self_register:
        r.allow_self_register === undefined || r.allow_self_register === null
          ? 1
          : Number(r.allow_self_register) === 1
            ? 1
            : 0,
      register_require_approval: Number(r.register_require_approval ?? 0) === 1 ? 1 : 0,
      register_invite_code: String(r.register_invite_code ?? ''),
      register_default_dept_id:
        r.register_default_dept_id !== undefined &&
        r.register_default_dept_id !== null &&
        Number(r.register_default_dept_id) > 0
          ? Number(r.register_default_dept_id)
          : null,
    })
  })

  router.add('PUT', '/api/settings/register', async (ctx) => {
    const admin = requireAdmin(ctx)
    const body = await ctx.readJson<Record<string, any>>()
    const existing: any = loadSettings(ctx)
    const allowSelf =
      hasOwn(body, 'allow_self_register') || hasOwn(body, 'allowSelfRegister')
        ? parseBoolFlag(
            body.allow_self_register ?? body.allowSelfRegister,
            '是否开放自助注册',
          )
        : existing.allow_self_register === undefined || existing.allow_self_register === null
          ? 1
          : Number(existing.allow_self_register) === 1
            ? 1
            : 0
    const requireApproval =
      hasOwn(body, 'register_require_approval') || hasOwn(body, 'registerRequireApproval')
        ? parseBoolFlag(
            body.register_require_approval ?? body.registerRequireApproval,
            '是否需要管理员审核',
          )
        : Number(existing.register_require_approval ?? 0) === 1
          ? 1
          : 0
    const inviteCode =
      hasOwn(body, 'register_invite_code') || hasOwn(body, 'registerInviteCode')
        ? asText(body.register_invite_code ?? body.registerInviteCode).slice(0, 64)
        : String(existing.register_invite_code ?? '').trim()
    let defaultDeptId: number | null =
      existing.register_default_dept_id !== undefined &&
      existing.register_default_dept_id !== null &&
      Number(existing.register_default_dept_id) > 0
        ? Number(existing.register_default_dept_id)
        : null
    if (hasOwn(body, 'register_default_dept_id') || hasOwn(body, 'registerDefaultDeptId')) {
      const raw = body.register_default_dept_id ?? body.registerDefaultDeptId
      if (raw === null || raw === '' || raw === 0 || raw === '0' || raw === 'null') {
        defaultDeptId = null
      } else {
        const dn = Number(raw)
        if (!Number.isInteger(dn) || dn <= 0) throw ctx.fail(400, '无效的默认部门编号')
        const dept = ctx.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(dn)
        if (!dept) throw ctx.fail(400, `默认部门 #${dn} 不存在`)
        defaultDeptId = dn
      }
    }
    const now = ctx.nowMs()
    ctx.db
      .prepare(
        `UPDATE app_settings SET
           allow_self_register = ?, register_require_approval = ?,
           register_invite_code = ?, register_default_dept_id = ?, updated_at = ?
         WHERE id = 1`,
      )
      .run(allowSelf, requireApproval, inviteCode, defaultDeptId, now)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'register_policy',
        target_type: 'app_settings',
        target_id: 1,
        summary: `更新自助注册策略（开放=${allowSelf}，审核=${requireApproval}，邀请码=${inviteCode ? '已设置' : '未设置'}）`,
        snapshot: {
          allow_self_register: allowSelf,
          register_require_approval: requireApproval,
          has_invite_code: Boolean(inviteCode),
          register_default_dept_id: defaultDeptId,
        },
      },
      now,
    )
    ctx.ok({
      allow_self_register: allowSelf,
      register_require_approval: requireApproval,
      register_invite_code: inviteCode,
      register_default_dept_id: defaultDeptId,
    })
  })

  // ==================== AI 自动直写正式台账与专用 Excel 导出目录 ====================

  router.add('GET', '/api/ai-ledger', async (ctx) => {
    requireAdmin(ctx)
    ctx.ok({
      enabled: isAiAutoCommitEnabled(ctx.db),
      dir: 'data/ai-ledger',
      files: listAiLedgerFiles(ctx.dataDir),
      sheets: AI_LEDGER_SHEETS,
      deptAcl: loadAiLedgerDeptAcl(ctx.db),
    })
  })

  router.add('GET', '/api/ai-ledger/dept/:deptId', async (ctx) => {
    const user = ctx.requireUser()
    const raw = ctx.params.deptId ?? ''
    if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的部门编号')
    const deptId = Number(raw)
    if (!canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok({
      deptId,
      enabled: isAiAutoCommitEnabled(ctx.db),
      files: listAccessibleAiLedgerFilesForDept(ctx.db, ctx.dataDir, user, deptId),
    })
  })

  router.add('PUT', '/api/ai-ledger/config', async (ctx) => {
    const admin = requireAdmin(ctx)
    const body = await ctx.readJson<{
      enabled?: unknown
      ai_auto_commit_ledger?: unknown
      deptAcl?: unknown
      dept_acl?: unknown
    }>()
    const now = ctx.nowMs()
    let enabled = isAiAutoCommitEnabled(ctx.db) ? 1 : 0
    if (hasOwn(body, 'enabled') || hasOwn(body, 'ai_auto_commit_ledger')) {
      const raw = hasOwn(body, 'enabled') ? body.enabled : body.ai_auto_commit_ledger
      enabled = raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0
      ctx.db
        .prepare(`UPDATE app_settings SET ai_auto_commit_ledger = ?, updated_at = ? WHERE id = 1`)
        .run(enabled, now)
    }
    let deptAcl = loadAiLedgerDeptAcl(ctx.db)
    if (hasOwn(body, 'deptAcl') || hasOwn(body, 'dept_acl')) {
      const rawAcl = hasOwn(body, 'deptAcl') ? body.deptAcl : body.dept_acl
      const normalized = normalizeAiLedgerDeptAcl(rawAcl)
      const validDeptIds = new Set(
        (ctx.db.prepare(`SELECT id FROM departments`).all() as Array<{ id: number }>).map((r) =>
          Number(r.id),
        ),
      )
      const filtered: Record<string, number[]> = {}
      for (const [k, ids] of Object.entries(normalized)) {
        const keep = ids.filter((id) => validDeptIds.has(id))
        if (keep.length > 0) filtered[k] = keep
      }
      deptAcl = saveAiLedgerDeptAcl(ctx.db, filtered, now)
    }
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'ai_ledger_config',
        target_type: 'app_settings',
        target_id: 1,
        summary: `更新 AI 台账配置（自动直写=${enabled === 1 ? '开启' : '关闭'}，已授权表数=${Object.keys(deptAcl).length}）`,
        snapshot: { ai_auto_commit_ledger: enabled, dept_acl: deptAcl },
      },
      now,
    )
    ctx.ok({
      enabled: enabled === 1,
      dir: 'data/ai-ledger',
      files: listAiLedgerFiles(ctx.dataDir),
      sheets: AI_LEDGER_SHEETS,
      deptAcl,
    })
  })

  router.add('POST', '/api/ai-ledger/export', async (ctx) => {
    const admin = requireAdmin(ctx)
    const result = exportAiLedgerWorkbooks(ctx.db, ctx.dataDir)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'ai_ledger_export',
        target_type: 'ai_ledger',
        target_id: 0,
        summary: `手动导出 AI 台账工作簿至 data/ai-ledger/（${result.files.length} 个文件，${result.totalRows} 行记录）`,
        snapshot: { totalRows: result.totalRows, files: result.files.map((f) => f.name) },
      },
      ctx.nowMs(),
    )
    ctx.ok({
      dir: 'data/ai-ledger',
      totalRows: result.totalRows,
      files: listAiLedgerFiles(ctx.dataDir),
      sheets: AI_LEDGER_SHEETS,
      deptAcl: loadAiLedgerDeptAcl(ctx.db),
    })
  })

  router.add('GET', '/api/ai-ledger/download', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const name = asText(ctx.query.get('name'))
    if (!name) throw ctx.fail(400, '缺少文件名参数')
    let filePath = ''
    try {
      filePath = resolveAiLedgerFilePath(ctx.dataDir, name)
    } catch {
      throw ctx.fail(400, '非法的台账文件名')
    }
    if (!canUserAccessAiLedgerFile(ctx.db, user, name)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (!existsSync(filePath)) throw ctx.fail(404, '台账文件不存在，请先点击刷新导出')
    const info = await stat(filePath)
    const asciiName = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_') || 'ai-ledger.xlsx'
    const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) =>
      `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    ctx.res.statusCode = 200
    ctx.res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    ctx.res.setHeader('Content-Length', String(info.size))
    ctx.res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`,
    )
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
    ctx.res.setHeader('Cache-Control', 'no-store')
    await pipeline(createReadStream(filePath), ctx.res)
  })
}
