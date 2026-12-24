import { PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import {
  canAccessDepartment,
  canEditDepartmentMemory,
  createDepartment,
  deleteDepartment,
  ensureDefaultDepartmentMemories,
  getDepartmentRoleMatrix,
  listDepartmentMemoryHistory,
  listDepartmentUsers,
  listDepartments,
  listDepartmentsForUser,
  PLUGIN_CATALOG,
  readDepartmentMemory,
  rollbackDepartmentMemory,
  saveDepartmentMemory,
  setDepartmentRoleMatrix,
  setDepartmentUsers,
  updateDepartment,
  type DepartmentRole,
  type DepartmentUserGrant,
} from '../../departments/service.js'
import { writeAuditLog } from '../../ledger/db.js'
import type { DepartmentMemorySource } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function asFlag(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return undefined
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的部门编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的部门编号')
  return id
}

function requireAdmin(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function errText(err: any, fallback: string): string {
  return String(err?.message ?? fallback)
}

function parseRole(raw: unknown): DepartmentRole | undefined {
  const text = asText(raw)
  if (!text) return undefined
  if (text === 'read' || text === 'write' || text === 'lead') return text
  throw new Error(`无效的部门角色：${text}`)
}

function parseGrantList(body: any): DepartmentUserGrant[] {
  const rawList = Array.isArray(body) ? body : body?.users ?? body?.grants
  if (!Array.isArray(rawList)) throw new Error('请求体必须包含 users 授权数组')
  return rawList.map((item: any) => ({
    userId: Number(item?.userId ?? item?.user_id),
    role: parseRole(item?.role),
    canEditMemory: Boolean(asFlag(item?.canEditMemory ?? item?.can_edit_memory) ?? false),
  }))
}

export function registerDepartmentsRoutes(router: Router, _ctx: AppContext): void {
  // ==================== 插件目录 ====================

  router.add('GET', '/api/departments/plugins', async (ctx) => {
    ctx.requireUser()
    ctx.ok(PLUGIN_CATALOG)
  })

  // ==================== 用户 × 部门角色矩阵（管理员） ====================

  router.add('GET', '/api/departments/matrix', async (ctx) => {
    requireAdmin(ctx)
    ctx.ok(getDepartmentRoleMatrix(ctx.db))
  })

  router.add('PUT', '/api/departments/matrix', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const now = ctx.nowMs()
      const roles = body?.roles ?? body
      const matrix = setDepartmentRoleMatrix(ctx.db, roles)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_matrix_set',
          target_type: 'department',
          target_id: 'matrix',
          summary: '更新用户 × 部门角色矩阵',
          snapshot: matrix.roles,
        },
        now,
      )
      ctx.ok(matrix)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '更新部门角色矩阵失败'))
    }
  })

  // ==================== 部门板块 CRUD ====================

  router.add('GET', '/api/departments', async (ctx) => {
    const user = ctx.requireUser()
    const wantAll = ctx.query.get('all') === '1' || ctx.query.get('all') === 'true'
    if (wantAll && Number(user.is_admin) === 1) {
      ctx.ok(listDepartments(ctx.db, { includeDisabled: true }).map((d) => ({ ...d, canEditMemory: true })))
      return
    }
    ctx.ok(listDepartmentsForUser(ctx.db, user))
  })

  router.add('POST', '/api/departments', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const now = ctx.nowMs()
      const created = createDepartment(
        ctx.db,
        {
          code: asText(body?.code),
          name: asText(body?.name),
          icon: asText(body?.icon) || undefined,
          description: typeof body?.description === 'string' ? body.description : undefined,
          enabledPlugins: body?.enabledPlugins ?? body?.enabled_plugins,
          nasSpaceIds: body?.nasSpaceIds ?? body?.nas_space_ids,
          sortOrder: body?.sortOrder ?? body?.sort_order,
          enabled: asFlag(body?.enabled),
        },
        now,
      )
      ensureDefaultDepartmentMemories(ctx.db, ctx.dataDir)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_create',
          target_type: 'department',
          target_id: created.id,
          summary: `新建部门板块 #${created.id}（${created.code} / ${created.name}）`,
          snapshot: created,
        },
        now,
      )
      ctx.ok(created)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '新建部门板块失败'))
    }
  })

  router.add('PUT', '/api/departments/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const now = ctx.nowMs()
      const updated = updateDepartment(
        ctx.db,
        id,
        {
          name: body?.name !== undefined ? asText(body.name) : undefined,
          icon: body?.icon !== undefined ? asText(body.icon) : undefined,
          description:
            body?.description !== undefined && typeof body.description === 'string'
              ? body.description
              : body?.description !== undefined
                ? asText(body.description)
                : undefined,
          enabledPlugins:
            body?.enabledPlugins !== undefined || body?.enabled_plugins !== undefined
              ? body?.enabledPlugins ?? body?.enabled_plugins
              : undefined,
          nasSpaceIds:
            body?.nasSpaceIds !== undefined || body?.nas_space_ids !== undefined
              ? body?.nasSpaceIds ?? body?.nas_space_ids
              : undefined,
          sortOrder:
            body?.sortOrder !== undefined || body?.sort_order !== undefined
              ? body?.sortOrder ?? body?.sort_order
              : undefined,
          enabled: asFlag(body?.enabled),
        },
        now,
      )
      ensureDefaultDepartmentMemories(ctx.db, ctx.dataDir)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_update',
          target_type: 'department',
          target_id: id,
          summary: `更新部门板块 #${id}（${updated.code} / ${updated.name}）`,
          snapshot: updated,
        },
        now,
      )
      ctx.ok(updated)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '更新部门板块失败'))
    }
  })

  router.add('DELETE', '/api/departments/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    try {
      const now = ctx.nowMs()
      const result = deleteDepartment(ctx.db, id, now)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_delete',
          target_type: 'department',
          target_id: id,
          summary: result.deleted ? `删除部门板块 #${id}` : `停用部门板块 #${id}（仍被模板引用）`,
          snapshot: result,
        },
        now,
      )
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '删除部门板块失败'))
    }
  })

  // ==================== 部门成员授权 ====================

  router.add('GET', '/api/departments/:id/users', async (ctx) => {
    requireAdmin(ctx)
    const id = parseId(ctx)
    try {
      ctx.ok(listDepartmentUsers(ctx.db, id))
    } catch (err: any) {
      throw ctx.fail(404, errText(err, '部门板块不存在'))
    }
  })

  router.add('PUT', '/api/departments/:id/users', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const now = ctx.nowMs()
      const grants = parseGrantList(body)
      const users = setDepartmentUsers(ctx.db, id, grants)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_users_set',
          target_type: 'department',
          target_id: id,
          summary: `更新部门板块 #${id} 成员授权（${users.length} 人）`,
          snapshot: { users },
        },
        now,
      )
      ctx.ok(users)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '更新部门成员失败'))
    }
  })

  // ==================== 部门记忆 MEMORY.md ====================

  router.add('GET', '/api/departments/:id/memory', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    if (!canAccessDepartment(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    try {
      const memory = readDepartmentMemory(ctx.db, ctx.dataDir, id)
      ctx.ok({ ...memory, canEditMemory: canEditDepartmentMemory(ctx.db, user, id) })
    } catch (err: any) {
      throw ctx.fail(404, errText(err, '读取部门记忆失败'))
    }
  })

  router.add('PUT', '/api/departments/:id/memory', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    if (!canEditDepartmentMemory(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson()
    const contentMd = body?.contentMd ?? body?.content_md
    if (typeof contentMd !== 'string') throw ctx.fail(400, '部门记忆内容 contentMd 必须是字符串')
    const sourceRaw = asText(body?.source)
    const source: DepartmentMemorySource | undefined =
      sourceRaw === 'manual' || sourceRaw === 'chat_iteration' || sourceRaw === 'rollback'
        ? sourceRaw
        : undefined
    try {
      const now = ctx.nowMs()
      const saved = saveDepartmentMemory(
        ctx.db,
        ctx.dataDir,
        id,
        {
          contentMd,
          changeSummary: asText(body?.changeSummary ?? body?.change_summary),
          source,
          editedBy: user.username,
        },
        now,
      )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_memory_save',
          target_type: 'department',
          target_id: id,
          summary: `更新部门板块 #${id} 部门记忆（历史版本 #${saved.historyId}）`,
          snapshot: { historyId: saved.historyId, diff: saved.diff },
        },
        now,
      )
      ctx.ok(saved)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '保存部门记忆失败'))
    }
  })

  router.add('GET', '/api/departments/:id/memory/history', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    if (!canAccessDepartment(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const limitRaw = Number(ctx.query.get('limit') ?? 20)
    try {
      ctx.ok(listDepartmentMemoryHistory(ctx.db, id, Number.isFinite(limitRaw) ? limitRaw : 20))
    } catch (err: any) {
      throw ctx.fail(404, errText(err, '读取部门记忆历史失败'))
    }
  })

  router.add('POST', '/api/departments/:id/memory/rollback', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    if (!canEditDepartmentMemory(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson()
    const historyId = Number(body?.historyId ?? body?.history_id)
    if (!Number.isInteger(historyId) || historyId <= 0) throw ctx.fail(400, '无效的历史版本编号')
    try {
      const now = ctx.nowMs()
      const restored = rollbackDepartmentMemory(ctx.db, ctx.dataDir, id, historyId, user.username, now)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'department_memory_rollback',
          target_type: 'department',
          target_id: id,
          summary: `回滚部门板块 #${id} 部门记忆到历史版本 #${historyId}`,
          snapshot: { historyId, newHistoryId: restored.historyId },
        },
        now,
      )
      ctx.ok(restored)
    } catch (err: any) {
      throw ctx.fail(400, errText(err, '回滚部门记忆失败'))
    }
  })
}
