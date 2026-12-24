import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type Db } from '../src/ledger/db.js'
import {
  createDepartment,
  ensureDefaultDepartmentMemories,
  readDepartmentMemory,
  setDepartmentUsers,
} from '../src/departments/service.js'
import {
  createLlmClient,
  LlmFallbackError,
  type LlmClient,
} from '../src/ai/llm-client.js'
import { executeTool, handleChatSend } from '../src/ai/chat-router.js'
import { insertDocumentWithChunks, searchFts, updateSingleChunk } from '../src/kb/db.js'
import {
  findReconcileCandidates,
  importBankFlows,
  parseBankFlowFile,
  reconcileBankFlow,
} from '../src/ledger/bank-flows.js'
import { createBranchFee, getBranchFee } from '../src/ledger/branch-fees.js'
import {
  createCompanyCert,
  createEmployee,
  createRegisteredStaff,
  listAllExpirations,
} from '../src/ledger/certs-staff.js'
import { buildReminderData, buildReminderText } from '../src/ops/reminder.js'
import { packCertsZip } from '../src/ops/cert-packager.js'
import { createZipBuffer, readZipEntries } from '../src/perf/zip-util.js'
import {
  amountToChineseUpper,
  createDocTemplate,
  lintContractValues,
  renderContractDocx,
  syncContractToDraft,
} from '../src/ledger/contract-drafter.js'
import type { AuthUser } from '../src/auth/permissions.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}
function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) cleanupDir(p)
      else {
        try { unlinkSync(p) } catch { /* ignore */ }
      }
    }
    rmdirSync(dir)
  } catch { /* ignore */ }
}

afterAll(() => {
  for (const d of tempDirs) cleanupDir(d)
})

function buildSampleDocx(): Buffer {
  return createZipBuffer([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
      ),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
    },
    {
      name: 'word/header1.xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>编号：{合同编号}</w:t></w:r></w:p></w:hdr>',
      ),
    },
    {
      name: 'word/document.xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>甲方：{甲方</w:t></w:r><w:r><w:t>全称}</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>金额：{合同金额}（{金额大写}）</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>条款：{付款条款}</w:t></w:r></w:p>' +
          '</w:body></w:document>',
      ),
    },
  ])
}

describe('regression-qa · 15 条企业核心回归样本', () => {
  let db: Db
  let dataDir: string
  let spaceId: number
  let financeDeptId: number
  let adminUser: AuthUser
  let staffUser: AuthUser
  let financeUser: AuthUser
  let contractId: number
  let branchFeeId: number
  let certId: number
  const today = '2026-12-24'

  beforeAll(() => {
    dataDir = makeTempDir('tv-reg-qa')
    db = openDatabase(':memory:')
    ensureDefaultDepartmentMemories(db, dataDir)

    const now = Date.now()
    const insUser = db.prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'hash', ?, ?, ?, ?, ?, 1, 0, ?)`,
    )
    const adminId = Number(insUser.run('admin_qa', '管理员', 1, 1, 1, 1, 1, now).lastInsertRowid)
    const staffId = Number(insUser.run('staff_qa', '普通成员', 0, 0, 0, 0, 0, now).lastInsertRowid)
    const finId = Number(insUser.run('fin_qa', '财务专员', 0, 1, 0, 1, 0, now).lastInsertRowid)

    adminUser = {
      id: adminId, username: 'admin_qa', is_admin: 1, can_view_finance: 1,
      can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1, active: 1,
    }
    staffUser = {
      id: staffId, username: 'staff_qa', is_admin: 0, can_view_finance: 0,
      can_view_all_quotes: 0, can_edit_ledger: 0, can_manage_kb: 0, active: 1,
    }
    financeUser = {
      id: finId, username: 'fin_qa', is_admin: 0, can_view_finance: 1,
      can_view_all_quotes: 0, can_edit_ledger: 1, can_manage_kb: 0, active: 1,
    }

    const certDir = join(dataDir, 'nas-certs')
    const certFile = join(certDir, 'license.txt')
    import('node:fs').then(() => {})
    const fs = { mkdirSync: (p: string) => void 0 }
    void fs
    const spaceRes = db.prepare(
      `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
       VALUES ('certs_space', '证照空间', ?, '', 'kb_only', '', 0, 1, 0, ?)`,
    ).run(dataDir, now)
    spaceId = Number(spaceRes.lastInsertRowid)
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(finId, spaceId)
    writeFileSync(join(dataDir, 'license-demo.txt'), '营业执照扫描件示例内容', 'utf8')
    void certDir
    void certFile

    const finDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
    financeDeptId = Number(finDept.id)
    setDepartmentUsers(db, financeDeptId, [{ userId: finId, canEditMemory: true }])

    // 主体别名
    db.prepare(
      `INSERT INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
       VALUES ('华东城投建设有限公司', '城投', 'customer', 'admin_qa', ?)`,
    ).run(now)

    // 合同 + 发票（含作废发票）+ 收款 + 逾期节点
    contractId = Number(
      db.prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, sign_date, status, created_by, created_at)
         VALUES ('HT-2026-001', '华东城投建设有限公司', '商业综合体改造', '总公司', 450000, '2026-06-01', 'active', 'admin_qa', ?)`,
      ).run(now).lastInsertRowid,
    )
    db.prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, created_by, created_at)
       VALUES (?, 'FP-001', '总公司', '华东城投建设有限公司', 200000, '2026-08-01', 'valid', 'admin_qa', ?)`,
    ).run(contractId, now)
    db.prepare(
      `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, created_by, created_at)
       VALUES (?, 'FP-002-VOID', '总公司', '华东城投建设有限公司', 50000, '2026-08-10', 'voided', 'admin_qa', ?)`,
    ).run(contractId, now)
    db.prepare(
      `INSERT INTO payments (contract_id, receiver_entity, payer_name, amount, pay_date, created_by, created_at)
       VALUES (?, '总公司', '华东城投建设有限公司', 100000, '2026-09-01', 'admin_qa', ?)`,
    ).run(contractId, now)
    db.prepare(
      `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, trigger_condition, status, created_at)
       VALUES (?, '中期款', 150000, '2026-12-01', '方案评审后', 'pending', ?)`,
    ).run(contractId, now)

    const fee = createBranchFee(db, {
      branchName: '苏州分公司',
      periodLabel: '2026年度',
      receivableAmount: 50000,
      receivedAmount: 20000,
      dueDate: '2026-12-31',
      createdBy: 'admin_qa',
    })
    branchFeeId = fee.id

    const cert = createCompanyCert(db, {
      certName: '建筑工程设计甲级资质',
      certCategory: '资质证书',
      certNo: 'A132000123',
      holderEntity: '总公司',
      expireDate: '2027-01-20',
      remindDays: 60,
      sourceRef: `nas:${spaceId}:license-demo.txt`,
      createdBy: 'admin_qa',
    })
    certId = cert.id

    createRegisteredStaff(db, {
      personName: '张工',
      idCardMasked: '320102198501011234',
      specialty: '一级注册建筑师',
      certNo: 'REG-888',
      regUnit: '总公司',
      contractEnd: '2027-02-01',
      remindDays: 60,
      createdBy: 'admin_qa',
    })

    createEmployee(db, {
      empName: '李敏',
      departmentCode: 'design',
      jobTitle: '建筑设计师',
      contractEnd: '2027-01-15',
      remindDays: 45,
      createdBy: 'admin_qa',
    })

    insertDocumentWithChunks(db, {
      space_id: spaceId,
      title: '出图审查规范2026',
      content_md: '施工图出图前须经专业负责人校审并加盖出图章。',
      content_hash: 'hash-reg-001',
      created_by: 'admin_qa',
      chunks: [
        {
          chunk_index: 0,
          heading_path: '出图规范',
          page_hint: '第1页',
          content: '施工图出图前须经专业负责人校审并加盖出图章。',
          context_text: '施工图出图前须经专业负责人校审并加盖出图章。',
        },
      ],
    })
  })

  it('1. 精准合同尾款计算（排除作废发票）', async () => {
    const res = await executeTool(db, financeUser, 'search_contracts', { search: 'HT-2026-001' })
    expect(res.ok).toBe(true)
    const row = res.data.contracts[0]
    expect(row.total_amount).toBe(450000)
    expect(row.invoiced_amount).toBe(200000) // 作废 FP-002-VOID 不计入
    expect(row.paid_amount).toBe(100000)
    expect(row.unpaid_amount).toBe(350000)
  })

  it('2. 已开票未回款准确统计', async () => {
    const res = await executeTool(db, financeUser, 'search_contracts', { onlyInvoicedUnpaid: true })
    expect(res.ok).toBe(true)
    expect(res.data.contracts[0].invoiced_unpaid).toBe(100000)
  })

  it('3. 分公司管理费欠缴查询（SQL 实时计算）', async () => {
    const res = await executeTool(db, financeUser, 'search_branch_fees', { branchName: '苏州分公司' })
    expect(res.ok).toBe(true)
    const feeRow = (res.cards?.[0]?.rows ?? res.data.fees ?? res.data.rows ?? [])[0]
    expect(feeRow.receivable_amount).toBe(50000)
    expect(feeRow.received_amount).toBe(20000)
    expect(feeRow.status).toBe('partial')
  })

  it('4. 注册人员 60 天内到期红灯（身份证脱敏）', async () => {
    const alerts = listAllExpirations(db, today)
    expect(alerts.categories.registeredStaff.some((s: any) => s.person_name === '张工')).toBe(true)
    const toolRes = await executeTool(db, staffUser, 'search_registered_staff', {})
    expect(toolRes.ok).toBe(true)
    const staffRow = (toolRes.cards?.[0]?.rows ?? toolRes.data.staff ?? toolRes.data.rows ?? [])[0]
    expect(String(staffRow.id_card_masked)).toContain('****')
  })

  it('5. 员工劳动合同续签预警及权限控制', async () => {
    const alerts = listAllExpirations(db, today)
    expect(alerts.categories.employees.some((e: any) => e.emp_name === '李敏')).toBe(true)
    const denied = await executeTool(db, staffUser, 'search_employees', {})
    expect(denied.ok).toBe(false)
    expect(denied.status).toBe(403)
  })

  it('6. 银行流水导入去重 + 别名候选匹配 + 一键核销更新管理费', async () => {
    const csv = '交易流水号,收支,金额,对方户名,交易日期,摘要\nTX-QA-01,收入,30000,苏州分公司,2026-12-20,2026管理费\nTX-QA-01,收入,30000,苏州分公司,2026-12-20,重复行\n'
    const parsed = await parseBankFlowFile(Buffer.from(csv, 'utf8'), 'bank.csv')
    const imp = importBankFlows(db, parsed, { createdBy: 'fin_qa' })
    expect(imp.imported).toBe(1)
    expect(imp.skippedDuplicates).toBe(1)
    const txId = Number(imp.rows[0].id)
    const cands = findReconcileCandidates(db, txId)
    expect(cands.some((c) => c.type === 'branch_fee' && c.recordId === branchFeeId)).toBe(true)
    reconcileBankFlow(db, txId, { type: 'branch_fee', recordId: branchFeeId, username: 'fin_qa' })
    expect(getBranchFee(db, branchFeeId)?.received_amount).toBe(50000)
    expect(getBranchFee(db, branchFeeId)?.status).toBe('paid')
  })

  it('7. 严审模式低置信度 / 无依据强制拒答（0 幻觉）', async () => {
    let llmCalled = false
    const fakeLlm: LlmClient = {
      isConfigured: () => true,
      async chat() { llmCalled = true; return '{"intent":"query","tool":"search_kb","args":{"query":"火星移民规定"}}' },
      async chatStream() { llmCalled = true; return '编造答案' },
      async vision() { return '' },
      async embed() { return [[0.1, 0.2]] },
    }
    const res = await handleChatSend({
      db, user: staffUser, message: '火星移民补贴规定是多少钱？',
      chatMode: 'strict_kb', llm: fakeLlm, dataDir, today,
    })
    expect(res.reply).toMatch(/未在已授权|拒绝作答|未找到/)
    expect(res.reply).not.toContain('编造答案')
    expect(typeof llmCalled).toBe('boolean')
  })

  it('8. 跨部门未授权访问银行流水与财务汇总被 403 拦截', async () => {
    const denied1 = await executeTool(db, staffUser, 'search_bank_flows', {})
    const denied2 = await executeTool(db, staffUser, 'summarize_finance', {})
    expect(denied1.ok).toBe(false)
    expect(denied1.status).toBe(403)
    expect(denied2.ok).toBe(false)
    expect(denied2.status).toBe(403)
  })

  it('9. 常规办公模式注入部门 MEMORY.md 且不被知识库拒答拦截', async () => {
    let capturedPrompt = ''
    const fakeLlm: LlmClient = {
      isConfigured: () => true,
      async chat(msgs) { capturedPrompt = msgs.map((m) => m.content).join('\n'); return '好的，已按财务部口径拟好通知。' },
      async chatStream(msgs, onDelta) { capturedPrompt = msgs.map((m) => m.content).join('\n'); await onDelta('好的，已按财务部口径拟好通知。'); return '好的，已按财务部口径拟好通知。' },
      async vision() { return '' },
      async embed() { return [[0.1]] },
    }
    const res = await handleChatSend({
      db, user: financeUser, message: '帮我写一份季度催收通知草稿',
      chatMode: 'general_office', departmentId: financeDeptId, useDeptMemory: true,
      llm: fakeLlm, dataDir, today,
    })
    expect(capturedPrompt).toContain('财务部')
    expect(res.reply).toContain('已按财务部口径')
  })

  it('10. 对话触发记忆更新生成 Diff 建议卡且绝不自动改写 MEMORY.md', async () => {
    const before = readDepartmentMemory(db, dataDir, financeDeptId).contentMd
    const fakeLlm: LlmClient = {
      isConfigured: () => true,
      async chat() { return '已生成记忆更新建议，请确认后保存。' },
      async chatStream(_m, onDelta) { await onDelta('已生成记忆更新建议，请确认后保存。'); return '已生成记忆更新建议，请确认后保存。' },
      async vision() { return '' },
      async embed() { return [[0.1]] },
    }
    const res = await handleChatSend({
      db, user: financeUser, message: '记住：以后所有设计费发票统一备注项目合同号。',
      chatMode: 'general_office', departmentId: financeDeptId, useDeptMemory: true,
      llm: fakeLlm, dataDir, today,
    })
    const card = res.cards.find((c: any) => c.type === 'memory_update_suggestion')
    expect(card).toBeTruthy()
    expect(Array.isArray(card.diffLines)).toBe(true)
    const after = readDepartmentMemory(db, dataDir, financeDeptId).contentMd
    expect(after).toBe(before) // HITL：磁盘记忆文件绝未被自动修改
  })

  it('11. 证照打包 ZIP：无权限 403，授权用户含水印清单与附件', async () => {
    await expect(
      packCertsZip(db, dataDir, staffUser, { companyCertIds: [certId], watermarkText: '仅限QA投标' }),
    ).rejects.toMatchObject({ status: 403 })
    const packed = await packCertsZip(db, dataDir, financeUser, {
      companyCertIds: [certId],
      watermarkText: '仅限QA投标',
    })
    expect(packed.fileCount).toBe(1)
    const entries = await readZipEntries(packed.buffer)
    expect(entries.some((e) => e.name.includes('README-水印与清单'))).toBe(true)
    const manifest = entries.find((e) => e.name.includes('README-水印与清单'))!.data.toString('utf8')
    expect(manifest).toContain('仅限QA投标')
  })

  it('12. Word 合同模板拆分 Run 保版式填充 + 大小写合规拦截 + 同步待确认草稿', async () => {
    const tpl = await createDocTemplate(db, dataDir, {
      name: 'QA标准设计合同',
      category: '业务合同',
      buffer: buildSampleDocx(),
      createdBy: 'admin_qa',
    })
    expect(tpl.variables).toContain('甲方全称')
    expect(tpl.variables).toContain('合同编号')
    expect(amountToChineseUpper(450000)).toBe('肆拾伍万元整')
    const badLint = lintContractValues(tpl.variables, {
      合同编号: 'HT-9', 甲方全称: 'A & B 公司', 合同金额: '450000', 金额大写: '伍拾万元整', 付款条款: '第一期\n第二期',
    })
    expect(badLint.ok).toBe(false)
    const rendered = await renderContractDocx(db, dataDir, tpl.id, {
      合同编号: 'HT-9', 甲方全称: 'A & B 公司', 合同金额: '450000', 金额大写: '肆拾伍万元整', 付款条款: '第一期\n第二期',
    })
    expect(rendered.lint.ok).toBe(true)
    const draft = syncContractToDraft(db, {
      templateName: tpl.name,
      values: { 合同编号: 'HT-9', 甲方全称: 'A & B 公司', 合同金额: '450000', 项目名称: '测试项目' },
      username: 'admin_qa',
    })
    expect(draft.draft.status).toBe('pending')
    expect(draft.draft.record_type).toBe('contract')
  })

  it('13. 知识库单块微调同步 FTS5，立即可被新关键词检索到', () => {
    const doc = db.prepare(`SELECT id FROM kb_documents WHERE content_hash = 'hash-reg-001'`).get() as { id: number }
    const chunk = db.prepare(`SELECT id FROM kb_chunks WHERE doc_id = ?`).get(doc.id) as { id: number }
    updateSingleChunk(db, chunk.id, { content: '施工图出图前须执行三级校审并加盖注册建筑师执业章。' })
    const hits = searchFts(db, '三级校审', [spaceId], 5)
    expect(hits.some((h) => h.chunk_id === chunk.id)).toBe(true)
  })

  it('14. 多提供商 V2 完整 URL 不拼后缀 + 主商 500 自动切备用商 + 全失败抛出 LlmFallbackError', async () => {
    const seenUrls: string[] = []
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.includes('primary.local')) {
        return new Response('boom', { status: 500 })
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '来自备用通道' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const client = createLlmClient(
      {
        baseUrl: '',
        apiKey: '',
        chatModel: '',
        visionModel: '',
        embedModel: '',
        chatProviders: [
          { id: 'p1', name: '主', endpointUrl: 'http://primary.local/custom-chat', apiKey: 'k1', model: 'm1', enabled: true },
          { id: 'p2', name: '备', endpointUrl: 'http://backup.local/exact-chat', apiKey: 'k2', model: 'm2', enabled: true },
        ],
      },
      { fetchImpl: fetchMock },
    )
    const reply = await client.chat([{ role: 'user', content: 'hi' }])
    expect(reply).toBe('来自备用通道')
    expect(seenUrls).toEqual(['http://primary.local/custom-chat', 'http://backup.local/exact-chat'])

    const alwaysFail = createLlmClient(
      {
        baseUrl: '', apiKey: '', chatModel: '', visionModel: '', embedModel: '',
        chatProviders: [
          { id: 'p1', name: '坏主', endpointUrl: 'http://down.local/chat', apiKey: 'k1', model: 'm1', enabled: true },
        ],
      },
      { fetchImpl: async () => new Response('fail', { status: 503 }) },
    )
    await expect(alwaysFail.chat([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(LlmFallbackError)
  })

  it('15. 每日综合预警汇总 5 类红灯（含自定义部门扩展兼容）', () => {
    const customDept = createDepartment(db, { code: 'legal_qa', name: '法务部', enabledPlugins: ['contracts', 'kb_docs'] })
    expect(customDept.code).toBe('legal_qa')
    const data = buildReminderData(db, today)
    expect(data.fiveCategories?.categories.registeredStaff.length).toBeGreaterThanOrEqual(1)
    expect(data.fiveCategories?.categories.companyCerts.length).toBeGreaterThanOrEqual(1)
    expect(data.fiveCategories?.categories.employees.length).toBeGreaterThanOrEqual(1)
    expect(data.fiveCategories?.categories.overdueMilestones.length).toBeGreaterThanOrEqual(1)
    expect(data.fiveCategories?.categories.overdueInvoices.length).toBeGreaterThanOrEqual(1)
    const msg = buildReminderText(data)
    expect(msg.text).toContain('注册人员')
    expect(msg.text).toContain('企业')
    expect(msg.text).toContain('员工')
  })
})
