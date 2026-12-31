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
      expect(listAiLedgerFiles(dataDir).length).toBe(12)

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

      // 7. 分表部门查看与下载权限隔离（总表始终仅管理员）
      const finDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
      const designDept = db.prepare(`SELECT id FROM departments WHERE code = 'design'`).get() as { id: number }
      db.prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
         VALUES ('fin_member', '财务成员', ?, 0, 0, 0, 0, 0, 1, 1, 0, ?),
                ('des_member', '设计成员', ?, 0, 0, 0, 0, 0, 1, 1, 0, ?)`,
      ).run(hashPassword('pass123456'), Date.now(), hashPassword('pass123456'), Date.now())
      const finUser = db.prepare(`SELECT id FROM users WHERE username = 'fin_member'`).get() as { id: number }
      const desUser = db.prepare(`SELECT id FROM users WHERE username = 'des_member'`).get() as { id: number }
      db.prepare(`INSERT INTO user_departments (user_id, department_id, role) VALUES (?, ?, 'read')`).run(finUser.id, finDept.id)
      db.prepare(`INSERT INTO user_departments (user_id, department_id, role) VALUES (?, ?, 'read')`).run(desUser.id, designDept.id)
      const finCookie = await login('fin_member')
      const desCookie = await login('des_member')

      const aclRes = await fetch(`${url}/api/ai-ledger/config`, {
        method: 'PUT',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deptAcl: { contracts: [finDept.id], quotes: [finDept.id] } }),
      })
      expect(aclRes.status).toBe(200)
      expect((await aclRes.json()).data.deptAcl).toEqual({ contracts: [finDept.id], quotes: [finDept.id] })

      const finListRes = await fetch(`${url}/api/ai-ledger/dept/${finDept.id}`, { headers: { Cookie: finCookie } })
      expect(finListRes.status).toBe(200)
      const finFiles = (await finListRes.json()).data.files.map((f: any) => f.name)
      expect(finFiles.sort()).toEqual(['合同台账.xlsx', '报价记录.xlsx'].sort())

      expect(
        (await fetch(`${url}/api/ai-ledger/download?name=${encodeURIComponent('报价记录.xlsx')}`, { headers: { Cookie: finCookie } })).status,
      ).toBe(200)
      expect(
        (await fetch(`${url}/api/ai-ledger/download?name=${encodeURIComponent('发票与账龄.xlsx')}`, { headers: { Cookie: finCookie } })).status,
      ).toBe(403)
      expect(
        (await fetch(`${url}/api/ai-ledger/download?name=${encodeURIComponent('AI自动入账总表.xlsx')}`, { headers: { Cookie: finCookie } })).status,
      ).toBe(403)
      expect((await fetch(`${url}/api/ai-ledger/dept/${finDept.id}`, { headers: { Cookie: desCookie } })).status).toBe(403)
      expect(
        (await fetch(`${url}/api/ai-ledger/download?name=${encodeURIComponent('报价记录.xlsx')}`, { headers: { Cookie: desCookie } })).status,
      ).toBe(403)

      // 8. 人工调整台账（PUT /api/quotes/:id）自动刷新 data/ai-ledger/*.xlsx
      const qRow = db.prepare(`SELECT id FROM quotes LIMIT 1`).get() as { id: number }
      const editQRes = await fetch(`${url}/api/quotes/${qRow.id}`, {
        method: 'PUT',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 31800, note: '人工调整价格' }),
      })
      expect(editQRes.status).toBe(200)
      expect((db.prepare(`SELECT amount FROM quotes WHERE id = ?`).get(qRow.id) as any).amount).toBe(31800)

      // 9. GET /api/kb/issues?status=error 与批量转为 L1
      const spId = Number((db.prepare(`SELECT id FROM mount_spaces LIMIT 1`).get() as any).id)
      const errFileId = Number(
        db
          .prepare(
            `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at, effective_index_level, parse_status)
             VALUES (?, 'broken.pdf', '', 'pdf', ?, 0, '', 0, 'error', '文件为空（0 字节）', ?, 'meta_only', 'failed')`,
          )
          .run(spId, Date.now(), Date.now()).lastInsertRowid,
      )
      const errList = await (await fetch(`${url}/api/kb/issues?status=error`, { headers: { Cookie: adminCookie } })).json()
      expect(errList.data.total).toBe(1)
      expect(errList.data.errorCount).toBe(1)
      expect(errList.data.items[0].rel_path).toBe('broken.pdf')

      const fixErr = await (
        await fetch(`${url}/api/kb/issues/batch-action`, {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'set_meta_only', fileIds: [errFileId] }),
        })
      ).json()
      expect(fixErr.data.affected).toBe(1)
      expect((db.prepare(`SELECT status, effective_index_level FROM indexed_files WHERE id = ?`).get(errFileId) as any)).toEqual({
        status: 'skipped',
        effective_index_level: 'meta_only',
      })
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      db.close()
    }
  })
})
