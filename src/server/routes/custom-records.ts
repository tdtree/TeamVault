import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import {
  createCustomRecord,
  deleteCustomRecord,
  ensureCustomCategory,
  listCustomCategories,
  listCustomRecords,
  updateCustomRecord,
} from '../../ledger/custom-records.js'
import { normalizeAmountValue } from '../../ai/draft-validator.js'
import { maybeRefreshAiLedgerWorkbooks } from '../../ledger/ai-ledger-export.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function requireEditor(ctx: ApiContext) {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parseId(ctx: ApiContext): number {
  const raw = ctx.params.id ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

export function registerCustomRecordsRoutes(router: Router, _appCtx: AppContext): void {
  router.add('GET', '/api/custom-categories', async (ctx) => {
    ctx.requireUser()
    ctx.ok(listCustomCategories(ctx.db))
  })

  router.add('POST', '/api/custom-categories', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const cat = ensureCustomCategory(
        ctx.db,
        {
          code: body?.code ? String(body.code).trim() : undefined,
          name: String(body?.name ?? '').trim(),
          description: String(body?.description ?? '').trim(),
          icon: String(body?.icon ?? 'tag').trim(),
          schema: Array.isArray(body?.schema) ? body.schema : [],
          auto_created: false,
          created_by: user.username,
        },
        ctx.nowMs(),
      )
      ctx.ok(cat)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '创建分类失败'))
    }
  })

  router.add('GET', '/api/custom-records', async (ctx) => {
    ctx.requireUser()
    const limitRaw = Number(ctx.query.get('limit') ?? '')
    const rows = listCustomRecords(ctx.db, {
      category_code: (ctx.query.get('category_code') ?? ctx.query.get('category') ?? '').trim() || undefined,
      search: (ctx.query.get('search') ?? '').trim() || undefined,
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
    })
    ctx.ok(rows)
  })

  router.add('POST', '/api/custom-records', async (ctx) => {
    const user = requireEditor(ctx)
    const body = await ctx.readJson()
    try {
      const rawAmt = body?.amount
      const amount =
        rawAmt === undefined || rawAmt === null || String(rawAmt).trim() === ''
          ? null
          : normalizeAmountValue(rawAmt)
      const row = createCustomRecord(
        ctx.db,
        {
          category_code: body?.category_code ? String(body.category_code).trim() : undefined,
          category_name: body?.category_name ? String(body.category_name).trim() : undefined,
          title: String(body?.title ?? '').trim(),
          summary: body?.summary ? String(body.summary).trim() : undefined,
          amount,
          record_date: String(body?.record_date ?? '').trim(),
          counterparty: String(body?.counterparty ?? '').trim(),
          fields: body?.fields && typeof body.fields === 'object' ? body.fields : {},
          line_items: Array.isArray(body?.line_items) ? body.line_items : [],
          note: String(body?.note ?? '').trim(),
          source_ref: String(body?.source_ref ?? '').trim(),
          status: String(body?.status ?? 'active').trim(),
          created_by: user.username,
          auto_create_category: true,
        },
        ctx.nowMs(),
      )
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '保存记录失败'))
    }
  })

  router.add('PUT', '/api/custom-records/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    try {
      const patch: Record<string, any> = {}
      if (body?.title !== undefined) patch.title = String(body.title).trim()
      if (body?.summary !== undefined) patch.summary = String(body.summary).trim()
      if (body?.amount !== undefined) {
        patch.amount =
          body.amount === null || String(body.amount).trim() === ''
            ? null
            : normalizeAmountValue(body.amount)
      }
      if (body?.record_date !== undefined) patch.record_date = String(body.record_date).trim()
      if (body?.counterparty !== undefined) patch.counterparty = String(body.counterparty).trim()
      if (body?.fields !== undefined && typeof body.fields === 'object') patch.fields = body.fields
      if (Array.isArray(body?.line_items)) patch.line_items = body.line_items
      if (body?.note !== undefined) patch.note = String(body.note).trim()
      if (body?.status !== undefined) patch.status = String(body.status).trim()
      const updated = updateCustomRecord(ctx.db, id, patch, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `记录 #${id} 不存在`)
      maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
      ctx.ok(updated)
    } catch (err: any) {
      if (typeof err?.status === 'number') throw err
      throw ctx.fail(400, String(err?.message ?? '更新记录失败'))
    }
  })

  router.add('DELETE', '/api/custom-records/:id', async (ctx) => {
    const user = requireEditor(ctx)
    const id = parseId(ctx)
    const ok = deleteCustomRecord(ctx.db, id, user.username, ctx.nowMs())
    if (!ok) throw ctx.fail(404, `记录 #${id} 不存在`)
    maybeRefreshAiLedgerWorkbooks(ctx.db, ctx.dataDir, user.username)
    ctx.ok({ deleted: true, id })
  })
}
