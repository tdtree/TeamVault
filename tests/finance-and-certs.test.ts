import { afterAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type Db } from '../src/ledger/db.js'
import {
  findReconcileCandidates,
  ignoreBankFlow,
  importBankFlows,
  listBankFlows,
  parseBankFlowFile,
  reconcileBankFlow,
} from '../src/ledger/bank-flows.js'
import {
  createBranchFee,
  deleteBranchFee,
  getBranchFee,
  listBranchFees,
  summarizeBranchFees,
  updateBranchFee,
} from '../src/ledger/branch-fees.js'
import {
  createCompanyCert,
  createEmployee,
  createRegisteredStaff,
  deleteCompanyCert,
  deleteEmployee,
  deleteRegisteredStaff,
  getCompanyCert,
  getEmployee,
  getRegisteredStaff,
  listAllExpirations,
  listCompanyCerts,
  listEmployees,
  listRegisteredStaff,
  maskIdCard,
  updateCompanyCert,
  updateEmployee,
  updateRegisteredStaff,
} from '../src/ledger/certs-staff.js'
import { packCertsZip } from '../src/ops/cert-packager.js'
import { readZipEntries } from '../src/perf/zip-util.js'
import { registerCertsRoutes } from '../src/server/routes/certs.js'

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

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function addDaysStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

function insertContract(
  db: Db,
  row: {
    contract_no?: string | null
    customer_name?: string
    project_name?: string
    total_amount?: number
  } = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
         sign_date, status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, '', ?, '2026-01-01', 'active', '', '', '', 'tester', ?)`,
    )
    .run(
      row.contract_no ?? null,
      row.customer_name ?? '测试客户',
      row.project_name ?? '测试项目',
      row.total_amount ?? 100000,
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertMilestone(
  db: Db,
  row: { contract_id: number; stage_name: string; planned_amount: number; due_date: string; status?: string },
): number {
  const info = db
    .prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date,
         trigger_condition, status, last_reminded_date, note, created_at)
       VALUES (?, ?, ?, ?, '', ?, '', '', ?)`,
    )
    .run(
      row.contract_id,
      row.stage_name,
      row.planned_amount,
      row.due_date,
      row.status ?? 'pending',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertInvoice(
  db: Db,
  row: { contract_id: number; invoice_no: string; amount: number; issue_date: string; status?: string },
): number {
  const info = db
    .prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date,
         status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, '', '测试客户', ?, ?, ?, '', '', '', 'tester', ?)`,
    )
    .run(
      row.contract_id,
      row.invoice_no,
      row.amount,
      row.issue_date,
      row.status ?? 'valid',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertExpiration(db: Db, row: { target_name: string; expire_date: string; status?: string }): number {
  const info = db
    .prepare(
      `INSERT INTO expirations (target_name, category, expire_date, remind_days, owner_name, status,
         last_reminded_date, source_ref, note, created_by, created_at)
       VALUES (?, '人员证书', ?, 30, '', ?, '', '', '', 'tester', ?)`,
    )
    .run(row.target_name, row.expire_date, row.status ?? 'active', Date.now())
  return Number(info.lastInsertRowid)
}

function storeBlob(dataDir: string, data: Buffer): string {
  const hash = createHash('sha256').update(data).digest('hex')
  const dir = join(dataDir, 'blobs', hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, hash), data)
  return hash
}

describe('finance: 银行流水导入与核销', () => {
  it('CSV 导入解析中文表头与引号字段，重复 tx_no 被跳过', async () => {
    const db = makeDb()
    const csv = [
      '\uFEFF交易流水号,本方账户,收支,金额,对方户名,交易日期,摘要',
      'TX-001,基本户,收入,"50,000.00",甲公司,2026-03-01,"合同款,第一期"',
      'TX-002,基本户,支出,1200.50,物业公司,2026/3/2,物业费',
      'TX-001,基本户,收入,50000.00,甲公司,2026-03-01,重复流水',
    ].join('\r\n')
    const parsed = await parseBankFlowFile(Buffer.from(csv, 'utf8'), 'flows.csv')
    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toMatchObject({
      tx_no: 'TX-001',
      account_name: '基本户',
      direction: 'in',
      amount: 50000,
      counterparty_name: '甲公司',
      tx_date: '2026-03-01',
      summary: '合同款,第一期',
    })
    expect(parsed[1]).toMatchObject({ tx_no: 'TX-002', direction: 'out', amount: 1200.5, tx_date: '2026-03-02' })

    const first = importBankFlows(db, parsed, { createdBy: 'tester' })
    expect(first.imported).toBe(2)
    expect(first.skippedDuplicates).toBe(1)
    expect(first.errors).toEqual([])
    expect(listBankFlows(db)).toHaveLength(2)

    const second = importBankFlows(db, parsed, { createdBy: 'tester' })
    expect(second.imported).toBe(0)
    expect(second.skippedDuplicates).toBe(3)
    expect(listBankFlows(db, { direction: 'in' })).toHaveLength(1)
  })

  it('别名候选匹配将正确合同 / 分公司管理费排在最前', () => {
    const db = makeDb()
    const contractA = insertContract(db, {
      contract_no: 'HT-A',
      customer_name: '甲方建设集团有限公司',
      project_name: '一期工程',
      total_amount: 100000,
    })
    insertContract(db, {
      contract_no: 'HT-B',
      customer_name: '乙方公司',
      project_name: '二期工程',
      total_amount: 50000,
    })
    db.prepare(
      `INSERT INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
       VALUES (?, ?, 'customer', 'tester', ?)`,
    ).run('甲方建设集团有限公司', '甲建设', Date.now())
    const fee = createBranchFee(db, {
      branch_name: '甲建设',
      period_label: '2026Q1',
      receivable_amount: 30000,
      received_amount: 10000,
    })

    const imported = importBankFlows(
      db,
      [
        { tx_no: 'TX-FEE', direction: 'in', amount: 20000, counterparty_name: '甲建设', tx_date: '2026-03-05' },
        { tx_no: 'TX-CT', direction: 'in', amount: 100000, counterparty_name: '甲建设', tx_date: '2026-03-06' },
      ],
      { createdBy: 'tester' },
    )
    expect(imported.imported).toBe(2)
    const txFee = imported.rows.find((r) => r.tx_no === 'TX-FEE')!
    const txCt = imported.rows.find((r) => r.tx_no === 'TX-CT')!

    const feeCandidates = findReconcileCandidates(db, txFee.id)
    expect(feeCandidates[0].type).toBe('branch_fee')
    expect(feeCandidates[0].recordId).toBe(fee.id)
    expect(feeCandidates[0].reasons).toContain('name_exact')
    expect(feeCandidates[0].reasons).toContain('amount_exact')
    expect(feeCandidates.some((c) => c.type === 'contract_payment' && c.recordId === contractA)).toBe(true)

    const contractCandidates = findReconcileCandidates(db, txCt.id)
    expect(contractCandidates[0].type).toBe('contract_payment')
    expect(contractCandidates[0].recordId).toBe(contractA)
    expect(contractCandidates[0].score).toBeGreaterThan(contractCandidates[1]?.score ?? 0)
  })

  it('核销合同生成 payments 并更新视图；核销管理费更新已收与状态；忽略流水生效', () => {
    const db = makeDb()
    const contractId = insertContract(db, {
      contract_no: 'HT-REC-1',
      customer_name: '收款客户',
      project_name: '回款项目',
      total_amount: 100000,
    })
    const fee = createBranchFee(db, {
      branch_name: '华东分公司',
      period_label: '2026-03',
      receivable_amount: 20000,
      received_amount: 5000,
    })
    expect(fee.status).toBe('partial')

    const imported = importBankFlows(
      db,
      [
        { tx_no: 'TX-PAY-1', direction: 'in', amount: 40000, counterparty_name: '收款客户', tx_date: '2026-03-10', summary: '合同首款' },
        { tx_no: 'TX-FEE-1', direction: 'in', amount: 15000, counterparty_name: '华东分公司', tx_date: '2026-03-11' },
        { tx_no: 'TX-IGN-1', direction: 'out', amount: 88, counterparty_name: '其他', tx_date: '2026-03-12' },
      ],
      { createdBy: 'tester' },
    )
    const txPay = imported.rows.find((r) => r.tx_no === 'TX-PAY-1')!
    const txFee = imported.rows.find((r) => r.tx_no === 'TX-FEE-1')!
    const txIgn = imported.rows.find((r) => r.tx_no === 'TX-IGN-1')!

    const matchedTx = reconcileBankFlow(db, txPay.id, {
      type: 'contract_payment',
      recordId: contractId,
      username: 'tester',
      note: '核销首款',
    })
    expect(matchedTx.reconcile_status).toBe('matched')
    expect(matchedTx.reconcile_type).toBe('contract_payment')
    expect(matchedTx.linked_record_id).toBeTruthy()
    const payment = db
      .prepare(`SELECT * FROM payments WHERE id = ?`)
      .get(matchedTx.linked_record_id) as any
    expect(payment.contract_id).toBe(contractId)
    expect(Number(payment.amount)).toBeCloseTo(40000, 2)
    expect(payment.payer_name).toBe('收款客户')
    const progress = db
      .prepare(`SELECT * FROM v_contract_progress WHERE id = ?`)
      .get(contractId) as any
    expect(Number(progress.paid_amount)).toBeCloseTo(40000, 2)
    expect(Number(progress.unpaid_amount)).toBeCloseTo(60000, 2)

    const matchedFeeTx = reconcileBankFlow(db, txFee.id, {
      type: 'branch_fee',
      recordId: fee.id,
      username: 'tester',
    })
    expect(matchedFeeTx.reconcile_status).toBe('matched')
    expect(matchedFeeTx.reconcile_type).toBe('branch_fee')
    expect(matchedFeeTx.linked_record_id).toBe(fee.id)
    const updatedFee = getBranchFee(db, fee.id)!
    expect(Number(updatedFee.received_amount)).toBeCloseTo(20000, 2)
    expect(updatedFee.status).toBe('paid')

    const ignored = ignoreBankFlow(db, txIgn.id, { note: '手续费', username: 'tester' })
    expect(ignored.reconcile_status).toBe('ignored')

    const audits = db
      .prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE action IN ('reconcile_bank_flow','ignore_bank_flow')`)
      .get() as { c: number }
    expect(audits.c).toBe(3)

    // 已核销流水不可重复核销
    expect(() =>
      reconcileBankFlow(db, txPay.id, { type: 'contract_payment', recordId: contractId, username: 'tester' }),
    ).toThrow(/已核销/)

    // 管理费 CRUD 与汇总
    const updated = updateBranchFee(db, fee.id, { note: '已结清', received_amount: 20000 })
    expect(updated.status).toBe('paid')
    const summary = summarizeBranchFees(db)
    expect(summary).toHaveLength(1)
    expect(summary[0]).toMatchObject({ branch_name: '华东分公司', receivable: 20000, received: 20000, unpaid: 0 })
    expect(listBranchFees(db, { status: 'paid' })).toHaveLength(1)
    expect(deleteBranchFee(db, fee.id)).toBe(true)
    expect(getBranchFee(db, fee.id)).toBeNull()
  })
})

describe('certs-staff: 证照/人员/员工 CRUD 与 5 类预警', () => {
  it('企业证照、注册人员（身份证脱敏）、员工档案完整 CRUD', () => {
    const db = makeDb()

    // 企业证照
    const cert = createCompanyCert(
      db,
      {
        cert_name: '建筑工程施工总承包资质',
        cert_category: '资质证书',
        cert_no: 'D123456',
        holder_entity: 'TeamVault 建设有限公司',
        issue_date: '2024-01-01',
        expire_date: '2027-01-01',
        remind_days: 90,
        status: 'active',
      },
      'tester',
    )
    expect(cert.id).toBeGreaterThan(0)
    expect(getCompanyCert(db, cert.id)?.cert_name).toBe('建筑工程施工总承包资质')
    expect(listCompanyCerts(db, { search: '施工' })).toHaveLength(1)
    const certUpdated = updateCompanyCert(db, cert.id, { status: 'renewing', expire_date: '2028-01-01' }, 'tester')
    expect(certUpdated.status).toBe('renewing')
    expect(certUpdated.expire_date).toBe('2028-01-01')
    expect(() => updateCompanyCert(db, cert.id, { expire_date: '2028-13-40' })).toThrow(/YYYY-MM-DD/)
    expect(deleteCompanyCert(db, cert.id)).toBe(true)
    expect(getCompanyCert(db, cert.id)).toBeNull()

    // 注册人员 + 身份证脱敏
    expect(maskIdCard('110101199001011234')).toBe('110***********1234')
    expect(maskIdCard('110***1234')).toBe('110***1234')
    const staff = createRegisteredStaff(
      db,
      {
        person_name: '张三',
        id_card: '110101199001011234',
        specialty: '一级建造师',
        cert_no: 'JZ-001',
        reg_unit: 'TeamVault 建设有限公司',
        contract_start: '2024-01-01',
        contract_end: '2026-12-31',
        continuing_edu_due: '2026-06-30',
        remind_days: 60,
        attachments: ['blob:abc'],
      },
      'tester',
    )
    expect(staff.id_card_masked).toBe('110***********1234')
    expect(staff.id_card_masked).not.toContain('19900101')
    expect(JSON.parse(staff.attachments_json)).toEqual(['blob:abc'])
    expect(listRegisteredStaff(db, { search: '建造师' })).toHaveLength(1)
    const staffUpdated = updateRegisteredStaff(db, staff.id, { status: 'renewing', specialty: '一级建造师（市政）' }, 'tester')
    expect(staffUpdated.status).toBe('renewing')
    expect(() => createRegisteredStaff(db, { person_name: '李四', attachments: 'not-array' })).toThrow(/附件/)
    expect(deleteRegisteredStaff(db, staff.id)).toBe(true)
    expect(getRegisteredStaff(db, staff.id)).toBeNull()

    // 员工档案
    const emp = createEmployee(
      db,
      {
        emp_name: '王五',
        department_code: 'finance',
        job_title: '会计',
        phone: '13800000000',
        hire_date: '2025-01-01',
        probation_end: '2025-04-01',
        contract_start: '2025-01-01',
        contract_end: '2027-12-31',
        status: 'probation',
      },
      'tester',
    )
    expect(emp.remind_days).toBe(45)
    expect(getEmployee(db, emp.id)?.emp_name).toBe('王五')
    expect(listEmployees(db, { departmentCode: 'finance' })).toHaveLength(1)
    const empUpdated = updateEmployee(db, emp.id, { status: 'active', job_title: '主管会计' }, 'tester')
    expect(empUpdated.status).toBe('active')
    expect(empUpdated.job_title).toBe('主管会计')
    expect(() => createEmployee(db, { emp_name: '赵六', contract_end: '2026/01/01' })).toThrow(/YYYY-MM-DD/)
    expect(deleteEmployee(db, emp.id)).toBe(true)
    expect(getEmployee(db, emp.id)).toBeNull()
  })

  it('统一 5 类预警按固定 today 准确聚合且保留旧 expirations', () => {
    const db = makeDb()
    const today = localToday()

    createRegisteredStaff(db, {
      person_name: '注册人员甲',
      specialty: '一级建造师',
      contract_end: addDaysStr(today, 10),
      remind_days: 60,
      status: 'active',
    })
    createRegisteredStaff(db, {
      person_name: '已离职人员',
      specialty: '二级建造师',
      contract_end: addDaysStr(today, 5),
      status: 'inactive',
    })

    createCompanyCert(db, {
      cert_name: '临期证照',
      expire_date: addDaysStr(today, 20),
      remind_days: 60,
      status: 'active',
    })
    createCompanyCert(db, {
      cert_name: '已归档证照',
      expire_date: addDaysStr(today, 5),
      status: 'archived',
    })

    createEmployee(db, {
      emp_name: '试用期员工',
      probation_end: addDaysStr(today, 5),
      remind_days: 45,
      status: 'probation',
    })
    createEmployee(db, {
      emp_name: '已离职员工',
      contract_end: addDaysStr(today, 5),
      status: 'resigned',
    })

    const cMilestone = insertContract(db, { contract_no: 'HT-MS', customer_name: '节点客户', total_amount: 50000 })
    insertMilestone(db, {
      contract_id: cMilestone,
      stage_name: '验收款',
      planned_amount: 20000,
      due_date: addDaysStr(today, 3),
      status: 'pending',
    })
    insertMilestone(db, {
      contract_id: cMilestone,
      stage_name: '已收节点',
      planned_amount: 10000,
      due_date: addDaysStr(today, -1),
      status: 'paid',
    })

    const cInvoice = insertContract(db, { contract_no: 'HT-INV', customer_name: '开票客户', total_amount: 30000 })
    insertInvoice(db, {
      contract_id: cInvoice,
      invoice_no: 'INV-ALERT-1',
      amount: 30000,
      issue_date: addDaysStr(today, -90),
      status: 'valid',
    })

    insertExpiration(db, { target_name: '旧到期表证书', expire_date: addDaysStr(today, 5) })

    const summary = listAllExpirations(db, today)
    expect(summary.categories.registeredStaff).toHaveLength(1)
    expect(summary.categories.registeredStaff[0].person_name).toBe('注册人员甲')
    expect(summary.categories.companyCerts).toHaveLength(1)
    expect(summary.categories.companyCerts[0].cert_name).toBe('临期证照')
    expect(summary.categories.employees).toHaveLength(1)
    expect(summary.categories.employees[0].emp_name).toBe('试用期员工')
    expect(summary.categories.overdueMilestones).toHaveLength(1)
    expect(summary.categories.overdueMilestones[0].stage_name).toBe('验收款')
    expect(summary.categories.overdueInvoices).toHaveLength(1)
    expect(summary.categories.overdueInvoices[0].id).toBe(cInvoice)
    expect(summary.totalAlerts).toBe(5)
    expect(summary.legacyExpirations).toHaveLength(1)
    expect(summary.legacyExpirations[0].target_name).toBe('旧到期表证书')
  })
})

describe('cert-packager: 证照打包 ZIP 与水印清单', () => {
  it('未授权用户 403；授权用户得到可读 ZIP（含水印清单与真实附件）', async () => {
    const dataDir = makeTempDir('tv-cert-pack')
    const db = makeDb()
    const content = Buffer.from('PDF-BINARY-CONTENT-0123456789', 'utf8')
    const hash = storeBlob(dataDir, content)
    const cert = createCompanyCert(db, {
      cert_name: '安全生产许可证',
      cert_category: '许可证',
      cert_no: 'AQ-2026',
      holder_entity: 'TeamVault',
      expire_date: '2027-12-31',
      source_ref: `blob:${hash}`,
    })

    const unauthorized = {
      id: 9,
      username: 'guest',
      is_admin: 0,
      can_view_finance: 0,
      can_view_all_quotes: 0,
      can_edit_ledger: 0,
      can_manage_kb: 0,
      active: 1,
    }
    let deniedStatus = 0
    try {
      await packCertsZip(db, dataDir, unauthorized, { companyCertIds: [cert.id] })
    } catch (err: any) {
      deniedStatus = Number(err?.status ?? 0)
    }
    expect(deniedStatus).toBe(403)

    const authorized = {
      id: 1,
      username: 'admin',
      is_admin: 1,
      can_view_finance: 1,
      can_view_all_quotes: 1,
      can_edit_ledger: 1,
      can_manage_kb: 1,
      active: 1,
    }
    const watermarkText = '仅限XX项目投标使用'
    const packed = await packCertsZip(db, dataDir, authorized, {
      companyCertIds: [cert.id],
      watermarkText,
    })
    expect(packed.fileCount).toBe(1)
    expect(packed.missingRefs).toEqual([])
    expect(packed.filename).toMatch(/\.zip$/)

    const entries = await readZipEntries(packed.buffer)
    expect(entries.length).toBe(2)
    const manifest = entries.find((e) => e.name === 'README-水印与清单.txt')
    expect(manifest).toBeTruthy()
    const manifestText = manifest!.data.toString('utf8')
    expect(manifestText).toContain(watermarkText)
    expect(manifestText).toContain('admin')
    expect(manifestText).toContain('安全生产许可证')
    expect(manifestText).toContain(`blob:${hash}`)

    const attachment = entries.find((e) => e.name !== 'README-水印与清单.txt')
    expect(attachment).toBeTruthy()
    expect(attachment!.name).toContain('仅限XX项目投标使用')
    expect(attachment!.data.equals(content)).toBe(true)

    // 路由层同样返回 403 与正确响应头
    const handlers = new Map<string, (ctx: any) => any>()
    registerCertsRoutes(
      { add: (method: string, path: string, handler: any) => handlers.set(`${method} ${path}`, handler) } as any,
      {} as any,
    )
    const packHandler = handlers.get('POST /api/certs/pack-zip')!
    expect(packHandler).toBeTypeOf('function')

    function makeCtx(user: any, body: any) {
      const headers: Record<string, string> = {}
      let responseBody: Buffer | null = null
      const res: any = {
        statusCode: 0,
        headersSent: false,
        writableEnded: false,
        setHeader(k: string, v: any) {
          headers[k.toLowerCase()] = String(v)
        },
        end(data?: any) {
          responseBody = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''))
          this.writableEnded = true
        },
      }
      const ctx: any = {
        db,
        dataDir,
        user,
        res,
        req: { headers: {} },
        params: {},
        query: new URLSearchParams(),
        nowMs: () => Date.now(),
        ok(data: any) {
          responseBody = Buffer.from(JSON.stringify(data))
          res.writableEnded = true
        },
        fail(status: number, message: string): never {
          const e = new Error(message) as Error & { status: number }
          e.status = status
          throw e
        },
        async readJson() {
          return body
        },
        requireUser() {
          if (!user) {
            const e = new Error('请先登录') as Error & { status: number }
            e.status = 401
            throw e
          }
          return user
        },
      }
      return { ctx, headers, getBody: () => responseBody }
    }

    const deniedCtx = makeCtx(unauthorized, { companyCertIds: [cert.id] })
    let routeDenied = 0
    try {
      await packHandler(deniedCtx.ctx)
    } catch (err: any) {
      routeDenied = Number(err?.status ?? 0)
    }
    expect(routeDenied).toBe(403)

    const okCtx = makeCtx(authorized, {
      company_cert_ids: [cert.id],
      watermark_text: watermarkText,
    })
    await packHandler(okCtx.ctx)
    expect(okCtx.headers['content-type']).toBe('application/zip')
    expect(okCtx.headers['content-disposition']).toContain('attachment')
    expect(okCtx.headers['x-content-type-options']).toBe('nosniff')
    expect(okCtx.headers['x-watermark-text']).toBe(encodeURIComponent(watermarkText))
    const routeEntries = await readZipEntries(okCtx.getBody()!)
    expect(routeEntries.some((e) => e.name === 'README-水印与清单.txt')).toBe(true)
  })
})
