import { execFile } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { resolveRealInsideRoot } from '../auth/permissions.js'

export interface DirEntry {
  name: string
  relPath: string
  fullPath: string
  hasChildren: boolean
}

export interface LocalNasInput {
  type?: 'local'
  sourceType?: 'local'
  rootDirs?: string[]
  subPath?: string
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
}

export interface WebDavNasInput {
  type?: 'webdav'
  sourceType?: 'webdav'
  endpointUrl?: string
  endpoint?: string
  subPath?: string
  user?: string
  password?: string
}

export type BrowseNasDirsInput = LocalNasInput | SmbNasInput | WebDavNasInput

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

export function listLocalNasDirs(rootDirs: string[], subPath?: string): DirEntry[] {
  const roots = Array.isArray(rootDirs) && rootDirs.length > 0 ? rootDirs.filter(Boolean) : defaultRootDirs()
  const sub = normalizeSubPath(subPath)
  const out: DirEntry[] = []
  const seen = new Set<string>()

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
      if (shouldSkipSystemDir(name)) continue
      if (!entry.isDirectory()) continue
      const relPath = sub ? `${sub}/${name}` : name
      let fullPath: string
      try {
        // 二次 realpath 边界校验，阻断软链逃逸出根目录
        fullPath = resolveRealInsideRoot(rootText, relPath)
      } catch {
        continue
      }
      if (!safeIsDirectory(fullPath)) continue
      if (seen.has(fullPath)) continue
      seen.add(fullPath)
      out.push({
        name,
        relPath,
        fullPath,
        hasChildren: hasVisibleChildDir(fullPath),
      })
    }
  }
  return sortEntries(out)
}

function smbEscapeQuoted(value: string): string {
  if (/[\r\n"]/.test(value)) throw new Error('SMB 路径包含非法字符')
  return value
}

function smbShareSafe(share: string): string {
  const clean = String(share ?? '').replace(/^\/+|\/+$/g, '').trim()
  if (!clean) return ''
  if (clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    throw new Error('SMB 共享名非法')
  }
  return clean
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

function parseSmbLsDirs(stdout: string, base: { host: string; share: string; relPrefix: string }): DirEntry[] {
  const entries: DirEntry[] = []
  const seen = new Set<string>()
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim()) continue
    // 典型 smbclient ls 输出：  name   D   0   Wed Jan 1 00:00:00 2025
    const m = /^\s*(.+?)\s{2,}([A-Za-z]*D[A-Za-z]*)\s+\d+\s+/.exec(line)
    if (!m) continue
    const name = m[1].trim()
    if (!name || name === '.' || name === '..') continue
    if (shouldSkipSystemDir(name)) continue
    const relPath = base.relPrefix ? `${base.relPrefix}/${name}` : name
    if (seen.has(relPath)) continue
    seen.add(relPath)
    entries.push({
      name,
      relPath,
      fullPath: `smb://${base.host}/${base.share}/${relPath}`,
      hasChildren: true,
    })
  }
  return sortEntries(entries)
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

export async function listSmbDirs(
  input: { host: string; share?: string; subPath?: string; user: string; password: string },
  opts: { execFileImpl?: any } = {},
): Promise<DirEntry[]> {
  const host = String(input?.host ?? '').trim()
  if (!host) throw new Error('SMB 主机地址不能为空')
  if (/[\r\n\s]/.test(host)) throw new Error('SMB 主机地址非法')
  const user = String(input?.user ?? '').trim()
  if (!user) throw new Error('SMB 用户名不能为空')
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
    return parseSmbShares(stdout, host)
  }

  const cdTarget = sub ? smbEscapeQuoted(sub) : ''
  const command = cdTarget ? `cd "${cdTarget}"; ls` : 'ls'
  const args = [`//${host}/${share}`, '-U', user, '-c', command]
  const stdout = await runSmbclient(execFileImpl, args, env)
  if (/NT_STATUS_LOGON_FAILURE|NT_STATUS_ACCESS_DENIED|NT_STATUS_BAD_NETWORK_NAME/i.test(stdout)) {
    throw new Error('SMB 认证失败或无权访问共享，请检查用户名、密码与共享名')
  }
  return parseSmbLsDirs(stdout, { host, share, relPrefix: sub })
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

export async function listWebDavDirs(
  input: { endpointUrl: string; subPath?: string; user: string; password: string },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<DirEntry[]> {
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

  const out: DirEntry[] = []
  const seen = new Set<string>()
  const responseRe = /<(?:(?:[A-Za-z0-9_-]+):)?response\b[^>]*>([\s\S]*?)<\/(?:(?:[A-Za-z0-9_-]+):)?response>/gi
  let match: RegExpExecArray | null
  while ((match = responseRe.exec(xml)) !== null) {
    const block = match[1] ?? ''
    const hrefMatch = /<(?:(?:[A-Za-z0-9_-]+):)?href\b[^>]*>([\s\S]*?)<\/(?:(?:[A-Za-z0-9_-]+):)?href>/i.exec(block)
    if (!hrefMatch) continue
    const rawHref = hrefMatch[1].replace(/<[^>]+>/g, '').trim()
    if (!rawHref) continue
    const isCollection = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block)
    if (!isCollection) continue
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
    if (shouldSkipSystemDir(last)) continue
    const relPath = sub ? `${sub}/${last}` : last
    if (seen.has(relPath)) continue
    seen.add(relPath)
    out.push({
      name: last,
      relPath,
      fullPath: hrefUrl.href.replace(/\/+$/, ''),
      hasChildren: true,
    })
  }
  return sortEntries(out)
}

export async function browseNasDirs(
  input: BrowseNasDirsInput,
  opts: BrowseNasDirsOptions = {},
): Promise<DirEntry[]> {
  const anyInput = input as any
  const kind = String(anyInput?.type ?? anyInput?.sourceType ?? 'local').toLowerCase()
  if (kind === 'local') {
    const rootDirs = Array.isArray(anyInput?.rootDirs) ? anyInput.rootDirs : defaultRootDirs()
    return listLocalNasDirs(rootDirs, anyInput?.subPath ?? anyInput?.subpath)
  }
  if (kind === 'smb') {
    const resolved = await listSmbDirs(
      {
        host: String(anyInput?.host ?? anyInput?.remoteHost ?? ''),
        share: String(anyInput?.share ?? anyInput?.remoteShare ?? ''),
        subPath: anyInput?.subPath ?? anyInput?.remoteSubpath ?? anyInput?.remoteSubPath,
        user: String(anyInput?.user ?? anyInput?.remoteUser ?? ''),
        password: String(anyInput?.password ?? anyInput?.remotePass ?? ''),
      },
      { execFileImpl: opts.execFileImpl },
    )
    return resolved
  }
  if (kind === 'webdav') {
    const resolved = await listWebDavDirs(
      {
        endpointUrl: String(anyInput?.endpointUrl ?? anyInput?.endpoint ?? anyInput?.host ?? anyInput?.remoteHost ?? ''),
        subPath: anyInput?.subPath ?? anyInput?.remoteSubpath ?? anyInput?.remoteSubPath,
        user: String(anyInput?.user ?? anyInput?.remoteUser ?? ''),
        password: String(anyInput?.password ?? anyInput?.remotePass ?? ''),
      },
      { fetchImpl: opts.fetchImpl },
    )
    return resolved
  }
  throw new Error(`不支持的 NAS 浏览类型：${kind}`)
}
