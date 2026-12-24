import { createHash } from 'node:crypto'
import { createLlmClient, loadLlmConfig } from '../../ai/llm-client.js'
import { createNasLedgerCallback } from '../../ai/ingest.js'
import {
  assertSpaceAccess,
  canAccessSpace,
  getSpaceScope,
  hasFeature,
  PERMISSION_DENIED_ERROR,
} from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { getScanProgress, scanSpace } from '../../ingest-fs/scanner.js'
import type { ParseOptions } from '../../ingest-fs/parser.js'
import { chunkMarkdown } from '../../kb/chunker.js'
import {
  deleteDocument,
  getChunkRows,
  getDocument,
  insertDocumentWithChunks,
  listDocuments,
  updateDocumentMetaOnly,
  updateDocumentWithChunks,
  updateSingleChunk,
  type KbChunkRow,
} from '../../kb/db.js'
import { float32ToBase64, toFloat32Normalized } from '../../kb/vector.js'
import { KB_TEMPLATES } from '../../kb/templates.js'
import { getManualPublicSpace, writeAuditLog } from '../../ledger/db.js'
import type { IndexedFileRow, KbDocumentRow, MountSpaceRow } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const INGEST_MODES = ['kb_only', 'ledger_inbox', 'both']
const FILE_STATUSES = ['indexed', 'skipped', 'encrypted_skipped', 'ocr_capped', 'error']

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function asFlag(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return value ? 1 : 0
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return 1
  if (['0', 'false', 'no', 'off'].includes(text)) return 0
  return fallback
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的记录编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的记录编号')
  return id
}

function requireAdmin(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (Number(user.is_admin) !== 1) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireKbManager(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (!hasFeature(user, 'can_manage_kb')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function localDate(nowMs: number): string {
  const d = new Date(nowMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function loadSpace(ctx: ApiContext, id: number): MountSpaceRow {
  const row = ctx.db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(id) as
    | MountSpaceRow
    | undefined
  if (!row) throw ctx.fail(404, `挂载空间 #${id} 不存在`)
  return row
}

// 兼容不同工厂签名：优先对象依赖，其次 (db, deps)
function buildNasCallback(ctx: ApiContext): ((input: any) => Promise<any>) | undefined {
  const deps = {
    db: ctx.db,
    dataDir: ctx.dataDir,
    secretKey: ctx.secretKey,
    llm: ctx.llm,
    fetchImpl: ctx.fetchImpl,
    nowMs: ctx.nowMs,
  }
  try {
    const cb = createNasLedgerCallback(ctx.db, {
      llm: ctx.llm,
      fetchImpl: ctx.fetchImpl,
      secretKey: ctx.secretKey,
      userName: ctx.user?.username ?? 'nas_scanner',
    } as any)
    if (typeof cb === 'function') return cb
  } catch {
    /* ignore */
  }
  return undefined
}

// 扫描解析钩子：把注入的 LLM 视觉能力传给统一解析管道（OCR 缺字页/图片），未配置则不注入以优雅降级
function buildParserOptions(ctx: ApiContext): Partial<ParseOptions> | undefined {
  const llm = ctx.llm
  if (!llm || typeof llm.vision !== 'function') return undefined
  return {
    vision: (input) => llm.vision(input.prompt, input.imageBase64, input.mimeType),
  }
}

function strippedChunks(ctx: ApiContext, docId: number): Record<string, any>[] {
  const rows = getChunkRows(ctx.db, { doc_id: docId, includeEmbedding: false })
  return rows.map((r) => ({
    id: r.id,
    doc_id: r.doc_id,
    space_id: r.space_id,
    chunk_index: r.chunk_index,
    heading_path: r.heading_path,
    page_hint: r.page_hint,
    content: r.content,
    context_text: r.context_text,
    segmented_text: r.segmented_text,
    embed_dim: r.embed_dim,
    updated_at: r.updated_at,
  }))
}

// 单切片向量重算：注入模型优先，其次按配置创建；未配置或失败返回 null（保持原向量不变）
async function computeChunkEmbedding(
  ctx: ApiContext,
  text: string,
): Promise<{ blob: Buffer; dim: number } | null> {
  try {
    const injected = ctx.llm && typeof ctx.llm.embed === 'function' ? ctx.llm : null
    const client =
      injected ??
      createLlmClient(loadLlmConfig(ctx.db, ctx.secretKey ?? null), { fetchImpl: ctx.fetchImpl })
    if (typeof client.isConfigured === 'function' && !client.isConfigured()) return null
    const vectors = await client.embed([text])
    const vec = Array.isArray(vectors) && Array.isArray(vectors[0]) ? vectors[0] : null
    if (!vec || vec.length === 0) return null
    const numbers = vec.map((v: any) => Number(v))
    if (!numbers.every((v: number) => Number.isFinite(v))) return null
    const normalized = toFloat32Normalized(numbers)
    const b64 = float32ToBase64(normalized)
    if (!b64) return null
    const blob = Buffer.from(b64, 'base64')
    if (blob.byteLength === 0) return null
    return { blob, dim: normalized.length }
  } catch {
    return null
  }
}

export function registerSpacesRoutes(router: Router, _appCtx: AppContext): void {
  // ==================== 空间配置 ====================

  router.add('GET', '/api/spaces', async (ctx) => {
    const user = ctx.requireUser()
    let rows: MountSpaceRow[]
    if (Number(user.is_admin) === 1) {
      rows = ctx.db.prepare(`SELECT * FROM mount_spaces ORDER BY id ASC`).all() as MountSpaceRow[]
    } else {
      // 用 getSpaceScope：兼容默认普通成员（仅 manual_public）与预览视角目标用户
      const ids = getSpaceScope(ctx.db, user)
      if (ids.length === 0) {
        ctx.ok([])
        return
      }
      rows = ctx.db
        .prepare(
          `SELECT * FROM mount_spaces WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`,
        )
        .all(...ids) as MountSpaceRow[]
    }
    ctx.ok(rows)
  })

  router.add('POST', '/api/spaces', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const code = asText(body?.code)
      const name = asText(body?.name)
      if (!code) throw new Error('空间编码不能为空')
      if (!name) throw new Error('空间名称不能为空')
      const ingestMode = asText(body?.ingest_mode ?? body?.ingestMode) || 'kb_only'
      if (!INGEST_MODES.includes(ingestMode)) {
        throw new Error('入库模式只能为 kb_only、ledger_inbox 或 both')
      }
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode,
             inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          code,
          name,
          asText(body?.host_mount_path ?? body?.hostMountPath),
          asText(body?.lan_path_prefix ?? body?.lanPathPrefix),
          ingestMode,
          asText(body?.inbox_hints ?? body?.inboxHints) || 'contract,invoice,payment,quote,expiration',
          asFlag(body?.allow_cloud_ocr ?? body?.allowCloudOcr, 1),
          asFlag(body?.enabled, 1),
          now,
        )
      const id = Number(info.lastInsertRowid)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'space_config',
          target_type: 'mount_space',
          target_id: id,
          summary: `新建挂载空间 #${id}（${code} / ${name}）`,
          snapshot: { code, name, ingest_mode: ingestMode },
        },
        now,
      )
      ctx.ok(ctx.db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新建空间失败'))
    }
  })

  router.add('PUT', '/api/spaces/:id', async (ctx) => {
    const user = requireAdmin(ctx)
    const id = parseId(ctx)
    const existing = loadSpace(ctx, id)
    const body = await ctx.readJson()
    try {
      const code =
        hasOwn(body, 'code') ? asText(body.code) : existing.code
      const name =
        hasOwn(body, 'name') ? asText(body.name) : existing.name
      if (!code) throw new Error('空间编码不能为空')
      if (!name) throw new Error('空间名称不能为空')
      const ingestMode = hasOwn(body, 'ingest_mode') || hasOwn(body, 'ingestMode')
        ? asText(body?.ingest_mode ?? body?.ingestMode)
        : existing.ingest_mode
      if (!INGEST_MODES.includes(ingestMode)) {
        throw new Error('入库模式只能为 kb_only、ledger_inbox 或 both')
      }
      const hostMountPath =
        hasOwn(body, 'host_mount_path') || hasOwn(body, 'hostMountPath')
          ? asText(body?.host_mount_path ?? body?.hostMountPath)
          : existing.host_mount_path
      const lanPathPrefix =
        hasOwn(body, 'lan_path_prefix') || hasOwn(body, 'lanPathPrefix')
          ? asText(body?.lan_path_prefix ?? body?.lanPathPrefix)
          : existing.lan_path_prefix
      const inboxHints =
        hasOwn(body, 'inbox_hints') || hasOwn(body, 'inboxHints')
          ? asText(body?.inbox_hints ?? body?.inboxHints)
          : existing.inbox_hints
      const allowCloudOcr = asFlag(
        body?.allow_cloud_ocr ?? body?.allowCloudOcr,
        Number(existing.allow_cloud_ocr),
      )
      const enabled = asFlag(body?.enabled, Number(existing.enabled))
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE mount_spaces SET code = ?, name = ?, host_mount_path = ?, lan_path_prefix = ?,
             ingest_mode = ?, inbox_hints = ?, allow_cloud_ocr = ?, enabled = ?
           WHERE id = ?`,
        )
        .run(
          code,
          name,
          hostMountPath,
          lanPathPrefix,
          ingestMode,
          inboxHints,
          allowCloudOcr,
          enabled,
          id,
        )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'space_config',
          target_type: 'mount_space',
          target_id: id,
          summary: `更新挂载空间 #${id}（${code} / ${name}）`,
          snapshot: { before: existing, after: { code, name, ingest_mode: ingestMode, enabled } },
        },
        now,
      )
      ctx.ok(ctx.db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(id))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '更新空间失败'))
    }
  })

  // ==================== 扫描触发 / 文件列表 / 单文件重索引 ====================

  router.add('POST', '/api/spaces/:id/scan', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const callback = buildNasCallback(ctx)
    const parserOptions = buildParserOptions(ctx)
    try {
      const result = await scanSpace(ctx.db, id, {
        ...(callback ? { onLedgerCandidate: callback } : {}),
        ...(parserOptions ? { parserOptions } : {}),
      })
      ctx.ok({ spaceId: id, spaceName: space.name, ...result })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '扫描空间失败'))
    }
  })

  router.add('GET', '/api/spaces/:id/files', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const status = (ctx.query.get('status') ?? '').trim()
    if (status && !FILE_STATUSES.includes(status)) throw ctx.fail(400, '无效的文件索引状态')
    const limitRaw = Number(ctx.query.get('limit') ?? '50')
    const offsetRaw = Number(ctx.query.get('offset') ?? '0')
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0

    const conditions = ['space_id = ?']
    const params: unknown[] = [id]
    if (status) {
      conditions.push('status = ?')
      params.push(status)
    }
    const where = conditions.join(' AND ')
    const totalRow = ctx.db
      .prepare(`SELECT COUNT(*) AS c FROM indexed_files WHERE ${where}`)
      .get(...params) as { c: number } | undefined
    const rows = ctx.db
      .prepare(
        `SELECT * FROM indexed_files WHERE ${where}
         ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as IndexedFileRow[]
    const progress = getScanProgress()
    ctx.ok({
      files: rows,
      items: rows,
      total: Number(totalRow?.c ?? 0),
      limit,
      offset,
      progress,
      scanProgress: progress,
    })
  })

  router.add('POST', '/api/spaces/:id/files/:fileId/reindex', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const fileId = parseId(ctx, 'fileId')
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const row = ctx.db
      .prepare(`SELECT * FROM indexed_files WHERE id = ? AND space_id = ?`)
      .get(fileId, id) as IndexedFileRow | undefined
    if (!row) throw ctx.fail(404, `文件索引 #${fileId} 不存在`)

    // 清理该文件关联的知识库文档与旧索引行，并强制清除解析缓存以重新解析/重新排队 OCR
    const docRows = ctx.db
      .prepare(
        `SELECT id FROM kb_documents WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`,
      )
      .all(fileId, id, row.rel_path) as Array<{ id: number }>
    for (const doc of docRows) {
      deleteDocument(ctx.db, Number(doc.id))
    }
    ctx.db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(fileId)
    if (row.content_hash) {
      ctx.db.prepare(`DELETE FROM parse_cache WHERE content_hash = ?`).run(row.content_hash)
    }

    const callback = buildNasCallback(ctx)
    const parserOptions = buildParserOptions(ctx)
    try {
      const result = await scanSpace(ctx.db, id, {
        ...(callback ? { onLedgerCandidate: callback } : {}),
        ...(parserOptions ? { parserOptions } : {}),
      })
      ctx.ok({ reindexed: true, fileId, rel_path: row.rel_path, spaceId: id, scan: result })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '单文件重新索引失败'))
    }
  })

  // ==================== 知识库文档 ====================

  router.add('GET', '/api/kb/docs', async (ctx) => {
    const user = ctx.requireUser()
    const allowedSpaceIds = getSpaceScope(ctx.db, user)
    const spaceRaw = ctx.query.get('space_id') ?? ctx.query.get('spaceId')
    let spaceId: number | undefined
    if (spaceRaw) {
      const n = Number(spaceRaw)
      if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的空间编号')
      if (!canAccessSpace(ctx.db, user, n)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      spaceId = n
    }
    const rawLimit = Number(ctx.query.get('limit') ?? '')
    const rawOffset = Number(ctx.query.get('offset') ?? '')
    const docs = listDocuments(ctx.db, {
      allowedSpaceIds,
      space_id: spaceId,
      search: ctx.query.get('search') ?? undefined,
    })
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : docs.length
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const withFlags = docs.map((d: any) => ({
      ...d,
      read_only: d.indexed_file_id !== null && d.indexed_file_id !== undefined,
      editable: d.indexed_file_id === null || d.indexed_file_id === undefined,
    }))
    ctx.ok(withFlags.slice(offset, offset + limit))
  })

  router.add('POST', '/api/kb/docs', async (ctx) => {
    const user = requireKbManager(ctx)
    const body = await ctx.readJson()
    try {
      const title = asText(body?.title)
      const contentMd = String(body?.content_md ?? body?.contentMd ?? body?.content ?? body?.markdown ?? '')
      if (!title) throw new Error('文档标题不能为空')
      if (!contentMd.trim()) throw new Error('文档内容不能为空')
      let spaceId: number
      const rawSpace = body?.space_id ?? body?.spaceId
      if (rawSpace !== undefined && rawSpace !== null && rawSpace !== '') {
        const n = Number(rawSpace)
        if (!Number.isInteger(n) || n <= 0) throw new Error('无效的空间编号')
        loadSpace(ctx, n)
        if (!canAccessSpace(ctx.db, user, n)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        spaceId = n
      } else {
        spaceId = Number(getManualPublicSpace(ctx.db).id)
        if (!canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
      const category = asText(body?.category) || '通用'
      const sourcePath = asText(body?.source_path ?? body?.sourcePath) || 'manual'
      const now = ctx.nowMs()
      const mtimeDate = asText(body?.file_mtime_date) || localDate(now)
      const contentHash = sha256Text(contentMd)
      const chunks = chunkMarkdown({ title, contentMd, relPath: sourcePath, mtimeDate, category })
      const docId = insertDocumentWithChunks(
        ctx.db,
        {
          space_id: spaceId,
          indexed_file_id: null,
          title,
          category,
          source_path: sourcePath,
          file_mtime_date: mtimeDate,
          content_md: contentMd,
          content_hash: contentHash,
          created_by: user.username,
          enabled: asFlag(body?.enabled, 1),
          chunks,
        },
        now,
      )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'create_kb_doc',
          target_type: 'kb_document',
          target_id: docId,
          summary: `新建知识库文档 #${docId}：${title}`,
          snapshot: { title, category, space_id: spaceId, chunk_count: chunks.length },
        },
        now,
      )
      const created = getDocument(ctx.db, docId)
      ctx.ok({ ...(created?.doc ?? { id: docId }), chunk_count: chunks.length })
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '新建知识库文档失败'))
    }
  })

  router.add('PUT', '/api/kb/docs/:id', async (ctx) => {
    const user = requireKbManager(ctx)
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    const doc = existing.doc as KbDocumentRow
    if (!canAccessSpace(ctx.db, user, Number(doc.space_id))) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    // NAS 挂载文档严格只读：任何角色（含管理员）都禁止在线改写
    if (doc.indexed_file_id !== null && doc.indexed_file_id !== undefined) {
      throw ctx.fail(403, 'NAS 挂载文档为只读，禁止在线编辑')
    }
    const body = await ctx.readJson()
    try {
      const title = hasOwn(body, 'title') ? asText(body.title) : doc.title
      if (!title) throw new Error('文档标题不能为空')
      const contentMd = hasOwn(body, 'content_md') || hasOwn(body, 'contentMd') || hasOwn(body, 'content') || hasOwn(body, 'markdown')
        ? String(body?.content_md ?? body?.contentMd ?? body?.content ?? body?.markdown ?? '')
        : doc.content_md
      if (!contentMd.trim()) throw new Error('文档内容不能为空')
      let spaceId = Number(doc.space_id)
      if (hasOwn(body, 'space_id') || hasOwn(body, 'spaceId')) {
        const n = Number(body?.space_id ?? body?.spaceId)
        if (!Number.isInteger(n) || n <= 0) throw new Error('无效的空间编号')
        loadSpace(ctx, n)
        if (!canAccessSpace(ctx.db, user, n)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        spaceId = n
      }
      const category = hasOwn(body, 'category') ? asText(body.category) || '通用' : doc.category
      const sourcePath = hasOwn(body, 'source_path') || hasOwn(body, 'sourcePath')
        ? asText(body?.source_path ?? body?.sourcePath) || 'manual'
        : doc.source_path
      const enabled = hasOwn(body, 'enabled') ? asFlag(body.enabled, Number(doc.enabled)) : Number(doc.enabled)
      const now = ctx.nowMs()
      const contentHash = sha256Text(contentMd)
      const before = {
        title: doc.title,
        category: doc.category,
        space_id: Number(doc.space_id),
        source_path: doc.source_path,
        enabled: Number(doc.enabled),
        content_hash: doc.content_hash,
      }
      const after = {
        title,
        category,
        space_id: spaceId,
        source_path: sourcePath,
        enabled,
        content_hash: contentHash,
      }

      // 正文哈希未变：跳过切块与向量重算，仅更新元数据（必要时同步切片 space_id）
      if (contentHash === doc.content_hash) {
        updateDocumentMetaOnly(
          ctx.db,
          docId,
          { space_id: spaceId, title, category, source_path: sourcePath, enabled },
          now,
        )
        writeAuditLog(
          ctx.db,
          {
            username: user.username,
            action: 'update_kb_doc',
            target_type: 'kb_document',
            target_id: docId,
            summary: `更新知识库文档 #${docId}：${title}（正文未变，复用切片）`,
            snapshot: { before, after, rechunked: false },
          },
          now,
        )
        const updated = getDocument(ctx.db, docId)
        ctx.ok({
          ...(updated?.doc ?? { id: docId }),
          chunk_count: Number(doc.chunk_count),
          rechunked: false,
          chunks_reused: true,
          read_only: false,
          editable: true,
        })
        return
      }

      const mtimeDate = localDate(now)
      const chunks = chunkMarkdown({ title, contentMd, relPath: sourcePath, mtimeDate, category })
      updateDocumentWithChunks(
        ctx.db,
        docId,
        {
          space_id: spaceId,
          indexed_file_id: doc.indexed_file_id,
          title,
          category,
          source_path: sourcePath,
          file_mtime_date: mtimeDate,
          content_md: contentMd,
          content_hash: contentHash,
          created_by: user.username,
          enabled,
          chunks,
        },
        now,
      )
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'update_kb_doc',
          target_type: 'kb_document',
          target_id: docId,
          summary: `更新知识库文档 #${docId}：${title}`,
          snapshot: { before, after, rechunked: true },
        },
        now,
      )
      const updated = getDocument(ctx.db, docId)
      ctx.ok({
        ...(updated?.doc ?? { id: docId }),
        chunk_count: chunks.length,
        rechunked: true,
        chunks_reused: false,
        read_only: false,
        editable: true,
      })
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新知识库文档失败'))
    }
  })

  // 单切片在线编辑：需 can_manage_kb + 切片所在空间可访问，同步重建对齐的 FTS 行
  router.add('PUT', '/api/kb/chunks/:id', async (ctx) => {
    const user = requireKbManager(ctx)
    const chunkId = parseId(ctx)
    const existing = ctx.db.prepare(`SELECT * FROM kb_chunks WHERE id = ?`).get(chunkId) as
      | KbChunkRow
      | undefined
    if (!existing) throw ctx.fail(404, `知识库切片 #${chunkId} 不存在`)
    if (!canAccessSpace(ctx.db, user, Number(existing.space_id))) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = await ctx.readJson()
    const content = String(body?.content ?? '').trim()
    if (!content) throw ctx.fail(400, '切片内容不能为空')
    const headingPath =
      hasOwn(body, 'heading_path') || hasOwn(body, 'headingPath')
        ? asText(body?.heading_path ?? body?.headingPath)
        : existing.heading_path
    const pageHint =
      hasOwn(body, 'page_hint') || hasOwn(body, 'pageHint')
        ? asText(body?.page_hint ?? body?.pageHint)
        : existing.page_hint
    const now = ctx.nowMs()

    let embedding: Uint8Array | null | undefined
    let embedDim: number | undefined
    if (asFlag(body?.reembed, 1) === 1) {
      const doc = ctx.db
        .prepare(`SELECT title, source_path, file_mtime_date FROM kb_documents WHERE id = ?`)
        .get(Number(existing.doc_id)) as
        | { title: string; source_path: string; file_mtime_date: string }
        | undefined
      const sourceLabel = doc?.source_path || doc?.title || ''
      const embedText = `[${sourceLabel} | ${doc?.file_mtime_date ?? ''}] ${headingPath}\n${content}`
      const computed = await computeChunkEmbedding(ctx, embedText)
      if (computed) {
        embedding = computed.blob
        embedDim = computed.dim
      }
    }

    const updated = updateSingleChunk(
      ctx.db,
      chunkId,
      { content, heading_path: headingPath, page_hint: pageHint, embedding, embed_dim: embedDim },
      now,
    )
    if (!updated) throw ctx.fail(404, `知识库切片 #${chunkId} 不存在`)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'update_kb_chunk',
        target_type: 'kb_chunk',
        target_id: chunkId,
        summary: `编辑知识库切片 #${chunkId}（文档 #${existing.doc_id}）`,
        snapshot: {
          doc_id: Number(existing.doc_id),
          space_id: Number(existing.space_id),
          before: {
            content: existing.content,
            heading_path: existing.heading_path,
            page_hint: existing.page_hint,
          },
          after: { content, heading_path: headingPath, page_hint: pageHint },
          reembedded: Boolean(embedding),
        },
      },
      now,
    )
    ctx.ok(updated)
  })

  router.add('DELETE', '/api/kb/docs/:id', async (ctx) => {
    const user = requireKbManager(ctx)
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    const doc = existing.doc as KbDocumentRow
    if (!canAccessSpace(ctx.db, user, Number(doc.space_id))) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    if (doc.indexed_file_id !== null && doc.indexed_file_id !== undefined) {
      throw ctx.fail(403, 'NAS 挂载文档为只读，禁止删除')
    }
    deleteDocument(ctx.db, docId)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'delete_kb_doc',
        target_type: 'kb_document',
        target_id: docId,
        summary: `删除知识库文档 #${docId}：${doc.title}`,
        snapshot: { title: doc.title, category: doc.category, space_id: doc.space_id },
      },
      ctx.nowMs(),
    )
    ctx.ok({ deleted: true, id: docId })
  })

  // 单篇文档完整内容（含正文，供编辑弹窗回填）
  router.add('GET', '/api/kb/docs/:id', async (ctx) => {
    const user = ctx.requireUser()
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    if (!canAccessSpace(ctx.db, user, Number(existing.doc.space_id))) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const d: any = existing.doc
    const readOnly = d.indexed_file_id !== null && d.indexed_file_id !== undefined
    ctx.ok({ ...d, read_only: readOnly, editable: !readOnly })
  })

  router.add('GET', '/api/kb/docs/:id/chunks', async (ctx) => {
    const user = ctx.requireUser()
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    if (!canAccessSpace(ctx.db, user, Number(existing.doc.space_id))) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(strippedChunks(ctx, docId))
  })

  router.add('POST', '/api/kb/docs/load-templates', async (ctx) => {
    const user = requireKbManager(ctx)
    const space = getManualPublicSpace(ctx.db)
    const spaceId = Number(space.id)
    if (!canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const now = ctx.nowMs()
    const mtimeDate = localDate(now)
    const loaded: number[] = []
    let skipped = 0
    for (const tpl of KB_TEMPLATES) {
      const contentHash = sha256Text(tpl.contentMd)
      const exists = ctx.db
        .prepare(
          `SELECT id FROM kb_documents
           WHERE space_id = ? AND (content_hash = ? OR title = ?)
           LIMIT 1`,
        )
        .get(spaceId, contentHash, tpl.title)
      if (exists) {
        skipped++
        continue
      }
      const chunks = chunkMarkdown({
        title: tpl.title,
        contentMd: tpl.contentMd,
        relPath: `templates/${tpl.slug}.md`,
        mtimeDate,
        category: tpl.category,
      })
      const docId = insertDocumentWithChunks(
        ctx.db,
        {
          space_id: spaceId,
          indexed_file_id: null,
          title: tpl.title,
          category: tpl.category,
          source_path: `templates/${tpl.slug}.md`,
          file_mtime_date: mtimeDate,
          content_md: tpl.contentMd,
          content_hash: contentHash,
          created_by: user.username,
          enabled: 1,
          chunks,
        },
        now,
      )
      loaded.push(docId)
    }
    if (loaded.length > 0) {
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'load_kb_templates',
          target_type: 'kb_document',
          target_id: loaded.join(','),
          summary: `载入示例知识库文档 ${loaded.length} 篇（跳过 ${skipped} 篇）`,
        },
        now,
      )
    }
    ctx.ok({ loaded: loaded.length, skipped, ids: loaded, total: KB_TEMPLATES.length })
  })

  void assertSpaceAccess
}
