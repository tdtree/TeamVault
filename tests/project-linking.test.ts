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
  addProjectAlias,
  addProjectQuoteEntry,
  ensureProjectTreeSchema,
  findMatchingRecordedProjects,
  getProjectTree,
  linkFinanceRecordToProject,
  listProjectTrees,
  listUnlinkedFinanceRecords,
  mergeSubprojectIntoParent,
  suggestProjectsForText,
} from '../src/ledger/project-tree.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-project-linking-'))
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
  ensureProjectTreeSchema(db)
  // 幂等性二次调用验证
  ensureProjectTreeSchema(db)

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
    can_view_all_quotes: 1,
    can_edit_ledger: 1,
    can_manage_kb: 0,
  })
  const crossFinId = insertUser('cross_fin', '跨部门财务', {
    is_admin: 0,
    can_view_finance: 1,
    can_view_all_quotes: 1,
    can_edit_ledger: 1,
    can_manage_kb: 0,
  })

  const loadUser = (id: number) => db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as any
  const adminUser = loadUser(adminId)
  const salesUser = loadUser(salesId)
  const crossFinUser = loadUser(crossFinId)

  const adminToken = createSession(db, adminId).token
  const salesToken = createSession(db, salesId).token
  const crossFinToken = createSession(db, crossFinId).token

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
    crossFinUser,
    adminToken,
    salesToken,
    crossFinToken,
    req,
  }
}

describe('project-linking · 真实截图场景（独立投影报价并入主项目）', () => {
  const PARENT_NAME = '小金县新桥乡砂石加工及混凝土搅拌站建设项目'
  const PARENT_CLIENT = '姜哥-谢总'
  const CHILD_NAME = '小金县新桥乡团结村新型集体经济建设项目设计报价（劳务）'
  const CHILD_PARTY = '何彩云'

  it('智能推荐命中共同地区前缀，并入投影报价后保留历史、生成别名、隐藏重复顶层行且对话可命中主项目', async () => {
    const { db, dataDir, adminUser, adminToken, req } = await setupEnv()
    const now = Date.now()

    // 1) Row 1: 主项目（project_tracks + quotes 136000 + final_deal entry 100000）
    const parentEntry = addProjectQuoteEntry(
      db,
      {
        project_name: PARENT_NAME,
        side: 'client',
        kind: 'final_deal',
        party_name: PARENT_CLIENT,
        amount: 100000,
        note: '甲方敲定最终成交价',
      },
      'admin',
      now,
    )
    const parentPid = parentEntry.project_id
    db.prepare(
      `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
       VALUES (?, ?, 136000, '含税', '2026-12-01', 'admin', 'chat:3', 'fp-parent', '首轮甲方报价', 'admin', ?)`,
    ).run(PARENT_CLIENT, PARENT_NAME, now - 10000)

    // 2) Row 2: 独立投影报价（不在 project_tracks 中！）
    const childQuoteId = Number(
      db
        .prepare(
          `INSERT INTO quotes (customer_name, project_or_product, amount, tax_note, quoted_date, owner_name, source_ref, business_fp, note, created_by, created_at)
           VALUES (?, ?, 23000, '', '2026-12-05', 'admin', 'chat:2', 'fp-child', '劳务分包设计报价', 'admin', ?)`,
        )
        .run(CHILD_PARTY, CHILD_NAME, now - 5000).lastInsertRowid,
    )

    // 合并前：列表应有 2 个独立顶层行，Row 2 带 primary_quote_id
    const beforeList = listProjectTrees(db, adminUser)
    expect(beforeList.some((p) => p.project_name === PARENT_NAME && p.project_id === parentPid)).toBe(true)
    const childRowBefore = beforeList.find((p) => p.project_name === CHILD_NAME)
    expect(childRowBefore).toBeTruthy()
    expect(childRowBefore!.project_id).toBe(0)
    expect(childRowBefore!.primary_quote_id).toBe(childQuoteId)

    // 智能推荐：GET /api/projects/suggest 与 DAO 层均应高分推荐主项目且给出中文理由
    const sug = suggestProjectsForText(db, adminUser, { projectName: CHILD_NAME, partyName: CHILD_PARTY })
    expect(sug.length).toBeGreaterThanOrEqual(1)
    expect(sug[0].project_id).toBe(parentPid)
    expect(sug[0].score).toBeGreaterThanOrEqual(60)
    expect(sug[0].reasons.join(' ')).toContain('小金县新桥乡')

    const sugApi = await req(
      'GET',
      `/api/projects/suggest?q=${encodeURIComponent(CHILD_NAME)}&party=${encodeURIComponent(CHILD_PARTY)}`,
      adminToken,
    )
    expect(sugApi.status).toBe(200)
    expect(sugApi.json.data[0].project_id).toBe(parentPid)

    // 执行合并（通过 HTTP 路由）：将 Row 2（sourceQuoteId）并入 Row 1 作为分包
    const mergeRes = await req('POST', `/api/projects/${parentPid}/merge-subproject`, adminToken, {
      sourceQuoteId: childQuoteId,
      partyName: CHILD_PARTY,
      specialty: '设计劳务',
      note: '实为新桥乡主项目分包',
    })
    expect(mergeRes.status).toBe(200)
    expect(mergeRes.json.data.result.copied_quotes).toBe(1)
    expect(mergeRes.json.data.result.alias_added).toBe(CHILD_NAME)

    // 幂等重跑：不得产生重复分包条目
    const mergeAgain = mergeSubprojectIntoParent(db, adminUser, {
      parentProjectId: parentPid,
      sourceQuoteId: childQuoteId,
      partyName: CHILD_PARTY,
    })
    expect(mergeAgain.copied_quotes).toBe(0)
    expect(mergeAgain.already_merged).toBe(true)

    // 合并后：列表中不再出现 Row 2 独立顶层行，Row 1 包含何彩云分包 23000，毛利 77000
    const afterList = listProjectTrees(db, adminUser)
    expect(afterList.find((p) => p.project_name === CHILD_NAME)).toBeUndefined()
    const tree = getProjectTree(db, adminUser, { projectId: parentPid })!
    expect(tree.final_deal_amount).toBe(100000)
    expect(tree.subcontract_total).toBe(23000)
    expect(tree.margin).toBe(77000)
    expect(tree.subcontract_groups).toHaveLength(1)
    expect(tree.subcontract_groups[0].party_name).toBe(CHILD_PARTY)
    expect(tree.subcontract_groups[0].specialty).toBe('设计劳务')
    expect(tree.subcontract_groups[0].items).toHaveLength(1)
    expect(tree.aliases.some((a) => a.alias_name === CHILD_NAME)).toBe(true)

    // 通过子项目原名 / 别名调用 findMatchingRecordedProjects、get_project_tree、对话路由均命中主项目
    const matched = findMatchingRecordedProjects(db, `${CHILD_NAME} 把甲方最终价格记录进去`, adminUser)
    expect(matched[0].project_id).toBe(parentPid)
    expect(matched[0].project_name).toBe(PARENT_NAME)
    expect(matched[0].sources).toContain('alias')

    const toolRes = await executeTool(db, adminUser, 'get_project_tree', { projectName: CHILD_NAME })
    expect(toolRes.ok).toBe(true)
    expect(toolRes.data.items[0].project_id).toBe(parentPid)
    expect(toolRes.data.items[0].margin).toBe(77000)

    const fakeLlm = {
      isConfigured: () => true,
      chat: async () => JSON.stringify({ intent: 'query', tool: 'search_kb', args: { query: CHILD_NAME } }),
      chatStream: async () => 'unused',
    }
    const chatRes = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      message: `${CHILD_NAME} 把甲方最终价格记录进去`,
    })
    expect(chatRes.reply).toContain(PARENT_NAME)
    expect(chatRes.pending_draft?.fields.project_id).toBe(parentPid)
  })
})

describe('project-linking · 真实子项目合并 + 合同/发票待归属关联 + 权限门控', () => {
  it('合并真实 project_tracks 子项目保留 R1..Rn 轮次并迁移合同/分包/发票/变更，隐藏子项目', async () => {
    const { db, adminUser } = await setupEnv()
    const t0 = 1_750_000_000_000

    const parent = addProjectQuoteEntry(
      db,
      { project_name: '小金县新桥乡砂石加工及混凝土搅拌站建设项目', side: 'client', kind: 'final_deal', party_name: '姜哥-谢总', amount: 300000 },
      'admin',
      t0,
    )
    addProjectQuoteEntry(
      db,
      { project_id: parent.project_id, side: 'subcontract', kind: 'quote', party_name: '何彩云', amount: 15000, note: '主项目既有R1' },
      'admin',
      t0 + 1000,
    )

    const child1 = addProjectQuoteEntry(
      db,
      { project_name: '小金县新桥乡团结村新型集体经济建设项目设计报价（劳务）', side: 'client', kind: 'quote', party_name: '何彩云', amount: 25000, note: '子项目初报' },
      'admin',
      t0 + 2000,
    )
    addProjectQuoteEntry(
      db,
      { project_id: child1.project_id, side: 'client', kind: 'revision', party_name: '何彩云', amount: 23000, note: '子项目议价' },
      'admin',
      t0 + 3000,
    )
    // 给子项目挂一个变更记录、一份合同、一张发票与一个别名
    db.prepare(
      `INSERT INTO project_changes (project_id, change_no, change_date, initiator, change_summary, created_by, created_at, updated_at)
       VALUES (?, '第1次变更', '2026-12-10', '甲方', '增加场地硬化', 'admin', ?, ?)`,
    ).run(child1.project_id, t0 + 3500, t0 + 3500)
    const cid = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at, project_id, contract_side)
           VALUES ('HT-SUB-99', '何彩云', '团结村劳务设计', '我司', 23000, '2026-12-11', 'active', '', '', '', 'admin', ?, ?, 'subcontract')`,
        )
        .run(t0 + 3600, child1.project_id).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, source_ref, file_hash, note, created_by, created_at, project_id, invoice_side)
       VALUES (?, 'INV-SUB-1', '何彩云', '我司', 10000, '2026-12-12', 'valid', '', '', '', 'admin', ?, ?, 'input')`,
    ).run(cid, t0 + 3700, child1.project_id)
    addProjectAlias(db, child1.project_id, '团结村劳务旧名', 'admin', t0 + 3800)

    const res = mergeSubprojectIntoParent(db, adminUser, {
      parentProjectId: parent.project_id,
      sourceProjectId: child1.project_id,
      specialty: '设计劳务',
    })
    expect(res.moved_entries).toBe(2)
    expect(res.reparented_contracts).toBe(1)
    expect(res.reparented_invoices).toBe(1)
    expect(res.reparented_changes).toBe(1)

    // 幂等重跑
    const res2 = mergeSubprojectIntoParent(db, adminUser, {
      parentProjectId: parent.project_id,
      sourceProjectId: child1.project_id,
    })
    expect(res2.already_merged).toBe(true)
    expect(res2.moved_entries).toBe(0)

    // 子项目从 listProjectTrees 中消失，历史轮次合并重编号为 R1, R2, R3（无冲突）
    const list = listProjectTrees(db, adminUser)
    expect(list.some((p) => p.project_id === child1.project_id)).toBe(false)
    const tree = getProjectTree(db, adminUser, { projectId: parent.project_id })!
    const heBranch = tree.subcontract_groups.find((g) => g.party_name === '何彩云')!
    expect(heBranch.items.filter((i) => i.origin === 'entry').map((i) => i.round_no)).toEqual([1, 2, 3])
    expect(tree.aliases.some((a) => a.alias_name === '团结村劳务旧名')).toBe(true)
    expect(tree.linked_contracts.some((c) => c.id === cid && c.contract_side === 'subcontract')).toBe(true)
    expect(tree.linked_invoices.some((inv) => inv.invoice_no === 'INV-SUB-1' && inv.invoice_side === 'input')).toBe(true)
    expect(tree.input_invoice_total).toBe(10000)

    // 用旧子项目 ID 或子项目别名查 tree，均解析回主项目
    expect(getProjectTree(db, adminUser, { projectId: child1.project_id })?.project_id).toBe(parent.project_id)
    expect(getProjectTree(db, adminUser, { projectName: '团结村劳务旧名' })?.project_id).toBe(parent.project_id)

    // 变更记录已迁移到主项目
    const movedChg = db.prepare(`SELECT project_id FROM project_changes WHERE change_summary = '增加场地硬化'`).get() as any
    expect(movedChg.project_id).toBe(parent.project_id)
  })

  it('待归属合同与无备注发票可智能推荐并关联汇总，作废发票不计入汇总金额', async () => {
    const { db, adminUser } = await setupEnv()
    const now = Date.now()
    const p = addProjectQuoteEntry(
      db,
      { project_name: '小金县新桥乡砂石加工及混凝土搅拌站建设项目', side: 'client', kind: 'final_deal', party_name: '姜哥-谢总', amount: 500000 },
      'admin',
      now,
    )
    addProjectQuoteEntry(
      db,
      { project_id: p.project_id, side: 'subcontract', kind: 'quote', party_name: '何彩云', amount: 23000 },
      'admin',
      now + 100,
    )

    // 1) 未归属分包合同（项目名略有差异）
    const subConId = Number(
      db
        .prepare(
          `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES ('HT-LW-01', '何彩云', '小金县新桥乡团结村设计劳务合同', '我司', 23000, '2026-12-15', 'active', '', '', '', 'admin', ?)`,
        )
        .run(now + 200).lastInsertRowid,
    )
    // 2) 未归属进项发票（备注完全空白！仅靠开票方「何彩云」关联推荐）
    const inInvId = Number(
      db
        .prepare(
          `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES (NULL, 'FP-IN-001', '何彩云', '我司', 12000, '2026-12-16', 'valid', '', '', '', 'admin', ?)`,
        )
        .run(now + 300).lastInsertRowid,
    )
    // 3) 未归属销项发票 + 作废销项发票
    const outInvId = Number(
      db
        .prepare(
          `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES (NULL, 'FP-OUT-001', '我司', '姜哥-谢总', 200000, '2026-12-17', 'valid', '', '', '', 'admin', ?)`,
        )
        .run(now + 400).lastInsertRowid,
    )
    const voidInvId = Number(
      db
        .prepare(
          `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, source_ref, file_hash, note, created_by, created_at)
           VALUES (NULL, 'FP-VOID-001', '我司', '姜哥-谢总', 88888, '2026-12-18', 'voided', '', '', '', 'admin', ?)`,
        )
        .run(now + 500).lastInsertRowid,
    )

    const unlinked = listUnlinkedFinanceRecords(db, adminUser)
    expect(unlinked.contracts.find((c) => c.id === subConId)?.suggested_projects[0]?.project_id).toBe(p.project_id)
    expect(unlinked.invoices.find((i) => i.id === inInvId)?.suggested_projects[0]?.project_id).toBe(p.project_id)
    expect(unlinked.invoices.find((i) => i.id === outInvId)?.suggested_projects[0]?.project_id).toBe(p.project_id)

    linkFinanceRecordToProject(db, adminUser, {
      recordType: 'contract',
      recordId: subConId,
      projectId: p.project_id,
      side: 'subcontract',
      aliasName: '小金县新桥乡团结村设计劳务合同',
    })
    linkFinanceRecordToProject(db, adminUser, {
      recordType: 'invoice',
      recordId: inInvId,
      projectId: p.project_id,
      side: 'input',
    })
    linkFinanceRecordToProject(db, adminUser, {
      recordType: 'invoice',
      recordId: outInvId,
      projectId: p.project_id,
      side: 'output',
    })
    linkFinanceRecordToProject(db, adminUser, {
      recordType: 'invoice',
      recordId: voidInvId,
      projectId: p.project_id,
      side: 'output',
    })

    const tree = getProjectTree(db, adminUser, { projectId: p.project_id })!
    // 分包合同不应覆盖甲方最终成交价 500000
    expect(tree.final_deal_amount).toBe(500000)
    expect(tree.linked_contracts).toHaveLength(1)
    expect(tree.linked_contracts[0].contract_side).toBe('subcontract')
    expect(tree.output_invoice_total).toBe(200000) // 作废 88888 不计入
    expect(tree.input_invoice_total).toBe(12000)
    expect(tree.aliases.some((a) => a.alias_name === '小金县新桥乡团结村设计劳务合同')).toBe(true)
  })

  it('权限门控：非财务 403、跨部门 403、别名增删权限校验', async () => {
    const { db, adminToken, salesToken, crossFinToken, crossFinUser, req } = await setupEnv()
    const finDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
    const otherProj = addProjectQuoteEntry(
      db,
      { project_name: '财务部专属主项目', department_id: finDept.id, side: 'client', kind: 'final_deal', amount: 600000 },
      'admin',
    )
    const openProj = addProjectQuoteEntry(
      db,
      { project_name: '公开测试项目', side: 'client', kind: 'quote', amount: 100000 },
      'admin',
    )

    // sales_a（无 can_view_finance）：unlinked / link-record / merge-subproject 全 403
    expect((await req('GET', '/api/projects/unlinked-records', salesToken)).status).toBe(403)
    expect(
      (await req('POST', `/api/projects/${openProj.project_id}/link-record`, salesToken, { recordType: 'invoice', recordId: 1 })).status,
    ).toBe(403)
    expect(
      (await req('POST', `/api/projects/${openProj.project_id}/merge-subproject`, salesToken, { sourceProjectId: 999 })).status,
    ).toBe(403)

    // cross_fin（有财务和编辑权限，但无 finance 部门权限）
    expect(suggestProjectsForText(db, crossFinUser, { projectName: '财务部专属主项目' })).toEqual([])
    expect(
      (await req('POST', `/api/projects/${otherProj.project_id}/merge-subproject`, crossFinToken, { sourceProjectId: openProj.project_id })).status,
    ).toBe(403)
    expect(
      (await req('POST', `/api/projects/${openProj.project_id}/merge-subproject`, crossFinToken, { sourceProjectId: otherProj.project_id })).status,
    ).toBe(403)
    expect(
      (await req('POST', `/api/projects/${otherProj.project_id}/link-record`, crossFinToken, { recordType: 'invoice', recordId: 1 })).status,
    ).toBe(403)
    expect(
      (await req('POST', `/api/projects/${otherProj.project_id}/aliases`, crossFinToken, { alias_name: '越权别名' })).status,
    ).toBe(403)

    // admin 正常新增和删除别名，cross_fin 删除跨部门别名 -> 403
    const alAdd = await req('POST', `/api/projects/${otherProj.project_id}/aliases`, adminToken, { alias_name: '合法别名' })
    expect(alAdd.status).toBe(200)
    const aliasId = alAdd.json.data.alias.id
    expect((await req('DELETE', `/api/projects/aliases/${aliasId}`, crossFinToken)).status).toBe(403)
    expect((await req('DELETE', `/api/projects/aliases/${aliasId}`, adminToken)).status).toBe(200)
  })

  it('UI 文件语法、<=300 行红线、无外链及 reports-projects 合并行过滤', () => {
    const ptSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'project-tree.ts'), 'utf8')
    const ptlSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'project-tree-link.ts'), 'utf8')
    const rpSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'reports-projects.ts'), 'utf8')
    expect(ptSrc.split(/\r?\n/).length).toBeLessThanOrEqual(300)
    expect(ptlSrc.split(/\r?\n/).length).toBeLessThanOrEqual(300)
    expect(rpSrc.split(/\r?\n/).length).toBeLessThanOrEqual(300)

    for (const [name, src] of [['project-tree.ts', ptSrc], ['project-tree-link.ts', ptlSrc]] as const) {
      const m = /String\.raw`([\s\S]*)`/.exec(src)
      expect(m, `${name} 缺少内联脚本`).toBeTruthy()
      expect(() => new vm.Script(m![1]), `${name} 语法错误`).not.toThrow()
      expect(m![1]).not.toMatch(/https?:\/\//i)
    }

    // 验证 reports-projects.ts 会过滤 merged_into_project_id 行
    const rpMatch = /String\.raw`([\s\S]*)`/.exec(rpSrc)
    const sandbox: any = { TV: {}, esc: (s: any) => String(s ?? ''), rpMoney: String, rpCanFinance: () => true }
    vm.createContext(sandbox)
    vm.runInContext(rpMatch![1], sandbox)
    const tracks = sandbox.rpGetTracks({
      projects: {
        items: [
          { id: 1, project_name: '主项目', merged_into_project_id: null },
          { id: 2, project_name: '已合并子项目', merged_into_project_id: 1 },
        ],
      },
    })
    expect(tracks.map((t: any) => t.id)).toEqual([1])
  })
})
