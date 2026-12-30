import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import type { AuthUser } from '../src/auth/permissions.js'
import {
  listDepartmentUsers,
  listDepartments,
  PLUGIN_CATALOG,
  setDepartmentUsers,
} from '../src/departments/service.js'
import { createCompanyCert, createRegisteredStaff } from '../src/ledger/certs-staff.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import type { ApiContext, AppContext, Router } from '../src/server/http.js'
import { registerCertsRoutes } from '../src/server/routes/certs.js'
import { registerSearchRoutes, runFastSearch } from '../src/server/routes/search.js'
import { deptDrafterJs } from '../src/ui/views/dept-drafter.js'
import { deptViewJs } from '../src/ui/views/dept.js'
import { reportsAiDrawerJs } from '../src/ui/views/reports-ai-drawer.js'
import { settingsDeptsJs } from '../src/ui/views/settings-depts.js'

const tempDirs: string[] = []
const openDbs: Db[] = []

function makeTempDb(prefix: string): { db: Db; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dataDir)
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  return { db, dataDir }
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

afterAll(() => {
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) removeTempDir(dir)
})

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeAdmin(db: Db, username = 'audit_admin'): AuthUser {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', 1, 1, 1, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username)
  return db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as AuthUser
}

function makeMember(db: Db, username: string): AuthUser {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', 0, 0, 0, 0, 0, 1, 0, 1000)`,
    )
    .run(username, username)
  return db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as AuthUser
}

function makeRouterHarness(db: Db, dataDir: string, register: (router: Router, ctx: AppContext) => void) {
  const handlers = new Map<string, (ctx: ApiContext) => Promise<void> | void>()
  const router: Router = {
    add(method, path, handler) {
      handlers.set(`${method.toUpperCase()} ${path}`, handler)
    },
  }
  register(router, { db, dataDir } as AppContext)
  return async function call(
    method: string,
    path: string,
    opts: { user: AuthUser; query?: string; params?: Record<string, string>; body?: any },
  ) {
    const handler = handlers.get(`${method.toUpperCase()} ${path}`)
    if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
    let status = 200
    let data: any = undefined
    const ctx = {
      db,
      dataDir,
      params: opts.params ?? {},
      query: new URLSearchParams(opts.query ?? ''),
      user: opts.user,
      nowMs: () => 5_000_000,
      requireUser: () => opts.user,
      readJson: async () => opts.body ?? {},
      ok: (payload: any, code = 200) => {
        status = code
        data = payload
      },
      fail: (code: number, message: string): never => {
        const err: any = new Error(message)
        err.status = code
        throw err
      },
    } as unknown as ApiContext
    await handler(ctx)
    return { status, data }
  }
}

function escHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

describe('模板与合同起草合并及死代码清理', () => {
  it('PLUGIN_CATALOG 保留双编码兼容性且统一显示名为 模板与合同起草', () => {
    const tpl = PLUGIN_CATALOG.find((p) => p.code === 'doc_templates')
    const drafter = PLUGIN_CATALOG.find((p) => p.code === 'contract_drafter')
    expect(tpl?.name).toBe('模板与合同起草')
    expect(drafter?.name).toBe('模板与合同起草')
    expect(PLUGIN_CATALOG.length).toBe(23)
  })

  it('deptTabList 将 doc_templates 与 contract_drafter 去重合并为单个标签页，且清除死代码', async () => {
    expect(deptViewJs).not.toContain('PLUGIN_ICON')
    expect(deptViewJs).not.toContain('loadContractPreview')
    expect(deptViewJs).not.toContain('drafterMode')
    expect(deptViewJs).not.toContain('wantDraft')

    const tabsEl = { innerHTML: '' }
    const panelEl = { innerHTML: '', onclick: null as any, ondblclick: null as any }
    const root: any = {
      innerHTML: '',
      onclick: null,
      querySelector(sel: string) {
        if (sel === '#dpTabs') return tabsEl
        if (sel === '#dpPanel') return panelEl
        return null
      },
      querySelectorAll: () => [],
    }
    const views: Record<string, any> = {}
    const sandbox: any = {
      window: null,
      document: {
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      location: { hash: '#/dept/custom' },
      TV: {
        state: { deptCode: 'custom' },
        esc: escHtml,
        icon: () => '',
        toast: () => {},
        registerView: (name: string, def: any) => {
          views[name] = def
        },
        api: async (method: string, url: string) => {
          if (method === 'GET' && url === '/api/departments') {
            return [
              {
                id: 9,
                code: 'custom',
                name: '综合测试部',
                icon: 'folder',
                enabledPlugins: ['kb_docs', 'doc_templates', 'contract_drafter', 'kb_docs'],
              },
            ]
          }
          if (method === 'GET' && url.startsWith('/api/templates')) return []
          return []
        },
      },
      encodeURIComponent,
      decodeURIComponent,
      Array,
      Number,
      String,
      Boolean,
      Object,
      RegExp,
      Math,
      isFinite,
      setTimeout,
      clearTimeout,
    }
    sandbox.window = sandbox
    vm.runInNewContext(deptViewJs, sandbox)
    await views.dept.render(root)

    const tabMatches = tabsEl.innerHTML.match(/data-dp-tab="([^"]+)"/g) ?? []
    expect(tabMatches).toEqual([
      'data-dp-tab="_report"',
      'data-dp-tab="kb_docs"',
      'data-dp-tab="doc_templates"',
    ])
    const labelHits = tabsEl.innerHTML.match(/模板与合同起草/g) ?? []
    expect(labelHits).toHaveLength(1)
  })

  it('dept-drafter sync-draft 在 lint.ok=false 时诚实提示草稿已生成但含合规提醒', async () => {
    const toasts: Array<{ msg: string; level: string }> = []
    const elements: Record<string, any> = {}
    const makeEl = (id: string) => ({
      id,
      value: id === 'dtPrompt' ? '起草合同' : '',
      innerHTML: '',
      textContent: '',
      disabled: false,
      onclick: null as any,
      onchange: null as any,
      oninput: null as any,
      getAttribute: () => null,
      closest: () => null,
    })
    for (const id of [
      'dtUpload',
      'dtRefresh',
      'dtTplSelect',
      'dtDraftBtn',
      'dtSyncBtn',
      'dtRenderBtn',
      'dtPrompt',
      'dtTplList',
      'dtVarsBox',
      'dtQuestions',
      'dtLintBox',
      'dtInfo',
    ]) {
      elements[`#${id}`] = makeEl(id)
    }
    const container: any = {
      innerHTML: '',
      onclick: null,
      querySelector: (sel: string) => elements[sel] ?? null,
      querySelectorAll: () => [],
    }
    const sandbox: any = {
      window: null,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      TV: {
        esc: escHtml,
        icon: () => '',
        can: () => true,
        canDownload: () => true,
        toast: (msg: string, level: string) => toasts.push({ msg, level }),
        confirmDialog: () => Promise.resolve(false),
        api: async (method: string, url: string) => {
          if (method === 'GET' && url.startsWith('/api/templates')) {
            return [{ id: 3, name: '施工合同模板', variables: ['合同金额'], sampleValues: {} }]
          }
          if (method === 'POST' && url === '/api/templates/3/sync-draft') {
            return {
              draft: { id: 88 },
              skipped: false,
              lint: { ok: false, errors: ['缺少合同金额'], warnings: [] },
            }
          }
          return {}
        },
      },
      Array,
      Number,
      String,
      Boolean,
      Object,
      RegExp,
      encodeURIComponent,
      setTimeout,
    }
    sandbox.window = sandbox
    vm.runInNewContext(deptDrafterJs, sandbox)
    sandbox.TV.deptDrafter.panel('doc_templates', container, { id: 1 })
    await flushPromises()
    await flushPromises()

    elements['#dtSyncBtn'].onclick()
    await flushPromises()
    await flushPromises()

    expect(toasts).toHaveLength(1)
    expect(toasts[0].level).toBe('warn')
    expect(toasts[0].msg).toContain('草稿已生成')
    expect(toasts[0].msg).toContain('合规提醒')
  })
})

describe('reports-ai-drawer confirmDialog Promise 回归测试', () => {
  function runDrawerScenario(confirmAnswer: boolean) {
    const apiCalls: Array<{ method: string; url: string; body: any }> = []
    const toasts: string[] = []
    let refreshed = 0
    let doneTag = ''

    const makeEl = () => ({
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      onclick: null as any,
      getAttribute: () => null,
      querySelector(sel: string) {
        return map[sel] ?? null
      },
    })
    const map: Record<string, any> = {
      '#rpDrTitle': makeEl(),
      '#rpDrHeadActs': makeEl(),
      '#rpDrBody': makeEl(),
      '#rpAiRowSave': makeEl(),
      '#rpAiRowArchive': makeEl(),
      '#rpBeSave': makeEl(),
      '#rpBeDel': makeEl(),
    }
    const drawer = { querySelector: (sel: string) => map[sel] ?? null }
    const modal = { querySelector: (sel: string) => map[sel] ?? null }

    let confirmArgCount = 0
    const sandbox: any = {
      Set,
      Array,
      Number,
      String,
      Boolean,
      Object,
      JSON,
      RegExp,
      rpState: { activeAiRowId: 0 },
      rpEnsureDrawer: () => drawer,
      rpCloseDrawer: () => {},
      rpAiVerBadge: () => '',
      esc: escHtml,
      $$: () => [],
      TV: {
        fitTextHtml: (t: string) => escHtml(t),
        modal: () => modal,
        closeModal: () => {},
        toast: (msg: string) => toasts.push(msg),
        // 严格模拟 core.ts 的 Promise 版 confirmDialog：忽略任何第 3 个回调参数
        confirmDialog: (...args: any[]) => {
          confirmArgCount = args.length
          return Promise.resolve(confirmAnswer)
        },
        api: async (method: string, url: string, body?: any) => {
          apiCalls.push({ method, url, body })
          return { ok: true, changedFields: [] }
        },
      },
    }
    vm.runInNewContext(reportsAiDrawerJs, sandbox)
    return {
      sandbox,
      map,
      apiCalls,
      toasts,
      getConfirmArgCount: () => confirmArgCount,
      getRefreshed: () => refreshed,
      getDoneTag: () => doneTag,
      openArchive: () =>
        sandbox.rpOpenAiRowDrawer(
          { id: 1, name: '汇总表', columns: [{ key: 'title', label: '名称', primary: true }] },
          { id: 7, row_data: { title: '测试记录' } },
          () => {
            refreshed++
          },
        ),
      openDelete: () =>
        sandbox.rpOpenAiBoardEditModal(
          { id: 9, name: '测试看板', columns: [] },
          [],
          (tag: string) => {
            doneTag = tag
          },
        ),
    }
  }

  it('归档移除：resolve(false) 不发请求，resolve(true) 调 PUT archived', async () => {
    const cancel = runDrawerScenario(false)
    cancel.openArchive()
    cancel.map['#rpAiRowArchive'].onclick()
    await flushPromises()
    expect(cancel.getConfirmArgCount()).toBe(2)
    expect(cancel.apiCalls).toEqual([])
    expect(cancel.getRefreshed()).toBe(0)

    const ok = runDrawerScenario(true)
    ok.openArchive()
    ok.map['#rpAiRowArchive'].onclick()
    await flushPromises()
    await flushPromises()
    expect(ok.getConfirmArgCount()).toBe(2)
    expect(ok.apiCalls).toEqual([
      {
        method: 'PUT',
        url: '/api/ai-reports/rows/7',
        body: { status: 'archived', correction_note: '人工判断为无效/错误记录并归档移除' },
      },
    ])
    expect(ok.getRefreshed()).toBe(1)
  })

  it('删除报表：resolve(false) 不发请求，resolve(true) 调 DELETE board', async () => {
    const cancel = runDrawerScenario(false)
    cancel.openDelete()
    cancel.map['#rpBeDel'].onclick()
    await flushPromises()
    expect(cancel.getConfirmArgCount()).toBe(2)
    expect(cancel.apiCalls).toEqual([])
    expect(cancel.getDoneTag()).toBe('')

    const ok = runDrawerScenario(true)
    ok.openDelete()
    ok.map['#rpBeDel'].onclick()
    await flushPromises()
    await flushPromises()
    expect(ok.getConfirmArgCount()).toBe(2)
    expect(ok.apiCalls).toEqual([{ method: 'DELETE', url: '/api/ai-reports/boards/9', body: undefined }])
    expect(ok.getDoneTag()).toBe('deleted')
  })
})

describe('settings-depts sdUsersModal 4 级角色透传', () => {
  it('保留只读/读写/负责人/无权限，不将 read 静默升格为 write', async () => {
    const { db } = makeTempDb('tv-sd-users')
    const uRead = makeMember(db, 'u_read')
    const uWrite = makeMember(db, 'u_write')
    const uLead = makeMember(db, 'u_lead')
    const uNone = makeMember(db, 'u_none')
    const dept = listDepartments(db)[0]
    setDepartmentUsers(db, dept.id, [
      { userId: uRead.id, role: 'read' },
      { userId: uWrite.id, role: 'write' },
      { userId: uLead.id, role: 'lead' },
    ])

    let modalHtml = ''
    let putPayload: any = null
    const saveBtn = { disabled: false, onclick: null as any }
    const selects: Array<{ uid: string; value: string }> = []
    const modalBody: any = {
      querySelector: (sel: string) => (sel === '#sdUsersSave' ? saveBtn : null),
      querySelectorAll: (sel: string) =>
        sel === '[data-sdu-role]'
          ? selects.map((s) => ({
              value: s.value,
              getAttribute: (k: string) => (k === 'data-sdu-role' ? s.uid : null),
            }))
          : [],
    }

    const sandbox: any = {
      window: { addEventListener: () => {} },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (sel: string, root?: any) => (root ? root.querySelector(sel) : null),
      $$: (sel: string, root?: any) => (root ? root.querySelectorAll(sel) : []),
      esc: escHtml,
      isAdmin: () => true,
      Array,
      Number,
      String,
      Boolean,
      Object,
      Promise,
      TV: {
        icon: () => '',
        toast: () => {},
        closeModal: () => {},
        refreshDepartments: () => {},
        modal: (_title: string, html: string) => {
          modalHtml = html
          // 从真实渲染出的 HTML 解析每个用户的初始选中角色
          const re = /data-sdu-role="(\d+)">([\s\S]*?)<\/select>/g
          let m: RegExpExecArray | null
          while ((m = re.exec(html)) !== null) {
            const selMatch = /value="([^"]+)" selected/.exec(m[2])
            selects.push({ uid: m[1], value: selMatch ? selMatch[1] : 'none' })
          }
          return modalBody
        },
        api: async (method: string, url: string, body?: any) => {
          if (method === 'GET' && url === '/api/users') {
            return [uRead, uWrite, uLead, uNone].map((u) => ({
              id: u.id,
              username: u.username,
              display_name: u.username,
              is_admin: 0,
            }))
          }
          if (method === 'GET' && url === `/api/departments/${dept.id}/users`) {
            return listDepartmentUsers(db, dept.id)
          }
          if (method === 'PUT' && url === `/api/departments/${dept.id}/users`) {
            putPayload = body
            return setDepartmentUsers(db, dept.id, body.users)
          }
          return []
        },
      },
    }
    vm.runInNewContext(settingsDeptsJs, sandbox)
    await sandbox.sdUsersModal(dept)

    expect(modalHtml).toContain('data-sdu-role=')
    expect(modalHtml).not.toContain('data-sdu-user=')
    expect(modalHtml).not.toContain('data-sdu-edit=')
    expect(selects).toEqual([
      { uid: String(uRead.id), value: 'read' },
      { uid: String(uWrite.id), value: 'write' },
      { uid: String(uLead.id), value: 'lead' },
      { uid: String(uNone.id), value: 'none' },
    ])

    saveBtn.onclick()
    await flushPromises()
    await flushPromises()

    expect(putPayload).toEqual({
      users: [
        { userId: uRead.id, role: 'read', canEditMemory: false },
        { userId: uWrite.id, role: 'write', canEditMemory: false },
        { userId: uLead.id, role: 'lead', canEditMemory: true },
      ],
    })
    const persisted = listDepartmentUsers(db, dept.id)
    expect(persisted.find((u) => u.userId === uRead.id)?.role).toBe('read')
    expect(persisted.find((u) => u.userId === uWrite.id)?.role).toBe('write')
    expect(persisted.find((u) => u.userId === uLead.id)?.role).toBe('lead')
    expect(persisted.find((u) => u.userId === uNone.id)).toBeUndefined()
  })
})

describe('search 跳转路由修复与 registered-staff includeHistorical', () => {
  it('search.ts 所有企业证照和注册人员结果指向 #/dept/admin_ops', async () => {
    const { db, dataDir } = makeTempDb('tv-search-routes')
    const admin = makeAdmin(db)
    createCompanyCert(db, { cert_name: '特种资质证照ABC', cert_no: 'ZZ-9001', holder_entity: '本公司' }, 'admin')
    createRegisteredStaff(db, { person_name: '张注册XYZ', specialty: '一级建造师', cert_no: 'REG-9001' }, 'admin')

    const fastCert = runFastSearch(db, admin, { query: '特种资质证照ABC' })
    const fastStaff = runFastSearch(db, admin, { query: '张注册XYZ' })
    expect(fastCert.items.find((i) => i.kind === 'company_cert')?.route).toBe('#/dept/admin_ops')
    expect(fastStaff.items.find((i) => i.kind === 'registered_staff')?.route).toBe('#/dept/admin_ops')

    const call = makeRouterHarness(db, dataDir, registerSearchRoutes)
    const apiCert = await call('GET', '/api/search', { user: admin, query: 'q=特种资质证照ABC' })
    const apiStaff = await call('GET', '/api/search', { user: admin, query: 'q=张注册XYZ' })
    const certItem = (apiCert.data.items ?? []).find((i: any) => i.kind === 'company_cert')
    const staffItem = (apiStaff.data.items ?? []).find((i: any) => i.kind === 'registered_staff')
    expect(certItem?.route).toBe('#/dept/admin_ops')
    expect(staffItem?.route).toBe('#/dept/admin_ops')
  })

  it('GET /api/registered-staff 支持 ?includeHistorical=1', async () => {
    const { db, dataDir } = makeTempDb('tv-staff-hist')
    const admin = makeAdmin(db, 'hist_admin')
    const oldRow = createRegisteredStaff(db, { person_name: '李历史', cert_no: 'OLD-1' }, 'admin')
    const curRow = createRegisteredStaff(db, { person_name: '王现行', cert_no: 'NEW-1' }, 'admin')
    db.prepare(`UPDATE registered_staff SET is_latest = 0 WHERE id = ?`).run(oldRow.id)

    const call = makeRouterHarness(db, dataDir, registerCertsRoutes)
    const latestOnly = await call('GET', '/api/registered-staff', { user: admin })
    expect(latestOnly.data.map((r: any) => r.id)).toEqual([curRow.id])

    const withHist = await call('GET', '/api/registered-staff', {
      user: admin,
      query: 'includeHistorical=1',
    })
    expect(withHist.data.map((r: any) => r.id).sort()).toEqual([oldRow.id, curRow.id].sort())
  })
})
