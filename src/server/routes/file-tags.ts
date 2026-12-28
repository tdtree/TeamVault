import { canAccessSpace, hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canAccessDepartment } from '../../departments/service.js'
import { enqueueIngestJob } from '../../ingest-fs/job-queue.js'
import {
  autoTagFiles,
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

  router.add('POST', '/api/tags/auto-classify', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_manage_kb') && !hasFeature(user, 'can_edit_ledger')) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson<any>()
    const deptId = Number(body?.departmentId ?? body?.department_id) || undefined
    const spaceId = Number(body?.spaceId ?? body?.space_id) || undefined
    if (deptId && !canAccessDepartment(ctx.db, user, deptId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    if (spaceId && !canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const stat = autoTagFiles(ctx.db, { deptId, spaceId, limit: Number(body?.limit) || 1000, now: ctx.nowMs() })
    ctx.ok(stat)
  })

  router.add('GET', '/api/tags/pending', async (ctx) => {
    const user = ctx.requireUser()
    const isAdmin = Number(user.is_admin) === 1
    const rows = ctx.db
      .prepare(
        `SELECT source_ref, title, space_id, department_id, reason, updated_at
         FROM file_tags WHERE tag_code = ? OR needs_review = 1
         ORDER BY updated_at DESC LIMIT 200`,
      )
      .all(PENDING_TAG_CODE) as Array<{
      source_ref: string
      title: string
      space_id: number | null
      department_id: number | null
      reason: string
      updated_at: number
    }>
    const filtered = rows.filter((r) => {
      if (isAdmin) return true
      if (r.department_id && !canAccessDepartment(ctx.db, user, Number(r.department_id))) return false
      if (r.space_id && !canAccessSpace(ctx.db, user, Number(r.space_id))) return false
      return true
    })
    ctx.ok(filtered)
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
      if (spaceRow && relPath && Number(spaceRow.auto_promote_by_tag ?? 1) === 1) {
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
}
