import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { canAccessSpace, getSpaceScope, getUserSpaceIds, type AuthUser } from '../src/auth/permissions.js'
import {
  canEditDepartmentMemory,
  canLeadDepartment,
  canWriteDepartment,
  createDepartment,
  getDepartmentRole,
  getDepartmentRoleMatrix,
  listDepartmentUsers,
  listDepartments,
  listDepartmentsForUser,
  setDepartmentRoleMatrix,
  setDepartmentUsers,
} from '../src/departments/service.js'
import { initSchema, openDatabase, type Db } from '../src/ledger/db.js'
import {
  DEFAULT_IGNORE_PATTERNS,
  isIgnored,
  loadIgnoreRules,
} from '../src/ingest-fs/ignore.js'
import {
  bumpKbVectorEpoch,
  deleteDocument,
  getKbVectorEpoch,
  getChunkRows,
  insertDocumentWithChunks,
  listDocuments,
  searchFts,
  updateDocumentMetaOnly,
  updateSingleChunk,
} from '../src/kb/db.js'
import { clearHybridVectorCache, hybridSearch } from '../src/kb/hybrid-search.js'
import { segmentText } from '../src/kb/tokenizer.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'
import {
  backupDirOf,
  backupFileNameFor,
  listBackups,
  pruneBackups,
  runBackup,
  runBackupIfDue,
} from '../src/ops/backup.js'
import { registerDepartmentsRoutes } from '../src/server/routes/departments.js'
import type { ApiContext, Router } from '../src/server/http.js'

// ==================== 临时目录与库工具（逐文件清理，不使用递归删除） ====================

const tempDirs: string[] = []
const openDbs: Db[] = []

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

function trackDb(db: Db): Db {
  openDbs.push(db)
  return db
}

afterAll(() => {
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function freshDb(prefix: string): { db: Db; dataDir: string } {
  const dataDir = makeTempDir(prefix)
  const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
  return { db, dataDir }
}

function makeUser(db: Db, username: string, isAdmin = 0): AuthUser {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, 0, 0, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username, isAdmin)
  const row = db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as any
  return { ...row }
}

function createSpace(db: Db, code: string, enabled = 1): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at)
       VALUES (?, ?, '', '', 'kb_only', 'contract,invoice,payment,quote,expiration', 1, ?, 0, ?)`,
    )
    .run(code, code, enabled, Date.now())
  return Number(info.lastInsertRowid)
}

function tableNames(db: Db): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view')`)
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function indexNames(db: Db): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function columnNames(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

// ==================== 1. 幂等 DDL 与旧库迁移 ====================

describe('V1.2 基础设施：幂等 DDL 与旧库迁移', () => {
  it('新库建齐 file_blobs / ingest_jobs / asset_versions / workspace_files 与索引、新增列', () => {
    const { db } = freshDb('tv12-schema')
    const tables = tableNames(db)
    for (const t of ['file_blobs', 'ingest_jobs', 'asset_versions', 'workspace_files']) {
      expect(tables.has(t)).toBe(true)
    }
    const idx = indexNames(db)
    expect(idx.has('idx_ingest_jobs_queue')).toBe(true)
    expect(idx.has('idx_asset_versions_group')).toBe(true)
    expect(idx.has('idx_workspace_files_dept')).toBe(true)

    const spaceCols = columnNames(db, 'mount_spaces')
    for (const c of ['source_type', 'remote_host', 'remote_share', 'remote_subpath', 'remote_user', 'remote_pass_enc']) {
      expect(spaceCols.has(c)).toBe(true)
    }
    expect(columnNames(db, 'user_departments').has('role')).toBe(true)
    for (const t of ['kb_documents', 'company_certs', 'registered_staff']) {
      const cols = columnNames(db, t)
      for (const c of ['version_group_id', 'version_label', 'is_latest']) {
        expect(cols.has(c), `${t}.${c}`).toBe(true)
      }
    }

    // CHECK 约束生效：非法 origin / status 被拒
    expect(() =>
      db
        .prepare(
          `INSERT INTO file_blobs (hash, original_name, origin, created_by, created_at) VALUES ('h1','a.pdf','bogus','u',1)`,
        )
        .run(),
    ).toThrow()
    expect(() =>
      db
        .prepare(
          `INSERT INTO ingest_jobs (job_type, status, created_by, created_at, updated_at)
           VALUES ('blob_import','bogus','u',1,1)`,
        )
        .run(),
    ).toThrow()

    // 重复初始化完全幂等
    expect(() => {
      initSchema(db)
      initSchema(db)
    }).not.toThrow()
    expect(tableNames(db).has('workspace_files')).toBe(true)
  })

  it('旧库（缺 role / source_type / 版本列）打开后自动补列并回填角色，且不覆盖既有数据', () => {
    const dataDir = makeTempDir('tv12-legacy')
    const dbPath = join(dataDir, 'legacy.sqlite')
    const legacy = new Database(dbPath)
    legacy.exec(`
      CREATE TABLE departments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT 'folder',
        description TEXT NOT NULL DEFAULT '',
        enabled_plugins_json TEXT NOT NULL DEFAULT '["kb_docs"]',
        nas_space_ids_json TEXT NOT NULL DEFAULT '[]',
        memory_file_path TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE user_departments (
        user_id INTEGER NOT NULL,
        department_id INTEGER NOT NULL,
        can_edit_memory INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, department_id)
      );
      CREATE TABLE kb_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        space_id INTEGER NOT NULL,
        indexed_file_id INTEGER,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '通用',
        source_path TEXT NOT NULL DEFAULT '',
        file_mtime_date TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL DEFAULT 'system',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE company_certs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cert_name TEXT NOT NULL,
        cert_category TEXT NOT NULL DEFAULT '资质证书',
        cert_no TEXT NOT NULL DEFAULT '',
        holder_entity TEXT NOT NULL DEFAULT '',
        issue_date TEXT NOT NULL DEFAULT '',
        expire_date TEXT NOT NULL DEFAULT '',
        remind_days INTEGER NOT NULL DEFAULT 60,
        status TEXT NOT NULL DEFAULT 'active',
        source_ref TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        last_reminded_date TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE registered_staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_name TEXT NOT NULL,
        id_card_masked TEXT NOT NULL DEFAULT '',
        specialty TEXT NOT NULL,
        cert_no TEXT NOT NULL DEFAULT '',
        reg_unit TEXT NOT NULL DEFAULT '',
        social_security_status TEXT NOT NULL DEFAULT '',
        contract_start TEXT NOT NULL DEFAULT '',
        contract_end TEXT NOT NULL DEFAULT '',
        continuing_edu_due TEXT NOT NULL DEFAULT '',
        remind_days INTEGER NOT NULL DEFAULT 60,
        status TEXT NOT NULL DEFAULT 'active',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        last_reminded_date TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO departments (code, name, memory_file_path, updated_at) VALUES ('finance', '财务部', 'departments/finance/MEMORY.md', 1);
      INSERT INTO user_departments (user_id, department_id, can_edit_memory) VALUES (1, 1, 1), (2, 1, 0);
    `)
    legacy.close()

    const db = trackDb(openDatabase(dbPath))
    expect(columnNames(db, 'user_departments').has('role')).toBe(true)
    expect(columnNames(db, 'mount_spaces').has('source_type')).toBe(true)
    expect(columnNames(db, 'kb_documents').has('is_latest')).toBe(true)
    expect(columnNames(db, 'company_certs').has('version_label')).toBe(true)
    expect(columnNames(db, 'registered_staff').has('version_group_id')).toBe(true)

    const roles = db
      .prepare(`SELECT user_id, role FROM user_departments ORDER BY user_id ASC`)
      .all() as Array<{ user_id: number; role: string }>
    expect(roles).toEqual([
      { user_id: 1, role: 'lead' },
      { user_id: 2, role: 'write' },
    ])
    // 既有部门行不被覆盖
    const dept = db.prepare(`SELECT name, enabled_plugins_json FROM departments WHERE code = 'finance'`).get() as any
    expect(dept.name).toBe('财务部')
    expect(dept.enabled_plugins_json).toBe('["kb_docs"]')
  })
})

// ==================== 2. 空间权限：user_spaces ∪ 部门 NAS 空间 ====================

describe('V1.2 权限：部门枢纽空间并集', () => {
  it('普通用户可访问 = user_spaces ∪ 所属启用部门 nas_space_ids（限 enabled 空间）', () => {
    const { db } = freshDb('tv12-perm')
    const manualId = Number(
      (db.prepare(`SELECT id FROM mount_spaces WHERE code = 'manual_public'`).get() as any).id,
    )
    const directSpace = createSpace(db, 'direct_space')
    const deptSpace = createSpace(db, 'dept_space')
    const disabledSpace = createSpace(db, 'disabled_space', 0)

    const admin = makeUser(db, 'perm_admin', 1)
    const alice = makeUser(db, 'perm_alice')
    const bob = makeUser(db, 'perm_bob')

    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(alice.id, directSpace)
    const dept = createDepartment(db, {
      code: 'perm_dept',
      name: '权限部',
      enabledPlugins: ['kb_docs'],
      nasSpaceIds: [deptSpace, disabledSpace],
    })
    setDepartmentUsers(db, dept.id, [{ userId: alice.id, role: 'read' }])

    expect(getUserSpaceIds(db, alice.id)).toEqual([directSpace, deptSpace].sort((a, b) => a - b))
    expect(getSpaceScope(db, alice)).toEqual([directSpace, deptSpace].sort((a, b) => a - b))
    expect(canAccessSpace(db, alice, directSpace)).toBe(true)
    expect(canAccessSpace(db, alice, deptSpace)).toBe(true)
    expect(canAccessSpace(db, alice, disabledSpace)).toBe(false)
    expect(canAccessSpace(db, alice, manualId)).toBe(false)
    expect(canAccessSpace(db, bob, deptSpace)).toBe(false)

    // 管理员：全部 enabled 空间（不含 disabled）
    const adminScope = getSpaceScope(db, admin)
    expect(adminScope).toContain(deptSpace)
    expect(adminScope).not.toContain(disabledSpace)

    // 默认普通成员：仅 manual_public
    const defaultMember: AuthUser = {
      id: 0,
      username: 'default_member',
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 0,
      can_manage_kb: 0,
      __default_member: 1,
    }
    expect(getSpaceScope(db, defaultMember)).toEqual([manualId])
    expect(canAccessSpace(db, defaultMember, deptSpace)).toBe(false)

    // 部门停用后空间授权立即失效
    db.prepare(`UPDATE departments SET enabled = 0 WHERE id = ?`).run(dept.id)
    expect(canAccessSpace(db, alice, deptSpace)).toBe(false)
    expect(getUserSpaceIds(db, alice.id)).toEqual([directSpace])
  })

  it('nas_space_ids_json 为脏 JSON / 非数组 / 非数字时安全降级不抛错', () => {
    const { db } = freshDb('tv12-perm-dirty')
    const user = makeUser(db, 'dirty_user')
    const spaceId = createSpace(db, 'dirty_space')
    const bad = createDepartment(db, { code: 'dirty_dept', name: '脏数据部' })
    const good = createDepartment(db, {
      code: 'clean_dept',
      name: '正常部',
      nasSpaceIds: [spaceId],
    })
    setDepartmentUsers(db, bad.id, [{ userId: user.id, role: 'read' }])
    setDepartmentUsers(db, good.id, [{ userId: user.id, role: 'write' }])

    for (const raw of ['{not json', '"str"', 'null', '[999,"x",-5,0]', '']) {
      db.prepare(`UPDATE departments SET nas_space_ids_json = ? WHERE id = ?`).run(raw, bad.id)
      expect(() => getSpaceScope(db, user)).not.toThrow()
      expect(canAccessSpace(db, user, spaceId)).toBe(true)
    }
    db.prepare(`UPDATE departments SET nas_space_ids_json = ? WHERE id = ?`).run('[999,"x",-5,0]', bad.id)
    expect(getUserSpaceIds(db, user.id)).toEqual([spaceId])
  })
})

// ==================== 3. 部门三层角色与角色矩阵 ====================

describe('V1.2 部门角色：read / write / lead 与矩阵接口', () => {
  it('getDepartmentRole / canWriteDepartment / canLeadDepartment 与记忆权限对齐', () => {
    const { db } = freshDb('tv12-roles')
    const admin = makeUser(db, 'role_admin', 1)
    const reader = makeUser(db, 'role_reader')
    const writer = makeUser(db, 'role_writer')
    const lead = makeUser(db, 'role_lead')
    const outsider = makeUser(db, 'role_outsider')
    const finance = listDepartments(db).find((d) => d.code === 'finance')!

    setDepartmentUsers(db, finance.id, [
      { userId: reader.id, role: 'read' },
      { userId: writer.id, role: 'write' },
      { userId: lead.id, role: 'lead' },
    ])

    expect(getDepartmentRole(db, admin, finance.id)).toBe('lead')
    expect(getDepartmentRole(db, reader, finance.id)).toBe('read')
    expect(getDepartmentRole(db, writer, finance.id)).toBe('write')
    expect(getDepartmentRole(db, lead, finance.id)).toBe('lead')
    expect(getDepartmentRole(db, outsider, finance.id)).toBe('none')

    expect(canWriteDepartment(db, reader, finance.id)).toBe(false)
    expect(canWriteDepartment(db, writer, finance.id)).toBe(true)
    expect(canWriteDepartment(db, lead, finance.id)).toBe(true)
    expect(canWriteDepartment(db, admin, finance.id)).toBe(true)
    expect(canWriteDepartment(db, outsider, finance.id)).toBe(false)

    expect(canLeadDepartment(db, writer, finance.id)).toBe(false)
    expect(canLeadDepartment(db, lead, finance.id)).toBe(true)
    expect(canLeadDepartment(db, admin, finance.id)).toBe(true)

    // canEditDepartmentMemory 与 canLeadDepartment 对齐
    expect(canEditDepartmentMemory(db, lead, finance.id)).toBe(true)
    expect(canEditDepartmentMemory(db, writer, finance.id)).toBe(false)
    expect(canEditDepartmentMemory(db, admin, finance.id)).toBe(true)

    // can_edit_memory 与 role 同步：仅 lead 为 1
    const rows = db
      .prepare(`SELECT user_id, role, can_edit_memory FROM user_departments WHERE department_id = ? ORDER BY user_id ASC`)
      .all(finance.id) as Array<{ user_id: number; role: string; can_edit_memory: number }>
    expect(rows).toEqual([
      { user_id: reader.id, role: 'read', can_edit_memory: 0 },
      { user_id: writer.id, role: 'write', can_edit_memory: 0 },
      { user_id: lead.id, role: 'lead', can_edit_memory: 1 },
    ])

    // 列表带 role
    const users = listDepartmentUsers(db, finance.id)
    expect(users.map((u) => u.role)).toEqual(['read', 'write', 'lead'])
    expect(users.map((u) => u.canEditMemory)).toEqual([false, false, true])

    const readerDepts = listDepartmentsForUser(db, reader)
    expect(readerDepts.map((d) => d.role)).toEqual(['read'])
    expect(readerDepts[0].canEditMemory).toBe(false)
    expect(listDepartmentsForUser(db, admin).every((d) => d.role === 'lead' && d.canEditMemory)).toBe(true)

    // 旧语义（只传 canEditMemory）仍可用
    const legacy = makeUser(db, 'role_legacy')
    setDepartmentUsers(db, finance.id, [{ userId: legacy.id, canEditMemory: true }])
    expect(getDepartmentRole(db, legacy, finance.id)).toBe('lead')
    expect(canEditDepartmentMemory(db, legacy, finance.id)).toBe(true)
  })

  it('GET / PUT /api/departments/matrix 仅管理员可访问并整表落库', async () => {
    const { db, dataDir } = freshDb('tv12-matrix')
    const handlers = new Map<string, (ctx: any) => any>()
    const router: Router = {
      add(method: string, path: string, handler: any) {
        handlers.set(`${method.toUpperCase()} ${path}`, handler)
      },
    }
    registerDepartmentsRoutes(router, { db, dataDir } as any)

    const admin = makeUser(db, 'mx_admin', 1)
    const member = makeUser(db, 'mx_member')
    const finance = listDepartments(db).find((d) => d.code === 'finance')!
    const design = listDepartments(db).find((d) => d.code === 'design')!

    class FailError extends Error {
      status: number
      constructor(status: number, message: string) {
        super(message)
        this.status = status
      }
    }

    async function call(
      method: string,
      path: string,
      opts: { user: AuthUser; params?: Record<string, string>; body?: any },
    ): Promise<{ status: number; data: any }> {
      const handler = handlers.get(`${method} ${path}`)
      if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
      let result: { status: number; data: any } | null = null
      const ctx = {
        db,
        dataDir,
        params: opts.params ?? {},
        query: new URLSearchParams(''),
        user: opts.user,
        nowMs: () => 7_000_000,
        requireUser() {
          return opts.user
        },
        async readJson() {
          return opts.body ?? {}
        },
        ok(data: any, status = 200) {
          result = { status, data }
        },
        fail(status: number, error: string): never {
          throw new FailError(status, error)
        },
      } as unknown as ApiContext
      await handler(ctx)
      if (!result) throw new Error('路由未返回数据')
      return result
    }

    // 非管理员 403
    for (const method of ['GET', 'PUT']) {
      try {
        await call(method, '/api/departments/matrix', { user: member, body: { roles: {} } })
        throw new Error('期望 403')
      } catch (err: any) {
        expect(err).toBeInstanceOf(FailError)
        expect(err.status).toBe(403)
      }
    }

    const got = await call('GET', '/api/departments/matrix', { user: admin })
    expect(Array.isArray(got.data.users)).toBe(true)
    expect(got.data.departments.some((d: any) => d.id === finance.id)).toBe(true)
    expect(got.data.roles[String(admin.id)][String(finance.id)]).toBe('lead')
    expect(got.data.roles[String(member.id)][String(finance.id)]).toBe('none')

    const put = await call('PUT', '/api/departments/matrix', {
      user: admin,
      body: {
        roles: {
          [String(member.id)]: {
            [String(finance.id)]: 'write',
            [String(design.id)]: 'lead',
          },
        },
      },
    })
    expect(put.data.roles[String(member.id)][String(finance.id)]).toBe('write')
    expect(put.data.roles[String(member.id)][String(design.id)]).toBe('lead')
    expect(getDepartmentRole(db, member, design.id)).toBe('lead')
    expect(canEditDepartmentMemory(db, member, design.id)).toBe(true)

    // 降级为 none 即删除授权行
    const matrix = setDepartmentRoleMatrix(db, {
      [String(member.id)]: { [String(finance.id)]: 'none' },
    })
    expect(matrix.roles[String(member.id)][String(finance.id)]).toBe('none')
    expect(getDepartmentRole(db, member, finance.id)).toBe('none')
    expect(getDepartmentRoleMatrix(db).roles[String(member.id)][String(design.id)]).toBe('lead')

    // 非法角色拒绝
    expect(() =>
      setDepartmentRoleMatrix(db, { [String(member.id)]: { [String(finance.id)]: 'boss' } }),
    ).toThrow()
  })
})

// ==================== 4. 向量缓存纪元与多版本默认 is_latest = 1 ====================

describe('V1.2 知识库：向量缓存纪元与历史版本默认隐藏', () => {
  function vecBase64(vec: number[]): string {
    return float32ToBase64(toFloat32Normalized(vec))
  }

  function insertDoc(db: Db, spaceId: number, title: string, content: string, vec?: number[]) {
    const embedding = vec ? vecBase64(vec) : null
    const docId = insertDocumentWithChunks(db, {
      space_id: spaceId,
      title,
      category: '通用',
      source_path: `${title}.md`,
      file_mtime_date: '2026-01-01',
      content_md: content,
      content_hash: `hash-${title}`,
      chunks: [
        {
          chunk_index: 0,
          heading_path: '',
          page_hint: '',
          content,
          context_text: content,
          segmented_text: segmentText(content),
          embedding,
          embed_dim: vec ? vec.length : 0,
        },
      ],
    })
    const chunkIds = getChunkRows(db, { doc_id: docId }).map((r) => Number(r.id))
    return { docId, chunkId: chunkIds[0] }
  }

  it('写操作推进纪元；默认检索/列表只返回 is_latest = 1，includeHistorical 才返回历史版本', () => {
    const { db } = freshDb('tv12-kb')
    const spaceId = createSpace(db, 'kb_space')
    clearHybridVectorCache()

    const epoch0 = getKbVectorEpoch(db)
    const current = insertDoc(db, spaceId, '现行规范', '施工图出图前须执行三级校审。', [1, 0, 0, 0])
    expect(getKbVectorEpoch(db)).toBe(epoch0 + 1)

    const historical = insertDoc(db, spaceId, '旧版规范', '旧版：施工图出图前须执行两级校审。', [1, 0, 0, 0])
    expect(getKbVectorEpoch(db)).toBe(epoch0 + 2)
    db.prepare(`UPDATE kb_documents SET is_latest = 0, version_group_id = 'g-1', version_label = 'V1' WHERE id = ?`).run(
      historical.docId,
    )
    db.prepare(`UPDATE kb_documents SET version_group_id = 'g-1', version_label = 'V2' WHERE id = ?`).run(current.docId)

    // FTS：默认隐藏历史版本
    expect(searchFts(db, '三级', [spaceId]).map((h) => h.chunk_id)).toEqual([current.chunkId])
    expect(searchFts(db, '旧版', [spaceId])).toEqual([])
    expect(searchFts(db, '旧版', [spaceId], 20, true).map((h) => h.chunk_id)).toEqual([historical.chunkId])

    // listDocuments：默认隐藏历史版本
    expect(listDocuments(db, { space_id: spaceId }).map((d) => d.id)).toEqual([current.docId])
    expect(listDocuments(db, { space_id: spaceId, includeHistorical: true }).length).toBe(2)

    // 混合检索：向量通道同样隐藏历史版本
    const vec = [1, 0, 0, 0]
    const hits = hybridSearch(db, { query: '校审', allowedSpaceIds: [spaceId], queryVector: vec, limit: 10 })
    expect(hits.map((h) => h.chunk_id)).toEqual([current.chunkId])
    const allHits = hybridSearch(db, {
      query: '校审',
      allowedSpaceIds: [spaceId],
      queryVector: vec,
      limit: 10,
      includeHistorical: true,
    })
    expect(new Set(allHits.map((h) => h.chunk_id))).toEqual(new Set([current.chunkId, historical.chunkId]))

    // 单切片编辑 / 元数据空间变动 / 删除都推进纪元
    const beforeChunkEdit = getKbVectorEpoch(db)
    updateSingleChunk(db, current.chunkId, { content: '施工图出图前须执行四级校审。' })
    expect(getKbVectorEpoch(db)).toBe(beforeChunkEdit + 1)

    const space2 = createSpace(db, 'kb_space_2')
    const beforeMeta = getKbVectorEpoch(db)
    updateDocumentMetaOnly(db, current.docId, { space_id: space2, title: '现行规范' })
    expect(getKbVectorEpoch(db)).toBe(beforeMeta + 1)
    // 仅改标题（空间未变）不推进纪元
    updateDocumentMetaOnly(db, current.docId, { space_id: space2, title: '现行规范 V2' })
    expect(getKbVectorEpoch(db)).toBe(beforeMeta + 1)

    const beforeDelete = getKbVectorEpoch(db)
    deleteDocument(db, current.docId)
    expect(getKbVectorEpoch(db)).toBe(beforeDelete + 1)

    // 无连接参数走全局计数器
    const g0 = getKbVectorEpoch()
    bumpKbVectorEpoch()
    expect(getKbVectorEpoch()).toBe(g0 + 1)
  })

  it('向量缓存按纪元失效：写入新向量后再次检索立即命中新切片', () => {
    const { db } = freshDb('tv12-kb-cache')
    const spaceId = createSpace(db, 'kb_cache_space')
    clearHybridVectorCache()
    const first = insertDoc(db, spaceId, '缓存甲', '钢筋进场须复检。', [1, 0, 0, 0])

    const hits1 = hybridSearch(db, { query: '钢筋', allowedSpaceIds: [spaceId], queryVector: [1, 0, 0, 0], limit: 10 })
    expect(hits1.map((h) => h.chunk_id)).toEqual([first.chunkId])

    const second = insertDoc(db, spaceId, '缓存乙', '混凝土浇筑须留试块。', [1, 0, 0, 0])
    const hits2 = hybridSearch(db, { query: '混凝土', allowedSpaceIds: [spaceId], queryVector: [1, 0, 0, 0], limit: 10 })
    expect(hits2.map((h) => h.chunk_id)).toContain(second.chunkId)
    // 向量通道缓存已按纪元失效重载：同样能召回先前的切片
    expect(hits2.map((h) => h.chunk_id)).toContain(first.chunkId)
  })
})

// ==================== 5. 默认忽略规则（保留 .dwg） ====================

describe('V1.2 忽略规则：NAS 系统目录与 CAD 临时文件，但绝不忽略 .dwg', () => {
  it('.dwg 不在默认忽略模式中且不被忽略；CAD/NAS 临时文件与系统目录被忽略', () => {
    const dataDir = makeTempDir('tv12-ignore')
    writeFileSync(join(dataDir, '.vaultignore'), '', 'utf8')
    const rules = loadIgnoreRules(dataDir)

    expect(DEFAULT_IGNORE_PATTERNS.some((p) => p.toLowerCase().includes('dwg'))).toBe(false)

    // 工程图纸必须可被索引
    for (const p of ['图纸/一层平面.dwg', 'a.dwg', 'deep/dir/结构详图.DWG']) {
      expect(isIgnored(p, false, rules), p).toBe(false)
    }
    // CAD 临时锁文件 / 备份 / 临时文件
    for (const p of ['图纸/一层平面.dwl', 'a.dwl2', 'a.bak', 'a.tmp', '~$报价单.docx']) {
      expect(isIgnored(p, false, rules), p).toBe(true)
    }
    // NAS 系统目录（含目录本身与其下内容）
    for (const p of [
      '@eaDir/thumb.jpg',
      '@thumbnail/x.png',
      '@appstore/a',
      '@docker/b',
      '@exif/c',
      '@FileManager/d',
      '@search/e',
      '@tmp/f',
      '@uninstall/g',
      '@upload/h',
      '@version_explorer_cache/i',
      '@video/j',
      '@video_web/k',
      '#recycle/old.pdf',
      '.Trash-1000/deleted.pdf',
      'lost+found/x',
    ]) {
      expect(isIgnored(p, false, rules), p).toBe(true)
    }
    expect(isIgnored('#recycle', true, rules)).toBe(true)
    expect(isIgnored('@eaDir', true, rules)).toBe(true)
  })
})

// ==================== 6. gzip 备份 ====================

describe('V1.2 备份：gzip 流式压缩 .sqlite.gz', () => {
  it('compress=true 输出可解压的 .sqlite.gz，备份库数据一致且临时文件已清理', async () => {
    const { db, dataDir } = freshDb('tv12-backup')
    db.prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, total_amount, created_by, created_at)
       VALUES ('HT-GZ-1', '压缩客户', '压缩项目', 8888.5, 'admin', 1000)`,
    ).run()

    expect(backupFileNameFor('2026-03-10')).toBe('teamvault-20260310.sqlite')
    expect(backupFileNameFor('2026-03-10', true)).toBe('teamvault-20260310.sqlite.gz')

    const res = await runBackup(db, dataDir, { date: '2026-03-10', compress: true })
    expect(res.name).toBe('teamvault-20260310.sqlite.gz')
    expect(res.path).toBe(join(backupDirOf(dataDir), 'teamvault-20260310.sqlite.gz'))
    expect(res.size).toBeGreaterThan(0)

    const entries = readdirSync(backupDirOf(dataDir))
    expect(entries).toEqual(['teamvault-20260310.sqlite.gz'])
    expect(entries.some((n) => n.startsWith('.tmp-'))).toBe(false)

    // 解压后是完整可用的 SQLite 库
    const restoredPath = join(makeTempDir('tv12-restore'), 'restored.sqlite')
    writeFileSync(restoredPath, gunzipSync(readFileSync(res.path)))
    const restored = new Database(restoredPath, { readonly: true })
    try {
      const row = restored
        .prepare(`SELECT contract_no, customer_name, total_amount FROM contracts WHERE contract_no = ?`)
        .get('HT-GZ-1') as any
      expect(row.customer_name).toBe('压缩客户')
      expect(Number(row.total_amount)).toBeCloseTo(8888.5, 2)
    } finally {
      restored.close()
    }

    const listed = listBackups(dataDir)
    expect(listed.map((f) => f.name)).toEqual(['teamvault-20260310.sqlite.gz'])

    // 同日（即使非压缩）已备份 => already_backed_up
    const again = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 10, 3, 0, 0).getTime(),
      force: true,
    })
    expect(again).toEqual({ ran: false, reason: 'already_backed_up' })

    // 次日 compress=true 生成 .sqlite.gz，且 listBackups 同时识别 .sqlite 与 .sqlite.gz
    const nextDay = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 11, 3, 0, 0).getTime(),
      compress: true,
    })
    expect(nextDay.ran).toBe(true)
    expect(nextDay.file?.name).toBe('teamvault-20260311.sqlite.gz')
    await runBackup(db, dataDir, { date: '2026-03-12' })
    const names = listBackups(dataDir).map((f) => f.name)
    expect(names).toContain('teamvault-20260311.sqlite.gz')
    expect(names).toContain('teamvault-20260312.sqlite')
    expect(names.length).toBe(3)

    // prune 同时处理两种后缀，且只处理匹配命名的文件
    const oldGz = join(backupDirOf(dataDir), 'teamvault-20200101.sqlite.gz')
    const unrelated = join(backupDirOf(dataDir), 'notes.txt')
    writeFileSync(oldGz, 'x')
    writeFileSync(unrelated, 'keep')
    const deleted = pruneBackups(dataDir, 2)
    expect(deleted).toContain('teamvault-20200101.sqlite.gz')
    expect(existsSync(oldGz)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(listBackups(dataDir).length).toBe(2)
  })
})
