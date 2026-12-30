import { readFile, stat } from 'node:fs/promises'
import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import {
  createDocTemplate,
  deleteDocTemplate,
  draftContractFromPrompt,
  getDocTemplate,
  listDocTemplates,
  lintContractValues,
  renderContractDocx,
  syncContractToDraft,
} from '../../ledger/contract-drafter.js'
import { parseMultipartToFiles } from '../multipart.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024

function parseTemplateId(ctx: ApiContext): number {
  const raw = ctx.params.id ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的模板编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的模板编号')
  return id
}

function requireTemplateManager(ctx: ApiContext) {
  const user = ctx.requireUser()
  const allowed =
    hasFeature(user, 'is_admin') || hasFeature(user, 'can_manage_kb') || hasFeature(user, 'can_edit_ledger')
  if (!allowed) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireAdminOrKbManager(ctx: ApiContext) {
  const user = ctx.requireUser()
  if (!(hasFeature(user, 'is_admin') || hasFeature(user, 'can_manage_kb'))) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function asValues(input: unknown): Record<string, string | number> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (typeof value === 'number' || typeof value === 'string') out[key] = value
    else if (typeof value === 'boolean') out[key] = String(value)
  }
  return out
}

function parseMilestones(input: unknown): number[] | undefined {
  if (!Array.isArray(input)) return undefined
  const nums = input.map((v) => Number(v)).filter((v) => Number.isFinite(v))
  return nums.length > 0 ? nums : undefined
}

function parseDepartmentId(input: unknown): number | undefined {
  if (input === undefined || input === null || input === '') return undefined
  const n = Number(input)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function registerTemplatesRoutes(router: Router, _ctx: AppContext): void {
  router.add('GET', '/api/templates', async (ctx) => {
    ctx.requireUser()
    const departmentId = parseDepartmentId(ctx.query.get('departmentId'))
    ctx.ok(listDocTemplates(ctx.db, { departmentId }))
  })

  router.add('GET', '/api/templates/:id', async (ctx) => {
    ctx.requireUser()
    const id = parseTemplateId(ctx)
    const template = getDocTemplate(ctx.db, id)
    if (!template) throw ctx.fail(404, `模板 #${id} 不存在`)
    ctx.ok(template)
  })

  router.add('POST', '/api/templates', async (ctx) => {
    const user = requireTemplateManager(ctx)
    try {
      const parsed = await parseMultipartToFiles(ctx.req, {
        maxFileBytes: MAX_TEMPLATE_BYTES,
        maxTotalBytes: MAX_TEMPLATE_BYTES + 2 * 1024 * 1024,
      })
      try {
        const { fields, files } = parsed
        const file = files.find((f) => f.field === 'file') ?? files[0]
        if (!file) throw ctx.fail(400, '缺少模板文件')
        if (file.filename && !/\.docx$/i.test(file.filename)) throw ctx.fail(400, '仅支持上传 .docx 模板文件')
        const st = await stat(file.tmpPath)
        if (st.size > MAX_TEMPLATE_BYTES) {
          throw ctx.fail(413, `单个文件超过大小上限（${MAX_TEMPLATE_BYTES} 字节）`)
        }
        const name = (fields.name ?? '').trim() || file.filename.replace(/\.docx$/i, '') || '未命名模板'
        let sampleValues: Record<string, string | number> = {}
        if (fields.sampleValues) {
          try {
            const parsedSample = JSON.parse(fields.sampleValues)
            sampleValues = asValues(parsedSample)
          } catch {
            throw ctx.fail(400, '模板示例值不是合法 JSON')
          }
        }
        let buffer: Buffer | null = await readFile(file.tmpPath)
        await parsed.cleanup()
        let template
        try {
          template = await createDocTemplate(ctx.db, ctx.dataDir, {
            name,
            buffer,
            category: fields.category,
            departmentId: parseDepartmentId(fields.departmentId) ?? null,
            sampleValues,
            createdBy: user.username,
          })
        } finally {
          buffer = null
        }
        ctx.ok(template, 201)
      } finally {
        await parsed.cleanup()
      }
    } catch (err: any) {
      if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 600) {
        throw ctx.fail(err.status, String(err.message ?? '上传失败'))
      }
      throw ctx.fail(400, String(err?.message ?? err))
    }
  })

  router.add('DELETE', '/api/templates/:id', async (ctx) => {
    requireAdminOrKbManager(ctx)
    const id = parseTemplateId(ctx)
    const deleted = deleteDocTemplate(ctx.db, ctx.dataDir, id)
    if (!deleted) throw ctx.fail(404, `模板 #${id} 不存在`)
    ctx.ok({ deleted: true, id })
  })

  router.add('POST', '/api/templates/:id/draft', async (ctx) => {
    ctx.requireUser()
    const id = parseTemplateId(ctx)
    if (!getDocTemplate(ctx.db, id)) throw ctx.fail(404, `模板 #${id} 不存在`)
    const body = await ctx.readJson<Record<string, any>>()
    const prompt = String(body.prompt ?? '').trim()
    if (!prompt) throw ctx.fail(400, '请输入合同要点描述')
    try {
      const result = await draftContractFromPrompt(ctx.db, ctx.dataDir, id, {
        prompt,
        values: asValues(body.values),
        departmentId: parseDepartmentId(body.departmentId),
      })
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
  })

  router.add('POST', '/api/templates/:id/render', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseTemplateId(ctx)
    if (!getDocTemplate(ctx.db, id)) throw ctx.fail(404, `模板 #${id} 不存在`)
    const body = await ctx.readJson<Record<string, any>>()
    let result: Awaited<ReturnType<typeof renderContractDocx>>
    try {
      result = await renderContractDocx(ctx.db, ctx.dataDir, id, asValues(body.values), {
        strict: body.strict !== false,
        milestones: parseMilestones(body.milestones),
      })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
    const asciiName = result.filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '') || 'contract.docx'
    ctx.res.statusCode = 200
    ctx.res.setHeader('Content-Type', DOCX_MIME)
    ctx.res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
    )
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
    ctx.res.setHeader('Cache-Control', 'no-store')
    ctx.res.setHeader('Content-Length', String(result.buffer.length))
    ctx.res.end(result.buffer)
  })

  router.add('POST', '/api/templates/:id/sync-draft', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseTemplateId(ctx)
    const template = getDocTemplate(ctx.db, id)
    if (!template) throw ctx.fail(404, `模板 #${id} 不存在`)
    const body = await ctx.readJson<Record<string, any>>()
    const values = asValues(body.values)
    const lint = lintContractValues(template.variables, values)
    // 唯一性/必填项检查交由草稿箱与合规提示返回，草稿仅入 pending_drafts 等待财务确认
    try {
      const result = syncContractToDraft(ctx.db, {
        templateName: template.name,
        templateId: template.id,
        values,
        username: user.username,
      })
      ctx.ok({ ...result, lint })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? err))
    }
  })
}
