import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hashPassword } from '../src/auth/password.js'
import { createSession } from '../src/auth/session.js'
import {
  canAccessAiReportBoard,
  getAiReportsHub,
  upsertAiReportBoard,
} from '../src/ledger/ai-reports.js'
import { openDatabase } from '../src/ledger/db.js'
import { loadOrCreateSecretKey } from '../src/auth/crypto.js'
import { startServer } from '../src/server/http.js'

const cleanupDirs: string[] = []
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tv-backfill-acl-'))
  cleanupDirs.push(dataDir)
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  const secretKey = loadOrCreateSecretKey(dataDir)
  const now = Date.now()
  const pw = hashPassword('pass123456')

  const adminId = Number(
    db
      .prepare(
        `INSERT INTO users (username, password_hash, display_name, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('adm', ?, '管理员', 1, 1, 1, 1, 1, 1, 0, ?)`,
      )
      .run(pw, now).lastInsertRowid,
  )
  const normalId = Number(
    db
      .prepare(
        `INSERT INTO users (username, password_hash, display_name, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('staff1', ?, '普通成员', 0, 0, 0, 0, 1, 1, 0, ?)`,
      )
      .run(pw, now).lastInsertRowid,
  )
  const finId = Number(
    db
      .prepare(
        `INSERT INTO users (username, password_hash, display_name, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('fin1', ?, '财务成员', 0, 1, 0, 1, 0, 1, 0, ?)`,
      )
      .run(pw, now).lastInsertRowid,
  )
  const adminToken = createSession(db, adminId, now).token
  const normalToken = createSession(db, normalId, now).token
  const srv = await startServer({ db, dataDir, secretKey }, 0)

  const req = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${path}`, {
      method,
      headers: {
        Cookie: `tv_session=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }

  return {
    db,
    now,
    adminUser: {
      id: adminId, username: 'adm', is_admin: 1, can_view_finance: 1,
      can_view_all_quotes: 1, can_edit_ledger: 1, can_manage_kb: 1, active: 1,
    },
    normalUser: {
      id: normalId, username: 'staff1', is_admin: 0, can_view_finance: 0,
      can_view_all_quotes: 0, can_edit_ledger: 0, can_manage_kb: 1, active: 1,
    },
    finUser: {
      id: finId, username: 'fin1', is_admin: 0, can_view_finance: 1,
      can_view_all_quotes: 0, can_edit_ledger: 1, can_manage_kb: 0, active: 1,
    },
    adminToken,
    normalToken,
    req,
    close: () =>
      new Promise<void>((resolve) => {
        srv.server.close(() => {
          db.close()
          resolve()
        })
      }),
  }
}

describe('Track 3: backfill-ledger endpoint & AI report finance ACL', () => {
  it('rejects non-admin on POST /api/spaces/backfill-ledger with 403', async () => {
    const env = await setup()
    try {
      const res = await env.req('POST', '/api/spaces/backfill-ledger', env.normalToken, {})
      expect(res.status).toBe(403)
    } finally {
      await env.close()
    }
  })

  it('skips non-L3 spaces with clear Chinese message and marks eligible L3 files pending regardless of ingest_mode', async () => {
    const env = await setup()
    try {
      const l2SpaceId = Number(
        env.db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('l2_docs', '普通文档', '', '', 'both', 'text_only', 0, 1, 0, ?)`,
          )
          .run(env.now).lastInsertRowid,
      )
      const resEmpty = await env.req('POST', '/api/spaces/backfill-ledger', env.adminToken, { spaceId: l2SpaceId })
      expect(resEmpty.status).toBe(200)
      expect(resEmpty.json.data.spacesProcessed).toBe(0)
      expect(resEmpty.json.data.skippedKbOnlySpaces).toBe(1)
      expect(resEmpty.json.data.message).toContain('L3 智能识字与入账')

      const spaceId = Number(
        env.db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, allow_cloud_ocr, enabled, last_scan_at, created_at)
             VALUES ('fin_box', '财务收件箱', '', '', 'kb_only', 'full_rag', 0, 1, 0, ?)`,
          )
          .run(env.now).lastInsertRowid,
      )
      const invFileId = Number(
        env.db
          .prepare(
            `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, parse_status, error_msg, updated_at)
             VALUES (?, '2026发票清单.xlsx', '', 'xlsx', ?, 1024, 'h1', 0, 'indexed', 'indexed_l3', '', ?)`,
          )
          .run(spaceId, env.now, env.now).lastInsertRowid,
      )
      const miscFileId = Number(
        env.db
          .prepare(
            `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, parse_status, error_msg, updated_at)
             VALUES (?, '会议照片.txt', '', 'txt', ?, 512, 'h2', 0, 'indexed', 'indexed_l3', '', ?)`,
          )
          .run(spaceId, env.now, env.now).lastInsertRowid,
      )

      const res = await env.req('POST', '/api/spaces/backfill-ledger', env.adminToken, { spaceId })
      expect(res.status).toBe(200)
      expect(res.json.data.spacesProcessed).toBe(1)
      expect(res.json.data.scanned).toBe(2)
      expect(res.json.data.queued).toBe(1)
      expect(res.json.data.skipped).toBe(1)
      expect(res.json.data.extracted).toBe(0)

      const invStatus = (env.db.prepare(`SELECT parse_status FROM indexed_files WHERE id = ?`).get(invFileId) as any).parse_status
      const miscStatus = (env.db.prepare(`SELECT parse_status FROM indexed_files WHERE id = ?`).get(miscFileId) as any).parse_status
      expect(invStatus).toBe('pending')
      expect(miscStatus).toBe('indexed_l3')
    } finally {
      await env.close()
    }
  })

  it('hides require_finance=1 and global finance-heuristic boards from non-finance users while allowing finance/admin', async () => {
    const env = await setup()
    try {
      const cols = [{ key: 'title', label: '名称', type: 'text' as const }]
      const flagged = upsertAiReportBoard(env.db, {
        code: 'custom_board_x',
        name: '专项核算汇总',
        department_id: null,
        columns: cols,
        require_finance: true,
      }, 'adm', env.now).board

      const heuristicFin = upsertAiReportBoard(env.db, {
        code: 'global_invoices',
        name: '发票核对台账',
        department_id: null,
        columns: cols,
      }, 'adm', env.now).board

      const general = upsertAiReportBoard(env.db, {
        code: 'weekly_notes',
        name: '周报汇总',
        department_id: null,
        columns: cols,
      }, 'adm', env.now).board

      expect(canAccessAiReportBoard(env.db, env.normalUser, flagged)).toBe(false)
      expect(canAccessAiReportBoard(env.db, env.finUser, flagged)).toBe(true)
      expect(canAccessAiReportBoard(env.db, env.adminUser, flagged)).toBe(true)

      expect(canAccessAiReportBoard(env.db, env.normalUser, heuristicFin)).toBe(false)
      expect(canAccessAiReportBoard(env.db, env.finUser, heuristicFin)).toBe(true)

      expect(canAccessAiReportBoard(env.db, env.normalUser, general)).toBe(true)

      env.db.prepare(
        `INSERT INTO ai_report_briefings (scope_key, title, briefing_md, priorities_json, risks_json, model_used, created_at, updated_at)
         VALUES ('global', '总览简报', '机密财务结论', '[]', '[]', 'test', ?, ?)`,
      ).run(env.now, env.now)

      const normalHub = getAiReportsHub(env.db, env.normalUser)
      expect(normalHub.boards.map((b) => b.code)).toEqual(['weekly_notes'])
      expect(normalHub.briefing).toBeNull()

      const finHub = getAiReportsHub(env.db, env.finUser)
      expect(finHub.boards.map((b) => b.code).sort()).toEqual(['custom_board_x', 'global_invoices', 'weekly_notes'])
      expect(finHub.briefing).not.toBeNull()
    } finally {
      await env.close()
    }
  })
})
