import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { getManualPublicSpace, openDatabase, type Db } from '../src/ledger/db.js'
import { hybridSearch } from '../src/kb/hybrid-search.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { sha256Buffer } from '../src/perf/stream-blob.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Server[] = []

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

afterAll(async () => {
  for (const s of servers) {
    try {
      await new Promise<void>((r) => s.close(() => r()))
    } catch {
      /* ignore */
    }
  }
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function makeUser(
  db: Db,
  username: string,
  opts: { isAdmin?: number; canViewFinance?: number; canEditLedger?: number; canManageKb?: number } = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
         can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, ?, 0, ?, ?, 1, 0, 1000)`,
    )
    .run(
      username,
      username,
      opts.isAdmin ?? 0,
      opts.canViewFinance ?? 0,
      opts.canEditLedger ?? 1,
      opts.canManageKb ?? 1,
    )
  return Number(info.lastInsertRowid)
}

async function setupWorld() {
  const dataDir = makeTempDir('tv-phase1')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const adminId = makeUser(db, 'p1_admin', { isAdmin: 1, canViewFinance: 1 })
  const designUserId = makeUser(db, 'p1_design', { canViewFinance: 0, canEditLedger: 1, canManageKb: 1 })
  const finUserId = makeUser(db, 'p1_fin', { canViewFinance: 1, canEditLedger: 1, canManageKb: 1 })

  const depts = db.prepare(`SELECT id, code FROM departments`).all() as Array<{ id: number; code: string }>
  const financeDeptId = depts.find((d) => d.code === 'finance')!.id
  const designDeptId = depts.find((d) => d.code === 'design')!.id
  const now = Date.now()
  const zbjyDeptId = Number(
    db
      .prepare(
        `INSERT INTO departments (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
         VALUES ('zbjy', 'ZBJY', 'lock', '高密私账专区', '["kb_docs"]', '[]', 'departments/zbjy/MEMORY.md', 50, 1, ?)`,
      )
      .run(now).lastInsertRowid,
  )

  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    designUserId,
    designDeptId,
  )
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    finUserId,
    financeDeptId,
  )

  const adminCookie = `${SESSION_COOKIE_NAME}=${createSession(db, adminId).token}`
  const designCookie = `${SESSION_COOKIE_NAME}=${createSession(db, designUserId).token}`
  const finCookie = `${SESSION_COOKIE_NAME}=${createSession(db, finUserId).token}`

  const { server } = createApp({ db, dataDir })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { db, dataDir, base, adminCookie, designCookie, finCookie, financeDeptId, designDeptId, zbjyDeptId }
}

async function reqJson(base: string, method: string, path: string, cookie: string, body?: any) {
  const headers: Record<string, string> = { Cookie: cookie }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, json, headers: res.headers }
}

describe('Phase 1 · 全资产部门归属、数据源分流与零感知权限隔离', () => {
  it('doc_source 分流严格隔绝 NAS 扫描文档与网页/零星上传文档', async () => {
    const w = await setupWorld()
    const pubSpace = getManualPublicSpace(w.db)
    const now = Date.now()
    const idxFileId = Number(
      w.db
        .prepare(
          `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
           VALUES (?, '图纸/A.pdf', '', 'pdf', ?, 100, 'h1', 0, 'indexed', '', ?)`,
        )
        .run(pubSpace.id, now, now).lastInsertRowid,
    )
    insertDocumentWithChunks(w.db, {
      space_id: Number(pubSpace.id),
      indexed_file_id: idxFileId,
      department_id: w.designDeptId,
      doc_source: 'nas',
      title: 'NAS图纸A',
      source_path: '图纸/A.pdf',
      content_md: '图纸内容',
      content_hash: 'h-nas',
      chunks: [{ chunk_index: 0, heading_path: '', page_hint: '', content: '图纸内容', context_text: '图纸内容' }],
    })
    insertDocumentWithChunks(w.db, {
      space_id: Number(pubSpace.id),
      indexed_file_id: null,
      department_id: null,
      doc_source: 'web',
      title: '站内规范文档',
      source_path: 'manual',
      content_md: '站内规范',
      content_hash: 'h-web',
      chunks: [{ chunk_index: 0, heading_path: '', page_hint: '', content: '站内规范', context_text: '站内规范' }],
    })
    insertDocumentWithChunks(w.db, {
      space_id: Number(pubSpace.id),
      indexed_file_id: null,
      department_id: w.designDeptId,
      doc_source: 'upload',
      title: '零星上传PDF',
      source_path: 'memo.pdf',
      content_md: '零星上传内容',
      content_hash: 'h-up',
      chunks: [{ chunk_index: 0, heading_path: '', page_hint: '', content: '零星上传内容', context_text: '零星上传内容' }],
    })

    const nonNas = await reqJson(w.base, 'GET', '/api/kb/docs?doc_source=non_nas', w.adminCookie)
    expect(nonNas.status).toBe(200)
    const titles = (nonNas.json.data as any[]).map((d) => d.title)
    expect(titles).toContain('站内规范文档')
    expect(titles).toContain('零星上传PDF')
    expect(titles).not.toContain('NAS图纸A')

    const nasOnly = await reqJson(w.base, 'GET', '/api/kb/docs?doc_source=nas', w.adminCookie)
    expect((nasOnly.json.data as any[]).map((d) => d.title)).toEqual(['NAS图纸A'])
  })

  it('零感知隔离：ZBJY 私有文档与附件在列表、直查、检索、混合召回、提醒中均不可穿透', async () => {
    const w = await setupWorld()
    const pubSpace = getManualPublicSpace(w.db)
    const secretDocRes = await reqJson(w.base, 'POST', '/api/kb/docs', w.adminCookie, {
      title: 'ZBJY绝密私账记录',
      category: '私账',
      space_id: pubSpace.id,
      department_id: w.zbjyDeptId,
      content_md: '# ZBJY\n绝密私账金额 987654 元',
    })
    expect(secretDocRes.status).toBe(200)
    const secretDocId = Number(secretDocRes.json.data.id)

    // 列表、详情、切片全部拦截/隐藏
    const designList = await reqJson(w.base, 'GET', '/api/kb/docs?doc_source=non_nas', w.designCookie)
    expect((designList.json.data as any[]).some((d) => d.id === secretDocId)).toBe(false)
    expect((await reqJson(w.base, 'GET', `/api/kb/docs/${secretDocId}`, w.designCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'GET', `/api/kb/docs/${secretDocId}/chunks`, w.designCookie)).status).toBe(403)

    // 搜索与极速搜索均不可见
    const s1 = await reqJson(w.base, 'GET', '/api/search?q=ZBJY', w.designCookie)
    expect((s1.json.data.items as any[]).some((i) => i.id === secretDocId)).toBe(false)
    const s2 = await reqJson(w.base, 'GET', '/api/search/fast?q=ZBJY', w.designCookie)
    expect((s2.json.data.items as any[]).some((i) => i.id === secretDocId)).toBe(false)

    // 混合检索隔离（设计部用户不可召回 ZBJY 文档）
    const hitsDenied = hybridSearch(w.db, {
      query: '绝密私账',
      allowedSpaceIds: [Number(pubSpace.id)],
      allowedDeptIds: [w.designDeptId],
    })
    expect(hitsDenied).toHaveLength(0)
    const hitsAdmin = hybridSearch(w.db, {
      query: '绝密私账',
      allowedSpaceIds: [Number(pubSpace.id)],
      allowedDeptIds: null,
    })
    expect(hitsAdmin.length).toBeGreaterThan(0)

    // 附件 blob 绑了 ZBJY 部门时，设计部用户即便有 can_edit_ledger 也不能下载/预览
    const data = Buffer.from('ZBJY-SECRET-BLOB', 'utf8')
    const hash = sha256Buffer(data)
    const blobDir = join(w.dataDir, 'blobs', hash.slice(0, 2))
    mkdirSync(blobDir, { recursive: true })
    writeFileSync(join(blobDir, hash), data)
    w.db
      .prepare(
        `INSERT INTO file_blobs (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
         VALUES (?, '私账凭证.txt', 'txt', 'text/plain; charset=utf-8', ?, ?, ?, 'upload', 'p1_admin', ?)`,
      )
      .run(hash, data.length, pubSpace.id, w.zbjyDeptId, Date.now())

    const deniedBlob = await fetch(`${w.base}/api/files/preview?source_ref=blob:${hash}`, {
      headers: { Cookie: w.designCookie },
    })
    expect(deniedBlob.status).toBe(403)
    const adminBlob = await fetch(`${w.base}/api/files/preview?source_ref=blob:${hash}`, {
      headers: { Cookie: w.adminCookie },
    })
    expect(adminBlob.status).toBe(200)
    expect(adminBlob.headers.get('content-disposition') ?? '').toContain('inline;')

    // 证照与注册人员在无对应部门插件时被搜索与预警彻底隐藏
    w.db
      .prepare(
        `INSERT INTO company_certs (cert_name, cert_category, cert_no, holder_entity, expire_date, status, created_by, created_at)
         VALUES ('绝密资质证', '资质证书', 'SEC-001', '总公司', '2026-12-30', 'active', 'p1_admin', ?)`,
      )
      .run(Date.now())
    const certSearchDesign = await reqJson(w.base, 'GET', '/api/search/fast?q=绝密资质证', w.designCookie)
    expect((certSearchDesign.json.data.items as any[]).length).toBe(0)
    const certSearchFin = await reqJson(w.base, 'GET', '/api/search/fast?q=绝密资质证', w.finCookie)
    expect((certSearchFin.json.data.items as any[]).some((i) => i.kind === 'company_cert')).toBe(true)

    const alertsDesign = await reqJson(w.base, 'GET', '/api/alerts/summary?today=2026-12-26', w.designCookie)
    expect(alertsDesign.json.data.categories.companyCerts).toHaveLength(0)
    const alertsFin = await reqJson(w.base, 'GET', '/api/alerts/summary?today=2026-12-26', w.finCookie)
    expect(alertsFin.json.data.categories.companyCerts.length).toBeGreaterThan(0)
  })
})
