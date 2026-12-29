// 结构化 JSON 大模型精准调用封装：按 nodeKey 路由、json_object 强制、单次自愈修复与 ai_call_logs 可观测账本
import type { Db } from '../ledger/db.js'
import {
  createLlmClient,
  loadLlmConfig,
  parseJsonLoose,
  type LlmCallMeta,
  type LlmClient,
} from './llm-client.js'
import type { NodeBindingKey, ThinkingLevel } from './model-config.js'

export interface CallLlmJsonOptions<T> {
  db: Db
  llm?: LlmClient | null
  secretKey?: Buffer | null
  fetchImpl?: typeof fetch
  nodeKey: NodeBindingKey
  thinkingLevel?: ThinkingLevel
  purpose: string
  messages: Array<{ role: string; content: string }>
  maxTokens?: number
  temperature?: number
  runId?: number | null
  boardId?: number | null
  docId?: number | null
  /** 业务结构校验器；返回 ok:false 时触发最多 1 次精准 JSON 修复调用 */
  validate: (parsed: unknown) => { ok: true; value: T } | { ok: false; error: string }
}

export interface CallLlmJsonResult<T> {
  ok: true
  value: T
  model: string
  repairUsed: boolean
  promptTokens: number
  completionTokens: number
  latencyMs: number
}

export function resolveConfiguredLlm(
  db: Db,
  opts?: { llm?: LlmClient | null; secretKey?: Buffer | null; fetchImpl?: typeof fetch },
): { llm: LlmClient; ready: boolean } {
  if (opts?.llm && typeof opts.llm.chat === 'function') {
    const ready = typeof opts.llm.isConfigured === 'function' ? opts.llm.isConfigured() : true
    return { llm: opts.llm, ready }
  }
  const cfg = loadLlmConfig(db, opts?.secretKey ?? null)
  const client = createLlmClient(cfg, {
    db,
    secretKey: opts?.secretKey ?? null,
    fetchImpl: opts?.fetchImpl,
  })
  return { llm: client, ready: client.isConfigured() }
}

export function recordAiCallLog(
  db: Db,
  entry: {
    runId?: number | null
    nodeKey: string
    purpose: string
    model?: string
    promptChars?: number
    completionChars?: number
    promptTokens?: number
    completionTokens?: number
    latencyMs?: number
    repairUsed?: boolean
    cacheHit?: boolean
    status: 'ok' | 'error' | 'fallback'
    errorMsg?: string
    boardId?: number | null
    docId?: number | null
  },
  now: number = Date.now(),
): void {
  try {
    db.prepare(
      `INSERT INTO ai_call_logs (
         run_id, node_key, purpose, model, prompt_chars, completion_chars,
         prompt_tokens, completion_tokens, latency_ms, repair_used, cache_hit,
         status, error_msg, board_id, doc_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.runId ?? null,
      String(entry.nodeKey || '').slice(0, 40),
      String(entry.purpose || '').slice(0, 60),
      String(entry.model || '').slice(0, 120),
      Math.max(0, Math.floor(Number(entry.promptChars) || 0)),
      Math.max(0, Math.floor(Number(entry.completionChars) || 0)),
      Math.max(0, Math.floor(Number(entry.promptTokens) || 0)),
      Math.max(0, Math.floor(Number(entry.completionTokens) || 0)),
      Math.max(0, Math.floor(Number(entry.latencyMs) || 0)),
      entry.repairUsed ? 1 : 0,
      entry.cacheHit ? 1 : 0,
      entry.status,
      String(entry.errorMsg || '').slice(0, 300),
      entry.boardId ?? null,
      entry.docId ?? null,
      now,
    )
  } catch {
    /* 可观测日志失败绝不阻断业务 */
  }
}

function charsOfMessages(messages: Array<{ role: string; content: string }>): number {
  return messages.reduce((sum, m) => sum + String(m?.content ?? '').length, 0)
}

function estimateTokens(chars: number): number {
  // 中英混合粗略估算（仅当上游未返回 usage 时兜底展示）
  return Math.max(0, Math.ceil(chars / 2.2))
}

export async function callLlmJson<T>(opts: CallLlmJsonOptions<T>): Promise<CallLlmJsonResult<T>> {
  const { llm, ready } = resolveConfiguredLlm(opts.db, {
    llm: opts.llm,
    secretKey: opts.secretKey,
    fetchImpl: opts.fetchImpl,
  })
  if (!ready) {
    throw new Error('尚未配置在线对话大模型，请先在「团队与设置 → 智能服务」配置 API 地址与密钥')
  }

  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalLatencyMs = 0
  let usedModel = ''
  let fallbackFlag = false

  const invokeOnce = async (
    messages: Array<{ role: string; content: string }>,
    isRepair: boolean,
  ): Promise<string> => {
    const started = Date.now()
    const promptChars = charsOfMessages(messages)
    let meta: LlmCallMeta | null = null
    try {
      const raw = await llm.chat(messages, {
        nodeKey: opts.nodeKey,
        thinkingLevel: opts.thinkingLevel,
        temperature: opts.temperature ?? 0,
        maxTokens: opts.maxTokens ?? 2400,
        responseFormat: 'json_object',
        onUsage: (m) => {
          meta = m
        },
      })
      const captured = meta as LlmCallMeta | null
      const latencyMs = captured?.latencyMs ?? Math.max(0, Date.now() - started)
      const pTok = captured?.promptTokens ?? estimateTokens(promptChars)
      const cTok = captured?.completionTokens ?? estimateTokens(raw.length)
      const modelName = captured?.model ?? ''
      if (captured?.responseFormatFallback) fallbackFlag = true
      totalPromptTokens += pTok
      totalCompletionTokens += cTok
      totalLatencyMs += latencyMs
      if (modelName) usedModel = modelName
      recordAiCallLog(opts.db, {
        runId: opts.runId,
        nodeKey: opts.nodeKey,
        purpose: isRepair ? `${opts.purpose}:repair` : opts.purpose,
        model: modelName,
        promptChars,
        completionChars: raw.length,
        promptTokens: pTok,
        completionTokens: cTok,
        latencyMs,
        repairUsed: isRepair,
        status: fallbackFlag ? 'fallback' : 'ok',
        boardId: opts.boardId,
        docId: opts.docId,
      })
      return raw
    } catch (err: any) {
      const msg = String(err?.message ?? err)
      recordAiCallLog(opts.db, {
        runId: opts.runId,
        nodeKey: opts.nodeKey,
        purpose: isRepair ? `${opts.purpose}:repair` : opts.purpose,
        model: usedModel,
        promptChars,
        latencyMs: Math.max(0, Date.now() - started),
        repairUsed: isRepair,
        status: 'error',
        errorMsg: msg,
        boardId: opts.boardId,
        docId: opts.docId,
      })
      throw err
    }
  }

  const firstRaw = await invokeOnce(opts.messages, false)
  let firstErr = ''
  try {
    const parsed = parseJsonLoose(firstRaw)
    const checked = opts.validate(parsed)
    if (checked.ok) {
      return {
        ok: true,
        value: checked.value,
        model: usedModel,
        repairUsed: false,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        latencyMs: totalLatencyMs,
      }
    }
    firstErr = checked.error
  } catch (err: any) {
    firstErr = String(err?.message ?? err)
  }

  // 最多 1 次精准自愈修复，避免无限重试烧 token
  const repairMessages: Array<{ role: string; content: string }> = [
    ...opts.messages,
    { role: 'assistant', content: firstRaw.slice(0, 6000) },
    {
      role: 'user',
      content: `你上次输出的 JSON 未通过严格结构校验：${firstErr}。\n请仅修复格式或缺失字段，直接返回一个合法的 JSON 对象，禁止输出 Markdown 围栏或解释文字。`,
    },
  ]
  const repairRaw = await invokeOnce(repairMessages, true)
  const repairedParsed = parseJsonLoose(repairRaw)
  const repairedCheck = opts.validate(repairedParsed)
  if (!repairedCheck.ok) {
    throw new Error(`大模型输出校验失败（已尝试修复 1 次）：${repairedCheck.error}`)
  }
  return {
    ok: true,
    value: repairedCheck.value,
    model: usedModel,
    repairUsed: true,
    promptTokens: totalPromptTokens,
    completionTokens: totalCompletionTokens,
    latencyMs: totalLatencyMs,
  }
}

export function getAiCallTelemetry(db: Db, limit = 40) {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)))
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total_calls,
         SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits,
         SUM(CASE WHEN repair_used = 1 THEN 1 ELSE 0 END) AS repair_calls,
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
         COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
         COALESCE(AVG(CASE WHEN cache_hit = 0 AND status != 'error' THEN latency_ms END), 0) AS avg_latency_ms
       FROM ai_call_logs`,
    )
    .get() as any
  const byNode = db
    .prepare(
      `SELECT
         node_key,
         COUNT(*) AS calls,
         SUM(CASE WHEN cache_hit = 1 THEN 1 ELSE 0 END) AS cache_hits,
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
         SUM(CASE WHEN repair_used = 1 THEN 1 ELSE 0 END) AS repair_calls,
         COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
         COALESCE(AVG(CASE WHEN cache_hit = 0 THEN latency_ms END), 0) AS avg_latency_ms
       FROM ai_call_logs
       GROUP BY node_key
       ORDER BY calls DESC`,
    )
    .all() as any[]
  const recent = db
    .prepare(
      `SELECT id, run_id, node_key, purpose, model, prompt_tokens, completion_tokens,
              latency_ms, repair_used, cache_hit, status, error_msg, board_id, doc_id, created_at
       FROM ai_call_logs
       ORDER BY id DESC LIMIT ?`,
    )
    .all(cap) as any[]
  const totalCalls = Number(totals?.total_calls ?? 0)
  const cacheHits = Number(totals?.cache_hits ?? 0)
  return {
    totals: {
      totalCalls,
      cacheHits,
      cacheHitRate: totalCalls > 0 ? Math.round((cacheHits / totalCalls) * 1000) / 10 : 0,
      repairCalls: Number(totals?.repair_calls ?? 0),
      errorCalls: Number(totals?.error_calls ?? 0),
      promptTokens: Number(totals?.prompt_tokens ?? 0),
      completionTokens: Number(totals?.completion_tokens ?? 0),
      avgLatencyMs: Math.round(Number(totals?.avg_latency_ms ?? 0)),
    },
    byNode: byNode.map((r) => ({
      nodeKey: String(r.node_key || ''),
      calls: Number(r.calls ?? 0),
      cacheHits: Number(r.cache_hits ?? 0),
      errorCalls: Number(r.error_calls ?? 0),
      repairCalls: Number(r.repair_calls ?? 0),
      promptTokens: Number(r.prompt_tokens ?? 0),
      completionTokens: Number(r.completion_tokens ?? 0),
      avgLatencyMs: Math.round(Number(r.avg_latency_ms ?? 0)),
    })),
    recent,
  }
}
