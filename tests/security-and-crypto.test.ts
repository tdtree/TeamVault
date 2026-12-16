import {
  afterAll,
  describe,
  expect,
  it,
} from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  decryptSecret,
  encryptSecret,
  getSecretKey,
  isEncryptedSecret,
  loadOrCreateSecretKey,
  maskSecret,
} from '../src/auth/crypto.js'
import { hashPassword, verifyPassword } from '../src/auth/password.js'
import {
  SESSION_COOKIE_NAME,
  buildClearSessionCookie,
  buildSessionCookie,
  createSession,
  destroySession,
  getSessionUser,
  parseCookies,
  pruneExpiredSessions,
} from '../src/auth/session.js'
import {
  PERMISSION_DENIED_ERROR,
  assertSafeArchiveEntryPath,
  assertSpaceAccess,
  canAccessSpace,
  getSpaceScope,
  getUserSpaceIds,
  hasFeature,
  isInsideRoot,
  requireFeature,
  resolveRealInsideRoot,
  type FeatureKey,
} from '../src/auth/permissions.js'
import { openDatabase, type Db } from '../src/ledger/db.js'

// ==================== 临时目录工具（仅 os.tmpdir 下独立目录，不递归删除系统目录） ====================

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          unlinkSync(full)
        } catch {
          try {
            rmdirSync(full)
          } catch {
            /* ignore */
          }
        }
      } else if (entry.isDirectory()) {
        removeTempDir(full)
      } else {
        try {
          unlinkSync(full)
        } catch {
          /* ignore */
        }
      }
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

function withoutAppSecret<T>(fn: () => T): T {
  const prev = process.env.APP_SECRET
  delete process.env.APP_SECRET
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.APP_SECRET
    else process.env.APP_SECRET = prev
  }
}

function withAppSecret<T>(secret: string, fn: () => T): T {
  const prev = process.env.APP_SECRET
  process.env.APP_SECRET = secret
  try {
    return fn()
  } finally {
    if (prev === undefined) delete process.env.APP_SECRET
    else process.env.APP_SECRET = prev
  }
}

function createUser(
  db: Db,
  opts: {
    username: string
    is_admin?: number
    can_view_finance?: number
    can_view_all_quotes?: number
    active?: number
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, 0, ?)`,
    )
    .run(
      opts.username,
      opts.username,
      hashPassword('Init#12345'),
      opts.is_admin ?? 0,
      opts.can_view_finance ?? 0,
      opts.can_view_all_quotes ?? 0,
      opts.active ?? 1,
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

// ==================== 1. AES-256-GCM 与独立密钥 ====================

describe('AES-256-GCM 与独立密钥文件', () => {
  it('loadOrCreateSecretKey 自动生成 data/.secret.key，权限正确且重复加载返回同一密钥', () => {
    withoutAppSecret(() => {
      const base = makeTempDir('tv-sec-key')
      const dataDir = join(base, 'data')
      const key1 = loadOrCreateSecretKey(dataDir)

      expect(Buffer.isBuffer(key1)).toBe(true)
      expect(key1.length).toBe(32)

      const keyPath = join(dataDir, '.secret.key')
      expect(existsSync(keyPath)).toBe(true)
      const rawText = readFileSync(keyPath, 'utf8').trim()
      expect(rawText.length).toBeGreaterThan(0)
      expect(Buffer.from(rawText, 'base64').equals(key1)).toBe(true)

      if (process.platform !== 'win32') {
        // POSIX 下密钥文件权限必须为仅属主可读写（0600）
        expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      }

      const key2 = loadOrCreateSecretKey(dataDir)
      expect(key2.equals(key1)).toBe(true)
      const key3 = getSecretKey(dataDir)
      expect(key3.equals(key1)).toBe(true)

      // 两次生成之间文件内容保持不变（未覆盖）
      expect(readFileSync(keyPath, 'utf8').trim()).toBe(rawText)
    })
  })

  it('env.APP_SECRET 派生确定密钥且不落地 .secret.key，可正常加解密', () => {
    const secret = 'teamvault-unit-test-app-secret-2024'
    const expected = createHash('sha256').update(secret, 'utf8').digest()
    withAppSecret(secret, () => {
      const base = makeTempDir('tv-sec-env')
      const dataDir = join(base, 'data')
      const key1 = loadOrCreateSecretKey(dataDir)
      const key2 = loadOrCreateSecretKey(dataDir)
      expect(key1.equals(expected)).toBe(true)
      expect(key2.equals(key1)).toBe(true)
      // 使用 APP_SECRET 时不需要也不应生成本地密钥文件
      expect(existsSync(join(dataDir, '.secret.key'))).toBe(false)

      const cipher = encryptSecret('sk-env-secret-value', key1)
      expect(decryptSecret(cipher, key2)).toBe('sk-env-secret-value')
    })
  })

  it('密钥文件格式非法时 loadOrCreateSecretKey 报错', () => {
    withoutAppSecret(() => {
      const base = makeTempDir('tv-sec-badkey')
      const dataDir = join(base, 'data')
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(join(dataDir, '.secret.key'), '!!!not-a-valid-key!!!', 'utf8')
      expect(() => loadOrCreateSecretKey(dataDir)).toThrow(/密钥文件格式非法/)
    })
  })

  it('encryptSecret/decryptSecret 往返：每次 IV 随机、内容与明文不同', () => {
    const key = randomBytes(32)
    const plaintext = 'sk-abc-中文-🔐\nline2\t"quoted"'
    const cipher1 = encryptSecret(plaintext, key)
    const cipher2 = encryptSecret(plaintext, key)

    expect(cipher1).not.toBe(plaintext)
    expect(cipher1).not.toBe(cipher2)
    expect(cipher1.startsWith('v1:')).toBe(true)
    expect(cipher1.split(':')).toHaveLength(4)
    expect(isEncryptedSecret(cipher1)).toBe(true)
    expect(isEncryptedSecret(plaintext)).toBe(false)
    expect(isEncryptedSecret('')).toBe(false)

    expect(decryptSecret(cipher1, key)).toBe(plaintext)
    expect(decryptSecret(cipher2, key)).toBe(plaintext)

    // 同密钥文件加载出的密钥可解开
    const keyCopy = Buffer.from(key)
    expect(decryptSecret(cipher1, keyCopy)).toBe(plaintext)

    // 空串处理
    expect(encryptSecret('', key)).toBe('')
    expect(decryptSecret('', key)).toBe('')
  })

  it('篡改密文 / 换密钥 / 非法格式 / 非法密钥长度必须报错', () => {
    const key = randomBytes(32)
    const otherKey = randomBytes(32)
    const cipher = encryptSecret('sk-tamper-target', key)
    const parts = cipher.split(':')

    // 篡改密文主体
    const dataBuf = Buffer.from(parts[3]!, 'base64')
    dataBuf[0] = dataBuf[0]! ^ 0xff
    const tamperedData = `v1:${parts[1]}:${parts[2]}:${dataBuf.toString('base64')}`
    expect(() => decryptSecret(tamperedData, key)).toThrow(/密文校验失败/)

    // 篡改认证标签
    const tagBuf = Buffer.from(parts[2]!, 'base64')
    tagBuf[0] = tagBuf[0]! ^ 0xff
    const tamperedTag = `v1:${parts[1]}:${tagBuf.toString('base64')}:${parts[3]}`
    expect(() => decryptSecret(tamperedTag, key)).toThrow(/密文校验失败/)

    // 换 key 必须报错（GCM 认证失败）
    expect(() => decryptSecret(cipher, otherKey)).toThrow(/密文校验失败/)

    // 非法格式
    expect(() => decryptSecret('not-a-cipher', key)).toThrow()
    expect(() => decryptSecret('v2:aaaa:bbbb:cccc', key)).toThrow(/密文格式非法/)
    expect(() => decryptSecret('v1:short:tag:data', key)).toThrow(/密文格式非法/)
    expect(() => decryptSecret('v1:::data', key)).toThrow(/密文格式非法/)

    // 非法密钥长度
    expect(() => encryptSecret('x', Buffer.alloc(16))).toThrow(/32 字节/)
    expect(() => decryptSecret(cipher, Buffer.alloc(31))).toThrow(/32 字节/)
  })

  it('maskSecret 脱敏展示', () => {
    expect(maskSecret('')).toBe('')
    expect(maskSecret('abc')).toBe('***')
    expect(maskSecret('1234567')).toBe('*******')
    expect(maskSecret('sk-1234567890abcdef')).toBe('sk-****cdef')
  })
})

// ==================== 2. 密钥不落明文（库文件与备份均不含明文/密钥） ====================

describe('敏感配置加密落库与密钥隔离', () => {
  it('app_settings 仅存 AES-256-GCM 密文，.sqlite 原始字节与备份均不含明文与密钥', () => {
    withoutAppSecret(() => {
      const base = makeTempDir('tv-sec-db')
      const dataDir = join(base, 'data')
      mkdirSync(dataDir, { recursive: true })
      const dbPath = join(dataDir, 'teamvault.sqlite')

      const key = loadOrCreateSecretKey(dataDir)
      const keyPath = join(dataDir, '.secret.key')
      const keyText = readFileSync(keyPath, 'utf8').trim()

      const apiKey = 'sk-live-PLAINTEXT-API-KEY-9f8e7d6c5b4a'
      const webhookUrl =
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=PLAINTEXT-WEBHOOK-334455'

      const db = openDatabase(dbPath)
      db.prepare(
        `UPDATE app_settings SET api_key_enc = ?, webhook_url_enc = ?, webhook_type = 'wecom' WHERE id = 1`,
      ).run(encryptSecret(apiKey, key), encryptSecret(webhookUrl, key))

      // 库内读取到的必须是密文且非明文
      const row = db
        .prepare(`SELECT api_key_enc, webhook_url_enc FROM app_settings WHERE id = 1`)
        .get() as { api_key_enc: string; webhook_url_enc: string }
      expect(row.api_key_enc).not.toContain(apiKey)
      expect(row.webhook_url_enc).not.toContain(webhookUrl)
      expect(row.api_key_enc).not.toContain('PLAINTEXT-API-KEY')
      expect(isEncryptedSecret(row.api_key_enc)).toBe(true)
      expect(isEncryptedSecret(row.webhook_url_enc)).toBe(true)
      expect(decryptSecret(row.api_key_enc, key)).toBe(apiKey)
      expect(decryptSecret(row.webhook_url_enc, key)).toBe(webhookUrl)

      // 落盘后读取 .sqlite 原始字节
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.close()

      const raw = readFileSync(dbPath)
      for (const needle of [
        apiKey,
        webhookUrl,
        'PLAINTEXT-API-KEY-9f8e7d6c5b4a',
        'PLAINTEXT-WEBHOOK-334455',
      ]) {
        expect(raw.includes(Buffer.from(needle, 'utf8'))).toBe(false)
      }
      // 密钥文件内容 / 原始密钥字节都不在 SQLite 库内容中
      expect(raw.includes(Buffer.from(keyText, 'utf8'))).toBe(false)
      expect(raw.includes(Buffer.from(key.toString('hex'), 'utf8'))).toBe(false)
      expect(raw.includes(Buffer.from(key.toString('base64'), 'utf8'))).toBe(false)
      expect(raw.includes(key)).toBe(false)

      // 备份概念：仅复制 SQLite 库文件作为热备，备份同样不含密钥与明文
      const backupPath = join(base, 'backup-teamvault.sqlite')
      writeFileSync(backupPath, raw)
      const backupRaw = readFileSync(backupPath)
      expect(backupRaw.includes(Buffer.from(keyText, 'utf8'))).toBe(false)
      expect(backupRaw.includes(Buffer.from(apiKey, 'utf8'))).toBe(false)
      expect(backupRaw.includes(Buffer.from(webhookUrl, 'utf8'))).toBe(false)

      // 密钥文件位于独立路径（不在 SQLite 文件内），重新打开库仍可用密钥解密
      expect(existsSync(keyPath)).toBe(true)
      const db2 = openDatabase(dbPath)
      const row2 = db2
        .prepare(`SELECT api_key_enc, webhook_url_enc FROM app_settings WHERE id = 1`)
        .get() as { api_key_enc: string; webhook_url_enc: string }
      const key2 = loadOrCreateSecretKey(dataDir)
      expect(key2.equals(key)).toBe(true)
      expect(decryptSecret(row2.api_key_enc, key2)).toBe(apiKey)
      expect(decryptSecret(row2.webhook_url_enc, key2)).toBe(webhookUrl)
      // 用另一把密钥无法解密
      expect(() => decryptSecret(row2.api_key_enc, randomBytes(32))).toThrow()
      db2.close()
    })
  })
})

// ==================== 3. 密码哈希 ====================

describe('scrypt 密码哈希', () => {
  it('hashPassword 每次盐不同，verifyPassword 正确/错误/非法格式', () => {
    const pwd = 'TeamVault#2024中文'
    const h1 = hashPassword(pwd)
    const h2 = hashPassword(pwd)

    expect(h1.startsWith('scrypt$')).toBe(true)
    expect(h1.split('$')).toHaveLength(3)
    expect(h1).not.toBe(h2)
    // 盐必须不同
    expect(h1.split('$')[1]).not.toBe(h2.split('$')[1])

    expect(verifyPassword(pwd, h1)).toBe(true)
    expect(verifyPassword(pwd, h2)).toBe(true)
    expect(verifyPassword('wrong-password', h1)).toBe(false)
    expect(verifyPassword('', h1)).toBe(false)

    // 篡改哈希末尾一位必须校验失败
    const lastChar = h1.slice(-1)
    const tampered = h1.slice(0, -1) + (lastChar === '0' ? '1' : '0')
    expect(verifyPassword(pwd, tampered)).toBe(false)

    // 非法格式全部返回 false（不抛异常）
    const malformed = [
      '',
      'plaintext',
      'scrypt$only-two-parts',
      'bcrypt$' + '0'.repeat(32) + '$' + '0'.repeat(128),
      'scrypt$zzzz$' + '0'.repeat(128),
      'scrypt$' + '0'.repeat(32) + '$',
      'scrypt$' + '0'.repeat(32) + '$' + 'g'.repeat(128),
      'scrypt$' + '0'.repeat(32) + '$' + 'ab',
      'scrypt$' + '0'.repeat(31) + '$' + '0'.repeat(128),
    ]
    for (const bad of malformed) {
      expect(verifyPassword(pwd, bad)).toBe(false)
    }
  })
})

// ==================== 4. 会话与 Cookie ====================

describe('HttpOnly Cookie 会话', () => {
  it('createSession/getSessionUser/destroySession 正常生命周期', () => {
    const db = openDatabase(':memory:')
    const userId = createUser(db, { username: 'alice' })

    const session = createSession(db, userId)
    expect(session.token).toMatch(/^[0-9a-f]{64}$/)
    expect(session.expiresAt).toBeGreaterThan(Date.now())

    const user = getSessionUser(db, session.token)
    expect(user).not.toBeNull()
    expect(user!.id).toBe(userId)
    expect(user!.username).toBe('alice')
    // 内部字段不应泄漏
    expect('__session_expires_at' in (user as Record<string, unknown>)).toBe(false)

    expect(getSessionUser(db, 'nonexistent-token')).toBeNull()
    expect(getSessionUser(db, '')).toBeNull()

    destroySession(db, session.token)
    expect(getSessionUser(db, session.token)).toBeNull()

    // 停用用户会话视为无效
    const session2 = createSession(db, userId)
    db.prepare(`UPDATE users SET active = 0 WHERE id = ?`).run(userId)
    expect(getSessionUser(db, session2.token)).toBeNull()
    db.close()
  })

  it('过期会话失效并被清理', () => {
    const db = openDatabase(':memory:')
    const userId = createUser(db, { username: 'bob' })

    const expired = createSession(db, userId, -1000)
    expect(expired.expiresAt).toBeLessThan(Date.now())
    expect(getSessionUser(db, expired.token)).toBeNull()
    const remains = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE token = ?`).get(expired.token) as {
      n: number
    }
    expect(remains.n).toBe(0)

    // 直接写入过期记录，pruneExpiredSessions 应返回清理数量
    const now = Date.now()
    db.prepare(`INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`).run(
      'deadbeef'.repeat(8),
      userId,
      now - 10,
      now - 1000,
    )
    const valid = createSession(db, userId)
    expect(pruneExpiredSessions(db)).toBe(1)
    expect(getSessionUser(db, valid.token)).not.toBeNull()
    db.close()
  })

  it('Cookie 属性包含 HttpOnly 与 SameSite，清理 Cookie 立即过期', () => {
    const token = 'a'.repeat(64)
    const cookie = buildSessionCookie(token)
    expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=${token};`)).toBe(true)
    expect(SESSION_COOKIE_NAME).toBe('tv_session')
    expect(cookie).toContain('Path=/')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toMatch(/SameSite=(Lax|Strict)/)
    expect(cookie).toContain('Max-Age=604800')

    const shortCookie = buildSessionCookie(token, 60)
    expect(shortCookie).toContain('Max-Age=60')

    const clear = buildClearSessionCookie()
    expect(clear.startsWith(`${SESSION_COOKIE_NAME}=;`)).toBe(true)
    expect(clear).toContain('Max-Age=0')
    expect(clear).toContain('HttpOnly')
    expect(clear).toContain('SameSite=Lax')

    // parseCookies 解析与 URL 解码
    const parsed = parseCookies(`foo=1; ${SESSION_COOKIE_NAME}=abc%20def; foo=2; bar`)
    expect(parsed.foo).toBe('1')
    expect(parsed[SESSION_COOKIE_NAME]).toBe('abc def')
    expect(parseCookies(undefined)).toEqual({})
  })
})

// ==================== 5. 双维权限 ====================

describe('空间授权与功能开关', () => {
  function seedPermissionsDb() {
    const db = openDatabase(':memory:')
    const adminId = createUser(db, { username: 'admin', is_admin: 1 })
    const normalId = createUser(db, { username: 'normal' })
    const financeId = createUser(db, { username: 'finance', can_view_finance: 1 })
    const quotesId = createUser(db, { username: 'quotes', can_view_all_quotes: 1 })
    const inactiveId = createUser(db, { username: 'inactive', active: 0 })

    const now = Date.now()
    const financeSpaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('finance', '财务空间', '', '', 'ledger_inbox', 'invoice,payment', 1, 1, 0, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const disabledSpaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('disabled', '停用空间', '', '', 'kb_only', '', 1, 0, 0, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const manualSpaceId = 1

    // normal 被授权 finance（启用）与 disabled（停用）
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(normalId, financeSpaceId)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(normalId, disabledSpaceId)

    return { db, adminId, normalId, financeId, quotesId, inactiveId, financeSpaceId, disabledSpaceId, manualSpaceId }
  }

  it('getUserSpaceIds：非管理员仅授权且 enabled 空间，管理员全部 enabled 空间', () => {
    const { db, adminId, normalId, inactiveId, financeSpaceId, disabledSpaceId, manualSpaceId } =
      seedPermissionsDb()

    const normalSpaces = getUserSpaceIds(db, normalId)
    expect(normalSpaces).toEqual([financeSpaceId])
    expect(normalSpaces).not.toContain(disabledSpaceId)

    const adminSpaces = getUserSpaceIds(db, adminId)
    expect(adminSpaces).toContain(manualSpaceId)
    expect(adminSpaces).toContain(financeSpaceId)
    expect(adminSpaces).not.toContain(disabledSpaceId)
    expect(adminSpaces).toEqual([...adminSpaces].sort((a, b) => a - b))

    expect(getUserSpaceIds(db, inactiveId)).toEqual([])
    expect(getUserSpaceIds(db, 99999)).toEqual([])

    // 检索前置过滤助手与空间访问校验保持一致
    const normalUser = { id: normalId, username: 'normal', is_admin: 0, can_view_finance: 0, can_view_all_quotes: 0, can_edit_ledger: 1, can_manage_kb: 1, active: 1 }
    expect(getSpaceScope(db, normalUser)).toEqual([financeSpaceId])
    expect(canAccessSpace(db, normalUser, financeSpaceId)).toBe(true)
    expect(canAccessSpace(db, normalUser, disabledSpaceId)).toBe(false)
    expect(canAccessSpace(db, normalUser, manualSpaceId)).toBe(false)
    expect(assertSpaceAccess(db, normalUser, manualSpaceId)).toEqual({
      ok: false,
      status: 403,
      error: PERMISSION_DENIED_ERROR,
    })
    expect(assertSpaceAccess(db, normalUser, financeSpaceId)).toEqual({ ok: true })
    db.close()
  })

  it('hasFeature / requireFeature：无 can_view_finance 返回 403 结构，is_admin 全通过', () => {
    const { db, adminId, normalId, financeId, quotesId } = seedPermissionsDb()
    const admin = db.prepare(`SELECT * FROM users WHERE id = ?`).get(adminId) as any
    const normal = db.prepare(`SELECT * FROM users WHERE id = ?`).get(normalId) as any
    const finance = db.prepare(`SELECT * FROM users WHERE id = ?`).get(financeId) as any
    const quotes = db.prepare(`SELECT * FROM users WHERE id = ?`).get(quotesId) as any

    expect(hasFeature(normal, 'can_view_finance')).toBe(false)
    expect(hasFeature(normal, 'can_view_all_quotes')).toBe(false)
    expect(hasFeature(normal, 'is_admin')).toBe(false)
    expect(hasFeature(normal, 'can_edit_ledger')).toBe(true)

    expect(hasFeature(finance, 'can_view_finance')).toBe(true)
    expect(hasFeature(finance, 'can_view_all_quotes')).toBe(false)
    expect(hasFeature(quotes, 'can_view_all_quotes')).toBe(true)
    expect(hasFeature(quotes, 'can_view_finance')).toBe(false)

    // 无 can_view_finance 的 403 结构性错误
    const denied = requireFeature(normal, 'can_view_finance')
    expect(denied).toEqual({ ok: false, status: 403, error: PERMISSION_DENIED_ERROR })
    expect(denied.ok).toBe(false)
    if (!denied.ok) {
      expect(denied.status).toBe(403)
      expect(denied.error).toContain('权限不足')
      expect(denied.error).toBe('权限不足，请联系管理员开通')
    }
    expect(requireFeature(normal, 'can_view_all_quotes')).toEqual({
      ok: false,
      status: 403,
      error: '权限不足，请联系管理员开通',
    })
    expect(requireFeature(null, 'can_view_finance')).toEqual({
      ok: false,
      status: 403,
      error: '权限不足，请联系管理员开通',
    })

    // 管理员通过全部功能开关
    const allKeys: FeatureKey[] = [
      'is_admin',
      'can_view_finance',
      'can_view_all_quotes',
      'can_edit_ledger',
      'can_manage_kb',
    ]
    for (const key of allKeys) {
      expect(hasFeature(admin, key)).toBe(true)
      expect(requireFeature(admin, key)).toEqual({ ok: true })
    }
    expect(requireFeature(finance, 'can_view_finance')).toEqual({ ok: true })
    db.close()
  })
})

// ==================== 6. 路径安全边界 ====================

describe('路径穿越 / Zip Slip / 符号链接逃逸', () => {
  it('assertSafeArchiveEntryPath 拒绝非法条目并规范化合法相对路径', () => {
    const rejected = [
      '../x',
      '/etc/passwd',
      'C:\\x',
      'c:/windows/win.ini',
      'a/../../b',
      'a/\0b.txt',
      '\0',
      '',
      '.',
      './',
      '..',
      '\\\\server\\share\\x',
      '%2e%2e/x',
      'a/%2e%2e/%2e%2e/b',
    ]
    for (const bad of rejected) {
      expect(() => assertSafeArchiveEntryPath(bad), `应拒绝: ${JSON.stringify(bad)}`).toThrow()
    }

    expect(assertSafeArchiveEntryPath('a/b/c.txt')).toBe('a/b/c.txt')
    expect(assertSafeArchiveEntryPath('./a//b/./c.txt')).toBe('a/b/c.txt')
    expect(assertSafeArchiveEntryPath('a\\b\\c.txt')).toBe('a/b/c.txt')
    expect(assertSafeArchiveEntryPath('dir/sub/file-1.pdf')).toBe('dir/sub/file-1.pdf')
  })

  it('resolveRealInsideRoot 拒绝 ../ 逃逸与绝对路径，正常子路径通过', () => {
    const base = makeTempDir('tv-sec-path')
    const root = join(base, 'root')
    mkdirSync(join(root, 'sub'), { recursive: true })
    writeFileSync(join(root, 'sub', 'a.txt'), 'hello', 'utf8')
    writeFileSync(join(base, 'outside.txt'), 'top-secret', 'utf8')

    expect(() => resolveRealInsideRoot(root, '../outside.txt')).toThrow()
    expect(() => resolveRealInsideRoot(root, 'sub/../../outside.txt')).toThrow()
    expect(() => resolveRealInsideRoot(root, '/etc/passwd')).toThrow()
    expect(() => resolveRealInsideRoot(root, 'C:\\Windows\\win.ini')).toThrow()
    expect(() => resolveRealInsideRoot(root, '')).toThrow()

    const rootReal = realpathSync(root)
    const realFile = join(rootReal, 'sub', 'a.txt')
    const resolved = resolveRealInsideRoot(root, 'sub/a.txt')
    expect(resolved).toBe(realFile)

    // 尚不存在的合法子路径也应解析到根目录内部
    const planned = resolveRealInsideRoot(root, 'sub/new/deep/b.txt')
    expect(planned).toBe(join(rootReal, 'sub', 'new', 'deep', 'b.txt'))

    expect(isInsideRoot(root, 'sub/a.txt')).toBe(true)
    expect(isInsideRoot(root, '../outside.txt')).toBe(false)
    expect(isInsideRoot(root, '/etc/passwd')).toBe(false)
  })

  it('符号链接逃逸必须被 realpath 边界拦截（Windows 无建链权限时跳过该断言）', () => {
    const base = makeTempDir('tv-sec-symlink')
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'top-secret', 'utf8')

    let linked = false
    try {
      symlinkSync(outside, join(root, 'linkdir'), 'dir')
      linked = true
    } catch {
      linked = false
    }
    if (!linked) {
      // Windows 无权限创建符号链接时跳过硬链接断言（其余路径断言仍已覆盖）
      return
    }

    expect(() => resolveRealInsideRoot(root, 'linkdir/secret.txt')).toThrow(/符号链接|越界/)
    expect(isInsideRoot(root, 'linkdir/secret.txt')).toBe(false)

    // 指向单个文件的符号链接同样拦截
    let fileLinked = false
    try {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')
      fileLinked = true
    } catch {
      fileLinked = false
    }
    if (fileLinked) {
      expect(() => resolveRealInsideRoot(root, 'link.txt')).toThrow(/符号链接|越界/)
    }

    // 正常子路径不受符号链接检测影响
    writeFileSync(join(root, 'normal.txt'), 'ok', 'utf8')
    expect(resolveRealInsideRoot(root, 'normal.txt')).toBe(join(realpathSync(root), 'normal.txt'))
  })
})
