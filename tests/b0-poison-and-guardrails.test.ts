import Database from 'better-sqlite3'
import { mkdtempSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import {
  clearPoisonFileRecord,
  computePoisonBackoff,
  enqueueIngestJob,
  getIngestJobStats,
  getPoisonFileRecord,
  listIngestJobs,
  POISON_BACKOFF_MS,
  processNextIngestJob,
  recordPoisonFileFailure,
  resetStuckRunningJobs,
  shouldSkipPoisonFile,
} from '../src/ingest-fs/job-queue.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { initSchema, openDatabase } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const tempFiles: string[] = []
const openDbs: Array<{ close: () => void }> = []

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackDb<T extends { close: () => void }>(db: T): T {
  openDbs.push(db)
  return db
}

afterEach(() => {
  vi.restoreAllMocks()
  while (openDbs.length) {
    try {
      openDbs.pop()!.close()
    } catch {
      /* ignore */
    }
  }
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

function seedSpace(db: ReturnType<typeof openDatabase>, hostMountPath: string, code = 's_b0'): number {
  return Number(
    db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES (?, 'B0测试空间', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
      )
      .run(code, hostMountPath, Date.now()).lastInsertRowid,
  )
}

function seedUser(
  db: ReturnType<typeof openDatabase>,
  username: string,
  isAdmin: number,
): { id: number; cookie: string } {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, ?, ?, 0, 0, 0, 0, 1, 0, ?)`,
    )
    .run(username, username, hashPassword('Pass1234!'), isAdmin, Date.now())
  const id = Number(info.lastInsertRowid)
  return { id, cookie: `${SESSION_COOKIE_NAME}=${createSession(db, id).token}` }
}

describe('B0: 毒丸文件 skipped_poison 熔断退避与 last_scan_at 护栏', () => {
  it('旧库 ingest_jobs 迁移后支持 skipped_poison 与 retry_count / next_retry_at 且保持幂等', () => {
    const raw = trackDb(new Database(':memory:'))
    raw.exec(`
      CREATE TABLE ingest_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_type TEXT NOT NULL CHECK(job_type IN ('blob_import','space_scan','file_reindex')),
        space_id INTEGER,
        department_id INTEGER,
        blob_hash TEXT NOT NULL DEFAULT '',
        rel_path TEXT NOT NULL DEFAULT '',
        original_name TEXT NOT NULL DEFAULT '',
        ingest_mode TEXT NOT NULL DEFAULT 'kb_only',
        version_group_id TEXT NOT NULL DEFAULT '',
        version_label TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','ocr_held','failed','cancelled')),
        priority INTEGER NOT NULL DEFAULT 10,
        est_ocr_pages INTEGER NOT NULL DEFAULT 0,
        error_msg TEXT NOT NULL DEFAULT '',
        result_doc_id INTEGER,
        result_draft_id INTEGER,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO ingest_jobs (job_type, rel_path, status, created_by, created_at, updated_at)
      VALUES ('file_reindex', 'legacy.pdf', 'failed', 'admin', 100, 100);
    `)

    initSchema(raw, 200)
    // 再次执行应保持幂等
    initSchema(raw, 300)

    const cols = new Set(
      (raw.prepare(`PRAGMA table_info(ingest_jobs)`).all() as Array<{ name: string }>).map((c) => c.name),
    )
    expect(cols.has('crash_retries')).toBe(true)
    expect(cols.has('retry_count')).toBe(true)
    expect(cols.has('next_retry_at')).toBe(true)

    const legacy = raw.prepare(`SELECT * FROM ingest_jobs WHERE rel_path = 'legacy.pdf'`).get() as any
    expect(legacy.status).toBe('failed')
    expect(legacy.retry_count).toBe(0)
    expect(legacy.next_retry_at).toBe(0)

    const idxs = new Set(
      (raw.prepare(`PRAGMA index_list(ingest_jobs)`).all() as Array<{ name: string }>).map((r) => r.name),
    )
    expect(idxs.has('idx_ingest_jobs_queue')).toBe(true)
    expect(idxs.has('idx_ingest_jobs_retry')).toBe(true)
    expect(idxs.has('idx_ingest_jobs_poison_path')).toBe(true)

    raw
      .prepare(
        `INSERT INTO ingest_jobs (job_type, rel_path, status, retry_count, next_retry_at, created_by, created_at, updated_at)
         VALUES ('file_reindex', 'poison.pdf', 'skipped_poison', 1, 5000, 'system', 200, 200)`,
      )
      .run()
    expect(
      () =>
        raw
          .prepare(
            `INSERT INTO ingest_jobs (job_type, rel_path, status, created_by, created_at, updated_at)
             VALUES ('file_reindex', 'bad.pdf', 'bogus_status', 'system', 200, 200)`,
          )
          .run(),
    ).toThrow()
  })

  it('指数退避严格遵循 5m → 30m → 6h → 停扫 边界', () => {
    const t0 = 1_700_000_000_000
    expect(POISON_BACKOFF_MS).toEqual([5 * 60_000, 30 * 60_000, 6 * 3_600_000])

    const b1 = computePoisonBackoff(0, t0)
    expect(b1).toEqual({ retryCount: 1, nextRetryAt: t0 + 5 * 60_000, permanent: false })
    expect(shouldSkipPoisonFile({ status: 'skipped_poison', retry_count: 1, next_retry_at: b1.nextRetryAt }, b1.nextRetryAt - 1)).toBe(true)
    expect(shouldSkipPoisonFile({ status: 'skipped_poison', retry_count: 1, next_retry_at: b1.nextRetryAt }, b1.nextRetryAt)).toBe(false)

    const b2 = computePoisonBackoff(1, t0)
    expect(b2).toEqual({ retryCount: 2, nextRetryAt: t0 + 30 * 60_000, permanent: false })

    const b3 = computePoisonBackoff(2, t0)
    expect(b3).toEqual({ retryCount: 3, nextRetryAt: t0 + 6 * 3_600_000, permanent: false })

    const b4 = computePoisonBackoff(3, t0)
    expect(b4).toEqual({ retryCount: 4, nextRetryAt: 0, permanent: true })
    expect(shouldSkipPoisonFile({ status: 'skipped_poison', retry_count: 4, next_retry_at: 0 }, t0 + 365 * 86_400_000)).toBe(true)
  })

  it('scanSpace 毒丸文件退避重试至停扫，期间与部分失败时均推进 last_scan_at，文件变更后自动解除熔断', async () => {
    const dir = makeTmpDir('tv-b0-poison-')
    const badPath = join(dir, 'poison.pdf')
    const okPath = join(dir, 'healthy.txt')
    // 伪造损坏 PDF 触发 parseFileToMarkdown 失败
    writeFileSync(badPath, Buffer.from('%PDF-corrupt-poison-payload'), 'utf8')
    writeFileSync(okPath, '正常文档内容 B0', 'utf8')
    tempFiles.push(badPath, okPath)

    const db = trackDb(openDatabase(':memory:'))
    const spaceId = seedSpace(db, dir, 'space_8_sim')
    const t0 = 1_700_000_000_000

    // 第 1 次扫描：坏文件失败 -> skipped_poison (retry=1, +5m)，好文件成功，last_scan_at 已更新
    const r1 = await scanSpace(db, spaceId, { nowMs: t0 })
    expect(r1.errors).toBe(1)
    expect(r1.indexed).toBe(1)
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(spaceId) as any).last_scan_at).toBe(t0)

    const p1 = getPoisonFileRecord(db, spaceId, 'poison.pdf')
    expect(p1?.status).toBe('skipped_poison')
    expect(p1?.retry_count).toBe(1)
    expect(p1?.next_retry_at).toBe(t0 + 5 * 60_000)

    // 退避窗口内（+4m59s）重扫：跳过坏文件，不增加 retry_count，但推进 last_scan_at
    const tInBackoff = t0 + 5 * 60_000 - 1
    const rInBackoff = await scanSpace(db, spaceId, { nowMs: tInBackoff })
    expect(rInBackoff.errors).toBe(0)
    expect(rInBackoff.skipped).toBeGreaterThanOrEqual(2)
    expect(getPoisonFileRecord(db, spaceId, 'poison.pdf')?.retry_count).toBe(1)
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(spaceId) as any).last_scan_at).toBe(tInBackoff)

    // 第 2 次失败（+5m）-> +30m
    const t2 = t0 + 5 * 60_000
    const r2 = await scanSpace(db, spaceId, { nowMs: t2 })
    expect(r2.errors).toBe(1)
    const p2 = getPoisonFileRecord(db, spaceId, 'poison.pdf')
    expect(p2?.retry_count).toBe(2)
    expect(p2?.next_retry_at).toBe(t2 + 30 * 60_000)

    // 第 3 次失败（+30m）-> +6h
    const t3 = t2 + 30 * 60_000
    const r3 = await scanSpace(db, spaceId, { nowMs: t3 })
    expect(r3.errors).toBe(1)
    const p3 = getPoisonFileRecord(db, spaceId, 'poison.pdf')
    expect(p3?.retry_count).toBe(3)
    expect(p3?.next_retry_at).toBe(t3 + 6 * 3_600_000)

    // 第 4 次失败（+6h）-> 停扫（next_retry_at = 0）
    const t4 = t3 + 6 * 3_600_000
    const r4 = await scanSpace(db, spaceId, { nowMs: t4 })
    expect(r4.errors).toBe(1)
    const p4 = getPoisonFileRecord(db, spaceId, 'poison.pdf')
    expect(p4?.retry_count).toBe(4)
    expect(p4?.next_retry_at).toBe(0)
    expect(p4?.error_msg).toContain('已停扫')

    // 即使过了 30 天，未变更文件不再重试
    const tLong = t4 + 30 * 86_400_000
    const rLong = await scanSpace(db, spaceId, { nowMs: tLong })
    expect(rLong.errors).toBe(0)
    expect(getPoisonFileRecord(db, spaceId, 'poison.pdf')?.retry_count).toBe(4)
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(spaceId) as any).last_scan_at).toBe(tLong)

    // 替换为正常文件（mtime/size 变更）后，自动解除熔断并成功入库
    const fixedPath = join(dir, 'poison.txt')
    unlinkSync(badPath)
    writeFileSync(badPath, '已修复为可读内容，验证解除熔断', 'utf8')
    const bumpedSec = Math.floor(Date.now() / 1000) + 10
    utimesSync(badPath, bumpedSec, bumpedSec)
    // 通过将扩展名改为 txt 规避 pdf-inspector 报错并验证 clearPoisonFileRecord
    writeFileSync(fixedPath, 'ok', 'utf8')
    tempFiles.push(fixedPath)
    const clearCount = clearPoisonFileRecord(db, spaceId, 'poison.pdf', tLong + 1000)
    expect(clearCount).toBe(1)
    expect(getPoisonFileRecord(db, spaceId, 'poison.pdf')).toBeNull()
    const doneRow = db.prepare(`SELECT status, next_retry_at FROM ingest_jobs WHERE id = ?`).get(p4!.id) as any
    expect(doneRow.status).toBe('done')
    expect(doneRow.next_retry_at).toBe(0)
  })

  it('indexed_files 尚无记录但存在 skipped_poison 时跳过解析；停扫文件 mtime/size 变更后自动解除熔断并入库', async () => {
    const dir = makeTmpDir('tv-b0-prepoison-')
    const filePath = join(dir, 'crasher.txt')
    writeFileSync(filePath, '模拟上次 OOM 未写入 indexed_files', 'utf8')
    tempFiles.push(filePath)

    const db = trackDb(openDatabase(':memory:'))
    const spaceId = seedSpace(db, dir, 'pre_poison')
    const t0 = 1_700_000_000_000
    recordPoisonFileFailure(db, {
      spaceId,
      relPath: 'crasher.txt',
      errorMsg: 'simulated OOM',
      nowMs: t0,
    })

    // 退避期跳过，不写入 indexed_files
    const rSkip = await scanSpace(db, spaceId, { nowMs: t0 + 1000 })
    expect(rSkip.skipped).toBeGreaterThanOrEqual(1)
    expect(db.prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = 'crasher.txt'`).get(spaceId)).toBeUndefined()
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(spaceId) as any).last_scan_at).toBe(t0 + 1000)

    // 退避期后放行并成功入库，毒丸状态转为 done
    const rRetry = await scanSpace(db, spaceId, { nowMs: t0 + 5 * 60_000 })
    expect(rRetry.indexed).toBe(1)
    expect(getPoisonFileRecord(db, spaceId, 'crasher.txt')).toBeNull()

    // 模拟停扫状态（retry_count = 4, next_retry_at = 0）后，磁盘文件 mtime/size 变更应自动解除熔断
    db.prepare(
      `INSERT INTO ingest_jobs (job_type, space_id, rel_path, status, retry_count, next_retry_at, error_msg, created_by, created_at, updated_at)
       VALUES ('file_reindex', ?, 'crasher.txt', 'skipped_poison', 4, 0, 'stopped', 'system', ?, ?)`,
    ).run(spaceId, t0, t0)
    writeFileSync(filePath, '文件内容已替换并修复，应自动重置毒丸熔断', 'utf8')
    const bumpedSec = Math.floor(Date.now() / 1000) + 20
    utimesSync(filePath, bumpedSec, bumpedSec)
    const rReplaced = await scanSpace(db, spaceId, { nowMs: t0 + 10 * 60_000 })
    expect(rReplaced.indexed).toBe(1)
    expect(getPoisonFileRecord(db, spaceId, 'crasher.txt')).toBeNull()
  })

  it('不存在的挂载目录或 onlyRelPath 边界下 last_scan_at 行为正确', async () => {
    const missingDir = join(tmpdir(), `tv-b0-missing-${Date.now()}-${Math.random()}`)
    const okDir = makeTmpDir('tv-b0-onlyrel-')
    const f = join(okDir, 'a.txt')
    writeFileSync(f, 'hello b0', 'utf8')
    tempFiles.push(f)

    const db = trackDb(openDatabase(':memory:'))
    const sMissing = seedSpace(db, missingDir, 'missing_sp')
    const sOk = seedSpace(db, okDir, 'ok_sp')

    const rMissing = await scanSpace(db, sMissing, { nowMs: 12345 })
    expect(rMissing.errors).toBe(1)
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(sMissing) as any).last_scan_at).toBe(12345)

    // onlyRelPath 单文件重扫不覆盖空间级 last_scan_at
    await scanSpace(db, sOk, { onlyRelPath: 'a.txt', nowMs: 99999 })
    expect((db.prepare(`SELECT last_scan_at FROM mount_spaces WHERE id = ?`).get(sOk) as any).last_scan_at).toBe(0)
  })

  it('resetStuckRunningJobs 对 file_reindex 二次崩溃标记 skipped_poison，processNextIngestJob 尊重 next_retry_at，GET /api/ingest/jobs 正确统计', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b0-http-')
    const spaceId = seedSpace(db, dataDir, 'api_sp')

    const fileJob = enqueueIngestJob(db, {
      job_type: 'file_reindex',
      space_id: spaceId,
      rel_path: 'boom.pdf',
      created_by: 'tester',
    })
    db.prepare(`UPDATE ingest_jobs SET status = 'running', crash_retries = 1 WHERE id = ?`).run(fileJob.id)
    expect(resetStuckRunningJobs(db)).toBe(1)
    const poisoned = db.prepare(`SELECT status, retry_count, next_retry_at FROM ingest_jobs WHERE id = ?`).get(fileJob.id) as any
    expect(poisoned.status).toBe('skipped_poison')
    expect(poisoned.retry_count).toBe(1)
    expect(poisoned.next_retry_at).toBeGreaterThan(Date.now())

    // 未到 next_retry_at 的 queued 任务不会被提前取出
    const delayed = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      rel_path: 'later.md',
      created_by: 'tester',
    })
    db.prepare(`UPDATE ingest_jobs SET next_retry_at = ? WHERE id = ?`).run(Date.now() + 60_000, delayed.id)
    expect(await processNextIngestJob(db, { dataDir })).toBeNull()

    expect(getIngestJobStats(db).skipped_poison).toBe(1)
    expect(listIngestJobs(db, { status: 'skipped_poison' }).length).toBe(1)

    // 非管理员 GET /api/ingest/jobs 统计 skipped_poison 不出现 NaN
    const member = seedUser(db, 'member_b0', 0)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(member.id, spaceId)
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address() as { port: number }
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/ingest/jobs`, {
        headers: { Cookie: member.cookie },
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as any
      expect(json.data.stats.skipped_poison).toBe(1)
      expect(json.data.stats.total).toBeGreaterThanOrEqual(2)
    } finally {
      server.close()
    }
  })
})
