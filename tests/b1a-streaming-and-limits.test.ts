import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractLedgerFromText,
  ingestFileBuffer,
  MAX_INGEST_FILE_BYTES,
  MAX_INGEST_IMAGE_BYTES,
  MAX_PROMPT_TEXT_CHARS,
} from '../src/ai/ingest.js'
import { buildExtractionMessages } from '../src/ai/prompts.js'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { enqueueIngestJob, processNextIngestJob } from '../src/ingest-fs/job-queue.js'
import { parseFileToMarkdown } from '../src/ingest-fs/parser.js'
import { openDatabase } from '../src/ledger/db.js'
import { saveBlobStream } from '../src/perf/stream-blob.js'
import {
  buildStructuredPreview,
  PreviewTooLargeError,
  readPreviewSourceBuffer,
} from '../src/server/file-preview-ext.js'
import { createApp } from '../src/server/http.js'
import { MultipartError, parseMultipart, parseMultipartToFiles } from '../src/server/multipart.js'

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

function removeDirShallowOrNested(dir: string): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeDirShallowOrNested(full)
    else {
      try {
        unlinkSync(full)
      } catch {
        /* ignore */
      }
    }
  }
  try {
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

afterEach(() => {
  delete process.env.TV_MAX_PREVIEW_BYTES
  delete process.env.TV_MAX_PDF_SCAN_MB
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
    removeDirShallowOrNested(tempDirs.pop()!)
  }
})

function buildMultipartPayload(
  boundary: string,
  fields: Record<string, string>,
  files: Array<{ field: string; filename: string; contentType: string; data: Buffer }>,
): Buffer {
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8',
      ),
    )
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
        'utf8',
      ),
    )
    parts.push(f.data)
    parts.push(Buffer.from('\r\n', 'utf8'))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(parts)
}

function makeFakeReq(body: Buffer, contentType: string): any {
  const req = Readable.from([body]) as any
  req.headers = { 'content-type': contentType }
  return req
}

function seedAdmin(db: ReturnType<typeof openDatabase>): { id: number; cookie: string } {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('admin_b1a', '管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
    )
    .run(hashPassword('Pass1234!'), Date.now())
  const id = Number(info.lastInsertRowid)
  return { id, cookie: `${SESSION_COOKIE_NAME}=${createSession(db, id).token}` }
}

describe('B1-A · P0-7 busboy 流式 multipart 落盘与 import-batch', () => {
  it('parseMultipartToFiles 直接流式落盘并保留 UTF-8 中文文件名，cleanup 后零残留', async () => {
    const tmpDir = makeTmpDir('tv-b1a-mp-')
    const boundary = '----TeamVaultB1A'
    const content = Buffer.from('流式上传测试正文内容 123456', 'utf8')
    const payload = buildMultipartPayload(
      boundary,
      { ingestMode: 'kb_only' },
      [{ field: 'files', filename: '项目合同扫描件.txt', contentType: 'text/plain', data: content }],
    )

    const parsed = await parseMultipartToFiles(
      makeFakeReq(payload, `multipart/form-data; boundary=${boundary}`),
      { tmpDir, maxFileBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 },
    )
    expect(parsed.fields.ingestMode).toBe('kb_only')
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files[0].filename).toBe('项目合同扫描件.txt')
    expect(parsed.files[0].size).toBe(content.length)
    expect(existsSync(parsed.files[0].tmpPath)).toBe(true)
    expect(readFileSync(parsed.files[0].tmpPath)).toEqual(content)

    await parsed.cleanup()
    expect(existsSync(parsed.files[0].tmpPath)).toBe(false)
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('parseMultipartToFiles 超出单文件或总上限返回 413 并清理已创建的临时文件', async () => {
    const tmpDir = makeTmpDir('tv-b1a-mp-lim-')
    const boundary = '----TeamVaultLim'
    const big = Buffer.alloc(4096, 0x61)
    const payload1 = buildMultipartPayload(
      boundary,
      {},
      [{ field: 'file', filename: 'big.bin', contentType: 'application/octet-stream', data: big }],
    )
    await expect(
      parseMultipartToFiles(makeFakeReq(payload1, `multipart/form-data; boundary=${boundary}`), {
        tmpDir,
        maxFileBytes: 1024,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' })
    expect(readdirSync(tmpDir)).toEqual([])

    const p2 = buildMultipartPayload(
      boundary,
      {},
      [
        { field: 'files', filename: 'a.bin', contentType: 'application/octet-stream', data: Buffer.alloc(700, 0x61) },
        { field: 'files', filename: 'b.bin', contentType: 'application/octet-stream', data: Buffer.alloc(700, 0x62) },
      ],
    )
    await expect(
      parseMultipartToFiles(makeFakeReq(p2, `multipart/form-data; boundary=${boundary}`), {
        tmpDir,
        maxFileBytes: 1024,
        maxTotalBytes: 1000,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' })
    expect(readdirSync(tmpDir)).toEqual([])
  })

  it('parseMultipart 内存兼容入口保留 400/UTF-8/字段行为', async () => {
    await expect(parseMultipart(makeFakeReq(Buffer.alloc(0), 'application/json'))).rejects.toBeInstanceOf(
      MultipartError,
    )
    const boundary = '----Compat'
    const data = Buffer.from('hello 中文', 'utf8')
    const payload = buildMultipartPayload(
      boundary,
      { message: '测试消息' },
      [{ field: 'file', filename: '说明.txt', contentType: 'text/plain', data }],
    )
    const res = await parseMultipart(makeFakeReq(payload, `multipart/form-data; boundary=${boundary}`))
    expect(res.fields.message).toBe('测试消息')
    expect(res.files[0].filename).toBe('说明.txt')
    expect(res.files[0].buffer).toEqual(data)
  })

  it('POST /api/kb/import-batch multipart 流式入库并清理 /tmp/teamvault 中产生的临时文件', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1a-batch-')
    const admin = seedAdmin(db)
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('sp_b1a', 'B1A测试', '', '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    const tmpRoot = join(tmpdir(), 'teamvault')
    const before = new Set(existsSync(tmpRoot) ? readdirSync(tmpRoot) : [])
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address() as { port: number }
      const form = new FormData()
      form.append('spaceId', String(spaceId))
      form.append('ingestMode', 'kb_only')
      form.append('files', new Blob(['流式批量导入验证内容 B1-A'], { type: 'text/plain' }), '流式导入.txt')

      const res = await fetch(`http://127.0.0.1:${addr.port}/api/kb/import-batch`, {
        method: 'POST',
        headers: { Cookie: admin.cookie },
        body: form,
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as any
      expect(json.data.queued).toBe(1)

      const blob = db.prepare(`SELECT original_name, byte_size FROM file_blobs LIMIT 1`).get() as any
      expect(blob.original_name).toBe('流式导入.txt')
      expect(blob.byte_size).toBeGreaterThan(0)

      const after = existsSync(tmpRoot) ? readdirSync(tmpRoot) : []
      const leaked = after.filter((n) => n.startsWith('tv-up-') && !before.has(n))
      expect(leaked).toEqual([])
    } finally {
      server.close()
    }
  })
})

describe('B1-A · P0-8 预览前置 stat 上限与 CSV/文本流式截取', () => {
  it('readPreviewSourceBuffer 读前 stat 超限抛 PreviewTooLargeError，buildStructuredPreview 返回 binary 提示下载', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1a-prev-')
    const nasDir = makeTmpDir('tv-b1a-nas-')
    const admin = { id: 1, username: 'admin_b1a', is_admin: 1, can_view_finance: 1, can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1 } as any
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('sp_prev', '预览空间', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(nasDir, Date.now()).lastInsertRowid,
    )

    const hugeXlsx = join(nasDir, 'huge.xlsx')
    writeFileSync(hugeXlsx, Buffer.alloc(2 * 1024 * 1024, 0x50))
    tempFiles.push(hugeXlsx)

    await expect(
      readPreviewSourceBuffer(
        {
          sourceRef: `nas:${spaceId}:huge.xlsx`,
          kind: 'nas',
          fileName: 'huge.xlsx',
          ext: 'xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          physicalPath: hugeXlsx,
        },
        { maxBytes: 1024 * 1024 },
      ),
    ).rejects.toBeInstanceOf(PreviewTooLargeError)

    process.env.TV_MAX_PREVIEW_BYTES = String(1024 * 1024)
    const xlsxRes = await buildStructuredPreview(db, dataDir, admin, `nas:${spaceId}:huge.xlsx`)
    expect(xlsxRes.kind).toBe('binary')
    expect(String(xlsxRes.note)).toContain('请下载查看')

    // 大 UTF-8 中文 CSV（超过 256KB head，但低于 1MB 上限，模拟超大 CSV 流式截取且无 GBK 乱码）
    const bigCsv = join(nasDir, 'big.csv')
    const line = '合同编号001,华东建设有限公司,12345.67,备注中文验证内容\n'
    writeFileSync(bigCsv, `编号,客户,金额,备注\n${line.repeat(6000)}`, 'utf8')
    tempFiles.push(bigCsv)

    const csvRes = await buildStructuredPreview(db, dataDir, admin, `nas:${spaceId}:big.csv`)
    expect(csvRes.kind).toBe('table')
    expect(csvRes.truncated).toBe(true)
    expect(csvRes.columns[0]).toBe('编号')
    expect(csvRes.rows.length).toBeLessThanOrEqual(200)
    expect(csvRes.rows[0][1]).toBe('华东建设有限公司')

    // 大 UTF-8 中文 TXT 流式截取
    const bigTxt = join(nasDir, 'big.txt')
    writeFileSync(bigTxt, '中文日志行测试ABCDEFG\n'.repeat(15000), 'utf8')
    tempFiles.push(bigTxt)

    const txtRes = await buildStructuredPreview(db, dataDir, admin, `nas:${spaceId}:big.txt`)
    expect(txtRes.kind).toBe('text')
    expect(txtRes.truncated).toBe(true)
    expect(String(txtRes.text)).toContain('中文日志行测试')
    expect(String(txtRes.text)).toContain('仅预览前部内容')
  })
})

describe('B1-A · P0-11 processBlobImport 路径流式解析与超 20MB PDF 自动暂挂', () => {
  it('仅读前 5 字节嗅探 %PDF-，超过 TV_MAX_PDF_SCAN_MB 的 PDF 不读盘直接标 ocr_held', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1a-blob-')
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('sp_blob', 'Blob空间', '', '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    // 无 .pdf 后缀但头 5 字节为 %PDF-，且大小超过临时设为 1MB 的阈值
    const pdfPayload = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1024 * 1024 + 128, 0x20)])
    const savedPdf = await saveBlobStream(Readable.from([pdfPayload]), dataDir)
    const job = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: savedPdf.hash,
      rel_path: 'big-no-ext.bin',
      original_name: 'big-no-ext.bin',
      created_by: 'tester',
    })

    process.env.TV_MAX_PDF_SCAN_MB = '1'
    const held = await processNextIngestJob(db, { dataDir })
    expect(held?.id).toBe(job.id)
    expect(held?.status).toBe('ocr_held')
    expect(String(held?.error_msg)).toContain('自动解析上限')
  })
})

describe('B1-A · P0-14 & P1-7 解析/AI Ingest 入口硬阈值与 prompt 截断', () => {
  it('parseFileToMarkdown 在读取与哈希前拦截超限文件与图片（硬上限 8MB）', async () => {
    const dir = makeTmpDir('tv-b1a-parse-')
    const imgPath = join(dir, 'huge.png')
    writeFileSync(imgPath, Buffer.alloc(MAX_INGEST_IMAGE_BYTES + 10, 0x01))
    tempFiles.push(imgPath)

    const vision = vi.fn(async () => 'should not run')
    const imgRes = await parseFileToMarkdown(imgPath, {
      relPath: 'huge.png',
      maxImageBytes: 50 * 1024 * 1024, // 尝试放宽到 50MB，仍应被 8MB 硬上限拦截
      vision,
    })
    expect(imgRes.status).toBe('error')
    expect(imgRes.errorMsg).toContain('图片超过大小上限')
    expect(vision).not.toHaveBeenCalled()

    const bigTxt = join(dir, 'huge.txt')
    writeFileSync(bigTxt, Buffer.alloc(2048, 0x41))
    tempFiles.push(bigTxt)
    const fileRes = await parseFileToMarkdown(bigTxt, { relPath: 'huge.txt', maxFileBytes: 1024 })
    expect(fileRes.status).toBe('error')
    expect(fileRes.errorMsg).toContain('文件超过大小上限')
  })

  it('ingestFileBuffer 拒绝 >8MB 图片与 >20MB 文件，prompt 文本强制截断至 80,000 字符', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1a-ai-')
    const chat = vi.fn(async () => JSON.stringify({ record_type: 'none', note: 'skip' }))
    const llm = { chat, isConfigured: () => true } as any

    const imgRes = await ingestFileBuffer(
      db,
      {
        buffer: Buffer.alloc(MAX_INGEST_IMAGE_BYTES + 1, 0xff),
        filename: 'scan.jpg',
        source_origin: 'upload',
        dataDir,
      },
      { llm },
    )
    expect(imgRes.skipped).toBe(true)
    expect(imgRes.reason).toContain('8MB')
    expect(chat).not.toHaveBeenCalled()

    const fileRes = await ingestFileBuffer(
      db,
      {
        buffer: Buffer.alloc(MAX_INGEST_FILE_BYTES + 1, 0x41),
        filename: 'big.pdf',
        source_origin: 'upload',
        dataDir,
      },
      { llm },
    )
    expect(fileRes.skipped).toBe(true)
    expect(fileRes.reason).toContain('20MB')
    expect(chat).not.toHaveBeenCalled()

    // 直接调用 buildExtractionMessages 截断验证
    const longText = 'X'.repeat(MAX_PROMPT_TEXT_CHARS + 5000)
    const msgs = buildExtractionMessages({ text: longText })
    expect(msgs[1].content).toContain('已截断至前 80000 字符')
    expect(msgs[1].content.length).toBeLessThan(MAX_PROMPT_TEXT_CHARS + 600)

    // 通过 extractLedgerFromText 调用截断验证
    await extractLedgerFromText(
      db,
      { text: longText, source_origin: 'chat', created_by: 'tester' },
      { llm },
    )
    expect(chat).toHaveBeenCalledTimes(1)
    const sentMessages = (chat.mock.calls[0] as unknown as [Array<{ content: string }>])[0]
    expect(sentMessages[1].content).toContain('已截断至前 80000 字符')
    expect(sentMessages[1].content.length).toBeLessThan(MAX_PROMPT_TEXT_CHARS + 600)
  })
})
