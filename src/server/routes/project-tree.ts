// 项目报价与分包树 HTTP 路由（行级报价隔离 + 财务权限门控 + 审计留痕）
import { canAccessKbDocument, canAccessSpace, hasFeature, isDefaultMemberUser, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import type { SessionUserRow } from '../../auth/session.js'
import { canAccessDepartment, canWriteDepartment } from '../../departments/service.js'
import { clearPendingDraft } from '../../ai/pending-draft-state.js'
import {
  addProjectAlias,
  addProjectQuoteEntry,
  archiveProjectTrack,
  deleteProjectAlias,
  deleteProjectQuoteEntry,
  ensureProjectTreeSchema,
  getProjectTree,
  linkFinanceRecordToProject,
  listProjectTrees,
  listUnlinkedFinanceRecords,
  mergeSubprojectIntoParent,
  resolveActiveProjectId,
  suggestProjectsForText,
  updateProjectQuoteEntry,
} from '../../ledger/project-tree.js'
import { getOutputFile } from '../../ledger/workspace-outputs.js'
import type { ApiContext, AppContext, Router } from '../http.js'

const HISTORY_ORIGINS = new Set(['entry', 'quote', 'contract', 'subcontract', 'invoice'])

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function safeParseJsonArray(raw: unknown): unknown[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function safeParseJsonObject(raw: unknown): Record<string, string> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) out[String(k)] = v === null || v === undefined ? '' : String(v)
    return out
  } catch {
    return {}
  }
}

function inspectSourceRef(
  db: ApiContext['db'],
  user: SessionUserRow,
  rawRef: unknown,
): {
  raw: string
  kind: 'none' | 'nas' | 'upload' | 'output' | 'chat' | 'quote' | 'other'
  label: string
  previewable: boolean
  space_allowed: boolean
  lan_path?: string
  doc_id?: number
  doc_title?: string
  chat_session?: { id: number; title: string; updated_at: number; messages: Array<{ role: string; content: string; created_at: number }> }
} {
  const ref = String(rawRef ?? '').trim()
  if (!ref) return { raw: '', kind: 'none', label: '无来源附件', previewable: false, space_allowed: false }
  const isAdmin = Number(user.is_admin) === 1
  if (ref.startsWith('nas:')) {
    const rest = ref.slice(4)
    const sep = rest.indexOf(':')
    const spaceId = sep > 0 ? Number(rest.slice(0, sep)) : 0
    const relFull = sep > 0 ? rest.slice(sep + 1) : ''
    const relMain = relFull.split('::')[0] ?? ''
    const innerName = relFull.includes('::') ? (relFull.split('::').pop() ?? '') : ''
    const allowed = Number.isInteger(spaceId) && spaceId > 0 && canAccessSpace(db, user, spaceId)
    if (!allowed) {
      return { raw: '', kind: 'nas', label: '原件位于未授权资料空间', previewable: false, space_allowed: false }
    }
    const fileName = (innerName || relMain).split(/[\\/]/).pop() || relMain || ref
    const sp = db.prepare(`SELECT lan_path_prefix FROM mount_spaces WHERE id = ?`).get(spaceId) as
      | { lan_path_prefix?: string }
      | undefined
    const prefix = String(sp?.lan_path_prefix ?? '').trim()
    const lanPath = prefix
      ? `${prefix.replace(/[\\/]+$/, '')}/${relMain.replace(/^[\\/]+/, '')}`
      : ''
    let docId: number | undefined
    let docTitle: string | undefined
    let doc: { id: number; space_id: number; title: string; department_id?: number | null } | undefined
    try {
      doc = db
        .prepare(
          `SELECT id, space_id, title, department_id FROM kb_documents
           WHERE space_id = ? AND source_path IN (?, ?, ?)
           ORDER BY COALESCE(is_latest, 1) DESC, id DESC LIMIT 1`,
        )
        .get(spaceId, ref, relFull, relMain) as
        | { id: number; space_id: number; title: string; department_id?: number | null }
        | undefined
    } catch {
      try {
        doc = db
          .prepare(
            `SELECT id, space_id, title FROM kb_documents
             WHERE space_id = ? AND source_path IN (?, ?, ?)
             ORDER BY id DESC LIMIT 1`,
          )
          .get(spaceId, ref, relFull, relMain) as { id: number; space_id: number; title: string } | undefined
      } catch {
        doc = undefined
      }
    }
    if (doc) {
      if (!canAccessKbDocument(db, user, doc)) {
        return {
          raw: '',
          kind: 'nas',
          label: '原件位于未授权部门或资料空间',
          previewable: false,
          space_allowed: false,
        }
      }
      docId = Number(doc.id)
      docTitle = String(doc.title || '')
    }
    return {
      raw: ref,
      kind: 'nas',
      label: docTitle || fileName,
      previewable: true,
      space_allowed: true,
      ...(lanPath ? { lan_path: lanPath } : {}),
      ...(docId ? { doc_id: docId, doc_title: docTitle } : {}),
    }
  }
  if (/^blob:/i.test(ref)) {
    const blobRest = ref.slice(5)
    const innerSplit = blobRest.indexOf('::')
    const hash = (innerSplit >= 0 ? blobRest.slice(0, innerSplit) : blobRest).trim()
    let blobMeta: { original_name?: string; space_id?: number | null; department_id?: number | null } | undefined
    try {
      blobMeta = db
        .prepare(`SELECT original_name, space_id, department_id FROM file_blobs WHERE hash = ?`)
        .get(hash.toLowerCase()) as any
    } catch {
      blobMeta = undefined
    }
    const spaceId = Number(blobMeta?.space_id ?? 0)
    const deptId = Number(blobMeta?.department_id ?? 0)
    let canRead = isAdmin
    if (!canRead) {
      const checks: boolean[] = []
      if (Number.isInteger(spaceId) && spaceId > 0) checks.push(canAccessSpace(db, user, spaceId))
      if (Number.isInteger(deptId) && deptId > 0) checks.push(canAccessDepartment(db, user, deptId))
      if (checks.length > 0) canRead = checks.every(Boolean)
      else canRead = hasFeature(user, 'can_view_finance') || hasFeature(user, 'can_edit_ledger')
    }
    if (!canRead) {
      return { raw: '', kind: 'upload', label: '原件位于未授权位置', previewable: false, space_allowed: false }
    }
    return {
      raw: ref,
      kind: 'upload',
      label: String(blobMeta?.original_name || '上传附件原件'),
      previewable: true,
      space_allowed: true,
    }
  }
  if (ref.startsWith('output:')) {
    const idRaw = ref.slice(7).trim()
    if (!/^\d+$/.test(idRaw)) {
      return { raw: '', kind: 'output', label: '无效的成果文件引用', previewable: false, space_allowed: false }
    }
    let outRow: any = null
    try {
      outRow = getOutputFile(db, user, Number(idRaw))
    } catch {
      outRow = null
    }
    if (!outRow || !canAccessDepartment(db, user, Number(outRow.department_id))) {
      return { raw: '', kind: 'output', label: '原件位于未授权位置', previewable: false, space_allowed: false }
    }
    return {
      raw: ref,
      kind: 'output',
      label: String(outRow.file_name || '导出结果文件'),
      previewable: true,
      space_allowed: true,
    }
  }
  if (ref.startsWith('chat:')) {
    const sid = Number(ref.slice(5).trim())
    if (Number.isInteger(sid) && sid > 0) {
      const sess = db
        .prepare(`SELECT id, user_id, title, updated_at FROM chat_sessions WHERE id = ?`)
        .get(sid) as { id: number; user_id: number; title: string; updated_at: number } | undefined
      if (sess && (isAdmin || Number(sess.user_id) === Number(user.id))) {
        const msgs = db
          .prepare(
            `SELECT role, content, created_at FROM chat_messages
             WHERE session_id = ? ORDER BY id DESC LIMIT 6`,
          )
          .all(sid) as Array<{ role: string; content: string; created_at: number }>
        return {
          raw: ref,
          kind: 'chat',
          label: `对话录入 · ${String(sess.title || '会话 #' + sid)}`,
          previewable: false,
          space_allowed: true,
          chat_session: {
            id: Number(sess.id),
            title: String(sess.title || `会话 #${sid}`),
            updated_at: Number(sess.updated_at || 0),
            messages: msgs.reverse().map((m) => ({
              role: String(m.role || 'user'),
              content: String(m.content || '').slice(0, 400),
              created_at: Number(m.created_at || 0),
            })),
          },
        }
      }
      return { raw: ref, kind: 'chat', label: '对话录入（仅发起人或管理员可查看原对话）', previewable: false, space_allowed: false }
    }
    return { raw: ref, kind: 'chat', label: '对话录入', previewable: false, space_allowed: false }
  }
  if (ref.startsWith('quote:')) {
    return { raw: ref, kind: 'quote', label: '关联报价记录', previewable: false, space_allowed: true }
  }
  return { raw: ref, kind: 'other', label: ref, previewable: false, space_allowed: false }
}

function formatCycleLabel(cycleDays: number | null, periodText: string): string {
  const p = String(periodText ?? '').trim()
  if (p) return p
  if (cycleDays !== null && Number.isFinite(cycleDays) && cycleDays > 0) return `${cycleDays}天`
  return ''
}

function formatDateLocal(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function requireActiveReader(ctx: ApiContext): SessionUserRow {
  const user = ctx.requireUser()
  if (isDefaultMemberUser(user)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function requireEntryWriter(ctx: ApiContext, side: string, deptId?: number | null): SessionUserRow {
  const user = requireActiveReader(ctx)
  if (Number(user.is_admin) === 1) return user
  if (side === 'subcontract' && !hasFeature(user, 'can_view_finance')) {
    throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  }
  if (deptId && Number.isInteger(deptId) && deptId > 0 && canWriteDepartment(ctx.db, user, deptId)) {
    return user
  }
  if (!hasFeature(user, 'can_edit_ledger')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  return user
}

function parsePositiveId(raw: string | undefined, label: string): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`无效的${label}`)
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的${label}`)
  return n
}

export function registerProjectTreeRoutes(router: Router, _appCtx: AppContext): void {
  // 1) 项目报价与分包树汇总列表
  router.add('GET', '/api/projects/tree', async (ctx) => {
    const user = requireActiveReader(ctx)
    const search = (ctx.query.get('search') ?? '').trim() || undefined
    const limit = Number(ctx.query.get('limit') ?? '200') || 200
    ctx.ok(listProjectTrees(ctx.db, user, { search, limit }))
  })

  // 1b) 智能相似项目推荐（别名/地区/关键词/往来方）
  router.add('GET', '/api/projects/suggest', async (ctx) => {
    const user = requireActiveReader(ctx)
    const projectName = (ctx.query.get('q') ?? ctx.query.get('projectName') ?? '').trim()
    const partyName = (ctx.query.get('party') ?? ctx.query.get('partyName') ?? '').trim()
    const note = (ctx.query.get('note') ?? '').trim()
    const excludeRaw = Number(ctx.query.get('excludeId') ?? '0')
    const excludeProjectId = Number.isInteger(excludeRaw) && excludeRaw > 0 ? excludeRaw : undefined
    const limitRaw = Number(ctx.query.get('limit') ?? '5')
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(20, Math.floor(limitRaw)) : 5
    ctx.ok(suggestProjectsForText(ctx.db, user, { projectName, partyName, note, excludeProjectId, limit }))
  })

  // 1c) 待归属合同 / 分包合同 / 发票清单（含推荐项目，仅财务权限）
  router.add('GET', '/api/projects/unlinked-records', async (ctx) => {
    const user = requireActiveReader(ctx)
    if (Number(user.is_admin) !== 1 && !hasFeature(user, 'can_view_finance')) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    ctx.ok(listUnlinkedFinanceRecords(ctx.db, user))
  })

  // 1d) 删除项目别名
  router.add('DELETE', '/api/projects/aliases/:aliasId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let aliasId: number
    try {
      aliasId = parsePositiveId(ctx.params.aliasId, '别名编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的别名编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT a.id, p.department_id
         FROM project_aliases a
         JOIN project_tracks p ON p.id = a.project_id
         WHERE a.id = ?`,
      )
      .get(aliasId) as { id: number; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `项目别名 #${aliasId} 不存在`)
    const user = requireEntryWriter(ctx, 'client', existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    deleteProjectAlias(ctx.db, aliasId, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id: aliasId })
  })

  // 1e) 新增项目别名
  router.add('POST', '/api/projects/:id/aliases', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireEntryWriter(ctx, 'client', proj.department_id)
    if (proj.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, proj.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const alias = addProjectAlias(ctx.db, projectId, String(body.alias_name ?? body.aliasName ?? ''), user.username, ctx.nowMs())
      ctx.ok({ alias, tree: getProjectTree(ctx.db, user, { projectId }) })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '添加项目别名失败'))
    }
  })

  // 1f) 将子项目或独立投影报价并入主项目为分包
  router.add('POST', '/api/projects/:id/merge-subproject', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let parentId: number
    try {
      parentId = parsePositiveId(ctx.params.id, '目标主项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的目标主项目编号'))
    }
    const parent = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(parentId) as { id: number; department_id: number | null } | undefined
    if (!parent) throw ctx.fail(404, `目标主项目 #${parentId} 不存在`)
    const user = requireEntryWriter(ctx, 'subcontract', parent.department_id)
    if (parent.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, parent.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    const sourceProjectId = Number(body.sourceProjectId ?? body.source_project_id ?? 0)
    const sourceQuoteId = Number(body.sourceQuoteId ?? body.source_quote_id ?? 0)
    if (Number.isInteger(sourceProjectId) && sourceProjectId > 0) {
      const src = ctx.db
        .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
        .get(sourceProjectId) as { id: number; department_id: number | null } | undefined
      if (!src) throw ctx.fail(404, `待并入子项目 #${sourceProjectId} 不存在`)
      if (src.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, src.department_id)) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    if (Number.isInteger(sourceQuoteId) && sourceQuoteId > 0) {
      const q = ctx.db
        .prepare(`SELECT id, created_by FROM quotes WHERE id = ?`)
        .get(sourceQuoteId) as { id: number; created_by: string } | undefined
      if (!q) throw ctx.fail(404, `待并入报价记录 #${sourceQuoteId} 不存在`)
      if (Number(user.is_admin) !== 1 && !hasFeature(user, 'can_view_all_quotes') && q.created_by !== user.username) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    try {
      const result = mergeSubprojectIntoParent(
        ctx.db,
        user,
        {
          parentProjectId: parentId,
          sourceProjectId: Number.isInteger(sourceProjectId) && sourceProjectId > 0 ? sourceProjectId : null,
          sourceQuoteId: Number.isInteger(sourceQuoteId) && sourceQuoteId > 0 ? sourceQuoteId : null,
          partyName: String(body.partyName ?? body.party_name ?? '').trim() || undefined,
          specialty: String(body.specialty ?? '').trim() || undefined,
          note: String(body.note ?? '').trim() || undefined,
        },
        ctx.nowMs(),
      )
      const tree = getProjectTree(ctx.db, user, { projectId: parentId })
      ctx.ok({ result, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '合并子项目失败'))
    }
  })

  // 1g) 将待归属合同 / 分包合同 / 发票关联到主项目
  router.add('POST', '/api/projects/:id/link-record', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireActiveReader(ctx)
    if (
      Number(user.is_admin) !== 1 &&
      (!hasFeature(user, 'can_view_finance') || !hasFeature(user, 'can_edit_ledger'))
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (proj.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, proj.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const linked = linkFinanceRecordToProject(
        ctx.db,
        user,
        {
          recordType: String(body.recordType ?? body.record_type ?? '').trim() as 'contract' | 'subcontract' | 'invoice',
          recordId: Number(body.recordId ?? body.record_id ?? 0),
          projectId,
          side: String(body.side ?? '').trim() || undefined,
          subcontractId:
            body.subcontractId !== undefined || body.subcontract_id !== undefined
              ? Number(body.subcontractId ?? body.subcontract_id) || null
              : null,
          aliasName: String(body.aliasName ?? body.alias_name ?? '').trim() || undefined,
        },
        ctx.nowMs(),
      )
      const tree = getProjectTree(ctx.db, user, { projectId })
      ctx.ok({ linked, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '关联单据失败'))
    }
  })

  // 1h) 软归档隐藏噪声项目（可逆，绝不物理删除）
  router.add('POST', '/api/projects/:id/archive', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let projectId: number
    try {
      projectId = parsePositiveId(ctx.params.id, '项目编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的项目编号'))
    }
    const proj = ctx.db
      .prepare(`SELECT id, department_id, project_name, status FROM project_tracks WHERE id = ?`)
      .get(projectId) as { id: number; department_id: number | null; project_name: string; status: string } | undefined
    if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    const user = requireActiveReader(ctx)
    if (Number(user.is_admin) !== 1) {
      if (proj.department_id && Number.isInteger(proj.department_id) && proj.department_id > 0) {
        if (!canAccessDepartment(ctx.db, user, proj.department_id) || !canWriteDepartment(ctx.db, user, proj.department_id)) {
          throw ctx.fail(403, PERMISSION_DENIED_ERROR)
        }
      } else if (!hasFeature(user, 'can_edit_ledger')) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    const body = (await ctx.readJson()) ?? {}
    const reason = String(body.reason ?? '').trim()
    const res = archiveProjectTrack(ctx.db, user, projectId, reason, ctx.nowMs())
    if (!res) throw ctx.fail(404, `项目 #${projectId} 不存在`)
    ctx.ok(res)
  })

  // 1i) 单条历史记录 / 关联合同发票详情（行级报价隔离 + 财务权限门控 + 空间/会话归属校验）
  router.add('GET', '/api/projects/history-detail', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    const user = requireActiveReader(ctx)
    const origin = (ctx.query.get('origin') ?? '').trim().toLowerCase()
    if (!HISTORY_ORIGINS.has(origin)) throw ctx.fail(400, '不支持的历史记录类型')
    let id: number
    try {
      id = parsePositiveId(ctx.query.get('id') ?? undefined, '记录编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的记录编号'))
    }
    const isAdmin = Number(user.is_admin) === 1
    const canFin = isAdmin || hasFeature(user, 'can_view_finance')
    const canAllQuotes = isAdmin || hasFeature(user, 'can_view_all_quotes')
    const checkDept = (deptId: number | null | undefined) => {
      if (deptId && Number(deptId) > 0 && !isAdmin && !canAccessDepartment(ctx.db, user, Number(deptId))) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
    }
    const resolveProj = (rawPid: number | null | undefined) => {
      if (!rawPid || Number(rawPid) <= 0) return { project_id: 0, project_name: '', department_id: null as number | null }
      const activeId = resolveActiveProjectId(ctx.db, Number(rawPid))
      const pid = activeId ?? Number(rawPid)
      const p = ctx.db
        .prepare(`SELECT id, project_name, department_id FROM project_tracks WHERE id = ?`)
        .get(pid) as { id: number; project_name: string; department_id: number | null } | undefined
      return p
        ? { project_id: Number(p.id), project_name: String(p.project_name || ''), department_id: p.department_id }
        : { project_id: 0, project_name: '', department_id: null }
    }

    if (origin === 'entry') {
      const row = ctx.db
        .prepare(
          `SELECT e.*, p.project_name, p.department_id
           FROM project_quote_entries e
           JOIN project_tracks p ON p.id = e.project_id
           WHERE e.id = ?`,
        )
        .get(id) as any
      if (!row) throw ctx.fail(404, `报价记录 #${id} 不存在`)
      checkDept(row.department_id)
      if (row.side === 'subcontract' && !canFin) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      if (row.side === 'client' && !canAllQuotes && row.created_by !== user.username) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
      let parentEntry: Record<string, any> | null = null
      if (row.parent_entry_id) {
        const pr = ctx.db
          .prepare(
            `SELECT id, round_no, kind, party_name, amount, created_at, created_by
             FROM project_quote_entries
             WHERE id = ? AND project_id = ? AND side = ?`,
          )
          .get(Number(row.parent_entry_id), Number(row.project_id), String(row.side)) as any
        const allowParent = pr && (row.side === 'subcontract' ? canFin : (canAllQuotes || pr.created_by === user.username))
        if (allowParent) {
          parentEntry = {
            id: Number(pr.id),
            round_no: Number(pr.round_no || 1),
            kind: String(pr.kind || 'quote'),
            party_name: String(pr.party_name || ''),
            amount: round2(Number(pr.amount || 0)),
            date: formatDateLocal(Number(pr.created_at || 0)),
          }
        }
      }
      let originQuote: Record<string, any> | null = null
      if (row.origin_quote_id) {
        const oq = ctx.db.prepare(`SELECT * FROM quotes WHERE id = ?`).get(Number(row.origin_quote_id)) as any
        const oqProj = oq && oq.project_id && Number(oq.project_id) !== Number(row.project_id)
          ? resolveProj(oq.project_id)
          : null
        const allowOqDept =
          !oqProj || !oqProj.department_id || isAdmin || canAccessDepartment(ctx.db, user, Number(oqProj.department_id))
        const allowOq =
          oq &&
          allowOqDept &&
          (oq.quote_side !== 'subcontract' || canFin) &&
          (canAllQuotes || oq.created_by === user.username)
        if (allowOq) {
          const oqSrcInfo = inspectSourceRef(ctx.db, user, oq.source_ref)
          originQuote = {
            id: Number(oq.id),
            customer_name: String(oq.customer_name || ''),
            project_or_product: String(oq.project_or_product || ''),
            amount: round2(Number(oq.amount || 0)),
            tax_note: String(oq.tax_note || ''),
            quoted_date: String(oq.quoted_date || ''),
            owner_name: String(oq.owner_name || ''),
            category: String(oq.category || ''),
            line_items: safeParseJsonArray(oq.line_items_json),
            extra_fields: safeParseJsonObject(oq.extra_fields_json),
            note: String(oq.note || ''),
            source_ref: oqSrcInfo.raw,
          }
        }
      }
      const createdAt = Number(row.created_at || 0)
      const entrySrcInfo = inspectSourceRef(ctx.db, user, row.source_ref)
      ctx.ok({
        origin: 'entry',
        id: Number(row.id),
        project_id: Number(row.project_id),
        project_name: String(row.project_name || ''),
        side: String(row.side || 'client'),
        kind: String(row.kind || 'quote'),
        party_name: String(row.party_name || ''),
        specialty: String(row.specialty || ''),
        subcontract_type: String(row.subcontract_type || 'company'),
        agreement_type: String(row.agreement_type || 'none'),
        round_no: Number(row.round_no || 1),
        display_round: `R${Number(row.round_no || 1)}`,
        amount: round2(Number(row.amount || 0)),
        cycle_days: row.cycle_days === null || row.cycle_days === undefined ? null : Number(row.cycle_days),
        period_text: String(row.period_text || ''),
        cycle_label: formatCycleLabel(row.cycle_days ?? null, String(row.period_text || '')),
        tax_note: String(row.tax_note || ''),
        is_final: Boolean(row.is_final),
        parent_entry: parentEntry,
        origin_quote: originQuote,
        source_ref: entrySrcInfo.raw,
        source_info: entrySrcInfo,
        date: formatDateLocal(createdAt),
        note: String(row.note || ''),
        created_by: String(row.created_by || ''),
        created_at: createdAt,
        editable: true,
      })
      return
    }

    if (origin === 'quote') {
      const row = ctx.db.prepare(`SELECT * FROM quotes WHERE id = ?`).get(id) as any
      if (!row) throw ctx.fail(404, `报价台账记录 #${id} 不存在`)
      const side = row.quote_side === 'subcontract' ? 'subcontract' : 'client'
      if (side === 'subcontract' && !canFin) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      if (!canAllQuotes && row.created_by !== user.username) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      const proj = resolveProj(row.project_id)
      checkDept(proj.department_id)
      const canEditInLedger =
        isAdmin || (hasFeature(user, 'can_edit_ledger') && (canAllQuotes || row.created_by === user.username))
      const quoteSrcInfo = inspectSourceRef(ctx.db, user, row.source_ref)
      ctx.ok({
        origin: 'quote',
        id: Number(row.id),
        project_id: proj.project_id,
        project_name: proj.project_name || String(row.project_or_product || ''),
        side,
        kind: 'quote',
        party_name: String(row.customer_name || ''),
        customer_name: String(row.customer_name || ''),
        project_or_product: String(row.project_or_product || ''),
        amount: round2(Number(row.amount || 0)),
        tax_note: String(row.tax_note || ''),
        date: String(row.quoted_date || ''),
        quoted_date: String(row.quoted_date || ''),
        owner_name: String(row.owner_name || ''),
        category: String(row.category || ''),
        line_items: safeParseJsonArray(row.line_items_json),
        extra_fields: safeParseJsonObject(row.extra_fields_json),
        business_fp: String(row.business_fp || ''),
        source_ref: quoteSrcInfo.raw,
        source_info: quoteSrcInfo,
        note: String(row.note || ''),
        created_by: String(row.created_by || ''),
        created_at: Number(row.created_at || 0),
        editable: false,
        can_edit_in_ledger: canEditInLedger,
      })
      return
    }

    if (origin === 'contract') {
      if (!canFin) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      const row = ctx.db.prepare(`SELECT * FROM contracts WHERE id = ?`).get(id) as any
      if (!row) throw ctx.fail(404, `合同 #${id} 不存在`)
      const proj = resolveProj(row.project_id)
      checkDept(proj.department_id)
      const msCnt = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM contract_milestones WHERE contract_id = ?`).get(id) as any)?.c ?? 0)
      const invCnt = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM invoices WHERE contract_id = ?`).get(id) as any)?.c ?? 0)
      const paySum = Number((ctx.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE contract_id = ?`).get(id) as any)?.s ?? 0)
      const subCnt = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM contract_subcontracts WHERE contract_id = ?`).get(id) as any)?.c ?? 0)
      const contractSrcInfo = inspectSourceRef(ctx.db, user, row.source_ref)
      ctx.ok({
        origin: 'contract',
        id: Number(row.id),
        project_id: proj.project_id,
        project_name: String(row.project_name || proj.project_name || ''),
        side: row.contract_side === 'subcontract' ? 'subcontract' : 'client',
        contract_no: String(row.contract_no || ''),
        customer_name: String(row.customer_name || ''),
        party_name: String(row.customer_name || ''),
        signing_entity: String(row.signing_entity || ''),
        amount: round2(Number(row.total_amount || 0)),
        total_amount: round2(Number(row.total_amount || 0)),
        date: String(row.sign_date || ''),
        sign_date: String(row.sign_date || ''),
        status: String(row.status || 'active'),
        source_ref: contractSrcInfo.raw,
        source_info: contractSrcInfo,
        note: String(row.note || ''),
        created_by: String(row.created_by || ''),
        created_at: Number(row.created_at || 0),
        summary: {
          milestone_count: msCnt,
          invoice_count: invCnt,
          paid_sum: round2(paySum),
          subcontract_count: subCnt,
        },
        editable: false,
      })
      return
    }

    if (origin === 'subcontract') {
      if (!canFin) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      const row = ctx.db
        .prepare(
          `SELECT s.*, c.contract_no, c.project_name AS contract_project_name,
                  c.customer_name AS contract_customer_name, c.project_id AS contract_project_id
           FROM contract_subcontracts s
           JOIN contracts c ON c.id = s.contract_id
           WHERE s.id = ?`,
        )
        .get(id) as any
      if (!row) throw ctx.fail(404, `分包记录 #${id} 不存在`)
      const proj = resolveProj(row.project_id || row.contract_project_id)
      checkDept(proj.department_id)
      const subAmt = round2(Number(row.subcontract_amount || 0))
      const invAmt = round2(Number(row.invoiced_amount || 0))
      const createdAt = Number(row.created_at || 0)
      const subConSrcInfo = inspectSourceRef(ctx.db, user, row.contract_source_ref)
      const subInvSrcInfo = inspectSourceRef(ctx.db, user, row.invoice_source_ref)
      ctx.ok({
        origin: 'subcontract',
        id: Number(row.id),
        project_id: proj.project_id,
        contract_id: Number(row.contract_id),
        contract_no: String(row.contract_no || ''),
        contract_project_name: String(row.contract_project_name || ''),
        contract_customer_name: String(row.contract_customer_name || ''),
        vendor_name: String(row.vendor_name || ''),
        party_name: String(row.vendor_name || ''),
        specialty: String(row.specialty || ''),
        amount: subAmt,
        subcontract_amount: subAmt,
        paid_amount: round2(Number(row.paid_amount || 0)),
        invoiced_amount: invAmt,
        missing_invoice_amount: Math.max(0, round2(subAmt - invAmt)),
        status: String(row.status || 'active'),
        contract_source_ref: subConSrcInfo.raw,
        contract_source_info: subConSrcInfo,
        invoice_source_ref: subInvSrcInfo.raw,
        invoice_source_info: subInvSrcInfo,
        source_ref: subConSrcInfo.raw || subInvSrcInfo.raw,
        date: formatDateLocal(createdAt),
        note: String(row.note || ''),
        created_by: String(row.created_by || ''),
        created_at: createdAt,
        updated_at: Number(row.updated_at || 0),
        editable: false,
      })
      return
    }

    // origin === 'invoice'
    if (!canFin) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const row = ctx.db
      .prepare(
        `SELECT i.*, c.contract_no, c.project_name AS contract_project_name, c.project_id AS contract_project_id
         FROM invoices i
         LEFT JOIN contracts c ON c.id = i.contract_id
         WHERE i.id = ?`,
      )
      .get(id) as any
    if (!row) throw ctx.fail(404, `发票 #${id} 不存在`)
    const proj = resolveProj(row.project_id || row.contract_project_id)
    checkDept(proj.department_id)
    const invSrcInfo = inspectSourceRef(ctx.db, user, row.source_ref)
    ctx.ok({
      origin: 'invoice',
      id: Number(row.id),
      project_id: proj.project_id,
      contract_id: row.contract_id ? Number(row.contract_id) : null,
      contract_no: String(row.contract_no || ''),
      contract_project_name: String(row.contract_project_name || ''),
      subcontract_id: row.subcontract_id ? Number(row.subcontract_id) : null,
      invoice_no: String(row.invoice_no || ''),
      issuer_entity: String(row.issuer_entity || ''),
      buyer_name: String(row.buyer_name || ''),
      amount: round2(Number(row.amount || 0)),
      date: String(row.issue_date || ''),
      issue_date: String(row.issue_date || ''),
      invoice_type: String(row.invoice_type || ''),
      tax_rate: String(row.tax_rate || ''),
      status: String(row.status || 'valid'),
      invoice_side: row.invoice_side === 'input' ? 'input' : 'output',
      source_ref: invSrcInfo.raw,
      source_info: invSrcInfo,
      note: String(row.note || ''),
      created_by: String(row.created_by || ''),
      created_at: Number(row.created_at || 0),
      editable: false,
    })
  })

  // 2) 单项目完整 3 级报价树（支持 id 或 projectName 查询）
  router.add('GET', '/api/projects/:id/tree', async (ctx) => {
    const user = requireActiveReader(ctx)
    const rawId = (ctx.params.id ?? '').trim()
    const projectName = (ctx.query.get('projectName') ?? ctx.query.get('project_name') ?? '').trim() || undefined
    let projectId: number | undefined
    if (rawId && rawId !== '0') {
      if (!/^\d+$/.test(rawId)) throw ctx.fail(400, '无效的项目编号')
      projectId = Number(rawId)
    }
    if (!projectId && !projectName) throw ctx.fail(400, '请提供项目编号或项目名称')
    const tree = getProjectTree(ctx.db, user, { projectId, projectName })
    if (!tree) throw ctx.fail(404, '未找到该项目报价树或无权访问')
    ctx.ok(tree)
  })

  // 3) 新增报价 / 修订轮次 / 最终成交价（id=0 时按 project_name 匹配或自动建档）
  router.add('POST', '/api/projects/:id/quote-entries', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    const body = (await ctx.readJson()) ?? {}
    const rawId = (ctx.params.id ?? '').trim()
    const projectId = /^\d+$/.test(rawId) && Number(rawId) > 0 ? Number(rawId) : Number(body.project_id ?? body.projectId ?? 0)
    const side = String(body.side ?? 'client').trim() || 'client'
    let deptId: number | null = null
    if (projectId > 0) {
      const proj = ctx.db.prepare(`SELECT department_id FROM project_tracks WHERE id = ?`).get(projectId) as
        | { department_id: number | null }
        | undefined
      if (!proj) throw ctx.fail(404, `项目 #${projectId} 不存在`)
      deptId = proj.department_id
    } else {
      const dRaw = Number(body.department_id ?? body.departmentId ?? 0)
      if (Number.isInteger(dRaw) && dRaw > 0) deptId = dRaw
    }
    const user = requireEntryWriter(ctx, side, deptId)
    if (deptId && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    try {
      const entry = addProjectQuoteEntry(
        ctx.db,
        {
          ...body,
          project_id: projectId > 0 ? projectId : undefined,
        },
        user.username,
        ctx.nowMs(),
      )
      const sessionIdRaw = Number(body.session_id ?? body.sessionId ?? 0)
      if (Number.isInteger(sessionIdRaw) && sessionIdRaw > 0) {
        const own = ctx.db
          .prepare(`SELECT user_id FROM chat_sessions WHERE id = ?`)
          .get(sessionIdRaw) as { user_id: number } | undefined
        if (own && Number(own.user_id) === Number(user.id)) clearPendingDraft(ctx.db, sessionIdRaw)
      }
      const tree = getProjectTree(ctx.db, user, { projectId: entry.project_id })
      ctx.ok({ entry, tree })
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '新增报价树记录失败'))
    }
  })

  // 4) 修改报价树记录（或标记当前生效最终价）
  router.add('PUT', '/api/projects/quote-entries/:entryId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let entryId: number
    try {
      entryId = parsePositiveId(ctx.params.entryId, '记录编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的记录编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT e.side, e.created_by, p.department_id
         FROM project_quote_entries e
         JOIN project_tracks p ON p.id = e.project_id
         WHERE e.id = ?`,
      )
      .get(entryId) as { side: string; created_by: string; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
    const user = requireEntryWriter(ctx, existing.side, existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (
      existing.side === 'client' &&
      Number(user.is_admin) !== 1 &&
      !hasFeature(user, 'can_view_all_quotes') &&
      existing.created_by !== user.username
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const body = (await ctx.readJson()) ?? {}
    try {
      const updated = updateProjectQuoteEntry(ctx.db, entryId, body, user.username, ctx.nowMs())
      if (!updated) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      if (err?.status) throw err
      throw ctx.fail(400, String(err?.message ?? '更新报价记录失败'))
    }
  })

  // 5) 删除报价树记录
  router.add('DELETE', '/api/projects/quote-entries/:entryId', async (ctx) => {
    ensureProjectTreeSchema(ctx.db)
    let entryId: number
    try {
      entryId = parsePositiveId(ctx.params.entryId, '记录编号')
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '无效的记录编号'))
    }
    const existing = ctx.db
      .prepare(
        `SELECT e.side, e.created_by, p.department_id
         FROM project_quote_entries e
         JOIN project_tracks p ON p.id = e.project_id
         WHERE e.id = ?`,
      )
      .get(entryId) as { side: string; created_by: string; department_id: number | null } | undefined
    if (!existing) throw ctx.fail(404, `报价记录 #${entryId} 不存在`)
    const user = requireEntryWriter(ctx, existing.side, existing.department_id)
    if (existing.department_id && Number(user.is_admin) !== 1 && !canAccessDepartment(ctx.db, user, existing.department_id)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    if (
      existing.side === 'client' &&
      Number(user.is_admin) !== 1 &&
      !hasFeature(user, 'can_view_all_quotes') &&
      existing.created_by !== user.username
    ) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    deleteProjectQuoteEntry(ctx.db, entryId, user.username, ctx.nowMs())
    ctx.ok({ deleted: true, id: entryId })
  })
}
