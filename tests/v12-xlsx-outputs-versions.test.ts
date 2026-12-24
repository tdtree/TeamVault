import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatFromExtension, toMarkdownBytes } from '@firecrawl/anydoc'
import type { AuthUser } from '../src/auth/permissions.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import {
  createCompanyCert,
  createRegisteredStaff,
  listAssetVersions,
  listCompanyCerts,
  listRegisteredStaff,
  maskIdCard,
  renewCompanyCertVersion,
  renewRegisteredStaffVersion,
} from '../src/ledger/certs-staff.js'
import { buildCsvBuffer, buildXlsxBuffer } from '../src/ledger/xlsx-builder.js'
import {
  createOutputFile,
  getOutputFile,
  listOutputFiles,
  mergeTables,
  readTableFromSourceRef,
} from '../src/ledger/workspace-outputs.js'
import { packCertsZip } from '../src/ops/cert-packager.js'
import { readZipEntries } from '../src/perf/zip-util.js'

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

function makeDb(): Db {
  const db = openDatabase(':memory:')
  openDbs.push(db)
  return db
}

const adminUser: AuthUser = {
  id: 1,
  username: 'admin',
  is_admin: 1,
  can_view_finance: 1,
  can_view_all_quotes: 1,
  can_edit_ledger: 1,
  can_manage_kb: 1,
  active: 1,
}

describe('v12 xlsx builder / outputs / versions', () => {
  it('buildXlsxBuffer 生成可被 anydoc 解析的多工作表真 xlsx（数值单元格 + 冻结首行）', async () => {
    const buffer = buildXlsxBuffer([
      {
        name: '汇总/表[1]',
        columns: ['客户', '金额'],
        rows: [
          ['甲公司', 123.45],
          ['乙公司', 0.5],
        ],
      },
      { name: '汇总/表[1]', columns: ['名称'], rows: [['第二表']] },
    ])
    const entries = await readZipEntries(buffer)
    const byName = new Map(entries.map((e) => [e.name, e]))
    expect(byName.has('[Content_Types].xml')).toBe(true)
    expect(byName.has('_rels/.rels')).toBe(true)
    expect(byName.has('xl/workbook.xml')).toBe(true)
    expect(byName.has('xl/_rels/workbook.xml.rels')).toBe(true)
    expect(byName.has('xl/styles.xml')).toBe(true)
    expect(byName.has('xl/worksheets/sheet1.xml')).toBe(true)
    expect(byName.has('xl/worksheets/sheet2.xml')).toBe(true)

    const sheet1 = byName.get('xl/worksheets/sheet1.xml')!.data.toString('utf8')
    expect(sheet1).toContain('<v>123.45</v>')
    expect(sheet1).toContain('state="frozen"')
    expect(sheet1).toContain('ySplit="1"')
    expect(sheet1).toContain('<cols>')
    const styles = byName.get('xl/styles.xml')!.data.toString('utf8')
    expect(styles).toContain('#,##0.00')
    const workbook = byName.get('xl/workbook.xml')!.data.toString('utf8')
    expect(workbook).not.toContain('[')
    expect(workbook).toContain('_2')

    const md = await toMarkdownBytes(buffer, formatFromExtension('xlsx') ?? null)
    expect(md).toContain('甲公司')
    expect(md).toContain('123.45')
    expect(md).toContain('第二表')

    const csv = buildCsvBuffer(['客户', '金额'], [['=SUM(A1:A2)', 12.5]])
    expect(csv[0]).toBe(0xef)
    expect(csv.toString('utf8')).toContain("'=SUM(A1:A2)")
  })

  it('mergeTables 支持 union 并集与 group_sum 别名归一精确汇总', () => {
    const union = mergeTables(
      [
        { columns: [' 客户 ', '金额'], rows: [['甲', 1]], sourceLabel: '表A' },
        { columns: ['客户', '备注'], rows: [['乙', 'x']], sourceLabel: '表B' },
      ],
      { mode: 'union', includeSourceCol: true },
    )
    expect(union.columns).toEqual(['客户', '金额', '备注', '来源表'])
    expect(union.rows).toEqual([
      ['甲', 1, '', '表A'],
      ['乙', '', 'x', '表B'],
    ])

    const aliasMap = new Map([
      ['甲有限公司', '甲公司'],
      ['甲公司', '甲公司'],
    ])
    const summed = mergeTables(
      [
        {
          columns: ['客户', '金额', '税额'],
          rows: [
            ['甲公司', 0.1, 10],
            ['乙公司', 100.05, 1],
          ],
        },
        {
          columns: ['客户', '金额', '税额'],
          rows: [
            ['甲有限公司', 0.2, 2],
            ['乙公司', 0.05, 3],
          ],
        },
      ],
      { mode: 'group_sum', keyColumn: '客户', sumColumns: ['金额', '税额'], aliasMap },
    )
    expect(summed.columns).toEqual(['客户', '金额', '税额'])
    expect(summed.rows).toEqual([
      ['甲公司', 0.3, 12],
      ['乙公司', 100.1, 4],
    ])
  })

  it('createOutputFile 写入 dataDir/outputs/<deptCode>/，read 角色 403，同组生成版本链', async () => {
    const dataDir = makeTempDir('tv-outputs')
    const db = makeDb()
    const finance = db.prepare(`SELECT id, code FROM departments WHERE code = 'finance'`).get() as {
      id: number
      code: string
    }
    const now = Date.now()
    const readerInfo = db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
           can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('reader', 'Reader', 'x', 0, 0, 0, 0, 0, 1, 0, ?)`,
      )
      .run(now)
    const readerId = Number(readerInfo.lastInsertRowid)
    db.prepare(
      `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`,
    ).run(readerId, finance.id)
    const reader: AuthUser = {
      id: readerId,
      username: 'reader',
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 0,
      can_manage_kb: 0,
      active: 1,
    }

    const row1 = createOutputFile(db, dataDir, adminUser, {
      departmentId: finance.id,
      fileName: '月度汇总.xlsx',
      format: 'xlsx',
      sheets: [{ name: '汇总', columns: ['客户', '金额'], rows: [['甲公司', 12.5]] }],
      sourceInputs: ['blob:test'],
      description: 'v1',
    })
    expect(row1.version_no).toBe(1)
    expect(row1.is_latest).toBe(1)
    expect(row1.rel_path).toBe(`outputs/${finance.code}/月度汇总.xlsx`)
    expect(existsSync(join(dataDir, 'outputs', finance.code, '月度汇总.xlsx'))).toBe(true)

    let deniedStatus = 0
    try {
      createOutputFile(db, dataDir, reader, {
        departmentId: finance.id,
        fileName: '越权.xlsx',
        format: 'xlsx',
        sheets: [{ name: '汇总', columns: ['A'], rows: [[1]] }],
      })
    } catch (err: any) {
      deniedStatus = Number(err?.status ?? 0)
    }
    expect(deniedStatus).toBe(403)
    expect(listOutputFiles(db, reader, { departmentId: finance.id }).map((r) => r.id)).toEqual([
      row1.id,
    ])

    const row2 = createOutputFile(db, dataDir, adminUser, {
      departmentId: finance.id,
      fileName: '月度汇总.xlsx',
      format: 'xlsx',
      sheets: [{ name: '汇总', columns: ['客户', '金额'], rows: [['甲公司', 99.5]] }],
      sourceInputs: [`output:${row1.id}`],
      description: 'v2',
      versionGroupId: row1.version_group_id,
    })
    expect(row2.version_no).toBe(2)
    expect(row2.is_latest).toBe(1)
    expect((getOutputFile(db, adminUser, row1.id) as any).is_latest).toBe(0)

    const versions = listAssetVersions(db, 'output_file', row1.version_group_id)
    expect(versions.map((v) => v.version_no)).toEqual([2, 1])
    expect(versions[0].record_id).toBe(row2.id)
    expect(versions[0].is_latest).toBe(1)
    expect(versions[1].record_id).toBe(row1.id)
    expect(versions[1].is_latest).toBe(0)

    const latestList = listOutputFiles(db, adminUser, { departmentId: finance.id })
    expect(latestList.map((r) => r.id)).toEqual([row2.id])
    const histList = listOutputFiles(db, adminUser, {
      departmentId: finance.id,
      includeHistorical: true,
    })
    expect(histList.length).toBe(2)

    const table = await readTableFromSourceRef(db, dataDir, adminUser, `output:${row2.id}`)
    expect(table.columns).toEqual(['客户', '金额'])
    expect(table.rows).toEqual([['甲公司', 99.5]])
  })

  it('证照与注册人员续版本：默认仅最新，includeHistorical 返回全部，版本链倒序', () => {
    const db = makeDb()
    const cert = createCompanyCert(
      db,
      { cert_name: '安全生产许可证', cert_no: 'OLD-001', expire_date: '2026-12-31' },
      'admin',
    )
    const renewed = renewCompanyCertVersion(
      db,
      cert.id,
      { cert_no: 'NEW-002', issue_date: '2026-01-01', expire_date: '2028-12-31' },
      'admin',
    )
    expect(renewed.id).not.toBe(cert.id)
    expect(renewed.version_group_id).toBe(`cert-${cert.id}`)
    expect(renewed.is_latest).toBe(1)
    expect(listCompanyCerts(db).map((r) => r.id)).toEqual([renewed.id])
    expect(listCompanyCerts(db, { includeHistorical: true }).length).toBe(2)
    const certVersions = listAssetVersions(db, 'company_cert', renewed.version_group_id!)
    expect(certVersions.map((v) => v.version_no)).toEqual([2, 1])
    expect(certVersions[0].record_id).toBe(renewed.id)
    expect(certVersions[0].is_latest).toBe(1)
    expect(certVersions[1].record_id).toBe(cert.id)
    expect(certVersions[1].is_latest).toBe(0)

    const staff = createRegisteredStaff(
      db,
      {
        person_name: '张三',
        specialty: '一级建造师',
        id_card: '110101199001011234',
        contract_end: '2026-12-31',
      },
      'admin',
    )
    const staffNew = renewRegisteredStaffVersion(
      db,
      staff.id,
      { id_card: '110101199001011234', contract_end: '2029-12-31' },
      'admin',
    )
    expect(staffNew.id).not.toBe(staff.id)
    expect(staffNew.id_card_masked).toBe(maskIdCard('110101199001011234'))
    expect(staffNew.id_card_masked).toContain('*')
    expect(staffNew.is_latest).toBe(1)
    expect(listRegisteredStaff(db).map((r) => r.id)).toEqual([staffNew.id])
    expect(listRegisteredStaff(db, { includeHistorical: true }).length).toBe(2)
    const staffVersions = listAssetVersions(db, 'registered_staff', staffNew.version_group_id!)
    expect(staffVersions.map((v) => v.version_no)).toEqual([2, 1])
    expect(staffVersions[0].record_id).toBe(staffNew.id)
    expect(staffVersions[1].record_id).toBe(staff.id)
  })

  it('cert-packager 默认跳过旧版本，PNG 附件带水印生成斜向 SVG 预览', async () => {
    const dataDir = makeTempDir('tv-pack-v12')
    const nasDir = makeTempDir('tv-pack-nas')
    const db = makeDb()
    const oldCert = createCompanyCert(
      db,
      { cert_name: '资质证书', cert_no: 'OLD-001', expire_date: '2026-12-31' },
      'admin',
    )
    const newCert = renewCompanyCertVersion(
      db,
      oldCert.id,
      { cert_no: 'NEW-002', expire_date: '2029-12-31' },
      'admin',
    )

    const latestPack = await packCertsZip(db, dataDir, adminUser, {})
    const latestEntries = await readZipEntries(latestPack.buffer)
    const latestManifest = latestEntries
      .find((e) => e.name === 'README-水印与清单.txt')!
      .data.toString('utf8')
    expect(latestManifest).toContain('NEW-002')
    expect(latestManifest).not.toContain('OLD-001')

    const oldOnlyPack = await packCertsZip(db, dataDir, adminUser, {
      companyCertIds: [oldCert.id],
    })
    expect(oldOnlyPack.fileCount).toBe(0)
    const oldOnlyManifest = (await readZipEntries(oldOnlyPack.buffer))
      .find((e) => e.name === 'README-水印与清单.txt')!
      .data.toString('utf8')
    expect(oldOnlyManifest).not.toContain('OLD-001')

    const histPack = await packCertsZip(db, dataDir, adminUser, {
      companyCertIds: [oldCert.id, newCert.id],
      includeHistorical: true,
    })
    const histManifest = (await readZipEntries(histPack.buffer))
      .find((e) => e.name === 'README-水印与清单.txt')!
      .data.toString('utf8')
    expect(histManifest).toContain('OLD-001')
    expect(histManifest).toContain('NEW-002')

    const space = db.prepare(`SELECT id FROM mount_spaces WHERE code = 'manual_public'`).get() as {
      id: number
    }
    db.prepare(`UPDATE mount_spaces SET host_mount_path = ? WHERE id = ?`).run(nasDir, space.id)
    const png = Buffer.alloc(32)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(32, 16)
    png.writeUInt32BE(48, 20)
    mkdirSync(nasDir, { recursive: true })
    writeFileSync(join(nasDir, 'scan.png'), png)
    const pngCert = createCompanyCert(
      db,
      {
        cert_name: '营业执照',
        cert_no: 'BL-001',
        expire_date: '2030-01-01',
        source_ref: `nas:${space.id}:scan.png`,
      },
      'admin',
    )
    const watermarkText = '仅限XX项目投标使用'
    const packed = await packCertsZip(db, dataDir, adminUser, {
      companyCertIds: [pngCert.id],
      watermarkText,
    })
    const entries = await readZipEntries(packed.buffer)
    const svgEntry = entries.find(
      (e) => e.name.startsWith('已盖章水印/') && e.name.endsWith('.svg'),
    )
    expect(svgEntry).toBeTruthy()
    const svgText = svgEntry!.data.toString('utf8')
    expect(svgText).toContain(watermarkText)
    expect(svgText).toContain('data:image/png;base64,')
    expect(svgText).toContain('rotate(-28)')
    expect(svgText).toContain('<image')
  })
})
