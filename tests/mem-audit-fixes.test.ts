import { afterAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createZipBuffer, readZipEntries, readZipEntriesStream } from '../src/perf/zip-util.js'

const fsMockState = vi.hoisted(() => ({
  createReadStreamHook: null as ((...args: any[]) => any) | null,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    createReadStream: (...args: any[]) => {
      if (fsMockState.createReadStreamHook) {
        const res = fsMockState.createReadStreamHook(...args)
        if (res) return res
      }
      return (actual.createReadStream as any)(...args)
    },
  }
})
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'
import { createSession } from '../src/auth/session.js'
import { parseXlsxSheets } from '../src/server/file-preview-ext.js'
import { runBackup } from '../src/ops/backup.js'
import { insertDocumentWithChunks } from '../src/kb/db.js'
import { createOutputFile } from '../src/ledger/workspace-outputs.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { chunkMarkdown } from '../src/kb/chunker.js'
import { createDepartment } from '../src/departments/service.js'
import { getManualPublicSpace } from '../src/ledger/db.js'
import { handleChatSend } from '../src/ai/chat-router.js'

vi.mock('../src/ai/chat-router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ai/chat-router.js')>()
  return {
    ...actual,
    handleChatSend: vi.fn(actual.handleChatSend),
  }
})

const tempDirs: string[] = []
const openDbs: Db[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) cleanupDir(full)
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
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

function setupAppFixture() {
  const dataDir = makeTempDir('tv-mem-audit')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const adminInfo = db
    .prepare(
      `INSERT INTO users (username, password_hash, display_name, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, must_change_pwd, active, created_at)
       VALUES ('admin', 'scrypt:dummy', '管理员', 1, 1, 1, 1, 1, 1, 0, 1, ?)`,
    )
    .run(Date.now())
  const adminId = Number(adminInfo.lastInsertRowid)
  const adminUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(adminId) as any
  const { token } = createSession(db, adminId)
  const cookie = `tv_session=${token}`
  const { handler } = createApp({ db, dataDir })
  return { db, dataDir, adminUser, cookie, handler }
}

async function invokeHandler(
  handler: (req: any, res: any) => void,
  opts: {
    method: string
    url: string
    headers?: Record<string, string>
    body?: string
    onWrite?: (chunk: string, resEmitter: EventEmitter) => boolean
  },
): Promise<{
  status: number
  headers: Record<string, string>
  body: string
  resEmitter: EventEmitter
}> {
  const req = Object.assign(new EventEmitter(), {
    method: opts.method,
    url: opts.url,
    headers: { host: 'localhost', ...(opts.headers ?? {}) },
    complete: true,
    readableEnded: true,
    unpipe() {},
    resume() {},
    pipe() {},
  })
  const headerMap = new Map<string, string>()
  const chunks: Buffer[] = []
  let ended = false
  let doneResolve!: () => void
  const donePromise = new Promise<void>((resolve) => {
    doneResolve = resolve
  })
  const resEmitter = new EventEmitter()
  const res: any = Object.assign(resEmitter, {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    setHeader(k: string, v: any) {
      headerMap.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(',') : String(v))
    },
    getHeader(k: string) {
      return headerMap.get(String(k).toLowerCase())
    },
    removeHeader(k: string) {
      headerMap.delete(String(k).toLowerCase())
    },
    flushHeaders() {
      res.headersSent = true
    },
    write(chunk: Buffer | string) {
      res.headersSent = true
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      if (opts.onWrite) return opts.onWrite(str, resEmitter)
      return true
    },
    destroy() {
      res.destroyed = true
      doneResolve()
    },
    end(chunk?: Buffer | string) {
      if (ended) return
      ended = true
      res.headersSent = true
      res.writableEnded = true
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      }
      doneResolve()
    },
  })
  handler(req, res)
  if (opts.body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(opts.body!, 'utf8'))
      req.emit('end')
    })
  }
  await donePromise
  return {
    status: res.statusCode,
    headers: Object.fromEntries(headerMap.entries()),
    body: Buffer.concat(chunks).toString('utf8'),
    resEmitter,
  }
}

describe('mem-audit fixes', () => {
  it('zip-util: readZipEntriesStream skips filtered entries and supports early stop', async () => {
    const zip = createZipBuffer([
      { name: 'xl/media/photo1.png', data: Buffer.alloc(1024 * 64, 0xaa) },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>', 'utf8') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<worksheet/>', 'utf8') },
      { name: 'xl/worksheets/sheet2.xml', data: Buffer.from('<worksheet id="2"/>', 'utf8') },
    ])

    const seen: string[] = []
    await readZipEntriesStream(zip, {
      maxTotalBytes: 1024, // far smaller than photo1.png — proves photo1.png is never inflated
      filter: (name) => name.endsWith('.xml'),
      onEntry(entry) {
        seen.push(entry.name)
        if (seen.length === 2) return false
      },
    })
    expect(seen).toEqual(['xl/workbook.xml', 'xl/worksheets/sheet1.xml'])

    const all = await readZipEntries(zip)
    expect(all.map((e) => e.name)).toEqual([
      'xl/media/photo1.png',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ])
  })

  it('file-preview-ext: parseXlsxSheets ignores large xl/media assets outside XML budget', async () => {
    // 17MB uncompressed media entry (>16MB total cap) would fail if readZipEntries inflated media
    const hugeMedia = Buffer.alloc(17 * 1024 * 1024, 0)
    const zip = createZipBuffer([
      { name: 'xl/media/huge.bmp', data: hugeMedia, method: 'deflate' },
      {
        name: 'xl/workbook.xml',
        data: Buffer.from(
          '<workbook><sheets><sheet name="销售" r:id="rId1"/></sheets></workbook>',
          'utf8',
        ),
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: Buffer.from(
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
          'utf8',
        ),
      },
      {
        name: 'xl/sharedStrings.xml',
        data: Buffer.from('<sst><si><t>客户</t></si><si><t>甲公司</t></si></sst>', 'utf8'),
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.from(
          '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>100</v></c></row><row><c r="A2" t="s"><v>1</v></c><c r="B2"><v>250</v></c></row></sheetData></worksheet>',
          'utf8',
        ),
      },
    ])

    const sheets = await parseXlsxSheets(zip)
    expect(sheets).toHaveLength(1)
    expect(sheets[0].name).toBe('销售')
    expect(sheets[0].columns).toEqual(['客户', '100'])
    expect(sheets[0].rows).toEqual([['甲公司', '250']])
  })

  it('backup: concurrent runBackup calls for the same dataDir serialize without clobbering tmp files', async () => {
    const dataDir = makeTempDir('tv-backup-lock')
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    openDbs.push(db)

    const [a, b] = await Promise.all([
      runBackup(db, dataDir, { date: '2026-12-30', compress: true }),
      runBackup(db, dataDir, { date: '2026-12-30', compress: true }),
    ])
    expect(a.name).toBe('teamvault-20261230.sqlite.gz')
    expect(b.name).toBe('teamvault-20261230.sqlite.gz')
    expect(a.size).toBeGreaterThan(0)
    expect(b.size).toBeGreaterThan(0)
    const leftoverTmp = readdirSync(join(dataDir, 'backups')).filter((n) => n.startsWith('.tmp-'))
    expect(leftoverTmp).toEqual([])
  })

  it('kb/docs: GET /api/kb/docs pushes limit/offset down to SQL (offset >= 200 works)', async () => {
    const { db, cookie, handler } = setupAppFixture()
    const space = getManualPublicSpace(db)
    const now = Date.now()
    for (let i = 1; i <= 205; i++) {
      const title = `文档-${String(i).padStart(3, '0')}`
      insertDocumentWithChunks(
        db,
        {
          space_id: Number(space.id),
          title,
          content_md: `# ${title}\n\n内容 ${i}`,
          content_hash: `hash-${i}`,
          chunks: chunkMarkdown({ title, contentMd: `内容 ${i}` }),
        },
        now + i,
      )
    }

    const page1 = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/kb/docs?limit=200&offset=0',
      headers: { cookie },
    })
    expect(page1.status).toBe(200)
    const data1 = JSON.parse(page1.body).data
    expect(data1).toHaveLength(200)
    expect(data1[0].title).toBe('文档-205')

    const page2 = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/kb/docs?limit=10&offset=200',
      headers: { cookie },
    })
    expect(page2.status).toBe(200)
    const data2 = JSON.parse(page2.body).data
    expect(data2.map((d: any) => d.title)).toEqual([
      '文档-005',
      '文档-004',
      '文档-003',
      '文档-002',
      '文档-001',
    ])
  })

  it('chat SSE: attaches at most one drain listener under sustained backpressure', async () => {
    const { cookie, handler } = setupAppFixture()
    vi.mocked(handleChatSend).mockImplementationOnce(async (args: any) => {
      for (let i = 0; i < 40; i++) {
        args.onEvent?.({ event: 'delta', data: { text: `chunk-${i}` } })
      }
      return { sessionId: 1, messageId: 1, events: [] } as any
    })

    let maxDrainDuringStream = 0
    const res = await invokeHandler(handler, {
      method: 'POST',
      url: '/api/chat/send',
      headers: {
        cookie,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ message: '测试背压' }),
      onWrite: (_chunk, emitter) => {
        maxDrainDuringStream = Math.max(maxDrainDuringStream, emitter.listenerCount('drain'))
        return false // simulate slow socket on every single chunk
      },
    })
    expect(res.status).toBe(200)
    expect(maxDrainDuringStream).toBeLessThanOrEqual(1)
    expect(res.resEmitter.listenerCount('drain')).toBe(0) // cleaned up in finally
    expect(res.body).toContain('chunk-0')
    expect(res.body).toContain('chunk-39')
  })

  it('outputs download: streams file contents cleanly without buffering whole file', async () => {
    const { db, dataDir, adminUser, cookie, handler } = setupAppFixture()
    const dept = createDepartment(db, { code: 'mem_test_dept', name: '内存测试部' })
    const row = createOutputFile(db, dataDir, adminUser, {
      departmentId: Number(dept.id),
      fileName: 'stream-test.csv',
      format: 'csv',
      sheets: [
        {
          name: 'sheet1',
          columns: ['姓名', '金额'],
          rows: [
            ['张三', 100],
            ['李四', 200],
          ],
        },
      ],
    })

    const res = await invokeHandler(handler, {
      method: 'GET',
      url: `/api/outputs/${row.id}/download`,
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
    expect(res.body).toContain('张三')
    expect(res.body).toContain('200')
    expect(Number(res.headers['content-length'])).toBeGreaterThan(0)
  })

  it('chat sessions: supports limit/offset pagination with X-Total-Count header', async () => {
    const { db, adminUser, cookie, handler } = setupAppFixture()
    const now = Date.now()
    for (let i = 1; i <= 5; i++) {
      db.prepare(
        `INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (?, ?, ?, ?)`,
      ).run(Number(adminUser.id), `会话-${i}`, now + i, now + i)
    }

    const res = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/chat/sessions?limit=2&offset=1',
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const data = JSON.parse(res.body).data
    expect(data.map((s: any) => s.title)).toEqual(['会话-4', '会话-3'])
    expect(res.headers['x-total-count']).toBe('5')
    expect(res.headers['x-has-more']).toBe('true')
  })

  it('scanner JS fallback: processes files concurrently and strictly enforces maxLedgerIngestPerScan', async () => {
    const dataDir = makeTempDir('tv-scan-mem')
    const mountDir = makeTempDir('tv-scan-mount')
    for (let i = 1; i <= 6; i++) {
      writeFileSync(join(mountDir, `合同-${i}.txt`), `第 ${i} 份合同测试内容，甲方：测试公司`, 'utf8')
    }
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    openDbs.push(db)
    const info = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, ingest_mode, allow_cloud_ocr, enabled, index_mode, created_at)
         VALUES ('scan_mem', '扫描测试', ?, 'both', 0, 1, 'full_rag', ?)`,
      )
      .run(mountDir, Date.now())
    const spaceId = Number(info.lastInsertRowid)

    let ledgerCalls = 0
    const res = await scanSpace(db, spaceId, {
      ocrConcurrency: 3,
      maxLedgerIngestPerScan: 2,
      onLedgerCandidate: async () => {
        ledgerCalls++
        await new Promise((r) => setTimeout(r, 15))
        return { skipped: false }
      },
    })

    expect(res.indexed).toBe(6)
    expect(res.errors).toBe(0)
    expect(ledgerCalls).toBe(2)
  })

  it('outputs download: destroys response instead of ending cleanly on mid-stream read error', async () => {
    const { db, dataDir, adminUser, cookie, handler } = setupAppFixture()
    const dept = createDepartment(db, { code: 'stream_err_dept', name: '流错误部' })
    const row = createOutputFile(db, dataDir, adminUser, {
      departmentId: Number(dept.id),
      fileName: 'fail-mid-stream.csv',
      format: 'csv',
      sheets: [
        {
          name: 's1',
          columns: ['col'],
          rows: Array.from({ length: 200 }, (_, i) => [`row-${i}-payload-data`]),
        },
      ],
    })

    const server = (await import('node:http')).createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const origHook = fsMockState.createReadStreamHook
    fsMockState.createReadStreamHook = (...args: any[]) => {
      if (String(args[0] ?? '').includes('fail-mid-stream.csv')) {
        let sent = false
        return new Readable({
          read() {
            if (!sent) {
              sent = true
              this.push(Buffer.from('partial-data-', 'utf8'))
              // 等待首包与 HTTP 200 响应头真正发往客户端后，再模拟读盘中断
              setTimeout(() => this.destroy(new Error('disk read failure')), 20)
            }
          },
        })
      }
      return null
    }

    try {
      const http = await import('node:http')
      const outcome = await new Promise<{ status: number; aborted: boolean; body: string }>((resolve) => {
        let body = ''
        let status = 0
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: `/api/outputs/${row.id}/download`,
            method: 'GET',
            headers: { cookie },
          },
          (res) => {
            status = res.statusCode ?? 0
            res.on('data', (c) => {
              body += c.toString('utf8')
            })
            res.on('end', () => resolve({ status, aborted: !res.complete, body }))
            res.on('close', () => {
              if (!res.complete) resolve({ status, aborted: true, body })
            })
            res.on('error', () => resolve({ status, aborted: true, body }))
          },
        )
        req.on('error', () => resolve({ status, aborted: true, body }))
        req.end()
      })
      expect(outcome.status).toBe(200)
      expect(outcome.aborted).toBe(true)
      expect(outcome.body).toContain('partial-data-')
    } finally {
      fsMockState.createReadStreamHook = origHook
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('multipart routes (chat / finance-ext / templates): stream to disk, clean up tmp files, reject oversized/invalid', async () => {
    const { cookie, handler } = setupAppFixture()
    const server = (await import('node:http')).createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`
    const uploadTmpDir = join(tmpdir(), 'teamvault')
    const listPartFiles = () => {
      try {
        return readdirSync(uploadTmpDir).filter((n) => n.startsWith(`tv-up-${process.pid}-`))
      } catch {
        return []
      }
    }

    vi.mocked(handleChatSend).mockImplementationOnce(async (args: any) => {
      expect(args.file?.filename).toBe('note.txt')
      expect(args.file?.buffer?.toString('utf8')).toBe('chat-stream-content')
      return { sessionId: 1, messageId: 1, events: [] } as any
    })

    try {
      // 1) chat multipart upload
      const fdChat = new FormData()
      fdChat.append('message', '识别附件')
      fdChat.append('file', new Blob(['chat-stream-content'], { type: 'text/plain' }), 'note.txt')
      const chatRes = await fetch(`${base}/api/chat/send`, { method: 'POST', headers: { cookie }, body: fdChat })
      expect(chatRes.status).toBe(200)
      expect(listPartFiles()).toEqual([])

      // 2) finance-ext bank-flows import multipart upload
      const csvBody = '交易日期,交易金额,对方户名,收支方向,交易流水号\n2026-12-01,100.00,测试客户,收入,TX-MEM-1\n'
      const fdBank = new FormData()
      fdBank.append('file', new Blob([csvBody], { type: 'text/csv' }), 'flows.csv')
      const bankRes = await fetch(`${base}/api/bank-flows/import`, { method: 'POST', headers: { cookie }, body: fdBank })
      expect(bankRes.status).toBe(200)
      expect((await bankRes.json() as any).data.imported).toBe(1)
      expect(listPartFiles()).toEqual([])

      // 3) templates multipart upload: rejects non-.docx & cleans up tmp file
      const fdBadTpl = new FormData()
      fdBadTpl.append('file', new Blob(['not a docx'], { type: 'text/plain' }), 'bad.txt')
      const badTplRes = await fetch(`${base}/api/templates`, { method: 'POST', headers: { cookie }, body: fdBadTpl })
      expect(badTplRes.status).toBe(400)
      expect(listPartFiles()).toEqual([])

      // 4) templates multipart upload: accepts valid minimal .docx & cleans up tmp file
      const minimalDocx = createZipBuffer([
        {
          name: 'word/document.xml',
          data: Buffer.from('<w:document><w:body><w:p><w:r><w:t>{{甲方名称}}</w:t></w:r></w:p></w:body></w:document>', 'utf8'),
        },
      ])
      const fdTpl = new FormData()
      fdTpl.append('name', '测试流式模板')
      fdTpl.append('file', new Blob([new Uint8Array(minimalDocx)], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'tpl.docx')
      const tplRes = await fetch(`${base}/api/templates`, { method: 'POST', headers: { cookie }, body: fdTpl })
      expect(tplRes.status).toBe(201)
      expect(listPartFiles()).toEqual([])

      // 5) templates multipart upload: rejects >10MB file with 413 & cleans up tmp file
      const fdHugeTpl = new FormData()
      fdHugeTpl.append('file', new Blob([new Uint8Array(10 * 1024 * 1024 + 128)]), 'huge.docx')
      const hugeTplRes = await fetch(`${base}/api/templates`, { method: 'POST', headers: { cookie }, body: fdHugeTpl })
      expect(hugeTplRes.status).toBe(413)
      expect(listPartFiles()).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
