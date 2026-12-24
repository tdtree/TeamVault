// Wave 2A-2：双模式零幻觉对话路由 + 6 个新白名单工具 + 部门记忆 Diff 卡 + 单切片编辑
import { describe, it, expect, afterAll } from 'vitest'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { openDatabase, ensureInitialAdmin, type Db } from '../src/ledger/db.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { createApp } from '../src/server/http.js'
import { NO_EVIDENCE_REFUSAL, executeTool, handleChatSend } from '../src/ai/chat-router.js'
import { GENERAL_OFFICE_SYSTEM, MEMORY_MAX_CHARS, detectMemoryUpdateIntent, proposeMemoryUpdate } from '../src/ai/prompts.js'
import { ensureDefaultDepartmentMemories, listDepartments, resolveMemoryFilePath } from '../src/departments/service.js'
import { searchFts } from '../src/kb/db.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

// 逐项清理临时目录（不使用任何递归删除 API）
function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
      else unlinkSync(full)
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

function isoDate(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86400000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function f32Blob(values: number[]): Buffer {
  const buf = Buffer.allocUnsafe(values.length * 4)
  for (let i = 0; i < values.length; i++) buf.writeFloatLE(values[i], i * 4)
  return buf
}

interface Msg {
  role: string
  content: string
}

interface MockState {
  streamCalls: Msg[][]
  chatCalls: Msg[][]
  embedCalls: string[][]
  routerReply: any
  streamReply: string
  embedVector: number[]
}

function createMockLlm(state: MockState): any {
  return {
    isConfigured: () => true,
    async chat(messages: Msg[]): Promise<string> {
      state.chatCalls.push(messages)
      const sys = String(messages?.[0]?.content ?? '')
      if (sys.includes('路由器')) return JSON.stringify(state.routerReply)
      return JSON.stringify({ intent: 'smalltalk', reply: '好的' })
    },
    async chatStream(messages: Msg[], onDelta: (t: string) => void | Promise<void>): Promise<string> {
      state.streamCalls.push(messages)
      await onDelta(state.streamReply)
      return state.streamReply
    },
    async vision(): Promise<string> {
      return '不支持的视觉调用'
    },
    async embed(texts: string[]): Promise<number[][]> {
      state.embedCalls.push(texts)
      return texts.map(() => [...state.embedVector])
    },
  }
}

interface World {
  db: Db
  dataDir: string
  base: string
  server: ServerType
  state: MockState
}

const worlds: World[] = []

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-2a2')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  ensureDefaultDepartmentMemories(db, dataDir)
  const state: MockState = {
    streamCalls: [],
    chatCalls: [],
    embedCalls: [],
    routerReply: { intent: 'query', tool: 'search_kb', args: { query: '差旅报销' } },
    streamReply: '这是模型自由发挥的答案，不在任何资料中。',
    embedVector: [1, 0, 0, 0],
  }
  const fetchImpl = (async () => {
    throw new Error('测试环境禁止访问真实外网')
  }) as unknown as typeof fetch
  const { server } = createApp({
    db,
    dataDir,
    secretKey,
    llm: createMockLlm(state),
    fetchImpl,
  })
  await new Promise<void>((resolve, reject) => {
    const onErr = (e: Error): void => reject(e)
    server.once('error', onErr)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onErr)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  const w: World = { db, dataDir, base: `http://127.0.0.1:${port}`, server, state }
  worlds.push(w)
  return w
}

interface ApiResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: any
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await fetch(`${base}${path}`, { method, headers, body })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: res.status, headers: res.headers, text, json }
}

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await api(base, 'POST', '/api/auth/login', { body: { username, password } })
  expect(res.status).toBe(200)
  const headerAny = res.headers as any
  const list: string[] =
    typeof headerAny.getSetCookie === 'function'
      ? headerAny.getSetCookie()
      : [res.headers.get('set-cookie') ?? '']
  const raw = list.find((c) => c.includes('tv_session=')) ?? ''
  return raw.split(';')[0]
}

async function createMember(
  w: World,
  adminCookie: string,
  username: string,
  opts: {
    canViewFinance?: number
    canEditLedger?: number
    canManageKb?: number
    spaceIds?: number[]
  } = {},
): Promise<{ cookie: string; row: any }> {
  const password = 'member123'
  const res = await api(w.base, 'POST', '/api/users', {
    cookie: adminCookie,
    body: {
      username,
      password,
      display_name: `成员-${username}`,
      is_admin: 0,
      can_view_finance: opts.canViewFinance ?? 0,
      can_view_all_quotes: 0,
      can_edit_ledger: opts.canEditLedger ?? 0,
      can_manage_kb: opts.canManageKb ?? 0,
      space_ids: opts.spaceIds ?? [],
    },
  })
  expect(res.status).toBe(200)
  const cookie = await login(w.base, username, password)
  const row = w.db.prepare(`SELECT * FROM users WHERE username = ?`).get(username)
  return { cookie, row }
}

function adminRow(db: Db): any {
  return db.prepare(`SELECT * FROM users WHERE username = ?`).get('admin')
}

function seedLedgerRows(db: Db): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'admin', ?)`,
  ).run('HT-2A2-1', '华东电子', '厂区改造', '总公司', 100000, now)
  const contractId = Number(
    (db.prepare(`SELECT id FROM contracts WHERE contract_no = ?`).get('HT-2A2-1') as any).id,
  )
  db.prepare(
    `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
  ).run(contractId, '验收款', 30000, '2020-01-01', now)
  db.prepare(
    `INSERT INTO invoices (contract_id, invoice_no, issuer_entity, buyer_name, amount, issue_date, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'valid', 'admin', ?)`,
  ).run(contractId, 'FP-2A2-1', '总公司', '华东电子', 20000, '2020-01-01', now)
  db.prepare(
    `INSERT INTO bank_transactions (tx_no, account_name, direction, amount, counterparty_name, tx_date, summary, reconcile_status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'unmatched', 'admin', ?)`,
  ).run('TX-2A2-1', '基本户', 'in', 20000, '华东电子', '2026-01-05', '货款', now)
  db.prepare(
    `INSERT INTO branch_management_fees (branch_name, period_label, contract_id, calc_rule, receivable_amount, received_amount, due_date, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'unpaid', 'admin', ?)`,
  ).run('华东分公司', '2026Q1', contractId, '合同额 3%', 3000, 0, '2026-03-31', now)
  db.prepare(
    `INSERT INTO company_certs (cert_name, cert_category, cert_no, holder_entity, expire_date, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'admin', ?)`,
  ).run('建筑机电安装一级', '资质证书', 'ZS-2A2-1', '总公司', isoDate(15), now)
  db.prepare(
    `INSERT INTO registered_staff (person_name, id_card_masked, specialty, cert_no, reg_unit, contract_end, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', 'admin', ?)`,
  ).run('张三', '3301**********1234', '一级建造师', 'ZC-2A2-1', '总公司', isoDate(20), now)
  db.prepare(
    `INSERT INTO employees (emp_name, department_code, job_title, hire_date, probation_end, contract_start, contract_end, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'admin', ?)`,
  ).run('李四', 'design', '设计师', '2024-01-01', '2024-04-01', '2024-01-01', isoDate(25), now)
  db.prepare(
    `INSERT INTO expirations (target_name, category, expire_date, remind_days, status, created_by, created_at)
     VALUES (?, ?, ?, 30, 'active', 'admin', ?)`,
  ).run('安全生产许可证', '资质', isoDate(10), now)
}

afterAll(async () => {
  for (const w of worlds) {
    try {
      await new Promise<void>((resolve) => w.server.close(() => resolve()))
    } catch {
      /* ignore */
    }
    try {
      w.db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

// ==================== 1. 严格知识库模式拒答闸门 ====================

describe('strict_kb 零幻觉拒答闸门', () => {
  it('低相似度知识库命中在 strict_kb 下确定性拒答，且不调用总结模型', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const docRes = await api(w.base, 'POST', '/api/kb/docs', {
      cookie: adminCookie,
      body: {
        title: '差旅报销制度',
        category: '制度',
        content_md: '# 差旅报销制度\n员工出差后需在 7 个工作日内提交报销单。',
      },
    })
    expect(docRes.status).toBe(200)
    const docId = Number(docRes.json.data.id)
    // 切片向量与查询向量正交（余弦相似度 0 < 0.52）
    w.db
      .prepare(`UPDATE kb_chunks SET embedding = ?, embed_dim = 4 WHERE doc_id = ?`)
      .run(f32Blob([1, 0, 0, 0]), docId)
    w.state.embedVector = [0, 1, 0, 0]

    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: { message: '知识库里差旅报销怎么规定？', chatMode: 'strict_kb' },
    })
    expect(res.status).toBe(200)
    const data = res.json.data
    expect(data.reply).toBe(NO_EVIDENCE_REFUSAL)
    expect(data.citations).toEqual([])
    // 总结模型绝不被调用 → 没有幻觉空间
    expect(w.state.streamCalls.length).toBe(0)
    expect(res.text).not.toContain('模型自由发挥')
  })

  it('通用办公模式跳过拒答闸门，即使知识库无命中也会正常作答', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    w.state.streamReply = '可直接这样写：关于差旅报销的内部通知……'
    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: { message: '帮我起草一份差旅报销通知', chatMode: 'general_office' },
    })
    expect(res.status).toBe(200)
    expect(res.json.data.reply).toContain('差旅报销的内部通知')
    const systems = w.state.streamCalls.map((m) => String(m[0]?.content ?? ''))
    expect(systems.some((s) => s.includes(GENERAL_OFFICE_SYSTEM.slice(0, 20)))).toBe(true)
    // 通用办公模式不调用路由器（不检索知识库）
    expect(w.state.chatCalls.length).toBe(0)
  })

  it('auto 模式无依据时回退通用办公回答', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    await api(w.base, 'POST', '/api/kb/docs', {
      cookie: adminCookie,
      body: { title: '差旅报销制度', content_md: '# 差旅报销制度\n7 个工作日内提交报销单。' },
    })
    const docId = Number(
      (w.db.prepare(`SELECT id FROM kb_documents WHERE title = ?`).get('差旅报销制度') as any).id,
    )
    w.db
      .prepare(`UPDATE kb_chunks SET embedding = ?, embed_dim = 4 WHERE doc_id = ?`)
      .run(f32Blob([1, 0, 0, 0]), docId)
    w.state.embedVector = [0, 1, 0, 0]
    w.state.streamReply = '通用办公回退答案'

    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: { message: '知识库里差旅报销怎么规定？', chatMode: 'auto' },
    })
    expect(res.status).toBe(200)
    expect(res.json.data.reply).toBe('通用办公回退答案')
  })
})

// ==================== 2. 部门记忆注入与 Diff 建议卡 ====================

describe('部门记忆注入（截断 3000 字）与 HITL 更新建议卡', () => {
  it('general_office 注入部门 MEMORY.md（上限 3000 字）', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const finance = listDepartments(w.db).find((d) => d.code === 'finance')!
    const head = '## 财务部记忆\n差旅报销必须附发票扫描件。\n'
    const marker = '这段文字在截断之后不可见'
    const longMd = `${head}${'A'.repeat(3200)}${marker}\n`
    const filePath = join(w.dataDir, 'departments', 'finance', 'MEMORY.md')
    writeFileSync(filePath, longMd, 'utf8')

    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: {
        message: '帮我润色一段财务通知',
        chatMode: 'general_office',
        departmentId: Number(finance.id),
      },
    })
    expect(res.status).toBe(200)
    const system = String(w.state.streamCalls[0]?.[0]?.content ?? '')
    expect(system).toContain('差旅报销必须附发票扫描件')
    expect(system).toContain('财务部')
    expect(system).not.toContain(marker)
    // 注入的记忆不超过 3000 字
    const injected = system.slice(system.indexOf('--- 部门记忆开始 ---'))
    expect(injected.length).toBeLessThan(MEMORY_MAX_CHARS + 200)
  })

  it('记忆更新意图只产出 memory_update_suggestion Diff 卡，磁盘 MEMORY.md 保持不变', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const finance = listDepartments(w.db).find((d) => d.code === 'finance')!
    const filePath = resolveMemoryFilePath(w.dataDir, 'finance')
    const before = readFileSync(filePath, 'utf8')

    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: {
        message: '记住：以后差旅报销一律附发票扫描件',
        chatMode: 'general_office',
        departmentId: Number(finance.id),
      },
    })
    expect(res.status).toBe(200)
    const cards = res.json.data.cards
    expect(Array.isArray(cards)).toBe(true)
    expect(cards.length).toBe(1)
    const card = cards[0]
    expect(card.type).toBe('memory_update_suggestion')
    expect(card.title).toBe('部门记忆更新建议')
    expect(Number(card.departmentId)).toBe(Number(finance.id))
    expect(card.departmentName).toBe(finance.name)
    expect(card.currentMd).toBe(before)
    expect(card.proposedMd).toContain('以后差旅报销一律附发票扫描件')
    expect(card.proposedMd).toContain(before.trim().split('\n')[0])
    expect(card.proposedMd.length).toBeGreaterThan(before.length)
    expect(Array.isArray(card.diffLines)).toBe(true)
    expect(card.diffLines.some((l: any) => l.kind === 'add' && l.line.includes('发票扫描件'))).toBe(
      true,
    )
    expect(card.diffLines.some((l: any) => l.kind === 'del')).toBe(false)
    expect(typeof card.changeSummary).toBe('string')
    expect(card.canEditMemory).toBe(true)
    // 未自动写入磁盘
    expect(readFileSync(filePath, 'utf8')).toBe(before)
  })

  it('detectMemoryUpdateIntent / proposeMemoryUpdate 纯函数行为', () => {
    expect(detectMemoryUpdateIntent('今天天气不错').isUpdate).toBe(false)
    for (const phrase of [
      '记住：周报周一提交',
      '记住:周报周一提交',
      '记住以后周报周一提交',
      '更正一下，周报周二提交',
      '更新部门记忆：周报周二提交',
      '以后统一用模板 A',
      '约定如下：报价单必须双人复核',
    ]) {
      const r = detectMemoryUpdateIntent(phrase)
      expect(r.isUpdate, phrase).toBe(true)
      expect(r.fact.length).toBeGreaterThan(0)
    }
    const base = '# 部门记忆\n\n## 职责\n- 财务核算\n'
    const p1 = proposeMemoryUpdate(base, '报价单必须双人复核')
    expect(p1.proposedMd).toContain('- 财务核算')
    expect(p1.proposedMd).toContain('## 对话迭代约定')
    expect(p1.proposedMd).toContain('- 报价单必须双人复核')
    // 已有小节时插到小节末尾，而不是文末
    const withSection = '# 部门记忆\n\n## 对话迭代约定\n- 旧约定\n\n## 职责\n- 财务核算\n'
    const p2 = proposeMemoryUpdate(withSection, '新约定')
    const lines = p2.proposedMd.split('\n')
    expect(lines.indexOf('- 新约定')).toBeLessThan(lines.indexOf('## 职责'))
    expect(p2.proposedMd).toContain('- 旧约定')
    expect(p2.proposedMd).toContain('- 财务核算')
  })
})

// ==================== 3. 6 个新白名单工具 ====================

describe('6 个新白名单工具（参数化 SQL + 权限校验）', () => {
  it('6 个工具在管理员下均可正常返回数据', async () => {
    const w = await createWorld()
    seedLedgerRows(w.db)
    const admin = adminRow(w.db)

    const bank = await executeTool(w.db, admin, 'search_bank_flows', { search: '华东电子' })
    expect(bank.ok).toBe(true)
    expect(bank.data.count).toBe(1)
    expect(bank.citations.length).toBe(1)
    expect(bank.cards.length).toBe(1)

    const fees = await executeTool(w.db, admin, 'search_branch_fees', { search: '华东' })
    expect(fees.ok).toBe(true)
    expect(fees.data.count).toBe(1)
    expect(fees.data.fees[0].branch_name).toBe('华东分公司')

    const certs = await executeTool(w.db, admin, 'search_company_certs', { search: '机电安装' })
    expect(certs.ok).toBe(true)
    expect(certs.data.count).toBe(1)
    expect(certs.data.certs[0].days_left).toBe(15)

    const staff = await executeTool(w.db, admin, 'search_registered_staff', { specialty: '建造师' })
    expect(staff.ok).toBe(true)
    expect(staff.data.count).toBe(1)
    expect(staff.data.staff[0].id_card_masked).toBe('3301**********1234')
    // 绝不返回完整身份证号列
    expect(JSON.stringify(staff)).not.toContain('id_card"')
    expect(JSON.stringify(staff)).not.toMatch(/\b\d{17}[\dXx]\b/)

    const employees = await executeTool(w.db, admin, 'search_employees', { departmentCode: 'design' })
    expect(employees.ok).toBe(true)
    expect(employees.data.count).toBe(1)
    expect(employees.data.employees[0].emp_name).toBe('李四')

    const all = await executeTool(w.db, admin, 'list_all_expirations', { withinDays: 60 })
    expect(all.ok).toBe(true)
    const counts = all.data.counts
    expect(counts.registered_staff).toBe(1)
    expect(counts.company_certs).toBe(1)
    expect(counts.employees).toBe(1)
    expect(counts.contract_milestones).toBe(1)
    expect(counts.invoiced_unpaid).toBe(1)
    expect(counts.expirations).toBe(1)
    expect(all.data.items.some((i: any) => i.category === 'contract_milestones')).toBe(true)
    expect(all.citations.length).toBeGreaterThan(0)
    expect(all.cards[0].type).toBe('all_expirations')
  })

  it('财务类工具（银行流水/分公司管理费）无 can_view_finance 一律 403', async () => {
    const w = await createWorld()
    seedLedgerRows(w.db)
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const member = await createMember(w, adminCookie, 'plain_user', { canEditLedger: 1 })
    for (const tool of ['search_bank_flows', 'search_branch_fees']) {
      const res = await executeTool(w.db, member.row, tool, {})
      expect(res.ok, tool).toBe(false)
      expect(res.status, tool).toBe(403)
      expect(JSON.stringify(res)).not.toContain('华东电子')
    }
    // 金融权限成员可以查
    const financeMember = await createMember(w, adminCookie, 'fin_user', { canViewFinance: 1 })
    const okRes = await executeTool(w.db, financeMember.row, 'search_bank_flows', {})
    expect(okRes.ok).toBe(true)
    expect(okRes.data.count).toBe(1)
    // 无权限成员在 list_all_expirations 中看不到财务类逾期
    const gate = await executeTool(w.db, member.row, 'list_all_expirations', { withinDays: 60 })
    expect(gate.ok).toBe(true)
    expect(gate.data.counts.contract_milestones).toBe(0)
    expect(gate.data.counts.invoiced_unpaid).toBe(0)
  })

  it('search_employees 需 is_admin/can_view_finance/can_edit_ledger', async () => {
    const w = await createWorld()
    seedLedgerRows(w.db)
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const noPerm = await createMember(w, adminCookie, 'no_emp_perm', {
      canEditLedger: 0,
      canViewFinance: 0,
    })
    const denied = await executeTool(w.db, noPerm.row, 'search_employees', {})
    expect(denied.ok).toBe(false)
    expect(denied.status).toBe(403)
    expect(JSON.stringify(denied)).not.toContain('李四')

    const editor = await createMember(w, adminCookie, 'emp_editor', { canEditLedger: 1 })
    const allowed = await executeTool(w.db, editor.row, 'search_employees', {})
    expect(allowed.ok).toBe(true)
    expect(allowed.data.count).toBe(1)
  })

  it('参数化 SQL：注入串只当普通关键词，裸 SQL 关键字被拒且不破坏表结构', async () => {
    const w = await createWorld()
    seedLedgerRows(w.db)
    const admin = adminRow(w.db)
    // 无 SQL 关键字的引号注入串：参数化后只能当普通模糊文本
    const quoteAttack = `%' OR '1'='1`
    const res = await executeTool(w.db, admin, 'search_bank_flows', { search: quoteAttack })
    expect(res.ok).toBe(true)
    expect(res.data.count).toBe(0)
    // 含裸 SQL 关键字的参数在工具层就被拒绝
    const sqlAttack = `'; DROP TABLE bank_transactions; --`
    const rejected = await executeTool(w.db, admin, 'search_bank_flows', { search: sqlAttack })
    expect(rejected.ok).toBe(false)
    expect(String(rejected.error)).toMatch(/SQL/)
    const countRow = w.db.prepare(`SELECT COUNT(*) AS c FROM bank_transactions`).get() as any
    expect(Number(countRow.c)).toBe(1)
    // 合法白名单外的工具名仍然被拒
    const unknown = await executeTool(w.db, admin, 'run_sql', {})
    expect(unknown.ok).toBe(false)
  })
})

// ==================== 4. 单切片编辑 ====================

describe('PUT /api/kb/chunks/:id 单切片编辑', () => {
  async function createDoc(w: World, adminCookie: string, spaceId?: number): Promise<number> {
    const res = await api(w.base, 'POST', '/api/kb/docs', {
      cookie: adminCookie,
      body: {
        ...(spaceId ? { space_id: spaceId } : {}),
        title: '报销制度',
        content_md: '# 报销制度\n旧内容：报销需在 7 个工作日内提交。',
      },
    })
    expect(res.status).toBe(200)
    const docId = Number(res.json.data.id)
    const chunksRes = await api(w.base, 'GET', `/api/kb/docs/${docId}/chunks`, { cookie: adminCookie })
    expect(chunksRes.status).toBe(200)
    return Number(chunksRes.json.data[0].id)
  }

  it('更新 kb_chunks 并同步重建 kb_chunks_fts（searchFts 立即可搜到）', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const space = w.db.prepare(`SELECT id FROM mount_spaces WHERE code = 'manual_public'`).get() as any
    const spaceId = Number(space.id)
    const chunkId = await createDoc(w, adminCookie)
    const before = searchFts(w.db, '旧内容', [spaceId], 10)
    expect(before.some((h) => h.chunk_id === chunkId)).toBe(true)

    const res = await api(w.base, 'PUT', `/api/kb/chunks/${chunkId}`, {
      cookie: adminCookie,
      body: { content: '报销新规：量子奶酪发票必须在 3 个工作日内提交。', heading_path: '报销制度/新规' },
    })
    expect(res.status).toBe(200)
    const updated = res.json.data
    expect(Number(updated.id)).toBe(chunkId)
    expect(updated.content).toContain('量子奶酪')
    expect(updated.heading_path).toBe('报销制度/新规')
    expect(updated.context_text).toContain('量子奶酪')
    expect(updated.segmented_text.length).toBeGreaterThan(0)

    const row = w.db.prepare(`SELECT * FROM kb_chunks WHERE id = ?`).get(chunkId) as any
    expect(row.content).toContain('量子奶酪')

    const hitNew = searchFts(w.db, '量子奶酪', [spaceId], 10)
    expect(hitNew.some((h) => h.chunk_id === chunkId)).toBe(true)
    // 旧内容不再命中该切片
    const hitOld = searchFts(w.db, '旧内容', [spaceId], 10)
    expect(hitOld.some((h) => h.chunk_id === chunkId)).toBe(false)
    // 审计日志
    const audit = w.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'update_kb_chunk' AND target_id = ?`)
      .get(String(chunkId)) as any
    expect(audit).toBeTruthy()
  })

  it('空内容 400、缺 can_manage_kb 403、无空间权限 403、切片不存在 404', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const spaceA = (
      await api(w.base, 'POST', '/api/spaces', {
        cookie: adminCookie,
        body: { code: 'chunk-a', name: '切片空间A', ingest_mode: 'kb_only' },
      })
    ).json.data.id as number
    const spaceB = (
      await api(w.base, 'POST', '/api/spaces', {
        cookie: adminCookie,
        body: { code: 'chunk-b', name: '切片空间B', ingest_mode: 'kb_only' },
      })
    ).json.data.id as number
    const chunkId = await createDoc(w, adminCookie, spaceA)

    const empty = await api(w.base, 'PUT', `/api/kb/chunks/${chunkId}`, {
      cookie: adminCookie,
      body: { content: '   ' },
    })
    expect(empty.status).toBe(400)

    const missing = await api(w.base, 'PUT', '/api/kb/chunks/999999', {
      cookie: adminCookie,
      body: { content: '任意内容' },
    })
    expect(missing.status).toBe(404)

    // 无 can_manage_kb
    const noKb = await createMember(w, adminCookie, 'no_kb_perm', {
      canManageKb: 0,
      spaceIds: [spaceA],
    })
    const deniedKb = await api(w.base, 'PUT', `/api/kb/chunks/${chunkId}`, {
      cookie: noKb.cookie,
      body: { content: '越权改写' },
    })
    expect(deniedKb.status).toBe(403)

    // 有 can_manage_kb 但无该空间权限
    const otherSpace = await createMember(w, adminCookie, 'kb_other_space', {
      canManageKb: 1,
      spaceIds: [spaceB],
    })
    const deniedSpace = await api(w.base, 'PUT', `/api/kb/chunks/${chunkId}`, {
      cookie: otherSpace.cookie,
      body: { content: '跨空间越权改写' },
    })
    expect(deniedSpace.status).toBe(403)

    // 合法授权成员可以编辑
    const allowed = await createMember(w, adminCookie, 'kb_space_a', {
      canManageKb: 1,
      spaceIds: [spaceA],
    })
    const okRes = await api(w.base, 'PUT', `/api/kb/chunks/${chunkId}`, {
      cookie: allowed.cookie,
      body: { content: '授权成员改写的新切片内容：蓝鲸流程' },
    })
    expect(okRes.status).toBe(200)
    const hits = searchFts(w.db, '蓝鲸流程', [spaceA], 10)
    expect(hits.some((h) => h.chunk_id === chunkId)).toBe(true)
  })
})

// ==================== 5. 会话保存 chat_mode / department_id ====================

describe('对话模式与会话字段', () => {
  it('chat_sessions 保存 chat_mode 与 department_id，非法模式 400', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const finance = listDepartments(w.db).find((d) => d.code === 'finance')!
    const res = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: {
        message: '帮我写一段通知',
        chatMode: 'general_office',
        departmentId: Number(finance.id),
      },
    })
    expect(res.status).toBe(200)
    const sessionId = Number(res.json.data.sessionId)
    const session = w.db.prepare(`SELECT * FROM chat_sessions WHERE id = ?`).get(sessionId) as any
    expect(session.chat_mode).toBe('general_office')
    expect(Number(session.department_id)).toBe(Number(finance.id))

    const bad = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: { message: '你好', chatMode: 'free_roam' },
    })
    expect(bad.status).toBe(400)
  })

  it('handleChatSend 直接调用：strict_kb 低相似度同样拒答', async () => {
    const w = await createWorld()
    const admin = adminRow(w.db)
    const docRes = await api(w.base, 'POST', '/api/kb/docs', {
      cookie: await login(w.base, 'admin', 'admin123'),
      body: { title: '报销制度', content_md: '# 报销制度\n报销需在 7 个工作日内提交。' },
    })
    const docId = Number(docRes.json.data.id)
    w.db
      .prepare(`UPDATE kb_chunks SET embedding = ?, embed_dim = 4 WHERE doc_id = ?`)
      .run(f32Blob([1, 0, 0, 0]), docId)
    w.state.embedVector = [0, 1, 0, 0]
    const out = await handleChatSend({
      db: w.db,
      user: admin,
      message: '知识库里差旅报销怎么规定？',
      llm: createMockLlm(w.state),
      chatMode: 'strict_kb',
      dataDir: w.dataDir,
    })
    expect(out.reply).toBe(NO_EVIDENCE_REFUSAL)
    expect(w.state.streamCalls.length).toBe(0)
  })
})
