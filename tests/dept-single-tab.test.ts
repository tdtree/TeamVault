import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import type { AuthUser } from '../src/auth/permissions.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import type { ApiContext, AppContext, Router } from '../src/server/http.js'
import { registerSearchRoutes, runFastSearch } from '../src/server/routes/search.js'
import { alertsViewJs } from '../src/ui/views/alerts.js'
import { deptViewJs } from '../src/ui/views/dept.js'
import { kbViewJs } from '../src/ui/views/kb.js'
import { reportsViewJs } from '../src/ui/views/reports.js'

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

function escHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeAdmin(db: Db, username = 'st_admin'): AuthUser {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES (?, ?, 'x', 1, 1, 1, 1, 1, 1, 0, 1000)`,
    )
    .run(username, username)
  return db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as AuthUser
}

function makeRouterHarness(db: Db, dataDir: string) {
  const handlers = new Map<string, (ctx: ApiContext) => Promise<void> | void>()
  const router: Router = {
    add(method, path, handler) {
      handlers.set(`${method.toUpperCase()} ${path}`, handler)
    },
  }
  registerSearchRoutes(router, { db, dataDir } as AppContext)
  return async function call(method: string, path: string, opts: { user: AuthUser; query?: string }) {
    const handler = handlers.get(`${method.toUpperCase()} ${path}`)
    if (!handler) throw new Error(`未注册路由 ${method} ${path}`)
    let status = 200
    let data: any = undefined
    const ctx = {
      db,
      dataDir,
      params: {},
      query: new URLSearchParams(opts.query ?? ''),
      user: opts.user,
      nowMs: () => 5_000_000,
      requireUser: () => opts.user,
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

function makeFakeEl() {
  const el: any = {
    innerHTML: '',
    textContent: '',
    value: '',
    onclick: null,
    onchange: null,
    oninput: null,
    ondblclick: null,
    style: {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
    setAttribute: () => {},
    removeAttribute: () => {},
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  return el
}

describe('dept-single-tab · 行数红线与语法', () => {
  it('修改的 UI 文件全部 <= 300 行且内联脚本语法正确', () => {
    for (const rel of [
      'src/ui/views/dept.ts',
      'src/ui/views/reports.ts',
      'src/ui/views/kb.ts',
      'src/ui/views/alerts.ts',
    ]) {
      const lines = readFileSync(join(process.cwd(), rel), 'utf8').split(/\r?\n/).length
      expect(lines, `${rel} 为 ${lines} 行`).toBeLessThanOrEqual(300)
    }
    for (const [name, code] of [
      ['deptViewJs', deptViewJs],
      ['reportsViewJs', reportsViewJs],
      ['kbViewJs', kbViewJs],
      ['alertsViewJs', alertsViewJs],
    ] as const) {
      expect(() => new vm.Script(code), name).not.toThrow()
    }
  })
})

describe('dept-single-tab · deptTabList 与单 Sheet 传参', () => {
  async function mountDept(dept: any) {
    const tabsEl = makeFakeEl()
    const panelEl = makeFakeEl()
    const root: any = makeFakeEl()
    root.querySelector = (sel: string) => (sel === '#dpTabs' ? tabsEl : sel === '#dpPanel' ? panelEl : null)
    const views: Record<string, any> = {}
    const reportCalls: Array<{ deptId: number; opts: any }> = []
    const sandbox: any = {
      window: null,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      location: { hash: `#/dept/${dept.code}` },
      TV: {
        state: { deptCode: dept.code },
        esc: escHtml,
        icon: () => '',
        toast: () => {},
        sectorReports: {
          renderDeptPanel: (_panel: any, d: any, opts: any) => {
            reportCalls.push({ deptId: d.id, opts })
          },
        },
        registerView: (name: string, def: any) => {
          views[name] = def
        },
        api: async (method: string, url: string) => {
          if (method === 'GET' && url === '/api/departments') return [dept]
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
    const tabs = [...tabsEl.innerHTML.matchAll(/data-dp-tab="([^"]+)"/g)].map((m) => m[1])
    return {
      tabs,
      reportCalls,
      clickTab(tab: string) {
        root.onclick({
          target: {
            closest: (sel: string) =>
              sel === '[data-dp-tab]' ? { getAttribute: (k: string) => (k === 'data-dp-tab' ? tab : null) } : null,
          },
        })
      },
    }
  }

  it('纯知识库/模板/证照/私账部门省略 _report，直开首个插件', async () => {
    const kbDept = await mountDept({
      id: 1,
      code: 'kb_only_dept',
      name: '规范资料部',
      enabledPlugins: ['_report', 'kb_docs', 'doc_templates', 'contract_drafter'],
    })
    expect(kbDept.tabs).toEqual(['kb_docs', 'doc_templates'])
    expect(kbDept.tabs).not.toContain('_report')

    const certDept = await mountDept({
      id: 2,
      code: 'admin_ops',
      name: '综合部',
      enabledPlugins: ['company_certs', 'registered_staff', 'employees', 'kb_docs', 'private_ledger'],
    })
    expect(certDept.tabs).toEqual(['company_certs', 'registered_staff', 'employees', 'kb_docs', 'private_ledger'])
    expect(certDept.tabs).not.toContain('_report')
  })

  it('finance / design / business 等含报表插件的部门保留 _report 且子标签传递 singleSheet: true', async () => {
    const fin = await mountDept({
      id: 10,
      code: 'finance',
      name: '财务部',
      enabledPlugins: ['contracts', 'invoices', 'deposits', 'bank_flows'],
    })
    expect(fin.tabs).toEqual(['_report', 'contracts', 'invoices', 'deposits', 'bank_flows'])
    expect(fin.reportCalls[0]).toEqual({ deptId: 10, opts: undefined })

    fin.clickTab('contracts')
    fin.clickTab('invoices')
    fin.clickTab('deposits')
    expect(fin.reportCalls.slice(1)).toEqual([
      { deptId: 10, opts: { deptId: 10, singleSheet: true, defaultTab: 'fin_contracts', allowedTabs: ['fin_contracts'] } },
      { deptId: 10, opts: { deptId: 10, singleSheet: true, defaultTab: 'fin_details', allowedTabs: ['fin_details'], defaultFinSub: 'invoices' } },
      { deptId: 10, opts: { deptId: 10, singleSheet: true, defaultTab: 'fin_deposits', allowedTabs: ['fin_deposits'] } },
    ])

    const biz = await mountDept({
      id: 20,
      code: 'business',
      name: '业务部',
      enabledPlugins: ['quotes', 'project_tracking', 'aliases'],
    })
    expect(biz.tabs).toEqual(['_report', 'quotes', 'project_tracking', 'aliases'])
    biz.clickTab('quotes')
    biz.clickTab('project_tracking')
    expect(biz.reportCalls.slice(1)).toEqual([
      { deptId: 20, opts: { deptId: 20, singleSheet: true, defaultTab: 'biz_ops', allowedTabs: ['biz_ops'] } },
      { deptId: 20, opts: { deptId: 20, singleSheet: true, defaultTab: 'proj_tracks', allowedTabs: ['proj_tracks'] } },
    ])

    const design = await mountDept({
      id: 30,
      code: 'design',
      name: '设计部',
      enabledPlugins: ['kb_docs', 'design_deliverables', 'design_schedule'],
    })
    expect(design.tabs).toEqual(['_report', 'kb_docs', 'design_deliverables', 'design_schedule'])
  })
})

describe('dept-single-tab · reports.ts singleSheet', () => {
  function createReportsSandbox() {
    const views: Record<string, any> = {}
    const sandbox: any = {
      window: null,
      document: {
        hidden: false,
        body: { contains: () => false },
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      TV: {
        esc: escHtml,
        fitTextHtml: (s: any) => escHtml(s),
        can: () => true,
        toast: () => {},
        registerView: (name: string, def: any) => {
          views[name] = def
        },
        api: async (_method: string, url: string) => {
          if (url.startsWith('/api/reports/hub')) {
            return {
              version: '1',
              permissions: { canViewFinance: true },
              departments: [],
              finance: { contracts: [], deposits: [], milestones: [], invoices: [], subcontracts: [] },
              projects: { items: [], changes: [], staffing: [] },
              business: { quotes: [] },
              adminOps: { certs: [], staff: [] },
            }
          }
          if (url.startsWith('/api/ai-reports/hub')) return { boards: [] }
          return {}
        },
      },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      Date,
      Array,
      Number,
      String,
      Boolean,
      Object,
      Math,
      JSON,
      RegExp,
      Promise,
      isFinite,
    }
    sandbox.window = sandbox
    vm.runInNewContext(reportsViewJs, sandbox)
    return { sandbox, views }
  }

  function makeRoot() {
    const els: Record<string, any> = {}
    const root: any = makeFakeEl()
    root.querySelector = (sel: string) => {
      if (sel === '#rpSheets') return root.innerHTML.includes('id="rpSheets"') ? (els[sel] ||= makeFakeEl()) : null
      return (els[sel] ||= makeFakeEl())
    }
    return { root, els }
  }

  it('singleSheet: true 且单标签时隐藏 .tv-wb-sheets；_report 与独立 #/reports 保留', async () => {
    const { sandbox, views } = createReportsSandbox()

    const single = makeRoot()
    sandbox.TV.sectorReports.renderDeptPanel(
      single.root,
      { id: 1, code: 'finance', enabledPlugins: ['contracts', 'invoices'] },
      { deptId: 1, singleSheet: true, defaultTab: 'fin_contracts', allowedTabs: ['fin_contracts'] },
    )
    await flush()
    expect(single.root.innerHTML).not.toContain('tv-wb-sheets')
    expect(single.root.innerHTML).not.toContain('id="rpSheets"')

    const multi = makeRoot()
    sandbox.TV.sectorReports.renderDeptPanel(
      multi.root,
      { id: 1, code: 'finance', enabledPlugins: ['contracts', 'invoices'] },
      { deptId: 1, singleSheet: true, defaultTab: 'fin_contracts', allowedTabs: ['fin_contracts', 'fin_details'] },
    )
    await flush()
    expect(multi.root.innerHTML).toContain('tv-wb-sheets')

    const summary = makeRoot()
    sandbox.TV.sectorReports.renderDeptPanel(summary.root, {
      id: 1,
      code: 'finance',
      enabledPlugins: ['contracts', 'invoices'],
    })
    await flush()
    expect(summary.root.innerHTML).toContain('tv-wb-sheets')
    expect(summary.els['#rpSheets'].innerHTML).toContain('fin_contracts')
    expect(summary.els['#rpSheets'].innerHTML).toContain('fin_details')

    const standalone = makeRoot()
    views.reports.render(standalone.root)
    await flush()
    expect(standalone.root.innerHTML).toContain('tv-wb-sheets')
    expect(standalone.els['#rpSheets'].innerHTML).toContain('ai_briefing')
  })
})

describe('dept-single-tab · kb.ts 统一单个上传按钮', () => {
  it('仅保留 1 个上传按钮 ID 并位于 #kbTabs 内，绑定 #kbDropInput，保留人话模式文案', () => {
    expect(kbViewJs).not.toContain('kbDropPick')
    expect(kbViewJs).not.toContain('kbDocUpload')
    expect(kbViewJs).toContain('id="kbUploadBtn"')
    expect(kbViewJs).toContain('id="kbDropInput"')
    const tabsStart = kbViewJs.indexOf('id="kbTabs"')
    const spacesPanelStart = kbViewJs.indexOf('data-kpanel="spaces"')
    const uploadIdx = kbViewJs.indexOf('id="kbUploadBtn"')
    expect(uploadIdx).toBeGreaterThan(tabsStart)
    expect(uploadIdx).toBeLessThan(spacesPanelStart)
    const uploadLabels = kbViewJs.match(/>上传文件<\/button>/g) ?? []
    expect(uploadLabels).toHaveLength(1)
    expect(kbViewJs).toContain('仅查资料')
    expect(kbViewJs).toContain('自动识别入账')
    expect(kbViewJs).toContain('资料与入账双开启')
  })
})

describe('dept-single-tab · alerts.ts 与 search.ts 部门路由优先与无部门兜底', () => {
  function runAlerts(departments: any[]) {
    const grid = makeFakeEl()
    const kpis = makeFakeEl()
    const ranges = makeFakeEl()
    const views: Record<string, any> = {}
    const sandbox: any = {
      window: null,
      document: {
        querySelector: (sel: string) => (sel === '#alGrid' ? grid : sel === '#alKpis' ? kpis : sel === '#alRanges' ? ranges : null),
        querySelectorAll: () => [],
      },
      TV: {
        state: { departments },
        esc: escHtml,
        icon: () => '',
        fitTextHtml: (s: any) => escHtml(s),
        registerView: (name: string, def: any) => {
          views[name] = def
        },
        api: async () => ({
          totalAlerts: 4,
          categories: {
            overdueMilestones: [{ id: 1, contract_no: 'HT-1', stage_name: '首款', due_date: '2026-01-01', overdue_days: 5 }],
            overdueInvoices: [{ id: 2, contract_no: 'HT-2', customer_name: '甲客户', oldest_invoice_date: '2026-01-02', oldest_invoice_days: 10, invoiced_unpaid: 100 }],
            overdueDeposits: [{ id: 3, project_name: '投标A', expected_return_date: '2026-01-03', overdue_days: 3, unreturned_amount: 50 }],
            registeredStaff: [{ id: 4, person_name: '张工', due_date: '2026-02-01', days_left: 5 }],
          },
        }),
      },
      Array,
      Number,
      String,
      Boolean,
      Object,
      Date,
      Math,
      isFinite,
      encodeURIComponent,
    }
    sandbox.window = sandbox
    vm.runInNewContext(alertsViewJs, sandbox)
    const root = makeFakeEl()
    views.alerts.render(root)
    return flush().then(() => grid.innerHTML)
  }

  it('alerts.ts 有部门时优先跳 #/dept/...，无部门时回退 #/contracts / #/ledger / #/reports', async () => {
    const withDepts = await runAlerts([
      { id: 1, code: 'finance', name: '财务部', enabledPlugins: ['contracts', 'invoices', 'deposits'] },
      { id: 2, code: 'business', name: '业务部', enabledPlugins: ['quotes', 'contracts'] },
      { id: 3, code: 'admin_ops', name: '综合部', enabledPlugins: ['registered_staff', 'company_certs'] },
    ])
    expect(withDepts).toContain('href="#/dept/finance"')
    expect(withDepts).toContain('href="#/dept/admin_ops"')
    expect(withDepts).not.toContain('href="#/contracts"')
    expect(withDepts).not.toContain('href="#/ledger"')
    expect(withDepts).not.toContain('href="#/reports"')

    const bizOnly = await runAlerts([
      { id: 2, code: 'business', name: '业务部', enabledPlugins: ['quotes', 'contracts'] },
    ])
    expect(bizOnly).toContain('href="#/dept/business"')
    expect(bizOnly).not.toContain('href="#/contracts"')

    const noDepts = await runAlerts([])
    expect(noDepts).toContain('href="#/contracts"')
    expect(noDepts).toContain('href="#/reports"')
    expect(noDepts).toContain('href="#/ledger"')
    expect(noDepts).not.toContain('href="#/dept/')
  })

  it('search.ts 有部门时合同跳 #/dept/finance（或 #/dept/business），无部门时回退 #/contracts?id=...', async () => {
    const { db, dataDir } = makeTempDb('tv-search-dept-fallback')
    const admin = makeAdmin(db)
    const cInfo = db
      .prepare(
        `INSERT INTO contracts (contract_no, customer_name, project_name, signing_entity, total_amount,
           sign_date, status, created_by, created_at)
         VALUES ('HT-DEPT-1', '测试甲公司', '综合体项目', '我方', 50000, '2026-01-01', 'active', 'test', 1000)`,
      )
      .run()
    const contractId = Number(cInfo.lastInsertRowid)
    const call = makeRouterHarness(db, dataDir)

    const fastWithDepts = runFastSearch(db, admin, { query: 'HT-DEPT-1' })
    expect(fastWithDepts.items.find((i) => i.kind === 'contract')?.route).toBe('#/dept/finance')
    const apiWithDepts = await call('GET', '/api/search', { user: admin, query: 'q=HT-DEPT-1' })
    expect((apiWithDepts.data.items ?? []).find((i: any) => i.kind === 'contract')?.route).toBe('#/dept/finance')

    db.prepare(`DELETE FROM departments WHERE code = 'finance'`).run()
    const fastBizOnly = runFastSearch(db, admin, { query: 'HT-DEPT-1' })
    expect(fastBizOnly.items.find((i) => i.kind === 'contract')?.route).toBe('#/dept/business')

    db.prepare(`DELETE FROM departments`).run()
    const fastNoDepts = runFastSearch(db, admin, { query: 'HT-DEPT-1' })
    expect(fastNoDepts.items.find((i) => i.kind === 'contract')?.route).toBe(`#/contracts?id=${contractId}`)
    const apiNoDepts = await call('GET', '/api/search', { user: admin, query: 'q=HT-DEPT-1' })
    expect((apiNoDepts.data.items ?? []).find((i: any) => i.kind === 'contract')?.route).toBe(`#/contracts?id=${contractId}`)
  })
})
