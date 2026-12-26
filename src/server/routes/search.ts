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

// ==================== 需求 7：Everything 风格极速全局搜索 ====================

interface FastSearchItem {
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
}

interface InternalFastItem extends FastSearchItem {
  _haystack: string
  _titleLower: string
  _relLower: string
  _deptLower: string
  _deptCode: string
  _score: number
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
        ext = ext.replace(/^\./, '').replace(/^\./, '')
        if (ext) extFilters.push(ext)
      }
      continue
    }
    if (token.startsWith('*.')) {
      const ext = token.slice(2).trim().toLowerCase().replace(/^\./, '')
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

const FAST_INDEX_READY = new WeakSet<Database.Database>()
const FAST_INDEX_SIGNATURES = new WeakMap<Database.Database, Map<string, string>>()

function fastIndexMeta(db: Database.Database): Map<string, string> {
  const tableSpecs: Array<{ kind: string; table: string; tsCol: string; select: string }> = [
    {
      kind: 'indexed_file',
      table: 'indexed_files',
      tsCol: 'updated_at',
      select: `SELECT 'indexed_file', id, space_id, NULL, rel_path, rel_path, file_ext FROM indexed_files`,
    },
    {
      kind: 'kb_doc',
      table: 'kb_documents',
      tsCol: 'updated_at',
      select: `SELECT 'kb_doc', id, space_id, NULL, title, COALESCE(source_path, ''), category FROM kb_documents`,
    },
    {
      kind: 'workspace_file',
      table: 'workspace_files',
      tsCol: 'updated_at',
      select: `SELECT 'workspace_file', id, NULL, department_id, file_name, rel_path, COALESCE(description, '') FROM workspace_files`,
    },
    {
      kind: 'company_cert',
      table: 'company_certs',
      tsCol: 'created_at',
      select: `SELECT 'company_cert', id, NULL, NULL, cert_name, cert_no, holder_entity FROM company_certs`,
    },
    {
      kind: 'registered_staff',
      table: 'registered_staff',
      tsCol: 'created_at',
      select: `SELECT 'registered_staff', id, NULL, NULL, person_name, specialty, cert_no FROM registered_staff`,
    },
    {
      kind: 'contract',
      table: 'contracts',
      tsCol: 'created_at',
      select: `SELECT 'contract', id, NULL, NULL, customer_name, COALESCE(contract_no, ''), project_name FROM contracts`,
    },
  ]
  const changed: Array<{ kind: string; select: string; count: number }> = []
  let known = FAST_INDEX_SIGNATURES.get(db)
  if (!known) {
    known = new Map<string, string>()
    FAST_INDEX_SIGNATURES.set(db, known)
  }
  for (const spec of tableSpecs) {
    let count = 0
    let maxTs = 0
    try {
      const row = db
        .prepare(`SELECT COUNT(*) AS c, COALESCE(MAX(${spec.tsCol}), 0) AS m FROM ${spec.table}`)
        .get() as { c: number; m: number } | undefined
      count = Number(row?.c ?? 0)
      maxTs = Number(row?.m ?? 0)
    } catch {
      continue
    }
    const signature = `${count}:${maxTs}`
    if (known.get(spec.kind) !== signature) {
      changed.push({ kind: spec.kind, select: spec.select, count })
    }
  }
  try {
    if (!FAST_INDEX_READY.has(db)) {
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS fast_files_fts USING fts5(
           kind UNINDEXED, record_id UNINDEXED, space_id UNINDEXED, dept_id UNINDEXED,
           title, rel_path, extra, tokenize = 'unicode61'
         )`,
      )
      FAST_INDEX_READY.add(db)
    }
    if (changed.length > 0) {
      const tx = db.transaction(() => {
        for (const spec of changed) {
          db.prepare(`DELETE FROM fast_files_fts WHERE kind = ?`).run(spec.kind)
          // 万级大表不阻塞首包：仍由带索引的实时表查询兜底，小表同步进 FTS 供复用
          if (spec.count <= 3000) {
            db.prepare(
              `INSERT INTO fast_files_fts (kind, record_id, space_id, dept_id, title, rel_path, extra) ${spec.select}`,
            ).run()
          }
        }
      })
      tx()
      for (const spec of tableSpecs) {
        try {
          const row = db
            .prepare(`SELECT COUNT(*) AS c, COALESCE(MAX(${spec.tsCol}), 0) AS m FROM ${spec.table}`)
            .get() as { c: number; m: number } | undefined
          known.set(spec.kind, `${Number(row?.c ?? 0)}:${Number(row?.m ?? 0)}`)
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* FTS 不可用时仍走带索引查询兜底 */
  }
  return known
}

function makeFastItem(
  base: FastSearchItem,
  extraSearchText: string,
  deptCode = '',
): InternalFastItem {
  const titleLower = base.title.toLowerCase()
  const relLower = base.relPath.toLowerCase()
  const fullLower = base.fullPath.toLowerCase()
  const parentLower = base.parentPath.toLowerCase()
  const deptLower = base.deptName.toLowerCase()
  const haystack = [
    titleLower,
    relLower,
    fullLower,
    parentLower,
    deptLower,
    deptCode.toLowerCase(),
    base.ext.toLowerCase(),
    str(extraSearchText).toLowerCase(),
  ].join('\n')
  return {
    ...base,
    _haystack: haystack,
    _titleLower: titleLower,
    _relLower: relLower,
    _deptLower: `${deptLower}\n${deptCode.toLowerCase()}`,
    _deptCode: deptCode.toLowerCase(),
    _score: 0,
  }
}

function extMatchesFast(item: InternalFastItem, filters: string[]): boolean {
  if (filters.length === 0) return true
  const ext = item.ext.toLowerCase()
  const nameLower = baseNamePosix(item.relPath || item.title).toLowerCase()
  const titleLower = item.title.toLowerCase()
  return filters.some((f) => {
    const clean = f.toLowerCase().replace(/^\./, '')
    if (!clean) return true
    if (ext && ext === clean) return true
    if (nameLower.endsWith(`.${clean}`) || titleLower.endsWith(`.${clean}`)) return true
    if (clean.includes('.') && item._relLower.endsWith(`.${clean}`)) return true
    return false
  })
}

function deptMatchesFast(item: InternalFastItem, value: string): boolean {
  const v = value.toLowerCase()
  return (
    item._deptLower.includes(v) ||
    item.deptName.toLowerCase().includes(v) ||
    item._relLower.includes(v) ||
    item.fullPath.toLowerCase().includes(v) ||
    item.parentPath.toLowerCase().includes(v) ||
    item.title.toLowerCase().includes(v)
  )
}

function matchesFastQuery(item: InternalFastItem, parsed: ParsedFastQuery): boolean {
  for (const term of parsed.terms) {
    if (!item._haystack.includes(term)) return false
  }
  if (!extMatchesFast(item, parsed.extFilters)) return false
  for (const dept of parsed.deptFilters) {
    if (!deptMatchesFast(item, dept)) return false
  }
  return true
}

function scoreFastItem(item: InternalFastItem, parsed: ParsedFastQuery): number {
  let score = 0
  for (const term of parsed.terms) {
    if (item._titleLower === term) score += 50
    else if (item._titleLower.startsWith(term)) score += 25
    else if (item._titleLower.includes(term)) score += 15
    else if (item._relLower.includes(term)) score += 8
    else score += 2
  }
  if (parsed.extFilters.length > 0) score += 3
  if (parsed.deptFilters.length > 0) score += 3
  return score
}

function fastPrecheck(
  parsed: ParsedFastQuery,
  relLower: string,
  titleLower: string,
  extraLower: string,
  extLower: string,
  spaceLower: string,
  deptLower: string,
  deptCodeLower: string,
): boolean {
  for (let i = 0; i < parsed.terms.length; i++) {
    const term = parsed.terms[i]
    if (
      !(
        relLower.includes(term) ||
        titleLower.includes(term) ||
        extraLower.includes(term) ||
        extLower.includes(term) ||
        spaceLower.includes(term) ||
        deptLower.includes(term) ||
        deptCodeLower.includes(term)
      )
    ) {
      return false
    }
  }
  if (parsed.extFilters.length > 0) {
    let extOk = false
    for (let i = 0; i < parsed.extFilters.length; i++) {
      const filter = parsed.extFilters[i]
      const clean = filter.toLowerCase().replace(/^\./, '')
      if (!clean) {
        extOk = true
        break
      }
      if (
        extLower === clean ||
        relLower.endsWith(`.${clean}`) ||
        titleLower.endsWith(`.${clean}`)
      ) {
        extOk = true
        break
      }
    }
    if (!extOk) return false
  }
  for (let i = 0; i < parsed.deptFilters.length; i++) {
    const dept = parsed.deptFilters[i]
    if (
      !(
        deptLower.includes(dept) ||
        deptCodeLower.includes(dept) ||
        relLower.includes(dept) ||
        spaceLower.includes(dept) ||
        titleLower.includes(dept)
      )
    ) {
      return false
    }
  }
  return true
}

function collectFastItems(
  db: Database.Database,
  user: any,
  includeHistorical: boolean,
  parsed: ParsedFastQuery,
): InternalFastItem[] {
  const items: InternalFastItem[] = []
  const allowedSpaceIds = getSpaceScope(db, user)
  const docAllowedDeptIds =
    Number(user?.is_admin) === 1 && !isDefaultMemberUser(user)
      ? null
      : getAccessibleDepartmentIds(db, user)
  const docDeptClause = deptScopeSql(docAllowedDeptIds, 'department_id')

  const spaceMap = new Map<number, { name: string; code: string }>()
  const deptRows: Array<{
    id: number
    code: string
    name: string
    enabled: number
    nas_space_ids_json: string
  }> = []
  try {
    const depts = db
      .prepare(`SELECT id, code, name, enabled, nas_space_ids_json FROM departments ORDER BY id ASC`)
      .all() as typeof deptRows
    deptRows.push(...depts)
  } catch {
    /* ignore */
  }
  const deptMap = new Map<number, { id: number; code: string; name: string; enabled: number }>()
  const deptSearchMap = new Map<number, { nameLower: string; codeLower: string }>()
  const spaceDeptMap = new Map<number, { id: number; code: string; name: string }>()
  for (const dept of deptRows) {
    const meta = {
      id: Number(dept.id),
      code: str(dept.code),
      name: str(dept.name),
      enabled: Number(dept.enabled ?? 1),
    }
    deptMap.set(meta.id, meta)
    deptSearchMap.set(meta.id, { nameLower: meta.name.toLowerCase(), codeLower: meta.code.toLowerCase() })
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
        spaceMap.set(Number(s.id), { name: str(s.name), code: str(s.code) })
      }
    } catch {
      /* ignore */
    }
  }

  const spaceInfoMap = new Map<
    number,
    { name: string; nameLower: string; deptId: number | null; deptName: string; deptNameLower: string; deptCodeLower: string }
  >()
  for (const [sid, info] of spaceMap) {
    const d = spaceDeptMap.get(sid)
    spaceInfoMap.set(sid, {
      name: info.name,
      nameLower: info.name.toLowerCase(),
      deptId: d?.id ?? null,
      deptName: d?.name ?? '',
      deptNameLower: (d?.name ?? '').toLowerCase(),
      deptCodeLower: (d?.code ?? '').toLowerCase(),
    })
  }

  if (allowedSpaceIds.length > 0) {
    try {
      const placeholders = allowedSpaceIds.map(() => '?').join(', ')
      const indexedRows = db
        .prepare(
          `SELECT id, space_id, rel_path, archive_parent, file_ext, mtime_ms, file_size, updated_at
             FROM indexed_files
            WHERE space_id IN (${placeholders})`,
        )
        .all(...allowedSpaceIds) as any[]
      for (const row of indexedRows) {
        const id = Number(row.id)
        const spaceId = Number(row.space_id)
        const relPath = normalizeRelPath(row.rel_path)
        const relLower = relPath.toLowerCase()
        const ext = normalizeExt(row.file_ext || extOfPath(relPath))
        const extraLower = str(row.archive_parent).toLowerCase()
        const info = spaceInfoMap.get(spaceId)
        const spaceNameLower = info?.nameLower ?? ''
        const deptNameLower = info?.deptNameLower ?? ''
        const deptCodeLower = info?.deptCodeLower ?? ''
        if (!fastPrecheck(parsed, relLower, relLower, extraLower, ext, spaceNameLower, deptNameLower, deptCodeLower)) {
          continue
        }
        const title = baseNamePosix(relPath) || relPath || `文件 #${id}`
        const fullPath = info?.name ? `${info.name}/${relPath}` : relPath
        const spaceDept = spaceDeptMap.get(spaceId)
        items.push(
          makeFastItem(
            {
              kind: 'indexed_file',
              id,
              title,
              relPath,
              fullPath,
              parentPath: parentPathPosix(relPath),
              spaceId,
              deptId: info?.deptId ?? null,
              deptName: info?.deptName ?? '',
              ext,
              size: Number(row.file_size ?? 0) || 0,
              mtimeMs: Number(row.mtime_ms ?? row.updated_at ?? 0) || 0,
              sourceRef: `nas:${spaceId}:${relPath}`,
              route: '#/kb',
              isLatest: true,
              versionLabel: '',
            },
            [row.archive_parent, row.file_ext].filter(Boolean).join(' '),
            spaceDept?.code ?? '',
          ),
        )
      }
    } catch {
      /* ignore */
    }

    try {
      const placeholders = allowedSpaceIds.map(() => '?').join(', ')
      const kbRows = db
        .prepare(
          `SELECT id, space_id, department_id, title, category, source_path, updated_at, version_label, is_latest
             FROM kb_documents
            WHERE space_id IN (${placeholders}) ${docDeptClause.sql}`,
        )
        .all(...allowedSpaceIds, ...docDeptClause.params) as any[]
      for (const row of kbRows) {
        const isLatest = Number(row.is_latest ?? 1) === 1
        if (!includeHistorical && !isLatest) continue
        const id = Number(row.id)
        const spaceId = Number(row.space_id)
        const relPath = normalizeRelPath(row.source_path)
        const titleRaw = str(row.title)
        const titleLower = titleRaw.toLowerCase()
        const relLower = relPath.toLowerCase()
        const ext = extOfPath(relPath)
        const extraLower = str(row.category).toLowerCase()
        const info = spaceInfoMap.get(spaceId)
        if (
          !fastPrecheck(
            parsed,
            relLower,
            titleLower,
            extraLower,
            ext,
            info?.nameLower ?? '',
            info?.deptNameLower ?? '',
            info?.deptCodeLower ?? '',
          )
        ) {
          continue
        }
        const title = titleRaw || baseNamePosix(relPath) || `文档 #${id}`
        const fullPath = info?.name && relPath ? `${info.name}/${relPath}` : relPath || title
        const spaceDept = spaceDeptMap.get(spaceId)
        items.push(
          makeFastItem(
            {
              kind: 'kb_doc',
              id,
              title,
              relPath,
              fullPath,
              parentPath: parentPathPosix(relPath),
              spaceId,
              deptId: info?.deptId ?? null,
              deptName: info?.deptName ?? '',
              ext,
              size: 0,
              mtimeMs: Number(row.updated_at ?? 0) || 0,
              sourceRef: relPath ? `nas:${spaceId}:${relPath}` : `kb:${id}`,
              route: `#/kb?doc=${id}`,
              isLatest,
              versionLabel: str(row.version_label),
            },
            [row.category, relPath].filter(Boolean).join(' '),
            spaceDept?.code ?? '',
          ),
        )
      }
    } catch {
      /* ignore */
    }
  }

  const allowedDeptIds: number[] = []
  for (const dept of deptRows) {
    const id = Number(dept.id)
    if (Number(dept.enabled ?? 1) !== 1) continue
    if (getDepartmentRole(db, user, id) !== 'none') allowedDeptIds.push(id)
  }
  if (allowedDeptIds.length > 0) {
    try {
      const placeholders = allowedDeptIds.map(() => '?').join(', ')
      const wsRows = db
        .prepare(
          `SELECT id, department_id, file_name, rel_path, file_ext, byte_size, version_no, is_latest, description, updated_at
             FROM workspace_files
            WHERE department_id IN (${placeholders})`,
        )
        .all(...allowedDeptIds) as any[]
      for (const row of wsRows) {
        const isLatest = Number(row.is_latest ?? 1) === 1
        if (!includeHistorical && !isLatest) continue
        const id = Number(row.id)
        const deptId = Number(row.department_id)
        const dept = deptMap.get(deptId)
        if (!dept) continue
        const relPath = normalizeRelPath(row.rel_path)
        const titleRaw = str(row.file_name)
        const titleLower = titleRaw.toLowerCase()
        const relLower = relPath.toLowerCase()
        const extraLower = str(row.description).toLowerCase()
        const ext = normalizeExt(row.file_ext || extOfPath(titleRaw))
        const deptSearch = deptSearchMap.get(deptId)
        if (
          !fastPrecheck(
            parsed,
            relLower,
            titleLower,
            extraLower,
            ext,
            '',
            deptSearch?.nameLower ?? '',
            deptSearch?.codeLower ?? '',
          )
        ) {
          continue
        }
        const title = titleRaw || baseNamePosix(relPath) || `成果文件 #${id}`
        const fullPath = dept.name ? `${dept.name}/${relPath}` : relPath
        const versionNo = Number(row.version_no ?? 1) || 1
        const versionLabel = versionNo > 1 ? `v${versionNo}` : ''
        items.push(
          makeFastItem(
            {
              kind: 'workspace_file',
              id,
              title,
              relPath,
              fullPath,
              parentPath: parentPathPosix(relPath),
              spaceId: null,
              deptId,
              deptName: dept.name,
              ext,
              size: Number(row.byte_size ?? 0) || 0,
              mtimeMs: Number(row.updated_at ?? 0) || 0,
              sourceRef: `output:${id}`,
              route: dept.code ? `#/dept/${encodeURIComponent(dept.code)}?file=${id}` : `#/kb?workspace=${id}`,
              isLatest,
              versionLabel,
            },
            str(row.description),
            dept.code,
          ),
        )
      }
    } catch {
      /* ignore */
    }
  }

  if (hasDepartmentPlugin(db, user, 'company_certs')) {
    try {
      const certRows = db
        .prepare(
          `SELECT id, cert_name, cert_category, cert_no, holder_entity, source_ref, version_label, is_latest, created_at
             FROM company_certs`,
        )
        .all() as any[]
      for (const row of certRows) {
        const isLatest = Number(row.is_latest ?? 1) === 1
        if (!includeHistorical && !isLatest) continue
        const id = Number(row.id)
        const title = str(row.cert_name) || `证照 #${id}`
        const extra = [row.cert_no, row.holder_entity, row.cert_category].filter(Boolean).join(' ')
        if (!fastPrecheck(parsed, '', title.toLowerCase(), extra.toLowerCase(), '', '', '', '')) continue
        items.push(
          makeFastItem(
            {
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
              route: `#/certs?id=${id}`,
              isLatest,
              versionLabel: str(row.version_label),
            },
            extra,
          ),
        )
      }
    } catch {
      /* ignore */
    }
  }

  if (hasDepartmentPlugin(db, user, 'registered_staff')) {
    try {
      const staffRows = db
        .prepare(
          `SELECT id, person_name, id_card_masked, specialty, cert_no, reg_unit, version_label, is_latest, created_at
             FROM registered_staff`,
        )
        .all() as any[]
      for (const row of staffRows) {
        const isLatest = Number(row.is_latest ?? 1) === 1
        if (!includeHistorical && !isLatest) continue
        const id = Number(row.id)
        const title = str(row.person_name) || `注册人员 #${id}`
        const extra = [row.specialty, row.cert_no, row.reg_unit, row.id_card_masked].filter(Boolean).join(' ')
        if (!fastPrecheck(parsed, '', title.toLowerCase(), extra.toLowerCase(), '', '', '', '')) continue
        items.push(
          makeFastItem(
            {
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
              route: `#/staff?id=${id}`,
              isLatest,
              versionLabel: str(row.version_label),
            },
            extra,
          ),
        )
      }
    } catch {
      /* ignore */
    }
  }

  if (hasFeature(user, 'can_view_finance')) {
    try {
      const contractRows = db
        .prepare(
          `SELECT id, contract_no, customer_name, project_name, signing_entity, status, source_ref, note, created_at
             FROM contracts`,
        )
        .all() as any[]
      for (const row of contractRows) {
        const id = Number(row.id)
        const contractNo = str(row.contract_no)
        const customer = str(row.customer_name)
        const title = contractNo ? `${customer || '合同'} · ${contractNo}` : customer || `合同 #${id}`
        const extra = [contractNo, row.project_name, row.signing_entity, row.status, row.note]
          .filter(Boolean)
          .join(' ')
        if (!fastPrecheck(parsed, '', title.toLowerCase(), extra.toLowerCase(), '', '', '', '')) continue
        items.push(
          makeFastItem(
            {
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
              route: `#/contracts?id=${id}`,
              isLatest: true,
              versionLabel: '',
            },
            extra,
          ),
        )
      }
    } catch {
      /* ignore */
    }
  }

  return items
}

function toPublicFastItem(item: InternalFastItem): FastSearchItem {
  return {
    kind: item.kind,
    id: item.id,
    title: item.title,
    relPath: item.relPath,
    fullPath: item.fullPath,
    parentPath: item.parentPath,
    spaceId: item.spaceId,
    deptId: item.deptId,
    deptName: item.deptName,
    ext: item.ext,
    size: item.size,
    mtimeMs: item.mtimeMs,
    sourceRef: item.sourceRef,
    route: item.route,
    isLatest: item.isLatest,
    versionLabel: item.versionLabel,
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
    const allowedDeptIds =
      Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
        ? null
        : getAccessibleDepartmentIds(ctx.db, user)
    if (allowedSpaceIds.length > 0) {
      addKbDocs(ctx, query, includeHistorical, allowedSpaceIds, allowedDeptIds, items)
    }
    if (hasDepartmentPlugin(ctx.db, user, 'company_certs')) {
      addCompanyCerts(ctx, query, includeHistorical, items)
    }
    if (hasDepartmentPlugin(ctx.db, user, 'registered_staff')) {
      addRegisteredStaff(ctx, query, includeHistorical, items)
    }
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

  router.add('GET', '/api/search/fast', async (ctx) => {
    const startedAt = performance.now()
    const user = ctx.requireUser()
    const query = str(ctx.query.get('q') ?? '').trim()
    const rawLimit = Number(ctx.query.get('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50
    if (!query) {
      const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100
      ctx.ok({ items: [], total: 0, query, mode: 'fast', elapsedMs })
      return
    }
    const includeHistorical = parseIncludeHistorical(ctx)
    const parsed = parseFastQuery(query)
    try {
      fastIndexMeta(ctx.db)
    } catch {
      /* 忽略索引同步失败，查询仍走实时表 */
    }
    const all = collectFastItems(ctx.db, user, includeHistorical, parsed)
    const matched = all.filter((item) => matchesFastQuery(item, parsed))
    for (const item of matched) item._score = scoreFastItem(item, parsed)
    matched.sort((a, b) => {
      if (b._score !== a._score) return b._score - a._score
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
      if (a.kind !== b.kind) return a.kind.localeCompare(b.kind)
      return a.id - b.id
    })
    const total = matched.length
    const items = matched.slice(0, limit).map(toPublicFastItem)
    const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100
    ctx.ok({ items, total, query, mode: 'fast', elapsedMs })
  })
}
