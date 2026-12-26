import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/ledger/db.js'
import { collectArchiveEntries } from '../src/ingest-fs/archive.js'
import { getScanProgress, scanSpace } from '../src/ingest-fs/scanner.js'
import { enqueueIngestJob, resetStuckRunningJobs } from '../src/ingest-fs/job-queue.js'
import {
  autoTagFiles,
  classifyFileTags,
  createCustomTag,
  listAllTags,
  MISC_TAG_CODE,
  PENDING_TAG_CODE,
  setFileTags,
} from '../src/ledger/file-tagger.js'
import { createDepartment, setDepartmentUsers } from '../src/departments/service.js'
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
  delete process.env.TV_SKIP_ARCHIVE_SCAN
  delete process.env.TV_MAX_ARCHIVE_SCAN_MB
  delete process.env.TV_MAX_FILE_SCAN_MB
  while (tempFiles.length) {
    try {
      unlinkSync(tempFiles.pop()!)
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    try {
      rmdirSync(tempDirs.pop()!)
    } catch {
      /* ignore */
    }
  }
})

function seedUser(
  db: ReturnType<typeof openDatabase>,
  username: string,
  perms: Partial<{ is_admin: number; can_view_finance: number; can_edit_ledger: number; can_manage_kb: number }> = {},
): { id: number; cookie: string } {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1, 0, ?)`,
    )
    .run(
      username,
      username,
      hashPassword('Pass1234!'),
      perms.is_admin ?? 0,
      perms.can_view_finance ?? 0,
      perms.can_edit_ledger ?? 1,
      perms.can_manage_kb ?? 1,
      Date.now(),
    )
  const id = Number(info.lastInsertRowid)
  return { id, cookie: `${SESSION_COOKIE_NAME}=${createSession(db, id).token}` }
}

async function req(
  server: import('node:http').Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; headers: Headers; json: any }> {
  const addr = server.address() as { port: number }
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const ct = res.headers.get('content-type') ?? ''
  const json = ct.includes('application/json') ? await res.json().catch(() => ({})) : null
  return { status: res.status, headers: res.headers, json }
}

describe('Phase 5: OOM 防护 + 性能缓存 + 多标签虚拟分类 + 文件反向关联', () => {
  it('collectArchiveEntries 超出 maxOuterBytes 直接跳过，scanner 在 TV_SKIP_ARCHIVE_SCAN=1 时不解压大压缩包', async () => {
    const dir = makeTmpDir('tv-p5-arch-')
    const fakeZip = join(dir, 'huge.zip')
    writeFileSync(fakeZip, Buffer.alloc(4096, 0x41))
    tempFiles.push(fakeZip)

    const skipped = await collectArchiveEntries(fakeZip, 'huge.zip', { maxOuterBytes: 1024 })
    expect(skipped.files).toEqual([])
    expect(skipped.skippedReasons[0]).toContain('ARCHIVE_TOO_LARGE')

    const db = openDatabase(':memory:')
    const spId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('s_p5', '测试空间', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(dir, Date.now()).lastInsertRowid,
    )
    process.env.TV_SKIP_ARCHIVE_SCAN = '1'
    const res = await scanSpace(db, spId)
    expect(res.skipped).toBeGreaterThanOrEqual(1)
    const row = db.prepare(`SELECT status, error_msg FROM indexed_files WHERE space_id = ? AND rel_path = 'huge.zip'`).get(spId) as any
    expect(row.status).toBe('skipped')
    expect(String(row.error_msg)).toContain('跳过压缩包扫描')
    db.close()
  })

  it('并发调用 scanSpace 同一空间时自动合并为单次执行，进度不会翻倍超过 total', async () => {
    const dir = makeTmpDir('tv-p5-mutex-')
    for (let i = 0; i < 4; i++) {
      const p = join(dir, `f${i}.txt`)
      writeFileSync(p, `文档内容 ${i}`, 'utf8')
      tempFiles.push(p)
    }
    const db = openDatabase(':memory:')
    const spId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('s_mtx', '并发测试空间', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(dir, Date.now()).lastInsertRowid,
    )
    const [r1, r2] = await Promise.all([scanSpace(db, spId), scanSpace(db, spId)])
    expect(r1).toEqual(r2)
    expect(r1.processed).toBe(4)
    const prog = getScanProgress()
    expect(prog.processed).toBeLessThanOrEqual(prog.total)
    expect(prog.processed).toBe(4)
    expect(prog.total).toBe(4)
    db.close()
  })

  it('resetStuckRunningJobs 毒丸任务熔断：首次崩溃自愈重排，二次连续崩溃中止为 failed 防止重启循环', () => {
    const db = openDatabase(':memory:')
    const job = enqueueIngestJob(db, { job_type: 'space_scan', space_id: 1, created_by: 'sys' })
    db.prepare(`UPDATE ingest_jobs SET status = 'running', crash_retries = 0 WHERE id = ?`).run(job.id)

    expect(resetStuckRunningJobs(db)).toBe(1)
    const after1 = db.prepare(`SELECT status, crash_retries FROM ingest_jobs WHERE id = ?`).get(job.id) as any
    expect(after1.status).toBe('queued')
    expect(after1.crash_retries).toBe(1)

    // 模拟再次启动运行并又一次崩溃
    db.prepare(`UPDATE ingest_jobs SET status = 'running' WHERE id = ?`).run(job.id)
    expect(resetStuckRunningJobs(db)).toBe(1)
    const after2 = db.prepare(`SELECT status, error_msg FROM ingest_jobs WHERE id = ?`).get(job.id) as any
    expect(after2.status).toBe('failed')
    expect(String(after2.error_msg)).toContain('防止重启循环')
    db.close()
  })

  it('GET / 支持 gzip 压缩与 ETag 304 缓存命中', async () => {
    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p5-http-')
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const r1 = await req(server, 'GET', '/', { 'Accept-Encoding': 'gzip' })
      expect(r1.status).toBe(200)
      const etag = r1.headers.get('etag')
      expect(etag).toBeTruthy()
      expect(r1.headers.get('cache-control')).toContain('no-cache')

      const r2 = await req(server, 'GET', '/', { 'Accept-Encoding': 'gzip', 'If-None-Match': etag! })
      expect(r2.status).toBe(304)
    } finally {
      server.close()
      db.close()
    }
  })

  it('虚拟多标签自动判断（一文件多标签 + 待确认 + 自定义标签 + 人工锁定）与反向关联权限隔离', async () => {
    const db = openDatabase(':memory:')
    const dataDir = makeTmpDir('tv-p5-tags-')
    const now = Date.now()
    expect(listAllTags(db).length).toBe(21) // 20 业务标签 + 其他杂类

    // 多标签命中
    const multi = classifyFileTags({ title: '某医院设计委外分包合同及发票.pdf' })
    expect(multi.needsReview).toBe(false)
    const codes = multi.tags.map((t) => t.tag_code)
    expect(codes).toContain('contracts')
    expect(codes).toContain('invoices')
    expect(codes).toContain('design_vendors')

    // 拿不准 -> 待人工确认
    const unsure = classifyFileTags({ title: 'IMG_20261226_001.jpg' })
    expect(unsure.needsReview).toBe(true)
    expect(unsure.tags).toEqual([])

    const dept = createDepartment(db, { code: 'p5_dept', name: '综合验证部', enabledPlugins: ['kb_docs', 'company_certs'] }, now)
    const finUser = seedUser(db, 'fin_p5', { can_view_finance: 1, can_edit_ledger: 1, can_manage_kb: 1 })
    const plainUser = seedUser(db, 'plain_p5', { can_view_finance: 0, can_edit_ledger: 0, can_manage_kb: 0 })
    setDepartmentUsers(db, dept.id, [{ userId: finUser.id, role: 'lead' }, { userId: plainUser.id, role: 'read' }])

    const spId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, department_id, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('nas_p5', '综合盘', ?, '', '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(dept.id, now).lastInsertRowid,
    )
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(finUser.id, spId)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(plainUser.id, spId)

    db.prepare(
      `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
       VALUES (?, '合同/委外分包合同及发票.pdf', '', 'pdf', ?, 1024, 'hx1', 0, 'indexed', '', ?),
              (?, '杂项/IMG_20261226_001.jpg', '', 'jpg', ?, 512, 'hx2', 0, 'indexed', '', ?)`,
    ).run(spId, now, now, spId, now, now)

    // 写入关联业务记录：一张发票引用该 PDF
    db.prepare(
      `INSERT INTO invoices (invoice_no, buyer_name, amount, issue_date, status, source_ref, created_by, created_at)
       VALUES ('FP-P5-001', '示例客户', 8800, '2026-12-26', 'valid', ?, 'fin_p5', ?)`,
    ).run(`nas:${spId}:合同/委外分包合同及发票.pdf`, now)

    const stat = autoTagFiles(db, { deptId: dept.id })
    expect(stat.scanned).toBe(2)
    expect(stat.tagged).toBe(1)
    expect(stat.multiTagged).toBe(1)
    expect(stat.pendingReview).toBe(1)

    const pending = db.prepare(`SELECT source_ref FROM file_tags WHERE tag_code = ?`).all(PENDING_TAG_CODE) as any[]
    expect(pending.length).toBe(1)

    // 人工新建自定义标签并确认，再重跑 autoTagFiles 不覆盖人工结果
    const newTag = createCustomTag(db, { name: '竣工备案' }, 'fin_p5', now)
    setFileTags(db, {
      sourceRef: `nas:${spId}:杂项/IMG_20261226_001.jpg`,
      title: 'IMG_20261226_001.jpg',
      spaceId: spId,
      departmentId: dept.id,
      tagCodes: [newTag.code, MISC_TAG_CODE],
      username: 'fin_p5',
      now,
    })
    const stat2 = autoTagFiles(db, { deptId: dept.id })
    expect(stat2.skippedManual).toBe(1)
    expect(stat2.pendingReview).toBe(0)

    const { server } = createApp({ db, dataDir, nowMs: () => now })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const refEnc = encodeURIComponent(`nas:${spId}:合同/委外分包合同及发票.pdf`)
      const finRel = await req(server, 'GET', `/api/files/relations?source_ref=${refEnc}`, { Cookie: finUser.cookie })
      expect(finRel.status).toBe(200)
      expect(finRel.json.data.relations.some((r: any) => r.type === 'invoice')).toBe(true)
      expect(finRel.json.data.tags.length).toBeGreaterThanOrEqual(3)

      // 无财务权限的用户看不到发票反向关联（零感知隔离）
      const plainRel = await req(server, 'GET', `/api/files/relations?source_ref=${refEnc}`, { Cookie: plainUser.cookie })
      expect(plainRel.status).toBe(200)
      expect(plainRel.json.data.relations.some((r: any) => r.type === 'invoice')).toBe(false)

      // 看板支持按多标签筛选
      const board = await req(server, 'GET', `/api/departments/${dept.id}/board?tag=invoices`, { Cookie: finUser.cookie })
      expect(board.status).toBe(200)
      expect(board.json.data.total).toBe(1)
    } finally {
      server.close()
      db.close()
    }
  })
})
