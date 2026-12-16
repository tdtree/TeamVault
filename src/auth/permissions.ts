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

export interface AuthUser {
  id: number
  username: string
  is_admin: number
  can_view_finance: number
  can_view_all_quotes: number
  can_edit_ledger: number
  can_manage_kb: number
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

// 用户可访问的空间：管理员 = 全部 enabled=1 空间；普通用户 = user_spaces ∩ enabled 空间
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

  const rows = db
    .prepare(
      `SELECT m.id AS id
       FROM user_spaces us
       JOIN mount_spaces m ON m.id = us.space_id
       WHERE us.user_id = ? AND m.enabled = 1
       ORDER BY m.id ASC`,
    )
    .all(userId) as Array<{ id: number }>
  return rows.map((r) => Number(r.id))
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

  const row = db
    .prepare(
      `SELECT 1 AS ok
       FROM user_spaces us
       JOIN mount_spaces m ON m.id = us.space_id
       WHERE us.user_id = ? AND us.space_id = ? AND m.enabled = 1
       LIMIT 1`,
    )
    .get(user.id, spaceId) as { ok?: number } | undefined
  return Boolean(row)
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
  const rows = db
    .prepare(
      `SELECT m.id AS id
       FROM user_spaces us
       JOIN mount_spaces m ON m.id = us.space_id
       WHERE us.user_id = ? AND m.enabled = 1
       ORDER BY m.id ASC`,
    )
    .all(user.id) as Array<{ id: number }>
  return rows.map((r) => Number(r.id))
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
