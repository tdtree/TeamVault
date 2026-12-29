import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { executeTool } from '../src/ai/chat-router.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { confirmDraft } from '../src/ledger/drafts.js'
import { listAllTags } from '../src/ledger/file-tagger.js'
import { buildReminderData, buildReminderText } from '../src/ops/reminder.js'
import { createApp } from '../src/server/http.js'
import { renderAppHtml } from '../src/ui/index.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-sector-reports-'))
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

afterAll(async () => {
  for (const s of servers) {
    try {
      await s.close()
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

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function addDaysStr(base: string, days: number): string {
  const [y, m, d] = base.split('-').map(Number) as [number, number, number]
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`
}

async function setupEnv() {
  const dataDir = makeTempDir()
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)

  const pwdHash = await hashPassword('Passw0rd!Test')
  const now = Date.now()
  const adminId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('admin', '管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
      )
      .run(pwdHash, now).lastInsertRowid,
  )
  const memberId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('designer', '设计师小王', ?, 0, 0, 0, 0, 0, 1, 0, ?)`,
      )
      .run(pwdHash, now).lastInsertRowid,
  )

  const designDept = db.prepare(`SELECT id FROM departments WHERE code = 'design'`).get() as { id: number }
  const financeDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }

  // 仅授权 designer 访问设计部（写权限），无财务权限
  db.prepare(
    `INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`,
  ).run(memberId, designDept.id)

  const adminToken = createSession(db, adminId).token
  const memberToken = createSession(db, memberId).token

  const { server } = createApp({ db, dataDir })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push({
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  })
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  async function req(method: string, path: string, token: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = (await res.json()) as any
    return { status: res.status, json }
  }

  return {
    db,
    dataDir,
    adminId,
    memberId,
    designDeptId: designDept.id,
    financeDeptId: financeDept.id,
    adminToken,
    memberToken,
    req,
  }
}

describe('sector reports, deposits, project tracks & KB sync', () => {
  it('预置兼容性：BUILTIN_FILE_TAGS 保持 21 项不变，且新表已建好', async () => {
    const { db } = await setupEnv()
    expect(listAllTags(db).length).toBe(21)
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('contract_deposits','project_tracks','project_changes')`)
      .all() as Array<{ name: string }>
    expect(tables.map((t) => t.name).sort()).toEqual(['contract_deposits', 'project_changes', 'project_tracks'])
  })

  it('保证金完整生命周期：创建、逾期预警、部分退回、全额退回、工作簿与提醒联动', async () => {
    const { db, adminToken, req } = await setupEnv()
    const today = localToday()
    const pastDue = addDaysStr(today, -10)
    const futureDue = addDaysStr(today, 30)

    // 创建关联正式合同
    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES ('HT-DEP-01', '华东建工', '星河大厦幕墙工程', '我司总部', 500000, '2026-01-10', 'active', '', '', '', 'admin', ?)`,
        )
        .run(Date.now()).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, trigger_condition, status, last_reminded_date, note, created_at)
       VALUES (?, '首付款', 150000, ?, '', 'paid', '', '', ?),
              (?, '验收款', 350000, ?, '', 'pending', '', '', ?)`,
    ).run(cid, today, Date.now(), cid, futureDue, Date.now())

    // 1) 新增逾期未退保证金
    const create1 = await req('POST', '/api/deposits', adminToken, {
      contract_id: cid,
      deposit_type: '履约保证金',
      project_name: '星河大厦幕墙工程',
      payee_name: '华东建工',
      paid_amount: 50000,
      paid_date: addDaysStr(today, -60),
      expected_return_date: pastDue,
      return_condition: '竣工验收后30日内',
    })
    expect(create1.status).toBe(200)
    expect(create1.json.data.status).toBe('unreturned')
    expect(create1.json.data.unreturned_amount).toBe(50000)
    expect(create1.json.data.is_overdue).toBe(true)
    expect(create1.json.data.overdue_days).toBe(10)
    const depId = create1.json.data.id

    // 2) 检查每日提醒包含超期未退保证金
    const remData = buildReminderData(db, today)
    expect(remData.overdueDeposits?.length).toBe(1)
    expect(remData.totalAlerts).toBeGreaterThanOrEqual(1)
    const remText = buildReminderText(remData)
    expect(remText.markdown).toContain('超期未退回保证金')
    expect(remText.markdown).toContain('星河大厦幕墙工程')

    // 3) 检查合同工作簿联动汇总
    const wb = await req('GET', '/api/contracts/workbook', adminToken)
    expect(wb.status).toBe(200)
    expect(wb.json.data.deposits.length).toBe(1)
    expect(wb.json.data.kpis.deposit_paid).toBe(50000)
    expect(wb.json.data.kpis.deposit_unreturned).toBe(50000)
    expect(wb.json.data.kpis.deposit_overdue_count).toBe(1)
    const row = wb.json.data.summary.find((r: any) => r.id === cid)
    expect(row.deposit_paid).toBe(50000)
    expect(row.deposit_unreturned).toBe(50000)
    expect(row.milestone_total_count).toBe(2)
    expect(row.milestone_paid_count).toBe(1)
    expect(row.next_milestone_stage).toBe('验收款')

    const detail = await req('GET', `/api/contracts/${cid}/workbook-detail`, adminToken)
    expect(detail.status).toBe(200)
    expect(detail.json.data.deposits.length).toBe(1)

    // 4) 部分退回
    const partRet = await req('POST', `/api/deposits/${depId}/return`, adminToken, {
      returned_amount: 20000,
      returned_date: today,
      return_source_ref: 'nas:1:return-part.pdf',
    })
    expect(partRet.status).toBe(200)
    expect(partRet.json.data.status).toBe('partial')
    expect(partRet.json.data.unreturned_amount).toBe(30000)
    expect(partRet.json.data.is_overdue).toBe(true)

    // 5) 全额退回（不传 returned_amount 默认全额）
    const fullRet = await req('POST', `/api/deposits/${depId}/return`, adminToken, {
      returned_date: today,
    })
    expect(fullRet.status).toBe(200)
    expect(fullRet.json.data.status).toBe('returned')
    expect(fullRet.json.data.unreturned_amount).toBe(0)
    expect(fullRet.json.data.is_overdue).toBe(false)

    // 6) KPI 校验
    const listAfter = await req('GET', '/api/deposits', adminToken)
    expect(listAfter.json.data.kpis.total_returned).toBe(50000)
    expect(listAfter.json.data.kpis.total_unreturned).toBe(0)
    expect(listAfter.json.data.kpis.overdue_count).toBe(0)
  })

  it('项目持续跟进 + 多次变更自动编号 + 内部排期与外部分包融合', async () => {
    const { db, adminToken, designDeptId, req } = await setupEnv()
    const now = Date.now()

    // 建合同 + 委外分包 + 内部排期任务
    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES ('HT-PROJ-01', '滨海城投', '滨海科技园二期', '我司总部', 800000, '2026-02-01', 'active', '', '', '', 'admin', ?)`,
        )
        .run(now).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, contract_source_ref, invoice_source_ref, note, created_by, created_at, updated_at)
       VALUES (?, '宏图机电事务所', '机电深化', 120000, 30000, 60000, 'active', '', '', '', 'admin', ?, ?)`,
    ).run(cid, now, now)
    db.prepare(
      `INSERT INTO design_tasks (department_id, project_name, task_title, assignee, discipline, start_date, end_date, load_status, nas_ref, note, created_by, created_at, updated_at)
       VALUES (?, '滨海科技园二期', '幕墙节点设计', '李工', '幕墙', '2026-03-01', '2026-04-01', 'busy', '', '', 'admin', ?, ?)`,
    ).run(designDeptId, now, now)

    // 直接用 project_name 登记两次变更，自动建主记录 + 自动编号第1次/第2次变更
    const ch1 = await req('POST', '/api/projects/changes', adminToken, {
      project_name: '滨海科技园二期',
      department_id: designDeptId,
      change_date: '2026-03-15',
      initiator: '甲方变更',
      change_summary: '南立面由玻璃幕墙调整为穿孔铝板',
      impact_schedule: '顺延5天',
      impact_amount: 30000,
    })
    expect(ch1.status).toBe(200)
    expect(ch1.json.data.change_no).toBe('第1次变更')

    const ch2 = await req('POST', '/api/projects/changes', adminToken, {
      project_name: '滨海科技园二期',
      department_id: designDeptId,
      change_date: '2026-03-22',
      initiator: '审图意见',
      change_summary: '补充防雷接地大样与节点详图',
      impact_schedule: '无影响',
      impact_amount: 0,
    })
    expect(ch2.status).toBe(200)
    expect(ch2.json.data.change_no).toBe('第2次变更')

    const tracks = await req('GET', '/api/projects/tracks', adminToken)
    expect(tracks.status).toBe(200)
    const proj = tracks.json.data.find((p: any) => p.project_name === '滨海科技园二期')
    expect(proj).toBeTruthy()
    expect(proj.change_count).toBe(2)
    expect(proj.latest_change_summary).toContain('第2次变更')
    expect(proj.internal_assignees).toContain('李工')
    expect(proj.subcontractors.some((s: string) => s.includes('宏图机电事务所'))).toBe(true)
    expect(proj.contract_amount).toBe(800000)
    expect(proj.subcontract_amount).toBe(120000)

    const detail = await req(
      'GET',
      `/api/projects/tracks/detail?projectName=${encodeURIComponent('滨海科技园二期')}`,
      adminToken,
    )
    expect(detail.status).toBe(200)
    expect(detail.json.data.changes.length).toBe(2)
    expect(detail.json.data.staffing.internalTasks.length).toBe(1)
    expect(detail.json.data.staffing.subcontractors.length).toBe(1)
  })

  it('L2/L3 挂载知识库智能同步报表（幂等不重复 + 保证金严格走草稿箱红线）', async () => {
    const { db, adminToken, designDeptId, financeDeptId, req } = await setupEnv()
    const now = Date.now()
    const spaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, enabled, created_at, department_id)
           VALUES ('nas_proj', '项目挂载盘', '', '', 'both', 1, ?, ?)`,
        )
        .run(now, designDeptId).lastInsertRowid,
    )

    // 1) 设计任务书 / 甲方要求
    db.prepare(
      `INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, ?, 'nas', '云谷中心-设计任务书.md', '项目资料', '云谷中心/云谷中心-设计任务书.md', '2026-03-01', ?, 'hash-task-01', 1, 1, 'system', ?)`,
    ).run(
      spaceId,
      designDeptId,
      `# 云谷中心项目概况\n项目名称：云谷中心\n甲方：云谷科技集团\n负责人：陈总\n\n## 工程概况\n总建筑面积约 3.2 万平米，包含研发办公楼与地下车库。\n\n## 甲方要求\n要求采用低碳节能幕墙体系，工期 90 天内完成施工图审查。\n`,
      now,
    )

    // 2) 第1次与第2次设计变更单
    db.prepare(
      `INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, ?, 'nas', '云谷中心-第1次变更单.md', '设计变更', '云谷中心/变更/第1次变更单.md', '2026-03-10', ?, 'hash-chg-01', 1, 1, 'system', ?)`,
    ).run(
      spaceId,
      designDeptId,
      `项目名称：云谷中心\n日期：2026-03-10\n变更内容：取消屋顶玻璃采光顶，改为金属铝镁锰屋面。\n费用影响：-8.5万元\n工期影响：提前3天\n`,
      now,
    )
    db.prepare(
      `INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, ?, 'nas', '云谷中心-第2次变更单.md', '设计变更', '云谷中心/变更/第2次变更单.md', '2026-03-18', ?, 'hash-chg-02', 1, 1, 'system', ?)`,
    ).run(
      spaceId,
      designDeptId,
      `项目名称：云谷中心\n日期：2026-03-18\n变更内容：大堂雨棚增加钢结构拉索并配合审图意见调整排水。\n费用影响：+12万元\n工期影响：顺延7天\n`,
      now,
    )

    // 3) 履约保证金缴纳凭条
    db.prepare(
      `INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, ?, 'nas', '云谷中心-履约保证金缴纳凭条.md', '财务凭证', '云谷中心/云谷中心-履约保证金缴纳凭条.md', '2026-03-05', ?, 'hash-dep-01', 1, 1, 'system', ?)`,
    ).run(
      spaceId,
      financeDeptId,
      `项目名称：云谷中心\n保证金金额：15万元\n收款单位：云谷科技集团\n付款单位：我司设计院\n缴纳日期：2026-03-05\n预计退回日期：2026-12-31\n退回条件：主体竣工验收合格后30日内无息退还\n`,
      now,
    )

    // 第一次同步
    const sync1 = await req('POST', '/api/reports/sync-kb', adminToken, {})
    expect(sync1.status).toBe(200)
    expect(sync1.json.data.scannedDocs).toBe(4)
    expect(sync1.json.data.syncedProjects).toBeGreaterThanOrEqual(1)
    expect(sync1.json.data.syncedChanges).toBe(2)
    expect(sync1.json.data.createdDrafts).toBe(1)

    // 验证保证金未直写正式表，严格进入了 pending_drafts
    expect((db.prepare(`SELECT COUNT(*) AS c FROM contract_deposits`).get() as any).c).toBe(0)
    const depDraft = db
      .prepare(`SELECT * FROM pending_drafts WHERE record_type = 'deposit' AND status = 'pending'`)
      .get() as any
    expect(depDraft).toBeTruthy()
    const depFields = JSON.parse(depDraft.fields_json)
    expect(depFields.project_name).toBe('云谷中心')
    expect(depFields.payee_name).toBe('云谷科技集团')
    expect(depFields.paid_amount).toBe(150000)

    // 第二次重复同步：必须幂等不重复
    const sync2 = await req('POST', '/api/reports/sync-kb', adminToken, {})
    expect(sync2.status).toBe(200)
    expect(sync2.json.data.syncedChanges).toBe(0)
    expect(sync2.json.data.createdDrafts).toBe(0)

    // 人工确认草稿 -> 落入 contract_deposits 并实时出现在 /api/reports/hub
    const confirmed = confirmDraft(db, depDraft.id, { username: 'admin' })
    expect(confirmed.record_type).toBe('deposit')
    expect((db.prepare(`SELECT COUNT(*) AS c FROM contract_deposits`).get() as any).c).toBe(1)

    const hub = await req('GET', '/api/reports/hub', adminToken)
    expect(hub.status).toBe(200)
    expect(hub.json.data.finance.deposits.length).toBe(1)
    const yg = hub.json.data.projects.items.find((p: any) => p.project_name === '云谷中心')
    expect(yg).toBeTruthy()
    expect(yg.overview).toContain('3.2 万平米')
    expect(yg.client_requirements).toContain('低碳节能幕墙')
    expect(yg.change_count).toBe(2)
  })

  it('权限零感知隔离：无财务权限用户隐藏财务板块/保证金/合同金额，未授权部门不泄露', async () => {
    const { db, memberToken, designDeptId, financeDeptId, req } = await setupEnv()
    const now = Date.now()

    // 插入财务部专属合同 + 保证金 + 财务部专属项目
    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES ('HT-SEC-01', '机密客户', '设计公开项目', '我司总部', 999999, '2026-03-01', 'active', '', '', '', 'admin', ?)`,
        )
        .run(now).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, contract_source_ref, invoice_source_ref, note, created_by, created_at, updated_at)
       VALUES (?, '外部结构顾问', '结构', 88000, 0, 0, 'active', '', '', '', 'admin', ?, ?)`,
    ).run(cid, now, now)
    db.prepare(
      `INSERT INTO contract_deposits (contract_id, department_id, deposit_type, project_name, payee_name, paid_amount, status, created_by, created_at, updated_at)
       VALUES (?, ?, '履约保证金', '设计公开项目', '机密客户', 50000, 'unreturned', 'admin', ?, ?)`,
    ).run(cid, financeDeptId, now, now)

    db.prepare(
      `INSERT INTO project_tracks (department_id, project_name, stage, progress_pct, status, created_by, created_at, updated_at)
       VALUES (?, '设计公开项目', '施工图', 60, 'active', 'admin', ?, ?),
              (?, '财务机密项目', '审计', 80, 'active', 'admin', ?, ?)`,
    ).run(designDeptId, now, now, financeDeptId, now, now)

    // 无财务权限用户访问保证金接口 -> 403
    const depRes = await req('GET', '/api/deposits', memberToken)
    expect(depRes.status).toBe(403)

    // 访问报表中心 -> finance 为 null，看不到财务机密项目，公开项目行上无任何敏感金额
    const hubRes = await req('GET', '/api/reports/hub', memberToken)
    expect(hubRes.status).toBe(200)
    expect(hubRes.json.data.finance).toBeNull()
    expect(hubRes.json.data.permissions.canViewFinance).toBe(false)

    const projNames = hubRes.json.data.projects.items.map((p: any) => p.project_name)
    expect(projNames).toContain('设计公开项目')
    expect(projNames).not.toContain('财务机密项目')

    const pubProj = hubRes.json.data.projects.items.find((p: any) => p.project_name === '设计公开项目')
    expect(pubProj.contract_amount).toBeUndefined()
    expect(pubProj.paid_amount).toBeUndefined()
    expect(pubProj.subcontract_amount).toBeUndefined()

    // 人员安排列表中的分包行也不能包含金额
    const subStaff = hubRes.json.data.projects.staffing.find((s: any) => s.kind === 'subcontract')
    if (subStaff) {
      expect(subStaff.subcontract_amount).toBeUndefined()
      expect(subStaff.invoiced_amount).toBeUndefined()
    }
  })

  it('前端高密度在线报表契约（去资料看板、去报表下载按钮、超长字号自适应）与对话工具联动', async () => {
    // 1) 验证 dept-board.ts 已移除，且前端 SSR 不再包含资料看板或报表导出 CSV 按钮
    expect(existsSync(join(process.cwd(), 'src', 'ui', 'views', 'dept-board.ts'))).toBe(false)
    const html = renderAppHtml()
    expect(html).not.toContain('资料看板')
    expect(html).not.toContain('可下载台账表')
    expect(html).not.toContain('导出 CSV')
    expect(html).toContain('#/reports')
    expect(html).toContain('业务板块报表')
    expect(html).toContain('部门实时报表')
    expect(html).toContain('TV.fitTextHtml')
    expect(html).toContain('.tv-fit-sm')
    expect(html).toContain('.tv-fit-xs')
    expect(html).toContain('/api/reports/hub')
    expect(html).toContain('/api/reports/sync-kb')
    expect(html).toContain('/api/deposits')
    expect(html).toContain('/api/projects/tracks')
    expect(html).toContain('/api/projects/changes')

    // 2) 验证虚拟项目 Upsert 与对话白名单工具 search_deposits / search_project_tracks
    const { db, adminId, memberId, adminToken, designDeptId, req } = await setupEnv()
    const upsert1 = await req('POST', '/api/projects/tracks', adminToken, {
      project_name: '高新智慧总部园区二期幕墙深化项目',
      department_id: designDeptId,
      client_name: '高新开发集团',
      stage: '初设',
      progress_pct: 35,
      overview: '高层塔楼及裙房外立面',
    })
    expect(upsert1.status).toBe(200)
    const upsert2 = await req('POST', '/api/projects/tracks', adminToken, {
      project_name: '高新智慧总部园区二期幕墙深化项目',
      progress_pct: 75,
      client_requirements: '必须满足超低能耗建筑传热系数指标',
    })
    expect(upsert2.status).toBe(200)
    expect(upsert2.json.data.id).toBe(upsert1.json.data.id)
    expect(upsert2.json.data.progress_pct).toBe(75)
    expect(upsert2.json.data.overview).toBe('高层塔楼及裙房外立面')

    await req('POST', '/api/deposits', adminToken, {
      deposit_type: '投标保证金',
      project_name: '高新智慧总部园区二期幕墙深化项目',
      payee_name: '高新公共资源中心',
      paid_amount: 80000,
      paid_date: '2026-02-01',
    })

    const adminUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(adminId) as any
    const memberUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(memberId) as any

    const depToolOk = await executeTool(db, adminUser, 'search_deposits', { onlyUnreturned: true })
    expect(depToolOk.ok).toBe(true)
    expect(depToolOk.data.items.length).toBe(1)

    const depToolDenied = await executeTool(db, memberUser, 'search_deposits', {})
    expect(depToolDenied.ok).toBe(false)

    const projToolOk = await executeTool(db, memberUser, 'search_project_tracks', { search: '高新智慧' })
    expect(projToolOk.ok).toBe(true)
    expect(projToolOk.data.items.length).toBe(1)
  })

  it('Phase 2: scanSpace 零点击自动分部门同步（both 生成合同/分包/保证金草稿，kb_only 零草稿）+ 合同节点入库', async () => {
    const { db, adminToken, req } = await setupEnv()
    const now = Date.now()
    const bothDir = makeTempDir()
    const kbOnlyDir = makeTempDir()

    const projDir = join(bothDir, '星耀广场')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(
      join(projDir, '星耀广场-设计任务书.md'),
      `# 星耀广场项目概况\n项目名称：星耀广场\n甲方：星耀置业\n负责人：林总\n\n## 工程概况\n商业综合体幕墙与机电一体化设计。\n\n## 甲方要求\n注重夜间泛光照明与绿色节能。\n`,
      'utf8',
    )
    writeFileSync(
      join(projDir, '星耀广场-第1次变更单.md'),
      `项目名称：星耀广场\n日期：2026-04-02\n变更内容：塔楼冠部增加景观铝格栅。\n费用影响：+5万元\n工期影响：顺延4天\n`,
      'utf8',
    )
    writeFileSync(
      join(projDir, '星耀广场-设计合同.md'),
      `合同编号：HT-XY-2026\n项目名称：星耀广场\n甲方：星耀置业\n乙方：我司设计院\n合同金额：100万元\n签订日期：2026-03-01\n付款节点：\n- 首付款：30%（合同签订后7日内）\n- 验收款：70%（施工图审查通过后）\n`,
      'utf8',
    )
    writeFileSync(
      join(projDir, '星耀广场-委外分包合同.md'),
      `项目名称：星耀广场\n分包单位：光影泛光工作室\n专业：照明深化\n分包金额：20万元\n已付金额：5万元\n已收票：10万元\n`,
      'utf8',
    )
    writeFileSync(
      join(projDir, '星耀广场-履约保证金.md'),
      `项目名称：星耀广场\n收款单位：星耀置业\n保证金金额：10万元\n缴纳日期：2026-03-02\n预计退回日期：2026-12-30\n`,
      'utf8',
    )

    const kbProjDir = join(kbOnlyDir, '青山学校')
    mkdirSync(kbProjDir, { recursive: true })
    writeFileSync(
      join(kbProjDir, '青山学校-项目概况.md'),
      `# 青山学校项目概况\n项目名称：青山学校\n甲方：区教育局\n\n## 工程概况\n新建小学教学楼与运动场。\n`,
      'utf8',
    )
    writeFileSync(
      join(kbProjDir, '青山学校-设计合同.md'),
      `合同编号：HT-QS-2026\n项目名称：青山学校\n甲方：区教育局\n乙方：我司设计院\n合同金额：60万元\n`,
      'utf8',
    )

    const bothSpaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, enabled, created_at)
           VALUES ('nas_both', '总公司资料盘', ?, '', 'both', 'text_only', 1, ?)`,
        )
        .run(bothDir, now).lastInsertRowid,
    )
    const kbOnlySpaceId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, enabled, created_at)
           VALUES ('nas_kbonly', '只读知识盘', ?, '', 'kb_only', 'text_only', 1, ?)`,
        )
        .run(kbOnlyDir, now).lastInsertRowid,
    )

    // 触发真实 scanSpace（不手动调用 /api/reports/sync-kb）
    const scanBoth = await scanSpace(db, bothSpaceId)
    expect(scanBoth.indexed).toBe(5)

    const xyTrack = db.prepare(`SELECT * FROM project_tracks WHERE project_name = '星耀广场'`).get() as any
    expect(xyTrack).toBeTruthy()
    expect(xyTrack.overview).toContain('商业综合体')
    expect(xyTrack.department_id).toBeTruthy()
    const xyChanges = db.prepare(`SELECT * FROM project_changes WHERE project_id = ?`).all(xyTrack.id) as any[]
    expect(xyChanges.length).toBe(1)

    const draftTypes = (
      db
        .prepare(`SELECT record_type FROM pending_drafts WHERE space_id = ? AND status = 'pending'`)
        .all(bothSpaceId) as Array<{ record_type: string }>
    )
      .map((r) => r.record_type)
      .sort()
    expect(draftTypes).toEqual(['contract', 'deposit', 'subcontract'])

    const contractDraft = db
      .prepare(`SELECT * FROM pending_drafts WHERE space_id = ? AND record_type = 'contract'`)
      .get(bothSpaceId) as any
    const confirmedContract = confirmDraft(db, contractDraft.id, { username: 'admin' })
    const msRows = db
      .prepare(`SELECT stage_name, ratio_pct, planned_amount FROM contract_milestones WHERE contract_id = ? ORDER BY id ASC`)
      .all(confirmedContract.record_id) as any[]
    expect(msRows.length).toBe(2)
    expect(msRows[0].stage_name).toBe('首付款')
    expect(msRows[0].planned_amount).toBe(300000)
    expect(msRows[1].stage_name).toBe('验收款')
    expect(msRows[1].planned_amount).toBe(700000)

    const scanKb = await scanSpace(db, kbOnlySpaceId)
    expect(scanKb.indexed).toBe(2)
    const qsTrack = db.prepare(`SELECT * FROM project_tracks WHERE project_name = '青山学校'`).get() as any
    expect(qsTrack).toBeTruthy()
    const kbDraftCount = (
      db.prepare(`SELECT COUNT(*) AS c FROM pending_drafts WHERE space_id = ?`).get(kbOnlySpaceId) as any
    ).c
    expect(kbDraftCount).toBe(0)

    const hub = await req('GET', '/api/reports/hub', adminToken)
    expect(hub.status).toBe(200)
    const finCard = hub.json.data.departments.find((d: any) => d.code === 'finance')
    expect(finCard.targetTab).toBe('fin_contracts')
    expect(finCard.metrics.length).toBeGreaterThanOrEqual(3)
    const designCard = hub.json.data.departments.find((d: any) => d.code === 'design')
    expect(designCard.targetTab).toBe('proj_tracks')
    expect(designCard.metrics.some((m: any) => m.label === '跟进项目')).toBe(true)
  })

  it('Phase 2: /api/reports/version 版本戳推进 + /api/alerts/summary 超期保证金与权限隔离', async () => {
    const { adminToken, memberToken, req } = await setupEnv()
    const today = localToday()

    const v1 = await req('GET', '/api/reports/version', adminToken)
    expect(v1.status).toBe(200)
    expect(typeof v1.json.data.version).toBe('string')

    await req('POST', '/api/deposits', adminToken, {
      deposit_type: '履约保证金',
      project_name: '版本戳测试项目',
      payee_name: '测试业主',
      paid_amount: 80000,
      paid_date: addDaysStr(today, -30),
      expected_return_date: addDaysStr(today, -5),
    })

    const v2 = await req('GET', '/api/reports/version', adminToken)
    expect(v2.status).toBe(200)
    expect(v2.json.data.version).not.toBe(v1.json.data.version)

    const adminAlerts = await req('GET', `/api/alerts/summary?today=${today}`, adminToken)
    expect(adminAlerts.status).toBe(200)
    expect(adminAlerts.json.data.categories.overdueDeposits.length).toBe(1)
    expect(adminAlerts.json.data.categories.overdueDeposits[0].unreturned_amount).toBe(80000)
    expect(adminAlerts.json.data.totalAlerts).toBe(1)

    const memberAlerts = await req('GET', `/api/alerts/summary?today=${today}`, memberToken)
    expect(memberAlerts.status).toBe(200)
    expect(memberAlerts.json.data.categories.overdueDeposits).toEqual([])
    expect(memberAlerts.json.data.totalAlerts).toBe(0)
  })
})
