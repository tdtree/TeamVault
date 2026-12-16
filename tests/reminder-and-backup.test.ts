import { afterAll, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptSecret, encryptSecret, loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { openDatabase, writeAuditLog, type Db } from '../src/ledger/db.js'
import {
  buildReminderData,
  buildReminderText,
  buildWebhookPayload,
  checkReminderIfDue,
  sendReminderWebhook,
  startReminderLoop,
} from '../src/ops/reminder.js'
import {
  backupDirOf,
  backupFileNameFor,
  listBackups,
  pruneBackups,
  runBackup,
  runBackupIfDue,
  startBackupLoop,
} from '../src/ops/backup.js'

// ==================== 临时目录与清理（逐文件 unlink，无递归删除命令） ====================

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

function makeMemoryDb(): Db {
  const db = openDatabase(':memory:')
  openDbs.push(db)
  return db
}

function makeFileDb(dataDir: string): Db {
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  return db
}

// ==================== 日期与夹具辅助 ====================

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

function compact(dateStr: string): string {
  return dateStr.replace(/-/g, '')
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(cond: () => boolean, timeoutMs = 2500): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await delay(15)
  }
}

function insertExpiration(
  db: Db,
  row: {
    target_name: string
    expire_date: string
    category?: string
    owner_name?: string
    status?: string
    remind_days?: number
    last_reminded_date?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO expirations (target_name, category, expire_date, remind_days, owner_name, status, last_reminded_date, source_ref, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 'tester', ?)`,
    )
    .run(
      row.target_name,
      row.category ?? '人员证书',
      row.expire_date,
      row.remind_days ?? 30,
      row.owner_name ?? '',
      row.status ?? 'active',
      row.last_reminded_date ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertContract(
  db: Db,
  row: {
    contract_no?: string | null
    customer_name?: string
    project_name?: string
    signing_entity?: string
    total_amount?: number
    status?: string
    note?: string
  } = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, '2025-01-01', ?, '', '', ?, 'tester', ?)`,
    )
    .run(
      row.contract_no ?? null,
      row.customer_name ?? '测试客户',
      row.project_name ?? '测试项目',
      row.signing_entity ?? '',
      row.total_amount ?? 10000,
      row.status ?? 'active',
      row.note ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertMilestone(
  db: Db,
  row: {
    contract_id: number
    stage_name: string
    planned_amount: number
    due_date: string
    status?: string
    last_reminded_date?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, trigger_condition, status, last_reminded_date, note, created_at)
       VALUES (?, ?, ?, ?, '', ?, ?, '', ?)`,
    )
    .run(
      row.contract_id,
      row.stage_name,
      row.planned_amount,
      row.due_date,
      row.status ?? 'pending',
      row.last_reminded_date ?? '',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertInvoice(
  db: Db,
  row: {
    contract_id: number
    invoice_no?: string | null
    amount: number
    issue_date: string
    status?: string
    issuer_entity?: string
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, source_ref, file_hash, note, created_by, created_at)
       VALUES (?, ?, ?, '测试客户', ?, ?, ?, '', '', '', 'tester', ?)`,
    )
    .run(
      row.contract_id,
      row.invoice_no ?? null,
      row.issuer_entity ?? '',
      row.amount,
      row.issue_date,
      row.status ?? 'valid',
      Date.now(),
    )
  return Number(info.lastInsertRowid)
}

function insertPayment(db: Db, row: { contract_id: number; amount: number; pay_date?: string }): number {
  const info = db
    .prepare(
      `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date, source_ref, file_hash, business_fp, note, created_by, created_at)
       VALUES (?, '', '测试客户', ?, ?, '', '', '', '', 'tester', ?)`,
    )
    .run(row.contract_id, row.amount, row.pay_date ?? '2025-01-01', Date.now())
  return Number(info.lastInsertRowid)
}

function mockResponse(status: number, body: unknown = {}): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

const TEST_KEY = Buffer.alloc(32, 0x2a)

function configureWebhook(
  db: Db,
  opts: {
    type: string
    url: string
    key?: Buffer
    alertDays?: number
    remindHour?: number
  },
): void {
  const key = opts.key ?? TEST_KEY
  db.prepare(
    `UPDATE app_settings SET webhook_type = ?, webhook_url_enc = ?, ar_aging_alert_days = COALESCE(?, ar_aging_alert_days), remind_hour = COALESCE(?, remind_hour), updated_at = ? WHERE id = 1`,
  ).run(
    opts.type,
    opts.url ? encryptSecret(opts.url, key) : '',
    opts.alertDays ?? null,
    opts.remindHour ?? null,
    Date.now(),
  )
}

// ==================== 1. buildReminderData 边界 ====================

describe('reminder: buildReminderData 阈值与边界', () => {
  it('到期证件按已过期 / 7天内 / 30天内分桶，停用与30天外不计', () => {
    const db = makeMemoryDb()
    const today = localToday()
    const overdueId = insertExpiration(db, {
      target_name: '已过期证书',
      expire_date: addDaysStr(today, -3),
      owner_name: '张三',
    })
    const todayId = insertExpiration(db, {
      target_name: '今天到期',
      expire_date: today,
    })
    const d7Id = insertExpiration(db, {
      target_name: '7天内证书',
      expire_date: addDaysStr(today, 7),
    })
    const d8Id = insertExpiration(db, {
      target_name: '8天证书',
      expire_date: addDaysStr(today, 8),
    })
    const d30Id = insertExpiration(db, {
      target_name: '30天证书',
      expire_date: addDaysStr(today, 30),
    })
    insertExpiration(db, { target_name: '31天外', expire_date: addDaysStr(today, 31) })
    insertExpiration(db, {
      target_name: '已续期',
      expire_date: addDaysStr(today, -5),
      status: 'renewed',
    })
    insertExpiration(db, {
      target_name: '已归档',
      expire_date: addDaysStr(today, 2),
      status: 'archived',
    })

    const data = buildReminderData(db, today)
    expect(data.expirations.overdue.map((r) => r.id)).toEqual([overdueId])
    expect(data.expirations.overdue[0].overdue_days).toBe(3)
    expect(data.expirations.within7.map((r) => r.id)).toEqual([todayId, d7Id])
    expect(data.expirations.within7[0].days_left).toBe(0)
    expect(data.expirations.within7[1].days_left).toBe(7)
    expect(data.expirations.within30.map((r) => r.id)).toEqual([d8Id, d30Id])
    expect(data.expirations.within30[0].days_left).toBe(8)
    expect(data.expirations.within30[1].days_left).toBe(30)
    expect(data.milestones).toEqual([])
    expect(data.overdueInvoices).toEqual([])
    expect(data.totalAlerts).toBe(5)
  })

  it('pending 收款节点：已逾期与7天内计入，无日期/已收/放弃不计，overdue_days 准确', () => {
    const db = makeMemoryDb()
    const today = localToday()
    const c1 = insertContract(db, {
      contract_no: 'HT-2026-001',
      customer_name: '甲方公司',
      project_name: '一期工程',
    })
    const c2 = insertContract(db, { contract_no: 'HT-2026-002', customer_name: '乙方公司' })

    const mOver = insertMilestone(db, {
      contract_id: c1,
      stage_name: '验收款',
      planned_amount: 120000,
      due_date: addDaysStr(today, -4),
    })
    const mToday = insertMilestone(db, {
      contract_id: c1,
      stage_name: '预付款',
      planned_amount: 50000,
      due_date: today,
    })
    const m7 = insertMilestone(db, {
      contract_id: c2,
      stage_name: '评审款',
      planned_amount: 30000,
      due_date: addDaysStr(today, 7),
    })
    insertMilestone(db, {
      contract_id: c2,
      stage_name: '8天后',
      planned_amount: 10000,
      due_date: addDaysStr(today, 8),
    })
    insertMilestone(db, {
      contract_id: c2,
      stage_name: '无日期',
      planned_amount: 10000,
      due_date: '',
    })
    insertMilestone(db, {
      contract_id: c2,
      stage_name: '已收款',
      planned_amount: 10000,
      due_date: addDaysStr(today, -2),
      status: 'paid',
    })
    insertMilestone(db, {
      contract_id: c2,
      stage_name: '已放弃',
      planned_amount: 10000,
      due_date: addDaysStr(today, -1),
      status: 'waived',
    })

    const data = buildReminderData(db, today)
    expect(data.milestones.map((m) => m.id)).toEqual([mOver, mToday, m7])

    const over = data.milestones.find((m) => m.id === mOver)
    expect(over.overdue_days).toBe(4)
    expect(over.contract_no).toBe('HT-2026-001')
    expect(over.customer_name).toBe('甲方公司')
    expect(over.project_name).toBe('一期工程')
    expect(over.planned_amount).toBe(120000)

    const todayRow = data.milestones.find((m) => m.id === mToday)
    expect(todayRow.overdue_days).toBe(0)
    expect(todayRow.days_until_due).toBe(0)

    const m7Row = data.milestones.find((m) => m.id === m7)
    expect(m7Row.overdue_days).toBe(0)
    expect(m7Row.days_until_due).toBe(7)
    expect(m7Row.customer_name).toBe('乙方公司')
    expect(data.totalAlerts).toBe(3)
  })

  it('已开票超期未回款按 ar_aging_alert_days 筛选，作废票不计入视图中已开票额与账龄', () => {
    const db = makeMemoryDb()
    const today = localToday()
    const oldDate = addDaysStr(today, -90)
    const recentDate = addDaysStr(today, -20)
    const veryOldDate = addDaysStr(today, -400)

    const cOld = insertContract(db, { contract_no: 'HT-OLD', total_amount: 8000 })
    insertInvoice(db, { contract_id: cOld, invoice_no: 'INV-OLD', amount: 8000, issue_date: oldDate })

    const cRecent = insertContract(db, { contract_no: 'HT-RECENT', total_amount: 4000 })
    insertInvoice(db, {
      contract_id: cRecent,
      invoice_no: 'INV-RECENT',
      amount: 4000,
      issue_date: recentDate,
    })

    const cPaid = insertContract(db, { contract_no: 'HT-PAID', total_amount: 6000 })
    insertInvoice(db, { contract_id: cPaid, invoice_no: 'INV-PAID', amount: 6000, issue_date: oldDate })
    insertPayment(db, { contract_id: cPaid, amount: 6000, pay_date: addDaysStr(today, -1) })

    // 部分回款 + 作废大额发票：作废票不得抬高 invoiced_unpaid
    const cPartial = insertContract(db, { contract_no: 'HT-PARTIAL', total_amount: 20000 })
    insertInvoice(db, {
      contract_id: cPartial,
      invoice_no: 'INV-PARTIAL-1',
      amount: 1000,
      issue_date: oldDate,
    })
    insertInvoice(db, {
      contract_id: cPartial,
      invoice_no: 'INV-PARTIAL-VOID',
      amount: 9000,
      issue_date: veryOldDate,
      status: 'voided',
    })
    insertPayment(db, { contract_id: cPartial, amount: 200, pay_date: addDaysStr(today, -1) })

    // 有效票已被回款覆盖，仅剩很旧的作废票：不计入超期未回款
    const cCovered = insertContract(db, { contract_no: 'HT-COVERED', total_amount: 1000 })
    insertInvoice(db, {
      contract_id: cCovered,
      invoice_no: 'INV-COVERED-1',
      amount: 1000,
      issue_date: recentDate,
    })
    insertInvoice(db, {
      contract_id: cCovered,
      invoice_no: 'INV-COVERED-VOID',
      amount: 5000,
      issue_date: veryOldDate,
      status: 'voided',
    })
    insertPayment(db, { contract_id: cCovered, amount: 1000, pay_date: addDaysStr(today, -1) })

    const data60 = buildReminderData(db, today)
    const ids60 = data60.overdueInvoices.map((r) => r.id)
    expect(ids60).toContain(cOld)
    expect(ids60).toContain(cPartial)
    expect(ids60).not.toContain(cRecent)
    expect(ids60).not.toContain(cPaid)
    expect(ids60).not.toContain(cCovered)

    const partial = data60.overdueInvoices.find((r) => r.id === cPartial)
    expect(Number(partial.invoiced_unpaid)).toBeCloseTo(800, 2)
    expect(Number(partial.invoiced_amount)).toBeCloseTo(1000, 2)
    expect(partial.ar_aging_alert_days).toBe(60)
    expect(partial.overdue_days).toBe(Number(partial.oldest_invoice_days))
    expect(Number(partial.oldest_invoice_days)).toBeGreaterThanOrEqual(60)

    // 降低阈值后，近期开票但超过阈值的合同也进入预警
    db.prepare(`UPDATE app_settings SET ar_aging_alert_days = 15 WHERE id = 1`).run()
    const data15 = buildReminderData(db, today)
    const ids15 = data15.overdueInvoices.map((r) => r.id)
    expect(ids15).toContain(cOld)
    expect(ids15).toContain(cRecent)
    expect(ids15).toContain(cPartial)
    expect(ids15).not.toContain(cPaid)
    expect(ids15).not.toContain(cCovered)
    expect(data15.overdueInvoices[0].ar_aging_alert_days).toBe(15)
  })
})

// ==================== 2. 文案与 4 种 Webhook payload ====================

describe('reminder: 文案与 payload 结构', () => {
  it('buildReminderText 输出三块中文汇总，空数据不展示块', () => {
    const db = makeMemoryDb()
    const today = localToday()
    insertExpiration(db, {
      target_name: '电工证',
      expire_date: addDaysStr(today, -2),
      owner_name: '李四',
    })
    const cid = insertContract(db, {
      contract_no: 'HT-TXT-1',
      customer_name: '文本客户',
      project_name: '文本项目',
      total_amount: 50000,
    })
    insertMilestone(db, {
      contract_id: cid,
      stage_name: '到货款',
      planned_amount: 23456.78,
      due_date: addDaysStr(today, -1),
    })
    insertInvoice(db, {
      contract_id: cid,
      invoice_no: 'INV-TXT-1',
      amount: 12345.67,
      issue_date: addDaysStr(today, -100),
    })

    const data = buildReminderData(db, today)
    const content = buildReminderText(data)
    expect(content.title).toContain('TeamVault')
    expect(content.markdown).toContain('人员与资质到期')
    expect(content.markdown).toContain('电工证')
    expect(content.markdown).toContain('已过期 2 天')
    expect(content.markdown).toContain('合同逾期/临期收款节点')
    expect(content.markdown).toContain('到货款')
    expect(content.markdown).toContain('23456.78')
    expect(content.markdown).toContain('已开票超期未回款合同')
    expect(content.markdown).toContain('12345.67')
    expect(content.markdown).toContain('100 天')
    expect(content.text).toContain('电工证')
    expect(content.text).toContain('23456.78')
    expect(content.markdown.length).toBeLessThanOrEqual(3400)

    const empty = buildReminderText({
      expirations: { overdue: [], within7: [], within30: [] },
      milestones: [],
      overdueInvoices: [],
      totalAlerts: 0,
    })
    expect(empty.markdown).not.toContain('## 人员与资质到期')
    expect(empty.markdown).not.toContain('## 合同逾期')
    expect(empty.markdown).not.toContain('## 已开票超期')
    expect(empty.text.length).toBeGreaterThan(0)
  })

  it('buildWebhookPayload 支持 wecom / feishu / dingtalk / custom 四种结构', () => {
    const content = { title: '标题A', markdown: '正文**Markdown**', text: '正文Text' }

    const wecom = buildWebhookPayload('wecom', content) as any
    expect(wecom.msgtype).toBe('markdown')
    expect(wecom.markdown.content).toContain('标题A')
    expect(wecom.markdown.content).toContain('正文**Markdown**')

    const feishu = buildWebhookPayload('feishu', content) as any
    expect(feishu.msg_type).toBe('text')
    expect(feishu.content.text).toContain('标题A')
    expect(feishu.content.text).toContain('正文Text')

    const dingtalk = buildWebhookPayload('dingtalk', content) as any
    expect(dingtalk.msgtype).toBe('markdown')
    expect(dingtalk.markdown.title).toBe('标题A')
    expect(dingtalk.markdown.text).toContain('正文**Markdown**')

    const custom = buildWebhookPayload('custom', content) as any
    expect(custom).toEqual({ title: '标题A', text: '正文Text', markdown: '正文**Markdown**' })
  })
})

// ==================== 3. sendReminderWebhook ====================

describe('reminder: sendReminderWebhook', () => {
  it('webhook_type=none 或 URL 为空时静默 disabled 且不发起请求', async () => {
    const db = makeMemoryDb()
    const today = localToday()
    insertExpiration(db, { target_name: '证书X', expire_date: addDaysStr(today, 1) })
    const fetchImpl = vi.fn(async () => mockResponse(200)) as unknown as typeof fetch

    configureWebhook(db, { type: 'none', url: 'https://hooks.example.test/a' })
    const resNone = await sendReminderWebhook(db, { fetchImpl, secretKey: TEST_KEY, today })
    expect(resNone.sent).toBe(false)
    expect(resNone.reason).toBe('disabled')
    expect((fetchImpl as any).mock.calls.length).toBe(0)

    configureWebhook(db, { type: 'custom', url: '' })
    const resEmpty = await sendReminderWebhook(db, { fetchImpl, secretKey: TEST_KEY, today })
    expect(resEmpty).toEqual({ sent: false, reason: 'disabled' })
    expect((fetchImpl as any).mock.calls.length).toBe(0)
  })

  it('无任何预警项时返回 no_alerts 且不发起请求', async () => {
    const db = makeMemoryDb()
    configureWebhook(db, { type: 'wecom', url: 'https://hooks.example.test/empty' })
    const fetchImpl = vi.fn(async () => mockResponse(200)) as unknown as typeof fetch
    const res = await sendReminderWebhook(db, { fetchImpl, secretKey: TEST_KEY })
    expect(res.sent).toBe(false)
    expect(res.reason).toBe('no_alerts')
    expect((fetchImpl as any).mock.calls.length).toBe(0)
    const audits = db.prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'reminder_sent'`).get() as { c: number }
    expect(audits.c).toBe(0)
  })

  it('POST 请求 URL/method/headers/body 正确，成功后更新提前字段与写审计', async () => {
    const db = makeMemoryDb()
    const today = localToday()
    const expId = insertExpiration(db, {
      target_name: '会过期的证',
      expire_date: addDaysStr(today, -1),
    })
    const excludedExpId = insertExpiration(db, {
      target_name: '远期证书',
      expire_date: addDaysStr(today, 45),
    })
    const cid = insertContract(db, { contract_no: 'HT-SEND-1', customer_name: '发送客户' })
    const msId = insertMilestone(db, {
      contract_id: cid,
      stage_name: '进度款',
      planned_amount: 8800,
      due_date: addDaysStr(today, -2),
    })

    const url = 'https://hooks.example.test/custom-endpoint?token=abc'
    configureWebhook(db, { type: 'custom', url, remindHour: 9 })
    const calls: Array<{ url: any; init: any }> = []
    const fetchImpl = (async (input: any, init: any) => {
      calls.push({ url: input, init })
      return mockResponse(200, { ok: true })
    }) as unknown as typeof fetch

    const res = await sendReminderWebhook(db, { fetchImpl, secretKey: TEST_KEY, today })
    expect(res.sent).toBe(true)
    expect(res.status).toBe(200)
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe(url)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers['Content-Type']).toBe('application/json')
    const body = JSON.parse(calls[0].init.body)
    expect(Object.keys(body).sort()).toEqual(['markdown', 'text', 'title'])
    expect(body.markdown).toContain('会过期的证')
    expect(body.markdown).toContain('进度款')
    expect(body.text).toContain('会过期的证')

    const expRow = db.prepare(`SELECT last_reminded_date FROM expirations WHERE id = ?`).get(expId) as any
    expect(expRow.last_reminded_date).toBe(today)
    const excluded = db
      .prepare(`SELECT last_reminded_date FROM expirations WHERE id = ?`)
      .get(excludedExpId) as any
    expect(excluded.last_reminded_date).toBe('')
    const msRow = db
      .prepare(`SELECT last_reminded_date FROM contract_milestones WHERE id = ?`)
      .get(msId) as any
    expect(msRow.last_reminded_date).toBe(today)

    const audit = db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'reminder_sent' ORDER BY id DESC LIMIT 1`)
      .get() as any
    expect(audit).toBeTruthy()
    expect(audit.username).toBe('system')
    expect(audit.summary).toContain(today)
    expect(audit.summary).toContain('共 2 项')
  })

  it('四种 webhook 类型实际发送的 JSON 结构正确', async () => {
    const types: Array<'wecom' | 'feishu' | 'dingtalk' | 'custom'> = [
      'wecom',
      'feishu',
      'dingtalk',
      'custom',
    ]
    for (const type of types) {
      const db = makeMemoryDb()
      const today = localToday()
      insertExpiration(db, { target_name: `证书-${type}`, expire_date: addDaysStr(today, 2) })
      const url = `https://hooks.example.test/${type}`
      configureWebhook(db, { type, url })
      let captured: any = null
      const fetchImpl = (async (_input: any, init: any) => {
        captured = init
        return mockResponse(200)
      }) as unknown as typeof fetch
      const res = await sendReminderWebhook(db, { fetchImpl, secretKey: TEST_KEY, today })
      expect(res.sent).toBe(true)
      const body = JSON.parse(captured.body)
      if (type === 'wecom') {
        expect(body.msgtype).toBe('markdown')
        expect(body.markdown.content).toContain(`证书-${type}`)
      } else if (type === 'feishu') {
        expect(body.msg_type).toBe('text')
        expect(body.content.text).toContain(`证书-${type}`)
      } else if (type === 'dingtalk') {
        expect(body.msgtype).toBe('markdown')
        expect(body.markdown.title).toBeTruthy()
        expect(body.markdown.text).toContain(`证书-${type}`)
      } else {
        expect(typeof body.title).toBe('string')
        expect(body.text).toContain(`证书-${type}`)
        expect(body.markdown).toContain(`证书-${type}`)
      }
    }
  })

  it('非 2xx、网络异常、解密失败、无密钥均返回 error 不抛异常', async () => {
    const db = makeMemoryDb()
    const today = localToday()
    const expId = insertExpiration(db, { target_name: '异常证书', expire_date: addDaysStr(today, 1) })
    const url = 'https://hooks.example.test/fail'
    configureWebhook(db, { type: 'custom', url })

    // 非 2xx
    const fetch500 = vi.fn(async () => mockResponse(500)) as unknown as typeof fetch
    const res500 = await sendReminderWebhook(db, { fetchImpl: fetch500, secretKey: TEST_KEY, today })
    expect(res500.sent).toBe(false)
    expect(res500.error).toContain('500')
    expect(res500.status).toBe(500)
    expect(
      (db.prepare(`SELECT last_reminded_date FROM expirations WHERE id = ?`).get(expId) as any)
        .last_reminded_date,
    ).toBe('')
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'reminder_sent'`).get() as any)
        .c,
    ).toBe(0)

    // 网络异常
    const fetchThrow = vi.fn(async () => {
      throw new Error('socket hang up')
    }) as unknown as typeof fetch
    const resNet = await sendReminderWebhook(db, { fetchImpl: fetchThrow, secretKey: TEST_KEY, today })
    expect(resNet.sent).toBe(false)
    expect(resNet.error).toContain('socket hang up')

    // 解密失败：密钥不匹配
    const wrongKey = Buffer.alloc(32, 0x7f)
    const fetchSpy = vi.fn(async () => mockResponse(200)) as unknown as typeof fetch
    const resDecrypt = await sendReminderWebhook(db, {
      fetchImpl: fetchSpy,
      secretKey: wrongKey,
      today,
    })
    expect(resDecrypt.sent).toBe(false)
    expect(resDecrypt.error).toContain('解密失败')
    expect((fetchSpy as any).mock.calls.length).toBe(0)

    // 显式 null 密钥
    const resNull = await sendReminderWebhook(db, {
      fetchImpl: fetchSpy,
      secretKey: null,
      today,
    })
    expect(resNull.sent).toBe(false)
    expect(resNull.error).toContain('密钥')

    // 未传 secretKey，走 dataDir 自动密钥；与密文不匹配时也返回 error
    const dataDir = makeTempDir('tv-reminder-key')
    const resAutoKey = await sendReminderWebhook(db, {
      fetchImpl: fetchSpy,
      dataDir,
      today,
    })
    expect(resAutoKey.sent).toBe(false)
    expect(resAutoKey.error).toBeTruthy()
    expect((fetchSpy as any).mock.calls.length).toBe(0)
  })
})

// ==================== 4. checkReminderIfDue 与 startReminderLoop ====================

describe('reminder: 调度门槛、防重与循环', () => {
  function seedFixedDayDb(): { db: Db; today: string } {
    const db = makeMemoryDb()
    const today = '2026-03-10'
    insertExpiration(db, {
      target_name: '固定日证书',
      expire_date: '2026-03-09',
    })
    configureWebhook(db, {
      type: 'custom',
      url: 'https://hooks.example.test/daily',
      remindHour: 9,
    })
    return { db, today }
  }

  it('小时不匹配不发送；小时匹配发一次；同日第二次不重复；force 强制发送', async () => {
    const { db, today } = seedFixedDayDb()
    const calls: any[] = []
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url, init })
      return mockResponse(200)
    }) as unknown as typeof fetch

    // 8 点：未到 remind_hour=9
    const early = await checkReminderIfDue(db, {
      nowMs: new Date(2026, 2, 10, 8, 30, 0).getTime(),
      today,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(early.sent).toBe(false)
    expect(early.reason).toBe('outside_hour')
    expect(calls.length).toBe(0)

    // 9 点：发送成功
    const first = await checkReminderIfDue(db, {
      nowMs: new Date(2026, 2, 10, 9, 5, 0).getTime(),
      today,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(first.sent).toBe(true)
    expect(calls.length).toBe(1)

    // 同日再调：被 audit_logs / last_reminded_date 防重拦截
    const second = await checkReminderIfDue(db, {
      nowMs: new Date(2026, 2, 10, 9, 30, 0).getTime(),
      today,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(second.sent).toBe(false)
    expect(second.reason).toBe('already_sent')
    expect(calls.length).toBe(1)

    // force: true 跳过小时与防重门槛
    const forced = await checkReminderIfDue(db, {
      nowMs: new Date(2026, 2, 10, 15, 0, 0).getTime(),
      today,
      force: true,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(forced.sent).toBe(true)
    expect(calls.length).toBe(2)

    // 显式 hour 覆盖同样生效
    const viaHour = await checkReminderIfDue(db, {
      hour: 10,
      today,
      force: true,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(viaHour.sent).toBe(true)
    expect(calls.length).toBe(3)
  })

  it('仅凭 last_reminded_date 命中今日也判定已发送（不依赖审计日志）', async () => {
    const db = makeMemoryDb()
    const today = '2026-03-11'
    insertExpiration(db, {
      target_name: '已提醒证书',
      expire_date: '2026-03-12',
      last_reminded_date: today,
    })
    configureWebhook(db, { type: 'custom', url: 'https://hooks.example.test/dedupe', remindHour: 9 })
    const fetchImpl = vi.fn(async () => mockResponse(200)) as unknown as typeof fetch
    const res = await checkReminderIfDue(db, {
      nowMs: new Date(2026, 2, 11, 9, 0, 0).getTime(),
      today,
      fetchImpl,
      secretKey: TEST_KEY,
    })
    expect(res.sent).toBe(false)
    expect(res.reason).toBe('already_sent')
    expect((fetchImpl as any).mock.calls.length).toBe(0)
    // 仅写 last_reminded_date 的测试需要确认审计日志确实为空，防重来自字段
    const audits = db.prepare(`SELECT COUNT(*) AS c FROM audit_logs`).get() as { c: number }
    expect(audits.c).toBe(0)
    writeAuditLog(db, { username: 'tester', action: 'noop', target_type: 'test' })
    expect(decryptSecret).toBeTypeOf('function')
  })

  it('startReminderLoop 返回 stop 函数，stop 后不再触发', async () => {
    const db = makeMemoryDb()
    const today = localToday()
    insertExpiration(db, { target_name: '循环证书', expire_date: addDaysStr(today, 1) })
    configureWebhook(db, {
      type: 'custom',
      url: 'https://hooks.example.test/loop',
      remindHour: new Date().getHours(),
    })
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      // 返回 500 使发送不写审计/不更新 last_reminded，便于验证循环真的停止
      return mockResponse(500)
    }) as unknown as typeof fetch
    const stop = startReminderLoop(db, { intervalMs: 25, secretKey: TEST_KEY, fetchImpl })
    expect(typeof stop).toBe('function')
    await waitFor(() => calls >= 1)
    stop()
    await delay(30)
    const afterStop = calls
    await delay(160)
    expect(calls).toBe(afterStop)
  })
})

// ==================== 5. backup: 在线热备与滚动清理 ====================

describe('backup: 写入、可打开性与密钥隔离', () => {
  it('backupFileNameFor 接受 YYYY-MM-DD / YYYYMMDD', () => {
    expect(backupFileNameFor('2026-03-10')).toBe('teamvault-20260310.sqlite')
    expect(backupFileNameFor('20260310')).toBe('teamvault-20260310.sqlite')
    expect(() => backupFileNameFor('2026-13-40')).toThrow()
  })

  it('runBackup 生成可打开的新库、数据一致且备份目录不含 .secret.key', async () => {
    const dataDir = makeTempDir('tv-backup-basic')
    const db = makeFileDb(dataDir)
    expect(backupDirOf(dataDir)).toBe(join(dataDir, 'backups'))
    insertContract(db, {
      contract_no: 'HT-BACKUP-1',
      customer_name: '备份客户',
      project_name: '备份项目',
      total_amount: 123456.78,
    })
    // 模拟应用中已生成独立密钥文件
    loadOrCreateSecretKey(dataDir)
    expect(existsSync(join(dataDir, '.secret.key'))).toBe(true)

    const res = await runBackup(db, dataDir, { date: '2026-03-10' })
    expect(res.name).toBe('teamvault-20260310.sqlite')
    expect(res.path).toBe(join(dataDir, 'backups', 'teamvault-20260310.sqlite'))
    expect(res.size).toBeGreaterThan(0)
    expect(existsSync(res.path)).toBe(true)
    expect(statSync(res.path).isFile()).toBe(true)

    const entries = readdirSync(backupDirOf(dataDir))
    expect(entries).toEqual(['teamvault-20260310.sqlite'])
    expect(entries).not.toContain('.secret.key')
    expect(entries.some((n) => n.startsWith('.tmp-'))).toBe(false)

    const backupDb = new Database(res.path, { readonly: true })
    try {
      const tables = backupDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
      expect(tables.map((t) => t.name)).toContain('contracts')
      expect(tables.map((t) => t.name)).toContain('expirations')
      const row = backupDb
        .prepare(`SELECT contract_no, customer_name, project_name, total_amount FROM contracts WHERE contract_no = ?`)
        .get('HT-BACKUP-1') as any
      expect(row.customer_name).toBe('备份客户')
      expect(row.project_name).toBe('备份项目')
      expect(Number(row.total_amount)).toBeCloseTo(123456.78, 2)
    } finally {
      backupDb.close()
    }

    const listed = listBackups(dataDir)
    expect(listed.length).toBe(1)
    expect(listed[0].name).toBe(res.name)
    expect(listed[0].size).toBe(res.size)
    expect(typeof listed[0].mtimeMs).toBe('number')
  })

  it('listBackups 对不存在的目录返回空数组', () => {
    const dataDir = makeTempDir('tv-backup-nodir')
    expect(listBackups(dataDir)).toEqual([])
    expect(pruneBackups(dataDir, 14)).toEqual([])
  })

  it('连续 17 个日期备份后仅保留最新 14 份，最旧 3 份逐文件删除', async () => {
    const dataDir = makeTempDir('tv-backup-roll')
    const db = makeFileDb(dataDir)
    const base = '2026-01-01'
    for (let i = 0; i < 17; i += 1) {
      const date = addDaysStr(base, i)
      await runBackup(db, dataDir, { date })
    }
    const listed = listBackups(dataDir)
    expect(listed.length).toBe(14)
    const names = new Set(listed.map((f) => f.name))
    for (let i = 0; i < 3; i += 1) {
      const oldName = `teamvault-${compact(addDaysStr(base, i))}.sqlite`
      expect(names.has(oldName)).toBe(false)
      expect(existsSync(join(backupDirOf(dataDir), oldName))).toBe(false)
    }
    for (let i = 3; i < 17; i += 1) {
      const keepName = `teamvault-${compact(addDaysStr(base, i))}.sqlite`
      expect(names.has(keepName)).toBe(true)
      expect(existsSync(join(backupDirOf(dataDir), keepName))).toBe(true)
    }

    // pruneBackups 返回被删文件列表，且只处理匹配命名的文件
    const oldFake = join(backupDirOf(dataDir), 'teamvault-20200101.sqlite')
    const unrelated = join(backupDirOf(dataDir), 'notes.txt')
    writeFileSync(oldFake, 'old')
    writeFileSync(unrelated, 'keep')
    const deleted = pruneBackups(dataDir, 14)
    expect(deleted).toEqual(['teamvault-20200101.sqlite'])
    expect(existsSync(oldFake)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(listBackups(dataDir).length).toBe(14)
  })
})

// ==================== 6. runBackupIfDue 与 startBackupLoop ====================

describe('backup: 定时门槛、同日防重与循环', () => {
  it('非 3 点不备份；3 点生成一次；同日重复返回 already_backed_up；force 可跨小时', async () => {
    const dataDir = makeTempDir('tv-backup-due')
    const db = makeFileDb(dataDir)

    const outside = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 10, 2, 59, 0).getTime(),
    })
    expect(outside).toEqual({ ran: false, reason: 'outside_hour' })
    expect(listBackups(dataDir)).toEqual([])

    const ran = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 10, 3, 0, 0).getTime(),
    })
    expect(ran.ran).toBe(true)
    expect(ran.file?.name).toBe('teamvault-20260310.sqlite')
    expect(ran.file?.size).toBeGreaterThan(0)
    expect(listBackups(dataDir).length).toBe(1)

    const again = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 10, 3, 10, 0).getTime(),
    })
    expect(again.ran).toBe(false)
    expect(again.reason).toBe('already_backed_up')
    expect(listBackups(dataDir).length).toBe(1)

    // force 跳过小时限制，但同一天已有备份仍返回 already_backed_up
    const forceSameDay = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 10, 10, 0, 0).getTime(),
      force: true,
    })
    expect(forceSameDay.ran).toBe(false)
    expect(forceSameDay.reason).toBe('already_backed_up')

    // 次日 force 在非 3 点也强制生成
    const forceNextDay = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 11, 10, 0, 0).getTime(),
      force: true,
    })
    expect(forceNextDay.ran).toBe(true)
    expect(forceNextDay.file?.name).toBe('teamvault-20260311.sqlite')
    expect(listBackups(dataDir).length).toBe(2)

    // hour 显式覆盖
    const hourOverride = await runBackupIfDue(db, dataDir, {
      nowMs: new Date(2026, 2, 12, 22, 0, 0).getTime(),
      hour: 3,
    })
    expect(hourOverride.ran).toBe(true)
    expect(hourOverride.file?.name).toBe('teamvault-20260312.sqlite')
  })

  it('startBackupLoop 返回 stop 函数，stop 后不再自动备份', async () => {
    const dataDir = makeTempDir('tv-backup-loop')
    const db = makeFileDb(dataDir)
    const todayName = `teamvault-${compact(localToday())}.sqlite`
    const todayPath = join(backupDirOf(dataDir), todayName)

    const stop = startBackupLoop(db, dataDir, { intervalMs: 25, hour: 3 })
    expect(typeof stop).toBe('function')
    await waitFor(() => existsSync(todayPath))
    stop()
    await delay(30)
    // 删除当日备份，若循环未停会很快重新生成
    unlinkSync(todayPath)
    expect(existsSync(todayPath)).toBe(false)
    await delay(180)
    expect(existsSync(todayPath)).toBe(false)
  })
})
