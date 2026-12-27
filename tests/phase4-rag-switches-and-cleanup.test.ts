import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import {
  DAY_MS,
  getRagCleanupProgress,
  listPendingOutOfScopeRag,
  markFileOutOfScope,
  pruneOversizedParseCache,
  purgeExpiredOutOfScopeRag,
  restoreFileInScope,
  startAsyncRagCleanup,
  updateRagCleanupPolicy,
} from '../src/ingest-fs/rag-retention.js'
import { resolveScannedFileOutcome } from '../src/ingest-fs/scanner.js'
import { chunkMarkdown } from '../src/kb/chunker.js'
import { insertDocumentWithChunks, searchFts } from '../src/kb/db.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'
import { ensureInitialAdmin, openDatabase } from '../src/ledger/db.js'
import { startServer } from '../src/server/http.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-phase4-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function seedFileWithDoc(
  db: ReturnType<typeof openDatabase>,
  input: {
    spaceId: number
    relPath: string
    text: string
    level: 'text_only' | 'full_rag'
    withEmbed?: boolean
    nowMs: number
  },
): { fileId: number; docId: number } {
  const fileInfo = db
    .prepare(
      `INSERT INTO indexed_files
         (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash,
          ocr_pages_used, status, error_msg, updated_at, effective_index_level, parse_status)
       VALUES (?, ?, '', 'md', ?, ?, ?, ?, 'indexed', '', ?, ?, ?)`,
    )
    .run(
      input.spaceId,
      input.relPath,
      input.nowMs,
      input.text.length,
      `hash-${input.relPath}`,
      input.level === 'full_rag' && !input.withEmbed ? 1 : 0,
      input.nowMs,
      input.level,
      input.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2',
    )
  const fileId = Number(fileInfo.lastInsertRowid)
  const chunks = chunkMarkdown({ title: input.relPath, contentMd: input.text, relPath: input.relPath }).map(
    (c) => ({
      ...c,
      embedding: input.withEmbed ? float32ToBase64(toFloat32Normalized([1, 0, 0])) : null,
      embed_dim: input.withEmbed ? 3 : 0,
    }),
  )
  const docId = insertDocumentWithChunks(
    db,
    {
      space_id: input.spaceId,
      indexed_file_id: fileId,
      doc_source: 'nas',
      title: input.relPath,
      source_path: input.relPath,
      content_md: input.text,
      content_hash: `hash-${input.relPath}`,
      enabled: 1,
      chunks,
    },
    input.nowMs,
  )
  return { fileId, docId }
}

describe('Phase 4: RAG 范围开关与宽限期自动清理', () => {
  it('移出范围立即隐藏检索命中、宽限期内秒恢复、超期后仅清切片保留文件索引', () => {
    const db = openDatabase(':memory:')
    try {
      const now = 1_800_000_000_000
      const spInfo = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, enabled, created_at)
           VALUES ('sp1', '业务空间', '', '', 'kb_only', 'meta_only', 1, ?)`,
        )
        .run(now)
      const spaceId = Number(spInfo.lastInsertRowid)

      const l2 = seedFileWithDoc(db, {
        spaceId,
        relPath: '普通/报价说明.md',
        text: '独有关键词甲乙丙 报价说明内容',
        level: 'text_only',
        nowMs: now,
      })
      const l3 = seedFileWithDoc(db, {
        spaceId,
        relPath: '核心/重要合同.md',
        text: '独有关键词甲乙丙 重要合同条款',
        level: 'full_rag',
        withEmbed: true,
        nowMs: now,
      })

      expect(searchFts(db, '独有关键词甲乙丙', [spaceId], 10).length).toBe(2)

      // 移出范围：立刻从 FTS 消失，但文档仍在库内
      expect(
        markFileOutOfScope(db, {
          indexedFileId: l2.fileId,
          spaceId,
          relPath: '普通/报价说明.md',
          prevLevel: 'text_only',
          nowMs: now,
        }),
      ).toBe(true)
      expect(
        markFileOutOfScope(db, {
          indexedFileId: l3.fileId,
          spaceId,
          relPath: '核心/重要合同.md',
          prevLevel: 'full_rag',
          nowMs: now,
        }),
      ).toBe(true)
      expect(searchFts(db, '独有关键词甲乙丙', [spaceId], 10).length).toBe(0)

      // 13 天后均未到期
      expect(purgeExpiredOutOfScopeRag(db, { nowMs: now + 13 * DAY_MS }).purgedFiles).toBe(0)

      // 第 15 天：L2 (14天) 到期清除，L3 (30天) 保留
      const mid = purgeExpiredOutOfScopeRag(db, { nowMs: now + 15 * DAY_MS })
      expect(mid.purgedFiles).toBe(1)
      expect(mid.purgedDocs).toBe(1)
      // indexed_files 保留（类 Everything 文件搜索不断）
      const l2File = db.prepare(`SELECT id, status FROM indexed_files WHERE id = ?`).get(l2.fileId)
      expect(l2File).toBeTruthy()
      const l2Doc = db.prepare(`SELECT id FROM kb_documents WHERE id = ?`).get(l2.docId)
      expect(l2Doc).toBeUndefined()
      expect(db.prepare(`SELECT id FROM kb_documents WHERE id = ?`).get(l3.docId)).toBeTruthy()

      // 宽限期内重新纳入 L3：秒恢复并重新可搜
      expect(restoreFileInScope(db, { indexedFileId: l3.fileId, spaceId, relPath: '核心/重要合同.md' })).toBe(1)
      expect(searchFts(db, '独有关键词甲乙丙', [spaceId], 10).length).toBe(1)

      // 再移出 L3 并调策略验证 30 天边界
      markFileOutOfScope(db, {
        indexedFileId: l3.fileId,
        spaceId,
        relPath: '核心/重要合同.md',
        prevLevel: 'full_rag',
        nowMs: now + 16 * DAY_MS,
      })
      expect(purgeExpiredOutOfScopeRag(db, { nowMs: now + 45 * DAY_MS }).purgedFiles).toBe(0)
      expect(purgeExpiredOutOfScopeRag(db, { nowMs: now + 47 * DAY_MS }).purgedFiles).toBe(1)
      expect(db.prepare(`SELECT id FROM indexed_files WHERE id = ?`).get(l3.fileId)).toBeTruthy()
      expect(db.prepare(`SELECT id FROM kb_documents WHERE id = ?`).get(l3.docId)).toBeUndefined()

      updateRagCleanupPolicy(db, { l2Days: 7, l3Days: 21 }, now)
      expect(listPendingOutOfScopeRag(db, { nowMs: now }).policy).toEqual({ l2Days: 7, l3Days: 21 })
    } finally {
      db.close()
    }
  })

  it('目录行内开关 /tree /folders/set-level /rag-cleanup 接口完整联动', async () => {
    const dir = makeTempDir()
    const mountDir = join(dir, 'nas')
    mkdirSync(join(mountDir, '制度目录'), { recursive: true })
    writeFileSync(join(mountDir, '制度目录', '报销规定.md'), '# 报销规定\n\n差旅标准 500 元。', 'utf8')
    const db = openDatabase(join(dir, 'tv.sqlite'))
    const secretKey = loadOrCreateSecretKey(dir)
    ensureInitialAdmin(db, { username: 'admin', passwordHash: hashPassword('pass123456'), displayName: '管理员' })
    const now = Date.now()
    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, auto_promote_by_tag, enabled, created_at)
         VALUES ('wl', '白名单测试', ?, '', 'kb_only', 'meta_only', 0, 1, ?)`,
      )
      .run(mountDir, now)
    const spaceId = Number(spInfo.lastInsertRowid)
    const seeded = seedFileWithDoc(db, {
      spaceId,
      relPath: '制度目录/报销规定.md',
      text: '# 报销规定\n\n差旅标准 500 元。',
      level: 'text_only',
      nowMs: now,
    })

    const { server, url } = await startServer({ db, dataDir: dir, secretKey }, 0)
    try {
      const loginRes = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'pass123456' }),
      })
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]
      const headers = { 'Content-Type': 'application/json', Cookie: cookie }

      // 目录初始继承空间默认 meta_only
      const t0 = await (await fetch(`${url}/api/spaces/${spaceId}/tree`, { headers })).json()
      expect(t0.data.dirs[0].effective_level).toBe('meta_only')
      expect(t0.data.dirs[0].rule_source).toBe('space_default')

      // 用户主动把目录设为 L3 核心RAG
      const s1 = await (
        await fetch(`${url}/api/spaces/${spaceId}/folders/set-level`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: '制度目录', level: 'full_rag', allowOcr: true }),
        })
      ).json()
      expect(s1.ok).toBe(true)
      const t1 = await (await fetch(`${url}/api/spaces/${spaceId}/tree`, { headers })).json()
      expect(t1.data.dirs[0].effective_level).toBe('full_rag')
      expect(t1.data.dirs[0].rule_source).toBe('direct')

      // 关闭目录 RAG：软停用已有文档，进入 14 天待清理清单
      const sOff = await (
        await fetch(`${url}/api/spaces/${spaceId}/folders/set-level`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: '制度目录', level: 'meta_only' }),
        })
      ).json()
      expect(sOff.data.paused).toBe(1)

      const cl = await (await fetch(`${url}/api/kb/rag-cleanup`, { headers })).json()
      expect(cl.data.total).toBe(1)
      expect(cl.data.items[0].rel_path).toBe('制度目录/报销规定.md')
      expect(cl.data.items[0].days_left).toBe(14)

      // 宽限期内重新开启目录为 L2：立即秒恢复
      const sBack = await (
        await fetch(`${url}/api/spaces/${spaceId}/folders/set-level`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: '制度目录', level: 'text_only' }),
        })
      ).json()
      expect(sBack.data.restored).toBe(1)

      // 单文件移出问答：同样进入软停用宽限期
      const fOff = await (
        await fetch(`${url}/api/spaces/${spaceId}/files/${seeded.fileId}/override-level`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ level: 'meta_only', reindex: false }),
        })
      ).json()
      expect(fOff.data.cleanup_days_left).toBe(14)

      // 管理员立即清理（全部）：清空旧文档但保留 indexed_files
      const run = await (
        await fetch(`${url}/api/kb/rag-cleanup/run`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ includeNotExpired: true }),
        })
      ).json()
      expect(run.data.purgedFiles).toBe(1)
      expect(run.data.purgedDocs).toBe(1)
      expect(db.prepare(`SELECT id FROM indexed_files WHERE id = ?`).get(seeded.fileId)).toBeTruthy()
      expect(db.prepare(`SELECT id FROM kb_documents WHERE id = ?`).get(seeded.docId)).toBeUndefined()

      // 统一进度接口 GET /api/progress（单请求替代 30+ 串行调用）
      const pg = await (await fetch(`${url}/api/progress?full=1`, { headers })).json()
      expect(pg.ok).toBe(true)
      expect(Array.isArray(pg.data.spaces)).toBe(true)
      expect(Array.isArray(pg.data.issues)).toBe(true)
      expect(pg.data.cleanup.running).toBe(false)
      expect(pg.data.ocrBudget).toBeTruthy()
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      db.close()
    }
  })

  it('异步分批清理不阻塞事件循环，且支持清理超大存量 parse_cache JSON', async () => {
    const db = openDatabase(':memory:')
    try {
      const now = 1_800_000_000_000
      const spInfo = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, enabled, created_at)
           VALUES ('sp-async', '异步清理空间', '', '', 'kb_only', 'meta_only', 1, ?)`,
        )
        .run(now)
      const spaceId = Number(spInfo.lastInsertRowid)
      for (let i = 0; i < 25; i++) {
        const f = seedFileWithDoc(db, {
          spaceId,
          relPath: `旧目录/doc-${i}.md`,
          text: `# 文档 ${i}\n\n内容 ${i}`,
          level: 'text_only',
          nowMs: now,
        })
        markFileOutOfScope(db, {
          indexedFileId: f.fileId,
          spaceId,
          relPath: `旧目录/doc-${i}.md`,
          prevLevel: 'text_only',
          nowMs: now,
        })
      }
      const bloated = '[' + '"x",'.repeat(600_000) + '"y"]'
      db.prepare(
        `INSERT INTO parse_cache (content_hash, parsed_md, ocr_pages, chunks_json, embed_model, updated_at)
         VALUES ('big-hash', '# big', 0, ?, '', ?)`,
      ).run(bloated, now)
      expect(pruneOversizedParseCache(db)).toBe(1)
      const row = db.prepare(`SELECT chunks_json FROM parse_cache WHERE content_hash = 'big-hash'`).get() as { chunks_json: string }
      expect(row.chunks_json).toBe('[]')

      const done = await new Promise<ReturnType<typeof getRagCleanupProgress>>((resolve) => {
        const started = startAsyncRagCleanup(db, {
          spaceId,
          includeNotExpired: true,
          nowMs: now,
          onFinish: (p) => resolve(p),
        })
        expect(started.started).toBe(true)
      })
      expect(done.purgedFiles).toBe(25)
      expect(done.purgedDocs).toBe(25)
      expect(getRagCleanupProgress().running).toBe(false)
    } finally {
      db.close()
    }
  })

  it('支持草稿列表元信息、多选一键入库/丢弃及挂载空间批量更新参数', async () => {
    const dir = makeTempDir()
    const db = openDatabase(join(dir, 'batch.sqlite'))
    const secretKey = loadOrCreateSecretKey(dir)
    ensureInitialAdmin(db, { username: 'admin', passwordHash: hashPassword('pass123456'), displayName: '管理员' })
    const now = Date.now()
    const sp1 = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, allow_cloud_ocr, enabled, created_at)
           VALUES ('b1', '空间一', '', '', 'kb_only', 'text_only', 1, 1, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const sp2 = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, allow_cloud_ocr, enabled, created_at)
           VALUES ('b2', '空间二', '', '', 'both', 'full_rag', 1, 1, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const d1 = Number(
      db
        .prepare(
          `INSERT INTO pending_drafts (record_type, source_origin, source_ref, summary, fields_json, confidence, status, created_by, created_at)
           VALUES ('quote', 'nas_auto', 'nas:1:a.pdf', '报价A', ?, 0.9, 'pending', 'system', ?)`,
        )
        .run(JSON.stringify({ customer_name: '客户甲', project_or_product: '项目A', amount: 12000, quoted_date: '2026-12-01' }), now).lastInsertRowid,
    )
    const d2 = Number(
      db
        .prepare(
          `INSERT INTO pending_drafts (record_type, source_origin, source_ref, summary, fields_json, confidence, status, created_by, created_at)
           VALUES ('quote', 'chat', 'chat:1', '报价B', ?, 0.9, 'pending', 'system', ?)`,
        )
        .run(JSON.stringify({ customer_name: '客户乙', project_or_product: '项目B', amount: 8000, quoted_date: '2026-12-02' }), now).lastInsertRowid,
    )
    const dBad = Number(
      db
        .prepare(
          `INSERT INTO pending_drafts (record_type, source_origin, source_ref, summary, fields_json, confidence, status, created_by, created_at)
           VALUES ('invoice', 'nas_auto', 'nas:1:bad.pdf', '缺字段发票', '{}', 0.5, 'pending', 'system', ?)`,
        )
        .run(now).lastInsertRowid,
    )

    const { server, url } = await startServer({ db, dataDir: dir, secretKey }, 0)
    try {
      const loginRes = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'pass123456' }),
      })
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]
      const headers = { 'Content-Type': 'application/json', Cookie: cookie }

      // withMeta=1 返回真实总数与来源计数
      const meta = await (await fetch(`${url}/api/drafts?status=pending&withMeta=1&limit=1`, { headers })).json()
      expect(meta.data.total).toBe(3)
      expect(meta.data.nasCount).toBe(2)
      expect(meta.data.byType.quote).toBe(2)
      expect(meta.data.byType.invoice).toBe(1)

      // 批量确认：正常项入库，缺字段项跳过并给出原因
      const cf = await (
        await fetch(`${url}/api/drafts/batch-confirm`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftIds: [d1, dBad] }),
        })
      ).json()
      expect(cf.data.confirmed).toBe(1)
      expect(cf.data.failed.length).toBe(1)
      expect(Number((db.prepare(`SELECT COUNT(*) AS c FROM quotes`).get() as any).c)).toBe(1)

      // 批量丢弃
      const ds = await (
        await fetch(`${url}/api/drafts/batch-discard`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ draftIds: [d2] }),
        })
      ).json()
      expect(ds.data.discarded).toBe(1)

      // 批量更新空间：仅改 index_mode，保留各自原 ingest_mode
      const bu = await (
        await fetch(`${url}/api/spaces/batch-update`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ spaceIds: [sp1, sp2], patch: { index_mode: 'meta_only', allow_cloud_ocr: 0 } }),
        })
      ).json()
      expect(bu.data.updated).toBe(2)
      const r1 = db.prepare(`SELECT index_mode, ingest_mode, allow_cloud_ocr FROM mount_spaces WHERE id = ?`).get(sp1) as any
      const r2 = db.prepare(`SELECT index_mode, ingest_mode, allow_cloud_ocr FROM mount_spaces WHERE id = ?`).get(sp2) as any
      expect(r1).toEqual({ index_mode: 'meta_only', ingest_mode: 'kb_only', allow_cloud_ocr: 0 })
      expect(r2).toEqual({ index_mode: 'meta_only', ingest_mode: 'both', allow_cloud_ocr: 0 })

      // 人工待处理文件列表 + 一键批量处理（转 L1 / 重新入队识字 / 忽略移除索引）
      const mkIssue = (sid: number, rel: string, status: string) =>
        Number(
          db
            .prepare(
              `INSERT INTO indexed_files
                 (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash,
                  ocr_pages_used, status, error_msg, updated_at, effective_index_level, parse_status)
               VALUES (?, ?, '', 'pdf', ?, 1024, ?, 0, ?, '需人工处理', ?, 'full_rag', 'ocr_capped')`,
            )
            .run(sid, rel, now, `h-${rel}`, status, now).lastInsertRowid,
        )
      const i1 = mkIssue(sp1, 'scan1.pdf', 'ocr_capped')
      const i2 = mkIssue(sp1, 'scan2.pdf', 'ocr_capped')
      const i3 = mkIssue(sp2, 'locked.zip', 'encrypted_skipped')

      const pgIss = await (await fetch(`${url}/api/progress?full=1`, { headers })).json()
      expect(pgIss.data.issuesTotal).toBe(3)

      const issList = await (await fetch(`${url}/api/kb/issues`, { headers })).json()
      expect(issList.data.total).toBe(3)
      expect(issList.data.byStatus).toEqual({ ocr_capped: 2, encrypted_skipped: 1 })

      // 批量转 L1（按筛选范围清理 sp1 的 ocr_capped，并写入 index_level_override 防止重扫回退）
      const toL1 = await (
        await fetch(`${url}/api/kb/issues/batch-action`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'set_meta_only', scope: { spaceId: sp1, status: 'ocr_capped' } }),
        })
      ).json()
      expect(toL1.data.affected).toBe(2)
      expect(db.prepare(`SELECT status, effective_index_level, index_level_override FROM indexed_files WHERE id = ?`).get(i1)).toEqual({
        status: 'skipped',
        effective_index_level: 'meta_only',
        index_level_override: 'meta_only',
      })
      expect((db.prepare(`SELECT status FROM indexed_files WHERE id = ?`).get(i2) as any).status).toBe('skipped')

      // 批量转 L2：立即脱离 ocr_capped 待处理清单并写入 index_level_override='text_only'
      const i4 = mkIssue(sp1, 'scan3.pdf', 'ocr_capped')
      const toL2 = await (
        await fetch(`${url}/api/kb/issues/batch-action`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'set_text_only', fileIds: [i4] }),
        })
      ).json()
      expect(toL2.data.affected).toBe(1)
      expect(toL2.data.queued).toBe(1)
      expect(db.prepare(`SELECT status, effective_index_level, index_level_override, parse_status FROM indexed_files WHERE id = ?`).get(i4)).toEqual({
        status: 'indexed',
        effective_index_level: 'text_only',
        index_level_override: 'text_only',
        parse_status: 'pending',
      })

      // L2 text_only 刻意不调 OCR：解析器报 ocr_capped/ocr_deferred 时不回流待处理列表
      const l2Cap = resolveScannedFileOutcome({ status: 'ocr_capped', errorMsg: '该空间已关闭云端识字' }, 'text_only')
      expect(l2Cap.status).toBe('indexed')
      expect(l2Cap.parseStatus).toBe('indexed_l2')
      const l2Def = resolveScannedFileOutcome({ status: 'ocr_deferred', errorMsg: '暂不可达' }, 'text_only')
      expect(l2Def.status).toBe('indexed')
      expect(l2Def.parseStatus).toBe('indexed_l2')
      // L3 full_rag 保持 ocr_capped / ocr_deferred 语义以便人工介入
      expect(resolveScannedFileOutcome({ status: 'ocr_capped', errorMsg: '超页' }, 'full_rag').status).toBe('ocr_capped')
      expect(resolveScannedFileOutcome({ status: 'ocr_deferred', errorMsg: '暂不可达' }, 'full_rag').parseStatus).toBe('ocr_deferred')

      // 加密跳过项执行 requeue_ocr 会自动跳过，不入队
      const rqEnc = await (
        await fetch(`${url}/api/kb/issues/batch-action`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'requeue_ocr', fileIds: [i3] }),
        })
      ).json()
      expect(rqEnc.data.queued).toBe(0)
      expect(rqEnc.data.skipped).toBe(1)

      // 忽略移除索引
      const ig = await (
        await fetch(`${url}/api/kb/issues/batch-action`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'ignore', fileIds: [i3] }),
        })
      ).json()
      expect(ig.data.affected).toBe(1)
      expect(db.prepare(`SELECT id FROM indexed_files WHERE id = ?`).get(i3)).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      db.close()
    }
  })
})
