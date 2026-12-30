import { createReadStream, statSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { hasFeature, PERMISSION_DENIED_ERROR } from '../../auth/permissions.js'
import { canWriteDepartment } from '../../departments/service.js'
import type { Db } from '../../ledger/db.js'
import { cachedStatement } from '../../perf/sqlite-stmt.js'
import {
  createOutputFile,
  deleteOutputFile,
  getOutputFile,
  listOutputFiles,
  loadEntityAliasMap,
  mergeTables,
  readTableFromSourceRef,
  resolveStoredOutputPath,
  updateOutputFileMeta,
  type OutputSheetInput,
} from '../../ledger/workspace-outputs.js'
import type { ApiContext, AppContext, Router } from '../http.js'

function parseId(ctx: ApiContext): number {
  const raw = ctx.params.id ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的成果编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的成果编号')
  return id
}

function parseFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value ?? '').trim().toLowerCase()
  return text === '1' || text === 'true' || text === 'yes' || text === 'on'
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function mapError(ctx: ApiContext, err: any, fallback: string): never {
  if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 600) {
    throw ctx.fail(Number(err.status), String(err.message ?? fallback))
  }
  throw ctx.fail(400, String(err?.message ?? fallback))
}

function loadAliases(db: Db, extra: unknown): Map<string, string> {
  const map = loadEntityAliasMap(db)
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
      const key = String(k ?? '').trim()
      const val = String(v ?? '').trim()
      if (key && val) map.set(key, val)
    }
  }
  return map
}

function parseSheetsFromBody(body: any): OutputSheetInput[] | null {
  if (Array.isArray(body?.sheets)) {
    return body.sheets.map((s: any, i: number) => ({
      name: asText(s?.name) || `Sheet${i + 1}`,
      columns: Array.isArray(s?.columns) ? s.columns.map((c: unknown) => String(c ?? '')) : [],
      rows: Array.isArray(s?.rows) ? s.rows : [],
    }))
  }
  const table = body?.table && typeof body.table === 'object' ? body.table : null
  const columns = Array.isArray(body?.columns)
    ? body.columns
    : table && Array.isArray(table.columns)
      ? table.columns
      : null
  const rows = Array.isArray(body?.rows) ? body.rows : table && Array.isArray(table.rows) ? table.rows : null
  if (columns && rows) {
    return [
      {
        name: asText(body?.sheetName ?? body?.sheet_name) || '汇总',
        columns: columns.map((c: unknown) => String(c ?? '')),
        rows,
      },
    ]
  }
  return null
}

export function registerOutputsRoutes(router: Router, _ctx: AppContext): void {
  router.add('GET', '/api/outputs', async (ctx) => {
    const user = ctx.requireUser()
    const deptRaw = ctx.query.get('departmentId') ?? ctx.query.get('department_id')
    const departmentId =
      deptRaw !== null && deptRaw !== '' ? Number(deptRaw) : undefined
    try {
      const rows = listOutputFiles(ctx.db, user, {
        departmentId,
        includeHistorical: parseFlag(ctx.query.get('includeHistorical') ?? ctx.query.get('include_historical')),
      })
      ctx.ok(rows)
    } catch (err: any) {
      mapError(ctx, err, '查询部门成果失败')
    }
  })

  router.add('GET', '/api/outputs/:id', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    try {
      const row = getOutputFile(ctx.db, user, id)
      if (!row) throw ctx.fail(404, `成果 #${id} 不存在`)
      ctx.ok(row)
    } catch (err: any) {
      mapError(ctx, err, '查询部门成果失败')
    }
  })

  router.add('GET', '/api/outputs/:id/download', async (ctx) => {
    const user = ctx.requireUser()
    if (!hasFeature(user, 'can_download')) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const id = parseId(ctx)
    let row: ReturnType<typeof getOutputFile>
    try {
      row = getOutputFile(ctx.db, user, id)
    } catch (err: any) {
      mapError(ctx, err, '无权下载该成果')
    }
    if (!row) throw ctx.fail(404, `成果 #${id} 不存在`)
    let physicalPath: string
    let fileSize = 0
    try {
      physicalPath = resolveStoredOutputPath(ctx.dataDir, row)
      const st = statSync(physicalPath)
      if (!st.isFile()) throw new Error('not a file')
      fileSize = st.size
    } catch {
      throw ctx.fail(404, '成果文件不存在或已清理')
    }
    const lower = row.file_name.toLowerCase()
    const mime =
      lower.endsWith('.csv') || row.file_ext.toLowerCase().includes('csv')
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    const asciiName =
      row.file_name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;]/g, '_') || `output-${id}.bin`
    const encoded = encodeURIComponent(row.file_name).replace(/['()*]/g, (c) =>
      `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    const res = ctx.res
    res.statusCode = 200
    res.setHeader('Content-Type', mime)
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encoded}`,
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(fileSize))
    if ((ctx.req.method ?? 'GET').toUpperCase() === 'HEAD') {
      res.end()
      return
    }
    try {
      await pipeline(createReadStream(physicalPath), res)
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        res.removeHeader?.('Content-Length')
        res.removeHeader?.('Content-Disposition')
        throw ctx.fail(500, '读取成果文件失败')
      }
      if (!res.destroyed) res.destroy()
    }
  })

  router.add('POST', '/api/outputs/merge', async (ctx) => {
    const user = ctx.requireUser()
    const body = await ctx.readJson<any>()
    const departmentId = Number(body?.departmentId ?? body?.department_id)
    if (!Number.isInteger(departmentId) || departmentId <= 0) throw ctx.fail(400, '无效的部门编号')
    if (!canWriteDepartment(ctx.db, user, departmentId)) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const rawRefs = body?.sourceRefs ?? body?.source_refs ?? []
    const sourceRefs = Array.isArray(rawRefs)
      ? rawRefs.map((v: unknown) => String(v ?? '').trim()).filter(Boolean)
      : []
    if (sourceRefs.length === 0) throw ctx.fail(400, '请提供待合并的源表引用')
    try {
      const mode = body?.mode === 'group_sum' ? 'group_sum' : 'union'
      const sumColumnsRaw = body?.sumColumns ?? body?.sum_columns
      const mergeOpts = {
        mode: mode as 'union' | 'group_sum',
        keyColumn: asText(body?.keyColumn ?? body?.key_column) || undefined,
        sumColumns: Array.isArray(sumColumnsRaw)
          ? sumColumnsRaw.map((c: unknown) => String(c ?? '')).filter(Boolean)
          : undefined,
        aliasMap: loadAliases(ctx.db, body?.aliasMap ?? body?.alias_map),
        includeSourceCol: parseFlag(body?.includeSourceCol ?? body?.include_source_col),
      }
      const MAX_MERGED_ROWS = 50_000
      let merged: ReturnType<typeof mergeTables>
      if (mode === 'union' && !mergeOpts.includeSourceCol) {
        // union 模式逐表流式归并，避免所有源表同时驻留 tables[]
        let acc = await readTableFromSourceRef(ctx.db, ctx.dataDir, user, sourceRefs[0])
        if (acc.rows.length > MAX_MERGED_ROWS) throw ctx.fail(413, `合并结果超过 ${MAX_MERGED_ROWS} 行上限`)
        for (let i = 1; i < sourceRefs.length; i++) {
          const next = await readTableFromSourceRef(ctx.db, ctx.dataDir, user, sourceRefs[i])
          const combined = mergeTables([acc, next], mergeOpts)
          if (combined.rows.length > MAX_MERGED_ROWS) throw ctx.fail(413, `合并结果超过 ${MAX_MERGED_ROWS} 行上限`)
          acc = { columns: combined.columns, rows: combined.rows, sourceLabel: acc.sourceLabel }
        }
        merged = { columns: acc.columns, rows: acc.rows }
      } else {
        const tables = []
        let totalRows = 0
        for (const ref of sourceRefs) {
          const tbl = await readTableFromSourceRef(ctx.db, ctx.dataDir, user, ref)
          totalRows += tbl.rows.length
          if (totalRows > MAX_MERGED_ROWS) throw ctx.fail(413, `待合并总行数超过 ${MAX_MERGED_ROWS} 行上限`)
          tables.push(tbl)
        }
        merged = mergeTables(tables, mergeOpts)
      }
      const format = body?.format === 'csv' ? 'csv' : 'xlsx'
      const fileName =
        asText(body?.fileName ?? body?.file_name) || `汇总-${ctx.nowMs()}.${format}`
      const sheetName = asText(body?.sheetName ?? body?.sheet_name) || '汇总'
      const row = createOutputFile(
        ctx.db,
        ctx.dataDir,
        user,
        {
          departmentId,
          fileName,
          format,
          sheets: [{ name: sheetName, columns: merged.columns, rows: merged.rows }],
          sourceInputs: sourceRefs,
          description: asText(body?.description),
          versionGroupId: asText(body?.versionGroupId ?? body?.version_group_id) || undefined,
          versionLabel: asText(body?.versionLabel ?? body?.version_label) || undefined,
        },
        ctx.nowMs(),
      )
      ctx.ok(row, 201)
    } catch (err: any) {
      mapError(ctx, err, '多表合并失败')
    }
  })

  router.add('PUT', '/api/outputs/:id', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    const body = await ctx.readJson<any>()
    try {
      const existing = getOutputFile(ctx.db, user, id)
      if (!existing) throw ctx.fail(404, `成果 #${id} 不存在`)
      if (!canWriteDepartment(ctx.db, user, Number(existing.department_id))) {
        throw ctx.fail(403, PERMISSION_DENIED_ERROR)
      }
      const sheets = parseSheetsFromBody(body)
      if (sheets && sheets.length > 0) {
        const format = existing.file_name.toLowerCase().endsWith('.csv') || existing.file_ext.includes('csv') ? 'csv' : 'xlsx'
        let group = existing.version_group_id
        if (!group) {
          group = `output-${existing.department_id}-${existing.id}`
          cachedStatement(
            ctx.db,
            `UPDATE workspace_files SET version_group_id = ? WHERE id = ?`,
          ).run(group, existing.id)
        }
        const newRow = createOutputFile(
          ctx.db,
          ctx.dataDir,
          user,
          {
            departmentId: Number(existing.department_id),
            fileName: existing.file_name,
            format,
            sheets,
            sourceInputs: Array.isArray(body?.sourceInputs ?? body?.source_inputs)
              ? body.sourceInputs ?? body.source_inputs
              : [`output:${existing.id}`],
            description:
              body?.description !== undefined ? asText(body.description) : existing.description,
            versionGroupId: group,
            versionLabel: asText(body?.versionLabel ?? body?.version_label) || undefined,
          },
          ctx.nowMs(),
        )
        ctx.ok(newRow)
        return
      }
      if (body?.description === undefined) throw ctx.fail(400, '请提供要更新的描述或表格数据')
      const updated = updateOutputFileMeta(
        ctx.db,
        user,
        id,
        { description: asText(body.description) },
        ctx.nowMs(),
      )
      if (!updated) throw ctx.fail(404, `成果 #${id} 不存在`)
      ctx.ok(updated)
    } catch (err: any) {
      mapError(ctx, err, '更新部门成果失败')
    }
  })

  router.add('DELETE', '/api/outputs/:id', async (ctx) => {
    const user = ctx.requireUser()
    const id = parseId(ctx)
    try {
      const deleted = deleteOutputFile(ctx.db, ctx.dataDir, user, id, ctx.nowMs())
      if (!deleted) throw ctx.fail(404, `成果 #${id} 不存在`)
      ctx.ok({ deleted: true, id })
    } catch (err: any) {
      mapError(ctx, err, '删除部门成果失败')
    }
  })
}
