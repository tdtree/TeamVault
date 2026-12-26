import { createHash } from 'node:crypto'
import { canAccessKbDocument, canAccessSpace, hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canAccessDepartment } from '../../departments/service.js'
import { bumpKbVectorEpoch } from '../../kb/db.js'
import { updateChunkVecLatestByDoc, upsertChunkVec } from '../../kb/vec-index.js'
import {
  listAssetVersions,
  renewCompanyCertVersion,
  renewRegisteredStaffVersion,
} from '../../ledger/certs-staff.js'
import { writeAuditLog } from '../../ledger/db.js'
import type {
  AssetVersionRow,
  AssetVersionTargetType,
  KbDocumentRow,
} from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const TARGET_TYPES: AssetVersionTargetType[] = [
  'company_cert',
  'registered_staff',
  'kb_doc',
  'output_file',
]

function parseId(ctx: ApiContext): number {
  const raw = ctx.params.id ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function pickField(obj: any, snake: string, camel: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  if (hasOwn(obj, snake)) return obj[snake]
  if (hasOwn(obj, camel)) return obj[camel]
  return undefined
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

export function registerVersionsRoutes(router: Router, _ctx: AppContext): void {
  router.add('GET', '/api/versions/:targetType/:groupId', async (ctx) => {
    const user = ctx.requireUser()
    const targetType = String(ctx.params.targetType ?? '').trim() as AssetVersionTargetType
    const groupId = String(ctx.params.groupId ?? '').trim()
    if (!TARGET_TYPES.includes(targetType)) throw ctx.fail(400, '无效的版本目标类型')
    if (!groupId) throw ctx.fail(400, '缺少版本分组编号')
    const versions = listAssetVersions(ctx.db, targetType, groupId)

    if (targetType === 'company_cert' || targetType === 'registered_staff') {
      const allowed =
        hasFeature(user, 'can_edit_ledger') ||
        hasFeature(user, 'can_view_finance') ||
        hasFeature(user, 'is_admin')
      if (!allowed) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    } else if (targetType === 'kb_doc') {
      const recordIds = Array.from(new Set(versions.map((v) => Number(v.record_id)))).filter(
        (n) => Number.isInteger(n) && n > 0,
      )
      if (recordIds.length > 0) {
        const rows = ctx.db
          .prepare(`SELECT id, space_id, department_id FROM kb_documents WHERE id IN (${recordIds.map(() => '?').join(',')})`)
          .all(...recordIds) as Array<{ id: number; space_id: number; department_id?: number | null }>
        if (rows.length > 0 && !rows.some((r) => canAccessKbDocument(ctx.db, user, r))) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
      }
    } else if (targetType === 'output_file') {
      const recordIds = Array.from(new Set(versions.map((v) => Number(v.record_id)))).filter(
        (n) => Number.isInteger(n) && n > 0,
      )
      if (recordIds.length > 0) {
        const rows = ctx.db
          .prepare(`SELECT id, department_id FROM workspace_files WHERE id IN (${recordIds.map(() => '?').join(',')})`)
          .all(...recordIds) as Array<{ id: number; department_id: number }>
        if (
          rows.length > 0 &&
          !rows.some((r) => canAccessDepartment(ctx.db, user, Number(r.department_id)))
        ) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
      }
    }
    ctx.ok(versions)
  })

  router.add('POST', '/api/company-certs/:id/renew', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseId(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = renewCompanyCertVersion(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      const msg = String(err?.message ?? '证照续期失败')
      throw ctx.fail(/不存在/.test(msg) ? 404 : 400, msg)
    }
  })

  router.add('POST', '/api/registered-staff/:id/renew', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseId(ctx)
    const body = await ctx.readJson<any>()
    try {
      const row = renewRegisteredStaffVersion(ctx.db, id, body ?? {}, user.username, ctx.nowMs())
      ctx.ok(row)
    } catch (err: any) {
      const msg = String(err?.message ?? '注册人员续期失败')
      throw ctx.fail(/不存在/.test(msg) ? 404 : 400, msg)
    }
  })

  router.add('POST', '/api/kb/docs/:id/renew', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_manage_kb')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseId(ctx)
    const old = ctx.db.prepare(`SELECT * FROM kb_documents WHERE id = ?`).get(id) as
      | KbDocumentRow
      | undefined
    if (!old) throw ctx.fail(404, `知识库文档 #${id} 不存在`)
    if (!canAccessKbDocument(ctx.db, user, old)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson<any>()
    const now = ctx.nowMs()
    const actor = user.username
    const title = hasOwn(body, 'title') ? asText(body.title) : String(old.title ?? '')
    if (!title) throw ctx.fail(400, '文档标题不能为空')
    const category = hasOwn(body, 'category')
      ? asText(body.category) || old.category
      : old.category
    const rawSourcePath = pickField(body, 'source_path', 'sourcePath')
    const sourcePath = rawSourcePath !== undefined ? asText(rawSourcePath) : old.source_path
    const rawContent = pickField(body, 'content_md', 'contentMd')
    const contentMd = rawContent !== undefined ? String(rawContent ?? '') : old.content_md
    const enabled =
      body?.enabled !== undefined ? (body.enabled ? 1 : 0) : Number(old.enabled ?? 1)
    const rawMtime = pickField(body, 'file_mtime_date', 'fileMtimeDate')
    const fileMtimeDate = rawMtime !== undefined ? asText(rawMtime) : old.file_mtime_date
    const rawLabel = pickField(body, 'version_label', 'versionLabel')
    const labelInput = asText(rawLabel)
    const note = asText(body?.note)
    const rawEffective = pickField(body, 'effective_date', 'effectiveDate')
    const effectiveDate = asText(rawEffective)
    const group = String(old.version_group_id ?? '').trim() || `kb-${old.id}`
    const contentChanged = contentMd !== old.content_md
    const contentHash = contentChanged
      ? createHash('sha256').update(contentMd).digest('hex')
      : old.content_hash

    const tx = ctx.db.transaction(() => {
      const versionRows = ctx.db
        .prepare(
          `SELECT * FROM asset_versions WHERE target_type = 'kb_doc' AND version_group_id = ? ORDER BY version_no DESC, id DESC`,
        )
        .all(group) as AssetVersionRow[]
      let maxNo = versionRows.reduce((m, r) => Math.max(m, Number(r.version_no)), 0)
      const oldRec = versionRows.find((r) => Number(r.record_id) === Number(old.id))
      let oldNo = oldRec ? Number(oldRec.version_no) : 0
      if (!oldRec) {
        oldNo = maxNo + 1
        ctx.db
          .prepare(
            `INSERT INTO asset_versions
               (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
             VALUES ('kb_doc', ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`,
          )
          .run(
            group,
            old.id,
            oldNo,
            old.version_label || `v${oldNo}`,
            old.source_path || '',
            old.file_mtime_date || old.title || '',
            old.created_by || actor,
            Number(old.updated_at) || now,
          )
        maxNo = oldNo
      }
      const newNo = maxNo + 1
      const versionLabel = labelInput || `v${newNo}`
      ctx.db
        .prepare(
          `UPDATE asset_versions SET is_latest = 0 WHERE target_type = 'kb_doc' AND version_group_id = ?`,
        )
        .run(group)
      ctx.db
        .prepare(
          `UPDATE kb_documents
           SET is_latest = 0, version_group_id = ?,
               version_label = CASE WHEN version_label = '' THEN ? ELSE version_label END
           WHERE id = ?`,
        )
        .run(group, `v${oldNo}`, old.id)
      updateChunkVecLatestByDoc(ctx.db, old.id, 0)

      const countRow = ctx.db
        .prepare(`SELECT COUNT(*) AS c FROM kb_chunks WHERE doc_id = ?`)
        .get(old.id) as { c?: number } | undefined
      const totalChunks = Number(countRow?.c ?? 0)
      const info = ctx.db
        .prepare(
          `INSERT INTO kb_documents
             (space_id, indexed_file_id, department_id, doc_source, title, category, source_path, file_mtime_date,
              content_md, content_hash, chunk_count, enabled, created_by, updated_at,
              version_group_id, version_label, is_latest)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run(
          old.space_id,
          old.indexed_file_id ?? null,
          (old as any).department_id ?? null,
          (old as any).doc_source || (old.indexed_file_id !== null && old.indexed_file_id !== undefined ? 'nas' : 'web'),
          title,
          category,
          sourcePath,
          fileMtimeDate,
          contentMd,
          contentHash,
          totalChunks,
          enabled,
          actor,
          now,
          group,
          versionLabel,
        )
      const newId = Number(info.lastInsertRowid)
      const selectBatch = ctx.db.prepare(
        `SELECT id, chunk_index, heading_path, page_hint, content, context_text, segmented_text, embedding, embed_dim
         FROM kb_chunks WHERE doc_id = ? AND id > ? ORDER BY id ASC LIMIT 500`,
      )
      const insChunk = ctx.db.prepare(
        `INSERT INTO kb_chunks
           (doc_id, space_id, chunk_index, heading_path, page_hint, content, context_text,
            segmented_text, embedding, embed_dim, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insFts = ctx.db.prepare(
        `INSERT INTO kb_chunks_fts (rowid, chunk_id, space_id, segmented_text) VALUES (?, ?, ?, ?)`,
      )
      let cursor = 0
      while (true) {
        const batch = selectBatch.all(old.id, cursor) as Array<Record<string, any>>
        if (batch.length === 0) break
        cursor = Number(batch[batch.length - 1].id)
        for (const c of batch) {
          const ci = insChunk.run(
            newId,
            old.space_id,
            c.chunk_index,
            c.heading_path ?? '',
            c.page_hint ?? '',
            c.content ?? '',
            c.context_text ?? c.content ?? '',
            c.segmented_text ?? '',
            c.embedding ?? null,
            Number(c.embed_dim ?? 0),
            now,
          )
          const chunkId = Number(ci.lastInsertRowid)
          insFts.run(chunkId, chunkId, old.space_id, String(c.segmented_text ?? ''))
          if (c.embedding && Number(c.embed_dim ?? 0) > 0) {
            upsertChunkVec(ctx.db, {
              chunkId,
              spaceId: Number(old.space_id),
              deptId: (old as any).department_id ?? null,
              isLatest: 1,
              blob: c.embedding,
              dim: Number(c.embed_dim ?? 0),
            })
          }
        }
      }
      ctx.db
        .prepare(
          `INSERT INTO asset_versions
             (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
           VALUES ('kb_doc', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          group,
          newId,
          newNo,
          versionLabel,
          sourcePath,
          effectiveDate,
          note,
          actor,
          now,
        )
      writeAuditLog(
        ctx.db,
        {
          username: actor,
          action: 'renew_kb_doc',
          target_type: 'kb_doc',
          target_id: newId,
          summary: `知识库文档续版本 #${old.id} -> #${newId}：${title}`,
          snapshot: {
            previous_id: old.id,
            new_id: newId,
            version_group_id: group,
            version_no: newNo,
            version_label: versionLabel,
          },
        },
        now,
      )
      return newId
    })
    const newId = tx()
    bumpKbVectorEpoch(ctx.db)
    const created = ctx.db.prepare(`SELECT * FROM kb_documents WHERE id = ?`).get(newId)
    ctx.ok(created)
  })
}
