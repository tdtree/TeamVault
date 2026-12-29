import { existsSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { parseBufferToMarkdown, parseFileToMarkdown } from '../src/ingest-fs/parser.js'
import {
  buildExcelSheetSummary,
  chunkMarkdown,
  compactSpreadsheetMarkdown,
} from '../src/kb/chunker.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createZipBuffer } from '../src/perf/zip-util.js'
import { buildStructuredPreview } from '../src/server/file-preview-ext.js'
import { filePreviewJs } from '../src/ui/kit/file-preview.js'

const TEMP_FILES: string[] = []
const OPEN_DBS: Db[] = []

afterEach(() => {
  while (OPEN_DBS.length > 0) OPEN_DBS.pop()?.close()
  while (TEMP_FILES.length > 0) {
    const f = TEMP_FILES.pop()!
    try {
      unlinkSync(f)
    } catch {
      /* ignore */
    }
  }
})

function buildCustomXlsx(sheets: Array<{ name: string; xml: string; state?: string }>): Buffer {
  const overrides = sheets
    .map(
      (_s, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('')
  const wbSheets = sheets
    .map(
      (s, i) =>
        `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`,
    )
    .join('')
  const rels = sheets
    .map(
      (_s, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    )
    .join('')

  return createZipBuffer([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`,
      ),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wbSheets}</sheets></workbook>`,
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
      ),
    },
    ...sheets.map((s, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${s.xml}`),
    })),
  ])
}

describe('合并单元格工作簿解析与切片质量', () => {
  it('compactSpreadsheetMarkdown 修复空表头导致的孤立分隔行并保留标题横幅与单列表', () => {
    const raw = [
      '## 利润汇总',
      '',
      '|  |  |  |',
      '| --- | --- | --- |',
      '| 2026年利润汇总 |  |  |',
      '| 公司 | 利润 | 开票 |',
      '| 甲公司 | 100 | 200 |',
      '',
      '## 单列表',
      '',
      '|  |',
      '| --- |',
      '| 备注甲 |',
      '| 备注乙 |',
    ].join('\n')

    const compact = compactSpreadsheetMarkdown(raw)
    expect(compact).toContain('2026年利润汇总\n\n| 公司 | 利润 | 开票 |\n| --- | --- | --- |\n| 甲公司 | 100 | 200 |')
    expect(compact).toContain('| 备注甲 |\n| --- |\n| 备注乙 |')

    const summary = buildExcelSheetSummary({
      title: 'report.xlsx',
      relPath: 'report.xlsx',
      contentMd: compact,
    })
    expect(summary).toContain('工作表数量：2')
    expect(summary).toContain('利润汇总')
    expect(summary).toContain('列名：公司、利润、开票')
  })

  it('多 Sheet 合并单元格 .xlsx：横幅提升、二级表头折叠、纵向合并填充、摘要与续表头完整', async () => {
    const sheet1Rows = [
      '<row r="1"><c r="A1" t="inlineStr"><is><t>2026年各公司利润与开票汇总</t></is></c></row>',
      '<row r="2"><c r="A2" t="inlineStr"><is><t>公司</t></is></c><c r="B2" t="inlineStr"><is><t>一季度</t></is></c><c r="D2" t="inlineStr"><is><t>二季度</t></is></c></row>',
      '<row r="3"><c r="B3" t="inlineStr"><is><t>利润</t></is></c><c r="C3" t="inlineStr"><is><t>开票</t></is></c><c r="D3" t="inlineStr"><is><t>利润</t></is></c><c r="E3" t="inlineStr"><is><t>开票</t></is></c></row>',
      '<row r="4"><c r="A4" t="inlineStr"><is><t>甲公司</t></is></c><c r="B4"><v>100</v></c><c r="C4"><v>200</v></c><c r="D4"><v>150</v></c><c r="E4"><v>250</v></c></row>',
      '<row r="5"><c r="A5" t="inlineStr"><is><t>集团板块</t></is></c><c r="B5"><v>300</v></c><c r="C5"><v>400</v></c><c r="D5"><v>350</v></c><c r="E5"><v>450</v></c></row>',
      '<row r="6"><c r="B6"><v>500</v></c><c r="C6"><v>600</v></c><c r="D6"><v>550</v></c><c r="E6"><v>650</v></c></row>',
      ...Array.from(
        { length: 8 },
        (_, i) =>
          `<row r="${7 + i}"><c r="A${7 + i}" t="inlineStr"><is><t>子公司${i + 1}</t></is></c><c r="B${7 + i}"><v>${1000 + i}</v></c><c r="C${7 + i}"><v>${2000 + i}</v></c><c r="D${7 + i}"><v>${3000 + i}</v></c><c r="E${7 + i}"><v>${4000 + i}</v></c></row>`,
      ),
    ].join('')
    const sheet1Xml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet1Rows}</sheetData><mergeCells count="4"><mergeCell ref="A1:E1"/><mergeCell ref="B2:C2"/><mergeCell ref="D2:E2"/><mergeCell ref="A5:A6"/></mergeCells></worksheet>`
    const sheet2Xml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>发票号</t></is></c><c r="B1" t="inlineStr"><is><t>客户</t></is></c><c r="C1" t="inlineStr"><is><t>金额</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>FP-001</t></is></c><c r="B2" t="inlineStr"><is><t>甲公司</t></is></c><c r="C2"><v>12345.67</v></c></row></sheetData></worksheet>`

    const xlsx = buildCustomXlsx([
      { name: '利润汇总', xml: sheet1Xml },
      { name: '开票明细', xml: sheet2Xml },
    ])

    const db = openDatabase(':memory:')
    OPEN_DBS.push(db)
    const parsed = await parseBufferToMarkdown(xlsx, {
      db,
      relPath: '各公司利润与开票数据-2026.xlsx',
      fileExt: 'xlsx',
    })
    expect(parsed.status).toBe('indexed')
    // 标题横幅只出现一次，未被复制成 5 列
    expect(parsed.markdown.match(/2026年各公司利润与开票汇总/g)?.length).toBe(1)
    // 二级合并表头折叠
    expect(parsed.markdown).toContain('| 公司 | 一季度-利润 | 一季度-开票 | 二季度-利润 | 二季度-开票 |')
    // 纵向合并 A5:A6 向下填充
    expect(parsed.markdown).toContain('| 集团板块 | 300 | 400 | 350 | 450 |')
    expect(parsed.markdown).toContain('| 集团板块 | 500 | 600 | 550 | 650 |')
    // 工作簿摘要完整包含两个工作表
    expect(parsed.chunks[0].heading_path).toContain('工作簿摘要')
    expect(parsed.chunks[0].content).toContain('工作表数量：2')
    expect(parsed.chunks[0].content).toContain('利润汇总')
    expect(parsed.chunks[0].content).toContain('开票明细')

    // 长表切片续表头正确复制真实列名（标题横幅若单独成块则跳过纯横幅块）
    const tightChunks = chunkMarkdown({
      title: '各公司利润与开票数据-2026.xlsx',
      relPath: '各公司利润与开票数据-2026.xlsx',
      contentMd: parsed.markdown,
      maxChars: 240,
    })
    const profitTableChunks = tightChunks.filter(
      (c) => c.heading_path.endsWith('利润汇总') && c.content.includes('|'),
    )
    expect(profitTableChunks.length).toBeGreaterThan(1)
    for (const c of profitTableChunks) {
      expect(c.content).toContain('| 公司 | 一季度-利润 | 一季度-开票 | 二季度-利润 | 二季度-开票 |')
    }

    // 同步验证 file 路径入口
    const dir = mkdtempSync(join(tmpdir(), 'tv-merge-'))
    const filePath = join(dir, 'sample.xlsx')
    writeFileSync(filePath, xlsx)
    TEMP_FILES.push(filePath)
    const fromFile = await parseFileToMarkdown(filePath, { relPath: 'sample.xlsx', fileExt: 'xlsx' })
    expect(fromFile.markdown).toContain('| 集团板块 | 500 | 600 | 550 | 650 |')
  })

  it('单工作表且存在前置空行/空列时仍准确对齐合并区间', async () => {
    const sheetXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="B2" t="inlineStr"><is><t>板块</t></is></c><c r="C2" t="inlineStr"><is><t>项目</t></is></c><c r="D2" t="inlineStr"><is><t>金额</t></is></c></row><row r="3"><c r="B3" t="inlineStr"><is><t>一区</t></is></c><c r="C3" t="inlineStr"><is><t>P1</t></is></c><c r="D3"><v>10</v></c></row><row r="4"><c r="C4" t="inlineStr"><is><t>P2</t></is></c><c r="D4"><v>20</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="B3:B4"/></mergeCells></worksheet>`
    const xlsx = buildCustomXlsx([{ name: '明细', xml: sheetXml }])
    const res = await parseBufferToMarkdown(xlsx, { relPath: 'single.xlsx', fileExt: 'xlsx' })
    expect(res.status).toBe('indexed')
    expect(res.markdown).toContain('| 一区 | P1 | 10 |')
    expect(res.markdown).toContain('| 一区 | P2 | 20 |')
  })
})

describe('在线表格预览多工作表按需拉取', () => {
  it('tv-worker excel-preview 支持默认选中首个非空表并按 sheet 参数读取第 2+ 表', async () => {
    const workerBin = join(process.cwd(), 'crates', 'tv-worker', 'target', 'release', 'tv-worker.exe')
    if (!existsSync(workerBin)) return
    const prevBin = process.env.TV_WORKER_BIN
    process.env.TV_WORKER_BIN = workerBin
    try {
      const db = openDatabase(':memory:')
      OPEN_DBS.push(db)
      const nasDir = mkdtempSync(join(tmpdir(), 'tv-wb-pv-'))
      const filePath = join(nasDir, 'multi.xlsx')
      TEMP_FILES.push(filePath)
      const xlsx = buildCustomXlsx([
        {
          name: '空表',
          xml: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`,
        },
        {
          name: '利润汇总',
          xml: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>公司</t></is></c><c r="B1" t="inlineStr"><is><t>利润</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>甲公司</t></is></c><c r="B2"><v>100</v></c></row></sheetData></worksheet>`,
        },
        {
          name: '开票明细',
          xml: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>发票号</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>FP-9</t></is></c><c r="B2"><v>888</v></c></row></sheetData></worksheet>`,
        },
      ])
      writeFileSync(filePath, xlsx)
      const spaceId = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('sp', '测试盘', ?, '', 'kb_only', 0, 1, 0, ?)`,
          )
          .run(nasDir, Date.now()).lastInsertRowid,
      )
      const admin = {
        id: 1,
        username: 'admin',
        display_name: 'Admin',
        is_admin: 1,
        can_view_finance: 1,
        can_view_all_quotes: 1,
        can_edit_ledger: 1,
        can_manage_kb: 1,
        space_ids_json: '[]',
        must_change_password: 0,
      }
      const first = await buildStructuredPreview(db, nasDir, admin, `nas:${spaceId}:multi.xlsx`)
      expect(first.activeSheet).toBe('利润汇总')
      expect(first.sheets.map((s: any) => s.name)).toEqual(['空表', '利润汇总', '开票明细'])
      expect(first.sheets[1].rows).toEqual([['甲公司', '100']])
      expect(first.sheets[2].rows).toEqual([])

      const second = await buildStructuredPreview(db, nasDir, admin, `nas:${spaceId}:multi.xlsx`, {
        sheet: '开票明细',
      })
      expect(second.activeSheet).toBe('开票明细')
      expect(second.columns).toEqual(['发票号', '金额'])
      expect(second.rows).toEqual([['FP-9', '888']])
    } finally {
      if (prevBin === undefined) delete process.env.TV_WORKER_BIN
      else process.env.TV_WORKER_BIN = prevBin
    }
  })

  it('filePreviewJs 切到未加载的工作表 tab 时按需请求后端并缓存，且忽略过期响应', async () => {
    const calls: string[] = []
    const resolvers = new Map<string, (v: any) => void>()
    const makeEl = (id = '') => {
      const el: any = {
        id,
        innerHTML: '',
        textContent: '',
        style: {},
        attrs: {} as Record<string, string>,
        tabs: [] as any[],
        onclick: null,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v
        },
        getAttribute(k: string) {
          return this.attrs[k] ?? null
        },
        querySelector(sel: string) {
          if (sel === '#fpTitle') return titleEl
          if (sel === '#fpDl') return dlEl
          if (sel === '#fpBar') return barEl
          if (sel === '#fpViewer') return viewerEl
          return null
        },
        querySelectorAll(sel: string) {
          if (sel === '[data-fp-sheet]') {
            const matches = [...String(this.innerHTML).matchAll(/data-fp-sheet="(\d+)"/g)]
            this.tabs = matches.map((m) => {
              const t = makeEl()
              t.attrs['data-fp-sheet'] = m[1]
              return t
            })
            return this.tabs
          }
          return []
        },
      }
      return el
    }
    const titleEl = makeEl('fpTitle')
    const dlEl = makeEl('fpDl')
    const barEl = makeEl('fpBar')
    const viewerEl = makeEl('fpViewer')
    const overlayEl = makeEl('tv-preview-overlay')

    const sandbox: any = {
      window: {},
      document: {
        body: { appendChild: () => {} },
        getElementById: (id: string) => (id === 'tv-preview-overlay' ? overlayEl : null),
        createElement: () => overlayEl,
        addEventListener: () => {},
      },
      encodeURIComponent,
      Number,
      String,
      Array,
      Boolean,
      Math,
      isFinite,
    }
    sandbox.window = sandbox
    sandbox.TV = {
      esc: (s: any) => String(s ?? ''),
      icon: () => '',
      toast: () => {},
      copyText: () => Promise.resolve(),
      fpExt: {
        classify: () => ({ ext: 'xlsx', kind: 'sheet' }),
        previewUrl: (r: string) => `/dl?ref=${encodeURIComponent(r)}`,
        sheetsOf: (d: any) =>
          (d.sheets || []).map((s: any) => ({
            name: s.name,
            columns: s.columns || [],
            rows: s.rows || [],
            totalRows: s.totalRows || 0,
          })),
        sheetTabsHtml: (sheets: any[], active: number) =>
          sheets
            .map(
              (s, i) =>
                `<button data-fp-sheet="${i}" class="${i === active ? 'active' : ''}">${s.name}</button>`,
            )
            .join(''),
        tableHtml: (sh: any) => `<table>${sh.name}:${JSON.stringify(sh.rows || [])}</table>`,
        binaryHtml: (_d: any, _r: any, _l: any, _t: any, note: string) => `<div>${note}</div>`,
      },
      api: (_method: string, url: string) => {
        calls.push(url)
        return new Promise((resolve) => {
          resolvers.set(url, resolve)
        })
      },
    }

    vm.runInNewContext(filePreviewJs, sandbox)
    sandbox.TV.previewFile('nas:1:multi.xlsx', 'multi.xlsx', '')

    // 首次请求无 sheet 参数，activeSheet 为 index=1（利润汇总）
    expect(calls).toHaveLength(1)
    resolvers.get(calls[0])!({
      kind: 'table',
      activeSheet: '利润汇总',
      sheets: [
        { name: '空表', columns: [], rows: [], totalRows: 0 },
        { name: '利润汇总', columns: ['公司', '利润'], rows: [['甲公司', '100']], totalRows: 1 },
        { name: '开票明细', columns: [], rows: [], totalRows: 2 },
      ],
    })
    await new Promise((r) => setImmediate(r))
    expect(viewerEl.innerHTML).toContain('利润汇总:[["甲公司","100"]]')

    // 快速依次点击 tab 0（空表）和 tab 2（开票明细），先让 tab 2 返回、再让 tab 0 返回
    viewerEl.tabs[0].onclick()
    viewerEl.tabs[2].onclick()
    expect(calls).toHaveLength(3)
    expect(calls[1]).toContain('sheet=' + encodeURIComponent('空表'))
    expect(calls[2]).toContain('sheet=' + encodeURIComponent('开票明细'))

    resolvers.get(calls[2])!({
      kind: 'table',
      activeSheet: '开票明细',
      columns: ['发票号', '金额'],
      rows: [['FP-9', '888']],
      totalRows: 1,
      sheets: [{ name: '开票明细', columns: ['发票号', '金额'], rows: [['FP-9', '888']], totalRows: 1 }],
    })
    await new Promise((r) => setImmediate(r))
    expect(viewerEl.innerHTML).toContain('开票明细:[["FP-9","888"]]')

    // 迟到的 tab 0 响应不得覆盖当前显示的 tab 2
    resolvers.get(calls[1])!({
      kind: 'table',
      activeSheet: '空表',
      columns: [],
      rows: [],
      totalRows: 0,
      sheets: [{ name: '空表', columns: [], rows: [], totalRows: 0 }],
    })
    await new Promise((r) => setImmediate(r))
    expect(viewerEl.innerHTML).toContain('开票明细:[["FP-9","888"]]')

    // 切回已缓存的 tab 1 再切回 tab 2，均不触发新请求
    viewerEl.tabs[1].onclick()
    expect(viewerEl.innerHTML).toContain('利润汇总:[["甲公司","100"]]')
    viewerEl.tabs[2].onclick()
    expect(viewerEl.innerHTML).toContain('开票明细:[["FP-9","888"]]')
    expect(calls).toHaveLength(3)
  })
})
