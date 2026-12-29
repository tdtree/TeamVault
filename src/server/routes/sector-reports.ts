// L2/L3 驱动的分部门/分板块报表中心 + 保证金收退 + 项目持续跟进/变更路由
import { hasFeature, isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import {
  createDeposit,
  deleteDeposit,
  listDeposits,
  markDepositReturned,
  updateDeposit,
} from '../../ledger/deposits.js'
import {
  createProjectChange,
  deleteProjectChange,
  deleteProjectTrack,
  getProjectTrackDetail,
  listProjectChanges,
  listProjectTracksEnriched,
  updateProjectChange,
  updateProjectTrack,
  upsertProjectTrack,
} from '../../ledger/project-tracks.js'
import { getReportsVersionStamp, getSectorReportsHub, syncReportsFromMountedKb } from '../../ledger/sector-reports.js'
import { maybeRefreshAiLedgerWorkbooks } from '../../ledger/ai-ledger-export.js'
import type { ApiContext, AppContext, Router } from '../http.js'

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

function queryOptionalId(ctx: ApiContext, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const raw = (ctx.query.get(k) ?? '').trim()
    if (raw && /^\d+$/.test(raw)) {
      const n = Number(raw)
      if (Number.isSafeInteger(n) && n > 0) return n
    }
  }
  return undefined
}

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

function requireProjectWriter(ctx: ApiContext, deptId?: number | null): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  if (Number(user.is_admin) === 1) return user
  if (deptId && Number.isInteger(deptId) && deptId > 0) {
    if (!canWriteDepartment(ctx.db, user, deptId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    return user
  }
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireActiveReader(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

export function registerSectorReportsRoutes(router: Router, _appCtx: AppContext): void {
  // ==================== 报表中心聚合 & L2/L3 知识库同步 ====================

  router.add('GET', '/api/reports/version', async (ctx) => {
    requireActiveReader(ctx)
    ctx.ok(getReportsVersionStamp(ctx.db))
  })

  router.add('GET', '/api/reports/hub', async (ctx) => {
    const user = requireActiveReader(ctx)
    const deptId = queryOptionalId(ctx, 'deptId', 'dept_id', 'departmentId')
    if (deptId && !canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const hub = getSectorReportsHub(ctx.db, user, {
      deptId,
      search: ctx.query.get('search') ?? undefined,
    })
    ctx.ok(hub)
  })

  router.add('POST', '/api/reports/sync-kb', async (ctx) => {
    const user = requireActiveReader(ctx)
    const body = await ctx.readJson()
    const deptIdRaw = Number(body?.departmentId ?? body?.department_id ?? body?.deptId ?? 0)
    const departmentId = Number.isInteger(deptIdRaw) && deptIdRaw > 0 ? deptIdRaw : undefined
    if (departmentId && !canAccessDepartment(ctx.db, user, departmentId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const useLlm = Boolean(body?.useLlm ?? body?.use_llm)
    try {
      const result = await syncReportsFromMountedKb(ctx.db, user, {
        departmentId,
        useLlm,
        llm: ctx.llm,
        secretKey: ctx.secretKey,
        fetchImpl: ctx.fetchImpl,
        dataDir: ctx.dataDir,
      })
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '知识库同步报表失败'))
    }
  })

  // ==================== 保证金收退台账 ====================

  router.add('GET', '/api/deposits', async (ctx) => {
    requireFinance(ctx)
    ctx.ok(
      listDeposits(ctx.db, {
        search: ctx.query.get('search') ?? undefined,
        status: ctx.query.get('status') ?? undefined,
        onlyUnreturned: queryBool(ctx, 'onlyUnreturned') || queryBool(ctx, 'only_unreturned'),
        onlyOverdue: queryBool(ctx, 'onlyOverdue') || queryBool(ctx, 'only_overdue'),
        depositType: ctx.query.get('depositType') ?? ctx.query.get('deposit_type') ?? undefined,
        contractId: queryOptionalId(ctx, 'contractId', 'contract_id'),
        departmentId: queryOptionalId(ctx, 'departmentId', 'department_id', 'deptId'),
        limit: Number(ctx.query.get('limit') ?? '300') || 300,
      }),
    )
  })

  router.add('POST', '/api/deposits', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const body = await ctx.readJson()
    try {
      const row = createDeposit(ctx.db, body ?? {}, user.username, ctx.nowMs())
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增保证金失败'))
    }
  })

  router.add('PUT', '/api/deposits/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const updated = updateDeposit(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `保证金 #${id} 不存在`)
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新保证金失败'))
    }
  })

  router.add('POST', '/api/deposits/:id/return', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const updated = markDepositReturned(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `保证金 #${id} 不存在`)
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '登记退回失败'))
    }
  })

  router.add('DELETE', '/api/deposits/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    if (!deleteDeposit(ctx.db, id, user.username, ctx.nowMs())) {
      throw ctx.fail(404, `保证金 #${id} 不存在`)
    }
    maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
    ctx.ok({ deleted: true, id })
  })

  // ==================== 项目持续跟进 ====================

  router.add('GET', '/api/projects/tracks', async (ctx) => {
    const user = requireActiveReader(ctx)
    const deptId = queryOptionalId(ctx, 'deptId', 'dept_id', 'departmentId')
    if (deptId && !canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(
      listProjectTracksEnriched(ctx.db, user, {
        departmentId: deptId,
        search: ctx.query.get('search') ?? undefined,
        status: ctx.query.get('status') ?? undefined,
        stage: ctx.query.get('stage') ?? undefined,
        limit: Number(ctx.query.get('limit') ?? '200') || 200,
      }),
    )
  })

  // 静态子路径 /detail 优先于 /:id（Router staticScore 也会保证）
  router.add('GET', '/api/projects/tracks/detail', async (ctx) => {
    const user = requireActiveReader(ctx)
    const id = queryOptionalId(ctx, 'id', 'projectId', 'project_id')
    const projectName = (ctx.query.get('projectName') ?? ctx.query.get('project_name') ?? '').trim() || undefined
    if (!id && !projectName) throw ctx.fail(400, '请提供项目 id 或 projectName')
    const detail = getProjectTrackDetail(ctx.db, user, { id, projectName })
    if (!detail) throw ctx.fail(404, '未找到该项目或无权访问')
    ctx.ok(detail)
  })

  router.add('POST', '/api/projects/tracks', async (ctx) => {
    const body = await ctx.readJson()
    const deptIdRaw = Number(body?.department_id ?? body?.departmentId ?? 0)
    const deptId = Number.isInteger(deptIdRaw) && deptIdRaw > 0 ? deptIdRaw : null
    const user = requireProjectWriter(ctx, deptId)
    try {
      ctx.ok(upsertProjectTrack(ctx.db, body ?? {}, user.username, ctx.nowMs()))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '保存项目跟进失败'))
    }
  })

  router.add('PUT', '/api/projects/tracks/:id', async (ctx) => {
    const id = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(id) as
      | { department_id: number | null }
      | undefined
    if (!existing) throw ctx.fail(404, `项目跟进 #${id} 不存在`)
    const user = requireProjectWriter(ctx, existing.department_id)
    const body = await ctx.readJson()
    try {
      const updated = updateProjectTrack(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `项目跟进 #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新项目跟进失败'))
    }
  })

  router.add('DELETE', '/api/projects/tracks/:id', async (ctx) => {
    const id = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(id) as
      | { department_id: number | null }
      | undefined
    if (!existing) throw ctx.fail(404, `项目跟进 #${id} 不存在`)
    const user = requireProjectWriter(ctx, existing.department_id)
    deleteProjectTrack(ctx.db, id, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id })
  })

  // ==================== 项目多次变更 ====================

  router.add('GET', '/api/projects/changes', async (ctx) => {
    const user = requireActiveReader(ctx)
    const isAdmin = Number(user.is_admin) === 1
    const projectId = queryOptionalId(ctx, 'projectId', 'project_id')
    const projectName = (ctx.query.get('projectName') ?? ctx.query.get('project_name') ?? '').trim() || undefined
    if (projectId) {
      const proj = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(projectId) as
        | { department_id: number | null }
        | undefined
      if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
      if (!isAdmin && proj.department_id && !canAccessDepartment(ctx.db, user, proj.department_id)) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    const items = listProjectChanges(ctx.db, {
      projectId,
      projectName,
      search: ctx.query.get('search') ?? undefined,
      limit: Number(ctx.query.get('limit') ?? '200') || 200,
    })
    ctx.ok(
      isAdmin
        ? items
        : items.filter((r) => !r.department_id || canAccessDepartment(ctx.db, user, Number(r.department_id))),
    )
  })

  router.add('POST', '/api/projects/changes', async (ctx) => {
    const body = await ctx.readJson()
    const projIdRaw = Number(body?.project_id ?? body?.projectId ?? 0)
    let targetDeptId: number | null = null
    if (Number.isInteger(projIdRaw) && projIdRaw > 0) {
      const proj = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(projIdRaw) as
        | { department_id: number | null }
        | undefined
      if (!proj) throw ctx.fail(404, `项目 #${projIdRaw} 不存在`)
      targetDeptId = proj.department_id
    } else {
      const deptIdRaw = Number(body?.department_id ?? body?.departmentId ?? 0)
      if (Number.isInteger(deptIdRaw) && deptIdRaw > 0) targetDeptId = deptIdRaw
    }
    const user = requireProjectWriter(ctx, targetDeptId)
    try {
      ctx.ok(createProjectChange(ctx.db, body ?? {}, user.username, ctx.nowMs()))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增项目变更失败'))
    }
  })

  router.add('PUT', '/api/projects/changes/:id', async (ctx) => {
    const id = parseId(ctx)
    const existing = ctx.db
      .prepare(
        `SELECT p.department_id AS department_id
         FROM project_changes ch JOIN project_tracks p ON p.id = ch.project_id
         WHERE ch.id = ?`,
      )
      .get(id) as { department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `项目变更 #${id} 不存在`)
    const user = requireProjectWriter(ctx, existing.department_id)
    const body = await ctx.readJson()
    try {
      const updated = updateProjectChange(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `项目变更 #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新项目变更失败'))
    }
  })

  router.add('DELETE', '/api/projects/changes/:id', async (ctx) => {
    const id = parseId(ctx)
    const existing = ctx.db
      .prepare(
        `SELECT p.department_id AS department_id
         FROM project_changes ch JOIN project_tracks p ON p.id = ch.project_id
         WHERE ch.id = ?`,
      )
      .get(id) as { department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `项目变更 #${id} 不存在`)
    const user = requireProjectWriter(ctx, existing.department_id)
    deleteProjectChange(ctx.db, id, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id })
  })
}
