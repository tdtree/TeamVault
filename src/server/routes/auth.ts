import {
  assertSpaceAccess,
  getSpaceScope,
  getUserSpaceIds,
  hasDepartmentPlugin,
  hasFeature,
  isDefaultMemberUser,
  PERMISSION_DENIED_ERROR,
} from '../../auth/permissions.js'
import { hashPassword, verifyPassword } from '../../auth/password.js'
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSession,
  DEFAULT_MEMBER_USERNAME,
  destroySession,
  resolveEffectiveUser,
  type SessionUserRow,
} from '../../auth/session.js'
import { getManualPublicSpace, writeAuditLog } from '../../ledger/db.js'
import type { UserRow } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const REGISTER_WINDOW_MS = 10 * 60 * 1000
const REGISTER_MAX_PER_WINDOW = 30
const registerHitsByIp = new Map<string, number[]>()

export function resetRegisterRateLimit(): void {
  registerHitsByIp.clear()
}

function checkRegisterRateLimit(ip: string, nowMs: number): boolean {
  if (!ip) return true
  const cutoff = nowMs - REGISTER_WINDOW_MS
  const prev = registerHitsByIp.get(ip) ?? []
  const recent = prev.filter((ts) => ts > cutoff)
  if (recent.length >= REGISTER_MAX_PER_WINDOW) {
    registerHitsByIp.set(ip, recent)
    return false
  }
  recent.push(nowMs)
  registerHitsByIp.set(ip, recent)
  if (registerHitsByIp.size > 2000) {
    for (const [k, arr] of registerHitsByIp.entries()) {
      const keep = arr.filter((ts) => ts > cutoff)
      if (keep.length === 0) registerHitsByIp.delete(k)
      else registerHitsByIp.set(k, keep)
    }
  }
  return true
}

function readRegisterSettings(db: ApiContext['db']): {
  allow_self_register: number
  register_require_approval: number
  register_invite_code: string
  register_default_dept_id: number | null
} {
  const row = db
    .prepare(
      `SELECT allow_self_register, register_require_approval, register_invite_code, register_default_dept_id
       FROM app_settings WHERE id = 1`,
    )
    .get() as Record<string, any> | undefined
  const rawDept = row?.register_default_dept_id
  const deptId =
    rawDept !== undefined && rawDept !== null && Number.isInteger(Number(rawDept)) && Number(rawDept) > 0
      ? Number(rawDept)
      : null
  return {
    allow_self_register:
      row?.allow_self_register === undefined || row?.allow_self_register === null
        ? 1
        : Number(row.allow_self_register) === 1
          ? 1
          : 0,
    register_require_approval: Number(row?.register_require_approval ?? 0) === 1 ? 1 : 0,
    register_invite_code: String(row?.register_invite_code ?? '').trim(),
    register_default_dept_id: deptId,
  }
}

function asFlag(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return value ? 1 : 0
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return 1
  if (['0', 'false', 'no', 'off'].includes(text)) return 0
  return fallback
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwnKey(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function publicUser(row: UserRow | SessionUserRow | Record<string, any>): Record<string, any> {
  const { password_hash: _passwordHash, __default_member: _defaultMember, ...rest } = row as any
  if (rest.primary_department_id === undefined) rest.primary_department_id = null
  rest.pending_approval = Number(rest.pending_approval ?? 0)
  rest.can_download = Number(rest.can_download ?? 0)
  return rest
}

// ==================== 成员部门角色（4 档）与主部门 ====================

type UserDepartmentRole = 'none' | 'read' | 'write' | 'lead'
interface DepartmentRoleEntry {
  deptId: number
  role: UserDepartmentRole
}

function normalizeUserDeptRole(rawRole: unknown, canEditMemory: unknown): 'read' | 'write' | 'lead' {
  const role = String(rawRole ?? '')
  if (role === 'read' || role === 'write' || role === 'lead') return role
  // 旧库缺 role 值：按 can_edit_memory 回退
  return Number(canEditMemory) === 1 ? 'lead' : 'write'
}

// 已授权部门的角色映射（未授权的部门不出现，即 none）
function listUserDepartmentRoles(
  db: ApiContext['db'],
  userId: number,
): Record<string, UserDepartmentRole> {
  const rows = db
    .prepare(
      `SELECT department_id, role, can_edit_memory FROM user_departments
       WHERE user_id = ? ORDER BY department_id ASC`,
    )
    .all(userId) as Array<{ department_id: number; role?: string; can_edit_memory?: number }>
  const out: Record<string, UserDepartmentRole> = {}
  for (const row of rows) {
    out[String(row.department_id)] = normalizeUserDeptRole(row.role, row.can_edit_memory)
  }
  return out
}

// 校验 department_roles 入参（部门存在 + 角色合法），非法值抛错由路由转 400
function parseUserDepartmentRoles(
  db: ApiContext['db'],
  raw: unknown,
): DepartmentRoleEntry[] | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('部门角色必须是 { 部门编号: 角色 } 对象')
  }
  const entries: DepartmentRoleEntry[] = []
  for (const [deptIdRaw, roleRaw] of Object.entries(raw as Record<string, unknown>)) {
    const deptId = Number(deptIdRaw)
    if (!Number.isInteger(deptId) || deptId <= 0) throw new Error(`无效的部门编号：${deptIdRaw}`)
    const role = String(roleRaw ?? '')
    if (role !== 'none' && role !== 'read' && role !== 'write' && role !== 'lead') {
      throw new Error(`无效的部门角色：${String(roleRaw)}`)
    }
    const exists = db.prepare(`SELECT id FROM departments WHERE id = ?`).get(deptId)
    if (!exists) throw new Error(`部门不存在：${deptId}`)
    entries.push({ deptId, role: role as UserDepartmentRole })
  }
  return entries
}

// 写入成员部门角色：none 删行，read/write/lead upsert 并同步 can_edit_memory（调用方负责事务）
function saveUserDepartmentRoles(
  db: ApiContext['db'],
  userId: number,
  entries: DepartmentRoleEntry[],
): void {
  const del = db.prepare(`DELETE FROM user_departments WHERE user_id = ? AND department_id = ?`)
  const upsert = db.prepare(
    `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, department_id) DO UPDATE SET
       can_edit_memory = excluded.can_edit_memory, role = excluded.role`,
  )
  for (const e of entries) {
    if (e.role === 'none') del.run(userId, e.deptId)
    else upsert.run(userId, e.deptId, e.role === 'lead' ? 1 : 0, e.role)
  }
}

// primary_department_id 入参：未传 => undefined（不改）；null/''/0 => 清空；正整数需部门存在
function parsePrimaryDepartmentId(db: ApiContext['db'], raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '' || raw === 0 || raw === '0') return null
  if (typeof raw !== 'number' && typeof raw !== 'string') throw new Error('无效的主部门编号')
  const n = Number(typeof raw === 'string' ? raw.trim() : raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error('无效的主部门编号')
  const exists = db.prepare(`SELECT id FROM departments WHERE id = ?`).get(n)
  if (!exists) throw new Error(`主部门不存在：${n}`)
  return n
}

// 兼容 snake_case / camelCase 入参
function pickBodyField(body: any, snake: string, camel: string): { found: boolean; value: unknown } {
  if (hasOwnKey(body, snake)) return { found: true, value: body[snake] }
  if (hasOwnKey(body, camel)) return { found: true, value: body[camel] }
  return { found: false, value: undefined }
}

// GET /api/auth/me 与 POST /api/auth/view-as 共用：按生效视角组装响应
function buildMePayload(ctx: ApiContext): Record<string, any> {
  const authUser = ctx.requireUser()
  let row: Record<string, any>
  if (isDefaultMemberUser(authUser)) {
    // 虚拟默认普通成员：无 users 表实体行
    row = authUser as Record<string, any>
  } else {
    const found = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(authUser.id)) as
      | UserRow
      | undefined
    if (!found) throw ctx.fail(401, '登录已失效，请重新登录')
    row = found as unknown as Record<string, any>
  }
  const spaceIds = getSpaceScope(ctx.db, row as any)
  const spaceRows =
    spaceIds.length > 0
      ? (ctx.db
          .prepare(
            `SELECT id, code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
                    allow_cloud_ocr, enabled, last_scan_at
             FROM mount_spaces WHERE id IN (${spaceIds.map(() => '?').join(',')})
             ORDER BY id ASC`,
          )
          .all(...spaceIds) as unknown[])
      : []

  const now = ctx.nowMs()
  const today = localDate(now)
  const plus30 = localDate(now, 30)
  const canSeeExp =
    Number(row.is_admin) === 1 ||
    hasFeature(row as any, 'can_view_finance') ||
    hasDepartmentPlugin(ctx.db, row as any, 'company_certs') ||
    hasDepartmentPlugin(ctx.db, row as any, 'registered_staff') ||
    hasDepartmentPlugin(ctx.db, row as any, 'employees')
  const expiring = canSeeExp
    ? (ctx.db
        .prepare(
          `SELECT COUNT(*) AS c FROM expirations
           WHERE status = 'active' AND expire_date != '' AND expire_date >= ? AND expire_date <= ?`,
        )
        .get(today, plus30) as { c: number } | undefined)
    : undefined
  const canSeeDrafts =
    Number(row.is_admin) === 1 ||
    hasFeature(row as any, 'can_edit_ledger') ||
    hasFeature(row as any, 'can_manage_kb')
  const pending = canSeeDrafts
    ? (ctx.db
        .prepare(`SELECT COUNT(*) AS c FROM pending_drafts WHERE status = 'pending'`)
        .get() as { c: number } | undefined)
    : undefined

  return {
    // user 中的 primary_department_id 由 publicUser 统一兜底透出
    user: publicUser(row),
    permissions: {
      is_admin: Number(row.is_admin) === 1,
      can_view_finance: Number(row.can_view_finance) === 1,
      can_view_all_quotes: Number(row.can_view_all_quotes) === 1,
      can_edit_ledger: Number(row.can_edit_ledger) === 1,
      can_manage_kb: Number(row.can_manage_kb) === 1,
      can_download: Number(row.can_download) === 1,
    },
    spaceIds,
    spaces: spaceRows,
    expiring_soon_count: Number(expiring?.c ?? 0),
    pending_drafts_count: Number(pending?.c ?? 0),
    must_change_pwd: Number(row.must_change_pwd) === 1,
    realIsAdmin: Number(ctx.realUser?.is_admin) === 1,
    viewingAs: ctx.viewingAs,
  }
}

function spaceIdsFromBody(body: any): number[] | null {
  const raw = body?.space_ids ?? body?.spaceIds ?? body?.spaces
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) return null
  const out = new Set<number>()
  for (const v of raw) {
    const n = Number(v)
    if (Number.isInteger(n) && n > 0) out.add(n)
  }
  return [...out]
}

function resolveSpaceIds(db: ApiContext['db'], ids: number[]): number[] {
  if (ids.length === 0) return []
  const existing = db.prepare(`SELECT id FROM mount_spaces`).all() as Array<{ id: number }>
  const valid = new Set(existing.map((r) => Number(r.id)))
  return ids.filter((id) => valid.has(id))
}

function saveUserSpaces(db: ApiContext['db'], userId: number, ids: number[]): void {
  const valid = resolveSpaceIds(db, ids)
  db.prepare(`DELETE FROM user_spaces WHERE user_id = ?`).run(userId)
  const stmt = db.prepare(`INSERT OR IGNORE INTO user_spaces (user_id, space_id) VALUES (?, ?)`)
  for (const spaceId of valid) stmt.run(userId, spaceId)
}

function listUserSpaceIds(db: ApiContext['db'], userId: number): number[] {
  const rows = db
    .prepare(`SELECT space_id FROM user_spaces WHERE user_id = ? ORDER BY space_id ASC`)
    .all(userId) as Array<{ space_id: number }>
  return rows.map((r) => Number(r.space_id))
}

function localDate(nowMs: number, offsetDays = 0): string {
  const d = new Date(nowMs + offsetDays * 24 * 60 * 60 * 1000)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function requireAdmin(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parseIdParam(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function countOtherActiveAdmins(ctx: ApiContext, excludeId: number): number {
  const row = ctx.db
    .prepare(`SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND active = 1 AND id != ?`)
    .get(excludeId) as { c: number } | undefined
  return Number(row?.c ?? 0)
}

export function registerAuthRoutes(router: Router, _appCtx: AppContext): void {
  // ---------- 自助注册配置（公开） ----------
  router.add(
    'GET',
    '/api/auth/register-config',
    async (ctx) => {
      const s = readRegisterSettings(ctx.db)
      const enabled = s.allow_self_register === 1
      const departments = enabled
        ? (ctx.db
            .prepare(
              `SELECT id, code, name FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`,
            )
            .all() as Array<{ id: number; code: string; name: string }>)
        : []
      ctx.ok({
        enabled,
        requireApproval: s.register_require_approval === 1,
        requireInviteCode: s.register_invite_code.length > 0,
        defaultDeptId: s.register_default_dept_id,
        departments,
      })
    },
    { public: true },
  )

  // ---------- 成员自助注册（公开） ----------
  router.add(
    'POST',
    '/api/auth/register',
    async (ctx) => {
      const now = ctx.nowMs()
      const ip = String(ctx.req?.socket?.remoteAddress ?? '').trim()
      if (!checkRegisterRateLimit(ip, now)) {
        throw ctx.fail(429, '注册请求过于频繁，请稍后再试')
      }
      const s = readRegisterSettings(ctx.db)
      if (s.allow_self_register !== 1) {
        throw ctx.fail(403, '当前未开放自助注册，请联系管理员开通账号')
      }
      const body = await ctx.readJson()
      const username = asText(body?.username)
      if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]{2,32}$/.test(username) || username.toLowerCase() === DEFAULT_MEMBER_USERNAME.toLowerCase()) {
        throw ctx.fail(400, '用户名需为 2~32 位中英文、数字或 ._ -，且不可使用保留名称')
      }
      const exists = ctx.db
        .prepare(`SELECT id FROM users WHERE LOWER(username) = LOWER(?)`)
        .get(username)
      if (exists) throw ctx.fail(400, '用户名已被占用，请更换后重试')

      const displayRaw = asText(body?.display_name ?? body?.displayName) || username
      const displayName = displayRaw.slice(0, 40)
      const password = typeof body?.password === 'string' ? body.password : ''
      if (password.length < 6) throw ctx.fail(400, '密码长度至少 6 位')

      const inviteCode = asText(body?.invite_code ?? body?.inviteCode)
      if (s.register_invite_code && inviteCode !== s.register_invite_code) {
        throw ctx.fail(400, '企业注册邀请码不正确')
      }

      const rawDept = body?.department_id ?? body?.departmentId
      let requestedDeptId: number | null = null
      if (rawDept !== undefined && rawDept !== null && rawDept !== '' && rawDept !== 'public' && rawDept !== 'null') {
        const dn = Number(rawDept)
        if (!Number.isInteger(dn) || dn <= 0) throw ctx.fail(400, '所选部门不存在或已停用')
        const deptRow = ctx.db
          .prepare(`SELECT id FROM departments WHERE id = ? AND enabled = 1`)
          .get(dn) as { id: number } | undefined
        if (!deptRow) throw ctx.fail(400, '所选部门不存在或已停用')
        requestedDeptId = Number(deptRow.id)
      }

      let defaultDeptId: number | null = null
      if (s.register_default_dept_id) {
        const defRow = ctx.db
          .prepare(`SELECT id FROM departments WHERE id = ? AND enabled = 1`)
          .get(s.register_default_dept_id) as { id: number } | undefined
        defaultDeptId = defRow ? Number(defRow.id) : null
      }
      const primaryDeptId = requestedDeptId ?? defaultDeptId ?? null
      const requireApproval = s.register_require_approval === 1

      const tx = ctx.db.transaction(() => {
        const info = ctx.db
          .prepare(
            `INSERT INTO users (
               username, display_name, password_hash, is_admin, can_view_finance,
               can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd,
               pending_approval, primary_department_id, created_at
             ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, ?, 0, ?, ?, ?)`,
          )
          .run(
            username,
            displayName,
            hashPassword(password),
            requireApproval ? 0 : 1,
            requireApproval ? 1 : 0,
            primaryDeptId,
            now,
          )
        const userId = Number(info.lastInsertRowid)
        const publicSpace = getManualPublicSpace(ctx.db)
        if (publicSpace?.id) {
          ctx.db
            .prepare(`INSERT OR IGNORE INTO user_spaces (user_id, space_id) VALUES (?, ?)`)
            .run(userId, Number(publicSpace.id))
        }
        if (requireApproval) {
          if (primaryDeptId) {
            ctx.db
              .prepare(
                `INSERT OR IGNORE INTO user_departments (user_id, department_id, can_edit_memory, role)
                 VALUES (?, ?, 0, 'read')`,
              )
              .run(userId, primaryDeptId)
          }
        } else if (defaultDeptId) {
          // 防越权：无需审核时仅自动授予管理员配置的默认部门只读权限
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO user_departments (user_id, department_id, can_edit_memory, role)
               VALUES (?, ?, 0, 'read')`,
            )
            .run(userId, defaultDeptId)
        }
        writeAuditLog(
          ctx.db,
          {
            username,
            action: 'self_register',
            target_type: 'user',
            target_id: userId,
            summary: requireApproval
              ? `成员提交自助注册申请：${username}（待管理员审核）`
              : `成员自助注册成功：${username}`,
            snapshot: {
              username,
              display_name: displayName,
              primary_department_id: primaryDeptId,
              default_dept_id: defaultDeptId,
              require_approval: requireApproval,
            },
          },
          now,
        )
        return userId
      })
      const userId = tx()
      if (requireApproval) {
        ctx.ok({
          registered: true,
          pendingApproval: true,
          message: '注册申请已提交，请等待管理员审核通过后登录',
        })
        return
      }
      const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow
      const session = createSession(ctx.db, userId)
      ctx.setCookie(buildSessionCookie(session.token))
      ctx.ok({
        registered: true,
        pendingApproval: false,
        user: publicUser(row),
      })
    },
    { public: true },
  )

  // ---------- 登录 ----------
  router.add(
    'POST',
    '/api/auth/login',
    async (ctx) => {
      const body = await ctx.readJson()
      const username = asText(body?.username)
      const password = typeof body?.password === 'string' ? body.password : ''
      if (!username || !password) throw ctx.fail(400, '请输入用户名和密码')
      const user = ctx.db.prepare(`SELECT * FROM users WHERE username = ?`).get(username) as
        | UserRow
        | undefined
      if (!user) throw ctx.fail(401, '用户名或密码错误')
      if (Number(user.active) !== 1) {
        if (Number((user as any).pending_approval) === 1) {
          throw ctx.fail(403, '账号正在等待管理员审核，审核通过后即可登录')
        }
        throw ctx.fail(403, '账号已停用，请联系管理员')
      }
      if (!verifyPassword(password, user.password_hash)) throw ctx.fail(401, '用户名或密码错误')

      const session = createSession(ctx.db, Number(user.id))
      ctx.setCookie(buildSessionCookie(session.token))
      const safe = publicUser(user)
      ctx.ok({
        user: safe,
        permissions: {
          is_admin: Number(user.is_admin) === 1,
          can_view_finance: Number(user.can_view_finance) === 1,
          can_view_all_quotes: Number(user.can_view_all_quotes) === 1,
          can_edit_ledger: Number(user.can_edit_ledger) === 1,
          can_manage_kb: Number(user.can_manage_kb) === 1,
          can_download: Number(user.can_download) === 1,
        },
        must_change_pwd: Number(user.must_change_pwd) === 1,
        spaceIds: getUserSpaceIds(ctx.db, Number(user.id)),
      })
    },
    { public: true },
  )

  // ---------- 退出登录 ----------
  router.add(
    'POST',
    '/api/auth/logout',
    async (ctx) => {
      if (ctx.token) {
        try {
          destroySession(ctx.db, ctx.token)
        } catch {
          /* ignore */
        }
      }
      ctx.setCookie(buildClearSessionCookie())
      ctx.ok({ loggedOut: true })
    },
    { public: true },
  )

  // ---------- 当前用户信息 ----------
  router.add('GET', '/api/auth/me', async (ctx) => {
    ctx.ok(buildMePayload(ctx))
  })

  // ---------- 管理员视角预览（View-As） ----------
  router.add('POST', '/api/auth/view-as', async (ctx) => {
    const realUser = ctx.realUser
    if (!realUser || Number(realUser.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    if (!ctx.token) throw ctx.fail(401, '请先登录')
    const body = await ctx.readJson()
    const raw = hasOwnKey(body, 'targetUserId')
      ? body.targetUserId
      : hasOwnKey(body, 'target_user_id')
        ? body.target_user_id
        : undefined

    let nextRaw: string
    let summary: string
    let targetIdForAudit: string | number = ''
    if (raw === null || raw === '') {
      nextRaw = ''
      summary = '恢复管理员视角'
    } else if (raw === DEFAULT_MEMBER_USERNAME) {
      nextRaw = DEFAULT_MEMBER_USERNAME
      summary = '切换预览视角：默认普通成员'
      targetIdForAudit = DEFAULT_MEMBER_USERNAME
    } else if (
      typeof raw === 'number' ||
      (typeof raw === 'string' && /^\d+$/.test(raw.trim()))
    ) {
      const targetId = Number(raw)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) throw ctx.fail(400, '无效的预览目标')
      const target = ctx.db
        .prepare(`SELECT id, username, display_name, is_admin FROM users WHERE id = ? AND active = 1`)
        .get(targetId) as
        | { id: number; username: string; display_name: string; is_admin: number }
        | undefined
      if (!target) throw ctx.fail(404, '预览目标用户不存在或已停用')
      nextRaw = String(targetId)
      const baseName = String(target.display_name || target.username || '').trim() || target.username
      summary = `切换预览视角：${baseName}（${
        Number(target.is_admin) === 1 ? '管理员' : '普通成员'
      }）`
      targetIdForAudit = targetId
    } else {
      throw ctx.fail(400, '无效的预览目标')
    }

    ctx.db.prepare(`UPDATE sessions SET view_as_user_id = ? WHERE token = ?`).run(nextRaw, ctx.token)
    const resolved = resolveEffectiveUser(ctx.db, realUser, nextRaw)
    ctx.user = resolved.user
    ctx.viewingAs = resolved.viewingAs
    ctx.viewingAsRaw = resolved.viewAsRaw

    writeAuditLog(
      ctx.db,
      {
        username: realUser.username,
        action: 'view_as',
        target_type: 'user',
        target_id: targetIdForAudit,
        summary,
        snapshot: { view_as: nextRaw, real_username: realUser.username, viewing_as: resolved.viewingAs },
      },
      ctx.nowMs(),
    )
    ctx.ok(buildMePayload(ctx))
  })

  // ---------- 修改自己的密码 ----------
  router.add('POST', '/api/auth/password', async (ctx) => {
    const authUser = ctx.requireUser()
    const body = await ctx.readJson()
    const oldPassword = asText(
      body?.oldPassword ?? body?.old_password ?? body?.currentPassword ?? body?.current_password,
    )
    const newPassword =
      typeof (body?.newPassword ?? body?.new_password ?? body?.password) === 'string'
        ? String(body?.newPassword ?? body?.new_password ?? body?.password)
        : ''
    if (!oldPassword || !newPassword) throw ctx.fail(400, '请填写原密码与新密码')
    if (newPassword.length < 6) throw ctx.fail(400, '新密码长度至少 6 位')
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(authUser.id)) as
      | UserRow
      | undefined
    if (!row) throw ctx.fail(401, '登录已失效，请重新登录')
    if (!verifyPassword(oldPassword, row.password_hash)) throw ctx.fail(400, '原密码不正确')
    const passwordHash = hashPassword(newPassword)
    ctx.db
      .prepare(`UPDATE users SET password_hash = ?, must_change_pwd = 0 WHERE id = ?`)
      .run(passwordHash, Number(row.id))
    // 注销除当前会话外的其他会话
    if (ctx.token) {
      ctx.db.prepare(`DELETE FROM sessions WHERE user_id = ? AND token != ?`).run(Number(row.id), ctx.token)
    }
    writeAuditLog(
      ctx.db,
      {
        username: row.username,
        action: 'change_password',
        target_type: 'user',
        target_id: Number(row.id),
        summary: '用户修改了自己的登录密码',
      },
      ctx.nowMs(),
    )
    ctx.ok({ updated: true, must_change_pwd: false })
  })

  // ---------- 用户管理（仅管理员） ----------
  router.add('GET', '/api/users', async (ctx) => {
    requireAdmin(ctx)
    const rows = ctx.db.prepare(`SELECT * FROM users ORDER BY id ASC`).all() as UserRow[]
    const users = rows.map((row) => ({
      ...publicUser(row),
      primary_department_id: (row as any).primary_department_id ?? null,
      department_roles: listUserDepartmentRoles(ctx.db, Number(row.id)),
      space_ids: listUserSpaceIds(ctx.db, Number(row.id)),
    }))
    ctx.ok(users)
  })

  router.add('POST', '/api/users', async (ctx) => {
    const admin = requireAdmin(ctx)
    const body = await ctx.readJson()
    const username = asText(body?.username)
    const password = typeof body?.password === 'string' ? body.password : asText(body?.password)
    const displayName = asText(body?.display_name ?? body?.displayName) || username
    if (!username) throw ctx.fail(400, '用户名不能为空')
    if (!password) throw ctx.fail(400, '初始密码不能为空')
    if (password.length < 6) throw ctx.fail(400, '密码长度至少 6 位')
    const exists = ctx.db.prepare(`SELECT id FROM users WHERE username = ?`).get(username)
    if (exists) throw ctx.fail(400, '用户名已存在')

    const isAdmin = asFlag(body?.is_admin ?? body?.isAdmin, 0)
    const active = asFlag(body?.active, 1)
    const canViewFinance = asFlag(body?.can_view_finance ?? body?.canViewFinance, 0)
    const canViewAllQuotes = asFlag(body?.can_view_all_quotes ?? body?.canViewAllQuotes, 0)
    const canEditLedger = asFlag(body?.can_edit_ledger ?? body?.canEditLedger, 1)
    const canManageKb = asFlag(body?.can_manage_kb ?? body?.canManageKb, 1)
    const canDownload = asFlag(body?.can_download ?? body?.canDownload, 0)
    const mustChange = asFlag(body?.must_change_pwd ?? body?.mustChangePwd, 1)

    const primaryField = pickBodyField(body, 'primary_department_id', 'primaryDepartmentId')
    const rolesField = pickBodyField(body, 'department_roles', 'departmentRoles')
    let primaryDeptId: number | null
    let deptRoleEntries: DepartmentRoleEntry[] | null
    try {
      const parsedPrimary = primaryField.found
        ? parsePrimaryDepartmentId(ctx.db, primaryField.value)
        : undefined
      primaryDeptId = parsedPrimary === undefined ? null : parsedPrimary
      deptRoleEntries = parseUserDepartmentRoles(
        ctx.db,
        rolesField.found ? rolesField.value : undefined,
      )
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }

    const now = ctx.nowMs()
    const tx = ctx.db.transaction(() => {
      const info = ctx.db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
             can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd,
             primary_department_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          username,
          displayName,
          hashPassword(password),
          isAdmin,
          canViewFinance,
          canViewAllQuotes,
          canEditLedger,
          canManageKb,
          canDownload,
          active,
          mustChange,
          primaryDeptId,
          now,
        )
      const userId = Number(info.lastInsertRowid)
      const spaceIds = spaceIdsFromBody(body)
      if (spaceIds !== null) saveUserSpaces(ctx.db, userId, spaceIds)
      if (deptRoleEntries) saveUserDepartmentRoles(ctx.db, userId, deptRoleEntries)
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'role_change',
          target_type: 'user',
          target_id: userId,
          summary: `新建用户 ${username}（管理员=${isAdmin}，启用=${active}）`,
          snapshot: {
            username,
            is_admin: isAdmin,
            active,
            can_view_finance: canViewFinance,
            can_view_all_quotes: canViewAllQuotes,
            can_edit_ledger: canEditLedger,
            can_manage_kb: canManageKb,
            can_download: canDownload,
            primary_department_id: primaryDeptId,
            department_roles: deptRoleEntries
              ? Object.fromEntries(deptRoleEntries.map((e) => [String(e.deptId), e.role]))
              : {},
          },
        },
        now,
      )
      return userId
    })
    let userId: number
    try {
      userId = tx()
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow
    ctx.ok({
      ...publicUser(row),
      primary_department_id: (row as any).primary_department_id ?? null,
      department_roles: listUserDepartmentRoles(ctx.db, userId),
      space_ids: listUserSpaceIds(ctx.db, userId),
    })
  })

  router.add('PUT', '/api/users/:id', async (ctx) => {
    const admin = requireAdmin(ctx)
    const userId = parseIdParam(ctx)
    const body = await ctx.readJson()
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow | undefined
    if (!row) throw ctx.fail(404, '用户不存在')

    const displayName = asText(body?.display_name ?? body?.displayName) || row.display_name
    const active = asFlag(body?.active, Number(row.active))
    const isAdmin = asFlag(body?.is_admin ?? body?.isAdmin, Number(row.is_admin))
    const canViewFinance = asFlag(
      body?.can_view_finance ?? body?.canViewFinance,
      Number(row.can_view_finance),
    )
    const canViewAllQuotes = asFlag(
      body?.can_view_all_quotes ?? body?.canViewAllQuotes,
      Number(row.can_view_all_quotes),
    )
    const canEditLedger = asFlag(
      body?.can_edit_ledger ?? body?.canEditLedger,
      Number(row.can_edit_ledger),
    )
    const canManageKb = asFlag(body?.can_manage_kb ?? body?.canManageKb, Number(row.can_manage_kb))
    const canDownload = asFlag(
      body?.can_download ?? body?.canDownload,
      Number((row as any).can_download ?? 0),
    )

    const newPasswordRaw = body?.password ?? body?.new_password ?? body?.newPassword
    const resetPassword = typeof newPasswordRaw === 'string' && newPasswordRaw.length > 0
    if (resetPassword && String(newPasswordRaw).length < 6) throw ctx.fail(400, '密码长度至少 6 位')
    const mustChangePwd = resetPassword
      ? asFlag(body?.must_change_pwd ?? body?.mustChangePwd, 1)
      : asFlag(body?.must_change_pwd ?? body?.mustChangePwd, Number(row.must_change_pwd))

    if (Number(row.is_admin) === 1 && Number(row.active) === 1 && (isAdmin === 0 || active === 0)) {
      if (countOtherActiveAdmins(ctx, userId) === 0) {
        throw ctx.fail(400, '至少需要保留一名启用状态的管理员，无法取消最后一个管理员')
      }
    }

    const passwordHash = resetPassword ? hashPassword(String(newPasswordRaw)) : row.password_hash
    const now = ctx.nowMs()
    const spaceIds = spaceIdsFromBody(body)

    const primaryField = pickBodyField(body, 'primary_department_id', 'primaryDepartmentId')
    const rolesField = pickBodyField(body, 'department_roles', 'departmentRoles')
    let primaryDeptId: number | null | undefined
    let deptRoleEntries: DepartmentRoleEntry[] | null
    try {
      primaryDeptId = primaryField.found
        ? parsePrimaryDepartmentId(ctx.db, primaryField.value)
        : undefined
      deptRoleEntries = parseUserDepartmentRoles(
        ctx.db,
        rolesField.found ? rolesField.value : undefined,
      )
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
    const primaryBefore = (row as any).primary_department_id ?? null
    const primaryAfter = primaryDeptId === undefined ? primaryBefore : primaryDeptId
    const rolesBefore = listUserDepartmentRoles(ctx.db, userId)

    const nextPendingApproval = active === 1 ? 0 : Number((row as any).pending_approval ?? 0)
    const tx = ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `UPDATE users SET
             display_name = ?, password_hash = ?, is_admin = ?, can_view_finance = ?,
             can_view_all_quotes = ?, can_edit_ledger = ?, can_manage_kb = ?, can_download = ?, active = ?,
             must_change_pwd = ?, pending_approval = ?, primary_department_id = ?
           WHERE id = ?`,
        )
        .run(
          displayName,
          passwordHash,
          isAdmin,
          canViewFinance,
          canViewAllQuotes,
          canEditLedger,
          canManageKb,
          canDownload,
          active,
          mustChangePwd,
          nextPendingApproval,
          primaryAfter,
          userId,
        )
      if (resetPassword) {
        ctx.db
          .prepare(`DELETE FROM sessions WHERE user_id = ? AND token != ?`)
          .run(userId, ctx.token || '')
      }
      if (spaceIds !== null) saveUserSpaces(ctx.db, userId, spaceIds)
      if (deptRoleEntries) saveUserDepartmentRoles(ctx.db, userId, deptRoleEntries)
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'role_change',
          target_type: 'user',
          target_id: userId,
          summary: `修改用户 ${row.username}（管理员=${isAdmin}，启用=${active}）`,
          snapshot: {
            username: row.username,
            before: {
              is_admin: row.is_admin,
              active: row.active,
              can_view_finance: row.can_view_finance,
              can_view_all_quotes: row.can_view_all_quotes,
              can_edit_ledger: row.can_edit_ledger,
              can_manage_kb: row.can_manage_kb,
              can_download: Number((row as any).can_download ?? 0),
              display_name: row.display_name,
              primary_department_id: primaryBefore,
              department_roles: rolesBefore,
            },
            after: {
              is_admin: isAdmin,
              active,
              can_view_finance: canViewFinance,
              can_view_all_quotes: canViewAllQuotes,
              can_edit_ledger: canEditLedger,
              can_manage_kb: canManageKb,
              can_download: canDownload,
              display_name: displayName,
              password_reset: resetPassword,
              primary_department_id: primaryAfter,
              department_roles: listUserDepartmentRoles(ctx.db, userId),
            },
          },
        },
        now,
      )
    })
    try {
      tx()
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
    const updated = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow
    ctx.ok({
      ...publicUser(updated),
      primary_department_id: (updated as any).primary_department_id ?? null,
      department_roles: listUserDepartmentRoles(ctx.db, userId),
      space_ids: listUserSpaceIds(ctx.db, userId),
    })
  })

  router.add('DELETE', '/api/users/:id', async (ctx) => {
    const admin = requireAdmin(ctx)
    const userId = parseIdParam(ctx)
    if (userId === Number(admin.id)) throw ctx.fail(400, '不能删除当前登录的管理员账号')
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow | undefined
    if (!row) throw ctx.fail(404, '用户不存在')
    if (Number(row.is_admin) === 1 && Number(row.active) === 1) {
      if (countOtherActiveAdmins(ctx, userId) === 0) {
        throw ctx.fail(400, '至少需要保留一名启用状态的管理员，无法删除最后一个管理员')
      }
    }
    const now = ctx.nowMs()
    ctx.db.prepare(`DELETE FROM users WHERE id = ?`).run(userId)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'role_change',
        target_type: 'user',
        target_id: userId,
        summary: `删除用户 ${row.username}`,
        snapshot: { username: row.username, is_admin: row.is_admin, active: row.active },
      },
      now,
    )
    ctx.ok({ deleted: true, id: userId })
  })

  // 管理员一键审核通过待审批注册账号
  router.add('POST', '/api/users/:id/approve', async (ctx) => {
    const admin = requireAdmin(ctx)
    const userId = parseIdParam(ctx)
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow | undefined
    if (!row) throw ctx.fail(404, '用户不存在')
    const now = ctx.nowMs()
    const tx = ctx.db.transaction(() => {
      ctx.db
        .prepare(`UPDATE users SET active = 1, pending_approval = 0 WHERE id = ?`)
        .run(userId)
      const existingSpaces = listUserSpaceIds(ctx.db, userId)
      if (existingSpaces.length === 0) {
        const publicSpace = getManualPublicSpace(ctx.db)
        if (publicSpace?.id) {
          ctx.db
            .prepare(`INSERT OR IGNORE INTO user_spaces (user_id, space_id) VALUES (?, ?)`)
            .run(userId, Number(publicSpace.id))
        }
      }
      const primaryDeptId =
        row.primary_department_id !== undefined &&
        row.primary_department_id !== null &&
        Number(row.primary_department_id) > 0
          ? Number(row.primary_department_id)
          : null
      if (primaryDeptId) {
        const deptExists = ctx.db
          .prepare(`SELECT id FROM departments WHERE id = ?`)
          .get(primaryDeptId)
        if (deptExists) {
          const ud = ctx.db
            .prepare(`SELECT 1 FROM user_departments WHERE user_id = ? AND department_id = ?`)
            .get(userId, primaryDeptId)
          if (!ud) {
            ctx.db
              .prepare(
                `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role)
                 VALUES (?, ?, 0, 'read')`,
              )
              .run(userId, primaryDeptId)
          }
        }
      }
      writeAuditLog(
        ctx.db,
        {
          username: admin.username,
          action: 'approve_user',
          target_type: 'user',
          target_id: userId,
          summary: `审核通过注册账号 ${row.username}`,
          snapshot: { username: row.username, primary_department_id: primaryDeptId },
        },
        now,
      )
    })
    tx()
    const updated = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow
    ctx.ok({
      ...publicUser(updated),
      primary_department_id: (updated as any).primary_department_id ?? null,
      department_roles: listUserDepartmentRoles(ctx.db, userId),
      space_ids: listUserSpaceIds(ctx.db, userId),
    })
  })

  // 用户空间授权（供需要独立操作时使用）
  router.add('POST', '/api/users/:id/spaces', async (ctx) => {
    const admin = requireAdmin(ctx)
    const userId = parseIdParam(ctx)
    const body = await ctx.readJson()
    const row = ctx.db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) as UserRow | undefined
    if (!row) throw ctx.fail(404, '用户不存在')
    const ids = spaceIdsFromBody(body) ?? []
    saveUserSpaces(ctx.db, userId, ids)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'role_change',
        target_type: 'user',
        target_id: userId,
        summary: `更新用户 ${row.username} 的空间授权`,
        snapshot: { space_ids: listUserSpaceIds(ctx.db, userId) },
      },
      ctx.nowMs(),
    )
    ctx.ok({ id: userId, space_ids: listUserSpaceIds(ctx.db, userId) })
  })

  // 避免未使用导入告警（hasFeature / assertSpaceAccess 供后续权限扩展复用）
  void hasFeature
  void assertSpaceAccess
}
