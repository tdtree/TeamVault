import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { TextDecoder } from 'node:util'
import { toMarkdownBytes, formatFromExtension } from '@firecrawl/anydoc'
import {
  canAccessSpace,
  hasFeature,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
  type AuthUser,
} from '../auth/permissions.js'
import {
  DEPARTMENT_CODE_REGEX,
  canAccessDepartment,
  canLeadDepartment,
  canWriteDepartment,
  listDepartmentsForUser,
} from '../departments/service.js'
import { parseCsvRows } from './bank-flows.js'
import { writeAuditLog, type Db } from './db.js'
import { loadEntityAliases } from './matcher.js'
import { resolveBlobPath } from '../perf/stream-blob.js'
import { hasWorkerBinary, runWorkerJsonl } from '../perf/worker-bridge.js'
import { buildCsvBuffer, buildXlsxBuffer, type XlsxSheetInput } from './xlsx-builder.js'
import type { AssetVersionRow, FileBlobRow, WorkspaceFileRow } from './types.js'

function fail(status: number, message: string): Error {
  const err = new Error(message) as Error & { status?: number }
  err.status = status
  return err
}

function forbidden(message: string = PERMISSION_DENIED_ERROR): Error {
  return fail(403, message)
}

function localDate(now: number): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function resolveOutputFilePath(dataDir: string, deptCode: string, fileName: string): string {
  const code = String(deptCode ?? '').trim()
  if (!DEPARTMENT_CODE_REGEX.test(code)) throw new Error('部门编码不合法')
  const name = String(fileName ?? '').trim()
  if (!name || name === '.' || name === '..' || name.length > 180) throw new Error('文件名不合法')
  if (name.includes('..') || /[\\/\0]/.test(name) || /[\x00-\x1f:*?"<>|]/.test(name)) {
    throw new Error('文件名包含非法字符')
  }
  const outputsRoot = join(dataDir, 'outputs')
  mkdirSync(outputsRoot, { recursive: true })
  mkdirSync(join(outputsRoot, code), { recursive: true })
  return resolveRealInsideRoot(outputsRoot, `${code}/${name}`)
}

export function resolveStoredOutputPath(
  dataDir: string,
  row: Pick<WorkspaceFileRow, 'rel_path'>,
): string {
  const rel = String(row.rel_path ?? '')
    .trim()
    .replace(/\\/g, '/')
  if (!rel || rel.startsWith('/') || rel.includes('..') || rel.includes('\0')) {
    throw new Error('成果文件路径不合法')
  }
  return resolveRealInsideRoot(dataDir, rel)
}

export interface SourceTable {
  columns: string[]
  rows: Array<Array<string | number>>
  sourceLabel: string
}

function decodeText(buffer: Buffer): string {
  let text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) {
    try {
      text = new TextDecoder('gbk').decode(buffer)
    } catch {
      /* keep utf8 */
    }
  }
  return text.replace(/^\uFEFF/, '')
}

function coerceCell(value: string): string | number {
  const text = value.trim()
  if (/^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(text)) {
    const n = Number(text)
    if (Number.isFinite(n)) return n
  }
  return text
}

function tableFromRows(rawRows: string[][], sourceLabel: string): SourceTable {
  const rows = rawRows.filter((r) => r.some((c) => String(c ?? '').trim() !== ''))
  if (rows.length === 0) throw new Error(`源表为空：${sourceLabel}`)
  const headerRow = rows[0]
  const columns = headerRow.map((h, i) => String(h ?? '').trim() || `列${i + 1}`)
  const dataRows = rows.slice(1).map((r) => columns.map((_c, i) => coerceCell(String(r[i] ?? ''))))
  return { columns, rows: dataRows, sourceLabel }
}

function markdownToRows(markdown: string): string[][] {
  const lines = String(markdown ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
  const tables: string[][][] = []
  let current: string[][] = []
  for (const line of lines) {
    if (line.startsWith('|') && line.includes('|')) {
      const cells = line
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim())
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue
      current.push(cells)
    } else if (current.length > 0) {
      tables.push(current)
      current = []
    }
  }
  if (current.length > 0) tables.push(current)
  if (tables.length > 0) return tables[0]
  const fallback: string[][] = []
  for (const line of lines) {
    if (!line) continue
    if (line.includes('\t')) fallback.push(line.split('\t').map((c) => c.trim()))
    else if (/\s{2,}/.test(line)) fallback.push(line.split(/\s{2,}/).map((c) => c.trim()))
  }
  return fallback
}

async function parseBufferTable(
  buffer: Buffer,
  fileName: string,
  sourceLabel: string,
): Promise<SourceTable> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error(`源表文件为空：${sourceLabel}`)
  const ext = extname(fileName).toLowerCase().replace(/^\./, '')
  if (ext === 'csv' || ext === 'txt') {
    return tableFromRows(parseCsvRows(decodeText(buffer)), sourceLabel)
  }
  if (ext === 'xlsx' || ext === 'xls') {
    let md = ''
    try {
      const format = formatFromExtension(ext)
      md = await toMarkdownBytes(buffer, format ?? null)
    } catch (err: any) {
      throw new Error(`无法解析 ${ext.toUpperCase()} 文件：${String(err?.message ?? err)}`)
    }
    return tableFromRows(markdownToRows(md), sourceLabel)
  }
  throw new Error(`不支持的表格格式：${ext ? `.${ext}` : '未知'}（仅支持 CSV/XLSX/XLS）`)
}

const MAX_TABLE_SOURCE_BYTES = 16 * 1024 * 1024
const MAX_EXCEL_WORKER_BYTES = 50 * 1024 * 1024
const MAX_EXCEL_WORKER_ROWS = 50_000

async function readFileTableGuarded(
  physicalPath: string,
  fileName: string,
  sourceLabel: string,
): Promise<SourceTable> {
  let fileSize = 0
  try {
    fileSize = statSync(physicalPath).size
  } catch {
    throw fail(404, '源文件不存在或已清理')
  }
  const ext = extname(fileName).toLowerCase().replace(/^\./, '')
  if ((ext === 'xlsx' || ext === 'xls') && hasWorkerBinary()) {
    if (fileSize > MAX_EXCEL_WORKER_BYTES) {
      throw fail(413, `源表超过 50MB 上限：${sourceLabel}`)
    }
    let columns: string[] = []
    const rows: Array<Array<string | number>> = []
    await runWorkerJsonl<{ t: string; columns?: string[]; v?: string[] }>(
      ['excel-to-jsonl', physicalPath, '--max-rows', String(MAX_EXCEL_WORKER_ROWS)],
      { pool: 'extract', timeoutMs: 60_000 },
      (batch) => {
        for (const item of batch) {
          if (item.t === 'meta' && Array.isArray(item.columns)) {
            columns = item.columns.map((h, i) => String(h ?? '').trim() || `列${i + 1}`)
          } else if (item.t === 'row' && Array.isArray(item.v)) {
            rows.push(columns.map((_c, i) => coerceCell(String(item.v?.[i] ?? ''))))
          }
        }
      },
      500,
    )
    if (columns.length === 0 && rows.length === 0) throw new Error(`源表为空：${sourceLabel}`)
    return { columns, rows, sourceLabel }
  }
  if (fileSize > MAX_TABLE_SOURCE_BYTES) {
    throw fail(413, `源表超过 16MB 上限：${sourceLabel}，请拆分后再合并`)
  }
  let buffer: Buffer | null = null
  try {
    buffer = readFileSync(physicalPath)
    return await parseBufferTable(buffer, fileName, sourceLabel)
  } catch (err: any) {
    if (err && typeof err.status === 'number') throw err
    if (err?.code === 'ENOENT') throw fail(404, '源文件不存在或已清理')
    throw err
  } finally {
    buffer = null
  }
}

export async function readTableFromSourceRef(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
): Promise<SourceTable> {
  const ref = String(sourceRef ?? '').trim()
  if (!ref) throw fail(400, '缺少源表引用')
  if (!user) throw forbidden()

  if (ref.startsWith('blob:')) {
    const hash = ref.slice(5).trim()
    const blob = db.prepare(`SELECT * FROM file_blobs WHERE hash = ?`).get(hash) as
      | FileBlobRow
      | undefined
    if (!blob) throw fail(404, `文件库中不存在该文件：${ref}`)
    const checks: boolean[] = []
    if (blob.space_id !== null && blob.space_id !== undefined) {
      checks.push(canAccessSpace(db, user, Number(blob.space_id)))
    }
    if (blob.department_id !== null && blob.department_id !== undefined) {
      checks.push(canAccessDepartment(db, user, Number(blob.department_id)))
    }
    if (checks.length > 0) {
      if (!checks.some(Boolean)) throw forbidden()
    } else if (!hasFeature(user, 'can_view_finance') && !hasFeature(user, 'can_edit_ledger')) {
      throw forbidden()
    }
    let physicalPath: string
    try {
      physicalPath = resolveBlobPath(dataDir, hash)
    } catch {
      throw fail(400, '非法文件哈希')
    }
    const extRaw = String(blob.file_ext ?? '').trim()
    const extPart = extRaw ? (extRaw.startsWith('.') ? extRaw : `.${extRaw}`) : ''
    const label = String(blob.original_name ?? '').trim() || `blob-${hash.slice(0, 8)}${extPart}`
    return readFileTableGuarded(physicalPath, label, label)
  }

  if (ref.startsWith('nas:')) {
    const rest = ref.slice(4)
    const sepIdx = rest.indexOf(':')
    if (sepIdx <= 0) throw fail(400, '非法 NAS 文件引用')
    const spaceIdRaw = rest.slice(0, sepIdx)
    const relPath = rest.slice(sepIdx + 1)
    if (!/^\d+$/.test(spaceIdRaw)) throw fail(400, '非法空间编号')
    const spaceId = Number(spaceIdRaw)
    if (!Number.isInteger(spaceId) || spaceId <= 0) throw fail(400, '非法空间编号')
    if (!relPath) throw fail(400, '缺少文件相对路径')
    if (!canAccessSpace(db, user, spaceId)) throw forbidden()
    const space = db
      .prepare(`SELECT id, host_mount_path FROM mount_spaces WHERE id = ?`)
      .get(spaceId) as { id: number; host_mount_path?: string } | undefined
    if (!space) throw fail(404, '挂载空间不存在')
    const rootDir = String(space.host_mount_path ?? '').trim()
    if (!rootDir) throw fail(400, '该空间未配置挂载目录')
    let physicalPath: string
    try {
      physicalPath = resolveRealInsideRoot(rootDir, relPath)
    } catch {
      throw forbidden('路径非法或越权访问')
    }
    const label = basename(relPath.replace(/\\/g, '/')) || 'source.bin'
    return readFileTableGuarded(physicalPath, label, label)
  }

  if (ref.startsWith('output:')) {
    const idRaw = ref.slice(7).trim()
    if (!/^\d+$/.test(idRaw)) throw fail(400, '非法成果文件编号')
    const id = Number(idRaw)
    const row = db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as
      | WorkspaceFileRow
      | undefined
    if (!row) throw fail(404, `成果文件 #${id} 不存在`)
    if (!canAccessDepartment(db, user, Number(row.department_id))) throw forbidden()
    let physicalPath: string
    try {
      physicalPath = resolveStoredOutputPath(dataDir, row)
    } catch {
      throw forbidden('路径非法或越权访问')
    }
    return readFileTableGuarded(physicalPath, row.file_name, row.file_name)
  }

  throw fail(400, '不支持的 source_ref 格式')
}

export interface MergeTableInput {
  columns: string[]
  rows: Array<Array<string | number>>
  sourceLabel?: string
  label?: string
}

export interface MergeTablesOptions {
  mode: 'union' | 'group_sum'
  keyColumn?: string
  sumColumns?: string[]
  aliasMap?: Map<string, string>
  includeSourceCol?: boolean
}

export interface MergedTable {
  columns: string[]
  rows: Array<Array<string | number>>
}

function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const cleaned = value.trim().replace(/[,，¥￥$\s]/g, '')
  if (!cleaned || !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

function mapColumns(table: MergeTableInput): { columns: string[]; index: Map<string, number> } {
  const columns = (table.columns ?? []).map((c) => String(c ?? '').trim())
  const index = new Map<string, number>()
  for (let i = 0; i < columns.length; i++) {
    if (!index.has(columns[i])) index.set(columns[i], i)
  }
  return { columns, index }
}

function resolveAliasKey(raw: string, aliasMap?: Map<string, string>): string {
  const key = raw.trim()
  if (!aliasMap || aliasMap.size === 0) return key
  if (aliasMap.has(key)) return String(aliasMap.get(key) ?? key).trim() || key
  const normalized = key.toLowerCase().replace(/\s+/g, '')
  for (const [alias, canonical] of aliasMap.entries()) {
    if (alias.trim().toLowerCase().replace(/\s+/g, '') === normalized) {
      return String(canonical ?? key).trim() || key
    }
  }
  return key
}

export function mergeTables(tables: MergeTableInput[], opts: MergeTablesOptions): MergedTable {
  const list = Array.isArray(tables) ? tables : []
  if (opts.mode === 'group_sum') {
    const firstColumns = mapColumns(list[0] ?? { columns: [], rows: [] }).columns
    const keyCol = (opts.keyColumn ?? firstColumns[0] ?? '').trim()
    if (!keyCol) throw new Error('汇总合并必须指定关键列')
    const explicitSums = Array.isArray(opts.sumColumns)
      ? opts.sumColumns.map((c) => String(c ?? '').trim()).filter(Boolean)
      : []
    const mapped = list.map((t) => ({ table: t, ...mapColumns(t) }))
    let sumCols = explicitSums
    if (sumCols.length === 0) {
      const candidates: string[] = []
      for (const m of mapped) {
        for (const col of m.columns) {
          if (!col || col === keyCol || candidates.includes(col)) continue
          const idx = m.index.get(col)!
          const values = (m.table.rows ?? []).map((r) => r[idx])
          const nonEmpty = values.filter((v) => v !== '' && v !== null && v !== undefined)
          if (nonEmpty.length > 0 && nonEmpty.every((v) => parseNumeric(v) !== null)) {
            candidates.push(col)
          }
        }
      }
      sumCols = candidates
    }
    sumCols = sumCols.filter((c) => c !== keyCol)
    const groups = new Map<string, Map<string, number>>()
    const order: string[] = []
    for (const m of mapped) {
      const keyIdx = m.index.get(keyCol)
      if (keyIdx === undefined) continue
      for (const row of m.table.rows ?? []) {
        const rawKey = String(row[keyIdx] ?? '').trim()
        if (!rawKey) continue
        const key = resolveAliasKey(rawKey, opts.aliasMap)
        if (!groups.has(key)) {
          groups.set(key, new Map(sumCols.map((c) => [c, 0])))
          order.push(key)
        }
        const acc = groups.get(key)!
        for (const col of sumCols) {
          const idx = m.index.get(col)
          const val = idx === undefined ? null : parseNumeric(row[idx])
          if (val !== null) acc.set(col, (acc.get(col) ?? 0) + Math.round(val * 100))
        }
      }
    }
    const rows: Array<Array<string | number>> = order.map((key) => {
      const acc = groups.get(key)!
      return [key, ...sumCols.map((col) => (acc.get(col) ?? 0) / 100)]
    })
    return { columns: [keyCol, ...sumCols], rows }
  }

  const unionCols: string[] = []
  for (const t of list) {
    for (const col of mapColumns(t).columns) {
      if (col && !unionCols.includes(col)) unionCols.push(col)
    }
  }
  const includeSource = Boolean(opts.includeSourceCol) && !unionCols.includes('来源表')
  if (includeSource) unionCols.push('来源表')
  const rows: Array<Array<string | number>> = []
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    const { index } = mapColumns(t)
    const label = String(t.sourceLabel ?? t.label ?? `表${i + 1}`)
    for (const row of t.rows ?? []) {
      const outRow: Array<string | number> = unionCols.map((col) => {
        if (col === '来源表' && includeSource) return label
        const idx = index.get(col)
        if (idx === undefined) return ''
        const v = row[idx]
        return v === null || v === undefined ? '' : v
      })
      rows.push(outRow)
    }
  }
  return { columns: unionCols, rows }
}

export interface OutputSheetInput {
  name?: string
  columns: string[]
  rows: Array<Array<string | number | boolean | null | undefined>>
}

export interface CreateOutputFileInput {
  departmentId: number
  fileName: string
  format: 'xlsx' | 'csv'
  sheets: OutputSheetInput[]
  sourceInputs?: unknown[]
  description?: string
  versionGroupId?: string
  versionLabel?: string
}

function normalizeOutputFileName(fileName: string, format: 'xlsx' | 'csv'): string {
  const raw = String(fileName ?? '').trim()
  if (!raw) throw new Error('成果文件名不能为空')
  const ext = `.${format}`
  let name = raw
  if (!name.toLowerCase().endsWith(ext)) {
    if (/\.[A-Za-z0-9]{1,8}$/.test(name)) throw new Error(`成果文件名后缀必须为 ${ext}`)
    name += ext
  }
  return name
}

function withVersionSuffix(name: string, versionNo: number): string {
  const ext = extname(name)
  const base = ext ? name.slice(0, -ext.length) : name
  return `${base}-v${versionNo}${ext}`
}

export function createOutputFile(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  input: CreateOutputFileInput,
  now: number = Date.now(),
): WorkspaceFileRow {
  if (!user) throw forbidden()
  const departmentId = Number(input.departmentId)
  if (!Number.isInteger(departmentId) || departmentId <= 0) throw new Error('无效的部门编号')
  const dept = db.prepare(`SELECT id, code FROM departments WHERE id = ?`).get(departmentId) as
    | { id: number; code: string }
    | undefined
  if (!dept) throw fail(404, `部门板块 #${departmentId} 不存在`)
  if (!canWriteDepartment(db, user, departmentId)) throw forbidden()

  const format = input.format === 'csv' ? 'csv' : 'xlsx'
  const sheets = Array.isArray(input.sheets) ? input.sheets : []
  if (sheets.length === 0) throw new Error('至少需要一个工作表')
  const fileName = normalizeOutputFileName(input.fileName, format)
  const actor = String(user.username || '').trim() || 'system'

  let buffer: Buffer
  if (format === 'csv') {
    const first = sheets[0]
    buffer = buildCsvBuffer(
      (first.columns ?? []).map((c) => String(c ?? '')),
      (first.rows ?? []).map((r) => (Array.isArray(r) ? r : [])),
    )
  } else {
    const xlsxSheets: XlsxSheetInput[] = sheets.map((s, i) => ({
      name: String(s.name ?? '').trim() || `Sheet${i + 1}`,
      columns: (s.columns ?? []).map((c) => String(c ?? '')),
      rows: (s.rows ?? []).map((r) => (Array.isArray(r) ? r : [])),
    }))
    buffer = buildXlsxBuffer(xlsxSheets)
  }

  const group = String(input.versionGroupId ?? '').trim() || `out-${dept.code}-${randomUUID()}`
  const prevRows = db
    .prepare(
      `SELECT * FROM workspace_files WHERE department_id = ? AND version_group_id = ? ORDER BY version_no DESC, id DESC`,
    )
    .all(departmentId, group) as WorkspaceFileRow[]
  const prevMax = prevRows.reduce((m, r) => Math.max(m, Number(r.version_no) || 0), 0)
  const versionNo = prevMax + 1

  let storedName = versionNo > 1 ? withVersionSuffix(fileName, versionNo) : fileName
  let relPath = `outputs/${dept.code}/${storedName}`
  const relTaken = db.prepare(`SELECT 1 AS ok FROM workspace_files WHERE rel_path = ? LIMIT 1`)
  let guard = 2
  while (
    relTaken.get(relPath) ||
    existsSync(join(dataDir, 'outputs', dept.code, storedName))
  ) {
    storedName = withVersionSuffix(fileName, versionNo + guard)
    if (versionNo === 1 && guard === 2 && prevRows.length === 0) storedName = withVersionSuffix(fileName, 2)
    relPath = `outputs/${dept.code}/${storedName}`
    guard++
  }
  const finalPath = resolveOutputFilePath(dataDir, dept.code, storedName)
  const tmpPath = join(
    dirname(finalPath),
    `.tmp-${process.pid}-${now}-${randomUUID()}.part`,
  )
  try {
    writeFileSync(tmpPath, buffer)
    renameSync(tmpPath, finalPath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      /* ignore */
    }
    throw err
  }

  const mime = format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  const description = String(input.description ?? '').trim()
  const versionLabel = String(input.versionLabel ?? '').trim() || `v${versionNo}`
  const sourceInputs = Array.isArray(input.sourceInputs) ? input.sourceInputs : []
  const tx = db.transaction(() => {
    // 补齐历史行缺失的版本记录，再翻转旧版本标记
    for (const prev of prevRows) {
      const hasVersion = db
        .prepare(
          `SELECT 1 AS ok FROM asset_versions WHERE target_type = 'output_file' AND version_group_id = ? AND record_id = ? LIMIT 1`,
        )
        .get(group, prev.id)
      if (!hasVersion) {
        db.prepare(
          `INSERT INTO asset_versions
             (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
           VALUES ('output_file', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        ).run(
          group,
          prev.id,
          Number(prev.version_no) || 1,
          `v${Number(prev.version_no) || 1}`,
          `output:${prev.id}`,
          localDate(Number(prev.created_at) || now),
          prev.description ?? '',
          prev.created_by || actor,
          Number(prev.created_at) || now,
        )
      }
    }
    db.prepare(
      `UPDATE workspace_files SET is_latest = 0 WHERE department_id = ? AND version_group_id = ?`,
    ).run(departmentId, group)
    db.prepare(
      `UPDATE asset_versions SET is_latest = 0 WHERE target_type = 'output_file' AND version_group_id = ?`,
    ).run(group)
    const info = db
      .prepare(
        `INSERT INTO workspace_files
           (department_id, file_name, rel_path, file_ext, mime_type, byte_size, source_inputs_json,
            version_group_id, version_no, is_latest, description, created_by, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(
        departmentId,
        fileName,
        relPath,
        format,
        mime,
        buffer.length,
        JSON.stringify(sourceInputs),
        group,
        versionNo,
        description,
        actor,
        now,
        now,
      )
    const id = Number(info.lastInsertRowid)
    db.prepare(
      `INSERT INTO asset_versions
         (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
       VALUES ('output_file', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(group, id, versionNo, versionLabel, `output:${id}`, localDate(now), description, actor, now)
    writeAuditLog(
      db,
      {
        username: actor,
        action: 'create_output_file',
        target_type: 'output_file',
        target_id: id,
        summary: `生成部门成果 #${id}：${fileName}（v${versionNo}）`,
        snapshot: { department_id: departmentId, file_name: fileName, format, version_group_id: group, version_no: versionNo, source_inputs: sourceInputs },
      },
      now,
    )
    return id
  })
  const id = tx()
  return db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as WorkspaceFileRow
}

export interface ListOutputFilesOptions {
  departmentId?: number
  includeHistorical?: boolean
  limit?: number
  offset?: number
}

export function listOutputFiles(
  db: Db,
  user: AuthUser | null | undefined,
  opts: ListOutputFilesOptions = {},
): WorkspaceFileRow[] {
  if (!user) throw forbidden()
  const where: string[] = []
  const params: unknown[] = []
  if (opts.departmentId !== undefined) {
    const deptId = Number(opts.departmentId)
    if (!Number.isInteger(deptId) || deptId <= 0) throw new Error('无效的部门编号')
    if (!canAccessDepartment(db, user, deptId)) throw forbidden()
    where.push('department_id = ?')
    params.push(deptId)
  } else {
    let deptIds: number[]
    if (Number(user.is_admin) === 1) {
      deptIds = (db.prepare(`SELECT id FROM departments ORDER BY id ASC`).all() as Array<{ id: number }>).map(
        (r) => Number(r.id),
      )
    } else {
      deptIds = listDepartmentsForUser(db, user).map((d) => Number(d.id))
    }
    if (deptIds.length === 0) return []
    where.push(`department_id IN (${deptIds.map(() => '?').join(',')})`)
    params.push(...deptIds)
  }
  if (opts.includeHistorical !== true) where.push('is_latest = 1')
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rawLimit = Number(opts.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
  const rawOffset = Number(opts.offset)
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
  return db
    .prepare(`SELECT * FROM workspace_files ${whereSql} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as WorkspaceFileRow[]
}

export function getOutputFile(db: Db, user: AuthUser | null | undefined, id: number): WorkspaceFileRow | null {
  if (!Number.isInteger(id) || id <= 0) return null
  const row = db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as
    | WorkspaceFileRow
    | undefined
  if (!row) return null
  if (!user) throw forbidden()
  if (!canAccessDepartment(db, user, Number(row.department_id))) throw forbidden()
  return row
}

export function updateOutputFileMeta(
  db: Db,
  user: AuthUser | null | undefined,
  id: number,
  patch: { description?: string },
  now: number = Date.now(),
): WorkspaceFileRow | null {
  if (!user) throw forbidden()
  const existing = db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as
    | WorkspaceFileRow
    | undefined
  if (!existing) return null
  if (!canWriteDepartment(db, user, Number(existing.department_id))) throw forbidden()
  const description =
    patch && patch.description !== undefined ? String(patch.description).trim() : existing.description
  db.prepare(`UPDATE workspace_files SET description = ?, updated_at = ? WHERE id = ?`).run(
    description,
    now,
    id,
  )
  writeAuditLog(
    db,
    {
      username: user.username,
      action: 'update_output_file_meta',
      target_type: 'output_file',
      target_id: id,
      summary: `更新部门成果 #${id} 描述`,
      snapshot: { description },
    },
    now,
  )
  return db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as WorkspaceFileRow
}

export function deleteOutputFile(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  id: number,
  now: number = Date.now(),
): boolean {
  if (!user) throw forbidden()
  const existing = db.prepare(`SELECT * FROM workspace_files WHERE id = ?`).get(id) as
    | WorkspaceFileRow
    | undefined
  if (!existing) return false
  if (!canWriteDepartment(db, user, Number(existing.department_id))) throw forbidden()
  if (!canLeadDepartment(db, user, Number(existing.department_id)) && existing.created_by !== user.username) {
    throw forbidden()
  }
  try {
    const physicalPath = resolveStoredOutputPath(dataDir, existing)
    if (existsSync(physicalPath)) unlinkSync(physicalPath)
  } catch {
    /* 文件已缺失或路径异常时仍允许清理记录 */
  }
  db.transaction(() => {
    db.prepare(`DELETE FROM workspace_files WHERE id = ?`).run(id)
    db.prepare(`DELETE FROM asset_versions WHERE target_type = 'output_file' AND record_id = ?`).run(id)
    if (Number(existing.is_latest) === 1 && existing.version_group_id) {
      const next = db
        .prepare(
          `SELECT * FROM workspace_files
           WHERE department_id = ? AND version_group_id = ? AND is_latest = 0
           ORDER BY version_no DESC, id DESC LIMIT 1`,
        )
        .get(existing.department_id, existing.version_group_id) as WorkspaceFileRow | undefined
      if (next) {
        db.prepare(`UPDATE workspace_files SET is_latest = 1, updated_at = ? WHERE id = ?`).run(now, next.id)
        db.prepare(
          `UPDATE asset_versions SET is_latest = 1 WHERE target_type = 'output_file' AND version_group_id = ? AND record_id = ?`,
        ).run(existing.version_group_id, next.id)
      }
    }
  })()
  writeAuditLog(
    db,
    {
      username: user.username,
      action: 'delete_output_file',
      target_type: 'output_file',
      target_id: id,
      summary: `删除部门成果 #${id}：${existing.file_name}`,
      snapshot: existing,
    },
    now,
  )
  return true
}

// 供路由层加载实体别名映射（别名/标准名 -> 标准全称）
export function loadEntityAliasMap(db: Db): Map<string, string> {
  const rows = loadEntityAliases(db)
  const map = new Map<string, string>()
  for (const r of rows) {
    const canonical = String(r.canonical_name ?? '').trim()
    const alias = String(r.alias_name ?? '').trim()
    if (!canonical) continue
    if (alias) map.set(alias, canonical)
    map.set(canonical, canonical)
  }
  return map
}

// 保持类型引用，避免未使用告警
export type { AssetVersionRow }
