import { mkdtempSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, writeAuditLog } from '../src/ledger/db.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { createCompanyCert, listCompanyCerts } from '../src/ledger/certs-staff.js'
import {
  applyGuidanceAndReclassify,
  extractFolderEntityHint,
  parsePlainGuidance,
  parsePlainGuidanceOffline,
} from '../src/ledger/entity-classifier.js'
import { createDepartment, setDepartmentUsers } from '../src/departments/service.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { createSubcontract } from '../src/ledger/workbook.js'
import { enqueueIngestJob, processNextIngestJob } from '../src/ingest-fs/job-queue.js'
import { saveBlobStream } from '../src/perf/stream-blob.js'
import { Readable } from 'node:stream'
import { createApp } from '../src/server/http.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { hashPassword } from '../src/auth/password.js'

const tempDirs: string[] = []
const tempFiles: string[] = []

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempFiles.length) {
    const f = tempFiles.pop()!
    try {
      unlinkSync(f)
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try {
      rmdirSync(d)
    } catch {
      /* ignore */
    }
  }
})

function seedUser(
  db: ReturnType<typeof openDatabase>,
  username: string,
  perms: Partial<{
    is_admin: number
    can_view_finance: number
    can_view_all_quotes: number
    can_edit_ledger: number
    can_manage_kb: number
  }> = {},
): { id: number; cookie: string } {
  const now = Date.now()
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
    )
    .run(
      username,
      username,
      hashPassword('Pass1234!'),
      perms.is_admin ?? 0,
      perms.can_view_finance ?? 0,
      perms.can_view_all_quotes ?? 0,
      perms.can_edit_ledger ?? 1,
      perms.can_manage_kb ?? 1,
      now,
    )
  const id = Number(info.lastInsertRowid)
  const token = createSession(db, id).token
  return { id, cookie: `${SESSION_COOKIE_NAME}=${token}` }
}

async function reqJson(
  server: import('node:http').Server,
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const addr = server.address() as { port: number }
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

describe('Phase 4: 手动识字单文件重扫 + 部门资料看板 + 单位关系引导分类', () => {
  it('scanSpace onlyRelPath 仅重扫目标文件且不误删同空间其他文件，单文件可放宽 OCR 页数上限', async () => {
    const db = openDatabase(':memory:')
    const spaceDir = makeTmpDir('tv-p4-space-')
    const f1 = join(spaceDir, 'a.txt')
    const f2 = join(spaceDir, 'b.txt')
    writeFileSync(f1, '第一份合同文本内容足够长', 'utf8')
    writeFileSync(f2, '第二份方案说明文本内容足够长', 'utf8')
    tempFiles.push(f1, f2)

    const now = Date.now()
    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES ('nas_p4', '测试挂载盘', ?, '\\\\nas\\test', 'kb_only', '', 1, 1, 0, ?)`,
      )
      .run(spaceDir, now)
    const spaceId = Number(spInfo.lastInsertRowid)

    await scanSpace(db, spaceId, { nowMs: now })
    expect(db.prepare(`SELECT COUNT(*) AS c FROM indexed_files WHERE space_id = ?`).get(spaceId)).toEqual({ c: 2 })

    // 模拟 a.txt 被标为 ocr_capped，然后仅对 a.txt 执行 onlyRelPath 重扫
    db.prepare(`UPDATE indexed_files SET status = 'ocr_capped', error_msg = '超出单文件识字页数上限' WHERE space_id = ? AND rel_path = 'a.txt'`).run(spaceId)
    db.prepare(`UPDATE app_settings SET max_ocr_pages_per_file = 1 WHERE id = 1`).run()

    const r = await scanSpace(db, spaceId, {
      onlyRelPath: 'a.txt',
      nowMs: now + 1000,
      parserOptions: { maxOcrPagesPerFile: 200, dailyOcrBudget: 0 },
    })
    expect(r.processed).toBe(1)
    expect(r.indexed).toBe(1)

    const rows = db.prepare(`SELECT rel_path, status FROM indexed_files WHERE space_id = ? ORDER BY rel_path`).all(spaceId) as any[]
    expect(rows).toEqual([
      { rel_path: 'a.txt', status: 'indexed' },
      { rel_path: 'b.txt', status: 'indexed' },
    ])
    db.close()
  })

  it('POST /api/spaces/:id/files/:fileId/reindex 支持传入 maxOcrPages 并返回目标文件真实状态', async () => {
    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p4-data-')
    const spaceDir = makeTmpDir('tv-p4-reindex-')
    const f1 = join(spaceDir, 'doc1.txt')
    const f2 = join(spaceDir, 'doc2.txt')
    writeFileSync(f1, '第一份合同附件文本内容', 'utf8')
    writeFileSync(f2, '第二份合同附件文本内容', 'utf8')
    tempFiles.push(f1, f2)

    const admin = seedUser(db, 'admin_p4', { is_admin: 1, can_manage_kb: 1 })
    const now = Date.now()
    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES ('nas_re', '合同盘', ?, '\\\\nas\\contracts', 'kb_only', '', 1, 1, 0, ?)`,
      )
      .run(spaceDir, now)
    const spaceId = Number(spInfo.lastInsertRowid)
    await scanSpace(db, spaceId, { nowMs: now })

    const f1Row = db.prepare(`SELECT id FROM indexed_files WHERE space_id = ? AND rel_path = 'doc1.txt'`).get(spaceId) as { id: number }
    const { server } = createApp({ db, dataDir, nowMs: () => now + 5000 })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const resp = await reqJson(server, 'POST', `/api/spaces/${spaceId}/files/${f1Row.id}/reindex`, admin.cookie, {
        maxOcrPages: 300,
      })
      expect(resp.status).toBe(200)
      expect(resp.json.ok).toBe(true)
      expect(resp.json.data.maxOcrPages).toBe(300)
      expect(resp.json.data.status).toBe('indexed')
      // 同空间的 doc2.txt 必须保留
      expect(db.prepare(`SELECT COUNT(*) AS c FROM indexed_files WHERE space_id = ?`).get(spaceId)).toEqual({ c: 2 })
    } finally {
      server.close()
      db.close()
    }
  })

  it('GET /api/departments/:id/board 聚合本部门 NAS/网页/上传/成果资料并拦截越权访问', async () => {
    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p4-board-')
    const now = Date.now()
    const dept = createDepartment(db, { code: 'p4_design', name: '测试设计中心', enabledPlugins: ['kb_docs'] }, now)
    const member = seedUser(db, 'member_in', { can_manage_kb: 0, can_edit_ledger: 0 })
    const outsider = seedUser(db, 'member_out', { can_manage_kb: 0, can_edit_ledger: 0 })
    setDepartmentUsers(db, dept.id, [{ userId: member.id, role: 'read' }])

    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, department_id, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES ('nas_bd', '设计归档盘', ?, 'C:\\fake', '\\\\nas\\design', 'kb_only', '', 1, 1, 0, ?)`,
      )
      .run(dept.id, now)
    const spaceId = Number(spInfo.lastInsertRowid)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(member.id, spaceId)
    db.prepare(
      `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
       VALUES (?, '规范/GB50016-2014.pdf', '', 'pdf', ?, 2048, 'h1', 0, 'indexed', '', ?)`,
    ).run(spaceId, now, now)

    insertDocumentWithChunks(db, {
      space_id: spaceId,
      department_id: dept.id,
      doc_source: 'web',
      title: '设计评审清单',
      category: '内部指引',
      source_path: '',
      file_mtime_date: '2026-12-26',
      content_md: '评审要点一',
      content_hash: 'h2',
      created_by: 'member_in',
      chunks: [],
    })
    insertDocumentWithChunks(db, {
      space_id: spaceId,
      department_id: dept.id,
      doc_source: 'upload',
      title: '结构计算书.docx',
      category: '计算书',
      source_path: 'blob:deadbeef',
      file_mtime_date: '2026-12-26',
      content_md: '荷载参数',
      content_hash: 'h3',
      created_by: 'member_in',
      chunks: [],
    })
    db.prepare(
      `INSERT INTO workspace_files (department_id, file_name, rel_path, file_ext, mime_type, byte_size, source_inputs_json, version_group_id, version_no, is_latest, description, created_by, updated_at, created_at)
       VALUES (?, '汇总成果.xlsx', 'out/汇总成果.xlsx', 'xlsx', 'application/octet-stream', 1024, '[]', 'vg1', 1, 1, '测试', 'member_in', ?, ?)`,
    ).run(dept.id, now, now)

    const { server } = createApp({ db, dataDir, nowMs: () => now })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const denied = await reqJson(server, 'GET', `/api/departments/${dept.id}/board`, outsider.cookie)
      expect(denied.status).toBe(403)

      const ok = await reqJson(server, 'GET', `/api/departments/${dept.id}/board`, member.cookie)
      expect(ok.status).toBe(200)
      expect(ok.json.data.counts).toEqual({ all: 4, nas: 1, web: 1, upload: 1, output: 1 })
      const nasItem = ok.json.data.items.find((x: any) => x.source === 'nas')
      expect(nasItem.sourceRef).toBe(`nas:${spaceId}:规范/GB50016-2014.pdf`)
      const outItem = ok.json.data.items.find((x: any) => x.source === 'output')
      expect(outItem.sourceRef).toMatch(/^output:\d+$/)

      const pdfOnly = await reqJson(server, 'GET', `/api/departments/${dept.id}/board?ext=pdf&q=GB50016`, member.cookie)
      expect(pdfOnly.json.data.total).toBe(1)

      // 写入与 NAS 源文件相同 content_hash(h1) 的重复上传文档与第二条 NAS 记录，验证默认跨来源去重
      insertDocumentWithChunks(db, {
        space_id: spaceId,
        department_id: dept.id,
        doc_source: 'upload',
        title: 'GB50016重复上传.pdf',
        category: '规范',
        source_path: 'blob:dup001',
        file_mtime_date: '2026-12-26',
        content_md: 'dup',
        content_hash: 'h1',
        created_by: 'member_in',
        chunks: [],
      })
      db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
         VALUES (?, '规范副本/GB50016-2014.pdf', '', 'pdf', ?, 2048, 'h1', 0, 'indexed', '', ?)`,
      ).run(spaceId, now, now - 10)

      const deduped = await reqJson(server, 'GET', `/api/departments/${dept.id}/board`, member.cookie)
      expect(deduped.status).toBe(200)
      expect(deduped.json.data.total).toBe(4)
      expect(deduped.json.data.duplicateCount).toBe(2)
      const canonical = deduped.json.data.items.find((x: any) => x.contentHash === 'h1')
      expect(canonical.source).toBe('nas')
      expect(canonical.dupCount).toBe(2)

      const rawAll = await reqJson(server, 'GET', `/api/departments/${dept.id}/board?dedup=0`, member.cookie)
      expect(rawAll.json.data.total).toBe(6)
    } finally {
      server.close()
      db.close()
    }
  })

  it('blob_import 对同空间同部门重复内容自动去重复用，不产生重复知识文档', async () => {
    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p4-dedup-job-')
    const now = Date.now()
    const dept = createDepartment(db, { code: 'p4_dedup', name: '去重测试部', enabledPlugins: ['kb_docs'] }, now)
    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, department_id, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES ('nas_dd', '上传测试空间', ?, '', '', 'kb_only', '', 0, 1, 0, ?)`,
      )
      .run(dept.id, now)
    const spaceId = Number(spInfo.lastInsertRowid)
    const content = Buffer.from('这是一份用于验证上传去重的标准说明文档正文。', 'utf8')
    const saved = await saveBlobStream(Readable.from([content]), dataDir)

    const job1 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      department_id: dept.id,
      blob_hash: saved.hash,
      rel_path: 'doc-a.txt',
      original_name: 'doc-a.txt',
      ingest_mode: 'kb_only',
      created_by: 'u1',
      nowMs: now,
    })
    const job2 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      department_id: dept.id,
      blob_hash: saved.hash,
      rel_path: 'doc-b.txt',
      original_name: 'doc-b.txt',
      ingest_mode: 'kb_only',
      created_by: 'u1',
      nowMs: now + 10,
    })

    await processNextIngestJob(db, { dataDir })
    await processNextIngestJob(db, { dataDir })

    const r1 = db.prepare(`SELECT status, result_doc_id FROM ingest_jobs WHERE id = ?`).get(job1.id) as any
    const r2 = db.prepare(`SELECT status, result_doc_id, error_msg FROM ingest_jobs WHERE id = ?`).get(job2.id) as any
    expect(r1.status).toBe('done')
    expect(r2.status).toBe('done')
    expect(r2.result_doc_id).toBe(r1.result_doc_id)
    expect(String(r2.error_msg)).toContain('自动去重复用')
    expect(db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE space_id = ?`).get(spaceId)).toEqual({ c: 1 })
    db.close()
  })

  it('单位关系自动判断 + 离线白话文引导解析 + LLM 解析回退 + 批量重分类证照', async () => {
    expect(extractFolderEntityHint('资质整理/中凡/营业执照.pdf')).toBe('中凡')
    expect(extractFolderEntityHint('资质整理（中凡、兴发、中欧）/中欧/资质证书.jpg')).toBe('中欧')

    const offlineRules = parsePlainGuidanceOffline('正邦建业是我们总公司，中凡和兴发是合作投标单位，中欧是分包商')
    expect(offlineRules.map((r) => [r.entity_name, r.relation])).toEqual([
      ['正邦建业', 'self'],
      ['中凡', 'partner'],
      ['兴发', 'partner'],
      ['中欧', 'subcontractor'],
    ])

    // 验证 LLM 优先解析与异常降级
    const mockLlmOk = {
      isConfigured: () => true,
      chat: async () => '```json\n{"rules":[{"entity_name":"华东设计院","relation":"partner","reason":"联合体合作"}]}\n```',
    }
    const llmRes = await parsePlainGuidance('华东设计院一起合作投标', { llm: mockLlmOk })
    expect(llmRes.mode).toBe('llm')
    expect(llmRes.rules[0].entity_name).toBe('华东设计院')
    expect(llmRes.rules[0].relation).toBe('partner')

    const mockLlmFail = {
      isConfigured: () => true,
      chat: async () => {
        throw new Error('timeout')
      },
    }
    const fbRes = await parsePlainGuidance('中欧是分包商', { llm: mockLlmFail })
    expect(fbRes.mode).toBe('offline')
    expect(fbRes.rules[0]).toMatchObject({ entity_name: '中欧', relation: 'subcontractor' })

    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p4-entity-')
    const now = Date.now()
    const editor = seedUser(db, 'editor_p4', { can_edit_ledger: 1 })

    // 预置内部主体别名与分包记录，测试自动识别
    db.prepare(
      `INSERT INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
       VALUES ('正邦建业科技有限公司', '正邦建业', 'internal_entity', 'system', ?)`,
    ).run(now)
    const contractId = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, created_by, created_at)
           VALUES ('HT-P4-1', '某甲方业主', '示例项目', '正邦建业科技有限公司', 100000, '2026-01-01', 'active', 'editor_p4', ?)`,
        )
        .run(now).lastInsertRowid,
    )
    createSubcontract(
      db,
      { contract_id: contractId, vendor_name: '远航机电分包', subcontract_amount: 20000 },
      'editor_p4',
      now,
    )

    const cSelf = createCompanyCert(db, { cert_name: '营业执照', holder_entity: '正邦建业科技有限公司' }, 'editor_p4', now)
    expect(cSelf.entity_relation).toBe('self')
    expect(cSelf.needs_review).toBe(0)

    const cSub = createCompanyCert(db, { cert_name: '施工资质', holder_entity: '远航机电分包' }, 'editor_p4', now)
    expect(cSub.entity_relation).toBe('subcontractor')
    expect(cSub.needs_review).toBe(0)

    // 未知外部文件夹证照 -> unknown + needs_review = 1
    const cZf = createCompanyCert(
      db,
      { cert_name: '中凡营业执照', source_ref: 'nas:1:资质整理/中凡/营业执照.pdf' },
      'editor_p4',
      now,
    )
    const cXf = createCompanyCert(
      db,
      { cert_name: '兴发资质证书', holder_entity: '兴发' },
      'editor_p4',
      now,
    )
    const cZo = createCompanyCert(
      db,
      { cert_name: '中欧营业执照', source_ref: 'nas:1:资质整理/中欧/营业执照.pdf' },
      'editor_p4',
      now,
    )
    expect(cZf.entity_relation).toBe('unknown')
    expect(cZf.needs_review).toBe(1)
    expect(cXf.needs_review).toBe(1)
    expect(cZo.needs_review).toBe(1)

    const { server } = createApp({ db, dataDir, nowMs: () => now + 100 })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const prev = await reqJson(server, 'POST', '/api/company-certs/guide', editor.cookie, {
        text: '中凡和兴发是合作投标单位，中欧是分包商',
        apply: false,
      })
      expect(prev.status).toBe(200)
      expect(prev.json.data.previewOnly).toBe(true)
      expect(prev.json.data.rules.length).toBe(3)

      const applied = await reqJson(server, 'POST', '/api/company-certs/guide', editor.cookie, {
        text: '中凡和兴发是合作投标单位，中欧是分包商',
        apply: true,
      })
      expect(applied.status).toBe(200)
      expect(applied.json.data.updatedCerts).toBe(3)
      expect(applied.json.data.remainingNeedsReview).toBe(0)

      const extCerts = await reqJson(server, 'GET', '/api/company-certs?entityRelation=external', editor.cookie)
      expect(extCerts.json.data.length).toBe(4)

      const pendingCerts = listCompanyCerts(db, { needsReview: true })
      expect(pendingCerts).toHaveLength(0)

      // 规则永久生效：新增一条中欧证照自动归类为 subcontractor
      const cZo2 = createCompanyCert(
        db,
        { cert_name: '中欧设计资质', holder_entity: '中欧建设' },
        'editor_p4',
        now + 200,
      )
      expect(cZo2.entity_relation).toBe('subcontractor')
      expect(cZo2.needs_review).toBe(0)

      // 验证档案查询与删除
      const profiles = await reqJson(server, 'GET', '/api/entity-profiles', editor.cookie)
      expect(profiles.json.data.length).toBe(3)
      const delId = profiles.json.data[0].id
      const delRes = await reqJson(server, 'DELETE', `/api/entity-profiles/${delId}`, editor.cookie)
      expect(delRes.status).toBe(200)
    } finally {
      server.close()
      db.close()
    }
  })
})
