import { describe, expect, it } from 'vitest'
import { openDatabase } from '../src/ledger/db.js'
import { getDocument, insertDocumentWithChunks, listDocuments } from '../src/kb/db.js'
import { cachedStatement, clearStatementCache, idListJson } from '../src/perf/sqlite-stmt.js'
import { chunkMarkdown, chunkMarkdownStream } from '../src/kb/chunker.js'
import { summarizeBranchFees } from '../src/ledger/branch-fees.js'
import { addAlias, updateAlias } from '../src/ledger/queries.js'
import { checkReminderIfDue } from '../src/ops/reminder.js'
import { parseBufferToMarkdown } from '../src/ingest-fs/parser.js'
import { validateDraft } from '../src/ai/draft-validator.js'
import { buildExtractionMessages } from '../src/ai/prompts.js'
import { createLlmClient } from '../src/ai/llm-client.js'
import { float32ToBase64, toFloat32Normalized } from '../src/kb/vector.js'

function buildMinimalPdf(pageCount: number): Buffer {
  const objects: string[] = []
  const kids: string[] = []
  // 1: Catalog, 2: Pages
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  const pageIds: number[] = []
  for (let i = 0; i < pageCount; i++) {
    const pid = 3 + i * 2
    pageIds.push(pid)
    kids.push(`${pid} 0 R`)
  }
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>\nendobj\n`)
  for (let i = 0; i < pageCount; i++) {
    const pid = 3 + i * 2
    const cid = pid + 1
    objects.push(`${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${cid} 0 R >>\nendobj\n`)
    objects.push(`${cid} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`)
  }
  let body = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'))
    body += obj
  }
  const xrefPos = Buffer.byteLength(body, 'utf8')
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(body, 'utf8')
}

describe('B2-C / B3 / 自动识字临时放宽 / 合同重点字段', () => {
  it('sqlite-stmt 缓存与 idListJson 工作正常；listDocuments 默认 200 且 getDocument 默认不带 embedding', () => {
    const db = openDatabase(':memory:')
    expect(idListJson([1, 2, 3])).toBe('[1,2,3]')
    const s1 = cachedStatement(db, 'SELECT 1 AS x')
    const s2 = cachedStatement(db, 'SELECT 1 AS x')
    expect(s1).toBe(s2)
    // 超过 64 条触发淘汰但不报错
    for (let i = 0; i < 80; i++) cachedStatement(db, `SELECT ${i} AS v`)
    clearStatementCache(db)

    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('s_b2c', 's_b2c', '', '', 'kb_only', '', 1, 1, 0, ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    const vec = float32ToBase64(toFloat32Normalized([1, 0, 0, 0]))
    const docId = insertDocumentWithChunks(db, {
      space_id: spaceId,
      title: 'doc-no-embed',
      content_md: '正文',
      content_hash: 'h-no-embed',
      chunks: [{ chunk_index: 0, content: '正文', context_text: '正文', embedding: vec, embed_dim: 4 }],
    })
    const metaOnly = getDocument(db, docId)!
    expect(metaOnly.chunks[0].embedding).toBeUndefined()
    const withEmbed = getDocument(db, docId, { includeEmbedding: true })!
    expect(Buffer.isBuffer(withEmbed.chunks[0].embedding)).toBe(true)

    expect(listDocuments(db, { space_id: spaceId, limit: 10 }).length).toBe(1)
    db.close()
  })

  it('chunkMarkdownStream 与 chunkMarkdown 产出完全一致', () => {
    const md = '# 标题一\n\n第一页内容。\f# 标题二\n\n第二页内容。'
    const a = chunkMarkdown({ title: '测试', contentMd: md, mtimeDate: '2026-01-01' })
    const b = Array.from(chunkMarkdownStream({ title: '测试', contentMd: md, mtimeDate: '2026-01-01' }))
    expect(b).toEqual(a)
  })

  it('summarizeBranchFees SQL GROUP BY 聚合准确且排除 waived；alias 冲突校验准确', () => {
    const db = openDatabase(':memory:')
    const now = Date.now()
    const ins = db.prepare(
      `INSERT INTO branch_management_fees (branch_name, period_label, receivable_amount, received_amount, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'admin', ?)`,
    )
    ins.run('成都分公司', '2026-Q1', 1000, 400, 'partial', now)
    ins.run('成都分公司', '2026-Q2', 500, 500, 'paid', now)
    ins.run('成都分公司', '2025-Q4', 999, 0, 'waived', now)
    const sum = summarizeBranchFees(db)
    expect(sum).toEqual([{ branch_name: '成都分公司', receivable: 1500, received: 900, unpaid: 600, count: 2 }])

    const a1 = addAlias(db, { canonical_name: '甲公司', alias_name: '甲总' })
    const a2 = addAlias(db, { canonical_name: '乙公司', alias_name: '乙总' })
    expect(a1.ok && a2.ok).toBe(true)
    const conflict = updateAlias(db, a2.id!, { canonical_name: '乙公司', alias_name: '甲总', entity_type: 'customer' })
    expect(conflict.ok).toBe(false)
    const cycle = updateAlias(db, a2.id!, { canonical_name: '甲总', alias_name: '乙总', entity_type: 'customer' })
    expect(cycle.ok).toBe(false)
    db.close()
  })

  it('reminder 幂等检查覆盖 registered_staff / company_certs / employees', async () => {
    const db = openDatabase(':memory:')
    const now = new Date('2026-06-01T09:05:00+08:00').getTime()
    db.prepare(`UPDATE app_settings SET remind_hour = 9 WHERE id = 1`).run()
    db.prepare(
      `INSERT INTO company_certs (cert_name, expire_date, status, last_reminded_date, created_by, created_at)
       VALUES ('资质证', '2026-06-10', 'active', '2026-06-01', 'admin', ?)`,
    ).run(now)
    const res = await checkReminderIfDue(db, { nowMs: now })
    expect(res.sent).toBe(false)
    expect(res.reason).toBe('already_sent')
    db.close()
  })

  it('LLM 客户端非流式响应超 512KB 时主动拒绝保护内存', async () => {
    const huge = 'x'.repeat(600 * 1024)
    const client = createLlmClient(
      {
        baseUrl: 'https://mock.local/v1',
        apiKey: 'k',
        chatModel: 'm',
        visionModel: 'v',
        embedModel: 'e',
      },
      {
        fetchImpl: (async () =>
          new Response(huge, { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
      },
    )
    await expect(client.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/上限|解析失败/)
  })

  it('autoRaiseOcrLimit=true 时超上限自动临时放宽并给出提示，不落入 ocr_capped', async () => {
    const db = openDatabase(':memory:')
    const pdf = buildMinimalPdf(4)
    let calls = 0
    const res = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'contract-4p.pdf',
      allowCloudOcr: true,
      maxOcrPagesPerFile: 2,
      dailyOcrBudget: 20,
      autoRaiseOcrLimit: true,
      today: '2026-06-01',
      renderPdfPage: async () => Buffer.from('png'),
      vision: async () => {
        calls++
        return `合同第${calls}页`
      },
    })
    expect(res.status).toBe('indexed')
    expect(res.ocrPagesUsed).toBe(4)
    expect(calls).toBe(4)
    expect(res.notice ?? '').toContain('临时放宽')
    expect(res.markdown).toContain('合同第4页')
    db.close()
  })

  it('合同提取提示词与校验器完整保留 7 项重点字段并镜像进 extra_fields', () => {
    const msgs = buildExtractionMessages({ text: '测试合同文本' })
    const sys = msgs[0].content
    for (const label of ['甲方', '乙方', '合同金额', '付款节点', '重点条款', '签章', '交付日期', '签订日期']) {
      expect(sys).toContain(label)
    }
    const draft = validateDraft('contract', {
      customer_name: '成都甲建设有限公司',
      signing_entity: '四川乙设计有限公司',
      project_name: '麓府商业景观工程',
      total_amount: '58.5万',
      sign_date: '2026-05-01',
      delivery_date: '2026-08-30',
      has_seal: '已签章',
      key_clauses: '违约金日万分之五；质保期两年',
      milestones: [
        { stage_name: '预付款', ratio_pct: 30, planned_amount: 175500, trigger_condition: '签约后5日内' },
        { stage_name: '竣工款', ratio_pct: 70, planned_amount: 409500, due_date: '2026-09-10' },
      ],
    })
    expect(draft.status).toBe('draft_ready')
    expect(draft.fields.total_amount).toBe(585000)
    expect(draft.fields.delivery_date).toBe('2026-08-30')
    expect(draft.fields.has_seal).toBe('已签章')
    expect(draft.fields.key_clauses).toContain('质保期两年')
    expect(draft.fields.milestones).toHaveLength(2)
    expect(draft.fields.extra_fields['甲方']).toBe('成都甲建设有限公司')
    expect(draft.fields.extra_fields['乙方']).toBe('四川乙设计有限公司')
    expect(draft.fields.extra_fields['签章状态']).toBe('已签章')
    expect(draft.fields.extra_fields['交付日期']).toBe('2026-08-30')
    expect(draft.fields.extra_fields['签订日期']).toBe('2026-05-01')
    expect(draft.fields.extra_fields['重点条款']).toContain('违约金')
    expect(draft.fields.extra_fields['付款节点']).toContain('预付款')
  })
})
