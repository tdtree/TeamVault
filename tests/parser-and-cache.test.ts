import { afterAll, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { assertSafeArchiveEntryPath } from '../src/auth/permissions.js'
import { openDatabase } from '../src/ledger/db.js'
import { chunkMarkdown } from '../src/kb/chunker.js'
import { base64ToFloat32 } from '../src/kb/vector.js'
import { searchFts, listDocuments, getDocument } from '../src/kb/db.js'
import {
  collectArchiveEntries,
  extractEntryToBuffer,
  extractEntryToTemp,
  isArchiveExt,
  isArchivePath,
  listArchiveEntries,
} from '../src/ingest-fs/archive.js'
import { isIgnored, loadIgnoreRules } from '../src/ingest-fs/ignore.js'
import {
  parseBufferToMarkdown,
  parseFileToMarkdown,
  type ParseOptions,
} from '../src/ingest-fs/parser.js'
import { getScanProgress, scanAllSpaces, scanSpace, startScanLoop } from '../src/ingest-fs/scanner.js'

// ==================== 测试基建（临时目录 / zip / pdf 构造） ====================

const tempDirs: string[] = []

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

afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

function writeFileAt(root: string, rel: string, content: string | Buffer): string {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

let crcTable: Uint32Array | null = null
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipInput {
  name: string
  data?: Buffer | string
  encrypted?: boolean
}

// 手写最小 zip（store 模式），用于构造 Zip Slip / 加密包 / 嵌套包测试夹具
function buildZip(entries: ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8')
    const flags = 0x0800 | (e.encrypted ? 1 : 0)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

// 构造最小合法 PDF；pageContents 传 null 表示空白页（会被 pdf-inspector 判定为缺字页）
function buildPdf(pageContents: Array<string | null>): Buffer {
  const objs: string[] = []
  const n = pageContents.length
  objs.push('<< /Type /Catalog /Pages 2 0 R >>')
  const kids: string[] = []
  for (let i = 0; i < n; i++) kids.push(`${4 + i * 2} 0 R`)
  objs.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${n} >>`)
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  for (let i = 0; i < n; i++) {
    const body = pageContents[i] ?? ''
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    )
    objs.push(`<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`)
  }
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`
  }
  const xrefPos = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

const PDF_TEXT_PAGE = 'BT /F1 18 Tf 72 760 Td (Hello Contract 12345 Invoice Amount) Tj ET'

function tvTempFiles(): string[] {
  const dir = join(tmpdir(), 'teamvault')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir).filter(
      (n) => n.startsWith('tv-pg-') || n.startsWith('tv-src-') || n.startsWith('tv-ex-'),
    )
  } catch {
    return []
  }
}

// ==================== 解析管道与 parse_cache ====================

describe('解析管道与 parse_cache 复用', () => {
  it('移动/改名后命中 parse_cache：0 解析 0 OCR 0 embedding', async () => {
    const db = openDatabase(':memory:')
    const dir = makeTempDir('tv-cache')
    const md = [
      '# 采购合同',
      '',
      '## 合同条款',
      '',
      '### 付款节点',
      '',
      '- 预付款 30%：合同签订后 7 日内支付。',
      '- 验收款 60%：项目验收合格后 15 日内支付。',
      '- 质保金 10%：质保期满后支付。',
      '',
      '## 违约责任',
      '',
      '逾期付款按日万分之五计算违约金。',
    ].join('\n')
    const originalPath = writeFileAt(dir, 'contracts/采购合同.md', md)

    let embedCalls = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls++
      return texts.map(() => [1, 2, 3])
    }
    const opts: ParseOptions = {
      db,
      relPath: 'contracts/采购合同.md',
      mtimeDate: '2025-02-01',
      title: '采购合同',
      embed,
      embedModel: 'test-embed-model',
      nowMs: 1_700_000_000_000,
    }

    const first = await parseFileToMarkdown(originalPath, opts)
    expect(first.status).toBe('indexed')
    expect(first.fromCache).toBe(false)
    expect(first.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(first.markdown).toContain('预付款 30%')
    expect(first.chunks.length).toBeGreaterThan(0)
    expect(embedCalls).toBe(1)

    const chunk0 = first.chunks[0]
    expect(chunk0.heading_path).toContain('采购合同')
    expect(chunk0.context_text.startsWith('[contracts/采购合同.md | 2025-02-01]')).toBe(true)
    expect(chunk0.segmented_text.length).toBeGreaterThan(0)
    expect(typeof chunk0.embedding).toBe('string')
    expect(chunk0.embed_dim).toBe(3)
    const decoded = base64ToFloat32(chunk0.embedding as string)
    expect(decoded.length).toBe(3)
    // embedding 已 L2 归一化
    const norm = Math.sqrt(decoded[0] ** 2 + decoded[1] ** 2 + decoded[2] ** 2)
    expect(norm).toBeCloseTo(1, 5)

    // parse_cache 已写入
    const cacheRow = db
      .prepare(`SELECT * FROM parse_cache WHERE content_hash = ?`)
      .get(first.contentHash) as any
    expect(cacheRow).toBeTruthy()
    expect(cacheRow.embed_model).toBe('test-embed-model')
    expect(JSON.parse(cacheRow.chunks_json).length).toBe(first.chunks.length)

    // 复制到新路径（模拟改名 / 移动）：同内容哈希 → 命中缓存，不重复 embed
    const movedPath = writeFileAt(dir, 'archive/2025/已签合同.md', md)
    const second = await parseFileToMarkdown(movedPath, {
      ...opts,
      relPath: 'archive/2025/已签合同.md',
      title: '已签合同',
    })
    expect(second.fromCache).toBe(true)
    expect(embedCalls).toBe(1)
    expect(second.contentHash).toBe(first.contentHash)
    expect(second.markdown).toBe(first.markdown)
    expect(second.chunks).toEqual(first.chunks)
    expect(second.ocrPagesUsed).toBe(0)

    // 无 embed 需求时同样命中
    const third = await parseFileToMarkdown(movedPath, { db, relPath: 'x.md', mtimeDate: '2025-02-01' })
    expect(third.fromCache).toBe(true)

    // embedding 模型变更 → 视为未命中并重算
    const fourth = await parseFileToMarkdown(movedPath, {
      ...opts,
      relPath: 'archive/2025/已签合同.md',
      embedModel: 'another-model',
      embed: async (texts) => {
        embedCalls++
        return texts.map(() => [0, 1, 0])
      },
    })
    expect(fourth.fromCache).toBe(false)
    expect(embedCalls).toBe(2)
    const cacheRow2 = db
      .prepare(`SELECT * FROM parse_cache WHERE content_hash = ?`)
      .get(fourth.contentHash) as any
    expect(cacheRow2.embed_model).toBe('another-model')
  })

  it('长 Markdown 表格超限拆块时每个子块顶部保留表头行与分隔行', () => {
    const rows: string[] = []
    for (let i = 1; i <= 30; i++) {
      rows.push(`| 第${i}项设备采购明细说明 | 数量 ${i} 台 | 单价 12345.67 元 | 备注：含安装调试与三年质保服务 |`)
    }
    const md = [
      '# 项目报价单',
      '',
      '## 设备清单',
      '',
      '### 明细表',
      '',
      '| 名称 | 数量 | 单价 | 备注 |',
      '| --- | --- | --- | --- |',
      ...rows,
    ].join('\n')

    const chunks = chunkMarkdown({
      title: '项目报价单',
      contentMd: md,
      relPath: 'quotes/报价单.md',
      mtimeDate: '2025-03-01',
    })
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks.map((c) => c.chunk_index)).toEqual(chunks.map((_, i) => i))

    const tableChunks = chunks.filter((c) => c.content.includes('第') && c.content.includes('项设备'))
    expect(tableChunks.length).toBeGreaterThan(1)
    for (const c of tableChunks) {
      const lines = c.content.split('\n')
      expect(lines[0]).toBe('| 名称 | 数量 | 单价 | 备注 |')
      expect(lines[1]).toBe('| --- | --- | --- | --- |')
      expect(c.content.length).toBeLessThanOrEqual(500)
      expect(c.heading_path).toBe('项目报价单 > 设备清单 > 明细表')
      expect(c.context_text.startsWith('[quotes/报价单.md | 2025-03-01] 项目报价单 > 设备清单 > 明细表')).toBe(true)
    }
    // 拼接所有表格子块后应覆盖全部 30 行
    const joined = tableChunks.map((c) => c.content).join('\n')
    expect(joined).toContain('第1项')
    expect(joined).toContain('第30项')
  })

  it('纯文本/JSON/Markdown 与 parseBufferToMarkdown 共享 parse_cache', async () => {
    const db = openDatabase(':memory:')
    const dir = makeTempDir('tv-text-cache')
    let embedCalls = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls++
      return texts.map(() => [0, 1])
    }

    const txtPath = writeFileAt(dir, 'notes/a.txt', '报销说明：发票需在 30 日内提交。')
    const txt = await parseFileToMarkdown(txtPath, {
      db,
      relPath: 'notes/a.txt',
      mtimeDate: '2025-06-01',
      embed,
      embedModel: 'shared-model',
    })
    expect(txt.status).toBe('indexed')
    expect(txt.fromCache).toBe(false)
    expect(embedCalls).toBe(1)

    const txtFromBuffer = await parseBufferToMarkdown(Buffer.from('报销说明：发票需在 30 日内提交。', 'utf8'), {
      db,
      relPath: 'moved/copied.txt',
      mtimeDate: '2025-07-01',
      embed,
      embedModel: 'shared-model',
    })
    expect(txtFromBuffer.fromCache).toBe(true)
    expect(txtFromBuffer.contentHash).toBe(txt.contentHash)
    expect(txtFromBuffer.markdown).toBe(txt.markdown)
    expect(txtFromBuffer.chunks).toEqual(txt.chunks)
    expect(embedCalls).toBe(1) // 缓存共享，0 embedding

    const jsonText = JSON.stringify({ invoiceNo: 'FP-2025-009', amount: 1234.5, memo: '合同尾款' })
    const jsonPath = writeFileAt(dir, 'data/invoice.json', jsonText)
    const jsonRes = await parseFileToMarkdown(jsonPath, { db, relPath: 'data/invoice.json' })
    expect(jsonRes.status).toBe('indexed')
    expect(jsonRes.markdown).toContain('FP-2025-009')
    expect(jsonRes.markdown).toContain('合同尾款')
    const jsonBuffer = await parseBufferToMarkdown(Buffer.from(jsonText, 'utf8'), {
      db,
      relPath: 'other/invoice.json',
    })
    expect(jsonBuffer.fromCache).toBe(true)
    expect(jsonBuffer.chunks).toEqual(jsonRes.chunks)

    const mdText = '# 知识库\n\n## 规范\n\n差旅报销标准。'
    const mdRes = await parseFileToMarkdown(writeFileAt(dir, 'kb/spec.md', mdText), {
      db,
      relPath: 'kb/spec.md',
      mtimeDate: '2025-06-02',
    })
    expect(mdRes.status).toBe('indexed')
    expect(mdRes.chunks[0].heading_path).toBe('知识库 > 规范')
    const mdBuffer = await parseBufferToMarkdown(Buffer.from(mdText, 'utf8'), {
      db,
      relPath: 'kb/spec-copy.md',
    })
    expect(mdBuffer.fromCache).toBe(true)
    expect(mdBuffer.chunks).toEqual(mdRes.chunks)
  })

  it('图片走 vision，超过大小上限返回 error', async () => {
    const dir = makeTempDir('tv-img')
    const imgPath = writeFileAt(dir, 'scan.png', Buffer.from('fake-png-content'))

    const okRes = await parseFileToMarkdown(imgPath, {
      relPath: 'scan.png',
      vision: async ({ mimeType, imageBase64 }) => {
        expect(mimeType).toBe('image/png')
        expect(imageBase64).toBe(Buffer.from('fake-png-content').toString('base64'))
        return '# 发票\n\n金额：100.00 元'
      },
    })
    expect(okRes.status).toBe('indexed')
    expect(okRes.markdown).toContain('金额：100.00 元')
    expect(okRes.chunks.length).toBeGreaterThan(0)

    const tooBig = await parseFileToMarkdown(imgPath, {
      relPath: 'scan.png',
      maxImageBytes: 5,
      vision: async () => 'should not be called',
    })
    expect(tooBig.status).toBe('error')
    expect(tooBig.errorMsg ?? '').toContain('上限')

    const noVision = await parseFileToMarkdown(imgPath, { relPath: 'scan.png' })
    expect(noVision.status).toBe('error')
  })
})

// ==================== PDF 缺字页 OCR 预算熔断 ====================

describe('PDF 缺字页 OCR 与预算熔断', () => {
  it('单文件上限熔断：超出部分不 OCR，状态 ocr_capped，预算写回 app_settings', async () => {
    const db = openDatabase(':memory:')
    const pdf = buildPdf([null, null, null]) // 3 页均缺字
    const visionCalls: Array<{ mimeType: string }> = []
    const renderCalls: Array<{ filePath: string | null; pageNo: number }> = []

    const res = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      maxOcrPagesPerFile: 2,
      dailyOcrBudget: 10,
      today: '2025-04-01',
      nowMs: 1_744_000_000_000,
      renderPdfPage: async (filePath, pageNo) => {
        renderCalls.push({ filePath, pageNo })
        return Buffer.from(`rendered-page-${pageNo}`)
      },
      vision: async ({ mimeType }) => {
        visionCalls.push({ mimeType })
        return `OCR识别文本-第${visionCalls.length}次`
      },
    })

    expect(res.status).toBe('ocr_capped')
    expect(res.ocrPagesUsed).toBe(2)
    expect(res.pagesNeedingOcr).toEqual([1, 2, 3])
    expect(visionCalls.length).toBe(2)
    expect(visionCalls[0].mimeType).toBe('image/png')
    expect(renderCalls).toEqual([
      { filePath: null, pageNo: 1 },
      { filePath: null, pageNo: 2 },
    ])
    expect(res.markdown).toContain('OCR识别文本-第1次')
    expect(res.markdown).toContain('OCR识别文本-第2次')
    expect(res.markdown).not.toContain('OCR识别文本-第3次')

    const settings = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(settings.ocr_pages_today).toBe(2)
    expect(settings.ocr_budget_date).toBe('2025-04-01')
    expect(tvTempFiles()).toEqual([])
  })

  it('单文件上限为 0 时完全不调用 vision 且不遗留临时文件', async () => {
    const pdf = buildPdf([null, null])
    let visionCalls = 0
    let renderCalls = 0
    const res = await parseBufferToMarkdown(pdf, {
      relPath: 'zero-budget.pdf',
      allowCloudOcr: true,
      maxOcrPagesPerFile: 0,
      dailyOcrBudget: 100,
      renderPdfPage: async () => {
        renderCalls++
        return Buffer.from('never')
      },
      vision: async () => {
        visionCalls++
        return 'should not run'
      },
    })
    expect(res.status).toBe('ocr_capped')
    expect(res.ocrPagesUsed).toBe(0)
    expect(visionCalls).toBe(0)
    expect(renderCalls).toBe(0)
    expect(res.pagesNeedingOcr).toEqual([1, 2])
    expect(tvTempFiles()).toEqual([])
  })

  it('每日预算熔断：剩余预算不足时只 OCR 剩余页数', async () => {
    const db = openDatabase(':memory:')
    const pdf = buildPdf([null, null, null])
    db.prepare(
      `UPDATE app_settings SET daily_ocr_page_budget = 5, max_ocr_pages_per_file = 20, ocr_pages_today = 4, ocr_budget_date = '2025-04-02' WHERE id = 1`,
    ).run()

    let visionCalls = 0
    const res = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      today: '2025-04-02',
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        visionCalls++
        return `预算页-${visionCalls}`
      },
    })
    expect(res.status).toBe('ocr_capped')
    expect(res.ocrPagesUsed).toBe(1)
    expect(visionCalls).toBe(1)
    const settings = db.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(settings.ocr_pages_today).toBe(5)
    expect(settings.ocr_budget_date).toBe('2025-04-02')

    // 跨天重置：旧日期已用 4 页不再计入当日
    const db2 = openDatabase(':memory:')
    db2.prepare(
      `UPDATE app_settings SET daily_ocr_page_budget = 50, max_ocr_pages_per_file = 3, ocr_pages_today = 4, ocr_budget_date = '2025-04-01' WHERE id = 1`,
    ).run()
    let calls2 = 0
    const res2 = await parseBufferToMarkdown(pdf, {
      db: db2,
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      today: '2025-04-02',
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        calls2++
        return `重置日页-${calls2}`
      },
    })
    expect(res2.status).toBe('indexed')
    expect(res2.ocrPagesUsed).toBe(3)
    expect(calls2).toBe(3)
    const settings2 = db2.prepare(`SELECT * FROM app_settings WHERE id = 1`).get() as any
    expect(settings2.ocr_pages_today).toBe(3)
    expect(settings2.ocr_budget_date).toBe('2025-04-02')
  })

  it('未允许云端 OCR 时不调用 vision；渲染不可用时优雅降级不崩溃', async () => {
    const pdf = buildPdf([null, null])
    let visionCalls = 0
    const noOcr = await parseBufferToMarkdown(pdf, {
      relPath: 'scanned.pdf',
      allowCloudOcr: false,
      vision: async () => {
        visionCalls++
        return 'x'
      },
      renderPdfPage: async () => Buffer.from('page'),
    })
    expect(noOcr.status).toBe('ocr_capped')
    expect(noOcr.ocrPagesUsed).toBe(0)
    expect(visionCalls).toBe(0)
    expect(noOcr.pagesNeedingOcr).toEqual([1, 2])

    const renderFail = await parseBufferToMarkdown(pdf, {
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      renderPdfPage: async () => null,
      vision: async () => {
        visionCalls++
        return 'x'
      },
    })
    expect(renderFail.status).toBe('ocr_capped')
    expect(renderFail.ocrPagesUsed).toBe(0)
    expect(visionCalls).toBe(0)
    expect(renderFail.errorMsg).toBeUndefined()
  })

  it('缺字页全部 OCR 成功后写入 parse_cache，二次解析 0 OCR 0 embedding', async () => {
    const db = openDatabase(':memory:')
    const pdf = buildPdf([PDF_TEXT_PAGE, null]) // 第 1 页有文字，第 2 页缺字
    let visionCalls = 0
    let embedCalls = 0
    let renderCalls = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls++
      return texts.map(() => [1, 0])
    }

    const first = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'mixed.pdf',
      mtimeDate: '2025-05-01',
      allowCloudOcr: true,
      embed,
      embedModel: 'm1',
      renderPdfPage: async (_filePath, pageNo) => {
        renderCalls++
        expect(pageNo).toBe(2)
        return Buffer.from('page-2-image')
      },
      vision: async () => {
        visionCalls++
        return '第二页扫描文字：违约金按日万分之五'
      },
    })
    expect(first.status).toBe('indexed')
    expect(first.ocrPagesUsed).toBe(1)
    expect(first.pagesNeedingOcr).toEqual([2])
    expect(visionCalls).toBe(1)
    expect(renderCalls).toBe(1)
    expect(embedCalls).toBe(1)
    expect(first.markdown).toContain('Hello Contract 12345')
    expect(first.markdown).toContain('第二页扫描文字')

    const cacheRow = db.prepare(`SELECT * FROM parse_cache WHERE content_hash = ?`).get(first.contentHash) as any
    expect(cacheRow).toBeTruthy()
    expect(cacheRow.ocr_pages).toBe(1)
    expect(tvTempFiles()).toEqual([])

    // 二次解析：命中缓存，vision/render/embed 均为 0 调用
    const second = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'moved/mixed.pdf',
      mtimeDate: '2025-05-01',
      allowCloudOcr: true,
      embed,
      embedModel: 'm1',
      renderPdfPage: async () => {
        throw new Error('缓存命中时不应渲染')
      },
      vision: async () => {
        throw new Error('缓存命中时不应 OCR')
      },
    })
    expect(second.fromCache).toBe(true)
    expect(visionCalls).toBe(1)
    expect(renderCalls).toBe(1)
    expect(embedCalls).toBe(1)
    expect(second.markdown).toBe(first.markdown)
  })
})

// ==================== .vaultignore 与压缩包 ====================

describe('.vaultignore 规则与压缩包安全', () => {
  it('支持注释/反选/仅目录/锚定/** 通配与默认忽略', () => {
    const dir = makeTempDir('tv-ignore')
    writeFileSync(
      join(dir, '.vaultignore'),
      ['# 注释行', '', '*.tmp', '/build/', '!important.tmp', 'docs/**/draft-*.md', 'secret'].join('\n'),
    )
    const rules = loadIgnoreRules(dir)

    // 默认忽略
    expect(isIgnored('~$report.docx', false, rules)).toBe(true)
    expect(isIgnored('.DS_Store', false, rules)).toBe(true)
    expect(isIgnored('sub/Thumbs.db', false, rules)).toBe(true)
    expect(isIgnored('node_modules/pkg/index.js', false, rules)).toBe(true)
    expect(isIgnored('.git/config', false, rules)).toBe(true)
    expect(isIgnored('.vaultignore', false, rules)).toBe(true)

    // 自定义规则
    expect(isIgnored('a/b/c.tmp', false, rules)).toBe(true)
    expect(isIgnored('important.tmp', false, rules)).toBe(false) // ! 反选
    expect(isIgnored('build', true, rules)).toBe(true)
    expect(isIgnored('build/x.md', false, rules)).toBe(true)
    expect(isIgnored('sub/build/x.md', false, rules)).toBe(false) // 前导 / 锚定根目录
    expect(isIgnored('docs/a/draft-1.md', false, rules)).toBe(true)
    expect(isIgnored('docs/draft-1.md', false, rules)).toBe(true)
    expect(isIgnored('docs/a/final.md', false, rules)).toBe(false)
    expect(isIgnored('secret', false, rules)).toBe(true)
    expect(isIgnored('secret/file.txt', false, rules)).toBe(true)
    expect(isIgnored('mysecret', false, rules)).toBe(false)
    expect(isIgnored('normal/readme.md', false, rules)).toBe(false)

    // 无 .vaultignore 目录仍有默认忽略
    const emptyDir = makeTempDir('tv-ignore2')
    const defaultRules = loadIgnoreRules(emptyDir)
    expect(isIgnored('node_modules/x.js', false, defaultRules)).toBe(true)
    expect(isIgnored('normal.md', false, defaultRules)).toBe(false)
  })

  it('压缩包类型识别', () => {
    expect(isArchiveExt('zip')).toBe(true)
    expect(isArchiveExt('.ZIP')).toBe(true)
    expect(isArchiveExt('7z')).toBe(true)
    expect(isArchiveExt('tar.gz')).toBe(true)
    expect(isArchiveExt('.tgz')).toBe(true)
    expect(isArchiveExt('pdf')).toBe(false)
    expect(isArchiveExt('')).toBe(false)

    expect(isArchivePath('a/b/data.zip')).toBe(true)
    expect(isArchivePath('pack.tar.gz')).toBe(true)
    expect(isArchivePath('notes.md')).toBe(false)
  })

  it('Zip Slip 路径校验与嵌套层数超过 2 层熔断', async () => {
    // 显式路径校验：上跳段 / 绝对路径 / 盘符 / NUL 均拒绝，合法路径规范化
    expect(() => assertSafeArchiveEntryPath('../evil.txt')).toThrow()
    expect(() => assertSafeArchiveEntryPath('/abs.txt')).toThrow()
    expect(() => assertSafeArchiveEntryPath('a/../../b.txt')).toThrow()
    expect(() => assertSafeArchiveEntryPath('C:/Windows/evil.txt')).toThrow()
    expect(() => assertSafeArchiveEntryPath('ok/a\0b.txt')).toThrow()
    expect(assertSafeArchiveEntryPath('./ok/./a.txt')).toBe('ok/a.txt')

    const dir = makeTempDir('tv-depth')
    const level3 = buildZip([{ name: 'deep.txt', data: 'too deep content' }])
    const level2 = buildZip([{ name: 'l3.zip', data: level3 }])
    const level1 = buildZip([{ name: 'l2.zip', data: level2 }])
    const top = buildZip([
      { name: 'l1.zip', data: level1 },
      { name: 'ok.txt', data: 'top ok' },
    ])
    const topPath = writeFileAt(dir, 'depth3.zip', top)

    // 默认最大 2 层：第 3 层嵌套压缩包被熔断并记录 skippedReasons
    const defaultCollected = await collectArchiveEntries(topPath, 'depth3.zip')
    expect(defaultCollected.files.map((f) => f.virtualPath)).toEqual(['depth3.zip::ok.txt'])
    expect(defaultCollected.skippedReasons.some((r) => r.startsWith('NESTED_TOO_DEEP'))).toBe(true)
    expect(defaultCollected.files.some((f) => f.virtualPath.includes('deep.txt'))).toBe(false)

    // 显式 maxDepth 可覆盖，且 cleanup 后无临时文件残留
    const deeper = await collectArchiveEntries(topPath, 'depth3.zip', { maxDepth: 4 })
    expect(deeper.files.some((f) => f.virtualPath.endsWith('l3.zip::deep.txt'))).toBe(true)
    expect(tvTempFiles()).toEqual([])
  })

  it('Zip Slip 拦截、加密包识别、嵌套包与大小熔断', async () => {
    const dir = makeTempDir('tv-archive')
    const innerZip = buildZip([{ name: 'deep/b.txt', data: 'nested-inside-text' }])
    const outerZip = buildZip([
      { name: 'ok/a.txt', data: 'hello' },
      { name: '../evil.txt', data: 'pwned' },
      { name: '/abs.txt', data: 'abs' },
      { name: 'a/../../tv-slip-sentinel.txt', data: 'deep-slip' },
      { name: 'nested/inner.zip', data: innerZip },
      { name: 'big.bin', data: Buffer.alloc(4096, 0x61) },
    ])
    const zipPath = writeFileAt(dir, 'archives/outer.zip', outerZip)

    const listed = await listArchiveEntries(zipPath)
    expect(listed.format).toBe('zip')
    expect(listed.encrypted).toBe(false)
    expect(listed.entries.map((e) => e.innerPath)).toContain('ok/a.txt')
    expect(listed.entries.find((e) => e.innerPath === 'ok/a.txt')?.size).toBe(5)

    // 普通条目提取
    const ok = await extractEntryToBuffer(zipPath, 'ok/a.txt')
    expect(ok.toString('utf8')).toBe('hello')

    // Zip Slip：包含 ../ 与绝对路径的条目必须被拒绝
    await expect(extractEntryToBuffer(zipPath, '../evil.txt')).rejects.toThrow()
    await expect(extractEntryToBuffer(zipPath, '/abs.txt')).rejects.toThrow()
    await expect(extractEntryToBuffer(zipPath, 'ok/../../evil.txt')).rejects.toThrow()
    await expect(extractEntryToBuffer(zipPath, 'a/../../tv-slip-sentinel.txt')).rejects.toThrow()
    expect(existsSync(join(dir, '..', 'tv-slip-sentinel.txt'))).toBe(false)

    // 提取到临时目录，cleanup 后文件必须消失
    const tmp = await extractEntryToTemp(zipPath, 'ok/a.txt')
    expect(existsSync(tmp.tmpPath)).toBe(true)
    expect(tmp.tmpPath.startsWith(join(tmpdir(), 'teamvault'))).toBe(true)
    tmp.cleanup()
    expect(existsSync(tmp.tmpPath)).toBe(false)

    // 递归收集：跳过 Zip Slip 条目并记录原因，嵌套包条目可提取
    const collected = await collectArchiveEntries(zipPath, 'archives/outer.zip')
    const virtualPaths = collected.files.map((f) => f.virtualPath)
    expect(virtualPaths).toContain('archives/outer.zip::ok/a.txt')
    expect(virtualPaths).toContain('archives/outer.zip::nested/inner.zip::deep/b.txt')
    expect(virtualPaths.some((p) => p.includes('evil.txt'))).toBe(false)
    expect(virtualPaths.some((p) => p.includes('abs.txt'))).toBe(false)
    expect(virtualPaths.some((p) => p.includes('tv-slip-sentinel.txt'))).toBe(false)
    expect(collected.skippedReasons.filter((r) => r.startsWith('UNSAFE_PATH')).length).toBeGreaterThanOrEqual(3)

    const nestedFile = collected.files.find((f) => f.virtualPath.endsWith('deep/b.txt'))
    expect(nestedFile).toBeTruthy()
    expect(nestedFile?.depth).toBe(2)
    if (nestedFile) {
      const buf = await nestedFile.extract()
      expect(buf.toString('utf8')).toBe('nested-inside-text')
    }
    expect(tvTempFiles()).toEqual([])

    // 单条目大小熔断：big.bin 4096 字节被跳过
    const limited = await collectArchiveEntries(zipPath, 'archives/outer.zip', { maxEntryBytes: 2048 })
    expect(limited.skippedReasons.some((r) => r.startsWith('ENTRY_TOO_LARGE'))).toBe(true)
    expect(limited.files.some((f) => f.innerPath === 'big.bin')).toBe(false)

    // 累计大小熔断
    const totalLimited = await collectArchiveEntries(zipPath, 'archives/outer.zip', {
      maxEntryBytes: 1024 * 1024,
      maxTotalBytes: 10,
    })
    expect(totalLimited.skippedReasons.some((r) => r.startsWith('TOTAL_LIMIT_EXCEEDED'))).toBe(true)

    // 加密 zip：识别为 encrypted 且不崩溃
    const encZip = buildZip([
      { name: 'secret/a.txt', data: 'x', encrypted: true },
      { name: 'secret/b.txt', data: 'y', encrypted: true },
    ])
    const encPath = writeFileAt(dir, 'archives/enc.zip', encZip)
    const encList = await listArchiveEntries(encPath)
    expect(encList.encrypted).toBe(true)
    expect(encList.entries.length).toBe(2)
    const encCollected = await collectArchiveEntries(encPath, 'archives/enc.zip')
    expect(encCollected.encrypted).toBe(true)
    expect(encCollected.files.length).toBe(0)

    // 7z 不可用时优雅降级（不抛异常、不崩溃）
    const fake7z = writeFileAt(dir, 'archives/unknown.7z', Buffer.from('not a real 7z'))
    const listed7z = await listArchiveEntries(fake7z)
    expect(listed7z.format).toBe('7z')
    expect(listed7z.entries).toEqual([])
    expect(typeof listed7z.error).toBe('string')
    const collected7z = await collectArchiveEntries(fake7z, 'archives/unknown.7z')
    expect(collected7z.files).toEqual([])
    expect(collected7z.skippedReasons.length).toBeGreaterThan(0)
  })
})

// ==================== 增量扫描器 ====================

function insertSpace(
  db: Database.Database,
  input: { code: string; name: string; hostPath: string; mode?: string; allowOcr?: number; indexMode?: string },
): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
       VALUES (?, ?, ?, '', ?, 'contract,invoice,payment,quote,expiration', ?, 1, 0, ?, ?, 1, 1)`,
    )
    .run(input.code, input.name, input.hostPath, input.mode ?? 'kb_only', input.allowOcr ?? 1, Date.now(), input.indexMode ?? 'full_rag')
  return Number(info.lastInsertRowid)
}

function listTree(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    out.push(rel)
    if (entry.isDirectory()) out.push(...listTree(root, rel))
  }
  return out.sort()
}

describe('NAS 扫描器', () => {
  it('扫描挂载目录：索引/忽略/压缩包/加密跳过，改名命中缓存，删除清理索引与 FTS', async () => {
    const db = openDatabase(':memory:')
    const mount = makeTempDir('tv-mount')
    const mdContent = '# 采购合同\n\n合同编号 HT-2025-001，合同总金额 100,000 元。\n\n## 付款方式\n\n预付款 30%。'
    writeFileAt(mount, 'a.md', mdContent)
    writeFileAt(mount, 'sub/b.txt', '公司报销流程：发票需在 30 日内提交财务。')
    writeFileAt(mount, '~$temp.docx', 'office lock file')
    writeFileAt(mount, 'node_modules/x.md', 'ignored dir content')
    writeFileSync(join(mount, '.vaultignore'), 'ignored.md\n')
    writeFileAt(mount, 'ignored.md', 'should be ignored')
    const packZip = buildZip([
      { name: 'in.txt', data: '压缩包内说明：质保期为三年。' },
      { name: '../evil.txt', data: 'pwn' },
    ])
    writeFileAt(mount, 'pack.zip', packZip)
    const encZip = buildZip([{ name: 'secret.pdf', data: 'cipher', encrypted: true }])
    writeFileAt(mount, 'enc.zip', encZip)

    const spaceId = insertSpace(db, { code: 'nas1', name: '资料盘', hostPath: mount, mode: 'kb_only' })
    const beforeTree = listTree(mount)

    let embedCalls = 0
    const embed = async (texts: string[]): Promise<number[][]> => {
      embedCalls++
      return texts.map(() => [1, 0, 0, 0])
    }
    const parserOptions: Partial<ParseOptions> = { embed, embedModel: 'scan-model' }
    const nowMs = 1_750_000_000_000

    const res1 = await scanSpace(db, spaceId, { parserOptions, nowMs })
    expect(res1.errors).toBe(0)
    expect(res1.indexed).toBe(3) // a.md + sub/b.txt + pack.zip（纯目录清单索引，不做解压）
    expect(res1.encrypted).toBe(1) // enc.zip
    expect(res1.processed).toBe(4)
    expect(res1.skipped).toBeGreaterThanOrEqual(3) // .vaultignore / ignored.md / ~$temp.docx / node_modules
    expect(embedCalls).toBe(2) // 压缩包目录仅走全文索引，不重复调用向量接口

    // 挂载目录严格只读：扫描前后目录树完全一致
    expect(listTree(mount)).toEqual(beforeTree)

    // indexed_files 状态
    const rows = db.prepare(`SELECT * FROM indexed_files WHERE space_id = ?`).all(spaceId) as any[]
    const byPath = new Map(rows.map((r) => [r.rel_path, r]))
    expect(byPath.get('a.md').status).toBe('indexed')
    expect(byPath.get('a.md').content_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(byPath.get('sub/b.txt').status).toBe('indexed')
    expect(byPath.get('pack.zip').status).toBe('indexed')
    expect(byPath.get('pack.zip::in.txt')).toBeUndefined()
    expect(byPath.get('enc.zip').status).toBe('encrypted_skipped')
    expect(byPath.get('ignored.md')).toBeUndefined()
    expect(byPath.get('node_modules/x.md')).toBeUndefined()
    expect(byPath.get('~$temp.docx')).toBeUndefined()

    // kb_documents + 向量 BLOB + FTS
    const docs1 = listDocuments(db, { space_id: spaceId })
    expect(docs1.length).toBe(3)
    const packDocMeta = docs1.find((d) => d.source_path === 'pack.zip')
    expect(packDocMeta).toBeTruthy()
    const packDoc = getDocument(db, packDocMeta!.id) as any
    expect(packDoc.doc.content_md).toContain('in.txt')
    expect(packDoc.doc.content_md).not.toContain('evil.txt')
    expect(packDoc.doc.content_md).toContain('未解压内容')
    expect(packDoc.doc.indexed_file_id).toBe(byPath.get('pack.zip').id)
    expect(packDoc.doc.file_mtime_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(packDoc.chunks.length).toBeGreaterThan(0)
    const hits = searchFts(db, '报销流程', [spaceId])
    expect(hits.length).toBeGreaterThan(0)

    // 进度态
    const progress = getScanProgress()
    expect(progress.scanning).toBe(false)
    expect(progress.lastScanAt).toBe(nowMs)
    expect(progress.spaceId).toBe(spaceId)
    expect(progress.spaceName).toBe('资料盘')

    // 再次扫描（无变更）：0 重新解析
    const embedCallsAfter1 = embedCalls
    const res2 = await scanSpace(db, spaceId, { parserOptions, nowMs: nowMs + 1000 })
    expect(res2.indexed).toBe(0)
    expect(embedCalls).toBe(embedCallsAfter1)
    expect(listDocuments(db, { space_id: spaceId }).length).toBe(3)

    // 改名为 moved.txt（内容不变）：命中 parse_cache，0 重新解析，0 重新 embedding，旧文档被替换
    const bHash = (db.prepare(`SELECT content_hash FROM indexed_files WHERE space_id = ? AND rel_path = 'sub/b.txt'`).get(spaceId) as any).content_hash
    const cacheUpdatedBefore = (db.prepare(`SELECT updated_at FROM parse_cache WHERE content_hash = ?`).get(bHash) as any).updated_at
    renameSync(join(mount, 'sub/b.txt'), join(mount, 'sub/moved.txt'))
    const cacheCountBefore = (db.prepare(`SELECT COUNT(*) AS c FROM parse_cache`).get() as any).c
    const res3 = await scanSpace(db, spaceId, {
      parserOptions: {
        embedModel: 'scan-model',
        embed: async () => {
          throw new Error('缓存命中时不应重新计算 embedding')
        },
      },
      nowMs: nowMs + 2000,
    })
    expect(res3.indexed).toBe(1)
    expect(res3.errors).toBe(0)
    expect(embedCalls).toBe(embedCallsAfter1) // 缓存命中
    expect((db.prepare(`SELECT COUNT(*) AS c FROM parse_cache`).get() as any).c).toBe(cacheCountBefore)
    // 命中缓存不重写 parse_cache（updated_at 不变），证明 0 次重新解析
    expect((db.prepare(`SELECT updated_at FROM parse_cache WHERE content_hash = ?`).get(bHash) as any).updated_at).toBe(cacheUpdatedBefore)
    const docs3 = listDocuments(db, { space_id: spaceId })
    expect(docs3.length).toBe(3)
    expect(docs3.some((d) => d.source_path === 'sub/moved.txt')).toBe(true)
    expect(docs3.some((d) => d.source_path === 'sub/b.txt')).toBe(false)
    const movedDoc3 = getDocument(db, docs3.find((d) => d.source_path === 'sub/moved.txt')!.id, { includeEmbedding: true }) as any
    expect(movedDoc3.chunks.length).toBeGreaterThan(0)
    expect(movedDoc3.chunks[0].embed_dim).toBe(4)
    expect(Buffer.isBuffer(movedDoc3.chunks[0].embedding)).toBe(true)
    const rows3 = db.prepare(`SELECT rel_path FROM indexed_files WHERE space_id = ?`).all(spaceId) as any[]
    expect(rows3.some((r) => r.rel_path === 'sub/moved.txt')).toBe(true)
    expect(rows3.some((r) => r.rel_path === 'sub/b.txt')).toBe(false)

    // 删除 a.md：索引行、kb 文档与 FTS 全部清理
    const aHitsBefore = searchFts(db, '采购合同', [spaceId])
    expect(aHitsBefore.length).toBeGreaterThan(0)
    unlinkSync(join(mount, 'a.md'))
    const res4 = await scanSpace(db, spaceId, { parserOptions, nowMs: nowMs + 3000 })
    expect(res4.errors).toBe(0)
    expect(listDocuments(db, { space_id: spaceId }).length).toBe(2)
    const rows4 = db.prepare(`SELECT rel_path FROM indexed_files WHERE space_id = ?`).all(spaceId) as any[]
    expect(rows4.some((r) => r.rel_path === 'a.md')).toBe(false)
    expect(searchFts(db, '采购合同', [spaceId]).length).toBe(0)
    const orphanChunks = db
      .prepare(`SELECT COUNT(*) AS c FROM kb_chunks WHERE doc_id NOT IN (SELECT id FROM kb_documents)`)
      .get() as any
    expect(orphanChunks.c).toBe(0)
    const orphanFts = db
      .prepare(`SELECT COUNT(*) AS c FROM kb_chunks_fts WHERE rowid NOT IN (SELECT id FROM kb_chunks)`)
      .get() as any
    expect(orphanFts.c).toBe(0)
    expect((db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE source_path = 'a.md'`).get() as any).c).toBe(0)

    // 修改内容（mtime 变化）：重新解析并更新文档
    const movedPath = join(mount, 'sub/moved.txt')
    writeFileSync(movedPath, '更新后的报销流程：发票需在 15 日内提交财务。')
    const future = new Date(nowMs + 600_000)
    utimesSync(movedPath, future, future)
    const res5 = await scanSpace(db, spaceId, { parserOptions, nowMs: nowMs + 4000 })
    expect(res5.indexed).toBe(1)
    expect(res5.errors).toBe(0)
    const movedDoc = listDocuments(db, { space_id: spaceId }).find((d) => d.source_path === 'sub/moved.txt')
    expect(movedDoc).toBeTruthy()
    const movedDetail = getDocument(db, movedDoc!.id) as any
    expect(movedDetail.doc.content_md).toContain('15 日内')
    expect(listDocuments(db, { space_id: spaceId }).length).toBe(2)
  })

  it('mtime 与 size 未变时 0 读取快跳，进度态字段完整', async () => {
    const db = openDatabase(':memory:')
    const mount = makeTempDir('tv-fastskip')
    const filePath = writeFileAt(mount, 'fast.txt', 'AAAA-原始内容')
    const fixedMs = 1_781_000_123_456
    const fixedDate = new Date(fixedMs)
    utimesSync(filePath, fixedDate, fixedDate)
    const spaceId = insertSpace(db, { code: 'fast_space', name: '快跳空间', hostPath: mount, mode: 'kb_only' })

    const first = await scanSpace(db, spaceId, { nowMs: 1_781_000_200_000 })
    expect(first.indexed).toBe(1)
    expect(first.errors).toBe(0)
    const indexedRow = db
      .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = 'fast.txt'`)
      .get(spaceId) as any
    expect(indexedRow.mtime_ms).toBe(fixedMs)
    expect(indexedRow.file_size).toBe(Buffer.byteLength('AAAA-原始内容'))
    const docBefore = listDocuments(db, { space_id: spaceId }).find((d) => d.source_path === 'fast.txt')!
    const docUpdatedBefore = docBefore.updated_at

    // 内容已变但长度相同 + 恢复同样 mtime：扫描器只靠 stat 判定未变更，0 读取直接跳过
    writeFileSync(filePath, 'BBBB-新写内容')
    utimesSync(filePath, fixedDate, fixedDate)
    const second = await scanSpace(db, spaceId, { nowMs: 1_781_000_300_000 })
    expect(second.processed).toBe(1)
    expect(second.indexed).toBe(0)
    expect(second.skipped).toBe(1)
    expect(second.errors).toBe(0)
    const docAfter = getDocument(db, docBefore.id) as any
    expect(docAfter.doc.content_md).toBe('AAAA-原始内容')
    expect(docAfter.doc.updated_at).toBe(docUpdatedBefore)

    const progress = getScanProgress()
    expect(progress.scanning).toBe(false)
    expect(progress.spaceId).toBe(spaceId)
    expect(progress.spaceName).toBe('快跳空间')
    expect(progress.processed).toBe(1)
    expect(progress.total).toBe(1)
    expect(progress.startedAt).toBe(1_781_000_300_000)
    expect(progress.lastScanAt).toBe(1_781_000_300_000)
  })

  it('ledger_inbox / both / kb_only 三模式写入行为与回调', async () => {
    const db = openDatabase(':memory:')
    const dirLedger = makeTempDir('tv-ledger')
    const dirBoth = makeTempDir('tv-both')
    const dirKb = makeTempDir('tv-kbonly')
    writeFileAt(dirLedger, 'invoice.md', '# 发票\n发票号 FP-001 金额 500 元')
    writeFileAt(dirBoth, 'contract.md', '# 合同\n合同编号 HT-9 金额 9000 元')
    writeFileAt(dirKb, 'kb.md', '# 知识\n报销标准说明')

    const ledgerSpace = insertSpace(db, { code: 'ledger_space', name: '台账收件箱', hostPath: dirLedger, mode: 'ledger_inbox' })
    const bothSpace = insertSpace(db, { code: 'both_space', name: '混合空间', hostPath: dirBoth, mode: 'both' })
    const kbSpace = insertSpace(db, { code: 'kb_space', name: '纯知识库', hostPath: dirKb, mode: 'kb_only' })

    const received: any[] = []
    const onLedgerCandidate = async (input: any) => {
      received.push(input)
      return { draftId: received.length }
    }

    const rLedger = await scanSpace(db, ledgerSpace, { onLedgerCandidate, nowMs: 1_760_000_000_000 })
    expect(rLedger.indexed).toBe(1)
    expect(received.length).toBe(1)
    expect(received[0].spaceName).toBe('台账收件箱')
    expect(received[0].relPath).toBe('invoice.md')
    expect(received[0].markdown).toContain('FP-001')
    expect(received[0].ingestMode).toBe('ledger_inbox')
    expect(received[0].fileExt).toBe('md')
    expect(received[0].contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(received[0].fileHash).toBe(received[0].contentHash)
    // ledger_inbox 不写 kb
    expect(listDocuments(db, { space_id: ledgerSpace }).length).toBe(0)

    const rBoth = await scanSpace(db, bothSpace, { onLedgerCandidate, nowMs: 1_760_000_000_000 })
    expect(rBoth.indexed).toBe(1)
    expect(received.length).toBe(2)
    expect(received[1].ingestMode).toBe('both')
    expect(received[1].spaceId).toBe(bothSpace)
    // both：既写 kb 又回调
    expect(listDocuments(db, { space_id: bothSpace }).length).toBe(1)

    const rKb = await scanSpace(db, kbSpace, { onLedgerCandidate, nowMs: 1_760_000_000_000 })
    expect(rKb.indexed).toBe(1)
    // kb_only 不回调
    expect(received.length).toBe(2)
    expect(listDocuments(db, { space_id: kbSpace }).length).toBe(1)

    // 回调返回 skipped 时计入 skipped（使用命中白名单标签的合同文件名）
    const dirSkip = makeTempDir('tv-skip')
    writeFileAt(dirSkip, '重复合同.md', '# 重复合同文件')
    const skipSpace = insertSpace(db, { code: 'skip_space', name: '重复空间', hostPath: dirSkip, mode: 'both' })
    const rSkip = await scanSpace(db, skipSpace, {
      onLedgerCandidate: async () => ({ skipped: true, draftId: 99 }),
      nowMs: 1_760_000_000_000,
    })
    expect(rSkip.skipped).toBe(1)
    expect(rSkip.indexed).toBe(0)
  })

  it('scanAllSpaces / startScanLoop 与进度接口', async () => {
    const db = openDatabase(':memory:')
    const dir = makeTempDir('tv-all')
    writeFileAt(dir, 'note.txt', '会议纪要内容')
    const spaceId = insertSpace(db, { code: 'all_space', name: '全盘', hostPath: dir, mode: 'kb_only' })

    const all = await scanAllSpaces(db, { nowMs: 1_770_000_000_000 })
    expect(Array.isArray(all)).toBe(true)
    const mine = all.find((r) => r.spaceId === spaceId)
    expect(mine).toBeTruthy()
    expect(mine?.indexed).toBe(1)
    expect(mine?.spaceName).toBe('全盘')
    expect(getScanProgress().scanning).toBe(false)

    // startScanLoop 返回停止函数且不阻塞进程退出
    const stop = startScanLoop(db, { intervalMin: 5 })
    expect(typeof stop).toBe('function')
    stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const progress = getScanProgress()
    expect(progress.scanning).toBe(false)
    expect(Array.isArray(progress.errors)).toBe(true)
  })

  it('跳过挂载目录外符号链接 / 不写挂载目录', async () => {
    const db = openDatabase(':memory:')
    const outside = makeTempDir('tv-outside')
    writeFileAt(outside, 'secret.txt', '机密封口文件内容')
    const mount = makeTempDir('tv-symlink-mount')
    writeFileAt(mount, 'ok.md', '# 正常文件\n内容')
    let linked = false
    try {
      symlinkSync(join(outside, 'secret.txt'), join(mount, 'escape.txt'))
      linked = true
    } catch {
      // Windows 无权限创建软链时跳过（逻辑仍由 isInsideRoot 保障）
    }
    const spaceId = insertSpace(db, { code: 'sym_space', name: '软链空间', hostPath: mount, mode: 'kb_only' })
    const res = await scanSpace(db, spaceId, { nowMs: 1_780_000_000_000 })
    expect(res.errors).toBe(0)
    expect(res.indexed).toBe(1)
    const docs = listDocuments(db, { space_id: spaceId })
    expect(docs.length).toBe(1)
    expect(docs[0].source_path).toBe('ok.md')
    if (linked) {
      const rows = db.prepare(`SELECT rel_path FROM indexed_files WHERE space_id = ?`).all(spaceId) as any[]
      expect(rows.some((r) => r.rel_path === 'escape.txt')).toBe(false)
    }
  })
})
