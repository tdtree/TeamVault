import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { buildXlsxBuffer } from '../src/ledger/xlsx-builder.js'
import { createZipBuffer } from '../src/perf/zip-util.js'
import { sha256Buffer } from '../src/perf/stream-blob.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          unlinkSync(full)
        } catch {
          /* ignore */
        }
      } else if (entry.isDirectory()) cleanupDir(full)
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
  for (const server of servers) {
    try {
      server.close()
    } catch {
      /* ignore */
    }
  }
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

interface TestWorld {
  db: Db
  dataDir: string
  base: string
  adminCookie: string
  memberCookie: string
  financeCookie: string
  spaceId: number
  otherSpaceId: number
}

function makeUser(
  db: Db,
  username: string,
  opts: { isAdmin?: number; canViewFinance?: number; canEditLedger?: number } = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, ?, 0, ?, 1, 1, 0, 1000)`,
    )
    .run(
      username,
      username,
      opts.isAdmin ?? 0,
      opts.canViewFinance ?? 0,
      opts.canEditLedger ?? 1,
    )
  return Number(info.lastInsertRowid)
}

function createSpace(db: Db, code: string, hostMountPath: string): number {
  const info = db
    .prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
         allow_cloud_ocr, enabled, last_scan_at, created_at)
       VALUES (?, ?, ?, '', 'kb_only', 'contract,invoice,payment,quote,expiration', 0, 1, 0, ?)`,
    )
    .run(code, code, hostMountPath, Date.now())
  return Number(info.lastInsertRowid)
}

async function createWorld(): Promise<TestWorld> {
  const dataDir = makeTempDir('tv-v6-data')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const adminId = makeUser(db, 'v6_admin', { isAdmin: 1, canViewFinance: 1 })
  const memberId = makeUser(db, 'v6_member', { isAdmin: 0, canViewFinance: 0 })
  const financeId = makeUser(db, 'v6_finance', { isAdmin: 0, canViewFinance: 1 })

  const spaceRoot = makeTempDir('tv-v6-space')
  const otherRoot = makeTempDir('tv-v6-other')
  const spaceId = createSpace(db, 'v6_space', spaceRoot)
  const otherSpaceId = createSpace(db, 'v6_other', otherRoot)
  db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(memberId, spaceId)
  db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(financeId, spaceId)

  const deptRows = db.prepare(`SELECT id, code FROM departments`).all() as Array<{ id: number; code: string }>
  const financeDept = deptRows.find((d) => d.code === 'finance')!
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    memberId,
    financeDept.id,
  )
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    financeId,
    financeDept.id,
  )

  const adminCookie = `${SESSION_COOKIE_NAME}=${createSession(db, adminId).token}`
  const memberCookie = `${SESSION_COOKIE_NAME}=${createSession(db, memberId).token}`
  const financeCookie = `${SESSION_COOKIE_NAME}=${createSession(db, financeId).token}`

  const { server } = createApp({ db, dataDir })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => reject(err)
    server.once('error', onErr)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  return {
    db,
    dataDir,
    base: `http://127.0.0.1:${addr.port}`,
    adminCookie,
    memberCookie,
    financeCookie,
    spaceId,
    otherSpaceId,
  }
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string } = {},
): Promise<{ status: number; text: string; json: any; headers: Headers }> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  const res = await fetch(`${base}${path}`, { method, headers })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, text, json, headers: res.headers }
}

function spaceDirOf(world: TestWorld, spaceId: number): string {
  const row = world.db.prepare(`SELECT host_mount_path FROM mount_spaces WHERE id = ?`).get(spaceId) as {
    host_mount_path: string
  }
  return row.host_mount_path
}

function writeFileAt(root: string, rel: string, content: Buffer | string): string {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

function insertBlob(world: TestWorld, data: Buffer, originalName: string, mimeType: string): string {
  const hash = sha256Buffer(data)
  const dir = join(world.dataDir, 'blobs', hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, hash), data)
  world.db
    .prepare(
      `INSERT INTO file_blobs (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'upload', 'test', ?)`,
    )
    .run(hash, originalName, originalName.split('.').pop() ?? '', mimeType, data.length, world.spaceId, Date.now())
  return hash
}

describe('V6 预览增强：多 Sheet XLSX / ZIP 目录树 / 包内文件 / Zip Slip', () => {
  it('多 Sheet XLSX 与 CSV 统一返回 sheets，并保持旧字段兼容', async () => {
    const world = await createWorld()
    const root = spaceDirOf(world, world.spaceId)
    const xlsx = buildXlsxBuffer([
      { name: '汇总', columns: ['客户', '金额'], rows: [['甲公司', 123.45], ['乙公司', 0.5]] },
      { name: '明细', columns: ['日期', '备注'], rows: [['2026-01-01', '首款']] },
    ])
    writeFileAt(root, '业务部/多表.xlsx', xlsx)
    writeFileAt(root, '业务部/清单.csv', '名称,数量\n钢材,12\n水泥,30\n')

    const ref = encodeURIComponent(`nas:${world.spaceId}:业务部/多表.xlsx`)
    const res = await api(world.base, 'GET', `/api/files/structured-preview?source_ref=${ref}`, {
      cookie: world.adminCookie,
    })
    expect(res.status).toBe(200)
    expect(res.json.data.kind).toBe('table')
    expect(res.json.data.format).toBe('xlsx')
    expect(res.json.data.sheets).toHaveLength(2)
    expect(res.json.data.sheets[0].name).toBe('汇总')
    expect(res.json.data.sheets[0].columns).toEqual(['客户', '金额'])
    expect(res.json.data.sheets[0].rows[0][0]).toBe('甲公司')
    expect(res.json.data.sheets[0].totalRows).toBe(2)
    expect(res.json.data.sheets[1].name).toBe('明细')
    expect(res.json.data.sheets[1].rows[0]).toEqual(['2026-01-01', '首款'])
    // 旧字段兼容
    expect(res.json.data.columns).toEqual(['客户', '金额'])
    expect(res.json.data.totalRows).toBe(2)
    expect(res.json.data.fileName).toContain('多表.xlsx')

    const csvRef = encodeURIComponent(`nas:${world.spaceId}:业务部/清单.csv`)
    const csvRes = await api(world.base, 'GET', `/api/files/structured-preview?source_ref=${csvRef}`, {
      cookie: world.adminCookie,
    })
    expect(csvRes.status).toBe(200)
    expect(csvRes.json.data.format).toBe('csv')
    expect(csvRes.json.data.sheets).toHaveLength(1)
    expect(csvRes.json.data.sheets[0].columns).toEqual(['名称', '数量'])
    expect(csvRes.json.data.sheets[0].rows).toEqual([['钢材', '12'], ['水泥', '30']])
    expect(csvRes.json.data.totalRows).toBe(2)
  })

  it('ZIP 目录树、包内文件预览（nas/blob）与目录树 sourceRef 可用', async () => {
    const world = await createWorld()
    const root = spaceDirOf(world, world.spaceId)
    const zip = createZipBuffer([
      { name: 'inner.txt', data: Buffer.from('压缩包内部内容 INNER-XYZ', 'utf8') },
      { name: 'sub/明细.csv', data: Buffer.from('项目,金额\n设计,100\n', 'utf8') },
    ])
    writeFileAt(root, '资料/archive.zip', zip)
    const treeRef = encodeURIComponent(`nas:${world.spaceId}:资料/archive.zip`)
    const tree = await api(world.base, 'GET', `/api/files/archive-tree?source_ref=${treeRef}`, {
      cookie: world.memberCookie,
    })
    expect(tree.status).toBe(200)
    expect(tree.json.data.format).toBe('zip')
    expect(tree.json.data.encrypted).toBe(false)
    const innerEntry = tree.json.data.entries.find((e: any) => e.innerPath === 'inner.txt')
    expect(innerEntry).toBeTruthy()
    expect(innerEntry.ext).toBe('txt')
    expect(innerEntry.sourceRef).toBe(`nas:${world.spaceId}:资料/archive.zip::inner.txt`)
    expect(innerEntry.isDirectory).toBe(false)

    const innerRef = encodeURIComponent(innerEntry.sourceRef)
    const preview = await api(world.base, 'GET', `/api/files/preview?source_ref=${innerRef}`, {
      cookie: world.memberCookie,
    })
    expect(preview.status).toBe(200)
    expect(preview.text).toBe('压缩包内部内容 INNER-XYZ')
    expect(preview.headers.get('content-type') ?? '').toContain('text/plain')

    const subRef = encodeURIComponent(
      tree.json.data.entries.find((e: any) => e.innerPath === 'sub/明细.csv')!.sourceRef,
    )
    const subPreview = await api(world.base, 'GET', `/api/files/structured-preview?source_ref=${subRef}`, {
      cookie: world.memberCookie,
    })
    expect(subPreview.status).toBe(200)
    expect(subPreview.json.data.kind).toBe('table')
    expect(subPreview.json.data.sheets[0].rows[0]).toEqual(['设计', '100'])

    // blob 压缩包：目录树 + 包内条目预览
    const hash = insertBlob(world, zip, 'blob-archive.zip', 'application/zip')
    const blobTreeRef = encodeURIComponent(`blob:${hash}`)
    const blobTree = await api(world.base, 'GET', `/api/files/archive-tree?source_ref=${blobTreeRef}`, {
      cookie: world.memberCookie,
    })
    expect(blobTree.status).toBe(200)
    const blobInner = blobTree.json.data.entries.find((e: any) => e.innerPath === 'inner.txt')
    expect(blobInner.sourceRef).toBe(`blob:${hash}::inner.txt`)
    const blobPreview = await api(
      world.base,
      'GET',
      `/api/files/preview?source_ref=${encodeURIComponent(blobInner.sourceRef)}`,
      { cookie: world.memberCookie },
    )
    expect(blobPreview.status).toBe(200)
    expect(blobPreview.text).toBe('压缩包内部内容 INNER-XYZ')

    // 未授权空间 403
    const denied = await api(
      world.base,
      'GET',
      `/api/files/archive-tree?source_ref=${encodeURIComponent(`nas:${world.otherSpaceId}:archive.zip`)}`,
      { cookie: world.memberCookie },
    )
    expect(denied.status).toBe(403)
  })

  it('拒绝 Zip Slip 条目与路径穿越：目录树过滤危险条目，预览返回 400/403', async () => {
    const world = await createWorld()
    const root = spaceDirOf(world, world.spaceId)
    const safe = createZipBuffer([
      { name: 'aa/evil.txt', data: Buffer.from('EVIL-SECRET', 'utf8'), method: 'store' },
      { name: 'ok.txt', data: Buffer.from('safe-ok', 'utf8'), method: 'store' },
    ])
    const malicious = Buffer.from(safe)
    const from = Buffer.from('aa/evil.txt', 'utf8')
    const to = Buffer.from('../evil.txt', 'utf8')
    let idx = malicious.indexOf(from)
    while (idx >= 0) {
      to.copy(malicious, idx)
      idx = malicious.indexOf(from, idx + 1)
    }
    writeFileAt(root, 'evil.zip', malicious)

    const tree = await api(
      world.base,
      'GET',
      `/api/files/archive-tree?source_ref=${encodeURIComponent(`nas:${world.spaceId}:evil.zip`)}`,
      { cookie: world.adminCookie },
    )
    expect(tree.status).toBe(200)
    expect(tree.json.data.entries.some((e: any) => e.innerPath.includes('..'))).toBe(false)
    expect(tree.json.data.entries.some((e: any) => e.innerPath === 'ok.txt')).toBe(true)

    for (const inner of ['../evil.txt', 'sub/../../evil.txt', '%2e%2e%2fevil.txt']) {
      const res = await api(
        world.base,
        'GET',
        `/api/files/preview?source_ref=${encodeURIComponent(`nas:${world.spaceId}:evil.zip::${inner}`)}`,
        { cookie: world.adminCookie },
      )
      expect([400, 403]).toContain(res.status)
      expect(res.text).not.toContain('EVIL-SECRET')
    }
  })

  it('JSON 格式化、文本上限与 OFD 兜底说明', async () => {
    const world = await createWorld()
    const root = spaceDirOf(world, world.spaceId)
    writeFileAt(root, 'data/config.json', '{"a":1,"b":{"c":2}}')
    writeFileAt(root, 'docs/readme.md', '# 标题\n\n正文内容')
    writeFileAt(root, 'other/fake.ofd', 'NOT-A-ZIP-OFD')
    writeFileAt(
      root,
      'other/real.ofd',
      createZipBuffer([{ name: 'content.xml', data: Buffer.from('<doc><text>OFD 文本内容</text></doc>', 'utf8') }]),
    )

    const jsonRes = await api(
      world.base,
      'GET',
      `/api/files/structured-preview?source_ref=${encodeURIComponent(`nas:${world.spaceId}:data/config.json`)}`,
      { cookie: world.memberCookie },
    )
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.json.data.kind).toBe('text')
    expect(jsonRes.json.data.format).toBe('json')
    expect(jsonRes.json.data.text).toContain('\n  "a": 1')

    const mdRes = await api(
      world.base,
      'GET',
      `/api/files/structured-preview?source_ref=${encodeURIComponent(`nas:${world.spaceId}:docs/readme.md`)}`,
      { cookie: world.memberCookie },
    )
    expect(mdRes.json.data.text).toContain('正文内容')

    const fakeRes = await api(
      world.base,
      'GET',
      `/api/files/structured-preview?source_ref=${encodeURIComponent(`nas:${world.spaceId}:other/fake.ofd`)}`,
      { cookie: world.memberCookie },
    )
    expect(fakeRes.status).toBe(200)
    expect(fakeRes.json.data.kind).toBe('binary')
    expect(fakeRes.json.data.note).toBe('该 OFD 文件暂不支持完整版式渲染，请下载源文件查看')

    const realRes = await api(
      world.base,
      'GET',
      `/api/files/structured-preview?source_ref=${encodeURIComponent(`nas:${world.spaceId}:other/real.ofd`)}`,
      { cookie: world.memberCookie },
    )
    expect(realRes.status).toBe(200)
    expect(realRes.json.data.kind).toBe('text')
    expect(realRes.json.data.text).toContain('OFD 文本内容')
  })
})

describe('V6 极速全局搜索：Everything 语法、权限隔离与万级性能', () => {
  it('支持多词 AND、ext: / *.xlsx、dept: / 路径过滤，且严格按空间/部门/财务权限隔离', async () => {
    const world = await createWorld()
    const now = Date.now()
    const insertIndexed = world.db.prepare(
      `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size,
         content_hash, ocr_pages_used, status, error_msg, updated_at)
       VALUES (?, ?, '', ?, ?, ?, '', 0, 'indexed', '', ?)`,
    )
    insertIndexed.run(world.spaceId, '业务部/2025/中伦发票.pdf', 'pdf', now, 12345, now)
    insertIndexed.run(world.spaceId, '业务部/2025/预算表.xlsx', 'xlsx', now - 1000, 2345, now)
    insertIndexed.run(world.otherSpaceId, '秘密/中伦2025发票.pdf', 'pdf', now, 999, now)

    const deptRows = world.db.prepare(`SELECT id, code FROM departments`).all() as Array<{ id: number; code: string }>
    const financeDept = deptRows.find((d) => d.code === 'finance')!
    const designDept = deptRows.find((d) => d.code === 'design')!
    const insertWorkspace = world.db.prepare(
      `INSERT INTO workspace_files (department_id, file_name, rel_path, file_ext, mime_type, byte_size,
         source_inputs_json, version_group_id, version_no, is_latest, description, created_by, updated_at, created_at)
       VALUES (?, ?, ?, ?, 'application/octet-stream', ?, '[]', ?, ?, ?, ?, 'test', ?, ?)`,
    )
    insertWorkspace.run(
      financeDept.id,
      '财务汇总.xlsx',
      'outputs/finance/财务汇总.xlsx',
      'xlsx',
      456,
      'grp-1',
      1,
      1,
      '财务部汇总表',
      now,
      now,
    )
    insertWorkspace.run(
      designDept.id,
      '设计汇总.xlsx',
      'outputs/design/设计汇总.xlsx',
      'xlsx',
      789,
      'grp-2',
      1,
      1,
      '设计部汇总表',
      now,
      now,
    )

    const kbInfo = world.db
      .prepare(
        `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date,
           content_md, content_hash, chunk_count, enabled, created_by, updated_at, version_group_id, version_label, is_latest)
         VALUES (?, NULL, ?, '通用', ?, '2026-01-01', ?, ?, 0, 1, 'system', ?, '', 'v1', ?)`,
      )
      .run(world.spaceId, '中伦合同方案', '业务部/中伦合同方案.md', '# 中伦合同方案', 'h-kb-1', now, 1)
    const kbOld = world.db
      .prepare(
        `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date,
           content_md, content_hash, chunk_count, enabled, created_by, updated_at, version_group_id, version_label, is_latest)
         VALUES (?, NULL, ?, '通用', ?, '2025-01-01', ?, ?, 0, 1, 'system', ?, '', 'v0', ?)`,
      )
      .run(world.spaceId, '中伦合同方案旧版', '业务部/中伦合同方案旧版.md', '# 旧版', 'h-kb-2', now - 5000, 0)
    expect(Number(kbInfo.lastInsertRowid)).toBeGreaterThan(0)
    expect(Number(kbOld.lastInsertRowid)).toBeGreaterThan(0)

    world.db
      .prepare(
        `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date,
           content_md, content_hash, chunk_count, enabled, created_by, updated_at)
         VALUES (?, NULL, '其他空间机密', '通用', '秘密/其他空间机密.md', '2026-01-01', '# 机密', 'h-kb-3', 0, 1, 'system', ?)`,
      )
      .run(world.otherSpaceId, now)

    world.db
      .prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
           sign_date, status, created_by, created_at)
         VALUES ('HT-2025-001', '中伦客户', '中伦大厦项目', '振邦建业', 100000, '2025-01-01', 'active', 'system', ?)`,
      )
      .run(now)

    // 未授权部门（设计部）成员看不到财务部成果；财务成员可见合同
    const search = async (q: string, cookie: string, extra = '') =>
      api(
        world.base,
        'GET',
        `/api/search/fast?q=${encodeURIComponent(q)}&limit=50${extra}`,
        { cookie },
      )

    const multi = await search('中伦 2025 发票', world.memberCookie)
    expect(multi.status).toBe(200)
    expect(multi.json.data.mode).toBe('fast')
    expect(multi.json.data.query).toBe('中伦 2025 发票')
    expect(typeof multi.json.data.elapsedMs).toBe('number')
    const multiItems = multi.json.data.items as any[]
    expect(multiItems.some((i) => i.kind === 'indexed_file' && i.relPath === '业务部/2025/中伦发票.pdf')).toBe(true)
    expect(multiItems.some((i) => i.relPath.includes('秘密'))).toBe(false)
    for (const it of multiItems) {
      expect(Object.keys(it).sort()).toEqual(
        [
          'kind',
          'id',
          'title',
          'relPath',
          'fullPath',
          'parentPath',
          'spaceId',
          'deptId',
          'deptName',
          'ext',
          'size',
          'mtimeMs',
          'sourceRef',
          'route',
          'isLatest',
          'versionLabel',
          'effectiveIndexLevel',
          'indexLevelOverride',
          'parseStatus',
        ].sort(),
      )
    }

    const extPdf = await search('ext:pdf', world.memberCookie)
    expect(extPdf.json.data.items.every((i: any) => i.ext === 'pdf')).toBe(true)
    expect(extPdf.json.data.items.some((i: any) => i.relPath === '秘密/中伦2025发票.pdf')).toBe(false)

    const wildcardXlsx = await search('*.xlsx', world.memberCookie)
    expect(wildcardXlsx.json.data.items.some((i: any) => i.kind === 'workspace_file' && i.title === '财务汇总.xlsx')).toBe(
      true,
    )
    expect(wildcardXlsx.json.data.items.some((i: any) => i.title === '设计汇总.xlsx')).toBe(false)
    expect(wildcardXlsx.json.data.items.some((i: any) => i.ext === 'pdf')).toBe(false)

    const deptByPrefix = await search('dept:财务部', world.memberCookie)
    expect(
      deptByPrefix.json.data.items.some((i: any) => i.kind === 'workspace_file' && i.deptName === '财务部'),
    ).toBe(true)
    expect(deptByPrefix.json.data.items.some((i: any) => i.title === '设计汇总.xlsx')).toBe(false)

    const deptPath = await search('设计部/', world.memberCookie)
    expect(deptPath.json.data.items.some((i: any) => i.title === '设计汇总.xlsx')).toBe(false)

    const kbRes = await search('中伦 合同方案', world.memberCookie)
    expect(kbRes.json.data.items.some((i: any) => i.kind === 'kb_doc' && i.title === '中伦合同方案')).toBe(true)
    expect(kbRes.json.data.items.some((i: any) => i.title === '中伦合同方案旧版')).toBe(false)
    const kbHist = await search('中伦 合同方案', world.memberCookie, '&includeHistorical=1')
    expect(kbHist.json.data.items.some((i: any) => i.title === '中伦合同方案旧版')).toBe(true)

    const memberContracts = await search('中伦 项目', world.memberCookie)
    expect(memberContracts.json.data.items.some((i: any) => i.kind === 'contract')).toBe(false)
    const financeContracts = await search('中伦 项目', world.financeCookie)
    expect(financeContracts.json.data.items.some((i: any) => i.kind === 'contract')).toBe(true)

    const adminOther = await search('机密', world.adminCookie)
    expect(adminOther.json.data.items.some((i: any) => i.title === '其他空间机密')).toBe(true)
    const memberOther = await search('机密', world.memberCookie)
    expect(memberOther.json.data.items.some((i: any) => i.title === '其他空间机密')).toBe(false)

    const empty = await search('', world.memberCookie)
    expect(empty.json.data).toMatchObject({ items: [], total: 0, mode: 'fast' })
  })

  it('万级文件索引下 /api/search/fast 响应迅速', async () => {
    const world = await createWorld()
    const total = 10000
    const now = Date.now()
    const insert = world.db.prepare(
      `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size,
         content_hash, ocr_pages_used, status, error_msg, updated_at)
       VALUES (?, ?, '', ?, ?, ?, '', 0, 'indexed', '', ?)`,
    )
    const tx = world.db.transaction(() => {
      for (let i = 0; i < total; i++) {
        const ext = i % 3 === 0 ? 'pdf' : i % 3 === 1 ? 'xlsx' : 'docx'
        insert.run(world.spaceId, `批量/部门${i % 20}/项目文件-${i}.${ext}`, ext, now - i, 1000 + i, now - i)
      }
    })
    tx()

    const res = await api(
      world.base,
      'GET',
      `/api/search/fast?q=${encodeURIComponent('项目文件-9999')}&limit=50`,
      { cookie: world.adminCookie },
    )
    expect(res.status).toBe(200)
    expect(res.json.data.total).toBe(1)
    expect(res.json.data.items[0].relPath).toBe('批量/部门19/项目文件-9999.pdf')
    expect(res.json.data.elapsedMs).toBeLessThan(100)
    expect(res.json.data.elapsedMs).toBeGreaterThanOrEqual(0)

    const filtered = await api(
      world.base,
      'GET',
      `/api/search/fast?q=${encodeURIComponent('ext:pdf 部门7')}&limit=50`,
      { cookie: world.adminCookie },
    )
    expect(filtered.status).toBe(200)
    expect(filtered.json.data.total).toBeGreaterThan(0)
    expect(filtered.json.data.items.every((i: any) => i.ext === 'pdf')).toBe(true)
    expect(filtered.json.data.elapsedMs).toBeLessThan(100)
  })
})
