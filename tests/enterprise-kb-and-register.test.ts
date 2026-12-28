import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { hashPassword } from '../src/auth/password.js'
import { resolveFileTagCodes } from '../src/ingest-fs/index-policy.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { float32ToBase64 } from '../src/kb/vector.js'
import { ensureInitialAdmin, getManualPublicSpace, openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'
import { resetRegisterRateLimit } from '../src/server/routes/auth.js'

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
  dataDir: string
  nasDir: string
  server: ServerType.Server
  base: string
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-ent-data')
  const nasDir = makeTempDir('tv-ent-nas')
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
  const w: World = { db, dataDir, nasDir, server, base: `http://127.0.0.1:${addr.port}` }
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

beforeEach(() => {
  resetRegisterRateLimit()
})

interface ApiResp {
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
): Promise<ApiResp> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: string | undefined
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

function cookieFrom(res: ApiResp): string {
  const anyH = res.headers as any
  const list: string[] =
    typeof anyH.getSetCookie === 'function' ? anyH.getSetCookie() : [res.headers.get('set-cookie') ?? '']
  const raw = list.find((c) => c.includes('tv_session=')) ?? ''
  return raw ? raw.split(';')[0] : ''
}

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await api(base, 'POST', '/api/auth/login', { body: { username, password } })
  expect(res.status, res.text).toBe(200)
  const ck = cookieFrom(res)
  expect(ck).not.toBe('')
  return ck
}

function firstEnabledDept(db: Db): { id: number; name: string } {
  const row = db
    .prepare(`SELECT id, name FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC LIMIT 1`)
    .get() as { id: number; name: string } | undefined
  expect(row?.id).toBeGreaterThan(0)
  return { id: Number(row!.id), name: String(row!.name) }
}

function secondEnabledDept(db: Db): { id: number; name: string } {
  const rows = db
    .prepare(`SELECT id, name FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC LIMIT 2`)
    .all() as Array<{ id: number; name: string }>
  if (rows.length >= 2) return { id: Number(rows[1].id), name: String(rows[1].name) }
  const info = db
    .prepare(
      `INSERT INTO departments (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
       VALUES ('extra_dept', '测试二部', '', '', '[]', '[]', '', 99, 1, ?)`,
    )
    .run(Date.now())
  return { id: Number(info.lastInsertRowid), name: '测试二部' }
}

describe('企业级自助注册、设置保全与 NAS 知识库治理', () => {
  it('自助注册全流程：公开配置、直接注册最小权限防越权、邀请码、审核通过与关闭注册', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const deptA = firstEnabledDept(w.db)
    const deptB = secondEnabledDept(w.db)
    const publicSpace = getManualPublicSpace(w.db)

    // 1. 公开配置
    const cfgRes = await api(w.base, 'GET', '/api/auth/register-config')
    expect(cfgRes.status).toBe(200)
    expect(cfgRes.json.data.enabled).toBe(true)
    expect(cfgRes.json.data.requireApproval).toBe(false)
    expect(cfgRes.json.data.requireInviteCode).toBe(false)
    expect(Array.isArray(cfgRes.json.data.departments)).toBe(true)
    expect(cfgRes.json.data.departments.length).toBeGreaterThan(0)

    // 2. 直接注册（自选 deptB 但未设默认部门 => 防越权，不自动授 deptB 权限）
    const reg1 = await api(w.base, 'POST', '/api/auth/register', {
      body: {
        username: 'alice_reg',
        display_name: 'Alice',
        password: 'password123',
        department_id: deptB.id,
      },
    })
    expect(reg1.status, reg1.text).toBe(200)
    expect(reg1.json.data.registered).toBe(true)
    expect(reg1.json.data.pendingApproval).toBe(false)
    const aliceCookie = cookieFrom(reg1)
    expect(aliceCookie).not.toBe('')

    const aliceId = Number(reg1.json.data.user.id)
    expect(reg1.json.data.user.is_admin).toBe(0)
    expect(reg1.json.data.user.can_view_finance).toBe(0)
    expect(reg1.json.data.user.can_view_all_quotes).toBe(0)
    expect(reg1.json.data.user.can_edit_ledger).toBe(0)
    expect(reg1.json.data.user.can_manage_kb).toBe(0)
    expect(reg1.json.data.user.primary_department_id).toBe(deptB.id)

    const aliceSpaces = w.db
      .prepare(`SELECT space_id FROM user_spaces WHERE user_id = ?`)
      .all(aliceId) as Array<{ space_id: number }>
    expect(aliceSpaces.map((r) => Number(r.space_id))).toEqual([Number(publicSpace.id)])
    const aliceDepts = w.db
      .prepare(`SELECT department_id FROM user_departments WHERE user_id = ?`)
      .all(aliceId)
    expect(aliceDepts.length).toBe(0)

    // 3. 配置邀请码 + 默认部门 + 开启审核
    const updPolicy = await api(w.base, 'PUT', '/api/settings/register', {
      cookie: adminCookie,
      body: {
        allow_self_register: 1,
        register_require_approval: 1,
        register_invite_code: 'CORP-2026',
        register_default_dept_id: deptA.id,
      },
    })
    expect(updPolicy.status, updPolicy.text).toBe(200)
    expect(updPolicy.json.data.register_invite_code).toBe('CORP-2026')
    expect(updPolicy.json.data.register_default_dept_id).toBe(deptA.id)

    const getPolicy = await api(w.base, 'GET', '/api/settings/register', { cookie: adminCookie })
    expect(getPolicy.status).toBe(200)
    expect(getPolicy.json.data.register_require_approval).toBe(1)

    // 邀请码错误 => 400
    const badCode = await api(w.base, 'POST', '/api/auth/register', {
      body: { username: 'bob_reg', password: 'password123', invite_code: 'WRONG' },
    })
    expect(badCode.status).toBe(400)
    expect(badCode.text).toContain('邀请码')

    // 邀请码正确 + 待审核 => 不建会话
    const reg2 = await api(w.base, 'POST', '/api/auth/register', {
      body: {
        username: 'bob_reg',
        password: 'password123',
        invite_code: 'CORP-2026',
        department_id: deptB.id,
      },
    })
    expect(reg2.status, reg2.text).toBe(200)
    expect(reg2.json.data.pendingApproval).toBe(true)
    expect(cookieFrom(reg2)).toBe('')

    // 审核前登录 => 403 待审核提示
    const loginPending = await api(w.base, 'POST', '/api/auth/login', {
      body: { username: 'bob_reg', password: 'password123' },
    })
    expect(loginPending.status).toBe(403)
    expect(loginPending.text).toContain('等待管理员审核')

    // 管理员列表可见 pending_approval=1 并一键通过
    const usersRes = await api(w.base, 'GET', '/api/users', { cookie: adminCookie })
    expect(usersRes.status).toBe(200)
    const bob = usersRes.json.data.find((u: any) => u.username === 'bob_reg')
    expect(bob).toBeTruthy()
    expect(bob.pending_approval).toBe(1)

    const approveRes = await api(w.base, 'POST', `/api/users/${bob.id}/approve`, {
      cookie: adminCookie,
    })
    expect(approveRes.status, approveRes.text).toBe(200)
    expect(approveRes.json.data.active).toBe(1)
    expect(approveRes.json.data.pending_approval).toBe(0)
    expect(approveRes.json.data.department_roles[String(deptB.id)]).toBe('read')

    // 审核后可正常登录
    const bobCookie = await login(w.base, 'bob_reg', 'password123')
    expect(bobCookie).not.toBe('')

    // 关闭自助注册 => 403
    const closeRes = await api(w.base, 'PUT', '/api/settings/register', {
      cookie: adminCookie,
      body: { allow_self_register: 0 },
    })
    expect(closeRes.status).toBe(200)
    const cfgClosed = await api(w.base, 'GET', '/api/auth/register-config')
    expect(cfgClosed.json.data.enabled).toBe(false)
    expect(cfgClosed.json.data.departments).toEqual([])
    const deniedReg = await api(w.base, 'POST', '/api/auth/register', {
      body: { username: 'charlie_reg', password: 'password123' },
    })
    expect(deniedReg.status).toBe(403)
  })

  it('PUT /api/settings 更新提醒配置不会清空 model_config_v2_json', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const saveV2 = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: {
        modelConfig: {
          version: 2,
          chat: [
            {
              id: 'p1',
              name: 'Local',
              endpointUrl: 'http://127.0.0.1:9999/v1/chat/completions',
              apiKey: 'sk-test-v2-key',
              model: 'demo-chat',
              enabled: true,
            },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
        },
      },
    })
    expect(saveV2.status, saveV2.text).toBe(200)
    const beforeV2 = (
      w.db.prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`).get() as {
        model_config_v2_json: string
      }
    ).model_config_v2_json
    expect(beforeV2).toContain('demo-chat')

    const res = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { remind_hour: 10, ar_aging_alert_days: 45 },
    })
    expect(res.status, res.text).toBe(200)
    const row = w.db
      .prepare(`SELECT model_config_v2_json, remind_hour, ar_aging_alert_days FROM app_settings WHERE id = 1`)
      .get() as { model_config_v2_json: string; remind_hour: number; ar_aging_alert_days: number }
    expect(row.remind_hour).toBe(10)
    expect(row.ar_aging_alert_days).toBe(45)
    expect(row.model_config_v2_json).toBe(beforeV2)

    // 显式修改 V1 chat_model 时才清空并由 V1 字段重建 model_config_v2_json
    const resV1 = await api(w.base, 'PUT', '/api/settings', {
      cookie: adminCookie,
      body: { chat_model: 'gpt-4o-mini' },
    })
    expect(resV1.status, resV1.text).toBe(200)
    const rowAfter = w.db
      .prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`)
      .get() as { model_config_v2_json: string }
    expect(rowAfter.model_config_v2_json).not.toBe(beforeV2)
    expect(rowAfter.model_config_v2_json).toContain('gpt-4o-mini')
    expect(rowAfter.model_config_v2_json).not.toContain('demo-chat')
  })

  it('NAS 空间与文件策略闭环：批量挂载、远端凭据、目录规则即时收敛、批量改级与标签联动', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const dept = firstEnabledDept(w.db)

    // 准备真实只读目录文件
    const dirA = join(w.nasDir, 'finance')
    mkdirSync(dirA, { recursive: true })
    writeFileSync(join(dirA, 'a.txt'), '财务报销制度内容测试')
    writeFileSync(join(dirA, 'b.txt'), '普通文档说明')

    // 批量挂载支持 index_mode 与默认基线推断
    const batchRes = await api(w.base, 'POST', '/api/spaces/batch', {
      cookie: adminCookie,
      body: {
        folders: [
          {
            name: '设计归档库',
            hostMountPath: w.nasDir,
            sourceType: 'local',
            ingestMode: 'kb_only',
          },
          {
            name: '合同中心',
            hostMountPath: w.nasDir,
            sourceType: 'smb',
            remoteHost: 'nas.local',
            remoteShare: 'share',
            remoteUser: 'reader',
            remotePass: 'secret123',
            ingestMode: 'both',
            indexMode: 'full_rag',
            autoPromoteByTag: 1,
            allowImageOcr: 0,
            departmentIds: [dept.id],
          },
        ],
      },
    })
    expect(batchRes.status, batchRes.text).toBe(200)
    const spacesCreated = batchRes.json.data.created
    expect(spacesCreated.length).toBe(2)
    expect(spacesCreated[0].index_mode).toBe('meta_only')
    expect(spacesCreated[1].index_mode).toBe('full_rag')

    const spaceId = Number(spacesCreated[1].id)

    // 更新远端字段，传入 *** 掩码不覆盖密钥；clear_remote_pass 清空密钥
    const encBefore = (
      w.db.prepare(`SELECT remote_pass_enc FROM mount_spaces WHERE id = ?`).get(spaceId) as {
        remote_pass_enc: string
      }
    ).remote_pass_enc
    expect(encBefore.length).toBeGreaterThan(0)

    const updMask = await api(w.base, 'PUT', `/api/spaces/${spaceId}`, {
      cookie: adminCookie,
      body: { remote_subpath: '/contracts', remote_pass: '***' },
    })
    expect(updMask.status, updMask.text).toBe(200)
    const encAfterMask = (
      w.db.prepare(`SELECT remote_pass_enc, remote_subpath FROM mount_spaces WHERE id = ?`).get(spaceId) as {
        remote_pass_enc: string
        remote_subpath: string
      }
    )
    expect(encAfterMask.remote_subpath).toBe('/contracts')
    expect(encAfterMask.remote_pass_enc).toBe(encBefore)

    const updClear = await api(w.base, 'PUT', `/api/spaces/${spaceId}`, {
      cookie: adminCookie,
      body: { clear_remote_pass: true },
    })
    expect(updClear.status).toBe(200)
    const encCleared = (
      w.db.prepare(`SELECT remote_pass_enc FROM mount_spaces WHERE id = ?`).get(spaceId) as {
        remote_pass_enc: string
      }
    ).remote_pass_enc
    expect(encCleared).toBe('')

    // 插入模拟 indexed_files 与 kb_documents
    const now = Date.now()
    const f1 = Number(
      w.db
        .prepare(
          `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, effective_index_level, parse_status, error_msg, updated_at)
           VALUES (?, 'finance/a.txt', '', 'txt', ?, 120, 'h1', 0, 'indexed', 'full_rag', 'indexed_l3', '', ?)`,
        )
        .run(spaceId, now, now).lastInsertRowid,
    )
    const f2 = Number(
      w.db
        .prepare(
          `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, effective_index_level, parse_status, error_msg, updated_at)
           VALUES (?, 'finance/b.txt', '', 'txt', ?, 80, 'h2', 0, 'indexed', 'text_only', 'indexed_l2', '', ?)`,
        )
        .run(spaceId, now, now).lastInsertRowid,
    )
    const doc1 = insertDocumentWithChunks(
      w.db,
      {
        space_id: spaceId,
        indexed_file_id: f1,
        department_id: dept.id,
        doc_source: 'nas',
        title: 'a.txt',
        category: '财务',
        source_path: 'finance/a.txt',
        content_md: '财务报销制度内容测试',
        content_hash: 'h1',
        chunks: [
          {
            chunk_index: 0,
            heading_path: '',
            page_hint: '',
            content: '财务报销制度内容测试',
            context_text: '财务报销制度内容测试',
            embedding: float32ToBase64(new Float32Array([1, 0, 0, 0])),
            embed_dim: 4,
          },
        ],
      },
      now,
    )

    // GET /api/progress 透出完整属性且不含 remote_pass_enc
    const progRes = await api(w.base, 'GET', '/api/progress', { cookie: adminCookie })
    expect(progRes.status).toBe(200)
    const progSpace = progRes.json.data.spaces.find((s: any) => Number(s.id) === spaceId)
    expect(progSpace.index_mode).toBe('full_rag')
    expect(progSpace.source_type).toBe('smb')
    expect(progSpace.remote_pass_enc).toBeUndefined()

    // folders/set-level 降为 meta_only => 即时软停用并更新 status='skipped', parse_status='meta_only'，支持 allowLedger
    const setFolderRes = await api(w.base, 'POST', `/api/spaces/${spaceId}/folders/set-level`, {
      cookie: adminCookie,
      body: { path: 'finance', level: 'meta_only', allowLedger: true },
    })
    expect(setFolderRes.status, setFolderRes.text).toBe(200)
    expect(setFolderRes.json.data.paused).toBeGreaterThanOrEqual(1)
    const f1AfterPause = w.db
      .prepare(`SELECT status, effective_index_level, parse_status, out_of_scope_since FROM indexed_files WHERE id = ?`)
      .get(f1) as any
    expect(f1AfterPause.status).toBe('skipped')
    expect(f1AfterPause.effective_index_level).toBe('meta_only')
    expect(f1AfterPause.parse_status).toBe('meta_only')
    expect(Number(f1AfterPause.out_of_scope_since)).toBeGreaterThan(0)

    // GET /api/spaces/:id/tree 透出 allow_ledger
    const treeRes = await api(w.base, 'GET', `/api/spaces/${spaceId}/tree`, { cookie: adminCookie })
    expect(treeRes.status).toBe(200)
    const finDir = treeRes.json.data.dirs.find((d: any) => d.name === 'finance')
    expect(finDir.allow_ledger).toBe(true)
    expect(finDir.direct_rule.allow_ledger).toBe(true)

    // folders/set-level 清除规则恢复空间默认 full_rag => f1 宽限期秒恢复，f2 升级为 pending 并入队 space_scan
    const restoreFolderRes = await api(w.base, 'POST', `/api/spaces/${spaceId}/folders/set-level`, {
      cookie: adminCookie,
      body: { path: 'finance', level: null },
    })
    expect(restoreFolderRes.status).toBe(200)
    expect(restoreFolderRes.json.data.restored).toBeGreaterThanOrEqual(1)
    const f1Restored = w.db
      .prepare(`SELECT status, effective_index_level, parse_status FROM indexed_files WHERE id = ?`)
      .get(f1) as any
    expect(f1Restored.status).toBe('indexed')
    expect(f1Restored.effective_index_level).toBe('full_rag')
    expect(f1Restored.parse_status).toBe('indexed_l3')

    // 单文件 override-level 设为 meta_only => status='skipped'，清除错误提示
    w.db.prepare(`UPDATE indexed_files SET status = 'ocr_capped', error_msg = '旧超页错误' WHERE id = ?`).run(f1)
    const ovMeta = await api(w.base, 'POST', `/api/spaces/${spaceId}/files/${f1}/override-level`, {
      cookie: adminCookie,
      body: { level: 'meta_only' },
    })
    expect(ovMeta.status, ovMeta.text).toBe(200)
    expect(ovMeta.json.data.applied).toBe(true)
    expect(ovMeta.json.data.status).toBe('skipped')
    expect(ovMeta.json.data.effective_index_level).toBe('meta_only')

    // 单文件 override-level 恢复默认 null => 宽限期秒恢复
    const ovReset = await api(w.base, 'POST', `/api/spaces/${spaceId}/files/${f1}/override-level`, {
      cookie: adminCookie,
      body: { level: null },
    })
    expect(ovReset.status, ovReset.text).toBe(200)
    expect(ovReset.json.data.applied).toBe(true)
    expect(ovReset.json.data.restored).toBe(true)

    // GET /api/spaces/:id/files 支持 q / level 筛选并返回 doc_id & chunk_count
    const filesRes = await api(w.base, 'GET', `/api/spaces/${spaceId}/files?q=a.txt&level=full_rag`, {
      cookie: adminCookie,
    })
    expect(filesRes.status, filesRes.text).toBe(200)
    expect(filesRes.json.data.total).toBe(1)
    expect(filesRes.json.data.files[0].doc_id).toBe(doc1)
    expect(filesRes.json.data.files[0].chunk_count).toBe(1)
    expect(filesRes.json.data.files[0].source_ref).toBe(`nas:${spaceId}:finance/a.txt`)

    // 批量文件改级：把 f1, f2 一起设为 meta_only
    const batchLvl = await api(w.base, 'POST', `/api/spaces/${spaceId}/files/batch-level`, {
      cookie: adminCookie,
      body: { fileIds: [f1, f2], level: 'meta_only' },
    })
    expect(batchLvl.status, batchLvl.text).toBe(200)
    expect(batchLvl.json.data.affected).toBe(2)
    expect(batchLvl.json.data.paused).toBe(2)

    // PUT /api/files/tags 自动回填 space_id / department_id，并联动 auto_promote_by_tag
    w.db.prepare(`UPDATE indexed_files SET index_level_override = NULL, parse_status = 'meta_only' WHERE id = ?`).run(f2)
    const tagRes = await api(w.base, 'PUT', '/api/files/tags', {
      cookie: adminCookie,
      body: {
        sourceRef: `nas:${spaceId}:finance/b.txt`,
        tagCodes: ['contracts'],
      },
    })
    expect(tagRes.status, tagRes.text).toBe(200)
    expect(tagRes.json.data.spaceId).toBe(spaceId)
    expect(tagRes.json.data.departmentId).toBe(dept.id)
    expect(tagRes.json.data.reindexQueued).toBe(true)
    expect(resolveFileTagCodes(w.db, spaceId, 'finance/b.txt', 'txt')).toEqual(['contracts'])

    // 停用空间执行 scan => 返回 HTTP 200 且带 skippedReason
    await api(w.base, 'PUT', `/api/spaces/${spaceId}`, { cookie: adminCookie, body: { enabled: 0 } })
    const scanDisabled = await api(w.base, 'POST', `/api/spaces/${spaceId}/scan`, { cookie: adminCookie })
    expect(scanDisabled.status).toBe(200)
    expect(String(scanDisabled.json.data.skippedReason ?? '')).toContain('停用')

    // 停用空间下 override-level 需重解析 => savedOnly: true, applied: false
    const ovDisabled = await api(w.base, 'POST', `/api/spaces/${spaceId}/files/${f2}/override-level`, {
      cookie: adminCookie,
      body: { level: 'text_only' },
    })
    expect(ovDisabled.status).toBe(200)
    expect(ovDisabled.json.data.savedOnly).toBe(true)
    expect(ovDisabled.json.data.applied).toBe(false)
    expect(String(ovDisabled.json.data.notice ?? '').length).toBeGreaterThan(0)
  })

  it('企业知识库总览权限隔离、文档筛选与 governance（不破坏 NAS 文档 PUT 403 红线）', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const publicSpace = getManualPublicSpace(w.db)
    const now = Date.now()

    // 创建一个私有空间 + 部门 + NAS 文档
    const dept = firstEnabledDept(w.db)
    const privSpaceId = Number(
      w.db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, department_id, index_mode)
           VALUES ('priv_s', '私有空间', '', '', 'kb_only', '', 0, 1, 0, ?, ?, 'full_rag')`,
        )
        .run(now, dept.id).lastInsertRowid,
    )
    const privFileId = Number(
      w.db
        .prepare(
          `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, effective_index_level, parse_status, error_msg, updated_at)
           VALUES (?, 'secret.pdf', '', 'pdf', ?, 500, 'ph1', 0, 'indexed', 'full_rag', 'indexed_l3', '', ?)`,
        )
        .run(privSpaceId, now, now).lastInsertRowid,
    )
    const nasDocId = insertDocumentWithChunks(
      w.db,
      {
        space_id: privSpaceId,
        indexed_file_id: privFileId,
        department_id: dept.id,
        doc_source: 'nas',
        title: '机密合同.pdf',
        category: '合同',
        source_path: 'secret.pdf',
        content_md: '私有合同正文',
        content_hash: 'ph1',
        chunks: [
          {
            chunk_index: 0,
            heading_path: '',
            page_hint: '',
            content: '私有合同正文',
            context_text: '私有合同正文',
            embedding: float32ToBase64(new Float32Array([0, 1, 0, 0])),
            embed_dim: 4,
          },
        ],
      },
      now,
    )
    const webDocId = insertDocumentWithChunks(
      w.db,
      {
        space_id: Number(publicSpace.id),
        indexed_file_id: null,
        department_id: null,
        doc_source: 'web',
        title: '公开手册',
        category: '制度',
        source_path: 'manual',
        content_md: '公开制度正文',
        content_hash: 'wh1',
        chunks: [
          {
            chunk_index: 0,
            heading_path: '',
            page_hint: '',
            content: '公开制度正文',
            context_text: '公开制度正文',
          },
        ],
      },
      now,
    )

    // 管理员总览包含全部
    const ovAdmin = await api(w.base, 'GET', '/api/kb/overview', { cookie: adminCookie })
    expect(ovAdmin.status).toBe(200)
    expect(ovAdmin.json.data.docs.nas).toBe(1)
    expect(ovAdmin.json.data.docs.web).toBe(1)
    expect(ovAdmin.json.data.chunks.total).toBe(2)
    expect(ovAdmin.json.data.chunks.embedded).toBe(1)
    expect(ovAdmin.json.data.files.l3).toBe(1)

    // 新注册普通成员仅授权公共空间 => 总览看不到私有空间文档
    const reg = await api(w.base, 'POST', '/api/auth/register', {
      body: { username: 'viewer1', password: 'password123' },
    })
    const viewerCookie = cookieFrom(reg)
    const ovViewer = await api(w.base, 'GET', '/api/kb/overview', { cookie: viewerCookie })
    expect(ovViewer.status).toBe(200)
    expect(ovViewer.json.data.docs.total).toBe(1)
    expect(ovViewer.json.data.docs.nas).toBe(0)
    expect(ovViewer.json.data.docs.web).toBe(1)

    // NAS 文档 governance 允许调整分类与启停
    const govRes = await api(w.base, 'PATCH', `/api/kb/docs/${nasDocId}/governance`, {
      cookie: adminCookie,
      body: { category: '核心合同', enabled: 0 },
    })
    expect(govRes.status, govRes.text).toBe(200)
    expect(govRes.json.data.category).toBe('核心合同')
    expect(govRes.json.data.enabled).toBe(0)

    // GET /api/kb/docs 支持 category 和 enabled 筛选
    const filterRes = await api(w.base, 'GET', '/api/kb/docs?category=核心合同&enabled=0', {
      cookie: adminCookie,
    })
    expect(filterRes.status).toBe(200)
    expect(filterRes.json.data.map((d: any) => Number(d.id))).toEqual([nasDocId])

    const filterActive = await api(w.base, 'GET', '/api/kb/docs?enabled=1', { cookie: adminCookie })
    expect(filterActive.json.data.map((d: any) => Number(d.id))).toEqual([webDocId])

    // PUT / DELETE 对 NAS 文档仍严格返回 403
    const putNas = await api(w.base, 'PUT', `/api/kb/docs/${nasDocId}`, {
      cookie: adminCookie,
      body: { title: '试图篡改', content_md: '非法修改' },
    })
    expect(putNas.status).toBe(403)
    const delNas = await api(w.base, 'DELETE', `/api/kb/docs/${nasDocId}`, { cookie: adminCookie })
    expect(delNas.status).toBe(403)
  })
})
