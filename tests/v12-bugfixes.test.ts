import { afterAll, describe, expect, it } from 'vitest'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import {
  downloadSmbFileToTemp,
  downloadWebDavFileToTemp,
  listLocalNasItems,
} from '../src/ingest-fs/nas-connector.js'
import { kbBatchMountJs } from '../src/ui/views/kb-batch-mount.js'
import { kbViewJs } from '../src/ui/views/kb.js'
import { parseBufferToMarkdown } from '../src/ingest-fs/parser.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { registerSpacesRoutes } from '../src/server/routes/spaces.js'
import { createApp } from '../src/server/http.js'
import type { ApiContext, Router } from '../src/server/http.js'

// ==================== 临时目录与库工具（逐个文件清理，不使用递归删除命令） ====================

const tempDirs: string[] = []
const openDbs: Db[] = []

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

function trackDb(db: Db): Db {
  openDbs.push(db)
  return db
}

afterAll(() => {
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function writeFileAt(root: string, rel: string, content: string | Buffer): string {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

function makeUser(db: Db, username: string): any {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', 1, 1, 1, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username)
  return { ...(db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as any) }
}

// ==================== 1. 解析器 ocr_capped 诊断 ====================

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

describe('Fix A · parser ocr_capped 诊断信息', () => {
  it('无 vision 回调时返回明确的未配置视觉模型提示', async () => {
    const pdf = buildPdf([null, null])
    const res = await parseBufferToMarkdown(pdf, {
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      renderPdfPage: async () => Buffer.from('page'),
    })
    expect(res.status).toBe('ocr_capped')
    expect(String(res.errorMsg ?? '')).toContain('未配置视觉识字模型')
  })

  it('空间关闭云端识字时返回准确提示且不调用 vision', async () => {
    const pdf = buildPdf([null])
    let visionCalls = 0
    const res = await parseBufferToMarkdown(pdf, {
      relPath: 'scanned.pdf',
      allowCloudOcr: false,
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        visionCalls++
        return 'x'
      },
    })
    expect(res.status).toBe('ocr_capped')
    expect(res.ocrPagesUsed).toBe(0)
    expect(visionCalls).toBe(0)
    expect(res.errorMsg).toBe('该空间已关闭云端识字（允许云端识字=关）')
  })

  it('每日总识字页数预算耗尽时返回明确提示', async () => {
    const db = trackDb(openDatabase(':memory:'))
    db.prepare(
      `UPDATE app_settings SET daily_ocr_page_budget = 2, max_ocr_pages_per_file = 20, ocr_pages_today = 2, ocr_budget_date = '2025-04-02' WHERE id = 1`,
    ).run()
    const pdf = buildPdf([null, null])
    let visionCalls = 0
    const res = await parseBufferToMarkdown(pdf, {
      db,
      relPath: 'scanned.pdf',
      allowCloudOcr: true,
      today: '2025-04-02',
      renderPdfPage: async () => Buffer.from('page'),
      vision: async () => {
        visionCalls++
        return 'x'
      },
    })
    expect(res.status).toBe('ocr_capped')
    expect(res.ocrPagesUsed).toBe(0)
    expect(visionCalls).toBe(0)
    expect(res.errorMsg).toBe('超出每日总识字页数预算')
  })
})

// ==================== 2. 本地 NAS 文件枚举 ====================

describe('Fix A · listLocalNasItems 目录与文件枚举', () => {
  it('返回目录和文件，过滤临时文件与系统目录，保留 .dwg 图纸', () => {
    const root = makeTempDir('tv-nas-items')
    for (const dirName of ['ZBJY', '@eaDir', 'docker', '#recycle', 'lost+found', '迅雷下载']) {
      mkdirSync(join(root, dirName), { recursive: true })
    }
    for (const fileName of [
      'contract.pdf',
      'drawing.dwg',
      'readme.txt',
      '~$locked.docx',
      'working.dwl',
      'working.dwl2',
      'old.bak',
      'session.tmp',
      '.DS_Store',
      'Thumbs.db',
    ]) {
      writeFileSync(join(root, fileName), `content-${fileName}`)
    }

    const items = listLocalNasItems([root], '', true)
    const dirNames = items.dirs.map((d) => d.name)
    const fileNames = items.files.map((f) => f.name)

    expect(dirNames).toEqual(['ZBJY'])
    expect(fileNames.sort()).toEqual(['contract.pdf', 'drawing.dwg', 'readme.txt'].sort())
    for (const skipped of [
      '~$locked.docx',
      'working.dwl',
      'working.dwl2',
      'old.bak',
      'session.tmp',
      '.DS_Store',
      'Thumbs.db',
    ]) {
      expect(fileNames).not.toContain(skipped)
    }
    expect(fileNames).toContain('drawing.dwg')
    const dwg = items.files.find((f) => f.name === 'drawing.dwg')!
    expect(dwg.relPath).toBe('drawing.dwg')
    expect(dwg.fullPath).toContain(root)
    expect(dwg.size).toBe(statSync(join(root, 'drawing.dwg')).size)
    expect(dwg.size).toBeGreaterThan(0)

    // includeFiles=false 仅返回目录，兼容旧行为
    const dirsOnly = listLocalNasItems([root], '', false)
    expect(dirsOnly.files).toEqual([])
    expect(dirsOnly.dirs.map((d) => d.name)).toEqual(['ZBJY'])
  })
})

// ==================== 3. POST /api/spaces/batch 文件导入 ====================

class FailError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function makeRouteHarness(db: Db, dataDir: string, harnessOpts: { fetchImpl?: typeof fetch } = {}) {
  const handlers = new Map<string, (ctx: any) => any>()
  const router: Router = {
    add(method: string, path: string, handler: any) {
      handlers.set(`${method.toUpperCase()} ${path}`, handler)
    },
  }
  registerSpacesRoutes(router, { db, dataDir } as any)

  async function call(
    method: string,
    path: string,
    opts: { user: any; params?: Record<string, string>; query?: Record<string, string>; body?: any },
  ): Promise<{ status: number; data: any }> {
    const handler = handlers.get(`${method.toUpperCase()} ${path}`)
    if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
    let result: { status: number; data: any } | null = null
    const ctx = {
      db,
      dataDir,
      fetchImpl: harnessOpts.fetchImpl,
      req: { headers: {} },
      params: opts.params ?? {},
      query: new URLSearchParams(opts.query ?? {}),
      user: opts.user,
      nowMs: () => 9_000_000,
      requireUser() {
        return opts.user
      },
      async readJson() {
        return opts.body ?? {}
      },
      ok(data: any, status = 200) {
        result = { status, data }
      },
      fail(status: number, error: string): never {
        throw new FailError(status, error)
      },
    } as unknown as ApiContext
    await handler(ctx)
    if (!result) throw new Error('路由未返回数据')
    return result
  }

  return { call }
}

describe('Fix A · POST /api/spaces/batch 导入所选文件', () => {
  it('导入合法本地文件到 file_blobs 并入队 blob_import 任务', async () => {
    const root = makeTempDir('tv-batch-files-root')
    const dataDir = makeTempDir('tv-batch-files-data')
    const prevRoots = process.env.NAS_ROOT_DIRS
    process.env.NAS_ROOT_DIRS = root
    try {
      const filePath = writeFileAt(root, 'ZBJY/合同扫描件.pdf', '%PDF-1.4 fake-invoice-content')
      const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
      const admin = makeUser(db, 'batch_files_admin')
      const { call } = makeRouteHarness(db, dataDir)

      const res = await call('POST', '/api/spaces/batch', {
        user: admin,
        body: {
          files: [
            {
              name: '合同扫描件.pdf',
              fullPath: filePath,
              relPath: 'ZBJY/合同扫描件.pdf',
              sourceType: 'local',
              ingestMode: 'kb_only',
            },
          ],
        },
      })
      expect(res.status).toBe(200)
      expect(res.data.createdSpaces).toEqual([])
      expect(res.data.errors).toEqual([])
      expect(res.data.queuedFiles).toHaveLength(1)
      expect(res.data.queuedFiles[0].name).toBe('合同扫描件.pdf')

      const blobs = db.prepare(`SELECT * FROM file_blobs`).all() as any[]
      expect(blobs).toHaveLength(1)
      expect(blobs[0].original_name).toBe('合同扫描件.pdf')
      expect(blobs[0].file_ext).toBe('pdf')
      expect(blobs[0].mime_type).toBe('application/pdf')
      expect(blobs[0].origin).toBe('upload')
      expect(Number(blobs[0].byte_size)).toBeGreaterThan(0)
      expect(blobs[0].hash).toBe(res.data.queuedFiles[0].hash)

      const jobs = db.prepare(`SELECT * FROM ingest_jobs WHERE status = 'queued'`).all() as any[]
      expect(jobs).toHaveLength(1)
      expect(jobs[0].job_type).toBe('blob_import')
      expect(jobs[0].blob_hash).toBe(blobs[0].hash)
      expect(jobs[0].original_name).toBe('合同扫描件.pdf')
      expect(jobs[0].rel_path).toBe('ZBJY/合同扫描件.pdf')
    } finally {
      if (prevRoots === undefined) delete process.env.NAS_ROOT_DIRS
      else process.env.NAS_ROOT_DIRS = prevRoots
    }
  })

  it('拒绝路径穿越与 docker 系统目录，不写入文件库也不入队任务', async () => {
    const root = makeTempDir('tv-batch-reject-root')
    const dataDir = makeTempDir('tv-batch-reject-data')
    const prevRoots = process.env.NAS_ROOT_DIRS
    process.env.NAS_ROOT_DIRS = root
    try {
      writeFileAt(root, 'docker/secret.pdf', 'hidden')
      const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
      const admin = makeUser(db, 'batch_reject_admin')
      const { call } = makeRouteHarness(db, dataDir)

      const res = await call('POST', '/api/spaces/batch', {
        user: admin,
        body: {
          files: [
            { name: 'passwd', fullPath: '../../etc/passwd' },
            { name: 'secret.pdf', fullPath: join(root, 'docker', 'secret.pdf') },
            { name: 'outside.pdf', fullPath: join(dataDir, 'outside.pdf') },
          ],
        },
      })
      expect(res.status).toBe(200)
      expect(res.data.queuedFiles).toEqual([])
      expect(res.data.errors).toHaveLength(3)
      expect(res.data.errors.join('\n')).toMatch(/上跳目录|系统目录|NAS 共享根目录/)

      const blobCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM file_blobs`).get() as any).cnt
      expect(Number(blobCount)).toBe(0)
      const jobCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM ingest_jobs`).get() as any).cnt
      expect(Number(jobCount)).toBe(0)
    } finally {
      if (prevRoots === undefined) delete process.env.NAS_ROOT_DIRS
      else process.env.NAS_ROOT_DIRS = prevRoots
    }
  })
})

// ==================== 4. 远程单文件下载与批量挂载拆分 ====================

describe('Fix A · downloadSmbFileToTemp 远程单文件下载', () => {
  it('通过 PASSWD 环境变量传密码、复制文件内容并可由 cleanup 清理', async () => {
    const root = makeTempDir('tv-smb-dl-src')
    const src = writeFileAt(root, 'ZBJY/合同.txt', 'smb-file-content')
    const calls: Array<{ args: string[]; env: Record<string, string> }> = []
    const execFileImpl = (_cmd: string, args: string[], options: any, cb: any) => {
      calls.push({ args, env: options?.env ?? {} })
      const m = /get "[^"]+" "([^"]+)"/.exec(args[args.length - 1] ?? '')
      if (!m) {
        cb(new Error('missing get command'), '', '')
        return
      }
      copyFileSync(src, m[1])
      cb(null, '', '')
    }
    const dl = await downloadSmbFileToTemp(
      {
        host: 'nas.local',
        share: 'share1',
        relPath: 'ZBJY/合同.txt',
        user: 'smbuser',
        password: 'smb-secret-pass',
      },
      { execFileImpl },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].env.PASSWD).toBe('smb-secret-pass')
    expect(calls[0].args.join(' ')).not.toContain('smb-secret-pass')
    expect(calls[0].args[0]).toBe('//nas.local/share1')
    expect(dl.name).toBe('合同.txt')
    expect(dl.relPath).toBe('ZBJY/合同.txt')
    expect(dl.size).toBe('smb-file-content'.length)
    expect(dl.tempPath.startsWith(join(tmpdir(), 'teamvault'))).toBe(true)
    expect(readFileSync(dl.tempPath, 'utf8')).toBe('smb-file-content')
    dl.cleanup()
    expect(() => statSync(dl.tempPath)).toThrow()
    dl.cleanup() // 重复清理不报错
  })

  it('拒绝上跳目录、非法字符与系统目录', async () => {
    let called = 0
    const execFileImpl = () => {
      called++
      return undefined
    }
    const base = { host: 'nas.local', share: 'share1', user: 'u', password: 'p' }
    for (const bad of [
      '../secret.txt',
      'ZBJY/../secret.txt',
      'ZBJY/a;b.txt',
      'docker/secret.txt',
      '@eaDir/a.txt',
    ]) {
      await expect(downloadSmbFileToTemp({ ...base, relPath: bad }, { execFileImpl })).rejects.toThrow()
    }
    expect(called).toBe(0)
  })
})

describe('Fix A · downloadWebDavFileToTemp 远程单文件下载', () => {
  it('按段编码 URL、携带 Basic Auth 下载文件并清理临时文件', async () => {
    const calls: Array<{ url: string; method?: string; headers: Record<string, string> }> = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), method: init?.method, headers: init?.headers ?? {} })
      return new Response(Buffer.from('webdav-file-content'), { status: 200 })
    }) as unknown as typeof fetch
    const dl = await downloadWebDavFileToTemp(
      {
        endpointUrl: 'http://nas.local:5005/dav',
        relPath: 'ZBJY/2025 合同#1.pdf',
        user: 'davuser',
        password: 'dav-secret',
      },
      { fetchImpl },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe('http://nas.local:5005/dav/ZBJY/2025%20%E5%90%88%E5%90%8C%231.pdf')
    expect(calls[0].headers.Authorization).toBe(
      'Basic ' + Buffer.from('davuser:dav-secret').toString('base64'),
    )
    expect(dl.name).toBe('2025 合同#1.pdf')
    expect(dl.relPath).toBe('ZBJY/2025 合同#1.pdf')
    expect(dl.size).toBe('webdav-file-content'.length)
    expect(dl.tempPath.startsWith(join(tmpdir(), 'teamvault'))).toBe(true)
    expect(readFileSync(dl.tempPath, 'utf8')).toBe('webdav-file-content')
    dl.cleanup()
    expect(() => statSync(dl.tempPath)).toThrow()
  })

  it('拒绝 401/404、非 http(s) 地址、上跳与系统目录，并按 maxBytes 中止超限流', async () => {
    const url = 'http://nas.local:5005/dav'
    const statusFetch = (status: number) =>
      (async () => new Response('', { status })) as unknown as typeof fetch
    await expect(
      downloadWebDavFileToTemp({ endpointUrl: url, relPath: 'a.pdf' }, { fetchImpl: statusFetch(404) }),
    ).rejects.toThrow(/不存在/)
    await expect(
      downloadWebDavFileToTemp({ endpointUrl: url, relPath: 'a.pdf' }, { fetchImpl: statusFetch(401) }),
    ).rejects.toThrow(/认证失败/)
    await expect(
      downloadWebDavFileToTemp(
        { endpointUrl: 'ftp://nas.local/dav', relPath: 'a.pdf' },
        { fetchImpl: statusFetch(200) },
      ),
    ).rejects.toThrow(/http/)
    let fetched = 0
    const countingFetch = (async () => {
      fetched++
      return new Response('x', { status: 200 })
    }) as unknown as typeof fetch
    for (const bad of ['../a.pdf', 'ZBJY/../a.pdf', 'docker/a.pdf', '@eaDir/a.pdf']) {
      await expect(
        downloadWebDavFileToTemp({ endpointUrl: url, relPath: bad }, { fetchImpl: countingFetch }),
      ).rejects.toThrow()
    }
    expect(fetched).toBe(0)
    const bigBody = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('0123'))
          controller.enqueue(new TextEncoder().encode('456789'))
          controller.close()
        },
      }),
      { status: 200 },
    )
    const bigFetch = (async () => bigBody) as unknown as typeof fetch
    await expect(
      downloadWebDavFileToTemp({ endpointUrl: url, relPath: 'big.bin', maxBytes: 4 }, { fetchImpl: bigFetch }),
    ).rejects.toThrow(/超过大小上限/)
  })
})

describe('Fix A · POST /api/spaces/batch 远程 WebDAV 文件导入', () => {
  it('下载远程文件入库并入队 blob_import，拒绝穿越与系统目录且不回显密码', async () => {
    const dataDir = makeTempDir('tv-batch-webdav-data')
    const db = trackDb(openDatabase(join(dataDir, 'teamvault.sqlite')))
    const admin = makeUser(db, 'batch_webdav_admin')
    const payload = Buffer.from('remote-webdav-pdf-bytes')
    const requested: string[] = []
    const fetchImpl = (async (url: any) => {
      requested.push(String(url))
      return new Response(payload, { status: 200 })
    }) as unknown as typeof fetch
    const { call } = makeRouteHarness(db, dataDir, { fetchImpl })
    const res = await call('POST', '/api/spaces/batch', {
      user: admin,
      body: {
        files: [
          {
            name: '远程合同.pdf',
            relPath: 'ZBJY/远程合同.pdf',
            sourceType: 'webdav',
            remoteHost: 'http://nas.local:5005/dav',
            remoteUser: 'davuser',
            remotePass: 'inline-secret-pass',
            ingestMode: 'kb_only',
          },
          {
            name: '穿越.pdf',
            relPath: '../secret.pdf',
            sourceType: 'webdav',
            remoteHost: 'http://nas.local:5005/dav',
            remotePass: 'leak-secret-pass',
            ingestMode: 'kb_only',
          },
          {
            name: '系统.pdf',
            relPath: 'docker/secret.pdf',
            sourceType: 'webdav',
            remoteHost: 'http://nas.local:5005/dav',
            ingestMode: 'kb_only',
          },
        ],
      },
    })
    expect(res.status).toBe(200)
    expect(res.data.queuedFiles).toHaveLength(1)
    expect(res.data.queuedFiles[0].name).toBe('远程合同.pdf')
    expect(res.data.errors).toHaveLength(2)
    expect(res.data.errors.join('\n')).toMatch(/上跳目录|系统目录/)
    const resText = JSON.stringify(res.data)
    expect(resText).not.toContain('inline-secret-pass')
    expect(resText).not.toContain('leak-secret-pass')
    expect(requested).toHaveLength(1)
    expect(requested[0]).toBe('http://nas.local:5005/dav/ZBJY/' + encodeURIComponent('远程合同.pdf'))

    const blobs = db.prepare(`SELECT * FROM file_blobs`).all() as any[]
    expect(blobs).toHaveLength(1)
    expect(blobs[0].original_name).toBe('远程合同.pdf')
    expect(blobs[0].file_ext).toBe('pdf')
    expect(Number(blobs[0].byte_size)).toBe(payload.length)
    const blobPath = join(dataDir, 'blobs', String(blobs[0].hash).slice(0, 2), String(blobs[0].hash))
    expect(readFileSync(blobPath).equals(payload)).toBe(true)

    const jobs = db.prepare(`SELECT * FROM ingest_jobs WHERE status = 'queued'`).all() as any[]
    expect(jobs).toHaveLength(1)
    expect(jobs[0].job_type).toBe('blob_import')
    expect(jobs[0].blob_hash).toBe(blobs[0].hash)
    expect(jobs[0].rel_path).toBe('ZBJY/远程合同.pdf')
    expect(jobs[0].original_name).toBe('远程合同.pdf')
  })
})

describe('Fix A · kbBatchMountModal 拆分到独立文件且仅出现一次', () => {
  it('kbViewJs 仅包含一份 kbBatchMountModal 定义并引入 kb-batch-mount 模块', () => {
    expect(kbBatchMountJs).toContain('kbBatchMountModal=function')
    expect(kbViewJs).toContain(kbBatchMountJs)
    expect(kbViewJs).not.toContain('function kbBatchMountModal(){')
    const matches = kbViewJs.match(/kbBatchMountModal\s*=\s*function/g) ?? []
    expect(matches).toHaveLength(1)
    expect(kbBatchMountJs).toContain("bm.mode==='smb'")
    expect(kbBatchMountJs).toContain("bm.mode==='webdav'")
  })
})

// ==================== 5. 本地 Logo / Favicon 静态路由 ====================

describe('Fix A · 本地 Logo 与 Favicon 静态路由', () => {
  it('GET /assets/logo-icon.png、/assets/logo-full.png、/favicon.ico 返回 200 image/png', async () => {
    const dataDir = makeTempDir('tv-logo-http')
    const db = trackDb(openDatabase(':memory:'))
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((resolve, reject) => {
      server.once('error', (err: Error) => reject(err))
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const port = (server.address() as AddressInfo).port
      const base = `http://127.0.0.1:${port}`
      for (const path of ['/assets/logo-icon.png', '/assets/logo-full.png', '/favicon.ico']) {
        const res = await fetch(`${base}${path}`)
        expect(res.status).toBe(200)
        expect(String(res.headers.get('content-type') ?? '')).toContain('image/png')
        expect(String(res.headers.get('cache-control') ?? '')).toContain('max-age=86400')
        const bytes = Buffer.from(await res.arrayBuffer())
        expect(bytes.length).toBeGreaterThan(0)
        // PNG 魔数
        expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
