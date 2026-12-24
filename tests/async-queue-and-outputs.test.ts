import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  enqueueIngestJob,
  listIngestJobs,
  resetStuckRunningJobs,
  sanitizeError,
  startIngestJobLoop,
} from '../src/ingest-fs/job-queue.js'
import { searchFts } from '../src/kb/db.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { resolveBlobPath, sha256Buffer } from '../src/perf/stream-blob.js'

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

function createSpace(db: Db, code: string, hostMountPath = ''): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at, source_type)
       VALUES (?, ?, ?, '', 'kb_only', 'contract,invoice,payment,quote,expiration', 0, 1, 0, ?, 'local')`,
    )
    .run(code, code, hostMountPath, Date.now())
  return Number(info.lastInsertRowid)
}

function putBlob(dataDir: string, content: string): { hash: string; buffer: Buffer } {
  const buffer = Buffer.from(content, 'utf8')
  const hash = sha256Buffer(buffer)
  const blobPath = resolveBlobPath(dataDir, hash)
  mkdirSync(join(dataDir, 'blobs', hash.slice(0, 2)), { recursive: true })
  writeFileSync(blobPath, buffer)
  return { hash, buffer }
}

function getJob(db: Db, id: number): any {
  return db.prepare(`SELECT * FROM ingest_jobs WHERE id = ?`).get(id)
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (cond()) return
    if (Date.now() - started > timeoutMs) throw new Error('测试等待超时')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

// ==================== 1. 孤儿任务自愈 ====================

describe('job-queue：孤儿 running 任务自愈', () => {
  it('startIngestJobLoop 首步将遗留 running 重置为 queued 并自动完成建索引', async () => {
    const { db, dataDir } = freshDb('tv-jq-orphan')
    const spaceId = createSpace(db, 'orphan_space')
    const content = '# 孤儿任务自愈\n\n遗留 running 任务应自动恢复并完成索引。'
    const { hash } = putBlob(dataDir, content)

    const created = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: hash,
      rel_path: 'orphan.md',
      original_name: 'orphan.md',
      version_group_id: 'orphan-group',
      created_by: 'tester',
    })
    // 模拟异常退出遗留的 running 行
    db.prepare(`UPDATE ingest_jobs SET status = 'running', updated_at = 1 WHERE id = ?`).run(created.id)
    expect(getJob(db, created.id).status).toBe('running')

    const stop = startIngestJobLoop(db, { dataDir, intervalMs: 60_000 })
    try {
      await waitFor(() => getJob(db, created.id)?.status === 'done')
      const job = getJob(db, created.id)
      expect(job.status).toBe('done')
      expect(Number(job.result_doc_id)).toBeGreaterThan(0)

      const doc = db
        .prepare(`SELECT * FROM kb_documents WHERE id = ?`)
        .get(Number(job.result_doc_id)) as any
      expect(doc).toBeTruthy()
      expect(doc.content_md).toContain('遗留 running 任务应自动恢复')
      expect(doc.is_latest).toBe(1)

      const hits = searchFts(db, '遗留', [spaceId], 10)
      expect(hits.length).toBeGreaterThan(0)
    } finally {
      stop()
    }
  })

  it('resetStuckRunningJobs 只重置 running 行并返回受影响行数', () => {
    const { db } = freshDb('tv-jq-reset')
    const spaceId = createSpace(db, 'reset_space')
    const j1 = enqueueIngestJob(db, { job_type: 'space_scan', space_id: spaceId, created_by: 't' })
    const j2 = enqueueIngestJob(db, { job_type: 'space_scan', space_id: spaceId, created_by: 't' })
    db.prepare(`UPDATE ingest_jobs SET status = 'running', error_msg = 'old' WHERE id = ?`).run(j1.id)
    db.prepare(`UPDATE ingest_jobs SET status = 'done' WHERE id = ?`).run(j2.id)
    expect(resetStuckRunningJobs(db)).toBe(1)
    expect(getJob(db, j1.id).status).toBe('queued')
    expect(getJob(db, j1.id).error_msg).toBe('')
    expect(getJob(db, j2.id).status).toBe('done')
  })
})

// ==================== 2. 并发竞态 / 陈旧结果丢弃 + 自动续跑 ====================

describe('job-queue：dirtySet 双阶段快照校验与陈旧结果丢弃', () => {
  it('在途任务被同目标新任务取代时丢弃旧结果，最新内容保留并自动续跑', async () => {
    const { db, dataDir } = freshDb('tv-jq-race')
    const spaceId = createSpace(db, 'race_space')
    const v1 = putBlob(dataDir, '# 竞态文档\n\n## 正文\n\n旧版内容不应写入知识库。')
    const v2 = putBlob(dataDir, '# 竞态文档\n\n## 正文\n\n新版内容必须成为唯一最新文档。')

    let releaseFirst: () => void = () => {}
    const firstEmbedGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStartedResolve: () => void = () => {}
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve
    })
    let embedCalls = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls++
      if (embedCalls === 1) {
        firstStartedResolve()
        await firstEmbedGate
      }
      return texts.map(() => [1, 0, 0, 0])
    }

    const job1 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: v1.hash,
      rel_path: 'race.md',
      original_name: 'race.md',
      version_group_id: 'race-group',
      version_label: 'v1',
      created_by: 'tester',
    })

    const stop = startIngestJobLoop(db, {
      dataDir,
      intervalMs: 60_000,
      parserOptions: { embed },
    })
    try {
      await firstStarted
      expect(getJob(db, job1.id).status).toBe('running')

      // 任务 #1 在途（已完成 Stage ① 落库，正在计算向量）时，同目标新任务入队
      const job2 = enqueueIngestJob(db, {
        job_type: 'blob_import',
        space_id: spaceId,
        blob_hash: v2.hash,
        rel_path: 'race.md',
        original_name: 'race.md',
        version_group_id: 'race-group',
        version_label: 'v2',
        created_by: 'tester',
      })

      releaseFirst()
      await waitFor(() => getJob(db, job2.id)?.status === 'done')
      await waitFor(() => getJob(db, job1.id)?.status === 'cancelled')

      const r1 = getJob(db, job1.id)
      expect(r1.status).toBe('cancelled')
      expect(r1.error_msg).toContain('已被更新任务替代')

      const r2 = getJob(db, job2.id)
      expect(r2.status).toBe('done')
      expect(Number(r2.result_doc_id)).toBeGreaterThan(0)

      const docs = db
        .prepare(`SELECT * FROM kb_documents WHERE space_id = ? AND version_group_id = ?`)
        .all(spaceId, 'race-group') as any[]
      expect(docs).toHaveLength(1)
      expect(docs[0].id).toBe(Number(r2.result_doc_id))
      expect(docs[0].is_latest).toBe(1)
      expect(docs[0].content_md).toContain('新版内容必须成为唯一最新文档')
      expect(docs[0].content_md).not.toContain('旧版内容不应写入知识库')
    } finally {
      stop()
    }
  })

  it('同目标重复入队会标记 dirty 并使旧队列任务让位给最新任务', async () => {
    const { db, dataDir } = freshDb('tv-jq-dirty')
    const spaceId = createSpace(db, 'dirty_space')
    const v1 = putBlob(dataDir, '# 连续更新\n\n第一版内容。')
    const v2 = putBlob(dataDir, '# 连续更新\n\n第二版内容。')

    const j1 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: v1.hash,
      rel_path: 'dirty.md',
      original_name: 'dirty.md',
      version_group_id: 'dirty-group',
      created_by: 'tester',
    })
    const j2 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: v2.hash,
      rel_path: 'dirty.md',
      original_name: 'dirty.md',
      version_group_id: 'dirty-group',
      created_by: 'tester',
    })
    expect(listIngestJobs(db, { status: 'queued' })).toHaveLength(2)

    const stop = startIngestJobLoop(db, { dataDir, intervalMs: 60_000 })
    try {
      await waitFor(() => getJob(db, j2.id)?.status === 'done')
      expect(getJob(db, j1.id).status).toBe('cancelled')
      const docs = db
        .prepare(`SELECT * FROM kb_documents WHERE space_id = ? AND version_group_id = ? AND is_latest = 1`)
        .all(spaceId, 'dirty-group') as any[]
      expect(docs).toHaveLength(1)
      expect(docs[0].content_md).toContain('第二版内容')
      expect(docs[0].content_md).not.toContain('第一版内容')
    } finally {
      stop()
    }
  })
})

// ==================== 3. 切片级增量向量复用 ====================

describe('job-queue：切片级增量向量复用', () => {
  it('仅对变更切片调用 embed，未变切片复用旧向量', async () => {
    const { db, dataDir } = freshDb('tv-jq-embed-reuse')
    const spaceId = createSpace(db, 'embed_space')

    const v1Markdown = [
      '# 增量文档',
      '',
      '## 第一章',
      '',
      '第一段保持稳定的内容。',
      '',
      '## 第二章',
      '',
      '旧版第二章内容。',
    ].join('\n')
    const v2Markdown = v1Markdown.replace('旧版第二章内容。', '新版第二章内容。')
    const v1 = putBlob(dataDir, v1Markdown)
    const v2 = putBlob(dataDir, v2Markdown)

    const embedCalls: string[][] = []
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls.push([...texts])
      return texts.map((_, idx) => [1 + idx, 0.5, 0.25, 0.125])
    }

    const job1 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: v1.hash,
      rel_path: 'incremental.md',
      original_name: 'incremental.md',
      version_group_id: 'inc-group',
      version_label: 'v1',
      created_by: 'tester',
    })
    const stop1 = startIngestJobLoop(db, {
      dataDir,
      intervalMs: 60_000,
      parserOptions: { embed },
    })
    try {
      await waitFor(() => getJob(db, job1.id)?.status === 'done')
    } finally {
      stop1()
    }
    expect(embedCalls).toHaveLength(1)
    expect(embedCalls[0]).toHaveLength(2)
    const doc1Id = Number(getJob(db, job1.id).result_doc_id)
    const chunksV1 = db
      .prepare(`SELECT content, embedding, embed_dim FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC`)
      .all(doc1Id) as any[]
    expect(chunksV1).toHaveLength(2)
    expect(chunksV1.every((c) => c.embedding && Number(c.embed_dim) === 4)).toBe(true)

    embedCalls.length = 0

    const job2 = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: v2.hash,
      rel_path: 'incremental.md',
      original_name: 'incremental.md',
      version_group_id: 'inc-group',
      version_label: 'v2',
      created_by: 'tester',
    })
    const stop2 = startIngestJobLoop(db, {
      dataDir,
      intervalMs: 60_000,
      parserOptions: { embed },
    })
    try {
      await waitFor(() => getJob(db, job2.id)?.status === 'done')
    } finally {
      stop2()
    }

    // 仅 1 个变更切片进入 embed，未变切片直接复用旧向量
    expect(embedCalls).toHaveLength(1)
    expect(embedCalls[0]).toHaveLength(1)
    expect(embedCalls[0][0]).toContain('新版第二章内容')

    const doc2Id = Number(getJob(db, job2.id).result_doc_id)
    const chunksV2 = db
      .prepare(`SELECT content, embedding, embed_dim FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC`)
      .all(doc2Id) as any[]
    expect(chunksV2).toHaveLength(2)
    expect(chunksV2.every((c) => c.embedding && Number(c.embed_dim) === 4)).toBe(true)
    expect(Buffer.compare(chunksV2[0].embedding, chunksV1[0].embedding)).toBe(0)
  })
})

// ==================== 4. sanitizeError 与向量失败降级保留 FTS5 ====================

describe('job-queue：sanitizeError 脱敏与向量失败优雅降级', () => {
  it('sanitizeError 脱敏 URL 密钥/口令并截断到 500 字符', () => {
    const raw = new Error(
      'upstream https://alice:topsecret@nas.local/v1/embed?api_key=VAL_APIKEY&apikey=VAL_APK&token=VAL_TOKEN&access_token=VAL_ACCESS&secret=VAL_SECRET&key=VAL_KEY failed',
    )
    const masked = sanitizeError(raw)
    expect(masked).toContain('alice:***@')
    for (const secret of ['topsecret', 'VAL_APIKEY', 'VAL_APK', 'VAL_TOKEN', 'VAL_ACCESS', 'VAL_SECRET', 'VAL_KEY']) {
      expect(masked).not.toContain(secret)
    }
    expect(masked).toContain('api_key=***')
    expect(masked).toContain('token=***')
    expect(sanitizeError('x'.repeat(800)).length).toBe(500)
  })

  it('embed 抛错时保留 kb_chunks 与 FTS5 可检索，任务 done 且 warning 已脱敏', async () => {
    const { db, dataDir } = freshDb('tv-jq-embed-fail')
    const spaceId = createSpace(db, 'fail_space')
    const content = '# 向量失败降级\n\nTEAMVAULTFTSCHECK 幕墙防水验收内容必须仍可全文检索。'
    const { hash } = putBlob(dataDir, content)

    const throwingEmbed = async (): Promise<number[][]> => {
      throw new Error(
        'upstream https://api.example.com/v1/embed?api_key=sk-secret999&token=abc failed',
      )
    }

    const job = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: hash,
      rel_path: 'fts-fallback.md',
      original_name: 'fts-fallback.md',
      version_group_id: 'fail-group',
      created_by: 'tester',
    })

    const stop = startIngestJobLoop(db, {
      dataDir,
      intervalMs: 60_000,
      parserOptions: { embed: throwingEmbed },
    })
    try {
      await waitFor(() => getJob(db, job.id)?.status === 'done')
    } finally {
      stop()
    }

    const doneJob = getJob(db, job.id)
    expect(doneJob.status).toBe('done')
    expect(Number(doneJob.result_doc_id)).toBeGreaterThan(0)
    expect(doneJob.error_msg).toContain('***')
    expect(doneJob.error_msg).not.toContain('sk-secret999')
    expect(doneJob.error_msg).not.toContain('token=abc')
    expect(doneJob.error_msg.length).toBeLessThanOrEqual(500)

    const chunks = db
      .prepare(`SELECT id, embedding FROM kb_chunks WHERE doc_id = ?`)
      .all(Number(doneJob.result_doc_id)) as any[]
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every((c) => c.embedding === null)).toBe(true)

    const hits = searchFts(db, 'TEAMVAULTFTSCHECK', [spaceId], 10)
    expect(hits.length).toBeGreaterThan(0)
  })

  it('失败任务 error_msg 也走 sanitizeError 脱敏截断', async () => {
    const { db, dataDir } = freshDb('tv-jq-failed-mask')
    const spaceId = createSpace(db, 'fail_mask_space')
    // 缺少 blob_hash 会触发入库失败
    const job = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      rel_path: 'no-hash.md',
      created_by: 'tester',
    })
    const stop = startIngestJobLoop(db, { dataDir, intervalMs: 60_000 })
    try {
      await waitFor(() => getJob(db, job.id)?.status === 'failed')
    } finally {
      stop()
    }
    const failed = getJob(db, job.id)
    expect(failed.status).toBe('failed')
    expect(failed.error_msg.length).toBeLessThanOrEqual(500)
  })
})
