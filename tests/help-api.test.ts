import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { hashPassword } from '../src/auth/password.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

// ==================== 测试基建：临时目录（仅显式逐项清理，无批量递归删除命令） ====================

const tempDirs: string[] = []
const worlds: HelpWorld[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
      else {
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

interface HelpWorld {
  db: Db
  dataDir: string
  server: ServerType.Server
  base: string
}

async function createWorld(): Promise<HelpWorld> {
  const dataDir = makeTempDir('tv-help-api')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const { server } = createApp({ db, dataDir })
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error): void => reject(err)
    server.once('error', onErr)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  const w: HelpWorld = { db, dataDir, server, base: `http://127.0.0.1:${addr.port}` }
  worlds.push(w)
  return w
}

afterAll(async () => {
  for (const w of worlds) {
    try {
      await new Promise<void>((resolve) => w.server.close(() => resolve()))
    } catch {
      /* ignore */
    }
    try {
      w.db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

interface ApiResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: any
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await fetch(`${base}${path}`, { method, headers, body })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, headers: res.headers, text, json }
}

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await api(base, 'POST', '/api/auth/login', { body: { username, password } })
  expect(res.status).toBe(200)
  const headerAny = res.headers as any
  const list: string[] =
    typeof headerAny.getSetCookie === 'function'
      ? headerAny.getSetCookie()
      : [res.headers.get('set-cookie') ?? '']
  const raw = list.find((c) => c.includes('tv_session=')) ?? ''
  expect(raw).not.toBe('')
  return raw.split(';')[0]
}

async function createMemberCookies(
  w: HelpWorld,
  adminCookie: string,
  username: string,
  opts: { canViewFinance?: number } = {},
): Promise<string> {
  const password = 'member123'
  const res = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username,
      password,
      display_name: `成员-${username}`,
      is_admin: 0,
      can_view_finance: opts.canViewFinance ?? 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 1,
      can_manage_kb: 1,
      space_ids: [],
    },
  })
  expect(res.status).toBe(200)
  return login(w.base, username, password)
}

const ADMIN_ONLY_TEXTS = [
  '管理员首次初始化 3 步',
  '成员与双维权限',
  '数据备份与操作审计',
  '仅管理员可见',
  'NAS 挂载空间管理（管理员专属）',
  '到期与催款自动提醒',
  '知识盲区看板',
]

describe('help-api · GET /api/help 按登录身份过滤使用说明', () => {
  it('管理员获取完整说明：管理员区块转为高亮标记，不残留裸标签', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const res = await api(w.base, 'GET', '/api/help', { cookie: adminCookie })
    expect(res.status).toBe(200)
    expect(res.json?.ok).toBe(true)
    const data = res.json?.data
    expect(data?.isAdmin).toBe(true)
    const md = String(data?.markdown ?? '')
    expect(md).toContain('# TeamVault 使用说明')
    expect(md).toContain('快速上手')
    for (const text of ADMIN_ONLY_TEXTS) expect(md, `管理员说明缺少：${text}`).toContain(text)
    expect(md).toContain(':::admin-only')
    expect(md).not.toMatch(/<\/?admin-only/i)
    // 开启行与结束行成对出现（docs/HELP.md 共 4 个管理员区块）
    const opens = md.match(/^:::admin-only$/gm) ?? []
    const closes = md.match(/^:::$/gm) ?? []
    expect(opens.length).toBe(4)
    expect(closes.length).toBe(opens.length)
  })

  it('普通成员与财务成员请求：200 可访问，但管理员专属内容完全不存在', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const memberCookie = await createMemberCookies(w, adminCookie, 'member1')
    const financeCookie = await createMemberCookies(w, adminCookie, 'finance1', { canViewFinance: 1 })
    for (const [label, cookie] of [['普通成员', memberCookie], ['财务成员', financeCookie]] as const) {
      const res = await api(w.base, 'GET', '/api/help', { cookie })
      expect(res.status, label).toBe(200)
      expect(res.json?.ok, label).toBe(true)
      const data = res.json?.data
      expect(data?.isAdmin, label).toBe(false)
      const md = String(data?.markdown ?? '')
      expect(md, label).toContain('快速上手')
      expect(md, label).toContain('五、团队与设置')
      expect(md, label).toContain('个人安全')
      for (const text of ADMIN_ONLY_TEXTS) {
        expect(md, `${label}不应看到管理员内容：${text}`).not.toContain(text)
      }
      expect(md).not.toContain('<admin-only>')
      expect(md).not.toContain('</admin-only>')
      expect(md).not.toContain(':::admin-only')
      expect(md).not.toContain(':::')
    }
  })

  it('未登录访问 /api/help 返回 401', async () => {
    const w = await createWorld()
    const res = await api(w.base, 'GET', '/api/help')
    expect(res.status).toBe(401)
    expect(res.json?.ok).toBe(false)
  })

  it('多次请求结果稳定，首页包含帮助入口与 /api/help 逻辑', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const first = await api(w.base, 'GET', '/api/help', { cookie: adminCookie })
    const second = await api(w.base, 'GET', '/api/help', { cookie: adminCookie })
    expect(second.status).toBe(200)
    expect(second.json?.data).toEqual(first.json?.data)

    const home = await api(w.base, 'GET', '/')
    expect(home.status).toBe(200)
    expect(home.text).toContain('id="tv-help-btn"')
    expect(home.text).toContain('id="tv-help-drawer"')
    expect(home.text).toContain('/api/help')
    expect(home.text).toContain(':::admin-only')
  })
})
