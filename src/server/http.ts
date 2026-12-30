import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { mkdir, stat } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import {
  hasFeature,
  assertSafeArchiveEntryPath,
  canAccessSpace,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
} from '../auth/permissions.js'
import {
  SESSION_COOKIE_NAME,
  getSessionUser,
  getSessionViewAs,
  parseCookies,
  resolveEffectiveUser,
  type SessionUserRow,
  type ViewingAsInfo,
} from '../auth/session.js'
import { resolveBlobPath } from '../perf/stream-blob.js'
import { createSemaphore } from '../perf/concurrency.js'
import { extractZipEntryToTemp } from '../ingest-fs/archive.js'
import { canAccessDepartment } from '../departments/service.js'
import { getOutputFile, resolveStoredOutputPath } from '../ledger/workspace-outputs.js'
import { buildArchiveTree, buildStructuredPreview, extractArchiveEntryBuffer, resolvePreviewSource } from './file-preview-ext.js'
import { getPdfPageInfo, renderPdfPagePng } from './pdf-preview.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerCertsRoutes } from './routes/certs.js'
import { registerChatRoutes } from './routes/chat.js'
import { registerCustomRecordsRoutes } from './routes/custom-records.js'
import { registerDepartmentsRoutes } from './routes/departments.js'
import { registerDraftsRoutes } from './routes/drafts.js'
import { registerFinanceExtRoutes } from './routes/finance-ext.js'
import { registerLedgerRoutes } from './routes/ledger.js'
import { registerOutputsRoutes } from './routes/outputs.js'
import { registerSearchRoutes } from './routes/search.js'
import { registerSpacesRoutes } from './routes/spaces.js'
import { registerSystemRoutes } from './routes/system.js'
import { registerTemplatesRoutes } from './routes/templates.js'
import { registerVersionsRoutes } from './routes/versions.js'
import { registerWorkbookRoutes } from './routes/workbook.js'
import { registerDesignHubRoutes } from './routes/design-hub.js'
import { registerDeptBoardRoutes } from './routes/dept-board.js'
import { registerFileTagsRoutes } from './routes/file-tags.js'
import { registerSectorReportsRoutes } from './routes/sector-reports.js'
import { registerAiReportsRoutes } from './routes/ai-reports.js'
import { registerProjectTreeRoutes } from './routes/project-tree.js'

export interface AppContext {
  db: Database.Database
  dataDir: string
  secretKey?: Buffer | null
  llm?: any
  fetchImpl?: typeof fetch
  nowMs?: () => number
}

export type RouteHandler = (ctx: ApiContext) => void | Promise<void>

export interface Router {
  add(method: string, path: string, handler: RouteHandler, opts?: { public?: boolean }): void
}

export interface ApiContext {
  req: IncomingMessage
  res: ServerResponse
  db: Database.Database
  dataDir: string
  secretKey?: Buffer | null
  llm?: any
  fetchImpl?: typeof fetch
  nowMs: () => number
  params: Record<string, string>
  query: URLSearchParams
  /** 生效视角用户（预览视角下为被预览目标） */
  user: SessionUserRow | null
  /** 会话真实登录用户（预览视角下仍为管理员） */
  realUser: SessionUserRow | null
  viewingAs: ViewingAsInfo
  viewingAsRaw: string
  token: string
  ok(data: unknown, status?: number, headers?: Record<string, string>): void
  fail: (status: number, error: string) => never
  readJson<T = Record<string, any>>(): Promise<T>
  setCookie(cookie: string): void
  requireUser(): SessionUserRow
}

interface RouteDef {
  method: string
  segments: string[]
  staticScore: number
  handler: RouteHandler
  isPublic: boolean
  order: number
}

class HttpFailure extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpFailure'
    this.status = status
  }
}

function makeRouter(): Router & { routes: RouteDef[]; match: (method: string, pathname: string) => { route: RouteDef; params: Record<string, string> } | null } {
  const routes: RouteDef[] = []
  let order = 0

  const add = (method: string, path: string, handler: RouteHandler, opts?: { public?: boolean }): void => {
    const segments = path.split('/').filter((s) => s.length > 0)
    const staticScore = segments.reduce((n, seg) => n + (seg.startsWith(':') ? 0 : 100), 0)
    routes.push({
      method: method.toUpperCase(),
      segments,
      staticScore,
      handler,
      isPublic: Boolean(opts?.public),
      order: order++,
    })
  }

  const match = (method: string, pathname: string): { route: RouteDef; params: Record<string, string> } | null => {
    const upperMethod = method.toUpperCase()
    const rawParts = pathname.split('/').filter((s) => s.length > 0)
    const parts = rawParts.map((p) => {
      try {
        return decodeURIComponent(p)
      } catch {
        return p
      }
    })
    const candidates: Array<{ route: RouteDef; params: Record<string, string> }> = []
    for (const route of routes) {
      if (route.method !== upperMethod && !(upperMethod === 'HEAD' && route.method === 'GET')) continue
      if (route.segments.length !== parts.length) continue
      const params: Record<string, string> = {}
      let matched = true
      for (let i = 0; i < route.segments.length; i++) {
        const seg = route.segments[i]
        if (seg.startsWith(':')) {
          params[seg.slice(1)] = parts[i]
        } else if (seg !== parts[i]) {
          matched = false
          break
        }
      }
      if (matched) candidates.push({ route, params })
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => {
      if (b.route.staticScore !== a.route.staticScore) return b.route.staticScore - a.route.staticScore
      return a.route.order - b.route.order
    })
    return candidates[0]
  }

  return { add, routes, match }
}

const MAX_JSON_BODY_BYTES = 1024 * 1024

function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<any> {
  return new Promise((resolve, reject) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'DELETE') {
      resolve({})
      return
    }
    const ct = String(req.headers['content-type'] ?? '').trim().toLowerCase()
    if (ct && (ct.startsWith('text/plain') || ct.startsWith('application/x-www-form-urlencoded'))) {
      reject(new HttpFailure(415, '请求体 Content-Type 必须为 application/json'))
      return
    }
    let settled = false
    let total = 0
    const chunks: Buffer[] = []
    const cleanup = (): void => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        req.resume()
      } catch {
        /* ignore */
      }
      reject(err)
    }
    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buf.length
      if (total > maxBytes) {
        fail(new HttpFailure(413, `请求体超过大小上限（${maxBytes} 字节）`))
        return
      }
      chunks.push(buf)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      const text = Buffer.concat(chunks, total).toString('utf8').trim()
      if (!text) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new HttpFailure(400, '请求体不是合法的 JSON'))
      }
    }
    const onError = (err: Error): void => fail(err)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload, (_key, value) => {
    if (value && typeof value === 'object' && Buffer.isBuffer(value)) return undefined
    return value
  })
  if (!res.headersSent) {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Referrer-Policy', 'same-origin')
    if (headers) {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
    }
  }
  res.end(body)
}

const PLACEHOLDER_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TeamVault 企业私有知识库与智能业务台账</title>
<style>body{font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;margin:0;background:#f5f7fa;color:#1f2937;display:flex;align-items:center;justify-content:center;min-height:100vh}main{background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 6px 24px rgba(15,23,42,.08);max-width:520px}h1{font-size:20px;margin:0 0 12px}p{line-height:1.7;margin:8px 0;color:#4b5563}code{background:#f3f4f6;padding:2px 6px;border-radius:4px}</style></head>
<body><main><h1>TeamVault 服务已启动</h1><p>后端接口已就绪；前端界面将在 Phase 4 加载。</p><p>健康检查：<code>/api/health</code></p></main></body></html>`

interface CachedHtmlBundle {
  gzip: Buffer
  etag: string
  mtimeKey: string
}

let cachedAppHtml: CachedHtmlBundle | null = null
let inFlightAppHtml: Promise<CachedHtmlBundle> | null = null

function getUiMtimeKey(): string {
  if (process.env.NODE_ENV !== 'development') return 'prod'
  try {
    const dir = join(process.cwd(), 'src', 'ui')
    const st = statSync(dir)
    return String(Math.floor(st.mtimeMs))
  } catch {
    return 'dev'
  }
}

async function renderAppHtmlCached(): Promise<CachedHtmlBundle> {
  const mtimeKey = getUiMtimeKey()
  if (cachedAppHtml && cachedAppHtml.mtimeKey === mtimeKey) return cachedAppHtml
  if (inFlightAppHtml) return inFlightAppHtml
  inFlightAppHtml = (async () => {
    const html = await renderAppHtml()
    const raw = Buffer.from(html, 'utf8')
    const gzip = gzipSync(raw, { level: 6 })
    const etag = `"${createHash('sha1').update(gzip).digest('hex').slice(0, 16)}"`
    const bundle: CachedHtmlBundle = { gzip, etag, mtimeKey }
    // 仅常驻 gzip Buffer，避免 raw + gzip 双份占用内存
    if (html !== PLACEHOLDER_HTML) cachedAppHtml = bundle
    return bundle
  })().finally(() => {
    inFlightAppHtml = null
  })
  return inFlightAppHtml
}

async function renderAppHtml(): Promise<string> {
  try {
    const specifier = ['..', 'ui', 'index.js'].join('/')
    const mod: any = await import(specifier)
    if (typeof mod?.renderAppHtml === 'function') {
      const html = await mod.renderAppHtml()
      if (typeof html === 'string' && html.length > 0) return html
    }
    if (typeof mod?.default === 'function') {
      const html = await mod.default()
      if (typeof html === 'string' && html.length > 0) return html
    }
  } catch {
    /* Phase 4 前端尚未实现：回退占位页 */
  }
  return PLACEHOLDER_HTML
}

const LOCAL_ASSET_ROUTES: Record<string, string> = {
  '/assets/logo-icon.png': 'logo-icon.png',
  '/assets/logo-full.png': 'logo-full.png',
  '/favicon.ico': 'logo-icon.png',
}

function localAssetCandidates(fileName: string): string[] {
  const candidates = [resolve(process.cwd(), 'src', 'ui', 'assets', fileName)]
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url))
    candidates.push(resolve(moduleDir, '..', '..', 'src', 'ui', 'assets', fileName))
  } catch {
    /* ignore */
  }
  return candidates
}

async function serveLocalAsset(
  res: ServerResponse,
  method: string,
  fileName: string,
): Promise<boolean> {
  let filePath = ''
  let size = 0
  for (const candidate of localAssetCandidates(fileName)) {
    try {
      const st = await stat(candidate)
      if (st.isFile()) {
        filePath = candidate
        size = Number(st.size) || 0
        break
      }
    } catch {
      /* 尝试下一个候选路径 */
    }
  }
  if (!filePath) return false
  res.statusCode = 200
  res.setHeader('Content-Type', 'image/png')
  res.setHeader('Cache-Control', 'public, max-age=86400')
  res.setHeader('Content-Length', String(size))
  if (method === 'HEAD') {
    res.end()
    return true
  }
  await pipeline(createReadStream(filePath), res)
  return true
}

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.ofd': 'application/ofd',
  '.dwg': 'application/acad',
  '.dxf': 'application/dxf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
}

function mimeOf(filename: string): string {
  const ext = extname(filename).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

function safeHeaderFilename(name: string): string {
  const base = basename(String(name ?? '').replace(/\\/g, '/'))
  const cleaned = base
    .replace(/[\r\n\0]/g, '')
    .replace(/["\\;]/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim()
  return (cleaned || 'download.bin').slice(0, 150)
}

function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const cleanOriginal = String(filename ?? '').replace(/[\r\n\0]/g, '').slice(0, 200) || 'download.bin'
  const ascii = safeHeaderFilename(cleanOriginal)
  const encoded = encodeURIComponent(cleanOriginal).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

async function pathIsFile(p: string): Promise<boolean> {
  try {
    const info = await stat(p)
    return info.isFile()
  } catch {
    return false
  }
}

const ACTIVE_INLINE_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs', '.css'])
const SAFE_INLINE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/yaml',
  'application/json',
])

function resolveSafePreviewPolicy(
  contentType: string,
  filename: string,
  requested: 'inline' | 'attachment',
): { contentType: string; disposition: 'inline' | 'attachment'; sandbox: boolean } {
  const ext = extname(filename).toLowerCase()
  const baseMime = String(contentType || '').split(';')[0].trim().toLowerCase()
  const isActiveExt = ACTIVE_INLINE_EXTS.has(ext)
  const isActiveMime =
    baseMime === 'text/html' ||
    baseMime === 'application/xhtml+xml' ||
    baseMime === 'image/svg+xml' ||
    baseMime === 'application/xml' ||
    baseMime === 'text/xml' ||
    baseMime === 'text/javascript' ||
    baseMime === 'application/javascript'
  if (isActiveExt || isActiveMime) {
    return {
      contentType: contentType || 'application/octet-stream',
      disposition: 'attachment',
      sandbox: true,
    }
  }
  const isSafeInlineMime =
    SAFE_INLINE_MIMES.has(baseMime) ||
    baseMime.startsWith('video/') ||
    baseMime.startsWith('audio/')
  return {
    contentType,
    disposition: requested,
    sandbox: baseMime !== 'application/pdf' || !isSafeInlineMime,
  }
}

// 支持 HTTP Range (206 Partial Content) 的流式输出，确保视频/音频拖拽播放丝滑
async function streamFileWithRange(
  ctx: ApiContext,
  filePath: string,
  totalSize: number,
  contentType: string,
  disposition: 'inline' | 'attachment',
  filename: string,
): Promise<void> {
  const res = ctx.res
  const safe = resolveSafePreviewPolicy(contentType, filename, disposition)
  res.setHeader('Content-Type', safe.contentType)
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Disposition', contentDisposition(safe.disposition, filename))
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'same-origin')
  if (safe.sandbox) res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
  if ((ctx.req.method ?? 'GET').toUpperCase() === 'HEAD') {
    res.statusCode = 200
    res.setHeader('Content-Length', String(totalSize))
    res.end()
    return
  }

  const rangeHeader = String(ctx.req.headers.range ?? '').trim()
  if (safe.disposition === 'inline' && rangeHeader && totalSize > 0) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
    if (m) {
      let start = m[1] ? Number(m[1]) : 0
      let end = m[2] ? Number(m[2]) : totalSize - 1
      if (!m[1] && m[2]) {
        start = Math.max(0, totalSize - Number(m[2]))
        end = totalSize - 1
      }
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < totalSize) {
        end = Math.min(end, totalSize - 1)
        if (end >= start) {
          res.statusCode = 206
          res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`)
          res.setHeader('Content-Length', String(end - start + 1))
          try {
            await pipeline(createReadStream(filePath, { start, end }), res)
          } catch {
            if (!res.writableEnded) res.end()
          }
          return
        }
      }
      res.statusCode = 416
      res.setHeader('Content-Range', `bytes */${totalSize}`)
      res.end()
      return
    }
  }

  res.statusCode = 200
  res.setHeader('Content-Length', String(totalSize))
  try {
    await pipeline(createReadStream(filePath), res)
  } catch {
    if (!res.writableEnded) res.end()
  }
}

const MAX_ARCHIVE_PREVIEW_BYTES = 8 * 1024 * 1024
const archivePreviewSlots = createSemaphore(2)

async function streamArchiveEntryToResponse(
  ctx: ApiContext,
  archivePath: string,
  innerPath: string,
  archiveFileName: string,
  disposition: 'inline' | 'attachment',
): Promise<void> {
  const innerName = basename(innerPath.replace(/\\/g, '/')) || 'file.bin'
  await archivePreviewSlots.run(async () => {
    // 仅当磁盘物理路径自带 .zip 后缀时直走 tv-worker 流式解压（blob 无后缀路径交由 extractArchiveEntryBuffer 补后缀安全处理）
    const isDirectZip = /\.zip$/i.test(archivePath)
    if (isDirectZip) {
      let extracted: { tmpPath: string; size: number; cleanup: () => void }
      try {
        extracted = await extractZipEntryToTemp(archivePath, innerPath, {
          maxEntryBytes: MAX_ARCHIVE_PREVIEW_BYTES,
        })
      } catch (err: any) {
        const msg = String(err?.message ?? err)
        if (/encrypt|password/i.test(msg)) throw ctx.fail(400, '压缩包已加密，无法读取')
        if (/exceeds|超过大小上限|ZIP_BOMB/i.test(msg)) {
          throw ctx.fail(413, '压缩包条目超过大小上限（8MB）或触发防炸弹限制')
        }
        throw ctx.fail(400, `提取压缩包内文件失败：${msg}`)
      }
      try {
        const safe = resolveSafePreviewPolicy(mimeOf(innerName), innerName, disposition)
        ctx.res.statusCode = 200
        ctx.res.setHeader('Content-Type', safe.contentType)
        ctx.res.setHeader('Content-Length', String(extracted.size))
        ctx.res.setHeader('Content-Disposition', contentDisposition(safe.disposition, innerName))
        ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
        ctx.res.setHeader('X-Frame-Options', 'SAMEORIGIN')
        if (safe.sandbox) ctx.res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
        if ((ctx.req.method ?? 'GET').toUpperCase() === 'HEAD') {
          ctx.res.end()
        } else {
          await pipeline(createReadStream(extracted.tmpPath), ctx.res)
        }
      } finally {
        extracted.cleanup()
      }
      return
    }
    let data: Buffer
    try {
      data = await extractArchiveEntryBuffer(
        archivePath,
        innerPath,
        archiveFileName || 'archive.bin',
        MAX_ARCHIVE_PREVIEW_BYTES,
      )
    } catch (err: any) {
      const msg = String(err?.message ?? err)
      if (/7Z_UNAVAILABLE/i.test(msg)) throw ctx.fail(400, '当前环境缺少解压工具，无法读取该压缩包内文件')
      if (/encrypt|password/i.test(msg)) throw ctx.fail(400, '压缩包已加密，无法读取')
      if (/exceeds|超过大小上限/i.test(msg)) throw ctx.fail(413, '压缩包条目超过大小上限（8MB）')
      throw ctx.fail(400, `提取压缩包内文件失败：${msg}`)
    }
    const safeBuf = resolveSafePreviewPolicy(mimeOf(innerName), innerName, disposition)
    ctx.res.statusCode = 200
    ctx.res.setHeader('Content-Type', safeBuf.contentType)
    ctx.res.setHeader('Content-Length', String(data.length))
    ctx.res.setHeader('Content-Disposition', contentDisposition(safeBuf.disposition, innerName))
    ctx.res.setHeader('X-Content-Type-Options', 'nosniff')
    ctx.res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    if (safeBuf.sandbox) ctx.res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
    ctx.res.end((ctx.req.method ?? 'GET').toUpperCase() === 'HEAD' ? undefined : data)
  })
}

async function handleFilePreview(ctx: ApiContext): Promise<void> {
  const user = ctx.requireUser()
  const sourceRef = (ctx.query.get('source_ref') ?? ctx.query.get('ref') ?? '').trim()
  if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
  const download = ctx.query.get('download') === '1' || ctx.query.get('download') === 'true'
  if (download && !hasFeature(user, 'can_download')) {
    throw ctx.fail(403, PERMISSION_DENIED_ERROR)
  }
  const disposition: 'inline' | 'attachment' = download ? 'attachment' : 'inline'

  if (sourceRef.startsWith('blob:')) {
    const blobRest = sourceRef.slice(5)
    const innerSplit = blobRest.indexOf('::')
    const hash = (innerSplit >= 0 ? blobRest.slice(0, innerSplit) : blobRest).trim()
    const innerPath = innerSplit >= 0 ? blobRest.slice(innerSplit + 2) : ''
    let blobMeta: { original_name: string; mime_type: string; space_id: number | null; department_id: number | null } | undefined
    try {
      blobMeta = ctx.db
        .prepare(`SELECT original_name, mime_type, space_id, department_id FROM file_blobs WHERE hash = ?`)
        .get(hash.toLowerCase()) as any
    } catch {
      blobMeta = undefined
    }
    const isAdm = Number(user.is_admin) === 1
    const spaceId = Number(blobMeta?.space_id ?? 0)
    const deptId = Number(blobMeta?.department_id ?? 0)
    let canRead = isAdm
    if (!canRead) {
      const checks: boolean[] = []
      if (Number.isInteger(spaceId) && spaceId > 0) checks.push(canAccessSpace(ctx.db, user, spaceId))
      if (Number.isInteger(deptId) && deptId > 0) checks.push(canAccessDepartment(ctx.db, user, deptId))
      if (checks.length > 0) canRead = checks.every(Boolean)
      else canRead = hasFeature(user, 'can_view_finance') || hasFeature(user, 'can_edit_ledger')
    }
    if (!canRead) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    let filePath: string
    try {
      filePath = resolveBlobPath(ctx.dataDir, hash)
    } catch (err: any) {
      throw ctx.fail(400, String(err?.message ?? '非法文件引用'))
    }
    if (!(await pathIsFile(filePath))) throw ctx.fail(404, '文件不存在或已清理')
    if (innerSplit >= 0) {
      if (!innerPath) throw ctx.fail(400, '缺少压缩包内文件路径')
      try {
        assertSafeArchiveEntryPath(innerPath)
      } catch {
        throw ctx.fail(403, '路径非法或越权访问')
      }
      await streamArchiveEntryToResponse(
        ctx,
        filePath,
        innerPath,
        blobMeta?.original_name || 'archive.zip',
        disposition,
      )
      return
    }
    const info = await stat(filePath)
    const filename = blobMeta?.original_name || `blob-${hash.slice(0, 8)}.bin`
    const contentType = blobMeta?.mime_type && blobMeta.mime_type !== 'application/octet-stream'
      ? blobMeta.mime_type
      : mimeOf(filename)
    await streamFileWithRange(ctx, filePath, info.size, contentType, disposition, filename)
    return
  }

  if (sourceRef.startsWith('output:')) {
    const idRaw = sourceRef.slice(7).trim()
    if (!/^\d+$/.test(idRaw)) throw ctx.fail(400, '非法成果文件引用')
    const row = getOutputFile(ctx.db, user, Number(idRaw))
    if (!row) throw ctx.fail(404, '成果文件不存在')
    if (!canAccessDepartment(ctx.db, user, Number(row.department_id))) {
      throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    }
    const dept = ctx.db.prepare(`SELECT code FROM departments WHERE id = ?`).get(Number(row.department_id)) as { code: string } | undefined
    if (!dept) throw ctx.fail(404, '所属部门不存在')
    let filePath: string
    try {
      filePath = resolveStoredOutputPath(ctx.dataDir, row)
    } catch {
      throw ctx.fail(403, '路径非法或越权访问')
    }
    if (!(await pathIsFile(filePath))) throw ctx.fail(404, '成果文件不存在')
    const info = await stat(filePath)
    await streamFileWithRange(
      ctx,
      filePath,
      info.size,
      row.mime_type || mimeOf(row.file_name),
      disposition,
      row.file_name,
    )
    return
  }

  if (sourceRef.startsWith('nas:')) {
    const rest = sourceRef.slice(4)
    const sepIdx = rest.indexOf(':')
    if (sepIdx <= 0) throw ctx.fail(400, '非法 NAS 文件引用')
    const spaceIdRaw = rest.slice(0, sepIdx)
    const relPath = rest.slice(sepIdx + 1)
    if (!/^\d+$/.test(spaceIdRaw)) throw ctx.fail(400, '非法空间编号')
    const spaceId = Number(spaceIdRaw)
    if (!Number.isInteger(spaceId) || spaceId <= 0) throw ctx.fail(400, '非法空间编号')
    if (!relPath) throw ctx.fail(400, '缺少文件相对路径')

    if (!canAccessSpace(ctx.db, user, spaceId)) throw ctx.fail(403, PERMISSION_DENIED_ERROR)
    const space = ctx.db.prepare(`SELECT * FROM mount_spaces WHERE id = ?`).get(spaceId) as
      | { id: number; host_mount_path: string }
      | undefined
    if (!space) throw ctx.fail(404, '挂载空间不存在')
    const rootDir = String(space.host_mount_path ?? '').trim()
    if (!rootDir) throw ctx.fail(404, '该空间未配置挂载目录')

    const archiveSplit = relPath.indexOf('::')
    if (archiveSplit >= 0) {
      const archiveRel = relPath.slice(0, archiveSplit)
      const innerPath = relPath.slice(archiveSplit + 2)
      let archivePath: string
      try {
        assertSafeArchiveEntryPath(innerPath)
        archivePath = resolveRealInsideRoot(rootDir, archiveRel)
      } catch {
        throw ctx.fail(403, '路径非法或越权访问')
      }
      if (!(await pathIsFile(archivePath))) throw ctx.fail(404, '压缩包不存在')
      await streamArchiveEntryToResponse(ctx, archivePath, innerPath, basename(archiveRel), disposition)
      return
    }

    let physicalPath: string
    try {
      physicalPath = resolveRealInsideRoot(rootDir, relPath)
    } catch {
      throw ctx.fail(403, '路径非法或越权访问')
    }
    if (!(await pathIsFile(physicalPath))) throw ctx.fail(404, '文件不存在')
    const info = await stat(physicalPath)
    const filename = basename(relPath.replace(/\\/g, '/')) || 'file.bin'
    await streamFileWithRange(ctx, physicalPath, info.size, mimeOf(filename), disposition, filename)
    return
  }

  throw ctx.fail(400, '不支持的 source_ref 格式')
}

function mapErrorMessage(err: any): { status: number; message: string } {
  if (err instanceof HttpFailure || (err && typeof err.status === 'number')) {
    const status = Number(err.status)
    return {
      status: status >= 400 && status <= 599 ? status : 400,
      message: String(err.message || '请求失败'),
    }
  }
  const raw = String(err?.message ?? err ?? '请求处理失败')
  if (err?.code === 'PAYLOAD_TOO_LARGE' || /exceeds maxBytes|超过大小上限|超过大小/u.test(raw)) {
    return { status: 413, message: raw }
  }
  if (/UNIQUE constraint failed/i.test(raw)) {
    return { status: 400, message: '数据已存在（唯一字段冲突）' }
  }
  if (/FOREIGN KEY constraint failed/i.test(raw)) {
    return { status: 400, message: '关联记录不存在' }
  }
  if (/CHECK constraint failed/i.test(raw)) {
    return { status: 400, message: '字段取值不符合约束要求' }
  }
  if (/NOT NULL constraint failed/i.test(raw)) {
    return { status: 400, message: '必填字段不能为空' }
  }
  const status = err?.statusCode === 413 ? 413 : 400
  return { status, message: raw }
}

export function createApp(ctx: AppContext): { server: Server; handler: (req: IncomingMessage, res: ServerResponse) => void } {
  const nowMs = typeof ctx.nowMs === 'function' ? ctx.nowMs : () => Date.now()
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
  const appCtx: AppContext = {
    db: ctx.db,
    dataDir: ctx.dataDir,
    secretKey: ctx.secretKey,
    llm: ctx.llm,
    fetchImpl,
    nowMs,
  }

  const router = makeRouter()
  router.add('GET', '/api/health', (c) => {
    c.ok({ status: 'ok', name: 'TeamVault', time: c.nowMs() })
  }, { public: true })
  registerAuthRoutes(router, appCtx)
  registerDepartmentsRoutes(router, appCtx)
  registerChatRoutes(router, appCtx)
  registerDraftsRoutes(router, appCtx)
  registerLedgerRoutes(router, appCtx)
  registerCustomRecordsRoutes(router, appCtx)
  registerFinanceExtRoutes(router, appCtx)
  registerCertsRoutes(router, appCtx)
  registerTemplatesRoutes(router, appCtx)
  registerOutputsRoutes(router, appCtx)
  registerVersionsRoutes(router, appCtx)
  registerWorkbookRoutes(router, appCtx)
  registerDesignHubRoutes(router, appCtx)
  registerDeptBoardRoutes(router, appCtx)
  registerFileTagsRoutes(router, appCtx)
  registerSectorReportsRoutes(router, appCtx)
  registerAiReportsRoutes(router, appCtx)
  registerProjectTreeRoutes(router, appCtx)
  registerSearchRoutes(router, appCtx)
  registerSpacesRoutes(router, appCtx)
  registerSystemRoutes(router, appCtx)
  router.add('GET', '/api/files/preview', handleFilePreview)
  router.add('GET', '/api/files/archive-tree', async (ctx) => {
    const user = ctx.requireUser()
    const sourceRef = (ctx.query.get('source_ref') ?? ctx.query.get('ref') ?? '').trim()
    if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
    try {
      ctx.ok(await buildArchiveTree(ctx.db, ctx.dataDir, user, sourceRef))
    } catch (err: any) {
      const status = Number(err?.status)
      if (status >= 400 && status < 600) throw ctx.fail(status, String(err?.message ?? '读取压缩包目录失败'))
      throw ctx.fail(400, String(err?.message ?? '读取压缩包目录失败'))
    }
  })
  router.add('GET', '/api/files/structured-preview', async (ctx) => {
    const user = ctx.requireUser()
    const sourceRef = (ctx.query.get('source_ref') ?? ctx.query.get('ref') ?? '').trim()
    if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
    const sheet = (ctx.query.get('sheet') ?? '').trim() || undefined
    const offsetRaw = ctx.query.get('offset')
    const limitRaw = ctx.query.get('limit')
    const offset =
      offsetRaw !== null && Number.isFinite(Number(offsetRaw))
        ? Math.max(0, Math.floor(Number(offsetRaw)))
        : undefined
    const limit =
      limitRaw !== null && Number.isFinite(Number(limitRaw))
        ? Math.max(1, Math.min(200, Math.floor(Number(limitRaw))))
        : undefined
    try {
      ctx.ok(await buildStructuredPreview(ctx.db, ctx.dataDir, user, sourceRef, { sheet, offset, limit }))
    } catch (err: any) {
      const status = Number(err?.status)
      if (status >= 400 && status < 600) throw ctx.fail(status, String(err?.message ?? '预览失败'))
      throw ctx.fail(400, String(err?.message ?? '预览失败'))
    }
  })

  // PDF 稳定图片翻页渲染（当浏览器 iframe 受限或用户点击「高清图片模式」时使用）
  router.add('GET', '/api/files/pdf-pages', async (ctx) => {
    const user = ctx.requireUser()
    const sourceRef = (ctx.query.get('source_ref') ?? ctx.query.get('ref') ?? '').trim()
    if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
    try {
      const source = await resolvePreviewSource(ctx.db, ctx.dataDir, user, sourceRef)
      if (!source.physicalPath) throw ctx.fail(400, '请先解压或下载该压缩包内 PDF 后查看')
      const info = await getPdfPageInfo(source.physicalPath)
      ctx.ok({ sourceRef, pageCount: info.pageCount, available: info.available })
    } catch (err: any) {
      const status = Number(err?.status)
      if (status >= 400 && status < 600) throw ctx.fail(status, String(err?.message ?? '读取 PDF 页数失败'))
      throw ctx.fail(400, String(err?.message ?? '读取 PDF 页数失败'))
    }
  })

  router.add('GET', '/api/files/pdf-page', async (ctx) => {
    const user = ctx.requireUser()
    const sourceRef = (ctx.query.get('source_ref') ?? ctx.query.get('ref') ?? '').trim()
    const page = Number(ctx.query.get('page') ?? '1')
    if (!sourceRef) throw ctx.fail(400, '缺少 source_ref 参数')
    try {
      const source = await resolvePreviewSource(ctx.db, ctx.dataDir, user, sourceRef)
      if (!source.physicalPath) throw ctx.fail(400, '请先解压或下载该压缩包内 PDF 后查看')
      const info = await stat(source.physicalPath)
      const buf = await renderPdfPagePng(
        source.physicalPath,
        page,
        `${sourceRef}:${info.size}:${Math.floor(info.mtimeMs)}`,
      )
      ctx.res.statusCode = 200
      ctx.res.setHeader('Content-Type', 'image/png')
      ctx.res.setHeader('Content-Length', String(buf.length))
      ctx.res.setHeader('Cache-Control', 'private, max-age=300')
      ctx.res.end(buf)
    } catch (err: any) {
      const status = Number(err?.status)
      if (status >= 400 && status < 600) throw ctx.fail(status, String(err?.message ?? '渲染 PDF 页面失败'))
      throw ctx.fail(400, String(err?.message ?? '渲染 PDF 页面失败'))
    }
  })

  router.add('GET', '/api/files/preview-config', async (ctx) => {
    ctx.requireUser()
    const externalUrl = String(process.env.OFFICE_PREVIEW_URL ?? '').trim()
    ctx.ok({ externalPreviewUrl: externalUrl })
  })

  const handleApiRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    matched: { route: RouteDef; params: Record<string, string> },
    realUser: SessionUserRow | null,
    viewAsRaw: string,
    token: string,
    query: URLSearchParams,
    method: string,
    pathname: string,
  ): Promise<void> => {
    let bodyPromise: Promise<any> | null = null
    const cookies: string[] = []
    const resolved = resolveEffectiveUser(appCtx.db, realUser, viewAsRaw)
    const user = resolved.user

    const routeCtx: ApiContext = {
      req,
      res,
      db: appCtx.db,
      dataDir: appCtx.dataDir,
      secretKey: appCtx.secretKey,
      llm: appCtx.llm,
      fetchImpl: appCtx.fetchImpl,
      nowMs,
      params: matched.params,
      query,
      user,
      realUser,
      viewingAs: resolved.viewingAs,
      viewingAsRaw: resolved.viewAsRaw,
      token,
      ok(data: unknown, status = 200, headers?: Record<string, string>): void {
        sendJson(res, status, { ok: true, data }, headers)
      },
      fail(status: number, error: string): never {
        throw new HttpFailure(status, error)
      },
      readJson<T = Record<string, any>>(): Promise<T> {
        if (!bodyPromise) bodyPromise = readJsonBody(req)
        return bodyPromise as Promise<T>
      },
      setCookie(cookie: string): void {
        cookies.push(cookie)
        const existing = res.getHeader('Set-Cookie')
        const list = Array.isArray(existing)
          ? existing.map(String)
          : typeof existing === 'string'
            ? [existing]
            : []
        list.push(cookie)
        res.setHeader('Set-Cookie', list)
      },
      requireUser(): SessionUserRow {
        if (!routeCtx.user) throw new HttpFailure(401, '请先登录')
        return routeCtx.user
      },
    }

    try {
      if (!matched.route.isPublic && !user) {
        throw new HttpFailure(401, '请先登录')
      }
      // 跨站/跨端口 CSRF 防护（放行无 Origin/Sec-Fetch-Site 的本地脚本与测试）
      const isStateChanging =
        method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
      if (isStateChanging && !matched.route.isPublic) {
        const sfs = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase()
        if (sfs === 'cross-site') {
          throw new HttpFailure(403, '跨站请求已被安全策略拦截')
        }
        const originHeader = String(req.headers.origin ?? '').trim()
        if (originHeader) {
          let originHost = ''
          try {
            originHost = new URL(originHeader).host.toLowerCase()
          } catch {
            originHost = ''
          }
          const reqHost = String(req.headers.host ?? '').trim().toLowerCase()
          if (!originHost || !reqHost || originHost !== reqHost) {
            throw new HttpFailure(403, '跨源请求已被安全策略拦截')
          }
        }
      }
      // 预览视角只读护栏：非只读方法且非豁免接口一律拒绝，避免预览中误改业务数据
      if (routeCtx.viewingAs.active && !matched.route.isPublic) {
        const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
        const isExemptWrite =
          method === 'POST' &&
          (pathname === '/api/auth/view-as' || pathname === '/api/auth/logout')
        if (!isReadMethod && !isExemptWrite) {
          throw new HttpFailure(403, '当前为预览视角只读模式，请先恢复管理员视角')
        }
      }
      await matched.route.handler(routeCtx)
      if (!res.writableEnded && !res.headersSent) {
        // 路由未显式返回响应时兜底
        sendJson(res, 200, { ok: true, data: null })
      }
    } catch (err: any) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          try {
            res.end()
          } catch {
            /* ignore */
          }
        }
        return
      }
      const { status, message } = mapErrorMessage(err)
      sendJson(res, status, { ok: false, error: message })
    }
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    res.on('error', () => {
      /* 客户端断开时安全忽略 */
    })
    void (async () => {
      try {
        const rawUrl = req.url ?? '/'
        const url = new URL(rawUrl, 'http://localhost')
        const pathname = url.pathname
        const method = (req.method ?? 'GET').toUpperCase()

        if (!pathname.startsWith('/api/')) {
          if (method === 'GET' || method === 'HEAD') {
            const assetName = LOCAL_ASSET_ROUTES[pathname]
            if (assetName) {
              const served = await serveLocalAsset(res, method, assetName)
              if (!served) {
                sendJson(res, 404, { ok: false, error: '静态资源不存在' })
              }
              return
            }
            const bundle = await renderAppHtmlCached()
            const inm = String(req.headers['if-none-match'] ?? '').trim()
            if (inm && inm === bundle.etag) {
              res.statusCode = 304
              res.setHeader('ETag', bundle.etag)
              res.setHeader('Cache-Control', 'private, no-cache')
              res.end()
              return
            }
            const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))
            const payload = acceptGzip ? bundle.gzip : gunzipSync(bundle.gzip)
            if (!res.headersSent) {
              res.statusCode = 200
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              res.setHeader('Cache-Control', 'private, no-cache')
              res.setHeader('X-Content-Type-Options', 'nosniff')
              res.setHeader('X-Frame-Options', 'SAMEORIGIN')
              res.setHeader('Referrer-Policy', 'same-origin')
              res.setHeader('ETag', bundle.etag)
              res.setHeader('Vary', 'Accept-Encoding')
              if (acceptGzip) res.setHeader('Content-Encoding', 'gzip')
              res.setHeader('Content-Length', String(payload.length))
            }
            res.end(method === 'HEAD' ? undefined : payload)
            return
          }
          sendJson(res, 404, { ok: false, error: '接口不存在' })
          return
        }

        const matched = router.match(method, pathname)
        if (!matched) {
          sendJson(res, 404, { ok: false, error: '接口不存在' })
          return
        }

        const cookiesMap = parseCookies(req.headers.cookie)
        const token = cookiesMap[SESSION_COOKIE_NAME] ?? ''
        let realUser: SessionUserRow | null = null
        let viewAsRaw = ''
        if (token) {
          try {
            realUser = getSessionUser(appCtx.db, token)
            if (realUser) viewAsRaw = getSessionViewAs(appCtx.db, token)
          } catch {
            realUser = null
            viewAsRaw = ''
          }
        }
        await handleApiRequest(
          req,
          res,
          matched,
          realUser,
          viewAsRaw,
          token,
          url.searchParams,
          method,
          pathname,
        )
      } catch (err: any) {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: '服务器内部错误' })
        } else if (!res.writableEnded) {
          try {
            res.end()
          } catch {
            /* ignore */
          }
        }
      }
    })()
  }

  const server = createServer(handler)
  return { server, handler }
}

export async function startServer(
  ctx: AppContext,
  port?: number,
): Promise<{ server: Server; port: number; url: string }> {
  const desiredPort =
    port !== undefined && Number.isFinite(port)
      ? Number(port)
      : Number.isFinite(Number(process.env.PORT)) && Number(process.env.PORT) > 0
        ? Number(process.env.PORT)
        : 3800
  const { server } = createApp(ctx)
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(desiredPort)
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort
  return { server, port: actualPort, url: `http://localhost:${actualPort}` }
}

// 供测试或别处清理临时目录时复用的工具（避免递归删除）
export async function ensureTempDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  return dir
}

export { join }
