import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

export interface PermissionsDb {
  prepare(sql: string): {
    get(...params: any[]): unknown
    all(...params: any[]): unknown[]
    run(...params: any[]): { changes: number }
  }
}

export type FeatureKey =
  | 'is_admin'
  | 'can_view_finance'
  | 'can_view_all_quotes'
  | 'can_edit_ledger'
  | 'can_manage_kb'
  | 'can_download'

export interface AuthUser {
  id: number
  username: string
  is_admin: number
  can_view_finance: number
  can_view_all_quotes: number
  can_edit_ledger: number
  can_manage_kb: number
  can_download?: number
  active?: number
  __default_member?: number
}

export type PermissionDenied = { ok: false; status: 403; error: string }
export type PermissionCheck = { ok: true } | PermissionDenied

export const PERMISSION_DENIED_ERROR = '权限不足，请联系管理员开通'

function deny(): PermissionDenied {
  return { ok: false, status: 403, error: PERMISSION_DENIED_ERROR }
}

// 管理员「默认普通成员」预览视角合成的虚拟用户判定
export function isDefaultMemberUser(user: AuthUser | null | undefined): boolean {
  if (!user) return false
  if (Number((user as any).__default_member) === 1) return true
  return Number(user.id) === 0 && user.username === 'default_member'
}

// 内置公开手写空间（manual_public）且启用中的 id 列表
export function getManualPublicSpaceIds(db: PermissionsDb): number[] {
  const rows = db
    .prepare(`SELECT id FROM mount_spaces WHERE code = 'manual_public' AND enabled = 1 ORDER BY id ASC`)
    .all() as Array<{ id: number }>
  return rows.map((r) => Number(r.id))
}

export function hasFeature(user: AuthUser | null | undefined, key: FeatureKey): boolean {
  if (!user) return false
  if (isDefaultMemberUser(user)) return false
  if (Number(user.is_admin) === 1) return true
  return Number(user[key]) === 1
}

export function requireFeature(user: AuthUser | null | undefined, key: FeatureKey): PermissionCheck {
  return hasFeature(user, key) ? { ok: true } : deny()
}

// 用户可访问的启用部门 id（admin = 全部启用部门；默认普通成员 = []；普通用户 = user_departments 授权）
export function getAccessibleDepartmentIds(
  db: PermissionsDb,
  user: AuthUser | null | undefined,
): number[] {
  if (!user) return []
  if (user.active !== undefined && Number(user.active) !== 1) return []
  if (isDefaultMemberUser(user)) return []
  try {
    if (Number(user.is_admin) === 1) {
      const rows = db
        .prepare(`SELECT id FROM departments WHERE enabled = 1 ORDER BY id ASC`)
        .all() as Array<{ id: number }>
      return rows.map((r) => Number(r.id))
    }
    if (!Number.isInteger(user.id) || user.id <= 0) return []
    const rows = db
      .prepare(
        `SELECT d.id AS id
         FROM user_departments ud
         JOIN departments d ON d.id = ud.department_id
         WHERE ud.user_id = ? AND d.enabled = 1
         ORDER BY d.id ASC`,
      )
      .all(user.id) as Array<{ id: number }>
    return rows.map((r) => Number(r.id))
  } catch {
    return []
  }
}

// 检查用户是否拥有某个启用的部门业务插件（admin 恒为 true）
export function hasDepartmentPlugin(
  db: PermissionsDb,
  user: AuthUser | null | undefined,
  pluginCode: string,
): boolean {
  if (!user) return false
  if (user.active !== undefined && Number(user.active) !== 1) return false
  if (isDefaultMemberUser(user)) return false
  if (Number(user.is_admin) === 1) return true
  if (!Number.isInteger(user.id) || user.id <= 0) return false
  try {
    const rows = db
      .prepare(
        `SELECT d.enabled_plugins_json AS plugins
         FROM user_departments ud
         JOIN departments d ON d.id = ud.department_id
         WHERE ud.user_id = ? AND d.enabled = 1`,
      )
      .all(user.id) as Array<{ plugins: unknown }>
    for (const row of rows) {
      let list: unknown
      try {
        list = JSON.parse(String(row.plugins ?? '[]'))
      } catch {
        continue
      }
      if (Array.isArray(list) && list.includes(pluginCode)) return true
    }
    return false
  } catch {
    return false
  }
}

// 知识文档访问控制：空间权限 + 归属部门隔离（department_id IS NULL 为全员公共）
export function canAccessKbDocument(
  db: PermissionsDb,
  user: AuthUser | null | undefined,
  doc: { space_id: number; department_id?: number | null } | null | undefined,
): boolean {
  if (!user || !doc) return false
  if (user.active !== undefined && Number(user.active) !== 1) return false
  if (Number(user.is_admin) === 1 && !isDefaultMemberUser(user)) return true
  if (!canAccessSpace(db, user, Number(doc.space_id))) return false
  const deptId = Number(doc.department_id ?? 0)
  if (!Number.isInteger(deptId) || deptId <= 0) return true
  return getAccessibleDepartmentIds(db, user).includes(deptId)
}

// 解析部门 nas_space_ids_json（容忍非法/脏 JSON，绝不抛出）
export function parseDeptSpaceIds(raw: unknown): number[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw ?? '[]'))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: number[] = []
  for (const v of parsed) {
    const n = Number(v)
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n)
  }
  return out
}

function enabledSpaceIds(db: PermissionsDb): Set<number> {
  const rows = db
    .prepare(`SELECT id FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC`)
    .all() as Array<{ id: number }>
  return new Set(rows.map((r) => Number(r.id)))
}

// 用户可访问空间 id（不含管理员/默认成员分支）：直授 user_spaces ∪ 所属启用部门的 nas_space_ids，均限 enabled 空间
function userGrantedSpaceIds(db: PermissionsDb, userId: number): number[] {
  const enabled = enabledSpaceIds(db)
  const out = new Set<number>()
  const direct = db
    .prepare(`SELECT space_id FROM user_spaces WHERE user_id = ?`)
    .all(userId) as Array<{ space_id: number }>
  for (const r of direct) {
    const id = Number(r.space_id)
    if (enabled.has(id)) out.add(id)
  }
  const deptRows = db
    .prepare(
      `SELECT d.id AS dept_id, d.nas_space_ids_json AS ids
       FROM user_departments ud
       JOIN departments d ON d.id = ud.department_id
       WHERE ud.user_id = ? AND d.enabled = 1`,
    )
    .all(userId) as Array<{ dept_id: number; ids: unknown }>
  const userDeptIds: number[] = []
  for (const row of deptRows) {
    userDeptIds.push(Number(row.dept_id))
    for (const id of parseDeptSpaceIds(row.ids)) {
      if (enabled.has(id)) out.add(id)
    }
  }
  if (userDeptIds.length > 0) {
    try {
      const owned = db
        .prepare(
          `SELECT id FROM mount_spaces WHERE enabled = 1 AND department_id IN (${userDeptIds.map(() => '?').join(', ')})`,
        )
        .all(...userDeptIds) as Array<{ id: number }>
      for (const r of owned) out.add(Number(r.id))
    } catch {
      /* 旧库无 department_id 列时忽略 */
    }
  }
  return Array.from(out).sort((a, b) => a - b)
}

// 用户可访问的空间：管理员 = 全部 enabled=1 空间；普通用户 = user_spaces ∪ 所属启用部门的 nas 空间
export function getUserSpaceIds(db: PermissionsDb, userId: number): number[] {
  if (!Number.isInteger(userId) || userId <= 0) return []
  const user = db
    .prepare(`SELECT is_admin, active FROM users WHERE id = ?`)
    .get(userId) as { is_admin?: number; active?: number } | undefined
  if (!user || Number(user.active) !== 1) return []

  if (Number(user.is_admin) === 1) {
    const rows = db
      .prepare(`SELECT id FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC`)
      .all() as Array<{ id: number }>
    return rows.map((r) => Number(r.id))
  }

  return userGrantedSpaceIds(db, userId)
}

export function canAccessSpace(
  db: PermissionsDb,
  user: AuthUser | null | undefined,
  spaceId: number,
): boolean {
  if (!user) return false
  if (user.active !== undefined && Number(user.active) !== 1) return false
  if (!Number.isInteger(spaceId) || spaceId <= 0) return false
  if (isDefaultMemberUser(user)) return getManualPublicSpaceIds(db).includes(spaceId)
  if (Number(user.is_admin) === 1) return true
  if (!Number.isInteger(user.id) || user.id <= 0) return false

  const enabled = db
    .prepare(`SELECT 1 AS ok FROM mount_spaces WHERE id = ? AND enabled = 1 LIMIT 1`)
    .get(spaceId) as { ok?: number } | undefined
  if (!enabled) return false
  if (userGrantedSpaceIds(db, user.id).includes(spaceId)) return true
  return false
}

export function assertSpaceAccess(
  db: PermissionsDb,
  user: AuthUser | null | undefined,
  spaceId: number,
): PermissionCheck {
  return canAccessSpace(db, user, spaceId) ? { ok: true } : deny()
}

// 混合检索前置过滤助手：直接按当前用户对象求可访问空间，无权限返回空数组
export function getSpaceScope(db: PermissionsDb, user: AuthUser | null | undefined): number[] {
  if (!user) return []
  if (user.active !== undefined && Number(user.active) !== 1) return []
  if (isDefaultMemberUser(user)) return getManualPublicSpaceIds(db)
  if (!Number.isInteger(user.id) || user.id <= 0) return []

  if (Number(user.is_admin) === 1) {
    const rows = db
      .prepare(`SELECT id FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC`)
      .all() as Array<{ id: number }>
    return rows.map((r) => Number(r.id))
  }
  return userGrantedSpaceIds(db, user.id)
}

// ==================== 路径安全边界 ====================

const MAX_DECODE_ROUNDS = 3

function assertSafeSegment(segment: string, original: string): void {
  if (segment === '..') {
    throw new Error(`压缩包条目路径包含非法上跳段（..）：${original}`)
  }
  if (/^[A-Za-z]:/.test(segment)) {
    throw new Error(`压缩包条目路径包含 Windows 盘符：${original}`)
  }
}

// 校验压缩包/归档条目为安全相对路径，返回规范化相对路径（去 ./ 与多余 /）
export function assertSafeArchiveEntryPath(entryPath: string): string {
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new Error('压缩包条目路径为空')
  }
  if (entryPath.includes('\0')) {
    throw new Error('压缩包条目路径包含非法空字符')
  }

  const slashed = entryPath.replace(/\\/g, '/')
  if (slashed.startsWith('/')) {
    throw new Error(`压缩包条目路径不允许为绝对路径：${entryPath}`)
  }

  const safeSegments: string[] = []
  for (const rawSegment of slashed.split('/')) {
    if (rawSegment === '' || rawSegment === '.') continue
    if (rawSegment.includes('\0')) {
      throw new Error('压缩包条目路径包含非法空字符')
    }
    if (rawSegment === '..') {
      throw new Error(`压缩包条目路径包含非法上跳段（..）：${entryPath}`)
    }
    assertSafeSegment(rawSegment, entryPath)

    // 编码绕过（%2e%2e / %2f / %5c / %00）在解码后同样必须安全
    let decoded = rawSegment
    for (let i = 0; i < MAX_DECODE_ROUNDS; i++) {
      if (!/%[0-9a-fA-F]{2}/.test(decoded)) break
      let next: string
      try {
        next = decodeURIComponent(decoded)
      } catch {
        break
      }
      if (next === decoded) break
      decoded = next
      if (
        decoded.includes('\0') ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\')
      ) {
        throw new Error(`压缩包条目路径包含编码后的非法逃逸片段：${entryPath}`)
      }
      assertSafeSegment(decoded, entryPath)
    }
    safeSegments.push(rawSegment)
  }

  if (safeSegments.length === 0) {
    throw new Error(`压缩包条目路径为空或仅包含当前目录：${entryPath}`)
  }
  return safeSegments.join('/')
}

function isWithinRoot(rootReal: string, target: string): boolean {
  if (process.platform === 'win32') {
    const rootLower = rootReal.toLowerCase()
    const targetLower = target.toLowerCase()
    if (targetLower === rootLower) return true
    const prefix = rootLower.endsWith(sep) ? rootLower : rootLower + sep
    return targetLower.startsWith(prefix)
  }
  if (target === rootReal) return true
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep
  return target.startsWith(prefix)
}

function lstatExists(filePath: string): boolean {
  try {
    lstatSync(filePath)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

// 将相对路径解析到根目录真实路径下，并对存在的目标/最近存在祖先做 realpath 边界校验
export function resolveRealInsideRoot(rootDir: string, relPath: string): string {
  const safeRel = assertSafeArchiveEntryPath(relPath)

  let rootReal: string
  try {
    rootReal = realpathSync(rootDir)
  } catch {
    throw new Error(`根目录不存在或不可访问：${rootDir}`)
  }

  const candidate = resolve(rootReal, safeRel)
  if (!isWithinRoot(rootReal, candidate)) {
    throw new Error(`路径越界：${relPath}`)
  }

  let probe = candidate
  while (!lstatExists(probe)) {
    const parent = dirname(probe)
    if (parent === probe) {
      throw new Error(`路径越界：${relPath}`)
    }
    probe = parent
  }

  let realProbe: string
  try {
    realProbe = realpathSync(probe)
  } catch {
    throw new Error(`路径包含失效或非法符号链接，拒绝访问：${relPath}`)
  }
  if (!isWithinRoot(rootReal, realProbe)) {
    throw new Error(`路径越界（符号链接逃逸）：${relPath}`)
  }

  // 目标已存在时返回真实规范路径；不存在时返回根目录下的解析路径
  return probe === candidate ? realProbe : candidate
}

export function isInsideRoot(rootDir: string, candidate: string): boolean {
  try {
    const rootReal = realpathSync(rootDir)
    const absCandidate = isAbsolute(candidate)
      ? resolve(candidate)
      : resolve(rootReal, candidate)
    if (!isWithinRoot(rootReal, absCandidate)) return false

    let probe = absCandidate
    while (!lstatExists(probe)) {
      const parent = dirname(probe)
      if (parent === probe) return false
      probe = parent
    }
    const realProbe = realpathSync(probe)
    return isWithinRoot(rootReal, realProbe)
  } catch {
    return false
  }
}
