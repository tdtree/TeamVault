// 专项测试：中文金额识别、报价明细与扩展项次、自动分类/自动建类、HTTP Range 视频流与 PDF 图片页接口
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type ServerType from 'node:http'
import { ensureInitialAdmin, openDatabase, type Db } from '../src/ledger/db.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { createApp } from '../src/server/http.js'
import { normalizeAmountValue, validateDraft } from '../src/ai/draft-validator.js'
import { extractLedgerFromText } from '../src/ai/ingest.js'
import { executeTool } from '../src/ai/chat-router.js'
import { listCustomCategories, listCustomRecords } from '../src/ledger/custom-records.js'
import { confirmDraft } from '../src/ledger/drafts.js'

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

interface World {
  db: Db
  dataDir: string
  base: string
  server: ServerType.Server
  llm: any
  extractReply: any
}

async function createWorld(): Promise<World> {
  const dataDir = makeTempDir('tv-flex-pv')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  ensureInitialAdmin(db, {
    username: 'admin',
    passwordHash: hashPassword('admin123'),
    displayName: '系统管理员',
  })
  const w: World = {
    db,
    dataDir,
    base: '',
    server: null as any,
    extractReply: { record_type: 'none', fields: {} },
    llm: null,
  }
  w.llm = {
    isConfigured: () => true,
    async chat() {
      return JSON.stringify(w.extractReply)
    },
    async chatStream(_m: any, onDelta: any) {
      await onDelta('ok')
      return 'ok'
    },
    async vision() {
      return ''
    },
    async embed(texts: string[]) {
      return texts.map(() => [0.1, 0.2, 0.3, 0.4])
    },
  }
  const fetchImpl = (async () => {
    throw new Error('no network')
  }) as unknown as typeof fetch
  const { server } = createApp({ db, dataDir, secretKey, llm: w.llm, fetchImpl })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  w.server = server
  w.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  worlds.push(w)
  return w
}

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const hdr: any = res.headers
  const list: string[] = typeof hdr.getSetCookie === 'function' ? hdr.getSetCookie() : [res.headers.get('set-cookie') ?? '']
  return (list.find((c) => c.includes('tv_session=')) ?? '').split(';')[0]
}

afterAll(async () => {
  for (const w of worlds) {
    await new Promise<void>((resolve) => w.server.close(() => resolve()))
    w.db.close()
  }
  for (const d of tempDirs) removeTempDir(d)
})

describe('1. 中文金额与灵活明细/扩展项次校验', () => {
  it('normalizeAmountValue 支持 1.83万 / 2.5w / 18,300元 / 一万八千三 / 三千五', () => {
    expect(normalizeAmountValue('1.83万')).toBe(18300)
    expect(normalizeAmountValue('1.83万元')).toBe(18300)
    expect(normalizeAmountValue('2.5w')).toBe(25000)
    expect(normalizeAmountValue('￥18,300元')).toBe(18300)
    expect(normalizeAmountValue('一万八千三')).toBe(18300)
    expect(normalizeAmountValue('一万八')).toBe(18000)
    expect(normalizeAmountValue('三千五')).toBe(3500)
  })

  it('quote 草稿保留 4 条明细项次、扩展字段与备注，不丢失信息', () => {
    const res = validateDraft(
      'quote',
      {
        customer_name: '陈总',
        project_or_product: '外装设计',
        amount: '1.83万',
        line_items: [
          { name: '外装效果图', qty: 1, unit: '套', spec: '外立面' },
          { name: '冲孔铝板结构图及计算书' },
          { name: '冲孔铝板接电大样', spec: '水电/苏步强专业' },
          { name: '盖章和图审' },
        ],
        extra_fields: { 专业: '结构/水电', 交付要求: '盖章和图审' },
        category: '外装设计',
        note: '客户口头补充需含1%普票',
      },
      { department: '业务部', today: '2026-12-25' },
    )
    expect(res.status).toBe('draft_ready')
    expect(res.fields.amount).toBe(18300)
    expect(res.fields.line_items.length).toBe(4)
    expect(res.fields.extra_fields['专业']).toBe('结构/水电')
    expect(res.fields.category).toBe('外装设计')
    expect(res.fields.note).toBe('客户口头补充需含1%普票')
  })
})

describe('2. 动态分类自动建类 + 明细持久化 + AI 白名单工具', () => {
  it('custom 草稿确认入库自动创建新分类并写入 custom_records，且 AI 工具可检索', async () => {
    const w = await createWorld()
    w.extractReply = {
      record_type: 'custom',
      custom_category_name: '投标保证金',
      confidence: 0.9,
      summary: '投标保证金：宜宾市政项目 50000 元',
      fields: {
        title: '宜宾市政项目投标保证金',
        counterparty: '宜宾公共资源交易中心',
        amount: '5万',
        record_date: '2026-12-25',
      },
      line_items: [{ name: '保证金本金', amount: 50000, spec: '开标后退还' }],
      extra_fields: { 账户: '基本户', 预计退还: '2027-01-30' },
      note: '凭电子回单核对退还',
    }
    const extracted = await extractLedgerFromText(
      w.db,
      { text: '登记一笔宜宾市政项目投标保证金5万', source_origin: 'chat', created_by: 'admin' },
      { llm: w.llm, today: '2026-12-25' },
    )
    expect(extracted.skipped).toBe(false)
    expect(extracted.draft.record_type).toBe('custom')
    expect(extracted.draft.fields.amount).toBe(50000)
    expect(extracted.draft.fields.line_items.length).toBe(1)
    expect(extracted.draft.fields.extra_fields['账户']).toBe('基本户')

    const confirmed = confirmDraft(w.db, extracted.draft.id, { username: 'admin' })
    expect(confirmed.record_type).toBe('custom')

    const cats = listCustomCategories(w.db)
    expect(cats.some((c) => c.name === '投标保证金' && c.auto_created === 1)).toBe(true)
    const records = listCustomRecords(w.db, { search: '宜宾' })
    expect(records.length).toBe(1)
    expect(records[0].amount).toBe(50000)
    expect(records[0].line_items.length).toBe(1)
    expect(records[0].fields['预计退还']).toBe('2027-01-30')

    const admin = w.db.prepare(`SELECT * FROM users WHERE username = 'admin'`).get() as any
    const toolCats = await executeTool(w.db, admin, 'list_custom_categories', {})
    expect(toolCats.ok).toBe(true)
    expect(toolCats.data.count).toBe(1)
    const toolRecs = await executeTool(w.db, admin, 'search_custom_records', { search: '保证金' })
    expect(toolRecs.ok).toBe(true)
    expect(toolRecs.data.count).toBe(1)
  })

  it('POST/GET /api/quotes 完整保存并回传明细项次、扩展项次与分类', async () => {
    const w = await createWorld()
    const cookie = await login(w.base, 'admin', 'admin123')
    const createRes = await fetch(`${w.base}/api/quotes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        customer_name: '陈总',
        project_or_product: '外装设计',
        amount: 18300,
        quoted_date: '2026-12-25',
        category: '外装设计',
        line_items: [{ name: '效果图', amount: 6000 }, { name: '结构图及计算书', amount: 12300 }],
        extra_fields: { 专业: '苏步强' },
        note: '1%普票',
      }),
    })
    expect(createRes.status).toBe(200)
    const listRes = await fetch(`${w.base}/api/quotes`, { headers: { Cookie: cookie } })
    const json = await listRes.json()
    expect(json.data.length).toBe(1)
    expect(json.data[0].category).toBe('外装设计')
    expect(json.data[0].line_items.length).toBe(2)
    expect(json.data[0].extra_fields['专业']).toBe('苏步强')
    expect(json.data[0].note).toBe('1%普票')
  })
})

describe('3. HTTP Range 视频/音频流式预览支持', () => {
  it('/api/files/preview 支持 Range 206 分片响应与 video/mp4 MIME', async () => {
    const w = await createWorld()
    const cookie = await login(w.base, 'admin', 'admin123')
    const mediaDir = makeTempDir('tv-nas-media')
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
    writeFileSync(join(mediaDir, 'demo.mp4'), payload)
    const spaceRes = w.db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, ingest_mode, enabled, last_scan_at, created_at)
         VALUES ('media_test', '媒体测试', ?, 'kb_only', 1, 0, ?)`,
      )
      .run(mediaDir, Date.now())
    const sid = Number(spaceRes.lastInsertRowid)
    const res = await fetch(`${w.base}/api/files/preview?source_ref=${encodeURIComponent(`nas:${sid}:demo.mp4`)}`, {
      headers: { Cookie: cookie, Range: 'bytes=5-14' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-type')).toBe('video/mp4')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-range')).toBe(`bytes 5-14/${payload.length}`)
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.toString('utf8')).toBe('56789ABCDE')
  })
})
