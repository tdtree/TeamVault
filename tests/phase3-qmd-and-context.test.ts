import { mkdtempSync, mkdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildExcelSheetSummary,
  chunkMarkdown,
  extractMarkdownToc,
  formatChunkHeader,
} from '../src/kb/chunker.js'
import { blendRrfAndRerank, clearHybridVectorCache, hybridSearch, hybridSearchAsync } from '../src/kb/hybrid-search.js'
import { normalizeRerankScores } from '../src/kb/rerank.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { openDatabase } from '../src/ledger/db.js'

const CREATED_FILES: string[] = []
const CREATED_DIRS: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  CREATED_DIRS.push(dir)
  return dir
}

function trackFile(path: string, content: string): string {
  writeFileSync(path, content)
  const past = new Date(Date.now() - 60_000)
  try {
    utimesSync(path, past, past)
  } catch {
    /* ignore */
  }
  CREATED_FILES.push(path)
  return path
}

function cleanup(): void {
  while (CREATED_FILES.length > 0) {
    try {
      unlinkSync(CREATED_FILES.pop()!)
    } catch {
      /* ignore */
    }
  }
  while (CREATED_DIRS.length > 0) {
    try {
      rmdirSync(CREATED_DIRS.pop()!)
    } catch {
      /* ignore */
    }
  }
}

describe('Phase 3 · tobi/qmd 位置感知融合与 Rerank 分数归一化', () => {
  it('normalizeRerankScores 将越界 logit 经 sigmoid 映射到 (0, 1)，保留 [0, 1] 概率分', () => {
    const logits = normalizeRerankScores([
      { index: 0, score: 4 },
      { index: 1, score: -2 },
    ])
    expect(logits[0].score).toBeGreaterThan(0.95)
    expect(logits[0].score).toBeLessThan(1)
    expect(logits[1].score).toBeGreaterThan(0)
    expect(logits[1].score).toBeLessThan(0.15)

    const probs = normalizeRerankScores([
      { index: 0, score: 0.85 },
      { index: 1, score: 0.2 },
    ])
    expect(probs[0].score).toBeCloseTo(0.85, 6)
    expect(probs[1].score).toBeCloseTo(0.2, 6)
  })

  it('blendRrfAndRerank 严格按 Rank 1-3 (0.75/0.25)、4-10 (0.60/0.40)、11+ (0.40/0.60) 加权', () => {
    expect(blendRrfAndRerank(0.06, 0.06, 1, 0.2)).toBeCloseTo(0.75 * 1 + 0.25 * 0.2, 6)
    expect(blendRrfAndRerank(0.03, 0.06, 5, 0.8)).toBeCloseTo(0.6 * 0.5 + 0.4 * 0.8, 6)
    expect(blendRrfAndRerank(0.015, 0.06, 12, 0.9)).toBeCloseTo(0.4 * 0.25 + 0.6 * 0.9, 6)
  })

  it('精确合同编号在 RRF 排 #1 时不被 Reranker 挤出前 3', async () => {
    clearHybridVectorCache()
    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const sp = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode)
           VALUES ('fin', '财务合同', '', '', 'kb_only', '', 1, 1, 0, ?, 'full_rag')`,
        )
        .run(now)
      const spaceId = Number(sp.lastInsertRowid)
      db.prepare(
        `INSERT INTO app_settings (id, rerank_enabled, rerank_same_as_embed, rerank_base_url, rerank_api_key_enc, rerank_model, rerank_top_n, updated_at)
         VALUES (1, 1, 0, '', '', 'm', 4, ?)
         ON CONFLICT(id) DO UPDATE SET rerank_enabled = 1, rerank_same_as_embed = 0, rerank_top_n = 4`,
      ).run(now)
      const { encryptSecret } = await import('../src/auth/crypto.js')
      const key = Buffer.alloc(32, 9)
      db.prepare(`UPDATE app_settings SET rerank_base_url = ?, rerank_api_key_enc = ? WHERE id = 1`).run(
        'http://rerank.local/v1/rerank',
        encryptSecret('sk-test', key),
      )

      const chunks = [
        '合同编号 HT-2026-0088 甲方测试公司，付款条款 30/70',
        '一般采购合同 HT-2026-0088 辅助说明一',
        '一般采购合同 HT-2026-0088 辅助说明二',
        '一般采购合同 HT-2026-0088 辅助说明三',
      ]
      const docId = insertDocumentWithChunks(
        db,
        {
          space_id: spaceId,
          title: 'contracts',
          source_path: 'contracts.md',
          content_md: chunks.join('\n\n'),
          content_hash: 'h-rr-1',
          chunks: chunks.map((text, i) => ({
            chunk_index: i,
            heading_path: `c${i}`,
            page_hint: '',
            content: text,
            context_text: text,
            segmented_text: text,
          })),
        },
        now,
      )
      void docId

      // 模拟 Reranker 给出相反高分（给 #4 满分 0.99，给 #1 极低 0.05）
      const mockFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            results: [
              { index: 3, relevance_score: 0.99 },
              { index: 2, relevance_score: 0.9 },
              { index: 1, relevance_score: 0.85 },
              { index: 0, relevance_score: 0.05 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )

      const baseline = hybridSearch(db, { query: 'HT-2026-0088', allowedSpaceIds: [spaceId], limit: 4 })
      const hits = await hybridSearchAsync(db, {
        query: 'HT-2026-0088',
        allowedSpaceIds: [spaceId],
        limit: 4,
        secretKey: key,
        fetchImpl: mockFetch,
      })
      const top3Ids = hits.slice(0, 3).map((h) => h.chunk_id)
      expect(top3Ids).toContain(baseline[0].chunk_id)
    } finally {
      db.close()
    }
  })
})

describe('Phase 3 · 目录级 Context 注入 / Excel Sheet 摘要 / TOC 预留', () => {
  it('formatChunkHeader 兼容旧格式并在传入上下文时拼入部门/空间/说明', () => {
    expect(formatChunkHeader({ sourceLabel: 'a.md', mtimeDate: '2026-01-01', headingPath: '标题' })).toBe(
      '[a.md | 2026-01-01] 标题',
    )
    expect(
      formatChunkHeader({
        sourceLabel: '2026制度/差旅.md',
        mtimeDate: '2026-01-01',
        headingPath: '住宿标准',
        departmentName: '财务部',
        spaceName: '制度盘',
        contextNote: '2026最新版差旅与报销制度',
      }),
    ).toBe('[部门:财务部 | 空间:制度盘 | 路径:2026制度/差旅.md | 2026-01-01 | 说明:2026最新版差旅与报销制度] 住宿标准')
  })

  it('正文不含「报销/差旅」但目录规则配置 context_note 后可通过 FTS 召回', async () => {
    const dir = makeTempDir('tv-p3-ctx-')
    const subDir = join(dir, '2026制度')
    mkdirSync(subDir, { recursive: true })
    CREATED_DIRS.push(subDir)
    // 正文刻意不包含「报销」「差旅」原词
    trackFile(join(subDir, 'policy.md'), '# 住宿标准\n一线城市每人每晚限额 500 元。')

    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const dInfo = db
        .prepare(`INSERT INTO departments (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at) VALUES ('fin', '财务部', '', '', '[]', '[]', '', 1, 1, ?)`)
        .run(now)
      const deptId = Number(dInfo.lastInsertRowid)
      const spInfo = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, department_id, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode)
           VALUES ('fin-policy', '制度盘', ?, ?, '', 'kb_only', '', 1, 1, 0, ?, 'text_only')`,
        )
        .run(deptId, dir, now)
      const spaceId = Number(spInfo.lastInsertRowid)
      db.prepare(
        `INSERT INTO space_index_rules (space_id, dept_id, path_pattern, target_level, allow_ocr, allow_ledger, context_note, priority, enabled, updated_at)
         VALUES (?, ?, '2026制度/**', 'text_only', 0, 0, '2026最新版差旅与报销制度', 100, 1, ?)`,
      ).run(spaceId, deptId, now)

      await scanSpace(db, spaceId, { nowMs: now })
      const hits = hybridSearch(db, {
        query: '差旅报销',
        allowedSpaceIds: [spaceId],
        allowedDeptIds: [deptId],
      })
      expect(hits.length).toBeGreaterThan(0)
      expect(hits[0].source_path).toBe('2026制度/policy.md')
    } finally {
      db.close()
      cleanup()
    }
  })

  it('Excel 工作簿生成前置 Sheet 摘要块；≥4 标题文档生成 kb_documents.toc_json', async () => {
    const md = [
      '## 合同汇总表',
      '| 合同编号 | 客户名称 | 合同金额 | 未收余额 |',
      '| --- | --- | --- | --- |',
      '| HT-1 | 甲方A | 10000 | 2000 |',
      '| HT-2 | 甲方B | 20000 | 5000 |',
    ].join('\n')
    const summary = buildExcelSheetSummary({ title: 'ledger.xlsx', relPath: '2026/ledger.xlsx', contentMd: md })
    expect(summary).toContain('合同汇总表')
    expect(summary).toContain('约 2 行')
    expect(summary).toContain('关键金额列：合同金额、未收余额')

    const chunks = chunkMarkdown({ title: 'ledger', relPath: '2026/ledger.xlsx', contentMd: md })
    expect(chunks[0].heading_path).toContain('工作簿摘要')
    expect(chunks[0].content).toContain('关键金额列')

    // 长文档目录树 toc_json 写入 kb_documents
    const longMd = [
      '# 第一章 总则',
      '说明一',
      '## 1.1 适用范围',
      '说明二',
      '## 1.2 职责分工',
      '说明三',
      '# 第二章 审批流程',
      '说明四',
    ].join('\n')
    const toc = extractMarkdownToc(longMd)
    expect(toc.length).toBe(4)

    const dir = makeTempDir('tv-p3-toc-')
    trackFile(join(dir, 'handbook.md'), longMd)
    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const sp = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode)
           VALUES ('kb', '制度', ?, '', 'kb_only', '', 1, 1, 0, ?, 'text_only')`,
        )
        .run(dir, now)
      const spaceId = Number(sp.lastInsertRowid)
      await scanSpace(db, spaceId, { nowMs: now })
      const doc = db.prepare(`SELECT toc_json FROM kb_documents WHERE space_id=?`).get(spaceId) as any
      const parsed = JSON.parse(doc.toc_json)
      expect(parsed.length).toBe(4)
      expect(parsed[0].title).toBe('第一章 总则')
    } finally {
      db.close()
      cleanup()
    }
  })
})
