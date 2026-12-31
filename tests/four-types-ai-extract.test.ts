import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { extractLedgerFromText } from '../src/ai/ingest.js'
import {
  aiLedgerDirOf,
  exportAiLedgerWorkbooks,
  isAiAutoCommitEnabled,
} from '../src/ledger/ai-ledger-export.js'
import { openDatabase } from '../src/ledger/db.js'
import { confirmDraft, undoConfirm } from '../src/ledger/drafts.js'
import { upsertEntityProfile } from '../src/ledger/entity-classifier.js'

const dirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tv-four-types-'))
  dirs.push(d)
  return d
}

function removeDirFiles(dir: string): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    try {
      unlinkSync(full)
    } catch {
      try {
        removeDirFiles(full)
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
  while (dirs.length) {
    removeDirFiles(dirs.pop()!)
  }
})

function mockLlm(payload: Record<string, any>) {
  return {
    chat: async () => JSON.stringify(payload),
  } as any
}

describe('4 类业务单据 AI 提取 -> pending_drafts -> confirmDraft -> 正式表', () => {
  it('默认关闭自动直写时先入草稿箱，确认后写入 4 张正式表并保留来源与自动归属', async () => {
    const dataDir = makeTmp()
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    try {
      expect(isAiAutoCommitEnabled(db)).toBe(false)
      // 预置本公司关系档案，验证 company_cert 确认入库时自动识别 entity_relation
      upsertEntityProfile(
        db,
        { entity_name: '华建工程设计有限公司', relation: 'self', source: 'manual' },
        'admin',
      )

      // 1) bank_flow
      const rBank = await extractLedgerFromText(
        db,
        {
          text: '2026-12-01 基本户支出 12800 元 给中科测绘，流水号 BF-20261201-01',
          source_origin: 'nas_auto',
          source_ref: 'nas:1:财务/银行回单.pdf',
          created_by: 'admin',
          dataDir,
        },
        {
          llm: mockLlm({
            record_type: 'bank_flow',
            summary: '基本户支出 12800 元',
            confidence: 0.94,
            fields: {
              tx_no: 'BF-20261201-01',
              account_name: '招行基本户',
              direction: '支出',
              amount: 12800,
              counterparty_name: '中科测绘有限公司',
              tx_date: '2026-12-01',
              summary: '测绘协作款',
            },
          }),
          dataDir,
        },
      )
      expect(rBank.skipped).toBe(false)
      expect(rBank.record_type).toBe('bank_flow')
      expect(rBank.draft?.fields.direction).toBe('out')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM bank_transactions`).get() as any).c).toBe(0)
      const cBank = confirmDraft(db, Number(rBank.draft.id), { username: 'admin' })
      expect(cBank.record_type).toBe('bank_flow')
      const bankRow = db
        .prepare(`SELECT * FROM bank_transactions WHERE id = ?`)
        .get(cBank.record_id) as any
      expect(bankRow.direction).toBe('out')
      expect(bankRow.amount).toBe(12800)
      expect(bankRow.tx_no).toBe('BF-20261201-01')
      expect(bankRow.note).toContain('nas:1:财务/银行回单.pdf')

      // 重复 tx_no 再次确认应拦截，避免假成功
      const rBankDup = await extractLedgerFromText(
        db,
        {
          text: '重复流水 BF-20261201-01',
          source_origin: 'chat',
          created_by: 'admin',
          dataDir,
        },
        {
          llm: mockLlm({
            record_type: 'bank_flow',
            summary: '重复流水',
            confidence: 0.9,
            fields: {
              tx_no: 'BF-20261201-01',
              direction: 'out',
              amount: 12800,
              tx_date: '2026-12-01',
            },
          }),
          dataDir,
        },
      )
      expect(() => confirmDraft(db, Number(rBankDup.draft.id), { username: 'admin' })).toThrow(
        /已存在|重复/,
      )

      // 2) branch_fee
      const rFee = await extractLedgerFromText(
        db,
        {
          text: '杭州分公司 2026Q4 应收管理费 50000 元，已收 20000 元',
          source_origin: 'nas_auto',
          source_ref: 'nas:1:财务/杭州分公司管理费.xlsx',
          created_by: 'admin',
          dataDir,
        },
        {
          llm: mockLlm({
            record_type: 'branch_fee',
            summary: '杭州分公司 2026Q4 管理费',
            confidence: 0.92,
            fields: {
              branch_name: '杭州分公司',
              period_label: '2026Q4',
              receivable_amount: 50000,
              received_amount: 20000,
              due_date: '2026-12-31',
            },
          }),
          dataDir,
        },
      )
      expect(rFee.skipped).toBe(false)
      expect(rFee.record_type).toBe('branch_fee')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM branch_management_fees`).get() as any).c).toBe(0)
      const cFee = confirmDraft(db, Number(rFee.draft.id), { username: 'admin' })
      const feeRow = db
        .prepare(`SELECT * FROM branch_management_fees WHERE id = ?`)
        .get(cFee.record_id) as any
      expect(feeRow.branch_name).toBe('杭州分公司')
      expect(feeRow.status).toBe('partial')
      expect(feeRow.note).toContain('nas:1:财务/杭州分公司管理费.xlsx')

      // 3) registered_staff
      const rStaff = await extractLedgerFromText(
        db,
        {
          text: '注册人员 张三 一级注册建筑师 证号 AR-2026-009 身份证 330106199001011234',
          source_origin: 'nas_auto',
          source_ref: 'nas:2:资质/注册人员_张三.pdf',
          created_by: 'admin',
          dataDir,
        },
        {
          llm: mockLlm({
            record_type: 'registered_staff',
            summary: '注册人员 张三（一级注册建筑师）',
            confidence: 0.95,
            fields: {
              person_name: '张三',
              id_card: '330106199001011234',
              specialty: '一级注册建筑师',
              cert_no: 'AR-2026-009',
              reg_unit: '华建工程设计有限公司',
              contract_end: '2027-06-30',
            },
          }),
          dataDir,
        },
      )
      expect(rStaff.skipped).toBe(false)
      expect(rStaff.record_type).toBe('registered_staff')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM registered_staff`).get() as any).c).toBe(0)
      const cStaff = confirmDraft(db, Number(rStaff.draft.id), { username: 'admin' })
      const staffRow = db
        .prepare(`SELECT * FROM registered_staff WHERE id = ?`)
        .get(cStaff.record_id) as any
      expect(staffRow.person_name).toBe('张三')
      expect(staffRow.id_card_masked).toContain('1234')
      expect(staffRow.id_card_masked).not.toContain('19900101')
      expect(staffRow.note).toContain('nas:2:资质/注册人员_张三.pdf')

      // 4) company_cert
      const rCert = await extractLedgerFromText(
        db,
        {
          text: '华建工程设计有限公司 建筑行业甲级资质 编号 A133009999 有效期至 2028-12-31',
          source_origin: 'nas_auto',
          source_ref: 'nas:2:证照/建筑甲级资质.pdf',
          created_by: 'admin',
          dataDir,
        },
        {
          llm: mockLlm({
            record_type: 'company_cert',
            summary: '建筑行业甲级资质证书',
            confidence: 0.97,
            fields: {
              cert_name: '建筑行业甲级资质',
              cert_category: '资质证书',
              cert_no: 'A133009999',
              holder_entity: '华建工程设计有限公司',
              expire_date: '2028-12-31',
            },
          }),
          dataDir,
        },
      )
      expect(rCert.skipped).toBe(false)
      expect(rCert.record_type).toBe('company_cert')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM company_certs`).get() as any).c).toBe(0)
      const cCert = confirmDraft(db, Number(rCert.draft.id), { username: 'admin' })
      const certRow = db
        .prepare(`SELECT * FROM company_certs WHERE id = ?`)
        .get(cCert.record_id) as any
      expect(certRow.cert_name).toBe('建筑行业甲级资质')
      expect(certRow.source_ref).toBe('nas:2:证照/建筑甲级资质.pdf')
      expect(certRow.entity_relation).toBe('self')
      expect(certRow.needs_review).toBe(0)

      // 导出 Excel 包含 4 个新表
      const exported = exportAiLedgerWorkbooks(db, dataDir)
      const ledgerDir = aiLedgerDirOf(dataDir)
      expect(existsSync(join(ledgerDir, '银行流水.xlsx'))).toBe(true)
      expect(existsSync(join(ledgerDir, '分公司管理费.xlsx'))).toBe(true)
      expect(existsSync(join(ledgerDir, '注册人员.xlsx'))).toBe(true)
      expect(existsSync(join(ledgerDir, '企业证照.xlsx'))).toBe(true)
      expect(exported.files.length).toBe(12)

      // 10 秒内撤销确认能回滚正式表
      undoConfirm(db, Number(rCert.draft.id), 'admin')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM company_certs`).get() as any).c).toBe(0)
    } finally {
      db.close()
    }
  })

  it('旧库 pending_drafts CHECK 约束会自动迁移升级支持 4 种新类型', () => {
    const dataDir = makeTmp()
    const dbPath = join(dataDir, 'legacy.sqlite')
    const raw = new Database(dbPath)
    raw.exec(`
      CREATE TABLE pending_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_origin TEXT NOT NULL CHECK(source_origin IN ('chat','upload','nas_auto')),
        space_id INTEGER,
        source_ref TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        business_fp TEXT NOT NULL DEFAULT '',
        duplicate_warning TEXT NOT NULL DEFAULT '',
        record_type TEXT NOT NULL CHECK(record_type IN ('contract','invoice','payment','quote','expiration','kb_doc','custom','deposit','subcontract','project_track','project_change')),
        summary TEXT NOT NULL,
        fields_json TEXT NOT NULL,
        candidates_json TEXT NOT NULL DEFAULT '[]',
        suggested_contract_id INTEGER,
        confidence REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','discarded')),
        confirmed_record_id INTEGER,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
    `)
    raw.close()

    const db = openDatabase(dbPath)
    try {
      const ins = db.prepare(
        `INSERT INTO pending_drafts (source_origin, record_type, summary, fields_json, created_by, created_at)
         VALUES ('nas_auto', ?, 'test', '{}', 'admin', ?)`,
      )
      for (const rt of ['bank_flow', 'branch_fee', 'registered_staff', 'company_cert']) {
        ins.run(rt, Date.now())
      }
      expect((db.prepare(`SELECT COUNT(*) AS c FROM pending_drafts`).get() as any).c).toBe(4)
    } finally {
      db.close()
    }
  })
})
