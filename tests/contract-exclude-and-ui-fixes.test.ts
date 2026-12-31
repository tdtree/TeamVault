import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import Database from 'better-sqlite3'
import { initSchema, openDatabase, type Db } from '../src/ledger/db.js'
import { getContractWorkbook } from '../src/ledger/workbook.js'
import { listOverdueReceivables, summarizeFinance } from '../src/ledger/queries.js'
import { listAllExpirations } from '../src/ledger/certs-staff.js'
import { findReconcileCandidates, importBankFlows } from '../src/ledger/bank-flows.js'
import { createDeposit } from '../src/ledger/deposits.js'
import { exportAiLedgerWorkbooks } from '../src/ledger/ai-ledger-export.js'
import { readZipEntries } from '../src/perf/zip-util.js'
import { registerLedgerRoutes } from '../src/server/routes/ledger.js'
import { contractsViewJs } from '../src/ui/views/contracts.js'
import { reportsViewJs } from '../src/ui/views/reports.js'
import { reportsFinanceJs } from '../src/ui/views/reports-finance.js'
import { settingsViewJs } from '../src/ui/views/settings.js'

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
        try { unlinkSync(full) } catch { /* ignore */ }
      }
    }
    rmdirSync(dir)
  } catch { /* ignore */ }
}

afterAll(() => {
  for (const db of openDbs) {
    try { db.close() } catch { /* ignore */ }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

function makeDb(): Db {
  const db = openDatabase(':memory:')
  openDbs.push(db)
  return db
}

function makeContract(db: Db, opts: { no: string; customer: string; project: string; amount: number; exclude?: number }): number {
  const info = db
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, exclude_from_finance, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, '总公司', ?, '2026-01-01', 'active', ?, '', '', '', 'admin', ?)`,
    )
    .run(opts.no, opts.customer, opts.project, opts.amount, opts.exclude ?? 0, Date.now())
  return Number(info.lastInsertRowid)
}

describe('contract exclude_from_finance & Track 1 UI fixes', () => {
  it('idempotent migration adds exclude_from_finance, require_finance, and rebuilds v_contract_progress', () => {
    const raw = new Database(':memory:')
    openDbs.push(raw)
    raw.exec(`
      CREATE TABLE contracts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_no TEXT UNIQUE,
        customer_name TEXT NOT NULL,
        project_name TEXT NOT NULL,
        signing_entity TEXT NOT NULL DEFAULT '',
        total_amount REAL NOT NULL,
        sign_date TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        source_ref TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id INTEGER,
        invoice_no TEXT UNIQUE,
        issuer_entity TEXT NOT NULL DEFAULT '',
        buyer_name TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL,
        issue_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'valid',
        source_ref TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id INTEGER,
        receiver_entity TEXT NOT NULL DEFAULT '',
        payer_name TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL,
        pay_date TEXT NOT NULL,
        source_ref TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        business_fp TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE contract_milestones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id INTEGER NOT NULL,
        stage_name TEXT NOT NULL,
        planned_amount REAL NOT NULL,
        due_date TEXT NOT NULL DEFAULT '',
        trigger_condition TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        last_reminded_date TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE VIEW v_contract_progress AS SELECT id, contract_no, customer_name, project_name, total_amount FROM contracts;
      CREATE TABLE ai_report_boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        sector_group TEXT NOT NULL DEFAULT '综合业务',
        department_id INTEGER,
        description TEXT NOT NULL DEFAULT '',
        doc_hints TEXT NOT NULL DEFAULT '',
        columns_json TEXT NOT NULL DEFAULT '[]',
        entity_key_field TEXT NOT NULL DEFAULT 'title',
        extract_prompt TEXT NOT NULL DEFAULT '',
        mounted_skill_codes_json TEXT NOT NULL DEFAULT '[]',
        builtin_link TEXT NOT NULL DEFAULT '',
        schema_version INTEGER NOT NULL DEFAULT 1,
        schema_hash TEXT NOT NULL DEFAULT '',
        summary_json TEXT NOT NULL DEFAULT '{}',
        summary_input_hash TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 50,
        origin TEXT NOT NULL DEFAULT 'ai_auto',
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL DEFAULT 'system',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    initSchema(raw)
    initSchema(raw)

    const cCols = (raw.prepare(`PRAGMA table_info(contracts)`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(cCols).toContain('exclude_from_finance')
    const bCols = (raw.prepare(`PRAGMA table_info(ai_report_boards)`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(bCols).toContain('require_finance')
    const viewSql = (raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'v_contract_progress'`).get() as { sql: string }).sql
    expect(viewSql).toContain('exclude_from_finance')
  })

  it('PUT /api/contracts/:id persists exclude_from_finance and excludes contract from KPIs, aging, alerts, reconcile, and export', async () => {
    const db = makeDb()
    const dataDir = makeTempDir('tv-excl')
    const now = Date.now()
    const keepId = makeContract(db, { no: 'HT-KEEP', customer: '甲公司', project: '正式项目', amount: 100000 })
    const exclId = makeContract(db, { no: 'HT-EXCL', customer: '甲公司', project: '展示项目', amount: 500000 })

    // Invoices, milestones, subcontracts, deposits on both contracts
    db.prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, created_by, created_at)
       VALUES (?, 'INV-K', '总公司', '甲公司', 60000, '2025-01-01', 'valid', 'admin', ?),
              (?, 'INV-E', '总公司', '甲公司', 300000, '2025-01-01', 'valid', 'admin', ?)`,
    ).run(keepId, now, exclId, now)
    db.prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, status, created_at)
       VALUES (?, '尾款', 40000, '2025-06-01', 'pending', ?),
              (?, '尾款', 200000, '2025-06-01', 'pending', ?)`,
    ).run(keepId, now, exclId, now)
    db.prepare(
      `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, created_by, created_at, updated_at)
       VALUES (?, '分包A', '结构', 20000, 0, 5000, 'active', 'admin', ?, ?),
              (?, '分包B', '幕墙', 80000, 0, 0, 'active', 'admin', ?, ?)`,
    ).run(keepId, now, now, exclId, now, now)
    createDeposit(db, { contract_id: keepId, project_name: '正式项目', payee_name: '甲公司', paid_amount: 10000, expected_return_date: '2025-05-01', status: 'unreturned' }, 'admin', now)
    createDeposit(db, { contract_id: exclId, project_name: '展示项目', payee_name: '甲公司', paid_amount: 90000, expected_return_date: '2025-05-01', status: 'unreturned' }, 'admin', now)

    // Toggle exclId via PUT /api/contracts/:id route handler
    const handlers = new Map<string, (ctx: any) => any>()
    registerLedgerRoutes(
      { add: (method: string, path: string, handler: any) => handlers.set(`${method} ${path}`, handler) } as any,
      {} as any,
    )
    const putHandler = handlers.get('PUT /api/contracts/:id')!
    let responseData: any = null
    await putHandler({
      db,
      dataDir,
      params: { id: String(exclId) },
      query: new URLSearchParams(),
      nowMs: () => now,
      requireUser: () => ({ id: 1, username: 'admin', is_admin: 1, can_view_finance: 1, can_edit_ledger: 1 }),
      readJson: async () => ({ exclude_from_finance: true }),
      ok: (d: any) => { responseData = d },
      fail: (s: number, m: string) => { const e = new Error(m) as any; e.status = s; throw e },
    })
    expect(Number(responseData.exclude_from_finance)).toBe(1)

    // Workbook keeps BOTH rows visible, but KPIs exclude exclId
    const wb = getContractWorkbook(db)
    expect(wb.summary).toHaveLength(2)
    expect(wb.kpis.contract_amount).toBe(100000)
    expect(wb.kpis.invoiced_amount).toBe(60000)
    expect(wb.kpis.subcontract_amount).toBe(20000)
    expect(wb.kpis.missing_input_invoice).toBe(15000)
    expect(wb.kpis.deposit_paid).toBe(10000)
    expect(wb.kpis.deposit_unreturned).toBe(10000)
    expect(wb.kpis.deposit_overdue_count).toBe(1)
    expect((wb.summary.find((r) => r.id === keepId) as any).deposit_count).toBe(1)

    // Finance summary excludes exclId
    const sum = summarizeFinance(db, { groupBy: 'none' })
    expect(sum.rows[0].contract_amount).toBe(100000)
    expect(sum.rows[0].invoiced_amount).toBe(60000)

    // Overdue receivables & 5-category alerts exclude exclId
    const overdue = listOverdueReceivables(db, { today: '2026-12-31' })
    expect(overdue.milestones.map((m) => m.contract_id)).toEqual([keepId])
    expect(overdue.contracts.map((c) => c.id)).toEqual([keepId])
    const alerts = listAllExpirations(db, '2026-12-31')
    expect(alerts.categories.overdueMilestones.map((m) => m.contract_id)).toEqual([keepId])
    expect(alerts.categories.overdueInvoices.map((c) => c.id)).toEqual([keepId])
    expect(alerts.categories.overdueDeposits.map((d) => d.contract_id)).toEqual([keepId])

    // Bank reconcile excludes exclId
    const imp = importBankFlows(db, [{ tx_no: 'TX-EX-1', direction: 'in', amount: 500000, counterparty_name: '甲公司', tx_date: '2026-12-01' }], { createdBy: 'admin' })
    const cands = findReconcileCandidates(db, imp.rows[0].id)
    expect(cands.some((c) => c.type === 'contract_payment' && c.recordId === exclId)).toBe(false)
    expect(cands.some((c) => c.type === 'contract_payment' && c.recordId === keepId)).toBe(true)

    // Export includes 是否纳入核算 column
    const exp = exportAiLedgerWorkbooks(db, dataDir)
    const entries = await readZipEntries(await (await import('node:fs/promises')).readFile(join(exp.dir, '合同台账.xlsx')))
    const xml = entries.map((e) => e.data.toString('utf8')).join('\n')
    expect(xml).toContain('是否纳入核算')
    expect(xml).toContain('仅展示(不计入)')
  })

  it('UI views include exclude toggle, drawer payments rendering, deposit status badges, and backfill button', () => {
    expect(() => new vm.Script(contractsViewJs)).not.toThrow()
    expect(() => new vm.Script(reportsViewJs)).not.toThrow()
    expect(() => new vm.Script(settingsViewJs)).not.toThrow()

    expect(contractsViewJs).toContain('data-ce="exclude_from_finance"')
    expect(contractsViewJs).toContain('仅展示，不纳入财务核算')
    expect(contractsViewJs).toContain('id="ctHideExcl"')
    expect(contractsViewJs).toContain('data-wb-cexcl=')

    expect(reportsViewJs).toContain('rpDrToggleExcl')
    expect(reportsViewJs).toContain('收款回单')
    expect(reportsViewJs).toContain('暂无实收款')

    expect(settingsViewJs).toContain('补提存量挂载文件')
    expect(settingsViewJs).toContain('/api/spaces/backfill-ledger')

    // Execute reportsFinanceJs helpers directly for deposit status badges & KPI fallback exclusion
    const sandbox: any = {
      TV: { esc: (s: any) => String(s ?? ''), fitTextHtml: (s: any) => String(s ?? '') },
      esc: (s: any) => String(s ?? ''),
      KEY_INV_UNPAID: 'invoiced_unpaid',
      rpToday: () => '2026-12-31',
      rpMoney: (v: any) => `¥${Number(v || 0).toFixed(2)}`,
      rpCompactMoney: (v: any) => String(v || 0),
    }
    vm.createContext(sandbox)
    const mod = vm.runInContext(
      `${reportsFinanceJs}\n;({ rpFinKpisHtml, rpFinContractsHtml })`,
      sandbox,
    )
    const kpiHtml = mod.rpFinKpisHtml(
      {
        finance: {
          contracts: [
            { id: 1, total_amount: 100, invoiced_amount: 50, paid_amount: 20, exclude_from_finance: 0 },
            { id: 2, total_amount: 999, invoiced_amount: 999, paid_amount: 999, exclude_from_finance: 1 },
          ],
          deposits: [],
        },
      },
      '',
      'fin_contracts',
    )
    expect(kpiHtml).toContain('¥100.00')
    expect(kpiHtml).not.toContain('¥1099.00')

    const tableHtml = mod.rpFinContractsHtml(
      [
        { id: 1, project_name: 'A', total_amount: 100, exclude_from_finance: 1 },
        { id: 2, project_name: 'B', total_amount: 200 },
        { id: 3, project_name: 'C', total_amount: 300 },
        { id: 4, project_name: 'D', total_amount: 400 },
      ],
      '',
      0,
      [
        { contract_id: 2, paid_amount: 50, returned_amount: 50, status: 'returned' },
        { contract_id: 3, paid_amount: 30, returned_amount: 0, status: 'forfeited' },
        { contract_id: 4, paid_amount: 40, returned_amount: 0, status: 'unreturned', expected_return_date: '2025-01-01' },
      ],
    )
    expect(tableHtml).toContain('仅展示')
    expect(tableHtml).toContain('已退清')
    expect(tableHtml).toContain('已扣除')
    expect(tableHtml).toContain('超期未退')
    expect(tableHtml).toContain('>无<')
  })
})
