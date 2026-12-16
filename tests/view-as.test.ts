import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { hashPassword } from '../src/auth/password.js'
import { getSpaceScope } from '../src/auth/permissions.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hybridSearch } from '../src/kb/hybrid-search.js'
import { ensureInitialAdmin, getManualPublicSpace, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const worlds: World[] = []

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

interface World {
  db: Db
  dbPath: string
  dataDir: string
  secretKey: Buffer
  server: ServerType.Server
  base: string
  now: number
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-view-as')
  const dbPath = join(dataDir, 'teamvault.sqlite')
  const db = openDatabase(dbPath)
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const w: World = {
    db,
    dbPath,
    dataDir,
    secretKey,
    server: null as any,
    base: '',
    now: 1_760_000_000_000,
  }
  const offline = (async () => {
    throw new Error('测试环境禁止访问真实外网')
  }) as unknown as typeof fetch
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
    fetchImpl: offline,
    nowMs: () => w.now,
  })
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error): void => reject(err)
    server.once('error', onErr)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })
  w.server = server
  w.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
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

interface UserFixture {
  id: number
  username: string
  displayName: string
  cookie: string
}

async function createUser(
  w: World,
  adminCookie: string,
  input: {
    username: string
    displayName: string
    password?: string
    isAdmin?: number
    canViewFinance?: number
    canEditLedger?: number
    canManageKb?: number
    spaceIds?: number[]
    active?: number
  },
): Promise<UserFixture> {
  const password = input.password ?? 'member123'
  const res = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username: input.username,
      password,
      display_name: input.displayName,
      is_admin: input.isAdmin ?? 0,
      can_view_finance: input.canViewFinance ?? 0,
      can_view_all_quotes: 0,
      can_edit_ledger: input.canEditLedger ?? 1,
      can_manage_kb: input.canManageKb ?? 1,
      active: input.active ?? 1,
      space_ids: input.spaceIds ?? [],
    },
  })
  expect(res.status).toBe(200)
  const id = Number(res.json?.data?.id)
  let cookie = ''
  if ((input.active ?? 1) === 1) cookie = await login(w.base, input.username, password)
  return { id, username: input.username, displayName: input.displayName, cookie }
}

interface Fixture extends World {
  adminCookie: string
  manualSpaceId: number
  spaceA: number
  spaceB: number
  member: UserFixture
  finance: UserFixture
  docA: number
  docB: number
  docPublic: number
  contractId: number
  draftId: number
}

async function setupWorld(): Promise<Fixture> {
  const w = await createWorld()
  const adminCookie = await login(w.base, 'admin', 'admin123')
  const manualSpaceId = Number(getManualPublicSpace(w.db).id)

  const spaceARes = await api(w.base, 'POST', '/api/spaces', {
    cookie: adminCookie,
    body: { code: 'space_a', name: '资料空间A', ingest_mode: 'kb_only' },
  })
  expect(spaceARes.status).toBe(200)
  const spaceA = Number(spaceARes.json?.data?.id)
  const spaceBRes = await api(w.base, 'POST', '/api/spaces', {
    cookie: adminCookie,
    body: { code: 'space_b', name: '资料空间B', ingest_mode: 'kb_only' },
  })
  expect(spaceBRes.status).toBe(200)
  const spaceB = Number(spaceBRes.json?.data?.id)

  const member = await createUser(w, adminCookie, {
    username: 'member_view',
    displayName: '普通成员甲',
    canViewFinance: 0,
    canEditLedger: 1,
    canManageKb: 1,
    spaceIds: [spaceA],
  })
  const finance = await createUser(w, adminCookie, {
    username: 'finance_view',
    displayName: '财务成员乙',
    canViewFinance: 1,
    canEditLedger: 1,
    canManageKb: 1,
    spaceIds: [],
  })

  const docARes = await api(w.base, 'POST', '/api/kb/docs', {
    cookie: adminCookie,
    body: {
      title: 'A空间专属文档',
      category: '测试',
      space_id: spaceA,
      content_md: '# A空间专属文档\n\n这里包含 alphaonly 关键字与报销流程说明。',
    },
  })
  expect(docARes.status).toBe(200)
  const docA = Number(docARes.json?.data?.id)
  const docBRes = await api(w.base, 'POST', '/api/kb/docs', {
    cookie: adminCookie,
    body: {
      title: 'B空间机密文档',
      category: '测试',
      space_id: spaceB,
      content_md: '# B空间机密文档\n\n这里包含 betaonly 机密内容。',
    },
  })
  expect(docBRes.status).toBe(200)
  const docB = Number(docBRes.json?.data?.id)
  const docPublicRes = await api(w.base, 'POST', '/api/kb/docs', {
    cookie: adminCookie,
    body: {
      title: '公共文档',
      category: '通用',
      content_md: '# 公共文档\n\n这里包含 gammaonly 公共资料。',
    },
  })
  expect(docPublicRes.status).toBe(200)
  const docPublic = Number(docPublicRes.json?.data?.id)

  const contractRes = await api(w.base, 'POST', '/api/contracts', {
    cookie: adminCookie,
    body: {
      contract_no: 'HT-VIEW-1',
      customer_name: '客户甲',
      project_name: '项目甲',
      signing_entity: '总公司',
      total_amount: 12345,
      sign_date: '2026-01-01',
    },
  })
  expect(contractRes.status).toBe(200)
  const contractId = Number(contractRes.json?.data?.id)

  const draftInfo = w.db
    .prepare(
      `INSERT INTO pending_drafts (source_origin, space_id, record_type, summary, fields_json, status, created_by, created_at)
       VALUES ('chat', NULL, 'quote', '测试草稿', ?, 'pending', 'admin', ?)`,
    )
    .run(JSON.stringify({ customer_name: '草稿客户', amount: 100 }), w.now)
  const draftId = Number(draftInfo.lastInsertRowid)

  return {
    ...w,
    adminCookie,
    manualSpaceId,
    spaceA,
    spaceB,
    member,
    finance,
    docA,
    docB,
    docPublic,
    contractId,
    draftId,
  }
}

const ADMIN_ONLY_TEXTS = [
  '管理员首次初始化 3 步',
  '成员与双维权限',
  '数据备份与操作审计',
  'NAS 挂载空间管理（管理员专属）',
  '到期与催款自动提醒',
  '知识盲区看板',
]

describe('view-as · 管理员视角预览', () => {
  it('管理员 me 字段齐备，普通成员与财务成员调用 view-as 均 403', async () => {
    const f = await setupWorld()
    const me = await api(f.base, 'GET', '/api/auth/me', { cookie: f.adminCookie })
    expect(me.status).toBe(200)
    const d = me.json?.data ?? {}
    expect(d.realIsAdmin).toBe(true)
    expect(d.viewingAs?.active).toBe(false)
    expect(d.user?.username).toBe('admin')
    expect(d.permissions?.is_admin).toBe(true)
    expect(typeof d.permissions?.can_view_finance).toBe('boolean')
    expect(typeof d.permissions?.can_view_all_quotes).toBe('boolean')
    expect(typeof d.permissions?.can_edit_ledger).toBe('boolean')
    expect(typeof d.permissions?.can_manage_kb).toBe('boolean')
    expect(Array.isArray(d.spaceIds)).toBe(true)
    for (const sid of [f.spaceA, f.spaceB, f.manualSpaceId]) {
      expect(d.spaceIds).toContain(sid)
    }
    expect(Array.isArray(d.spaces)).toBe(true)
    expect(d.spaces.length).toBeGreaterThanOrEqual(3)
    expect(d.spaces.some((s: any) => Number(s.id) === f.spaceA && s.name === '资料空间A')).toBe(true)

    for (const [label, u] of [
      ['普通成员', f.member],
      ['财务成员', f.finance],
    ] as const) {
      const denied = await api(f.base, 'POST', '/api/auth/view-as', {
        cookie: u.cookie,
        body: { targetUserId: f.member.id },
      })
      expect(denied.status, label).toBe(403)
      expect(denied.json?.ok, label).toBe(false)
      const ownMe = await api(f.base, 'GET', '/api/auth/me', { cookie: u.cookie })
      expect(ownMe.status, label).toBe(200)
      expect(ownMe.json?.data?.realIsAdmin, label).toBe(false)
      expect(ownMe.json?.data?.viewingAs?.active, label).toBe(false)
    }
  })

  it('预览普通成员：me 身份与空间收敛，帮助裁剪，检索/文档仅空间 A，写操作 403 且数据不变', async () => {
    const f = await setupWorld()
    const memberMeRes = await api(f.base, 'GET', '/api/auth/me', { cookie: f.member.cookie })
    expect(memberMeRes.status).toBe(200)
    const memberMe = memberMeRes.json?.data ?? {}
    expect(memberMe.permissions.is_admin).toBe(false)
    expect(memberMe.spaceIds).toEqual([f.spaceA])

    const docABefore = f.db
      .prepare(`SELECT title, content_md, updated_at FROM kb_documents WHERE id = ?`)
      .get(f.docA) as any
    const settingsBefore = f.db
      .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
      .get() as any
    const memberBefore = f.db
      .prepare(`SELECT display_name FROM users WHERE id = ?`)
      .get(f.member.id) as any
    const draftBefore = f.db
      .prepare(`SELECT status, fields_json FROM pending_drafts WHERE id = ?`)
      .get(f.draftId) as any

    const switched = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: f.member.id },
    })
    expect(switched.status).toBe(200)
    const sd = switched.json?.data ?? {}
    expect(sd.user?.username).toBe('member_view')
    expect(Number(sd.user?.is_admin)).toBe(0)
    expect(sd.user?.password_hash).toBeUndefined()
    expect(sd.permissions?.is_admin).toBe(false)
    expect(sd.permissions).toEqual(memberMe.permissions)
    expect(sd.spaceIds).toEqual([f.spaceA])
    expect(sd.spaces?.length).toBe(1)
    expect(Number(sd.spaces?.[0]?.id)).toBe(f.spaceA)
    expect(sd.realIsAdmin).toBe(true)
    expect(sd.viewingAs?.active).toBe(true)
    expect(String(sd.viewingAs?.label ?? '')).toContain('普通成员甲')
    expect(String(sd.viewingAs?.label ?? '')).toContain('普通成员')

    // 同 Cookie 再次 GET /api/auth/me 仍为预览视角
    const meAfter = await api(f.base, 'GET', '/api/auth/me', { cookie: f.adminCookie })
    expect(meAfter.status).toBe(200)
    const md = meAfter.json?.data ?? {}
    expect(md.user?.username).toBe('member_view')
    expect(Number(md.user?.is_admin)).toBe(0)
    expect(md.permissions).toEqual(memberMe.permissions)
    expect(md.spaceIds).toEqual([f.spaceA])
    expect(md.realIsAdmin).toBe(true)
    expect(md.viewingAs?.active).toBe(true)
    expect(String(md.viewingAs?.label ?? '')).toContain('普通成员甲')
    expect(String(md.viewingAs?.label ?? '')).toContain('普通成员')

    // 帮助按预览身份裁剪
    const help = await api(f.base, 'GET', '/api/help', { cookie: f.adminCookie })
    expect(help.status).toBe(200)
    expect(help.json?.data?.isAdmin).toBe(false)
    const helpMd = String(help.json?.data?.markdown ?? '')
    expect(helpMd).toContain('快速上手')
    expect(helpMd).toContain('五、团队与设置')
    for (const text of ADMIN_ONLY_TEXTS) {
      expect(helpMd, `预览普通成员不应看到：${text}`).not.toContain(text)
    }
    expect(helpMd).not.toContain('<admin-only')
    expect(helpMd).not.toContain(':::admin-only')

    // 知识文档列表仅空间 A
    const docsRes = await api(f.base, 'GET', '/api/kb/docs', { cookie: f.adminCookie })
    expect(docsRes.status).toBe(200)
    const docs = docsRes.json?.data as any[]
    expect(Array.isArray(docs)).toBe(true)
    expect(docs.map((d) => Number(d.id))).toEqual([f.docA])
    expect(docs.every((d) => Number(d.space_id) === f.spaceA)).toBe(true)
    expect(docs.some((d) => Number(d.id) === f.docB)).toBe(false)
    expect(docs.some((d) => Number(d.id) === f.docPublic)).toBe(false)

    // 直接指定空间 B 或访问 B 文档被拒绝
    const wrongSpace = await api(f.base, 'GET', `/api/kb/docs?space_id=${f.spaceB}`, {
      cookie: f.adminCookie,
    })
    expect(wrongSpace.status).toBe(403)
    const docBGet = await api(f.base, 'GET', `/api/kb/docs/${f.docB}`, { cookie: f.adminCookie })
    expect(docBGet.status).toBe(403)
    const docAGet = await api(f.base, 'GET', `/api/kb/docs/${f.docA}`, { cookie: f.adminCookie })
    expect(docAGet.status).toBe(200)
    expect(String(docAGet.json?.data?.content_md ?? '')).toContain('alphaonly')

    // 混合检索前置过滤：仅空间 A
    const scope = getSpaceScope(f.db, md.user as any)
    expect(scope).toEqual([f.spaceA])
    const hitA = hybridSearch(f.db, { query: 'alphaonly', allowedSpaceIds: scope })
    expect(hitA.length).toBeGreaterThan(0)
    expect(hitA.every((h) => h.space_id === f.spaceA)).toBe(true)
    const hitB = hybridSearch(f.db, { query: 'betaonly', allowedSpaceIds: scope })
    expect(hitB.length).toBe(0)

    // 财务/管理接口 403
    expect((await api(f.base, 'GET', '/api/contracts', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/finance/summary', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/users', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/settings', { cookie: f.adminCookie })).status).toBe(403)
    // 读接口仍可用
    expect((await api(f.base, 'GET', '/api/chat/sessions', { cookie: f.adminCookie })).status).toBe(200)
    expect((await api(f.base, 'GET', '/api/spaces', { cookie: f.adminCookie })).status).toBe(200)

    // 写操作在预览视角下一律 403 且数据不被修改
    const writes: Array<[string, string, any]> = [
      ['PUT', '/api/settings', { ar_aging_alert_days: 99 }],
      ['PUT', `/api/users/${f.member.id}`, { display_name: '被篡改' }],
      ['POST', `/api/drafts/${f.draftId}/confirm`, {}],
      ['PUT', `/api/kb/docs/${f.docA}`, { title: '被篡改标题' }],
      ['DELETE', `/api/kb/docs/${f.docA}`, undefined],
      ['POST', '/api/kb/reindex', {}],
    ]
    for (const [method, path, body] of writes) {
      const res = await api(f.base, method, path, { cookie: f.adminCookie, body })
      expect(res.status, `${method} ${path} 应被预览只读拦截`).toBe(403)
      expect(res.json?.ok).toBe(false)
    }

    const docAAfter = f.db
      .prepare(`SELECT title, content_md, updated_at FROM kb_documents WHERE id = ?`)
      .get(f.docA) as any
    expect(docAAfter).toEqual(docABefore)
    const settingsAfter = f.db
      .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
      .get() as any
    expect(settingsAfter).toEqual(settingsBefore)
    const memberAfter = f.db
      .prepare(`SELECT display_name FROM users WHERE id = ?`)
      .get(f.member.id) as any
    expect(memberAfter).toEqual(memberBefore)
    const draftAfter = f.db
      .prepare(`SELECT status, fields_json FROM pending_drafts WHERE id = ?`)
      .get(f.draftId) as any
    expect(draftAfter).toEqual(draftBefore)
    expect(draftAfter.status).toBe('pending')
  })

  it('切换 default_member 仅可见 manual_public，恢复管理员后帮助与写能力恢复', async () => {
    const f = await setupWorld()
    const switched = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: 'default_member' },
    })
    expect(switched.status).toBe(200)
    const sd = switched.json?.data ?? {}
    expect(sd.user?.username).toBe('default_member')
    expect(sd.permissions?.is_admin).toBe(false)
    expect(sd.permissions?.can_view_finance).toBe(false)
    expect(sd.permissions?.can_edit_ledger).toBe(false)
    expect(sd.permissions?.can_manage_kb).toBe(false)
    expect(sd.realIsAdmin).toBe(true)
    expect(sd.viewingAs?.active).toBe(true)
    expect(String(sd.viewingAs?.label ?? '')).toContain('普通成员')
    expect(sd.spaceIds).toEqual([f.manualSpaceId])
    expect(sd.spaces?.length).toBe(1)
    expect(Number(sd.spaces?.[0]?.id)).toBe(f.manualSpaceId)

    const me = await api(f.base, 'GET', '/api/auth/me', { cookie: f.adminCookie })
    expect(me.status).toBe(200)
    expect(me.json?.data?.user?.username).toBe('default_member')
    expect(me.json?.data?.spaceIds).toEqual([f.manualSpaceId])

    // 公共文档可见，A/B 空间文档不可见
    const docsRes = await api(f.base, 'GET', '/api/kb/docs', { cookie: f.adminCookie })
    expect(docsRes.status).toBe(200)
    const docs = docsRes.json?.data as any[]
    expect(docs.map((d) => Number(d.id))).toEqual([f.docPublic])
    expect(docs.every((d) => Number(d.space_id) === f.manualSpaceId)).toBe(true)
    expect(
      (await api(f.base, 'GET', `/api/kb/docs?space_id=${f.spaceA}`, { cookie: f.adminCookie })).status,
    ).toBe(403)
    expect(
      (await api(f.base, 'GET', `/api/kb/docs/${f.docA}`, { cookie: f.adminCookie })).status,
    ).toBe(403)
    expect(
      (await api(f.base, 'GET', `/api/kb/docs/${f.docPublic}`, { cookie: f.adminCookie })).status,
    ).toBe(200)

    const scope = getSpaceScope(f.db, me.json.data.user as any)
    expect(scope).toEqual([f.manualSpaceId])
    expect(hybridSearch(f.db, { query: 'gammaonly', allowedSpaceIds: scope }).length).toBeGreaterThan(0)
    expect(hybridSearch(f.db, { query: 'alphaonly', allowedSpaceIds: scope }).length).toBe(0)

    expect((await api(f.base, 'GET', '/api/contracts', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/finance/summary', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/users', { cookie: f.adminCookie })).status).toBe(403)
    expect((await api(f.base, 'GET', '/api/settings', { cookie: f.adminCookie })).status).toBe(403)
    const help = await api(f.base, 'GET', '/api/help', { cookie: f.adminCookie })
    expect(help.status).toBe(200)
    expect(help.json?.data?.isAdmin).toBe(false)
    expect(String(help.json?.data?.markdown ?? '')).not.toContain('管理员首次初始化 3 步')

    const deniedPut = await api(f.base, 'PUT', '/api/settings', {
      cookie: f.adminCookie,
      body: { ar_aging_alert_days: 5 },
    })
    expect(deniedPut.status).toBe(403)
    const deniedDoc = await api(f.base, 'PUT', `/api/kb/docs/${f.docPublic}`, {
      cookie: f.adminCookie,
      body: { title: '被篡改公共文档' },
    })
    expect(deniedDoc.status).toBe(403)
    const publicDoc = f.db
      .prepare(`SELECT title FROM kb_documents WHERE id = ?`)
      .get(f.docPublic) as any
    expect(publicDoc.title).toBe('公共文档')
    const settingsStill = f.db
      .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
      .get() as any
    expect(Number(settingsStill.ar_aging_alert_days)).toBe(60)

    // 恢复管理员视角
    const restored = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: null },
    })
    expect(restored.status).toBe(200)
    const rd = restored.json?.data ?? {}
    expect(rd.user?.username).toBe('admin')
    expect(Number(rd.user?.is_admin)).toBe(1)
    expect(rd.permissions?.is_admin).toBe(true)
    expect(rd.realIsAdmin).toBe(true)
    expect(rd.viewingAs?.active).toBe(false)
    for (const sid of [f.spaceA, f.spaceB, f.manualSpaceId]) {
      expect(rd.spaceIds).toContain(sid)
    }

    const meRestored = await api(f.base, 'GET', '/api/auth/me', { cookie: f.adminCookie })
    expect(meRestored.status).toBe(200)
    expect(meRestored.json?.data?.user?.username).toBe('admin')
    expect(meRestored.json?.data?.viewingAs?.active).toBe(false)
    expect(meRestored.json?.data?.realIsAdmin).toBe(true)

    const helpRestored = await api(f.base, 'GET', '/api/help', { cookie: f.adminCookie })
    expect(helpRestored.status).toBe(200)
    expect(helpRestored.json?.data?.isAdmin).toBe(true)
    const mdAdmin = String(helpRestored.json?.data?.markdown ?? '')
    expect(mdAdmin).toContain('管理员首次初始化 3 步')
    expect(mdAdmin).toContain(':::admin-only')
    expect(mdAdmin).not.toContain('<admin-only')

    const contracts = await api(f.base, 'GET', '/api/contracts', { cookie: f.adminCookie })
    expect(contracts.status).toBe(200)
    expect(Array.isArray(contracts.json?.data)).toBe(true)

    const settingsOk = await api(f.base, 'PUT', '/api/settings', {
      cookie: f.adminCookie,
      body: { ar_aging_alert_days: 45 },
    })
    expect(settingsOk.status).toBe(200)
    const settingsRow = f.db
      .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
      .get() as any
    expect(Number(settingsRow.ar_aging_alert_days)).toBe(45)

    const docOk = await api(f.base, 'PUT', `/api/kb/docs/${f.docA}`, {
      cookie: f.adminCookie,
      body: { title: 'A空间专属文档（管理员改名）' },
    })
    expect(docOk.status).toBe(200)
    const docRow = f.db.prepare(`SELECT title FROM kb_documents WHERE id = ?`).get(f.docA) as any
    expect(docRow.title).toBe('A空间专属文档（管理员改名）')
  })

  it('切换财务成员与多次切换不串会话；无效目标 400、不存在/停用目标被拒绝', async () => {
    const f = await setupWorld()

    // 切换为财务成员：具有财务查看权限但非管理员
    const asFinance = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: f.finance.id },
    })
    expect(asFinance.status).toBe(200)
    const fd = asFinance.json?.data ?? {}
    expect(fd.user?.username).toBe('finance_view')
    expect(fd.permissions?.is_admin).toBe(false)
    expect(fd.permissions?.can_view_finance).toBe(true)
    expect(fd.viewingAs?.active).toBe(true)
    expect(String(fd.viewingAs?.label ?? '')).toContain('财务成员乙')
    expect(String(fd.viewingAs?.label ?? '')).toContain('普通成员')
    const contractsAsFinance = await api(f.base, 'GET', '/api/contracts', { cookie: f.adminCookie })
    expect(contractsAsFinance.status).toBe(200)
    expect((await api(f.base, 'GET', '/api/settings', { cookie: f.adminCookie })).status).toBe(403)

    // 多次切换：财务 → 管理员 → 普通成员 → 管理员
    const restore1 = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: null },
    })
    expect(restore1.status).toBe(200)
    expect(restore1.json?.data?.viewingAs?.active).toBe(false)
    expect(restore1.json?.data?.user?.username).toBe('admin')
    const asMember = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: f.member.id },
    })
    expect(asMember.status).toBe(200)
    expect(asMember.json?.data?.user?.username).toBe('member_view')
    const restore2 = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: null },
    })
    expect(restore2.status).toBe(200)
    const finalMe = restore2.json?.data ?? {}
    expect(finalMe.user?.username).toBe('admin')
    expect(finalMe.permissions?.is_admin).toBe(true)
    expect(finalMe.realIsAdmin).toBe(true)
    expect(finalMe.viewingAs?.active).toBe(false)
    for (const sid of [f.spaceA, f.spaceB, f.manualSpaceId]) {
      expect(finalMe.spaceIds).toContain(sid)
    }

    // 另一普通成员的独立会话不受管理员预览影响
    const memberOwn = await api(f.base, 'GET', '/api/auth/me', { cookie: f.member.cookie })
    expect(memberOwn.status).toBe(200)
    expect(memberOwn.json?.data?.user?.username).toBe('member_view')
    expect(memberOwn.json?.data?.realIsAdmin).toBe(false)
    expect(memberOwn.json?.data?.viewingAs?.active).toBe(false)
    expect(memberOwn.json?.data?.spaceIds).toEqual([f.spaceA])
    expect((await api(f.base, 'GET', '/api/contracts', { cookie: f.member.cookie })).status).toBe(403)

    // 无效目标
    const invalidText = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: 'not-a-number' },
    })
    expect(invalidText.status).toBe(400)
    const invalidNumber = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: -3 },
    })
    expect(invalidNumber.status).toBe(400)
    const missing = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: 999999 },
    })
    expect(missing.status).toBeGreaterThanOrEqual(400)
    expect(missing.status).toBeLessThan(500)

    const disabled = await createUser(f, f.adminCookie, {
      username: 'disabled_target',
      displayName: '停用成员',
      active: 0,
      spaceIds: [f.spaceA],
    })
    const disabledRes = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: disabled.id },
    })
    expect(disabledRes.status).toBeGreaterThanOrEqual(400)
    expect(disabledRes.status).toBeLessThan(500)

    // 失败的切换不会改变当前视角
    const stillAdmin = await api(f.base, 'GET', '/api/auth/me', { cookie: f.adminCookie })
    expect(stillAdmin.status).toBe(200)
    expect(stillAdmin.json?.data?.user?.username).toBe('admin')
    expect(stillAdmin.json?.data?.realIsAdmin).toBe(true)
    expect(stillAdmin.json?.data?.viewingAs?.active).toBe(false)
  })
})
