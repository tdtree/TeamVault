// 会话级 Pending Draft 短期草稿状态机（SQLite 持久化 + 默认 10 分钟 TTL）
import type { Db } from '../ledger/db.js'
import type { DraftValidationStatus } from './draft-validator.js'

export const DEFAULT_PENDING_DRAFT_TTL_MS = 10 * 60 * 1000 // 10 分钟

export interface PendingDraftState {
  session_id: number
  draft_id: string
  db_draft_id: number | null
  draft_type: string
  status: DraftValidationStatus
  summary: string
  fields: Record<string, any>
  missing_fields: string[]
  assumptions: string[]
  raw_inputs: string[]
  department: string
  created_at: number
  updated_at: number
  expires_at: number
}

export interface UpsertPendingDraftInput {
  session_id: number
  draft_id: string
  db_draft_id?: number | null
  draft_type: string
  status: DraftValidationStatus
  summary: string
  fields: Record<string, any>
  missing_fields: string[]
  assumptions: string[]
  raw_inputs: string[]
  department?: string
  ttlMs?: number
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToState(row: any): PendingDraftState {
  return {
    session_id: Number(row.session_id),
    draft_id: String(row.draft_id),
    db_draft_id: row.db_draft_id === null || row.db_draft_id === undefined ? null : Number(row.db_draft_id),
    draft_type: String(row.draft_type),
    status: row.status === 'draft_ready' ? 'draft_ready' : 'draft_needs_info',
    summary: String(row.summary ?? ''),
    fields: safeJsonParse<Record<string, any>>(row.fields_json, {}),
    missing_fields: safeJsonParse<string[]>(row.missing_fields_json, []),
    assumptions: safeJsonParse<string[]>(row.assumptions_json, []),
    raw_inputs: safeJsonParse<string[]>(row.raw_inputs_json, []),
    department: String(row.department ?? ''),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    expires_at: Number(row.expires_at),
  }
}

export function getPendingDraft(
  db: Db,
  sessionId: number,
  nowMs: number = Date.now(),
): PendingDraftState | null {
  if (!Number.isInteger(sessionId) || sessionId <= 0) return null
  let row: any
  try {
    row = db.prepare(`SELECT * FROM chat_pending_drafts WHERE session_id = ?`).get(sessionId)
  } catch {
    return null
  }
  if (!row) return null
  if (Number(row.expires_at) <= nowMs) {
    try {
      db.prepare(`DELETE FROM chat_pending_drafts WHERE session_id = ?`).run(sessionId)
    } catch {
      /* ignore */
    }
    return null
  }
  return rowToState(row)
}

export function upsertPendingDraft(
  db: Db,
  input: UpsertPendingDraftInput,
  nowMs: number = Date.now(),
): PendingDraftState {
  const ttlMs =
    typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? Math.floor(input.ttlMs)
      : DEFAULT_PENDING_DRAFT_TTL_MS
  const existing = getPendingDraft(db, input.session_id, nowMs)
  const createdAt = existing && existing.draft_id === input.draft_id ? existing.created_at : nowMs
  const expiresAt = nowMs + ttlMs
  const dbDraftId = input.db_draft_id ?? existing?.db_draft_id ?? null
  const department = String(input.department ?? existing?.department ?? '').trim()

  db.prepare(
    `INSERT INTO chat_pending_drafts (
       session_id, draft_id, db_draft_id, draft_type, status, summary,
       fields_json, missing_fields_json, assumptions_json, raw_inputs_json,
       department, created_at, updated_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       draft_id = excluded.draft_id,
       db_draft_id = excluded.db_draft_id,
       draft_type = excluded.draft_type,
       status = excluded.status,
       summary = excluded.summary,
       fields_json = excluded.fields_json,
       missing_fields_json = excluded.missing_fields_json,
       assumptions_json = excluded.assumptions_json,
       raw_inputs_json = excluded.raw_inputs_json,
       department = excluded.department,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
  ).run(
    input.session_id,
    String(input.draft_id),
    dbDraftId,
    String(input.draft_type),
    input.status,
    String(input.summary ?? ''),
    JSON.stringify(input.fields ?? {}),
    JSON.stringify(Array.isArray(input.missing_fields) ? input.missing_fields : []),
    JSON.stringify(Array.isArray(input.assumptions) ? input.assumptions : []),
    JSON.stringify(Array.isArray(input.raw_inputs) ? input.raw_inputs : []),
    department,
    createdAt,
    nowMs,
    expiresAt,
  )

  return {
    session_id: input.session_id,
    draft_id: String(input.draft_id),
    db_draft_id: dbDraftId,
    draft_type: String(input.draft_type),
    status: input.status,
    summary: String(input.summary ?? ''),
    fields: input.fields ?? {},
    missing_fields: Array.isArray(input.missing_fields) ? input.missing_fields : [],
    assumptions: Array.isArray(input.assumptions) ? input.assumptions : [],
    raw_inputs: Array.isArray(input.raw_inputs) ? input.raw_inputs : [],
    department,
    created_at: createdAt,
    updated_at: nowMs,
    expires_at: expiresAt,
  }
}

export function clearPendingDraft(db: Db, sessionId: number): void {
  if (!Number.isInteger(sessionId) || sessionId <= 0) return
  try {
    db.prepare(`DELETE FROM chat_pending_drafts WHERE session_id = ?`).run(sessionId)
  } catch {
    /* ignore */
  }
}

/**
 * 合并多轮草稿字段：仅用新值覆盖非空/非 null 的项，保留已采集的历史字段。
 */
export function mergeDraftFields(
  prev: Record<string, any>,
  patch: Record<string, any>,
): Record<string, any> {
  const out: Record<string, any> = { ...(prev ?? {}) }
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    if (k === 'extra_fields' && typeof v === 'object' && !Array.isArray(v)) {
      const prevExtra =
        out.extra_fields && typeof out.extra_fields === 'object' && !Array.isArray(out.extra_fields)
          ? out.extra_fields
          : {}
      out.extra_fields = { ...prevExtra, ...v }
      continue
    }
    if (k === 'line_items' && Array.isArray(v)) {
      if (v.length > 0) out.line_items = v
      continue
    }
    out[k] = typeof v === 'string' ? v.trim() : v
  }
  return out
}

export type DraftControlAction = 'confirm' | 'cancel' | null

const CONFIRM_RE =
  /^(?:好的|好|行|ok|嗯|可以了)?[，,\s]*(?:确认|确认入库|确认保存|确认提交|保存入库|提交入库|就这么录|入库|保存)(?:吧|啦|了)?[！!。.]*$/i
const CANCEL_RE =
  /^(?:(?:算了|取消|不录了|不要了|丢弃|放弃|清空草稿|作废草稿|取消草稿|丢弃草稿)[，,\s]*)+(?:吧|啦|了)?[！!。.]*$/i

export function detectDraftControlAction(message: string): DraftControlAction {
  const t = String(message ?? '').trim()
  if (!t || t.length > 24) return null
  if (CANCEL_RE.test(t)) return 'cancel'
  if (CONFIRM_RE.test(t)) return 'confirm'
  return null
}

// 明确是查询台账/知识库或安排工作的语句，不要误吞为草稿补充
const CLEAR_QUERY_OR_TASK_RE =
  /(^|[，,。?\s])(查一下|查询|检索|搜索|列出|统计|汇总|看看|有哪些|多少|知识库|制度|合同台账|银行流水|分公司|管理费|注册人员|员工花名册|到期提醒|帮我安排|安排一下|帮我写|写一封|起草|润色|翻译|总结要点|制定计划|拆解任务|排期|周报)/

const DRAFT_EDIT_HINT_RE =
  /(改成|改为|更新为|修正|补充|加上|备注|含税|不含税|税率|发票号|编号|合同号|客户是|客户为|买方|付款方|项目是|金额是|总额是|总价|报价|日期是|日期改|今天|明天|昨天|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d+(?:\.\d+)?\s*(?:元|块|万))/

/**
 * 判断用户在存在活跃 pending_draft 时发送的消息是否为对当前草稿的补充或修改。
 */
export function looksLikeDraftSupplement(message: string, pending: PendingDraftState): boolean {
  const t = String(message ?? '').trim()
  if (!t) return false
  if (detectDraftControlAction(t) !== null) return false
  if (/[？?]$/.test(t) && !DRAFT_EDIT_HINT_RE.test(t)) return false
  if (CLEAR_QUERY_OR_TASK_RE.test(t)) return false

  // 显式修改/补充表达
  if (DRAFT_EDIT_HINT_RE.test(t)) return true

  // 还有缺失字段时，短回复（如 "杭州云帆"、"官网改版"、"3500"）直接视为补字段
  if (pending.status === 'draft_needs_info' && pending.missing_fields.length > 0 && t.length <= 40) {
    return true
  }
  return false
}
