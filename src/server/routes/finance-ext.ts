import { readFile, stat } from 'node:fs/promises'
import { hasDepartmentPlugin, hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { parseMultipartToFiles } from '../multipart.js'
import type { ApiContext, AppContext, Router } from '../http.js'
import {
  findReconcileCandidates,
  ignoreBankFlow,
  importBankFlows,
  listBankFlows,
  parseBankFlowFile,
  reconcileBankFlow,
} from '../../ledger/bank-flows.js'
import {
  createBranchFee,
  deleteBranchFee,
  getBranchFee,
  listBranchFees,
  summarizeBranchFees,
  updateBranchFee,
} from '../../ledger/branch-fees.js'
import { listAllExpirations } from '../../ledger/certs-staff.js'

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

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function parseQueryInt(ctx: ApiContext, key: string): number | undefined {
  const raw = ctx.query.get(key)
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

export function registerFinanceExtRoutes(router: Router, _ctx: AppContext): void {
  // ==================== 银行流水 ====================

  router.add('GET', '/api/bank-flows', async (ctx) => {
    requireFinance(ctx)
    try {
      const rows = listBankFlows(ctx.db, {
        status: ctx.query.get('status') ?? undefined,
        direction: ctx.query.get('direction') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询银行流水失败'))
    }
  })

  router.add('POST', '/api/bank-flows/import', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const contentType = String(ctx.req.headers['content-type'] ?? '')
    try {
      if (/multipart\/form-data/i.test(contentType)) {
        const MAX_BANK_FILE_BYTES = 20 * 1024 * 1024
        const parsed = await parseMultipartToFiles(ctx.req, {
          maxFileBytes: MAX_BANK_FILE_BYTES,
          maxTotalBytes: 24 * 1024 * 1024,
        })
        try {
          const file = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0]
          if (!file) throw new Error('缺少上传的银行流水文件')
          const filename = file.filename || 'upload.csv'
          const st = await stat(file.tmpPath)
          if (st.size > MAX_BANK_FILE_BYTES) {
            throw ctx.fail(413, `单个文件超过大小上限（${MAX_BANK_FILE_BYTES} 字节）`)
          }
          let fileBuf: Buffer | null = await readFile(file.tmpPath)
          await parsed.cleanup()
          let rows: Awaited<ReturnType<typeof parseBankFlowFile>>
          try {
            rows = await parseBankFlowFile(fileBuf, filename)
          } finally {
            fileBuf = null
          }
          const accountName = asText(
            parsed.fields.account_name ?? parsed.fields.accountName ?? ctx.query.get('account_name') ?? '',
          )
          const result = importBankFlows(
            ctx.db,
            rows,
            { createdBy: user.username, accountName: accountName || undefined },
            ctx.nowMs(),
          )
          ctx.ok(result)
          return
        } finally {
          await parsed.cleanup()
        }
      }
      const body = await ctx.readJson<any>()
      let rawRows: unknown[] | null = null
      if (Array.isArray(body)) rawRows = body
      else if (body && typeof body === 'object') {
        if (Array.isArray(body.rows)) rawRows = body.rows
        else if (Array.isArray(body.transactions)) rawRows = body.transactions
        else if (Array.isArray(body.data)) rawRows = body.data
      }
      if (!rawRows) throw new Error('请求体需包含 rows 数组，或使用 multipart 上传 CSV/XLSX 文件')
      const accountName = asText(
        body && typeof body === 'object' ? body.accountName ?? body.account_name ?? '' : '',
      )
      const result = importBankFlows(
        ctx.db,
        rawRows as any[],
        { createdBy: user.username, accountName: accountName || undefined },
        ctx.nowMs(),
      )
      ctx.ok(result)
    } catch (err: any) {
      if (err && typeof err.status === 'number') throw err
      throw ctx.fail(400, String(err?.message ?? '导入银行流水失败'))
    }
  })

  router.add('GET', '/api/bank-flows/:id/candidates', async (ctx) => {
    requireFinance(ctx)
    const id = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT id FROM bank_transactions WHERE id = ?`).get(id)
    if (!existing) throw ctx.fail(404, `银行流水 #${id} 不存在`)
    try {
      ctx.ok(findReconcileCandidates(ctx.db, id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询核销候选失败'))
    }
  })

  router.add('POST', '/api/bank-flows/:id/reconcile', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT id FROM bank_transactions WHERE id = ?`).get(id)
    if (!existing) throw ctx.fail(404, `银行流水 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    const type = asText(body?.type ?? body?.reconcile_type ?? body?.reconcileType)
    let recordId: number | null = null
    const rawRecordId =
      body?.recordId ?? body?.record_id ?? body?.linked_record_id ?? body?.linkedRecordId
    if (rawRecordId !== undefined && rawRecordId !== null && rawRecordId !== '') {
      const n = Number(rawRecordId)
      if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的关联记录编号')
      recordId = n
    }
    const note = hasOwn(body, 'note') ? asText(body.note) : undefined
    try {
      const row = reconcileBankFlow(
        ctx.db,
        id,
        {
          type: type as 'contract_payment' | 'branch_fee' | 'other_expense',
          recordId,
          note,
          username: user.username,
        },
        ctx.nowMs(),
      )
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '核销银行流水失败'))
    }
  })

  router.add('POST', '/api/bank-flows/:id/ignore', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT id FROM bank_transactions WHERE id = ?`).get(id)
    if (!existing) throw ctx.fail(404, `银行流水 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    const note = hasOwn(body, 'note') ? asText(body.note) : undefined
    try {
      const row = ignoreBankFlow(
        ctx.db,
        id,
        { note, username: user.username },
        ctx.nowMs(),
      )
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '忽略银行流水失败'))
    }
  })

  // ==================== 分公司管理费 ====================

  router.add('GET', '/api/branch-fees', async (ctx) => {
    requireFinance(ctx)
    try {
      const rows = listBranchFees(ctx.db, {
        branchName: ctx.query.get('branchName') ?? ctx.query.get('branch_name') ?? undefined,
        status: ctx.query.get('status') ?? undefined,
        search: ctx.query.get('search') ?? undefined,
        limit: parseQueryInt(ctx, 'limit'),
      })
      ctx.ok(rows)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '查询分公司管理费失败'))
    }
  })

  router.add('GET', '/api/branch-fees/summary', async (ctx) => {
    requireFinance(ctx)
    ctx.ok(summarizeBranchFees(ctx.db))
  })

  router.add('POST', '/api/branch-fees', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = createBranchFee(ctx.db, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建分公司管理费失败'))
    }
  })

  router.add('PUT', '/api/branch-fees/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    if (!getBranchFee(ctx.db, id)) throw ctx.fail(404, `分公司管理费 #${id} 不存在`)
    const body = await ctx.readJson<any>()
    try {
      const row = updateBranchFee(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新分公司管理费失败'))
    }
  })

  router.add('DELETE', '/api/branch-fees/:id', async (ctx) => {
    const user = requireFinanceWriter(ctx)
    const id = parseId(ctx)
    const deleted = deleteBranchFee(ctx.db, id, user.username, ctx.nowMs())
    if (!deleted) throw ctx.fail(404, `分公司管理费 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  // ==================== 统一 5 类预警汇总 ====================

  router.add('GET', '/api/alerts/summary', async (ctx) => {
    const user = ctx.requireUser()
    const today = (ctx.query.get('today') ?? '').trim() || undefined
    const data = listAllExpirations(ctx.db, today)
    const cats = data.categories
    if (!hasDepartmentPlugin(ctx.db, user, 'registered_staff')) cats.registeredStaff = []
    if (!hasDepartmentPlugin(ctx.db, user, 'company_certs')) cats.companyCerts = []
    if (!hasDepartmentPlugin(ctx.db, user, 'employees')) cats.employees = []
    if (!hasFeature(user, 'can_view_finance')) {
      cats.overdueMilestones = []
      cats.overdueInvoices = []
      cats.overdueDeposits = []
    }
    data.totalAlerts =
      cats.registeredStaff.length +
      cats.companyCerts.length +
      cats.employees.length +
      cats.overdueMilestones.length +
      cats.overdueInvoices.length +
      (cats.overdueDeposits ?? []).length
    ctx.ok(data)
  })
}
