// 项目持续跟进与多次变更追踪 DAO（多源实时融合 + 严格部门/空间/财务权限隔离）
import { getAccessibleDepartmentIds, getSpaceScope, hasFeature, isDefaultMemberUser, type AuthUser } from '../auth/permissions.js'
import { listDepartmentsForUser } from '../departments/service.js'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'
import { normalizeName } from './dedup.js'
import type { ProjectChangeRow, ProjectChangeStatus, ProjectTrackRow, ProjectTrackStatus } from './types.js'

export const PROJECT_TRACK_STATUSES: ProjectTrackStatus[] = ['active', 'paused', 'completed', 'archived']
export const PROJECT_CHANGE_STATUSES: ProjectChangeStatus[] = ['pending', 'confirmed', 'implemented', 'rejected']

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function clampProgress(v: unknown, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

function normalizeOptionalId(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

function parseMoney(v: unknown, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback
  const n = typeof v === 'number' ? v : Number(asText(v).replace(/[,，\s¥￥元$]/g, ''))
  return Number.isFinite(n) ? round2(n) : fallback
}

function isAccessibleDeptId(allowedSet: Set<number>, deptId: number | null | undefined, isAdmin: boolean): boolean {
  if (isAdmin) return true
  if (!deptId || deptId <= 0) return true
  return allowedSet.has(Number(deptId))
}

function extractCandidateProjectName(sourcePath: string, title: string): string {
  const cleanPath = String(sourcePath ?? '').replace(/\\/g, '/').trim()
  const afterColon = cleanPath.startsWith('nas:')
    ? cleanPath.slice(cleanPath.indexOf(':', 4) + 1)
    : cleanPath
  const parts = afterColon.split('::')[0].split('/').map((s) => s.trim()).filter(Boolean)
  // 若有目录层级，优先取包含项目特征词的目录名（跳过通用分类词）
  const genericFolders = new Set([
    '项目', '项目资料', '设计部', '财务部', '综合部', '业务部', '施工图', '方案设计',
    '初设', '初步设计', '变更', '变更单', '合同', '发票', '保证金', '归档', '过程文件',
    '2023', '2024', '2025', '2026', '2027',
  ])
  for (let i = parts.length - 2; i >= 0; i--) {
    const seg = parts[i]
    if (seg.length >= 3 && !genericFolders.has(seg) && !/^\d{4}年?$/.test(seg)) {
      return seg
    }
  }
  const stripped = String(title ?? '')
    .replace(/\.(pdf|docx?|xlsx?|pptx?|md|txt|dwg|dxf|png|jpe?g)$/i, '')
    .replace(/[-_\s]*(项目概况|工程概况|设计任务书|甲方要求|招标技术要求|立项说明|设计变更单?|工程签证单?|洽商单?|修改通知|审图回复|补充要求|第[一二三四五六七八九十\d]+次变更|履约保证金|投标保证金|质量保证金|押金|保证金).*$/i, '')
    .trim()
  return stripped.length >= 2 ? stripped : ''
}

function buildDocSourceRef(row: {
  source_path?: string
  space_id?: number | null
  indexed_file_id?: number | null
  rel_path?: string | null
}): string {
  const sp = asText(row.source_path)
  if (/^(nas:|blob:|output:)/.test(sp)) return sp
  if (row.indexed_file_id && row.space_id && row.rel_path) {
    return `nas:${row.space_id}:${row.rel_path}`
  }
  return sp
}

// ==================== CRUD: project_tracks ====================

export function createProjectTrack(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectTrackRow {
  const projectName = asText(input.project_name ?? input.projectName)
  if (!projectName) throw new Error('项目名称不能为空')
  const departmentId = normalizeOptionalId(input.department_id ?? input.departmentId)
  const contractId = normalizeOptionalId(input.contract_id ?? input.contractId)
  if (contractId !== null && !db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)) {
    throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const projectCode = asText(input.project_code ?? input.projectCode)
  const clientName = asText(input.client_name ?? input.clientName)
  const leadOwner = asText(input.lead_owner ?? input.leadOwner)
  const stage = asText(input.stage) || '方案设计'
  const progressPct = clampProgress(input.progress_pct ?? input.progressPct, 0)
  const rawStatus = asText(input.status) || 'active'
  if (!(PROJECT_TRACK_STATUSES as string[]).includes(rawStatus)) throw new Error('项目状态无效')
  const overview = asText(input.overview)
  const clientRequirements = asText(input.client_requirements ?? input.clientRequirements)
  const staffingPlan = asText(input.staffing_plan ?? input.staffingPlan)
  const nextMilestone = asText(input.next_milestone ?? input.nextMilestone)
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)

  const info = db
    .prepare(
      `INSERT INTO project_tracks (
         department_id, contract_id, project_code, project_name, client_name, lead_owner,
         stage, progress_pct, status, overview, client_requirements, staffing_plan,
         next_milestone, source_ref, note, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      departmentId,
      contractId,
      projectCode,
      projectName,
      clientName,
      leadOwner,
      stage,
      progressPct,
      rawStatus,
      overview,
      clientRequirements,
      staffingPlan,
      nextMilestone,
      sourceRef,
      note,
      username || 'system',
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'create_project_track',
      target_type: 'project_track',
      target_id: id,
      summary: `新建项目跟进：${projectName}（${stage}）`,
    },
    now,
  )
  return db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(id) as ProjectTrackRow
}

export function upsertProjectTrack(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
  opts: { fillEmptyOnly?: boolean } = {},
): ProjectTrackRow {
  const projectName = asText(input.project_name ?? input.projectName)
  if (!projectName) throw new Error('项目名称不能为空')
  const existing = db
    .prepare(`SELECT * FROM project_tracks WHERE project_name = ? LIMIT 1`)
    .get(projectName) as ProjectTrackRow | undefined
  if (!existing) {
    return createProjectTrack(db, input, username, now)
  }
  const patch: Record<string, any> = {}
  const keys: Array<[string, string]> = [
    ['department_id', 'departmentId'],
    ['contract_id', 'contractId'],
    ['project_code', 'projectCode'],
    ['client_name', 'clientName'],
    ['lead_owner', 'leadOwner'],
    ['stage', 'stage'],
    ['progress_pct', 'progressPct'],
    ['status', 'status'],
    ['overview', 'overview'],
    ['client_requirements', 'clientRequirements'],
    ['staffing_plan', 'staffingPlan'],
    ['next_milestone', 'nextMilestone'],
    ['source_ref', 'sourceRef'],
    ['note', 'note'],
  ]
  for (const [snake, camel] of keys) {
    const hasKey =
      Object.prototype.hasOwnProperty.call(input, snake) ||
      Object.prototype.hasOwnProperty.call(input, camel)
    if (!hasKey) continue
    const incoming = input[snake] ?? input[camel]
    if (opts.fillEmptyOnly) {
      const current = (existing as any)[snake]
      const isEmpty = current === null || current === undefined || String(current).trim() === '' || (snake === 'progress_pct' && Number(current) === 0)
      if (!isEmpty) continue
    }
    patch[snake] = incoming
  }
  if (Object.keys(patch).length === 0) return existing
  return updateProjectTrack(db, existing.id, patch, username, now) as ProjectTrackRow
}

export function updateProjectTrack(
  db: Db,
  id: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectTrackRow | null {
  const existing = db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(id) as ProjectTrackRow | undefined
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)

  const departmentId =
    has('department_id') || has('departmentId')
      ? normalizeOptionalId(patch.department_id ?? patch.departmentId)
      : existing.department_id
  const contractId =
    has('contract_id') || has('contractId')
      ? normalizeOptionalId(patch.contract_id ?? patch.contractId)
      : existing.contract_id
  if (contractId !== null && !db.prepare(`SELECT id FROM contracts WHERE id = ?`).get(contractId)) {
    throw new Error(`指定的合同 #${contractId} 不存在`)
  }
  const projectCode =
    has('project_code') || has('projectCode')
      ? asText(patch.project_code ?? patch.projectCode)
      : existing.project_code
  const projectName =
    has('project_name') || has('projectName')
      ? asText(patch.project_name ?? patch.projectName)
      : existing.project_name
  if (!projectName) throw new Error('项目名称不能为空')
  const clientName =
    has('client_name') || has('clientName')
      ? asText(patch.client_name ?? patch.clientName)
      : existing.client_name
  const leadOwner =
    has('lead_owner') || has('leadOwner')
      ? asText(patch.lead_owner ?? patch.leadOwner)
      : existing.lead_owner
  const stage = has('stage') ? asText(patch.stage) || existing.stage : existing.stage
  const progressPct =
    has('progress_pct') || has('progressPct')
      ? clampProgress(patch.progress_pct ?? patch.progressPct, existing.progress_pct)
      : existing.progress_pct
  const status = has('status') ? asText(patch.status) || existing.status : existing.status
  if (!(PROJECT_TRACK_STATUSES as string[]).includes(status)) throw new Error('项目状态无效')
  const overview = has('overview') ? asText(patch.overview) : existing.overview
  const clientRequirements =
    has('client_requirements') || has('clientRequirements')
      ? asText(patch.client_requirements ?? patch.clientRequirements)
      : existing.client_requirements
  const staffingPlan =
    has('staffing_plan') || has('staffingPlan')
      ? asText(patch.staffing_plan ?? patch.staffingPlan)
      : existing.staffing_plan
  const nextMilestone =
    has('next_milestone') || has('nextMilestone')
      ? asText(patch.next_milestone ?? patch.nextMilestone)
      : existing.next_milestone
  const sourceRef =
    has('source_ref') || has('sourceRef')
      ? asText(patch.source_ref ?? patch.sourceRef)
      : existing.source_ref
  const note = has('note') ? asText(patch.note) : existing.note

  db.prepare(
    `UPDATE project_tracks
     SET department_id = ?, contract_id = ?, project_code = ?, project_name = ?,
         client_name = ?, lead_owner = ?, stage = ?, progress_pct = ?, status = ?,
         overview = ?, client_requirements = ?, staffing_plan = ?, next_milestone = ?,
         source_ref = ?, note = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    departmentId,
    contractId,
    projectCode,
    projectName,
    clientName,
    leadOwner,
    stage,
    progressPct,
    status,
    overview,
    clientRequirements,
    staffingPlan,
    nextMilestone,
    sourceRef,
    note,
    now,
    id,
  )
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'update_project_track',
      target_type: 'project_track',
      target_id: id,
      summary: `更新项目跟进 #${id}：${projectName}（${stage}，${progressPct}%）`,
    },
    now,
  )
  return db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(id) as ProjectTrackRow
}

export function deleteProjectTrack(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = db.prepare(`SELECT id, project_name FROM project_tracks WHERE id = ?`).get(id) as any
  if (!existing) return false
  db.prepare(`DELETE FROM project_tracks WHERE id = ?`).run(id)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'delete_project_track',
      target_type: 'project_track',
      target_id: id,
      summary: `删除项目跟进 #${id}：${existing.project_name}`,
      snapshot: existing,
    },
    now,
  )
  return true
}

// ==================== CRUD: project_changes ====================

export interface ProjectChangeView extends ProjectChangeRow {
  project_name?: string
  department_id?: number | null
}

export function listProjectChanges(
  db: Db,
  opts: { projectId?: number; projectName?: string; search?: string; limit?: number } = {},
): ProjectChangeView[] {
  const where: string[] = []
  const params: unknown[] = []
  if (opts.projectId && Number.isInteger(opts.projectId) && opts.projectId > 0) {
    where.push('ch.project_id = ?')
    params.push(opts.projectId)
  }
  const pname = asText(opts.projectName)
  if (pname) {
    where.push('p.project_name = ?')
    params.push(pname)
  }
  const search = asText(opts.search)
  if (search) {
    const pat = `%${search.replace(/[\\%_]/g, '\\$&')}%`
    where.push(
      `(p.project_name LIKE ? ESCAPE '\\' OR ch.change_no LIKE ? ESCAPE '\\' OR ch.change_summary LIKE ? ESCAPE '\\' OR ch.requirement_diff LIKE ? ESCAPE '\\' OR ch.initiator LIKE ? ESCAPE '\\')`,
    )
    params.push(pat, pat, pat, pat, pat)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 200)))
  return db
    .prepare(
      `SELECT ch.*, p.project_name AS project_name, p.department_id AS department_id
       FROM project_changes ch
       JOIN project_tracks p ON p.id = ch.project_id
       ${whereSql}
       ORDER BY (ch.change_date = '') ASC, ch.change_date DESC, ch.id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as ProjectChangeView[]
}

export function createProjectChange(
  db: Db,
  input: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectChangeView {
  let projectId = normalizeOptionalId(input.project_id ?? input.projectId)
  const projectName = asText(input.project_name ?? input.projectName)

  if (!projectId) {
    if (!projectName) throw new Error('必须提供所属项目 project_id 或 project_name')
    const found = db
      .prepare(`SELECT id FROM project_tracks WHERE project_name = ? LIMIT 1`)
      .get(projectName) as { id: number } | undefined
    if (found) {
      projectId = Number(found.id)
    } else {
      const createdTrack = createProjectTrack(
        db,
        {
          project_name: projectName,
          department_id: input.department_id ?? input.departmentId ?? null,
          source_ref: asText(input.source_ref ?? input.sourceRef),
        },
        username,
        now,
      )
      projectId = createdTrack.id
    }
  } else {
    const exists = db.prepare(`SELECT id FROM project_tracks WHERE id = ?`).get(projectId)
    if (!exists) throw new Error(`指定的项目 #${projectId} 不存在`)
  }

  const changeSummary = asText(input.change_summary ?? input.changeSummary)
  if (!changeSummary) throw new Error('变更摘要不能为空')

  let changeNo = asText(input.change_no ?? input.changeNo)
  if (!changeNo) {
    const cnt = db
      .prepare(`SELECT COUNT(*) AS c FROM project_changes WHERE project_id = ?`)
      .get(projectId) as { c: number }
    changeNo = `第${Number(cnt?.c ?? 0) + 1}次变更`
  }

  const changeDate = asText(input.change_date ?? input.changeDate)
  const initiator = asText(input.initiator) || '甲方变更'
  const requirementDiff = asText(input.requirement_diff ?? input.requirementDiff)
  const impactSchedule = asText(input.impact_schedule ?? input.impactSchedule)
  const impactAmount = parseMoney(input.impact_amount ?? input.impactAmount, 0)
  const status = asText(input.status) || 'confirmed'
  if (!(PROJECT_CHANGE_STATUSES as string[]).includes(status)) throw new Error('变更状态无效')
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)

  const info = db
    .prepare(
      `INSERT INTO project_changes (
         project_id, change_no, change_date, initiator, change_summary,
         requirement_diff, impact_schedule, impact_amount, status, source_ref,
         note, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      projectId,
      changeNo,
      changeDate,
      initiator,
      changeSummary,
      requirementDiff,
      impactSchedule,
      impactAmount,
      status,
      sourceRef,
      note,
      username || 'system',
      now,
      now,
    )
  db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, projectId)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'create_project_change',
      target_type: 'project_change',
      target_id: id,
      summary: `登记项目变更 ${changeNo}（项目 #${projectId}）：${changeSummary.slice(0, 60)}`,
    },
    now,
  )
  return db
    .prepare(
      `SELECT ch.*, p.project_name AS project_name, p.department_id AS department_id
       FROM project_changes ch JOIN project_tracks p ON p.id = ch.project_id WHERE ch.id = ?`,
    )
    .get(id) as ProjectChangeView
}

export function updateProjectChange(
  db: Db,
  id: number,
  patch: Record<string, any>,
  username: string,
  now: number = Date.now(),
): ProjectChangeView | null {
  const existing = db.prepare(`SELECT * FROM project_changes WHERE id = ?`).get(id) as ProjectChangeRow | undefined
  if (!existing) return null
  const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)

  const changeNo =
    has('change_no') || has('changeNo') ? asText(patch.change_no ?? patch.changeNo) : existing.change_no
  const changeDate =
    has('change_date') || has('changeDate') ? asText(patch.change_date ?? patch.changeDate) : existing.change_date
  const initiator = has('initiator') ? asText(patch.initiator) || existing.initiator : existing.initiator
  const changeSummary =
    has('change_summary') || has('changeSummary')
      ? asText(patch.change_summary ?? patch.changeSummary)
      : existing.change_summary
  if (!changeSummary) throw new Error('变更摘要不能为空')
  const requirementDiff =
    has('requirement_diff') || has('requirementDiff')
      ? asText(patch.requirement_diff ?? patch.requirementDiff)
      : existing.requirement_diff
  const impactSchedule =
    has('impact_schedule') || has('impactSchedule')
      ? asText(patch.impact_schedule ?? patch.impactSchedule)
      : existing.impact_schedule
  const impactAmount =
    has('impact_amount') || has('impactAmount')
      ? parseMoney(patch.impact_amount ?? patch.impactAmount, existing.impact_amount)
      : existing.impact_amount
  const status = has('status') ? asText(patch.status) || existing.status : existing.status
  if (!(PROJECT_CHANGE_STATUSES as string[]).includes(status)) throw new Error('变更状态无效')
  const sourceRef =
    has('source_ref') || has('sourceRef') ? asText(patch.source_ref ?? patch.sourceRef) : existing.source_ref
  const note = has('note') ? asText(patch.note) : existing.note

  db.prepare(
    `UPDATE project_changes
     SET change_no = ?, change_date = ?, initiator = ?, change_summary = ?,
         requirement_diff = ?, impact_schedule = ?, impact_amount = ?, status = ?,
         source_ref = ?, note = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    changeNo,
    changeDate,
    initiator,
    changeSummary,
    requirementDiff,
    impactSchedule,
    impactAmount,
    status,
    sourceRef,
    note,
    now,
    id,
  )
  db.prepare(`UPDATE project_tracks SET updated_at = ? WHERE id = ?`).run(now, existing.project_id)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'update_project_change',
      target_type: 'project_change',
      target_id: id,
      summary: `更新项目变更 #${id}（${changeNo}）`,
    },
    now,
  )
  return db
    .prepare(
      `SELECT ch.*, p.project_name AS project_name, p.department_id AS department_id
       FROM project_changes ch JOIN project_tracks p ON p.id = ch.project_id WHERE ch.id = ?`,
    )
    .get(id) as ProjectChangeView
}

export function deleteProjectChange(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = db.prepare(`SELECT id, project_id, change_no FROM project_changes WHERE id = ?`).get(id) as any
  if (!existing) return false
  db.prepare(`DELETE FROM project_changes WHERE id = ?`).run(id)
  writeAuditLog(
    db,
    {
      username: username || 'system',
      action: 'delete_project_change',
      target_type: 'project_change',
      target_id: id,
      summary: `删除项目变更 #${id}（${existing.change_no}）`,
      snapshot: existing,
    },
    now,
  )
  return true
}

// ==================== 多源融合查询 ====================

export interface ProjectTrackView {
  id: number
  virtual_key: string
  department_id: number | null
  department_name: string
  contract_id: number | null
  project_code: string
  project_name: string
  client_name: string
  lead_owner: string
  stage: string
  progress_pct: number
  status: ProjectTrackStatus
  overview: string
  client_requirements: string
  staffing_plan: string
  staffing_summary: string
  internal_assignees: string[]
  subcontractors: string[]
  next_milestone: string
  change_count: number
  latest_change_summary: string
  latest_change_date: string
  kb_doc_count: number
  source_ref: string
  note: string
  updated_at: number
  contract_amount?: number
  paid_amount?: number
  paid_percent?: number
  subcontract_amount?: number
  subcontract_invoiced?: number
}

export interface ListProjectTracksOptions {
  departmentId?: number
  search?: string
  status?: string
  stage?: string
  includeArchived?: boolean
  limit?: number
}

export function listProjectTracksEnriched(
  db: Db,
  user: AuthUser,
  opts: ListProjectTracksOptions = {},
): ProjectTrackView[] {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const accessibleDepts = listDepartmentsForUser(db, user)
  const deptNameMap = new Map<number, string>(accessibleDepts.map((d) => [d.id, d.name]))
  const allowedDeptIds = new Set<number>(accessibleDepts.map((d) => d.id))
  const allowedSpaceIds = getSpaceScope(db, user)

  interface Accum extends ProjectTrackView {
    _assigneesSet: Set<string>
    _subsSet: Set<string>
  }

  const includeArchived = Boolean(opts.includeArchived) || asText(opts.status) === 'archived'
  const archivedKeys = new Set<string>()
  const mapByKey = new Map<string, Accum>()
  const ensure = (projectName: string, deptId: number | null = null): Accum | null => {
    const clean = asText(projectName)
    if (!clean) return null
    const key = normalizeName(clean)
    if (!key) return null
    if (!includeArchived && archivedKeys.has(key)) return null
    let cur = mapByKey.get(key)
    if (!cur) {
      cur = {
        id: 0,
        virtual_key: `virtual:${key}`,
        department_id: deptId,
        department_name: deptId ? deptNameMap.get(deptId) ?? '' : '',
        contract_id: null,
        project_code: '',
        project_name: clean,
        client_name: '',
        lead_owner: '',
        stage: '跟进中',
        progress_pct: 0,
        status: 'active',
        overview: '',
        client_requirements: '',
        staffing_plan: '',
        staffing_summary: '',
        internal_assignees: [],
        subcontractors: [],
        next_milestone: '',
        change_count: 0,
        latest_change_summary: '',
        latest_change_date: '',
        kb_doc_count: 0,
        source_ref: '',
        note: '',
        updated_at: 0,
        _assigneesSet: new Set<string>(),
        _subsSet: new Set<string>(),
      }
      mapByKey.set(key, cur)
    } else if (!cur.department_id && deptId) {
      cur.department_id = deptId
      cur.department_name = deptNameMap.get(deptId) ?? ''
    }
    return cur
  }

  // 1) project_tracks 主表
  const tracks = db
    .prepare(`SELECT * FROM project_tracks ORDER BY updated_at DESC, id DESC LIMIT 500`)
    .all() as ProjectTrackRow[]
  const trackIdToKey = new Map<number, string>()
  for (const t of tracks) {
    if (Number((t as any).merged_into_project_id ?? 0) > 0) continue
    const key = normalizeName(t.project_name)
    if (!key) continue
    if (t.status === 'archived' && !includeArchived) {
      archivedKeys.add(key)
      continue
    }
    if (!isAccessibleDeptId(allowedDeptIds, t.department_id, isAdmin)) continue
    trackIdToKey.set(t.id, key)
    const acc = ensure(t.project_name, t.department_id)
    if (!acc) continue
    acc.id = Number(t.id)
    acc.virtual_key = `track:${t.id}`
    acc.department_id = t.department_id
    acc.department_name = t.department_id ? deptNameMap.get(t.department_id) ?? '' : ''
    acc.contract_id = t.contract_id
    acc.project_code = t.project_code
    acc.project_name = t.project_name
    acc.client_name = t.client_name
    acc.lead_owner = t.lead_owner
    acc.stage = t.stage
    acc.progress_pct = Number(t.progress_pct ?? 0)
    acc.status = t.status
    acc.overview = t.overview
    acc.client_requirements = t.client_requirements
    acc.staffing_plan = t.staffing_plan
    acc.next_milestone = t.next_milestone
    acc.source_ref = t.source_ref
    acc.note = t.note
    acc.updated_at = Number(t.updated_at ?? 0)
  }

  // 2) project_changes 汇总
  if (trackIdToKey.size > 0) {
    const ids = Array.from(trackIdToKey.keys())
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const ph = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT project_id, change_no, change_date, change_summary, id
           FROM project_changes WHERE project_id IN (${ph})
           ORDER BY (change_date = '') ASC, change_date DESC, id DESC`,
        )
        .all(...chunk) as Array<{
        project_id: number
        change_no: string
        change_date: string
        change_summary: string
      }>
      for (const r of rows) {
        const key = trackIdToKey.get(Number(r.project_id))
        if (!key) continue
        const acc = mapByKey.get(key)
        if (!acc) continue
        acc.change_count++
        if (!acc.latest_change_summary) {
          acc.latest_change_summary = r.change_no ? `${r.change_no}：${r.change_summary}` : r.change_summary
          acc.latest_change_date = r.change_date || ''
        }
      }
    }
  }

  // 3) contracts 归并（无财务权限用户绝不暴露金额，且不主动从 contracts 暴露新项目）
  const contractIdToKey = new Map<number, string>()
  if (canViewFinance) {
    const contracts = db
      .prepare(`SELECT id, contract_no, customer_name, project_name, total_amount, paid_amount, paid_percent, sign_date FROM v_contract_progress ORDER BY id DESC LIMIT 400`)
      .all() as any[]
    for (const c of contracts) {
      const key = normalizeName(c.project_name)
      const acc = ensure(c.project_name, null)
      if (!acc || !key) continue
      contractIdToKey.set(Number(c.id), key)
      if (!acc.contract_id) acc.contract_id = Number(c.id)
      if (!acc.project_code && c.contract_no) acc.project_code = String(c.contract_no)
      if (!acc.client_name && c.customer_name) acc.client_name = String(c.customer_name)
      acc.contract_amount = round2(Number(acc.contract_amount ?? 0) + Number(c.total_amount ?? 0))
      acc.paid_amount = round2(Number(acc.paid_amount ?? 0) + Number(c.paid_amount ?? 0))
      acc.paid_percent = acc.contract_amount > 0 ? Math.round((acc.paid_amount / acc.contract_amount) * 1000) / 10 : 0
    }
  } else {
    // 非财务用户仅关联已有 project_tracks 的 contract_id 到项目键（绝不读取金额）
    for (const acc of mapByKey.values()) {
      if (acc.contract_id) contractIdToKey.set(acc.contract_id, normalizeName(acc.project_name))
    }
  }

  // 4) contract_subcontracts 归并（分包单位可见于人员安排；金额仅 canViewFinance 可见）
  const subs = db
    .prepare(
      `SELECT s.contract_id, s.vendor_name, s.specialty, s.subcontract_amount, s.invoiced_amount, c.project_name
       FROM contract_subcontracts s
       JOIN contracts c ON c.id = s.contract_id
       ORDER BY s.updated_at DESC LIMIT 400`,
    )
    .all() as any[]
  for (const s of subs) {
    const key = contractIdToKey.get(Number(s.contract_id)) ?? normalizeName(s.project_name)
    if (!key) continue
    const acc = mapByKey.get(key)
    if (!acc) continue
    const label = s.specialty ? `${s.vendor_name}（${s.specialty}）` : String(s.vendor_name)
    acc._subsSet.add(label)
    if (canViewFinance) {
      acc.subcontract_amount = round2(Number(acc.subcontract_amount ?? 0) + Number(s.subcontract_amount ?? 0))
      acc.subcontract_invoiced = round2(Number(acc.subcontract_invoiced ?? 0) + Number(s.invoiced_amount ?? 0))
    }
  }

  // 5) design_deliverables / design_tasks / design_issues 归并（按部门权限过滤）
  const delivs = db
    .prepare(`SELECT department_id, project_name, stage, updated_at FROM design_deliverables ORDER BY updated_at DESC LIMIT 400`)
    .all() as any[]
  for (const d of delivs) {
    if (!isAccessibleDeptId(allowedDeptIds, d.department_id, isAdmin)) continue
    const acc = ensure(d.project_name, Number(d.department_id))
    if (!acc) continue
    if ((!acc.stage || acc.stage === '跟进中') && d.stage) acc.stage = String(d.stage)
    if (Number(d.updated_at ?? 0) > acc.updated_at) acc.updated_at = Number(d.updated_at ?? 0)
  }

  const tasks = db
    .prepare(`SELECT department_id, project_name, assignee, updated_at FROM design_tasks ORDER BY updated_at DESC LIMIT 400`)
    .all() as any[]
  for (const tk of tasks) {
    if (!isAccessibleDeptId(allowedDeptIds, tk.department_id, isAdmin)) continue
    const acc = ensure(tk.project_name, Number(tk.department_id))
    if (!acc) continue
    if (tk.assignee) acc._assigneesSet.add(String(tk.assignee).trim())
    if (Number(tk.updated_at ?? 0) > acc.updated_at) acc.updated_at = Number(tk.updated_at ?? 0)
  }

  const issues = db
    .prepare(`SELECT department_id, project_name, updated_at FROM design_issues WHERE project_name != '' ORDER BY updated_at DESC LIMIT 300`)
    .all() as any[]
  for (const iss of issues) {
    if (!isAccessibleDeptId(allowedDeptIds, iss.department_id, isAdmin)) continue
    const acc = ensure(iss.project_name, Number(iss.department_id))
    if (!acc) continue
    if (Number(iss.updated_at ?? 0) > acc.updated_at) acc.updated_at = Number(iss.updated_at ?? 0)
  }

  // 6) L2/L3 kb_documents 关联文档计数（严格前置空间 & 部门权限过滤）
  if (allowedSpaceIds.length > 0) {
    const spPh = allowedSpaceIds.map(() => '?').join(',')
    const docs = db
      .prepare(
        `SELECT id, space_id, department_id, title, source_path, updated_at
         FROM kb_documents
         WHERE enabled = 1 AND space_id IN (${spPh})
         ORDER BY updated_at DESC LIMIT 500`,
      )
      .all(...allowedSpaceIds) as Array<{
      id: number
      space_id: number
      department_id: number | null
      title: string
      source_path: string
      updated_at: number
    }>
    const knownEntries = Array.from(mapByKey.entries())
    for (const doc of docs) {
      if (!isAccessibleDeptId(allowedDeptIds, doc.department_id, isAdmin)) continue
      const hayNorm = normalizeName(`${doc.source_path} ${doc.title}`)
      let matched = false
      for (const [key, acc] of knownEntries) {
        if (key.length >= 2 && hayNorm.includes(key)) {
          acc.kb_doc_count++
          if (Number(doc.updated_at ?? 0) > acc.updated_at) acc.updated_at = Number(doc.updated_at ?? 0)
          matched = true
        }
      }
      if (!matched) {
        const candidate = extractCandidateProjectName(doc.source_path, doc.title)
        if (candidate && /(项目|工程|大厦|中心|学校|医院|园区|广场|大楼|改造|装修|幕墙|设计)/.test(candidate)) {
          const acc = ensure(candidate, doc.department_id)
          if (acc) {
            acc.kb_doc_count++
            if (Number(doc.updated_at ?? 0) > acc.updated_at) acc.updated_at = Number(doc.updated_at ?? 0)
          }
        }
      }
    }
  }

  // 7) 组装输出并过滤
  const searchNorm = asText(opts.search).toLowerCase()
  const statusFilter = asText(opts.status)
  const stageFilter = asText(opts.stage)
  const deptFilter = opts.departmentId && Number.isInteger(opts.departmentId) && opts.departmentId > 0 ? opts.departmentId : null

  const out: ProjectTrackView[] = []
  for (const acc of mapByKey.values()) {
    const internalAssignees = Array.from(acc._assigneesSet).slice(0, 20)
    const subcontractors = Array.from(acc._subsSet).slice(0, 20)
    const parts: string[] = []
    if (acc.staffing_plan) parts.push(acc.staffing_plan)
    if (internalAssignees.length > 0) parts.push(`内部：${internalAssignees.join('、')}`)
    if (subcontractors.length > 0) parts.push(`分包：${subcontractors.join('、')}`)

    const item: ProjectTrackView = {
      id: acc.id,
      virtual_key: acc.virtual_key,
      department_id: acc.department_id,
      department_name: acc.department_name,
      contract_id: acc.contract_id,
      project_code: acc.project_code,
      project_name: acc.project_name,
      client_name: acc.client_name,
      lead_owner: acc.lead_owner,
      stage: acc.stage,
      progress_pct: acc.progress_pct,
      status: acc.status,
      overview: acc.overview,
      client_requirements: acc.client_requirements,
      staffing_plan: acc.staffing_plan,
      staffing_summary: parts.join(' ｜ '),
      internal_assignees: internalAssignees,
      subcontractors,
      next_milestone: acc.next_milestone,
      change_count: acc.change_count,
      latest_change_summary: acc.latest_change_summary,
      latest_change_date: acc.latest_change_date,
      kb_doc_count: acc.kb_doc_count,
      source_ref: acc.source_ref,
      note: acc.note,
      updated_at: acc.updated_at,
    }
    if (canViewFinance && acc.contract_amount !== undefined) {
      item.contract_amount = acc.contract_amount
      item.paid_amount = acc.paid_amount
      item.paid_percent = acc.paid_percent
    }
    if (canViewFinance && acc.subcontract_amount !== undefined) {
      item.subcontract_amount = acc.subcontract_amount
      item.subcontract_invoiced = acc.subcontract_invoiced
    }

    if (deptFilter !== null && item.department_id !== deptFilter) continue
    if (statusFilter && item.status !== statusFilter) continue
    if (stageFilter && item.stage !== stageFilter) continue
    if (searchNorm) {
      const hay = `${item.project_name} ${item.project_code} ${item.client_name} ${item.lead_owner} ${item.stage} ${item.overview} ${item.client_requirements} ${item.staffing_summary}`.toLowerCase()
      if (!hay.includes(searchNorm)) continue
    }
    out.push(item)
  }

  out.sort((a, b) => {
    if ((b.id > 0 ? 1 : 0) !== (a.id > 0 ? 1 : 0)) return (b.id > 0 ? 1 : 0) - (a.id > 0 ? 1 : 0)
    return b.updated_at - a.updated_at
  })
  const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 200)))
  return out.slice(0, limit)
}

export interface ProjectLinkedDocView {
  id: number
  title: string
  category: string
  doc_source: string
  file_mtime_date: string
  source_ref: string
  snippet: string
}

export function getProjectTrackDetail(
  db: Db,
  user: AuthUser,
  query: { id?: number; projectName?: string },
  opts: { includeArchived?: boolean } = {},
) {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))
  const allowedSpaceIds = getSpaceScope(db, user)

  let trackRow: ProjectTrackRow | undefined
  if (query.id && Number.isInteger(query.id) && query.id > 0) {
    trackRow = db.prepare(`SELECT * FROM project_tracks WHERE id = ?`).get(query.id) as ProjectTrackRow | undefined
  } else if (asText(query.projectName)) {
    trackRow = db
      .prepare(`SELECT * FROM project_tracks WHERE project_name = ? LIMIT 1`)
      .get(asText(query.projectName)) as ProjectTrackRow | undefined
  }

  if (trackRow && trackRow.status === 'archived' && !opts.includeArchived) {
    return null
  }
  if (trackRow && !isAccessibleDeptId(allowedDeptIds, trackRow.department_id, isAdmin)) {
    return null
  }

  const targetName = trackRow?.project_name || asText(query.projectName)
  if (!targetName) return null

  const enrichedList = listProjectTracksEnriched(db, user, {
    limit: 500,
    includeArchived: Boolean(opts.includeArchived),
  })
  const targetNorm = normalizeName(targetName)
  const track = enrichedList.find((p) => (trackRow ? p.id === trackRow.id : normalizeName(p.project_name) === targetNorm)) ?? null
  if (!track && !trackRow) return null

  const changes = trackRow ? listProjectChanges(db, { projectId: trackRow.id, limit: 200 }) : []

  const internalTasks = db
    .prepare(
      `SELECT id, department_id, project_name, task_title, assignee, discipline, start_date, end_date, load_status, nas_ref
       FROM design_tasks WHERE project_name = ? ORDER BY start_date DESC, id DESC LIMIT 100`,
    )
    .all(targetName)
    .filter((r: any) => isAccessibleDeptId(allowedDeptIds, r.department_id, isAdmin))

  const subcontractorsRaw = db
    .prepare(
      `SELECT s.id, s.contract_id, s.vendor_name, s.specialty, s.status, s.subcontract_amount, s.paid_amount, s.invoiced_amount,
              s.contract_source_ref, s.invoice_source_ref, c.project_name
       FROM contract_subcontracts s
       JOIN contracts c ON c.id = s.contract_id
       WHERE c.project_name = ? OR (? IS NOT NULL AND s.contract_id = ?)
       ORDER BY s.updated_at DESC LIMIT 100`,
    )
    .all(targetName, track?.contract_id ?? null, track?.contract_id ?? null) as any[]

  const subcontractors = subcontractorsRaw.map((s) => {
    const base: Record<string, any> = {
      id: Number(s.id),
      contract_id: Number(s.contract_id),
      vendor_name: s.vendor_name,
      specialty: s.specialty,
      status: s.status,
      project_name: s.project_name,
      contract_source_ref: s.contract_source_ref,
    }
    if (canViewFinance) {
      base.subcontract_amount = Number(s.subcontract_amount ?? 0)
      base.paid_amount = Number(s.paid_amount ?? 0)
      base.invoiced_amount = Number(s.invoiced_amount ?? 0)
      base.invoice_source_ref = s.invoice_source_ref
    }
    return base
  })

  const deliverables = db
    .prepare(
      `SELECT id, department_id, project_name, stage, discipline, file_name, version_label, source_ref, note, updated_at
       FROM design_deliverables WHERE project_name = ? ORDER BY updated_at DESC, id DESC LIMIT 100`,
    )
    .all(targetName)
    .filter((r: any) => isAccessibleDeptId(allowedDeptIds, r.department_id, isAdmin))

  const issues = db
    .prepare(
      `SELECT id, department_id, discipline, project_name, symptom, solution, tags, detail_ref, compare_ref, updated_at
       FROM design_issues WHERE project_name = ? ORDER BY updated_at DESC, id DESC LIMIT 100`,
    )
    .all(targetName)
    .filter((r: any) => isAccessibleDeptId(allowedDeptIds, r.department_id, isAdmin))

  const linkedDocs: ProjectLinkedDocView[] = []
  if (allowedSpaceIds.length > 0 && targetNorm.length >= 2) {
    const spPh = allowedSpaceIds.map(() => '?').join(',')
    const docs = db
      .prepare(
        `SELECT d.id, d.space_id, d.department_id, d.indexed_file_id, d.title, d.category, d.doc_source,
                d.source_path, d.file_mtime_date, substr(d.content_md, 1, 240) AS snippet, f.rel_path AS rel_path
         FROM kb_documents d
         LEFT JOIN indexed_files f ON f.id = d.indexed_file_id
         WHERE d.enabled = 1 AND d.space_id IN (${spPh})
         ORDER BY d.updated_at DESC LIMIT 300`,
      )
      .all(...allowedSpaceIds) as any[]
    for (const d of docs) {
      if (!isAccessibleDeptId(allowedDeptIds, d.department_id, isAdmin)) continue
      const hay = normalizeName(`${d.source_path ?? ''} ${d.rel_path ?? ''} ${d.title ?? ''}`)
      if (!hay.includes(targetNorm)) continue
      linkedDocs.push({
        id: Number(d.id),
        title: String(d.title ?? ''),
        category: String(d.category ?? '通用'),
        doc_source: String(d.doc_source ?? 'web'),
        file_mtime_date: String(d.file_mtime_date ?? ''),
        source_ref: buildDocSourceRef(d),
        snippet: String(d.snippet ?? '').replace(/\s+/g, ' ').trim(),
      })
      if (linkedDocs.length >= 50) break
    }
  }

  return {
    track,
    changes,
    staffing: {
      plan: track?.staffing_plan ?? '',
      internalTasks,
      subcontractors,
    },
    linkedDocs,
    deliverables,
    issues,
  }
}
