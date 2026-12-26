// Phase 3 路由：设计部 5 大模块（规范 / 成果 / 委外名录 / 技术问题 / 人员排期）
import { isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import {
  createDesignDeliverable,
  createDesignIssue,
  createDesignStandard,
  createDesignTask,
  createDesignVendor,
  deleteDesignDeliverable,
  deleteDesignIssue,
  deleteDesignStandard,
  deleteDesignTask,
  deleteDesignVendor,
  listDesignDeliverables,
  listDesignIssues,
  listDesignStandards,
  listDesignTasks,
  listDesignVendors,
  updateDesignDeliverable,
  updateDesignIssue,
  updateDesignStandard,
  updateDesignTask,
  updateDesignVendor,
} from '../../ledger/design-hub.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function requireDesignAccess(
  ctx: ApiContext,
  deptId: number,
  pluginCode: string,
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
  if (!Array.isArray(plugins) || !plugins.includes(pluginCode)) {
    throw ctx.fail(403, '该部门未启用此业务模块')
  }
  const ok = requireWrite
    ? canWriteDepartment(ctx.db, user, deptId)
    : canAccessDepartment(ctx.db, user, deptId)
  if (!ok) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function registerCrud(
  router: Router,
  slug: string,
  pluginCode: string,
  label: string,
  handlers: {
    list: (ctx: ApiContext, deptId: number) => unknown
    create: (ctx: ApiContext, deptId: number, body: Record<string, any>, username: string) => unknown
    update: (ctx: ApiContext, deptId: number, id: number, body: Record<string, any>, username: string) => unknown
    del: (ctx: ApiContext, deptId: number, id: number, username: string) => boolean
  },
): void {
  const base = `/api/departments/:deptId/${slug}`
  router.add('GET', base, async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    requireDesignAccess(ctx, deptId, pluginCode, false)
    ctx.ok(handlers.list(ctx, deptId))
  })
  router.add('POST', base, async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const user = requireDesignAccess(ctx, deptId, pluginCode, true)
    const body = await ctx.readJson()
    try {
      ctx.ok(handlers.create(ctx, deptId, body ?? {}, user.username))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? `新增${label}失败`))
    }
  })
  router.add('PUT', `${base}/:id`, async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const id = parseId(ctx, 'id')
    const user = requireDesignAccess(ctx, deptId, pluginCode, true)
    const body = await ctx.readJson()
    try {
      const updated = handlers.update(ctx, deptId, id, body ?? {}, user.username)
      if (!updated) throw ctx.fail(404, `${label} #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? `更新${label}失败`))
    }
  })
  router.add('DELETE', `${base}/:id`, async (ctx) => {
    const deptId = parseId(ctx, 'deptId')
    const id = parseId(ctx, 'id')
    const user = requireDesignAccess(ctx, deptId, pluginCode, true)
    if (!handlers.del(ctx, deptId, id, user.username)) throw ctx.fail(404, `${label} #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })
}

export function registerDesignHubRoutes(router: Router, _appCtx: AppContext): void {
  registerCrud(router, 'design-standards', 'design_standards', '规范记录', {
    list: (ctx, deptId) =>
      listDesignStandards(ctx.db, deptId, {
        search: ctx.query.get('search') ?? undefined,
        discipline: ctx.query.get('discipline') ?? undefined,
        status: ctx.query.get('status') ?? undefined,
      }),
    create: (ctx, deptId, body, u) => createDesignStandard(ctx.db, deptId, body, u, ctx.nowMs()),
    update: (ctx, deptId, id, body, u) => updateDesignStandard(ctx.db, deptId, id, body, u, ctx.nowMs()),
    del: (ctx, deptId, id, u) => deleteDesignStandard(ctx.db, deptId, id, u, ctx.nowMs()),
  })

  registerCrud(router, 'design-deliverables', 'design_deliverables', '项目成果', {
    list: (ctx, deptId) =>
      listDesignDeliverables(ctx.db, deptId, {
        search: ctx.query.get('search') ?? undefined,
        projectName: ctx.query.get('projectName') ?? ctx.query.get('project_name') ?? undefined,
        stage: ctx.query.get('stage') ?? undefined,
        discipline: ctx.query.get('discipline') ?? undefined,
      }),
    create: (ctx, deptId, body, u) => createDesignDeliverable(ctx.db, deptId, body, u, ctx.nowMs()),
    update: (ctx, deptId, id, body, u) => updateDesignDeliverable(ctx.db, deptId, id, body, u, ctx.nowMs()),
    del: (ctx, deptId, id, u) => deleteDesignDeliverable(ctx.db, deptId, id, u, ctx.nowMs()),
  })

  registerCrud(router, 'design-vendors', 'design_vendors', '委外名录', {
    list: (ctx, deptId) =>
      listDesignVendors(ctx.db, deptId, {
        search: ctx.query.get('search') ?? undefined,
        specialty: ctx.query.get('specialty') ?? undefined,
      }),
    create: (ctx, deptId, body, u) => createDesignVendor(ctx.db, deptId, body, u, ctx.nowMs()),
    update: (ctx, deptId, id, body, u) => updateDesignVendor(ctx.db, deptId, id, body, u, ctx.nowMs()),
    del: (ctx, deptId, id, u) => deleteDesignVendor(ctx.db, deptId, id, u, ctx.nowMs()),
  })

  registerCrud(router, 'design-issues', 'design_issues', '技术问题', {
    list: (ctx, deptId) =>
      listDesignIssues(ctx.db, deptId, {
        search: ctx.query.get('search') ?? undefined,
        discipline: ctx.query.get('discipline') ?? undefined,
        tag: ctx.query.get('tag') ?? undefined,
      }),
    create: (ctx, deptId, body, u) => createDesignIssue(ctx.db, deptId, body, u, ctx.nowMs()),
    update: (ctx, deptId, id, body, u) => updateDesignIssue(ctx.db, deptId, id, body, u, ctx.nowMs()),
    del: (ctx, deptId, id, u) => deleteDesignIssue(ctx.db, deptId, id, u, ctx.nowMs()),
  })

  registerCrud(router, 'design-tasks', 'design_schedule', '排期任务', {
    list: (ctx, deptId) =>
      listDesignTasks(ctx.db, deptId, {
        search: ctx.query.get('search') ?? undefined,
        assignee: ctx.query.get('assignee') ?? undefined,
        loadStatus: ctx.query.get('loadStatus') ?? ctx.query.get('load_status') ?? undefined,
      }),
    create: (ctx, deptId, body, u) => createDesignTask(ctx.db, deptId, body, u, ctx.nowMs()),
    update: (ctx, deptId, id, body, u) => updateDesignTask(ctx.db, deptId, id, body, u, ctx.nowMs()),
    del: (ctx, deptId, id, u) => deleteDesignTask(ctx.db, deptId, id, u, ctx.nowMs()),
  })
}
