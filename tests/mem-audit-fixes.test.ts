import { afterAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createZipBuffer, readZipEntries, readZipEntriesStream } from '../src/perf/zip-util.js'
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
})
