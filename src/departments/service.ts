import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDefaultMemberUser, resolveRealInsideRoot, type AuthUser } from '../auth/permissions.js'
import type { Db } from '../ledger/db.js'
import type {
  DepartmentMemoryHistoryRow,
  DepartmentMemorySource,
  DepartmentRow,
} from '../ledger/types.js'

export interface PluginCatalogItem {
  code: string
  name: string
  description: string
  hidden?: boolean
}

// 10 个原子业务插件 + 板块专属插件（与预置部门挂载项一一对应）
export const PLUGIN_CATALOG: PluginCatalogItem[] = [
  { code: 'contracts', name: '合同与收款', description: '合同台账、分期收款节点与回款进度' },
  { code: 'invoices', name: '发票与账龄', description: '开票记录、作废红冲与应收账龄' },
  { code: 'bank_flows', name: '银行流水', description: '对公流水导入、去重与智能核销' },
  { code: 'branch_fees', name: '分公司管理费', description: '分公司管理费计提、实收与欠缴跟踪' },
  { code: 'quotes', name: '历史报价', description: '客户历史报价查询与防报错' },
  { code: 'aliases', name: '客户主体别名', description: '客户/主体别名归一与规范全称匹配' },
  { code: 'contract_drafter', name: '模板与合同起草', description: 'Word 模板管理、变量扫描、合同起草与转财务草稿' },
  { code: 'kb_docs', name: '通用知识库', description: '网页文档、手册制度与混合检索' },
  { code: 'nas_spaces', name: 'NAS 空间', description: '只读挂载空间的文档索引与压缩包直读' },
  { code: 'doc_templates', name: '模板与合同起草', description: 'Word 模板管理、变量扫描、合同起草与转财务草稿（兼容旧编码，与合同起草合并显示）', hidden: true },
  { code: 'company_certs', name: '企业证照', description: '营业执照、资质证书与年检期限管理' },
  { code: 'registered_staff', name: '注册人员', description: '注册人员证照、聘用与继续教育期限管理' },
  { code: 'employees', name: '员工档案', description: '员工劳动合同、试用期与人事档案' },
  { code: 'cert_packager', name: '投标证照打包', description: '投标证照一键带水印 ZIP 打包' },
  { code: 'outputs', name: '部门成品库', description: '多表整合汇总、新编表格与部门可读写成品库' },
  { code: 'private_ledger', name: '私账记账', description: '高密级多工作表私账流水、账户余额与分类统计（独立白名单授权）' },
  { code: 'design_standards', name: '设计规范库', description: '建筑/结构/机电等现行与作废规范库，联动 NAS 在线预览' },
  { code: 'design_deliverables', name: '设计图纸成果', description: '按项目/阶段/专业树状归档与在线阅图' },
  { code: 'design_vendors', name: '委外分包名录', description: '设计委外团队专业、报价参考、评分及作品集' },
  { code: 'design_issues', name: '审图与技术问题', description: '审图意见、技术问题现象与节点详图对比' },
  { code: 'design_schedule', name: '人员排期', description: '人员 × 时间轴轻量排期甘特表与负荷预警' },
  { code: 'deposits', name: '保证金追踪', description: '投标/履约/质保金支付、应退日期与未退回跟踪' },
  { code: 'project_tracking', name: '项目持续跟进', description: '项目概况、甲方要求、中间多次变更、分包人员安排与进度' },
]

const PLUGIN_CODES = new Set(PLUGIN_CATALOG.map((p) => p.code))

export const DEPARTMENT_CODE_REGEX = /^[a-z0-9][a-z0-9_-]{1,39}$/

// 4 大预置部门记忆引导模板（首次初始化写入，不覆盖已有文件）
export const DEFAULT_DEPARTMENT_TEMPLATES: Record<string, string> = {
  finance: `# 财务部 · 部门记忆

> 本文件由部门负责人维护，对话与提取时自动注入（最多 3,000 字符）。请保持精简、准确。

## 结算与收款口径
- 合同收款节点以合同分期为准，已开票未回款按发票账龄统计。
- 作废 / 红冲发票不计入开票金额。

## 常用抬头与主体
- （待补充）总公司 / 分公司开票主体、开户行与账号。

## 审批红线
- 任何台账写入须先进入待确认草稿箱，人工确认后方可生效。
- 分公司管理费欠缴需提前 15 天提醒业务负责人。
`,
  design: `# 设计部 · 部门记忆

> 本文件由部门负责人维护，对话与起草文档时自动注入（最多 3,000 字符）。

## 技术标准与图集
- （待补充）常用规范、图集版本与引用优先级。

## 出图审图盖章规范
- （待补充）出图流程、审图节点与盖章要求。

## 知识库同步
- NAS 挂载目录只读同步，压缩包支持直读，表格续表自动带表头。
`,
  business: `# 业务部 · 部门记忆

> 本文件由部门负责人维护，对话与起草合同时自动注入（最多 3,000 字符）。

## 客户主体与别名
- 报价与合同中的客户名称以 entity_aliases 规范全称为准。

## 报价口径
- （待补充）常用折扣、税费与报价有效期说明。

## 合同起草
- 按 Word 模板起草合同，缺失变量须人工补全后再导出。
`,
  admin_ops: `# 综合部 · 部门记忆

> 本文件由部门负责人维护，对话与起草文档时自动注入（最多 3,000 字符）。

## 证照与年检
- 营业执照、资质证书、安全许可到期前 60 天提醒。

## 人员与合同
- 注册人员继续教育与聘用合同到期前 60 天提醒；员工劳动合同到期前 45 天提醒。

## 投标证照打包
- 打包件默认加用途水印，仅限授权项目使用。
`,
}

function templateForDepartment(code: string, name: string): string {
  if (DEFAULT_DEPARTMENT_TEMPLATES[code]) return DEFAULT_DEPARTMENT_TEMPLATES[code]
  return `# ${name} · 部门记忆

> 本文件由部门负责人维护，对话与起草文档时自动注入（最多 3,000 字符）。

## 职责范围
- （待补充）

## 工作约定
- （待补充）
`
}

export interface DepartmentView {
  id: number
  code: string
  name: string
  icon: string
  description: string
  enabledPlugins: string[]
  nasSpaceIds: number[]
  memoryFilePath: string
  sortOrder: number
  enabled: boolean
  updatedAt: number
  canEditMemory: boolean
  role?: DepartmentRole
}

// 部门角色：read 只读 / write 可写业务与成果 / lead 负责人（可编辑部门记忆）
export type DepartmentRole = 'read' | 'write' | 'lead'

function parseStringArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

function parseIdArray(raw: unknown): number[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'))
    if (!Array.isArray(parsed)) return []
    return parsed.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)
  } catch {
    return []
  }
}

function toView(row: DepartmentRow, canEditMemory: boolean, role?: DepartmentRole): DepartmentView {
  return {
    id: Number(row.id),
    code: row.code,
    name: row.name,
    icon: row.icon,
    description: row.description,
    enabledPlugins: parseStringArray(row.enabled_plugins_json),
    nasSpaceIds: parseIdArray(row.nas_space_ids_json),
    memoryFilePath: row.memory_file_path,
    sortOrder: Number(row.sort_order),
    enabled: Number(row.enabled) === 1,
    updatedAt: Number(row.updated_at),
    canEditMemory,
    role,
  }
}

export function assertValidDepartmentCode(code: string): string {
  const value = String(code ?? '').trim()
  if (!DEPARTMENT_CODE_REGEX.test(value)) {
    throw new Error('部门编码只能由 2-40 位小写字母、数字、下划线或短横线组成，且以字母或数字开头')
  }
  return value
}

function validatePlugins(plugins: unknown): string[] {
  if (!Array.isArray(plugins)) throw new Error('enabledPlugins 必须是数组')
  const out: string[] = []
  for (const raw of plugins) {
    const code = String(raw ?? '').trim()
    if (!PLUGIN_CODES.has(code)) throw new Error(`未知的插件编码：${code || '(空)'}`)
    if (!out.includes(code)) out.push(code)
  }
  return out
}

function validateSpaceIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) throw new Error('nasSpaceIds 必须是数组')
  const out: number[] = []
  for (const raw of ids) {
    const id = Number(raw)
    if (!Number.isInteger(id) || id <= 0) throw new Error('nasSpaceIds 只能包含正整数空间编号')
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function getDepartmentRow(db: Db, deptId: number): DepartmentRow | undefined {
  if (!Number.isInteger(deptId) || deptId <= 0) return undefined
  return db.prepare(`SELECT * FROM departments WHERE id = ?`).get(deptId) as DepartmentRow | undefined
}

function requireDepartmentRow(db: Db, deptId: number): DepartmentRow {
  const row = getDepartmentRow(db, deptId)
  if (!row) throw new Error(`部门板块 #${deptId} 不存在`)
  return row
}

function isActiveUser(user: AuthUser | null | undefined): user is AuthUser {
  if (!user) return false
  if (user.active !== undefined && Number(user.active) !== 1) return false
  return true
}

// 校验部门编码并返回 dataDir/departments/<code>/MEMORY.md 的 realpath 受控路径
export function resolveMemoryFilePath(dataDir: string, code: string): string {
  const safeCode = assertValidDepartmentCode(code)
  const deptRoot = join(dataDir, 'departments')
  mkdirSync(deptRoot, { recursive: true })
  return resolveRealInsideRoot(deptRoot, `${safeCode}/MEMORY.md`)
}

// 为所有启用部门补齐缺失的 MEMORY.md（已存在文件绝不覆盖）
export function ensureDefaultDepartmentMemories(db: Db, dataDir: string): void {
  const rows = db
    .prepare(`SELECT * FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`)
    .all() as DepartmentRow[]
  for (const row of rows) {
    const filePath = resolveMemoryFilePath(dataDir, row.code)
    if (existsSync(filePath)) continue
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, templateForDepartment(row.code, row.name), 'utf8')
  }
}

export function listDepartments(db: Db, opts: { includeDisabled?: boolean } = {}): DepartmentView[] {
  const rows = (
    opts.includeDisabled
      ? db.prepare(`SELECT * FROM departments ORDER BY sort_order ASC, id ASC`).all()
      : db.prepare(`SELECT * FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`).all()
  ) as DepartmentRow[]
  return rows.map((row) => toView(row, false))
}

// 管理员：全部启用部门且可编辑记忆；默认普通成员：[]；普通用户：仅显式授权部门
export function listDepartmentsForUser(db: Db, user: AuthUser): DepartmentView[] {
  if (!isActiveUser(user)) return []
  if (isDefaultMemberUser(user)) return []
  if (Number(user.is_admin) === 1) {
    return listDepartments(db).map((view) => ({ ...view, canEditMemory: true, role: 'lead' as const }))
  }
  if (!Number.isInteger(user.id) || user.id <= 0) return []
  const rows = db
    .prepare(
      `SELECT d.*, ud.can_edit_memory AS ud_can_edit_memory, ud.role AS ud_role
       FROM user_departments ud
       JOIN departments d ON d.id = ud.department_id
       WHERE ud.user_id = ? AND d.enabled = 1
       ORDER BY d.sort_order ASC, d.id ASC`,
    )
    .all(user.id) as Array<DepartmentRow & { ud_can_edit_memory: number; ud_role?: string }>
  return rows.map((row) => {
    const role = normalizeRole(row.ud_role, row.ud_can_edit_memory)
    return toView(row, role === 'lead', role)
  })
}

function normalizeRole(rawRole: unknown, canEditMemory: unknown): DepartmentRole {
  const role = String(rawRole ?? '')
  if (role === 'read' || role === 'write' || role === 'lead') return role
  // 旧库无 role 列值：按 can_edit_memory 回退
  return Number(canEditMemory) === 1 ? 'lead' : 'write'
}

// 用户在指定部门的角色（admin => lead；默认成员/未授权 => none）
export function getDepartmentRole(
  db: Db,
  user: AuthUser | null | undefined,
  deptId: number,
): 'none' | DepartmentRole {
  if (!isActiveUser(user)) return 'none'
  if (isDefaultMemberUser(user)) return 'none'
  const row = getDepartmentRow(db, deptId)
  if (!row) return 'none'
  if (Number(user.is_admin) === 1) return 'lead'
  if (Number(row.enabled) !== 1) return 'none'
  if (!Number.isInteger(user.id) || user.id <= 0) return 'none'
  const grant = db
    .prepare(
      `SELECT role, can_edit_memory FROM user_departments WHERE user_id = ? AND department_id = ? LIMIT 1`,
    )
    .get(user.id, deptId) as { role?: string; can_edit_memory?: number } | undefined
  if (!grant) return 'none'
  return normalizeRole(grant.role, grant.can_edit_memory)
}

// 可写部门业务与成果库（write / lead / admin）
export function canWriteDepartment(
  db: Db,
  user: AuthUser | null | undefined,
  deptId: number,
): boolean {
  const role = getDepartmentRole(db, user, deptId)
  return role === 'write' || role === 'lead'
}

// 部门负责人（可编辑部门记忆与删除成果）
export function canLeadDepartment(
  db: Db,
  user: AuthUser | null | undefined,
  deptId: number,
): boolean {
  return getDepartmentRole(db, user, deptId) === 'lead'
}

export function canAccessDepartment(db: Db, user: AuthUser | null | undefined, deptId: number): boolean {
  return getDepartmentRole(db, user, deptId) !== 'none'
}

// 部门记忆编辑权与部门负责人对齐
export function canEditDepartmentMemory(
  db: Db,
  user: AuthUser | null | undefined,
  deptId: number,
): boolean {
  return canLeadDepartment(db, user, deptId)
}

export interface CreateDepartmentInput {
  code: string
  name: string
  icon?: string
  description?: string
  enabledPlugins?: string[]
  nasSpaceIds?: number[]
  sortOrder?: number
  enabled?: boolean
}

export function createDepartment(db: Db, input: CreateDepartmentInput, now: number = Date.now()): DepartmentView {
  const code = assertValidDepartmentCode(input.code)
  const name = String(input.name ?? '').trim()
  if (!name) throw new Error('部门名称不能为空')
  const existing = db.prepare(`SELECT id FROM departments WHERE code = ?`).get(code) as
    | { id: number }
    | undefined
  if (existing) throw new Error(`部门编码已存在：${code}`)
  const plugins = validatePlugins(input.enabledPlugins ?? ['kb_docs'])
  const spaceIds = validateSpaceIds(input.nasSpaceIds ?? [])
  const icon = String(input.icon ?? '').trim() || 'folder'
  const description = String(input.description ?? '').trim()
  const sortOrder = Number.isFinite(Number(input.sortOrder)) ? Number(input.sortOrder) : 10
  const enabled = input.enabled === false ? 0 : 1

  const info = db
    .prepare(
      `INSERT INTO departments
         (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      code,
      name,
      icon,
      description,
      JSON.stringify(plugins),
      JSON.stringify(spaceIds),
      `departments/${code}/MEMORY.md`,
      sortOrder,
      enabled,
      now,
    )
  const row = requireDepartmentRow(db, Number(info.lastInsertRowid))
  return toView(row, false)
}

export interface UpdateDepartmentInput {
  name?: string
  icon?: string
  description?: string
  enabledPlugins?: string[]
  nasSpaceIds?: number[]
  sortOrder?: number
  enabled?: boolean
}

export function updateDepartment(
  db: Db,
  deptId: number,
  input: UpdateDepartmentInput,
  now: number = Date.now(),
): DepartmentView {
  const row = requireDepartmentRow(db, deptId)
  const name = input.name !== undefined ? String(input.name).trim() : row.name
  if (!name) throw new Error('部门名称不能为空')
  const icon = input.icon !== undefined ? String(input.icon).trim() || 'folder' : row.icon
  const description =
    input.description !== undefined ? String(input.description).trim() : row.description
  const plugins =
    input.enabledPlugins !== undefined
      ? validatePlugins(input.enabledPlugins)
      : parseStringArray(row.enabled_plugins_json)
  const spaceIds =
    input.nasSpaceIds !== undefined
      ? validateSpaceIds(input.nasSpaceIds)
      : parseIdArray(row.nas_space_ids_json)
  const sortOrder =
    input.sortOrder !== undefined && Number.isFinite(Number(input.sortOrder))
      ? Number(input.sortOrder)
      : Number(row.sort_order)
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(row.enabled)

  db.prepare(
    `UPDATE departments
     SET name = ?, icon = ?, description = ?, enabled_plugins_json = ?, nas_space_ids_json = ?,
         sort_order = ?, enabled = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    name,
    icon,
    description,
    JSON.stringify(plugins),
    JSON.stringify(spaceIds),
    sortOrder,
    enabled,
    now,
    deptId,
  )
  return toView(requireDepartmentRow(db, deptId), false)
}

// 被模板引用时软停用（保留数据与记忆文件），否则物理删除该部门行（历史/授权级联删除）
export function deleteDepartment(
  db: Db,
  deptId: number,
  now: number = Date.now(),
): { id: number; deleted: boolean; disabled: boolean } {
  requireDepartmentRow(db, deptId)
  const ref = db
    .prepare(`SELECT COUNT(*) AS c FROM doc_templates WHERE department_id = ?`)
    .get(deptId) as { c: number }
  if (Number(ref.c) > 0) {
    db.prepare(`UPDATE departments SET enabled = 0, updated_at = ? WHERE id = ?`).run(now, deptId)
    return { id: deptId, deleted: false, disabled: true }
  }
  db.prepare(`DELETE FROM departments WHERE id = ?`).run(deptId)
  return { id: deptId, deleted: true, disabled: false }
}

export interface DepartmentUserView {
  userId: number
  username: string
  displayName: string
  canEditMemory: boolean
  role?: DepartmentRole
}

export function listDepartmentUsers(db: Db, deptId: number): DepartmentUserView[] {
  requireDepartmentRow(db, deptId)
  const rows = db
    .prepare(
      `SELECT u.id AS user_id, u.username AS username, u.display_name AS display_name,
              ud.can_edit_memory AS can_edit_memory, ud.role AS role
       FROM user_departments ud
       JOIN users u ON u.id = ud.user_id
       WHERE ud.department_id = ?
       ORDER BY u.id ASC`,
    )
    .all(deptId) as Array<{
    user_id: number
    username: string
    display_name: string
    can_edit_memory: number
    role?: string
  }>
  return rows.map((r) => {
    const role = normalizeRole(r.role, r.can_edit_memory)
    return {
      userId: Number(r.user_id),
      username: r.username,
      displayName: r.display_name,
      canEditMemory: role === 'lead',
      role,
    }
  })
}

export interface DepartmentUserGrant {
  userId: number
  role?: DepartmentRole
  canEditMemory?: boolean
}

// 全量替换某部门的用户授权列表（事务内先清后插）；can_edit_memory 与 role 同步
// 返回值保持既有 PUT 响应契约（不含 role），role 请从 listDepartmentUsers / matrix 读取
export function setDepartmentUsers(
  db: Db,
  deptId: number,
  grants: DepartmentUserGrant[],
): DepartmentUserView[] {
  requireDepartmentRow(db, deptId)
  if (!Array.isArray(grants)) throw new Error('用户授权列表必须是数组')
  const seen = new Set<number>()
  const normalized: Array<{ userId: number; role: DepartmentRole; canEditMemory: number }> = []
  for (const grant of grants) {
    const userId = Number(grant?.userId)
    if (!Number.isInteger(userId) || userId <= 0) throw new Error('用户授权包含无效用户编号')
    if (seen.has(userId)) throw new Error(`用户授权重复：用户 #${userId}`)
    seen.add(userId)
    const userRow = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId) as
      | { id: number }
      | undefined
    if (!userRow) throw new Error(`用户 #${userId} 不存在`)
    const role = resolveGrantRole(grant)
    normalized.push({ userId, role, canEditMemory: role === 'lead' ? 1 : 0 })
  }
  const run = db.transaction(() => {
    db.prepare(`DELETE FROM user_departments WHERE department_id = ?`).run(deptId)
    const insert = db.prepare(
      `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, ?, ?)`,
    )
    for (const item of normalized) insert.run(item.userId, deptId, item.canEditMemory, item.role)
  })
  run()
  return listDepartmentUsers(db, deptId).map(({ role: _role, ...rest }) => rest)
}

function resolveGrantRole(grant: DepartmentUserGrant): DepartmentRole {
  const raw = String(grant?.role ?? '')
  if (raw === 'read' || raw === 'write' || raw === 'lead') return raw
  if (raw && raw !== 'none') throw new Error(`无效的部门角色：${raw}`)
  // 未显式传 role 时按旧的 canEditMemory 布尔语义回退（true => lead，否则 write）
  return grant?.canEditMemory ? 'lead' : 'write'
}

export interface DepartmentRoleMatrixUser {
  id: number
  username: string
  displayName: string
  isAdmin: boolean
  active: boolean
}

export interface DepartmentRoleMatrixDept {
  id: number
  code: string
  name: string
  enabled: boolean
}

export interface DepartmentRoleMatrix {
  users: DepartmentRoleMatrixUser[]
  departments: DepartmentRoleMatrixDept[]
  roles: Record<string, Record<string, 'none' | DepartmentRole>>
}

// 全量 User × Department 角色矩阵（管理员专属视图）
export function getDepartmentRoleMatrix(db: Db): DepartmentRoleMatrix {
  const userRows = db
    .prepare(`SELECT id, username, display_name, is_admin, active FROM users ORDER BY id ASC`)
    .all() as Array<{
    id: number
    username: string
    display_name: string
    is_admin: number
    active: number
  }>
  const deptRows = db
    .prepare(`SELECT id, code, name, enabled FROM departments ORDER BY sort_order ASC, id ASC`)
    .all() as Array<{ id: number; code: string; name: string; enabled: number }>
  const grantRows = db
    .prepare(`SELECT user_id, department_id, role, can_edit_memory FROM user_departments`)
    .all() as Array<{
    user_id: number
    department_id: number
    role?: string
    can_edit_memory: number
  }>
  const grantMap = new Map<string, DepartmentRole>()
  for (const g of grantRows) {
    grantMap.set(`${g.user_id}:${g.department_id}`, normalizeRole(g.role, g.can_edit_memory))
  }
  const roles: Record<string, Record<string, 'none' | DepartmentRole>> = {}
  for (const u of userRows) {
    const perDept: Record<string, 'none' | DepartmentRole> = {}
    for (const d of deptRows) {
      if (Number(u.is_admin) === 1) perDept[String(d.id)] = 'lead'
      else perDept[String(d.id)] = grantMap.get(`${u.id}:${d.id}`) ?? 'none'
    }
    roles[String(u.id)] = perDept
  }
  return {
    users: userRows.map((u) => ({
      id: Number(u.id),
      username: u.username,
      displayName: u.display_name,
      isAdmin: Number(u.is_admin) === 1,
      active: Number(u.active) === 1,
    })),
    departments: deptRows.map((d) => ({
      id: Number(d.id),
      code: d.code,
      name: d.name,
      enabled: Number(d.enabled) === 1,
    })),
    roles,
  }
}

// 按矩阵写入角色（none 删除授权；其余 upsert 并同步 can_edit_memory）
export function setDepartmentRoleMatrix(
  db: Db,
  roles: Record<string, Record<string, string>>,
): DepartmentRoleMatrix {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) {
    throw new Error('roles 必须是 { 用户编号: { 部门编号: 角色 } } 对象')
  }
  const entries: Array<{ userId: number; deptId: number; role: 'none' | DepartmentRole }> = []
  for (const [userIdRaw, perDept] of Object.entries(roles)) {
    const userId = Number(userIdRaw)
    if (!Number.isInteger(userId) || userId <= 0) throw new Error(`无效的用户编号：${userIdRaw}`)
    const userRow = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId) as
      | { id: number }
      | undefined
    if (!userRow) throw new Error(`用户 #${userId} 不存在`)
    if (!perDept || typeof perDept !== 'object') continue
    for (const [deptIdRaw, roleRaw] of Object.entries(perDept)) {
      const deptId = Number(deptIdRaw)
      if (!Number.isInteger(deptId) || deptId <= 0) throw new Error(`无效的部门编号：${deptIdRaw}`)
      const role = String(roleRaw ?? 'none')
      if (role !== 'none' && role !== 'read' && role !== 'write' && role !== 'lead') {
        throw new Error(`无效的部门角色：${role}`)
      }
      entries.push({ userId, deptId, role })
    }
  }
  const run = db.transaction(() => {
    const del = db.prepare(
      `DELETE FROM user_departments WHERE user_id = ? AND department_id = ?`,
    )
    const upsert = db.prepare(
      `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, department_id) DO UPDATE SET can_edit_memory = excluded.can_edit_memory, role = excluded.role`,
    )
    for (const e of entries) {
      requireDepartmentRow(db, e.deptId)
      if (e.role === 'none') del.run(e.userId, e.deptId)
      else upsert.run(e.userId, e.deptId, e.role === 'lead' ? 1 : 0, e.role)
    }
  })
  run()
  return getDepartmentRoleMatrix(db)
}

export type LineDiffOp = { kind: 'same' | 'add' | 'del'; line: string }

function splitLines(text: string): string[] {
  const norm = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (norm === '') return []
  const lines = norm.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

// 简单 LCS 行级 Diff（超大文本退化为前后缀裁剪，避免 O(n*m) 内存爆炸）
export function computeLineDiff(oldMd: string, newMd: string): LineDiffOp[] {
  const a = splitLines(oldMd)
  const b = splitLines(newMd)
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []

  if (n * m > 4_000_000) {
    let prefix = 0
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++
    let suffix = 0
    while (
      suffix < n - prefix &&
      suffix < m - prefix &&
      a[n - 1 - suffix] === b[m - 1 - suffix]
    ) {
      suffix++
    }
    const ops: LineDiffOp[] = []
    for (let i = 0; i < prefix; i++) ops.push({ kind: 'same', line: a[i] })
    for (let i = prefix; i < n - suffix; i++) ops.push({ kind: 'del', line: a[i] })
    for (let j = prefix; j < m - suffix; j++) ops.push({ kind: 'add', line: b[j] })
    for (let i = n - suffix; i < n; i++) ops.push({ kind: 'same', line: a[i] })
    return ops
  }

  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp: Uint32Array[] = new Array(n + 1)
  for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: LineDiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', line: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'del', line: a[i] })
      i++
    } else {
      ops.push({ kind: 'add', line: b[j] })
      j++
    }
  }
  while (i < n) ops.push({ kind: 'del', line: a[i++] })
  while (j < m) ops.push({ kind: 'add', line: b[j++] })
  return ops
}

export interface DepartmentMemoryView {
  departmentId: number
  code: string
  name: string
  contentMd: string
  truncated: boolean
  updatedAt: number
}

export function readDepartmentMemory(
  db: Db,
  dataDir: string,
  deptId: number,
  opts: { maxChars?: number } = {},
): DepartmentMemoryView {
  const row = requireDepartmentRow(db, deptId)
  const filePath = resolveMemoryFilePath(dataDir, row.code)
  let content = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  let truncated = false
  const maxChars = opts.maxChars
  if (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 0 && content.length > maxChars) {
    content = content.slice(0, maxChars)
    truncated = true
  }
  return {
    departmentId: Number(row.id),
    code: row.code,
    name: row.name,
    contentMd: content,
    truncated,
    updatedAt: Number(row.updated_at),
  }
}

export interface SaveDepartmentMemoryInput {
  contentMd: string
  changeSummary?: string
  source?: DepartmentMemorySource
  editedBy: string
}

export interface SaveDepartmentMemoryResult {
  contentMd: string
  historyId: number
  diff: LineDiffOp[]
}

const MEMORY_SOURCES: DepartmentMemorySource[] = ['manual', 'chat_iteration', 'rollback']

// 原子落盘（同目录临时文件 + rename），写入历史快照并刷新部门 updated_at
export function saveDepartmentMemory(
  db: Db,
  dataDir: string,
  deptId: number,
  input: SaveDepartmentMemoryInput,
  now: number = Date.now(),
): SaveDepartmentMemoryResult {
  const row = requireDepartmentRow(db, deptId)
  if (typeof input.contentMd !== 'string') throw new Error('部门记忆内容必须是字符串')
  const source: DepartmentMemorySource = input.source ?? 'manual'
  if (!MEMORY_SOURCES.includes(source)) throw new Error(`无效的记忆来源：${String(source)}`)
  const editedBy = String(input.editedBy ?? '').trim()
  if (!editedBy) throw new Error('编辑人不能为空')
  const changeSummary = String(input.changeSummary ?? '').trim()

  const filePath = resolveMemoryFilePath(dataDir, row.code)
  const oldContent = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = join(
    dirname(filePath),
    `.MEMORY.md.tmp-${process.pid}-${now}-${Math.random().toString(36).slice(2, 10)}`,
  )
  try {
    writeFileSync(tempPath, input.contentMd, 'utf8')
    renameSync(tempPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      /* ignore */
    }
    throw err
  }

  const run = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO department_memory_history (department_id, content_md, change_summary, source, edited_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(deptId, input.contentMd, changeSummary, source, editedBy, now)
    db.prepare(`UPDATE departments SET updated_at = ? WHERE id = ?`).run(now, deptId)
    return Number(info.lastInsertRowid)
  })
  const historyId = run()
  return {
    contentMd: input.contentMd,
    historyId,
    diff: computeLineDiff(oldContent, input.contentMd),
  }
}

export function listDepartmentMemoryHistory(
  db: Db,
  deptId: number,
  limit: number = 20,
): DepartmentMemoryHistoryRow[] {
  requireDepartmentRow(db, deptId)
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100)
  return db
    .prepare(
      `SELECT * FROM department_memory_history WHERE department_id = ? ORDER BY id DESC LIMIT ?`,
    )
    .all(deptId, safeLimit) as DepartmentMemoryHistoryRow[]
}

// 回滚到指定历史版本（以 rollback 来源生成一条新的历史快照，不删除既有历史）
export function rollbackDepartmentMemory(
  db: Db,
  dataDir: string,
  deptId: number,
  historyId: number,
  editedBy: string,
  now: number = Date.now(),
): SaveDepartmentMemoryResult {
  requireDepartmentRow(db, deptId)
  const row = Number.isInteger(historyId)
    ? (db
        .prepare(`SELECT * FROM department_memory_history WHERE id = ? AND department_id = ?`)
        .get(historyId, deptId) as DepartmentMemoryHistoryRow | undefined)
    : undefined
  if (!row) throw new Error(`部门记忆历史版本 #${historyId} 不存在`)
  return saveDepartmentMemory(
    db,
    dataDir,
    deptId,
    {
      contentMd: row.content_md,
      changeSummary: `回滚到历史版本 #${historyId}`,
      source: 'rollback',
      editedBy,
    },
    now,
  )
}
