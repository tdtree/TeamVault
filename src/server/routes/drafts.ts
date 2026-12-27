import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import {
  confirmDraft,
  discardDraft,
  getDraft,
  listDrafts,
  undoConfirm,
} from '../../ledger/drafts.js'
import type { DraftRecordType, DraftStatus } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function requireLedgerEditor(ctx: ApiContext) {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parseId(ctx: ApiContext): number {
  const raw = ctx.params.id ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的草稿编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的草稿编号')
  return id
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

export function registerDraftsRoutes(router: Router, _appCtx: AppContext): void {
  router.add('GET', '/api/drafts', async (ctx) => {
    ctx.requireUser()
    const statusParam = (ctx.query.get('status') ?? '').trim()
    const status = (statusParam || 'pending') as DraftStatus
    if (!['pending', 'confirmed', 'discarded'].includes(status)) throw ctx.fail(400, '无效的草稿状态')
    const recordTypeParam = (ctx.query.get('record_type') ?? ctx.query.get('recordType') ?? '').trim()
    const recordType = recordTypeParam ? (recordTypeParam as DraftRecordType) : undefined
    const limitRaw = Number(ctx.query.get('limit') ?? '')
    const offsetRaw = Number(ctx.query.get('offset') ?? '')
    const withMeta = ctx.query.get('withMeta') === '1'
    try {
      const rows = listDrafts(ctx.db, {
        status,
        record_type: recordType,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        offset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : undefined,
      })
      if (!withMeta) {
        ctx.ok(rows)
        return
      }
      const conds: string[] = ['status = ?']
      const params: unknown[] = [status]
      if (recordType) {
        conds.push('record_type = ?')
        params.push(recordType)
      }
      const where = `WHERE ${conds.join(' AND ')}`
      const totalRow = ctx.db
        .prepare(`SELECT COUNT(*) AS cnt FROM pending_drafts ${where}`)
        .get(...params) as { cnt?: number } | undefined
      const nasRow = ctx.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM pending_drafts WHERE status = ? AND source_origin = 'nas_auto'`,
        )
        .get(status) as { cnt?: number } | undefined
      const typeRows = ctx.db
        .prepare(
          `SELECT record_type, COUNT(*) AS cnt FROM pending_drafts WHERE status = ? GROUP BY record_type`,
        )
        .all(status) as Array<{ record_type: string; cnt: number }>
      const byType: Record<string, number> = {}
      let allTotal = 0
      for (const r of typeRows) {
        const c = Number(r.cnt ?? 0)
        byType[String(r.record_type)] = c
        allTotal += c
      }
      ctx.ok({
        items: rows,
        total: Number(totalRow?.cnt ?? rows.length),
        allTotal,
        nasCount: Number(nasRow?.cnt ?? 0),
        byType,
      })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
  })

  router.add('POST', '/api/drafts/batch-confirm', async (ctx) => {
    const user = requireLedgerEditor(ctx)
    const body = await ctx.readJson<{ draftIds?: unknown; ids?: unknown }>().catch(
      () => ({} as { draftIds?: unknown; ids?: unknown }),
    )
    const rawIds = Array.isArray(body?.draftIds)
      ? body.draftIds
      : Array.isArray(body?.ids)
        ? body.ids
        : []
    const ids = Array.from(
      new Set(
        rawIds
          .map((x) => Number(x))
          .filter((n) => Number.isSafeInteger(n) && n > 0),
      ),
    ).slice(0, 200)
    if (ids.length === 0) throw ctx.fail(400, '请至少选择 1 条待确认草稿')

    const confirmedIds: number[] = []
    const failed: Array<{ id: number; reason: string }> = []
    for (const id of ids) {
      try {
        confirmDraft(ctx.db, id, { username: user.username })
        try {
          ctx.db.prepare(`DELETE FROM chat_pending_drafts WHERE db_draft_id = ?`).run(id)
        } catch {
          /* 旧库缺表忽略 */
        }
        confirmedIds.push(id)
      } catch (err: any) {
        failed.push({ id, reason: String(err?.message ?? '确认失败') })
      }
    }
    ctx.ok({
      confirmed: confirmedIds.length,
      confirmedIds,
      failed,
    })
  })

  router.add('POST', '/api/drafts/batch-discard', async (ctx) => {
    const user = requireLedgerEditor(ctx)
    const body = await ctx.readJson<{ draftIds?: unknown; ids?: unknown }>().catch(
      () => ({} as { draftIds?: unknown; ids?: unknown }),
    )
    const rawIds = Array.isArray(body?.draftIds)
      ? body.draftIds
      : Array.isArray(body?.ids)
        ? body.ids
        : []
    const ids = Array.from(
      new Set(
        rawIds
          .map((x) => Number(x))
          .filter((n) => Number.isSafeInteger(n) && n > 0),
      ),
    ).slice(0, 200)
    if (ids.length === 0) throw ctx.fail(400, '请至少选择 1 条草稿')

    let discarded = 0
    const failed: Array<{ id: number; reason: string }> = []
    for (const id of ids) {
      try {
        discardDraft(ctx.db, id, user.username)
        try {
          ctx.db.prepare(`DELETE FROM chat_pending_drafts WHERE db_draft_id = ?`).run(id)
        } catch {
          /* 旧库缺表忽略 */
        }
        discarded++
      } catch (err: any) {
        failed.push({ id, reason: String(err?.message ?? '丢弃失败') })
      }
    }
    ctx.ok({ discarded, failed })
  })

  router.add('POST', '/api/drafts/:id/confirm', async (ctx) => {
    const user = requireLedgerEditor(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const fields =
      body && typeof body.fields === 'object' && body.fields && !Array.isArray(body.fields)
        ? (body.fields as Record<string, any>)
        : undefined

    const draft = getDraft(ctx.db, id)
    if (!draft) throw ctx.fail(404, `草稿 #${id} 不存在`)

    let overrideContractId: number | null | undefined = undefined
    if (hasOwn(body, 'overrideContractId') || hasOwn(body, 'override_contract_id')) {
      const raw = hasOwn(body, 'overrideContractId') ? body.overrideContractId : body.override_contract_id
      if (raw === null || raw === '' || raw === undefined) overrideContractId = null
      else {
        const n = Number(raw)
        if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '关联合同编号无效')
        overrideContractId = n
      }
    }

    let rememberAlias: { canonical_name: string; alias_name: string } | null = null
    const rawRemember = body?.rememberAlias ?? body?.remember_alias
    if (rawRemember && typeof rawRemember === 'object' && !Array.isArray(rawRemember)) {
      const canonical = String(rawRemember.canonical_name ?? rawRemember.canonicalName ?? '').trim()
      const alias = String(rawRemember.alias_name ?? rawRemember.aliasName ?? '').trim()
      if (canonical && alias) rememberAlias = { canonical_name: canonical, alias_name: alias }
    } else if (rawRemember === true) {
      const aliasName = String(
        body?.alias_name ?? body?.aliasName ?? fields?.alias_name ?? fields?.aliasName ?? '',
      ).trim()
      if (aliasName) {
        const mergedFields = { ...(draft.fields as Record<string, any>), ...(fields ?? {}) }
        const canonical =
          String(
            body?.canonical_name ??
              body?.canonicalName ??
              mergedFields.customer_name ??
              mergedFields.buyer_name ??
              mergedFields.canonical_name ??
              '',
          ).trim()
        if (canonical) rememberAlias = { canonical_name: canonical, alias_name: aliasName }
      }
    }

    try {
      const result = confirmDraft(ctx.db, id, {
        username: user.username,
        fields,
        overrideContractId,
        rememberAlias,
      })
      try {
        ctx.db.prepare(`DELETE FROM chat_pending_drafts WHERE db_draft_id = ?`).run(id)
      } catch {
        /* 旧库缺表忽略 */
      }
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '确认草稿失败'))
    }
  })

  router.add('POST', '/api/drafts/:id/discard', async (ctx) => {
    const user = requireLedgerEditor(ctx)
    const id = parseId(ctx)
    try {
      const draft = discardDraft(ctx.db, id, user.username)
      try {
        ctx.db.prepare(`DELETE FROM chat_pending_drafts WHERE db_draft_id = ?`).run(id)
      } catch {
        /* 旧库缺表忽略 */
      }
      ctx.ok(draft)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '丢弃草稿失败'))
    }
  })

  router.add('POST', '/api/drafts/:id/undo', async (ctx) => {
    const user = requireLedgerEditor(ctx)
    const id = parseId(ctx)
    try {
      const draft = undoConfirm(ctx.db, id, user.username, { nowMs: ctx.nowMs() })
      ctx.ok(draft)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '撤销确认失败'))
    }
  })
}
