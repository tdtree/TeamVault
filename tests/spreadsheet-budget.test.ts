import { describe, expect, it } from 'vitest'
import {
  MAX_CHUNKS_PER_DOC,
  MAX_PARSED_MD_CHARS,
  parseBufferToMarkdown,
} from '../src/ingest-fs/parser.js'
import { buildExcelSheetSummary, chunkMarkdown } from '../src/kb/chunker.js'
import {
  allocateWaterFill,
  applySpreadsheetSheetBudget,
  splitSummaryText,
} from '../src/kb/spreadsheet-budget.js'
import { buildXlsxBuffer } from '../src/ledger/xlsx-builder.js'

function makeSheetMd(name: string, rowCount: number, filler = '明细数据'): string {
  const rows = Array.from(
    { length: rowCount },
    (_, i) => `| ${i + 1} | ${name}-客户${i + 1} | ${(i + 1) * 100}.00 | ${filler} |`,
  )
  rows[rowCount - 1] = `| 合计 | ${name}-末行总计 | ${rowCount * 100}.00 | 期末汇总 |`
  return [`## ${name}`, '', '| 序号 | 名称 | 金额 | 备注 |', '| --- | --- | --- | --- |', ...rows].join('\n')
}

describe('多工作表公平配额（水注入）与全量总览', () => {
  it('allocateWaterFill：小需求全额满足，剩余额度均分给大需求且不超总预算', () => {
    const alloc = allocateWaterFill([10, 20, 500, 500], 200)
    expect(alloc).toEqual([10, 20, 85, 85])
    expect(alloc.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(200)
    expect(allocateWaterFill([], 100)).toEqual([])
    expect(allocateWaterFill([10, 20], 0)).toEqual([0, 0])
    expect(allocateWaterFill([1, 1, 1], 10)).toEqual([1, 1, 1])
  })

  it('splitSummaryText：按行切分且每块不超过上限', () => {
    const lines = ['表格工作簿摘要：测试', '工作表数量：20', ...Array.from({ length: 20 }, (_, i) => `- 工作表「表${i + 1}」：约 10 行；列名：A、B、C`)]
    const parts = splitSummaryText(lines.join('\n'), 240)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]).toContain('工作表数量：20')
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(240)
  })

  it('20 张工作表（2 大 + 18 小）：小表 100% 保留，大表保留首尾与合计行，摘要列全 20 表', () => {
    const sheets = [
      makeSheetMd('汇总', 10),
      makeSheetMd('大表A', 400, '非常长的明细内容'.repeat(12)),
      ...Array.from({ length: 17 }, (_, i) => makeSheetMd(`公司${i + 1}`, 8)),
      makeSheetMd('大表B', 400, '另一份超长明细内容'.repeat(12)),
    ]
    const rawMd = sheets.join('\n\n')
    expect(rawMd.length).toBeGreaterThan(100_000)

    const budgeted = applySpreadsheetSheetBudget(rawMd, {
      totalMaxChars: 40_000,
      totalMaxChunks: 160,
      chunkMaxChars: 500,
    })
    expect(budgeted.length).toBeLessThanOrEqual(40_000)

    // 18 张小表全部完整保留（包含各自末行合计）
    expect(budgeted).toContain('汇总-末行总计')
    for (let i = 1; i <= 17; i++) {
      expect(budgeted).toContain(`公司${i}-末行总计`)
    }
    // 2 张大表均保留首行、截断提示及末尾合计行，且未重复整表
    expect(budgeted).toContain('大表A-客户1')
    expect(budgeted).toContain('大表A-末行总计')
    expect(budgeted).toContain('大表B-客户1')
    expect(budgeted).toContain('大表B-末行总计')
    expect(budgeted.match(/工作表较长，共约 400 行/g)?.length).toBe(2)

    // 工作簿摘要涵盖全部 20 张表，且标注大表保留的首尾行数（不把尾表重复算作新表）
    const summary = buildExcelSheetSummary({
      title: '多公司台账.xlsx',
      relPath: '多公司台账.xlsx',
      contentMd: budgeted,
    })!
    expect(summary).toContain('工作表数量：20')
    expect(summary).toContain('工作表目录：汇总、大表A、')
    expect(summary).toContain('大表B')
    expect(summary).toContain('已按配额保留前')

    const chunks = chunkMarkdown({
      title: '多公司台账.xlsx',
      relPath: '多公司台账.xlsx',
      contentMd: budgeted,
      maxChars: 500,
      maxChunks: 160,
    })
    expect(chunks.length).toBeLessThanOrEqual(160)
    expect(chunks[0].heading_path).toContain('工作簿摘要')
    expect(chunks[0].content).toContain('工作表数量：20')
    expect(chunks[0].content).toContain('工作表目录：')
    const headings = new Set(chunks.map((c) => c.heading_path))
    expect(headings.has('多公司台账.xlsx > 大表B')).toBe(true)
    expect(headings.has('多公司台账.xlsx > 公司17')).toBe(true)
  })

  it('端到端 parseBufferToMarkdown：首表超 500k 字符时后 19 张小表仍完整入库且不超切片上限', async () => {
    const bigRows: Array<Array<string | number>> = Array.from({ length: 1800 }, (_, i) => [
      i + 1,
      `超长明细项目记录-${i + 1}-${'甲乙丙丁戊己庚辛'.repeat(18)}`,
      (i + 1) * 10,
      '合同结算备注说明内容'.repeat(8),
    ])
    bigRows.push(['合计', '超大首表末尾合计', 999999, '最终结算'])
    const sheets = [
      { name: '超大明细', columns: ['序号', '项目', '金额', '备注'], rows: bigRows },
      ...Array.from({ length: 19 }, (_, i) => ({
        name: `分公司${i + 1}`,
        columns: ['公司', '开票金额', '利润'],
        rows: [
          [`分公司${i + 1}主体`, (i + 1) * 1000, (i + 1) * 200],
          ['小计', (i + 1) * 1000, (i + 1) * 200],
        ],
      })),
    ]
    const xlsx = buildXlsxBuffer(sheets)
    const parsed = await parseBufferToMarkdown(xlsx, {
      relPath: '超大多表测试.xlsx',
      fileExt: 'xlsx',
    })
    expect(parsed.status).toBe('indexed')
    expect(parsed.markdown.length).toBeLessThanOrEqual(MAX_PARSED_MD_CHARS)
    expect(parsed.chunks.length).toBeLessThanOrEqual(MAX_CHUNKS_PER_DOC)
    // 超大首表保留了首尾，且后续 19 张表全部入库
    expect(parsed.markdown).toContain('超长明细项目记录-1-')
    expect(parsed.markdown).toContain('超大首表末尾合计')
    for (let i = 1; i <= 19; i++) {
      expect(parsed.markdown).toContain(`分公司${i}主体`)
    }
    expect(parsed.chunks[0].content).toContain('工作表数量：20')
    expect(parsed.chunks[0].content).toContain('分公司19')
  })
})
