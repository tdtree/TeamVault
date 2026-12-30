import { performance } from 'node:perf_hooks'
import type Database from 'better-sqlite3'
import {
  getAccessibleDepartmentIds,
  getSpaceScope,
  hasDepartmentPlugin,
  hasFeature,
  isDefaultMemberUser,
} from '../../auth/permissions.js'
import { maskIdCard } from '../../ledger/certs-staff.js'
import { getDepartmentRole } from '../../departments/service.js'
import { searchFts } from '../../kb/db.js'
import { cachedStatement } from '../../perf/sqlite-stmt.js'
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

function deptScopeSql(
  allowedDeptIds: number[] | null,
  col = 'department_id',
): { sql: string; params: number[] } {
  if (allowedDeptIds === null) return { sql: '', params: [] }
  if (allowedDeptIds.length === 0) return { sql: `AND ${col} IS NULL`, params: [] }
  return {
    sql: `AND (${col} IS NULL OR ${col} IN (${allowedDeptIds.map(() => '?').join(', ')}))`,
    params: allowedDeptIds,
  }
}

function addKbDocs(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  allowedSpaceIds: number[],
  allowedDeptIds: number[] | null,
  items: SearchItem[],
): void {
  const db = ctx.db
  const seen = new Set<number>()
  const byId = new Map<number, any>()
  const deptClause = deptScopeSql(allowedDeptIds, 'department_id')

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

  // 1) FTS5 chunk search (permission pre-filtered + dept + latest filter)
  const ftsHits = searchFts(db, query, allowedSpaceIds, 80, includeHistorical, allowedDeptIds)
  const docScores = new Map<number, number>()
  if (ftsHits.length > 0) {
    const chunkStmt = cachedStatement(db, `SELECT doc_id FROM kb_chunks WHERE id = ?`)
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
            AND enabled = 1
            AND space_id IN (${allowedSpaceIds.map(() => '?').join(', ')})
            ${deptClause.sql}
            ${includeHistorical ? '' : 'AND is_latest = 1'}`,
      )
      .all(...ids, ...allowedSpaceIds, ...deptClause.params) as any[]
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
          AND enabled = 1
          ${deptClause.sql}
          ${includeHistorical ? '' : 'AND is_latest = 1'}
          AND (title LIKE ? ESCAPE '\\' OR source_path LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC, id DESC
        LIMIT 200`,
    )
    .all(...allowedSpaceIds, ...deptClause.params, pattern, pattern, pattern) as any[]
  for (const row of likeRows) {
    addRow(row, 50)
  }
}

interface DeptRouteMeta {
  code: string
  enabled?: number
  enabled_plugins_json?: string
}

function queryDeptRouteRows(db: Database.Database): DeptRouteMeta[] {
  try {
    return cachedStatement(
      db,
      `SELECT code, enabled, enabled_plugins_json FROM departments ORDER BY id ASC LIMIT 200`,
    ).all() as DeptRouteMeta[]
  } catch {
    return []
  }
}

function pickDeptRoute(
  depts: DeptRouteMeta[],
  preferredCodes: string[],
  fallback: string,
  pluginCode?: string,
): string {
  const active = depts.filter((d) => Number(d.enabled ?? 1) === 1 && str(d.code))
  if (active.length === 0) return fallback
  for (const code of preferredCodes) {
    const hit = active.find((d) => str(d.code).toLowerCase() === code.toLowerCase())
    if (hit) return `#/dept/${encodeURIComponent(str(hit.code))}`
  }
  if (pluginCode) {
    const hit = active.find((d) => {
      try {
        const arr = JSON.parse(String(d.enabled_plugins_json ?? '[]'))
        return Array.isArray(arr) && arr.includes(pluginCode)
      } catch {
        return false
      }
    })
    if (hit) return `#/dept/${encodeURIComponent(str(hit.code))}`
  }
  return fallback
}

function addCompanyCerts(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  deptRouteRows: DeptRouteMeta[],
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
      route: pickDeptRoute(deptRouteRows, ['admin_ops'], '#/ledger', 'company_certs'),
      updatedAt: Number(row.created_at ?? 0) || 0,
      score: 40,
    })
  }
}

function addRegisteredStaff(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  deptRouteRows: DeptRouteMeta[],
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
      route: pickDeptRoute(deptRouteRows, ['admin_ops'], '#/ledger', 'registered_staff'),
      updatedAt: Number(row.created_at ?? 0) || 0,
      score: 40,
    })
  }
}

function addContracts(
  ctx: ApiContext,
  query: string,
  includeHistorical: boolean,
  deptRouteRows: DeptRouteMeta[],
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
      route: pickDeptRoute(deptRouteRows, ['finance', 'business'], `#/contracts?id=${id}`, 'contracts'),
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
    const depts = cachedStatement(
      db,
      `SELECT id, code, name, enabled FROM departments ORDER BY id ASC`,
    ).all() as Array<{ id: number; code: string; name: string; enabled: number }>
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

// ==================== 需求 7：Everything 风格极速全局搜索（SQL 下推 WHERE + LIMIT，无全表拉取） ====================

export interface FastSearchItem {
  kind: 'indexed_file' | 'kb_doc' | 'workspace_file' | 'company_cert' | 'registered_staff' | 'contract'
  id: number
  title: string
  relPath: string
  fullPath: string
  parentPath: string
  spaceId: number | null
  deptId: number | null
  deptName: string
  ext: string
  size: number
  mtimeMs: number
  sourceRef: string
  route: string
  isLatest: boolean
  versionLabel: string
  effectiveIndexLevel?: string
  indexLevelOverride?: string | null
  parseStatus?: string
}

export interface RunFastSearchOptions {
  query?: string
  ext?: string
  dept?: string
  spaceId?: number
  sortBy?: 'mtime' | 'relevance'
  limit?: number
  includeHistorical?: boolean
}

export interface RunFastSearchResult {
  items: FastSearchItem[]
  total: number
  query: string
  elapsedMs: number
}

interface ScoredFastItem {
  item: FastSearchItem
  score: number
}

interface ParsedFastQuery {
  terms: string[]
  extFilters: string[]
  deptFilters: string[]
}

function normalizeRelPath(value: unknown): string {
  return str(value).replace(/\\/g, '/').replace(/^\/+/, '')
}

function normalizeExt(value: unknown): string {
  return str(value).replace(/^\./, '').toLowerCase()
}

function baseNamePosix(p: string): string {
  const parts = p.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function parentPathPosix(p: string): string {
  const parts = p.split('/').filter(Boolean)
  if (parts.length <= 1) return ''
  return parts.slice(0, -1).join('/')
}

function extOfPath(p: string): string {
  const name = baseNamePosix(p)
  const idx = name.lastIndexOf('.')
  if (idx <= 0 || idx === name.length - 1) return ''
  return name.slice(idx + 1).toLowerCase()
}

function parseFastQuery(raw: string): ParsedFastQuery {
  const terms: string[] = []
  const extFilters: string[] = []
  const deptFilters: string[] = []
  const tokens = String(raw ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  for (let token of tokens) {
    if (
      (token.startsWith('"') && token.endsWith('"') && token.length >= 2) ||
      (token.startsWith("'") && token.endsWith("'") && token.length >= 2)
    ) {
      token = token.slice(1, -1)
    }
    if (!token) continue
    const lower = token.toLowerCase()
    if (lower.startsWith('ext:')) {
      const rawValue = token.slice(4).trim()
      for (const part of rawValue.split(/[,|;]+/)) {
        let ext = part.trim().toLowerCase()
        if (ext.startsWith('*.')) ext = ext.slice(2)
        ext = ext.replace(/^\.+/, '')
        if (ext) extFilters.push(ext)
      }
      continue
    }
    if (token.startsWith('*.')) {
      const ext = token.slice(2).trim().toLowerCase().replace(/^\.+/, '')
      if (ext) extFilters.push(ext)
      continue
    }
    if (lower.startsWith('dept:')) {
      const value = token.slice(5).trim().toLowerCase()
      if (value) deptFilters.push(value)
      continue
    }
    if (token.length > 1 && (token.endsWith('/') || token.endsWith('\\'))) {
      const value = token.slice(0, -1).trim().toLowerCase()
      if (value) deptFilters.push(value)
      continue
    }
    terms.push(lower)
  }
  return {
    terms,
    extFilters: [...new Set(extFilters)],
    deptFilters: [...new Set(deptFilters)],
  }
}

function sqlLikeContains(cols: string[], term: string, params: unknown[]): string {
  const pat = `%${escapeLike(term)}%`
  const parts = cols.map((c) => {
    params.push(pat)
    return `LOWER(COALESCE(${c}, '')) LIKE ? ESCAPE '\\'`
  })
  return `(${parts.join(' OR ')})`
}

function scoreFastFields(
  title: string,
  relPath: string,
  parsed: ParsedFastQuery,
): number {
  const titleLower = title.toLowerCase()
  const relLower = relPath.toLowerCase()
  let score = 0
  for (const term of parsed.terms) {
    if (titleLower === term) score += 50
    else if (titleLower.startsWith(term)) score += 25
    else if (titleLower.includes(term)) score += 15
    else if (relLower.includes(term)) score += 8
    else score += 2
  }
  if (parsed.extFilters.length > 0) score += 3
  if (parsed.deptFilters.length > 0) score += 3
  return score
}

// SQL 层前置 WHERE + LIKE + RBAC + LIMIT，绝不整表拉进 JS 拼接 _haystack
function collectFastItems(
  db: Database.Database,
  user: any,
  includeHistorical: boolean,
  parsed: ParsedFastQuery,
  limit: number,
  spaceIdFilter?: number | null,
): ScoredFastItem[] {
  const perTableLimit = Math.min(200, Math.max(limit * 2, 100))
  const results: ScoredFastItem[] = []
  let allowedSpaceIds = getSpaceScope(db, user)
  if (spaceIdFilter !== undefined && spaceIdFilter !== null && Number.isInteger(spaceIdFilter) && spaceIdFilter > 0) {
    allowedSpaceIds = allowedSpaceIds.includes(spaceIdFilter) ? [spaceIdFilter] : []
  }
  const docAllowedDeptIds =
    Number(user?.is_admin) === 1 && !isDefaultMemberUser(user)
      ? null
      : getAccessibleDepartmentIds(db, user)
  const docDeptClause = deptScopeSql(docAllowedDeptIds, 'department_id')

  const spaceMap = new Map<number, { name: string; code: string; nameLower: string }>()
  const deptRows: Array<{
    id: number
    code: string
    name: string
    enabled: number
    nas_space_ids_json: string
    enabled_plugins_json: string
  }> = []
  try {
    const depts = cachedStatement(
      db,
      `SELECT id, code, name, enabled, nas_space_ids_json, enabled_plugins_json FROM departments ORDER BY id ASC LIMIT 200`,
    ).all() as typeof deptRows
    deptRows.push(...depts)
  } catch {
    /* ignore */
  }
  const deptMap = new Map<number, { id: number; code: string; name: string; enabled: number }>()
  const spaceDeptMap = new Map<number, { id: number; code: string; name: string }>()
  for (const dept of deptRows) {
    const meta = {
      id: Number(dept.id),
      code: str(dept.code),
      name: str(dept.name),
      enabled: Number(dept.enabled ?? 1),
    }
    deptMap.set(meta.id, meta)
    try {
      const ids = JSON.parse(String(dept.nas_space_ids_json ?? '[]'))
      if (Array.isArray(ids)) {
        for (const rawId of ids) {
          const sid = Number(rawId)
          if (Number.isInteger(sid) && sid > 0 && !spaceDeptMap.has(sid)) {
            spaceDeptMap.set(sid, { id: meta.id, code: meta.code, name: meta.name })
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (allowedSpaceIds.length > 0) {
    try {
      const placeholders = allowedSpaceIds.map(() => '?').join(', ')
      const spaces = db
        .prepare(`SELECT id, name, code FROM mount_spaces WHERE id IN (${placeholders})`)
        .all(...allowedSpaceIds) as Array<{ id: number; name: string; code: string }>
      for (const s of spaces) {
        const name = str(s.name)
        spaceMap.set(Number(s.id), { name, code: str(s.code), nameLower: name.toLowerCase() })
      }
    } catch {
      /* ignore */
    }
  }

  const spaceMatchesToken = (sid: number, token: string): boolean => {
    const info = spaceMap.get(sid)
    const dept = spaceDeptMap.get(sid)
    const t = token.toLowerCase()
    return (
      Boolean(info?.nameLower.includes(t)) ||
      Boolean(info?.code.toLowerCase().includes(t)) ||
      Boolean(dept?.name.toLowerCase().includes(t)) ||
      Boolean(dept?.code.toLowerCase().includes(t))
    )
  }

  const deptMatchesToken = (deptId: number, token: string): boolean => {
    const dept = deptMap.get(deptId)
    const t = token.toLowerCase()
    return Boolean(dept?.name.toLowerCase().includes(t) || dept?.code.toLowerCase().includes(t))
  }

  const pushItem = (item: FastSearchItem): void => {
    results.push({ item, score: scoreFastFields(item.title, item.relPath, parsed) })
  }

  // 1) indexed_files（SQL 过滤路径/后缀/空间/部门词元 + LIMIT）
  if (allowedSpaceIds.length > 0) {
    try {
      const conds: string[] = [`space_id IN (${allowedSpaceIds.map(() => '?').join(', ')})`]
      const params: unknown[] = [...allowedSpaceIds]
      for (const term of parsed.terms) {
        const matchingSpaceIds = allowedSpaceIds.filter((sid) => spaceMatchesToken(sid, term))
        const parts: string[] = []
        const pat = `%${escapeLike(term)}%`
        parts.push(`LOWER(rel_path) LIKE ? ESCAPE '\\'`)
        params.push(pat)
        parts.push(`LOWER(COALESCE(archive_parent, '')) LIKE ? ESCAPE '\\'`)
        params.push(pat)
        parts.push(`LOWER(COALESCE(file_ext, '')) LIKE ? ESCAPE '\\'`)
        params.push(pat)
        if (matchingSpaceIds.length > 0) {
          parts.push(`space_id IN (${matchingSpaceIds.map(() => '?').join(', ')})`)
          params.push(...matchingSpaceIds)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      if (parsed.extFilters.length > 0) {
        const extParts: string[] = []
        for (const ext of parsed.extFilters) {
          const clean = ext.toLowerCase().replace(/^\.+/, '')
          if (!clean) continue
          extParts.push(`LOWER(COALESCE(file_ext, '')) = ?`)
          params.push(clean)
          extParts.push(`LOWER(rel_path) LIKE ? ESCAPE '\\'`)
          params.push(`%.${escapeLike(clean)}`)
        }
        if (extParts.length > 0) conds.push(`(${extParts.join(' OR ')})`)
      }
      for (const dept of parsed.deptFilters) {
        const matchingSpaceIds = allowedSpaceIds.filter((sid) => spaceMatchesToken(sid, dept))
        const parts: string[] = [`LOWER(rel_path) LIKE ? ESCAPE '\\'`]
        params.push(`%${escapeLike(dept)}%`)
        if (matchingSpaceIds.length > 0) {
          parts.push(`space_id IN (${matchingSpaceIds.map(() => '?').join(', ')})`)
          params.push(...matchingSpaceIds)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      const rows = db
        .prepare(
          `SELECT id, space_id, rel_path, file_ext, mtime_ms, file_size, updated_at,
                  effective_index_level, index_level_override, parse_status
             FROM indexed_files
            WHERE ${conds.join(' AND ')}
            ORDER BY updated_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, perTableLimit) as any[]
      for (const row of rows) {
        const id = Number(row.id)
        const spaceId = Number(row.space_id)
        const relPath = normalizeRelPath(row.rel_path)
        const info = spaceMap.get(spaceId)
        const dept = spaceDeptMap.get(spaceId)
        pushItem({
          kind: 'indexed_file',
          id,
          title: baseNamePosix(relPath) || relPath || `文件 #${id}`,
          relPath,
          fullPath: info?.name ? `${info.name}/${relPath}` : relPath,
          parentPath: parentPathPosix(relPath),
          spaceId,
          deptId: dept?.id ?? null,
          deptName: dept?.name ?? '',
          ext: normalizeExt(row.file_ext || extOfPath(relPath)),
          size: Number(row.file_size ?? 0) || 0,
          mtimeMs: Number(row.mtime_ms ?? row.updated_at ?? 0) || 0,
          sourceRef: `nas:${spaceId}:${relPath}`,
          route: '#/kb',
          isLatest: true,
          versionLabel: '',
          effectiveIndexLevel: str(row.effective_index_level) || 'meta_only',
          indexLevelOverride: row.index_level_override ? str(row.index_level_override) : null,
          parseStatus: str(row.parse_status) || 'meta_only',
        })
      }
    } catch {
      /* ignore */
    }

    // 2) kb_documents（SQL 过滤 + 部门零感知隔离 + LIMIT）
    try {
      const conds: string[] = [
        'enabled = 1',
        `space_id IN (${allowedSpaceIds.map(() => '?').join(', ')})`,
      ]
      const params: unknown[] = [...allowedSpaceIds]
      if (docDeptClause.sql) {
        conds.push(docDeptClause.sql.replace(/^\s*AND\s+/i, ''))
        params.push(...docDeptClause.params)
      }
      if (!includeHistorical) conds.push(`is_latest = 1`)
      for (const term of parsed.terms) {
        const matchingSpaceIds = allowedSpaceIds.filter((sid) => spaceMatchesToken(sid, term))
        const parts: string[] = [sqlLikeContains(['title', 'source_path', 'category'], term, params)]
        if (matchingSpaceIds.length > 0) {
          parts.push(`space_id IN (${matchingSpaceIds.map(() => '?').join(', ')})`)
          params.push(...matchingSpaceIds)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      if (parsed.extFilters.length > 0) {
        const extParts: string[] = []
        for (const ext of parsed.extFilters) {
          const clean = ext.toLowerCase().replace(/^\.+/, '')
          if (!clean) continue
          extParts.push(`LOWER(COALESCE(source_path, '')) LIKE ? ESCAPE '\\'`)
          params.push(`%.${escapeLike(clean)}`)
          extParts.push(`LOWER(COALESCE(title, '')) LIKE ? ESCAPE '\\'`)
          params.push(`%.${escapeLike(clean)}`)
        }
        if (extParts.length > 0) conds.push(`(${extParts.join(' OR ')})`)
      }
      for (const dept of parsed.deptFilters) {
        const matchingSpaceIds = allowedSpaceIds.filter((sid) => spaceMatchesToken(sid, dept))
        const parts: string[] = [sqlLikeContains(['source_path', 'title'], dept, params)]
        if (matchingSpaceIds.length > 0) {
          parts.push(`space_id IN (${matchingSpaceIds.map(() => '?').join(', ')})`)
          params.push(...matchingSpaceIds)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      const kbRows = db
        .prepare(
          `SELECT id, space_id, title, source_path, updated_at, version_label, is_latest
             FROM kb_documents
            WHERE ${conds.join(' AND ')}
            ORDER BY updated_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, perTableLimit) as any[]
      for (const row of kbRows) {
        const id = Number(row.id)
        const spaceId = Number(row.space_id)
        const relPath = normalizeRelPath(row.source_path)
        const info = spaceMap.get(spaceId)
        const dept = spaceDeptMap.get(spaceId)
        const title = str(row.title) || baseNamePosix(relPath) || `文档 #${id}`
        pushItem({
          kind: 'kb_doc',
          id,
          title,
          relPath,
          fullPath: info?.name && relPath ? `${info.name}/${relPath}` : relPath || title,
          parentPath: parentPathPosix(relPath),
          spaceId,
          deptId: dept?.id ?? null,
          deptName: dept?.name ?? '',
          ext: extOfPath(relPath),
          size: 0,
          mtimeMs: Number(row.updated_at ?? 0) || 0,
          sourceRef: relPath ? `nas:${spaceId}:${relPath}` : `kb:${id}`,
          route: `#/kb?doc=${id}`,
          isLatest: Number(row.is_latest ?? 1) === 1,
          versionLabel: str(row.version_label),
        })
      }
    } catch {
      /* ignore */
    }
  }

  // 3) workspace_files（若显式限定了 NAS 空间 id，则跳过非 NAS 表）
  const hasSpaceFilter = spaceIdFilter !== undefined && spaceIdFilter !== null && Number.isInteger(spaceIdFilter) && spaceIdFilter > 0
  const allowedDeptIds: number[] = []
  if (!hasSpaceFilter) {
    for (const dept of deptRows) {
      const id = Number(dept.id)
      if (Number(dept.enabled ?? 1) !== 1) continue
      if (getDepartmentRole(db, user, id) !== 'none') allowedDeptIds.push(id)
    }
  }
  if (allowedDeptIds.length > 0) {
    try {
      const conds: string[] = [`department_id IN (${allowedDeptIds.map(() => '?').join(', ')})`]
      const params: unknown[] = [...allowedDeptIds]
      if (!includeHistorical) conds.push(`is_latest = 1`)
      for (const term of parsed.terms) {
        const matchingDepts = allowedDeptIds.filter((did) => deptMatchesToken(did, term))
        const parts: string[] = [sqlLikeContains(['file_name', 'rel_path', 'description', 'file_ext'], term, params)]
        if (matchingDepts.length > 0) {
          parts.push(`department_id IN (${matchingDepts.map(() => '?').join(', ')})`)
          params.push(...matchingDepts)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      if (parsed.extFilters.length > 0) {
        const extParts: string[] = []
        for (const ext of parsed.extFilters) {
          const clean = ext.toLowerCase().replace(/^\.+/, '')
          if (!clean) continue
          extParts.push(`LOWER(COALESCE(file_ext, '')) = ?`)
          params.push(clean)
          extParts.push(`LOWER(COALESCE(file_name, '')) LIKE ? ESCAPE '\\'`)
          params.push(`%.${escapeLike(clean)}`)
        }
        if (extParts.length > 0) conds.push(`(${extParts.join(' OR ')})`)
      }
      for (const dept of parsed.deptFilters) {
        const matchingDepts = allowedDeptIds.filter((did) => deptMatchesToken(did, dept))
        const parts: string[] = [sqlLikeContains(['rel_path', 'file_name'], dept, params)]
        if (matchingDepts.length > 0) {
          parts.push(`department_id IN (${matchingDepts.map(() => '?').join(', ')})`)
          params.push(...matchingDepts)
        }
        conds.push(`(${parts.join(' OR ')})`)
      }
      const wsRows = db
        .prepare(
          `SELECT id, department_id, file_name, rel_path, file_ext, byte_size, version_no, is_latest, updated_at
             FROM workspace_files
            WHERE ${conds.join(' AND ')}
            ORDER BY updated_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, perTableLimit) as any[]
      for (const row of wsRows) {
        const id = Number(row.id)
        const deptId = Number(row.department_id)
        const dept = deptMap.get(deptId)
        if (!dept) continue
        const relPath = normalizeRelPath(row.rel_path)
        const titleRaw = str(row.file_name)
        const title = titleRaw || baseNamePosix(relPath) || `成果文件 #${id}`
        const versionNo = Number(row.version_no ?? 1) || 1
        pushItem({
          kind: 'workspace_file',
          id,
          title,
          relPath,
          fullPath: dept.name ? `${dept.name}/${relPath}` : relPath,
          parentPath: parentPathPosix(relPath),
          spaceId: null,
          deptId,
          deptName: dept.name,
          ext: normalizeExt(row.file_ext || extOfPath(titleRaw)),
          size: Number(row.byte_size ?? 0) || 0,
          mtimeMs: Number(row.updated_at ?? 0) || 0,
          sourceRef: `output:${id}`,
          route: dept.code ? `#/dept/${encodeURIComponent(dept.code)}?file=${id}` : `#/kb?workspace=${id}`,
          isLatest: Number(row.is_latest ?? 1) === 1,
          versionLabel: versionNo > 1 ? `v${versionNo}` : '',
        })
      }
    } catch {
      /* ignore */
    }
  }

  // 4) company_certs（仅无 ext/dept/spaceId 筛选且具插件权限时查询）
  if (!hasSpaceFilter && parsed.extFilters.length === 0 && parsed.deptFilters.length === 0 && hasDepartmentPlugin(db, user, 'company_certs')) {
    try {
      const conds: string[] = [includeHistorical ? '1 = 1' : 'COALESCE(is_latest, 1) = 1']
      const params: unknown[] = []
      for (const term of parsed.terms) {
        conds.push(sqlLikeContains(['cert_name', 'cert_no', 'holder_entity', 'cert_category'], term, params))
      }
      const certRows = db
        .prepare(
          `SELECT id, cert_name, source_ref, version_label, is_latest, created_at
             FROM company_certs
            WHERE ${conds.join(' AND ')}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, Math.min(80, perTableLimit)) as any[]
      for (const row of certRows) {
        const id = Number(row.id)
        const title = str(row.cert_name) || `证照 #${id}`
        pushItem({
          kind: 'company_cert',
          id,
          title,
          relPath: '',
          fullPath: title,
          parentPath: '',
          spaceId: null,
          deptId: null,
          deptName: '',
          ext: '',
          size: 0,
          mtimeMs: Number(row.created_at ?? 0) || 0,
          sourceRef: str(row.source_ref) || `company_cert:${id}`,
          route: pickDeptRoute(deptRows, ['admin_ops'], '#/ledger', 'company_certs'),
          isLatest: Number(row.is_latest ?? 1) === 1,
          versionLabel: str(row.version_label),
        })
      }
    } catch {
      /* ignore */
    }
  }

  // 5) registered_staff
  if (!hasSpaceFilter && parsed.extFilters.length === 0 && parsed.deptFilters.length === 0 && hasDepartmentPlugin(db, user, 'registered_staff')) {
    try {
      const conds: string[] = [includeHistorical ? '1 = 1' : 'COALESCE(is_latest, 1) = 1']
      const params: unknown[] = []
      for (const term of parsed.terms) {
        conds.push(sqlLikeContains(['person_name', 'specialty', 'cert_no', 'reg_unit', 'id_card_masked'], term, params))
      }
      const staffRows = db
        .prepare(
          `SELECT id, person_name, version_label, is_latest, created_at
             FROM registered_staff
            WHERE ${conds.join(' AND ')}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, Math.min(80, perTableLimit)) as any[]
      for (const row of staffRows) {
        const id = Number(row.id)
        const title = str(row.person_name) || `注册人员 #${id}`
        pushItem({
          kind: 'registered_staff',
          id,
          title,
          relPath: '',
          fullPath: title,
          parentPath: '',
          spaceId: null,
          deptId: null,
          deptName: '',
          ext: '',
          size: 0,
          mtimeMs: Number(row.created_at ?? 0) || 0,
          sourceRef: `registered_staff:${id}`,
          route: pickDeptRoute(deptRows, ['admin_ops'], '#/ledger', 'registered_staff'),
          isLatest: Number(row.is_latest ?? 1) === 1,
          versionLabel: str(row.version_label),
        })
      }
    } catch {
      /* ignore */
    }
  }

  // 6) contracts
  if (!hasSpaceFilter && parsed.extFilters.length === 0 && parsed.deptFilters.length === 0 && hasFeature(user, 'can_view_finance')) {
    try {
      const conds: string[] = ['1 = 1']
      const params: unknown[] = []
      for (const term of parsed.terms) {
        conds.push(sqlLikeContains(['contract_no', 'customer_name', 'project_name', 'signing_entity', 'status', 'note'], term, params))
      }
      const contractRows = db
        .prepare(
          `SELECT id, contract_no, customer_name, source_ref, created_at
             FROM contracts
            WHERE ${conds.join(' AND ')}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(...params, Math.min(80, perTableLimit)) as any[]
      for (const row of contractRows) {
        const id = Number(row.id)
        const contractNo = str(row.contract_no)
        const customer = str(row.customer_name)
        const title = contractNo ? `${customer || '合同'} · ${contractNo}` : customer || `合同 #${id}`
        pushItem({
          kind: 'contract',
          id,
          title,
          relPath: '',
          fullPath: title,
          parentPath: '',
          spaceId: null,
          deptId: null,
          deptName: '',
          ext: '',
          size: 0,
          mtimeMs: Number(row.created_at ?? 0) || 0,
          sourceRef: str(row.source_ref) || `contract:${id}`,
          route: pickDeptRoute(deptRows, ['finance', 'business'], `#/contracts?id=${id}`, 'contracts'),
          isLatest: true,
          versionLabel: '',
        })
      }
    } catch {
      /* ignore */
    }
  }

  return results
}

export function runFastSearch(
  db: Database.Database,
  user: any,
  opts: RunFastSearchOptions = {},
): RunFastSearchResult {
  const startedAt = performance.now()
  const rawQuery = str(opts.query ?? '').trim()
  const rawLimit = Number(opts.limit ?? 50)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50
  const parsed = parseFastQuery(rawQuery)
  if (opts.ext) {
    for (const part of str(opts.ext).split(/[,|;]+/)) {
      const clean = part.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+/, '')
      if (clean && !parsed.extFilters.includes(clean)) parsed.extFilters.push(clean)
    }
  }
  if (opts.dept) {
    const clean = str(opts.dept).trim().toLowerCase()
    if (clean && !parsed.deptFilters.includes(clean)) parsed.deptFilters.push(clean)
  }
  const hasAnyFilter =
    parsed.terms.length > 0 ||
    parsed.extFilters.length > 0 ||
    parsed.deptFilters.length > 0 ||
    (opts.spaceId !== undefined && opts.spaceId !== null && Number(opts.spaceId) > 0)
  if (!hasAnyFilter) {
    const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100
    return { items: [], total: 0, query: rawQuery, elapsedMs }
  }
  const spaceIdFilter =
    opts.spaceId !== undefined && opts.spaceId !== null && Number.isInteger(Number(opts.spaceId)) && Number(opts.spaceId) > 0
      ? Number(opts.spaceId)
      : null
  const matched = collectFastItems(
    db,
    user,
    opts.includeHistorical === true,
    parsed,
    limit,
    spaceIdFilter,
  )
  const sortBy = opts.sortBy === 'mtime' ? 'mtime' : 'relevance'
  matched.sort((a, b) => {
    if (sortBy === 'mtime') {
      if (b.item.mtimeMs !== a.item.mtimeMs) return b.item.mtimeMs - a.item.mtimeMs
      if (b.score !== a.score) return b.score - a.score
    } else {
      if (b.score !== a.score) return b.score - a.score
      if (b.item.mtimeMs !== a.item.mtimeMs) return b.item.mtimeMs - a.item.mtimeMs
    }
    if (a.item.kind !== b.item.kind) return a.item.kind.localeCompare(b.item.kind)
    return a.item.id - b.item.id
  })
  const total = matched.length
  const items = matched.slice(0, limit).map((m) => m.item)
  const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100
  return { items, total, query: rawQuery, elapsedMs }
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
    const deptRouteRows = queryDeptRouteRows(ctx.db)
    const allowedSpaceIds = getSpaceScope(ctx.db, user)
    const allowedDeptIds =
      Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
        ? null
        : getAccessibleDepartmentIds(ctx.db, user)
    if (allowedSpaceIds.length > 0) {
      addKbDocs(ctx, query, includeHistorical, allowedSpaceIds, allowedDeptIds, items)
    }
    if (hasDepartmentPlugin(ctx.db, user, 'company_certs')) {
      addCompanyCerts(ctx, query, includeHistorical, deptRouteRows, items)
    }
    if (hasDepartmentPlugin(ctx.db, user, 'registered_staff')) {
      addRegisteredStaff(ctx, query, includeHistorical, deptRouteRows, items)
    }
    if (hasFeature(user, 'can_view_finance')) {
      addContracts(ctx, query, includeHistorical, deptRouteRows, items)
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

  router.add('GET', '/api/search/fast', async (ctx) => {
    const user = ctx.requireUser()
    const query = str(ctx.query.get('q') ?? '').trim()
    const ext = str(ctx.query.get('ext') ?? '').trim() || undefined
    const dept = str(ctx.query.get('dept') ?? '').trim() || undefined
    const rawSpaceId = Number(ctx.query.get('spaceId') ?? ctx.query.get('space_id') ?? '')
    const spaceId = Number.isInteger(rawSpaceId) && rawSpaceId > 0 ? rawSpaceId : undefined
    const sortBy = ctx.query.get('sortBy') === 'mtime' ? 'mtime' : 'relevance'
    const rawLimit = Number(ctx.query.get('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50
    const includeHistorical = parseIncludeHistorical(ctx)
    const res = runFastSearch(ctx.db, user, {
      query,
      ext,
      dept,
      spaceId,
      sortBy,
      limit,
      includeHistorical,
    })
    ctx.ok({ ...res, mode: 'fast' })
  })
}
