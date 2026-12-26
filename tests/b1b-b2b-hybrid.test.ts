import { existsSync, mkdtempSync, readdirSync, rmdirSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { enqueueIngestJob, processNextIngestJob } from '../src/ingest-fs/job-queue.js'
import { parseBufferToMarkdown } from '../src/ingest-fs/parser.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { openDatabase } from '../src/ledger/db.js'
import { readTableFromSourceRef } from '../src/ledger/workspace-outputs.js'
import { MAX_SVG_WATERMARK_IMAGE_BYTES, packCertsZipToFile } from '../src/ops/cert-packager.js'
import { saveBlobStream } from '../src/perf/stream-blob.js'
import { createScanSeenSession } from '../src/perf/worker-bridge.js'
import { createZipBuffer, readZipEntries } from '../src/perf/zip-util.js'
import { buildStructuredPreview } from '../src/server/file-preview-ext.js'
import { createApp } from '../src/server/http.js'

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

function removeTree(dir: string): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory() && !entry.isSymbolicLink()) removeTree(full)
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

function buildMinimalPdf(pageCount: number): Buffer {
  const objs: string[] = []
  const kidRefs: string[] = []
  const pagesObjNum = 2
  const firstPageObjNum = 3
  for (let i = 0; i < pageCount; i++) {
    kidRefs.push(`${firstPageObjNum + i * 2} 0 R`)
  }
  objs.push(`1 0 obj\n<< /Type /Catalog /Pages ${pagesObjNum} 0 R >>\nendobj\n`)
  objs.push(`2 0 obj\n<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageCount} >>\nendobj\n`)
  for (let i = 0; i < pageCount; i++) {
    const pageNum = firstPageObjNum + i * 2
    const contentNum = pageNum + 1
    const stream = `BT /F1 12 Tf 72 720 Td (Page ${i + 1} Contract Revenue Summary Amount) Tj ET`
    objs.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent ${pagesObjNum} 0 R /MediaBox [0 0 612 792] /Contents ${contentNum} 0 R >>\nendobj\n`,
    )
    objs.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    )
  }
  let body = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const o of objs) {
    offsets.push(Buffer.byteLength(body))
    body += o
  }
  const xrefPos = Buffer.byteLength(body)
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(body, 'utf8')
}

afterEach(() => {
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
    removeTree(tempDirs.pop()!)
  }
})

describe('B1-B · yazl 证照流式打包、SVG 水印去重与 64MB 总上限', () => {
  it('SVG 水印仅保留单一 href，>2MB 原图跳过 SVG 包装，cleanup 清理临时文件', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1b-certs-')
    const nasDir = makeTmpDir('tv-b1b-nas-')
    const admin = { id: 1, username: 'admin', is_admin: 1, can_view_finance: 1, can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1 } as any
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('cert_sp', '证照盘', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(nasDir, Date.now()).lastInsertRowid,
    )
    // 最小 PNG 头 + >2MB 伪造 PNG
    const smallPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 10, 0, 0, 0, 10]),
      Buffer.alloc(64, 0),
    ])
    const bigPng = Buffer.concat([smallPng, Buffer.alloc(MAX_SVG_WATERMARK_IMAGE_BYTES + 1024, 0)])
    const smallFile = join(nasDir, 'small.png')
    const bigFile = join(nasDir, 'big.png')
    writeFileSync(smallFile, smallPng)
    writeFileSync(bigFile, bigPng)
    tempFiles.push(smallFile, bigFile)

    db.prepare(
      `INSERT INTO company_certs (cert_name, cert_category, source_ref, status, is_latest, created_by, created_at)
       VALUES ('小图证照', '资质', ?, 'active', 1, 'admin', ?),
              ('大图证照', '资质', ?, 'active', 1, 'admin', ?)`,
    ).run(`nas:${spaceId}:small.png`, Date.now(), `nas:${spaceId}:big.png`, Date.now())

    const packed = await packCertsZipToFile(db, dataDir, admin, { watermarkText: '仅限投标使用' })
    try {
      expect(existsSync(packed.tmpPath)).toBe(true)
      const entries = await readZipEntries(await import('node:fs/promises').then((m) => m.readFile(packed.tmpPath)))
      const svgEntries = entries.filter((e) => e.name.endsWith('.svg'))
      expect(svgEntries).toHaveLength(1) // 大图 > 2MB 已跳过 SVG 包装
      const svgText = svgEntries[0].data.toString('utf8')
      expect(svgText).toContain('href="data:image/png;base64,')
      expect(svgText).not.toContain('xlink:href')
      const readme = entries.find((e) => e.name.includes('README'))?.data.toString('utf8') ?? ''
      expect(readme).toContain('原图超过 2MB，已跳过 SVG 水印包装')
    } finally {
      await packed.cleanup()
    }
    expect(existsSync(packed.tmpPath)).toBe(false)
  })

  it('总附件超过 64MB 返回 413 且零残留临时 zip 文件', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1b-64m-')
    const nasDir = makeTmpDir('tv-b1b-64m-nas-')
    const admin = { id: 1, username: 'admin', is_admin: 1, can_view_finance: 1, can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1 } as any
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('cert_64', '大证照盘', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(nasDir, Date.now()).lastInsertRowid,
    )
    const f1 = join(nasDir, 'a.pdf')
    const f2 = join(nasDir, 'b.pdf')
    writeFileSync(f1, Buffer.alloc(0))
    writeFileSync(f2, Buffer.alloc(0))
    truncateSync(f1, 33 * 1024 * 1024)
    truncateSync(f2, 33 * 1024 * 1024)
    tempFiles.push(f1, f2)
    db.prepare(
      `INSERT INTO company_certs (cert_name, cert_category, source_ref, status, is_latest, created_by, created_at)
       VALUES ('A', '资质', ?, 'active', 1, 'admin', ?),
              ('B', '资质', ?, 'active', 1, 'admin', ?)`,
    ).run(`nas:${spaceId}:a.pdf`, Date.now(), `nas:${spaceId}:b.pdf`, Date.now())

    const tmpRoot = join(tmpdir(), 'teamvault')
    const before = new Set(existsSync(tmpRoot) ? readdirSync(tmpRoot) : [])
    await expect(packCertsZipToFile(db, dataDir, admin, {})).rejects.toMatchObject({ status: 413 })
    const after = existsSync(tmpRoot) ? readdirSync(tmpRoot) : []
    expect(after.filter((n) => n.startsWith('tv-certs-') && !before.has(n))).toEqual([])
  })

  it('POST /api/certs/pack 通过 yazl 流式返回有效 ZIP', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1b-http-')
    const userId = Number(
      db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
           VALUES ('cert_admin', '证照管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
        )
        .run(hashPassword('Pass1234!'), Date.now()).lastInsertRowid,
    )
    const cookie = `${SESSION_COOKIE_NAME}=${createSession(db, userId).token}`
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    try {
      const addr = server.address() as { port: number }
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/certs/pack-zip`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ watermarkText: '流式测试' }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/zip')
      const buf = Buffer.from(await res.arrayBuffer())
      const entries = await readZipEntries(buf)
      expect(entries.some((e) => e.name === 'README-水印与清单.txt')).toBe(true)
    } finally {
      server.close()
    }
  })
})

describe('B1-B & B2-B · zip-util 降限、PDF 去双解析、tableResponse 截断与 _scan_seen Diff', () => {
  it('zip-util 默认单条上限 8MB / 总量上限 16MB', async () => {
    const overEntry = createZipBuffer([{ name: 'big.bin', data: Buffer.alloc(8 * 1024 * 1024 + 64, 0x41) }])
    await expect(readZipEntries(overEntry)).rejects.toThrow(/上限/)

    const overTotal = createZipBuffer([
      { name: 'p1.bin', data: Buffer.alloc(6 * 1024 * 1024, 0x41) },
      { name: 'p2.bin', data: Buffer.alloc(6 * 1024 * 1024, 0x42) },
      { name: 'p3.bin', data: Buffer.alloc(5 * 1024 * 1024, 0x43) },
    ])
    await expect(readZipEntries(overTotal)).rejects.toThrow(/总大小超过上限/)
  })

  it('PDF 无需 latin1 兜底仍准确暂挂 ocr_held，且 parseBufferToMarkdown 单次解析正常输出', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b1b-pdf-')
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('pdf_sp', 'PDF盘', '', '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    const pdf = buildMinimalPdf(3)
    const parsed = await parseBufferToMarkdown(pdf, { relPath: 'three.pdf' })
    expect(parsed.status).toBe('indexed')
    expect(parsed.markdown).toContain('Page 1')
    expect(parsed.markdown).toContain('Page 3')

    const saved = await saveBlobStream(Readable.from([pdf]), dataDir)
    const job = enqueueIngestJob(db, {
      job_type: 'blob_import',
      space_id: spaceId,
      blob_hash: saved.hash,
      rel_path: 'three.pdf',
      original_name: 'three.pdf',
      created_by: 'tester',
    })
    const held = await processNextIngestJob(db, { dataDir, ocrHoldThreshold: 2 })
    expect(held?.id).toBe(job.id)
    expect(held?.status).toBe('ocr_held')
  })

  it('scanner onlyRelPath 短路仅扫描目标单文件；readTableFromSourceRef 读前 stat 拦截 >16MB', async () => {
    const db = trackDb(openDatabase(':memory:'))
    const dataDir = makeTmpDir('tv-b2b-sc-')
    const nasDir = makeTmpDir('tv-b2b-nas-')
    const admin = { id: 1, username: 'admin', is_admin: 1, can_view_finance: 1, can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1 } as any
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES ('sc_sp', '扫描盘', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
        )
        .run(nasDir, Date.now()).lastInsertRowid,
    )
    const target = join(nasDir, 'target.txt')
    const sibling = join(nasDir, 'sibling.txt')
    writeFileSync(target, '单文件短路目标内容', 'utf8')
    writeFileSync(sibling, '不应被扫描的兄弟文件', 'utf8')
    tempFiles.push(target, sibling)

    const r = await scanSpace(db, spaceId, { onlyRelPath: 'target.txt' })
    expect(r.indexed).toBe(1)
    const files = db.prepare(`SELECT rel_path FROM indexed_files WHERE space_id = ?`).all(spaceId) as any[]
    expect(files.map((f) => f.rel_path)).toEqual(['target.txt'])

    // P1-16：读前 stat 拦截 >16MB CSV 源表
    const hugeCsv = join(nasDir, 'huge.csv')
    writeFileSync(hugeCsv, Buffer.alloc(0))
    truncateSync(hugeCsv, 17 * 1024 * 1024)
    tempFiles.push(hugeCsv)
    await expect(
      readTableFromSourceRef(db, dataDir, admin, `nas:${spaceId}:huge.csv`),
    ).rejects.toMatchObject({ status: 413 })

    // P2-7：CSV 超过 200 行时响应 rows 与 sheets[0].rows 均封顶 200
    const csv300 = join(nasDir, 'rows300.csv')
    const body = ['A,B', ...Array.from({ length: 300 }, (_, i) => `k${i},${i}`)].join('\n')
    writeFileSync(csv300, body, 'utf8')
    tempFiles.push(csv300)
    const prev = await buildStructuredPreview(db, dataDir, admin, `nas:${spaceId}:rows300.csv`)
    expect(prev.kind).toBe('table')
    expect(prev.rows.length).toBe(200)
    expect(prev.sheets[0].rows.length).toBe(200)
    expect(prev.totalRows).toBe(300)

    // _scan_seen 临时表 Diff 验证
    const diff = createScanSeenSession(db)
    diff.prepare()
    try {
      diff.insertBatch([
        { rel_path: 'target.txt', file_size: 100, mtime_ms: 99999, ext: 'txt', tier: 'extractable' },
        { rel_path: 'new.txt', file_size: 10, mtime_ms: 10, ext: 'txt', tier: 'extractable' },
      ])
      const changed = diff.listChangedBatch(spaceId, 10, '')
      expect(changed.map((c) => c.rel_path)).toEqual(['new.txt', 'target.txt'])
    } finally {
      diff.dispose()
    }
  })

  it('端到端调用本机 Rust tv-worker 执行 scanSpace(_scan_seen Diff) 与 archive-list/extract', async () => {
    const workerBin = join(process.cwd(), 'crates', 'tv-worker', 'target', 'release', 'tv-worker.exe')
    if (!existsSync(workerBin)) return
    const prevBin = process.env.TV_WORKER_BIN
    const prevAge = process.env.TV_SCAN_MIN_AGE_MS
    process.env.TV_WORKER_BIN = workerBin
    process.env.TV_SCAN_MIN_AGE_MS = '0'
    try {
      const db = trackDb(openDatabase(':memory:'))
      const nasDir = makeTmpDir('tv-b2b-rust-')
      const spaceId = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('rust_sp', 'Rust扫盘', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
          )
          .run(nasDir, Date.now()).lastInsertRowid,
      )
      const txtFile = join(nasDir, 'hello.txt')
      const cadFile = join(nasDir, 'plan.dwg')
      const zipFile = join(nasDir, 'bundle.zip')
      writeFileSync(txtFile, 'Rust 扫盘联动正文内容', 'utf8')
      writeFileSync(cadFile, Buffer.alloc(128, 0x00))
      writeFileSync(zipFile, createZipBuffer([{ name: 'inner/note.txt', data: Buffer.from('包内测试', 'utf8') }]))
      tempFiles.push(txtFile, cadFile, zipFile)

      const res1 = await scanSpace(db, spaceId)
      expect(res1.indexed).toBe(3) // txt + cad meta + zip listing
      expect(res1.errors).toBe(0)

      // 删除 txt 后二次重扫：应通过 _scan_seen Diff 自动清理
      unlinkSync(txtFile)
      tempFiles.splice(tempFiles.indexOf(txtFile), 1)
      await scanSpace(db, spaceId)
      const rows = db.prepare(`SELECT rel_path FROM indexed_files WHERE space_id = ? ORDER BY rel_path`).all(spaceId) as any[]
      expect(rows.map((r) => r.rel_path)).toEqual(['bundle.zip', 'plan.dwg'])

      const { listArchiveEntries, extractZipEntryToTemp } = await import('../src/ingest-fs/archive.js')
      const listed = await listArchiveEntries(zipFile)
      expect(listed.entries.map((e) => e.innerPath)).toEqual(['inner/note.txt'])
      if (process.platform !== 'win32') {
        const extracted = await extractZipEntryToTemp(zipFile, 'inner/note.txt')
        try {
          expect(existsSync(extracted.tmpPath)).toBe(true)
          const content = await import('node:fs/promises').then((m) => m.readFile(extracted.tmpPath, 'utf8'))
          expect(content).toBe('包内测试')
        } finally {
          extracted.cleanup()
        }
        expect(existsSync(extracted.tmpPath)).toBe(false)
      }
    } finally {
      if (prevBin === undefined) delete process.env.TV_WORKER_BIN
      else process.env.TV_WORKER_BIN = prevBin
      if (prevAge === undefined) delete process.env.TV_SCAN_MIN_AGE_MS
      else process.env.TV_SCAN_MIN_AGE_MS = prevAge
    }
  })
})
