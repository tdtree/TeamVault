import { afterAll, describe, expect, it } from 'vitest'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { searchFts } from '../src/kb/db.js'
import { resolveCanonicalName } from '../src/ledger/matcher.js'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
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
  const dataDir = makeTempDir('tv-edit-audit')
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

interface Fixture extends World {
  adminCookie: string
  spaceA: number
  spaceB: number
  memberNoEdit: { id: number; username: string; cookie: string }
}

function tick(w: World, ms = 1000): number {
  w.now += ms
  return w.now
}

async function setupWorld(): Promise<Fixture> {
  const w = await createWorld()
  const adminCookie = await login(w.base, 'admin', 'admin123')
  const spaceARes = await api(w.base, 'POST', '/api/spaces', {
    cookie: adminCookie,
    body: { code: 'edit_space_a', name: '编辑空间A', ingest_mode: 'kb_only' },
  })
  expect(spaceARes.status).toBe(200)
  const spaceA = Number(spaceARes.json?.data?.id)
  const spaceBRes = await api(w.base, 'POST', '/api/spaces', {
    cookie: adminCookie,
    body: { code: 'edit_space_b', name: '编辑空间B', ingest_mode: 'kb_only' },
  })
  expect(spaceBRes.status).toBe(200)
  const spaceB = Number(spaceBRes.json?.data?.id)

  const userRes = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username: 'member_no_edit',
      password: 'member123',
      display_name: '只读成员',
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 0,
      can_manage_kb: 1,
      space_ids: [spaceA],
    },
  })
  expect(userRes.status).toBe(200)
  const memberId = Number(userRes.json?.data?.id)
  const memberCookie = await login(w.base, 'member_no_edit', 'member123')

  // 注意：返回同一个 World 对象（浅拷贝会断开 createApp 的 nowMs 闭包）
  return Object.assign(w, {
    adminCookie,
    spaceA,
    spaceB,
    memberNoEdit: { id: memberId, username: 'member_no_edit', cookie: memberCookie },
  }) as Fixture
}

function latestAudit(w: World, action: string, targetId: string | number): any {
  const row = w.db
    .prepare(`SELECT * FROM audit_logs WHERE action = ? AND target_id = ? ORDER BY id DESC LIMIT 1`)
    .get(action, String(targetId)) as any
  if (!row) return null
  let snapshot: any = null
  try {
    snapshot = JSON.parse(String(row.snapshot_json ?? '{}'))
  } catch {
    snapshot = null
  }
  return { ...row, snapshot }
}

function auditCount(w: World, action: string, targetId: string | number): number {
  const row = w.db
    .prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND target_id = ?`)
    .get(action, String(targetId)) as any
  return Number(row?.c ?? 0)
}

describe('edit-and-audit · 知识文档就地编辑', () => {
  it('仅改标题/分类复用切片 0 重算；改正文重建切片并同步 FTS；换空间同步切片空间并全程审计', async () => {
    const f = await setupWorld()
    const v1 =
      '# 报销制度\n\nOldTermAlpha 差旅报销需要提供发票原件与行程单。\n\n## 补充\n\n餐费报销每人每天上限 120 元。'
    const v2 = '# 报销制度（新版）\n\nZephyrNewToken 所有报销必须通过线上系统提交并附电子发票。'

    tick(f)
    const created = await api(f.base, 'POST', '/api/kb/docs', {
      cookie: f.adminCookie,
      body: {
        title: '报销制度',
        category: '财务制度',
        space_id: f.spaceA,
        content_md: v1,
      },
    })
    expect(created.status).toBe(200)
    const docId = Number(created.json?.data?.id)
    expect(docId).toBeGreaterThan(0)
    const initialChunkCount = Number(created.json?.data?.chunk_count)
    expect(initialChunkCount).toBeGreaterThan(0)

    const chunksBefore = f.db
      .prepare(
        `SELECT id, chunk_index, content, context_text, space_id, updated_at
         FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`,
      )
      .all(docId) as any[]
    expect(chunksBefore.length).toBe(initialChunkCount)
    const idsBefore = chunksBefore.map((c) => Number(c.id))
    const ftsCountBefore = Number(
      (
        f.db
          .prepare(
            `SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid IN (${idsBefore.map(() => '?').join(',')})`,
          )
          .get(...idsBefore) as any
      ).c,
    )
    expect(ftsCountBefore).toBe(chunksBefore.length)
    expect(searchFts(f.db, 'OldTermAlpha', [f.spaceA]).length).toBeGreaterThan(0)
    const docRowBefore = f.db
      .prepare(`SELECT content_hash, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any

    // 仅改 title/category（正文哈希未变）：切片行 id 与 updated_at 完全不变，0 重算
    const metaNow = tick(f, 5000)
    const metaPut = await api(f.base, 'PUT', `/api/kb/docs/${docId}`, {
      cookie: f.adminCookie,
      body: { title: '报销制度（修订）', category: '行政制度', content_md: v1 },
    })
    expect(metaPut.status).toBe(200)
    const metaData = metaPut.json?.data ?? {}
    expect(metaData.rechunked).toBe(false)
    expect(metaData.chunks_reused).toBe(true)
    expect(metaData.title).toBe('报销制度（修订）')
    expect(metaData.category).toBe('行政制度')
    expect(Number(metaData.chunk_count)).toBe(chunksBefore.length)
    expect(metaData.read_only).toBe(false)
    expect(metaData.editable).toBe(true)

    const chunksAfterMeta = f.db
      .prepare(
        `SELECT id, chunk_index, content, context_text, space_id, updated_at
         FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`,
      )
      .all(docId) as any[]
    expect(chunksAfterMeta.map((c) => Number(c.id))).toEqual(idsBefore)
    for (let i = 0; i < chunksBefore.length; i++) {
      expect(Number(chunksAfterMeta[i].updated_at)).toBe(Number(chunksBefore[i].updated_at))
      expect(chunksAfterMeta[i].content).toBe(chunksBefore[i].content)
    }
    // FTS 未被破坏
    const ftsCountAfterMeta = Number(
      (
        f.db
          .prepare(
            `SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid IN (${idsBefore.map(() => '?').join(',')})`,
          )
          .get(...idsBefore) as any
      ).c,
    )
    expect(ftsCountAfterMeta).toBe(ftsCountBefore)
    expect(searchFts(f.db, 'OldTermAlpha', [f.spaceA]).length).toBeGreaterThan(0)

    const docRowAfterMeta = f.db
      .prepare(`SELECT title, category, content_hash, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any
    expect(docRowAfterMeta.title).toBe('报销制度（修订）')
    expect(docRowAfterMeta.category).toBe('行政制度')
    expect(docRowAfterMeta.content_hash).toBe(docRowBefore.content_hash)
    expect(Number(docRowAfterMeta.updated_at)).toBe(metaNow)

    const metaAudit = latestAudit(f, 'update_kb_doc', docId)
    expect(metaAudit).toBeTruthy()
    expect(metaAudit.username).toBe('admin')
    expect(metaAudit.target_type).toBe('kb_document')
    expect(metaAudit.snapshot.before.title).toBe('报销制度')
    expect(metaAudit.snapshot.before.category).toBe('财务制度')
    expect(metaAudit.snapshot.after.title).toBe('报销制度（修订）')
    expect(metaAudit.snapshot.after.category).toBe('行政制度')
    expect(metaAudit.snapshot.rechunked).toBe(false)

    // 修改正文：重建切片、FTS 同步、审计新增
    const contentNow = tick(f, 5000)
    const contentPut = await api(f.base, 'PUT', `/api/kb/docs/${docId}`, {
      cookie: f.adminCookie,
      body: { content_md: v2 },
    })
    expect(contentPut.status).toBe(200)
    const contentData = contentPut.json?.data ?? {}
    expect(contentData.rechunked).toBe(true)
    expect(contentData.chunks_reused).toBe(false)
    const chunkCountNew = Number(contentData.chunk_count)
    expect(chunkCountNew).toBeGreaterThan(0)

    const chunksAfterContent = f.db
      .prepare(
        `SELECT id, content, space_id, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`,
      )
      .all(docId) as any[]
    expect(chunksAfterContent.length).toBe(chunkCountNew)
    const idsNew = chunksAfterContent.map((c) => Number(c.id))
    for (const id of idsNew) expect(idsBefore).not.toContain(id)
    const joinedContent = chunksAfterContent.map((c) => String(c.content)).join('\n')
    expect(joinedContent).toContain('ZephyrNewToken')
    expect(joinedContent).not.toContain('OldTermAlpha')
    for (const c of chunksAfterContent) {
      expect(Number(c.updated_at)).toBe(contentNow)
      expect(Number(c.space_id)).toBe(f.spaceA)
    }
    expect(searchFts(f.db, 'ZephyrNewToken', [f.spaceA]).length).toBeGreaterThan(0)
    expect(searchFts(f.db, 'OldTermAlpha', [f.spaceA]).length).toBe(0)
    const ftsCountNew = Number(
      (
        f.db
          .prepare(
            `SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid IN (${idsNew.map(() => '?').join(',')})`,
          )
          .get(...idsNew) as any
      ).c,
    )
    expect(ftsCountNew).toBe(idsNew.length)

    const docRowAfterContent = f.db
      .prepare(`SELECT content_md, content_hash, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any
    expect(docRowAfterContent.content_md).toBe(v2)
    expect(docRowAfterContent.content_hash).not.toBe(docRowBefore.content_hash)
    expect(Number(docRowAfterContent.updated_at)).toBe(contentNow)
    expect(auditCount(f, 'update_kb_doc', docId)).toBe(2)

    const contentAudit = latestAudit(f, 'update_kb_doc', docId)
    expect(contentAudit.snapshot.before.content_hash).toBe(docRowBefore.content_hash)
    expect(contentAudit.snapshot.after.content_hash).toBe(docRowAfterContent.content_hash)
    expect(contentAudit.snapshot.rechunked).toBe(true)

    // 修改 space_id（正文不变）：切片 space_id 与 FTS 同步迁移
    const moveNow = tick(f, 5000)
    const movePut = await api(f.base, 'PUT', `/api/kb/docs/${docId}`, {
      cookie: f.adminCookie,
      body: { space_id: f.spaceB, content_md: v2 },
    })
    expect(movePut.status).toBe(200)
    expect(movePut.json?.data?.rechunked).toBe(false)

    const chunksAfterMove = f.db
      .prepare(`SELECT id, space_id, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
      .all(docId) as any[]
    expect(chunksAfterMove.map((c) => Number(c.id))).toEqual(idsNew)
    for (const c of chunksAfterMove) {
      expect(Number(c.space_id)).toBe(f.spaceB)
      expect(Number(c.updated_at)).toBe(contentNow)
    }
    expect(searchFts(f.db, 'ZephyrNewToken', [f.spaceB]).length).toBeGreaterThan(0)
    expect(searchFts(f.db, 'ZephyrNewToken', [f.spaceA]).length).toBe(0)
    const docRowAfterMove = f.db
      .prepare(`SELECT space_id, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any
    expect(Number(docRowAfterMove.space_id)).toBe(f.spaceB)
    expect(Number(docRowAfterMove.updated_at)).toBe(moveNow)

    const moveAudit = latestAudit(f, 'update_kb_doc', docId)
    expect(moveAudit.snapshot.before.space_id).toBe(f.spaceA)
    expect(moveAudit.snapshot.after.space_id).toBe(f.spaceB)
    expect(moveAudit.snapshot.rechunked).toBe(false)
    expect(auditCount(f, 'update_kb_doc', docId)).toBe(3)

    // 文档详情仍为可编辑
    const detail = await api(f.base, 'GET', `/api/kb/docs/${docId}`, { cookie: f.adminCookie })
    expect(detail.status).toBe(200)
    expect(detail.json?.data?.read_only).toBe(false)
    expect(detail.json?.data?.editable).toBe(true)
  })
})

describe('edit-and-audit · NAS 挂载文档只读', () => {
  it('来自挂载目录的文档标记只读，管理员与其他角色 PUT/DELETE 均 403，磁盘原件不被改写', async () => {
    const f = await setupWorld()
    const mountDir = makeTempDir('tv-nas-readonly')
    const filePath = join(mountDir, 'nas-doc.md')
    const fileContent = '# 挂载说明\n\nZetaNasToken 这是来自 NAS 的原件内容，必须只读。'
    writeFileSync(filePath, fileContent, 'utf8')
    const statBefore = statSync(filePath)

    const spaceRes = await api(f.base, 'POST', '/api/spaces', {
      cookie: f.adminCookie,
      body: {
        code: 'nas_readonly',
        name: 'NAS只读空间',
        host_mount_path: mountDir,
        lan_path_prefix: 'fileserver/share',
        ingest_mode: 'kb_only',
      },
    })
    expect(spaceRes.status).toBe(200)
    const spaceId = Number(spaceRes.json?.data?.id)

    const scan = await scanSpace(f.db, spaceId, { nowMs: f.now })
    expect(scan.errors).toBe(0)
    const docRow = f.db
      .prepare(`SELECT * FROM kb_documents WHERE space_id = ? AND indexed_file_id IS NOT NULL`)
      .get(spaceId) as any
    expect(docRow).toBeTruthy()
    const docId = Number(docRow.id)
    const indexedFileId = Number(docRow.indexed_file_id)
    expect(indexedFileId).toBeGreaterThan(0)
    expect(String(docRow.content_md)).toContain('ZetaNasToken')

    // 列表项标记只读与原件关联
    const listRes = await api(f.base, 'GET', '/api/kb/docs', { cookie: f.adminCookie })
    expect(listRes.status).toBe(200)
    const item = (listRes.json?.data as any[]).find((d) => Number(d.id) === docId)
    expect(item).toBeTruthy()
    expect(item.read_only).toBe(true)
    expect(item.editable).toBe(false)
    expect(Number(item.indexed_file_id)).toBe(indexedFileId)

    // 详情可读并带只读标记
    const detail = await api(f.base, 'GET', `/api/kb/docs/${docId}`, { cookie: f.adminCookie })
    expect(detail.status).toBe(200)
    expect(detail.json?.data?.read_only).toBe(true)
    expect(detail.json?.data?.editable).toBe(false)
    expect(Number(detail.json?.data?.indexed_file_id)).toBe(indexedFileId)
    expect(String(detail.json?.data?.content_md ?? '')).toContain('ZetaNasToken')
    const docBefore = f.db
      .prepare(`SELECT title, content_md, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any
    const chunksBefore = f.db
      .prepare(`SELECT id, content, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
      .all(docId) as any[]

    // 管理员与其他角色（有空间与知识库管理权限）均 403
    const otherRes = await api(f.base, 'POST', '/api/users', {
      cookie: f.adminCookie,
      body: {
        username: 'kb_editor_ro',
        password: 'member123',
        display_name: '资料编辑成员',
        is_admin: 0,
        can_edit_ledger: 1,
        can_manage_kb: 1,
        space_ids: [spaceId],
      },
    })
    expect(otherRes.status).toBe(200)
    const otherCookie = await login(f.base, 'kb_editor_ro', 'member123')

    for (const [label, cookie] of [
      ['管理员', f.adminCookie],
      ['普通成员', otherCookie],
    ] as const) {
      const putRes = await api(f.base, 'PUT', `/api/kb/docs/${docId}`, {
        cookie,
        body: { title: '篡改标题', content_md: '篡改正文内容' },
      })
      expect(putRes.status, `${label} PUT 应 403`).toBe(403)
      expect(putRes.json?.ok, label).toBe(false)
      const delRes = await api(f.base, 'DELETE', `/api/kb/docs/${docId}`, { cookie })
      expect(delRes.status, `${label} DELETE 应 403`).toBe(403)
      expect(delRes.json?.ok, label).toBe(false)
    }

    // 数据库内容完全未变
    const docAfter = f.db
      .prepare(`SELECT title, content_md, updated_at FROM kb_documents WHERE id = ?`)
      .get(docId) as any
    expect(docAfter).toEqual(docBefore)
    const chunksAfter = f.db
      .prepare(`SELECT id, content, updated_at FROM kb_chunks WHERE doc_id = ? ORDER BY id ASC`)
      .all(docId) as any[]
    expect(chunksAfter).toEqual(chunksBefore)
    expect(auditCount(f, 'update_kb_doc', docId)).toBe(0)
    expect(auditCount(f, 'delete_kb_doc', docId)).toBe(0)

    // 磁盘原件未被写入/修改
    const diskAfter = readFileSync(filePath, 'utf8')
    expect(diskAfter).toBe(fileContent)
    const statAfter = statSync(filePath)
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)
    expect(statAfter.size).toBe(statBefore.size)
    expect(readdirSync(mountDir).sort()).toEqual(['nas-doc.md'])
  })
})

describe('edit-and-audit · 客户别名 PUT 与审计', () => {
  it('PUT /api/aliases 更新映射并生效，冲突/非法类型 400，审计含 before/after 且旧别名不再匹配', async () => {
    const f = await setupWorld()
    const firstRes = await api(f.base, 'POST', '/api/aliases', {
      cookie: f.adminCookie,
      body: {
        canonical_name: '杭州新星科技有限公司',
        alias_name: '新星科技',
        entity_type: 'customer',
      },
    })
    expect(firstRes.status).toBe(200)
    const aliasId = Number(firstRes.json?.data?.id)
    expect(aliasId).toBeGreaterThan(0)
    expect(firstRes.json?.data?.alias_name).toBe('新星科技')
    expect(resolveCanonicalName(f.db, '新星科技')).toBe('杭州新星科技有限公司')

    const secondRes = await api(f.base, 'POST', '/api/aliases', {
      cookie: f.adminCookie,
      body: {
        canonical_name: '宁波远航贸易有限公司',
        alias_name: '远航贸易',
        entity_type: 'customer',
      },
    })
    expect(secondRes.status).toBe(200)
    const secondId = Number(secondRes.json?.data?.id)
    expect(secondId).toBeGreaterThan(0)

    const updated = await api(f.base, 'PUT', `/api/aliases/${aliasId}`, {
      cookie: f.adminCookie,
      body: {
        canonical_name: '浙江新星控股有限公司',
        alias_name: '浙江新星',
        entity_type: 'internal_entity',
      },
    })
    expect(updated.status).toBe(200)
    const ud = updated.json?.data ?? {}
    expect(ud.canonical_name).toBe('浙江新星控股有限公司')
    expect(ud.alias_name).toBe('浙江新星')
    expect(ud.entity_type).toBe('internal_entity')

    const listRes = await api(f.base, 'GET', '/api/aliases', { cookie: f.adminCookie })
    expect(listRes.status).toBe(200)
    const rows = listRes.json?.data as any[]
    const row = rows.find((r) => Number(r.id) === aliasId)
    expect(row?.canonical_name).toBe('浙江新星控股有限公司')
    expect(row?.alias_name).toBe('浙江新星')
    expect(row?.entity_type).toBe('internal_entity')

    expect(resolveCanonicalName(f.db, '浙江新星')).toBe('浙江新星控股有限公司')
    expect(resolveCanonicalName(f.db, '浙江新星控股有限公司')).toBe('浙江新星控股有限公司')
    expect(resolveCanonicalName(f.db, '新星科技')).toBe('新星科技')
    expect(resolveCanonicalName(f.db, '远航贸易')).toBe('宁波远航贸易有限公司')

    const audit = latestAudit(f, 'update_alias', aliasId)
    expect(audit).toBeTruthy()
    expect(audit.username).toBe('admin')
    expect(audit.target_type).toBe('entity_alias')
    expect(audit.snapshot.before.alias_name).toBe('新星科技')
    expect(audit.snapshot.before.canonical_name).toBe('杭州新星科技有限公司')
    expect(audit.snapshot.before.entity_type).toBe('customer')
    expect(audit.snapshot.after.alias_name).toBe('浙江新星')
    expect(audit.snapshot.after.canonical_name).toBe('浙江新星控股有限公司')
    expect(audit.snapshot.after.entity_type).toBe('internal_entity')
    expect(auditCount(f, 'update_alias', aliasId)).toBe(1)

    // 重名冲突 400
    const conflict = await api(f.base, 'PUT', `/api/aliases/${aliasId}`, {
      cookie: f.adminCookie,
      body: { alias_name: '远航贸易' },
    })
    expect(conflict.status).toBe(400)
    const conflict2 = await api(f.base, 'PUT', `/api/aliases/${secondId}`, {
      cookie: f.adminCookie,
      body: { alias_name: '浙江新星' },
    })
    expect(conflict2.status).toBe(400)

    // 非法 entity_type 400
    const badType = await api(f.base, 'PUT', `/api/aliases/${aliasId}`, {
      cookie: f.adminCookie,
      body: { entity_type: 'supplier' },
    })
    expect(badType.status).toBe(400)

    const rowAfterFailures = f.db
      .prepare(`SELECT * FROM entity_aliases WHERE id = ?`)
      .get(aliasId) as any
    expect(rowAfterFailures.alias_name).toBe('浙江新星')
    expect(rowAfterFailures.canonical_name).toBe('浙江新星控股有限公司')
    expect(rowAfterFailures.entity_type).toBe('internal_entity')
    const secondRow = f.db
      .prepare(`SELECT * FROM entity_aliases WHERE id = ?`)
      .get(secondId) as any
    expect(secondRow.alias_name).toBe('远航贸易')
    expect(auditCount(f, 'update_alias', aliasId)).toBe(1)
    expect(auditCount(f, 'update_alias', secondId)).toBe(0)

    // 无台账编辑权限成员 403
    const denied = await api(f.base, 'PUT', `/api/aliases/${secondId}`, {
      cookie: f.memberNoEdit.cookie,
      body: { alias_name: '越权别名' },
    })
    expect(denied.status).toBe(403)
    const secondRow2 = f.db
      .prepare(`SELECT alias_name FROM entity_aliases WHERE id = ?`)
      .get(secondId) as any
    expect(secondRow2.alias_name).toBe('远航贸易')
  })
})

describe('edit-and-audit · 报价/到期/合同节点 PUT 与审计', () => {
  it('报价、到期、合同节点可 PUT 更新并各自写审计 before/after；无编辑权限与预览视角 403', async () => {
    const f = await setupWorld()

    // ---------- 报价 ----------
    tick(f)
    const quoteRes = await api(f.base, 'POST', '/api/quotes', {
      cookie: f.adminCookie,
      body: {
        customer_name: '客户甲',
        project_or_product: '设备采购',
        amount: 10000,
        quoted_date: '2026-01-10',
        owner_name: '张三',
        tax_note: '含税 13%',
      },
    })
    expect(quoteRes.status).toBe(200)
    const quoteId = Number(quoteRes.json?.data?.id)
    const quotePut = await api(f.base, 'PUT', `/api/quotes/${quoteId}`, {
      cookie: f.adminCookie,
      body: { amount: 12500, quoted_date: '2026-02-15', note: '调整金额', owner_name: '李四' },
    })
    expect(quotePut.status).toBe(200)
    const qd = quotePut.json?.data ?? {}
    expect(Number(qd.amount)).toBe(12500)
    expect(qd.quoted_date).toBe('2026-02-15')
    expect(qd.note).toBe('调整金额')
    expect(qd.owner_name).toBe('李四')
    const quoteAudit = latestAudit(f, 'update_quote', quoteId)
    expect(quoteAudit).toBeTruthy()
    expect(quoteAudit.target_type).toBe('quote')
    expect(Number(quoteAudit.snapshot.before.amount)).toBe(10000)
    expect(quoteAudit.snapshot.before.quoted_date).toBe('2026-01-10')
    expect(Number(quoteAudit.snapshot.after.amount)).toBe(12500)
    expect(quoteAudit.snapshot.after.quoted_date).toBe('2026-02-15')

    // 无 can_edit_ledger 的成员（即使是自己创建的报价）PUT 403
    const memberQuoteRes = await api(f.base, 'POST', '/api/quotes', {
      cookie: f.memberNoEdit.cookie,
      body: {
        customer_name: '客户乙',
        project_or_product: '咨询',
        amount: 5000,
        quoted_date: '2026-03-01',
      },
    })
    expect(memberQuoteRes.status).toBe(200)
    const memberQuoteId = Number(memberQuoteRes.json?.data?.id)
    const memberQuotePut = await api(f.base, 'PUT', `/api/quotes/${memberQuoteId}`, {
      cookie: f.memberNoEdit.cookie,
      body: { amount: 6000 },
    })
    expect(memberQuotePut.status).toBe(403)
    const mq = f.db.prepare(`SELECT amount FROM quotes WHERE id = ?`).get(memberQuoteId) as any
    expect(Number(mq.amount)).toBe(5000)

    // ---------- 到期台账 ----------
    tick(f)
    const expRes = await api(f.base, 'POST', '/api/expirations', {
      cookie: f.adminCookie,
      body: {
        target_name: '电工证-张三',
        category: '人员证书',
        expire_date: '2026-06-30',
        remind_days: 30,
        owner_name: '张三',
      },
    })
    expect(expRes.status).toBe(200)
    const expId = Number(expRes.json?.data?.id)
    const expPut = await api(f.base, 'PUT', `/api/expirations/${expId}`, {
      cookie: f.adminCookie,
      body: {
        expire_date: '2027-06-30',
        status: 'renewed',
        remind_days: 45,
        owner_name: '李四',
        note: '已续期',
      },
    })
    expect(expPut.status).toBe(200)
    const ed = expPut.json?.data ?? {}
    expect(ed.expire_date).toBe('2027-06-30')
    expect(ed.status).toBe('renewed')
    expect(Number(ed.remind_days)).toBe(45)
    expect(ed.owner_name).toBe('李四')
    const expAudit = latestAudit(f, 'update_expiration', expId)
    expect(expAudit).toBeTruthy()
    expect(expAudit.target_type).toBe('expiration')
    expect(expAudit.snapshot.before.expire_date).toBe('2026-06-30')
    expect(expAudit.snapshot.before.status).toBe('active')
    expect(Number(expAudit.snapshot.before.remind_days)).toBe(30)
    expect(expAudit.snapshot.after.expire_date).toBe('2027-06-30')
    expect(expAudit.snapshot.after.status).toBe('renewed')

    const memberExpPut = await api(f.base, 'PUT', `/api/expirations/${expId}`, {
      cookie: f.memberNoEdit.cookie,
      body: { expire_date: '2030-01-01', status: 'archived' },
    })
    expect(memberExpPut.status).toBe(403)
    const expRow = f.db.prepare(`SELECT expire_date, status FROM expirations WHERE id = ?`).get(expId) as any
    expect(expRow.expire_date).toBe('2027-06-30')
    expect(expRow.status).toBe('renewed')

    // ---------- 合同与收款节点 ----------
    tick(f)
    const contractRes = await api(f.base, 'POST', '/api/contracts', {
      cookie: f.adminCookie,
      body: {
        contract_no: 'HT-EDIT-1',
        customer_name: '客户甲',
        project_name: '设备采购',
        signing_entity: '总公司',
        total_amount: 100000,
        sign_date: '2026-01-10',
      },
    })
    expect(contractRes.status).toBe(200)
    const contractId = Number(contractRes.json?.data?.id)
    const msRes = await api(f.base, 'POST', `/api/contracts/${contractId}/milestones`, {
      cookie: f.adminCookie,
      body: {
        stage_name: '预付款30%',
        planned_amount: 30000,
        due_date: '2026-02-01',
        trigger_condition: '合同签订',
        status: 'pending',
      },
    })
    expect(msRes.status).toBe(200)
    const msId = Number(msRes.json?.data?.id)
    const msPut = await api(f.base, 'PUT', `/api/contracts/milestones/${msId}`, {
      cookie: f.adminCookie,
      body: {
        stage_name: '预付款（调整）',
        planned_amount: 35000,
        due_date: '2026-02-10',
        status: 'paid',
        note: '已收款',
      },
    })
    expect(msPut.status).toBe(200)
    const md = msPut.json?.data ?? {}
    expect(md.stage_name).toBe('预付款（调整）')
    expect(Number(md.planned_amount)).toBe(35000)
    expect(md.due_date).toBe('2026-02-10')
    expect(md.status).toBe('paid')
    expect(md.note).toBe('已收款')
    const msAudit = latestAudit(f, 'update_milestone', msId)
    expect(msAudit).toBeTruthy()
    expect(msAudit.target_type).toBe('contract_milestone')
    expect(msAudit.snapshot.before.stage_name).toBe('预付款30%')
    expect(Number(msAudit.snapshot.before.planned_amount)).toBe(30000)
    expect(msAudit.snapshot.before.due_date).toBe('2026-02-01')
    expect(msAudit.snapshot.before.status).toBe('pending')
    expect(msAudit.snapshot.after.stage_name).toBe('预付款（调整）')
    expect(Number(msAudit.snapshot.after.planned_amount)).toBe(35000)
    expect(msAudit.snapshot.after.due_date).toBe('2026-02-10')
    expect(msAudit.snapshot.after.status).toBe('paid')

    const memberMsPut = await api(f.base, 'PUT', `/api/contracts/milestones/${msId}`, {
      cookie: f.memberNoEdit.cookie,
      body: { status: 'waived' },
    })
    expect(memberMsPut.status).toBe(403)
    const msRow = f.db
      .prepare(`SELECT status, planned_amount FROM contract_milestones WHERE id = ?`)
      .get(msId) as any
    expect(msRow.status).toBe('paid')
    expect(Number(msRow.planned_amount)).toBe(35000)

    // 预览视角下写操作同样 403
    const viewAs = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: f.memberNoEdit.id },
    })
    expect(viewAs.status).toBe(200)
    const previewExpPut = await api(f.base, 'PUT', `/api/expirations/${expId}`, {
      cookie: f.adminCookie,
      body: { status: 'archived' },
    })
    expect(previewExpPut.status).toBe(403)
    const previewMsPut = await api(f.base, 'PUT', `/api/contracts/milestones/${msId}`, {
      cookie: f.adminCookie,
      body: { status: 'waived' },
    })
    expect(previewMsPut.status).toBe(403)
    const restore = await api(f.base, 'POST', '/api/auth/view-as', {
      cookie: f.adminCookie,
      body: { targetUserId: null },
    })
    expect(restore.status).toBe(200)
    const expRowFinal = f.db
      .prepare(`SELECT status FROM expirations WHERE id = ?`)
      .get(expId) as any
    expect(expRowFinal.status).toBe('renewed')
    const msRowFinal = f.db
      .prepare(`SELECT status FROM contract_milestones WHERE id = ?`)
      .get(msId) as any
    expect(msRowFinal.status).toBe('paid')
  })
})
