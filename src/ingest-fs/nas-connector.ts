import { randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveRealInsideRoot } from '../auth/permissions.js'

export interface DirEntry {
  name: string
  relPath: string
  fullPath: string
  hasChildren: boolean
}

export interface FileEntry {
  name: string
  relPath: string
  fullPath: string
  size: number
}

export interface LocalNasInput {
  type?: 'local'
  sourceType?: 'local'
  rootDirs?: string[]
  subPath?: string
  includeFiles?: boolean
}

export interface SmbNasInput {
  type?: 'smb'
  sourceType?: 'smb'
  host?: string
  remoteHost?: string
  share?: string
  remoteShare?: string
  subPath?: string
  remoteSubpath?: string
  remoteSubPath?: string
  user?: string
  remoteUser?: string
  password?: string
  remotePass?: string
  includeFiles?: boolean
}

export interface WebDavNasInput {
  type?: 'webdav'
  sourceType?: 'webdav'
  endpointUrl?: string
  endpoint?: string
  subPath?: string
  user?: string
  password?: string
  includeFiles?: boolean
}

export type BrowseNasDirsInput = LocalNasInput | SmbNasInput | WebDavNasInput

export interface BrowseNasItemsResult {
  dirs: DirEntry[]
  files: FileEntry[]
}

export type BrowseNasDirsOptions = {
  execFileImpl?: any
  fetchImpl?: typeof fetch
}

// NAS 系统目录 / 回收站 / 临时缓存：目录浏览器与列表一律隐藏
export const SYSTEM_DIR_SKIP: RegExp[] = [
  /^@/,
  /^#recycle$/i,
  /^\.Trash/i,
  /^docker$/i,
  /^lost\+found$/i,
  /^迅雷下载$/,
  /^node_modules$/i,
  /^\.git$/i,
]

export function shouldSkipSystemDir(name: string): boolean {
  const clean = String(name ?? '')
  if (!clean) return true
  return SYSTEM_DIR_SKIP.some((re) => re.test(clean))
}

// NAS 临时/锁/备份文件：目录浏览时隐藏，但保留 .dwg 图纸
export function shouldSkipNasFile(name: string): boolean {
  const clean = String(name ?? '')
  if (!clean) return true
  const lower = clean.toLowerCase()
  if (clean.startsWith('~$')) return true
  if (lower === '.ds_store' || lower === 'thumbs.db') return true
  if (/\.(?:dwl2?|bak|tmp)$/i.test(clean)) return true
  return shouldSkipSystemDir(clean)
}

const naturalCollator = new Intl.Collator('zh-Hans-CN', {
  numeric: true,
  sensitivity: 'base',
})

function defaultRootDirs(): string[] {
  const roots = ['/mnt/nas_root', '/mnt/nas']
  const envRaw = process.env.NAS_ROOT_DIRS
  if (typeof envRaw === 'string' && envRaw.trim()) {
    for (const piece of envRaw.split(/[;,]/)) {
      const dir = piece.trim()
      if (dir && !roots.includes(dir)) roots.push(dir)
    }
  }
  return roots
}

function normalizeSubPath(raw: unknown): string {
  const text = String(raw ?? '').replace(/\\/g, '/').trim()
  if (!text || text === '.' || text === '/') return ''
  if (text.split('/').some((seg) => seg === '..')) {
    throw new Error('路径非法：不允许包含上跳目录')
  }
  return text.replace(/^\/+|\/+$/g, '')
}

function safeIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function hasVisibleChildDir(absDir: string): boolean {
  try {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (shouldSkipSystemDir(entry.name)) continue
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

function sortEntries(entries: DirEntry[]): DirEntry[] {
  return entries.sort((a, b) => {
    const c = naturalCollator.compare(a.name, b.name)
    if (c !== 0) return c
    return a.fullPath.localeCompare(b.fullPath)
  })
}

function sortFiles(entries: FileEntry[]): FileEntry[] {
  return entries.sort((a, b) => {
    const c = naturalCollator.compare(a.name, b.name)
    if (c !== 0) return c
    return a.fullPath.localeCompare(b.fullPath)
  })
}

export function listLocalNasItems(
  rootDirs: string[],
  subPath?: string,
  includeFiles = true,
): BrowseNasItemsResult {
  const roots = Array.isArray(rootDirs) && rootDirs.length > 0 ? rootDirs.filter(Boolean) : defaultRootDirs()
  const sub = normalizeSubPath(subPath)
  const dirs: DirEntry[] = []
  const files: FileEntry[] = []
  const seenDirs = new Set<string>()
  const seenFiles = new Set<string>()

  for (const root of roots) {
    const rootText = String(root ?? '').trim()
    if (!rootText) continue
    if (!safeIsDirectory(rootText)) continue

    let baseDir: string
    try {
      // 根目录本身直接 realpath；子路径走统一边界校验，阻断 ../ 与软链逃逸
      baseDir = sub ? resolveRealInsideRoot(rootText, sub) : realpathSync(rootText)
    } catch {
      continue
    }
    if (!safeIsDirectory(baseDir)) continue

    let entries: Dirent[]
    try {
      entries = readdirSync(baseDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = String(entry.name)
      const relPath = sub ? `${sub}/${name}` : name
      if (entry.isDirectory()) {
        if (shouldSkipSystemDir(name)) continue
        let fullPath: string
        try {
          // 二次 realpath 边界校验，阻断软链逃逸出根目录
          fullPath = resolveRealInsideRoot(rootText, relPath)
        } catch {
          continue
        }
        if (!safeIsDirectory(fullPath)) continue
        if (seenDirs.has(fullPath)) continue
        seenDirs.add(fullPath)
        dirs.push({
          name,
          relPath,
          fullPath,
          hasChildren: hasVisibleChildDir(fullPath),
        })
        continue
      }
      if (!includeFiles || !entry.isFile()) continue
      if (shouldSkipNasFile(name)) continue
      let fullPath: string
      try {
        fullPath = resolveRealInsideRoot(rootText, relPath)
      } catch {
        continue
      }
      let size = 0
      try {
        const st = statSync(fullPath)
        if (!st.isFile()) continue
        size = Number(st.size) || 0
      } catch {
        continue
      }
      if (seenFiles.has(fullPath)) continue
      seenFiles.add(fullPath)
      files.push({ name, relPath, fullPath, size })
    }
  }
  return { dirs: sortEntries(dirs), files: sortFiles(files) }
}

export function listLocalNasDirs(rootDirs: string[], subPath?: string): DirEntry[] {
  return listLocalNasItems(rootDirs, subPath, false).dirs
}

function smbEscapeQuoted(value: string): string {
  if (/[\r\n";\0]/.test(value)) throw new Error('SMB 路径包含非法字符')
  return value
}

function smbShareSafe(share: string): string {
  const clean = String(share ?? '').replace(/^\/+|\/+$/g, '').trim()
  if (!clean) return ''
  if (/[\r\n\0"]/.test(clean) || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    throw new Error('SMB 共享名非法')
  }
  return clean
}

function assertSafeSmbHostAndUser(host: string, user: string): void {
  if (!host) throw new Error('SMB 主机地址不能为空')
  if (/[\r\n\s\0]/.test(host) || host.startsWith('-')) throw new Error('SMB 主机地址非法')
  if (!user) throw new Error('SMB 用户名不能为空')
  if (/[\r\n\0%]/.test(user)) throw new Error('SMB 用户名非法')
}

function runSmbclient(
  execFileImpl: any,
  args: string[],
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err: any, stdout: any, stderr: any): void => {
      if (settled) return
      settled = true
      if (err) {
        const code = String(err?.code ?? '')
        const combined = `${String(stderr ?? '')}\n${String(stdout ?? '')}\n${String(err?.message ?? '')}`
        if (code === 'ENOENT' || /spawn smbclient ENOENT|smbclient.*(not found|不存在)/i.test(combined)) {
          reject(new Error('当前环境未安装 smbclient，无法浏览 SMB 共享'))
          return
        }
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
          reject(new Error('SMB 主机无法解析或网络不可达，请检查主机地址'))
          return
        }
        if (err?.killed || code === 'ETIMEDOUT' || /timeout|timed out/i.test(String(err?.message ?? ''))) {
          reject(new Error('SMB 目录浏览超时，请检查主机网络与共享配置'))
          return
        }
        if (
          /NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED|NT_STATUS_BAD_NETWORK_NAME|tree connect failed|auth.*fail|password/i.test(
            combined,
          )
        ) {
          reject(new Error('SMB 认证失败或无权访问共享，请检查用户名、密码与共享名'))
          return
        }
        reject(new Error(`SMB 目录浏览失败：${combined.trim().split(/\r?\n/)[0] || '未知错误'}`))
        return
      }
      resolve(String(stdout ?? ''))
    }

    let maybePromise: any
    try {
      const cb = (err: any, stdout: any, stderr: any): void => done(err, stdout, stderr)
      maybePromise = execFileImpl(
        'smbclient',
        args,
        {
          timeout: 15000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          // 密码仅通过 PASSWD 环境变量传入，绝不写入 argv（避免 ps 泄露）
          env: { ...process.env, ...env },
        },
        cb,
      )
    } catch (err) {
      done(err, '', '')
      return
    }
    if (maybePromise && typeof maybePromise.then === 'function') {
      maybePromise.then(
        (res: any) => {
          if (res && typeof res === 'object' && 'stdout' in res) {
            done(null, res.stdout ?? '', res.stderr ?? '')
          } else {
            done(null, res ?? '', '')
          }
        },
        (err: any) => done(err, err?.stdout ?? '', err?.stderr ?? ''),
      )
      return
    }
    // 兼容同步 mock 实现（返回字符串或 { stdout, stderr }）
    if (typeof maybePromise === 'string') {
      done(null, maybePromise, '')
    } else if (
      maybePromise &&
      typeof maybePromise === 'object' &&
      typeof maybePromise.on !== 'function' &&
      'stdout' in maybePromise
    ) {
      done(null, maybePromise.stdout ?? '', maybePromise.stderr ?? '')
    }
  })
}

function parseSmbLsItems(
  stdout: string,
  base: { host: string; share: string; relPrefix: string },
): BrowseNasItemsResult {
  const dirs: DirEntry[] = []
  const files: FileEntry[] = []
  const seenDirs = new Set<string>()
  const seenFiles = new Set<string>()
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim()) continue
    // 典型 smbclient ls 输出：  name   D   0   Wed Jan 1 00:00:00 2025 / name   A   1234 ...
    const m = /^\s*(.+?)\s{2,}([A-Za-z]+)\s+(\d+)\s+/.exec(line)
    if (!m) continue
    const name = m[1].trim()
    const attrs = m[2] ?? ''
    const size = Number(m[3]) || 0
    if (!name || name === '.' || name === '..') continue
    const isDir = /D/i.test(attrs)
    const relPath = base.relPrefix ? `${base.relPrefix}/${name}` : name
    const fullPath = `smb://${base.host}/${base.share}/${relPath}`
    if (isDir) {
      if (shouldSkipSystemDir(name)) continue
      if (seenDirs.has(relPath)) continue
      seenDirs.add(relPath)
      dirs.push({ name, relPath, fullPath, hasChildren: true })
    } else {
      if (shouldSkipNasFile(name)) continue
      if (seenFiles.has(relPath)) continue
      seenFiles.add(relPath)
      files.push({ name, relPath, fullPath, size })
    }
  }
  return { dirs: sortEntries(dirs), files: sortFiles(files) }
}

function parseSmbLsDirs(stdout: string, base: { host: string; share: string; relPrefix: string }): DirEntry[] {
  return parseSmbLsItems(stdout, base).dirs
}

function parseSmbShares(stdout: string, host: string): DirEntry[] {
  const entries: DirEntry[] = []
  const seen = new Set<string>()
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.trim()) continue
    if (
      /^(Sharename|----|Server|Workgroup|Reconnecting|Anonymous|Domain|Connection|session setup|NT_STATUS)/i.test(
        line.trim(),
      )
    ) {
      continue
    }
    const m = /^\s*(\S.*?)\s{2,}(Disk)\b/i.exec(line)
    if (!m) continue
    const name = m[1].trim()
    if (!name || /^[-\s]+$/.test(name)) continue
    if (seen.has(name)) continue
    seen.add(name)
    entries.push({
      name,
      relPath: name,
      fullPath: `smb://${host}/${name}`,
      hasChildren: true,
    })
  }
  return sortEntries(entries)
}

async function listSmbItems(
  input: { host: string; share?: string; subPath?: string; user: string; password: string },
  opts: { execFileImpl?: any } = {},
): Promise<BrowseNasItemsResult> {
  const host = String(input?.host ?? '').trim()
  const user = String(input?.user ?? '').trim()
  assertSafeSmbHostAndUser(host, user)
  const password = String(input?.password ?? '')
  const share = smbShareSafe(String(input?.share ?? ''))
  const sub = normalizeSubPath(input?.subPath)
  const execFileImpl = opts.execFileImpl ?? execFile
  const env = { PASSWD: password }

  if (!share) {
    const args = ['-L', host, '-U', user]
    const stdout = await runSmbclient(execFileImpl, args, env)
    if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED/i.test(stdout)) {
      throw new Error('SMB 认证失败，请检查用户名与密码')
    }
    return { dirs: parseSmbShares(stdout, host), files: [] }
  }

  const cdTarget = sub ? smbEscapeQuoted(sub) : ''
  const command = cdTarget ? `cd "${cdTarget}"; ls` : 'ls'
  const args = [`//${host}/${share}`, '-U', user, '-c', command]
  const stdout = await runSmbclient(execFileImpl, args, env)
  if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED|NT_STATUS_BAD_NETWORK_NAME/i.test(stdout)) {
    throw new Error('SMB 认证失败或无权访问共享，请检查用户名、密码与共享名')
  }
  return parseSmbLsItems(stdout, { host, share, relPrefix: sub })
}

export async function listSmbDirs(
  input: { host: string; share?: string; subPath?: string; user: string; password: string },
  opts: { execFileImpl?: any } = {},
): Promise<DirEntry[]> {
  return (await listSmbItems(input, opts)).dirs
}

function decodeHrefPath(hrefUrl: URL): string {
  try {
    return decodeURIComponent(hrefUrl.pathname)
  } catch {
    return hrefUrl.pathname
  }
}

function trimSlash(path: string): string {
  const replaced = path.replace(/\/+$/g, '')
  return replaced || '/'
}

async function listWebDavItems(
  input: { endpointUrl: string; subPath?: string; user: string; password: string },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<BrowseNasItemsResult> {
  const endpointRaw = String(input?.endpointUrl ?? '').trim()
  if (!endpointRaw) throw new Error('WebDAV 地址不能为空')
  let baseUrl: URL
  try {
    baseUrl = new URL(endpointRaw)
  } catch {
    throw new Error('WebDAV 地址格式非法')
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new Error('WebDAV 仅支持 http/https 地址')
  }
  const sub = normalizeSubPath(input?.subPath)
  const basePath = baseUrl.pathname.replace(/\/+$/g, '')
  const subEncoded = sub
    ? '/' + sub.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/')
    : ''
  const requestUrl = new URL(baseUrl.href)
  requestUrl.pathname = `${basePath}${subEncoded}` || '/'
  requestUrl.hash = ''
  requestUrl.search = ''
  const requestPath = trimSlash(decodeHrefPath(requestUrl))

  const headers: Record<string, string> = { Depth: '1' }
  if (input?.user || input?.password) {
    const token = Buffer.from(`${input?.user ?? ''}:${input?.password ?? ''}`, 'utf8').toString('base64')
    headers.Authorization = `Basic ${token}`
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  let res: Response
  try {
    res = await fetchImpl(requestUrl.href, { method: 'PROPFIND', headers })
  } catch (err: any) {
    throw new Error(`WebDAV 连接失败：${String(err?.message ?? err)}`)
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error('WebDAV 认证失败或无权访问该目录')
  }
  if (res.status === 404) {
    throw new Error('WebDAV 目录不存在')
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`WebDAV 目录浏览失败：HTTP ${res.status}`)
  }
  let xml = ''
  try {
    xml = await res.text()
  } catch (err: any) {
    throw new Error(`WebDAV 响应读取失败：${String(err?.message ?? err)}`)
  }

  const dirs: DirEntry[] = []
  const files: FileEntry[] = []
  const seenDirs = new Set<string>()
  const seenFiles = new Set<string>()
  const responseRe = /<(?:(?:[A-Za-z0-9_-]+):)?response\b[^>]*>([\s\S]*?)<\/(?:(?:[A-Za-z0-9_-]+):)?response>/gi
  let match: RegExpExecArray | null
  while ((match = responseRe.exec(xml)) !== null) {
    const block = match[1] ?? ''
    const hrefMatch = /<(?:(?:[A-Za-z0-9_-]+):)?href\b[^>]*>([\s\S]*?)<\/(?:(?:[A-Za-z0-9_-]+):)?href>/i.exec(block)
    if (!hrefMatch) continue
    const rawHref = hrefMatch[1].replace(/<[^>]+>/g, '').trim()
    if (!rawHref) continue
    const isCollection = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block)
    let hrefUrl: URL
    try {
      hrefUrl = new URL(rawHref, requestUrl.href)
    } catch {
      continue
    }
    const decodedPath = decodeHrefPath(hrefUrl)
    const normalizedHrefPath = trimSlash(decodedPath)
    if (normalizedHrefPath === requestPath) continue
    const segments = decodedPath.split('/').filter(Boolean)
    const last = segments[segments.length - 1] ?? ''
    if (!last || last === '.' || last === '..') continue
    const relPath = sub ? `${sub}/${last}` : last
    if (isCollection) {
      if (shouldSkipSystemDir(last)) continue
      if (seenDirs.has(relPath)) continue
      seenDirs.add(relPath)
      dirs.push({
        name: last,
        relPath,
        fullPath: hrefUrl.href.replace(/\/+$/, ''),
        hasChildren: true,
      })
      continue
    }
    if (shouldSkipNasFile(last)) continue
    if (seenFiles.has(relPath)) continue
    const lenMatch =
      /<(?:[A-Za-z0-9_-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?getcontentlength>/i.exec(
        block,
      )
    const size = lenMatch ? Math.max(0, Math.floor(Number(lenMatch[1].replace(/<[^>]+>/g, '').trim()) || 0)) : 0
    seenFiles.add(relPath)
    files.push({
      name: last,
      relPath,
      fullPath: hrefUrl.href.replace(/\/+$/, ''),
      size,
    })
  }
  return { dirs: sortEntries(dirs), files: sortFiles(files) }
}

export async function listWebDavDirs(
  input: { endpointUrl: string; subPath?: string; user: string; password: string },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<DirEntry[]> {
  return (await listWebDavItems(input, opts)).dirs
}

export async function browseNasItems(
  input: BrowseNasDirsInput,
  opts: BrowseNasDirsOptions = {},
): Promise<BrowseNasItemsResult> {
  const anyInput = input as any
  const includeFiles = anyInput?.includeFiles === true || anyInput?.include_files === true
  const kind = String(anyInput?.type ?? anyInput?.sourceType ?? 'local').toLowerCase()
  if (kind === 'local') {
    const rootDirs = Array.isArray(anyInput?.rootDirs) ? anyInput.rootDirs : defaultRootDirs()
    return listLocalNasItems(rootDirs, anyInput?.subPath ?? anyInput?.subpath, includeFiles)
  }
  if (kind === 'smb') {
    const resolved = await listSmbItems(
      {
        host: String(anyInput?.host ?? anyInput?.remoteHost ?? ''),
        share: String(anyInput?.share ?? anyInput?.remoteShare ?? ''),
        subPath: anyInput?.subPath ?? anyInput?.remoteSubpath ?? anyInput?.remoteSubPath,
        user: String(anyInput?.user ?? anyInput?.remoteUser ?? ''),
        password: String(anyInput?.password ?? anyInput?.remotePass ?? ''),
      },
      { execFileImpl: opts.execFileImpl },
    )
    return { dirs: resolved.dirs, files: includeFiles ? resolved.files : [] }
  }
  if (kind === 'webdav') {
    const resolved = await listWebDavItems(
      {
        endpointUrl: String(anyInput?.endpointUrl ?? anyInput?.endpoint ?? anyInput?.host ?? anyInput?.remoteHost ?? ''),
        subPath: anyInput?.subPath ?? anyInput?.remoteSubpath ?? anyInput?.remoteSubPath,
        user: String(anyInput?.user ?? anyInput?.remoteUser ?? ''),
        password: String(anyInput?.password ?? anyInput?.remotePass ?? ''),
      },
      { fetchImpl: opts.fetchImpl },
    )
    return { dirs: resolved.dirs, files: includeFiles ? resolved.files : [] }
  }
  throw new Error(`不支持的 NAS 浏览类型：${kind}`)
}

export async function browseNasDirs(
  input: BrowseNasDirsInput,
  opts: BrowseNasDirsOptions = {},
): Promise<DirEntry[] | BrowseNasItemsResult> {
  const anyInput = input as any
  const includeFiles = anyInput?.includeFiles === true || anyInput?.include_files === true
  const result = await browseNasItems(input, opts)
  if (includeFiles) return result
  return result.dirs
}

export const MAX_REMOTE_FILE_BYTES = 200 * 1024 * 1024

export interface RemoteTempFile {
  tempPath: string
  name: string
  relPath: string
  size: number
  cleanup: () => void
}

function resolveRemoteMaxBytes(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return MAX_REMOTE_FILE_BYTES
  return Math.min(Math.floor(n), MAX_REMOTE_FILE_BYTES)
}

function ensureTvTempDir(): string {
  // 临时文件严格落在系统临时目录下的 teamvault 子目录
  const dir = join(tmpdir(), 'teamvault')
  mkdirSync(dir, { recursive: true })
  return dir
}

function safeUnlinkQuiet(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    /* 临时文件不存在时忽略 */
  }
}

function remoteTooLargeError(maxBytes: number): Error {
  const mb = Math.max(1, Math.round(maxBytes / (1024 * 1024)))
  return new Error(`远程文件超过大小上限（${mb} MB）`)
}

function validateRemoteFilePath(raw: unknown): { relPath: string; dirParts: string[]; fileName: string } {
  const text = String(raw ?? '')
    .replace(/\\/g, '/')
    .trim()
  if (!text) throw new Error('远程文件路径不能为空')
  if (text.includes('\0')) throw new Error('远程文件路径非法')
  const parts = text.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('远程文件路径非法：不允许包含空路径或上跳目录')
  }
  if (parts.some((seg) => shouldSkipSystemDir(seg))) {
    throw new Error('远程文件路径包含受保护的系统目录')
  }
  const fileName = parts[parts.length - 1] ?? ''
  if (!fileName) throw new Error('远程文件名非法')
  return { relPath: parts.join('/'), dirParts: parts.slice(0, -1), fileName }
}

function smbStrictQuoted(value: string): string {
  if (/["\r\n;]/.test(value)) throw new Error('SMB 路径包含非法字符')
  return value
}

export async function downloadSmbFileToTemp(
  input: {
    host: string
    share: string
    relPath: string
    user: string
    password: string
    maxBytes?: number
  },
  opts: { execFileImpl?: any } = {},
): Promise<RemoteTempFile> {
  const host = String(input?.host ?? '').trim()
  const user = String(input?.user ?? '').trim()
  assertSafeSmbHostAndUser(host, user)
  const share = smbShareSafe(String(input?.share ?? ''))
  if (!share) throw new Error('SMB 共享名不能为空')
  const password = String(input?.password ?? '')
  const maxBytes = resolveRemoteMaxBytes(input?.maxBytes)
  const { relPath, dirParts, fileName } = validateRemoteFilePath(input?.relPath)
  const dirPath = smbStrictQuoted(dirParts.join('/'))
  const safeName = smbStrictQuoted(fileName)
  const tempPath = join(ensureTvTempDir(), 'tv-smb-' + randomUUID())
  const cleanup = (): void => safeUnlinkQuiet(tempPath)
  const args = [
    `//${host}/${share}`,
    '-U',
    user,
    '-c',
    dirPath ? `cd "${dirPath}"; get "${safeName}" "${tempPath}"` : `get "${safeName}" "${tempPath}"`,
  ]
  try {
    // 密码仅通过 PASSWD 环境变量传入，绝不进入命令行参数；真实下载路径通过轮询 tempPath 大小防止打满 256MB tmpfs
    let stdout = ''
    if (opts.execFileImpl) {
      stdout = await runSmbclient(opts.execFileImpl, args, { PASSWD: password })
    } else {
      stdout = await new Promise<string>((resolve, reject) => {
        let settled = false
        let out = ''
        let errOut = ''
        const child = spawn('smbclient', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, PASSWD: password },
        })
        const finish = (err: Error | null, text?: string): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearInterval(watcher)
          if (err) reject(err)
          else resolve(text ?? '')
        }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          finish(new Error('SMB 文件下载超时'))
        }, 15000)
        const watcher = setInterval(() => {
          try {
            const cur = statSync(tempPath)
            if (cur.isFile() && Number(cur.size) > maxBytes) {
              try { child.kill('SIGKILL') } catch { /* ignore */ }
              safeUnlinkQuiet(tempPath)
              finish(remoteTooLargeError(maxBytes))
            }
          } catch {
            /* 文件尚未创建 */
          }
        }, 100)
        if (typeof timer.unref === 'function') timer.unref()
        if (typeof watcher.unref === 'function') watcher.unref()
        child.stdout.on('data', (c: Buffer) => { if (out.length < 65536) out += c.toString('utf8') })
        child.stderr.on('data', (c: Buffer) => { if (errOut.length < 65536) errOut += c.toString('utf8') })
        child.on('error', (err: any) => {
          if (err?.code === 'ENOENT') finish(new Error('当前环境未安装 smbclient，无法下载 SMB 文件'))
          else finish(err)
        })
        child.on('close', (code) => {
          if (code === 0) finish(null, out)
          else {
            const combined = `${errOut}\n${out}`
            if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED|NT_STATUS_BAD_NETWORK_NAME/i.test(combined)) {
              finish(new Error('SMB 认证失败或无权访问共享，请检查用户名、密码与共享名'))
            } else {
              finish(new Error(`SMB 文件下载失败（退出码 ${code}）`))
            }
          }
        })
      })
    }
    if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED|NT_STATUS_BAD_NETWORK_NAME/i.test(stdout)) {
      throw new Error('SMB 认证失败或无权访问共享，请检查用户名、密码与共享名')
    }
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(tempPath)
    } catch {
      throw new Error('SMB 文件下载失败：未生成临时文件')
    }
    if (!st.isFile()) throw new Error('SMB 下载结果不是普通文件')
    if (Number(st.size) > maxBytes) throw remoteTooLargeError(maxBytes)
    return { tempPath, name: fileName, relPath, size: Number(st.size) || 0, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

async function streamBodyToFile(
  body: ReadableStream<Uint8Array>,
  tempPath: string,
  maxBytes: number,
): Promise<number> {
  const reader = body.getReader()
  const fh = await open(tempPath, 'w')
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const value = chunk.value
      if (!value || typeof (value as any).length !== 'number') continue
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value as any)
      size += buf.length
      if (size > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          /* ignore */
        }
        throw remoteTooLargeError(maxBytes)
      }
      let offset = 0
      while (offset < buf.length) {
        const { bytesWritten } = await fh.write(buf, offset, buf.length - offset)
        if (bytesWritten <= 0) throw new Error('写入临时文件失败')
        offset += bytesWritten
      }
    }
    return size
  } finally {
    await fh.close().catch(() => {
      /* ignore */
    })
  }
}

export async function downloadWebDavFileToTemp(
  input: { endpointUrl: string; relPath: string; user?: string; password?: string; maxBytes?: number },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<RemoteTempFile> {
  const endpointRaw = String(input?.endpointUrl ?? '').trim()
  if (!endpointRaw) throw new Error('WebDAV 地址不能为空')
  let baseUrl: URL
  try {
    baseUrl = new URL(endpointRaw)
  } catch {
    throw new Error('WebDAV 地址格式非法')
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new Error('WebDAV 仅支持 http/https 地址')
  }
  const maxBytes = resolveRemoteMaxBytes(input?.maxBytes)
  const { relPath, dirParts, fileName } = validateRemoteFilePath(input?.relPath)
  const basePath = baseUrl.pathname.replace(/\/+$/g, '')
  const encodedPath = [...dirParts, fileName].map((seg) => encodeURIComponent(seg)).join('/')
  const requestUrl = new URL(baseUrl.href)
  requestUrl.pathname = `${basePath}/${encodedPath}`
  requestUrl.hash = ''
  requestUrl.search = ''
  const headers: Record<string, string> = {}
  if (input?.user || input?.password) {
    const token = Buffer.from(`${input?.user ?? ''}:${input?.password ?? ''}`, 'utf8').toString('base64')
    headers.Authorization = `Basic ${token}`
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  let res: Response
  try {
    res = await fetchImpl(requestUrl.href, { method: 'GET', headers })
  } catch (err: any) {
    throw new Error(`WebDAV 连接失败：${String(err?.message ?? err)}`)
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error('WebDAV 认证失败或无权访问该文件')
  }
  if (res.status === 404) {
    throw new Error('WebDAV 文件不存在')
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`WebDAV 文件下载失败：HTTP ${res.status}`)
  }
  const lenRaw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null
  if (lenRaw) {
    const declared = Number(lenRaw)
    if (Number.isFinite(declared) && declared > maxBytes) throw remoteTooLargeError(maxBytes)
  }
  const tempPath = join(ensureTvTempDir(), 'tv-dav-' + randomUUID())
  const cleanup = (): void => safeUnlinkQuiet(tempPath)
  try {
    let size = 0
    if (res.body) {
      size = await streamBodyToFile(res.body as ReadableStream<Uint8Array>, tempPath, maxBytes)
    } else {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length > maxBytes) throw remoteTooLargeError(maxBytes)
      writeFileSync(tempPath, buf)
      size = buf.length
    }
    return { tempPath, name: fileName, relPath, size, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}
