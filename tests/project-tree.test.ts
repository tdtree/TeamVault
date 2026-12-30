import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import vm from 'node:vm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { executeTool, handleChatSend } from '../src/ai/chat-router.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import {
  addProjectQuoteEntry,
  findMatchingRecordedProjects,
  getProjectTree,
  listProjectTrees,
} from '../src/ledger/project-tree.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-project-tree-'))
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

async function setupEnv() {
  const dataDir = makeTempDir()
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)

  const pwdHash = await hashPassword('Passw0rd!Test')
  const now = Date.now()
  const insertUser = (
    username: string,
    displayName: string,
    perms: { is_admin: number; can_view_finance: number; can_view_all_quotes: number; can_edit_ledger: number; can_manage_kb: number },
  ) =>
    Number(
      db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
        )
        .run(
          username,
          displayName,
          pwdHash,
          perms.is_admin,
          perms.can_view_finance,
          perms.can_view_all_quotes,
          perms.can_edit_ledger,
          perms.can_manage_kb,
          now,
        ).lastInsertRowid,
    )

  const adminId = insertUser('admin', '管理员', {
    is_admin: 1,
    can_view_finance: 1,
    can_view_all_quotes: 1,
    can_edit_ledger: 1,
    can_manage_kb: 1,
  })
  const salesId = insertUser('sales_a', '业务小张', {
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 0,
    can_edit_ledger: 1,
    can_manage_kb: 0,
  })
  const salesBId = insertUser('sales_b', '业务小李', {
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 0,
    can_edit_ledger: 1,
    can_manage_kb: 0,
  })
  const viewerId = insertUser('viewer', '只读成员', {
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 1,
    can_edit_ledger: 0,
    can_manage_kb: 0,
  })

  const loadUser = (id: number) => db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as any
  const adminUser = loadUser(adminId)
  const salesUser = loadUser(salesId)
  const salesBUser = loadUser(salesBId)
  const viewerUser = loadUser(viewerId)

  const adminToken = createSession(db, adminId).token
  const salesToken = createSession(db, salesId).token
  const viewerToken = createSession(db, viewerId).token

  const { server } = createApp({ db, dataDir })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) })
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
    adminUser,
    salesUser,
    salesBUser,
    viewerUser,
    adminToken,
    salesToken,
    viewerToken,
    req,
  }
}

describe('project-tree · 多分包多轮报价与成交价聚合', () => {
  it('支持同项目多分包人员多轮修订、甲方多轮报价、最终成交价独占与毛利计算', async () => {
    const { db, adminUser } = await setupEnv()
    const t0 = 1_700_000_000_000

    // 甲方报价 R1 -> 修订 R2 -> 最终成交 R3
    const c1 = addProjectQuoteEntry(
      db,
      { project_name: '锦江中心幕墙改造', side: 'client', kind: 'quote', party_name: '锦江建设', amount: 350000, cycle_days: 45, tax_note: '含税6%', note: '初报' },
      'admin',
      t0,
    )
    const c2 = addProjectQuoteEntry(
      db,
      { project_id: c1.project_id, side: 'client', kind: 'revision', party_name: '锦江建设', amount: 320000, cycle_days: 40, note: '让利二轮' },
      'admin',
      t0 + 1000,
    )
    const c3 = addProjectQuoteEntry(
      db,
      { project_id: c1.project_id, side: 'client', kind: 'final_deal', party_name: '锦江建设', amount: 300000, cycle_days: 40, note: '甲方敲定' },
      'admin',
      t0 + 2000,
    )
    expect(c1.round_no).toBe(1)
    expect(c2.round_no).toBe(2)
    expect(c3.round_no).toBe(3)
    expect(c3.parent_entry_id).toBe(c2.id)

    // 分包张三 R1 -> R2 降价改周期
    const s1 = addProjectQuoteEntry(
      db,
      { project_id: c1.project_id, side: 'subcontract', kind: 'quote', party_name: '张三', specialty: '结构', amount: 120000, cycle_days: 15, note: '初报' },
      'admin',
      t0 + 3000,
    )
    const s2 = addProjectQuoteEntry(
      db,
      { project_id: c1.project_id, side: 'subcontract', kind: 'revision', party_name: '张三', specialty: '结构', amount: 105000, cycle_days: 20, note: '议价降价' },
      'admin',
      t0 + 4000,
    )
    // 分包李四 R1
    addProjectQuoteEntry(
      db,
      { project_id: c1.project_id, side: 'subcontract', kind: 'quote', party_name: '李四', specialty: '机电', amount: 80000, cycle_days: 10, note: '电气节点' },
      'admin',
      t0 + 5000,
    )
    expect(s2.parent_entry_id).toBe(s1.id)

    const tree = getProjectTree(db, adminUser, { projectId: c1.project_id })
    expect(tree).toBeTruthy()
    expect(tree!.latest_client_quote).toBe(300000)
    expect(tree!.final_deal_amount).toBe(300000)
    expect(tree!.final_deal_source).toBe('entry')
    expect(tree!.client_quotes.map((x) => x.display_round)).toEqual(['R1', 'R2', 'R3'])
    expect(tree!.client_quotes[1].diff_prev).toBe(-30000)
    expect(tree!.client_quotes[2].diff_prev).toBe(-20000)
    expect(tree!.client_quotes[2].is_final).toBe(true)

    expect(tree!.vendor_count).toBe(2)
    expect(tree!.subcontract_total).toBe(185000)
    expect(tree!.margin).toBe(115000)
    expect(tree!.revision_count).toBe(6)
    const zhang = tree!.subcontract_groups.find((g) => g.party_name === '张三')!
    expect(zhang.round_count).toBe(2)
    expect(zhang.effective_amount).toBe(105000)
    expect(zhang.diff_prev).toBe(-15000)
    expect(zhang.cycle_label).toBe('20天')
  })

  it('只读投影现有 quotes、contracts 与 contract_subcontracts，零数据丢失', async () => {
    const { db, adminUser } = await setupEnv()
    const now = Date.now()
    db.prepare(
      `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
       VALUES ('华东地产', '星河大厦二期', 500000, '含税', '2026-10-01', 'admin', 'chat:1', 'fp-1', '首轮报价', 'admin', ?)`,
    ).run(now)
    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES ('HT-PT-01', '华东地产', '星河大厦二期', '我司', 460000, '2026-10-15', 'active', '', '', '', 'admin', ?)`,
        )
        .run(now + 1000).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, contract_source_ref, invoice_source_ref, note, created_by, created_at, updated_at)
       VALUES (?, '王五工作室', '建筑方案', 150000, 50000, 50000, 'active', '', '', '原分包记录', 'admin', ?, ?)`,
    ).run(cid, now + 2000, now + 2000)

    const summaries = listProjectTrees(db, adminUser)
    const hit = summaries.find((s) => s.project_name === '星河大厦二期')
    expect(hit).toBeTruthy()
    expect(hit!.final_deal_amount).toBe(460000)
    expect(hit!.final_deal_source).toBe('contract')
    expect(hit!.subcontract_total).toBe(150000)
    expect(hit!.margin).toBe(310000)

    const detail = getProjectTree(db, adminUser, { projectName: '星河大厦二期' })!
    expect(detail.client_quotes.some((q) => q.origin === 'quote' && q.amount === 500000)).toBe(true)
    expect(detail.client_quotes.some((q) => q.origin === 'contract' && q.amount === 460000)).toBe(true)
    expect(detail.subcontract_groups[0].items[0].origin).toBe('subcontract')
    expect(detail.subcontract_groups[0].items[0].editable).toBe(false)
  })
})

describe('project-tree · 对话匹配刚记录项目与报价树工具', () => {
  it('「<项目名> 把甲方最终价格记录进去」优先命中刚记录的 quotes/pending_drafts，不误搜 NAS 文件', async () => {
    const { db, adminUser, dataDir } = await setupEnv()
    const now = Date.now()
    // 放一篇无关的挂载知识库文档，验证绝不会落入 search_kb
    const sp = db.prepare(`SELECT id FROM mount_spaces LIMIT 1`).get() as { id: number }
    db.prepare(
      `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, NULL, '挂载旧项目A', '通用', 'nas:1:挂载旧项目A.pdf', '2025-01-01', '挂载旧项目A 报价 999万', 'hash-a', 0, 1, 'admin', ?)`,
    ).run(sp.id, now)

    // 仅在 quotes 与 pending_drafts 中刚记录的新项目（无 project_tracks 行、无 NAS 文档）
    db.prepare(
      `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
       VALUES ('成都城投', '云栖科技园幕墙项目', 280000, '含税', '2026-12-29', 'admin', 'chat:2', 'fp-yq', '报给甲方', 'admin', ?)`,
    ).run(now)
    db.prepare(
      `INSERT INTO pending_drafts (source_origin, space_id, source_ref, file_hash, business_fp, duplicate_warning, record_type, summary, fields_json, candidates_json, suggested_contract_id, confidence, status, confirmed_record_id, created_by, created_at, resolved_at)
       VALUES ('chat', NULL, 'chat:3', '', '', '', 'subcontract', '云栖科技园分包', ?, '[]', NULL, 0.9, 'pending', NULL, 'admin', ?, NULL)`,
    ).run(JSON.stringify({ project_name: '云栖科技园幕墙项目', vendor_name: '赵六', subcontract_amount: 90000 }), now + 100)

    const matched = findMatchingRecordedProjects(db, '云栖科技园幕墙项目 把甲方最终价格记录进去', adminUser)
    expect(matched.length).toBeGreaterThanOrEqual(1)
    expect(matched[0].project_name).toBe('云栖科技园幕墙项目')
    expect(matched[0].sources).toEqual(expect.arrayContaining(['quote', 'pending_draft']))

    // 模拟 LLM 错误地把它路由到 search_kb —— 依然被优先拦截并匹配到刚记录项目
    const fakeMisrouteLlm = {
      isConfigured: () => true,
      chat: async () => JSON.stringify({ intent: 'query', tool: 'search_kb', args: { query: '云栖科技园幕墙项目' } }),
      chatStream: async () => '不应调用知识库回答',
    }

    // 第 1 轮：未带金额，应命中云栖科技园并提示补充金额（而非翻挂载项目）
    const r1 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeMisrouteLlm as any,
      message: '云栖科技园幕墙项目 把甲方最终价格记录进去',
    })
    expect(r1.reply).toContain('云栖科技园幕墙项目')
    expect(r1.reply).not.toContain('挂载旧项目A')
    expect(r1.reply).not.toContain('未在已授权的知识库')
    expect(r1.cards.some((c: any) => c.type === 'project_quote_confirm')).toBe(true)
    expect(r1.pending_draft?.draft_type).toBe('project_quote_entry')
    expect(r1.pending_draft?.status).toBe('draft_needs_info')

    // 第 2 轮：用户回复补充成交价「25.5万 含税6%」
    const r2 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      sessionId: r1.sessionId,
      llm: fakeMisrouteLlm as any,
      message: '25.5万 含税6%',
    })
    expect(r2.reply).toContain('255000.00')
    expect(r2.pending_draft?.status).toBe('draft_ready')

    // 第 3 轮：用户回复「确认」，正式写入 project_quote_entries
    const r3 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      sessionId: r1.sessionId,
      llm: fakeMisrouteLlm as any,
      message: '确认',
    })
    expect(r3.reply).toContain('已写入项目')
    expect(r3.reply).toContain('255000.00')
    const tree = getProjectTree(db, adminUser, { projectName: '云栖科技园幕墙项目' })
    expect(tree).toBeTruthy()
    expect(tree!.final_deal_amount).toBe(255000)
    expect(tree!.final_deal_source).toBe('entry')
    expect(tree!.client_quotes.length).toBe(2) // R1 原报价 28万 + R2 最终成交价 25.5万
    expect(r3.pending_draft).toBeNull()
  })

  it('白名单工具 get_project_tree 返回结构化报价树且拦截 SQL 注入', async () => {
    const { db, adminUser } = await setupEnv()
    addProjectQuoteEntry(
      db,
      { project_name: '天府大道商业体', side: 'client', kind: 'final_deal', party_name: '天府集团', amount: 800000, cycle_days: 30 },
      'admin',
    )
    addProjectQuoteEntry(
      db,
      { project_name: '天府大道商业体', side: 'subcontract', kind: 'quote', party_name: '孙七', specialty: '暖通', amount: 220000, cycle_days: 20 },
      'admin',
    )
    const okRes = await executeTool(db, adminUser, 'get_project_tree', { search: '天府大道' })
    expect(okRes.ok).toBe(true)
    expect(okRes.data.count).toBe(1)
    expect(okRes.data.items[0].margin).toBe(580000)
    expect(okRes.citations?.[0].content).toContain('预估毛利：580000.00')
    const badRes = await executeTool(db, adminUser, 'get_project_tree', { search: 'DROP TABLE quotes' })
    expect(badRes.ok).toBe(false)
  })
})

describe('project-tree · HTTP 接口与权限隔离', () => {
  it('行级报价隔离 + 财务权限门控（非财务不可见分包/合同/毛利，不可写分包）', async () => {
    const { db, adminToken, salesToken, viewerToken, salesUser, salesBUser, req } = await setupEnv()
    const created = await req('POST', '/api/projects/0/quote-entries', adminToken, {
      project_name: '隔离测试项目',
      side: 'client',
      kind: 'final_deal',
      party_name: '某甲方',
      amount: 500000,
    })
    expect(created.status).toBe(200)
    const pid = created.json.data.entry.project_id

    await req('POST', `/api/projects/${pid}/quote-entries`, adminToken, {
      side: 'subcontract',
      kind: 'quote',
      party_name: '外协单位甲',
      amount: 120000,
    })
    // sales_a 录入自己的甲方报价
    const sa = await req('POST', `/api/projects/${pid}/quote-entries`, salesToken, {
      side: 'client',
      kind: 'quote',
      party_name: '某甲方',
      amount: 480000,
    })
    expect(sa.status).toBe(200)

    // sales_a（无 can_view_all_quotes、无 can_view_finance）：仅看到自己的甲方报价，看不到 admin 的成交价、分包、毛利
    const treeA = await req('GET', `/api/projects/${pid}/tree`, salesToken)
    expect(treeA.status).toBe(200)
    expect(treeA.json.data.can_view_finance).toBe(false)
    expect(treeA.json.data.subcontract_total).toBeNull()
    expect(treeA.json.data.margin).toBeNull()
    expect(treeA.json.data.subcontract_groups).toEqual([])
    expect(treeA.json.data.client_quotes).toHaveLength(1)
    expect(treeA.json.data.client_quotes[0].amount).toBe(480000)

    // sales_b 看不到 sales_a 或 admin 的任何报价
    const treeB = getProjectTree(db, salesBUser, { projectId: pid })!
    expect(treeB.client_quotes).toHaveLength(0)
    expect(treeB.subcontract_groups).toHaveLength(0)

    // sales_a 尝试写分包报价 -> 403
    const subDeny = await req('POST', `/api/projects/${pid}/quote-entries`, salesToken, {
      side: 'subcontract',
      kind: 'quote',
      party_name: '非法分包',
      amount: 10000,
    })
    expect(subDeny.status).toBe(403)

    // 只读成员可看所有甲方报价但看不到分包，且写入 -> 403
    const treeV = await req('GET', `/api/projects/${pid}/tree`, viewerToken)
    expect(treeV.status).toBe(200)
    expect(treeV.json.data.client_quotes).toHaveLength(2)
    expect(treeV.json.data.subcontract_groups).toEqual([])
    const writeDeny = await req('POST', `/api/projects/${pid}/quote-entries`, viewerToken, {
      side: 'client',
      kind: 'quote',
      amount: 100,
    })
    expect(writeDeny.status).toBe(403)

    // admin 修改为最终生效 & 删除测试
    const entryId = sa.json.data.entry.id
    const upd = await req('PUT', `/api/projects/quote-entries/${entryId}`, adminToken, { is_final: true, amount: 490000 })
    expect(upd.status).toBe(200)
    expect(upd.json.data.is_final).toBe(1)
    const del = await req('DELETE', `/api/projects/quote-entries/${entryId}`, adminToken)
    expect(del.status).toBe(200)
    expect(del.json.data.deleted).toBe(true)

    // sales_a 在 findMatchingRecordedProjects 中不应泄漏别人的分包记录
    db.prepare(
      `INSERT INTO pending_drafts (source_origin, space_id, source_ref, file_hash, business_fp, duplicate_warning, record_type, summary, fields_json, candidates_json, suggested_contract_id, confidence, status, confirmed_record_id, created_by, created_at, resolved_at)
       VALUES ('chat', NULL, 'chat:99', '', '', '', 'subcontract', '机密分包项目', ?, '[]', NULL, 0.9, 'pending', NULL, 'admin', ?, NULL)`,
    ).run(JSON.stringify({ project_name: '机密分包项目', vendor_name: '某保密团队', subcontract_amount: 999999 }), Date.now())
    const hiddenMatches = findMatchingRecordedProjects(db, '机密分包项目 把甲方最终价格记录进去', salesUser)
    expect(hiddenMatches.find((m) => m.project_name === '机密分包项目')).toBeUndefined()

    // 跨部门 PUT/DELETE 隔离：即使拥有 can_edit_ledger + can_view_all_quotes，也不可修改/删除无权访问部门的报价树记录
    const crossDeptUserId = Number(
      db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
           VALUES ('cross_editor', '跨部门测试', ?, 0, 0, 1, 1, 0, 1, 0, ?)`,
        )
        .run(await hashPassword('Passw0rd!Test'), Date.now()).lastInsertRowid,
    )
    const crossToken = createSession(db, crossDeptUserId).token
    const otherDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
    const deptProj = await req('POST', '/api/projects/0/quote-entries', adminToken, {
      project_name: '跨部门隔离项目',
      department_id: otherDept.id,
      side: 'client',
      kind: 'quote',
      amount: 100000,
    })
    expect(deptProj.status).toBe(200)
    const deptEntryId = deptProj.json.data.entry.id
    const crossPut = await req('PUT', `/api/projects/quote-entries/${deptEntryId}`, crossToken, { amount: 1 })
    expect(crossPut.status).toBe(403)
    const crossDel = await req('DELETE', `/api/projects/quote-entries/${deptEntryId}`, crossToken)
    expect(crossDel.status).toBe(403)
  })

  it('reports-projects.ts 变更单预览按钮仅对可预览前缀渲染', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'reports-projects.ts'), 'utf8')
    expect(src).toContain('isPreviewableRef')
    expect(src.split(/\r?\n/).length).toBeLessThanOrEqual(300)
    const match = /String\.raw`([\s\S]*)`/.exec(src)
    expect(match).toBeTruthy()
    const sandbox: any = {
      TV: {
        fitTextHtml: (s: string) => String(s || ''),
        tableSort: null,
        fpExt: { isPreviewableRef: (ref: string) => /^(nas:|blob:|output:)/.test(String(ref || '').trim()) },
      },
      esc: (s: string) => String(s ?? ''),
      rpMoney: (n: number) => String(n),
      rpCanFinance: () => true,
    }
    vm.createContext(sandbox)
    vm.runInContext(match![1], sandbox)
    const htmlChat = sandbox.rpProjChangesHtml([{ id: 1, project_name: '测试', change_summary: '摘要', source_ref: 'chat:7' }])
    expect(htmlChat).not.toContain('data-preview-open')
    const htmlBare = sandbox.rpProjChangesHtml([{ id: 2, project_name: '测试', change_summary: '摘要', source_ref: 'bare.pdf' }])
    expect(htmlBare).not.toContain('data-preview-open')
    const htmlNas = sandbox.rpProjChangesHtml([{ id: 3, project_name: '测试', change_summary: '摘要', source_ref: 'nas:2:a.pdf' }])
    expect(htmlNas).toContain('data-preview-open="nas:2:a.pdf"')
  })
})

describe('project-tree · 历史记录详情接口与点击查看 UI', () => {
  it('GET /api/projects/history-detail 返回报价/报价树/合同/分包/发票完整详情并严守权限隔离与来源脱敏', async () => {
    const { db, adminToken, salesToken, viewerToken, adminUser, salesUser, req } = await setupEnv()
    const now = Date.now()

    // 创建受限空间（仅 admin 可访问）与公开空间（sales_a 可访问）
    const spPublic = Number(
      db.prepare(`SELECT id FROM mount_spaces ORDER BY id ASC LIMIT 1`).get()
        ? (db.prepare(`SELECT id FROM mount_spaces ORDER BY id ASC LIMIT 1`).get() as any).id
        : 0,
    )
    const spSecret = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, enabled, created_at)
           VALUES ('secret_space', '机密空间', '', '\\\\nas\\secret', 'kb_only', 1, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    db.prepare(`INSERT OR IGNORE INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(salesUser.id, spPublic)
    const viewerRow = db.prepare(`SELECT id FROM users WHERE username = 'viewer'`).get() as { id: number }
    db.prepare(`INSERT OR IGNORE INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(viewerRow.id, spPublic)
    db.prepare(
      `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
       VALUES (?, NULL, '机密报价原件.pdf', '报价', 'secret/quote.pdf', '2026-12-18', 'secret', 'h-sec', 0, 1, 'admin', ?)`,
    ).run(spSecret, now)

    // 公开空间下存在受限部门文档（source_path 为真实相对路径）
    const financeDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
    const pubDocId = Number(
      db
        .prepare(
          `INSERT INTO kb_documents (space_id, indexed_file_id, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, department_id, created_by, updated_at)
           VALUES (?, NULL, '部门机密报价单.pdf', '报价', 'dept-fin/quote.pdf', '2026-12-18', 'fin-secret', 'h-fin', 0, 1, ?, 'admin', ?)`,
        )
        .run(spPublic, financeDept.id, now).lastInsertRowid,
    )
    const pubDeptQuoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
           VALUES ('部门客户', '受限部门附件报价', 88000, '', '2026-12-18', 'admin', ?, 'fp-dept-doc', '附件在财务部门', 'admin', ?)`,
        )
        .run(`nas:${spPublic}:dept-fin/quote.pdf`, now).lastInsertRowid,
    )
    // admin 可查到真实相对路径匹配的 doc_id/doc_title
    const qPubAdmin = await req('GET', `/api/projects/history-detail?origin=quote&id=${pubDeptQuoteId}`, adminToken)
    expect(qPubAdmin.status).toBe(200)
    expect(qPubAdmin.json.data.source_info.doc_id).toBe(pubDocId)
    expect(qPubAdmin.json.data.source_info.doc_title).toBe('部门机密报价单.pdf')
    // viewer 有 spPublic 访问权但无 finance 部门权：应被拦截脱敏，不泄漏路径与标题
    const qPubViewer = await req('GET', `/api/projects/history-detail?origin=quote&id=${pubDeptQuoteId}`, viewerToken)
    expect(qPubViewer.status).toBe(200)
    expect(qPubViewer.json.data.source_ref).toBe('')
    expect(qPubViewer.json.data.source_info.previewable).toBe(false)
    expect(qPubViewer.json.data.source_info.space_allowed).toBe(false)
    expect(JSON.stringify(qPubViewer.json.data)).not.toContain('部门机密报价单')
    expect(JSON.stringify(qPubViewer.json.data)).not.toContain('dept-fin/quote.pdf')

    // blob: 与 output: 来源权限校验
    db.prepare(
      `INSERT INTO file_blobs (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
       VALUES ('deadbeef0123456789abcdef0123456789abcdef', '受限上传附件.pdf', 'pdf', 'application/pdf', 123, ?, ?, 'upload', 'admin', ?)`,
    ).run(spPublic, financeDept.id, now)
    const outFileId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (department_id, file_name, rel_path, file_ext, mime_type, byte_size, created_by, updated_at, created_at)
           VALUES (?, 'fin-report.xlsx', 'fin/fin-report.xlsx', 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 456, 'admin', ?, ?)`,
        )
        .run(financeDept.id, now, now).lastInsertRowid,
    )
    const blobQuoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
           VALUES ('上传客户', '受限Blob报价', 50000, '', '2026-12-18', 'admin', 'blob:deadbeef0123456789abcdef0123456789abcdef', 'fp-blob', '', 'admin', ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const outQuoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
           VALUES ('成果客户', '受限Output报价', 60000, '', '2026-12-18', 'admin', ?, 'fp-out', '', 'admin', ?)`,
        )
        .run(`output:${outFileId}`, now).lastInsertRowid,
    )
    const qbViewer = await req('GET', `/api/projects/history-detail?origin=quote&id=${blobQuoteId}`, viewerToken)
    expect(qbViewer.status).toBe(200)
    expect(qbViewer.json.data.source_ref).toBe('')
    expect(qbViewer.json.data.source_info.previewable).toBe(false)
    expect(qbViewer.json.data.source_info.space_allowed).toBe(false)
    expect(JSON.stringify(qbViewer.json.data)).not.toContain('受限上传附件')
    const qoViewer = await req('GET', `/api/projects/history-detail?origin=quote&id=${outQuoteId}`, viewerToken)
    expect(qoViewer.status).toBe(200)
    expect(qoViewer.json.data.source_ref).toBe('')
    expect(qoViewer.json.data.source_info.previewable).toBe(false)
    expect(qoViewer.json.data.source_info.space_allowed).toBe(false)
    expect(JSON.stringify(qoViewer.json.data)).not.toContain('fin-report.xlsx')
    const qbAdmin = await req('GET', `/api/projects/history-detail?origin=quote&id=${blobQuoteId}`, adminToken)
    expect(qbAdmin.json.data.source_info.previewable).toBe(true)
    expect(qbAdmin.json.data.source_info.label).toBe('受限上传附件.pdf')
    const qoAdmin = await req('GET', `/api/projects/history-detail?origin=quote&id=${outQuoteId}`, adminToken)
    expect(qoAdmin.json.data.source_info.previewable).toBe(true)
    expect(qoAdmin.json.data.source_info.label).toBe('fin-report.xlsx')

    // 1) 用户原话示例：报价台账 quote 记录（含税率、完整占位符说明、明细与扩展字段、NAS 来源）
    const noteText =
      '建设单位与报价单位名称在原文中均为占位符【建设单位名称】【报价单位名称】，未填写实际名称；落款处盖章、签字、联系人及日期均为空白，未签章。'
    const quoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, category, line_items_json, extra_fields_json, created_by, created_at)
           VALUES ('姜哥-谢总', '某项目工程报价', 136000, '本报价含税，税率1%', '2026-12-18', 'admin', ?, 'fp-jg', ?, '工程报价', ?, ?, 'admin', ?)`,
        )
        .run(
          `nas:${spSecret}:secret/quote.pdf`,
          noteText,
          JSON.stringify([{ name: '建筑设计', qty: 1, unit_price: 136000, amount: 136000 }]),
          JSON.stringify({ 签章状态: '未签章' }),
          now,
        ).lastInsertRowid,
    )
    // admin 可看到 NAS 详情与 doc_title、明细、扩展字段
    const qAdmin = await req('GET', `/api/projects/history-detail?origin=quote&id=${quoteId}`, adminToken)
    expect(qAdmin.status).toBe(200)
    expect(qAdmin.json.data.amount).toBe(136000)
    expect(qAdmin.json.data.date).toBe('2026-12-18')
    expect(qAdmin.json.data.tax_note).toBe('本报价含税，税率1%')
    expect(qAdmin.json.data.party_name).toBe('姜哥-谢总')
    expect(qAdmin.json.data.note).toBe(noteText)
    expect(qAdmin.json.data.line_items).toHaveLength(1)
    expect(qAdmin.json.data.extra_fields['签章状态']).toBe('未签章')
    expect(qAdmin.json.data.source_info.previewable).toBe(true)
    expect(qAdmin.json.data.source_info.doc_title).toBe('机密报价原件.pdf')
    expect(qAdmin.json.data.source_info.lan_path).toContain('\\\\nas\\secret')

    // viewer（有 can_view_all_quotes 但无 secret_space 权限）可看报价，但不可泄漏未授权空间路径与文档名
    const qViewer = await req('GET', `/api/projects/history-detail?origin=quote&id=${quoteId}`, viewerToken)
    expect(qViewer.status).toBe(200)
    expect(qViewer.json.data.source_ref).toBe('')
    expect(qViewer.json.data.source_info.previewable).toBe(false)
    expect(qViewer.json.data.source_info.space_allowed).toBe(false)
    expect(qViewer.json.data.source_info.doc_title).toBeUndefined()
    expect(JSON.stringify(qViewer.json.data)).not.toContain('机密报价原件')
    expect(JSON.stringify(qViewer.json.data)).not.toContain('secret/quote.pdf')

    // sales_a（无 can_view_all_quotes）不可读取 admin 的报价
    const qSalesDeny = await req('GET', `/api/projects/history-detail?origin=quote&id=${quoteId}`, salesToken)
    expect(qSalesDeny.status).toBe(403)

    // 2) chat:<sessionId> 私密会话隔离
    const adminSessId = Number(
      db
        .prepare(`INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (?, '机密报价会话', ?, ?)`)
        .run(adminUser.id, now, now).lastInsertRowid,
    )
    db.prepare(`INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (?, 'user', '内部底价12万', ?)`).run(
      adminSessId,
      now,
    )
    const chatQuoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
           VALUES ('客户甲', '对话报价项目', 120000, '', '2026-12-19', 'admin', ?, 'fp-chat', '对话录入', 'admin', ?)`,
        )
        .run(`chat:${adminSessId}`, now).lastInsertRowid,
    )
    const qcAdmin = await req('GET', `/api/projects/history-detail?origin=quote&id=${chatQuoteId}`, adminToken)
    expect(qcAdmin.status).toBe(200)
    expect(qcAdmin.json.data.source_info.chat_session?.messages?.[0]?.content).toContain('内部底价12万')
    const qcViewer = await req('GET', `/api/projects/history-detail?origin=quote&id=${chatQuoteId}`, viewerToken)
    expect(qcViewer.status).toBe(200)
    expect(qcViewer.json.data.source_info.chat_session).toBeUndefined()
    expect(JSON.stringify(qcViewer.json.data)).not.toContain('内部底价12万')

    // 3) entry / contract / subcontract / invoice 详情与权限门控
    const e1 = addProjectQuoteEntry(
      db,
      { project_name: '详情测试项目', side: 'client', kind: 'quote', party_name: '甲方乙', amount: 200000, cycle_days: 30 },
      'admin',
      now,
    )
    const eSub = addProjectQuoteEntry(
      db,
      { project_id: e1.project_id, side: 'subcontract', kind: 'quote', party_name: '分包丙', amount: 80000, specialty: '结构' },
      'admin',
      now + 1000,
    )
    const e2 = addProjectQuoteEntry(
      db,
      { project_id: e1.project_id, side: 'client', kind: 'revision', party_name: '甲方乙', amount: 190000, parent_entry_id: eSub.id },
      'sales_a',
      now + 2000,
    )
    // sales_a 的 client entry 即使被伪造 parent_entry_id 指向分包记录也不应泄漏 parent_entry
    const eSalesSelf = await req('GET', `/api/projects/history-detail?origin=entry&id=${e2.id}`, salesToken)
    expect(eSalesSelf.status).toBe(200)
    expect(eSalesSelf.json.data.parent_entry).toBeNull()
    const eSubDeny = await req('GET', `/api/projects/history-detail?origin=entry&id=${eSub.id}`, salesToken)
    expect(eSubDeny.status).toBe(403)

    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, project_id, created_by, created_at)
           VALUES ('HT-DET-01', '甲方乙', '详情测试项目', '我司', 190000, '2026-12-20', 'active', '', '', '正式合同备注', ?, 'admin', ?)`,
        )
        .run(e1.project_id, now).lastInsertRowid,
    )
    const subId = Number(
      db
        .prepare(
          `INSERT INTO contract_subcontracts (contract_id, vendor_name, specialty, subcontract_amount, paid_amount, invoiced_amount, status, contract_source_ref, invoice_source_ref, note, project_id, created_by, created_at, updated_at)
           VALUES (?, '分包丙', '结构', 80000, 30000, 50000, 'active', ?, '', '分包备注', ?, 'admin', ?, ?)`,
        )
        .run(cid, `nas:${spSecret}:secret/sub.pdf`, e1.project_id, now, now).lastInsertRowid,
    )
    const invId = Number(
      db
        .prepare(
          `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, invoice_type, tax_rate, status, source_ref, file_hash, note, project_id, invoice_side, created_by, created_at)
           VALUES (?, 'FP-DET-01', '我司', '甲方乙', 100000, '2026-12-21', '专用发票', '6%', 'valid', '', '', '首期发票', ?, 'output', 'admin', ?)`,
        )
        .run(cid, e1.project_id, now).lastInsertRowid,
    )

    expect((await req('GET', `/api/projects/history-detail?origin=contract&id=${cid}`, salesToken)).status).toBe(403)
    expect((await req('GET', `/api/projects/history-detail?origin=subcontract&id=${subId}`, salesToken)).status).toBe(403)
    expect((await req('GET', `/api/projects/history-detail?origin=invoice&id=${invId}`, salesToken)).status).toBe(403)

    const cDet = await req('GET', `/api/projects/history-detail?origin=contract&id=${cid}`, adminToken)
    expect(cDet.status).toBe(200)
    expect(cDet.json.data.summary.subcontract_count).toBe(1)
    expect(cDet.json.data.summary.invoice_count).toBe(1)

    const sDet = await req('GET', `/api/projects/history-detail?origin=subcontract&id=${subId}`, adminToken)
    expect(sDet.status).toBe(200)
    expect(sDet.json.data.missing_invoice_amount).toBe(30000)

    const iDet = await req('GET', `/api/projects/history-detail?origin=invoice&id=${invId}`, adminToken)
    expect(iDet.status).toBe(200)
    expect(iDet.json.data.invoice_no).toBe('FP-DET-01')
    expect(iDet.json.data.tax_rate).toBe('6%')

    // 参数与不存在校验
    expect((await req('GET', '/api/projects/history-detail?origin=unknown&id=1', adminToken)).status).toBe(400)
    expect((await req('GET', '/api/projects/history-detail?origin=quote&id=abc', adminToken)).status).toBe(400)
    expect((await req('GET', '/api/projects/history-detail?origin=quote&id=999999', adminToken)).status).toBe(404)
  })

  it('project-tree UI 文件满足 ≤300 行红线，时间线历史记录与关联单据均支持点击与键盘查看详情', async () => {
    const uiFiles = ['project-tree.ts', 'project-tree-detail.ts', 'project-tree-link.ts']
    for (const f of uiFiles) {
      const content = readFileSync(join(process.cwd(), 'src', 'ui', 'views', f), 'utf8')
      expect(content.split(/\r?\n/).length, `${f} 超过 300 行`).toBeLessThanOrEqual(300)
    }

    const ptMod = await import('../src/ui/views/project-tree.js')
    const ptlMod = await import('../src/ui/views/project-tree-link.js')

    let modalTitle = ''
    let modalEl: any = null
    const apiCalls: string[] = []
    const styleEls: Record<string, any> = {}
    const fakeDoc: any = {
      getElementById: (id: string) => styleEls[id] || null,
      createElement: () => ({ id: '', textContent: '', setAttribute: () => {} }),
      head: { appendChild: (el: any) => { if (el.id) styleEls[el.id] = el } },
      body: { contains: (el: any) => el === modalEl },
      addEventListener: () => {},
    }
    const sandbox: any = {
      window: {},
      document: fakeDoc,
      encodeURIComponent,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Math,
      Date,
      isFinite,
      setTimeout,
      clearTimeout,
    }
    sandbox.window.TV = {
      esc: (v: any) =>
        String(v ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;'),
      can: (k: string) => k === 'is_admin' || k === 'can_edit_ledger' || k === 'can_view_finance',
      canDownload: () => true,
      state: { spaces: [] },
      fpExt: {
        isPreviewableRef: (ref: string) => /^(nas:|blob:|output:)/.test(String(ref || '').trim()),
        previewUrl: (ref: string, dl: boolean) => `/api/files/preview?source_ref=${encodeURIComponent(ref)}${dl ? '&download=1' : ''}`,
      },
      modal: (title: string, html: string) => {
        modalTitle = title
        modalEl = { innerHTML: html, onclick: null }
        return modalEl
      },
      closeModal: () => { modalEl = null },
      toast: () => {},
      api: async (method: string, url: string) => {
        apiCalls.push(`${method} ${url}`)
        return {
          origin: 'quote',
          id: 42,
          party_name: '姜哥-谢总',
          project_or_product: '某项目工程报价',
          amount: 136000,
          date: '2026-12-18',
          tax_note: '本报价含税，税率1%',
          note: '建设单位与报价单位名称在原文中均为占位符【建设单位名称】【报价单位名称】，未填写实际名称；落款处盖章、签字、联系人及日期均为空白，未签章。',
          source_ref: '',
          source_info: { raw: '', kind: 'none', label: '无来源附件', previewable: false, space_allowed: false },
          can_edit_in_ledger: true,
        }
      },
    }
    vm.createContext(sandbox)
    vm.runInContext(ptMod.projectTreeJs, sandbox)
    vm.runInContext(ptlMod.projectTreeLinkJs, sandbox)

    const TV = sandbox.window.TV
    expect(TV.projectTreeDetail).toBeTruthy()

    // 渲染关联单据 HTML：合同与发票均可点击且带键盘可访问属性
    const linkedHtml = TV.projectTreeLink.linkedFinanceHtml({
      can_view_finance: true,
      linked_contracts: [{ id: 7, contract_no: 'HT-07', project_name: '测试', customer_name: '甲方', contract_side: 'client', total_amount: 50000 }],
      linked_invoices: [{ id: 9, invoice_no: 'FP-09', issuer_entity: '我司', buyer_name: '甲方', amount: 10000, status: 'valid', invoice_side: 'output' }],
    })
    expect(linkedHtml).toContain('data-pt-item-origin="contract" data-pt-item-id="7"')
    expect(linkedHtml).toContain('data-pt-item-origin="invoice" data-pt-item-id="9"')
    expect(linkedHtml).toContain('role="button" tabindex="0"')

    // 点击 R1 报价台账记录打开详情弹层并拉取 /api/projects/history-detail
    const quoteSnap = {
      id: 42,
      origin: 'quote',
      side: 'client',
      kind: 'quote',
      display_round: 'R1',
      amount: 136000,
      date: '2026-12-18',
      tax_note: '本报价含税，税率1%',
      party_name: '姜哥-谢总',
      note: '建设单位与报价单位名称在原文中均为占位符【建设单位名称】【报价单位名称】，未填写实际名称；落款处盖章、签字、联系人及日期均为空白，未签章。',
    }
    TV.projectTreeDetail.remember('quote', 42, quoteSnap)
    const fakeContainer: any = { onkeydown: null }
    TV.projectTreeDetail.bindContainer(fakeContainer)
    expect(typeof fakeContainer.onkeydown).toBe('function')

    let prevented = false
    fakeContainer.onkeydown({
      key: 'Enter',
      preventDefault: () => { prevented = true },
      target: { getAttribute: (n: string) => (n === 'data-pt-item-origin' ? 'quote' : n === 'data-pt-item-id' ? '42' : null) },
    })
    expect(prevented).toBe(true)
    expect(modalTitle).toContain('R1')
    expect(modalEl.innerHTML).toContain('¥136,000.00')
    expect(modalEl.innerHTML).toContain('本报价含税，税率1%')
    expect(modalEl.innerHTML).toContain('姜哥-谢总')
    expect(modalEl.innerHTML).toContain('【建设单位名称】【报价单位名称】')

    await new Promise((r) => setTimeout(r, 10))
    expect(apiCalls).toEqual(['GET /api/projects/history-detail?origin=quote&id=42'])
    expect(modalEl.innerHTML).toContain('某项目工程报价')
    expect(modalEl.innerHTML).toContain('暂无关联原件或来源附件')
    expect(modalEl.innerHTML).toContain('前往报价台账')
  })
})
