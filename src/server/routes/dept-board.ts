import { canAccessSpace, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canAccessDepartment, listDepartments } from '../../departments/service.js'
import { getFileTagsMap, listAllTags } from '../../ledger/file-tagger.js'
import type { ApiContext, AppContext, Router } from '../http.js'

export interface BoardItem {
  key: string
  kind: 'nas' | 'doc' | 'output'
  source: 'nas' | 'web' | 'upload' | 'output'
  title: string
  relPath: string
  ext: string
  size: number
  updatedAt: number
  sourceRef: string
  lanPath: string
  spaceId?: number
  spaceName?: string
  docId?: number
  outputId?: number
  category?: string
  status?: string
  contentHash?: string
  dupCount?: number
  dupLocations?: string[]
  tags?: Array<{ code: string; name: string; reason: string; source: string }>
  needsTagReview?: boolean
}

function asText(value: unknown): string {
  return String(value ?? '').trim()
}

function parseId(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的部门编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的部门编号')
  return id
}

function extFromName(name: string): string {
  const clean = asText(name).replace(/\\/g, '/')
  const base = clean.includes('::') ? clean.slice(clean.lastIndexOf('::') + 2) : clean
  const last = base.split('/').pop() ?? ''
  const idx = last.lastIndexOf('.')
  return idx > 0 ? last.slice(idx + 1).toLowerCase() : ''
}

function baseTitle(relPath: string): string {
  const clean = asText(relPath).replace(/\\/g, '/')
  const base = clean.includes('::') ? clean.slice(clean.lastIndexOf('::') + 2) : clean
  return base.split('/').pop() ?? base
}

function buildLanPath(prefix: string, relPath: string): string {
  const p = asText(prefix)
  const r = asText(relPath).split('::')[0]
  if (!p || !r) return ''
  const sep = p.includes('\\') ? '\\' : '/'
  const normalizedRel = r.replace(/[\\/]+/g, sep).replace(/^[\\/]+/, '')
  return p.endsWith('\\') || p.endsWith('/') ? `${p}${normalizedRel}` : `${p}${sep}${normalizedRel}`
}

export function registerDeptBoardRoutes(router: Router, _appCtx: AppContext): void {
  router.add('GET', '/api/departments/:id/board', async (ctx) => {
    const user = ctx.requireUser()
    const deptId = parseId(ctx)
    const dept = listDepartments(ctx.db, { includeDisabled: true }).find((d) => Number(d.id) === deptId)
    if (!dept) throw ctx.fail(404, `部门 #${deptId} 不存在`)
    if (!canAccessDepartment(ctx.db, user, deptId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }

    const q = asText(ctx.query.get('q') ?? ctx.query.get('search')).toLowerCase()
    const sourceFilter = asText(ctx.query.get('source')).toLowerCase()
    const extFilter = asText(ctx.query.get('ext')).toLowerCase().replace(/^\./, '')
    const tagFilter = asText(ctx.query.get('tag'))
    const dedup = ctx.query.get('dedup') !== '0'
    const rawLimit = Number(ctx.query.get('limit') ?? '150')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.floor(rawLimit))) : 150

    // 收集该部门绑定且当前用户有权限访问的挂载空间
    const boundIds = new Set<number>(
      Array.isArray(dept.nasSpaceIds) ? dept.nasSpaceIds.map((v) => Number(v)).filter((n: number) => n > 0) : [],
    )
    const deptSpaces = ctx.db
      .prepare(`SELECT id, code, name, lan_path_prefix, ingest_mode, department_id FROM mount_spaces WHERE enabled = 1 AND department_id = ?`)
      .all(deptId) as Array<{
      id: number
      code: string
      name: string
      lan_path_prefix: string
      ingest_mode: string
      department_id: number | null
    }>
    for (const s of deptSpaces) boundIds.add(Number(s.id))

    const accessibleSpaces: Array<{
      id: number
      code: string
      name: string
      lan_path_prefix: string
      ingest_mode: string
    }> = []
    if (boundIds.size > 0) {
      const idList = Array.from(boundIds)
      const ph = idList.map(() => '?').join(',')
      const rows = ctx.db
        .prepare(`SELECT id, code, name, lan_path_prefix, ingest_mode FROM mount_spaces WHERE enabled = 1 AND id IN (${ph}) ORDER BY id ASC`)
        .all(...idList) as Array<{
        id: number
        code: string
        name: string
        lan_path_prefix: string
        ingest_mode: string
      }>
      for (const s of rows) {
        if (canAccessSpace(ctx.db, user, Number(s.id))) {
          accessibleSpaces.push(s)
        }
      }
    }

    const spaceById = new Map(accessibleSpaces.map((s) => [Number(s.id), s]))
    const allItems: BoardItem[] = []

    // 1. NAS 源文件（indexed_files）
    if (accessibleSpaces.length > 0) {
      const idList = accessibleSpaces.map((s) => Number(s.id))
      const ph = idList.map(() => '?').join(',')
      const nasRows = ctx.db
        .prepare(
          `SELECT id, space_id, rel_path, file_ext, file_size, content_hash, status, updated_at
           FROM indexed_files
           WHERE space_id IN (${ph}) AND status IN ('indexed','ocr_capped')
           ORDER BY updated_at DESC, id DESC LIMIT 400`,
        )
        .all(...idList) as Array<{
        id: number
        space_id: number
        rel_path: string
        file_ext: string
        file_size: number
        content_hash: string
        status: string
        updated_at: number
      }>
      for (const r of nasRows) {
        const sp = spaceById.get(Number(r.space_id))
        const ext = asText(r.file_ext).toLowerCase() || extFromName(r.rel_path)
        allItems.push({
          key: `nas:${r.id}`,
          kind: 'nas',
          source: 'nas',
          title: baseTitle(r.rel_path),
          relPath: r.rel_path,
          ext,
          size: Number(r.file_size ?? 0),
          updatedAt: Number(r.updated_at ?? 0),
          sourceRef: `nas:${r.space_id}:${r.rel_path}`,
          lanPath: buildLanPath(sp?.lan_path_prefix ?? '', r.rel_path),
          spaceId: Number(r.space_id),
          spaceName: sp?.name ?? '',
          status: r.status,
          contentHash: asText(r.content_hash),
        })
      }
    }

    // 2. 部门站内知识文档与零星上传（严格排除已由 NAS 列表呈现的 nas 来源）
    const docRows = ctx.db
      .prepare(
        `SELECT id, title, category, source_path, doc_source, content_hash, length(content_md) AS body_len, updated_at
         FROM kb_documents
         WHERE department_id = ? AND enabled = 1 AND doc_source IN ('web','upload')
         ORDER BY updated_at DESC, id DESC LIMIT 200`,
      )
      .all(deptId) as Array<{
      id: number
      title: string
      category: string
      source_path: string
      doc_source: 'web' | 'upload'
      content_hash: string
      body_len: number
      updated_at: number
    }>
    for (const d of docRows) {
      const sp = asText(d.source_path)
      const isDirectRef = /^(blob:|nas:|output:)/.test(sp)
      const ext = extFromName(sp || d.title) || 'md'
      allItems.push({
        key: `doc:${d.id}`,
        kind: 'doc',
        source: d.doc_source === 'upload' ? 'upload' : 'web',
        title: d.title || '未命名文档',
        relPath: sp,
        ext,
        size: Number(d.body_len ?? 0),
        updatedAt: Number(d.updated_at ?? 0),
        sourceRef: isDirectRef ? sp : '',
        lanPath: '',
        docId: Number(d.id),
        category: d.category || '通用',
        contentHash: asText(d.content_hash),
      })
    }

    // 3. 部门成果库文件（workspace_files）
    try {
      const outRows = ctx.db
        .prepare(
          `SELECT id, file_name, rel_path, file_ext, byte_size, updated_at
           FROM workspace_files
           WHERE department_id = ? AND is_latest = 1
           ORDER BY updated_at DESC, id DESC LIMIT 150`,
        )
        .all(deptId) as Array<{
        id: number
        file_name: string
        rel_path: string
        file_ext: string
        byte_size: number
        updated_at: number
      }>
      for (const o of outRows) {
        const ext = asText(o.file_ext).toLowerCase().replace(/^\./, '') || extFromName(o.file_name)
        allItems.push({
          key: `output:${o.id}`,
          kind: 'output',
          source: 'output',
          title: o.file_name,
          relPath: o.rel_path,
          ext,
          size: Number(o.byte_size ?? 0),
          updatedAt: Number(o.updated_at ?? 0),
          sourceRef: `output:${o.id}`,
          lanPath: '',
          outputId: Number(o.id),
        })
      }
    } catch {
      /* ignore */
    }

    // 跨来源内容哈希去重（优先级：部门成果 > NAS 源文件 > 站内文档 > 零星上传）
    let duplicateCount = 0
    let dedupedItems = allItems
    if (dedup) {
      const rank: Record<BoardItem['source'], number> = { output: 4, nas: 3, web: 2, upload: 1 }
      const ordered = [...allItems].sort((a, b) => rank[b.source] - rank[a.source] || b.updatedAt - a.updatedAt)
      const seen = new Map<string, BoardItem>()
      const kept: BoardItem[] = []
      const locLabel = (x: BoardItem): string =>
        x.kind === 'nas' ? `${x.spaceName || 'NAS'}/${x.relPath}` : (x.relPath || x.title)
      for (const it of ordered) {
        const sig = it.contentHash
          ? `h:${it.contentHash}`
          : (it.size > 0 ? `m:${it.source}:${it.title.trim().toLowerCase()}:${it.ext}:${it.size}` : '')
        if (!sig) {
          kept.push(it)
          continue
        }
        const prev = seen.get(sig)
        if (!prev) {
          seen.set(sig, it)
          kept.push(it)
        } else {
          duplicateCount++
          prev.dupCount = (prev.dupCount ?? 0) + 1
          if (!prev.dupLocations) prev.dupLocations = []
          if (prev.dupLocations.length < 5) prev.dupLocations.push(locLabel(it))
        }
      }
      dedupedItems = kept
    }

    // 附加虚拟多标签与待确认状态（同一文件可身兼多标签）
    const refs = dedupedItems.map((it) => it.sourceRef || (it.docId ? `doc:${it.docId}` : '')).filter(Boolean)
    const tagMap = getFileTagsMap(ctx.db, refs)
    const tagCounts = new Map<string, number>()
    let pendingTagCount = 0
    for (const it of dedupedItems) {
      const ref = it.sourceRef || (it.docId ? `doc:${it.docId}` : '')
      const info = tagMap.get(ref)
      it.tags = info ? info.tags : []
      it.needsTagReview = info ? info.needsReview : false
      if (it.needsTagReview) pendingTagCount++
      for (const tg of it.tags) {
        tagCounts.set(tg.code, (tagCounts.get(tg.code) ?? 0) + 1)
      }
    }
    const tagFacets = listAllTags(ctx.db)
      .map((t) => ({ code: t.code, name: t.name, count: tagCounts.get(t.code) ?? 0 }))
      .filter((t) => t.count > 0)
      .sort((a, b) => b.count - a.count)

    // 统计全部来源与后缀 facets（在关键词过滤之后统计）
    const kwFiltered = q
      ? dedupedItems.filter((it) => {
          const tagNames = (it.tags ?? []).map((x) => x.name).join(' ')
          const hay = `${it.title} ${it.relPath} ${it.spaceName ?? ''} ${it.category ?? ''} ${tagNames}`.toLowerCase()
          return hay.includes(q)
        })
      : dedupedItems

    const counts = { all: kwFiltered.length, nas: 0, web: 0, upload: 0, output: 0 }
    const extCount = new Map<string, number>()
    for (const it of kwFiltered) {
      counts[it.source]++
      if (it.ext) extCount.set(it.ext, (extCount.get(it.ext) ?? 0) + 1)
    }

    const filtered = kwFiltered
      .filter((it) => !sourceFilter || sourceFilter === 'all' || it.source === sourceFilter)
      .filter((it) => !extFilter || it.ext === extFilter)
      .filter((it) => {
        if (!tagFilter) return true
        if (tagFilter === '_pending') return Boolean(it.needsTagReview)
        return (it.tags ?? []).some((x) => x.code === tagFilter)
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)

    const exts = Array.from(extCount.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([ext, count]) => ({ ext, count }))

    ctx.ok({
      department: { id: dept.id, code: dept.code, name: dept.name },
      items: filtered.slice(0, limit),
      total: filtered.length,
      duplicateCount,
      pendingTagCount,
      tags: tagFacets,
      counts,
      exts,
      spaces: accessibleSpaces.map((s) => ({
        id: Number(s.id),
        code: s.code,
        name: s.name,
        ingest_mode: s.ingest_mode,
        lan_path_prefix: s.lan_path_prefix,
      })),
    })
  })
}
