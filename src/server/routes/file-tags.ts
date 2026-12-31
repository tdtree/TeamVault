import { canAccessSpace, hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canAccessDepartment } from '../../departments/service.js'
import { LEDGER_WHITELIST_TAGS, loadLedgerExtraTags } from '../../ingest-fs/index-policy.js'
import { enqueueIngestJob } from '../../ingest-fs/job-queue.js'
import { writeAuditLog } from '../../ledger/db.js'
import {
  createCustomTag,
  findFileRelations,
  listAllTags,
  PENDING_TAG_CODE,
  setFileTags,
} from '../../ledger/file-tagger.js'
import type { AppContext, Router } from '../http.js'

function asText(v: unknown): string {
  return String(v ?? '').trim()
}

function requireAdmin(ctx: { requireUser: () => any; fail: (status: number, msg: string) => Error }) {
  const user = ctx.requireUser()
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

export function registerFileTagsRoutes(router: Router, _appCtx: AppContext): void {
  // 所有可用标签（20 个业务标签 + 其他杂类 + 自定义标签）及用户可见范围内的计数
  router.add('GET', '/api/tags', async (ctx) => {
    const user = ctx.requireUser()
    const isAdmin = Number(user.is_admin) === 1
    const tags = listAllTags(ctx.db)
    const rows = ctx.db
      .prepare(`SELECT tag_code, space_id, department_id, needs_review FROM file_tags`)
      .all() as Array<{ tag_code: string; space_id: number | null; department_id: number | null; needs_review: number }>

    const counts = new Map<string, number>()
    let pendingCount = 0
    for (const r of rows) {
      if (!isAdmin) {
        if (r.department_id && !canAccessDepartment(ctx.db, user, Number(r.department_id))) continue
        if (r.space_id && !canAccessSpace(ctx.db, user, Number(r.space_id))) continue
      }
      if (r.tag_code === PENDING_TAG_CODE || Number(r.needs_review) === 1) {
        pendingCount++
      } else {
        counts.set(r.tag_code, (counts.get(r.tag_code) ?? 0) + 1)
      }
    }
    ctx.ok({
      tags: tags.map((t) => ({ ...t, count: counts.get(t.code) ?? 0 })),
      pendingCount,
    })
  })

  router.add('POST', '/api/tags', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_manage_kb') && !hasFeature(user, 'can_edit_ledger')) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson<any>()
    try {
      const tag = createCustomTag(
        ctx.db,
        { name: asText(body?.name), description: asText(body?.description), code: asText(body?.code) },
        user.username,
        ctx.nowMs(),
      )
      ctx.ok(tag)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建标签失败'))
    }
  })

  router.add('PUT', '/api/files/tags', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_manage_kb') && !hasFeature(user, 'can_edit_ledger')) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson<any>()
    const sourceRef = asText(body?.sourceRef ?? body?.source_ref)
    if (!sourceRef) throw ctx.fail(400, '缺少 sourceRef')
    const rawTags = Array.isArray(body?.tagCodes ?? body?.tags) ? (body.tagCodes ?? body.tags) : []
    let deptId = Number(body?.departmentId ?? body?.department_id) || null
    let spaceId = Number(body?.spaceId ?? body?.space_id) || null
    const nasMatch = /^nas:(\d+):(.+)$/.exec(sourceRef)
    const refSpaceId = nasMatch ? Number(nasMatch[1]) : null
    const relPath = nasMatch ? String(nasMatch[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '') : ''
    let spaceRow: { id: number; department_id: number | null; auto_promote_by_tag?: number; enabled?: number; host_mount_path?: string; ingest_mode?: string } | undefined
    if (refSpaceId !== null) {
      if (!canAccessSpace(ctx.db, user, refSpaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      if (spaceId !== null && spaceId !== refSpaceId) throw ctx.fail(400, 'sourceRef 与 spaceId 不一致')
      spaceId = refSpaceId
      spaceRow = ctx.db
        .prepare(
          `SELECT id, department_id, auto_promote_by_tag, enabled, host_mount_path, ingest_mode
           FROM mount_spaces WHERE id = ?`,
        )
        .get(refSpaceId) as typeof spaceRow
      if (!deptId && spaceRow?.department_id && Number(spaceRow.department_id) > 0) {
        deptId = Number(spaceRow.department_id)
      }
    }
    if (deptId && !canAccessDepartment(ctx.db, user, deptId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    if (spaceId && !canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    try {
      const now = ctx.nowMs()
      const saved = setFileTags(ctx.db, {
        sourceRef,
        title: asText(body?.title),
        spaceId,
        departmentId: deptId,
        tagCodes: rawTags.map(String),
        username: user.username,
        now,
      })
      let reindexQueued = false
      const extraTags = new Set(loadLedgerExtraTags(ctx.db))
      const hasLedgerTag = rawTags.some((c: unknown) => {
        const s = asText(c)
        return LEDGER_WHITELIST_TAGS.has(s) || extraTags.has(s)
      })
      if (spaceRow && relPath && hasLedgerTag) {
        const idxFile = ctx.db
          .prepare(
            `SELECT id, index_level_override FROM indexed_files WHERE space_id = ? AND rel_path = ?`,
          )
          .get(Number(spaceRow.id), relPath) as
          | { id: number; index_level_override?: string | null }
          | undefined
        if (idxFile && (idxFile.index_level_override === null || idxFile.index_level_override === undefined || idxFile.index_level_override === '')) {
          ctx.db
            .prepare(`UPDATE indexed_files SET parse_status = 'pending', updated_at = ? WHERE id = ?`)
            .run(now, Number(idxFile.id))
          if (Number(spaceRow.enabled) === 1 && String(spaceRow.host_mount_path ?? '').trim()) {
            const existsJob = ctx.db
              .prepare(
                `SELECT id FROM ingest_jobs
                 WHERE space_id = ? AND rel_path = ? AND job_type = 'file_reindex'
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
              )
              .get(Number(spaceRow.id), relPath)
            if (!existsJob) {
              enqueueIngestJob(ctx.db, {
                job_type: 'file_reindex',
                space_id: Number(spaceRow.id),
                department_id: deptId,
                rel_path: relPath,
                ingest_mode: String(spaceRow.ingest_mode ?? 'kb_only'),
                created_by: user.username,
                priority: 15,
                nowMs: now,
              })
              reindexQueued = true
            }
          }
        }
      }
      ctx.ok({ ...saved, spaceId, departmentId: deptId, reindexQueued })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '保存文件标签失败'))
    }
  })

  router.add('GET', '/api/files/relations', async (ctx) => {
    const user = ctx.requireUser()
    const sourceRef = asText(ctx.query.get('source_ref') ?? ctx.query.get('ref'))
    if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
    // 校验 NAS / 空间访问边界，防越权探测他人关联
    const nasMatch = /^nas:(\d+):/.exec(sourceRef)
    if (nasMatch && !canAccessSpace(ctx.db, user, Number(nasMatch[1]))) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(findFileRelations(ctx.db, user, sourceRef))
  })

  // 管理员动态配置：允许 AI 自动提取的业务标签白名单 + 待确认/拿不准的文件清单
  router.add('GET', '/api/ledger-tags/policy', async (ctx) => {
    requireAdmin(ctx)
    const extraTagCodes = loadLedgerExtraTags(ctx.db)
    const extraSet = new Set(extraTagCodes)
    const tags = listAllTags(ctx.db)
      .filter((t) => t.code !== PENDING_TAG_CODE)
      .map((t) => {
        const builtinWhitelist = LEDGER_WHITELIST_TAGS.has(t.code)
        return {
          code: t.code,
          name: t.name,
          kind: t.kind,
          builtinWhitelist,
          enabled: builtinWhitelist || extraSet.has(t.code),
        }
      })
    const pendingRows = ctx.db
      .prepare(
        `SELECT ft.source_ref, ft.title, ft.space_id, ms.name AS space_name, ft.reason, ft.updated_at
         FROM file_tags ft
         LEFT JOIN mount_spaces ms ON ms.id = ft.space_id
         WHERE ft.tag_code = ? OR ft.needs_review = 1
         GROUP BY ft.source_ref
         ORDER BY ft.updated_at DESC
         LIMIT 30`,
      )
      .all(PENDING_TAG_CODE) as Array<{
      source_ref: string
      title: string
      space_id: number | null
      space_name: string | null
      reason: string | null
      updated_at: number
    }>
    const pendingCount = Number(
      (
        ctx.db
          .prepare(
            `SELECT COUNT(DISTINCT source_ref) AS c FROM file_tags WHERE tag_code = ? OR needs_review = 1`,
          )
          .get(PENDING_TAG_CODE) as { c: number }
      )?.c ?? 0,
    )
    ctx.ok({
      tags,
      extraTagCodes,
      pendingCount,
      pendingFiles: pendingRows.map((r) => ({
        sourceRef: r.source_ref,
        title: r.title || r.source_ref,
        spaceId: r.space_id,
        spaceName: r.space_name || '',
        reason: r.reason || '系统置信度不足，待管理员确认',
        updatedAt: r.updated_at,
      })),
    })
  })

  router.add('PUT', '/api/ledger-tags/policy', async (ctx) => {
    const admin = requireAdmin(ctx)
    const body = await ctx.readJson<any>()
    const rawList = Array.isArray(body?.extraTagCodes) ? body.extraTagCodes : []
    const known = new Set(listAllTags(ctx.db).map((t) => t.code))
    const cleaned: string[] = []
    for (const v of rawList) {
      const code = asText(v)
      if (!code || code === PENDING_TAG_CODE || LEDGER_WHITELIST_TAGS.has(code)) continue
      if (!known.has(code)) throw ctx.fail(400, `未知标签编码：${code}`)
      if (!cleaned.includes(code)) cleaned.push(code)
    }
    const now = ctx.nowMs()
    ctx.db
      .prepare(`UPDATE app_settings SET ledger_extra_tags_json = ?, updated_at = ? WHERE id = 1`)
      .run(JSON.stringify(cleaned), now)
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'ledger_whitelist_updated',
        target_type: 'app_settings',
        target_id: 1,
        snapshot: { extraTagCodes: cleaned },
      },
      now,
    )
    ctx.ok({ ok: true, extraTagCodes: cleaned })
  })

  // 管理员对拿不准的文件一键授权「放心交由 AI 提取」（升为 L3 并重排提取，结果仍按开关入待确认台账）
  router.add('POST', '/api/files/confirm-ai-extract', async (ctx) => {
    const admin = requireAdmin(ctx)
    const body = await ctx.readJson<any>()
    const sourceRef = asText(body?.sourceRef ?? body?.source_ref)
    const nasMatch = /^nas:(\d+):(.+)$/.exec(sourceRef)
    if (!nasMatch) throw ctx.fail(400, '仅支持对 NAS 挂载文件发起 AI 提取')
    const spaceId = Number(nasMatch[1])
    const relPath = String(nasMatch[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    const space = ctx.db
      .prepare(`SELECT id, department_id, enabled, host_mount_path, ingest_mode FROM mount_spaces WHERE id = ?`)
      .get(spaceId) as
      | { id: number; department_id: number | null; enabled: number; host_mount_path: string; ingest_mode: string }
      | undefined
    if (!space) throw ctx.fail(404, '挂载空间不存在')
    const idxFile = ctx.db
      .prepare(`SELECT id FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
      .get(spaceId, relPath) as { id: number } | undefined
    if (!idxFile) throw ctx.fail(404, '未在索引中找到该文件')
    const now = ctx.nowMs()
    ctx.db
      .prepare(`UPDATE indexed_files SET index_level_override = 'full_rag', parse_status = 'pending', updated_at = ? WHERE id = ?`)
      .run(now, Number(idxFile.id))
    let queued = false
    if (Number(space.enabled) === 1 && String(space.host_mount_path ?? '').trim()) {
      const existsJob = ctx.db
        .prepare(
          `SELECT id FROM ingest_jobs
           WHERE space_id = ? AND rel_path = ? AND job_type = 'file_reindex' AND status IN ('queued', 'running')
           LIMIT 1`,
        )
        .get(spaceId, relPath)
      if (!existsJob) {
        enqueueIngestJob(ctx.db, {
          job_type: 'file_reindex',
          space_id: spaceId,
          department_id: space.department_id ? Number(space.department_id) : null,
          rel_path: relPath,
          ingest_mode: String(space.ingest_mode ?? 'both'),
          created_by: admin.username,
          priority: 10,
          nowMs: now,
        })
        queued = true
      }
    }
    writeAuditLog(
      ctx.db,
      {
        username: admin.username,
        action: 'admin_approve_ai_extract',
        target_type: 'indexed_file',
        target_id: Number(idxFile.id),
        snapshot: { sourceRef, spaceId, relPath, queued },
      },
      now,
    )
    ctx.ok({
      ok: true,
      sourceRef,
      queued,
      message: queued ? '已交由系统 AI 排队识别（结果将进入待确认台账）' : '已标记为 L3，下次扫描时交由 AI 识别',
    })
  })
}
