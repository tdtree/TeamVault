import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractLedgerFromText } from '../src/ai/ingest.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { hashPassword } from '../src/auth/password.js'
import { aiLedgerDirOf, isAiAutoCommitEnabled, listAiLedgerFiles } from '../src/ledger/ai-ledger-export.js'
import { ensureInitialAdmin, openDatabase } from '../src/ledger/db.js'
import { startServer } from '../src/server/http.js'

const dirs: string[] = []
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'tv-ai-ledger-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function mockLlmForQuote(amount: number, customer = '宏达科技') {
  return {
    chat: async () =>
      JSON.stringify({
        record_type: 'quote',
        summary: `给${customer}报价 ${amount} 元`,
        confidence: 0.96,
        fields: {
          customer_name: customer,
          project_or_product: '消防设计服务',
          amount,
          quoted_date: '2026-12-27',
          tax_note: '含税6%',
        },
      }),
  } as any
}

describe('AI 自动直写正式台账与专用 Excel 导出目录', () => {
  it('默认关闭时保持 pending_drafts；开启后完整无重复单据自动入账并导出 data/ai-ledger/*.xlsx', async () => {
    const dataDir = makeTmp()
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    const secretKey = loadOrCreateSecretKey(dataDir)
    ensureInitialAdmin(db, {
      username: 'admin',
      passwordHash: hashPassword('pass123456'),
      displayName: '管理员',
    })
    db.prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('member', '普通成员', ?, 0, 0, 0, 0, 0, 1, 0, ?)`,
    ).run(hashPassword('pass123456'), Date.now())
    // 预置 V2 模型配置 JSON，确保开关更新不清空它
    db.prepare(`UPDATE app_settings SET model_config_v2_json = '{"version":2,"marker":"keep"}' WHERE id = 1`).run()

    const { server, url } = await startServer({ db, dataDir, secretKey }, 0)
    try {
      // 1. 默认关闭
      expect(isAiAutoCommitEnabled(db)).toBe(false)
      const rOff = await extractLedgerFromText(
        db,
        { text: '给宏达科技报价 10000 元', source_origin: 'chat', created_by: 'admin', dataDir },
        { llm: mockLlmForQuote(10000, '宏达科技'), dataDir },
      )
      expect(rOff.draft).toBeTruthy()
      expect((rOff.draft as any).auto_committed).toBeUndefined()
      expect((db.prepare(`SELECT COUNT(*) AS c FROM quotes`).get() as any).c).toBe(0)

      // 2. 登录管理员与普通成员
      const login = async (username: string) => {
        const res = await fetch(`${url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'pass123456' }),
        })
        return String(res.headers.get('set-cookie') ?? '').split(';')[0]
      }
      const adminCookie = await login('admin')
      const memberCookie = await login('member')

      // 非管理员禁止读取/修改/下载
      expect((await fetch(`${url}/api/ai-ledger`, { headers: { Cookie: memberCookie } })).status).toBe(403)
      expect(
        (
          await fetch(`${url}/api/ai-ledger/config`, {
            method: 'PUT',
            headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
          })
        ).status,
      ).toBe(403)

      // 3. 开启开关并验证不破坏 model_config_v2_json
      const enableRes = await fetch(`${url}/api/ai-ledger/config`, {
        method: 'PUT',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableRes.status).toBe(200)
      expect((await enableRes.json()).data.enabled).toBe(true)
      expect(isAiAutoCommitEnabled(db)).toBe(true)
      const v2Json = (db.prepare(`SELECT model_config_v2_json FROM app_settings WHERE id = 1`).get() as any)
        .model_config_v2_json
      expect(v2Json).toContain('"marker":"keep"')

      // 4. 开启后完整无重复单据自动写入正式 quotes + 留痕 ai_auto_commit + 自动导出 xlsx
      const rOn = await extractLedgerFromText(
        db,
        { text: '给盛达建设报价 25000 元', source_origin: 'chat', created_by: 'admin', dataDir },
        { llm: mockLlmForQuote(25000, '盛达建设'), dataDir },
      )
      expect(rOn.draft).toBeTruthy()
      expect((rOn.draft as any).auto_committed).toBe(true)
      expect((rOn.draft as any).export_ok).toBe(true)
      expect((rOn.draft as any).status).toBe('confirmed')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM quotes`).get() as any).c).toBe(1)
      expect(
        (db.prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'ai_auto_commit' AND username = 'ai_auto'`).get() as any).c,
      ).toBe(1)

      const ledgerDir = aiLedgerDirOf(dataDir)
      expect(existsSync(join(ledgerDir, 'AI自动入账总表.xlsx'))).toBe(true)
      expect(existsSync(join(ledgerDir, '报价记录.xlsx'))).toBe(true)
      expect(listAiLedgerFiles(dataDir).length).toBe(8)

      // 5. 缺必填项单据即使开启也不直写正式台账
      const rMiss = await extractLedgerFromText(
        db,
        { text: '给无金额公司报价', source_origin: 'chat', created_by: 'admin', dataDir, allowIncomplete: true },
        {
          llm: {
            chat: async () =>
              JSON.stringify({
                record_type: 'quote',
                summary: '缺金额报价',
                confidence: 0.7,
                fields: { customer_name: '无金额公司', project_or_product: '咨询' },
              }),
          } as any,
          dataDir,
        },
      )
      expect(rMiss.draft).toBeTruthy()
      expect((rMiss.draft as any).auto_committed).toBe(false)
      expect((rMiss.draft as any).status).toBe('pending')
      expect((db.prepare(`SELECT COUNT(*) AS c FROM quotes`).get() as any).c).toBe(1)

      // 6. 下载与路径穿越拦截
      const dlOk = await fetch(
        `${url}/api/ai-ledger/download?name=${encodeURIComponent('AI自动入账总表.xlsx')}`,
        { headers: { Cookie: adminCookie } },
      )
      expect(dlOk.status).toBe(200)
      expect(dlOk.headers.get('x-content-type-options')).toBe('nosniff')
      expect(dlOk.headers.get('content-disposition')).toContain('attachment')
      expect((await dlOk.arrayBuffer()).byteLength).toBeGreaterThan(500)

      const dlBad = await fetch(
        `${url}/api/ai-ledger/download?name=${encodeURIComponent('../.secret.key')}`,
        { headers: { Cookie: adminCookie } },
      )
      expect(dlBad.status).toBe(400)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      db.close()
    }
  })
})
