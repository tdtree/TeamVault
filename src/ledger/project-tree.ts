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
export type SubcontractType = 'company' | 'individual'
export type AgreementType = 'contract' | 'agreement' | 'none'

export interface ProjectQuoteEntryRow {
  id: number
  project_id: number
  side: QuoteEntrySide
  kind: QuoteEntryKind
  party_name: string
  specialty: string
  subcontract_type: SubcontractType
  agreement_type: AgreementType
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
  subcontract_type: SubcontractType
  agreement_type: AgreementType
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
  subcontract_type: SubcontractType
  agreement_type: AgreementType
  latest_amount: number
  final_amount: number | null
  effective_amount: number
  diff_prev: number | null
  cycle_label: string
  round_count: number
  has_final: boolean
  items: ProjectTreeTimelineItem[]
}

export interface ProjectAliasRow {
  id: number
  project_id: number
  alias_name: string
  norm_alias: string
  created_by: string
  created_at: number
}

export interface ProjectSuggestion {
  project_id: number
  project_name: string
  client_name: string
  score: number
  reasons: string[]
}

export interface LinkedContractView {
  id: number
  contract_no: string
  customer_name: string
  project_name: string
  contract_side: 'client' | 'subcontract'
  total_amount: number
  sign_date: string
  status: string
  source_ref: string
  note: string
}

export interface LinkedInvoiceView {
  id: number
  contract_id: number | null
  subcontract_id: number | null
  invoice_no: string
  issuer_entity: string
  buyer_name: string
  amount: number
  issue_date: string
  status: string
  invoice_side: 'output' | 'input'
  source_ref: string
  note: string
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
  primary_quote_id: number | null
  standalone_quote_ids: number[]
  linked_contract_count: number | null
  output_invoice_total: number | null
  input_invoice_total: number | null
}

export interface ProjectTreeDetail extends ProjectTreeSummary {
  client_quotes: ProjectTreeTimelineItem[]
  subcontract_groups: ProjectTreeSubcontractBranch[]
  aliases: Array<{ id: number; alias_name: string }>
  linked_contracts: LinkedContractView[]
  linked_invoices: LinkedInvoiceView[]
}

export interface MatchedRecordedProject {
  project_id: number
  project_name: string
  client_name: string
  sources: Array<'project_track' | 'entry' | 'quote' | 'subcontract' | 'pending_draft' | 'alias' | 'suggest'>
  latest_at: number
  match_score: number
  matched_quote_ids: number[]
  matched_subcontract_ids: number[]
  matched_draft_ids: number[]
}

const ensuredDbs = new WeakSet<Db>()

function tableExists(db: Db, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name: string } | undefined
  return Boolean(row)
}

function hasColumn(db: Db, table: string, col: string): boolean {
  if (!tableExists(db, table)) return false
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some((c) => c.name === col)
}

function ensureColumn(db: Db, table: string, col: string, ddlDef: string): void {
  if (tableExists(db, table) && !hasColumn(db, table, col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlDef}`)
  }
}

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
      subcontract_type TEXT NOT NULL DEFAULT 'company' CHECK(subcontract_type IN ('company','individual')),
      agreement_type TEXT NOT NULL DEFAULT 'none' CHECK(agreement_type IN ('contract','agreement','none')),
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

    CREATE TABLE IF NOT EXISTS project_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES project_tracks(id) ON DELETE CASCADE,
      alias_name TEXT NOT NULL,
      norm_alias TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE(project_id, norm_alias)
    );
    CREATE INDEX IF NOT EXISTS idx_project_aliases_norm ON project_aliases(norm_alias);
    CREATE INDEX IF NOT EXISTS idx_project_aliases_proj ON project_aliases(project_id);
  `)
  ensureColumn(db, 'project_tracks', 'merged_into_project_id', 'INTEGER')
  ensureColumn(db, 'contracts', 'project_id', 'INTEGER')
  ensureColumn(db, 'contracts', 'contract_side', "TEXT NOT NULL DEFAULT 'client'")
  ensureColumn(db, 'contract_subcontracts', 'project_id', 'INTEGER')
  ensureColumn(db, 'invoices', 'project_id', 'INTEGER')
  ensureColumn(db, 'invoices', 'invoice_side', "TEXT NOT NULL DEFAULT 'output'")
  ensureColumn(db, 'invoices', 'subcontract_id', 'INTEGER')
  ensureColumn(db, 'quotes', 'project_id', 'INTEGER')
  ensureColumn(db, 'quotes', 'quote_side', "TEXT NOT NULL DEFAULT 'client'")
  ensureColumn(db, 'project_quote_entries', 'origin_quote_id', 'INTEGER')
  ensureColumn(db, 'project_quote_entries', 'subcontract_type', "TEXT NOT NULL DEFAULT 'company'")
  ensureColumn(db, 'project_quote_entries', 'agreement_type', "TEXT NOT NULL DEFAULT 'none'")

  if (tableExists(db, 'project_tracks')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_tracks_merged ON project_tracks(merged_into_project_id)`)
  }
  if (tableExists(db, 'contracts')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_contracts_project_id ON contracts(project_id)`)
  }
  if (tableExists(db, 'contract_subcontracts')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_subcontracts_project_id ON contract_subcontracts(project_id)`)
  }
  if (tableExists(db, 'invoices')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_project_id ON invoices(project_id)`)
  }
  if (tableExists(db, 'quotes')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_quotes_project_id ON quotes(project_id)`)
  }
  if (tableExists(db, 'project_quote_entries')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_pqe_origin_quote ON project_quote_entries(origin_quote_id)`)
  }
  ensuredDbs.add(db)
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

export function normalizeSubcontractType(v: unknown): SubcontractType {
  const s = asText(v).toLowerCase()
  if (s === 'individual' || s === 'person' || s === '委外人员' || s === '委外' || s === '个人' || s === '个人分包') {
    return 'individual'
  }
  return 'company'
}

export function normalizeAgreementType(v: unknown): AgreementType {
  const s = asText(v).toLowerCase()
  if (s === 'contract' || s === '有合同' || s === '正式合同' || s === '签合同') return 'contract'
  if (
    s === 'agreement' ||
    s === 'oral' ||
    s === 'written' ||
    s === '协定' ||
    s === '口头' ||
    s === '书面/口头协定' ||
    s === '协定/口头' ||
    s === '口头协定' ||
    s === '书面协定'
  ) {
    return 'agreement'
  }
  return 'none'
}

function makeSubGroupKey(partyName: string, specialty: string, fallbackId?: number): string {
  const pNorm = normalizeName(partyName) || (fallbackId ? `unknown:${fallbackId}` : 'unknown')
  const sNorm = normalizeName(specialty)
  return sNorm ? `${pNorm}::${sNorm}` : pNorm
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
  return normalizeName(name).replace(/(设计报价|报价单|报价|劳务|分包合同|分包|合同|发票|项目|工程|一期|二期|三期|改造|装修|幕墙|设计|工程项目)+$/g, '')
}

function stripAllQuoteNoise(name: string): string {
  return normalizeName(name).replace(/(设计报价|报价单|报价|劳务|分包合同|分包|费用|清单|汇总|台账)/g, '')
}

const GENERIC_BIGRAMS = new Set([
  '项目', '工程', '设计', '报价', '劳务', '分包', '合同', '发票', '费用', '建设',
  '单位', '有限', '公司', '集团', '一期', '二期', '三期', '改造', '咨询', '服务',
  '图纸', '施工', '方案', '清单', '预算', '结算', '补充', '协议', '新建', '综合',
])

const REGION_TOKEN_RE = /[\u4e00-\u9fa5]{1,5}(?:省|市|州|县|区|旗|镇|乡|街道|村|社区|园区)/g

function extractRegionTokens(text: string): string[] {
  const clean = String(text ?? '').replace(/\s+/g, '')
  const out: string[] = []
  const seen = new Set<string>()
  const matches = clean.match(REGION_TOKEN_RE) ?? []
  for (const m of matches) {
    if (m.length < 2 || seen.has(m)) continue
    seen.add(m)
    out.push(m)
  }
  return out
}

function longestCommonPrefix(a: string, b: string): string {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a[i] === b[i]) i++
  return a.slice(0, i)
}

function extractMeaningfulBigrams(normText: string): Set<string> {
  const s = stripAllQuoteNoise(normText)
  const set = new Set<string>()
  for (let i = 0; i <= s.length - 2; i++) {
    const bg = s.slice(i, i + 2)
    if (!GENERIC_BIGRAMS.has(bg) && /[\u4e00-\u9fa5a-z0-9]{2}/i.test(bg)) set.add(bg)
  }
  return set
}

function splitPartyTokens(raw: string): string[] {
  const s = asText(raw)
  if (!s) return []
  return s
    .split(/[\s,，、;/；|—–\-]+/)
    .map((p) => normalizeName(p))
    .filter((p) => p.length >= 2 && p !== '甲方' && p !== '未指定分包')
}

export function resolveActiveProjectId(db: Db, projectId: number): number | null {
  ensureProjectTreeSchema(db)
  let cur = Number(projectId)
  if (!Number.isInteger(cur) || cur <= 0) return null
  const visited = new Set<number>()
  for (let hop = 0; hop < 10; hop++) {
    if (visited.has(cur)) return null
    visited.add(cur)
    const row = db
      .prepare(`SELECT id, merged_into_project_id, status FROM project_tracks WHERE id = ?`)
      .get(cur) as { id: number; merged_into_project_id: number | null; status?: string } | undefined
    if (!row) return null
    if (String(row.status || 'active') === 'archived') return null
    const next = Number(row.merged_into_project_id || 0)
    if (!next || next <= 0) return Number(row.id)
    cur = next
  }
  return cur
}

export function archiveProjectTrack(
  db: Db,
  user: AuthUser,
  projectId: number,
  reason = '',
  now: number = Date.now(),
): { project: ProjectTrackRow; already_archived: boolean } | null {
  ensureProjectTreeSchema(db)
  const existing = db
    .prepare(`SELECT * FROM project_tracks WHERE id = ?`)
    .get(projectId) as ProjectTrackRow | undefined
  if (!existing) return null
  if (existing.status === 'archived') {
    return { project: existing, already_archived: true }
  }
  const cleanReason = asText(reason)
  db.prepare(`UPDATE project_tracks SET status = 'archived', updated_at = ? WHERE id = ?`).run(now, projectId)
  writeAuditLog(
    db,
    {
      username: user.username || 'system',
      action: 'archive_project_track',
      target_type: 'project_track',
      target_id: projectId,
      summary: `归档隐藏项目 #${projectId}：${existing.project_name}${cleanReason ? `（${cleanReason}）` : ''}`,
      snapshot: { previous_status: existing.status, project_name: existing.project_name, reason: cleanReason },
    },
    now,
  )
  const updated = db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(projectId) as ProjectTrackRow
  return { project: updated, already_archived: false }
}

function buildAliasToActiveProjectMap(db: Db): Map<string, number> {
  ensureProjectTreeSchema(db)
  const map = new Map<string, number>()
  const aliases = db
    .prepare(`SELECT project_id, norm_alias FROM project_aliases ORDER BY id ASC`)
    .all() as Array<{ project_id: number; norm_alias: string }>
  for (const a of aliases) {
    if (!a.norm_alias) continue
    const active = resolveActiveProjectId(db, Number(a.project_id))
    if (active) map.set(a.norm_alias, active)
  }
  const merged = db
    .prepare(`SELECT id, project_name, merged_into_project_id FROM project_tracks WHERE merged_into_project_id IS NOT NULL`)
    .all() as Array<{ id: number; project_name: string; merged_into_project_id: number }>
  for (const m of merged) {
    const active = resolveActiveProjectId(db, Number(m.merged_into_project_id))
    const norm = normalizeName(m.project_name)
    if (active && norm && !map.has(norm)) map.set(norm, active)
  }
  return map
}

export function listProjectAliases(db: Db, projectId: number): ProjectAliasRow[] {
  ensureProjectTreeSchema(db)
  const activeId = resolveActiveProjectId(db, projectId)
  if (!activeId) return []
  return db
    .prepare(`SELECT * FROM project_aliases WHERE project_id = ? ORDER BY id ASC`)
    .all(activeId) as ProjectAliasRow[]
}

export function addProjectAlias(
  db: Db,
  projectId: number,
  aliasName: string,
  username: string,
  now: number = Date.now(),
): ProjectAliasRow | null {
  ensureProjectTreeSchema(db)
  const activeId = resolveActiveProjectId(db, projectId)
  if (!activeId) throw new Error(`指定的项目 #${projectId} 不存在`)
  const proj = db
    .prepare(`SELECT id, project_name FROM project_tracks WHERE id = ?`)
    .get(activeId) as { id: number; project_name: string }
  const clean = asText(aliasName)
  const norm = normalizeName(clean)
  if (!clean || !norm) throw new Error('别名不能为空')
  if (norm === normalizeName(proj.project_name)) return null
  const existing = db
    .prepare(`SELECT * FROM project_aliases WHERE project_id = ? AND norm_alias = ?`)
    .get(activeId, norm) as ProjectAliasRow | undefined
  if (existing) return existing
  const info = db
    .prepare(
      `INSERT INTO project_aliases (project_id, alias_name, norm_alias, created_by, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(activeId, clean, norm, username || 'system', now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'add_project_alias',
      target_type: 'project_alias',
      target_id: id,
      summary: `为项目「${proj.project_name}」添加别名：${clean}`,
    },
    now,
  )
  return db.prepare(`SELECT * FROM project_aliases WHERE id = ?`).get(id) as ProjectAliasRow
}

export function deleteProjectAlias(
  db: Db,
  aliasId: number,
  username: string,
  now: number = Date.now(),
): ProjectAliasRow | null {
  ensureProjectTreeSchema(db)
  const existing = db
    .prepare(`SELECT * FROM project_aliases WHERE id = ?`)
    .get(aliasId) as ProjectAliasRow | undefined
  if (!existing) return null
  db.prepare(`DELETE FROM project_aliases WHERE id = ?`).run(aliasId)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'delete_project_alias',
      target_type: 'project_alias',
      target_id: aliasId,
      summary: `删除项目别名 #${aliasId}：${existing.alias_name}`,
      snapshot: existing,
    },
    now,
  )
  return existing
}

function findTrackByNormalizedName(db: Db, projectName: string): ProjectTrackRow | undefined {
  const clean = asText(projectName)
  if (!clean) return undefined
  const exact = db
    .prepare(`SELECT * FROM project_tracks WHERE project_name = ? LIMIT 1`)
    .get(clean) as (ProjectTrackRow & { merged_into_project_id?: number | null }) | undefined
  if (exact) {
    if (exact.status === 'archived') return undefined
    if (exact.merged_into_project_id) {
      const activeId = resolveActiveProjectId(db, Number(exact.merged_into_project_id))
      if (activeId) return db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(activeId) as ProjectTrackRow | undefined
    }
    return exact
  }
  const targetNorm = normalizeName(clean)
  if (!targetNorm) return undefined
  const aliasMap = buildAliasToActiveProjectMap(db)
  const aliasTarget = aliasMap.get(targetNorm)
  if (aliasTarget) {
    return db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(aliasTarget) as ProjectTrackRow | undefined
  }
  const rows = db
    .prepare(`SELECT * FROM project_tracks WHERE COALESCE(status, 'active') != 'archived' ORDER BY updated_at DESC, id DESC LIMIT 500`)
    .all() as Array<ProjectTrackRow & { merged_into_project_id?: number | null }>
  for (const r of rows) {
    if (normalizeName(r.project_name) === targetNorm) {
      if (r.merged_into_project_id) {
        const activeId = resolveActiveProjectId(db, Number(r.merged_into_project_id))
        if (activeId) return db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(activeId) as ProjectTrackRow | undefined
      }
      return r
    }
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
    const activeId = resolveActiveProjectId(db, rawPid)
    if (!activeId) throw new Error(`指定的项目 #${rawPid} 不存在`)
    track = db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(activeId) as ProjectTrackRow | undefined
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
  const specNorm = normalizeName(specialty)
  const subcontractType = normalizeSubcontractType(input.subcontract_type ?? input.subcontractType)
  const agreementType = normalizeAgreementType(input.agreement_type ?? input.agreementType)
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
        `SELECT id, party_name, specialty, round_no FROM project_quote_entries
         WHERE project_id = ? AND side = ?
         ORDER BY round_no ASC, id ASC`,
      )
      .all(track!.id, side) as Array<{ id: number; party_name: string; specialty: string; round_no: number }>
    const sameParty = siblings.filter(
      (s) => normalizeName(s.party_name) === partyNorm && normalizeName(s.specialty) === specNorm,
    )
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
           project_id, side, kind, party_name, specialty, subcontract_type, agreement_type, round_no, amount,
           cycle_days, period_text, tax_note, is_final, parent_entry_id,
           source_ref, note, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        track!.id,
        side,
        kindRaw,
        partyName,
        specialty,
        subcontractType,
        agreementType,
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
    const sideLabel = side === 'client' ? '甲方' : subcontractType === 'individual' ? '委外人员' : '分包'
    writeAuditLog(
      db,
      {
        username: username || 'system',
        action: 'create_project_quote_entry',
        target_type: 'project_quote_entry',
        target_id: id,
        summary: `项目「${track!.project_name}」新增${sideLabel}${kindLabel}（${partyName}${specialty ? `·${specialty}` : ''} R${roundNo}）：${amount}`,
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
  const subcontractType =
    has('subcontract_type') || has('subcontractType')
      ? normalizeSubcontractType(patch.subcontract_type ?? patch.subcontractType)
      : normalizeSubcontractType(existing.subcontract_type)
  const agreementType =
    has('agreement_type') || has('agreementType')
      ? normalizeAgreementType(patch.agreement_type ?? patch.agreementType)
      : normalizeAgreementType(existing.agreement_type)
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
      const specNorm = normalizeName(specialty)
      const siblings = db
        .prepare(`SELECT id, party_name, specialty FROM project_quote_entries WHERE project_id = ? AND side = ? AND id != ?`)
        .all(existing.project_id, existing.side, entryId) as Array<{ id: number; party_name: string; specialty: string }>
      for (const s of siblings) {
        if (normalizeName(s.party_name) === partyNorm && normalizeName(s.specialty) === specNorm) {
          db.prepare(`UPDATE project_quote_entries SET is_final = 0 WHERE id = ?`).run(s.id)
        }
      }
    }
    db.prepare(
      `UPDATE project_quote_entries
       SET kind = ?, party_name = ?, specialty = ?, subcontract_type = ?, agreement_type = ?,
           amount = ?, cycle_days = ?, period_text = ?, tax_note = ?, is_final = ?, source_ref = ?, note = ?
       WHERE id = ?`,
    ).run(
      kind,
      partyName,
      specialty,
      subcontractType,
      agreementType,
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

function recomputePartyRounds(db: Db, projectId: number, side: QuoteEntrySide): void {
  const rows = db
    .prepare(
      `SELECT id, party_name, specialty, created_at FROM project_quote_entries
       WHERE project_id = ? AND side = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(projectId, side) as Array<{ id: number; party_name: string; specialty: string; created_at: number }>
  const grouped = new Map<string, Array<{ id: number }>>()
  for (const r of rows) {
    const k = makeSubGroupKey(r.party_name, r.specialty, r.id)
    const arr = grouped.get(k) ?? []
    arr.push({ id: Number(r.id) })
    grouped.set(k, arr)
  }
  const upd = db.prepare(`UPDATE project_quote_entries SET round_no = ?, parent_entry_id = ? WHERE id = ?`)
  for (const arr of grouped.values()) {
    let prevId: number | null = null
    for (let i = 0; i < arr.length; i++) {
      upd.run(i + 1, prevId, arr[i].id)
      prevId = arr[i].id
    }
  }
}

export interface SuggestProjectsInput {
  projectName?: string
  partyName?: string
  note?: string
  excludeProjectId?: number
  limit?: number
}

export function suggestProjectsForText(
  db: Db,
  user: AuthUser,
  input: SuggestProjectsInput,
): ProjectSuggestion[] {
  ensureProjectTreeSchema(db)
  const isAdmin = isActiveAdmin(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const canViewAllQuotes = isAdmin || hasFeature(user, 'can_view_all_quotes')
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))

  const rawName = asText(input.projectName)
  const rawParty = asText(input.partyName)
  const rawNote = asText(input.note)
  const normQ = normalizeName(rawName)
  const normQStripped = stripProjectNoise(rawName)
  const normQAll = stripAllQuoteNoise(rawName)
  const qRegions = extractRegionTokens(`${rawName} ${rawNote}`)
  const qBigrams = extractMeaningfulBigrams(rawName)
  const qPartyTokens = splitPartyTokens(rawParty)
  const normNote = normalizeName(rawNote)
  const excludeId = input.excludeProjectId && input.excludeProjectId > 0 ? Number(input.excludeProjectId) : 0
  if (!normQ && qPartyTokens.length === 0 && !normNote) return []

  const tracks = db
    .prepare(
      `SELECT id, project_name, client_name, department_id, updated_at
       FROM project_tracks
       WHERE merged_into_project_id IS NULL AND COALESCE(status, 'active') != 'archived'
       ORDER BY updated_at DESC, id DESC LIMIT 500`,
    )
    .all() as Array<{ id: number; project_name: string; client_name: string; department_id: number | null; updated_at: number }>

  const aliasesByProj = new Map<number, string[]>()
  const aliasRows = db
    .prepare(`SELECT project_id, alias_name FROM project_aliases ORDER BY id ASC`)
    .all() as Array<{ project_id: number; alias_name: string }>
  for (const a of aliasRows) {
    const arr = aliasesByProj.get(Number(a.project_id)) ?? []
    arr.push(a.alias_name)
    aliasesByProj.set(Number(a.project_id), arr)
  }

  const partiesByProj = new Map<number, Set<string>>()
  const addParty = (pid: number, raw: string) => {
    const s = asText(raw)
    if (!s || s === '甲方' || s === '未指定分包') return
    const set = partiesByProj.get(pid) ?? new Set<string>()
    set.add(s)
    partiesByProj.set(pid, set)
  }
  const entryParties = db
    .prepare(`SELECT project_id, side, party_name, created_by FROM project_quote_entries LIMIT 1500`)
    .all() as Array<{ project_id: number; side: string; party_name: string; created_by: string }>
  for (const ep of entryParties) {
    if (ep.side === 'subcontract' && !canViewFinance) continue
    if (ep.side === 'client' && !canViewAllQuotes && ep.created_by !== user.username) continue
    addParty(Number(ep.project_id), ep.party_name)
  }
  if (canViewFinance) {
    const cParties = db
      .prepare(`SELECT project_id, customer_name FROM contracts WHERE project_id IS NOT NULL`)
      .all() as Array<{ project_id: number; customer_name: string }>
    for (const cp of cParties) addParty(Number(cp.project_id), cp.customer_name)
    const sParties = db
      .prepare(`SELECT project_id, vendor_name FROM contract_subcontracts WHERE project_id IS NOT NULL`)
      .all() as Array<{ project_id: number; vendor_name: string }>
    for (const sp of sParties) addParty(Number(sp.project_id), sp.vendor_name)
  }

  const now = Date.now()
  const ranked: Array<ProjectSuggestion & { updated_at: number }> = []

  for (const t of tracks) {
    const pid = Number(t.id)
    if (excludeId && pid === excludeId) continue
    if (!isAccessibleDeptId(allowedDeptIds, t.department_id, isAdmin)) continue

    let score = 0
    const reasons: string[] = []
    const normP = normalizeName(t.project_name)
    const normPStripped = stripProjectNoise(t.project_name)
    const normPAll = stripAllQuoteNoise(t.project_name)

    if (normQ && normP) {
      if (normQ === normP) {
        score += 200
        reasons.push('项目名称完全一致')
      } else if (normQ.includes(normP) || normP.includes(normQ)) {
        if (Math.min(normQ.length, normP.length) >= 3) {
          score += 105
          reasons.push('名称直接包含')
        }
      } else if (normQStripped.length >= 3 && normPStripped.length >= 3 && (normQStripped === normPStripped || normQStripped.includes(normPStripped) || normPStripped.includes(normQStripped))) {
        score += 80
        reasons.push('核心名称高度一致')
      }
      if (score < 105) {
        const lcp = longestCommonPrefix(normQAll, normPAll)
        if (lcp.length >= 4) {
          score += Math.min(72, 30 + lcp.length * 6)
          reasons.push(`共同前缀「${lcp.slice(0, 12)}」`)
        }
        const pRegions = extractRegionTokens(t.project_name)
        const sharedRegions = qRegions.filter((r) => pRegions.includes(r))
        if (sharedRegions.length > 0) {
          score += Math.min(40, sharedRegions.length * 14)
          if (!reasons.some((x) => x.startsWith('共同前缀'))) {
            reasons.push(`同地区「${sharedRegions.slice(0, 3).join('、')}」`)
          }
        }
        const pBigrams = extractMeaningfulBigrams(t.project_name)
        let sharedBg = 0
        const hitSamples: string[] = []
        for (const bg of qBigrams) {
          if (pBigrams.has(bg)) {
            sharedBg++
            if (hitSamples.length < 3 && !lcp.includes(bg)) hitSamples.push(bg)
          }
        }
        if (sharedBg > 0) {
          const overlapBonus = Math.min(36, sharedBg * 4)
          score += overlapBonus
          if (reasons.length === 0 && hitSamples.length > 0) {
            reasons.push(`关键词重合「${hitSamples.join('、')}」`)
          }
        }
        if (rawName.includes('建设项目') && t.project_name.includes('建设项目')) {
          score += 6
        }
      }
    }

    // 别名命中
    const aliases = aliasesByProj.get(pid) ?? []
    for (const al of aliases) {
      const normAl = normalizeName(al)
      if (!normAl) continue
      if (normQ && normQ === normAl) {
        score += 185
        reasons.push(`命中别名「${al}」`)
        break
      }
      if (normQ && (normQ.includes(normAl) || normAl.includes(normQ)) && Math.min(normQ.length, normAl.length) >= 3) {
        score += 95
        reasons.push(`包含别名「${al}」`)
        break
      }
      if (normNote && normNote.includes(normAl) && normAl.length >= 3) {
        score += 60
        reasons.push(`备注提及别名「${al}」`)
        break
      }
    }

    // 备注提及项目名称或同地区
    if (normNote && normP.length >= 3) {
      if (normNote.includes(normP)) {
        score += 75
        reasons.push('备注直接提及该项目')
      } else if (normPStripped.length >= 4 && normNote.includes(normPStripped)) {
        score += 55
        reasons.push('备注提及核心名称')
      } else if (!normQ && qRegions.length > 0) {
        const pRegions = extractRegionTokens(t.project_name)
        const sharedRegions = qRegions.filter((r) => pRegions.includes(r))
        if (sharedRegions.length > 0) {
          score += Math.min(44, sharedRegions.length * 16)
          reasons.push(`备注同地区「${sharedRegions.slice(0, 3).join('、')}」`)
        }
      }
    }

    // 往来方/客户/分包商重合
    if (qPartyTokens.length > 0) {
      const candidateParties = new Set<string>([t.client_name, ...(partiesByProj.get(pid) ?? [])])
      let matchedParty = ''
      for (const cp of candidateParties) {
        const cpNorm = normalizeName(cp)
        if (!cpNorm || cpNorm.length < 2) continue
        for (const qp of qPartyTokens) {
          if (qp === cpNorm || (Math.min(qp.length, cpNorm.length) >= 2 && (qp.includes(cpNorm) || cpNorm.includes(qp)))) {
            matchedParty = cp
            break
          }
        }
        if (matchedParty) break
      }
      if (matchedParty) {
        score += 38
        reasons.push(`往来方重合「${matchedParty}」`)
      }
    }

    if (score < 20) continue
    const ageMs = Math.max(0, now - Number(t.updated_at || 0))
    if (ageMs < 7 * 86_400_000) score += 6
    else if (ageMs < 30 * 86_400_000) score += 3
    else if (ageMs < 90 * 86_400_000) score += 1

    ranked.push({
      project_id: pid,
      project_name: t.project_name,
      client_name: t.client_name,
      score,
      reasons: reasons.slice(0, 3),
      updated_at: Number(t.updated_at || 0),
    })
  }

  ranked.sort((a, b) => b.score - a.score || b.updated_at - a.updated_at)
  const limit = Math.max(1, Math.min(20, Math.floor(Number(input.limit) || 5)))
  return ranked.slice(0, limit).map(({ updated_at: _u, ...rest }) => rest)
}

export interface MergeSubprojectInput {
  parentProjectId: number
  sourceProjectId?: number | null
  sourceQuoteId?: number | null
  partyName?: string
  specialty?: string
  subcontractType?: SubcontractType | string
  agreementType?: AgreementType | string
  note?: string
}

export interface MergeSubprojectResult {
  parent_project_id: number
  parent_project_name: string
  merged_project_id: number | null
  merged_quote_id: number | null
  moved_entries: number
  copied_quotes: number
  reparented_contracts: number
  reparented_subcontracts: number
  reparented_invoices: number
  reparented_changes: number
  alias_added: string
  already_merged: boolean
}

export function mergeSubprojectIntoParent(
  db: Db,
  user: AuthUser,
  input: MergeSubprojectInput,
  now: number = Date.now(),
): MergeSubprojectResult {
  ensureProjectTreeSchema(db)
  const parentId = Number(input.parentProjectId)
  const sourcePid = Number(input.sourceProjectId || 0)
  const sourceQid = Number(input.sourceQuoteId || 0)
  if (!Number.isInteger(parentId) || parentId <= 0) throw new Error('必须指定有效的目标主项目')
  if ((!Number.isInteger(sourcePid) || sourcePid <= 0) && (!Number.isInteger(sourceQid) || sourceQid <= 0)) {
    throw new Error('必须指定待并入的子项目或报价记录')
  }
  if (sourcePid > 0 && sourcePid === parentId) throw new Error('不能把项目并入它自身')

  const parent = db
    .prepare(`SELECT * FROM project_tracks WHERE id = ?`)
    .get(parentId) as (ProjectTrackRow & { merged_into_project_id?: number | null }) | undefined
  if (!parent) throw new Error(`目标主项目 #${parentId} 不存在`)
  if (parent.merged_into_project_id) throw new Error(`目标主项目「${parent.project_name}」已被合并归档，请改为并入其主项目`)

  const partyOverride = asText(input.partyName)
  const specOverride = asText(input.specialty)
  const hasSubTypeOverride = input.subcontractType !== undefined && asText(input.subcontractType) !== ''
  const subTypeOverride = hasSubTypeOverride ? normalizeSubcontractType(input.subcontractType) : null
  const hasAgreeOverride = input.agreementType !== undefined && asText(input.agreementType) !== ''
  const agreeOverride = hasAgreeOverride ? normalizeAgreementType(input.agreementType) : null
  const noteOverride = asText(input.note)

  const copyQuoteAsSubEntry = (quote: any, fallbackParty: string): boolean => {
    const qid = Number(quote.id)
    const existsByOrigin = db
      .prepare(`SELECT id FROM project_quote_entries WHERE project_id = ? AND origin_quote_id = ? LIMIT 1`)
      .get(parentId, qid) as { id: number } | undefined
    const party = partyOverride || asText(quote.customer_name) || fallbackParty || '未指定分包'
    const amount = round2(Number(quote.amount || 0))
    const srcRef = asText(quote.source_ref) || `quote:${qid}`
    const noteText = [asText(quote.project_or_product), asText(quote.note), noteOverride].filter(Boolean).join('；')
    db.prepare(`UPDATE quotes SET project_id = ?, quote_side = 'subcontract' WHERE id = ?`).run(parentId, qid)
    if (existsByOrigin) return false
    const dupByContent = db
      .prepare(
        `SELECT id FROM project_quote_entries
         WHERE project_id = ? AND side = 'subcontract' AND party_name = ? AND amount = ? AND source_ref = ?
         LIMIT 1`,
      )
      .get(parentId, party, amount, srcRef) as { id: number } | undefined
    if (dupByContent) {
      db.prepare(`UPDATE project_quote_entries SET origin_quote_id = ? WHERE id = ?`).run(qid, dupByContent.id)
      return false
    }
    const partyNorm = normalizeName(party)
    const specNorm = normalizeName(specOverride)
    const siblings = db
      .prepare(`SELECT id, party_name, specialty, is_final FROM project_quote_entries WHERE project_id = ? AND side = 'subcontract'`)
      .all(parentId) as Array<{ id: number; party_name: string; specialty: string; is_final: number }>
    const hasFinal = siblings.some(
      (s) =>
        normalizeName(s.party_name) === partyNorm &&
        normalizeName(s.specialty) === specNorm &&
        Number(s.is_final) === 1,
    )
    db.prepare(
      `INSERT INTO project_quote_entries (
         project_id, side, kind, party_name, specialty, subcontract_type, agreement_type, round_no, amount,
         cycle_days, period_text, tax_note, is_final, parent_entry_id,
         source_ref, note, created_by, created_at, origin_quote_id
       ) VALUES (?, 'subcontract', 'quote', ?, ?, ?, ?, 1, ?, NULL, '', ?, ?, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      parentId,
      party,
      specOverride,
      subTypeOverride ?? 'company',
      agreeOverride ?? 'none',
      amount,
      asText(quote.tax_note),
      hasFinal ? 0 : 1,
      srcRef,
      noteText,
      asText(quote.created_by) || user.username,
      Number(quote.created_at || now),
      qid,
    )
    return true
  }

  const tx = db.transaction((): MergeSubprojectResult => {
    let movedEntries = 0
    let copiedQuotes = 0
    let reparentedContracts = 0
    let reparentedSubcontracts = 0
    let reparentedInvoices = 0
    let reparentedChanges = 0
    let aliasAdded = ''
    let alreadyMerged = false

    if (sourcePid > 0) {
      const source = db
        .prepare(`SELECT * FROM project_tracks WHERE id = ?`)
        .get(sourcePid) as (ProjectTrackRow & { merged_into_project_id?: number | null }) | undefined
      if (!source) throw new Error(`待并入的子项目 #${sourcePid} 不存在`)
      if (Number(source.merged_into_project_id || 0) === parentId) {
        alreadyMerged = true
      } else if (source.merged_into_project_id) {
        throw new Error(`项目「${source.project_name}」已并入其他主项目 (#${source.merged_into_project_id})`)
      } else {
        const parentExisting = db
          .prepare(`SELECT id, party_name, specialty FROM project_quote_entries WHERE project_id = ? AND side = 'subcontract'`)
          .all(parentId) as Array<{ id: number; party_name: string; specialty: string }>
        const parentSpecsByParty = new Map<string, Set<string>>()
        for (const pe of parentExisting) {
          const sn = normalizeName(pe.specialty)
          if (!sn) continue
          const pn = normalizeName(pe.party_name)
          const set = parentSpecsByParty.get(pn) ?? new Set<string>()
          set.add(sn)
          parentSpecsByParty.set(pn, set)
        }
        const srcNorm = normalizeName(source.project_name)
        const srcEntries = db
          .prepare(`SELECT * FROM project_quote_entries WHERE project_id = ? ORDER BY created_at ASC, id ASC`)
          .all(sourcePid) as ProjectQuoteEntryRow[]
        const touchedPartiesForSpec = new Set<string>()
        for (const e of srcEntries) {
          const nextParty =
            partyOverride && (!e.party_name || e.party_name === '甲方')
              ? partyOverride
              : !e.party_name || e.party_name === '甲方'
                ? source.client_name || source.project_name
                : e.party_name
          const nextSpec = specOverride && !e.specialty ? specOverride : e.specialty
          if (specOverride && !e.specialty) touchedPartiesForSpec.add(normalizeName(nextParty))
          const nextSubType = subTypeOverride ?? normalizeSubcontractType(e.subcontract_type)
          const nextAgree = agreeOverride ?? normalizeAgreementType(e.agreement_type)
          const nextNote = noteOverride
            ? [e.note, noteOverride].filter(Boolean).join('；')
            : e.note
          db.prepare(
            `UPDATE project_quote_entries
             SET project_id = ?, side = 'subcontract', party_name = ?, specialty = ?,
                 subcontract_type = ?, agreement_type = ?, note = ?
             WHERE id = ?`,
          ).run(parentId, nextParty, nextSpec, nextSubType, nextAgree, nextNote, e.id)
          movedEntries++
        }
        // 兼容历史未填专业的同对象主项目分包记录：仅当该对象在主项目无其他非空专业冲突时补齐为本次专业
        if (specOverride && touchedPartiesForSpec.size > 0) {
          const specNorm = normalizeName(specOverride)
          for (const pe of parentExisting) {
            const pn = normalizeName(pe.party_name)
            if (!touchedPartiesForSpec.has(pn) || normalizeName(pe.specialty)) continue
            const existingSpecs = parentSpecsByParty.get(pn)
            if (!existingSpecs || (existingSpecs.size === 1 && existingSpecs.has(specNorm))) {
              db.prepare(`UPDATE project_quote_entries SET specialty = ? WHERE id = ?`).run(specOverride, pe.id)
            }
          }
        }

        const allQuotes = db
          .prepare(`SELECT * FROM quotes WHERE project_id = ? OR project_id IS NULL ORDER BY created_at ASC, id ASC`)
          .all(sourcePid) as any[]
        for (const q of allQuotes) {
          if (Number(q.project_id || 0) === sourcePid || normalizeName(q.project_or_product) === srcNorm) {
            if (copyQuoteAsSubEntry(q, source.client_name || source.project_name)) copiedQuotes++
          }
        }

        reparentedContracts = db
          .prepare(`UPDATE contracts SET project_id = ? WHERE project_id = ?`)
          .run(parentId, sourcePid).changes
        if (srcNorm) {
          const unlinkedContracts = db
            .prepare(`SELECT id, project_name FROM contracts WHERE project_id IS NULL OR project_id = 0`)
            .all() as Array<{ id: number; project_name: string }>
          for (const c of unlinkedContracts) {
            if (normalizeName(c.project_name) === srcNorm) {
              db.prepare(`UPDATE contracts SET project_id = ?, contract_side = 'subcontract' WHERE id = ?`).run(parentId, c.id)
              reparentedContracts++
            }
          }
        }
        reparentedSubcontracts = db
          .prepare(`UPDATE contract_subcontracts SET project_id = ? WHERE project_id = ?`)
          .run(parentId, sourcePid).changes
        reparentedInvoices = db
          .prepare(`UPDATE invoices SET project_id = ? WHERE project_id = ?`)
          .run(parentId, sourcePid).changes
        reparentedChanges = db
          .prepare(`UPDATE project_changes SET project_id = ? WHERE project_id = ?`)
          .run(parentId, sourcePid).changes

        const srcAliases = db
          .prepare(`SELECT alias_name, norm_alias, created_by, created_at FROM project_aliases WHERE project_id = ?`)
          .all(sourcePid) as Array<{ alias_name: string; norm_alias: string; created_by: string; created_at: number }>
        for (const a of srcAliases) {
          if (a.norm_alias === normalizeName(parent.project_name)) continue
          db.prepare(
            `INSERT OR IGNORE INTO project_aliases (project_id, alias_name, norm_alias, created_by, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(parentId, a.alias_name, a.norm_alias, a.created_by, a.created_at)
        }
        db.prepare(`DELETE FROM project_aliases WHERE project_id = ?`).run(sourcePid)

        const aliasRow = addProjectAlias(db, parentId, source.project_name, user.username, now)
        if (aliasRow) aliasAdded = aliasRow.alias_name

        db.prepare(`UPDATE project_tracks SET merged_into_project_id = ?, updated_at = ? WHERE id = ?`).run(
          parentId,
          now,
          sourcePid,
        )
        writeAuditLog(
          db,
          {
            username: user.username || 'system',
            action: 'merge_subproject_into_parent',
            target_type: 'project_track',
            target_id: parentId,
            summary: `将子项目「${source.project_name}」(#${sourcePid}) 并入主项目「${parent.project_name}」(#${parentId}) 为分包（迁移 ${movedEntries} 条报价记录，复制 ${copiedQuotes} 条报价）`,
          },
          now,
        )
      }
    }

    if (sourceQid > 0) {
      const quote = db.prepare(`SELECT * FROM quotes WHERE id = ?`).get(sourceQid) as any
      if (!quote) throw new Error(`待并入的报价记录 #${sourceQid} 不存在`)
      const alreadyLinked =
        Number(quote.project_id || 0) === parentId &&
        String(quote.quote_side || '') === 'subcontract' &&
        Boolean(
          db
            .prepare(`SELECT id FROM project_quote_entries WHERE project_id = ? AND origin_quote_id = ? LIMIT 1`)
            .get(parentId, sourceQid),
        )
      if (alreadyLinked) {
        alreadyMerged = sourcePid <= 0
      } else {
        if (copyQuoteAsSubEntry(quote, partyOverride)) copiedQuotes++
        if (asText(quote.project_or_product)) {
          const al = addProjectAlias(db, parentId, quote.project_or_product, user.username, now)
          if (al && !aliasAdded) aliasAdded = al.alias_name
        }
        writeAuditLog(
          db,
          {
            username: user.username || 'system',
            action: 'merge_quote_as_subcontract',
            target_type: 'project_track',
            target_id: parentId,
            summary: `将报价「${quote.project_or_product}」(#${sourceQid}，${quote.customer_name}) 并入主项目「${parent.project_name}」(#${parentId}) 为分包`,
          },
          now,
        )
      }
    }

    recomputePartyRounds(db, parentId, 'subcontract')
    db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, parentId)
    return {
      parent_project_id: parentId,
      parent_project_name: parent.project_name,
      merged_project_id: sourcePid > 0 ? sourcePid : null,
      merged_quote_id: sourceQid > 0 ? sourceQid : null,
      moved_entries: movedEntries,
      copied_quotes: copiedQuotes,
      reparented_contracts: reparentedContracts,
      reparented_subcontracts: reparentedSubcontracts,
      reparented_invoices: reparentedInvoices,
      reparented_changes: reparentedChanges,
      alias_added: aliasAdded,
      already_merged: alreadyMerged,
    }
  })

  return tx()
}

export interface UnlinkedFinanceRecords {
  contracts: Array<{
    id: number
    record_type: 'contract'
    contract_no: string
    customer_name: string
    project_name: string
    contract_side: 'client' | 'subcontract'
    total_amount: number
    sign_date: string
    note: string
    source_ref: string
    suggested_projects: ProjectSuggestion[]
  }>
  subcontracts: Array<{
    id: number
    record_type: 'subcontract'
    contract_id: number
    vendor_name: string
    specialty: string
    subcontract_amount: number
    invoiced_amount: number
    contract_project_name: string
    note: string
    suggested_projects: ProjectSuggestion[]
  }>
  invoices: Array<{
    id: number
    record_type: 'invoice'
    contract_id: number | null
    invoice_no: string
    issuer_entity: string
    buyer_name: string
    amount: number
    issue_date: string
    status: string
    invoice_side: 'output' | 'input'
    note: string
    source_ref: string
    suggested_projects: ProjectSuggestion[]
  }>
  active_projects: Array<{ project_id: number; project_name: string; client_name: string }>
  total: number
}

export function listUnlinkedFinanceRecords(db: Db, user: AuthUser): UnlinkedFinanceRecords {
  ensureProjectTreeSchema(db)
  if (!hasFeature(user, 'can_view_finance')) {
    return { contracts: [], subcontracts: [], invoices: [], active_projects: [], total: 0 }
  }
  const isAdmin = isActiveAdmin(user)
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))

  const activeProjects = (
    db
      .prepare(
        `SELECT id, project_name, client_name, department_id
         FROM project_tracks
         WHERE merged_into_project_id IS NULL AND COALESCE(status, 'active') != 'archived'
         ORDER BY updated_at DESC, id DESC LIMIT 300`,
      )
      .all() as Array<{ id: number; project_name: string; client_name: string; department_id: number | null }>
  )
    .filter((p) => isAccessibleDeptId(allowedDeptIds, p.department_id, isAdmin))
    .map((p) => ({ project_id: Number(p.id), project_name: p.project_name, client_name: p.client_name }))

  const activeMap = new Map(activeProjects.map((p) => [p.project_id, p]))

  const rawContracts = db
    .prepare(
      `SELECT id, contract_no, customer_name, project_name, contract_side, total_amount, sign_date, note, source_ref
       FROM contracts
       WHERE project_id IS NULL OR project_id = 0
       ORDER BY created_at DESC, id DESC LIMIT 200`,
    )
    .all() as any[]
  const contracts = rawContracts.map((c) => ({
    id: Number(c.id),
    record_type: 'contract' as const,
    contract_no: asText(c.contract_no),
    customer_name: asText(c.customer_name),
    project_name: asText(c.project_name),
    contract_side: (c.contract_side === 'subcontract' ? 'subcontract' : 'client') as 'client' | 'subcontract',
    total_amount: round2(Number(c.total_amount || 0)),
    sign_date: asText(c.sign_date),
    note: asText(c.note),
    source_ref: asText(c.source_ref),
    suggested_projects: suggestProjectsForText(db, user, {
      projectName: asText(c.project_name),
      partyName: asText(c.customer_name),
      note: asText(c.note),
      limit: 3,
    }),
  }))

  const rawSubs = db
    .prepare(
      `SELECT s.id, s.contract_id, s.vendor_name, s.specialty, s.subcontract_amount, s.invoiced_amount, s.note,
              c.project_name AS contract_project_name, c.project_id AS contract_project_id
       FROM contract_subcontracts s
       JOIN contracts c ON c.id = s.contract_id
       WHERE s.project_id IS NULL OR s.project_id = 0
       ORDER BY s.updated_at DESC, s.id DESC LIMIT 200`,
    )
    .all() as any[]
  const subcontracts = rawSubs.map((s) => {
    const suggested = suggestProjectsForText(db, user, {
      projectName: asText(s.contract_project_name),
      partyName: asText(s.vendor_name),
      note: `${asText(s.specialty)} ${asText(s.note)}`,
      limit: 3,
    })
    const parentPid = s.contract_project_id ? resolveActiveProjectId(db, Number(s.contract_project_id)) : null
    if (parentPid && activeMap.has(parentPid) && !suggested.some((x) => x.project_id === parentPid)) {
      const p = activeMap.get(parentPid)!
      suggested.unshift({
        project_id: p.project_id,
        project_name: p.project_name,
        client_name: p.client_name,
        score: 220,
        reasons: ['关联合同所属项目'],
      })
    }
    return {
      id: Number(s.id),
      record_type: 'subcontract' as const,
      contract_id: Number(s.contract_id),
      vendor_name: asText(s.vendor_name),
      specialty: asText(s.specialty),
      subcontract_amount: round2(Number(s.subcontract_amount || 0)),
      invoiced_amount: round2(Number(s.invoiced_amount || 0)),
      contract_project_name: asText(s.contract_project_name),
      note: asText(s.note),
      suggested_projects: suggested.slice(0, 3),
    }
  })

  const rawInvoices = db
    .prepare(
      `SELECT i.id, i.contract_id, i.invoice_no, i.issuer_entity, i.buyer_name, i.amount, i.issue_date, i.status,
              i.invoice_side, i.note, i.source_ref, c.project_id AS contract_project_id
       FROM invoices i
       LEFT JOIN contracts c ON c.id = i.contract_id
       WHERE i.project_id IS NULL OR i.project_id = 0
       ORDER BY i.issue_date DESC, i.id DESC LIMIT 200`,
    )
    .all() as any[]
  const invoices = rawInvoices.map((inv) => {
    const partyHint = [asText(inv.buyer_name), asText(inv.issuer_entity)].filter(Boolean).join(' ')
    const suggested = suggestProjectsForText(db, user, {
      projectName: '',
      partyName: partyHint,
      note: asText(inv.note),
      limit: 3,
    })
    const parentPid = inv.contract_project_id ? resolveActiveProjectId(db, Number(inv.contract_project_id)) : null
    if (parentPid && activeMap.has(parentPid) && !suggested.some((x) => x.project_id === parentPid)) {
      const p = activeMap.get(parentPid)!
      suggested.unshift({
        project_id: p.project_id,
        project_name: p.project_name,
        client_name: p.client_name,
        score: 220,
        reasons: ['关联合同所属项目'],
      })
    }
    return {
      id: Number(inv.id),
      record_type: 'invoice' as const,
      contract_id: inv.contract_id ? Number(inv.contract_id) : null,
      invoice_no: asText(inv.invoice_no),
      issuer_entity: asText(inv.issuer_entity),
      buyer_name: asText(inv.buyer_name),
      amount: round2(Number(inv.amount || 0)),
      issue_date: asText(inv.issue_date),
      status: asText(inv.status) || 'valid',
      invoice_side: (inv.invoice_side === 'input' ? 'input' : 'output') as 'output' | 'input',
      note: asText(inv.note),
      source_ref: asText(inv.source_ref),
      suggested_projects: suggested.slice(0, 3),
    }
  })

  return {
    contracts,
    subcontracts,
    invoices,
    active_projects: activeProjects,
    total: contracts.length + subcontracts.length + invoices.length,
  }
}

export interface LinkFinanceRecordInput {
  recordType: 'contract' | 'subcontract' | 'invoice'
  recordId: number
  projectId: number
  side?: string
  subcontractId?: number | null
  aliasName?: string
}

export function linkFinanceRecordToProject(
  db: Db,
  user: AuthUser,
  input: LinkFinanceRecordInput,
  now: number = Date.now(),
): { record_type: string; record_id: number; project_id: number; side: string; alias_added: string } {
  ensureProjectTreeSchema(db)
  const recordType = input.recordType
  if (recordType !== 'contract' && recordType !== 'subcontract' && recordType !== 'invoice') {
    throw new Error('无效的业务单据类型（仅支持 contract、subcontract 或 invoice）')
  }
  const recordId = Number(input.recordId)
  if (!Number.isInteger(recordId) || recordId <= 0) throw new Error('无效的单据编号')
  const activePid = resolveActiveProjectId(db, Number(input.projectId))
  if (!activePid) throw new Error(`指定的项目 #${input.projectId} 不存在`)
  const proj = db.prepare(`SELECT id, project_name FROM project_tracks WHERE id = ?`).get(activePid) as {
    id: number
    project_name: string
  }

  const tx = db.transaction(() => {
    let side = ''
    let aliasAdded = ''
    if (recordType === 'contract') {
      const row = db.prepare(`SELECT id, project_name FROM contracts WHERE id = ?`).get(recordId) as
        | { id: number; project_name: string }
        | undefined
      if (!row) throw new Error(`合同 #${recordId} 不存在`)
      side = input.side === 'subcontract' ? 'subcontract' : 'client'
      db.prepare(`UPDATE contracts SET project_id = ?, contract_side = ? WHERE id = ?`).run(activePid, side, recordId)
      const aliasCandidate = asText(input.aliasName)
      if (aliasCandidate) {
        const al = addProjectAlias(db, activePid, aliasCandidate, user.username, now)
        if (al) aliasAdded = al.alias_name
      }
    } else if (recordType === 'subcontract') {
      const row = db.prepare(`SELECT id FROM contract_subcontracts WHERE id = ?`).get(recordId) as
        | { id: number }
        | undefined
      if (!row) throw new Error(`分包合同 #${recordId} 不存在`)
      side = 'subcontract'
      db.prepare(`UPDATE contract_subcontracts SET project_id = ?, updated_at = ? WHERE id = ?`).run(activePid, now, recordId)
      const aliasCandidate = asText(input.aliasName)
      if (aliasCandidate) {
        const al = addProjectAlias(db, activePid, aliasCandidate, user.username, now)
        if (al) aliasAdded = al.alias_name
      }
    } else {
      const row = db.prepare(`SELECT id FROM invoices WHERE id = ?`).get(recordId) as { id: number } | undefined
      if (!row) throw new Error(`发票 #${recordId} 不存在`)
      side = input.side === 'input' ? 'input' : 'output'
      const rawSubId = input.subcontractId ? Number(input.subcontractId) : null
      let subId: number | null = null
      if (rawSubId && Number.isInteger(rawSubId) && rawSubId > 0) {
        const subRow = db.prepare(`SELECT id FROM contract_subcontracts WHERE id = ?`).get(rawSubId)
        if (!subRow) throw new Error(`指定的分包记录 #${rawSubId} 不存在`)
        subId = rawSubId
      }
      db.prepare(`UPDATE invoices SET project_id = ?, invoice_side = ?, subcontract_id = ? WHERE id = ?`).run(
        activePid,
        side,
        subId,
        recordId,
      )
      const aliasCandidate = asText(input.aliasName)
      if (aliasCandidate) {
        const al = addProjectAlias(db, activePid, aliasCandidate, user.username, now)
        if (al) aliasAdded = al.alias_name
      }
    }
    db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, activePid)
    writeAuditLog(
      db,
      {
        username: user.username || 'system',
        action: 'link_finance_record',
        target_type: recordType,
        target_id: recordId,
        summary: `将${recordType === 'contract' ? '合同' : recordType === 'subcontract' ? '分包合同' : '发票'} #${recordId}（${side}）关联到项目「${proj.project_name}」(#${activePid})`,
      },
      now,
    )
    return { record_type: recordType, record_id: recordId, project_id: activePid, side, alias_added: aliasAdded }
  })

  return tx()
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

  type MatchSrc = 'project_track' | 'entry' | 'quote' | 'subcontract' | 'pending_draft' | 'alias' | 'suggest'
  interface Candidate {
    project_id: number
    project_name: string
    client_name: string
    sources: Set<MatchSrc>
    latest_at: number
    quote_ids: Set<number>
    sub_ids: Set<number>
    draft_ids: Set<number>
    bonus: number
  }

  const map = new Map<string, Candidate>()
  const activeTracksById = new Map<number, { project_name: string; client_name: string; updated_at: number }>()
  const upsert = (
    name: string,
    source: MatchSrc,
    meta: { projectId?: number; clientName?: string; ts?: number; quoteId?: number; subId?: number; draftId?: number; bonus?: number } = {},
  ): void => {
    let resolvedPid = meta.projectId ? resolveActiveProjectId(db, meta.projectId) || 0 : 0
    let resolvedName = asText(name)
    let resolvedClient = asText(meta.clientName)
    if (resolvedPid > 0 && activeTracksById.has(resolvedPid)) {
      const parent = activeTracksById.get(resolvedPid)!
      resolvedName = parent.project_name
      if (!resolvedClient) resolvedClient = parent.client_name
    }
    const key = resolvedPid > 0 ? `pid:${resolvedPid}` : normalizeName(resolvedName)
    if (!key || key.length < 2) return
    let cur = map.get(key)
    if (!cur) {
      cur = {
        project_id: resolvedPid,
        project_name: resolvedName,
        client_name: resolvedClient,
        sources: new Set(),
        latest_at: Number(meta.ts || 0),
        quote_ids: new Set(),
        sub_ids: new Set(),
        draft_ids: new Set(),
        bonus: Number(meta.bonus || 0),
      }
      map.set(key, cur)
    } else {
      if (!cur.project_id && resolvedPid) cur.project_id = resolvedPid
      if (!cur.client_name && resolvedClient) cur.client_name = resolvedClient
      if (Number(meta.ts || 0) > cur.latest_at) cur.latest_at = Number(meta.ts || 0)
      cur.bonus = Math.max(cur.bonus, Number(meta.bonus || 0))
    }
    cur.sources.add(source)
    if (meta.quoteId) cur.quote_ids.add(meta.quoteId)
    if (meta.subId) cur.sub_ids.add(meta.subId)
    if (meta.draftId) cur.draft_ids.add(meta.draftId)
  }

  const archivedNormNames = new Set<string>(
    (
      db
        .prepare(`SELECT project_name FROM project_tracks WHERE status = 'archived'`)
        .all() as Array<{ project_name: string }>
    )
      .map((r) => normalizeName(r.project_name))
      .filter(Boolean),
  )

  // 1) active project_tracks（排除已并入子项目及已归档项目）
  const tracks = db
    .prepare(
      `SELECT id, project_name, client_name, department_id, updated_at
       FROM project_tracks
       WHERE merged_into_project_id IS NULL AND COALESCE(status, 'active') != 'archived'
       ORDER BY updated_at DESC LIMIT 500`,
    )
    .all() as Array<{ id: number; project_name: string; client_name: string; department_id: number | null; updated_at: number }>
  for (const t of tracks) {
    if (!isAccessibleDeptId(allowedDeptIds, t.department_id, isAdmin)) continue
    activeTracksById.set(Number(t.id), { project_name: t.project_name, client_name: t.client_name, updated_at: Number(t.updated_at || 0) })
    upsert(t.project_name, 'project_track', {
      projectId: Number(t.id),
      clientName: t.client_name,
      ts: Number(t.updated_at || 0),
    })
  }

  // 1b) project_aliases（命中别名直接映射回活跃主项目）
  const aliasRows = db
    .prepare(`SELECT project_id, alias_name, norm_alias, created_at FROM project_aliases ORDER BY id ASC`)
    .all() as Array<{ project_id: number; alias_name: string; norm_alias: string; created_at: number }>
  for (const a of aliasRows) {
    const activePid = resolveActiveProjectId(db, Number(a.project_id))
    if (!activePid || !activeTracksById.has(activePid)) continue
    const normAl = asText(a.norm_alias)
    const strippedAl = stripProjectNoise(a.alias_name)
    if (
      (normAl.length >= 2 && normText.includes(normAl)) ||
      (strippedAl.length >= 3 && normText.includes(strippedAl)) ||
      (normTextStripped.length >= 3 && normAl.includes(normTextStripped))
    ) {
      const parent = activeTracksById.get(activePid)!
      upsert(parent.project_name, 'alias', {
        projectId: activePid,
        clientName: parent.client_name,
        ts: Math.max(parent.updated_at, Number(a.created_at || 0)),
        bonus: normText.includes(normAl) ? 140 : 90,
      })
    }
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
    const activePid = resolveActiveProjectId(db, Number(e.project_id))
    if (!activePid || !activeTracksById.has(activePid)) continue
    const parent = activeTracksById.get(activePid)!
    upsert(parent.project_name, 'entry', {
      projectId: activePid,
      clientName: parent.client_name,
      ts: Number(e.created_at || 0),
    })
  }

  // 3) quotes（遵守行级隔离；若已挂接 project_id 则映射回主项目）
  const quotes = listQuotes(db, user, { limit: 500 }) as Array<any>
  for (const q of quotes) {
    if (q.project_id && Number(q.project_id) > 0) {
      const qPid = resolveActiveProjectId(db, Number(q.project_id))
      if (!qPid || !activeTracksById.has(qPid)) continue
      if (q.quote_side === 'subcontract' && !canViewFinance) continue
      const parent = activeTracksById.get(qPid)!
      upsert(parent.project_name, 'quote', {
        projectId: qPid,
        clientName: parent.client_name,
        ts: Number(q.created_at || 0),
        quoteId: Number(q.id),
      })
      continue
    }
    if (archivedNormNames.has(normalizeName(q.project_or_product))) continue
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
        `SELECT s.id, s.project_id, s.updated_at, c.project_name, c.customer_name, c.project_id AS contract_project_id
         FROM contract_subcontracts s
         JOIN contracts c ON c.id = s.contract_id
         ORDER BY s.updated_at DESC LIMIT 400`,
      )
      .all() as Array<{ id: number; project_id: number | null; contract_project_id: number | null; updated_at: number; project_name: string; customer_name: string }>
    for (const s of subs) {
      const sPid = s.project_id || s.contract_project_id ? resolveActiveProjectId(db, Number(s.project_id || s.contract_project_id)) : null
      upsert(s.project_name, 'subcontract', {
        projectId: sPid && activeTracksById.has(sPid) ? sPid : undefined,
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
    if (!pname || archivedNormNames.has(normalizeName(pname))) continue
    upsert(pname, 'pending_draft', {
      clientName: asText(f.customer_name ?? f.client_name),
      ts: Number(d.created_at || 0),
      draftId: Number(d.id),
    })
  }

  // 6) suggestProjectsForText 补充相似地域/关键词/别名项目
  const suggested = suggestProjectsForText(db, user, { projectName: text, limit: opts.limit ?? 5 })
  for (const sg of suggested) {
    if (sg.score >= 50 && activeTracksById.has(sg.project_id)) {
      const parent = activeTracksById.get(sg.project_id)!
      upsert(parent.project_name, 'suggest', {
        projectId: sg.project_id,
        clientName: parent.client_name,
        ts: parent.updated_at,
        bonus: sg.score,
      })
    }
  }

  const now = Date.now()
  const ranked: MatchedRecordedProject[] = []
  for (const cand of map.values()) {
    const key = normalizeName(cand.project_name)
    const keyStripped = stripProjectNoise(cand.project_name)
    let score = cand.bonus
    if (key && normText.includes(key)) {
      score = Math.max(score, 100 + key.length * 4)
    } else if (keyStripped.length >= 2 && normText.includes(keyStripped)) {
      score = Math.max(score, 72 + keyStripped.length * 3)
    } else if (normTextStripped.length >= 2 && key.includes(normTextStripped)) {
      score = Math.max(score, 50 + normTextStripped.length * 2)
    } else if (key.length >= 3 && normText.length >= 2 && score === 0) {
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
    aliases: Array<{ id: number; alias_name: string }>
    linkedContracts: LinkedContractView[]
    linkedInvoices: LinkedInvoiceView[]
    standaloneQuoteIds: number[]
  }

  const buckets = new Map<string, Bucket>()
  const trackIdToKey = new Map<number, string>()
  const contractIdToKey = new Map<number, string>()
  const aliasToActivePid = buildAliasToActiveProjectMap(db)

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
        aliases: [],
        linkedContracts: [],
        linkedInvoices: [],
        standaloneQuoteIds: [],
      }
      buckets.set(key, b)
    } else if (Number(meta.updatedAt || 0) > b.updated_at) {
      b.updated_at = Number(meta.updatedAt || 0)
    }
    return b
  }

  const archivedNormNames = new Set<string>(
    (
      db
        .prepare(`SELECT project_name FROM project_tracks WHERE status = 'archived'`)
        .all() as Array<{ project_name: string }>
    )
      .map((r) => normalizeName(r.project_name))
      .filter(Boolean),
  )

  // 1) active project_tracks（隐藏已并入主项目及已归档项目）
  const tracks = db
    .prepare(
      `SELECT * FROM project_tracks
       WHERE merged_into_project_id IS NULL AND COALESCE(status, 'active') != 'archived'
       ORDER BY updated_at DESC, id DESC LIMIT 500`,
    )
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

  // 加载项目别名
  const aliasRows = db
    .prepare(`SELECT id, project_id, alias_name FROM project_aliases ORDER BY id ASC`)
    .all() as Array<{ id: number; project_id: number; alias_name: string }>
  for (const a of aliasRows) {
    const activePid = resolveActiveProjectId(db, Number(a.project_id))
    const key = activePid ? trackIdToKey.get(activePid) : undefined
    const b = key ? buckets.get(key) : undefined
    if (b) b.aliases.push({ id: Number(a.id), alias_name: a.alias_name })
  }

  // 2) project_quote_entries
  const copiedQuoteIds = new Set<number>()
  const entryRows = db
    .prepare(`SELECT * FROM project_quote_entries ORDER BY created_at ASC, id ASC LIMIT 2000`)
    .all() as Array<ProjectQuoteEntryRow & { origin_quote_id?: number | null }>
  for (const e of entryRows) {
    if (e.origin_quote_id && Number(e.origin_quote_id) > 0) {
      copiedQuoteIds.add(Number(e.origin_quote_id))
    }
    const activePid = resolveActiveProjectId(db, Number(e.project_id))
    const key = activePid ? trackIdToKey.get(activePid) : undefined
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
      subcontract_type: normalizeSubcontractType(e.subcontract_type),
      agreement_type: normalizeAgreementType(e.agreement_type),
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

  // 3) quotes 只读投影（严格复用 listQuotes 行级隔离 + 遵循 project_id / 别名归并）
  const quotes = listQuotes(db, user, { limit: 500 }) as Array<any>
  for (const q of quotes) {
    const qid = Number(q.id)
    if (copiedQuoteIds.has(qid)) continue
    let targetBucket: Bucket | undefined
    if (q.project_id && Number(q.project_id) > 0) {
      const explicitPid = resolveActiveProjectId(db, Number(q.project_id))
      if (!explicitPid) continue
      const k = trackIdToKey.get(explicitPid)
      if (k) targetBucket = buckets.get(k)
      else continue // 属于无权访问部门的主项目，绝不泄漏
    } else {
      const qNorm = normalizeName(q.project_or_product)
      if (archivedNormNames.has(qNorm)) continue
      const aliasPid = aliasToActivePid.get(qNorm)
      if (aliasPid) {
        const k = trackIdToKey.get(aliasPid)
        if (k) targetBucket = buckets.get(k)
        else continue
      }
    }
    const b = targetBucket ?? ensureBucket(q.project_or_product, { updatedAt: Number(q.created_at || 0) })
    if (!b) continue
    if (q.quote_side === 'subcontract') {
      if (!canViewFinance) continue
      b.subItems.push({
        id: qid,
        origin: 'quote',
        side: 'subcontract',
        kind: 'quote',
        party_name: q.customer_name || '未指定分包',
        specialty: '',
        subcontract_type: 'company',
        agreement_type: 'none',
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
        note: [q.project_or_product, q.note].filter(Boolean).join('；'),
        created_by: q.created_by || '',
        created_at: Number(q.created_at || 0),
        editable: false,
      })
      continue
    }
    if (!b.client_name && q.customer_name) b.client_name = q.customer_name
    b.hasVisibleQuote = true
    if (b.project_id === 0) b.standaloneQuoteIds.push(qid)
    b.clientItems.push({
      id: qid,
      origin: 'quote',
      side: 'client',
      kind: 'quote',
      party_name: q.customer_name || b.client_name || '甲方',
      specialty: '',
      subcontract_type: 'company',
      agreement_type: 'none',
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

  // 4) contracts / contract_subcontracts / invoices 只读投影（仅财务权限可见）
  if (canViewFinance) {
    const contracts = db
      .prepare(
        `SELECT id, contract_no, customer_name, project_name, total_amount, sign_date, status, source_ref, note, created_by, created_at,
                project_id, contract_side
         FROM contracts ORDER BY created_at DESC LIMIT 400`,
      )
      .all() as any[]
    for (const c of contracts) {
      let targetBucket: Bucket | undefined
      if (c.project_id && Number(c.project_id) > 0) {
        const explicitPid = resolveActiveProjectId(db, Number(c.project_id))
        if (!explicitPid) continue
        const k = trackIdToKey.get(explicitPid)
        if (k) targetBucket = buckets.get(k)
        else continue
      } else {
        const cNorm = normalizeName(c.project_name)
        if (archivedNormNames.has(cNorm)) continue
        const aliasPid = aliasToActivePid.get(cNorm)
        if (aliasPid) {
          const k = trackIdToKey.get(aliasPid)
          if (k) targetBucket = buckets.get(k)
          else continue
        }
      }
      const b = targetBucket ?? ensureBucket(c.project_name, { updatedAt: Number(c.created_at || 0) })
      if (!b) continue
      const key = normalizeName(b.project_name)
      if (key) contractIdToKey.set(Number(c.id), key)
      const cSide: 'client' | 'subcontract' = c.contract_side === 'subcontract' ? 'subcontract' : 'client'
      const amt = round2(Number(c.total_amount || 0))
      b.linkedContracts.push({
        id: Number(c.id),
        contract_no: asText(c.contract_no),
        customer_name: asText(c.customer_name),
        project_name: asText(c.project_name),
        contract_side: cSide,
        total_amount: amt,
        sign_date: asText(c.sign_date),
        status: asText(c.status) || 'active',
        source_ref: asText(c.source_ref),
        note: asText(c.note),
      })
      if (cSide === 'subcontract') {
        b.subItems.push({
          id: Number(c.id),
          origin: 'contract',
          side: 'subcontract',
          kind: 'final_deal',
          party_name: asText(c.customer_name) || '未指定分包',
          specialty: '',
          subcontract_type: 'company',
          agreement_type: 'contract',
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
          note: asText(c.note) || (c.contract_no ? `分包合同 ${c.contract_no}` : '分包合同'),
          created_by: asText(c.created_by),
          created_at: Number(c.created_at || 0),
          editable: false,
        })
      } else {
        if (!b.contract_id) b.contract_id = Number(c.id)
        if (!b.project_code && c.contract_no) b.project_code = asText(c.contract_no)
        if (!b.client_name && c.customer_name) b.client_name = asText(c.customer_name)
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
          subcontract_type: 'company',
          agreement_type: 'contract',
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
      if (Number(c.created_at || 0) > b.updated_at) b.updated_at = Number(c.created_at || 0)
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
      let key: string | undefined
      if (s.project_id && Number(s.project_id) > 0) {
        const activePid = resolveActiveProjectId(db, Number(s.project_id))
        key = activePid ? trackIdToKey.get(activePid) : undefined
        if (!key) continue
      } else {
        key = contractIdToKey.get(Number(s.contract_id))
        if (!key) {
          const sNorm = normalizeName(s.project_name)
          if (archivedNormNames.has(sNorm)) continue
          const aliasPid = aliasToActivePid.get(sNorm)
          key = aliasPid ? trackIdToKey.get(aliasPid) : sNorm
        }
      }
      const b = (key ? buckets.get(key) : undefined) ?? ensureBucket(s.project_name, { updatedAt: Number(s.updated_at || 0) })
      if (!b) continue
      b.subItems.push({
        id: Number(s.id),
        origin: 'subcontract',
        side: 'subcontract',
        kind: 'quote',
        party_name: asText(s.vendor_name) || '未指定分包',
        specialty: asText(s.specialty),
        subcontract_type: 'company',
        agreement_type: 'contract',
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

    const invoices = db
      .prepare(
        `SELECT id, contract_id, subcontract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status,
                invoice_side, source_ref, note, project_id
         FROM invoices
         WHERE project_id IS NOT NULL OR contract_id IS NOT NULL
         ORDER BY issue_date DESC, id DESC LIMIT 1000`,
      )
      .all() as any[]
    for (const inv of invoices) {
      let key: string | undefined
      if (inv.project_id) {
        const activePid = resolveActiveProjectId(db, Number(inv.project_id))
        key = activePid ? trackIdToKey.get(activePid) : undefined
        if (!key) continue
      } else if (inv.contract_id) {
        key = contractIdToKey.get(Number(inv.contract_id))
      }
      const b = key ? buckets.get(key) : undefined
      if (!b) continue
      b.linkedInvoices.push({
        id: Number(inv.id),
        contract_id: inv.contract_id ? Number(inv.contract_id) : null,
        subcontract_id: inv.subcontract_id ? Number(inv.subcontract_id) : null,
        invoice_no: asText(inv.invoice_no),
        issuer_entity: asText(inv.issuer_entity),
        buyer_name: asText(inv.buyer_name),
        amount: round2(Number(inv.amount || 0)),
        issue_date: asText(inv.issue_date),
        status: asText(inv.status) || 'valid',
        invoice_side: inv.invoice_side === 'input' ? 'input' : 'output',
        source_ref: asText(inv.source_ref),
        note: asText(inv.note),
      })
    }
  }

  const resolvedTargetId = opts.projectId && opts.projectId > 0 ? resolveActiveProjectId(db, opts.projectId) : null
  const targetId = resolvedTargetId !== null ? resolvedTargetId : opts.projectId && opts.projectId > 0 ? opts.projectId : null
  const targetNorm = opts.projectName ? normalizeName(opts.projectName) : ''
  const targetAliasPid = targetNorm ? aliasToActivePid.get(targetNorm) : undefined
  const searchNorm = asText(opts.search).toLowerCase()

  const results: ProjectTreeDetail[] = []
  for (const [key, b] of buckets.entries()) {
    if (targetId !== null && b.project_id !== targetId) continue
    if (targetNorm) {
      const hitAlias = targetAliasPid !== undefined && b.project_id === targetAliasPid
      const hitOwnAlias = b.aliases.some((a) => normalizeName(a.alias_name) === targetNorm || normalizeName(a.alias_name).includes(targetNorm))
      if (!hitAlias && !hitOwnAlias && key !== targetNorm && !key.includes(targetNorm) && !targetNorm.includes(key)) continue
    }
    if (searchNorm) {
      const hay = [
        b.project_name,
        b.project_code,
        b.client_name,
        ...b.aliases.map((a) => a.alias_name),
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

    // 统计各对象在非空专业下的分支集合：无 specialty 字段的正式分包合同（origin==='contract'）
    // 在该对象仅存在唯一专业分支时并入该分支，避免合同与报价被拆成两行重复计入分包总额
    const nonEmptySpecsByParty = new Map<string, Set<string>>()
    for (const s of b.subItems) {
      const sn = normalizeName(s.specialty)
      if (!sn) continue
      const pn = normalizeName(s.party_name)
      if (!pn) continue
      const set = nonEmptySpecsByParty.get(pn) ?? new Set<string>()
      set.add(sn)
      nonEmptySpecsByParty.set(pn, set)
    }

    const subGroupsMap = new Map<string, ProjectTreeTimelineItem[]>()
    for (const s of b.subItems) {
      let effectiveSpec = s.specialty
      if (!normalizeName(effectiveSpec) && s.origin === 'contract') {
        const pn = normalizeName(s.party_name)
        const specs = pn ? nonEmptySpecsByParty.get(pn) : undefined
        if (specs && specs.size === 1) effectiveSpec = Array.from(specs)[0]
      }
      const groupKey = makeSubGroupKey(s.party_name, effectiveSpec, s.id)
      const arr = subGroupsMap.get(groupKey) ?? []
      arr.push(s)
      subGroupsMap.set(groupKey, arr)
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
      const subcontractType: SubcontractType = items.some((i) => i.subcontract_type === 'individual')
        ? 'individual'
        : effectiveItem.subcontract_type
      const agreementType: AgreementType = effectiveItem.agreement_type
      subcontractTotalSum = round2(subcontractTotalSum + effectiveItem.amount)
      subcontractGroups.push({
        party_key: partyKey,
        party_name: latestItem.party_name,
        specialty: spec,
        subcontract_type: subcontractType,
        agreement_type: agreementType,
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
    subcontractGroups.sort(
      (a, c) =>
        c.effective_amount - a.effective_amount ||
        a.party_name.localeCompare(c.party_name) ||
        a.specialty.localeCompare(c.specialty),
    )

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

    const outputInvoiceTotal = canViewFinance
      ? round2(
          b.linkedInvoices
            .filter((inv) => inv.status === 'valid' && inv.invoice_side === 'output')
            .reduce((s, inv) => s + inv.amount, 0),
        )
      : null
    const inputInvoiceTotal = canViewFinance
      ? round2(
          b.linkedInvoices
            .filter((inv) => inv.status === 'valid' && inv.invoice_side === 'input')
            .reduce((s, inv) => s + inv.amount, 0),
        )
      : null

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
      primary_quote_id: b.standaloneQuoteIds[0] ?? null,
      standalone_quote_ids: b.standaloneQuoteIds,
      linked_contract_count: canViewFinance ? b.linkedContracts.length : null,
      output_invoice_total: outputInvoiceTotal,
      input_invoice_total: inputInvoiceTotal,
      client_quotes: clientQuotes,
      subcontract_groups: canViewFinance ? subcontractGroups : [],
      aliases: b.aliases,
      linked_contracts: canViewFinance ? b.linkedContracts : [],
      linked_invoices: canViewFinance ? b.linkedInvoices : [],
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
    const {
      client_quotes: _cq,
      subcontract_groups: _sg,
      aliases: _al,
      linked_contracts: _lc,
      linked_invoices: _li,
      ...summary
    } = d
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
