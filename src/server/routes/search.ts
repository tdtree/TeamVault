import { getSpaceScope } from '../../auth/permissions.js'
import { hasFeature } from '../../auth/permissions.js'
import { maskIdCard } from '../../ledger/certs-staff.js'
import { getDepartmentRole } from '../../departments/service.js'
import { searchFts } from '../../kb/db.js'
import type { ApiContext, AppContext, Router } from '../http.js'

type SearchKind = 'kb_doc' | 'company_cert' | 'registered_staff' | 'contract' | 'workspace_file'

interface SearchItem {
  kind: SearchKind
  id: number
  title: string
  subtitle: string
  versionLabel: string
  isLatest: boolean
  sourceRef: string
  route: string
  updatedAt: number
  score: number
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value)
}

function parseLimit(ctx: ApiContext): number {
  const raw = Number(ctx.query.get('limit') ?? '20')
  if (!Number.isFinite(raw) || raw <= 0) return 20
  return Math.min(100, Math.max(1, Math.floor(raw)))
}

function parseIncludeHistorical(ctx: ApiContext): boolean {
  const raw = String(ctx.query.get('includeHistorical') ?? ctx.query.get('include_historical') ?? '0')
    .trim()
    .toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function addKbDocs(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  allowedSpaceIds: number[],
  items: SearchItem[],
): void {
  const db = ctx.db
  const seen = new Set<number>()
  const byId = new Map<number, any>()

  const addRow = (row: any, score: number): void => {
    if (!row) return
    const id = Number(row.id)
    if (!Number.isInteger(id) || seen.has(id)) return
    if (!includeHistorical && Number(row.is_latest ?? 1) !== 1) return
    seen.add(id)
    const spaceId = Number(row.space_id)
    const sourcePath = str(row.source_path)
    const category = str(row.category)
    const subtitleParts = [category || '知识库']
    if (sourcePath) subtitleParts.push(sourcePath)
    items.push({
      kind: 'kb_doc',
      id,
      title: str(row.title) || sourcePath || `文档 #${id}`,
      subtitle: subtitleParts.join(' · '),
      versionLabel: str(row.version_label),
      isLatest: Number(row.is_latest ?? 1) === 1,
      sourceRef: sourcePath ? `nas:${spaceId}:${sourcePath}` : `kb:${id}`,
      route: `#/kb?doc=${id}`,
      updatedAt: Number(row.updated_at ?? row.created_at ?? 0) || 0,
      score,
    })
  }

  // 1) FTS5 chunk search (permission pre-filtered + latest filter)
  const ftsHits = searchFts(db, query, allowedSpaceIds, 80, includeHistorical)
  const docScores = new Map<number, number>()
  if (ftsHits.length > 0) {
    const chunkStmt = db.prepare(`SELECT doc_id FROM kb_chunks WHERE id = ?`)
    for (const hit of ftsHits) {
      const chunk = chunkStmt.get(Number(hit.chunk_id)) as { doc_id: number } | undefined
      if (!chunk) continue
      const docId = Number(chunk.doc_id)
      const prev = docScores.get(docId)
      const score = Number(hit.score) || 0
      if (prev === undefined || score > prev) docScores.set(docId, score)
    }
  }

  if (docScores.size > 0) {
    const ids = [...docScores.keys()]
    const rows = db
      .prepare(
        `SELECT id, space_id, title, category, source_path, updated_at, version_label, is_latest
           FROM kb_documents
          WHERE id IN (${ids.map(() => '?').join(', ')})
            AND space_id IN (${allowedSpaceIds.map(() => '?').join(', ')})
            ${includeHistorical ? '' : 'AND is_latest = 1'}`,
      )
      .all(...ids, ...allowedSpaceIds) as any[]
    for (const row of rows) {
      byId.set(Number(row.id), row)
      addRow(row, 100 + (docScores.get(Number(row.id)) ?? 0))
    }
  }

  // 2) Title / path / category LIKE search (also covers docs with no FTS chunks)
  const pattern = `%${escapeLike(query)}%`
  const likeRows = db
    .prepare(
      `SELECT id, space_id, title, category, source_path, updated_at, version_label, is_latest
         FROM kb_documents
        WHERE space_id IN (${allowedSpaceIds.map(() => '?').join(', ')})
          ${includeHistorical ? '' : 'AND is_latest = 1'}
          AND (title LIKE ? ESCAPE '\\' OR source_path LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC, id DESC
        LIMIT 200`,
    )
    .all(...allowedSpaceIds, pattern, pattern, pattern) as any[]
  for (const row of likeRows) {
    addRow(row, 50)
  }
}

function addCompanyCerts(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  items: SearchItem[],
): void {
  const pattern = `%${escapeLike(query)}%`
  const rows = ctx.db
    .prepare(
      `SELECT id, cert_name, cert_category, cert_no, holder_entity, source_ref,
              version_label, is_latest, created_at
         FROM company_certs
        WHERE ${includeHistorical ? '1 = 1' : 'COALESCE(is_latest, 1) = 1'}
          AND (cert_name LIKE ? ESCAPE '\\' OR cert_no LIKE ? ESCAPE '\\'
               OR holder_entity LIKE ? ESCAPE '\\' OR cert_category LIKE ? ESCAPE '\\')
        ORDER BY created_at DESC, id DESC
        LIMIT 60`,
    )
    .all(pattern, pattern, pattern, pattern) as any[]
  for (const row of rows) {
    const id = Number(row.id)
    const certNo = str(row.cert_no)
    const holder = str(row.holder_entity)
    const category = str(row.cert_category)
    items.push({
      kind: 'company_cert',
      id,
      title: str(row.cert_name) || `证照 #${id}`,
      subtitle: [category, certNo, holder].filter(Boolean).join(' · '),
      versionLabel: str(row.version_label),
      isLatest: Number(row.is_latest ?? 1) === 1,
      sourceRef: str(row.source_ref) || `company_cert:${id}`,
      route: `#/certs?id=${id}`,
      updatedAt: Number(row.created_at ?? 0) || 0,
      score: 40,
    })
  }
}

function addRegisteredStaff(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  items: SearchItem[],
): void {
  const pattern = `%${escapeLike(query)}%`
  const rows = ctx.db
    .prepare(
      `SELECT id, person_name, id_card_masked, specialty, cert_no, reg_unit,
              version_label, is_latest, created_at
         FROM registered_staff
        WHERE ${includeHistorical ? '1 = 1' : 'COALESCE(is_latest, 1) = 1'}
          AND (person_name LIKE ? ESCAPE '\\' OR specialty LIKE ? ESCAPE '\\'
               OR cert_no LIKE ? ESCAPE '\\' OR reg_unit LIKE ? ESCAPE '\\'
               OR id_card_masked LIKE ? ESCAPE '\\')
        ORDER BY created_at DESC, id DESC
        LIMIT 60`,
    )
    .all(pattern, pattern, pattern, pattern, pattern) as any[]
  for (const row of rows) {
    const id = Number(row.id)
    const masked = maskIdCard(str(row.id_card_masked))
    items.push({
      kind: 'registered_staff',
      id,
      title: str(row.person_name) || `注册人员 #${id}`,
      subtitle: [str(row.specialty), str(row.cert_no), str(row.reg_unit), masked]
        .filter(Boolean)
        .join(' · '),
      versionLabel: str(row.version_label),
      isLatest: Number(row.is_latest ?? 1) === 1,
      sourceRef: `registered_staff:${id}`,
      route: `#/staff?id=${id}`,
      updatedAt: Number(row.created_at ?? 0) || 0,
      score: 40,
    })
  }
}

function addContracts(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  items: SearchItem[],
): void {
  const pattern = `%${escapeLike(query)}%`
  let rows: any[]
  try {
    rows = ctx.db
      .prepare(
        `SELECT id, contract_no, customer_name, project_name, signing_entity, status, created_at
           FROM contracts
          WHERE contract_no LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\'
             OR project_name LIKE ? ESCAPE '\\' OR signing_entity LIKE ? ESCAPE '\\'
          ORDER BY created_at DESC, id DESC
          LIMIT 60`,
      )
      .all(pattern, pattern, pattern, pattern) as any[]
  } catch {
    return
  }
  if (!includeHistorical) {
    // contracts 表无 is_latest 字段，所有合同默认均视为最新有效记录
  }
  for (const row of rows) {
    const id = Number(row.id)
    const contractNo = str(row.contract_no)
    items.push({
      kind: 'contract',
      id,
      title: contractNo ? `${str(row.customer_name) || '合同'} · ${contractNo}` : str(row.customer_name) || `合同 #${id}`,
      subtitle: [str(row.project_name), str(row.signing_entity), str(row.status)].filter(Boolean).join(' · '),
      versionLabel: '',
      isLatest: true,
      sourceRef: `contract:${id}`,
      route: `#/contracts?id=${id}`,
      updatedAt: Number(row.created_at ?? 0) || 0,
      score: 35,
    })
  }
}

function addWorkspaceFiles(
  ctx: ApiContext,
  user: any,
  query: string,
  includeHistorical: boolean,
  items: SearchItem[],
): void {
  const db = ctx.db
  const isAdmin = Number(user?.is_admin) === 1
  const pattern = `%${escapeLike(query)}%`
  let deptIds: number[] = []
  const deptMeta = new Map<number, { code: string; name: string }>()
  try {
    const depts = db
      .prepare(`SELECT id, code, name, enabled FROM departments ORDER BY id ASC`)
      .all() as Array<{ id: number; code: string; name: string; enabled: number }>
    for (const dept of depts) {
      deptMeta.set(Number(dept.id), { code: str(dept.code), name: str(dept.name) })
      if (isAdmin) {
        deptIds.push(Number(dept.id))
      } else if (getDepartmentRole(db, user, Number(dept.id)) !== 'none') {
        deptIds.push(Number(dept.id))
      }
    }
  } catch {
    return
  }
  if (deptIds.length === 0) return
  const rows = db
    .prepare(
      `SELECT id, department_id, file_name, rel_path, file_ext, description,
              version_group_id, version_no, is_latest, updated_at
         FROM workspace_files
        WHERE department_id IN (${deptIds.map(() => '?').join(', ')})
          ${includeHistorical ? '' : 'AND is_latest = 1'}
          AND (file_name LIKE ? ESCAPE '\\' OR rel_path LIKE ? ESCAPE '\\'
               OR description LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC, id DESC
        LIMIT 60`,
    )
    .all(...deptIds, pattern, pattern, pattern) as any[]
  for (const row of rows) {
    const id = Number(row.id)
    const deptId = Number(row.department_id)
    const dept = deptMeta.get(deptId)
    const ext = str(row.file_ext)
    const versionNo = Number(row.version_no ?? 1) || 1
    const versionLabel = str(row.version_label) || (versionNo > 1 ? `v${versionNo}` : '')
    items.push({
      kind: 'workspace_file',
      id,
      title: str(row.file_name) || `成果文件 #${id}`,
      subtitle: [ext ? ext.toUpperCase() : '', str(row.description), dept?.name ?? '']
        .filter(Boolean)
        .join(' · '),
      versionLabel,
      isLatest: Number(row.is_latest ?? 1) === 1,
      sourceRef: `output:${id}`,
      route: dept?.code
        ? `#/dept/${encodeURIComponent(dept.code)}?file=${id}`
        : `#/kb?workspace=${id}`,
      updatedAt: Number(row.updated_at ?? 0) || 0,
      score: 30,
    })
  }
}

export function registerSearchRoutes(router: Router, _appCtx: AppContext): void {
  router.add('GET', '/api/search', async (ctx) => {
    const user = ctx.requireUser()
    const query = str(ctx.query.get('q') ?? '').trim()
    if (!query) {
      ctx.ok({ items: [], total: 0 })
      return
    }
    const includeHistorical = parseIncludeHistorical(ctx)
    const limit = parseLimit(ctx)

    const items: SearchItem[] = []
    const allowedSpaceIds = getSpaceScope(ctx.db, user)
    if (allowedSpaceIds.length > 0) {
      addKbDocs(ctx, query, includeHistorical, allowedSpaceIds, items)
    }
    addCompanyCerts(ctx, query, includeHistorical, items)
    addRegisteredStaff(ctx, query, includeHistorical, items)
    if (hasFeature(user, 'can_view_finance')) {
      addContracts(ctx, query, includeHistorical, items)
    }
    addWorkspaceFiles(ctx, user, query, includeHistorical, items)

    items.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.id - b.id
    })
    const total = items.length
    const sliced = items.slice(0, limit).map(({ score: _score, ...rest }) => rest)
    ctx.ok({ items: sliced, total })
  })
}
