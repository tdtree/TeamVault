import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadLedgerExtraTags, resolveIndexPolicy, toPolicySpaceInput } from '../src/ingest-fs/index-policy.js'
import { openDatabase } from '../src/ledger/db.js'
import { PENDING_TAG_CODE } from '../src/ledger/file-tagger.js'
import { registerFileTagsRoutes } from '../src/server/routes/file-tags.js'

function makeCtx(db: any, user: any, body: any = {}, method = 'GET', path = '/api/ledger-tags/policy') {
  let out: any = null
  return {
    db,
    nowMs: () => Date.now(),
    query: new URLSearchParams(),
    params: {},
    requireUser: () => user,
    requireAdmin: () => {
      if (Number(user?.is_admin) !== 1) throw Object.assign(new Error('仅管理员'), { status: 403 })
      return user
    },
    readJson: async () => body,
    ok: (d: any) => {
      out = d
    },
    fail: (status: number, msg: string) => Object.assign(new Error(msg), { status }),
    getOut: () => out,
    method,
    path,
  }
}

describe('dynamic admin ledger tag policy & confirm-ai-extract', () => {
  it('allows admin to enable extra/custom tags without code edits and confirm pending files for AI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-dyn-pol-'))
    const db = openDatabase(join(dir, 'test.sqlite'))
    try {
      const now = Date.now()
      const spaceId = Number(
        db
          .prepare(
            `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, index_mode, inbox_hints, allow_cloud_ocr, allow_image_ocr, auto_promote_by_tag, enabled, last_scan_at, created_at)
             VALUES ('s1', '测试L3', ?, '', 'kb_only', 'full_rag', '', 1, 1, 0, 1, 0, ?)`,
          )
          .run(dir, now).lastInsertRowid,
      )
      db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, content_hash, ocr_pages_used, status, error_msg, updated_at)
         VALUES (?, 'unknown_doc.pdf', '', 'pdf', ?, 100, 'h1', 0, 'indexed', '', ?)`,
      ).run(spaceId, now, now)
      db.prepare(
        `INSERT INTO file_tags (source_ref, title, space_id, department_id, tag_code, confidence, source, reason, needs_review, updated_by, created_at, updated_at)
         VALUES (?, 'unknown_doc.pdf', ?, NULL, ?, 0.3, 'auto', '置信度低', 1, 'system', ?, ?)`,
      ).run(`nas:${spaceId}:unknown_doc.pdf`, spaceId, PENDING_TAG_CODE, now, now)

      const handlers = new Map<string, (ctx: any) => Promise<void>>()
      const router = {
        add(method: string, path: string, handler: (ctx: any) => Promise<void>) {
          handlers.set(`${method} ${path}`, handler)
        },
      }
      registerFileTagsRoutes(router as any, {
        db,
        dataDir: dir,
      } as any)

      const admin = { id: 1, username: 'admin', is_admin: 1, can_manage_kb: 1, can_edit_ledger: 1 }
      const member = { id: 2, username: 'u1', is_admin: 0, can_manage_kb: 1, can_edit_ledger: 0 }

      const getRoute = { handler: handlers.get('GET /api/ledger-tags/policy')! }
      const putRoute = { handler: handlers.get('PUT /api/ledger-tags/policy')! }
      const confirmRoute = { handler: handlers.get('POST /api/files/confirm-ai-extract')! }

      // Non-admin blocked
      await expect(getRoute.handler(makeCtx(db, member) as any)).rejects.toMatchObject({ status: 403 })
      await expect(putRoute.handler(makeCtx(db, member, { extraTagCodes: ['employees'] }) as any)).rejects.toMatchObject({ status: 403 })
      await expect(confirmRoute.handler(makeCtx(db, member, { sourceRef: `nas:${spaceId}:unknown_doc.pdf` }) as any)).rejects.toMatchObject({ status: 403 })

      // Before enabling 'employees', L3 does not extract it
      const sp = db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(spaceId) as any
      const beforePol = resolveIndexPolicy(
        { relPath: '人事/员工花名册.xlsx', fileExt: 'xlsx', tagCodes: ['employees'] },
        toPolicySpaceInput(sp, undefined, db),
        [],
      )
      expect(beforePol.allowLedgerExtract).toBe(false)

      // Admin sees pending file & enables 'employees'
      const cGet = makeCtx(db, admin)
      await getRoute.handler(cGet as any)
      expect(cGet.getOut().pendingCount).toBe(1)
      expect(cGet.getOut().pendingFiles[0].sourceRef).toBe(`nas:${spaceId}:unknown_doc.pdf`)

      const cPut = makeCtx(db, admin, { extraTagCodes: ['employees'] })
      await putRoute.handler(cPut as any)
      expect(loadLedgerExtraTags(db)).toEqual(['employees'])

      const afterPol = resolveIndexPolicy(
        { relPath: '人事/员工花名册.xlsx', fileExt: 'xlsx', tagCodes: ['employees'] },
        toPolicySpaceInput(sp, undefined, db),
        [],
      )
      expect(afterPol.allowLedgerExtract).toBe(true)

      // Admin confirms uncertain file -> sets full_rag override & queues file_reindex
      const cConfirm = makeCtx(db, admin, { sourceRef: `nas:${spaceId}:unknown_doc.pdf` })
      await confirmRoute.handler(cConfirm as any)
      expect(cConfirm.getOut().ok).toBe(true)
      expect(cConfirm.getOut().queued).toBe(true)
      const fRow = db.prepare(`SELECT index_level_override, parse_status FROM indexed_files WHERE space_id = ?`).get(spaceId) as any
      expect(fRow.index_level_override).toBe('full_rag')
      expect(fRow.parse_status).toBe('pending')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
