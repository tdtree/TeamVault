// Phase 3：设计部 5 大模块 DAO（规范 / 成果 / 委外名录 / 技术问题 / 人员排期，全参数化 SQL）
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const STD_STATUS = ['active', 'deprecated']
const LOAD_STATUS = ['normal', 'busy', 'overload', 'done']

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function escapeLike(s: string): string {
  return `%${s.replace(/[\\%_]/g, '\\$&')}%`
}

function requireText(v: unknown, label: string): string {
  const s = asText(v)
  if (!s) throw new Error(`${label}不能为空`)
  return s
}

function requireDate(v: unknown, label: string): string {
  const s = asText(v)
  if (!DATE_RE.test(s)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return s
}

function clampRating(v: unknown, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error('评分必须为数字')
  return Math.max(0, Math.min(5, Math.round(n * 10) / 10))
}

const has = (o: Record<string, any>, k: string) => Object.prototype.hasOwnProperty.call(o, k)

// ==================== 1. 规范查询 ====================

export function listDesignStandards(
  db: Db,
  deptId: number,
  opts: { search?: string; discipline?: string; status?: string } = {},
) {
  const where = ['department_id = ?']
  const params: unknown[] = [deptId]
  const s = asText(opts.search)
  if (s) {
    const p = escapeLike(s)
    where.push(`(code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR discipline LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`)
    params.push(p, p, p, p)
  }
  const d = asText(opts.discipline)
  if (d) {
    where.push('discipline = ?')
    params.push(d)
  }
  const st = asText(opts.status)
  if (st && STD_STATUS.includes(st)) {
    where.push('status = ?')
    params.push(st)
  }
  return db
    .prepare(`SELECT * FROM design_standards WHERE ${where.join(' AND ')} ORDER BY status ASC, code ASC, id DESC LIMIT 500`)
    .all(...params) as any[]
}

export function createDesignStandard(db: Db, deptId: number, input: Record<string, any>, username: string, now = Date.now()) {
  const code = requireText(input.code, '规范编号')
  const name = requireText(input.name, '规范名称')
  const discipline = asText(input.discipline) || '综合'
  const status = asText(input.status) || 'active'
  if (!STD_STATUS.includes(status)) throw new Error('规范状态无效')
  const effectiveDate = asText(input.effective_date ?? input.effectiveDate)
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)
  const info = db
    .prepare(
      `INSERT INTO design_standards (department_id, code, name, discipline, status, effective_date, source_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deptId, code, name, discipline, status, effectiveDate, sourceRef, note, username, now, now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(db, { username, action: 'create_design_standard', target_type: 'design_standard', target_id: id, summary: `新增规范 ${code} ${name}` }, now)
  return db.prepare(`SELECT * FROM design_standards WHERE id = ?`).get(id)
}

export function updateDesignStandard(db: Db, deptId: number, id: number, patch: Record<string, any>, username: string, now = Date.now()) {
  const ex = db.prepare(`SELECT * FROM design_standards WHERE id = ? AND department_id = ?`).get(id, deptId) as any
  if (!ex) return null
  const code = has(patch, 'code') ? requireText(patch.code, '规范编号') : ex.code
  const name = has(patch, 'name') ? requireText(patch.name, '规范名称') : ex.name
  const discipline = has(patch, 'discipline') ? asText(patch.discipline) || '综合' : ex.discipline
  const status = has(patch, 'status') ? asText(patch.status) : ex.status
  if (!STD_STATUS.includes(status)) throw new Error('规范状态无效')
  const effectiveDate = has(patch, 'effective_date') || has(patch, 'effectiveDate') ? asText(patch.effective_date ?? patch.effectiveDate) : ex.effective_date
  const sourceRef = has(patch, 'source_ref') || has(patch, 'sourceRef') ? asText(patch.source_ref ?? patch.sourceRef) : ex.source_ref
  const note = has(patch, 'note') ? asText(patch.note) : ex.note
  db.prepare(
    `UPDATE design_standards SET code = ?, name = ?, discipline = ?, status = ?, effective_date = ?, source_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(code, name, discipline, status, effectiveDate, sourceRef, note, now, id, deptId)
  writeAuditLog(db, { username, action: 'update_design_standard', target_type: 'design_standard', target_id: id, summary: `更新规范 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_standards WHERE id = ?`).get(id)
}

export function deleteDesignStandard(db: Db, deptId: number, id: number, username: string, now = Date.now()): boolean {
  const ex = db.prepare(`SELECT id FROM design_standards WHERE id = ? AND department_id = ?`).get(id, deptId)
  if (!ex) return false
  db.prepare(`DELETE FROM design_standards WHERE id = ? AND department_id = ?`).run(id, deptId)
  writeAuditLog(db, { username, action: 'delete_design_standard', target_type: 'design_standard', target_id: id, summary: `删除规范 #${id}` }, now)
  return true
}

// ==================== 2. 项目成果查询 ====================

export function listDesignDeliverables(
  db: Db,
  deptId: number,
  opts: { search?: string; projectName?: string; stage?: string; discipline?: string } = {},
) {
  const where = ['department_id = ?']
  const params: unknown[] = [deptId]
  const proj = asText(opts.projectName)
  if (proj) {
    where.push('project_name = ?')
    params.push(proj)
  }
  const stage = asText(opts.stage)
  if (stage) {
    where.push('stage = ?')
    params.push(stage)
  }
  const disc = asText(opts.discipline)
  if (disc) {
    where.push('discipline = ?')
    params.push(disc)
  }
  const s = asText(opts.search)
  if (s) {
    const p = escapeLike(s)
    where.push(`(project_name LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR discipline LIKE ? ESCAPE '\\' OR version_label LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`)
    params.push(p, p, p, p, p)
  }
  const items = db
    .prepare(`SELECT * FROM design_deliverables WHERE ${where.join(' AND ')} ORDER BY project_name ASC, stage ASC, discipline ASC, id DESC LIMIT 500`)
    .all(...params) as any[]
  const allMeta = db
    .prepare(`SELECT DISTINCT project_name, stage, discipline FROM design_deliverables WHERE department_id = ? ORDER BY project_name ASC, stage ASC, discipline ASC`)
    .all(deptId) as Array<{ project_name: string; stage: string; discipline: string }>
  const projects = [...new Set(allMeta.map((r) => r.project_name).filter(Boolean))]
  const stages = [...new Set(allMeta.map((r) => r.stage).filter(Boolean))]
  const disciplines = [...new Set(allMeta.map((r) => r.discipline).filter(Boolean))]
  return { items, facets: { projects, stages, disciplines }, tree: allMeta }
}

export function createDesignDeliverable(db: Db, deptId: number, input: Record<string, any>, username: string, now = Date.now()) {
  const projectName = requireText(input.project_name ?? input.projectName, '项目名称')
  const stage = asText(input.stage) || '施工图'
  const discipline = asText(input.discipline) || '综合'
  const fileName = requireText(input.file_name ?? input.fileName, '成果名称')
  const versionLabel = asText(input.version_label ?? input.versionLabel)
  const sourceRef = asText(input.source_ref ?? input.sourceRef)
  const note = asText(input.note)
  const info = db
    .prepare(
      `INSERT INTO design_deliverables (department_id, project_name, stage, discipline, file_name, version_label, source_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deptId, projectName, stage, discipline, fileName, versionLabel, sourceRef, note, username, now, now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(db, { username, action: 'create_design_deliverable', target_type: 'design_deliverable', target_id: id, summary: `新增成果 ${projectName}/${fileName}` }, now)
  return db.prepare(`SELECT * FROM design_deliverables WHERE id = ?`).get(id)
}

export function updateDesignDeliverable(db: Db, deptId: number, id: number, patch: Record<string, any>, username: string, now = Date.now()) {
  const ex = db.prepare(`SELECT * FROM design_deliverables WHERE id = ? AND department_id = ?`).get(id, deptId) as any
  if (!ex) return null
  const projectName = has(patch, 'project_name') || has(patch, 'projectName') ? requireText(patch.project_name ?? patch.projectName, '项目名称') : ex.project_name
  const stage = has(patch, 'stage') ? asText(patch.stage) || '施工图' : ex.stage
  const discipline = has(patch, 'discipline') ? asText(patch.discipline) || '综合' : ex.discipline
  const fileName = has(patch, 'file_name') || has(patch, 'fileName') ? requireText(patch.file_name ?? patch.fileName, '成果名称') : ex.file_name
  const versionLabel = has(patch, 'version_label') || has(patch, 'versionLabel') ? asText(patch.version_label ?? patch.versionLabel) : ex.version_label
  const sourceRef = has(patch, 'source_ref') || has(patch, 'sourceRef') ? asText(patch.source_ref ?? patch.sourceRef) : ex.source_ref
  const note = has(patch, 'note') ? asText(patch.note) : ex.note
  db.prepare(
    `UPDATE design_deliverables SET project_name = ?, stage = ?, discipline = ?, file_name = ?, version_label = ?, source_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(projectName, stage, discipline, fileName, versionLabel, sourceRef, note, now, id, deptId)
  writeAuditLog(db, { username, action: 'update_design_deliverable', target_type: 'design_deliverable', target_id: id, summary: `更新成果 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_deliverables WHERE id = ?`).get(id)
}

export function deleteDesignDeliverable(db: Db, deptId: number, id: number, username: string, now = Date.now()): boolean {
  const ex = db.prepare(`SELECT id FROM design_deliverables WHERE id = ? AND department_id = ?`).get(id, deptId)
  if (!ex) return false
  db.prepare(`DELETE FROM design_deliverables WHERE id = ? AND department_id = ?`).run(id, deptId)
  writeAuditLog(db, { username, action: 'delete_design_deliverable', target_type: 'design_deliverable', target_id: id, summary: `删除成果 #${id}` }, now)
  return true
}

// ==================== 3. 委外名录 ====================

export function listDesignVendors(db: Db, deptId: number, opts: { search?: string; specialty?: string } = {}) {
  const where = ['department_id = ?']
  const params: unknown[] = [deptId]
  const sp = asText(opts.specialty)
  if (sp) {
    where.push(`specialties LIKE ? ESCAPE '\\'`)
    params.push(escapeLike(sp))
  }
  const s = asText(opts.search)
  if (s) {
    const p = escapeLike(s)
    where.push(`(name LIKE ? ESCAPE '\\' OR specialties LIKE ? ESCAPE '\\' OR quote_ref LIKE ? ESCAPE '\\' OR contact LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`)
    params.push(p, p, p, p, p)
  }
  return db
    .prepare(`SELECT * FROM design_vendors WHERE ${where.join(' AND ')} ORDER BY rating DESC, name ASC, id DESC LIMIT 500`)
    .all(...params) as any[]
}

export function createDesignVendor(db: Db, deptId: number, input: Record<string, any>, username: string, now = Date.now()) {
  const name = requireText(input.name, '姓名/团队名称')
  const specialties = asText(input.specialties)
  const quoteRef = asText(input.quote_ref ?? input.quoteRef)
  const rating = clampRating(input.rating, 0)
  const contact = asText(input.contact)
  const portfolioRef = asText(input.portfolio_ref ?? input.portfolioRef)
  const contractRef = asText(input.contract_ref ?? input.contractRef)
  const note = asText(input.note)
  const info = db
    .prepare(
      `INSERT INTO design_vendors (department_id, name, specialties, quote_ref, rating, contact, portfolio_ref, contract_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deptId, name, specialties, quoteRef, rating, contact, portfolioRef, contractRef, note, username, now, now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(db, { username, action: 'create_design_vendor', target_type: 'design_vendor', target_id: id, summary: `新增委外人员 ${name}` }, now)
  return db.prepare(`SELECT * FROM design_vendors WHERE id = ?`).get(id)
}

export function updateDesignVendor(db: Db, deptId: number, id: number, patch: Record<string, any>, username: string, now = Date.now()) {
  const ex = db.prepare(`SELECT * FROM design_vendors WHERE id = ? AND department_id = ?`).get(id, deptId) as any
  if (!ex) return null
  const name = has(patch, 'name') ? requireText(patch.name, '姓名/团队名称') : ex.name
  const specialties = has(patch, 'specialties') ? asText(patch.specialties) : ex.specialties
  const quoteRef = has(patch, 'quote_ref') || has(patch, 'quoteRef') ? asText(patch.quote_ref ?? patch.quoteRef) : ex.quote_ref
  const rating = has(patch, 'rating') ? clampRating(patch.rating, Number(ex.rating)) : Number(ex.rating)
  const contact = has(patch, 'contact') ? asText(patch.contact) : ex.contact
  const portfolioRef = has(patch, 'portfolio_ref') || has(patch, 'portfolioRef') ? asText(patch.portfolio_ref ?? patch.portfolioRef) : ex.portfolio_ref
  const contractRef = has(patch, 'contract_ref') || has(patch, 'contractRef') ? asText(patch.contract_ref ?? patch.contractRef) : ex.contract_ref
  const note = has(patch, 'note') ? asText(patch.note) : ex.note
  db.prepare(
    `UPDATE design_vendors SET name = ?, specialties = ?, quote_ref = ?, rating = ?, contact = ?, portfolio_ref = ?, contract_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(name, specialties, quoteRef, rating, contact, portfolioRef, contractRef, note, now, id, deptId)
  writeAuditLog(db, { username, action: 'update_design_vendor', target_type: 'design_vendor', target_id: id, summary: `更新委外人员 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_vendors WHERE id = ?`).get(id)
}

export function deleteDesignVendor(db: Db, deptId: number, id: number, username: string, now = Date.now()): boolean {
  const ex = db.prepare(`SELECT id FROM design_vendors WHERE id = ? AND department_id = ?`).get(id, deptId)
  if (!ex) return false
  db.prepare(`DELETE FROM design_vendors WHERE id = ? AND department_id = ?`).run(id, deptId)
  writeAuditLog(db, { username, action: 'delete_design_vendor', target_type: 'design_vendor', target_id: id, summary: `删除委外人员 #${id}` }, now)
  return true
}

// ==================== 4. 技术问题库 ====================

export function listDesignIssues(
  db: Db,
  deptId: number,
  opts: { search?: string; discipline?: string; tag?: string } = {},
) {
  const where = ['department_id = ?']
  const params: unknown[] = [deptId]
  const d = asText(opts.discipline)
  if (d) {
    where.push('discipline = ?')
    params.push(d)
  }
  const tag = asText(opts.tag)
  if (tag) {
    where.push(`tags LIKE ? ESCAPE '\\'`)
    params.push(escapeLike(tag))
  }
  const s = asText(opts.search)
  if (s) {
    const p = escapeLike(s)
    where.push(`(project_name LIKE ? ESCAPE '\\' OR symptom LIKE ? ESCAPE '\\' OR solution LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR discipline LIKE ? ESCAPE '\\')`)
    params.push(p, p, p, p, p)
  }
  return db
    .prepare(`SELECT * FROM design_issues WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT 500`)
    .all(...params) as any[]
}

export function createDesignIssue(db: Db, deptId: number, input: Record<string, any>, username: string, now = Date.now()) {
  const discipline = asText(input.discipline) || '综合'
  const projectName = asText(input.project_name ?? input.projectName)
  const symptom = requireText(input.symptom, '问题现象')
  const solution = asText(input.solution)
  const tags = asText(input.tags)
  const detailRef = asText(input.detail_ref ?? input.detailRef)
  const compareRef = asText(input.compare_ref ?? input.compareRef)
  const note = asText(input.note)
  const info = db
    .prepare(
      `INSERT INTO design_issues (department_id, discipline, project_name, symptom, solution, tags, detail_ref, compare_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deptId, discipline, projectName, symptom, solution, tags, detailRef, compareRef, note, username, now, now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(db, { username, action: 'create_design_issue', target_type: 'design_issue', target_id: id, summary: `新增技术问题 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_issues WHERE id = ?`).get(id)
}

export function updateDesignIssue(db: Db, deptId: number, id: number, patch: Record<string, any>, username: string, now = Date.now()) {
  const ex = db.prepare(`SELECT * FROM design_issues WHERE id = ? AND department_id = ?`).get(id, deptId) as any
  if (!ex) return null
  const discipline = has(patch, 'discipline') ? asText(patch.discipline) || '综合' : ex.discipline
  const projectName = has(patch, 'project_name') || has(patch, 'projectName') ? asText(patch.project_name ?? patch.projectName) : ex.project_name
  const symptom = has(patch, 'symptom') ? requireText(patch.symptom, '问题现象') : ex.symptom
  const solution = has(patch, 'solution') ? asText(patch.solution) : ex.solution
  const tags = has(patch, 'tags') ? asText(patch.tags) : ex.tags
  const detailRef = has(patch, 'detail_ref') || has(patch, 'detailRef') ? asText(patch.detail_ref ?? patch.detailRef) : ex.detail_ref
  const compareRef = has(patch, 'compare_ref') || has(patch, 'compareRef') ? asText(patch.compare_ref ?? patch.compareRef) : ex.compare_ref
  const note = has(patch, 'note') ? asText(patch.note) : ex.note
  db.prepare(
    `UPDATE design_issues SET discipline = ?, project_name = ?, symptom = ?, solution = ?, tags = ?, detail_ref = ?, compare_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(discipline, projectName, symptom, solution, tags, detailRef, compareRef, note, now, id, deptId)
  writeAuditLog(db, { username, action: 'update_design_issue', target_type: 'design_issue', target_id: id, summary: `更新技术问题 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_issues WHERE id = ?`).get(id)
}

export function deleteDesignIssue(db: Db, deptId: number, id: number, username: string, now = Date.now()): boolean {
  const ex = db.prepare(`SELECT id FROM design_issues WHERE id = ? AND department_id = ?`).get(id, deptId)
  if (!ex) return false
  db.prepare(`DELETE FROM design_issues WHERE id = ? AND department_id = ?`).run(id, deptId)
  writeAuditLog(db, { username, action: 'delete_design_issue', target_type: 'design_issue', target_id: id, summary: `删除技术问题 #${id}` }, now)
  return true
}

// ==================== 5. 人员排期甘特表 ====================

export function listDesignTasks(
  db: Db,
  deptId: number,
  opts: { search?: string; assignee?: string; loadStatus?: string } = {},
) {
  const where = ['department_id = ?']
  const params: unknown[] = [deptId]
  const a = asText(opts.assignee)
  if (a) {
    where.push('assignee = ?')
    params.push(a)
  }
  const ls = asText(opts.loadStatus)
  if (ls && LOAD_STATUS.includes(ls)) {
    where.push('load_status = ?')
    params.push(ls)
  }
  const s = asText(opts.search)
  if (s) {
    const p = escapeLike(s)
    where.push(`(project_name LIKE ? ESCAPE '\\' OR task_title LIKE ? ESCAPE '\\' OR assignee LIKE ? ESCAPE '\\' OR discipline LIKE ? ESCAPE '\\')`)
    params.push(p, p, p, p)
  }
  const items = db
    .prepare(`SELECT * FROM design_tasks WHERE ${where.join(' AND ')} ORDER BY assignee ASC, start_date ASC, id ASC LIMIT 500`)
    .all(...params) as any[]
  const assignees = [...new Set(items.map((r) => String(r.assignee || '')).filter(Boolean))]
  return { items, assignees }
}

export function createDesignTask(db: Db, deptId: number, input: Record<string, any>, username: string, now = Date.now()) {
  const projectName = requireText(input.project_name ?? input.projectName, '项目名称')
  const taskTitle = requireText(input.task_title ?? input.taskTitle, '任务节点名称')
  const assignee = requireText(input.assignee, '负责人')
  const discipline = asText(input.discipline) || '综合'
  const startDate = requireDate(input.start_date ?? input.startDate, '开始日期')
  const endDate = requireDate(input.end_date ?? input.endDate, '结束日期')
  if (endDate < startDate) throw new Error('结束日期不能早于开始日期')
  const loadStatus = asText(input.load_status ?? input.loadStatus) || 'normal'
  if (!LOAD_STATUS.includes(loadStatus)) throw new Error('负荷状态无效')
  const nasRef = asText(input.nas_ref ?? input.nasRef)
  const note = asText(input.note)
  const info = db
    .prepare(
      `INSERT INTO design_tasks (department_id, project_name, task_title, assignee, discipline, start_date, end_date, load_status, nas_ref, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deptId, projectName, taskTitle, assignee, discipline, startDate, endDate, loadStatus, nasRef, note, username, now, now)
  const id = Number(info.lastInsertRowid)
  writeAuditLog(db, { username, action: 'create_design_task', target_type: 'design_task', target_id: id, summary: `新增排期 ${assignee} / ${taskTitle}` }, now)
  return db.prepare(`SELECT * FROM design_tasks WHERE id = ?`).get(id)
}

export function updateDesignTask(db: Db, deptId: number, id: number, patch: Record<string, any>, username: string, now = Date.now()) {
  const ex = db.prepare(`SELECT * FROM design_tasks WHERE id = ? AND department_id = ?`).get(id, deptId) as any
  if (!ex) return null
  const projectName = has(patch, 'project_name') || has(patch, 'projectName') ? requireText(patch.project_name ?? patch.projectName, '项目名称') : ex.project_name
  const taskTitle = has(patch, 'task_title') || has(patch, 'taskTitle') ? requireText(patch.task_title ?? patch.taskTitle, '任务节点名称') : ex.task_title
  const assignee = has(patch, 'assignee') ? requireText(patch.assignee, '负责人') : ex.assignee
  const discipline = has(patch, 'discipline') ? asText(patch.discipline) || '综合' : ex.discipline
  const startDate = has(patch, 'start_date') || has(patch, 'startDate') ? requireDate(patch.start_date ?? patch.startDate, '开始日期') : ex.start_date
  const endDate = has(patch, 'end_date') || has(patch, 'endDate') ? requireDate(patch.end_date ?? patch.endDate, '结束日期') : ex.end_date
  if (endDate < startDate) throw new Error('结束日期不能早于开始日期')
  const loadStatus = has(patch, 'load_status') || has(patch, 'loadStatus') ? asText(patch.load_status ?? patch.loadStatus) : ex.load_status
  if (!LOAD_STATUS.includes(loadStatus)) throw new Error('负荷状态无效')
  const nasRef = has(patch, 'nas_ref') || has(patch, 'nasRef') ? asText(patch.nas_ref ?? patch.nasRef) : ex.nas_ref
  const note = has(patch, 'note') ? asText(patch.note) : ex.note
  db.prepare(
    `UPDATE design_tasks SET project_name = ?, task_title = ?, assignee = ?, discipline = ?, start_date = ?, end_date = ?, load_status = ?, nas_ref = ?, note = ?, updated_at = ?
     WHERE id = ? AND department_id = ?`,
  ).run(projectName, taskTitle, assignee, discipline, startDate, endDate, loadStatus, nasRef, note, now, id, deptId)
  writeAuditLog(db, { username, action: 'update_design_task', target_type: 'design_task', target_id: id, summary: `更新排期 #${id}` }, now)
  return db.prepare(`SELECT * FROM design_tasks WHERE id = ?`).get(id)
}

export function deleteDesignTask(db: Db, deptId: number, id: number, username: string, now = Date.now()): boolean {
  const ex = db.prepare(`SELECT id FROM design_tasks WHERE id = ? AND department_id = ?`).get(id, deptId)
  if (!ex) return false
  db.prepare(`DELETE FROM design_tasks WHERE id = ? AND department_id = ?`).run(id, deptId)
  writeAuditLog(db, { username, action: 'delete_design_task', target_type: 'design_task', target_id: id, summary: `删除排期 #${id}` }, now)
  return true
}
