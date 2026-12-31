import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLUGIN_CATALOG } from '../src/departments/service.js'
import { LEDGER_WHITELIST_TAGS, resolveIndexPolicy } from '../src/ingest-fs/index-policy.js'
import { openDatabase } from '../src/ledger/db.js'
import {
  autoTagFiles,
  BUILTIN_FILE_TAGS,
  getFileTagsMap,
  setFileTags,
} from '../src/ledger/file-tagger.js'

describe('Track B: autoTagFiles, whitelist & unified labels', () => {
  it('LEDGER_WHITELIST_TAGS includes all 5 business types including branch_fees & registered_staff', () => {
    for (const code of ['invoices', 'bank_flows', 'branch_fees', 'company_certs', 'registered_staff']) {
      expect(LEDGER_WHITELIST_TAGS.has(code)).toBe(true)
    }
    const pBranch = resolveIndexPolicy(
      { relPath: '财务/2026分公司管理费结算表.xlsx', fileExt: 'xlsx' },
      { ingestMode: 'kb_only', indexMode: 'full_rag', allowCloudOcr: false },
      [],
    )
    expect(pBranch.level).toBe('full_rag')
    expect(pBranch.allowLedgerExtract).toBe(true)

    const pStaff = resolveIndexPolicy(
      { relPath: '综合/一级建造师注册人员清单.xlsx', fileExt: 'xlsx' },
      { ingestMode: 'kb_only', indexMode: 'full_rag', allowCloudOcr: false },
      [],
    )
    expect(pStaff.level).toBe('full_rag')
    expect(pStaff.allowLedgerExtract).toBe(true)

    const pIncomeExp = resolveIndexPolicy(
      { relPath: '中衡设计收支-2020(财务资料).xlsx', fileExt: 'xlsx' },
      { ingestMode: 'both', indexMode: 'full_rag', allowCloudOcr: true },
      [],
    )
    expect(pIncomeExp.matchedTagCodes).toContain('bank_flows')
    expect(pIncomeExp.allowLedgerExtract).toBe(true)

    const pSubDetail = resolveIndexPolicy(
      { relPath: '各工作室分包明细.xlsx', fileExt: 'xlsx' },
      { ingestMode: 'both', indexMode: 'full_rag', allowCloudOcr: true },
      [],
    )
    expect(pSubDetail.matchedTagCodes).toContain('contracts')
    expect(pSubDetail.allowLedgerExtract).toBe(true)

    const pVendorOnly = resolveIndexPolicy(
      { relPath: '设计部/委外名录.xlsx', fileExt: 'xlsx' },
      { ingestMode: 'both', indexMode: 'full_rag', allowCloudOcr: true },
      [],
    )
    expect(pVendorOnly.matchedTagCodes).toContain('design_vendors')
    expect(pVendorOnly.matchedTagCodes).not.toContain('contracts')
    expect(pVendorOnly.allowLedgerExtract).toBe(true)
  })

  it('autoTagFiles uses document snippet, is idempotent, and preserves manual/user_confirmed tags', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-autotag-'))
    const db = openDatabase(join(dir, 'test.sqlite'))
    try {
      const now = Date.now()
      const spaceId = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('t_fin', '测试财务', '/tmp/t_fin', '', 'both', '', 0, 1, 0, ?)`,
          )
          .run(now).lastInsertRowid,
      )
      const f1 = Number(
        db
          .prepare(
            `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
             VALUES (?, 'scan_001.pdf', '', 'pdf', ?, 1234, 'h1', 0, 'indexed', '', ?)`,
          )
          .run(spaceId, now, now).lastInsertRowid,
      )
      db.prepare(
        `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date, content_md, content_hash, created_by, enabled, doc_source, updated_at)
         VALUES (?, ?, 'scan_001.pdf', '通用', 'scan_001.pdf', '2026-12-30', '增值税专用发票 数电票 开票金额 10000', 'h1', 'system', 1, 'nas', ?)`,
      ).run(spaceId, f1, now)

      const f2 = Number(
        db
          .prepare(
            `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
             VALUES (?, 'manual_doc.pdf', '', 'pdf', ?, 1234, 'h2', 0, 'indexed', '', ?)`,
          )
          .run(spaceId, now, now).lastInsertRowid,
      )
      expect(f2).toBeGreaterThan(0)
      setFileTags(db, {
        sourceRef: `nas:${spaceId}:manual_doc.pdf`,
        title: 'manual_doc.pdf',
        spaceId,
        tagCodes: ['company_certs'],
        username: 'tester',
        now,
      })

      const run1 = autoTagFiles(db, { spaceId, now })
      expect(run1.tagged).toBe(1)
      expect(run1.skippedManual).toBe(1)

      const map = getFileTagsMap(db, [`nas:${spaceId}:scan_001.pdf`, `nas:${spaceId}:manual_doc.pdf`])
      expect(map.get(`nas:${spaceId}:scan_001.pdf`)?.tags.map((t) => t.code)).toContain('invoices')
      expect(map.get(`nas:${spaceId}:manual_doc.pdf`)?.tags.map((t) => t.code)).toEqual(['company_certs'])

      // Idempotent second run
      const run2 = autoTagFiles(db, { spaceId, now: now + 1000 })
      expect(run2.tagged).toBe(1)
      expect(run2.skippedManual).toBe(1)
      const count = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM file_tags WHERE source_ref = ?`)
          .get(`nas:${spaceId}:scan_001.pdf`) as { c: number }
      ).c
      expect(count).toBe(1)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('unifies PLUGIN_CATALOG and BUILTIN_FILE_TAGS labels and hides legacy doc_templates', () => {
    const pluginMap = new Map(PLUGIN_CATALOG.map((p) => [p.code, p]))
    const tagMap = new Map(BUILTIN_FILE_TAGS.map((t) => [t.code, t.name]))

    expect(pluginMap.get('doc_templates')?.hidden).toBe(true)
    expect(pluginMap.get('contract_drafter')?.name).toBe('模板与合同起草')
    expect(pluginMap.get('doc_templates')?.name).toBe('模板与合同起草')
    expect(tagMap.get('contract_drafter')).toBe('模板与合同起草')
    expect(tagMap.get('doc_templates')).toBe('模板与合同起草')

    for (const [code, name] of [
      ['kb_docs', '通用知识库'],
      ['cert_packager', '投标证照打包'],
      ['outputs', '部门成品库'],
      ['design_standards', '设计规范库'],
      ['design_deliverables', '设计图纸成果'],
      ['design_vendors', '委外分包名录'],
      ['design_issues', '审图与技术问题'],
    ] as const) {
      expect(pluginMap.get(code)?.name).toBe(name)
      expect(tagMap.get(code)).toBe(name)
    }
  })
})
