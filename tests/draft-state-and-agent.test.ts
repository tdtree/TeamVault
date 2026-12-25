// Task 专项测试：Draft 宽进 / Commit 严出、Pending Draft 多轮状态机（TTL 10 分钟）、Muse 式工作助理路由
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { createApp } from '../src/server/http.js'
import {
  DEFAULT_QUOTE_DATE_ASSUMPTION,
  shanghaiTodayString,
  validateCommit,
  validateDraft,
} from '../src/ai/draft-validator.js'
import {
  DEFAULT_PENDING_DRAFT_TTL_MS,
  clearPendingDraft,
  getPendingDraft,
  upsertPendingDraft,
} from '../src/ai/pending-draft-state.js'
import { NO_EVIDENCE_REFUSAL, handleChatSend } from '../src/ai/chat-router.js'
import { ensureDefaultDepartmentMemories, listDepartments } from '../src/departments/service.js'

const tempDirs: string[] = []
const worlds: World[] = []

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
      else unlinkSync(full)
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

interface Msg {
  role: string
  content: string
}

interface MockState {
  routerReply: (messages: Msg[]) => any
  extractReply: (messages: Msg[]) => any
  updateReply: (messages: Msg[]) => any
  streamReply: (messages: Msg[]) => string
  routerCalls: Msg[][]
  extractCalls: Msg[][]
  updateCalls: Msg[][]
  streamCalls: Msg[][]
}

function createMockLlm(state: MockState): any {
  return {
    isConfigured: () => true,
    async chat(messages: Msg[]): Promise<string> {
      const sys = String(messages?.[0]?.content ?? '')
      if (sys.includes('路由器')) {
        state.routerCalls.push(messages)
        return JSON.stringify(state.routerReply(messages))
      }
      if (sys.includes('草稿续填助手')) {
        state.updateCalls.push(messages)
        return JSON.stringify(state.updateReply(messages))
      }
      if (sys.includes('台账信息抽取助手')) {
        state.extractCalls.push(messages)
        return JSON.stringify(state.extractReply(messages))
      }
      return JSON.stringify({ intent: 'smalltalk', reply: '您好！' })
    },
    async chatStream(messages: Msg[], onDelta: (t: string) => void | Promise<void>): Promise<string> {
      state.streamCalls.push(messages)
      const text = state.streamReply(messages)
      await onDelta(text)
      return text
    },
    async vision(): Promise<string> {
      return ''
    },
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map(() => [0, 1, 0, 0])
    },
  }
}

interface World {
  db: Db
  dataDir: string
  base: string
  server: ServerType.Server
  state: MockState
  llm: any
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-draft-agent')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  ensureDefaultDepartmentMemories(db, dataDir)
  const state: MockState = {
    routerReply: () => ({ intent: 'ingest' }),
    extractReply: () => ({
      record_type: 'quote',
      confidence: 0.85,
      summary: '报价草稿',
      fields: { project_or_product: '官网改版' },
    }),
    updateReply: () => ({ fields: {} }),
    streamReply: () => '已为您安排好工作清单。',
    routerCalls: [],
    extractCalls: [],
    updateCalls: [],
    streamCalls: [],
  }
  const llm = createMockLlm(state)
  const fetchImpl = (async () => {
    throw new Error('测试禁止访问真实外网')
  }) as unknown as typeof fetch
  const { server } = createApp({ db, dataDir, secretKey, llm, fetchImpl })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  const w: World = { db, dataDir, base: `http://127.0.0.1:${port}`, server, state, llm }
  worlds.push(w)
  return w
}

async function api(
  base: string,
  method: string,
  path: string,
  opts: { cookie?: string; body?: any } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.Cookie = opts.cookie
  let body: string | undefined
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
  return (list.find((c) => c.includes('tv_session=')) ?? '').split(';')[0]
}

function adminUser(db: Db): any {
  return db.prepare(`SELECT * FROM users WHERE username = 'admin'`).get()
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

describe('1. validateDraft 宽进 / validateCommit 严出 & Asia/Shanghai 默认补全', () => {
  it('shanghaiTodayString 按 Asia/Shanghai 计算跨日日期', () => {
    // 2026-12-25 18:30 UTC == 2026-12-26 02:30 Asia/Shanghai
    const utcLate = new Date('2026-12-25T18:30:00Z')
    expect(shanghaiTodayString(utcLate)).toBe('2026-12-26')
  })

  it('quote 缺 quoted_date 时自动补今日并记录 assumptions，缺客户/金额时置 null 不阻塞', () => {
    const res = validateDraft(
      'quote',
      { project_or_product: '官网改版' },
      { department: '业务部', today: '2026-12-25' },
    )
    expect(res.status).toBe('draft_needs_info')
    expect(res.fields.quoted_date).toBe('2026-12-25')
    expect(res.fields.department).toBe('业务部')
    expect(res.assumptions).toContain(DEFAULT_QUOTE_DATE_ASSUMPTION)
    expect(res.fields.customer_name).toBeNull()
    expect(res.fields.amount).toBeNull()
    expect(res.missing_fields).toEqual(['customer_name', 'amount'])
    expect(res.department).toBe('业务部')
  })

  it('补齐全部必填项后 status 变为 draft_ready 且明确日期会移除默认日期假设', () => {
    const res = validateDraft(
      'quote',
      {
        customer_name: '上海云帆贸易',
        project_or_product: '官网改版',
        amount: '3,500元',
        quoted_date: '2026/12/20',
      },
      { department: '业务部', today: '2026-12-25', assumptions: [DEFAULT_QUOTE_DATE_ASSUMPTION] },
    )
    expect(res.status).toBe('draft_ready')
    expect(res.fields.amount).toBe(3500)
    expect(res.fields.quoted_date).toBe('2026-12-20')
    expect(res.missing_fields).toEqual([])
    expect(res.assumptions).not.toContain(DEFAULT_QUOTE_DATE_ASSUMPTION)
  })

  it('validateCommit 严格拒绝缺失或非法金额/日期', () => {
    const bad = validateCommit('quote', {
      customer_name: null,
      project_or_product: '官网改版',
      amount: -10,
      quoted_date: '2026-13-40',
    })
    expect(bad.ok).toBe(false)
    expect(bad.missing_fields).toContain('customer_name')
    expect(bad.errors.length).toBeGreaterThanOrEqual(3)

    const good = validateCommit('quote', {
      customer_name: '上海云帆贸易',
      project_or_product: '官网改版',
      amount: 3500,
      quoted_date: '2026-12-25',
    })
    expect(good.ok).toBe(true)
    expect(good.errors).toEqual([])
  })
})

describe('2. Pending Draft 多轮状态机（TTL 10 分钟 + 续填 + 严出确认 + 取消）', () => {
  it('Turn 1 缺字段草稿 → Turn 2 补齐并合并 raw_inputs → Commit 强校验拦截缺项 → 补齐后入库清空', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const businessDept = listDepartments(w.db).find((d) => d.code === 'business')!

    // Turn 1：只有项目名，缺客户与金额与日期
    w.state.routerReply = () => ({ intent: 'ingest' })
    w.state.extractReply = () => ({
      record_type: 'quote',
      confidence: 0.8,
      summary: '报价：官网改版',
      fields: { project_or_product: '官网改版' },
    })
    const turn1 = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: {
        message: '记一笔官网改版的报价',
        departmentId: Number(businessDept.id),
        department: '业务部',
      },
    })
    expect(turn1.status).toBe(200)
    const d1 = turn1.json.data
    const sessionId = Number(d1.sessionId)
    expect(d1.draft).not.toBeNull()
    expect(d1.draft.draft_status).toBe('draft_needs_info')
    expect(d1.draft.missing_fields).toEqual(['customer_name', 'amount'])
    expect(d1.draft.fields.customer_name).toBeNull()
    expect(d1.draft.fields.amount).toBeNull()
    expect(d1.draft.fields.department).toBe('业务部')
    expect(d1.draft.assumptions).toContain(DEFAULT_QUOTE_DATE_ASSUMPTION)
    expect(d1.pending_draft.draft_type).toBe('quote')
    expect(d1.pending_draft.raw_inputs).toEqual(['记一笔官网改版的报价'])
    expect(d1.pending_draft.expires_at - d1.pending_draft.updated_at).toBe(DEFAULT_PENDING_DRAFT_TTL_MS)

    // 此时直接点击确认入库（Commit）必须被强校验拒绝
    const badConfirm = await api(w.base, 'POST', `/api/drafts/${d1.draft.id}/confirm`, {
      cookie: adminCookie,
      body: {},
    })
    expect(badConfirm.status).toBe(400)
    expect(String(badConfirm.json?.error ?? '')).toMatch(/客户名称|金额/)
    expect((w.db.prepare(`SELECT COUNT(*) AS c FROM quotes`).get() as any).c).toBe(0)

    // REST 查询 pending-draft 仍存活
    const pdRes = await api(w.base, 'GET', `/api/chat/sessions/${sessionId}/pending-draft`, {
      cookie: adminCookie,
    })
    expect(pdRes.status).toBe(200)
    expect(pdRes.json.data.draft_id).toBe(String(d1.draft.id))

    // Turn 2：补充客户名、金额与含税备注（路由识别为 draft_update）
    w.state.routerReply = () => ({ intent: 'draft_update' })
    w.state.updateReply = () => ({
      fields: { customer_name: '上海云帆贸易', amount: 3500, tax_note: '含税6%' },
    })
    const turn2 = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: {
        sessionId,
        message: '客户是上海云帆贸易，金额 3500 元，含税6%',
        departmentId: Number(businessDept.id),
      },
    })
    expect(turn2.status).toBe(200)
    const d2 = turn2.json.data
    expect(d2.draft.draft_status).toBe('draft_ready')
    expect(d2.draft.missing_fields).toEqual([])
    expect(d2.draft.fields.customer_name).toBe('上海云帆贸易')
    expect(d2.draft.fields.project_or_product).toBe('官网改版')
    expect(d2.draft.fields.amount).toBe(3500)
    expect(d2.draft.fields.tax_note).toBe('含税6%')
    expect(d2.pending_draft.raw_inputs).toEqual([
      '记一笔官网改版的报价',
      '客户是上海云帆贸易，金额 3500 元，含税6%',
    ])

    // Turn 3：对话回复「确认入库」完成 Commit 并清空 pending_draft
    const turn3 = await api(w.base, 'POST', '/api/chat/send', {
      cookie: adminCookie,
      body: { sessionId, message: '确认入库' },
    })
    expect(turn3.status).toBe(200)
    expect(turn3.json.data.reply).toContain('已确认入库')
    expect(turn3.json.data.pending_draft).toBeNull()
    expect(getPendingDraft(w.db, sessionId)).toBeNull()

    const quotes = w.db.prepare(`SELECT * FROM quotes`).all() as any[]
    expect(quotes.length).toBe(1)
    expect(quotes[0].customer_name).toBe('上海云帆贸易')
    expect(quotes[0].project_or_product).toBe('官网改版')
    expect(Number(quotes[0].amount)).toBe(3500)
    expect(quotes[0].tax_note).toBe('含税6%')
  })

  it('TTL 过期自动清理 & 取消指令丢弃草稿', async () => {
    const w = await createWorld()
    const admin = adminUser(w.db)
    const info = w.db
      .prepare(`INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (?, 't', 1, 1)`)
      .run(admin.id)
    const sessionId = Number(info.lastInsertRowid)
    upsertPendingDraft(
      w.db,
      {
        session_id: sessionId,
        draft_id: 'd-ttl',
        draft_type: 'quote',
        status: 'draft_needs_info',
        summary: '报价草稿',
        fields: { project_or_product: '小程序', customer_name: null, amount: null },
        missing_fields: ['customer_name', 'amount'],
        assumptions: [],
        raw_inputs: ['小程序报价'],
        ttlMs: 5000,
      },
      1000,
    )
    expect(getPendingDraft(w.db, sessionId, 4000)).not.toBeNull()
    expect(getPendingDraft(w.db, sessionId, 7000)).toBeNull()

    // 取消指令
    upsertPendingDraft(w.db, {
      session_id: sessionId,
      draft_id: 'd-cancel',
      draft_type: 'quote',
      status: 'draft_needs_info',
      summary: '报价草稿',
      fields: { project_or_product: '小程序', customer_name: null, amount: null },
      missing_fields: ['customer_name', 'amount'],
      assumptions: [],
      raw_inputs: ['小程序报价'],
    })
    const cancelled = await handleChatSend({
      db: w.db,
      user: admin,
      sessionId,
      message: '算了不录了',
      llm: w.llm,
      dataDir: w.dataDir,
    })
    expect(cancelled.reply).toContain('已取消')
    expect(cancelled.pending_draft).toBeNull()
    clearPendingDraft(w.db, sessionId)
  })
})

describe('3. Muse 式工作助理路由（严谨查账 + 通用安排工作）', () => {
  it('安排工作/催款计划自动走 agent_task 并前置注入授权逾期数据，不触发严格拒答', async () => {
    const w = await createWorld()
    const now = Date.now()
    w.db
      .prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, status, created_by, created_at)
         VALUES ('HT-MUSE-1', '华东电子', '厂区改造', '总公司', 100000, 'active', 'admin', ?)`,
      )
      .run(now)
    const cid = Number((w.db.prepare(`SELECT id FROM contracts WHERE contract_no = 'HT-MUSE-1'`).get() as any).id)
    w.db
      .prepare(
        `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, status, created_at)
         VALUES (?, '验收款', 30000, '2020-01-01', 'pending', ?)`,
      )
      .run(cid, now)

    w.state.routerReply = () => ({ intent: 'agent_task' })
    w.state.streamReply = () => '本周催款安排：优先跟进华东电子验收款 30000.00 元 [1]。'

    const out = await handleChatSend({
      db: w.db,
      user: adminUser(w.db),
      message: '帮我安排下周的催款计划和沟通话术',
      chatMode: 'strict_kb',
      llm: w.llm,
      dataDir: w.dataDir,
    })
    expect(out.reply).not.toBe(NO_EVIDENCE_REFUSAL)
    expect(out.reply).toContain('华东电子')
    expect(out.citations.length).toBeGreaterThan(0)
    const agentSystem = String(w.state.streamCalls[0]?.[0]?.content ?? '')
    expect(agentSystem).toContain('已授权参考资料')
    expect(agentSystem).toContain('30000.00')
  })

  it('无财务权限成员问催款计划时不会泄露逾期金额', async () => {
    const w = await createWorld()
    const adminCookie = await login(w.base, 'admin', 'admin123')
    const now = Date.now()
    w.db
      .prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount, status, created_by, created_at)
         VALUES ('HT-PRIV-1', '机密客户', '机密项目', '总公司', 999999, 'active', 'admin', ?)`,
      )
      .run(now)
    const cid = Number((w.db.prepare(`SELECT id FROM contracts WHERE contract_no = 'HT-PRIV-1'`).get() as any).id)
    w.db
      .prepare(
        `INSERT INTO contract_milestones (contract_id, stage_name, planned_amount, due_date, status, created_at)
         VALUES (?, '尾款', 888888, '2020-01-01', 'pending', ?)`,
      )
      .run(cid, now)
    await api(w.base, 'POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: 'staff_no_fin',
        password: 'member123',
        display_name: '普通成员',
        can_view_finance: 0,
        can_edit_ledger: 1,
      },
    })
    const plain = w.db.prepare(`SELECT * FROM users WHERE username = 'staff_no_fin'`).get() as any
    w.state.routerReply = () => ({ intent: 'agent_task' })
    w.state.streamReply = () => '已生成通用催款沟通模板，金额请填写【待补充】。'
    const out = await handleChatSend({
      db: w.db,
      user: plain,
      message: '帮我安排催款计划',
      chatMode: 'strict_kb',
      llm: w.llm,
      dataDir: w.dataDir,
    })
    expect(out.citations).toEqual([])
    const agentSystem = String(w.state.streamCalls[0]?.[0]?.content ?? '')
    expect(agentSystem).not.toContain('888888')
    expect(agentSystem).not.toContain('机密客户')
  })

  it('回归：strict_kb 下纯知识库事实查询无依据时仍严格拒答', async () => {
    const w = await createWorld()
    w.state.routerReply = () => ({ intent: 'query', tool: 'search_kb', args: { query: '不存在的制度' } })
    const out = await handleChatSend({
      db: w.db,
      user: adminUser(w.db),
      message: '知识库里差旅报销怎么规定？',
      chatMode: 'strict_kb',
      llm: w.llm,
      dataDir: w.dataDir,
    })
    expect(out.reply).toBe(NO_EVIDENCE_REFUSAL)
    expect(w.state.streamCalls.length).toBe(0)
  })
})
