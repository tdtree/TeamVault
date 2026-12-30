import { randomBytes } from 'node:crypto'

export interface SessionDb {
  prepare(sql: string): {
    get(...params: any[]): unknown
    all(...params: any[]): unknown[]
    run(...params: any[]): { changes: number }
  }
}

export interface SessionUserRow {
  id: number
  username: string
  display_name: string
  password_hash: string
  is_admin: number
  can_view_finance: number
  can_view_all_quotes: number
  can_edit_ledger: number
  can_manage_kb: number
  can_download?: number
  active: number
  must_change_pwd: number
  created_at: number
  [key: string]: unknown
}

export interface CreatedSession {
  token: string
  expiresAt: number
}

export const SESSION_COOKIE_NAME = 'tv_session'
export const SESSION_COOKIE = SESSION_COOKIE_NAME
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SESSION_DEFAULT_MAX_AGE_SEC = Math.floor(SESSION_TTL_MS / 1000)

export function createSession(
  db: SessionDb,
  userId: number,
  ttlMs: number = SESSION_TTL_MS,
): CreatedSession {
  const now = Date.now()
  const token = randomBytes(32).toString('hex')
  const expiresAt = now + ttlMs
  db.prepare(
    `INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
  ).run(token, userId, expiresAt, now)
  return { token, expiresAt }
}

// 连接 sessions + users 校验会话；过期顺手删除，停用用户视为无效
export function getSessionUser(db: SessionDb, token: string): SessionUserRow | null {
  if (!token || typeof token !== 'string') return null
  const row = db
    .prepare(
      `SELECT s.expires_at AS __session_expires_at, u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
    )
    .get(token) as (SessionUserRow & { __session_expires_at?: number }) | undefined
  if (!row) return null

  const now = Date.now()
  if (Number(row.__session_expires_at) <= now) {
    db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token)
    return null
  }
  if (Number(row.active) !== 1) return null

  const user: SessionUserRow & { __session_expires_at?: number } = { ...row }
  delete user.__session_expires_at
  return user as SessionUserRow
}

// 读取会话上的预览视角标记（sessions.view_as_user_id）；列不存在或为空返回 ''
export function getSessionViewAs(db: SessionDb, token: string): string {
  if (!token || typeof token !== 'string') return ''
  try {
    const row = db
      .prepare(`SELECT view_as_user_id AS v FROM sessions WHERE token = ?`)
      .get(token) as { v?: unknown } | undefined
    const raw = row?.v
    if (raw === null || raw === undefined) return ''
    return String(raw).trim()
  } catch {
    return ''
  }
}

// 一次取齐真实用户与预览视角标记（供 HTTP 层解析生效视角）
export function getSessionRealUserAndViewAs(
  db: SessionDb,
  token: string,
): { user: SessionUserRow | null; viewAsRaw: string } {
  const user = getSessionUser(db, token)
  if (!user) return { user: null, viewAsRaw: '' }
  return { user, viewAsRaw: getSessionViewAs(db, token) }
}

export interface ViewingAsInfo {
  active: boolean
  label: string
  targetUserId?: number | null
  targetUsername?: string
}

export const DEFAULT_MEMBER_USERNAME = 'default_member'

// 默认普通成员合成用户：无任何功能权限，仅可访问 manual_public 空间
export function buildDefaultMemberUser(): SessionUserRow {
  return {
    id: 0,
    username: DEFAULT_MEMBER_USERNAME,
    display_name: '默认普通成员',
    password_hash: '',
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 0,
    can_edit_ledger: 0,
    can_manage_kb: 0,
    can_download: 0,
    active: 1,
    must_change_pwd: 0,
    created_at: 0,
    __default_member: 1,
  }
}

export const INACTIVE_VIEWING_AS: ViewingAsInfo = { active: false, label: '' }

// 解析生效视角：仅真实管理员且会话标记有效时生效，其余一律回退真实用户
export function resolveEffectiveUser(
  db: SessionDb,
  realUser: SessionUserRow | null,
  viewAsRaw: string,
): { user: SessionUserRow | null; viewingAs: ViewingAsInfo; viewAsRaw: string } {
  const raw = String(viewAsRaw ?? '').trim()
  if (!realUser) return { user: null, viewingAs: { ...INACTIVE_VIEWING_AS }, viewAsRaw: '' }
  const inactive = { user: realUser, viewingAs: { ...INACTIVE_VIEWING_AS }, viewAsRaw: raw }
  if (!raw) return inactive
  if (Number(realUser.is_admin) !== 1) return inactive

  if (raw === DEFAULT_MEMBER_USERNAME) {
    return {
      user: buildDefaultMemberUser(),
      viewingAs: {
        active: true,
        label: '默认普通成员',
        targetUserId: null,
        targetUsername: DEFAULT_MEMBER_USERNAME,
      },
      viewAsRaw: raw,
    }
  }

  if (/^\d+$/.test(raw)) {
    const targetId = Number(raw)
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return inactive
    let target: SessionUserRow | undefined
    try {
      target = db
        .prepare(`SELECT * FROM users WHERE id = ? AND active = 1`)
        .get(targetId) as SessionUserRow | undefined
    } catch {
      target = undefined
    }
    if (!target) return inactive // 目标不存在或停用：视为未预览
    const baseName = String(target.display_name || target.username || '').trim() || target.username
    const roleLabel = Number(target.is_admin) === 1 ? '管理员' : '普通成员'
    return {
      user: target,
      viewingAs: {
        active: true,
        label: `${baseName}（${roleLabel}）`,
        targetUserId: targetId,
        targetUsername: String(target.username ?? ''),
      },
      viewAsRaw: raw,
    }
  }

  return inactive
}

export function destroySession(db: SessionDb, token: string): void {
  if (!token) return
  db.prepare(`DELETE FROM sessions WHERE token = ?`).run(token)
}

export function pruneExpiredSessions(db: SessionDb): number {
  const info = db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(Date.now())
  return Number(info.changes) || 0
}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof header !== 'string' || header.length === 0) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue
    const rawValue = part.slice(eq + 1).trim()
    try {
      out[name] = decodeURIComponent(rawValue)
    } catch {
      out[name] = rawValue
    }
  }
  return out
}

export function buildSessionCookie(token: string, maxAgeSec?: number): string {
  const maxAge =
    typeof maxAgeSec === 'number' && Number.isFinite(maxAgeSec)
      ? Math.max(0, Math.floor(maxAgeSec))
      : SESSION_DEFAULT_MAX_AGE_SEC
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
}
