import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import type { ApiContext, AppContext, Router } from '../http.js'
import {
  createCompanyCert,
  createEmployee,
  createRegisteredStaff,
  deleteCompanyCert,
  deleteEmployee,
  deleteRegisteredStaff,
  getCompanyCert,
  getEmployee,
  getRegisteredStaff,
  listCompanyCerts,
  listEmployees,
  listRegisteredStaff,
  updateCompanyCert,
  updateEmployee,
  updateRegisteredStaff,
} from '../../ledger/certs-staff.js'
import { packCertsZip } from '../../ops/cert-packager.js'

function requireEditor(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireOps(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_view_finance') && !hasFeature(user, 'can_edit_ledger')) {
    throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  }
  return user
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function parseQueryInt(ctx: ApiContext, key: string): number | undefined {
  const raw = ctx.query.get(key)
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

function normalizeIdArray(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined
  const rawList = Array.isArray(value) ? value : [value]
  const out: number[] = []
  for (const item of rawList) {
    const n = Number(item)
    if (!Number.isInteger(n) || n <= 0) throw new Error('记录编号必须为正整数')
    if (!out.includes(n)) out.push(n)
  }
  return out
}

export function registerCertsRoutes(router: Router, _ctx: AppContext): void {
  // ==================== 企业证照 ====================

  router.add('GET', '/api/company-certs', async (ctx) => {
    ctx.requireUser()
    try {
      const rows = listCompanyCerts(ctx.db, {
        status: ctx.query.get('status') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询企业证照失败'))
    }
  })

  router.add('POST', '/api/company-certs', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = createCompanyCert(ctx.db, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建企业证照失败'))
    }
  })

  router.add('PUT', '/api/company-certs/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    if (!getCompanyCert(ctx.db, id)) throw ctx.fail(404, `企业证照 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    try {
      const row = updateCompanyCert(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新企业证照失败'))
    }
  })

  router.add('DELETE', '/api/company-certs/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const deleted = deleteCompanyCert(ctx.db, id, user.username, ctx.nowMs())
    if (!deleted) throw ctx.fail(404, `企业证照 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  // ==================== 注册人员 ====================

  router.add('GET', '/api/registered-staff', async (ctx) => {
    ctx.requireUser()
    try {
      const rows = listRegisteredStaff(ctx.db, {
        status: ctx.query.get('status') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询注册人员失败'))
    }
  })

  router.add('POST', '/api/registered-staff', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = createRegisteredStaff(ctx.db, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建注册人员失败'))
    }
  })

  router.add('PUT', '/api/registered-staff/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    if (!getRegisteredStaff(ctx.db, id)) throw ctx.fail(404, `注册人员 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    try {
      const row = updateRegisteredStaff(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新注册人员失败'))
    }
  })

  router.add('DELETE', '/api/registered-staff/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const deleted = deleteRegisteredStaff(ctx.db, id, user.username, ctx.nowMs())
    if (!deleted) throw ctx.fail(404, `注册人员 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  // ==================== 员工档案 ====================

  router.add('GET', '/api/employees', async (ctx) => {
    requireOps(ctx)
    try {
      const rows = listEmployees(ctx.db, {
        status: ctx.query.get('status') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        departmentCode: ctx.query.get('departmentCode') ?? ctx.query.get('department_code') ?? undefined,
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询员工档案失败'))
    }
  })

  router.add('POST', '/api/employees', async (ctx) => {
    const user = requireOps(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = createEmployee(ctx.db, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建员工档案失败'))
    }
  })

  router.add('PUT', '/api/employees/:id', async (ctx) => {
    const user = requireOps(ctx)
    const id = parseId(ctx)
    if (!getEmployee(ctx.db, id)) throw ctx.fail(404, `员工档案 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    try {
      const row = updateEmployee(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新员工档案失败'))
    }
  })

  router.add('DELETE', '/api/employees/:id', async (ctx) => {
    const user = requireOps(ctx)
    const id = parseId(ctx)
    const deleted = deleteEmployee(ctx.db, id, user.username, ctx.nowMs())
    if (!deleted) throw ctx.fail(404, `员工档案 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  // ==================== 投标证照打包 ZIP ====================

  router.add('POST', '/api/certs/pack-zip', async (ctx) => {
    const user = ctx.requireUser()
    const body = await ctx.readJson<any>()
    let companyCertIds: number[] | undefined
    let registeredStaffIds: number[] | undefined
    try {
      companyCertIds = normalizeIdArray(
        body?.companyCertIds ?? body?.company_cert_ids ?? body?.companyCertId,
      )
      registeredStaffIds = normalizeIdArray(
        body?.registeredStaffIds ?? body?.registered_staff_ids ?? body?.registeredStaffId,
      )
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '证照编号无效'))
    }
    const watermarkText = asText(body?.watermarkText ?? body?.watermark_text ?? body?.watermark)
    let result: Awaited<ReturnType<typeof packCertsZip>>
    try {
      result = await packCertsZip(ctx.db, ctx.dataDir, user, {
        companyCertIds,
        registeredStaffIds,
        watermarkText: watermarkText || undefined,
      })
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 400
      throw ctx.fail(status === 403 ? 403 : 400, String(err?.message ?? '证照打包失败'))
    }

    const res = ctx.res
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/zip')
    const asciiName = result.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_') || 'certs-pack.zip'
    const encoded = encodeURIComponent(result.filename).replace(/['()*]/g, (c) =>
      `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`,
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(result.buffer.length))
    if (watermarkText) {
      res.setHeader('X-Watermark-Text', encodeURIComponent(watermarkText))
    }
    res.end(result.buffer)
  })
}
