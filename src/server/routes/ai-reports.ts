// AI 自适应规划报表、可挂载 Skills、人工纠偏闭环与模型调用观测路由
import {
  canAccessSpace,
  hasFeature,
  isDefaultMemberUser,
  PERMISSION_DENIED_ERROR,
} from '../../auth/permissions.js'
import { canAccessDepartment } from '../../departments/service.js'
import type { SessionUserRow } from '../../auth/session.js'
import { getAiCallTelemetry } from '../../ai/llm-json.js'
import { evolveSkillFromFeedback, runAiReportPipeline } from '../../ai/report-pipeline.js'
import {
  createReportSkill,
  getReportSkillById,
  listAuthorizedReportSkills,
  listReportFeedback,
  listReportSkillVersions,
  recordReportCorrection,
  rollbackReportSkill,
  updateReportSkill,
} from '../../ledger/ai-report-skills.js'
import {
  applyHumanRowCorrection,
  canAccessAiReportBoard,
  computeBoardAggregations,
  deleteAiReportBoard,
  filterAuthorizedRows,
  getAiReportBoardById,
  getAiReportsHub,
  listAiDocClassifications,
  listAiReportBoards,
  listRowsForBoard,
  updateAiReportBoardMeta,
} from '../../ledger/ai-reports.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的编号')
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) throw ctx.fail(400, '无效的编号')
  return n
}

function requireActiveUser(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireAdmin(ctx: ApiContext): SessionUserRow {
  const user = requireActiveUser(ctx)
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireRowEditor(ctx: ApiContext): SessionUserRow {
  const user = requireActiveUser(ctx)
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

export function registerAiReportsRoutes(router: Router, _appCtx: AppContext): void {
  // ==================== 报表总览与动态板块 ====================

  router.add('GET', '/api/ai-reports/hub', async (ctx) => {
    const user = requireActiveUser(ctx)
    const deptRaw = (ctx.query.get('deptId') ?? '').trim()
    const deptId = /^\d+$/.test(deptRaw) && Number(deptRaw) > 0 ? Number(deptRaw) : undefined
    if (deptId && !canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(getAiReportsHub(ctx.db, user, { search: ctx.query.get('search') ?? undefined, deptId }))
  })

  router.add('GET', '/api/ai-reports/boards/:id', async (ctx) => {
    const user = requireActiveUser(ctx)
    const isAdmin = Number(user.is_admin) === 1
    const id = parseId(ctx)
    const board = getAiReportBoardById(ctx.db, id)
    if (!board) throw ctx.fail(404, '报表板块不存在')
    if (!canAccessAiReportBoard(ctx.db, user, board)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const { rows, hiddenByRbac } = listRowsForBoard(ctx.db, user, id, { search: ctx.query.get('search') ?? undefined })
    const allowedSkills = isAdmin ? null : new Set(listAuthorizedReportSkills(ctx.db, user).map((s) => s.code))
    ctx.ok({
      board: {
        ...board,
        extract_prompt: isAdmin ? board.extract_prompt : '',
        mounted_skill_codes: allowedSkills
          ? board.mounted_skill_codes.filter((c) => allowedSkills.has(c))
          : board.mounted_skill_codes,
        created_by: isAdmin ? board.created_by : '',
        summary: hiddenByRbac === 0 ? board.summary : { headline: `基于您有权限的 ${rows.length} 条记录实时汇总`, based_on_count: rows.length },
      },
      stats: computeBoardAggregations(board, rows),
      rows,
    })
  })

  router.add('PUT', '/api/ai-reports/boards/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const rawPatch: Record<string, any> = { ...(body ?? {}) }
    if (body && ('require_finance' in body || 'requireFinance' in body)) {
      const rf = body.require_finance ?? body.requireFinance
      if (typeof rf !== 'boolean' && rf !== 0 && rf !== 1) {
        throw ctx.fail(400, 'require_finance 必须是布尔值')
      }
      rawPatch.require_finance = Boolean(rf)
    }
    try {
      const updated = updateAiReportBoardMeta(ctx.db, id, rawPatch, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, '报表板块不存在')
      if (String(body?.steering_note ?? '').trim()) {
        recordReportCorrection(ctx.db, {
          target_type: 'board',
          board_id: id,
          after: { steering_note: body.steering_note },
          note: String(body.steering_note).trim(),
          created_by: user.username,
        }, ctx.nowMs())
      }
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新报表板块失败'))
    }
  })

  router.add('DELETE', '/api/ai-reports/boards/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    if (!deleteAiReportBoard(ctx.db, id, user.username, ctx.nowMs())) throw ctx.fail(404, '报表板块不存在')
    ctx.ok({ deleted: true, id })
  })

  // ==================== 触发 4 阶段 AI 编排 & 定向建表 ====================

  router.add('POST', '/api/ai-reports/run', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    const allowedModes = new Set(['plan', 'classify', 'extract', 'summarize', 'full', 'ask_board'])
    const modeRaw = String(body?.mode ?? 'full').trim()
    const mode = (allowedModes.has(modeRaw) ? modeRaw : 'full') as any
    const boardIdRaw = Number(body?.boardId ?? body?.board_id ?? 0)
    const spaceIdRaw = Number(body?.spaceId ?? body?.space_id ?? 0)
    if (spaceIdRaw > 0 && !canAccessSpace(ctx.db, user, spaceIdRaw)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const maxDocsRaw = Number(body?.maxDocs ?? body?.max_docs ?? 80)
    const result = await runAiReportPipeline(ctx.db, user, {
      mode,
      instruction: body?.instruction ? String(body.instruction) : undefined,
      boardId: Number.isInteger(boardIdRaw) && boardIdRaw > 0 ? boardIdRaw : undefined,
      spaceId: Number.isInteger(spaceIdRaw) && spaceIdRaw > 0 ? spaceIdRaw : undefined,
      maxDocs: Number.isFinite(maxDocsRaw) && maxDocsRaw > 0 ? Math.min(200, Math.floor(maxDocsRaw)) : 80,
      forceReclassify: Boolean(body?.forceReclassify ?? body?.force_reclassify),
      forceExtract: Boolean(body?.forceExtract ?? body?.force_extract),
      allowFinancialDrafts: body?.allowFinancialDrafts !== false,
      llm: ctx.llm,
      secretKey: ctx.secretKey,
      fetchImpl: ctx.fetchImpl,
      dataDir: ctx.dataDir,
    })
    ctx.ok(result)
  })

  // ==================== 行级人工纠偏 & 锁定保护 ====================

  router.add('PUT', '/api/ai-reports/rows/:id', async (ctx) => {
    const user = requireRowEditor(ctx)
    const id = parseId(ctx)
    const rawRow = ctx.db.prepare(`SELECT * FROM ai_report_rows WHERE id = ?`).get(id) as any
    if (!rawRow) throw ctx.fail(404, '报表记录不存在')
    const rowBoard = getAiReportBoardById(ctx.db, Number(rawRow.board_id))
    if (!rowBoard) throw ctx.fail(404, '报表板块不存在')
    if (!canAccessAiReportBoard(ctx.db, user, rowBoard)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const spaceIds = (() => {
      try {
        return JSON.parse(rawRow.space_ids_json || '[]') as number[]
      } catch {
        return []
      }
    })()
    const authCheck = filterAuthorizedRows(ctx.db, user, [{
      id: Number(rawRow.id),
      board_id: Number(rawRow.board_id),
      entity_key: rawRow.entity_key,
      row_data: {},
      timeline: [],
      source_doc_id: rawRow.source_doc_id,
      source_doc_ids: [],
      source_refs: [],
      space_ids: spaceIds,
      department_id: rawRow.department_id,
      evidence: [],
      verification_status: rawRow.verification_status,
      unverified_fields: [],
      confidence: 1,
      source_hash: '',
      human_locked_fields: [],
      status: rawRow.status,
      created_at: 0,
      updated_at: 0,
    }])
    if (authCheck.rows.length === 0) throw ctx.fail(403, PERMISSION_DENIED_ERROR)

    const body = await ctx.readJson()
    const patchData = body?.data && typeof body.data === 'object' ? body.data : {}
    const status = ['active', 'needs_review', 'archived'].includes(String(body?.status)) ? body.status : undefined
    const res = applyHumanRowCorrection(ctx.db, id, patchData, status, ctx.nowMs())
    if (!res) throw ctx.fail(404, '报表记录不存在')

    const note = String(body?.correction_note ?? body?.note ?? '').trim()
    let feedback = null
    if (res.changedFields.length > 0 || note) {
      const board = getAiReportBoardById(ctx.db, res.after.board_id)
      const firstSkillCode = board?.mounted_skill_codes?.[0]
      const skillRow = firstSkillCode
        ? (ctx.db.prepare(`SELECT id FROM ai_report_skills WHERE code = ?`).get(firstSkillCode) as { id: number } | undefined)
        : undefined
      feedback = recordReportCorrection(ctx.db, {
        target_type: 'row',
        board_id: res.after.board_id,
        row_id: id,
        doc_id: res.after.source_doc_id,
        skill_id: skillRow?.id ?? null,
        before: Object.fromEntries(res.changedFields.map((k) => [k, res.before.row_data[k]])),
        after: Object.fromEntries(res.changedFields.map((k) => [k, res.after.row_data[k]])),
        note: note || `人工修正字段：${res.changedFields.join('、')}`,
        created_by: user.username,
      }, ctx.nowMs())
    }
    ctx.ok({ row: res.after, changedFields: res.changedFields, feedback })
  })

  // ==================== 文档分类纠偏 ====================

  router.add('GET', '/api/ai-reports/docs/classifications', async (ctx) => {
    const user = requireActiveUser(ctx)
    ctx.ok(listAiDocClassifications(ctx.db, user, Number(ctx.query.get('limit') ?? '120') || 120))
  })

  router.add('POST', '/api/ai-reports/docs/:docId/reclassify', async (ctx) => {
    const user = requireAdmin(ctx)
    const docId = parseId(ctx, 'docId')
    const doc = ctx.db.prepare(`SELECT id, space_id, department_id, title, content_hash FROM kb_documents WHERE id = ?`).get(docId) as any
    if (!doc) throw ctx.fail(404, '文档不存在')
    if (!canAccessSpace(ctx.db, user, Number(doc.space_id))) throw ctx.fail(403, PERMISSION_DENIED_ERROR)

    const body = await ctx.readJson()
    const validBoards = new Set(listAiReportBoards(ctx.db).map((b) => b.code))
    const nextBoards = (Array.isArray(body?.boards) ? body.boards : [])
      .map((x: unknown) => String(x ?? '').trim())
      .filter((c: string) => validBoards.has(c))
    const prev = ctx.db.prepare(`SELECT matched_board_codes_json, doc_type FROM ai_doc_classifications WHERE doc_id = ?`).get(docId) as any
    const prevBoards = (() => {
      try {
        return JSON.parse(prev?.matched_board_codes_json || '[]')
      } catch {
        return []
      }
    })()
    const docType = String(body?.doc_type ?? prev?.doc_type ?? '业务文档').trim()
    const needsDeep = nextBoards.length > 0 ? 1 : 0
    const now = ctx.nowMs()
    ctx.db.prepare(
      `INSERT INTO ai_doc_classifications (
         doc_id, content_hash, catalog_hash, space_id, department_id, matched_board_codes_json,
         matched_skill_codes_json, suggested_dept_name, doc_type, importance, needs_deep_extract,
         digest_md, reason, source, classified_at
       ) VALUES (?, ?, 'manual', ?, ?, ?, '[]', '', ?, 'normal', ?, '', '人工改判分类', 'manual', ?)
       ON CONFLICT(doc_id) DO UPDATE SET
         matched_board_codes_json = excluded.matched_board_codes_json,
         doc_type = excluded.doc_type,
         needs_deep_extract = excluded.needs_deep_extract,
         reason = '人工改判分类',
         source = 'manual',
         classified_at = excluded.classified_at`,
    ).run(docId, doc.content_hash, doc.space_id, doc.department_id ?? null, JSON.stringify(nextBoards), docType, needsDeep, now)

    const fb = recordReportCorrection(ctx.db, {
      target_type: 'doc_class',
      doc_id: docId,
      before: { title: doc.title, boards: prevBoards, doc_type: prev?.doc_type ?? '' },
      after: { title: doc.title, boards: nextBoards, doc_type: docType },
      note: String(body?.note ?? '').trim() || `将「${doc.title}」重新归类至：${nextBoards.join('、') || '暂不纳入报表'}`,
      created_by: user.username,
    }, now)
    ctx.ok({ doc_id: docId, boards: nextBoards, doc_type: docType, feedback: fb })
  })

  // ==================== 可挂载 Skills CRUD / 版本回滚 / 纠偏迭代 ====================

  router.add('GET', '/api/ai-reports/skills', async (ctx) => {
    const user = requireActiveUser(ctx)
    ctx.ok(listAuthorizedReportSkills(ctx.db, user))
  })

  router.add('POST', '/api/ai-reports/skills', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      ctx.ok(createReportSkill(ctx.db, {
        code: body?.code ? String(body.code) : undefined,
        name: String(body?.name ?? ''),
        scope: body?.scope ? String(body.scope) : undefined,
        description: body?.description ? String(body.description) : undefined,
        trigger_hints: body?.trigger_hints ? String(body.trigger_hints) : undefined,
        skill_md: String(body?.skill_md ?? ''),
        target_schema: Array.isArray(body?.target_schema) ? body.target_schema : undefined,
        enabled: body?.enabled !== false,
      }, user.username, { dataDir: ctx.dataDir, now: ctx.nowMs() }))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '创建技能失败'))
    }
  })

  router.add('PUT', '/api/ai-reports/skills/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const updated = updateReportSkill(ctx.db, id, body ?? {}, user.username, { dataDir: ctx.dataDir, now: ctx.nowMs() })
    if (!updated) throw ctx.fail(404, '分析技能不存在')
    ctx.ok(updated)
  })

  router.add('GET', '/api/ai-reports/skills/:id/versions', async (ctx) => {
    requireAdmin(ctx)
    const id = parseId(ctx)
    if (!getReportSkillById(ctx.db, id)) throw ctx.fail(404, '分析技能不存在')
    ctx.ok(listReportSkillVersions(ctx.db, id))
  })

  router.add('POST', '/api/ai-reports/skills/:id/rollback', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const body = await ctx.readJson()
    const version = Number(body?.version ?? 0)
    if (!Number.isInteger(version) || version <= 0) throw ctx.fail(400, '无效的目标版本号')
    const rolled = rollbackReportSkill(ctx.db, id, version, user.username, { dataDir: ctx.dataDir, now: ctx.nowMs() })
    if (!rolled) throw ctx.fail(404, '目标版本不存在')
    ctx.ok(rolled)
  })

  router.add('POST', '/api/ai-reports/skills/evolve', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const result = await evolveSkillFromFeedback(ctx.db, user, {
        skillId: Number(body?.skillId ?? body?.skill_id ?? 0) || undefined,
        boardId: Number(body?.boardId ?? body?.board_id ?? 0) || undefined,
        instruction: body?.instruction ? String(body.instruction) : undefined,
        feedbackIds: Array.isArray(body?.feedbackIds) ? body.feedbackIds.map(Number).filter((n: number) => n > 0) : undefined,
        autoApply: body?.autoApply !== false,
        llm: ctx.llm,
        secretKey: ctx.secretKey,
        fetchImpl: ctx.fetchImpl,
        dataDir: ctx.dataDir,
      })
      ctx.ok(result)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '技能迭代失败'))
    }
  })

  // ==================== 人工纠偏队列 & 模型调用观测 ====================

  router.add('GET', '/api/ai-reports/feedback', async (ctx) => {
    requireAdmin(ctx)
    const st = (ctx.query.get('status') ?? '').trim()
    ctx.ok(
      listReportFeedback(ctx.db, {
        status: ['open', 'distilled', 'dismissed'].includes(st) ? (st as any) : undefined,
        limit: Number(ctx.query.get('limit') ?? '80') || 80,
      }),
    )
  })

  router.add('POST', '/api/ai-reports/feedback/:id/dismiss', async (ctx) => {
    requireAdmin(ctx)
    const id = parseId(ctx)
    ctx.db.prepare(`UPDATE ai_report_feedback SET status = 'dismissed', resolved_at = ? WHERE id = ?`).run(ctx.nowMs(), id)
    ctx.ok({ dismissed: true, id })
  })

  router.add('GET', '/api/ai-reports/telemetry', async (ctx) => {
    requireAdmin(ctx)
    ctx.ok(getAiCallTelemetry(ctx.db, Number(ctx.query.get('limit') ?? '40') || 40))
  })
}
