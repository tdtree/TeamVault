import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptSecret, getSecretKey } from '../src/auth/crypto.js'
import { createDepartment } from '../src/departments/service.js'
import { listLocalNasDirs, listWebDavDirs } from '../src/ingest-fs/nas-connector.js'
import {
  confirmOcrJob,
  enqueueIngestJob,
  getIngestJobStats,
  listIngestJobs,
  processNextIngestJob,
  recoverStaleRunningJobs,
} from '../src/ingest-fs/job-queue.js'
import { parseBufferToMarkdown } from '../src/ingest-fs/parser.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { registerSearchRoutes } from '../src/server/routes/search.js'
import { registerSpacesRoutes } from '../src/server/routes/spaces.js'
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

function makeUser(
  db: Db,
  username: string,
  opts: { isAdmin?: number; canViewFinance?: number } = {},
): any {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, ?, 0, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username, opts.isAdmin ?? 0, opts.canViewFinance ?? 0)
  return { ...(db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as any) }
}

function createSpace(db: Db, code: string, hostMountPath: string, sourceType = 'local'): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at, source_type)
       VALUES (?, ?, ?, '', 'kb_only', 'contract,invoice,payment,quote,expiration', 0, 1, 0, ?, ?)`,
    )
    .run(code, code, hostMountPath, Date.now(), sourceType)
  return Number(info.lastInsertRowid)
}

function buildPdf(pageContents: Array<string | null>): Buffer {
  const objs: string[] = []
  const n = pageContents.length
  objs.push('<< /Type /Catalog /Pages 2 0 R >>')
  const kids: string[] = []
  for (let i = 0; i < n; i++) kids.push(`${4 + i * 2} 0 R`)
  objs.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`)
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  for (let i = 0; i < n; i++) {
    const body = pageContents[i] ?? ''
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    )
    objs.push(`<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`)
  }
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`
  }
  const xrefPos = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function writeFileAt(root: string, rel: string, content: string | Buffer): string {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

// ==================== 路由测试夹具 ====================

class FailError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function makeRouteHarness(db: Db, dataDir: string) {
  const handlers = new Map<string, (ctx: any) => any>()
  const router: Router = {
    add(method: string, path: string, handler: any) {
      handlers.set(`${method.toUpperCase()} ${path}`, handler)
    },
  }
  registerSpacesRoutes(router, { db, dataDir } as any)
  registerSearchRoutes(router, { db, dataDir } as any)

  async function call(
    method: string,
    path: string,
    opts: {
      user: any
      params?: Record<string, string>
      query?: Record<string, string>
      body?: any
    },
  ): Promise<{ status: number; data: any }> {
    const handler = handlers.get(`${method.toUpperCase()} ${path}`)
    if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
    let result: { status: number; data: any } | null = null
    const query = new URLSearchParams(opts.query ?? {})
    const ctx = {
      db,
      dataDir,
      req: { headers: {} },
      params: opts.params ?? {},
      query,
      user: opts.user,
      nowMs: () => 9_000_000,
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

  return { handlers, call }
}

// ==================== 1. NAS 目录浏览器 ====================

describe('V1.2 Wave2B：NAS 目录浏览器（Local / WebDAV / SMB）', () => {
  it('listLocalNasDirs 显示 ZBJY 与 推广部，隐藏系统目录，并拒绝 ../ 穿越', () => {
    const root = makeTempDir('tv-nas-root')
    for (const name of ['ZBJY', '推广部', '业务部', '设计部', '财务部', '综合部', '招投标部', '振邦建业公共']) {
      mkdirSync(join(root, name), { recursive: true })
    }
    for (const hidden of ['@thumbnail', '#recycle', '.Trash-1000', 'docker', 'lost+found', '迅雷下载', 'node_modules', '.git']) {
      mkdirSync(join(root, hidden), { recursive: true })
    }
    // 文件不应出现在目录列表
    writeFileSync(join(root, 'readme.txt'), 'x')

    const dirs = listLocalNasDirs([root])
    const names = dirs.map((d) => d.name)
    expect(names).toContain('ZBJY')
    expect(names).toContain('推广部')
    expect(names).toContain('业务部')
    expect(names).not.toContain('readme.txt')
    for (const hidden of ['@thumbnail', '#recycle', '.Trash-1000', 'docker', 'lost+found', '迅雷下载', 'node_modules', '.git']) {
      expect(names).not.toContain(hidden)
    }
    const zb = dirs.find((d) => d.name === 'ZBJY')!
    expect(zb.relPath).toBe('ZBJY')
    expect(zb.fullPath).toContain(root)

    expect(() => listLocalNasDirs([root], '../')).toThrow()
    expect(() => listLocalNasDirs([root], 'ZBJY/../../etc')).toThrow()
  })

  it('listWebDavDirs 解析 PROPFIND XML 集合并携带 Basic Auth', async () => {
    let captured: { url: string; method?: string; headers?: Record<string, string> } | null = null
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>/dav/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
  <D:response><D:href>/dav/ZBJY/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
  <D:response><D:href>/dav/%E6%8E%A8%E5%B9%BF%E9%83%A8/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
  <D:response><D:href>/dav/@thumbnail/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
  <D:response><D:href>/dav/readme.txt</D:href><D:propstat><D:prop><D:resourcetype/></D:prop></D:propstat></D:response>
</D:multistatus>`
    const fetchImpl = (async (url: any, init: any) => {
      captured = { url: String(url), method: init?.method, headers: init?.headers }
      return new Response(xml, { status: 207, headers: { 'content-type': 'application/xml' } })
    }) as unknown as typeof fetch

    const dirs = await listWebDavDirs(
      { endpointUrl: 'http://nas.local/dav', user: 'alice', password: 'pw' },
      { fetchImpl },
    )
    expect(captured?.method).toBe('PROPFIND')
    expect(captured?.headers?.Depth).toBe('1')
    expect(captured?.headers?.Authorization).toBe(`Basic ${Buffer.from('alice:pw').toString('base64')}`)
    expect(dirs).toHaveLength(2)
    expect(dirs.map((d) => d.name).sort()).toEqual(['ZBJY', '推广部'].sort())
    expect(dirs.find((d) => d.name === 'ZBJY')?.relPath).toBe('ZBJY')
  })
})

// ==================== 2. 批量挂载 & PM-2 file_stats ====================

describe('V1.2 Wave2B：批量挂载空间与 PM-2 file_stats', () => {
  it('POST /api/spaces/batch 创建空间、绑定部门、加密远程密码并入队 space_scan', async () => {
    const { db, dataDir } = freshDb('tv-batch')
    const admin = makeUser(db, 'batch_admin', { isAdmin: 1 })
    const dept = createDepartment(db, {
      code: 'w2b_design',
      name: '设计部',
      enabledPlugins: ['kb_docs'],
      nasSpaceIds: [],
    })
    const { call } = makeRouteHarness(db, dataDir)

    const res = await call('POST', '/api/spaces/batch', {
      user: admin,
      body: {
        folders: [
          {
            name: 'ZBJY',
            code: 'zbjy',
            hostMountPath: '/mnt/nas_root/ZBJY',
            ingestMode: 'kb_only',
            departmentIds: [dept.id],
          },
          {
            name: '推广部共享',
            hostMountPath: '/mnt/nas_root/推广部',
            sourceType: 'smb',
            remoteHost: '192.168.1.10',
            remoteShare: 'share',
            remoteUser: 'admin',
            remotePass: 'top-secret-password',
            departmentIds: [dept.id],
          },
        ],
      },
    })
    expect(res.status).toBe(200)
    expect(res.data.spaces).toHaveLength(2)
    expect(JSON.stringify(res.data)).not.toContain('top-secret-password')
    expect(res.data.spaces[1].remote_pass_enc).toBeUndefined()
    expect(res.data.spaces[1].has_remote_pass).toBe(true)

    const smbSpace = db.prepare(`SELECT * FROM mount_spaces WHERE code = ?`).get('推广部共享') as any
    const key = getSecretKey(dataDir)
    expect(decryptSecret(smbSpace.remote_pass_enc, key)).toBe('top-secret-password')

    const deptRow = db.prepare(`SELECT nas_space_ids_json FROM departments WHERE id = ?`).get(dept.id) as any
    const ids = JSON.parse(deptRow.nas_space_ids_json)
    expect(ids).toContain(Number(res.data.spaces[0].id))
    expect(ids).toContain(Number(res.data.spaces[1].id))

    const jobs = listIngestJobs(db, { status: 'queued' })
    expect(jobs).toHaveLength(2)
    expect(jobs.every((j) => j.job_type === 'space_scan')).toBe(true)
  })

  it('GET /api/spaces 返回单次聚合的 file_stats', async () => {
    const { db, dataDir } = freshDb('tv-stats')
    const admin = makeUser(db, 'stats_admin', { isAdmin: 1 })
    const spaceId = createSpace(db, 'stats_space', '')
    const now = Date.now()
    const insert = db.prepare(
      `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size,
         content_hash, ocr_pages_used, status, error_msg, updated_at)
       VALUES (?, ?, '', ?, ?, 1, '', 0, ?, '', ?)`,
    )
    insert.run(spaceId, 'a.txt', 'txt', now, 'indexed', now)
    insert.run(spaceId, 'b.txt', 'txt', now, 'indexed', now)
    insert.run(spaceId, 'c.pdf', 'pdf', now, 'skipped', now)
    insert.run(spaceId, 'd.pdf', 'pdf', now, 'encrypted_skipped', now)
    insert.run(spaceId, 'e.pdf', 'pdf', now, 'ocr_capped', now)
    insert.run(spaceId, 'f.pdf', 'pdf', now, 'error', now)

    const { call } = makeRouteHarness(db, dataDir)
    const res = await call('GET', '/api/spaces', { user: admin })
    expect(res.status).toBe(200)
    const row = res.data.find((s: any) => Number(s.id) === spaceId)
    expect(row.file_stats).toEqual({
      total: 6,
      indexed: 2,
      skipped: 1,
      encrypted_skipped: 1,
      ocr_capped: 1,
      error: 1,
    })
  })
})

// ==================== 3. .dwg 元数据索引 & PM-4 parse_cache ====================

describe('V1.2 Wave2B：CAD .dwg 元数据索引与 parse_cache 瘦身', () => {
  it('.dwg 被扫描为 metadata-only indexed 条目，不读取二进制不 OCR', async () => {
    const { db, dataDir } = freshDb('tv-dwg')
    const root = makeTempDir('tv-dwg-root')
    writeFileAt(root, '项目图纸/ZBJY-办公楼施工图.dwg', Buffer.from('AC1027-BINARY_MARKER_SHOULD_NOT_APPEAR-9999'))
    const spaceId = createSpace(db, 'dwg_space', root)

    const result = await scanSpace(db, spaceId)
    expect(result.indexed).toBeGreaterThanOrEqual(1)

    const fileRow = db
      .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
      .get(spaceId, '项目图纸/ZBJY-办公楼施工图.dwg') as any
    expect(fileRow).toBeTruthy()
    expect(fileRow.status).toBe('indexed')
    expect(fileRow.file_ext).toBe('dwg')

    const doc = db
      .prepare(`SELECT * FROM kb_documents WHERE space_id = ? AND source_path = ?`)
      .get(spaceId, '项目图纸/ZBJY-办公楼施工图.dwg') as any
    expect(doc).toBeTruthy()
    expect(doc.category).toBe('工程图纸')
    expect(doc.title).toContain('ZBJY-办公楼施工图')
    expect(doc.content_md).toContain('项目图纸/ZBJY-办公楼施工图.dwg')
    expect(doc.content_md).toContain('DWG')
    expect(doc.content_md).not.toContain('BINARY_MARKER_SHOULD_NOT_APPEAR')
  })

  it('parse_cache.chunks_json 持久化时剥离 embedding，但返回结果仍带向量', async () => {
    const { db } = freshDb('tv-cache-slim')
    const md = '# 瘦身测试\n\n## 章节\n\n这是一段用于验证缓存剥离 embedding 的文本内容。'
    let calls = 0
    const embed = async (texts: string[]) => {
      calls++
      return texts.map(() => [0.25, 0.5, 0.75, 1])
    }
    const res = await parseBufferToMarkdown(Buffer.from(md, 'utf8'), {
      db,
      fileExt: 'md',
      relPath: 'slim.md',
      title: '瘦身测试',
      embed,
      embedModel: 'test-embed',
    })
    expect(res.status).toBe('indexed')
    expect(res.chunks.length).toBeGreaterThan(0)
    expect(res.chunks[0].embedding).toBeTruthy()
    expect(calls).toBe(1)

    const row = db.prepare(`SELECT chunks_json FROM parse_cache WHERE content_hash = ?`).get(res.contentHash) as any
    expect(row).toBeTruthy()
    const parsed = JSON.parse(row.chunks_json)
    expect(parsed.length).toBeGreaterThan(0)
    for (const ch of parsed) expect(ch.embedding).toBeNull()
  })
})

// ==================== 4. 批量导入与异步慢解析队列 ====================

describe('V1.2 Wave2B：import-batch 与异步 ingest_jobs 队列', () => {
  it('POST /api/kb/import-batch 快速入队多个文件，processNextIngestJob 异步处理', async () => {
    const { db, dataDir } = freshDb('tv-import')
    const admin = makeUser(db, 'import_admin', { isAdmin: 1 })
    const spaceId = createSpace(db, 'import_space', '')
    const { call } = makeRouteHarness(db, dataDir)

    const started = Date.now()
    const res = await call('POST', '/api/kb/import-batch', {
      user: admin,
      body: {
        spaceId,
        ingestMode: 'kb_only',
        files: [
          {
            originalName: '需求说明.txt',
            contentBase64: Buffer.from('第一份文件：项目需求说明与进度计划。', 'utf8').toString('base64'),
          },
          {
            originalName: '会议纪要.md',
            contentBase64: Buffer.from('# 会议纪要\n\n讨论并通过了项目验收方案。', 'utf8').toString('base64'),
          },
        ],
      },
    })
    expect(res.status).toBe(200)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(res.data.queued).toBe(2)
    expect(res.data.jobs).toHaveLength(2)
    expect(res.data.jobs.every((j: any) => j.status === 'queued' && j.job_type === 'blob_import')).toBe(true)

    const blobs = db.prepare(`SELECT * FROM file_blobs`).all() as any[]
    expect(blobs.length).toBeGreaterThanOrEqual(2)
    expect(blobs.some((b) => b.original_name === '需求说明.txt' && b.origin === 'upload')).toBe(true)

    const done1 = await processNextIngestJob(db, { dataDir })
    expect(done1?.status).toBe('done')
    const done2 = await processNextIngestJob(db, { dataDir })
    expect(done2?.status).toBe('done')
    const none = await processNextIngestJob(db, { dataDir })
    expect(none).toBeNull()

    const docs = db.prepare(`SELECT * FROM kb_documents WHERE space_id = ? ORDER BY id ASC`).all(spaceId) as any[]
    expect(docs.length).toBeGreaterThanOrEqual(2)
    expect(docs.some((d) => d.title.includes('需求说明'))).toBe(true)
    expect(docs.some((d) => d.title.includes('会议纪要'))).toBe(true)

    const stats = getIngestJobStats(db)
    expect(stats.done).toBe(2)
    expect(stats.queued).toBe(0)

    // 启动恢复：running 遗留任务回到 queued
    const stale = enqueueIngestJob(db, { job_type: 'blob_import', space_id: spaceId, created_by: 'x' })
    db.prepare(`UPDATE ingest_jobs SET status = 'running' WHERE id = ?`).run(stale.id)
    expect(recoverStaleRunningJobs(db)).toBe(1)
    expect((db.prepare(`SELECT status FROM ingest_jobs WHERE id = ?`).get(stale.id) as any).status).toBe('queued')
    db.prepare(`UPDATE ingest_jobs SET status = 'cancelled' WHERE id = ?`).run(stale.id)
  })

  it('大 PDF 先暂挂为 ocr_held，确认后以优先级 20 重新排队并完成', async () => {
    const { db, dataDir } = freshDb('tv-pdf-hold')
    const admin = makeUser(db, 'pdf_admin', { isAdmin: 1 })
    const spaceId = createSpace(db, 'pdf_space', '')
    const { call } = makeRouteHarness(db, dataDir)

    const pdf = buildPdf([
      'BT /F1 18 Tf 72 760 Td (Hello Contract 12345 Invoice Amount) Tj ET',
      'BT /F1 18 Tf 72 760 Td (Second Page Text) Tj ET',
    ])
    const res = await call('POST', '/api/kb/import-batch', {
      user: admin,
      body: {
        spaceId,
        files: [{ originalName: '大文件.pdf', contentBase64: pdf.toString('base64') }],
      },
    })
    expect(res.data.queued).toBe(1)
    const jobId = Number(res.data.jobs[0].id)

    const held = await processNextIngestJob(db, { dataDir, ocrHoldThreshold: 1 })
    expect(held?.id).toBe(jobId)
    expect(held?.status).toBe('ocr_held')
    expect(Number(held?.est_ocr_pages)).toBeGreaterThanOrEqual(2)

    const confirmed = confirmOcrJob(db, jobId)
    expect(confirmed?.status).toBe('queued')
    expect(Number(confirmed?.priority)).toBe(20)
    expect(String(confirmed?.version_label)).toContain('ocr_confirmed')

    const finished = await processNextIngestJob(db, { dataDir, ocrHoldThreshold: 1 })
    expect(finished?.status).toBe('done')
    expect(Number(finished?.result_doc_id)).toBeGreaterThan(0)
    const doc = db.prepare(`SELECT * FROM kb_documents WHERE id = ?`).get(Number(finished?.result_doc_id)) as any
    expect(doc).toBeTruthy()
    expect(doc.version_label || '').not.toContain('ocr_confirmed')
  })
})

// ==================== 5. 全局搜索 PM-5 ====================

describe('V1.2 Wave2B：GET /api/search 全局 Ctrl+K 搜索', () => {
  it('检索 .dwg / kb_documents / company_certs，默认只看最新版，includeHistorical=1 含历史，非财务隐藏合同', async () => {
    const { db, dataDir } = freshDb('tv-search')
    const admin = makeUser(db, 'search_admin', { isAdmin: 1 })
    const finance = makeUser(db, 'search_finance', { canViewFinance: 1 })
    const normal = makeUser(db, 'search_normal', { canViewFinance: 0 })
    const root = makeTempDir('tv-search-root')
    writeFileAt(root, '图纸/振邦大厦.dwg', Buffer.from('AC1027-binary'))
    const spaceId = createSpace(db, 'search_space', root)
    const scan = await scanSpace(db, spaceId)
    expect(scan.indexed).toBeGreaterThanOrEqual(1)

    // 普通知识文档
    const now = Date.now()
    const docInfo = db
      .prepare(
        `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date,
           content_md, content_hash, chunk_count, enabled, created_by, updated_at)
         VALUES (?, NULL, ?, '通用', ?, '2026-01-01', ?, ?, 0, 1, 'system', ?)`,
      )
      .run(spaceId, '振邦大厦施工方案', '振邦大厦施工方案.md', '# 振邦大厦施工方案\n\n包含幕墙与钢结构专项说明。', 'hash-doc-1', now)
    const docId = Number(docInfo.lastInsertRowid)

    // 企业证照：最新 + 历史
    const certLatest = db
      .prepare(
        `INSERT INTO company_certs (cert_name, cert_category, cert_no, holder_entity, status,
           version_group_id, version_label, is_latest, created_by, created_at)
         VALUES (?, '资质证书', 'CERT-2026', '振邦建业', 'active', 'grp-cert', '2026版', 1, 'system', ?)`,
      )
      .run('振邦建筑业资质证书', now)
    const certOld = db
      .prepare(
        `INSERT INTO company_certs (cert_name, cert_category, cert_no, holder_entity, status,
           version_group_id, version_label, is_latest, created_by, created_at)
         VALUES (?, '资质证书', 'CERT-2023', '振邦建业', 'expired', 'grp-cert', '2023版', 0, 'system', ?)`,
      )
      .run('振邦建筑业资质证书（旧版）', now - 1000)

    // 注册人员（脱敏）
    db.prepare(
      `INSERT INTO registered_staff (person_name, id_card_masked, specialty, cert_no, reg_unit, status,
         version_group_id, version_label, is_latest, created_by, created_at)
       VALUES ('张振邦', '110***********1234', '一级建造师', 'STAFF-001', '振邦建业', 'active', '', 'v1', 1, 'system', ?)`,
    ).run(now)

    // 合同（仅财务可见）
    db.prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
         sign_date, status, created_by, created_at)
       VALUES ('HT-ZB-001', '振邦客户', '振邦大厦项目', '振邦建业', 1000000, '2026-01-01', 'active', 'system', ?)`,
    ).run(now)

    const { call } = makeRouteHarness(db, dataDir)

    // 默认搜索：.dwg + 知识文档 + 最新证照，不应含旧版证照
    const res = await call('GET', '/api/search', { user: admin, query: { q: '振邦', limit: '50' } })
    expect(res.status).toBe(200)
    const items: any[] = res.data.items
    expect(res.data.total).toBe(items.length)
    const kinds = items.map((i) => i.kind)
    expect(kinds).toContain('kb_doc')
    expect(kinds).toContain('company_cert')
    expect(kinds).toContain('registered_staff')
    expect(kinds).toContain('contract')
    expect(items.some((i) => i.kind === 'kb_doc' && i.title.includes('振邦大厦'))).toBe(true)
    expect(items.some((i) => i.kind === 'kb_doc' && i.title.includes('振邦大厦施工方案'))).toBe(true)
    expect(items.some((i) => i.kind === 'company_cert' && i.id === Number(certLatest.lastInsertRowid))).toBe(true)
    expect(items.some((i) => i.kind === 'company_cert' && i.id === Number(certOld.lastInsertRowid))).toBe(false)
    expect(items.some((i) => i.kind === 'kb_doc' && i.id === docId)).toBe(true)
    // 统一字段齐全（且不完全返回脱敏 ID 之外的敏感字段）
    for (const item of items) {
      expect(typeof item.kind).toBe('string')
      expect(typeof item.id).toBe('number')
      expect(typeof item.title).toBe('string')
      expect(typeof item.subtitle).toBe('string')
      expect(typeof item.isLatest).toBe('boolean')
      expect(typeof item.sourceRef).toBe('string')
      expect(typeof item.route).toBe('string')
      expect(typeof item.updatedAt).toBe('number')
      expect(item).not.toHaveProperty('id_card')
    }

    // includeHistorical=1 包含历史证照
    const hist = await call('GET', '/api/search', {
      user: admin,
      query: { q: '振邦', includeHistorical: '1', limit: '50' },
    })
    const histItems: any[] = hist.data.items
    expect(histItems.some((i) => i.kind === 'company_cert' && i.id === Number(certOld.lastInsertRowid))).toBe(true)
    expect(hist.data.total).toBeGreaterThanOrEqual(res.data.total + 1)

    // 非财务用户看不到合同，但财务用户可见
    const normalRes = await call('GET', '/api/search', { user: normal, query: { q: '振邦', limit: '50' } })
    expect(normalRes.data.items.some((i: any) => i.kind === 'contract')).toBe(false)
    const financeRes = await call('GET', '/api/search', { user: finance, query: { q: '振邦', limit: '50' } })
    expect(financeRes.data.items.some((i: any) => i.kind === 'contract')).toBe(true)

    // 空查询
    const empty = await call('GET', '/api/search', { user: admin })
    expect(empty.data).toEqual({ items: [], total: 0 })
  })
})
