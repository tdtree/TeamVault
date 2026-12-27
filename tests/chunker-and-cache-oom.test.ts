import { describe, expect, it } from 'vitest'
import {
  chunkMarkdown,
  chunkMarkdownStream,
  compactSpreadsheetMarkdown,
} from '../src/kb/chunker.js'
import {
  MAX_CHUNKS_PER_DOC,
  MAX_PARSE_CACHE_JSON_BYTES,
  MAX_PARSED_MD_CHARS,
  parseBufferToMarkdown,
} from '../src/ingest-fs/parser.js'
import { openDatabase } from '../src/ledger/db.js'
import { sha256Buffer } from '../src/perf/stream-blob.js'

describe('chunker 与 parse_cache 内存防护', () => {
  it('超宽表头（>60% maxChars）不会退化为逐字符复制爆堆', () => {
    const emptyTail = ' | '.repeat(180)
    const md = [
      '## 所有业绩汇总',
      '',
      `| 项目名称 | 金额 ${emptyTail}|`,
      `| --- | --- ${'| --- '.repeat(180)}|`,
      ...Array.from({ length: 10 }, (_, i) => `| 第${i + 1}个项目工程施工业绩记录 | ${1000 + i} ${emptyTail}|`),
    ].join('\n')

    const chunks = chunkMarkdown({ title: 'wide', contentMd: md, maxChars: 500 })
    expect(chunks.length).toBeLessThan(30)
    const joined = chunks.map((c) => c.content).join('\n')
    expect(joined).toContain('第1个项目工程施工业绩记录')
    expect(joined).toContain('第10个项目工程施工业绩记录')
  })

  it('compactSpreadsheetMarkdown 剥离尾部空列与全空数据行且保留有效内容', () => {
    const raw = [
      '## 明细表',
      '',
      `| 项目 | 金额${' |  '.repeat(80)} |`,
      `| --- | ---${' | --- '.repeat(80)} |`,
      `|  |  ${' |  '.repeat(80)} |`,
      `| 合同A | 12000${' |  '.repeat(80)} |`,
      '',
      '',
      '',
      '备注行',
    ].join('\n')

    const compact = compactSpreadsheetMarkdown(raw)
    expect(compact.length).toBeLessThan(200)
    expect(compact).toContain('| 项目 | 金额 |')
    expect(compact).toContain('| --- | --- |')
    expect(compact).toContain('| 合同A | 12000 |')
    expect(compact).toContain('备注行')
    expect(compact).not.toContain('|  |  |  |')
  })

  it('chunkMarkdownStream 与 chunkMarkdown 均遵守 maxChunks 上限', () => {
    const md = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 段：${'测试内容'.repeat(40)}`).join('\n\n')
    const a = chunkMarkdown({ title: 'cap', contentMd: md, maxChunks: 5 })
    const b = Array.from(chunkMarkdownStream({ title: 'cap', contentMd: md, maxChunks: 5 }))
    expect(a.length).toBe(5)
    expect(b).toEqual(a)
  })

  it('超长正文会被截断并限制切片数，防止写入超大 parse_cache', async () => {
    const db = openDatabase(':memory:')
    try {
      const longText = Array.from({ length: 12000 }, (_, i) => `row-${i}: ${'x'.repeat(55)}`).join('\n')
      expect(longText.length).toBeGreaterThan(MAX_PARSED_MD_CHARS)
      const buf = Buffer.from(longText, 'utf8')
      const res = await parseBufferToMarkdown(buf, { db, relPath: 'huge.txt', fileExt: 'txt' })
      expect(res.status).toBe('indexed')
      expect(res.markdown.length).toBeLessThanOrEqual(MAX_PARSED_MD_CHARS + 120)
      expect(res.markdown).toContain('已截断保留前')
      expect(res.chunks.length).toBeLessThanOrEqual(MAX_CHUNKS_PER_DOC)
    } finally {
      db.close()
    }
  })

  it('命中存量超大 parse_cache.chunks_json (>2MB) 时跳过反序列化并安全重切', async () => {
    const db = openDatabase(':memory:')
    try {
      const buf = Buffer.from('# 合同\n\n甲方：A 公司\n\n乙方：B 公司\n\n金额：10000 元', 'utf8')
      const hash = sha256Buffer(buf)
      const bloatedJson = '[' + '"a",'.repeat(Math.ceil(MAX_PARSE_CACHE_JSON_BYTES / 4) + 10) + '"b"]'
      expect(bloatedJson.length).toBeGreaterThan(MAX_PARSE_CACHE_JSON_BYTES)
      db.prepare(
        `INSERT INTO parse_cache (content_hash, parsed_md, ocr_pages, chunks_json, embed_model, updated_at)
         VALUES (?, ?, 0, ?, '', ?)`,
      ).run(hash, buf.toString('utf8'), bloatedJson, Date.now())

      const res = await parseBufferToMarkdown(buf, { db, relPath: 'contract.md', fileExt: 'md' })
      expect(res.fromCache).toBe(true)
      expect(res.status).toBe('indexed')
      expect(res.chunks.length).toBeGreaterThan(0)
      expect(res.chunks[0].content).toContain('甲方：A 公司')
    } finally {
      db.close()
    }
  })
})
