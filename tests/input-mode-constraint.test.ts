import { afterAll, describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { handleChatSend } from '../src/ai/chat-router.js'
import { upsertPendingDraft } from '../src/ai/pending-draft-state.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { ensureProjectTreeSchema } from '../src/ledger/project-tree.js'
import { createApp } from '../src/server/http.js'
import { homeViewJs } from '../src/ui/views/home.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-input-mode-'))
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

function countTable(db: Db, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }
  return Number(row.c)
}

async function setupEnv(llm?: any) {
  const dataDir = makeTempDir()
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  ensureProjectTreeSchema(db)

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
  const adminUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(adminId) as any
  const adminToken = createSession(db, adminId).token

  const { server } = createApp({ db, dataDir, llm })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) })
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  return { db, dataDir, adminUser, adminToken, baseUrl }
}

describe('inputMode · 硬约束（query 禁写 / entry 强录 / auto 兼容）', () => {
  it('query 模式硬拦截一切写入与草稿创建（含「记一笔」「成交价」与 LLM 返回 ingest/draft_update）', async () => {
    let extractCalled = 0
    const fakeLlm = {
      isConfigured: () => true,
      chat: async (messages: any[]) => {
        const sys = String(messages?.[0]?.content ?? '')
        if (sys.includes('台账信息抽取助手')) {
          extractCalled++
          return JSON.stringify({
            record_type: 'quote',
            confidence: 0.99,
            summary: '不应生成的草稿',
            fields: { customer_name: '小金县项目', project_or_product: '设计', amount: 100000 },
          })
        }
        return JSON.stringify({ intent: 'ingest' })
      },
      chatStream: async (_m: any[], onDelta: (t: string) => void) => {
        onDelta('只读查询回复')
        return '只读查询回复'
      },
    }

    const { db, dataDir, adminUser } = await setupEnv(fakeLlm)
    const r1 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      inputMode: 'query',
      message: '记一笔 小金县项目 甲方最终成交价 10万',
    })
    expect(extractCalled).toBe(0)
    expect(countTable(db, 'pending_drafts')).toBe(0)
    expect(countTable(db, 'chat_pending_drafts')).toBe(0)
    expect(countTable(db, 'project_quote_entries')).toBe(0)
    expect(r1.draft).toBeNull()
    expect(r1.cards.some((c: any) => c.type === 'project_quote_confirm')).toBe(false)

    // LLM 返回 draft_update 也必须被覆盖为只读查询
    fakeLlm.chat = async (messages: any[]) => {
      const sys = String(messages?.[0]?.content ?? '')
      if (sys.includes('台账信息抽取助手')) {
        extractCalled++
        return '{}'
      }
      return JSON.stringify({ intent: 'draft_update' })
    }
    const r2 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      sessionId: r1.sessionId,
      inputMode: 'query',
      message: '把刚才金额改成 12万',
    })
    expect(extractCalled).toBe(0)
    expect(countTable(db, 'pending_drafts')).toBe(0)
    expect(countTable(db, 'chat_pending_drafts')).toBe(0)
    expect(countTable(db, 'project_quote_entries')).toBe(0)
    expect(r2.draft).toBeNull()

    // 存在活跃草稿时，query 模式下发「确认」或「附件」也不得写入台账/草稿
    upsertPendingDraft(db, {
      session_id: r1.sessionId,
      draft_id: 'pq:test:1',
      db_draft_id: null,
      draft_type: 'project_quote_entry',
      status: 'draft_ready',
      summary: '小金县项目 甲方最终成交价',
      fields: { project_name: '小金县项目', side: 'client', kind: 'final_deal', party_name: '甲方', amount: 100000 },
      missing_fields: [],
      assumptions: [],
      raw_inputs: ['小金县项目 最终成交价 10万'],
    })
    await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      sessionId: r1.sessionId,
      inputMode: 'query',
      message: '确认',
    })
    expect(countTable(db, 'project_quote_entries')).toBe(0)
    expect(countTable(db, 'chat_pending_drafts')).toBe(1)

    const rFile = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      inputMode: 'query',
      message: '看看这份合同金额',
      file: { buffer: Buffer.from('合同金额 50000 元'), filename: 'contract.txt', mimeType: 'text/plain' },
    })
    expect(rFile.reply).toContain('查一下')
    expect(extractCalled).toBe(0)
    expect(countTable(db, 'pending_drafts')).toBe(0)
  })

  it('entry 模式强制走草稿/报价树卡片（无「记一笔」词、LLM 返回 query/smalltalk 或 general_office 均被覆盖）', async () => {
    let extractCalls = 0
    const fakeLlm = {
      isConfigured: () => true,
      chat: async (messages: any[]) => {
        const sys = String(messages?.[0]?.content ?? '')
        if (sys.includes('台账信息抽取助手')) {
          extractCalls++
          const userText = String(messages?.[messages.length - 1]?.content ?? '')
          if (userText.includes('上海云帆')) {
            return JSON.stringify({
              record_type: 'quote',
              confidence: 0.9,
              summary: '报价：上海云帆贸易 / 官网改版',
              fields: {
                customer_name: '上海云帆贸易',
                project_or_product: '官网改版',
                amount: 3500,
              },
            })
          }
          return JSON.stringify({ record_type: 'none', confidence: 0, note: '信息过少' })
        }
        // 路由器故意返回 smalltalk / query
        return JSON.stringify({ intent: 'smalltalk', reply: '你好呀，今天天气不错' })
      },
      chatStream: async (_m: any[], onDelta: (t: string) => void) => {
        onDelta('不应走通用闲聊或知识库回答')
        return '不应走通用闲聊或知识库回答'
      },
    }

    const { db, dataDir, adminUser } = await setupEnv(fakeLlm)
    const r1 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      chatMode: 'general_office',
      inputMode: 'entry',
      message: '上海云帆贸易 官网改版 3500元',
    })
    expect(extractCalls).toBe(1)
    expect(r1.draft).toBeTruthy()
    expect(r1.draft.record_type).toBe('quote')
    expect(countTable(db, 'pending_drafts')).toBe(1)
    expect(r1.reply).not.toContain('天气不错')
    expect(r1.reply).not.toContain('不应走通用闲聊')

    // 缺失全部要素时返回友好补录提示，而非闲聊或知识库拒答
    const r2 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      inputMode: 'entry',
      message: '你好',
    })
    expect(extractCalls).toBe(2)
    expect(r2.draft).toBeNull()
    expect(r2.reply).not.toContain('天气不错')
    expect(r2.reply).toContain('未能识别')
    expect(r2.reply).toContain('委外分包')

    // 项目最终成交价缺少「记一笔」也强制走 project_quote_confirm 卡片
    const r3 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      llm: fakeLlm as any,
      inputMode: 'entry',
      message: '小金县项目 甲方最终成交价 95万',
    })
    const card = r3.cards.find((c: any) => c.type === 'project_quote_confirm')
    expect(card).toBeTruthy()
    expect(card.detail.project_name).toBe('小金县项目')
    expect(card.detail.side).toBe('client')
    expect(card.detail.kind).toBe('final_deal')
    expect(card.detail.amount).toBe(950000)
  })

  it('entry 模式准确提取委外人员 / 专业 / 合同或口头协定元数据', async () => {
    const { db, dataDir, adminUser } = await setupEnv()

    // 同时包含「无合同 口头协定」时优先归类为 agreement
    const r1 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      inputMode: 'entry',
      message: '张工 委外 建筑专业 8000 无合同 口头协定',
    })
    const c1 = r1.cards.find((c: any) => c.type === 'project_quote_confirm')
    expect(c1).toBeTruthy()
    expect(c1.detail).toMatchObject({
      side: 'subcontract',
      kind: 'quote',
      party_name: '张工',
      specialty: '建筑',
      subcontract_type: 'individual',
      agreement_type: 'agreement',
      amount: 8000,
    })
    expect(c1.detail.project_name).toBe('')
    expect(r1.reply).toContain('个人委外')
    expect(r1.reply).toContain('建筑专业')
    expect(r1.reply).toContain('口头/协定')

    // 签合同 + 项目名前缀
    const r2 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      inputMode: 'entry',
      message: '小金县项目 王工 委外 预算 1.2万 签合同',
    })
    const c2 = r2.cards.find((c: any) => c.type === 'project_quote_confirm')
    expect(c2).toBeTruthy()
    expect(c2.detail).toMatchObject({
      project_name: '小金县项目',
      side: 'subcontract',
      party_name: '王工',
      specialty: '预算',
      subcontract_type: 'individual',
      agreement_type: 'contract',
      amount: 12000,
    })

    // 纯无合同（无口头/协定）
    const r3 = await handleChatSend({
      db,
      user: adminUser,
      dataDir,
      inputMode: 'entry',
      message: '李四 个人分包 给排水 5000 无合同',
    })
    const c3 = r3.cards.find((c: any) => c.type === 'project_quote_confirm')
    expect(c3).toBeTruthy()
    expect(c3.detail).toMatchObject({
      party_name: '李四',
      specialty: '给排水',
      subcontract_type: 'individual',
      agreement_type: 'none',
      amount: 5000,
    })
  })

  it('auto（或省略）保持原有行为，HTTP 路由正确透传 JSON 与 multipart 的 inputMode', async () => {
    const routerHits: string[] = []
    const fakeLlm = {
      isConfigured: () => true,
      chat: async (messages: any[]) => {
        const sys = String(messages?.[0]?.content ?? '')
        if (sys.includes('台账信息抽取助手')) {
          return JSON.stringify({
            record_type: 'quote',
            confidence: 0.9,
            summary: '报价：测试客户 / 方案',
            fields: { customer_name: '测试客户', project_or_product: '方案', amount: 6600 },
          })
        }
        routerHits.push(String(messages?.[messages.length - 1]?.content ?? ''))
        return JSON.stringify({ intent: 'query', tool: 'search_quotes', args: {} })
      },
      chatStream: async (_m: any[], onDelta: (t: string) => void) => {
        onDelta('auto 查询回复')
        return 'auto 查询回复'
      },
    }

    const { db, adminToken, baseUrl } = await setupEnv(fakeLlm)

    // 1) omitted inputMode -> auto（仍走 LLM 路由）
    const resAuto = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '查一下最近报价' }),
    })
    expect(resAuto.status).toBe(200)
    expect(routerHits.length).toBe(1)
    expect(countTable(db, 'pending_drafts')).toBe(0)

    // 2) JSON inputMode='query' 硬拦截「记一笔」
    const resQuery = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '记一笔 小金县项目 甲方最终成交价 10万', inputMode: 'query' }),
    })
    expect(resQuery.status).toBe(200)
    expect(countTable(db, 'pending_drafts')).toBe(0)
    expect(countTable(db, 'project_quote_entries')).toBe(0)

    // 3) JSON inputMode='entry' 强制生成草稿
    const resEntry = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '测试客户 方案 6600元', inputMode: 'entry' }),
    })
    expect(resEntry.status).toBe(200)
    expect(countTable(db, 'pending_drafts')).toBe(1)

    // 4) multipart inputMode='query' 拦截附件入库
    const fd = new FormData()
    fd.append('message', '识别该附件')
    fd.append('inputMode', 'query')
    fd.append('file', new Blob(['合同金额 99999 元'], { type: 'text/plain' }), 'demo.txt')
    const resMp = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminToken}` },
      body: fd,
    })
    expect(resMp.status).toBe(200)
    const mpJson = (await resMp.json()) as any
    expect(mpJson.data.reply).toContain('查一下')
    expect(countTable(db, 'pending_drafts')).toBe(1)

    // 5) 非法 inputMode 返回 400
    const resBad = await fetch(`${baseUrl}/api/chat/send`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '测试', inputMode: 'invalid_mode' }),
    })
    expect(resBad.status).toBe(400)
  })

  it('home.ts 与 home-sse.ts 端到端在 JSON 与 multipart FormData 中透传 inputMode', async () => {
    const captured: Array<{ body: any; isForm: boolean }> = []
    const noopEl = () => ({
      innerHTML: '',
      textContent: '',
      value: '',
      disabled: false,
      style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      getAttribute() { return '' },
      addEventListener() {},
      querySelector() { return null },
      querySelectorAll() { return [] },
    })
    const sandbox: any = {
      TV: {
        esc: (s: any) => String(s ?? ''),
        icon: () => '',
        toast() {},
        state: { me: {}, departments: [] },
        registerView() {},
      },
      document: {
        querySelector: () => noopEl(),
        querySelectorAll: () => [],
      },
      location: { hash: '' },
      FormData,
      Blob,
      TextDecoder,
      fetch: async (_url: string, init: any) => {
        const isForm = init.body instanceof FormData
        captured.push({ body: init.body, isForm })
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ok: true, data: { sessionId: 1, messageId: 1, reply: 'ok' } }),
        }
      },
      console,
    }
    sandbox.window = sandbox
    vm.createContext(sandbox)
    // 校验 homeViewJs 内嵌闭包语法无误且注册了 TV.sseChat
    vm.runInContext(homeViewJs, sandbox)
    expect(typeof sandbox.TV.sseChat).toBe('function')

    // JSON 请求透传 inputMode='query'
    await sandbox.TV.sseChat({ message: '查一下', chatMode: 'strict_kb', inputMode: 'query' }, {})
    expect(captured[0].isForm).toBe(false)
    expect(JSON.parse(captured[0].body).inputMode).toBe('query')

    // multipart FormData 透传 inputMode='entry'
    await sandbox.TV.sseChat(
      {
        message: '记一笔',
        chatMode: 'strict_kb',
        inputMode: 'entry',
        file: new Blob(['hello'], { type: 'text/plain' }),
      },
      {},
    )
    expect(captured[1].isForm).toBe(true)
    expect(captured[1].body.get('inputMode')).toBe('entry')

    // 默认值兜底为 'auto'
    await sandbox.TV.sseChat({ message: '默认', chatMode: 'strict_kb' }, {})
    expect(JSON.parse(captured[2].body).inputMode).toBe('auto')

    // 确认 home.ts 的 hmChatPayload 中显式写入 inputMode:hmState.mode||'auto'
    expect(homeViewJs).toContain("inputMode:hmState.mode||'auto'")
  })
})
