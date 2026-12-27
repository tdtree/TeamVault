import { createZipBuffer } from '../perf/zip-util.js'

export interface XlsxSheetInput {
  name: string
  columns: string[]
  rows: Array<Array<string | number | boolean | null | undefined>>
}

const XML_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
const P = 'http://schemas.openxmlformats.org'
const REL = `${P}/officeDocument/2006/relationships`

function escXml(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function colName(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function sanitizeSheetNames(sheets: XlsxSheetInput[]): string[] {
  const used = new Set<string>()
  return sheets.map((sheet, i) => {
    const base = String(sheet.name ?? '').replace(/[\\/?*[\]:]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || `Sheet${i + 1}`
    let name = base
    let n = 2
    while (used.has(name.toLowerCase())) {
      const suffix = `_${n++}`
      name = base.slice(0, 31 - suffix.length) + suffix
    }
    used.add(name.toLowerCase())
    return name
  })
}

function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1
  return width
}

function cellXml(ref: string, value: string | number | boolean | null | undefined, header: boolean): string {
  if (header) return `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${escXml(value)}</t></is></c>`
  if (value === null || value === undefined || value === '') return `<c r="${ref}" s="3"/>`
  if (typeof value === 'number') return Number.isFinite(value) ? `<c r="${ref}" s="2"><v>${String(value)}</v></c>` : `<c r="${ref}" s="3"/>`
  if (typeof value === 'boolean') return `<c r="${ref}" t="b" s="3"><v>${value ? 1 : 0}</v></c>`
  return `<c r="${ref}" t="inlineStr" s="3"><is><t xml:space="preserve">${escXml(value)}</t></is></c>`
}

function sheetXml(sheet: XlsxSheetInput): string {
  const columns = (sheet.columns ?? []).map((c) => String(c ?? ''))
  const rows = Array.isArray(sheet.rows) ? sheet.rows : []
  let colCount = Math.max(1, columns.length)
  for (const r of rows) {
    if (Array.isArray(r) && r.length > colCount) colCount = r.length
  }
  const widths = new Array<number>(colCount).fill(8)
  for (let c = 0; c < colCount; c++) {
    let maxW = displayWidth(columns[c] ?? '')
    for (const row of rows) {
      const v = Array.isArray(row) ? row[c] : undefined
      maxW = Math.max(maxW, displayWidth(v === null || v === undefined ? '' : String(v)))
    }
    widths[c] = Math.min(60, Math.max(8, maxW + 2))
  }
  const colsXml = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w.toFixed(1)}" customWidth="1"/>`).join('')
  const rowXml: string[] = []
  if (columns.length > 0) {
    rowXml.push(`<row r="1">${columns.map((v, c) => cellXml(`${colName(c)}1`, v, true)).join('')}</row>`)
  }
  for (let r = 0; r < rows.length; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : []
    const rowNo = r + 2
    const cells = row.map((v, c) => cellXml(`${colName(c)}${rowNo}`, v, false)).join('')
    rowXml.push(`<row r="${rowNo}">${cells}</row>`)
  }
  return `${XML_HEAD}<worksheet xmlns="${P}/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${colsXml}</cols><sheetData>${rowXml.join('')}</sheetData></worksheet>`
}

const STYLES_XML = `${XML_HEAD}<styleSheet xmlns="${P}/spreadsheetml/2006/main">` +
  `<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
  `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>` +
  `<fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/><bgColor indexed="64"/></patternFill></fill></fills>` +
  `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
  `<border><left style="thin"><color rgb="FF9CA3AF"/></left><right style="thin"><color rgb="FF9CA3AF"/></right>` +
  `<top style="thin"><color rgb="FF9CA3AF"/></top><bottom style="thin"><color rgb="FF9CA3AF"/></bottom><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">` +
  `<alignment horizontal="center" vertical="center"/></xf>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/></cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`

export function buildXlsxBuffer(sheets: XlsxSheetInput[]): Buffer {
  const list = Array.isArray(sheets) && sheets.length > 0 ? sheets : [{ name: 'Sheet1', columns: [], rows: [] }]
  const names = sanitizeSheetNames(list)
  const contentTypes = `${XML_HEAD}<Types xmlns="${P}/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    list.map((_s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    `</Types>`
  const rootRels = `${XML_HEAD}<Relationships xmlns="${P}/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  const workbook = `${XML_HEAD}<workbook xmlns="${P}/spreadsheetml/2006/main" xmlns:r="${REL}">` +
    `<sheets>${names.map((n, i) => `<sheet name="${escXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`
  const workbookRels = `${XML_HEAD}<Relationships xmlns="${P}/package/2006/relationships">` +
    list.map((_s, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${list.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
  const zipFile = (name: string, xml: string) => ({ name, data: Buffer.from(xml, 'utf8'), method: 'deflate' as const })
  const entries = [
    zipFile('[Content_Types].xml', contentTypes),
    zipFile('_rels/.rels', rootRels),
    zipFile('xl/workbook.xml', workbook),
    zipFile('xl/_rels/workbook.xml.rels', workbookRels),
    zipFile('xl/styles.xml', STYLES_XML),
    ...list.map((sheet, i) => zipFile(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheet))),
  ]
  return createZipBuffer(entries)
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  let text = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value)
  // 防公式注入：危险前缀字符串前置换行安全的单引号
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export function buildCsvBuffer(columns: string[], rows: Array<Array<unknown>>): Buffer {
  const lines: string[] = [(columns ?? []).map((c) => csvCell(c)).join(',')]
  for (const row of rows ?? []) {
    const cells = Array.isArray(row) ? row : []
    lines.push(cells.map((v) => csvCell(v)).join(','))
  }
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8')
}
