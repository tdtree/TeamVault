// 项目报价与分包树（Project Quote Tree）：锚定 project_tracks，追加式多轮报价/修订/最终成交历史 + 现有台账只读融合
import {
  getAccessibleDepartmentIds,
  hasFeature,
  isDefaultMemberUser,
  type AuthUser,
} from '../auth/permissions.js'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'
import { normalizeName } from './dedup.js'
import { createProjectTrack } from './project-tracks.js'
import { listQuotes } from './queries.js'
import type { ProjectTrackRow } from './types.js'

export type QuoteEntrySide = 'client' | 'subcontract'
export type QuoteEntryKind = 'quote' | 'revision' | 'final_deal'
export type QuoteItemOrigin = 'entry' | 'quote' | 'subcontract' | 'contract'

export interface ProjectQuoteEntryRow {
  id: number
  project_id: number
  side: QuoteEntrySide
  kind: QuoteEntryKind
  party_name: string
  specialty: string
  round_no: number
  amount: number
  cycle_days: number | null
  period_text: string
  tax_note: string
  is_final: number
  parent_entry_id: number | null
  source_ref: string
  note: string
  created_by: string
  created_at: number
}

export interface ProjectTreeTimelineItem {
  id: number
  origin: QuoteItemOrigin
  side: QuoteEntrySide
  kind: QuoteEntryKind
  party_name: string
  specialty: string
  round_no: number
  display_round: string
  amount: number
  diff_prev: number | null
  cycle_days: number | null
  period_text: string
  cycle_label: string
  tax_note: string
  is_final: boolean
  parent_entry_id: number | null
  source_ref: string
  date: string
  note: string
  created_by: string
  created_at: number
  editable: boolean
}

export interface ProjectTreeSubcontractBranch {
  party_key: string
  party_name: string
  specialty: string
  latest_amount: number
  final_amount: number | null
  effective_amount: number
  diff_prev: number | null
  cycle_label: string
  round_count: number
  has_final: boolean
  items: ProjectTreeTimelineItem[]
}

export interface ProjectTreeSummary {
  project_id: number
  virtual_key: string
  project_name: string
  project_code: string
  client_name: string
  department_id: number | null
  stage: string
  latest_client_quote: number | null
  final_deal_amount: number | null
  final_deal_source: '' | 'entry' | 'contract'
  final_deal_party: string
  subcontract_total: number | null
  margin: number | null
  vendor_count: number | null
  client_round_count: number
  revision_count: number
  latest_cycle: string
  updated_at: number
  can_view_finance: boolean
  can_view_all_quotes: boolean
}

export interface ProjectTreeDetail extends ProjectTreeSummary {
  client_quotes: ProjectTreeTimelineItem[]
  subcontract_groups: ProjectTreeSubcontractBranch[]
}

export interface MatchedRecordedProject {
  project_id: number
  project_name: string
  client_name: string
  sources: Array<'project_track' | 'entry' | 'quote' | 'subcontract' | 'pending_draft'>
  latest_at: number
  match_score: number
  matched_quote_ids: number[]
  matched_subcontract_ids: number[]
  matched_draft_ids: number[]
}

const ensuredDbs = new WeakSet<Db>()

export function ensureProjectTreeSchema(db: Db): void {
  if (ensuredDbs.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_quote_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES project_tracks(id) ON DELETE CASCADE,
      side TEXT NOT NULL CHECK(side IN ('client','subcontract')),
      kind TEXT NOT NULL CHECK(kind IN ('quote','revision','final_deal')),
      party_name TEXT NOT NULL DEFAULT '',
      specialty TEXT NOT NULL DEFAULT '',
      round_no INTEGER NOT NULL DEFAULT 1,
      amount REAL NOT NULL DEFAULT 0,
      cycle_days INTEGER,
      period_text TEXT NOT NULL DEFAULT '',
      tax_note TEXT NOT NULL DEFAULT '',
      is_final INTEGER NOT NULL DEFAULT 0,
      parent_entry_id INTEGER REFERENCES project_quote_entries(id) ON DELETE SET NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pqe_project ON project_quote_entries(project_id, side, party_name, round_no);
    CREATE INDEX IF NOT EXISTS idx_pqe_created ON project_quote_entries(created_at DESC);
  `)
  ensuredDbs.add(db)
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function parseMoney(v: unknown, label: string, fallback?: number): number {
  if ((v === undefined || v === null || v === '') && fallback !== undefined) return fallback
  const raw = asText(v)
  const wanMatch = /^(-?\d+(?:\.\d+)?)\s*万/.exec(raw.replace(/[,，\s¥￥元]/g, ''))
  if (wanMatch) {
    const n = Number(wanMatch[1]) * 10000
    if (!Number.isFinite(n) || n < 0) throw new Error(`${label}必须为非负数字`)
    return round2(n)
  }
  const n = typeof v === 'number' ? v : Number(raw.replace(/[,，\s¥￥元$]/g, ''))
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label}必须为非负数字`)
  return round2(n)
}

function parseCycleDays(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = typeof v === 'number' ? v : Number(asText(v).replace(/[^\d.]/g, ''))
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

function formatCycleLabel(cycleDays: number | null, periodText: string): string {
  const p = asText(periodText)
  if (p) return p
  if (cycleDays !== null && Number.isFinite(cycleDays) && cycleDays > 0) return `${cycleDays}天`
  return ''
}

function dateFromMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function isAccessibleDeptId(
  allowedSet: Set<number>,
  deptId: number | null | undefined,
  isAdmin: boolean,
): boolean {
  if (isAdmin) return true
  if (!deptId || deptId <= 0) return true
  return allowedSet.has(Number(deptId))
}

function isActiveAdmin(user: AuthUser): boolean {
  return Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
}

function stripProjectNoise(name: string): string {
  return normalizeName(name).replace(/(项目|工程|一期|二期|三期|改造|装修|幕墙|设计|工程项目)$/g, '')
}

function findTrackByNormalizedName(db: Db, projectName: string): ProjectTrackRow | undefined {
  const clean = asText(projectName)
  if (!clean) return undefined
  const exact = db
    .prepare(`SELECT * FROM project_tracks WHERE project_name = ? LIMIT 1`)
    .get(clean) as ProjectTrackRow | undefined
  if (exact) return exact
  const targetNorm = normalizeName(clean)
  if (!targetNorm) return undefined
  const rows = db
    .prepare(`SELECT * FROM project_tracks ORDER BY updated_at DESC, id DESC LIMIT 500`)
    .all() as ProjectTrackRow[]
  for (const r of rows) {
    if (normalizeName(r.project_name) === targetNorm) return r
  }
  return undefined
}

export function ensureProjectTrackByName(
  db: Db,
  projectName: string,
  opts: { clientName?: string; departmentId?: number | null; sourceRef?: string } = {},
  username = 'system',
  now: number = Date.now(),
): ProjectTrackRow {
  ensureProjectTreeSchema(db)
  const clean = asText(projectName)
  if (!clean) throw new Error('项目名称不能为空')
  const existing = findTrackByNormalizedName(db, clean)
  if (existing) return existing
  return createProjectTrack(
    db,
    {
      project_name: clean,
      client_name: asText(opts.clientName),
      department_id: opts.departmentId ?? null,
      source_ref: asText(opts.sourceRef),
      stage: '报价跟进',
    },
    username,
    now,
  )
}

export function addProjectQuoteEntry(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectQuoteEntryRow {
  ensureProjectTreeSchema(db)
  const rawPid = Number(input.project_id ?? input.projectId ?? 0)
  const projectName = asText(input.project_name ?? input.projectName)
  let track: ProjectTrackRow | undefined
  if (Number.isInteger(rawPid) && rawPid > 0) {
    track = db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(rawPid) as ProjectTrackRow | undefined
    if (!track) throw new Error(`指定的项目 #${rawPid} 不存在`)
  } else if (projectName) {
    track = ensureProjectTrackByName(
      db,
      projectName,
      {
        clientName: asText(input.client_name ?? input.clientName),
        departmentId:
          Number.isInteger(Number(input.department_id ?? input.departmentId)) &&
          Number(input.department_id ?? input.departmentId) > 0
            ? Number(input.department_id ?? input.departmentId)
            : null,
        sourceRef: asText(input.source_ref ?? input.sourceRef),
      },
      username,
      now,
    )
  } else {
    throw new Error('必须提供项目 ID 或项目名称')
  }

  const side = asText(input.side || 'client') as QuoteEntrySide
  if (side !== 'client' && side !== 'subcontract') throw new Error('报价方类型无效（仅支持 client 或 subcontract）')
  const kindRaw = asText(input.kind || 'quote') as QuoteEntryKind
  if (kindRaw !== 'quote' && kindRaw !== 'revision' && kindRaw !== 'final_deal') {
    throw new Error('报价记录类型无效（仅支持 quote、revision 或 final_deal）')
  }
  const amount = parseMoney(input.amount, '金额')
  const defaultParty = side === 'client' ? track.client_name || '甲方' : '未指定分包'
  const partyName = asText(input.party_name ?? input.partyName) || defaultParty
  const partyNorm = normalizeName(partyName)
  const specialty = asText(input.specialty)
  const cycleDays = parseCycleDays(input.cycle_days ?? input.cycleDays)
  const periodText = asText(input.period_text ?? input.periodText)
  const taxNote = asText(input.tax_note ?? input.taxNote)
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)
  const markFinal = kindRaw === 'final_deal' || Boolean(input.is_final ?? input.isFinal)
  const rawParentId = Number(input.parent_entry_id ?? input.parentEntryId ?? 0)

  const tx = db.transaction(() => {
    const siblings = db
      .prepare(
        `SELECT id, party_name, round_no FROM project_quote_entries
         WHERE project_id = ? AND side = ?
         ORDER BY round_no ASC, id ASC`,
      )
      .all(track!.id, side) as Array<{ id: number; party_name: string; round_no: number }>
    const sameParty = siblings.filter((s) => normalizeName(s.party_name) === partyNorm)
    const maxRound = sameParty.reduce((m, s) => Math.max(m, Number(s.round_no || 0)), 0)
    const roundNo = maxRound + 1
    let parentEntryId: number | null =
      Number.isInteger(rawParentId) && rawParentId > 0 ? rawParentId : null
    if (parentEntryId === null && sameParty.length > 0) {
      parentEntryId = Number(sameParty[sameParty.length - 1].id)
    }
    if (markFinal) {
      for (const s of sameParty) {
        db.prepare(`UPDATE project_quote_entries SET is_final = 0 WHERE id = ?`).run(s.id)
      }
    }
    const info = db
      .prepare(
        `INSERT INTO project_quote_entries (
           project_id, side, kind, party_name, specialty, round_no, amount,
           cycle_days, period_text, tax_note, is_final, parent_entry_id,
           source_ref, note, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        track!.id,
        side,
        kindRaw,
        partyName,
        specialty,
        roundNo,
        amount,
        cycleDays,
        periodText,
        taxNote,
        markFinal ? 1 : 0,
        parentEntryId,
        sourceRef,
        note,
        username || 'system',
        now,
      )
    db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, track!.id)
    if (side === 'client' && !track!.client_name && partyName && partyName !== '甲方') {
      db.prepare(`UPDATE project_tracks SET client_name = ? WHERE id = ?`).run(partyName, track!.id)
    }
    const id = Number(info.lastInsertRowid)
    const kindLabel = kindRaw === 'final_deal' ? '最终成交价' : kindRaw === 'revision' ? '修订报价' : '报价'
    const sideLabel = side === 'client' ? '甲方' : '分包'
    writeAuditLog(
      db,
      {
        username: username || 'system',
        action: 'create_project_quote_entry',
        target_type: 'project_quote_entry',
        target_id: id,
        summary: `项目「${track!.project_name}」新增${sideLabel}${kindLabel}（${partyName} R${roundNo}）：${amount}`,
      },
      now,
    )
    return db.prepare(`SELECT * FROM project_quote_entries WHERE id = ?`).get(id) as ProjectQuoteEntryRow
  })

  return tx()
}

export function updateProjectQuoteEntry(
  db: Db,
  entryId: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectQuoteEntryRow | null {
  ensureProjectTreeSchema(db)
  const existing = db
    .prepare(`SELECT * FROM project_quote_entries WHERE id = ?`)
    .get(entryId) as ProjectQuoteEntryRow | undefined
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)

  const partyName =
    has('party_name') || has('partyName')
      ? asText(patch.party_name ?? patch.partyName) || existing.party_name
      : existing.party_name
  const specialty = has('specialty') ? asText(patch.specialty) : existing.specialty
  const kind = (has('kind') ? asText(patch.kind) : existing.kind) as QuoteEntryKind
  if (kind !== 'quote' && kind !== 'revision' && kind !== 'final_deal') {
    throw new Error('报价记录类型无效')
  }
  const amount = has('amount') ? parseMoney(patch.amount, '金额') : Number(existing.amount)
  const cycleDays =
    has('cycle_days') || has('cycleDays')
      ? parseCycleDays(patch.cycle_days ?? patch.cycleDays)
      : existing.cycle_days
  const periodText =
    has('period_text') || has('periodText')
      ? asText(patch.period_text ?? patch.periodText)
      : existing.period_text
  const taxNote =
    has('tax_note') || has('taxNote') ? asText(patch.tax_note ?? patch.taxNote) : existing.tax_note
  const sourceRef =
    has('source_ref') || has('sourceRef')
      ? asText(patch.source_ref ?? patch.sourceRef)
      : existing.source_ref
  const note = has('note') ? asText(patch.note) : existing.note
  const wantFinal =
    has('is_final') || has('isFinal')
      ? Boolean(patch.is_final ?? patch.isFinal)
      : kind === 'final_deal'
        ? true
        : Boolean(existing.is_final)

  const tx = db.transaction(() => {
    if (wantFinal) {
      const partyNorm = normalizeName(partyName)
      const siblings = db
        .prepare(`SELECT id, party_name FROM project_quote_entries WHERE project_id = ? AND side = ? AND id != ?`)
        .all(existing.project_id, existing.side, entryId) as Array<{ id: number; party_name: string }>
      for (const s of siblings) {
        if (normalizeName(s.party_name) === partyNorm) {
          db.prepare(`UPDATE project_quote_entries SET is_final = 0 WHERE id = ?`).run(s.id)
        }
      }
    }
    db.prepare(
      `UPDATE project_quote_entries
       SET kind = ?, party_name = ?, specialty = ?, amount = ?, cycle_days = ?,
           period_text = ?, tax_note = ?, is_final = ?, source_ref = ?, note = ?
       WHERE id = ?`,
    ).run(
      kind,
      partyName,
      specialty,
      amount,
      cycleDays,
      periodText,
      taxNote,
      wantFinal ? 1 : 0,
      sourceRef,
      note,
      entryId,
    )
    db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, existing.project_id)
    writeAuditLog(
      db,
      {
        username: username || 'system',
        action: 'update_project_quote_entry',
        target_type: 'project_quote_entry',
        target_id: entryId,
        summary: `更新报价树记录 #${entryId}（${partyName}）：${amount}${wantFinal ? ' [当前生效]' : ''}`,
      },
      now,
    )
    return db.prepare(`SELECT * FROM project_quote_entries WHERE id = ?`).get(entryId) as ProjectQuoteEntryRow
  })

  return tx()
}

export function deleteProjectQuoteEntry(
  db: Db,
  entryId: number,
  username: string,
  now: number = Date.now(),
): boolean {
  ensureProjectTreeSchema(db)
  const existing = db
    .prepare(`SELECT * FROM project_quote_entries WHERE id = ?`)
    .get(entryId) as ProjectQuoteEntryRow | undefined
  if (!existing) return false
  db.prepare(`DELETE FROM project_quote_entries WHERE id = ?`).run(entryId)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'delete_project_quote_entry',
      target_type: 'project_quote_entry',
      target_id: entryId,
      summary: `删除报价树记录 #${entryId}（${existing.party_name}，${existing.amount}）`,
      snapshot: existing,
    },
    now,
  )
  return true
}

function finalizeTimeline(items: ProjectTreeTimelineItem[]): ProjectTreeTimelineItem[] {
  const sorted = items.slice().sort((a, b) => {
    const dt = (a.date || '').localeCompare(b.date || '')
    if (dt !== 0 && a.date && b.date) return dt
    if (a.created_at !== b.created_at) return a.created_at - b.created_at
    return a.id - b.id
  })
  let prevAmount: number | null = null
  return sorted.map((it, idx) => {
    const diffPrev = prevAmount === null ? null : round2(it.amount - prevAmount)
    prevAmount = it.amount
    return {
      ...it,
      round_no: it.origin === 'entry' ? it.round_no : idx + 1,
      display_round: `R${idx + 1}`,
      diff_prev: diffPrev,
    }
  })
}

function extractDraftProjectFields(rawJson: string): Record<string, any> {
  try {
    const parsed = JSON.parse(rawJson)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function findMatchingRecordedProjects(
  db: Db,
  text: string,
  user: AuthUser,
  opts: { limit?: number } = {},
): MatchedRecordedProject[] {
  ensureProjectTreeSchema(db)
  const isAdmin = isActiveAdmin(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const canViewAllQuotes = isAdmin || hasFeature(user, 'can_view_all_quotes')
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))
  const normText = normalizeName(text)
  const normTextStripped = stripProjectNoise(text)
  if (!normText || normText.length < 2) return []

  interface Candidate {
    project_id: number
    project_name: string
    client_name: string
    sources: Set<'project_track' | 'entry' | 'quote' | 'subcontract' | 'pending_draft'>
    latest_at: number
    quote_ids: Set<number>
    sub_ids: Set<number>
    draft_ids: Set<number>
  }

  const map = new Map<string, Candidate>()
  const upsert = (
    name: string,
    source: 'project_track' | 'entry' | 'quote' | 'subcontract' | 'pending_draft',
    meta: { projectId?: number; clientName?: string; ts?: number; quoteId?: number; subId?: number; draftId?: number } = {},
  ): void => {
    const clean = asText(name)
    const key = normalizeName(clean)
    if (!key || key.length < 2) return
    let cur = map.get(key)
    if (!cur) {
      cur = {
        project_id: meta.projectId || 0,
        project_name: clean,
        client_name: asText(meta.clientName),
        sources: new Set(),
        latest_at: Number(meta.ts || 0),
        quote_ids: new Set(),
        sub_ids: new Set(),
        draft_ids: new Set(),
      }
      map.set(key, cur)
    } else {
      if (!cur.project_id && meta.projectId) cur.project_id = meta.projectId
      if (!cur.client_name && meta.clientName) cur.client_name = asText(meta.clientName)
      if (Number(meta.ts || 0) > cur.latest_at) cur.latest_at = Number(meta.ts || 0)
    }
    cur.sources.add(source)
    if (meta.quoteId) cur.quote_ids.add(meta.quoteId)
    if (meta.subId) cur.sub_ids.add(meta.subId)
    if (meta.draftId) cur.draft_ids.add(meta.draftId)
  }

  // 1) project_tracks
  const tracks = db
    .prepare(`SELECT id, project_name, client_name, department_id, updated_at FROM project_tracks ORDER BY updated_at DESC LIMIT 500`)
    .all() as Array<{ id: number; project_name: string; client_name: string; department_id: number | null; updated_at: number }>
  for (const t of tracks) {
    if (!isAccessibleDeptId(allowedDeptIds, t.department_id, isAdmin)) continue
    upsert(t.project_name, 'project_track', {
      projectId: Number(t.id),
      clientName: t.client_name,
      ts: Number(t.updated_at || 0),
    })
  }

  // 2) project_quote_entries
  const entries = db
    .prepare(
      `SELECT e.project_id, e.side, e.created_by, e.created_at, p.project_name, p.client_name, p.department_id
       FROM project_quote_entries e
       JOIN project_tracks p ON p.id = e.project_id
       ORDER BY e.created_at DESC LIMIT 500`,
    )
    .all() as Array<{
    project_id: number
    side: string
    created_by: string
    created_at: number
    project_name: string
    client_name: string
    department_id: number | null
  }>
  for (const e of entries) {
    if (!isAccessibleDeptId(allowedDeptIds, e.department_id, isAdmin)) continue
    if (e.side === 'subcontract' && !canViewFinance) continue
    if (e.side === 'client' && !canViewAllQuotes && e.created_by !== user.username) continue
    upsert(e.project_name, 'entry', {
      projectId: Number(e.project_id),
      clientName: e.client_name,
      ts: Number(e.created_at || 0),
    })
  }

  // 3) quotes（遵守行级隔离）
  const quotes = listQuotes(db, user, { limit: 500 })
  for (const q of quotes) {
    upsert(q.project_or_product, 'quote', {
      clientName: q.customer_name,
      ts: Number(q.created_at || 0),
      quoteId: Number(q.id),
    })
  }

  // 4) contract_subcontracts（仅财务权限）
  if (canViewFinance) {
    const subs = db
      .prepare(
        `SELECT s.id, s.updated_at, c.project_name, c.customer_name
         FROM contract_subcontracts s
         JOIN contracts c ON c.id = s.contract_id
         ORDER BY s.updated_at DESC LIMIT 400`,
      )
      .all() as Array<{ id: number; updated_at: number; project_name: string; customer_name: string }>
    for (const s of subs) {
      upsert(s.project_name, 'subcontract', {
        clientName: s.customer_name,
        ts: Number(s.updated_at || 0),
        subId: Number(s.id),
      })
    }
  }

  // 5) pending_drafts（近期尚未确认或刚确认的草稿，按用户与财务权限过滤）
  const drafts = db
    .prepare(
      `SELECT id, record_type, fields_json, created_by, created_at
       FROM pending_drafts
       WHERE status IN ('pending','confirmed')
         AND record_type IN ('quote','subcontract','project_track','project_change','contract','custom')
       ORDER BY created_at DESC LIMIT 300`,
    )
    .all() as Array<{ id: number; record_type: string; fields_json: string; created_by: string; created_at: number }>
  for (const d of drafts) {
    if (d.record_type === 'subcontract' || d.record_type === 'contract') {
      if (!canViewFinance && d.created_by !== user.username) continue
    } else if (d.record_type === 'quote') {
      if (!canViewAllQuotes && d.created_by !== user.username) continue
    } else if (!isAdmin && d.created_by !== user.username && !canViewFinance) {
      continue
    }
    const f = extractDraftProjectFields(d.fields_json)
    const pname = asText(f.project_name ?? f.project_or_product ?? f.title)
    if (!pname) continue
    upsert(pname, 'pending_draft', {
      clientName: asText(f.customer_name ?? f.client_name),
      ts: Number(d.created_at || 0),
      draftId: Number(d.id),
    })
  }

  const now = Date.now()
  const ranked: MatchedRecordedProject[] = []
  for (const [key, cand] of map.entries()) {
    const keyStripped = stripProjectNoise(cand.project_name)
    let score = 0
    if (normText.includes(key)) {
      score = 100 + key.length * 4
    } else if (keyStripped.length >= 2 && normText.includes(keyStripped)) {
      score = 72 + keyStripped.length * 3
    } else if (normTextStripped.length >= 2 && key.includes(normTextStripped)) {
      score = 50 + normTextStripped.length * 2
    } else if (key.length >= 3 && normText.length >= 2) {
      // 最长公共连续子串轻量模糊匹配（如“星河中心”匹配“星河中心改造项目”）
      let best = 0
      const minLen = Math.min(key.length, normText.length)
      for (let len = minLen; len >= 3; len--) {
        let hit = false
        for (let i = 0; i <= normText.length - len; i++) {
          if (key.includes(normText.slice(i, i + len))) {
            best = len
            hit = true
            break
          }
        }
        if (hit) break
      }
      if (best >= 3 && best >= Math.ceil(Math.min(key.length, 6) * 0.6)) {
        score = 35 + best * 4
      }
    }
    if (score <= 0) continue
    // 近期记录加轻微时效权重（24 小时内 +8，7 天内 +4）
    const ageMs = Math.max(0, now - cand.latest_at)
    if (ageMs < 86_400_000) score += 8
    else if (ageMs < 7 * 86_400_000) score += 4
    ranked.push({
      project_id: cand.project_id,
      project_name: cand.project_name,
      client_name: cand.client_name,
      sources: Array.from(cand.sources),
      latest_at: cand.latest_at,
      match_score: score,
      matched_quote_ids: Array.from(cand.quote_ids),
      matched_subcontract_ids: Array.from(cand.sub_ids),
      matched_draft_ids: Array.from(cand.draft_ids),
    })
  }

  ranked.sort((a, b) => b.match_score - a.match_score || b.latest_at - a.latest_at)
  const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 5)))
  return ranked.slice(0, limit)
}

function buildProjectTreesInternal(
  db: Db,
  user: AuthUser,
  opts: { projectId?: number; projectName?: string; search?: string } = {},
): ProjectTreeDetail[] {
  ensureProjectTreeSchema(db)
  const isAdmin = isActiveAdmin(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const canViewAllQuotes = isAdmin || hasFeature(user, 'can_view_all_quotes')
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))

  interface Bucket {
    project_id: number
    virtual_key: string
    project_name: string
    project_code: string
    client_name: string
    department_id: number | null
    contract_id: number | null
    stage: string
    updated_at: number
    clientItems: ProjectTreeTimelineItem[]
    subItems: ProjectTreeTimelineItem[]
    hasContractFinal: boolean
    contractFinalAmount: number | null
    contractFinalParty: string
    hasVisibleQuote: boolean
  }

  const buckets = new Map<string, Bucket>()
  const trackIdToKey = new Map<number, string>()
  const contractIdToKey = new Map<number, string>()

  const ensureBucket = (
    name: string,
    meta: { projectId?: number; deptId?: number | null; updatedAt?: number } = {},
  ): Bucket | null => {
    const clean = asText(name)
    const key = normalizeName(clean)
    if (!key) return null
    let b = buckets.get(key)
    if (!b) {
      b = {
        project_id: meta.projectId || 0,
        virtual_key: meta.projectId ? `track:${meta.projectId}` : `virtual:${key}`,
        project_name: clean,
        project_code: '',
        client_name: '',
        department_id: meta.deptId ?? null,
        contract_id: null,
        stage: '报价跟进',
        updated_at: Number(meta.updatedAt || 0),
        clientItems: [],
        subItems: [],
        hasContractFinal: false,
        contractFinalAmount: null,
        contractFinalParty: '',
        hasVisibleQuote: false,
      }
      buckets.set(key, b)
    } else if (Number(meta.updatedAt || 0) > b.updated_at) {
      b.updated_at = Number(meta.updatedAt || 0)
    }
    return b
  }

  // 1) project_tracks
  const tracks = db
    .prepare(`SELECT * FROM project_tracks ORDER BY updated_at DESC, id DESC LIMIT 500`)
    .all() as ProjectTrackRow[]
  for (const t of tracks) {
    if (!isAccessibleDeptId(allowedDeptIds, t.department_id, isAdmin)) continue
    const key = normalizeName(t.project_name)
    if (!key) continue
    const b = ensureBucket(t.project_name, {
      projectId: Number(t.id),
      deptId: t.department_id,
      updatedAt: Number(t.updated_at || 0),
    })
    if (!b) continue
    b.project_id = Number(t.id)
    b.virtual_key = `track:${t.id}`
    b.project_code = t.project_code
    b.client_name = t.client_name
    b.department_id = t.department_id
    b.contract_id = t.contract_id
    b.stage = t.stage || '报价跟进'
    trackIdToKey.set(Number(t.id), key)
    if (t.contract_id) contractIdToKey.set(Number(t.contract_id), key)
  }

  // 2) project_quote_entries
  const entryRows = db
    .prepare(`SELECT * FROM project_quote_entries ORDER BY created_at ASC, id ASC LIMIT 2000`)
    .all() as ProjectQuoteEntryRow[]
  for (const e of entryRows) {
    const key = trackIdToKey.get(Number(e.project_id))
    if (!key) continue
    const b = buckets.get(key)
    if (!b) continue
    if (e.side === 'subcontract' && !canViewFinance) continue
    if (e.side === 'client' && !canViewAllQuotes && e.created_by !== user.username) continue
    const item: ProjectTreeTimelineItem = {
      id: Number(e.id),
      origin: 'entry',
      side: e.side,
      kind: e.kind,
      party_name: e.party_name || (e.side === 'client' ? b.client_name || '甲方' : '未指定分包'),
      specialty: e.specialty || '',
      round_no: Number(e.round_no || 1),
      display_round: `R${e.round_no || 1}`,
      amount: round2(Number(e.amount || 0)),
      diff_prev: null,
      cycle_days: e.cycle_days === null || e.cycle_days === undefined ? null : Number(e.cycle_days),
      period_text: e.period_text || '',
      cycle_label: formatCycleLabel(e.cycle_days, e.period_text),
      tax_note: e.tax_note || '',
      is_final: Boolean(e.is_final),
      parent_entry_id: e.parent_entry_id ?? null,
      source_ref: e.source_ref || '',
      date: dateFromMs(Number(e.created_at || 0)),
      note: e.note || '',
      created_by: e.created_by || '',
      created_at: Number(e.created_at || 0),
      editable: true,
    }
    if (e.side === 'client') {
      b.clientItems.push(item)
      b.hasVisibleQuote = true
      if (!b.client_name && e.party_name && e.party_name !== '甲方') b.client_name = e.party_name
    } else {
      b.subItems.push(item)
    }
    if (item.created_at > b.updated_at) b.updated_at = item.created_at
  }

  // 3) quotes 只读投影（严格复用 listQuotes 行级隔离）
  const quotes = listQuotes(db, user, { limit: 500 })
  for (const q of quotes) {
    const b = ensureBucket(q.project_or_product, { updatedAt: Number(q.created_at || 0) })
    if (!b) continue
    if (!b.client_name && q.customer_name) b.client_name = q.customer_name
    b.hasVisibleQuote = true
    b.clientItems.push({
      id: Number(q.id),
      origin: 'quote',
      side: 'client',
      kind: 'quote',
      party_name: q.customer_name || b.client_name || '甲方',
      specialty: '',
      round_no: 1,
      display_round: 'R1',
      amount: round2(Number(q.amount || 0)),
      diff_prev: null,
      cycle_days: null,
      period_text: '',
      cycle_label: '',
      tax_note: q.tax_note || '',
      is_final: false,
      parent_entry_id: null,
      source_ref: q.source_ref || '',
      date: asText(q.quoted_date) || dateFromMs(Number(q.created_at || 0)),
      note: q.note || '',
      created_by: q.created_by || '',
      created_at: Number(q.created_at || 0),
      editable: false,
    })
  }

  // 4) contracts & contract_subcontracts 只读投影（仅财务权限可见）
  if (canViewFinance) {
    const contracts = db
      .prepare(
        `SELECT id, contract_no, customer_name, project_name, total_amount, sign_date, source_ref, note, created_by, created_at
         FROM contracts ORDER BY created_at DESC LIMIT 400`,
      )
      .all() as any[]
    for (const c of contracts) {
      const b = ensureBucket(c.project_name, { updatedAt: Number(c.created_at || 0) })
      if (!b) continue
      const key = normalizeName(c.project_name)
      if (key) contractIdToKey.set(Number(c.id), key)
      if (!b.contract_id) b.contract_id = Number(c.id)
      if (!b.project_code && c.contract_no) b.project_code = asText(c.contract_no)
      if (!b.client_name && c.customer_name) b.client_name = asText(c.customer_name)
      const amt = round2(Number(c.total_amount || 0))
      b.hasContractFinal = true
      b.contractFinalAmount = amt
      b.contractFinalParty = asText(c.customer_name) || b.client_name || '甲方'
      b.clientItems.push({
        id: Number(c.id),
        origin: 'contract',
        side: 'client',
        kind: 'final_deal',
        party_name: b.contractFinalParty,
        specialty: '',
        round_no: 1,
        display_round: 'R1',
        amount: amt,
        diff_prev: null,
        cycle_days: null,
        period_text: '',
        cycle_label: '',
        tax_note: '',
        is_final: true,
        parent_entry_id: null,
        source_ref: asText(c.source_ref),
        date: asText(c.sign_date) || dateFromMs(Number(c.created_at || 0)),
        note: asText(c.note) || (c.contract_no ? `合同号 ${c.contract_no}` : '正式合同金额'),
        created_by: asText(c.created_by),
        created_at: Number(c.created_at || 0),
        editable: false,
      })
    }

    const subs = db
      .prepare(
        `SELECT s.*, c.project_name AS project_name
         FROM contract_subcontracts s
         JOIN contracts c ON c.id = s.contract_id
         ORDER BY s.created_at ASC, s.id ASC LIMIT 500`,
      )
      .all() as any[]
    for (const s of subs) {
      const key = contractIdToKey.get(Number(s.contract_id)) ?? normalizeName(s.project_name)
      const b = (key ? buckets.get(key) : undefined) ?? ensureBucket(s.project_name, { updatedAt: Number(s.updated_at || 0) })
      if (!b) continue
      b.subItems.push({
        id: Number(s.id),
        origin: 'subcontract',
        side: 'subcontract',
        kind: 'quote',
        party_name: asText(s.vendor_name) || '未指定分包',
        specialty: asText(s.specialty),
        round_no: 1,
        display_round: 'R1',
        amount: round2(Number(s.subcontract_amount || 0)),
        diff_prev: null,
        cycle_days: null,
        period_text: '',
        cycle_label: '',
        tax_note: '',
        is_final: true,
        parent_entry_id: null,
        source_ref: asText(s.contract_source_ref),
        date: dateFromMs(Number(s.created_at || 0)),
        note: asText(s.note),
        created_by: asText(s.created_by),
        created_at: Number(s.created_at || 0),
        editable: false,
      })
      if (Number(s.updated_at || 0) > b.updated_at) b.updated_at = Number(s.updated_at || 0)
    }
  }

  const targetId = opts.projectId && opts.projectId > 0 ? opts.projectId : null
  const targetNorm = opts.projectName ? normalizeName(opts.projectName) : ''
  const searchNorm = asText(opts.search).toLowerCase()

  const results: ProjectTreeDetail[] = []
  for (const [key, b] of buckets.entries()) {
    if (targetId !== null && b.project_id !== targetId) continue
    if (targetNorm && key !== targetNorm && !key.includes(targetNorm) && !targetNorm.includes(key)) continue
    if (searchNorm) {
      const hay = [
        b.project_name,
        b.project_code,
        b.client_name,
        ...b.clientItems.map((i) => `${i.party_name} ${i.note}`),
        ...b.subItems.map((i) => `${i.party_name} ${i.specialty} ${i.note}`),
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(searchNorm)) continue
    }
    if (!canViewFinance && !canViewAllQuotes && !b.hasVisibleQuote && b.project_id === 0) continue

    const clientQuotes = finalizeTimeline(b.clientItems)
    const entryClientFinals = clientQuotes.filter((i) => i.origin === 'entry' && (i.is_final || i.kind === 'final_deal'))
    const chosenEntryFinal =
      entryClientFinals.filter((i) => i.is_final).slice(-1)[0] ??
      entryClientFinals.slice(-1)[0] ??
      null

    let finalDealAmount: number | null = null
    let finalDealSource: '' | 'entry' | 'contract' = ''
    let finalDealParty = ''
    if (chosenEntryFinal) {
      finalDealAmount = chosenEntryFinal.amount
      finalDealSource = 'entry'
      finalDealParty = chosenEntryFinal.party_name
    } else if (canViewFinance && b.hasContractFinal && b.contractFinalAmount !== null) {
      finalDealAmount = b.contractFinalAmount
      finalDealSource = 'contract'
      finalDealParty = b.contractFinalParty
    }

    const latestClientQuoteItem = clientQuotes.slice(-1)[0] ?? null
    const latestClientQuote = latestClientQuoteItem ? latestClientQuoteItem.amount : null

    const subGroupsMap = new Map<string, ProjectTreeTimelineItem[]>()
    for (const s of b.subItems) {
      const pKey = normalizeName(s.party_name) || `unknown:${s.id}`
      const arr = subGroupsMap.get(pKey) ?? []
      arr.push(s)
      subGroupsMap.set(pKey, arr)
    }

    const subcontractGroups: ProjectTreeSubcontractBranch[] = []
    let subcontractTotalSum = 0
    for (const [partyKey, rawItems] of subGroupsMap.entries()) {
      const items = finalizeTimeline(rawItems)
      const latestItem = items[items.length - 1]
      const finalItem = items.filter((i) => i.origin === 'entry' && i.is_final).slice(-1)[0] ?? null
      const effectiveItem = finalItem ?? latestItem
      const spec = items.map((i) => i.specialty).filter(Boolean).slice(-1)[0] ?? ''
      const cycle = items.map((i) => i.cycle_label).filter(Boolean).slice(-1)[0] ?? ''
      subcontractTotalSum = round2(subcontractTotalSum + effectiveItem.amount)
      subcontractGroups.push({
        party_key: partyKey,
        party_name: latestItem.party_name,
        specialty: spec,
        latest_amount: latestItem.amount,
        final_amount: finalItem ? finalItem.amount : null,
        effective_amount: effectiveItem.amount,
        diff_prev: latestItem.diff_prev,
        cycle_label: cycle,
        round_count: items.length,
        has_final: Boolean(finalItem),
        items,
      })
    }
    subcontractGroups.sort((a, c) => c.effective_amount - a.effective_amount)

    const allCycles = [...clientQuotes, ...subcontractGroups.flatMap((g) => g.items)]
      .filter((i) => i.cycle_label)
      .sort((a, c) => c.created_at - a.created_at)
    const latestCycle = allCycles[0]?.cycle_label ?? ''

    const subcontractTotal = canViewFinance ? subcontractTotalSum : null
    const vendorCount = canViewFinance ? subcontractGroups.length : null
    const margin =
      canViewFinance && finalDealAmount !== null ? round2(finalDealAmount - subcontractTotalSum) : null
    const revisionCount =
      clientQuotes.length + (canViewFinance ? subcontractGroups.reduce((s, g) => s + g.round_count, 0) : 0)

    results.push({
      project_id: b.project_id,
      virtual_key: b.virtual_key,
      project_name: b.project_name,
      project_code: b.project_code,
      client_name: b.client_name,
      department_id: b.department_id,
      stage: b.stage,
      latest_client_quote: latestClientQuote,
      final_deal_amount: finalDealAmount,
      final_deal_source: finalDealSource,
      final_deal_party: finalDealParty,
      subcontract_total: subcontractTotal,
      margin,
      vendor_count: vendorCount,
      client_round_count: clientQuotes.length,
      revision_count: revisionCount,
      latest_cycle: latestCycle,
      updated_at: b.updated_at,
      can_view_finance: canViewFinance,
      can_view_all_quotes: canViewAllQuotes,
      client_quotes: clientQuotes,
      subcontract_groups: canViewFinance ? subcontractGroups : [],
    })
  }

  results.sort((a, b) => {
    const aHas = a.revision_count > 0 ? 1 : 0
    const bHas = b.revision_count > 0 ? 1 : 0
    if (bHas !== aHas) return bHas - aHas
    return b.updated_at - a.updated_at
  })
  return results
}

export function listProjectTrees(
  db: Db,
  user: AuthUser,
  opts: { search?: string; limit?: number } = {},
): ProjectTreeSummary[] {
  const details = buildProjectTreesInternal(db, user, { search: opts.search })
  const limit = Math.max(1, Math.min(300, Math.floor(Number(opts.limit) || 200)))
  return details.slice(0, limit).map((d) => {
    const { client_quotes: _cq, subcontract_groups: _sg, ...summary } = d
    return summary
  })
}

export function getProjectTree(
  db: Db,
  user: AuthUser,
  query: { projectId?: number; projectName?: string },
): ProjectTreeDetail | null {
  const items = buildProjectTreesInternal(db, user, {
    projectId: query.projectId,
    projectName: query.projectName,
  })
  if (items.length === 0) return null
  if (query.projectName) {
    const targetNorm = normalizeName(query.projectName)
    const exact = items.find((i) => normalizeName(i.project_name) === targetNorm)
    if (exact) return exact
  }
  return items[0]
}
