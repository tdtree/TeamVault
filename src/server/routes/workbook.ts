// Phase 2 路由：合同台账 4-Sheet 联动工作簿 / 委外分包成本 / ZBJY 高密级私账工作簿
import { hasFeature, isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import {
  createPrivateLedgerEntry,
  deletePrivateLedgerEntry,
  exportPrivateLedgerCsv,
  getPrivateLedgerWorkbook,
  updatePrivateLedgerEntry,
} from '../../ledger/private-ledger.js'
import {
  createSubcontract,
  deleteSubcontract,
  getContractWorkbook,
  getContractWorkbookDetail,
  listSubcontracts,
  updateSubcontract,
} from '../../ledger/workbook.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function requireFinance(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_view_finance')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireFinanceWriter(ctx: ApiContext): SessionUserRow {
  const user = requireFinance(ctx)
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function queryBool(ctx: ApiContext, key: string): boolean {
  const raw = (ctx.query.get(key) ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

// 严格零感知白名单：私账仅允许管理员或显式加入该启用部门（且启用了 private_ledger 插件）的成员
// 常规 can_view_finance 角色不可绕过
function requirePrivateLedgerAccess(
  ctx: ApiContext,
  deptId: number,
  requireWrite: boolean,
): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  const dept = ctx.db
    .prepare(`SELECT id, enabled, enabled_plugins_json FROM departments WHERE id = ?`)
    .get(deptId) as { id: number; enabled: number; enabled_plugins_json: string } | undefined
  if (!dept || Number(dept.enabled) !== 1) throw ctx.fail(404, `部门板块 #${deptId} 不存在`)
  let plugins: unknown = []
  try {
    plugins = JSON.parse(String(dept.enabled_plugins_json ?? '[]'))
  } catch {
    plugins = []
  }
  if (!Array.isArray(plugins) || !plugins.includes('private_ledger')) {
    throw ctx.fail(403, '该部门未启用私账记账模块')
  }
  const allowed = requireWrite
    ? canWriteDepartment(ctx.db, user, deptId)
    : canAccessDepartment(ctx.db, user, deptId)
  if (!allowed) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parsePrivateFilter(ctx: ApiContext) {
  const dirRaw = (ctx.query.get('direction') ?? '').trim()
  const direction: 'in' | 'out' | '' = dirRaw === 'in' || dirRaw === 'out' ? dirRaw : ''
  const limitRaw = Number(ctx.query.get('limit') ?? '500')
  return {
    search: ctx.query.get('search') ?? undefined,
    direction,
    accountName: ctx.query.get('accountName') ?? ctx.query.get('account_name') ?? undefined,
    category: ctx.query.get('category') ?? undefined,
    projectTag: ctx.query.get('projectTag') ?? ctx.query.get('project_tag') ?? undefined,
    dateFrom: ctx.query.get('dateFrom') ?? ctx.query.get('date_from') ?? undefined,
    dateTo: ctx.query.get('dateTo') ?? ctx.query.get('date_to') ?? undefined,
    limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 500,
  }
}

export function registerWorkbookRoutes(router: Router, _appCtx: AppContext): void {
  // ==================== 合同台账 4-Sheet 联动工作簿 ====================

  router.add('GET', '/api/contracts/workbook', async (ctx) => {
    requireFinance(ctx)
    const wb = getContractWorkbook(ctx.db, {
      search: ctx.query.get('search') ?? undefined,
      customer: ctx.query.get('customer') ?? undefined,
      signingEntity: ctx.query.get('signingEntity') ?? ctx.query.get('signing_entity') ?? undefined,
      onlyOverdueMilestones:
        queryBool(ctx, 'onlyOverdueMilestones') || queryBool(ctx, 'only_overdue_milestones'),
      onlyInvoicedUnpaid:
        queryBool(ctx, 'onlyInvoicedUnpaid') || queryBool(ctx, 'only_invoiced_unpaid'),
      limit: Number(ctx.query.get('limit') ?? '300') || 300,
    })
    ctx.ok(wb)
  })

  router.add('GET', '/api/contracts/:id/workbook-detail', async (ctx) => {
    requireFinance(ctx)
    const id = parseId(ctx)
    const detail = getContractWorkbookDetail(ctx.db, id)
    if (!detail) throw ctx.fail(404, `合同 #${id} 不存在`)
    ctx.ok(detail)
  })

  // ==================== 委外分包与成本（Sheet 4） ====================

  router.add('GET', '/api/subcontracts', async (ctx) => {
    requireFinance(ctx)
    const cidRaw = ctx.query.get('contract_id') ?? ctx.query.get('contractId')
    const contractId = cidRaw && /^\d+$/.test(cidRaw) ? Number(cidRaw) : undefined
    ctx.ok(
      listSubcontracts(ctx.db, {
        contractId,
        search: ctx.query.get('search') ?? undefined,
        limit: Number(ctx.query.get('limit') ?? '300') || 300,
      }),
    )
  })

  router.add('POST', '/api/subcontracts', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const body = await ctx.readJson()
    try {
      ctx.ok(createSubcontract(ctx.db, body ?? {}, user.username, ctx.nowMs()))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增委外分包失败'))
    }
  })

  router.add('PUT', '/api/subcontracts/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const updated = updateSubcontract(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `委外分包 #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新委外分包失败'))
    }
  })

  router.add('DELETE', '/api/subcontracts/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const ok = deleteSubcontract(ctx.db, id, user.username, ctx.nowMs())
    if (!ok) throw ctx.fail(404, `委外分包 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  // ==================== ZBJY 高密级私账工作簿 ====================

  router.add('GET', '/api/departments/:deptId/private-ledger/export.csv', async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const user = requirePrivateLedgerAccess(ctx, deptId, false)
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const csv = exportPrivateLedgerCsv(ctx.db, deptId, parsePrivateFilter(ctx))
    ctx.res.statusCode = 200
    ctx.res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    ctx.res.setHeader('Content-Disposition', `attachment; filename="private-ledger-${deptId}.csv"`)
    ctx.res.setHeader('Cache-Control', 'no-store')
    ctx.res.end(csv)
  })

  router.add('GET', '/api/departments/:deptId/private-ledger', async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    requirePrivateLedgerAccess(ctx, deptId, false)
    ctx.ok(getPrivateLedgerWorkbook(ctx.db, deptId, parsePrivateFilter(ctx)))
  })

  router.add('POST', '/api/departments/:deptId/private-ledger', async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const user = requirePrivateLedgerAccess(ctx, deptId, true)
    const body = await ctx.readJson()
    try {
      ctx.ok(createPrivateLedgerEntry(ctx.db, deptId, body ?? {}, user.username, ctx.nowMs()))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增私账流水失败'))
    }
  })

  router.add('PUT', '/api/departments/:deptId/private-ledger/:id', async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const id = parseId(ctx, 'id')
    const user = requirePrivateLedgerAccess(ctx, deptId, true)
    const body = await ctx.readJson()
    try {
      const updated = updatePrivateLedgerEntry(ctx.db, deptId, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `私账记录 #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新私账流水失败'))
    }
  })

  router.add('DELETE', '/api/departments/:deptId/private-ledger/:id', async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const id = parseId(ctx, 'id')
    const user = requirePrivateLedgerAccess(ctx, deptId, true)
    const ok = deletePrivateLedgerEntry(ctx.db, deptId, id, user.username, ctx.nowMs())
    if (!ok) throw ctx.fail(404, `私账记录 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })
}
