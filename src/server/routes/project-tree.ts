// 项目报价与分包树 HTTP 路由（行级报价隔离 + 财务权限门控 + 审计留痕）
import { hasFeature, isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import { clearPendingDraft } from '../../ai/pending-draft-state.js'
import {
  addProjectQuoteEntry,
  deleteProjectQuoteEntry,
  ensureProjectTreeSchema,
  getProjectTree,
  listProjectTrees,
  updateProjectQuoteEntry,
} from '../../ledger/project-tree.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function requireActiveReader(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireEntryWriter(ctx: ApiContext, side: string, deptId?: number | null): SessionUserRow {
  const user = requireActiveReader(ctx)
  if (Number(user.is_admin) === 1) return user
  if (side === 'subcontract' && !hasFeature(user, 'can_view_finance')) {
    throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  }
  if (deptId && Number.isInteger(deptId) && deptId > 0 && canWriteDepartment(ctx.db, user, deptId)) {
    return user
  }
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parsePositiveId(raw: string | undefined, label: string): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`无效的${label}`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的${label}`)
  return n
}

export function registerProjectTreeRoutes(router: Router, _appCtx: AppContext): void {
  // 1) 项目报价与分包树汇总列表
  router.add('GET', '/api/projects/tree', async (ctx) => {
    const user = requireActiveReader(ctx)
    const search = (ctx.query.get('search') ?? '').trim() || undefined
    const limit = Number(ctx.query.get('limit') ?? '200') || 200
    ctx.ok(listProjectTrees(ctx.db, user, { search, limit }))
  })

  // 2) 单项目完整 3 级报价树（支持 id 或 projectName 查询）
  router.add('GET', '/api/projects/:id/tree', async (ctx) => {
    const user = requireActiveReader(ctx)
    const rawId = (ctx.params.id ?? '').trim()
    const projectName = (ctx.query.get('projectName') ?? ctx.query.get('project_name') ?? '').trim() || undefined
    let projectId: number | undefined
    if (rawId && rawId !== '0') {
      if (!/^\d+$/.test(rawId)) throw ctx.fail(400, '无效的项目编号')
      projectId = Number(rawId)
    }
    if (!projectId && !projectName) throw ctx.fail(400, '请提供项目编号或项目名称')
    const tree = getProjectTree(ctx.db, user, { projectId, projectName })
    if (!tree) throw ctx.fail(404, '未找到该项目报价树或无权访问')
    ctx.ok(tree)
  })

  // 3) 新增报价 / 修订轮次 / 最终成交价（id=0 时按 project_name 匹配或自动建档）
  router.add('POST', '/api/projects/:id/quote-entries', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    const body = (await ctx.readJson()) ?? {}
    const rawId = (ctx.params.id ?? '').trim()
    const projectId = /^\d+$/.test(rawId) && Number(rawId) > 0 ? Number(rawId) : Number(body.project_id ?? body.projectId ?? 0)
    const side = String(body.side ?? 'client').trim() || 'client'
    let deptId: number | null = null
    if (projectId > 0) {
      const proj = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(projectId) as
        | { department_id: number | null }
        | undefined
      if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
      deptId = proj.department_id
    } else {
      const dRaw = Number(body.department_id ?? body.departmentId ?? 0)
      if (Number.isInteger(dRaw) && dRaw > 0) deptId = dRaw
    }
    const user = requireEntryWriter(ctx, side, deptId)
    if (deptId && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    try {
      const entry = addProjectQuoteEntry(
        ctx.db,
        {
          ...body,
          project_id: projectId > 0 ? projectId : undefined,
        },
        user.username,
        ctx.nowMs(),
      )
      const sessionIdRaw = Number(body.session_id ?? body.sessionId ?? 0)
      if (Number.isInteger(sessionIdRaw) && sessionIdRaw > 0) {
        const own = ctx.db
          .prepare(`SELECT user_id FROM chat_sessions WHERE id = ?`)
          .get(sessionIdRaw) as { user_id: number } | undefined
        if (own && Number(own.user_id) === Number(user.id)) clearPendingDraft(ctx.db, sessionIdRaw)
      }
      const tree = getProjectTree(ctx.db, user, { projectId: entry.project_id })
      ctx.ok({ entry, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增报价树记录失败'))
    }
  })

  // 4) 修改报价树记录（或标记当前生效最终价）
  router.add('PUT', '/api/projects/quote-entries/:entryId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let entryId: number
    try {
      entryId = parsePositiveId(ctx.params.entryId, '记录编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的记录编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT e.side, e.created_by, p.department_id
         FROM project_quote_entries e
         JOIN project_tracks p ON p.id = e.project_id
         WHERE e.id = ?`,
      )
      .get(entryId) as { side: string; created_by: string; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
    const user = requireEntryWriter(ctx, existing.side, existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (
      existing.side === 'client' &&
      Number(user.is_admin) !== 1 &&
      !hasFeature(user, 'can_view_all_quotes') &&
      existing.created_by !== user.username
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const updated = updateProjectQuoteEntry(ctx.db, entryId, body, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新报价记录失败'))
    }
  })

  // 5) 删除报价树记录
  router.add('DELETE', '/api/projects/quote-entries/:entryId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let entryId: number
    try {
      entryId = parsePositiveId(ctx.params.entryId, '记录编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的记录编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT e.side, e.created_by, p.department_id
         FROM project_quote_entries e
         JOIN project_tracks p ON p.id = e.project_id
         WHERE e.id = ?`,
      )
      .get(entryId) as { side: string; created_by: string; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
    const user = requireEntryWriter(ctx, existing.side, existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (
      existing.side === 'client' &&
      Number(user.is_admin) !== 1 &&
      !hasFeature(user, 'can_view_all_quotes') &&
      existing.created_by !== user.username
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    deleteProjectQuoteEntry(ctx.db, entryId, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id: entryId })
  })
}
