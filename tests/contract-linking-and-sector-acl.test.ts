import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractLedgerFromText } from '../src/ai/ingest.js'
import { openDatabase } from '../src/ledger/db.js'
import { confirmDraft, createDraft } from '../src/ledger/drafts.js'
import { getSectorReportsHub, syncReportsFromMountedKb } from '../src/ledger/sector-reports.js'

const dirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tv-link-acl-'))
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
  while (dirs.length) removeDirFiles(dirs.pop()!)
})

const ADMIN_USER = {
  id: 1,
  username: 'admin',
  is_admin: 1,
  can_view_finance: 1,
  can_view_all_quotes: 1,
  can_edit_ledger: 1,
  can_manage_kb: 1,
  active: 1,
}

describe('合同自动关联、保证金退回识别与 staffing 跨部门权限隔离', () => {
  it('syncReportsFromMountedKb 自动关联保证金/分包合同并识别退回状态与金额', async () => {
    const dataDir = makeTmp()
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    try {
      const now = Date.now()
      const spaceId = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, ingest_mode, index_mode, enabled, created_at)
             VALUES ('fin_test', '财务资料', '/nas/fin', 'both', 'full_rag', 1, ?)`,
          )
          .run(now).lastInsertRowid,
      )
      const cid = Number(
        db
          .prepare(
            `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
             VALUES ('HT-2026-01', '杭州城投', '滨江学校改造工程', '华建设计', 1000000, '2026-01-10', 'active', '', '', '', 'admin', ?)`,
          )
          .run(now).lastInsertRowid,
      )

      // 1) 保证金文档：包含部分退回金额与日期，无显式 contract_id
      db.prepare(
        `INSERT INTO kb_documents (space_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
         VALUES (?, '滨江学校改造工程-履约保证金.pdf', 'finance', 'nas:${spaceId}:滨江学校改造工程/履约保证金.pdf', '2026-06-01', ?, 'hash_dep_1', 1, 1, 'admin', ?)`,
      ).run(
        spaceId,
        '项目名称：滨江学校改造工程\n收款单位：杭州城投\n保证金金额：100000元\n缴纳日期：2026-01-20\n已退回金额：40000元\n实际退回日期：2026-05-15',
        now,
      )

      // 2) 委外分包文档：项目名带括号/空格差异，测试归一化匹配
      db.prepare(
        `INSERT INTO kb_documents (space_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
         VALUES (?, '滨江学校改造工程（分包合同）.pdf', 'finance', 'nas:${spaceId}:滨江学校改造工程/分包合同.pdf', '2026-06-02', ?, 'hash_sub_1', 1, 1, 'admin', ?)`,
      ).run(
        spaceId,
        '项目名称：滨江学校改造工程\n分包单位：浙建结构顾问\n分包金额：150000元\n已收发票：50000元',
        now,
      )

      // 3) 保证金文档：明确未退回（不应误判为已退回）
      db.prepare(
        `INSERT INTO kb_documents (space_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
         VALUES (?, '滨江学校改造工程-质保金.pdf', 'finance', 'nas:${spaceId}:滨江学校改造工程/质保金.pdf', '2026-06-03', ?, 'hash_dep_2', 1, 1, 'admin', ?)`,
      ).run(
        spaceId,
        '项目名称：滨江学校改造工程\n收款单位：杭州城投\n质保金金额：30000元\n缴纳日期：2026-02-01\n当前尚未退还，待质保期满后退回。',
        now,
      )

      const res = await syncReportsFromMountedKb(db, ADMIN_USER, {
        spaceId,
        allowFinancialDrafts: true,
        useLlm: false,
      })
      expect(res.createdDrafts).toBe(3)

      const drafts = db
        .prepare(`SELECT record_type, source_ref, fields_json FROM pending_drafts ORDER BY id ASC`)
        .all() as Array<{ record_type: string; source_ref: string; fields_json: string }>

      const dep1 = JSON.parse(drafts.find((d) => d.source_ref.includes('履约保证金'))!.fields_json)
      expect(dep1.contract_id).toBe(cid)
      expect(dep1.returned_amount).toBe(40000)
      expect(dep1.returned_date).toBe('2026-05-15')
      expect(dep1.status).toBe('partial')

      const sub1 = JSON.parse(drafts.find((d) => d.source_ref.includes('分包合同'))!.fields_json)
      expect(sub1.contract_id).toBe(cid)
      expect(sub1.subcontract_amount).toBe(150000)
      expect(sub1.invoiced_amount).toBe(50000)

      const dep2 = JSON.parse(drafts.find((d) => d.source_ref.includes('质保金'))!.fields_json)
      expect(dep2.contract_id).toBe(cid)
      expect(dep2.returned_amount).toBe(0)
      expect(dep2.status).toBe('unreturned')
    } finally {
      db.close()
    }
  })

  it('extractLedgerFromText 与 confirmDraft 支持分包和保证金按 scoreContractsForRecord 高置信度自动关联合同', async () => {
    const dataDir = makeTmp()
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    try {
      const now = Date.now()
      const cid = Number(
        db
          .prepare(
            `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
             VALUES ('HT-2026-88', '上海浦东集团', '张江展厅设计项目', '华建设计', 800000, '2026-03-01', 'active', '', '', '', 'admin', ?)`,
          )
          .run(now).lastInsertRowid,
      )

      // LLM 提取 deposit 时仅给合同号与收款单位，应高置信度自动匹配 contract_id
      const rDep = await extractLedgerFromText(
        db,
        { text: 'HT-2026-88 履约保证金 50000 元', source_origin: 'chat', created_by: 'admin', dataDir },
        {
          llm: {
            chat: async () =>
              JSON.stringify({
                record_type: 'deposit',
                summary: '张江展厅保证金',
                confidence: 0.9,
                fields: {
                  contract_no: 'HT-2026-88',
                  project_name: '展厅设计',
                  payee_name: '上海浦东集团',
                  paid_amount: 50000,
                },
              }),
          } as any,
          dataDir,
        },
      )
      expect(rDep.draft?.fields.contract_id).toBe(cid)

      // confirmDraft 兜底：草稿无 contract_id 且 project_name 非精确一致，但有合同号 -> 自动关联合同
      const drSub = createDraft(db, {
        source_origin: 'chat',
        record_type: 'subcontract',
        summary: '分包灯光设计',
        fields: {
          contract_no: 'HT-2026-88',
          project_name: '展厅项目（简称）',
          vendor_name: '浦东灯光工作室',
          subcontract_amount: 60000,
        },
        created_by: 'admin',
      })
      const confirmed = confirmDraft(db, Number(drSub.draft!.id), { username: 'admin' })
      const subRow = db
        .prepare(`SELECT contract_id, vendor_name FROM contract_subcontracts WHERE id = ?`)
        .get(confirmed.record_id) as { contract_id: number; vendor_name: string }
      expect(subRow.contract_id).toBe(cid)
      expect(subRow.vendor_name).toBe('浦东灯光工作室')
    } finally {
      db.close()
    }
  })

  it('getSectorReportsHub.staffing 对委外分包执行部门隔离，防止跨部门泄露', () => {
    const dataDir = makeTmp()
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    try {
      const now = Date.now()
      const designDept = db.prepare(`SELECT id FROM departments WHERE code = 'design'`).get() as { id: number }
      const financeDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }

      const uid = Number(
        db
          .prepare(
            `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
             VALUES ('des_only', '设计普通成员', 'hash', 0, 0, 0, 0, 0, 1, 0, ?)`,
          )
          .run(now).lastInsertRowid,
      )
      db.prepare(`INSERT INTO user_departments (user_id, department_id, role) VALUES (?, ?, 'read')`).run(
        uid,
        designDept.id,
      )

      const cDesign = Number(
        db
          .prepare(
            `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
             VALUES ('HT-D1', '设计客户', '设计部公开项目', '总部', 500000, '2026-01-01', 'active', '', '', '', 'admin', ?)`,
          )
          .run(now).lastInsertRowid,
      )
      const cFinance = Number(
        db
          .prepare(
            `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
             VALUES ('HT-F1', '机密客户', '财务部机密项目', '总部', 900000, '2026-01-01', 'active', '', '', '', 'admin', ?)`,
          )
          .run(now).lastInsertRowid,
      )
      db.prepare(
        `INSERT INTO project_tracks (department_id, contract_id, project_name, stage, progress_pct, status, created_by, created_at, updated_at)
         VALUES (?, ?, '设计部公开项目', '施工图', 50, 'active', 'admin', ?, ?),
                (?, ?, '财务部机密项目', '审计', 80, 'active', 'admin', ?, ?)`,
      ).run(designDept.id, cDesign, now, now, financeDept.id, cFinance, now, now)

      db.prepare(
        `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, contract_source_ref, invoice_source_ref, note, created_by, created_at, updated_at)
         VALUES (?, '设计外协单位', '结构', 50000, 0, 0, 'active', '', '', '', 'admin', ?, ?),
                (?, '财务机密顾问', '税务', 80000, 0, 0, 'active', '', '', '', 'admin', ?, ?)`,
      ).run(cDesign, now, now, cFinance, now, now)

      const desUser = {
        id: uid,
        username: 'des_only',
        is_admin: 0,
        can_view_finance: 0,
        can_view_all_quotes: 0,
        can_edit_ledger: 0,
        can_manage_kb: 0,
        active: 1,
      }
      const hub = getSectorReportsHub(db, desUser)
      const vendors = (hub.projects?.staffing ?? []).map((s: any) => s.person_or_vendor)
      expect(vendors).toContain('设计外协单位')
      expect(vendors).not.toContain('财务机密顾问')
      const desRow = (hub.projects?.staffing ?? []).find(
        (s: any) => s.person_or_vendor === '设计外协单位',
      )
      expect(desRow.subcontract_amount).toBeUndefined()
      expect(desRow.invoiced_amount).toBeUndefined()
    } finally {
      db.close()
    }
  })
})
