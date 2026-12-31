import { createHash } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createLlmClient, loadLlmConfig } from '../../ai/llm-client.js'
import { createNasLedgerCallback } from '../../ai/ingest.js'
import { decryptSecret, encryptSecret, getSecretKey } from '../../auth/crypto.js'
import {
  assertSpaceAccess,
  canAccessKbDocument,
  canAccessSpace,
  getAccessibleDepartmentIds,
  getSpaceScope,
  hasFeature,
  isDefaultMemberUser,
  parseDeptSpaceIds,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
} from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canWriteDepartment } from '../../departments/service.js'
import {
  cancelIngestJob,
  confirmOcrJob,
  enqueueIngestJob,
  getIngestJobRow,
  getIngestJobStats,
  listIngestJobs,
  type IngestJobStats,
} from '../../ingest-fs/job-queue.js'
import {
  browseNasItems,
  downloadSmbFileToTemp,
  downloadWebDavFileToTemp,
  shouldSkipSystemDir,
} from '../../ingest-fs/nas-connector.js'
import { getScanProgress, scanSpace } from '../../ingest-fs/scanner.js'
import {
  compileSpaceRules,
  extractTagCodesForFile,
  loadDetailedTagMapForSpace,
  loadSpaceIndexRules,
  normalizeIndexLevel,
  normalizeSpaceIndexMode,
  resolveFileTagCodes,
  resolveIndexPolicy,
  resolveTagCodesFromMap,
  toPolicySpaceInput,
} from '../../ingest-fs/index-policy.js'
import { loadRagIgnoreRules } from '../../ingest-fs/ignore.js'
import {
  computeCleanupDaysLeft,
  countOutOfScopeTargets,
  getDbSpaceStats,
  getRagCleanupProgress,
  listPendingOutOfScopeRag,
  markFileOutOfScope,
  pruneOversizedParseCache,
  purgeExpiredOutOfScopeRag,
  readRagCleanupPolicy,
  restoreFileInScope,
  startAsyncRagCleanup,
  updateRagCleanupPolicy,
} from '../../ingest-fs/rag-retention.js'
import type { ParseOptions } from '../../ingest-fs/parser.js'
import { parseMultipartToFiles, type MultipartDiskFile } from '../multipart.js'
import { cachedStatement } from '../../perf/sqlite-stmt.js'
import { saveBlobStream } from '../../perf/stream-blob.js'
import { chunkMarkdown } from '../../kb/chunker.js'
import {
  bumpKbVectorEpoch,
  deleteDocument,
  deleteDocumentsBatch,
  getChunkRows,
  getDocument,
  insertDocumentWithChunks,
  listDocuments,
  updateDocumentMetaOnly,
  updateDocumentWithChunks,
  updateSingleChunk,
  type KbChunkRow,
} from '../../kb/db.js'
import { updateChunkVecDeptForNasSpace } from '../../kb/vec-index.js'
import { float32ToBase64, toFloat32Normalized } from '../../kb/vector.js'
import { KB_TEMPLATES } from '../../kb/templates.js'
import { getManualPublicSpace, writeAuditLog } from '../../ledger/db.js'
import type { IndexedFileRow, IndexLevel, KbDocumentRow, MountSpaceRow, SpaceIndexMode, SpaceIndexRuleRow } from '../../ledger/types.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const INGEST_MODES = ['kb_only', 'ledger_inbox', 'both']
const SPACE_INDEX_MODES = ['meta_only', 'text_only', 'full_rag']
const RULE_TARGET_LEVELS = ['ignore', 'meta_only', 'text_only', 'full_rag']
const FILE_STATUSES = ['indexed', 'skipped', 'encrypted_skipped', 'ocr_capped', 'error']

function inferSpaceIndexBaseline(
  db: ApiContext['db'],
  name: string,
  deptId: number | null,
): { index_mode: SpaceIndexMode; auto_promote_by_tag: number; allow_image_ocr: number } {
  let deptLabel = ''
  if (deptId) {
    try {
      const dept = db.prepare(`SELECT name, code FROM departments WHERE id = ?`).get(deptId) as
        | { name?: string; code?: string }
        | undefined
      deptLabel = `${dept?.name ?? ''} ${dept?.code ?? ''}`
    } catch {
      /* ignore */
    }
  }
  const combined = `${name} ${deptLabel}`
  if (/财务|综合|finance|admin|general/i.test(combined)) {
    return { index_mode: 'full_rag', auto_promote_by_tag: 0, allow_image_ocr: 1 }
  }
  if (/设计|design/i.test(combined)) {
    return { index_mode: 'meta_only', auto_promote_by_tag: 0, allow_image_ocr: 0 }
  }
  return { index_mode: 'text_only', auto_promote_by_tag: 0, allow_image_ocr: 0 }
}

interface PolicyApplyResult {
  removed: number
  paused: number
  restored: number
  needScanCount: number
  scanQueued: boolean
}

function loadRagIgnoreSafe(hostMountPath: unknown) {
  const hostPath = String(hostMountPath ?? '').trim()
  if (!hostPath) return null
  try {
    return loadRagIgnoreRules(hostPath)
  } catch {
    return null
  }
}

function applySpacePolicyChange(
  db: ApiContext['db'],
  space: MountSpaceRow,
  username: string,
  nowMs: number,
  opts: { dirPrefix?: string; forceReeval?: boolean } = {},
): PolicyApplyResult {
  const out: PolicyApplyResult = { removed: 0, paused: 0, restored: 0, needScanCount: 0, scanQueued: false }
  const spaceId = Number(space.id)
  if (!Number.isInteger(spaceId) || spaceId <= 0) return out
  const compiled = compileSpaceRules(loadSpaceIndexRules(db, spaceId))
  const policySpace = toPolicySpaceInput(space, undefined, db)
  const tagMap = loadDetailedTagMapForSpace(db, spaceId)
  const ragIgnoreRules = loadRagIgnoreSafe(space.host_mount_path)

  const dirPrefix = opts.dirPrefix ? opts.dirPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : ''
  const files = dirPrefix
    ? (db
        .prepare(
          `SELECT id, rel_path, file_ext, file_size, status, effective_index_level, parse_status,
                  out_of_scope_since, out_of_scope_prev_level
           FROM indexed_files
           WHERE space_id = ? AND rel_path LIKE ? ESCAPE '\\' AND index_level_override IS NULL`,
        )
        .all(spaceId, `${`${dirPrefix}/`.replace(/[\\%_]/g, '\\$&')}%`) as Array<{
        id: number
        rel_path: string
        file_ext: string
        file_size?: number
        status?: string
        effective_index_level?: string
        parse_status?: string
        out_of_scope_since?: number
        out_of_scope_prev_level?: string
      }>)
    : (db
        .prepare(
          `SELECT id, rel_path, file_ext, file_size, status, effective_index_level, parse_status,
                  out_of_scope_since, out_of_scope_prev_level
           FROM indexed_files
           WHERE space_id = ? AND index_level_override IS NULL`,
        )
        .all(spaceId) as Array<{
        id: number
        rel_path: string
        file_ext: string
        file_size?: number
        status?: string
        effective_index_level?: string
        parse_status?: string
        out_of_scope_since?: number
        out_of_scope_prev_level?: string
      }>)

  const docExistsStmt = db.prepare(
    `SELECT 1 AS ok FROM kb_documents
     WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)
     LIMIT 1`,
  )
  const docIdsStmt = db.prepare(
    `SELECT id FROM kb_documents
     WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`,
  )

  for (const f of files) {
    const fileId = Number(f.id)
    const tagCodes = resolveTagCodesFromMap(tagMap, f.rel_path, f.file_ext)
    const policy = resolveIndexPolicy(
      { relPath: f.rel_path, fileExt: f.file_ext, fileSize: Number(f.file_size ?? 0), tagCodes },
      policySpace,
      compiled,
      ragIgnoreRules,
    )
    if (policy.level === 'ignore') {
      const docs = docIdsStmt.all(fileId, spaceId, f.rel_path) as Array<{ id: number }>
      for (const d of docs) deleteDocument(db, Number(d.id))
      db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(fileId)
      out.removed++
      continue
    }
    if (policy.level === 'meta_only') {
      const hasDoc = Boolean(docExistsStmt.get(fileId, spaceId, f.rel_path))
      const wasNonMeta =
        f.effective_index_level !== 'meta_only' ||
        f.parse_status !== 'meta_only' ||
        f.status !== 'skipped'
      if (hasDoc || wasNonMeta) {
        markFileOutOfScope(db, {
          indexedFileId: fileId,
          spaceId,
          relPath: f.rel_path,
          prevLevel: f.effective_index_level,
          nowMs,
        })
        db.prepare(
          `UPDATE indexed_files
           SET status = 'skipped', effective_index_level = 'meta_only', parse_status = 'meta_only', updated_at = ?
           WHERE id = ?`,
        ).run(nowMs, fileId)
        out.paused++
      }
      continue
    }
    // text_only | full_rag
    if (
      Number(f.out_of_scope_since ?? 0) > 0 &&
      (policy.level === 'text_only' || f.out_of_scope_prev_level === 'full_rag')
    ) {
      const restored = restoreFileInScope(db, {
        indexedFileId: fileId,
        spaceId,
        relPath: f.rel_path,
      })
      if (restored > 0) {
        db.prepare(
          `UPDATE indexed_files
           SET status = 'indexed', effective_index_level = ?, parse_status = ?, error_msg = '', updated_at = ?
           WHERE id = ?`,
        ).run(policy.level, policy.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2', nowMs, fileId)
        out.restored++
        continue
      }
    }
    const expectedParseStatus = policy.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2'
    const needsReeval =
      opts.forceReeval === true ||
      f.effective_index_level !== policy.level ||
      f.parse_status === 'meta_only' ||
      f.parse_status === 'pending' ||
      f.parse_status !== expectedParseStatus ||
      f.status !== 'indexed'
    if (needsReeval) {
      // 保留当前真实已索引的 effective_index_level，仅置 parse_status='pending' 等待扫描完成后更新，
      // 避免尚未重索引时误报新档位或污染软停用宽限期（L2=14天 / L3=30天）。
      db.prepare(
        `UPDATE indexed_files
         SET parse_status = 'pending', updated_at = ?
         WHERE id = ?`,
      ).run(nowMs, fileId)
      out.needScanCount++
    }
  }

  if (out.needScanCount > 0 && Number(space.enabled) === 1 && String(space.host_mount_path ?? '').trim()) {
    try {
      const existingJob = db
        .prepare(
          `SELECT id FROM ingest_jobs
           WHERE space_id = ? AND job_type = 'space_scan' AND status IN ('queued', 'running')
           LIMIT 1`,
        )
        .get(spaceId)
      if (!existingJob) {
        enqueueIngestJob(db, {
          job_type: 'space_scan',
          space_id: spaceId,
          ingest_mode: space.ingest_mode,
          created_by: username,
          priority: 10,
          nowMs,
        })
        out.scanQueued = true
      }
    } catch {
      /* 队列写入失败不阻断策略保存 */
    }
  }
  return out
}

function isRemotePassMask(raw: string): boolean {
  const s = raw.trim()
  return !s || s === '***' || s === '****' || /^\*{3,}$/.test(s)
}

function parseDeptIdInput(
  ctx: ApiContext,
  raw: unknown,
  user: SessionUserRow,
): number | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'public' || raw === 'null') return null
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的归属部门编号')
  const dept = ctx.db.prepare(`SELECT id, enabled FROM departments WHERE id = ?`).get(n) as
    | { id: number; enabled: number }
    | undefined
  if (!dept || Number(dept.enabled) !== 1) throw ctx.fail(400, `部门板块 #${n} 不存在或已停用`)
  if (Number(user.is_admin) !== 1 || isDefaultMemberUser(user)) {
    if (!getAccessibleDepartmentIds(ctx.db, user).includes(n)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
  }
  return n
}

function syncSpacePrimaryDepartment(
  db: ApiContext['db'],
  spaceId: number,
  prevDeptId: number | null,
  nextDeptId: number | null,
  now: number,
): void {
  if (prevDeptId && prevDeptId !== nextDeptId) {
    const prev = db
      .prepare(`SELECT id, nas_space_ids_json FROM departments WHERE id = ?`)
      .get(prevDeptId) as { id: number; nas_space_ids_json: string } | undefined
    if (prev) {
      const filtered = parseDeptSpaceIds(prev.nas_space_ids_json).filter((id) => id !== spaceId)
      db.prepare(`UPDATE departments SET nas_space_ids_json = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify(filtered),
        now,
        prevDeptId,
      )
    }
  }
  if (nextDeptId) {
    const next = db
      .prepare(`SELECT id, nas_space_ids_json FROM departments WHERE id = ?`)
      .get(nextDeptId) as { id: number; nas_space_ids_json: string } | undefined
    if (next) {
      const ids = parseDeptSpaceIds(next.nas_space_ids_json)
      if (!ids.includes(spaceId)) {
        ids.push(spaceId)
        db.prepare(`UPDATE departments SET nas_space_ids_json = ?, updated_at = ? WHERE id = ?`).run(
          JSON.stringify(ids),
          now,
          nextDeptId,
        )
      }
    }
  }
}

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
  const row = cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(id) as
    | MountSpaceRow
    | undefined
  if (!row) throw ctx.fail(404, `挂载空间 #${id} 不存在`)
  return row
}

interface SpaceFileStats {
  total: number
  indexed: number
  skipped: number
  encrypted_skipped: number
  ocr_capped: number
  error: number
}

function emptyFileStats(): SpaceFileStats {
  return { total: 0, indexed: 0, skipped: 0, encrypted_skipped: 0, ocr_capped: 0, error: 0 }
}

// 永不回传加密密文：只暴露是否已保存远程密码
function sanitizeSpace(row: any): any {
  if (!row || typeof row !== 'object') return row
  const { remote_pass_enc, ...rest } = row
  return { ...rest, has_remote_pass: Boolean(remote_pass_enc) }
}

function deriveSpaceCode(name: string, index: number): string {
  const base = String(name ?? '')
    .replace(/[\\/\s]+/g, '_')
    .replace(/[^0-9A-Za-z_\-\u4e00-\u9fff]/g, '')
    .slice(0, 40)
  return base || `space_${index + 1}`
}

function normalizeTreePath(raw: unknown): string {
  const text = String(raw ?? '')
    .replace(/\\/g, '/')
    .trim()
  if (!text || text === '/' || text === '.') return ''
  if (text.split('/').some((seg) => seg === '..')) {
    throw new Error('路径非法：不允许包含上跳目录')
  }
  return text.replace(/^\/+|\/+$/g, '')
}

function extOfName(name: string): string {
  const base = String(name ?? '').replace(/\\/g, '/').split('/').pop() ?? ''
  const idx = base.lastIndexOf('.')
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : ''
}

function mimeOfExt(ext: string): string {
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    dwg: 'application/acad',
    dxf: 'application/dxf',
    zip: 'application/zip',
  }
  return map[String(ext ?? '').toLowerCase()] || 'application/octet-stream'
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

function isEnabledV2Provider(provider: any): boolean {
  return Boolean(
    provider &&
      provider.enabled !== false &&
      String(provider.endpointUrl ?? '').trim().length > 0,
  )
}

function hasConfiguredVision(cfg: any): boolean {
  const v2 = cfg?.modelConfigV2
  if (v2) {
    if (Array.isArray(v2.vision) && v2.vision.some(isEnabledV2Provider)) return true
    return (
      Array.isArray(v2.chat) &&
      v2.chat.some((p: any) => isEnabledV2Provider(p) && p.supportsVision === true)
    )
  }
  return Boolean(String(cfg?.visionBaseUrl ?? '').trim() && String(cfg?.visionApiKey ?? '').trim())
}

function hasConfiguredEmbed(cfg: any): boolean {
  const v2 = cfg?.modelConfigV2
  if (v2) return Array.isArray(v2.embed) && v2.embed.some(isEnabledV2Provider)
  return Boolean(String(cfg?.embedBaseUrl ?? '').trim() && String(cfg?.embedApiKey ?? '').trim())
}

// 扫描解析钩子：注入的 LLM 优先（测试）；否则按数据库动态配置创建客户端，未配置则优雅降级
function buildParserOptions(ctx: ApiContext): Partial<ParseOptions> | undefined {
  const out: Partial<ParseOptions> = {}
  const injected: any = ctx.llm
  if (injected && typeof injected.vision === 'function') {
    out.vision = (input) => injected.vision(input.prompt, input.imageBase64, input.mimeType)
  }
  if (injected && typeof injected.embed === 'function') {
    out.embed = (texts) => injected.embed(texts, { inputType: 'passage' })
  }
  if (!out.vision || !out.embed) {
    try {
      const cfg = loadLlmConfig(ctx.db, ctx.secretKey ?? null) as any
      const client = createLlmClient(cfg, {
        db: ctx.db,
        secretKey: ctx.secretKey ?? null,
        fetchImpl: ctx.fetchImpl,
      })
      if (!out.vision && hasConfiguredVision(cfg)) {
        out.vision = (input) => client.vision(input.prompt, input.imageBase64, input.mimeType)
      }
      if (!out.embed && hasConfiguredEmbed(cfg)) {
        out.embed = (texts) => client.embed(texts, { inputType: 'passage' })
        out.embedModel = cfg.embedModel || ''
      }
    } catch {
      /* 动态读取配置失败时优雅降级 */
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function configuredNasRoots(): string[] {
  const roots = ['/mnt/nas_root', '/mnt/nas']
  const envRaw = process.env.NAS_ROOT_DIRS
  if (typeof envRaw === 'string' && envRaw.trim()) {
    for (const piece of envRaw.split(/[;,]/)) {
      const dir = piece.trim()
      if (dir && !roots.includes(dir)) roots.push(dir)
    }
  }
  return roots.filter((root) => {
    try {
      return statSync(root).isDirectory()
    } catch {
      return false
    }
  })
}

function hasParentPathSegment(rawPath: string): boolean {
  return String(rawPath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg === '..')
}

function relInsideBase(base: string, candidate: string): string | null {
  const rel = relative(resolve(base), candidate).replace(/\\/g, '/')
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null
  return rel
}

function resolveSelectedNasFile(
  fullPathRaw: string,
  relHintRaw: string,
): { realPath: string; relPath: string; name: string; size: number } {
  const raw = String(fullPathRaw ?? '').trim()
  if (!raw) throw new Error('缺少文件路径')
  if (raw.includes('\0')) throw new Error('文件路径非法')
  if (hasParentPathSegment(raw) || hasParentPathSegment(relHintRaw)) {
    throw new Error('路径非法：不允许包含上跳目录')
  }
  if (!isAbsolute(raw)) throw new Error('文件路径必须是本机共享目录下的绝对路径')
  const candidate = resolve(raw)
  const roots = configuredNasRoots()
  for (const root of roots) {
    let rootReal = ''
    try {
      rootReal = realpathSync(root)
    } catch {
      continue
    }
    const rel = relInsideBase(root, candidate) ?? relInsideBase(rootReal, candidate)
    if (!rel) continue
    const segments = rel.split('/').filter(Boolean)
    if (segments.length === 0) throw new Error('不能选择根目录本身')
    if (segments.some((seg) => seg === '..' || seg === '.')) {
      throw new Error('路径非法：不允许包含上跳目录')
    }
    if (segments.some((seg) => shouldSkipSystemDir(seg))) {
      throw new Error(`路径包含受保护的系统目录：${rel}`)
    }
    const realPath = resolveRealInsideRoot(root, rel)
    const st = statSync(realPath)
    if (!st.isFile()) throw new Error(`不是可导入的普通文件：${rel}`)
    const name = segments[segments.length - 1] || ''
    if (!name) throw new Error('文件名非法')
    return { realPath, relPath: rel, name, size: Number(st.size) || 0 }
  }
  throw new Error('文件路径不在允许的 NAS 共享根目录内')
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
    // PM-2：单条 GROUP BY 聚合全部空间文件状态计数，避免逐空间 N+1 查询
    const statRows = ctx.db
      .prepare(
        `SELECT space_id, status, COUNT(*) AS cnt FROM indexed_files GROUP BY space_id, status`,
      )
      .all() as Array<{ space_id: number; status: string; cnt: number }>
    const statsBySpace = new Map<number, SpaceFileStats>()
    for (const stat of statRows) {
      const sid = Number(stat.space_id)
      const bucket = statsBySpace.get(sid) ?? emptyFileStats()
      const count = Number(stat.cnt) || 0
      if (
        stat.status === 'indexed' ||
        stat.status === 'skipped' ||
        stat.status === 'encrypted_skipped' ||
        stat.status === 'ocr_capped' ||
        stat.status === 'error'
      ) {
        bucket[stat.status] = count
      }
      bucket.total += count
      statsBySpace.set(sid, bucket)
    }
    const ruleRows = ctx.db
      .prepare(`SELECT space_id, COUNT(*) AS cnt FROM space_index_rules WHERE enabled = 1 GROUP BY space_id`)
      .all() as Array<{ space_id: number; cnt: number }>
    const ruleCountBySpace = new Map<number, number>()
    for (const r of ruleRows) ruleCountBySpace.set(Number(r.space_id), Number(r.cnt) || 0)
    ctx.ok(
      rows.map((row) => ({
        ...sanitizeSpace(row),
        file_stats: statsBySpace.get(Number(row.id)) ?? emptyFileStats(),
        rule_count: ruleCountBySpace.get(Number(row.id)) ?? 0,
      })),
    )
  })

  // 管理员目录浏览器：本地 / SMB / WebDAV 统一入口
  router.add('POST', '/api/spaces/browse-dirs', async (ctx) => {
    requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const rawSpaceId = body?.spaceId ?? body?.space_id
      let saved: MountSpaceRow | null = null
      if (rawSpaceId !== undefined && rawSpaceId !== null && rawSpaceId !== '') {
        const sid = Number(rawSpaceId)
        if (!Number.isInteger(sid) || sid <= 0) throw new Error('无效的空间编号')
        saved = loadSpace(ctx, sid)
      }
      const kind =
        asText(body?.type ?? body?.sourceType ?? body?.source_type ?? saved?.source_type) || 'local'
      let password = String(
        body?.password ?? body?.pass ?? body?.remotePass ?? body?.remote_pass ?? '',
      )
      if (!password && saved?.remote_pass_enc) {
        const key = ctx.secretKey ?? getSecretKey(ctx.dataDir)
        try {
          password = decryptSecret(saved.remote_pass_enc, key)
        } catch {
          throw new Error('已保存的远程密码解密失败，请重新输入')
        }
      }
      const rootDirsRaw = body?.rootDirs ?? body?.root_dirs
      const includeFiles = asFlag(body?.includeFiles ?? body?.include_files, 0) === 1
      const input: any = {
        type: kind,
        rootDirs: Array.isArray(rootDirsRaw) ? rootDirsRaw : undefined,
        subPath: body?.subPath ?? body?.subpath ?? saved?.remote_subpath ?? undefined,
        host: body?.host ?? body?.remoteHost ?? body?.remote_host ?? saved?.remote_host ?? '',
        share: body?.share ?? body?.remoteShare ?? body?.remote_share ?? saved?.remote_share ?? '',
        endpointUrl:
          body?.endpointUrl ??
          body?.endpoint_url ??
          body?.endpoint ??
          body?.host ??
          body?.remoteHost ??
          saved?.remote_host ??
          '',
        user: body?.user ?? body?.remoteUser ?? body?.remote_user ?? saved?.remote_user ?? '',
        password,
        includeFiles,
      }
      const items = await browseNasItems(input, { fetchImpl: ctx.fetchImpl })
      ctx.ok({
        dirs: items.dirs,
        files: items.files,
        entries: items.dirs,
        items: items.dirs,
      })
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '浏览目录失败'))
    }
  })

  // 批量挂载目录 / 导入所选文件：创建空间 → 绑定部门 → 入队异步任务
  router.add('POST', '/api/spaces/batch', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    const folders = Array.isArray(body?.folders)
      ? body.folders
      : Array.isArray(body?.items)
        ? body.items
        : Array.isArray(body)
          ? body
          : []
    const files = Array.isArray(body?.files) ? body.files : []
    if (folders.length === 0 && files.length === 0) {
      throw ctx.fail(400, '请提供待批量挂载的文件夹或文件列表')
    }
    const now = ctx.nowMs()
    const key = ctx.secretKey ?? getSecretKey(ctx.dataDir)
    const created: any[] = []
    if (folders.length > 0) {
      try {
        const tx = ctx.db.transaction(() => {
          for (let i = 0; i < folders.length; i++) {
            const folder = folders[i] ?? {}
            const name = asText(folder.name)
            if (!name) throw new Error(`第 ${i + 1} 个文件夹缺少名称`)
            let baseCode = asText(folder.code) || deriveSpaceCode(name, i)
            let code = baseCode
            let suffix = 2
            while (ctx.db.prepare(`SELECT 1 AS ok FROM mount_spaces WHERE code = ? LIMIT 1`).get(code)) {
              code = `${baseCode}_${suffix++}`
            }
            const ingestMode = asText(folder.ingestMode ?? folder.ingest_mode) || 'both'
            if (!INGEST_MODES.includes(ingestMode)) {
              throw new Error('入库模式只能为 kb_only、ledger_inbox 或 both')
            }
            const sourceType = (asText(folder.sourceType ?? folder.source_type) || 'local').toLowerCase()
            const hostMountPath = asText(folder.hostMountPath ?? folder.host_mount_path)
            const remoteHost = asText(folder.remoteHost ?? folder.remote_host)
            const remoteShare = asText(folder.remoteShare ?? folder.remote_share)
            const remoteSubpath = asText(
              folder.remoteSubpath ?? folder.remote_subpath ?? folder.remoteSubPath,
            )
            const remoteUser = asText(folder.remoteUser ?? folder.remote_user ?? folder.user)
            const remotePassRaw = String(
              folder.remotePass ?? folder.remote_pass ?? folder.password ?? '',
            )
            const remotePassEnc = remotePassRaw ? encryptSecret(remotePassRaw, key) : ''
            const unifiedOcrRaw =
              folder.allowOcr ?? folder.allow_ocr ?? body?.allowOcr ?? body?.allow_ocr
            const hasUnifiedOcr = unifiedOcrRaw !== undefined
            const allowCloudOcr = hasUnifiedOcr
              ? asFlag(unifiedOcrRaw, 1)
              : asFlag(
                  folder.allowCloudOcr ?? folder.allow_cloud_ocr ?? body?.allowCloudOcr ?? body?.allow_cloud_ocr,
                  1,
                )
            const deptRaw = Array.isArray(folder.departmentIds)
              ? folder.departmentIds
              : Array.isArray(folder.department_ids)
                ? folder.department_ids
                : []
            const firstDeptRaw = folder.departmentId ?? folder.department_id ?? deptRaw[0]
            const primaryDeptId =
              firstDeptRaw !== undefined && firstDeptRaw !== null && firstDeptRaw !== '' && Number(firstDeptRaw) > 0
                ? Number(firstDeptRaw)
                : null
            const baseline = inferSpaceIndexBaseline(ctx.db, name, primaryDeptId)
            const rawIndexMode = asText(
              folder.indexMode ?? folder.index_mode ?? body?.indexMode ?? body?.index_mode,
            )
            const indexMode = rawIndexMode || baseline.index_mode
            if (!SPACE_INDEX_MODES.includes(indexMode)) {
              throw new Error('索引级别只能为 meta_only、text_only 或 full_rag')
            }
            const autoPromoteByTag = asFlag(
              folder.autoPromoteByTag ??
                folder.auto_promote_by_tag ??
                body?.autoPromoteByTag ??
                body?.auto_promote_by_tag,
              0,
            )
            const allowImageOcr = hasUnifiedOcr
              ? allowCloudOcr
              : asFlag(
                  folder.allowImageOcr ??
                    folder.allow_image_ocr ??
                    body?.allowImageOcr ??
                    body?.allow_image_ocr,
                  baseline.allow_image_ocr,
                )
            const info = ctx.db
              .prepare(
                `INSERT INTO mount_spaces (
                   code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints,
                   allow_cloud_ocr, enabled, last_scan_at, created_at,
                   source_type, department_id, index_mode, auto_promote_by_tag, allow_image_ocr,
                   remote_host, remote_share, remote_subpath, remote_user, remote_pass_enc
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                code,
                name,
                hostMountPath,
                asText(folder.lanPathPrefix ?? folder.lan_path_prefix),
                ingestMode,
                asText(folder.inboxHints ?? folder.inbox_hints) ||
                  'contract,invoice,payment,quote,expiration',
                allowCloudOcr,
                asFlag(folder.enabled, 1),
                now,
                sourceType,
                primaryDeptId,
                indexMode,
                autoPromoteByTag,
                allowImageOcr,
                remoteHost,
                remoteShare,
                remoteSubpath,
                remoteUser,
                remotePassEnc,
              )
            const spaceId = Number(info.lastInsertRowid)

            for (const rawDeptId of deptRaw) {
              const deptId = Number(rawDeptId)
              if (!Number.isInteger(deptId) || deptId <= 0) continue
              const dept = ctx.db
                .prepare(`SELECT id, nas_space_ids_json FROM departments WHERE id = ?`)
                .get(deptId) as { id: number; nas_space_ids_json: string } | undefined
              if (!dept) continue
              const spaceIds = parseDeptSpaceIds(dept.nas_space_ids_json)
              if (!spaceIds.includes(spaceId)) {
                spaceIds.push(spaceId)
                ctx.db
                  .prepare(
                    `UPDATE departments SET nas_space_ids_json = ?, updated_at = ? WHERE id = ?`,
                  )
                  .run(JSON.stringify(spaceIds), now, deptId)
              }
            }

            const row = cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(spaceId)
            created.push(sanitizeSpace(row))
            writeAuditLog(
              ctx.db,
              {
                username: user.username,
                action: 'space_config',
                target_type: 'mount_space',
                target_id: spaceId,
                summary: `批量挂载空间 #${spaceId}（${code} / ${name}）`,
                snapshot: { code, name, sourceType, ingest_mode: ingestMode, hostMountPath },
              },
              now,
            )
          }
        })
        tx()
      } catch (err: any) {
        if (err?.status) throw err
        throw ctx.fail(400, String(err?.message ?? '批量挂载失败'))
      }
    }

    const jobs: any[] = []
    for (const space of created) {
      try {
        jobs.push(
          enqueueIngestJob(ctx.db, {
            job_type: 'space_scan',
            space_id: Number(space.id),
            ingest_mode: space.ingest_mode,
            created_by: user.username,
            priority: 10,
            nowMs: now,
          }),
        )
      } catch {
        /* 单个任务入队失败不阻断批量挂载返回 */
      }
    }

    const queuedFiles: any[] = []
    const errors: string[] = []
    for (let i = 0; i < files.length; i++) {
      const item = files[i] ?? {}
      const sourceType = (asText(item.sourceType ?? item.source_type) || 'local').toLowerCase()
      const label =
        asText(item.name ?? item.originalName ?? item.original_name) ||
        asText(item.fullPath ?? item.full_path ?? item.path) ||
        asText(item.relPath ?? item.rel_path) ||
        `第 ${i + 1} 个文件`
      let cleanupTemp: (() => void) | null = null
      let secretUsed = ''
      try {
        if (sourceType !== 'local' && sourceType !== 'smb' && sourceType !== 'webdav') {
          throw new Error(`不支持的文件来源类型：${sourceType}`)
        }
        const itemMode =
          asText(item.ingestMode ?? item.ingest_mode) ||
          asText(body?.ingestMode ?? body?.ingest_mode) ||
          'both'
        if (!INGEST_MODES.includes(itemMode)) {
          throw new Error('入库模式只能为 kb_only、ledger_inbox 或 both')
        }

        const spaceRaw = item.spaceId ?? item.space_id ?? body?.spaceId ?? body?.space_id
        let spaceId: number
        if (spaceRaw === undefined || spaceRaw === null || spaceRaw === '') {
          spaceId = Number(getManualPublicSpace(ctx.db).id)
        } else {
          const parsed = Number(spaceRaw)
          if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('无效的空间编号')
          spaceId = parsed
        }
        const spaceRow = ctx.db
          .prepare(
            `SELECT id, remote_host, remote_share, remote_user, remote_pass_enc
               FROM mount_spaces WHERE id = ?`,
          )
          .get(spaceId) as any
        if (!spaceRow) throw new Error(`挂载空间 #${spaceId} 不存在`)
        if (!canAccessSpace(ctx.db, user, spaceId)) throw new Error(PERMISSION_DENIED_ERROR)

        const deptList = Array.isArray(item.departmentIds)
          ? item.departmentIds
          : Array.isArray(item.department_ids)
            ? item.department_ids
            : []
        let deptId: number | null = null
        const singleDeptRaw = item.departmentId ?? item.department_id ?? body?.departmentId ?? body?.department_id
        if (singleDeptRaw !== undefined && singleDeptRaw !== null && singleDeptRaw !== '') {
          const n = Number(singleDeptRaw)
          if (Number.isInteger(n) && n > 0) deptId = n
        }
        if (deptId === null) {
          for (const rawDeptId of deptList) {
            const n = Number(rawDeptId)
            if (Number.isInteger(n) && n > 0) {
              deptId = n
              break
            }
          }
        }

        let source: { name: string; relPath: string; size: number; readPath: string }
        if (sourceType === 'local') {
          const fullPath = asText(item.fullPath ?? item.full_path ?? item.path)
          const relHint = asText(item.relPath ?? item.rel_path)
          const resolved = resolveSelectedNasFile(fullPath, relHint)
          source = { name: resolved.name, relPath: resolved.relPath, size: resolved.size, readPath: resolved.realPath }
        } else {
          const relPath = asText(item.relPath ?? item.rel_path ?? item.remoteSubpath ?? item.remote_subpath)
          const inlinePass = String(
            item.remotePass ?? item.remote_pass ?? item.password ?? body?.remotePass ?? body?.password ?? '',
          )
          let password = inlinePass
          if (!password && spaceRow.remote_pass_enc) {
            try {
              password = decryptSecret(String(spaceRow.remote_pass_enc), key)
            } catch {
              throw new Error('已保存的远程密码解密失败，请重新输入')
            }
          }
          secretUsed = password
          const userText =
            asText(item.remoteUser ?? item.remote_user ?? item.user) || asText(spaceRow.remote_user)
          if (sourceType === 'smb') {
            const dl = await downloadSmbFileToTemp({
              host:
                asText(item.remoteHost ?? item.remote_host ?? item.host) || asText(spaceRow.remote_host),
              share:
                asText(item.remoteShare ?? item.remote_share ?? item.share) || asText(spaceRow.remote_share),
              relPath,
              user: userText,
              password,
            })
            cleanupTemp = dl.cleanup
            source = { name: dl.name, relPath: dl.relPath, size: dl.size, readPath: dl.tempPath }
          } else {
            const dl = await downloadWebDavFileToTemp(
              {
                endpointUrl:
                  asText(
                    item.remoteHost ??
                      item.remote_host ??
                      item.endpointUrl ??
                      item.endpoint_url ??
                      item.host,
                  ) || asText(spaceRow.remote_host),
                relPath,
                user: userText,
                password,
              },
              { fetchImpl: ctx.fetchImpl },
            )
            cleanupTemp = dl.cleanup
            source = { name: dl.name, relPath: dl.relPath, size: dl.size, readPath: dl.tempPath }
          }
        }

        const saved = await saveBlobStream(createReadStream(source.readPath), ctx.dataDir)
        const ext = extOfName(source.name)
        const mime = mimeOfExt(ext)
        ctx.db
          .prepare(
            `INSERT INTO file_blobs
               (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'upload', ?, ?)
             ON CONFLICT(hash) DO UPDATE SET
               original_name = excluded.original_name,
               file_ext = excluded.file_ext,
               mime_type = excluded.mime_type,
               byte_size = excluded.byte_size,
               space_id = excluded.space_id,
               department_id = excluded.department_id,
               origin = 'upload'`,
          )
          .run(
            saved.hash,
            source.name,
            ext,
            mime,
            source.size,
            spaceId,
            deptId,
            user.username,
            now,
          )
        const job = enqueueIngestJob(ctx.db, {
          job_type: 'blob_import',
          space_id: spaceId,
          department_id: deptId,
          blob_hash: saved.hash,
          rel_path: source.relPath,
          original_name: source.name,
          ingest_mode: itemMode,
          priority: 10,
          created_by: user.username,
          nowMs: now,
        })
        const queued = { ...job, name: source.name, hash: saved.hash, size: source.size }
        jobs.push(job)
        queuedFiles.push(queued)
      } catch (err: any) {
        const rawMsg = String(err?.message ?? err)
        const safeMsg = secretUsed ? rawMsg.split(secretUsed).join('***') : rawMsg
        errors.push(`${label}：${safeMsg}`)
      } finally {
        if (cleanupTemp) {
          try {
            cleanupTemp()
          } catch {
            /* ignore */
          }
        }
      }
    }

    ctx.ok({
      spaces: created,
      created,
      createdSpaces: created,
      queuedFiles,
      queued: queuedFiles.length,
      jobs,
      errors,
    })
  })

  router.add('POST', '/api/spaces', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson()
    try {
      const name = asText(body?.name)
      if (!name) throw new Error('空间名称不能为空')
      const rawCode = asText(body?.code)
      let code = rawCode
      if (!code) {
        const cleaned = deriveSpaceCode(name, 0).replace(/^_+|_+$/g, '')
        const base =
          !cleaned || cleaned === 'space_1' || !/[0-9A-Za-z\u4e00-\u9fff]/.test(cleaned)
            ? `sp_${sha256Text(name).slice(0, 6)}`
            : cleaned
        code = base
        let suffix = 2
        while (ctx.db.prepare(`SELECT 1 AS ok FROM mount_spaces WHERE code = ? LIMIT 1`).get(code)) {
          code = `${base}_${suffix++}`
        }
      }
      const ingestMode = asText(body?.ingest_mode ?? body?.ingestMode) || 'both'
      if (!INGEST_MODES.includes(ingestMode)) {
        throw new Error('入库模式只能为 kb_only、ledger_inbox 或 both')
      }
      const departmentId = parseDeptIdInput(ctx, body?.department_id ?? body?.departmentId, user)
      const baseline = inferSpaceIndexBaseline(ctx.db, name, departmentId)
      const rawIndexMode = asText(body?.index_mode ?? body?.indexMode)
      if (rawIndexMode && !SPACE_INDEX_MODES.includes(rawIndexMode)) {
        throw new Error('索引级别只能为 meta_only、text_only 或 full_rag')
      }
      const indexMode: SpaceIndexMode = rawIndexMode ? normalizeSpaceIndexMode(rawIndexMode) : baseline.index_mode
      const hasUnifiedOcr = hasOwn(body, 'allow_ocr') || hasOwn(body, 'allowOcr')
      const unifiedOcr = hasUnifiedOcr ? asFlag(body?.allow_ocr ?? body?.allowOcr, 1) : 1
      const autoPromoteByTag = asFlag(body?.auto_promote_by_tag ?? body?.autoPromoteByTag, 0)
      const allowCloudOcr = hasUnifiedOcr
        ? unifiedOcr
        : asFlag(body?.allow_cloud_ocr ?? body?.allowCloudOcr, 1)
      const allowImageOcr = hasUnifiedOcr
        ? unifiedOcr
        : asFlag(body?.allow_image_ocr ?? body?.allowImageOcr, baseline.allow_image_ocr)
      const now = ctx.nowMs()
      const info = ctx.db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode,
             inbox_hints, allow_cloud_ocr, enabled, department_id, last_scan_at, created_at,
             index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          code,
          name,
          asText(body?.host_mount_path ?? body?.hostMountPath),
          asText(body?.lan_path_prefix ?? body?.lanPathPrefix),
          ingestMode,
          asText(body?.inbox_hints ?? body?.inboxHints) || 'contract,invoice,payment,quote,expiration',
          allowCloudOcr,
          asFlag(body?.enabled, 1),
          departmentId,
          now,
          indexMode,
          autoPromoteByTag,
          allowImageOcr,
        )
      const id = Number(info.lastInsertRowid)
      syncSpacePrimaryDepartment(ctx.db, id, null, departmentId, now)
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'space_config',
          target_type: 'mount_space',
          target_id: id,
          summary: `新建挂载空间 #${id}（${code} / ${name}）`,
          snapshot: { code, name, ingest_mode: ingestMode, department_id: departmentId },
        },
        now,
      )
      ctx.ok(sanitizeSpace(cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(id)))
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '新建空间失败'))
    }
  })

  const handleUpdateSpace = async (ctx: ApiContext): Promise<void> => {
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
      const hasIndexMode = hasOwn(body, 'index_mode') || hasOwn(body, 'indexMode')
      const indexModeRaw = hasIndexMode
        ? asText(body?.index_mode ?? body?.indexMode)
        : String(existing.index_mode ?? 'text_only')
      if (!SPACE_INDEX_MODES.includes(indexModeRaw)) {
        throw new Error('索引级别只能为 meta_only、text_only 或 full_rag')
      }
      const hasUnifiedOcr = hasOwn(body, 'allow_ocr') || hasOwn(body, 'allowOcr')
      const unifiedOcr = hasUnifiedOcr ? asFlag(body?.allow_ocr ?? body?.allowOcr, Number(existing.allow_cloud_ocr)) : 0
      const autoPromoteByTag = asFlag(
        body?.auto_promote_by_tag ?? body?.autoPromoteByTag,
        Number(existing.auto_promote_by_tag ?? 0),
      )
      const allowImageOcr = hasUnifiedOcr
        ? unifiedOcr
        : asFlag(
            body?.allow_image_ocr ?? body?.allowImageOcr,
            Number(existing.allow_image_ocr ?? 0),
          )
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
      const allowCloudOcr = hasUnifiedOcr
        ? unifiedOcr
        : asFlag(
            body?.allow_cloud_ocr ?? body?.allowCloudOcr,
            Number(existing.allow_cloud_ocr),
          )
      const enabled = asFlag(body?.enabled, Number(existing.enabled))
      const rawSourceType =
        hasOwn(body, 'source_type') || hasOwn(body, 'sourceType')
          ? asText(body?.source_type ?? body?.sourceType).toLowerCase()
          : String(existing.source_type ?? 'local').toLowerCase()
      const sourceType = ['local', 'smb', 'webdav'].includes(rawSourceType) ? rawSourceType : String(existing.source_type ?? 'local')
      const remoteHost =
        hasOwn(body, 'remote_host') || hasOwn(body, 'remoteHost')
          ? asText(body?.remote_host ?? body?.remoteHost)
          : String(existing.remote_host ?? '')
      const remoteShare =
        hasOwn(body, 'remote_share') || hasOwn(body, 'remoteShare')
          ? asText(body?.remote_share ?? body?.remoteShare)
          : String(existing.remote_share ?? '')
      const remoteSubpath =
        hasOwn(body, 'remote_subpath') || hasOwn(body, 'remoteSubpath') || hasOwn(body, 'remoteSubPath')
          ? asText(body?.remote_subpath ?? body?.remoteSubpath ?? body?.remoteSubPath)
          : String(existing.remote_subpath ?? '')
      const remoteUser =
        hasOwn(body, 'remote_user') || hasOwn(body, 'remoteUser')
          ? asText(body?.remote_user ?? body?.remoteUser)
          : String(existing.remote_user ?? '')
      const clearRemotePass = asFlag(body?.clear_remote_pass ?? body?.clearRemotePass, 0) === 1
      let remotePassEnc = String(existing.remote_pass_enc ?? '')
      if (clearRemotePass) {
        remotePassEnc = ''
      } else if (hasOwn(body, 'remote_pass') || hasOwn(body, 'remotePass')) {
        const rawPass = String(body?.remote_pass ?? body?.remotePass ?? '')
        if (!isRemotePassMask(rawPass)) {
          const key = ctx.secretKey ?? getSecretKey(ctx.dataDir)
          remotePassEnc = encryptSecret(rawPass, key)
        }
      }
      const prevDeptId =
        existing.department_id !== undefined && existing.department_id !== null && Number(existing.department_id) > 0
          ? Number(existing.department_id)
          : null
      const hasDeptField = hasOwn(body, 'department_id') || hasOwn(body, 'departmentId')
      const nextDeptId = hasDeptField
        ? parseDeptIdInput(ctx, body?.department_id ?? body?.departmentId, user)
        : prevDeptId
      const ingestOrOcrChanged =
        allowImageOcr !== Number(existing.allow_image_ocr ?? 0) ||
        allowCloudOcr !== Number(existing.allow_cloud_ocr) ||
        ingestMode !== existing.ingest_mode
      const policyChanged =
        indexModeRaw !== String(existing.index_mode ?? 'text_only') ||
        autoPromoteByTag !== Number(existing.auto_promote_by_tag ?? 1) ||
        ingestOrOcrChanged
      const now = ctx.nowMs()
      ctx.db
        .prepare(
          `UPDATE mount_spaces SET code = ?, name = ?, host_mount_path = ?, lan_path_prefix = ?,
             ingest_mode = ?, inbox_hints = ?, allow_cloud_ocr = ?, enabled = ?, department_id = ?,
             index_mode = ?, auto_promote_by_tag = ?, allow_image_ocr = ?,
             source_type = ?, remote_host = ?, remote_share = ?, remote_subpath = ?,
             remote_user = ?, remote_pass_enc = ?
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
          nextDeptId,
          indexModeRaw,
          autoPromoteByTag,
          allowImageOcr,
          sourceType,
          remoteHost,
          remoteShare,
          remoteSubpath,
          remoteUser,
          remotePassEnc,
          id,
        )
      const updatedSpace = cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(id) as MountSpaceRow
      if (policyChanged) {
        applySpacePolicyChange(ctx.db, updatedSpace, user.username, now, {
          forceReeval: ingestOrOcrChanged,
        })
      }
      if (hasDeptField && prevDeptId !== nextDeptId) {
        syncSpacePrimaryDepartment(ctx.db, id, prevDeptId, nextDeptId, now)
        ctx.db
          .prepare(
            `UPDATE kb_documents SET department_id = ?
             WHERE space_id = ? AND (indexed_file_id IS NOT NULL OR doc_source = 'nas')`,
          )
          .run(nextDeptId, id)
        updateChunkVecDeptForNasSpace(ctx.db, id, nextDeptId)
        bumpKbVectorEpoch(ctx.db)
      }
      writeAuditLog(
        ctx.db,
        {
          username: user.username,
          action: 'space_config',
          target_type: 'mount_space',
          target_id: id,
          summary: `更新挂载空间 #${id}（${code} / ${name}）`,
          snapshot: {
            before: existing,
            after: {
              code,
              name,
              ingest_mode: ingestMode,
              index_mode: indexModeRaw,
              auto_promote_by_tag: autoPromoteByTag,
              allow_image_ocr: allowImageOcr,
              enabled,
              department_id: nextDeptId,
            },
          },
        },
        now,
      )
      ctx.ok(sanitizeSpace(cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(id)))
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新空间失败'))
    }
  }

  router.add('PUT', '/api/spaces/:id', handleUpdateSpace)
  router.add('PATCH', '/api/spaces/:id', handleUpdateSpace)

  // 批量更新多个挂载空间的常规参数与 L 索引等级（仅更新勾选的字段）
  router.add('POST', '/api/spaces/batch-update', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson<{
      spaceIds?: unknown
      patch?: Record<string, unknown>
    }>()
    const rawIds = Array.isArray(body?.spaceIds) ? body.spaceIds : []
    const spaceIds = Array.from(
      new Set(rawIds.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0)),
    ).slice(0, 100)
    if (spaceIds.length === 0) throw ctx.fail(400, '请至少选择 1 个挂载空间')
    const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {}

    const sets: string[] = []
    const vals: Array<string | number> = []
    const appliedKeys: string[] = []
    const has = (k: string) => Object.prototype.hasOwnProperty.call(patch, k)

    if (has('index_mode') || has('indexMode')) {
      const mode = asText(patch.index_mode ?? patch.indexMode)
      if (!SPACE_INDEX_MODES.includes(mode)) {
        throw ctx.fail(400, '索引级别只能为 meta_only、text_only 或 full_rag')
      }
      sets.push('index_mode = ?')
      vals.push(mode)
      appliedKeys.push('index_mode')
    }
    if (has('ingest_mode') || has('ingestMode')) {
      const mode = asText(patch.ingest_mode ?? patch.ingestMode)
      if (!INGEST_MODES.includes(mode)) {
        throw ctx.fail(400, '空间模式只能为 kb_only、ledger_inbox 或 both')
      }
      sets.push('ingest_mode = ?')
      vals.push(mode)
      appliedKeys.push('ingest_mode')
    }
    if (has('allow_ocr') || has('allowOcr')) {
      const v = asFlag(patch.allow_ocr ?? patch.allowOcr, 0)
      sets.push('allow_cloud_ocr = ?')
      vals.push(v)
      appliedKeys.push('allow_cloud_ocr')
      sets.push('allow_image_ocr = ?')
      vals.push(v)
      appliedKeys.push('allow_image_ocr')
    } else {
      if (has('allow_cloud_ocr') || has('allowCloudOcr')) {
        sets.push('allow_cloud_ocr = ?')
        vals.push(asFlag(patch.allow_cloud_ocr ?? patch.allowCloudOcr, 0))
        appliedKeys.push('allow_cloud_ocr')
      }
      if (has('allow_image_ocr') || has('allowImageOcr')) {
        sets.push('allow_image_ocr = ?')
        vals.push(asFlag(patch.allow_image_ocr ?? patch.allowImageOcr, 0))
        appliedKeys.push('allow_image_ocr')
      }
    }
    if (has('auto_promote_by_tag') || has('autoPromoteByTag')) {
      sets.push('auto_promote_by_tag = ?')
      vals.push(asFlag(patch.auto_promote_by_tag ?? patch.autoPromoteByTag, 0))
      appliedKeys.push('auto_promote_by_tag')
    }
    if (has('enabled')) {
      sets.push('enabled = ?')
      vals.push(asFlag(patch.enabled, 1))
      appliedKeys.push('enabled')
    }
    if (sets.length === 0) throw ctx.fail(400, '请至少勾选 1 项要批量修改的参数')

    const policyChanged = appliedKeys.some((k) => k !== 'enabled')
    const ingestOrOcrChanged = appliedKeys.some((k) =>
      ['ingest_mode', 'allow_cloud_ocr', 'allow_image_ocr'].includes(k),
    )
    const now = ctx.nowMs()
    const placeholders = spaceIds.map(() => '?').join(', ')
    const updated = Number(
      ctx.db
        .prepare(`UPDATE mount_spaces SET ${sets.join(', ')} WHERE id IN (${placeholders})`)
        .run(...vals, ...spaceIds).changes ?? 0,
    )
    if (policyChanged) {
      for (const sid of spaceIds) {
        const sRow = cachedStatement(ctx.db, `SELECT * FROM mount_spaces WHERE id = ?`).get(sid) as
          | MountSpaceRow
          | undefined
        if (sRow) {
          applySpacePolicyChange(ctx.db, sRow, user.username, now, {
            forceReeval: ingestOrOcrChanged,
          })
        }
      }
    }
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'space_batch_config',
        target_type: 'mount_space',
        target_id: 0,
        summary: `批量更新 ${updated} 个挂载空间：${appliedKeys.join(', ')}`,
        snapshot: { spaceIds, patch },
      },
      now,
    )
    ctx.ok({ updated, spaceIds, appliedKeys })
  })

  // ==================== 空间目录级分级规则 CRUD 与路径预览 ====================

  router.add('GET', '/api/spaces/:id/rules', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const rules = ctx.db
      .prepare(
        `SELECT * FROM space_index_rules
         WHERE space_id = ?
         ORDER BY priority ASC, LENGTH(path_pattern) DESC, id DESC`,
      )
      .all(id) as SpaceIndexRuleRow[]
    ctx.ok({ rules, items: rules })
  })

  router.add('POST', '/api/spaces/:id/rules', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson()
    const pathPattern = asText(body?.path_pattern ?? body?.pathPattern).replace(/\\/g, '/')
    if (!pathPattern) throw ctx.fail(400, '规则路径或 Glob 不能为空')
    if (pathPattern.split('/').some((seg) => seg === '..')) {
      throw ctx.fail(400, '规则路径不允许包含上跳目录')
    }
    const targetLevel = asText(body?.target_level ?? body?.targetLevel)
    if (!RULE_TARGET_LEVELS.includes(targetLevel)) {
      throw ctx.fail(400, '目标级别只能为 ignore、meta_only、text_only 或 full_rag')
    }
    const allowOcr = asFlag(body?.allow_ocr ?? body?.allowOcr, targetLevel === 'full_rag' ? 1 : 0)
    const allowLedger = asFlag(body?.allow_ledger ?? body?.allowLedger, 0)
    const contextNote = asText(body?.context_note ?? body?.contextNote).slice(0, 500)
    const prioRaw = Number(body?.priority ?? 100)
    const priority = Number.isFinite(prioRaw) ? Math.max(1, Math.min(9999, Math.floor(prioRaw))) : 100
    const enabled = asFlag(body?.enabled, 1)
    const rawDept = body?.dept_id ?? body?.deptId ?? space.department_id ?? null
    const deptId = rawDept !== null && rawDept !== '' && Number.isInteger(Number(rawDept)) && Number(rawDept) > 0
      ? Number(rawDept)
      : null
    const now = ctx.nowMs()
    const info = ctx.db
      .prepare(
        `INSERT INTO space_index_rules
           (space_id, dept_id, path_pattern, target_level, allow_ocr, allow_ledger, context_note, priority, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, deptId, pathPattern, targetLevel, allowOcr, allowLedger, contextNote, priority, enabled, now)
    applySpacePolicyChange(ctx.db, space, user.username, now)
    const rule = ctx.db.prepare(`SELECT * FROM space_index_rules WHERE id = ?`).get(Number(info.lastInsertRowid))
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'space_rule_config',
        target_type: 'space_index_rule',
        target_id: Number(info.lastInsertRowid),
        summary: `新增空间 #${id} 索引规则：${pathPattern} -> ${targetLevel}`,
        snapshot: { space_id: id, path_pattern: pathPattern, target_level: targetLevel },
      },
      now,
    )
    ctx.ok(rule)
  })

  router.add('PUT', '/api/spaces/:id/rules/:ruleId', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const ruleId = parseId(ctx, 'ruleId')
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const existing = ctx.db
      .prepare(`SELECT * FROM space_index_rules WHERE id = ? AND space_id = ?`)
      .get(ruleId, id) as SpaceIndexRuleRow | undefined
    if (!existing) throw ctx.fail(404, `规则 #${ruleId} 不存在`)
    const body = await ctx.readJson()
    const pathPattern =
      hasOwn(body, 'path_pattern') || hasOwn(body, 'pathPattern')
        ? asText(body?.path_pattern ?? body?.pathPattern).replace(/\\/g, '/')
        : existing.path_pattern
    if (!pathPattern) throw ctx.fail(400, '规则路径或 Glob 不能为空')
    if (pathPattern.split('/').some((seg) => seg === '..')) {
      throw ctx.fail(400, '规则路径不允许包含上跳目录')
    }
    const targetLevel =
      hasOwn(body, 'target_level') || hasOwn(body, 'targetLevel')
        ? asText(body?.target_level ?? body?.targetLevel)
        : existing.target_level
    if (!RULE_TARGET_LEVELS.includes(targetLevel)) {
      throw ctx.fail(400, '目标级别只能为 ignore、meta_only、text_only 或 full_rag')
    }
    const allowOcr = asFlag(body?.allow_ocr ?? body?.allowOcr, Number(existing.allow_ocr))
    const allowLedger = asFlag(body?.allow_ledger ?? body?.allowLedger, Number(existing.allow_ledger))
    const contextNote =
      hasOwn(body, 'context_note') || hasOwn(body, 'contextNote')
        ? asText(body?.context_note ?? body?.contextNote).slice(0, 500)
        : existing.context_note
    const prioRaw = hasOwn(body, 'priority') ? Number(body?.priority) : Number(existing.priority)
    const priority = Number.isFinite(prioRaw) ? Math.max(1, Math.min(9999, Math.floor(prioRaw))) : 100
    const enabled = asFlag(body?.enabled, Number(existing.enabled))
    const now = ctx.nowMs()
    ctx.db
      .prepare(
        `UPDATE space_index_rules SET
           path_pattern = ?, target_level = ?, allow_ocr = ?, allow_ledger = ?,
           context_note = ?, priority = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND space_id = ?`,
      )
      .run(pathPattern, targetLevel, allowOcr, allowLedger, contextNote, priority, enabled, now, ruleId, id)
    applySpacePolicyChange(ctx.db, loadSpace(ctx, id), user.username, now)
    ctx.ok(ctx.db.prepare(`SELECT * FROM space_index_rules WHERE id = ?`).get(ruleId))
  })

  router.add('DELETE', '/api/spaces/:id/rules/:ruleId', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const ruleId = parseId(ctx, 'ruleId')
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const res = ctx.db
      .prepare(`DELETE FROM space_index_rules WHERE id = ? AND space_id = ?`)
      .run(ruleId, id)
    if (Number(res.changes) === 0) throw ctx.fail(404, `规则 #${ruleId} 不存在`)
    applySpacePolicyChange(ctx.db, loadSpace(ctx, id), user.username, ctx.nowMs())
    ctx.ok({ deleted: true, ruleId, spaceId: id })
  })

  router.add('POST', '/api/spaces/:id/rules/preview', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson()
    const relPath = asText(body?.relPath ?? body?.rel_path ?? body?.path).replace(/\\/g, '/')
    if (!relPath) throw ctx.fail(400, '请填写要测试的相对路径')
    const fileExt = asText(body?.fileExt ?? body?.file_ext) || extOfName(relPath)
    const fileRow = ctx.db
      .prepare(`SELECT index_level_override FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
      .get(id, relPath) as { index_level_override?: string | null } | undefined
    const compiled = compileSpaceRules(loadSpaceIndexRules(ctx.db, id))
    let ragIgnoreRules = null
    const hostPath = String(space.host_mount_path ?? '').trim()
    if (hostPath) {
      try {
        ragIgnoreRules = loadRagIgnoreRules(hostPath)
      } catch {
        ragIgnoreRules = null
      }
    }
    const tagCodes = resolveFileTagCodes(ctx.db, id, relPath, fileExt)
    const policy = resolveIndexPolicy(
      {
        relPath,
        fileExt,
        indexLevelOverride: fileRow?.index_level_override ?? null,
        tagCodes,
      },
      toPolicySpaceInput(space, undefined, ctx.db),
      compiled,
      ragIgnoreRules,
    )
    ctx.ok({ relPath, fileExt, policy })
  })

  // ==================== 文件夹行内 RAG 开关与超期清理 ====================

  const normRuleDir = (raw: string): string =>
    String(raw ?? '')
      .replace(/\\/g, '/')
      .trim()
      .replace(/^\.\//, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')

  router.add('POST', '/api/spaces/:id/folders/set-level', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson<{
      path?: string
      level?: string | null
      allowOcr?: boolean | number
      allowLedger?: boolean | number
      allow_ledger?: boolean | number
      contextNote?: string
    }>()
    let dirPath: string
    try {
      dirPath = normRuleDir(normalizeTreePath(body?.path ?? ''))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '目录路径非法'))
    }
    if (!dirPath) throw ctx.fail(400, '请指定子目录路径')
    let nextLevel: IndexLevel | null = null
    if (body?.level !== undefined && body?.level !== null && String(body.level).trim() !== '') {
      const normalized = normalizeIndexLevel(body.level)
      if (!normalized) {
        throw ctx.fail(400, '目标级别只能为 ignore、meta_only、text_only、full_rag 或 null')
      }
      nextLevel = normalized
    }
    const now = ctx.nowMs()
    const existingAll = ctx.db
      .prepare(`SELECT * FROM space_index_rules WHERE space_id = ?`)
      .all(id) as SpaceIndexRuleRow[]
    const exactMatches = existingAll.filter((r) => normRuleDir(r.path_pattern) === dirPath)

    if (nextLevel === null) {
      for (const r of exactMatches) {
        ctx.db.prepare(`DELETE FROM space_index_rules WHERE id = ? AND space_id = ?`).run(Number(r.id), id)
      }
    } else {
      const allowOcr =
        body?.allowOcr !== undefined
          ? asFlag(body.allowOcr, nextLevel === 'full_rag' ? 1 : 0)
          : nextLevel === 'full_rag'
            ? 1
            : 0
      const hasAllowLedger = body?.allowLedger !== undefined || body?.allow_ledger !== undefined
      const defaultAllowLedger =
        space.ingest_mode === 'ledger_inbox' || space.ingest_mode === 'both' ? 1 : 0
      const allowLedger = hasAllowLedger
        ? asFlag(body?.allowLedger ?? body?.allow_ledger, defaultAllowLedger)
        : exactMatches.length > 0
          ? Number(exactMatches[0].allow_ledger ?? 0)
          : defaultAllowLedger
      const contextNote =
        body?.contextNote !== undefined
          ? asText(body.contextNote).slice(0, 500)
          : exactMatches[0]?.context_note ?? ''
      if (exactMatches.length > 0) {
        const keepId = Number(exactMatches[0].id)
        ctx.db
          .prepare(
            `UPDATE space_index_rules SET
               path_pattern = ?, target_level = ?, allow_ocr = ?, allow_ledger = ?, context_note = ?, enabled = 1, updated_at = ?
             WHERE id = ? AND space_id = ?`,
          )
          .run(dirPath, nextLevel, allowOcr, allowLedger, contextNote, now, keepId, id)
        for (const extra of exactMatches.slice(1)) {
          ctx.db.prepare(`DELETE FROM space_index_rules WHERE id = ? AND space_id = ?`).run(Number(extra.id), id)
        }
      } else {
        const deptId = space.department_id && Number(space.department_id) > 0 ? Number(space.department_id) : null
        ctx.db
          .prepare(
            `INSERT INTO space_index_rules
               (space_id, dept_id, path_pattern, target_level, allow_ocr, allow_ledger, context_note, priority, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 100, 1, ?)`,
          )
          .run(id, deptId, dirPath, nextLevel, allowOcr, allowLedger, contextNote, now)
      }
    }

    const applied = applySpacePolicyChange(ctx.db, space, user.username, now, { dirPrefix: dirPath })
    const { paused, restored } = applied

    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'space_folder_level',
        target_type: 'space_index_rule',
        target_id: id,
        summary: `目录索引开关：空间 #${id} / ${dirPath} -> ${nextLevel ?? '继承上级/默认'}`,
        snapshot: { space_id: id, path: dirPath, level: nextLevel, ...applied },
      },
      now,
    )
    ctx.ok({
      ok: true,
      spaceId: id,
      path: dirPath,
      level: nextLevel,
      paused,
      restored,
      needScanCount: applied.needScanCount,
      scanQueued: applied.scanQueued,
      cleanup_policy: readRagCleanupPolicy(ctx.db),
    })
  })

  router.add('GET', '/api/kb/rag-cleanup', async (ctx) => {
    const user = requireKbManager(ctx)
    const rawSid = Number(ctx.query.get('spaceId') ?? '0')
    const spaceId = Number.isInteger(rawSid) && rawSid > 0 ? rawSid : undefined
    if (spaceId && !canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    ctx.ok(listPendingOutOfScopeRag(ctx.db, { spaceId, nowMs: ctx.nowMs() }))
  })

  router.add('PUT', '/api/kb/rag-cleanup/policy', async (ctx) => {
    const user = requireAdmin(ctx)
    const body = await ctx.readJson<{ l2Days?: number; l3Days?: number }>()
    const policy = updateRagCleanupPolicy(ctx.db, { l2Days: body?.l2Days, l3Days: body?.l3Days }, ctx.nowMs())
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'rag_cleanup_policy',
        target_type: 'app_settings',
        target_id: 1,
        summary: `更新超期 RAG 自动清理宽限期：L2=${policy.l2Days}天，L3=${policy.l3Days}天`,
        snapshot: policy,
      },
      ctx.nowMs(),
    )
    ctx.ok({ policy })
  })

  router.add('GET', '/api/progress', async (ctx) => {
    const user = ctx.requireUser()
    const isAdm = Number(user.is_admin) === 1
    const spaceCols = `id, code, name, host_mount_path, lan_path_prefix, department_id, source_type,
      ingest_mode, index_mode, allow_cloud_ocr, auto_promote_by_tag, allow_image_ocr, last_scan_at, enabled`
    const spaceRows = isAdm
      ? (ctx.db.prepare(`SELECT ${spaceCols} FROM mount_spaces ORDER BY id ASC`).all() as Array<any>)
      : (() => {
          const ids = getSpaceScope(ctx.db, user)
          if (ids.length === 0) return []
          return ctx.db
            .prepare(
              `SELECT ${spaceCols} FROM mount_spaces
               WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`,
            )
            .all(...ids) as Array<any>
        })()
    const spaceIds = spaceRows.map((s) => Number(s.id))
    const spaceNameById = new Map<number, string>()
    for (const s of spaceRows) spaceNameById.set(Number(s.id), String(s.name || s.code || `空间 #${s.id}`))

    const full = ctx.query.get('full') === '1'
    const progress = getScanProgress()
    const cleanup = getRagCleanupProgress()
    if (!full) {
      ctx.ok({ progress, cleanup, spaces: spaceRows })
      return
    }

    const rawJobs = listIngestJobs(ctx.db, { limit: 30 })
    const allowedSet = new Set(spaceIds)
    const jobs = isAdm
      ? rawJobs
      : rawJobs.filter((j) => j.space_id === null || allowedSet.has(Number(j.space_id)))
    const stats = getIngestJobStats(ctx.db)
    let issues: Array<{ id: number; space_id: number; space_name: string; rel_path: string; status: string }> = []
    let issuesTotal = 0
    if (spaceIds.length > 0) {
      const ph = spaceIds.map(() => '?').join(',')
      const totRow = ctx.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM indexed_files
           WHERE space_id IN (${ph}) AND status IN ('ocr_capped', 'encrypted_skipped')`,
        )
        .get(...spaceIds) as { cnt?: number } | undefined
      issuesTotal = Number(totRow?.cnt ?? 0)
      const rows = ctx.db
        .prepare(
          `SELECT id, space_id, rel_path, status FROM indexed_files
           WHERE space_id IN (${ph}) AND status IN ('ocr_capped', 'encrypted_skipped')
           ORDER BY updated_at DESC, id DESC
           LIMIT 40`,
        )
        .all(...spaceIds) as Array<{ id: number; space_id: number; rel_path: string; status: string }>
      issues = rows.map((r) => ({
        id: Number(r.id),
        space_id: Number(r.space_id),
        space_name: spaceNameById.get(Number(r.space_id)) ?? `空间 #${r.space_id}`,
        rel_path: String(r.rel_path ?? ''),
        status: String(r.status ?? ''),
      }))
    }
    let ocrBudget: { ocr_pages_today: number; daily_ocr_page_budget: number } | null = null
    if (isAdm) {
      const sRow = ctx.db
        .prepare(`SELECT ocr_pages_today, daily_ocr_page_budget FROM app_settings WHERE id = 1`)
        .get() as { ocr_pages_today?: number; daily_ocr_page_budget?: number } | undefined
      ocrBudget = {
        ocr_pages_today: Number(sRow?.ocr_pages_today ?? 0),
        daily_ocr_page_budget: Number(sRow?.daily_ocr_page_budget ?? 0),
      }
    }
    ctx.ok({ progress, cleanup, spaces: spaceRows, jobs, stats, issues, issuesTotal, ocrBudget })
  })

  // ==================== 人工待处理文件（ocr_capped / encrypted_skipped）列表与一键批量处理 ====================

  router.add('GET', '/api/kb/issues', async (ctx) => {
    const user = ctx.requireUser()
    const isAdm = Number(user.is_admin) === 1
    const spaceIdsAll = isAdm
      ? (cachedStatement(ctx.db, `SELECT id FROM mount_spaces ORDER BY id ASC`).all() as Array<{ id: number }>).map((r) => Number(r.id))
      : getSpaceScope(ctx.db, user)
    if (spaceIdsAll.length === 0) {
      ctx.ok({ total: 0, byStatus: { ocr_capped: 0, encrypted_skipped: 0 }, errorCount: 0, spaces: [], items: [] })
      return
    }
    const rawSpaceId = Number(ctx.query.get('spaceId') ?? '0')
    const filterSpaceId = Number.isInteger(rawSpaceId) && rawSpaceId > 0 ? rawSpaceId : 0
    if (filterSpaceId && !spaceIdsAll.includes(filterSpaceId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const statusParam = asText(ctx.query.get('status'))
    if (statusParam && statusParam !== 'ocr_capped' && statusParam !== 'encrypted_skipped' && statusParam !== 'error') {
      throw ctx.fail(400, '状态筛选只能为 ocr_capped、encrypted_skipped 或 error')
    }
    const limitRaw = Number(ctx.query.get('limit') ?? '50')
    const offsetRaw = Number(ctx.query.get('offset') ?? '0')
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0

    const phAll = spaceIdsAll.map(() => '?').join(',')
    const countStatuses = statusParam === 'error' ? `'error'` : `'ocr_capped', 'encrypted_skipped'`
    const spaceCountRows = ctx.db
      .prepare(
        `SELECT f.space_id, s.name AS space_name, COUNT(*) AS cnt
         FROM indexed_files f
         LEFT JOIN mount_spaces s ON s.id = f.space_id
         WHERE f.space_id IN (${phAll}) AND f.status IN (${countStatuses})
         GROUP BY f.space_id
         ORDER BY cnt DESC, f.space_id ASC`,
      )
      .all(...spaceIdsAll) as Array<{ space_id: number; space_name?: string; cnt: number }>

    const scopeIds = filterSpaceId ? [filterSpaceId] : spaceIdsAll
    const phScope = scopeIds.map(() => '?').join(',')
    const byStatusRows = ctx.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt FROM indexed_files
         WHERE space_id IN (${phScope}) AND status IN ('ocr_capped', 'encrypted_skipped', 'error')
         GROUP BY status`,
      )
      .all(...scopeIds) as Array<{ status: string; cnt: number }>
    const byStatus = { ocr_capped: 0, encrypted_skipped: 0 }
    let errorCount = 0
    for (const r of byStatusRows) {
      if (r.status === 'ocr_capped') byStatus.ocr_capped = Number(r.cnt ?? 0)
      if (r.status === 'encrypted_skipped') byStatus.encrypted_skipped = Number(r.cnt ?? 0)
      if (r.status === 'error') errorCount = Number(r.cnt ?? 0)
    }

    const whereStatuses = statusParam ? [statusParam] : ['ocr_capped', 'encrypted_skipped']
    const phStatus = whereStatuses.map(() => '?').join(',')
    const total =
      statusParam === 'error'
        ? errorCount
        : statusParam
          ? byStatus[statusParam as 'ocr_capped' | 'encrypted_skipped']
          : byStatus.ocr_capped + byStatus.encrypted_skipped
    const items = ctx.db
      .prepare(
        `SELECT f.id, f.space_id, s.name AS space_name, f.rel_path, f.file_ext, f.status,
                f.error_msg, f.ocr_pages_used, f.updated_at
         FROM indexed_files f
         LEFT JOIN mount_spaces s ON s.id = f.space_id
         WHERE f.space_id IN (${phScope}) AND f.status IN (${phStatus})
         ORDER BY f.updated_at DESC, f.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...scopeIds, ...whereStatuses, limit, offset) as Array<Record<string, unknown>>

    ctx.ok({
      total,
      byStatus,
      errorCount,
      spaces: spaceCountRows.map((r) => ({
        id: Number(r.space_id),
        name: String(r.space_name || `空间 #${r.space_id}`),
        count: Number(r.cnt ?? 0),
      })),
      items,
      limit,
      offset,
    })
  })

  router.add('POST', '/api/kb/issues/batch-action', async (ctx) => {
    const user = requireKbManager(ctx)
    const isAdm = Number(user.is_admin) === 1
    const body = await ctx.readJson<{
      action?: string
      fileIds?: unknown
      scope?: { spaceId?: number; status?: string }
    }>()
    const action = asText(body?.action)
    if (!['set_meta_only', 'set_text_only', 'requeue_ocr', 'ignore'].includes(action)) {
      throw ctx.fail(400, '无效的批量处理动作')
    }

    const allowedSpaces = isAdm
      ? (cachedStatement(ctx.db, `SELECT id FROM mount_spaces ORDER BY id ASC`).all() as Array<{ id: number }>).map((r) => Number(r.id))
      : getSpaceScope(ctx.db, user)
    if (allowedSpaces.length === 0) throw ctx.fail(403, PERMISSION_DENIED_ERROR)

    const rawIds = Array.isArray(body?.fileIds) ? body.fileIds : []
    const fileIds = Array.from(
      new Set(rawIds.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0)),
    ).slice(0, 500)

    let targetRows: Array<{ id: number; space_id: number; rel_path: string; status: string; content_hash: string }> = []
    if (fileIds.length > 0) {
      const phIds = fileIds.map(() => '?').join(',')
      const phSp = allowedSpaces.map(() => '?').join(',')
      targetRows = ctx.db
        .prepare(
          `SELECT id, space_id, rel_path, status, content_hash FROM indexed_files
           WHERE id IN (${phIds}) AND space_id IN (${phSp}) AND status IN ('ocr_capped', 'encrypted_skipped', 'error')`,
        )
        .all(...fileIds, ...allowedSpaces) as typeof targetRows
    } else if (body?.scope) {
      const rawSid = Number(body.scope.spaceId ?? 0)
      const sid = Number.isInteger(rawSid) && rawSid > 0 ? rawSid : 0
      if (sid && !allowedSpaces.includes(sid)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      const statusParam = asText(body.scope.status)
      if (statusParam && statusParam !== 'ocr_capped' && statusParam !== 'encrypted_skipped' && statusParam !== 'error') {
        throw ctx.fail(400, '无效的状态筛选')
      }
      const scopeIds = sid ? [sid] : allowedSpaces
      const statuses = statusParam ? [statusParam] : ['ocr_capped', 'encrypted_skipped']
      const phSp = scopeIds.map(() => '?').join(',')
      const phSt = statuses.map(() => '?').join(',')
      targetRows = ctx.db
        .prepare(
          `SELECT id, space_id, rel_path, status, content_hash FROM indexed_files
           WHERE space_id IN (${phSp}) AND status IN (${phSt})
           ORDER BY updated_at DESC, id DESC`,
        )
        .all(...scopeIds, ...statuses) as typeof targetRows
    } else {
      throw ctx.fail(400, '请先勾选文件或指定筛选范围')
    }

    if (targetRows.length === 0) {
      ctx.ok({ action, affected: 0, queued: 0, skipped: 0 })
      return
    }

    const now = ctx.nowMs()
    let affected = 0
    let queued = 0
    let skipped = 0
    let deferred = 0

    if (action === 'set_meta_only') {
      const ids = targetRows.map((r) => Number(r.id))
      for (let i = 0; i < ids.length; i += 200) {
        const slice = ids.slice(i, i + 200)
        const ph = slice.map(() => '?').join(',')
        const info = ctx.db
          .prepare(
            `UPDATE indexed_files
             SET status = 'skipped',
                 effective_index_level = 'meta_only',
                 index_level_override = 'meta_only',
                 parse_status = 'meta_only',
                 error_msg = '已批量设为仅文件索引（L1），保留文件搜索',
                 updated_at = ?
             WHERE id IN (${ph})`,
          )
          .run(now, ...slice)
        affected += Number(info.changes ?? 0)
      }
      // 若已有文档记录，软停用进入 14/30 天宽限期（保留文件索引）
      for (const r of targetRows) {
        markFileOutOfScope(ctx.db, {
          indexedFileId: Number(r.id),
          spaceId: Number(r.space_id),
          relPath: r.rel_path,
          nowMs: now,
        })
      }
    } else if (action === 'ignore') {
      const docIdSet = new Set<number>()
      const ids = targetRows.map((r) => Number(r.id))
      for (let i = 0; i < targetRows.length; i += 200) {
        const slice = targetRows.slice(i, i + 200)
        for (const r of slice) {
          const docs = ctx.db
            .prepare(`SELECT id FROM kb_documents WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`)
            .all(Number(r.id), Number(r.space_id), r.rel_path) as Array<{ id: number }>
          for (const d of docs) docIdSet.add(Number(d.id))
        }
      }
      if (docIdSet.size > 0) deleteDocumentsBatch(ctx.db, Array.from(docIdSet))
      for (let i = 0; i < ids.length; i += 200) {
        const slice = ids.slice(i, i + 200)
        const ph = slice.map(() => '?').join(',')
        const info = ctx.db.prepare(`DELETE FROM indexed_files WHERE id IN (${ph})`).run(...slice)
        affected += Number(info.changes ?? 0)
      }
    } else {
      // requeue_ocr / set_text_only：加密包不能重识别；单批最多入队 100 个异步任务防打爆接口
      const isOcr = action === 'requeue_ocr'
      const targetLevel: IndexLevel = isOcr ? 'full_rag' : 'text_only'
      const eligible = targetRows.filter((r) => r.status === 'ocr_capped' || r.status === 'error')
      skipped = targetRows.length - eligible.length
      const toQueue = eligible.slice(0, 100)
      const rest = eligible.slice(100)
      for (const r of toQueue) {
        if (r.content_hash) {
          ctx.db.prepare(`DELETE FROM parse_cache WHERE content_hash = ?`).run(r.content_hash)
        }
        if (isOcr) {
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET index_level_override = ?, parse_status = 'pending', updated_at = ?
               WHERE id = ?`,
            )
            .run(targetLevel, now, Number(r.id))
        } else {
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET status = 'indexed',
                   effective_index_level = 'text_only',
                   index_level_override = 'text_only',
                   parse_status = 'pending',
                   error_msg = '已转为 L2 全文，正在后台提取可用文本层（跳过扫描页识字）',
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(now, Number(r.id))
        }
        enqueueIngestJob(ctx.db, {
          job_type: 'file_reindex',
          space_id: Number(r.space_id),
          rel_path: r.rel_path,
          priority: 10,
          created_by: user.username,
          nowMs: now,
        })
        queued++
        affected++
      }
      for (const r of rest) {
        if (isOcr) {
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET index_level_override = ?, parse_status = 'pending', updated_at = ?
               WHERE id = ?`,
            )
            .run(targetLevel, now, Number(r.id))
        } else {
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET status = 'indexed',
                   effective_index_level = 'text_only',
                   index_level_override = 'text_only',
                   parse_status = 'pending',
                   error_msg = '已转为 L2 全文，等待自动扫描提取可用文本层（跳过扫描页识字）',
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(now, Number(r.id))
        }
        deferred++
        affected++
      }
    }

    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'kb_issues_batch',
        target_type: 'indexed_file',
        target_id: 0,
        summary: `批量处理人工待处理文件：${action}，影响 ${affected} 项，入队 ${queued} 项`,
        snapshot: { action, affected, queued, skipped, deferred, scoped: fileIds.length === 0 ? body?.scope : undefined },
      },
      now,
    )
    ctx.ok({ action, affected, queued, skipped, deferred })
  })

  router.add('POST', '/api/kb/rag-cleanup/run', async (ctx) => {
    const user = requireKbManager(ctx)
    const body = await ctx.readJson<{ spaceId?: number; includeNotExpired?: boolean; async?: boolean }>().catch(
      () => ({} as { spaceId?: number; includeNotExpired?: boolean; async?: boolean }),
    )
    const rawSid = Number(body?.spaceId ?? 0)
    const spaceId = Number.isInteger(rawSid) && rawSid > 0 ? rawSid : undefined
    if (spaceId && !canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const includeNotExpired = body?.includeNotExpired === true
    const targetCount = countOutOfScopeTargets(ctx.db, { spaceId, includeNotExpired, nowMs: ctx.nowMs() })
    const useAsync = body?.async === true || targetCount > 20
    if (useAsync) {
      const launched = startAsyncRagCleanup(ctx.db, {
        spaceId,
        includeNotExpired,
        nowMs: ctx.nowMs(),
        onFinish: (done) => {
          writeAuditLog(
            ctx.db,
            {
              username: user.username,
              action: 'rag_cleanup_run',
              target_type: 'kb_documents',
              target_id: spaceId ?? 0,
              summary: `后台执行超期 RAG 清理：文件 ${done.purgedFiles} 个，清除旧索引 ${done.purgedDocs} 份`,
              snapshot: { ...done, includeNotExpired },
            },
            Date.now(),
          )
        },
      })
      ctx.ok({
        async: true,
        started: launched.started,
        targetCount,
        purgedFiles: launched.progress.purgedFiles,
        purgedDocs: launched.progress.purgedDocs,
        cleanup: launched.progress,
      })
      return
    }
    const res = purgeExpiredOutOfScopeRag(ctx.db, {
      spaceId,
      includeNotExpired,
      nowMs: ctx.nowMs(),
    })
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'rag_cleanup_run',
        target_type: 'kb_documents',
        target_id: spaceId ?? 0,
        summary: `执行超期 RAG 清理：文件 ${res.purgedFiles} 个，清除旧索引 ${res.purgedDocs} 份`,
        snapshot: { ...res, includeNotExpired },
      },
      ctx.nowMs(),
    )
    ctx.ok({ ...res, async: false, cleanup: getRagCleanupProgress() })
  })

  router.add('POST', '/api/kb/rag-cleanup/prune-cache', async (ctx) => {
    const user = requireAdmin(ctx)
    const cleared = pruneOversizedParseCache(ctx.db)
    const dbStats = getDbSpaceStats(ctx.db)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'parse_cache_prune',
        target_type: 'parse_cache',
        target_id: 0,
        summary: `清理存量超大解析缓存 JSON：${cleared} 条`,
        snapshot: { cleared, dbStats },
      },
      ctx.nowMs(),
    )
    ctx.ok({ cleared, dbStats })
  })

  // ==================== 存量挂载文件补提台账（管理员触发，不绕过待确认草稿红线） ====================

  const handleBackfillLedger = async (ctx: ApiContext, forcedSpaceId?: number): Promise<void> => {
    const user = requireAdmin(ctx)
    const body = await ctx
      .readJson<{ spaceId?: number; space_id?: number; limit?: number }>()
      .catch(() => ({} as { spaceId?: number; space_id?: number; limit?: number }))
    const rawSpaceId = forcedSpaceId ?? Number(body?.spaceId ?? body?.space_id ?? 0)
    const hasSpaceId = Number.isInteger(rawSpaceId) && rawSpaceId > 0
    const rawLimit = Number(body?.limit ?? 100)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 100
    const now = ctx.nowMs()

    const targetSpaces = hasSpaceId
      ? (ctx.db
          .prepare(`SELECT * FROM mount_spaces WHERE id = ?`)
          .all(rawSpaceId) as MountSpaceRow[])
      : (ctx.db
          .prepare(`SELECT * FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC`)
          .all() as MountSpaceRow[])

    if (hasSpaceId && targetSpaces.length === 0) {
      throw ctx.fail(404, `挂载空间 #${rawSpaceId} 不存在`)
    }

    let spacesProcessed = 0
    let skippedKbOnlySpaces = 0
    let scanned = 0
    let queued = 0
    let skipped = 0
    let errors = 0
    let remaining = limit

    const markPendingStmt = ctx.db.prepare(
      `UPDATE indexed_files SET parse_status = 'pending', updated_at = ? WHERE id = ?`,
    )
    const activeScanJobStmt = ctx.db.prepare(
      `SELECT id FROM ingest_jobs
       WHERE space_id = ? AND job_type = 'space_scan' AND status IN ('queued', 'running')
       LIMIT 1`,
    )

    const hasL3RuleStmt = ctx.db.prepare(
      `SELECT 1 FROM space_index_rules WHERE space_id = ? AND enabled = 1 AND target_level = 'full_rag' LIMIT 1`,
    )
    for (const space of targetSpaces) {
      const spaceId = Number(space.id)
      const isL3Eligible =
        String(space.index_mode ?? 'text_only') === 'full_rag' || Boolean(hasL3RuleStmt.get(spaceId))
      if (!isL3Eligible) {
        skippedKbOnlySpaces++
        continue
      }
      if (Number(space.enabled) !== 1) continue
      spacesProcessed++
      if (remaining <= 0) continue

      const compiled = compileSpaceRules(loadSpaceIndexRules(ctx.db, spaceId))
      const policySpace = toPolicySpaceInput(space, undefined, ctx.db)
      const tagMap = loadDetailedTagMapForSpace(ctx.db, spaceId)
      const ragIgnoreRules = loadRagIgnoreSafe(space.host_mount_path)
      const files = ctx.db
        .prepare(
          `SELECT id, rel_path, file_ext, file_size, index_level_override
           FROM indexed_files
           WHERE space_id = ? AND status IN ('indexed', 'ocr_capped')
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`,
        )
        .all(spaceId, remaining) as Array<{
        id: number
        rel_path: string
        file_ext: string
        file_size?: number
        index_level_override?: string | null
      }>

      let spaceQueued = 0
      const tx = ctx.db.transaction(() => {
        for (const f of files) {
          scanned++
          const policy = resolveIndexPolicy(
            {
              relPath: f.rel_path,
              fileExt: f.file_ext,
              fileSize: Number(f.file_size ?? 0),
              indexLevelOverride: f.index_level_override ?? null,
              tagCodes: resolveTagCodesFromMap(tagMap, f.rel_path, f.file_ext),
            },
            policySpace,
            compiled,
            ragIgnoreRules,
          )
          if (!policy.allowLedgerExtract) {
            skipped++
            continue
          }
          markPendingStmt.run(now, Number(f.id))
          queued++
          spaceQueued++
          remaining--
        }
      })
      tx()

      if (spaceQueued > 0 && String(space.host_mount_path ?? '').trim()) {
        try {
          if (!activeScanJobStmt.get(spaceId)) {
            enqueueIngestJob(ctx.db, {
              job_type: 'space_scan',
              space_id: spaceId,
              department_id: (space as any).department_id ?? null,
              ingest_mode: String(space.ingest_mode ?? 'kb_only'),
              created_by: user.username,
              priority: 10,
              nowMs: now,
            })
          }
        } catch {
          errors++
        }
      }
    }

    const message =
      spacesProcessed === 0
        ? `未找到开启「L3 智能识字与入账」的挂载空间；已跳过 ${skippedKbOnlySpaces} 个非 L3 空间。请先在空间设置中将默认级别切换为 L3 智能识字与入账（或配置 L3 目录规则）。`
        : `已扫描 ${scanned} 个文件，标记 ${queued} 个文件待重提并排队扫描任务；跳过 ${skipped} 个不满足台账策略的文件（另跳过 ${skippedKbOnlySpaces} 个非 L3 空间）。提取结果将按系统设置进入待确认草稿箱或自动入账。`

    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'ledger_backfill_triggered',
        target_type: 'mount_space',
        target_id: hasSpaceId ? String(rawSpaceId) : 'all',
        summary: message,
        snapshot: { spacesProcessed, skippedKbOnlySpaces, scanned, queued, skipped, errors, limit },
      },
      now,
    )

    ctx.ok({
      ok: true,
      spacesProcessed,
      skippedKbOnlySpaces,
      scanned,
      queued,
      extracted: 0,
      skipped,
      errors,
      message,
    })
  }

  router.add('POST', '/api/spaces/backfill-ledger', async (ctx) => {
    await handleBackfillLedger(ctx)
  })

  router.add('POST', '/api/spaces/:id/backfill-ledger', async (ctx) => {
    const id = parseId(ctx)
    await handleBackfillLedger(ctx, id)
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
      let skippedReason = ''
      if (Number(space.enabled) !== 1) skippedReason = '该空间当前已停用，请先启用后再同步'
      else if (!String(space.host_mount_path ?? '').trim()) skippedReason = '该空间未配置本地只读挂载路径，无法执行目录扫描'
      ctx.ok({ spaceId: id, spaceName: space.name, ...result, ...(skippedReason ? { skippedReason } : {}) })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '扫描空间失败'))
    }
  })

  // PM-7 Explorer 视图：SQL 一级文件夹聚合 + 分页 + 当前页文档批量关联（严格空间权限校验）
  router.add('GET', '/api/spaces/:id/tree', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    let dirPath: string
    try {
      dirPath = normalizeTreePath(ctx.query.get('path'))
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '路径非法'))
    }
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
    const rawOffset = Number(ctx.query.get('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0

    const prefix = dirPath ? `${dirPath}/` : ''
    const escapedPrefix = prefix.replace(/[\\%_]/g, '\\$&')
    const startPos = prefix.length + 1
    const baseWhere = prefix
      ? `space_id = ? AND rel_path LIKE ? ESCAPE '\\' AND substr(rel_path, ?) != ''`
      : `space_id = ? AND rel_path != ''`
    const baseParams: Array<number | string> = prefix ? [id, `${escapedPrefix}%`, startPos] : [id]

    // SQL 侧直接拆分一级子目录名与直属文件，避免把十万行 indexed_files 拉进 JS 内存
    const dirTotalRow = ctx.db
      .prepare(
        `SELECT COUNT(DISTINCT substr(substr(rel_path, ?), 1, instr(substr(rel_path, ?), '/') - 1)) AS c
           FROM indexed_files
          WHERE ${baseWhere} AND instr(substr(rel_path, ?), '/') > 0`,
      )
      .get(startPos, startPos, ...baseParams, startPos) as { c?: number } | undefined
    const fileTotalRow = ctx.db
      .prepare(
        `SELECT COUNT(*) AS c FROM indexed_files
          WHERE ${baseWhere} AND instr(substr(rel_path, ?), '/') = 0`,
      )
      .get(...baseParams, startPos) as { c?: number } | undefined
    const dirTotal = Number(dirTotalRow?.c ?? 0)
    const fileTotal = Number(fileTotalRow?.c ?? 0)
    const total = dirTotal + fileTotal

    const dirRows =
      offset < dirTotal
        ? (ctx.db
            .prepare(
              `SELECT DISTINCT substr(substr(rel_path, ?), 1, instr(substr(rel_path, ?), '/') - 1) AS dir_name
                 FROM indexed_files
                WHERE ${baseWhere} AND instr(substr(rel_path, ?), '/') > 0
                ORDER BY dir_name ASC
                LIMIT ? OFFSET ?`,
            )
            .all(startPos, startPos, ...baseParams, startPos, limit, offset) as Array<{ dir_name: string }>)
        : []

    const spaceRules = loadSpaceIndexRules(ctx.db, id)
    const compiledRules = compileSpaceRules(spaceRules)
    const policySpace = toPolicySpaceInput(space, undefined, ctx.db)
    const cleanupPolicy = readRagCleanupPolicy(ctx.db)
    const nowMs = ctx.nowMs()
    const directRuleByDir = new Map<string, SpaceIndexRuleRow>()
    for (const r of spaceRules) {
      const pat = normRuleDir(r.path_pattern)
      if (pat && !directRuleByDir.has(pat)) directRuleByDir.set(pat, r)
    }

    const dirs = dirRows
      .filter((r) => Boolean(r.dir_name))
      .map((r) => {
        const dirName = String(r.dir_name)
        const childPath = dirPath ? `${dirPath}/${dirName}` : dirName
        const directRule = directRuleByDir.get(childPath) ?? null
        const resolved = resolveIndexPolicy(
          { relPath: `${childPath}/__folder__`, fileExt: '', tagCodes: [] },
          policySpace,
          compiledRules,
          null,
        )
        const effectiveLevel = directRule ? (normalizeIndexLevel(directRule.target_level) ?? resolved.level) : resolved.level
        const ruleSource = directRule ? 'direct' : resolved.matchedRuleSource === 'space_rule' ? 'parent' : 'space_default'
        return {
          name: dirName,
          relPath: childPath,
          path: childPath,
          type: 'dir',
          kind: 'dir',
          hasChildren: true,
          effective_level: effectiveLevel,
          rule_source: ruleSource,
          allow_ocr: directRule ? Number(directRule.allow_ocr) === 1 : resolved.allowOcr,
          allow_ledger: directRule ? Number(directRule.allow_ledger) === 1 : resolved.allowLedgerExtract,
          context_note: directRule ? String(directRule.context_note ?? '') : resolved.contextNote,
          direct_rule: directRule
            ? {
                id: Number(directRule.id),
                target_level: directRule.target_level,
                allow_ocr: Number(directRule.allow_ocr),
                allow_ledger: Number(directRule.allow_ledger) === 1,
                context_note: String(directRule.context_note ?? ''),
              }
            : null,
        }
      })

    const fileBudget = Math.max(0, limit - dirs.length)
    const fileOffset = Math.max(0, offset - dirTotal)
    const rows =
      fileBudget > 0
        ? (ctx.db
            .prepare(
              `SELECT id, rel_path, file_ext, file_size, mtime_ms, status, error_msg, content_hash,
                      index_level_override, effective_index_level, parse_status,
                      out_of_scope_since, out_of_scope_prev_level
                 FROM indexed_files
                WHERE ${baseWhere} AND instr(substr(rel_path, ?), '/') = 0
                ORDER BY rel_path ASC
                LIMIT ? OFFSET ?`,
            )
            .all(...baseParams, startPos, fileBudget, fileOffset) as IndexedFileRow[])
        : []

    // 仅批量查询当前页直属文件对应的 kb_documents，绝不拉取整空间文档表
    const docByIndexedId = new Map<number, any>()
    const docByPath = new Map<string, any>()
    if (rows.length > 0) {
      const fIds = rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0)
      const relPaths = rows.map((r) => String(r.rel_path ?? '')).filter(Boolean)
      const conds: string[] = []
      const docParams: Array<number | string> = [id]
      if (fIds.length > 0) {
        conds.push(`indexed_file_id IN (${fIds.map(() => '?').join(', ')})`)
        docParams.push(...fIds)
      }
      if (relPaths.length > 0) {
        conds.push(`source_path IN (${relPaths.map(() => '?').join(', ')})`)
        docParams.push(...relPaths)
      }
      if (conds.length > 0) {
        const docs = ctx.db
          .prepare(
            `SELECT id, indexed_file_id, source_path, title, category,
                    version_group_id, version_label, is_latest
               FROM kb_documents
              WHERE space_id = ? AND (${conds.join(' OR ')})
              ORDER BY is_latest DESC, id DESC`,
          )
          .all(...docParams) as Array<any>
        for (const doc of docs) {
          if (doc.indexed_file_id !== null && doc.indexed_file_id !== undefined) {
            const key = Number(doc.indexed_file_id)
            if (!docByIndexedId.has(key)) docByIndexedId.set(key, doc)
          }
          const sp = String(doc.source_path ?? '')
          if (sp && !docByPath.has(sp)) docByPath.set(sp, doc)
        }
      }
    }

    const files = rows.map((row) => {
      const rel = String(row.rel_path ?? '')
      const doc = (row.id ? docByIndexedId.get(Number(row.id)) : undefined) ?? docByPath.get(rel)
      const name = rel.split('/').pop() ?? rel
      return {
        name,
        relPath: rel,
        path: rel,
        type: 'file',
        kind: 'file',
        id: Number(row.id),
        file_id: Number(row.id),
        file_ext: row.file_ext,
        ext: row.file_ext,
        size: Number(row.file_size),
        file_size: Number(row.file_size),
        mtime_ms: Number(row.mtime_ms),
        status: row.status,
        index_level_override: row.index_level_override ?? null,
        effective_index_level: row.effective_index_level ?? 'meta_only',
        parse_status: row.parse_status ?? 'pending',
        out_of_scope_since: Number(row.out_of_scope_since ?? 0),
        out_of_scope_prev_level: String(row.out_of_scope_prev_level ?? ''),
        cleanup_days_left: computeCleanupDaysLeft(row, cleanupPolicy, nowMs),
        error_msg: row.error_msg,
        content_hash: row.content_hash,
        doc_id: doc ? Number(doc.id) : null,
        title: doc?.title ?? name,
        category: doc?.category ?? '',
        version_group_id: doc?.version_group_id ?? '',
        version_label: doc?.version_label ?? '',
        is_latest: doc?.is_latest !== undefined ? Number(doc.is_latest) === 1 : true,
        source_ref: `nas:${id}:${rel}`,
      }
    })
    ctx.ok({
      spaceId: id,
      path: dirPath,
      dirs,
      files,
      items: [...dirs, ...files],
      total,
      hasMore: offset + dirs.length + files.length < total,
      limit,
      offset,
      space_policy: {
        index_mode: String(space.index_mode ?? 'text_only'),
        auto_promote_by_tag: Number(space.auto_promote_by_tag ?? 1),
        allow_image_ocr: Number(space.allow_image_ocr ?? 0),
      },
      cleanup_policy: cleanupPolicy,
    })
  })

  router.add('GET', '/api/spaces/:id/files', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const status = (ctx.query.get('status') ?? '').trim()
    if (status && !FILE_STATUSES.includes(status)) throw ctx.fail(400, '无效的文件索引状态')
    const level = (ctx.query.get('level') ?? '').trim().toLowerCase()
    const q = (ctx.query.get('q') ?? '').trim()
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
    if (level === 'meta_only' || level === 'text_only' || level === 'full_rag') {
      conditions.push('effective_index_level = ?')
      params.push(level)
    } else if (level === 'overridden') {
      conditions.push('index_level_override IS NOT NULL')
    } else if (level === 'pending') {
      conditions.push(`parse_status = 'pending'`)
    }
    if (q) {
      const escaped = `%${q.replace(/[\\%_]/g, '\\$&')}%`
      conditions.push(`(rel_path LIKE ? ESCAPE '\\' OR error_msg LIKE ? ESCAPE '\\')`)
      params.push(escaped, escaped)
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

    // 批量关联当前页的 kb_documents 与宽限期剩余天数
    const docByIndexedId = new Map<number, { id: number; title: string; category: string; chunk_count: number }>()
    const docByPath = new Map<string, { id: number; title: string; category: string; chunk_count: number }>()
    if (rows.length > 0) {
      const fIds = rows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0)
      const relPaths = rows.map((r) => String(r.rel_path ?? '')).filter(Boolean)
      const conds: string[] = []
      const docParams: Array<number | string> = [id]
      if (fIds.length > 0) {
        conds.push(`indexed_file_id IN (${fIds.map(() => '?').join(', ')})`)
        docParams.push(...fIds)
      }
      if (relPaths.length > 0) {
        conds.push(`source_path IN (${relPaths.map(() => '?').join(', ')})`)
        docParams.push(...relPaths)
      }
      if (conds.length > 0) {
        const docs = ctx.db
          .prepare(
            `SELECT id, indexed_file_id, source_path, title, category, chunk_count, is_latest
             FROM kb_documents
             WHERE space_id = ? AND (${conds.join(' OR ')})
             ORDER BY is_latest DESC, id DESC`,
          )
          .all(...docParams) as Array<any>
        for (const doc of docs) {
          const item = {
            id: Number(doc.id),
            title: String(doc.title ?? ''),
            category: String(doc.category ?? ''),
            chunk_count: Number(doc.chunk_count ?? 0),
          }
          if (doc.indexed_file_id !== null && doc.indexed_file_id !== undefined) {
            const key = Number(doc.indexed_file_id)
            if (!docByIndexedId.has(key)) docByIndexedId.set(key, item)
          }
          const sp = String(doc.source_path ?? '')
          if (sp && !docByPath.has(sp)) docByPath.set(sp, item)
        }
      }
    }

    const cleanupPolicy = readRagCleanupPolicy(ctx.db)
    const nowMs = ctx.nowMs()
    const enriched = rows.map((r) => {
      const rel = String(r.rel_path ?? '')
      const doc = (r.id ? docByIndexedId.get(Number(r.id)) : undefined) ?? docByPath.get(rel)
      return {
        ...r,
        doc_id: doc ? doc.id : null,
        doc_title: doc ? doc.title : '',
        doc_category: doc ? doc.category : '',
        chunk_count: doc ? doc.chunk_count : 0,
        cleanup_days_left: computeCleanupDaysLeft(r, cleanupPolicy, nowMs),
        source_ref: `nas:${id}:${rel}`,
      }
    })
    const progress = getScanProgress()
    ctx.ok({
      files: enriched,
      items: enriched,
      total: Number(totalRow?.c ?? 0),
      limit,
      offset,
      progress,
      scanProgress: progress,
    })
  })

  // 批量文件索引级别调整（最多 500 个 ID）
  router.add('POST', '/api/spaces/:id/files/batch-level', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const body = await ctx.readJson<{ fileIds?: unknown; level?: string | null }>()
    const rawIds = Array.isArray(body?.fileIds) ? body.fileIds : []
    const fileIds = Array.from(
      new Set(rawIds.map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0)),
    ).slice(0, 500)
    if (fileIds.length === 0) throw ctx.fail(400, '请至少选择 1 个文件')

    let nextLevel: IndexLevel | null = null
    if (body?.level !== undefined && body?.level !== null && String(body.level).trim() !== '') {
      const normalized = normalizeIndexLevel(body.level)
      if (!normalized) {
        throw ctx.fail(400, '目标级别只能为 ignore、meta_only、text_only、full_rag 或 null')
      }
      nextLevel = normalized
    }

    const placeholders = fileIds.map(() => '?').join(', ')
    const rows = ctx.db
      .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND id IN (${placeholders})`)
      .all(id, ...fileIds) as IndexedFileRow[]
    const now = ctx.nowMs()
    const spaceCanScan = Number(space.enabled) === 1 && String(space.host_mount_path ?? '').trim().length > 0
    const compiled = nextLevel === null ? compileSpaceRules(loadSpaceIndexRules(ctx.db, id)) : []
    const policySpace = toPolicySpaceInput(space, undefined, ctx.db)
    const tagMap = nextLevel === null ? loadDetailedTagMapForSpace(ctx.db, id) : null
    const ragIgnoreRules = nextLevel === null ? loadRagIgnoreSafe(space.host_mount_path) : null

    let affected = 0
    let paused = 0
    let restored = 0
    let queued = 0
    const needReindexPaths: Array<{ relPath: string; contentHash: string }> = []

    const docIdsStmt = ctx.db.prepare(
      `SELECT id FROM kb_documents
       WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`,
    )

    for (const r of rows) {
      const fid = Number(r.id)
      const rel = String(r.rel_path ?? '')
      let targetEffective: IndexLevel
      if (nextLevel !== null) {
        targetEffective = nextLevel
      } else {
        targetEffective = resolveIndexPolicy(
          {
            relPath: rel,
            fileExt: r.file_ext,
            fileSize: Number(r.file_size ?? 0),
            indexLevelOverride: null,
            tagCodes: resolveTagCodesFromMap(tagMap, rel, r.file_ext),
          },
          policySpace,
          compiled,
          ragIgnoreRules,
        ).level
      }
      affected++
      if (targetEffective === 'ignore') {
        const docs = docIdsStmt.all(fid, id, rel) as Array<{ id: number }>
        for (const d of docs) deleteDocument(ctx.db, Number(d.id))
        ctx.db.prepare(`DELETE FROM indexed_files WHERE id = ? AND space_id = ?`).run(fid, id)
        continue
      }
      if (targetEffective === 'meta_only') {
        markFileOutOfScope(ctx.db, {
          indexedFileId: fid,
          spaceId: id,
          relPath: rel,
          prevLevel: r.effective_index_level,
          nowMs: now,
        })
        ctx.db
          .prepare(
            `UPDATE indexed_files
             SET status = 'skipped', index_level_override = ?, effective_index_level = 'meta_only',
                 parse_status = 'meta_only', error_msg = ?, updated_at = ?
             WHERE id = ? AND space_id = ?`,
          )
          .run(
            nextLevel,
            nextLevel === 'meta_only' ? '已手动设为仅文件索引（L1），保留文件搜索' : '',
            now,
            fid,
            id,
          )
        paused++
        continue
      }
      if (
        Number(r.out_of_scope_since ?? 0) > 0 &&
        (targetEffective === 'text_only' || r.out_of_scope_prev_level === 'full_rag')
      ) {
        const n = restoreFileInScope(ctx.db, { indexedFileId: fid, spaceId: id, relPath: rel })
        if (n > 0) {
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET status = 'indexed', index_level_override = ?, effective_index_level = ?,
                   parse_status = ?, error_msg = '', updated_at = ?
               WHERE id = ? AND space_id = ?`,
            )
            .run(
              nextLevel,
              targetEffective,
              targetEffective === 'full_rag' ? 'indexed_l3' : 'indexed_l2',
              now,
              fid,
              id,
            )
          restored++
          continue
        }
      }
      ctx.db
        .prepare(
          `UPDATE indexed_files
           SET index_level_override = ?, parse_status = 'pending', updated_at = ?
           WHERE id = ? AND space_id = ?`,
        )
        .run(nextLevel, now, fid, id)
      if (targetEffective === 'full_rag' && r.content_hash) {
        ctx.db.prepare(`DELETE FROM parse_cache WHERE content_hash = ?`).run(r.content_hash)
      }
      needReindexPaths.push({ relPath: rel, contentHash: String(r.content_hash ?? '') })
    }

    if (spaceCanScan && needReindexPaths.length > 0) {
      const perFile = needReindexPaths.slice(0, 50)
      for (const item of perFile) {
        const existsJob = ctx.db
          .prepare(
            `SELECT id FROM ingest_jobs
             WHERE space_id = ? AND rel_path = ? AND job_type = 'file_reindex'
               AND status IN ('queued', 'running')
             LIMIT 1`,
          )
          .get(id, item.relPath)
        if (!existsJob) {
          enqueueIngestJob(ctx.db, {
            job_type: 'file_reindex',
            space_id: id,
            department_id: space.department_id ?? null,
            rel_path: item.relPath,
            ingest_mode: space.ingest_mode,
            created_by: user.username,
            priority: 12,
            nowMs: now,
          })
          queued++
        }
      }
      if (needReindexPaths.length > 50) {
        const existsScan = ctx.db
          .prepare(
            `SELECT id FROM ingest_jobs
             WHERE space_id = ? AND job_type = 'space_scan' AND status IN ('queued', 'running')
             LIMIT 1`,
          )
          .get(id)
        if (!existsScan) {
          enqueueIngestJob(ctx.db, {
            job_type: 'space_scan',
            space_id: id,
            ingest_mode: space.ingest_mode,
            created_by: user.username,
            priority: 10,
            nowMs: now,
          })
        }
      }
    }

    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'file_batch_level',
        target_type: 'mount_space',
        target_id: id,
        summary: `批量调整文件索引级别：空间 #${id}，共 ${affected} 项 -> ${nextLevel ?? '恢复默认'}`,
        snapshot: { space_id: id, fileIds, level: nextLevel, affected, paused, restored, queued },
      },
      now,
    )
    ctx.ok({ affected, paused, restored, queued, level: nextLevel })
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

    const body = await ctx.readJson<{ maxOcrPages?: number }>().catch(() => ({} as { maxOcrPages?: number }))
    const rawCap = Number(body?.maxOcrPages)
    const maxOcrPages = Number.isFinite(rawCap) && rawCap > 0
      ? Math.max(1, Math.min(500, Math.floor(rawCap)))
      : 200

    const callback = buildNasCallback(ctx)
    const baseParserOptions = buildParserOptions(ctx) ?? {}
    // 单文件手动识字：显式放宽本文件识字页数上限并临时豁免每日预算（dailyOcrBudget=0 表示不限）
    const parserOptions = {
      ...baseParserOptions,
      maxOcrPagesPerFile: maxOcrPages,
      dailyOcrBudget: 0,
    }
    try {
      const result = await scanSpace(ctx.db, id, {
        onlyRelPath: row.rel_path,
        ...(callback ? { onLedgerCandidate: callback } : {}),
        parserOptions,
      })
      const updated = ctx.db
        .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
        .get(id, row.rel_path) as IndexedFileRow | undefined
      ctx.ok({
        reindexed: true,
        fileId,
        rel_path: row.rel_path,
        spaceId: id,
        maxOcrPages,
        status: updated?.status ?? 'missing',
        error_msg: updated?.error_msg ?? '',
        ocr_pages_used: Number(updated?.ocr_pages_used ?? 0),
        file: updated ?? null,
        scan: result,
      })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '单文件重新索引失败'))
    }
  })

  router.add('POST', '/api/spaces/:id/files/:fileId/override-level', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const fileId = parseId(ctx, 'fileId')
    const space = loadSpace(ctx, id)
    if (!canAccessSpace(ctx.db, user, id)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const row = ctx.db
      .prepare(`SELECT * FROM indexed_files WHERE id = ? AND space_id = ?`)
      .get(fileId, id) as IndexedFileRow | undefined
    if (!row) throw ctx.fail(404, `文件索引 #${fileId} 不存在`)

    const body = await ctx.readJson<{
      level?: string | null
      forceOcr?: boolean
      maxOcrPages?: number
      reindex?: boolean
    }>().catch(() => ({} as { level?: string | null; forceOcr?: boolean; maxOcrPages?: number; reindex?: boolean }))

    let nextOverride: IndexLevel | null = null
    if (body?.level !== undefined && body?.level !== null && String(body.level).trim() !== '') {
      const normalized = normalizeIndexLevel(body.level)
      if (!normalized) {
        throw ctx.fail(400, '目标级别只能为 ignore、meta_only、text_only、full_rag 或 null')
      }
      nextOverride = normalized
    }
    const forceOcr = body?.forceOcr === true
    if (forceOcr && nextOverride === null) nextOverride = 'full_rag'
    const shouldReindex = body?.reindex !== false
    const now = ctx.nowMs()
    const tagCodes = resolveFileTagCodes(ctx.db, id, row.rel_path, row.file_ext)
    const ragIgnoreRules = loadRagIgnoreSafe(space.host_mount_path)
    const compiledRules = compileSpaceRules(loadSpaceIndexRules(ctx.db, id))
    const policySpace = toPolicySpaceInput(space, undefined, ctx.db)

    if (nextOverride === 'ignore') {
      const docRows = ctx.db
        .prepare(
          `SELECT id FROM kb_documents WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`,
        )
        .all(fileId, id, row.rel_path) as Array<{ id: number }>
      for (const doc of docRows) deleteDocument(ctx.db, Number(doc.id))
      ctx.db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(fileId)
      ctx.ok({ overridden: true, applied: true, fileId, spaceId: id, level: 'ignore', file: null })
      return
    }

    if (nextOverride === 'meta_only') {
      const paused = markFileOutOfScope(ctx.db, {
        indexedFileId: fileId,
        spaceId: id,
        relPath: row.rel_path,
        prevLevel: row.effective_index_level,
        nowMs: now,
      })
      ctx.db
        .prepare(
          `UPDATE indexed_files
           SET status = 'skipped', index_level_override = 'meta_only', effective_index_level = 'meta_only',
               parse_status = 'meta_only', error_msg = '已手动设为仅文件索引（L1），保留文件搜索', updated_at = ?
           WHERE id = ? AND space_id = ?`,
        )
        .run(now, fileId, id)
      const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
      const cleanupPolicy = readRagCleanupPolicy(ctx.db)
      writeAuditLog(ctx.db, {
        username: user.username,
        action: 'file_override_level',
        target_type: 'indexed_file',
        target_id: fileId,
        summary: `单文件移出问答（L1 保留宽限期）：${row.rel_path}`,
        snapshot: { space_id: id, rel_path: row.rel_path, level: 'meta_only', paused },
      }, now)
      ctx.ok({
        overridden: true,
        applied: true,
        fileId,
        spaceId: id,
        rel_path: row.rel_path,
        level: 'meta_only',
        effective_index_level: 'meta_only',
        parse_status: 'meta_only',
        status: refreshed?.status ?? 'skipped',
        cleanup_days_left: refreshed ? computeCleanupDaysLeft(refreshed, cleanupPolicy, now) : null,
        error_msg: refreshed?.error_msg ?? '',
        file: refreshed ?? null,
      })
      return
    }

    const targetPolicy = resolveIndexPolicy(
      {
        relPath: row.rel_path,
        fileExt: row.file_ext,
        fileSize: Number(row.file_size ?? 0),
        indexLevelOverride: nextOverride,
        tagCodes,
      },
      policySpace,
      compiledRules,
      ragIgnoreRules,
    )

    if (nextOverride === null) {
      if (targetPolicy.level === 'ignore') {
        const docRows = ctx.db
          .prepare(
            `SELECT id FROM kb_documents WHERE indexed_file_id = ? OR (space_id = ? AND source_path = ?)`,
          )
          .all(fileId, id, row.rel_path) as Array<{ id: number }>
        for (const doc of docRows) deleteDocument(ctx.db, Number(doc.id))
        ctx.db.prepare(`DELETE FROM indexed_files WHERE id = ?`).run(fileId)
        ctx.ok({
          overridden: true,
          applied: true,
          fileId,
          spaceId: id,
          rel_path: row.rel_path,
          level: null,
          effective_index_level: 'ignore',
          file: null,
        })
        return
      }
      if (targetPolicy.level === 'meta_only') {
        markFileOutOfScope(ctx.db, {
          indexedFileId: fileId,
          spaceId: id,
          relPath: row.rel_path,
          prevLevel: row.effective_index_level,
          nowMs: now,
        })
        ctx.db
          .prepare(
            `UPDATE indexed_files
             SET index_level_override = NULL, status = 'skipped', effective_index_level = 'meta_only',
                 parse_status = 'meta_only', error_msg = '', updated_at = ?
             WHERE id = ? AND space_id = ?`,
          )
          .run(now, fileId, id)
        const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
        const cleanupPolicy = readRagCleanupPolicy(ctx.db)
        ctx.ok({
          overridden: true,
          applied: true,
          fileId,
          spaceId: id,
          rel_path: row.rel_path,
          level: null,
          effective_index_level: 'meta_only',
          parse_status: 'meta_only',
          status: 'skipped',
          cleanup_days_left: refreshed ? computeCleanupDaysLeft(refreshed, cleanupPolicy, now) : null,
          error_msg: refreshed?.error_msg ?? '',
          file: refreshed ?? null,
        })
        return
      }
      if (
        Number(row.out_of_scope_since ?? 0) > 0 &&
        (targetPolicy.level === 'text_only' || row.out_of_scope_prev_level === 'full_rag')
      ) {
        const restored = restoreFileInScope(ctx.db, { indexedFileId: fileId, spaceId: id, relPath: row.rel_path })
        if (restored > 0) {
          const ps = targetPolicy.level === 'full_rag' ? 'indexed_l3' : 'indexed_l2'
          ctx.db
            .prepare(
              `UPDATE indexed_files
               SET index_level_override = NULL, effective_index_level = ?, parse_status = ?,
                   status = 'indexed', error_msg = '', updated_at = ?
               WHERE id = ? AND space_id = ?`,
            )
            .run(targetPolicy.level, ps, now, fileId, id)
          const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
          ctx.ok({
            overridden: true,
            applied: true,
            restored: true,
            fileId,
            spaceId: id,
            rel_path: row.rel_path,
            level: null,
            effective_index_level: targetPolicy.level,
            parse_status: ps,
            status: 'indexed',
            error_msg: '',
            file: refreshed ?? null,
          })
          return
        }
      }
    }

    if (
      !forceOcr &&
      nextOverride !== null &&
      Number(row.out_of_scope_since ?? 0) > 0 &&
      (nextOverride === 'text_only' || (nextOverride === 'full_rag' && row.out_of_scope_prev_level === 'full_rag'))
    ) {
      const restored = restoreFileInScope(ctx.db, { indexedFileId: fileId, spaceId: id, relPath: row.rel_path })
      if (restored > 0) {
        const ps = nextOverride === 'full_rag' ? 'indexed_l3' : 'indexed_l2'
        ctx.db
          .prepare(
            `UPDATE indexed_files SET index_level_override = ?, effective_index_level = ?, parse_status = ?, status = 'indexed', error_msg = '', updated_at = ? WHERE id = ? AND space_id = ?`,
          )
          .run(nextOverride, nextOverride, ps, now, fileId, id)
        const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
        ctx.ok({
          overridden: true,
          applied: true,
          fileId,
          spaceId: id,
          rel_path: row.rel_path,
          level: nextOverride,
          effective_index_level: nextOverride,
          parse_status: ps,
          status: 'indexed',
          restored: true,
          error_msg: '',
          file: refreshed ?? null,
        })
        return
      }
    }

    const expectedLevel = nextOverride ?? targetPolicy.level
    ctx.db
      .prepare(
        `UPDATE indexed_files SET index_level_override = ?, parse_status = 'pending', updated_at = ?
         WHERE id = ? AND space_id = ?`,
      )
      .run(nextOverride, now, fileId, id)

    if (!shouldReindex) {
      const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
      ctx.ok({ overridden: true, applied: false, fileId, spaceId: id, level: nextOverride, file: refreshed ?? null })
      return
    }

    if (Number(space.enabled) !== 1 || !String(space.host_mount_path ?? '').trim()) {
      const refreshed = ctx.db.prepare(`SELECT * FROM indexed_files WHERE id = ?`).get(fileId) as IndexedFileRow | undefined
      ctx.ok({
        overridden: true,
        savedOnly: true,
        applied: false,
        fileId,
        spaceId: id,
        rel_path: row.rel_path,
        level: nextOverride,
        effective_index_level: expectedLevel,
        parse_status: 'pending',
        notice: '索引级别已保存；当前空间未启用或未配置本地挂载路径，启用同步后将自动生效',
        file: refreshed ?? null,
      })
      return
    }

    if (row.content_hash && (nextOverride === 'full_rag' || forceOcr)) {
      ctx.db.prepare(`DELETE FROM parse_cache WHERE content_hash = ?`).run(row.content_hash)
    }

    const rawCap = Number(body?.maxOcrPages)
    const maxOcrPages = Number.isFinite(rawCap) && rawCap > 0
      ? Math.max(1, Math.min(500, Math.floor(rawCap)))
      : 200
    const callback = buildNasCallback(ctx)
    const baseParserOptions = buildParserOptions(ctx) ?? {}
    const parserOptions: Partial<ParseOptions> =
      forceOcr || expectedLevel === 'full_rag'
        ? { ...baseParserOptions, maxOcrPagesPerFile: maxOcrPages, dailyOcrBudget: 0 }
        : baseParserOptions

    try {
      const result = await scanSpace(ctx.db, id, {
        onlyRelPath: row.rel_path,
        ...(callback ? { onLedgerCandidate: callback } : {}),
        parserOptions,
      })
      const updated = ctx.db
        .prepare(`SELECT * FROM indexed_files WHERE space_id = ? AND rel_path = ?`)
        .get(id, row.rel_path) as IndexedFileRow | undefined
      const applied = Boolean(
        updated && updated.status !== 'error' && updated.effective_index_level === expectedLevel,
      )
      const notice = applied
        ? ''
        : String(updated?.error_msg || '文件未在挂载目录中找到或超出自动解析限制，已回退为仅文件索引')
      writeAuditLog(ctx.db, {
        username: user.username,
        action: 'file_override_level',
        target_type: 'indexed_file',
        target_id: fileId,
        summary: `单文件级别覆写：${row.rel_path} -> ${nextOverride ?? '默认'}`,
        snapshot: { space_id: id, rel_path: row.rel_path, level: nextOverride, forceOcr, applied },
      })
      ctx.ok({
        overridden: true,
        applied,
        notice,
        fileId,
        spaceId: id,
        rel_path: row.rel_path,
        level: nextOverride,
        effective_index_level: updated?.effective_index_level ?? 'meta_only',
        parse_status: updated?.parse_status ?? 'meta_only',
        status: updated?.status ?? 'missing',
        error_msg: updated?.error_msg ?? '',
        file: updated ?? null,
        scan: result,
      })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '单文件覆写并重索引失败'))
    }
  })

  // ==================== 企业级知识库全局健康与资产总览 ====================

  router.add('GET', '/api/kb/overview', async (ctx) => {
    const user = ctx.requireUser()
    const allowedSpaceIds = getSpaceScope(ctx.db, user)
    const allowedDeptIds =
      Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
        ? null
        : getAccessibleDepartmentIds(ctx.db, user)

    const empty = {
      spaces: { total: 0, enabled: 0 },
      files: {
        total: 0,
        l1: 0,
        l2: 0,
        l3: 0,
        pending: 0,
        overridden: 0,
        issues: 0,
        errors: 0,
        outOfScope: 0,
      },
      docs: {
        total: 0,
        active: 0,
        disabled: 0,
        nas: 0,
        web: 0,
        upload: 0,
        categories: [] as Array<{ category: string; count: number }>,
      },
      chunks: { total: 0, embedded: 0 },
    }
    if (allowedSpaceIds.length === 0) {
      ctx.ok(empty)
      return
    }
    const spacePh = allowedSpaceIds.map(() => '?').join(', ')
    const spaceAgg = ctx.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled
         FROM mount_spaces WHERE id IN (${spacePh})`,
      )
      .get(...allowedSpaceIds) as { total?: number; enabled?: number } | undefined

    const fileAgg = ctx.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN effective_index_level = 'meta_only' THEN 1 ELSE 0 END) AS l1,
                SUM(CASE WHEN effective_index_level = 'text_only' THEN 1 ELSE 0 END) AS l2,
                SUM(CASE WHEN effective_index_level = 'full_rag' THEN 1 ELSE 0 END) AS l3,
                SUM(CASE WHEN parse_status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN index_level_override IS NOT NULL THEN 1 ELSE 0 END) AS overridden,
                SUM(CASE WHEN status IN ('ocr_capped', 'encrypted_skipped') THEN 1 ELSE 0 END) AS issues,
                SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
                SUM(CASE WHEN out_of_scope_since > 0 THEN 1 ELSE 0 END) AS outOfScope
         FROM indexed_files WHERE space_id IN (${spacePh})`,
      )
      .get(...allowedSpaceIds) as Record<string, number> | undefined

    const docWhere = [`d.is_latest = 1`, `d.space_id IN (${spacePh})`]
    const docParams: Array<number> = [...allowedSpaceIds]
    if (allowedDeptIds !== null) {
      if (allowedDeptIds.length === 0) {
        docWhere.push(`d.department_id IS NULL`)
      } else {
        docWhere.push(
          `(d.department_id IS NULL OR d.department_id IN (${allowedDeptIds.map(() => '?').join(', ')}))`,
        )
        docParams.push(...allowedDeptIds)
      }
    }
    const docWhereSql = docWhere.join(' AND ')

    const docAgg = ctx.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN d.enabled = 1 THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN d.enabled = 0 THEN 1 ELSE 0 END) AS disabled,
                SUM(CASE WHEN d.doc_source = 'nas' OR d.indexed_file_id IS NOT NULL THEN 1 ELSE 0 END) AS nas,
                SUM(CASE WHEN d.doc_source = 'web' AND d.indexed_file_id IS NULL THEN 1 ELSE 0 END) AS web,
                SUM(CASE WHEN d.doc_source = 'upload' AND d.indexed_file_id IS NULL THEN 1 ELSE 0 END) AS upload
         FROM kb_documents d WHERE ${docWhereSql}`,
      )
      .get(...docParams) as Record<string, number> | undefined

    const categories = ctx.db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(d.category), ''), '通用') AS category, COUNT(*) AS count
         FROM kb_documents d WHERE ${docWhereSql}
         GROUP BY category
         ORDER BY count DESC, category ASC
         LIMIT 20`,
      )
      .all(...docParams) as Array<{ category: string; count: number }>

    const chunkAgg = ctx.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN c.embedding IS NOT NULL AND c.embed_dim > 0 THEN 1 ELSE 0 END) AS embedded
         FROM kb_chunks c
         JOIN kb_documents d ON d.id = c.doc_id
         WHERE ${docWhereSql}`,
      )
      .get(...docParams) as { total?: number; embedded?: number } | undefined

    ctx.ok({
      spaces: {
        total: Number(spaceAgg?.total ?? 0),
        enabled: Number(spaceAgg?.enabled ?? 0),
      },
      files: {
        total: Number(fileAgg?.total ?? 0),
        l1: Number(fileAgg?.l1 ?? 0),
        l2: Number(fileAgg?.l2 ?? 0),
        l3: Number(fileAgg?.l3 ?? 0),
        pending: Number(fileAgg?.pending ?? 0),
        overridden: Number(fileAgg?.overridden ?? 0),
        issues: Number(fileAgg?.issues ?? 0),
        errors: Number(fileAgg?.errors ?? 0),
        outOfScope: Number(fileAgg?.outOfScope ?? 0),
      },
      docs: {
        total: Number(docAgg?.total ?? 0),
        active: Number(docAgg?.active ?? 0),
        disabled: Number(docAgg?.disabled ?? 0),
        nas: Number(docAgg?.nas ?? 0),
        web: Number(docAgg?.web ?? 0),
        upload: Number(docAgg?.upload ?? 0),
        categories: categories.map((c) => ({ category: String(c.category), count: Number(c.count ?? 0) })),
      },
      chunks: {
        total: Number(chunkAgg?.total ?? 0),
        embedded: Number(chunkAgg?.embedded ?? 0),
      },
    })
  })

  // ==================== 知识库文档 ====================

  router.add('GET', '/api/kb/docs', async (ctx) => {
    const user = ctx.requireUser()
    const allowedSpaceIds = getSpaceScope(ctx.db, user)
    const allowedDeptIds =
      Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
        ? null
        : getAccessibleDepartmentIds(ctx.db, user)
    const spaceRaw = ctx.query.get('space_id') ?? ctx.query.get('spaceId')
    let spaceId: number | undefined
    if (spaceRaw) {
      const n = Number(spaceRaw)
      if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的空间编号')
      if (!canAccessSpace(ctx.db, user, n)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      spaceId = n
    }
    const sourceRaw = asText(ctx.query.get('doc_source') ?? ctx.query.get('source')).toLowerCase()
    const docSource =
      sourceRaw === 'nas' || sourceRaw === 'web' || sourceRaw === 'upload' || sourceRaw === 'non_nas'
        ? sourceRaw
        : undefined
    const categoryRaw = asText(ctx.query.get('category'))
    const enabledRaw = asText(ctx.query.get('enabled')).toLowerCase()
    const enabledFilter: 0 | 1 | 'all' | undefined =
      enabledRaw === '1' ? 1 : enabledRaw === '0' ? 0 : enabledRaw === 'all' ? 'all' : undefined
    const deptRaw = asText(ctx.query.get('department_id') ?? ctx.query.get('deptId'))
    let departmentFilter: number | null | 'public' | undefined
    if (deptRaw === 'public' || deptRaw === 'null') {
      departmentFilter = 'public'
    } else if (deptRaw) {
      const dn = Number(deptRaw)
      if (!Number.isInteger(dn) || dn <= 0) throw ctx.fail(400, '无效的部门编号')
      if (allowedDeptIds !== null && !allowedDeptIds.includes(dn)) {
        ctx.ok([])
        return
      }
      departmentFilter = dn
    }
    const rawLimit = Number(ctx.query.get('limit') ?? '')
    const rawOffset = Number(ctx.query.get('offset') ?? '')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const docs = listDocuments(ctx.db, {
      allowedSpaceIds,
      allowedDeptIds,
      space_id: spaceId,
      department_id: departmentFilter,
      doc_source: docSource,
      category: categoryRaw || undefined,
      enabled: enabledFilter,
      search: ctx.query.get('search') ?? undefined,
      limit,
      offset,
    })
    const withFlags = docs.map((d: any) => {
      const isNas = d.indexed_file_id !== null && d.indexed_file_id !== undefined
      return {
        ...d,
        doc_source: d.doc_source || (isNas ? 'nas' : 'web'),
        read_only: isNas,
        editable: !isNas,
      }
    })
    ctx.ok(withFlags)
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
      const departmentId = parseDeptIdInput(
        ctx,
        body?.department_id ?? body?.departmentId,
        user,
      )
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
          department_id: departmentId,
          doc_source: 'web',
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
    if (!canAccessKbDocument(ctx.db, user, doc)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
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
      const hasDept = hasOwn(body, 'department_id') || hasOwn(body, 'departmentId')
      const departmentId = hasDept
        ? parseDeptIdInput(ctx, body?.department_id ?? body?.departmentId, user)
        : (doc.department_id ?? null)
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
        department_id: doc.department_id ?? null,
        source_path: doc.source_path,
        enabled: Number(doc.enabled),
        content_hash: doc.content_hash,
      }
      const after = {
        title,
        category,
        space_id: spaceId,
        department_id: departmentId,
        source_path: sourcePath,
        enabled,
        content_hash: contentHash,
      }

      // 正文哈希未变：跳过切块与向量重算，仅更新元数据（必要时同步切片 space_id）
      if (contentHash === doc.content_hash) {
        updateDocumentMetaOnly(
          ctx.db,
          docId,
          { space_id: spaceId, department_id: departmentId, title, category, source_path: sourcePath, enabled },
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
          department_id: departmentId,
          doc_source: (doc.doc_source as any) || 'web',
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
    const parentDoc = ctx.db
      .prepare(`SELECT space_id, department_id FROM kb_documents WHERE id = ?`)
      .get(Number(existing.doc_id)) as { space_id: number; department_id?: number | null } | undefined
    if (!canAccessKbDocument(ctx.db, user, parentDoc ?? { space_id: Number(existing.space_id) })) {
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

  // 文档治理元数据调整（允许站内/上传/NAS 文档调整分类与启停，绝不修改正文与原件）
  router.add('PATCH', '/api/kb/docs/:id/governance', async (ctx) => {
    const user = requireKbManager(ctx)
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    const doc = existing.doc as KbDocumentRow
    if (!canAccessKbDocument(ctx.db, user, doc)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)

    const body = await ctx.readJson<{ category?: unknown; enabled?: unknown }>()
    const nextCategory = hasOwn(body, 'category') ? asText(body.category) : doc.category
    if (!nextCategory) throw ctx.fail(400, '文档分类不能为空')
    const nextEnabled = hasOwn(body, 'enabled')
      ? asFlag(body.enabled, Number(doc.enabled))
      : Number(doc.enabled)
    const now = ctx.nowMs()
    ctx.db
      .prepare(`UPDATE kb_documents SET category = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .run(nextCategory.slice(0, 80), nextEnabled, now, docId)
    if (nextEnabled !== Number(doc.enabled)) {
      bumpKbVectorEpoch(ctx.db)
    }
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'govern_kb_doc',
        target_type: 'kb_document',
        target_id: docId,
        summary: `调整文档治理属性 #${docId}：分类=${nextCategory}，启用=${nextEnabled}`,
        snapshot: {
          before: { category: doc.category, enabled: Number(doc.enabled) },
          after: { category: nextCategory.slice(0, 80), enabled: nextEnabled },
        },
      },
      now,
    )
    const updated = getDocument(ctx.db, docId)?.doc
    ctx.ok(updated ?? { id: docId, category: nextCategory, enabled: nextEnabled })
  })

  router.add('DELETE', '/api/kb/docs/:id', async (ctx) => {
    const user = requireKbManager(ctx)
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    const doc = existing.doc as KbDocumentRow
    if (!canAccessKbDocument(ctx.db, user, doc)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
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
    if (!canAccessKbDocument(ctx.db, user, existing.doc)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const d: any = existing.doc
    const readOnly = d.indexed_file_id !== null && d.indexed_file_id !== undefined
    ctx.ok({ ...d, doc_source: d.doc_source || (readOnly ? 'nas' : 'web'), read_only: readOnly, editable: !readOnly })
  })

  router.add('GET', '/api/kb/docs/:id/chunks', async (ctx) => {
    const user = ctx.requireUser()
    const docId = parseId(ctx)
    const existing = getDocument(ctx.db, docId)
    if (!existing) throw ctx.fail(404, `知识库文档 #${docId} 不存在`)
    if (!canAccessKbDocument(ctx.db, user, existing.doc)) {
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

  // ==================== 批量异步导入（大文件/多文件立即入队） ====================

  router.add('POST', '/api/kb/import-batch', async (ctx) => {
    const user = ctx.requireUser()
    const canManageKb = hasFeature(user, 'can_manage_kb')
    const contentType = String(ctx.req.headers['content-type'] ?? '')
    let fields: Record<string, string> = {}
    let uploads: MultipartDiskFile[] = []
    let cleanupMultipart: (() => Promise<void>) | null = null
    let jsonFiles: any[] = []
    let body: any = {}
    try {
      if (/multipart\/form-data/i.test(contentType)) {
        try {
          const parsed = await parseMultipartToFiles(ctx.req, {
            maxFileBytes: 64 * 1024 * 1024,
            maxTotalBytes: 192 * 1024 * 1024,
          })
          fields = parsed.fields ?? {}
          uploads = parsed.files ?? []
          cleanupMultipart = parsed.cleanup
        } catch (err: any) {
          throw ctx.fail(Number(err?.status) || 400, String(err?.message ?? '上传表单解析失败'))
        }
      } else {
        body = await ctx.readJson()
        jsonFiles = Array.isArray(body?.files)
          ? body.files
          : Array.isArray(body?.items)
            ? body.items
            : []
      }

      const parseOptionalId = (raw: unknown, label: string): number | null => {
        if (raw === undefined || raw === null || raw === '') return null
        const n = Number(raw)
        if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, `无效的${label}`)
        return n
      }
      const defaultDeptId = parseOptionalId(
        fields.departmentId ?? fields.department_id ?? body?.departmentId ?? body?.department_id,
        '部门编号',
      )
      const defaultMode =
        asText(fields.ingestMode ?? fields.ingest_mode ?? body?.ingestMode ?? body?.ingest_mode) ||
        'kb_only'
      if (!INGEST_MODES.includes(defaultMode)) {
        throw ctx.fail(400, '入库模式只能为 kb_only、ledger_inbox 或 both')
      }
      const defaultVersionGroup = asText(
        fields.versionGroupId ??
          fields.version_group_id ??
          body?.versionGroupId ??
          body?.version_group_id,
      )
      const defaultVersionLabel = asText(
        fields.versionLabel ?? fields.version_label ?? body?.versionLabel ?? body?.version_label,
      )

      const assertDeptWritable = (deptId: number | null): void => {
        if (canManageKb) return
        if (deptId === null || !canWriteDepartment(ctx.db, user, deptId)) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
      }
      assertDeptWritable(defaultDeptId)

      const defaultSpaceId =
        parseOptionalId(
          fields.spaceId ?? fields.space_id ?? body?.spaceId ?? body?.space_id,
          '空间编号',
        ) ?? Number(getManualPublicSpace(ctx.db).id)
      loadSpace(ctx, defaultSpaceId)
      if (!canAccessSpace(ctx.db, user, defaultSpaceId)) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }

      if (uploads.length === 0 && jsonFiles.length === 0) {
        throw ctx.fail(400, '请至少上传一个文件')
      }

      const now = ctx.nowMs()
      const jobs: any[] = []

      for (const upload of uploads) {
        const rawName = String(upload.filename ?? '').replace(/\\/g, '/')
        const originalName = rawName.split('/').pop()?.trim() || 'upload.bin'
        const ext = extOfName(originalName)
        const mime =
          upload.mimeType && upload.mimeType !== 'application/octet-stream'
            ? upload.mimeType
            : mimeOfExt(ext)
        let saved: { hash: string }
        try {
          saved = await saveBlobStream(createReadStream(upload.tmpPath), ctx.dataDir, {
            maxBytes: 64 * 1024 * 1024,
          })
        } finally {
          await unlink(upload.tmpPath).catch(() => {})
        }
        ctx.db
          .prepare(
            `INSERT INTO file_blobs
               (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'upload', ?, ?)
             ON CONFLICT(hash) DO UPDATE SET
               original_name = excluded.original_name,
               file_ext = excluded.file_ext,
               mime_type = excluded.mime_type,
               byte_size = excluded.byte_size,
               space_id = excluded.space_id,
               department_id = excluded.department_id,
               origin = 'upload'`,
          )
          .run(
            saved.hash,
            originalName,
            ext,
            mime,
            upload.size,
            defaultSpaceId,
            defaultDeptId,
            user.username,
            now,
          )
        jobs.push(
          enqueueIngestJob(ctx.db, {
            job_type: 'blob_import',
            space_id: defaultSpaceId,
            department_id: defaultDeptId,
            blob_hash: saved.hash,
            rel_path: originalName,
            original_name: originalName,
            ingest_mode: defaultMode,
            version_group_id: defaultVersionGroup,
            version_label: defaultVersionLabel,
            priority: 10,
            created_by: user.username,
            nowMs: now,
          }),
        )
      }

      for (let i = 0; i < jsonFiles.length; i++) {
        const item = jsonFiles[i] ?? {}
        const itemSpaceId =
          parseOptionalId(item.spaceId ?? item.space_id, '空间编号') ?? defaultSpaceId
        loadSpace(ctx, itemSpaceId)
        if (!canAccessSpace(ctx.db, user, itemSpaceId)) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
        const itemDeptId =
          parseOptionalId(item.departmentId ?? item.department_id, '部门编号') ?? defaultDeptId
        assertDeptWritable(itemDeptId)
        const itemName =
          asText(item.originalName ?? item.original_name ?? item.name ?? item.filename) ||
          `upload-${i + 1}`
        const ext = extOfName(itemName)
        const mime =
          asText(item.mimeType ?? item.mime_type) ||
          mimeOfExt(ext)
        let hash = asText(item.blobHash ?? item.blob_hash ?? item.hash ?? item.sha256)
        let byteSize = Math.max(
          0,
          Math.floor(Number(item.byteSize ?? item.byte_size ?? item.size) || 0),
        )
        if (!hash) {
          let contentBuf: Buffer | null = null
          if (typeof item.contentBase64 === 'string' || typeof item.content_base64 === 'string') {
            contentBuf = Buffer.from(
              String(item.contentBase64 ?? item.content_base64),
              'base64',
            )
          } else if (typeof item.content === 'string') {
            contentBuf =
              asText(item.encoding).toLowerCase() === 'base64'
                ? Buffer.from(item.content, 'base64')
                : Buffer.from(item.content, 'utf8')
          }
          if (!contentBuf) throw ctx.fail(400, `第 ${i + 1} 个文件缺少 blobHash 或内容`)
          const saved = await saveBlobStream(Readable.from([contentBuf]), ctx.dataDir)
          hash = saved.hash
          byteSize = contentBuf.length
        } else {
          if (!/^[0-9a-fA-F]{64}$/.test(hash)) {
            throw ctx.fail(400, `第 ${i + 1} 个文件的 blobHash 非法`)
          }
          hash = hash.toLowerCase()
        }
        const itemMode =
          asText(item.ingestMode ?? item.ingest_mode) || defaultMode
        if (!INGEST_MODES.includes(itemMode)) {
          throw ctx.fail(400, '入库模式只能为 kb_only、ledger_inbox 或 both')
        }
        ctx.db
          .prepare(
            `INSERT INTO file_blobs
               (hash, original_name, file_ext, mime_type, byte_size, space_id, department_id, origin, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'upload', ?, ?)
             ON CONFLICT(hash) DO UPDATE SET
               original_name = excluded.original_name,
               file_ext = excluded.file_ext,
               mime_type = excluded.mime_type,
               byte_size = excluded.byte_size,
               space_id = excluded.space_id,
               department_id = excluded.department_id,
               origin = 'upload'`,
          )
          .run(
            hash,
            itemName,
            ext,
            mime,
            byteSize,
            itemSpaceId,
            itemDeptId,
            user.username,
            now,
          )
        jobs.push(
          enqueueIngestJob(ctx.db, {
            job_type: 'blob_import',
            space_id: itemSpaceId,
            department_id: itemDeptId,
            blob_hash: hash,
            rel_path: itemName,
            original_name: itemName,
            ingest_mode: itemMode,
            version_group_id:
              asText(item.versionGroupId ?? item.version_group_id) || defaultVersionGroup,
            version_label:
              asText(item.versionLabel ?? item.version_label) || defaultVersionLabel,
            priority: Math.floor(Number(item.priority ?? 10)) || 10,
            created_by: user.username,
            nowMs: now,
          }),
        )
      }

      ctx.ok({ queued: jobs.length, jobs })
    } finally {
      if (cleanupMultipart) await cleanupMultipart()
    }
  })

  // ==================== 后台慢解析任务队列 ====================

  router.add('GET', '/api/ingest/jobs', async (ctx) => {
    const user = ctx.requireUser()
    const statusRaw = (ctx.query.get('status') ?? '').trim()
    const limitRaw = Number(ctx.query.get('limit') ?? '100')
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100
    const spaceRaw = ctx.query.get('spaceId') ?? ctx.query.get('space_id')
    let spaceId: number | undefined
    if (spaceRaw) {
      const n = Number(spaceRaw)
      if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的空间编号')
      if (!canAccessSpace(ctx.db, user, n)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      spaceId = n
    }
    let jobs = listIngestJobs(ctx.db, { status: statusRaw || undefined, limit, spaceId })
    let stats: IngestJobStats = getIngestJobStats(ctx.db)
    if (Number(user.is_admin) !== 1) {
      const allowedSpaceIds = new Set(getSpaceScope(ctx.db, user))
      jobs = jobs.filter(
        (job) =>
          job.created_by === user.username ||
          (job.space_id !== null && allowedSpaceIds.has(Number(job.space_id))) ||
          (job.department_id !== null &&
            canWriteDepartment(ctx.db, user, Number(job.department_id))),
      )
      const counts: IngestJobStats = {
        queued: 0,
        running: 0,
        done: 0,
        ocr_held: 0,
        failed: 0,
        cancelled: 0,
        skipped_poison: 0,
        total: jobs.length,
      }
      for (const job of jobs) {
        if (job.status in counts) {
          counts[job.status as keyof Omit<IngestJobStats, 'total'>] += 1
        }
      }
      stats = counts
    }
    ctx.ok({ jobs, stats })
  })

  router.add('POST', '/api/ingest/jobs/:id/confirm-ocr', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const existing = getIngestJobRow(ctx.db, id)
    if (!existing) throw ctx.fail(404, `入库任务 #${id} 不存在`)
    if (
      existing.space_id !== null &&
      existing.space_id !== undefined &&
      !canAccessSpace(ctx.db, user, Number(existing.space_id))
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (existing.status !== 'ocr_held') {
      throw ctx.fail(400, '仅 OCR 暂挂的任务可确认继续解析')
    }
    const updated = confirmOcrJob(ctx.db, id)
    if (!updated) throw ctx.fail(409, '任务状态已变更，请刷新后重试')
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'ingest_job_confirm_ocr',
        target_type: 'ingest_job',
        target_id: id,
        summary: `确认继续解析暂挂任务 #${id}（${existing.original_name || existing.rel_path || existing.blob_hash}）`,
        snapshot: { job_id: id, est_ocr_pages: existing.est_ocr_pages },
      },
      ctx.nowMs(),
    )
    ctx.ok(updated)
  })

  router.add('POST', '/api/ingest/jobs/:id/cancel', async (ctx) => {
    const user = requireKbManager(ctx)
    const id = parseId(ctx)
    const existing = getIngestJobRow(ctx.db, id)
    if (!existing) throw ctx.fail(404, `入库任务 #${id} 不存在`)
    if (
      existing.space_id !== null &&
      existing.space_id !== undefined &&
      !canAccessSpace(ctx.db, user, Number(existing.space_id))
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (existing.status !== 'queued' && existing.status !== 'ocr_held' && existing.status !== 'cancelled') {
      throw ctx.fail(400, '仅排队中或暂挂 OCR 的任务可取消')
    }
    const updated = cancelIngestJob(ctx.db, id)
    if (!updated) throw ctx.fail(404, `入库任务 #${id} 不存在`)
    writeAuditLog(
      ctx.db,
      {
        username: user.username,
        action: 'ingest_job_cancel',
        target_type: 'ingest_job',
        target_id: id,
        summary: `取消入库任务 #${id}`,
        snapshot: { job_id: id, previous_status: existing.status },
      },
      ctx.nowMs(),
    )
    ctx.ok(updated)
  })

  void assertSpaceAccess
}
