// 项目报价与分包树 HTTP 路由（行级报价隔离 + 财务权限门控 + 审计留痕）
import { hasFeature, isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import { clearPendingDraft } from '../../ai/pending-draft-state.js'
import {
  addProjectAlias,
  addProjectQuoteEntry,
  archiveProjectTrack,
  deleteProjectAlias,
  deleteProjectQuoteEntry,
  ensureProjectTreeSchema,
  getProjectTree,
  linkFinanceRecordToProject,
  listProjectTrees,
  listUnlinkedFinanceRecords,
  mergeSubprojectIntoParent,
  suggestProjectsForText,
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

  // 1b) 智能相似项目推荐（别名/地区/关键词/往来方）
  router.add('GET', '/api/projects/suggest', async (ctx) => {
    const user = requireActiveReader(ctx)
    const projectName = (ctx.query.get('q') ?? ctx.query.get('projectName') ?? '').trim()
    const partyName = (ctx.query.get('party') ?? ctx.query.get('partyName') ?? '').trim()
    const note = (ctx.query.get('note') ?? '').trim()
    const excludeRaw = Number(ctx.query.get('excludeId') ?? '0')
    const excludeProjectId = Number.isInteger(excludeRaw) && excludeRaw > 0 ? excludeRaw : undefined
    const limitRaw = Number(ctx.query.get('limit') ?? '5')
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(20, Math.floor(limitRaw)) : 5
    ctx.ok(suggestProjectsForText(ctx.db, user, { projectName, partyName, note, excludeProjectId, limit }))
  })

  // 1c) 待归属合同 / 分包合同 / 发票清单（含推荐项目，仅财务权限）
  router.add('GET', '/api/projects/unlinked-records', async (ctx) => {
    const user = requireActiveReader(ctx)
    if (Number(user.is_admin) !== 1 && !hasFeature(user, 'can_view_finance')) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(listUnlinkedFinanceRecords(ctx.db, user))
  })

  // 1d) 删除项目别名
  router.add('DELETE', '/api/projects/aliases/:aliasId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let aliasId: number
    try {
      aliasId = parsePositiveId(ctx.params.aliasId, '别名编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的别名编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT a.id, p.department_id
         FROM project_aliases a
         JOIN project_tracks p ON p.id = a.project_id
         WHERE a.id = ?`,
      )
      .get(aliasId) as { id: number; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `项目别名 #${aliasId} 不存在`)
    const user = requireEntryWriter(ctx, 'client', existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    deleteProjectAlias(ctx.db, aliasId, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id: aliasId })
  })

  // 1e) 新增项目别名
  router.add('POST', '/api/projects/:id/aliases', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireEntryWriter(ctx, 'client', proj.department_id)
    if (proj.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, proj.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const alias = addProjectAlias(ctx.db, projectId, String(body.alias_name ?? body.aliasName ?? ''), user.username, ctx.nowMs())
      ctx.ok({ alias, tree: getProjectTree(ctx.db, user, { projectId }) })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '添加项目别名失败'))
    }
  })

  // 1f) 将子项目或独立投影报价并入主项目为分包
  router.add('POST', '/api/projects/:id/merge-subproject', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let parentId: number
    try {
      parentId = parsePositiveId(ctx.params.id, '目标主项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的目标主项目编号'))
    }
    const parent = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(parentId) as { id: number; department_id: number | null } | undefined
    if (!parent) throw ctx.fail(404, `目标主项目 #${parentId} 不存在`)
    const user = requireEntryWriter(ctx, 'subcontract', parent.department_id)
    if (parent.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, parent.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    const sourceProjectId = Number(body.sourceProjectId ?? body.source_project_id ?? 0)
    const sourceQuoteId = Number(body.sourceQuoteId ?? body.source_quote_id ?? 0)
    if (Number.isInteger(sourceProjectId) && sourceProjectId > 0) {
      const src = ctx.db
        .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
        .get(sourceProjectId) as { id: number; department_id: number | null } | undefined
      if (!src) throw ctx.fail(404, `待并入子项目 #${sourceProjectId} 不存在`)
      if (src.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, src.department_id)) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    if (Number.isInteger(sourceQuoteId) && sourceQuoteId > 0) {
      const q = ctx.db
        .prepare(`SELECT id, created_by FROM quotes WHERE id = ?`)
        .get(sourceQuoteId) as { id: number; created_by: string } | undefined
      if (!q) throw ctx.fail(404, `待并入报价记录 #${sourceQuoteId} 不存在`)
      if (Number(user.is_admin) !== 1 && !hasFeature(user, 'can_view_all_quotes') && q.created_by !== user.username) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    try {
      const result = mergeSubprojectIntoParent(
        ctx.db,
        user,
        {
          parentProjectId: parentId,
          sourceProjectId: Number.isInteger(sourceProjectId) && sourceProjectId > 0 ? sourceProjectId : null,
          sourceQuoteId: Number.isInteger(sourceQuoteId) && sourceQuoteId > 0 ? sourceQuoteId : null,
          partyName: String(body.partyName ?? body.party_name ?? '').trim() || undefined,
          specialty: String(body.specialty ?? '').trim() || undefined,
          note: String(body.note ?? '').trim() || undefined,
        },
        ctx.nowMs(),
      )
      const tree = getProjectTree(ctx.db, user, { projectId: parentId })
      ctx.ok({ result, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '合并子项目失败'))
    }
  })

  // 1g) 将待归属合同 / 分包合同 / 发票关联到主项目
  router.add('POST', '/api/projects/:id/link-record', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireActiveReader(ctx)
    if (
      Number(user.is_admin) !== 1 &&
      (!hasFeature(user, 'can_view_finance') || !hasFeature(user, 'can_edit_ledger'))
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (proj.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, proj.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const linked = linkFinanceRecordToProject(
        ctx.db,
        user,
        {
          recordType: String(body.recordType ?? body.record_type ?? '').trim() as 'contract' | 'subcontract' | 'invoice',
          recordId: Number(body.recordId ?? body.record_id ?? 0),
          projectId,
          side: String(body.side ?? '').trim() || undefined,
          subcontractId:
            body.subcontractId !== undefined || body.subcontract_id !== undefined
              ? Number(body.subcontractId ?? body.subcontract_id) || null
              : null,
          aliasName: String(body.aliasName ?? body.alias_name ?? '').trim() || undefined,
        },
        ctx.nowMs(),
      )
      const tree = getProjectTree(ctx.db, user, { projectId })
      ctx.ok({ linked, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '关联单据失败'))
    }
  })

  // 1h) 软归档隐藏噪声项目（可逆，绝不物理删除）
  router.add('POST', '/api/projects/:id/archive', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id, project_name, status FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null; project_name: string; status: string } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireActiveReader(ctx)
    if (Number(user.is_admin) !== 1) {
      if (proj.department_id && Number.isInteger(proj.department_id) && proj.department_id > 0) {
        if (!canAccessDepartment(ctx.db, user, proj.department_id) || !canWriteDepartment(ctx.db, user, proj.department_id)) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
      } else if (!hasFeature(user, 'can_edit_ledger')) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    const body = (await ctx.readJson()) ?? {}
    const reason = String(body.reason ?? '').trim()
    const res = archiveProjectTrack(ctx.db, user, projectId, reason, ctx.nowMs())
    if (!res) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    ctx.ok(res)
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
