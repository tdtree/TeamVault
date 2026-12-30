import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Server[] = []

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

afterAll(async () => {
  for (const s of servers) {
    try {
      await new Promise<void>((r) => s.close(() => r()))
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
  for (const dir of tempDirs) removeTempDir(dir)
})

function makeUser(
  db: Db,
  username: string,
  opts: { isAdmin?: number; canViewFinance?: number; canEditLedger?: number; canDownload?: number } = {},
): number {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
         can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', ?, ?, 0, ?, 1, ?, 1, 0, 1000)`,
    )
    .run(
      username,
      username,
      opts.isAdmin ?? 0,
      opts.canViewFinance ?? 0,
      opts.canEditLedger ?? 1,
      opts.canDownload ?? 0,
    )
  return Number(info.lastInsertRowid)
}

async function setupWorld() {
  const dataDir = makeTempDir('tv-phase2')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const adminId = makeUser(db, 'p2_admin', { isAdmin: 1, canViewFinance: 1 })
  const finId = makeUser(db, 'p2_fin', { canViewFinance: 1, canEditLedger: 1 })
  const normalId = makeUser(db, 'p2_normal', { canViewFinance: 0, canEditLedger: 1 })
  const zbjyReadId = makeUser(db, 'p2_zbjy_r', { canViewFinance: 0, canEditLedger: 0, canDownload: 1 })
  const zbjyWriteId = makeUser(db, 'p2_zbjy_w', { canViewFinance: 0, canEditLedger: 0 })

  const now = Date.now()
  const zbjyDeptId = Number(
    db
      .prepare(
        `INSERT INTO departments (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
         VALUES ('zbjy', 'ZBJY', 'lock', '高密级私账专区', '["private_ledger","nas_spaces"]', '[]', 'departments/zbjy/MEMORY.md', 50, 1, ?)`,
      )
      .run(now).lastInsertRowid,
  )
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`).run(
    zbjyReadId,
    zbjyDeptId,
  )
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    zbjyWriteId,
    zbjyDeptId,
  )

  const { server } = createApp({ db, dataDir })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const cookie = (id: number) => `${SESSION_COOKIE_NAME}=${createSession(db, id).token}`
  return {
    db,
    base,
    zbjyDeptId,
    adminCookie: cookie(adminId),
    finCookie: cookie(finId),
    normalCookie: cookie(normalId),
    zbjyReadCookie: cookie(zbjyReadId),
    zbjyWriteCookie: cookie(zbjyWriteId),
  }
}

async function reqJson(base: string, method: string, path: string, cookie: string, body?: any) {
  const headers: Record<string, string> = { Cookie: cookie }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, json, text, headers: res.headers }
}

describe('Phase 2 · 合同台账 4-Sheet 联动工作簿与委外分包', () => {
  it('四表联动汇总合同/节点/销项发票/委外分包，且非财务用户 403', async () => {
    const w = await setupWorld()
    const cRes = await reqJson(w.base, 'POST', '/api/contracts', w.finCookie, {
      contract_no: 'HT-P2-001',
      customer_name: '城建集团',
      project_name: '市政桥梁设计',
      signing_entity: '总公司',
      total_amount: 100000,
      sign_date: '2026-12-01',
    })
    expect(cRes.status).toBe(200)
    const cid = Number(cRes.json.data.id)

    const msRes = await reqJson(w.base, 'POST', `/api/contracts/${cid}/milestones`, w.finCookie, {
      stage_name: '定金',
      ratio_pct: 30,
      planned_amount: 30000,
      actual_amount: 30000,
      paid_date: '2026-12-05',
      status: 'paid',
      source_ref: 'nas:1:回单/定金.pdf',
    })
    expect(msRes.status).toBe(200)
    expect(msRes.json.data.ratio_pct).toBe(30)
    expect(msRes.json.data.source_ref).toBe('nas:1:回单/定金.pdf')

    expect(
      (
        await reqJson(w.base, 'POST', '/api/payments', w.finCookie, {
          contract_id: cid,
          payer_name: '城建集团',
          amount: 30000,
          pay_date: '2026-12-05',
        })
      ).status,
    ).toBe(200)

    const inv1 = await reqJson(w.base, 'POST', '/api/invoices', w.finCookie, {
      contract_id: cid,
      invoice_no: 'FP-P2-01',
      buyer_name: '城建集团',
      amount: 50000,
      issue_date: '2026-12-06',
      invoice_type: '增值税专票',
      tax_rate: '6%',
    })
    expect(inv1.status).toBe(200)
    expect(inv1.json.data.invoice_type).toBe('增值税专票')
    expect(inv1.json.data.tax_rate).toBe('6%')

    const inv2 = await reqJson(w.base, 'POST', '/api/invoices', w.finCookie, {
      contract_id: cid,
      invoice_no: 'FP-P2-02',
      buyer_name: '城建集团',
      amount: 20000,
      issue_date: '2026-12-07',
    })
    await reqJson(w.base, 'POST', `/api/invoices/${inv2.json.data.id}/status`, w.finCookie, {
      status: 'voided',
    })

    const subRes = await reqJson(w.base, 'POST', '/api/subcontracts', w.finCookie, {
      contract_id: cid,
      vendor_name: '华科结构事务所',
      specialty: '结构计算',
      subcontract_amount: 25000,
      paid_amount: 10000,
      invoiced_amount: 15000,
      contract_source_ref: 'nas:1:分包/华科.pdf',
    })
    expect(subRes.status).toBe(200)
    expect(subRes.json.data.missing_invoice_amount).toBe(10000)
    const subId = Number(subRes.json.data.id)

    expect((await reqJson(w.base, 'GET', '/api/contracts/workbook', w.normalCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'GET', '/api/subcontracts', w.normalCookie)).status).toBe(403)

    const wb = await reqJson(w.base, 'GET', '/api/contracts/workbook', w.finCookie)
    expect(wb.status).toBe(200)
    const s = wb.json.data.summary[0]
    expect(s.total_amount).toBe(100000)
    expect(s.paid_amount).toBe(30000)
    expect(s.unpaid_amount).toBe(70000)
    expect(s.invoiced_amount).toBe(50000)
    expect(s.subcontract_amount).toBe(25000)
    expect(s.missing_input_invoice).toBe(10000)
    expect(wb.json.data.milestones).toHaveLength(1)
    expect(wb.json.data.invoices).toHaveLength(2)
    expect(wb.json.data.subcontracts).toHaveLength(1)

    const detail = await reqJson(w.base, 'GET', `/api/contracts/${cid}/workbook-detail`, w.finCookie)
    expect(detail.status).toBe(200)
    expect(detail.json.data.subcontracts).toHaveLength(1)
    expect(detail.json.data.contract.subcontract_amount).toBe(25000)

    const upd = await reqJson(w.base, 'PUT', `/api/subcontracts/${subId}`, w.finCookie, {
      invoiced_amount: 25000,
    })
    expect(upd.status).toBe(200)
    expect(upd.json.data.missing_invoice_amount).toBe(0)
    expect((await reqJson(w.base, 'DELETE', `/api/subcontracts/${subId}`, w.finCookie)).status).toBe(200)
  })
})

describe('Phase 2 · ZBJY 私账记账工作簿（高密级独立白名单隔离）', () => {
  it('常规财务与普通成员均 403；只读成员禁写；白名单读写成员准确汇总且审计脱敏', async () => {
    const w = await setupWorld()
    const baseUrl = `/api/departments/${w.zbjyDeptId}/private-ledger`

    expect((await reqJson(w.base, 'GET', baseUrl, w.finCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'GET', `${baseUrl}/export.csv`, w.finCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'POST', baseUrl, w.finCookie, { entry_date: '2026-12-01', direction: 'in', amount: 100 })).status).toBe(403)
    expect((await reqJson(w.base, 'GET', baseUrl, w.normalCookie)).status).toBe(403)

    expect((await reqJson(w.base, 'GET', baseUrl, w.zbjyReadCookie)).status).toBe(200)
    expect(
      (await reqJson(w.base, 'POST', baseUrl, w.zbjyReadCookie, { entry_date: '2026-12-01', direction: 'in', amount: 100 })).status,
    ).toBe(403)

    const e1 = await reqJson(w.base, 'POST', baseUrl, w.zbjyWriteCookie, {
      entry_date: '2026-12-10',
      direction: 'in',
      account_name: '现金户',
      category: '股东注资',
      amount: 50000,
      counterparty: '张三',
      summary: '机密款项-alpha',
      project_tag: '项目X',
      source_ref: 'nas:9:凭证/a.jpg',
    })
    expect(e1.status).toBe(200)
    const e2 = await reqJson(w.base, 'POST', baseUrl, w.zbjyWriteCookie, {
      entry_date: '2026-12-12',
      direction: 'out',
      account_name: '现金户',
      category: '招待支出',
      amount: 1234.56,
      counterparty: '=CMD|calc',
      summary: '客户餐费',
      project_tag: '项目X',
    })
    expect(e2.status).toBe(200)

    const wb = await reqJson(w.base, 'GET', baseUrl, w.zbjyWriteCookie)
    expect(wb.status).toBe(200)
    expect(wb.json.data.totals.total_in).toBe(50000)
    expect(wb.json.data.totals.total_out).toBe(1234.56)
    expect(wb.json.data.totals.net_balance).toBe(48765.44)
    expect(wb.json.data.accounts[0]).toMatchObject({
      account_name: '现金户',
      total_in: 50000,
      total_out: 1234.56,
      balance: 48765.44,
      entry_count: 2,
    })
    expect(wb.json.data.categories).toHaveLength(2)

    const logs = w.db
      .prepare(`SELECT summary FROM audit_logs WHERE target_type = 'private_ledger_entry'`)
      .all() as Array<{ summary: string }>
    expect(logs.length).toBeGreaterThanOrEqual(2)
    for (const l of logs) {
      expect(l.summary).not.toContain('机密款项-alpha')
      expect(l.summary).not.toContain('50000')
    }

    const csv = await reqJson(w.base, 'GET', `${baseUrl}/export.csv`, w.zbjyReadCookie)
    expect(csv.status).toBe(200)
    expect(csv.text).toContain("'=CMD|calc")

    expect((await reqJson(w.base, 'DELETE', `${baseUrl}/${e2.json.data.id}`, w.zbjyWriteCookie)).status).toBe(200)
    const wbAfter = await reqJson(w.base, 'GET', baseUrl, w.zbjyWriteCookie)
    expect(wbAfter.json.data.totals.net_balance).toBe(50000)
  })
})
