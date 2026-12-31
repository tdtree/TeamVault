import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { registerSpacesRoutes } from '../src/server/routes/spaces.js'
import { registerSectorReportsRoutes } from '../src/server/routes/sector-reports.js'
import type { ApiContext, Router } from '../src/server/http.js'
import { kbViewJs } from '../src/ui/views/kb.js'
import { kbSpacesJs } from '../src/ui/views/kb-spaces.js'
import { kbBatchMountJs } from '../src/ui/views/kb-batch-mount.js'
import { settingsViewJs } from '../src/ui/views/settings.js'
import { settingsModelsJs } from '../src/ui/views/settings-models.js'
import { deptViewJs } from '../src/ui/views/dept.js'
import { reportsViewJs } from '../src/ui/views/reports.js'
import { reportsFinanceJs } from '../src/ui/views/reports-finance.js'

const tempDirs: string[] = []
const openDbs: Db[] = []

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

function makeAdmin(db: Db): any {
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('ui_admin', '管理员', 'x', 1, 1, 1, 1, 1, 1, 0, 1000)`,
    )
    .run()
  return { ...(db.prepare(`SELECT * FROM users WHERE id = ?`).get(Number(info.lastInsertRowid)) as any) }
}

function makeHarness(db: Db, dataDir: string) {
  const routes: Array<{ method: string; path: string; handler: (ctx: ApiContext) => Promise<void> }> = []
  const router: Router = {
    add(method, path, handler) {
      routes.push({ method: method.toUpperCase(), path, handler })
    },
  }
  const appCtx = { db, dataDir, secretKey: Buffer.alloc(32, 7), fetchImpl: fetch, nowMs: () => 1700000000000 } as any
  registerSpacesRoutes(router, appCtx)
  registerSectorReportsRoutes(router, appCtx)

  async function call(method: string, path: string, body?: any, user?: any): Promise<{ status: number; data: any }> {
    const hit = routes.find((r) => r.method === method.toUpperCase() && r.path === path)
    if (!hit) throw new Error(`Route not found: ${method} ${path}`)
    let status = 200
    let data: any = null
    const ctx: ApiContext = {
      req: {} as any,
      res: {} as any,
      url: new URL(`http://127.0.0.1${path}`),
      params: {},
      user: user ?? null,
      db,
      dataDir,
      secretKey: Buffer.alloc(32, 7),
      fetchImpl: fetch,
      nowMs: () => 1700000000000,
      requireUser() {
        if (!user) throw ctx.fail(401, '未登录')
        return user
      },
      async readJson() {
        return body ?? {}
      },
      ok(payload: any) {
        status = 200
        data = payload
      },
      fail(code: number, message: string) {
        const err: any = new Error(message)
        err.status = code
        return err
      },
    } as any
    try {
      await hit.handler(ctx)
    } catch (err: any) {
      status = Number(err?.status || 500)
      data = { error: String(err?.message || err) }
    }
    return { status, data }
  }

  return { routes, call }
}

describe('ui-simplify-sync · 文件行数与内联脚本语法', () => {
  it('所有受影响的 src/ui 视图文件均 <= 300 行', () => {
    const files = [
      'src/ui/views/kb.ts',
      'src/ui/views/kb-spaces.ts',
      'src/ui/views/kb-batch-mount.ts',
      'src/ui/views/settings-models.ts',
      'src/ui/views/dept.ts',
      'src/ui/views/reports.ts',
      'src/ui/views/reports-finance.ts',
    ]
    for (const rel of files) {
      const lines = readFileSync(join(process.cwd(), rel), 'utf8').split(/\r?\n/).length
      expect(lines, `${rel} 为 ${lines} 行，超过 300 行红线`).toBeLessThanOrEqual(300)
    }
  })

  it('修改后的视图脚本全部通过 node:vm 语法校验', () => {
    for (const [name, code] of [
      ['kbViewJs', kbViewJs],
      ['deptViewJs', deptViewJs],
      ['reportsViewJs', reportsViewJs],
      ['settingsModelsJs', settingsModelsJs],
    ] as const) {
      expect(() => new vm.Script(code), `${name} 语法错误`).not.toThrow()
    }
  })
})

describe('ui-simplify-sync · 简化 NAS 空间、预算参数与移除冗余同步按钮', () => {
  it('kb-spaces / kb-batch-mount 默认 UI 移除空间模式与入库提示，编码选填，细项折叠入高级选项', () => {
    expect(kbSpacesJs).not.toContain('kbModeBadge')
    expect(kbSpacesJs).not.toContain('data-k="ingest_mode"')
    expect(kbSpacesJs).not.toContain('data-k="inbox_hints"')
    expect(kbSpacesJs).not.toContain('入库提示')
    expect(kbSpacesJs).not.toContain('bsChkMode')
    expect(kbBatchMountJs).not.toContain('bmModeSel')
    expect(kbBatchMountJs).not.toContain('工作模式')

    expect(kbSpacesJs).toContain('空间编码（可选，留空自动生成）')
    expect(kbSpacesJs).toContain('if(!payload.code)delete payload.code')

    const advStart = kbSpacesJs.indexOf('允许识字（扫描 PDF 与图片）')
    expect(advStart).toBeGreaterThan(-1)
    expect(kbSpacesJs).toContain('kbSpAllowOcr')
    expect(kbSpacesJs).not.toContain('kbSpAutoPromote')
    expect(kbSpacesJs).not.toContain('kbSpAllowImgOcr')
    expect(kbSpacesJs).toContain('L3 智能识字与入账')
    expect(kbSpacesJs).not.toContain('高级选项')
  })

  it('settings-models 将次要参数折叠进 高级参数（默认自动），发票账龄预警天数已移至提醒与备份页签', () => {
    const foldIdx = settingsModelsJs.indexOf('<details ')
    const summaryIdx = settingsModelsJs.indexOf('高级参数（默认自动）')
    const foldEndIdx = settingsModelsJs.indexOf('</details>', foldIdx)
    expect(foldIdx).toBeGreaterThan(-1)
    expect(summaryIdx).toBeGreaterThan(foldIdx)
    expect(foldEndIdx).toBeGreaterThan(summaryIdx)

    const beforeFold = settingsModelsJs.slice(0, foldIdx)
    const insideFold = settingsModelsJs.slice(foldIdx, foldEndIdx)
    const afterFold = settingsModelsJs.slice(foldEndIdx)

    expect(beforeFold).toContain('stMpMount')
    expect(beforeFold).toContain('stBindMount')
    expect(beforeFold).not.toContain('stAgingDays')
    expect(afterFold).toContain('stSaveBudget')

    for (const id of ['stSimilarity', 'stMaxPages', 'stDailyBudget', 'stMaxIngest', 'stOcrConc', 'stScanMin']) {
      expect(insideFold, `${id} 应在折叠的高级参数内`).toContain(id)
    }
    expect(insideFold).not.toContain('stAgingDays')
    expect(afterFold).not.toContain('payload[K_AGING]')

    const remindIdx = settingsViewJs.indexOf('id="stRemindCard"')
    const remindEnd = settingsViewJs.indexOf('id="stBackupList"', remindIdx)
    expect(remindIdx).toBeGreaterThan(-1)
    expect(remindEnd).toBeGreaterThan(remindIdx)
    const remindCard = settingsViewJs.slice(remindIdx, remindEnd)
    expect(remindCard).toContain('data-sttab-panel="ops"')
    expect(remindCard).toContain('id="stAgingDays"')
    expect(settingsViewJs).toContain('stSaveRemind')
    expect(settingsViewJs).toContain('payload[K_AGING]=Math.floor(agingNum)')
  })

  it('dept / reports 移除手动同步按钮并更新自动同步说明', () => {
    expect(deptViewJs).not.toContain('dpSyncBtn')
    expect(deptViewJs).not.toContain('同步提取')
    expect(reportsViewJs).not.toContain('rpSyncBtn')
    expect(reportsViewJs).not.toContain('同步内置台账')
    expect(reportsViewJs).toContain('扫描或上传资料后自动同步提取台账')
    expect(reportsFinanceJs).toContain('扫描或上传相关资料后也会自动提取同步')
    expect(reportsFinanceJs).toContain('rpIsPreviewableRef(c.source_ref)')
    expect(reportsFinanceJs).toContain('rpIsPreviewableRef(d.paid_source_ref)')
    expect(reportsFinanceJs).toContain('isPreviewableRef')
    // 确认 reportsFinanceJs 语法正常且对 chat:7 等非文件引用返回空预览按钮
    const ctx: any = {
      TV: {
        esc: (s: any) => String(s ?? ''),
        fitTextHtml: (s: any) => String(s ?? ''),
      },
    }
    const rpMoney = (v: any) => String(v ?? 0)
    const rpCompactMoney = (v: any) => String(v ?? 0)
    const rpToday = () => '2026-12-30'
    const mod = vm.runInNewContext(
      `${reportsFinanceJs}\n;({ rpFinContractsHtml, rpFinDepositsHtml, rpIsPreviewableRef })`,
      { ...ctx, esc: ctx.TV.esc, rpMoney, rpCompactMoney, rpToday },
    )
    expect(mod.rpIsPreviewableRef('chat:7')).toBe(false)
    expect(mod.rpIsPreviewableRef('dir/file.pdf')).toBe(false)
    expect(mod.rpIsPreviewableRef('nas:1:dir/file.pdf')).toBe(true)
    const cHtml = mod.rpFinContractsHtml(
      [
        { id: 1, project_name: 'A', source_ref: 'chat:7' },
        { id: 2, project_name: 'B', source_ref: 'nas:1:b.pdf' },
      ],
      '',
      0,
      [],
    )
    expect(cHtml).not.toContain('data-preview-open="chat:7"')
    expect(cHtml).toContain('data-preview-open="nas:1:b.pdf"')
    const dHtml = mod.rpFinDepositsHtml(
      [
        { id: 1, project_name: 'D1', paid_source_ref: 'chat:7', return_source_ref: 'blob:abc' },
        { id: 2, project_name: 'D2', paid_source_ref: 'bare/path.pdf', return_source_ref: '' },
      ],
      '',
      false,
    )
    expect(dHtml).not.toContain('data-preview-open="chat:7"')
    expect(dHtml).not.toContain('data-preview-open="bare/path.pdf"')
    expect(dHtml).toContain('data-preview-open="blob:abc"')
  })
})

describe('ui-simplify-sync · /api/spaces 向后兼容与智能默认值', () => {
  it('省略 code 自动生成唯一编码，省略 ingest_mode 默认 both，显式 kb_only 保持向后兼容', async () => {
    const dataDir = makeTempDir('tv-simplify-spaces')
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    openDbs.push(db)
    const admin = makeAdmin(db)
    const { routes, call } = makeHarness(db, dataDir)

    // 后端 sync-kb 路由仍保留向后兼容
    expect(routes.some((r) => r.method === 'POST' && r.path === '/api/reports/sync-kb')).toBe(true)

    // 1) 省略 code 与 ingest_mode -> 自动生成编码 + 默认 both
    const r1 = await call('POST', '/api/spaces', { name: '综合资料盘' }, admin)
    expect(r1.status).toBe(200)
    expect(r1.data.code).toBe('综合资料盘')
    expect(r1.data.ingest_mode).toBe('both')

    // 2) 同名再次创建且省略 code -> 自动加后缀去重
    const r2 = await call('POST', '/api/spaces', { name: '综合资料盘' }, admin)
    expect(r2.status).toBe(200)
    expect(r2.data.code).toBe('综合资料盘_2')
    expect(r2.data.ingest_mode).toBe('both')

    // 3) 纯符号名称省略 code -> 仍生成非空安全编码
    const r3 = await call('POST', '/api/spaces', { name: '!!! / ???' }, admin)
    expect(r3.status).toBe(200)
    expect(r3.data.code).toMatch(/^sp_[0-9a-f]{6}$/)
    expect(r3.data.ingest_mode).toBe('both')

    // 4) 显式 ingest_mode: 'kb_only' -> 严格保留向后兼容
    const r4 = await call('POST', '/api/spaces', { code: 'explicit_kb', name: '纯知识盘', ingest_mode: 'kb_only' }, admin)
    expect(r4.status).toBe(200)
    expect(r4.data.code).toBe('explicit_kb')
    expect(r4.data.ingest_mode).toBe('kb_only')

    // 5) POST /api/spaces/batch 省略 ingest_mode 默认 both，显式 kb_only 保持不变
    const rb = await call(
      'POST',
      '/api/spaces/batch',
      {
        folders: [
          { name: '批量默认盘', hostMountPath: '' },
          { name: '批量纯知识盘', hostMountPath: '', ingestMode: 'kb_only' },
        ],
      },
      admin,
    )
    expect(rb.status).toBe(200)
    expect(rb.data.spaces[0].ingest_mode).toBe('both')
    expect(rb.data.spaces[1].ingest_mode).toBe('kb_only')
  })
})
