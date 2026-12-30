import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import Database from 'better-sqlite3'
import { hashPassword } from '../src/auth/password.js'
import { hasFeature, PERMISSION_DENIED_ERROR } from '../src/auth/permissions.js'
import { buildDefaultMemberUser, createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { exportAiLedgerWorkbooks } from '../src/ledger/ai-ledger-export.js'
import { createDocTemplate } from '../src/ledger/contract-drafter.js'
import { initSchema, openDatabase, type Db } from '../src/ledger/db.js'
import { createOutputFile } from '../src/ledger/workspace-outputs.js'
import { createZipBuffer } from '../src/perf/zip-util.js'
import { createApp } from '../src/server/http.js'
import { renderAppHtml } from '../src/ui/index.js'
import { filePreviewJs } from '../src/ui/kit/file-preview.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Server[] = []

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
      await new Promise<void>((r) => s.close(() => r()))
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
  for (const dir of tempDirs) removeTempDir(dir)
})

async function createMinimalDocx(templateText = '合同名称：{project_name}'): Promise<Buffer> {
  return createZipBuffer([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      ),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      ),
    },
    {
      name: 'word/document.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${templateText}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
  ])
}

async function setupWorld() {
  const dataDir = makeTempDir('tv-dl-acl')
  const nasDir = makeTempDir('tv-dl-nas')
  writeFileSync(join(nasDir, 'sample.txt'), 'inline preview ok', 'utf8')

  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const now = Date.now()
  const pwd = hashPassword('pass123456')

  const adminId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
         VALUES ('dl_admin', '管理员', ?, 1, 1, 1, 1, 1, 0, 1, 0, ?)`,
      )
      .run(pwd, now).lastInsertRowid,
  )
  const memberId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
         VALUES ('dl_member', '普通成员', ?, 0, 1, 1, 1, 1, 0, 1, 0, ?)`,
      )
      .run(pwd, now).lastInsertRowid,
  )
  const dlUserId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
         VALUES ('dl_granted', '授权下载成员', ?, 0, 1, 1, 1, 1, 1, 1, 0, ?)`,
      )
      .run(pwd, now).lastInsertRowid,
  )

  const spaceId = Number(
    db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
         VALUES ('dl_space', '下载测试空间', ?, '//nas/dl', 'kb_only', '', 0, 1, 0, ?)`,
      )
      .run(nasDir, now).lastInsertRowid,
  )
  db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?), (?, ?)`).run(
    memberId,
    spaceId,
    dlUserId,
    spaceId,
  )

  const finDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
  const privDeptId = Number(
    db
      .prepare(
        `INSERT INTO departments (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
         VALUES ('dl_priv', '私账测试部', 'lock', '私账下载测试', '["private_ledger"]', '[]', 'departments/dl_priv/MEMORY.md', 90, 1, ?)`,
      )
      .run(now).lastInsertRowid,
  )
  for (const uid of [memberId, dlUserId]) {
    db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`).run(uid, finDept.id)
    db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`).run(uid, privDeptId)
  }

  db.prepare(`UPDATE app_settings SET ai_ledger_dept_acl_json = ?, updated_at = ? WHERE id = 1`).run(
    JSON.stringify({ contracts: [finDept.id] }),
    now,
  )
  exportAiLedgerWorkbooks(db, dataDir)

  const adminRow = {
    id: adminId,
    username: 'dl_admin',
    is_admin: 1,
    can_view_finance: 1,
    can_view_all_quotes: 1,
    can_edit_ledger: 1,
    can_manage_kb: 1,
    can_download: 0,
    active: 1,
  }
  const outputRow = createOutputFile(db, dataDir, adminRow, {
    departmentId: finDept.id,
    fileName: 'dl-output.csv',
    format: 'csv',
    sheets: [{ name: '汇总', columns: ['项目', '金额'], rows: [['测试', 100]] }],
  })

  const docxBuf = await createMinimalDocx()
  const tpl = await createDocTemplate(db, dataDir, {
    name: '测试合同模板',
    buffer: docxBuf,
    createdBy: 'dl_admin',
  })

  const { server } = createApp({ db, dataDir })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const cookie = (id: number) => `${SESSION_COOKIE_NAME}=${createSession(db, id).token}`
  return {
    db,
    base,
    dataDir,
    spaceId,
    finDeptId: finDept.id,
    privDeptId,
    outputId: outputRow.id,
    tplId: tpl.id,
    adminId,
    memberId,
    dlUserId,
    adminCookie: cookie(adminId),
    memberCookie: cookie(memberId),
    dlUserCookie: cookie(dlUserId),
  }
}

describe('can_download 权限迁移、接口门禁与前端显隐', () => {
  it('旧库迁移幂等补齐 can_download 列且默认 0；hasFeature 仅管理员或显式授权通过', () => {
    const legacy = new Database(':memory:')
    openDbs.push(legacy)
    legacy.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        can_view_finance INTEGER NOT NULL DEFAULT 0,
        can_view_all_quotes INTEGER NOT NULL DEFAULT 0,
        can_edit_ledger INTEGER NOT NULL DEFAULT 1,
        can_manage_kb INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        must_change_pwd INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO users (username, display_name, password_hash, is_admin, created_at)
      VALUES ('legacy_u', '旧用户', 'x', 0, 1000),
             ('legacy_a', '旧管理', 'x', 1, 1000);
    `)
    initSchema(legacy, 2000)
    initSchema(legacy, 3000)

    const u = legacy.prepare(`SELECT * FROM users WHERE username = 'legacy_u'`).get() as any
    const a = legacy.prepare(`SELECT * FROM users WHERE username = 'legacy_a'`).get() as any
    expect(Number(u.can_download)).toBe(0)
    expect(Number(a.can_download)).toBe(0)
    expect(hasFeature(u, 'can_download')).toBe(false)
    expect(hasFeature(a, 'can_download')).toBe(true)
    expect(hasFeature(buildDefaultMemberUser(), 'can_download')).toBe(false)
    expect(hasFeature({ ...u, can_download: 1 }, 'can_download')).toBe(true)
  })

  it('用户 CRUD、/api/auth/me 与自助注册正确处理 can_download（注册强制 0）', async () => {
    const w = await setupWorld()

    const meMember = await (await fetch(`${w.base}/api/auth/me`, { headers: { Cookie: w.memberCookie } })).json()
    expect(meMember.data.permissions.can_download).toBe(false)
    const meGranted = await (await fetch(`${w.base}/api/auth/me`, { headers: { Cookie: w.dlUserCookie } })).json()
    expect(meGranted.data.permissions.can_download).toBe(true)

    const createdRes = await fetch(`${w.base}/api/users`, {
      method: 'POST',
      headers: { Cookie: w.adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u_no_dl', password: 'password123', display_name: '默认禁下载' }),
    })
    expect(createdRes.status).toBe(200)
    const created = (await createdRes.json()).data
    expect(created.can_download).toBe(0)

    const updRes = await fetch(`${w.base}/api/users/${created.id}`, {
      method: 'PUT',
      headers: { Cookie: w.adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ can_download: 1 }),
    })
    expect(updRes.status).toBe(200)
    expect((await updRes.json()).data.can_download).toBe(1)

    const list = (await (await fetch(`${w.base}/api/users`, { headers: { Cookie: w.adminCookie } })).json()).data
    expect(list.find((x: any) => x.id === created.id).can_download).toBe(1)

    const regRes = await fetch(`${w.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'self_dl', password: 'password123', can_download: 1 }),
    })
    expect(regRes.status).toBe(200)
    const regUser = (await regRes.json()).data.user
    expect(regUser.can_download).toBe(0)
  })

  it('全量下载/导出端点：未授权 403、内联预览仍 200、管理员与授权成员 200、backup 仍仅管理员', async () => {
    const w = await setupWorld()
    const ref = encodeURIComponent(`nas:${w.spaceId}:sample.txt`)

    // 内联预览不受 can_download 限制
    const inlineMember = await fetch(`${w.base}/api/files/preview?source_ref=${ref}`, {
      headers: { Cookie: w.memberCookie },
    })
    expect(inlineMember.status).toBe(200)
    expect(await inlineMember.text()).toBe('inline preview ok')

    const checks: Array<{ name: string; run: (cookie: string) => Promise<Response> }> = [
      {
        name: 'preview?download=1',
        run: (cookie) => fetch(`${w.base}/api/files/preview?source_ref=${ref}&download=1`, { headers: { Cookie: cookie } }),
      },
      {
        name: 'preview?download=true',
        run: (cookie) => fetch(`${w.base}/api/files/preview?source_ref=${ref}&download=true`, { headers: { Cookie: cookie } }),
      },
      {
        name: 'outputs/:id/download',
        run: (cookie) => fetch(`${w.base}/api/outputs/${w.outputId}/download`, { headers: { Cookie: cookie } }),
      },
      {
        name: 'ai-ledger/download',
        run: (cookie) =>
          fetch(`${w.base}/api/ai-ledger/download?name=${encodeURIComponent('合同台账.xlsx')}`, {
            headers: { Cookie: cookie },
          }),
      },
      {
        name: 'contracts/export.csv',
        run: (cookie) => fetch(`${w.base}/api/contracts/export.csv`, { headers: { Cookie: cookie } }),
      },
      {
        name: 'cards/export.csv',
        run: (cookie) =>
          fetch(`${w.base}/api/cards/export.csv`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: '1' }] }),
          }),
      },
      {
        name: 'private-ledger/export.csv',
        run: (cookie) =>
          fetch(`${w.base}/api/departments/${w.privDeptId}/private-ledger/export.csv`, {
            headers: { Cookie: cookie },
          }),
      },
      {
        name: 'certs/pack-zip',
        run: (cookie) =>
          fetch(`${w.base}/api/certs/pack-zip`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ watermarkText: 'test' }),
          }),
      },
      {
        name: 'templates/:id/render',
        run: (cookie) =>
          fetch(`${w.base}/api/templates/${w.tplId}/render`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ values: { project_name: '测试项目' } }),
          }),
      },
    ]

    for (const c of checks) {
      const denied = await c.run(w.memberCookie)
      expect(denied.status, `${c.name} default member`).toBe(403)
      const deniedBody = await denied.json()
      expect(deniedBody.error, `${c.name} error msg`).toBe(PERMISSION_DENIED_ERROR)

      const granted = await c.run(w.dlUserCookie)
      expect(granted.status, `${c.name} granted member`).toBe(200)

      const adminRes = await c.run(w.adminCookie)
      expect(adminRes.status, `${c.name} admin`).toBe(200)
    }

    // ai-ledger/download 仍保留部门 ACL 限制：授权下载成员仍不可下载未授权总表
    const masterDenied = await fetch(
      `${w.base}/api/ai-ledger/download?name=${encodeURIComponent('AI自动入账总表.xlsx')}`,
      { headers: { Cookie: w.dlUserCookie } },
    )
    expect(masterDenied.status).toBe(403)

    // 系统热备保持仅管理员可下载（即使普通成员拥有 can_download=1）
    expect((await fetch(`${w.base}/api/system/backup`, { headers: { Cookie: w.dlUserCookie } })).status).toBe(403)
    expect((await fetch(`${w.base}/api/system/backup`, { headers: { Cookie: w.adminCookie } })).status).toBe(200)
  })

  it('前端包含 can_download 开关与 TV.canDownload，且预览弹窗按权限隐藏 #fpDl', () => {
    const html = renderAppHtml()
    expect(html).toContain("['can_download','允许下载/导出']")
    expect(html).toContain('TV.canDownload')
    expect(html).toContain('6 项功能开关')

    function runPreview(canDownload: boolean) {
      const makeEl = (id = '') => ({
        id,
        hidden: false,
        innerHTML: '',
        textContent: '',
        style: {} as Record<string, string>,
        attrs: {} as Record<string, string>,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v
        },
        removeAttribute(k: string) {
          delete this.attrs[k]
        },
        getAttribute(k: string) {
          return this.attrs[k] ?? null
        },
        querySelector(sel: string) {
          if (sel === '#fpTitle') return titleEl
          if (sel === '#fpDl') return dlEl
          if (sel === '#fpBar') return barEl
          if (sel === '#fpViewer') return viewerEl
          return null
        },
        querySelectorAll() {
          return []
        },
      })
      const titleEl = makeEl('fpTitle')
      const dlEl = makeEl('fpDl')
      const barEl = makeEl('fpBar')
      const viewerEl = makeEl('fpViewer')
      const overlayEl = makeEl('tv-preview-overlay')
      const sandbox: any = {
        window: {},
        document: {
          body: { appendChild: () => {} },
          getElementById: (id: string) => (id === 'tv-preview-overlay' ? overlayEl : null),
          createElement: () => overlayEl,
          addEventListener: () => {},
        },
        encodeURIComponent,
        Number,
        String,
        Array,
        Boolean,
        Math,
        isFinite,
      }
      sandbox.window = sandbox
      sandbox.TV = {
        esc: (s: any) => String(s ?? ''),
        icon: (n: string) => `<svg data-icon="${n}"></svg>`,
        toast: () => {},
        copyText: () => Promise.resolve(),
        canDownload: () => canDownload,
        fpExt: {
          classify: () => ({ ext: 'dwg', kind: 'binary' }),
          previewUrl: (r: string, dl: boolean) => `/api/files/preview?source_ref=${encodeURIComponent(r)}${dl ? '&download=1' : ''}`,
          binaryHtml: (_d: any, _r: any, _l: any, _t: any, note: string) => `<div>${note}</div>`,
        },
        api: () => Promise.resolve({}),
      }
      vm.runInNewContext(filePreviewJs, sandbox)
      sandbox.TV.previewFile('nas:1:drawing.dwg', 'drawing.dwg', '')
      return { dlEl, viewerEl }
    }

    const denied = runPreview(false)
    expect(denied.dlEl.hidden).toBe(true)
    expect(denied.dlEl.style.display).toBe('none')
    expect(denied.dlEl.attrs.href).toBeUndefined()
    expect(denied.viewerEl.innerHTML).toContain('联系管理员开通下载权限')
    expect(denied.viewerEl.innerHTML).not.toContain('点右上角下载图标')

    const allowed = runPreview(true)
    expect(allowed.dlEl.hidden).toBe(false)
    expect(allowed.dlEl.style.display).toBe('')
    expect(allowed.dlEl.attrs.href).toContain('&download=1')
    expect(allowed.viewerEl.innerHTML).toContain('点右上角下载图标')
  })
})
