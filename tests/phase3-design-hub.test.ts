import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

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

function makeUser(db: Db, username: string, isAdmin = 0): number {
  return Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance,
           can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES (?, ?, 'x', ?, 0, 0, 1, 1, 1, 0, 1000)`,
      )
      .run(username, username, isAdmin).lastInsertRowid,
  )
}

async function setupWorld() {
  const dataDir = makeTempDir('tv-phase3')
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const designWriteId = makeUser(db, 'p3_design_w')
  const designReadId = makeUser(db, 'p3_design_r')
  const outsiderId = makeUser(db, 'p3_outsider')
  const designDept = db.prepare(`SELECT id FROM departments WHERE code = 'design'`).get() as { id: number }
  const designDeptId = Number(designDept.id)

  db.prepare(`UPDATE departments SET enabled_plugins_json = ? WHERE id = ?`).run(
    JSON.stringify([
      'kb_docs',
      'nas_spaces',
      'design_standards',
      'design_deliverables',
      'design_vendors',
      'design_issues',
      'design_schedule',
    ]),
    designDeptId,
  )
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(designWriteId, designDeptId)
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`).run(designReadId, designDeptId)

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
  const ck = (id: number) => `${SESSION_COOKIE_NAME}=${createSession(db, id).token}`
  return {
    base,
    designDeptId,
    writeCookie: ck(designWriteId),
    readCookie: ck(designReadId),
    outsiderCookie: ck(outsiderId),
  }
}

async function reqJson(base: string, method: string, path: string, cookie: string, body?: any) {
  const headers: Record<string, string> = { Cookie: cookie }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

describe('Phase 3 · 设计部 5 大模块 CRUD 与零感知部门权限隔离', () => {
  it('规范 / 成果 / 委外 / 技术问题 / 排期全部可用，未授权与只读角色被拦截', async () => {
    const w = await setupWorld()
    const p = `/api/departments/${w.designDeptId}`

    // 1. 规范查询
    const std = await reqJson(w.base, 'POST', `${p}/design-standards`, w.writeCookie, {
      code: 'GB 50016-2014',
      name: '建筑设计防火规范',
      discipline: '消防',
      status: 'active',
      source_ref: 'nas:1:规范/GB50016.pdf',
    })
    expect(std.status).toBe(200)
    expect((await reqJson(w.base, 'GET', `${p}/design-standards?status=active`, w.readCookie)).json.data).toHaveLength(1)
    expect((await reqJson(w.base, 'GET', `${p}/design-standards`, w.outsiderCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'POST', `${p}/design-standards`, w.readCookie, { code: 'X', name: 'Y' })).status).toBe(403)

    // 2. 项目成果查询（树状 facets）
    const deliv = await reqJson(w.base, 'POST', `${p}/design-deliverables`, w.writeCookie, {
      project_name: '滨江综合体',
      stage: '盖章版',
      discipline: '结构',
      file_name: '结构施工图.pdf',
      version_label: 'v2',
      source_ref: 'nas:1:成果/结构施工图.pdf',
    })
    expect(deliv.status).toBe(200)
    const delivList = await reqJson(w.base, 'GET', `${p}/design-deliverables?projectName=滨江综合体`, w.readCookie)
    expect(delivList.status).toBe(200)
    expect(delivList.json.data.items).toHaveLength(1)
    expect(delivList.json.data.facets.projects).toEqual(['滨江综合体'])
    expect(delivList.json.data.facets.stages).toEqual(['盖章版'])
    expect((await reqJson(w.base, 'GET', `${p}/design-deliverables`, w.outsiderCookie)).status).toBe(403)

    // 3. 委外名录（评分自动夹紧 0-5）
    const vendor = await reqJson(w.base, 'POST', `${p}/design-vendors`, w.writeCookie, {
      name: '青云幕墙团队',
      specialties: '幕墙/结构',
      quote_ref: '40元/㎡',
      rating: 7,
      contact: '13800000000',
      portfolio_ref: 'nas:1:委外/作品集.pdf',
    })
    expect(vendor.status).toBe(200)
    expect(vendor.json.data.rating).toBe(5)
    expect((await reqJson(w.base, 'GET', `${p}/design-vendors?search=幕墙`, w.readCookie)).json.data).toHaveLength(1)
    expect((await reqJson(w.base, 'GET', `${p}/design-vendors`, w.outsiderCookie)).status).toBe(403)

    // 4. 技术问题库
    const issue = await reqJson(w.base, 'POST', `${p}/design-issues`, w.writeCookie, {
      discipline: '消防',
      project_name: '滨江综合体',
      symptom: '前室加压送风口距疏散门过近',
      solution: '调整至门侧净距 ≥ 1.5m 并附节点大样',
      tags: '消防疏散,防排烟',
      detail_ref: 'nas:1:问题/改前.png',
      compare_ref: 'nas:1:问题/改后.png',
    })
    expect(issue.status).toBe(200)
    expect((await reqJson(w.base, 'GET', `${p}/design-issues?tag=防排烟`, w.readCookie)).json.data).toHaveLength(1)
    expect((await reqJson(w.base, 'GET', `${p}/design-issues`, w.outsiderCookie)).status).toBe(403)

    // 5. 人员排期甘特（校验结束日期不得早于开始日期）
    const badTask = await reqJson(w.base, 'POST', `${p}/design-tasks`, w.writeCookie, {
      project_name: '滨江综合体',
      task_title: '初设评审',
      assignee: '王工',
      start_date: '2026-12-20',
      end_date: '2026-12-10',
    })
    expect(badTask.status).toBe(400)

    const task = await reqJson(w.base, 'POST', `${p}/design-tasks`, w.writeCookie, {
      project_name: '滨江综合体',
      task_title: '施工图出图',
      assignee: '王工',
      discipline: '建筑',
      start_date: '2026-12-10',
      end_date: '2026-12-25',
      load_status: 'overload',
      nas_ref: 'nas:1:项目/滨江',
    })
    expect(task.status).toBe(200)
    const tasks = await reqJson(w.base, 'GET', `${p}/design-tasks?loadStatus=overload`, w.readCookie)
    expect(tasks.status).toBe(200)
    expect(tasks.json.data.items).toHaveLength(1)
    expect(tasks.json.data.assignees).toEqual(['王工'])
    expect((await reqJson(w.base, 'GET', `${p}/design-tasks`, w.outsiderCookie)).status).toBe(403)
    expect((await reqJson(w.base, 'DELETE', `${p}/design-tasks/${task.json.data.id}`, w.writeCookie)).status).toBe(200)
  })
})
