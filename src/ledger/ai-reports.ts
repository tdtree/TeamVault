// AI 自适应规划动态报表（ai_report_boards / ai_report_rows / briefings / runs）DAO 与 RBAC 聚合
import {
  getAccessibleDepartmentIds,
  getSpaceScope,
  hasFeature,
  isDefaultMemberUser,
  type AuthUser,
} from '../auth/permissions.js'
import { normalizeEntityKey, sha1Short } from '../ai/report-digest.js'
import { getAiCallTelemetry } from '../ai/llm-json.js'
import {
  listAuthorizedReportSkills,
  listReportFeedback,
  type ReportSkillRow,
} from './ai-report-skills.js'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'

export type AiColumnType =
  | 'text'
  | 'long_text'
  | 'money'
  | 'date'
  | 'percent'
  | 'status'
  | 'badge'
  | 'count'
  | 'list'
  | 'link_ref'

export interface AiBoardColumn {
  key: string
  label: string
  type: AiColumnType
  group?: string
  agg?: 'sum' | 'avg' | 'count' | 'max' | 'none'
  primary?: boolean
  filterable?: boolean
  width?: number
}

export interface AiBoardSummary {
  headline?: string
  summary_md?: string
  highlights?: string[]
  key_risks?: Array<{ level: 'high' | 'medium' | 'low'; text: string; row_ids?: number[] }>
  action_items?: Array<{ text: string; owner_hint?: string; row_ids?: number[] }>
  generated_at?: number
  based_on_count?: number
  model_used?: string
}

export interface AiReportBoardRow {
  id: number
  code: string
  name: string
  sector_group: string
  department_id: number | null
  description: string
  doc_hints: string
  columns: AiBoardColumn[]
  entity_key_field: string
  extract_prompt: string
  mounted_skill_codes: string[]
  builtin_link: string
  schema_version: number
  schema_hash: string
  summary: AiBoardSummary
  summary_input_hash: string
  sort_order: number
  origin: 'ai_auto' | 'ai_prompt' | 'manual'
  pinned: boolean
  require_finance: boolean
  status: 'active' | 'archived'
  created_by: string
  created_at: number
  updated_at: number
}

export interface AiTimelineEvent {
  date: string
  doc_id?: number
  source_ref?: string
  title?: string
  summary: string
  delta_note?: string
  evidence_quote?: string
}

export interface AiReportRowItem {
  id: number
  board_id: number
  entity_key: string
  row_data: Record<string, unknown>
  timeline: AiTimelineEvent[]
  source_doc_id: number | null
  source_doc_ids: number[]
  source_refs: string[]
  space_ids: number[]
  department_id: number | null
  evidence: Array<{ field: string; quote: string; doc_id?: number; source_ref?: string }>
  verification_status: 'verified' | 'partial' | 'unverified'
  unverified_fields: string[]
  confidence: number
  source_hash: string
  human_locked_fields: string[]
  status: 'active' | 'needs_review' | 'archived'
  created_at: number
  updated_at: number
}

const VALID_COL_TYPES = new Set<AiColumnType>([
  'text', 'long_text', 'money', 'date', 'percent', 'status', 'badge', 'count', 'list', 'link_ref',
])

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function normalizeColumns(raw: unknown): AiBoardColumn[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: AiBoardColumn[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, any>
    const key = String(o.key ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40)
    const label = String(o.label ?? key).trim().slice(0, 32)
    if (!key || !label || seen.has(key)) continue
    seen.add(key)
    const rawType = String(o.type ?? 'text').trim().toLowerCase() as AiColumnType
    const type: AiColumnType = VALID_COL_TYPES.has(rawType) ? rawType : 'text'
    const rawAgg = String(o.agg ?? 'none').trim().toLowerCase()
    const agg = ['sum', 'avg', 'count', 'max', 'none'].includes(rawAgg)
      ? (rawAgg as AiBoardColumn['agg'])
      : (type === 'money' ? 'sum' : type === 'percent' ? 'avg' : 'none')
    out.push({
      key,
      label,
      type,
      ...(o.group ? { group: String(o.group).trim().slice(0, 20) } : {}),
      agg,
      ...(o.primary ? { primary: true } : {}),
      ...(o.filterable ? { filterable: true } : {}),
    })
    if (out.length >= 14) break
  }
  if (out.length > 0 && !out.some((c) => c.primary)) out[0].primary = true
  return out
}

export function computeSchemaHash(columns: AiBoardColumn[], extractPrompt: string): string {
  return sha1Short(JSON.stringify({ columns, extractPrompt: extractPrompt.trim() }), 12)
}

export function computeCatalogHash(boards: Array<{ code: string; doc_hints: string }>, skills: ReportSkillRow[]): string {
  const payload = {
    b: boards.map((b) => `${b.code}:${b.doc_hints}`).sort(),
    s: skills.map((s) => `${s.code}:${s.trigger_hints}`).sort(),
  }
  return sha1Short(JSON.stringify(payload), 12)
}

export function slugifyBoardCode(raw: string): string {
  const clean = String(raw ?? '').trim().toLowerCase()
  const ascii = clean.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (ascii && ascii.length >= 3) return ascii.slice(0, 40)
  return `rpt_${sha1Short(clean || String(Date.now()), 8)}`
}

function hydrateBoard(row: any): AiReportBoardRow {
  return {
    id: Number(row.id),
    code: String(row.code),
    name: String(row.name),
    sector_group: String(row.sector_group || '综合业务'),
    department_id: row.department_id === null || row.department_id === undefined ? null : Number(row.department_id),
    description: String(row.description || ''),
    doc_hints: String(row.doc_hints || ''),
    columns: safeJson<AiBoardColumn[]>(row.columns_json, []),
    entity_key_field: String(row.entity_key_field || 'title'),
    extract_prompt: String(row.extract_prompt || ''),
    mounted_skill_codes: safeJson<string[]>(row.mounted_skill_codes_json, []),
    builtin_link: String(row.builtin_link || ''),
    schema_version: Number(row.schema_version ?? 1),
    schema_hash: String(row.schema_hash || ''),
    summary: safeJson<AiBoardSummary>(row.summary_json, {}),
    summary_input_hash: String(row.summary_input_hash || ''),
    sort_order: Number(row.sort_order ?? 50),
    origin: row.origin,
    pinned: Number(row.pinned ?? 0) === 1,
    require_finance: Number(row.require_finance ?? 0) === 1,
    status: row.status,
    created_by: String(row.created_by || 'system'),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  }
}

function hydrateRow(row: any): AiReportRowItem {
  return {
    id: Number(row.id),
    board_id: Number(row.board_id),
    entity_key: String(row.entity_key),
    row_data: safeJson<Record<string, unknown>>(row.row_data_json, {}),
    timeline: safeJson<AiTimelineEvent[]>(row.timeline_json, []),
    source_doc_id: row.source_doc_id === null || row.source_doc_id === undefined ? null : Number(row.source_doc_id),
    source_doc_ids: safeJson<number[]>(row.source_doc_ids_json, []),
    source_refs: safeJson<string[]>(row.source_refs_json, []),
    space_ids: safeJson<number[]>(row.space_ids_json, []),
    department_id: row.department_id === null || row.department_id === undefined ? null : Number(row.department_id),
    evidence: safeJson<Array<{ field: string; quote: string; doc_id?: number; source_ref?: string }>>(row.evidence_json, []),
    verification_status: row.verification_status,
    unverified_fields: safeJson<string[]>(row.unverified_fields_json, []),
    confidence: Number(row.confidence ?? 0.7),
    source_hash: String(row.source_hash || ''),
    human_locked_fields: safeJson<string[]>(row.human_locked_fields_json, []),
    status: row.status,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  }
}

// ==================== Board CRUD ====================

export function listAiReportBoards(db: Db, opts: { includeArchived?: boolean } = {}): AiReportBoardRow[] {
  const sql = opts.includeArchived
    ? `SELECT * FROM ai_report_boards ORDER BY (status='active') DESC, pinned DESC, sort_order ASC, id ASC LIMIT 60`
    : `SELECT * FROM ai_report_boards WHERE status = 'active' ORDER BY pinned DESC, sort_order ASC, id ASC LIMIT 60`
  return (db.prepare(sql).all() as any[]).map(hydrateBoard)
}

export function getAiReportBoardById(db: Db, id: number): AiReportBoardRow | null {
  const row = db.prepare(`SELECT * FROM ai_report_boards WHERE id = ?`).get(id) as any
  return row ? hydrateBoard(row) : null
}

export function getAiReportBoardByCode(db: Db, code: string): AiReportBoardRow | null {
  const row = db.prepare(`SELECT * FROM ai_report_boards WHERE code = ?`).get(code) as any
  return row ? hydrateBoard(row) : null
}

const FINANCE_BOARD_RE =
  /finance|invoice|bank|branch_fee|contract|payment|deposit|财务|发票|流水|管理费|合同|收款|保证金/i

export function isFinanceBoardHeuristic(board: Pick<AiReportBoardRow, 'code' | 'name'>): boolean {
  return FINANCE_BOARD_RE.test(`${board.code ?? ''} ${board.name ?? ''}`)
}

export function canAccessAiReportBoard(
  db: Db,
  user: AuthUser,
  board: Pick<AiReportBoardRow, 'department_id' | 'status' | 'code' | 'name'> & {
    require_finance?: boolean
  },
): boolean {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  if (isAdmin) return true
  if (board.status !== 'active') return false
  if (board.department_id && !getAccessibleDepartmentIds(db, user).includes(board.department_id)) {
    return false
  }
  const needsFinance = Boolean(board.require_finance) || (!board.department_id && isFinanceBoardHeuristic(board))
  if (needsFinance && !hasFeature(user, 'can_view_finance')) {
    return false
  }
  return true
}

export function upsertAiReportBoard(
  db: Db,
  input: {
    code: string
    name: string
    sector_group?: string
    department_id?: number | null
    description?: string
    doc_hints?: string
    columns: AiBoardColumn[]
    entity_key_field?: string
    extract_prompt?: string
    mounted_skill_codes?: string[]
    builtin_link?: string
    sort_order?: number
    origin?: 'ai_auto' | 'ai_prompt' | 'manual'
    pinned?: boolean
    require_finance?: boolean
    status?: 'active' | 'archived'
  },
  username: string,
  now: number = Date.now(),
): { board: AiReportBoardRow; created: boolean; schemaChanged: boolean } {
  const code = slugifyBoardCode(input.code || input.name)
  const name = String(input.name ?? '').trim().slice(0, 40)
  if (!name) throw new Error('报表名称不能为空')
  const columns = normalizeColumns(input.columns)
  if (columns.length === 0) throw new Error('报表至少需要 1 个有效字段列')
  const entityKeyField =
    input.entity_key_field && columns.some((c) => c.key === input.entity_key_field)
      ? input.entity_key_field
      : (columns.find((c) => c.primary)?.key ?? columns[0].key)
  const extractPrompt = String(input.extract_prompt ?? '').trim()
  const schemaHash = computeSchemaHash(columns, extractPrompt)
  const skillsJson = JSON.stringify(
    Array.from(new Set((input.mounted_skill_codes ?? []).map((s) => String(s).trim()).filter(Boolean))),
  )

  const existing = getAiReportBoardByCode(db, code)
  if (existing) {
    const schemaChanged = existing.schema_hash !== schemaHash
    const nextVer = schemaChanged ? existing.schema_version + 1 : existing.schema_version
    db.prepare(
      `UPDATE ai_report_boards
       SET name = ?, sector_group = ?, department_id = ?, description = ?, doc_hints = ?,
           columns_json = ?, entity_key_field = ?, extract_prompt = ?, mounted_skill_codes_json = ?,
           builtin_link = ?, schema_version = ?, schema_hash = ?, sort_order = ?, require_finance = ?, status = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      name,
      String(input.sector_group ?? existing.sector_group).trim() || '综合业务',
      input.department_id !== undefined ? input.department_id : existing.department_id,
      input.description !== undefined ? String(input.description).trim() : existing.description,
      input.doc_hints !== undefined ? String(input.doc_hints).trim() : existing.doc_hints,
      JSON.stringify(columns),
      entityKeyField,
      extractPrompt || existing.extract_prompt,
      input.mounted_skill_codes !== undefined ? skillsJson : JSON.stringify(existing.mounted_skill_codes),
      input.builtin_link !== undefined ? String(input.builtin_link).trim() : existing.builtin_link,
      nextVer,
      schemaHash,
      input.sort_order ?? existing.sort_order,
      input.require_finance !== undefined ? (input.require_finance ? 1 : 0) : (existing.require_finance ? 1 : 0),
      input.status ?? existing.status,
      now,
      existing.id,
    )
    return { board: getAiReportBoardById(db, existing.id)!, created: false, schemaChanged }
  }

  const info = db
    .prepare(
      `INSERT INTO ai_report_boards (
         code, name, sector_group, department_id, description, doc_hints, columns_json,
         entity_key_field, extract_prompt, mounted_skill_codes_json, builtin_link,
         schema_version, schema_hash, sort_order, origin, pinned, require_finance, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
    .run(
      code,
      name,
      String(input.sector_group ?? '综合业务').trim() || '综合业务',
      input.department_id ?? null,
      String(input.description ?? '').trim(),
      String(input.doc_hints ?? '').trim(),
      JSON.stringify(columns),
      entityKeyField,
      extractPrompt,
      skillsJson,
      String(input.builtin_link ?? '').trim(),
      schemaHash,
      input.sort_order ?? 50,
      input.origin ?? 'ai_auto',
      input.pinned ? 1 : 0,
      input.require_finance ? 1 : 0,
      username,
      now,
      now,
    )
  const createdBoard = getAiReportBoardById(db, Number(info.lastInsertRowid))!
  writeAuditLog(db, {
    username,
    action: 'create_ai_report_board',
    target_type: 'ai_report_board',
    target_id: createdBoard.id,
    summary: `创建 AI 报表板块：${createdBoard.name}（${createdBoard.sector_group}）`,
  }, now)
  return { board: createdBoard, created: true, schemaChanged: true }
}

export function updateAiReportBoardMeta(
  db: Db,
  id: number,
  patch: {
    name?: string
    sector_group?: string
    department_id?: number | null
    description?: string
    doc_hints?: string
    columns?: AiBoardColumn[]
    entity_key_field?: string
    extract_prompt?: string
    mounted_skill_codes?: string[]
    pinned?: boolean
    require_finance?: boolean
    status?: 'active' | 'archived'
    sort_order?: number
  },
  username: string,
  now: number = Date.now(),
): AiReportBoardRow | null {
  const existing = getAiReportBoardById(db, id)
  if (!existing) return null
  const columns = patch.columns !== undefined ? normalizeColumns(patch.columns) : existing.columns
  if (columns.length === 0) throw new Error('报表至少需要保留 1 列')
  const extractPrompt = patch.extract_prompt !== undefined ? String(patch.extract_prompt).trim() : existing.extract_prompt
  const schemaHash = computeSchemaHash(columns, extractPrompt)
  const schemaChanged = schemaHash !== existing.schema_hash
  const entityKeyField =
    patch.entity_key_field && columns.some((c) => c.key === patch.entity_key_field)
      ? patch.entity_key_field
      : (columns.some((c) => c.key === existing.entity_key_field) ? existing.entity_key_field : columns[0].key)
  db.prepare(
    `UPDATE ai_report_boards
     SET name = ?, sector_group = ?, department_id = ?, description = ?, doc_hints = ?,
         columns_json = ?, entity_key_field = ?, extract_prompt = ?, mounted_skill_codes_json = ?,
         schema_version = ?, schema_hash = ?, pinned = ?, require_finance = ?, status = ?, sort_order = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name,
    patch.sector_group !== undefined ? String(patch.sector_group).trim() || existing.sector_group : existing.sector_group,
    patch.department_id !== undefined ? patch.department_id : existing.department_id,
    patch.description !== undefined ? String(patch.description).trim() : existing.description,
    patch.doc_hints !== undefined ? String(patch.doc_hints).trim() : existing.doc_hints,
    JSON.stringify(columns),
    entityKeyField,
    extractPrompt,
    patch.mounted_skill_codes !== undefined
      ? JSON.stringify(Array.from(new Set(patch.mounted_skill_codes.filter(Boolean))))
      : JSON.stringify(existing.mounted_skill_codes),
    schemaChanged ? existing.schema_version + 1 : existing.schema_version,
    schemaHash,
    patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing.pinned ? 1 : 0),
    patch.require_finance !== undefined ? (patch.require_finance ? 1 : 0) : (existing.require_finance ? 1 : 0),
    patch.status ?? existing.status,
    patch.sort_order ?? existing.sort_order,
    now,
    id,
  )
  writeAuditLog(db, {
    username,
    action: 'update_ai_report_board',
    target_type: 'ai_report_board',
    target_id: id,
    summary: `更新 AI 报表板块：${existing.name}${schemaChanged ? '（结构已升级）' : ''}`,
  }, now)
  return getAiReportBoardById(db, id)
}

export function deleteAiReportBoard(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = getAiReportBoardById(db, id)
  if (!existing) return false
  db.prepare(`DELETE FROM ai_report_boards WHERE id = ?`).run(id)
  writeAuditLog(db, {
    username,
    action: 'delete_ai_report_board',
    target_type: 'ai_report_board',
    target_id: id,
    summary: `删除 AI 报表板块：${existing.name}`,
  }, now)
  return true
}

// ==================== Row Upsert (保护人工纠偏锁定字段!) ====================

export function upsertReportRowWithTimeline(
  db: Db,
  input: {
    boardId: number
    entityKeyRaw: string
    data: Record<string, unknown>
    timelineEvent?: AiTimelineEvent | null
    sourceDocId: number
    sourceRef: string
    spaceId: number
    departmentId: number | null
    evidence: Array<{ field: string; quote: string; doc_id?: number; source_ref?: string }>
    verificationStatus: 'verified' | 'partial' | 'unverified'
    unverifiedFields: string[]
    confidence: number
    schemaHash: string
    contentHash: string
  },
  now: number = Date.now(),
): { row: AiReportRowItem; created: boolean } {
  const entityKey = normalizeEntityKey(input.entityKeyRaw) || `doc${input.sourceDocId}`
  const existingRaw = db
    .prepare(`SELECT * FROM ai_report_rows WHERE board_id = ? AND entity_key = ?`)
    .get(input.boardId, entityKey) as any

  if (existingRaw) {
    const existing = hydrateRow(existingRaw)
    const locked = new Set(existing.human_locked_fields)
    const mergedData: Record<string, unknown> = { ...existing.row_data }
    for (const [k, v] of Object.entries(input.data ?? {})) {
      if (locked.has(k)) continue // 人工纠偏过的字段绝不被 AI 后续覆盖！
      if (v === null || v === undefined || v === '') continue
      if (Array.isArray(v) && v.length === 0) continue
      mergedData[k] = v
    }

    const timeline = [...existing.timeline]
    if (input.timelineEvent && input.timelineEvent.summary) {
      const dup = timeline.some(
        (ev) =>
          (ev.doc_id && ev.doc_id === input.sourceDocId && ev.summary === input.timelineEvent!.summary) ||
          (ev.date === input.timelineEvent!.date && ev.summary === input.timelineEvent!.summary),
      )
      if (!dup) timeline.push(input.timelineEvent)
    }
    timeline.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))

    const docIds = Array.from(new Set([...existing.source_doc_ids, input.sourceDocId].filter(Boolean)))
    const refs = Array.from(new Set([...existing.source_refs, input.sourceRef].filter(Boolean)))
    const spaceIds = Array.from(new Set([...existing.space_ids, input.spaceId].filter((n) => n > 0)))

    const mergedEvidence = [...existing.evidence]
    for (const ev of input.evidence) {
      if (!ev?.quote) continue
      if (locked.has(ev.field)) continue
      const idx = mergedEvidence.findIndex((e) => e.field === ev.field && e.doc_id === input.sourceDocId)
      if (idx >= 0) mergedEvidence[idx] = ev
      else mergedEvidence.push(ev)
    }

    const nextSourceHash = sha1Short(`${existing.source_hash}|${input.contentHash}`, 12)
    db.prepare(
      `UPDATE ai_report_rows
       SET row_data_json = ?, timeline_json = ?, source_doc_id = ?, source_doc_ids_json = ?,
           source_refs_json = ?, space_ids_json = ?, department_id = COALESCE(department_id, ?),
           evidence_json = ?, verification_status = ?, unverified_fields_json = ?,
           confidence = ?, schema_hash = ?, source_hash = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(mergedData),
      JSON.stringify(timeline.slice(0, 40)),
      input.sourceDocId,
      JSON.stringify(docIds),
      JSON.stringify(refs),
      JSON.stringify(spaceIds),
      input.departmentId,
      JSON.stringify(mergedEvidence.slice(0, 40)),
      input.verificationStatus,
      JSON.stringify(input.unverifiedFields),
      Math.max(0, Math.min(1, Number(input.confidence) || 0.7)),
      input.schemaHash,
      nextSourceHash,
      now,
      existing.id,
    )
    return {
      row: hydrateRow(db.prepare(`SELECT * FROM ai_report_rows WHERE id = ?`).get(existing.id)),
      created: false,
    }
  }

  const timeline = input.timelineEvent && input.timelineEvent.summary ? [input.timelineEvent] : []
  const info = db
    .prepare(
      `INSERT INTO ai_report_rows (
         board_id, entity_key, row_data_json, timeline_json, source_doc_id, source_doc_ids_json,
         source_refs_json, space_ids_json, department_id, evidence_json, verification_status,
         unverified_fields_json, confidence, schema_hash, source_hash, human_locked_fields_json,
         status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
    )
    .run(
      input.boardId,
      entityKey,
      JSON.stringify(input.data ?? {}),
      JSON.stringify(timeline),
      input.sourceDocId,
      JSON.stringify([input.sourceDocId]),
      JSON.stringify(input.sourceRef ? [input.sourceRef] : []),
      JSON.stringify(input.spaceId > 0 ? [input.spaceId] : []),
      input.departmentId,
      JSON.stringify(input.evidence.slice(0, 40)),
      input.verificationStatus,
      JSON.stringify(input.unverifiedFields),
      Math.max(0, Math.min(1, Number(input.confidence) || 0.7)),
      input.schemaHash,
      sha1Short(input.contentHash, 12),
      input.verificationStatus === 'unverified' ? 'needs_review' : 'active',
      now,
      now,
    )
  return {
    row: hydrateRow(db.prepare(`SELECT * FROM ai_report_rows WHERE id = ?`).get(Number(info.lastInsertRowid))),
    created: true,
  }
}

export function applyHumanRowCorrection(
  db: Db,
  rowId: number,
  patchData: Record<string, unknown>,
  status: 'active' | 'needs_review' | 'archived' | undefined,
  now: number = Date.now(),
): { before: AiReportRowItem; after: AiReportRowItem; changedFields: string[] } | null {
  const existingRaw = db.prepare(`SELECT * FROM ai_report_rows WHERE id = ?`).get(rowId) as any
  if (!existingRaw) return null
  const before = hydrateRow(existingRaw)
  const merged = { ...before.row_data }
  const locked = new Set(before.human_locked_fields)
  const changedFields: string[] = []
  for (const [k, v] of Object.entries(patchData ?? {})) {
    if (JSON.stringify(before.row_data[k]) !== JSON.stringify(v)) {
      changedFields.push(k)
      merged[k] = v
      locked.add(k)
    }
  }
  const nextStatus = status ?? (changedFields.length > 0 && before.status === 'needs_review' ? 'active' : before.status)
  db.prepare(
    `UPDATE ai_report_rows
     SET row_data_json = ?, human_locked_fields_json = ?, status = ?,
         verification_status = CASE WHEN ? > 0 THEN 'verified' ELSE verification_status END,
         updated_at = ?
     WHERE id = ?`,
  ).run(JSON.stringify(merged), JSON.stringify(Array.from(locked)), nextStatus, changedFields.length, now, rowId)
  const after = hydrateRow(db.prepare(`SELECT * FROM ai_report_rows WHERE id = ?`).get(rowId))
  return { before, after, changedFields }
}

// ==================== RBAC 安全行查询 & 零 LLM 算术聚合 ====================

export function filterAuthorizedRows(
  db: Db,
  user: AuthUser,
  rows: AiReportRowItem[],
  search?: string,
): { rows: AiReportRowItem[]; hiddenByRbac: number } {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const allowedSpaces = new Set<number>(getSpaceScope(db, user))
  const allowedDepts = new Set<number>(getAccessibleDepartmentIds(db, user))
  const q = String(search ?? '').trim().toLowerCase()
  let hiddenByRbac = 0
  const out: AiReportRowItem[] = []
  for (const r of rows) {
    if (r.status === 'archived') continue
    if (!isAdmin) {
      // 严守零感知隔离：行关联的全部空间都必须在用户授权范围内，且若有部门归属则须有权限
      const spaceOk = r.space_ids.length === 0 || r.space_ids.every((sid) => allowedSpaces.has(sid))
      const deptOk = !r.department_id || allowedDepts.has(r.department_id)
      if (!spaceOk || !deptOk) {
        hiddenByRbac++
        continue
      }
    }
    if (q) {
      const hay = `${JSON.stringify(r.row_data)} ${r.timeline.map((t) => t.summary).join(' ')}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    out.push(r)
  }
  return { rows: out, hiddenByRbac }
}

export function listRowsForBoard(
  db: Db,
  user: AuthUser,
  boardId: number,
  opts: { search?: string; limit?: number } = {},
): { rows: AiReportRowItem[]; hiddenByRbac: number } {
  const cap = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 300)))
  const raw = db
    .prepare(`SELECT * FROM ai_report_rows WHERE board_id = ? AND status != 'archived' ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(boardId, cap) as any[]
  return filterAuthorizedRows(db, user, raw.map(hydrateRow), opts.search)
}

export interface BoardMetricAgg {
  key: string
  label: string
  agg: string
  type: string
  value: number
}

/** 确定性聚合（严格禁止 LLM 心算合计/均值/数量） */
export function computeBoardAggregations(board: AiReportBoardRow, rows: AiReportRowItem[]) {
  const metrics: BoardMetricAgg[] = []
  for (const col of board.columns) {
    if (!col.agg || col.agg === 'none') continue
    if (col.agg === 'count') {
      const cnt = rows.filter((r) => {
        const v = r.row_data[col.key]
        return v !== null && v !== undefined && v !== ''
      }).length
      metrics.push({ key: col.key, label: col.label, agg: 'count', type: col.type, value: cnt })
      continue
    }
    const nums = rows
      .map((r) => Number(String(r.row_data[col.key] ?? '').replace(/[,，\s¥￥%]/g, '')))
      .filter((n) => Number.isFinite(n))
    if (nums.length === 0) continue
    if (col.agg === 'sum') {
      const sum = Math.round(nums.reduce((s, x) => s + x, 0) * 100) / 100
      metrics.push({ key: col.key, label: col.label, agg: 'sum', type: col.type, value: sum })
    } else if (col.agg === 'avg') {
      const avg = Math.round((nums.reduce((s, x) => s + x, 0) / nums.length) * 10) / 10
      metrics.push({ key: col.key, label: col.label, agg: 'avg', type: col.type, value: avg })
    } else if (col.agg === 'max') {
      metrics.push({ key: col.key, label: col.label, agg: 'max', type: col.type, value: Math.max(...nums) })
    }
  }
  const verifiedCount = rows.filter((r) => r.verification_status === 'verified').length
  const needsReviewCount = rows.filter((r) => r.status === 'needs_review' || r.verification_status === 'unverified').length
  const humanLockedCount = rows.filter((r) => r.human_locked_fields.length > 0).length
  const timelineCount = rows.reduce((s, r) => s + r.timeline.length, 0)
  return {
    rowCount: rows.length,
    verifiedCount,
    needsReviewCount,
    humanLockedCount,
    timelineCount,
    metrics: metrics.slice(0, 5),
  }
}

export function getAiReportsHub(
  db: Db,
  user: AuthUser,
  opts: { search?: string; deptId?: number } = {},
) {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const allowedDepts = new Set<number>(getAccessibleDepartmentIds(db, user))
  const allBoards = listAiReportBoards(db)
  const visibleBoards = allBoards.filter((b) => {
    if (opts.deptId && b.department_id && b.department_id !== opts.deptId) return false
    return canAccessAiReportBoard(db, user, b)
  })

  const authorizedSkills = listAuthorizedReportSkills(db, user)
  const authorizedSkillCodes = new Set(authorizedSkills.map((s) => s.code))
  const boards = visibleBoards.map((b) => {
    const { rows, hiddenByRbac } = listRowsForBoard(db, user, b.id, { search: opts.search })
    const aggs = computeBoardAggregations(b, rows)
    // 若当前用户无权看到该板块下全部空间行，则隐藏全局缓存 AI 摘要防泄露未授权文档结论
    const summarySafe = hiddenByRbac === 0 ? b.summary : { headline: `基于您有权限的 ${rows.length} 条记录实时汇总`, based_on_count: rows.length }
    return {
      ...b,
      extract_prompt: isAdmin ? b.extract_prompt : '',
      mounted_skill_codes: isAdmin
        ? b.mounted_skill_codes
        : b.mounted_skill_codes.filter((c) => authorizedSkillCodes.has(c)),
      created_by: isAdmin ? b.created_by : '',
      summary: summarySafe,
      stats: aggs,
      rows,
    }
  })

  const allowedSpaces = getSpaceScope(db, user)
  let totalKbDocs = 0
  let classifiedDocs = 0
  if (allowedSpaces.length > 0) {
    const ph = allowedSpaces.map(() => '?').join(',')
    const deptIds = Array.from(allowedDepts)
    const docDeptSql = isAdmin
      ? ''
      : deptIds.length === 0
        ? ` AND department_id IS NULL`
        : ` AND (department_id IS NULL OR department_id IN (${deptIds.map(() => '?').join(',')}))`
    const clsDeptSql = isAdmin
      ? ''
      : deptIds.length === 0
        ? ` AND c.department_id IS NULL AND d.department_id IS NULL`
        : ` AND (c.department_id IS NULL OR c.department_id IN (${deptIds.map(() => '?').join(',')})) AND (d.department_id IS NULL OR d.department_id IN (${deptIds.map(() => '?').join(',')}))`
    totalKbDocs = Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE enabled = 1 AND length(content_md) > 10 AND space_id IN (${ph})${docDeptSql}`).get(...allowedSpaces, ...(isAdmin ? [] : deptIds)) as any)?.c ?? 0,
    )
    classifiedDocs = Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM ai_doc_classifications c JOIN kb_documents d ON d.id = c.doc_id WHERE d.enabled = 1 AND c.space_id IN (${ph}) AND d.space_id IN (${ph})${clsDeptSql}`).get(...allowedSpaces, ...allowedSpaces, ...(isAdmin ? [] : [...deptIds, ...deptIds])) as any)?.c ?? 0,
    )
  }

  const briefingRow = db
    .prepare(`SELECT * FROM ai_report_briefings WHERE scope_key = 'global' LIMIT 1`)
    .get() as any
  // 若存在被部门隔离隐藏的板块，或可见板块内存在被空间/部门隔离隐藏的行，一律屏蔽全局简报防泄密
  const anyHidden =
    visibleBoards.length < allBoards.length ||
    boards.some((b) => {
      const rawCnt = Number((db.prepare(`SELECT COUNT(*) AS c FROM ai_report_rows WHERE board_id = ? AND status != 'archived'`).get(b.id) as any)?.c ?? 0)
      return rawCnt > b.rows.length
    })
  const briefing = briefingRow && !anyHidden
    ? {
        title: briefingRow.title,
        briefing_md: briefingRow.briefing_md,
        priorities: safeJson<any[]>(briefingRow.priorities_json, []),
        risks: safeJson<any[]>(briefingRow.risks_json, []),
        model_used: briefingRow.model_used,
        updated_at: Number(briefingRow.updated_at ?? 0),
      }
    : null

  const openFeedbackCount = isAdmin
    ? Number((db.prepare(`SELECT COUNT(*) AS c FROM ai_report_feedback WHERE status = 'open'`).get() as any)?.c ?? 0)
    : 0
  const latestRun = db
    .prepare(`SELECT * FROM ai_report_runs ORDER BY id DESC LIMIT 1`)
    .get() as any
  const telemetry = isAdmin
    ? getAiCallTelemetry(db, 10).totals
    : {
        totalCalls: 0,
        cacheHits: 0,
        cacheHitRate: 0,
        repairCalls: 0,
        errorCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        avgLatencyMs: 0,
      }

  return {
    generatedAt: Date.now(),
    permissions: {
      isAdmin,
      canEditRows: hasFeature(user, 'can_edit_ledger'),
      canManageSkills: isAdmin,
      canViewFeedback: isAdmin,
      canRunPipeline: isAdmin,
      canReclassify: isAdmin,
      canViewTelemetry: isAdmin,
    },
    corpus: { totalKbDocs, classifiedDocs, unclassifiedDocs: Math.max(0, totalKbDocs - classifiedDocs) },
    boards,
    briefing,
    skillsCount: authorizedSkills.length,
    enabledSkillsCount: authorizedSkills.filter((s) => s.enabled).length,
    openFeedbackCount,
    latestRun: latestRun
      ? {
          id: Number(latestRun.id),
          mode: latestRun.mode,
          instruction: isAdmin ? latestRun.instruction : '',
          status: latestRun.status,
          stage: latestRun.stage,
          stats: isAdmin ? safeJson<Record<string, unknown>>(latestRun.stats_json, {}) : {},
          plan_notes: isAdmin ? latestRun.plan_notes : '',
          error_msg: isAdmin
            ? latestRun.error_msg
            : latestRun.status === 'skipped_no_llm'
              ? '在线大模型尚未就绪，请联系管理员配置模型'
              : latestRun.status === 'failed'
                ? '最近一次分析更新未完成，请联系管理员排查'
                : '',
          started_at: Number(latestRun.started_at ?? 0),
          finished_at: Number(latestRun.finished_at ?? 0),
        }
      : null,
    telemetry,
    openFeedbackPreview: isAdmin ? listReportFeedback(db, { status: 'open', limit: 5 }) : [],
  }
}

export function listAiDocClassifications(db: Db, user: AuthUser, limit = 120) {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const allowedSpaces = getSpaceScope(db, user)
  if (allowedSpaces.length === 0) return []
  const allowedDepts = getAccessibleDepartmentIds(db, user)
  const ph = allowedSpaces.map(() => '?').join(',')
  const cap = Math.max(1, Math.min(300, Math.floor(limit)))
  let deptSql = ''
  const deptParams: number[] = []
  if (!isAdmin) {
    if (allowedDepts.length === 0) {
      deptSql = ` AND c.department_id IS NULL AND d.department_id IS NULL`
    } else {
      const dph = allowedDepts.map(() => '?').join(',')
      deptSql = ` AND (c.department_id IS NULL OR c.department_id IN (${dph})) AND (d.department_id IS NULL OR d.department_id IN (${dph}))`
      deptParams.push(...allowedDepts, ...allowedDepts)
    }
  }
  const rows = db
    .prepare(
      `SELECT c.*, d.title, d.source_path, d.file_mtime_date
       FROM ai_doc_classifications c
       JOIN kb_documents d ON d.id = c.doc_id
       WHERE d.enabled = 1 AND c.space_id IN (${ph}) AND d.space_id IN (${ph})${deptSql}
       ORDER BY c.classified_at DESC, c.doc_id DESC LIMIT ?`,
    )
    .all(...allowedSpaces, ...allowedSpaces, ...deptParams, cap) as any[]
  const allowedDeptSet = new Set(allowedDepts)
  const visibleBoardCodes = isAdmin
    ? null
    : new Set(
        listAiReportBoards(db)
          .filter((b) => !b.department_id || allowedDeptSet.has(b.department_id))
          .map((b) => b.code),
      )
  const visibleSkillCodes = isAdmin
    ? null
    : new Set(listAuthorizedReportSkills(db, user).map((s) => s.code))
  return rows.map((r) => {
    const rawBoards = safeJson<string[]>(r.matched_board_codes_json, [])
    const rawSkills = safeJson<string[]>(r.matched_skill_codes_json, [])
    return {
      doc_id: Number(r.doc_id),
      title: String(r.title || ''),
      source_path: String(r.source_path || ''),
      file_mtime_date: String(r.file_mtime_date || ''),
      space_id: Number(r.space_id),
      department_id: r.department_id === null || r.department_id === undefined ? null : Number(r.department_id),
      matched_board_codes: visibleBoardCodes ? rawBoards.filter((c) => visibleBoardCodes.has(c)) : rawBoards,
      matched_skill_codes: visibleSkillCodes ? rawSkills.filter((c) => visibleSkillCodes.has(c)) : rawSkills,
      suggested_dept_name: String(r.suggested_dept_name || ''),
      doc_type: String(r.doc_type || ''),
      importance: String(r.importance || 'normal'),
      needs_deep_extract: Number(r.needs_deep_extract ?? 1) === 1,
      digest_md: String(r.digest_md || ''),
      reason: String(r.reason || ''),
      source: String(r.source || 'ai'),
      classified_at: Number(r.classified_at ?? 0),
    }
  })
}
