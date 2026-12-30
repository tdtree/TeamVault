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
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { packCertsZipToFile } from '../../ops/cert-packager.js'
import { createLlmClient, loadLlmConfig } from '../../ai/llm-client.js'
import {
  applyGuidanceAndReclassify,
  collectUncertainEntityCandidates,
  deleteEntityProfile,
  listEntityProfiles,
  parsePlainGuidance,
  reclassifyCompanyCerts,
  upsertEntityProfile,
  type ParsedGuidanceRule,
} from '../../ledger/entity-classifier.js'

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
      const needsRevRaw = ctx.query.get('needsReview') ?? ctx.query.get('needs_review') ?? ''
      const rows = listCompanyCerts(ctx.db, {
        status: ctx.query.get('status') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        entityRelation: ctx.query.get('entityRelation') ?? ctx.query.get('entity_relation') ?? undefined,
        needsReview: needsRevRaw === '1' || needsRevRaw === 'true',
        includeHistorical: ctx.query.get('includeHistorical') === '1',
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询企业证照失败'))
    }
  })

  // ==================== 单位关系档案与白话文引导分类 ====================

  router.add('GET', '/api/entity-profiles', async (ctx) => {
    ctx.requireUser()
    try {
      const rows = listEntityProfiles(ctx.db, {
        relation: ctx.query.get('relation') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询单位关系档案失败'))
    }
  })

  router.add('POST', '/api/entity-profiles', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson<any>()
    try {
      const profile = upsertEntityProfile(ctx.db, body ?? {}, user.username, ctx.nowMs())
      const reclass = body?.reclassify === false
        ? null
        : reclassifyCompanyCerts(ctx.db, {
            guidanceText: profile.guidance_text,
            matchedEntities: [profile.entity_name],
          })
      ctx.ok({ profile, reclassify: reclass })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '保存单位关系档案失败'))
    }
  })

  router.add('DELETE', '/api/entity-profiles/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const deleted = deleteEntityProfile(ctx.db, id, user.username, ctx.nowMs())
    if (!deleted) throw ctx.fail(404, `单位关系档案 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  router.add('POST', '/api/company-certs/auto-classify', async (ctx) => {
    requireEditor(ctx)
    const body = await ctx.readJson<any>()
    const stat = reclassifyCompanyCerts(ctx.db, {
      onlyNeedsReview: Boolean(body?.onlyNeedsReview),
    })
    ctx.ok(stat)
  })

  router.add('POST', '/api/company-certs/guide', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson<any>()
    const text = asText(body?.text)
    const apply = body?.apply !== false
    let rules: ParsedGuidanceRule[] = []
    let mode: 'llm' | 'offline' | 'confirmed' = 'offline'

    if (Array.isArray(body?.rules) && body.rules.length > 0) {
      rules = body.rules
        .map((r: any) => ({
          entity_name: asText(r?.entity_name ?? r?.entityName),
          relation: asText(r?.relation) as ParsedGuidanceRule['relation'],
          confidence: Number(r?.confidence ?? 1),
          reason: asText(r?.reason),
        }))
        .filter((r: ParsedGuidanceRule) => r.entity_name && r.relation)
      mode = 'confirmed'
    } else {
      if (!text) throw ctx.fail(400, '请输入一句白话说明，例如：正邦建业是我们总公司，中凡是合作单位')
      let llm = ctx.llm
      if (!llm) {
        try {
          const cfg = loadLlmConfig(ctx.db, ctx.secretKey ?? undefined)
          if (cfg?.apiKey) llm = createLlmClient(cfg, { fetchImpl: ctx.fetchImpl })
        } catch {
          llm = undefined
        }
      }
      const candidates = collectUncertainEntityCandidates(ctx.db)
      const parsed = await parsePlainGuidance(text, { llm, candidates })
      rules = parsed.rules
      mode = parsed.mode
    }

    if (rules.length === 0) {
      ctx.ok({
        mode,
        rules: [],
        previewOnly: !apply,
        savedProfiles: [],
        updatedCerts: 0,
        message: '未能从这段说明中识别出明确的单位与关系，请写成如「XX是本公司，YY是分包商，ZZ是合作单位」的形式。',
      })
      return
    }

    if (!apply) {
      ctx.ok({
        mode,
        rules,
        previewOnly: true,
        savedProfiles: [],
        updatedCerts: 0,
      })
      return
    }

    try {
      const committed = applyGuidanceAndReclassify(ctx.db, rules, text, user.username, ctx.nowMs())
      ctx.ok({
        mode,
        rules,
        previewOnly: false,
        savedProfiles: committed.savedProfiles,
        updatedCerts: committed.updatedCerts,
        remainingNeedsReview: committed.remainingNeedsReview,
      })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '应用引导规则失败'))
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
        includeHistorical: ctx.query.get('includeHistorical') === '1',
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
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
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
    let result: Awaited<ReturnType<typeof packCertsZipToFile>>
    try {
      result = await packCertsZipToFile(ctx.db, ctx.dataDir, user, {
        companyCertIds,
        registeredStaffIds,
        watermarkText: watermarkText || undefined,
      })
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 400
      throw ctx.fail(
        status === 403 ? 403 : status === 413 ? 413 : 400,
        String(err?.message ?? '证照打包失败'),
      )
    }

    try {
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
      res.setHeader('Content-Length', String(result.size))
      if (watermarkText) {
        res.setHeader('X-Watermark-Text', encodeURIComponent(watermarkText))
      }
      if (typeof res.write === 'function' && typeof res.on === 'function') {
        await pipeline(createReadStream(result.tmpPath), res)
      } else {
        res.end(await readFile(result.tmpPath))
      }
    } finally {
      await result.cleanup()
    }
  })
}
