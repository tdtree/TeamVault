import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, extname, join } from 'node:path'
import { promisify, TextDecoder } from 'node:util'
import { open as yauzlOpen, type Entry, type ZipFile } from 'yauzl'
import { assertSafeArchiveEntryPath } from '../auth/permissions.js'
import { hasWorkerBinary, runWorkerJson } from '../perf/worker-bridge.js'

const execFileAsync = promisify(execFile)

const MAX_ENTRY_BYTES_DEFAULT = 20 * 1024 * 1024
const MAX_TOTAL_BYTES_DEFAULT = 200 * 1024 * 1024
const MAX_OUTER_ARCHIVE_BYTES_DEFAULT = 100 * 1024 * 1024
const MAX_ENTRIES_DEFAULT = 100000
const MAX_DEPTH_DEFAULT = 2
const SEVEN_ZIP_TIMEOUT_MS = 25_000

export const ARCHIVE_EXTS = ['.zip', '.rar', '.7z', '.tar.gz', '.tgz']

export function isArchiveExt(ext: string): boolean {
  const normalized = String(ext ?? '').toLowerCase().trim()
  if (!normalized) return false
  const withDot = normalized.startsWith('.') ? normalized : `.${normalized}`
  return ARCHIVE_EXTS.includes(withDot)
}

export function isArchivePath(p: string): boolean {
  const lower = String(p ?? '').toLowerCase()
  return ARCHIVE_EXTS.some((ext) => lower.endsWith(ext))
}

export interface ArchiveEntry {
  innerPath: string
  size: number
  encrypted: boolean
  isDirectory: boolean
}

export interface ArchiveListResult {
  entries: ArchiveEntry[]
  encrypted: boolean
  format: string
  error?: string
}

export interface ArchiveListOptions {
  maxEntries?: number
}

export interface ExtractEntryOptions {
  maxEntryBytes?: number
}

export interface ExtractToTempOptions extends ExtractEntryOptions {
  tmpRoot?: string
}

export interface CollectArchiveOptions extends ExtractEntryOptions {
  maxDepth?: number
  maxTotalBytes?: number
  maxOuterBytes?: number
  maxEntries?: number
  currentDepth?: number
}

export interface CollectedArchiveFile {
  virtualPath: string
  innerPath: string
  archivePath: string
  size: number
  depth: number
  encrypted: boolean
  extract: () => Promise<Buffer>
}

export interface CollectArchiveResult {
  files: CollectedArchiveFile[]
  encrypted: boolean
  skippedReasons: string[]
}

function archiveFormat(p: string): string {
  const lower = String(p ?? '').toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.rar')) return 'rar'
  if (lower.endsWith('.7z')) return '7z'
  if (lower.endsWith('.tar.gz')) return 'tar.gz'
  if (lower.endsWith('.tgz')) return 'tgz'
  return extname(lower).replace(/^\./, '') || 'unknown'
}

export function find7zBinary(): string | null {
  const envBin = process.env.SEVEN_ZIP_BIN
  if (envBin && existsSync(envBin)) return envBin
  const names = process.platform === 'win32' ? ['7z.exe', '7za.exe', '7zz.exe'] : ['7z', '7za', '7zz']
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

// ---------- zip（yauzl） ----------

// decodeStrings=false + validateEntrySizes=false：避免 yauzl 因危险条目名（../ 或绝对路径）或加密条目直接中止整个压缩包列举，
// 由上层逐条 assertSafeArchiveEntryPath 过滤并记录 skippedReasons，其余正常条目仍可索引。
const ZIP_OPEN_OPTIONS = {
  lazyEntries: true,
  autoClose: true,
  decodeStrings: false,
  validateEntrySizes: false,
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
let gbkDecoder: TextDecoder | null = null

function decodeZipEntryName(entry: Entry): string {
  const raw = entry.fileName as unknown
  if (typeof raw === 'string') return raw
  const buf = raw as Buffer
  if ((entry.generalPurposeBitFlag & 0x800) !== 0) return buf.toString('utf8')
  try {
    return utf8Decoder.decode(buf)
  } catch {
    try {
      if (!gbkDecoder) gbkDecoder = new TextDecoder('gbk')
      return gbkDecoder.decode(buf)
    } catch {
      return buf.toString('latin1')
    }
  }
}

function listZipEntries(archivePath: string, maxEntries: number): Promise<{ entries: ArchiveEntry[]; encrypted: boolean }> {
  return new Promise((resolve, reject) => {
    yauzlOpen(archivePath, ZIP_OPEN_OPTIONS, (err, zipfile: ZipFile | undefined) => {
      if (err || !zipfile) {
        reject(err ?? new Error('无法打开 zip 压缩包'))
        return
      }
      const entries: ArchiveEntry[] = []
      let encrypted = false
      let settled = false
      const finish = (failure?: Error): void => {
        if (settled) return
        settled = true
        try {
          zipfile.close()
        } catch {
          /* ignore */
        }
        if (failure) reject(failure)
        else resolve({ entries, encrypted })
      }
      zipfile.on('error', (e: Error) => finish(e))
      zipfile.on('entry', (entry: Entry) => {
        if (settled) return
        const enc = (entry.generalPurposeBitFlag & 1) !== 0 || entry.isEncrypted()
        if (enc) encrypted = true
        const name = decodeZipEntryName(entry).replace(/\\/g, '/')
        const isDirectory = name.endsWith('/') || (entry.externalFileAttributes & 0x10) !== 0
        entries.push({ innerPath: name, size: entry.uncompressedSize, encrypted: enc, isDirectory })
        if (entries.length >= maxEntries) {
          finish()
          return
        }
        zipfile.readEntry()
      })
      zipfile.on('end', () => finish())
      zipfile.readEntry()
    })
  })
}

function extractZipEntry(archivePath: string, requestedInner: string, maxEntryBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    yauzlOpen(archivePath, ZIP_OPEN_OPTIONS, (err, zipfile: ZipFile | undefined) => {
      if (err || !zipfile) {
        reject(err ?? new Error('无法打开 zip 压缩包'))
        return
      }
      let settled = false
      const fail = (failure: Error): void => {
        if (settled) return
        settled = true
        try {
          zipfile.close()
        } catch {
          /* ignore */
        }
        reject(failure)
      }
      const done = (value: Buffer): void => {
        if (settled) return
        settled = true
        try {
          zipfile.close()
        } catch {
          /* ignore */
        }
        resolve(value)
      }
      zipfile.on('error', fail)
      zipfile.on('end', () => {
        if (settled) return
        settled = true
        reject(new Error(`压缩包中未找到条目：${requestedInner}`))
      })
      zipfile.on('entry', (entry: Entry) => {
        if (settled) return
        const name = decodeZipEntryName(entry).replace(/\\/g, '/')
        if (name.endsWith('/')) {
          zipfile.readEntry()
          return
        }
        let safeName: string
        try {
          safeName = assertSafeArchiveEntryPath(name)
        } catch (unsafeErr) {
          // 仅当正是请求的条目时抛出（阻止 Zip Slip 读取）；其余危险条目跳过
          if (name === requestedInner) {
            fail(unsafeErr as Error)
            return
          }
          zipfile.readEntry()
          return
        }
        if (safeName !== requestedInner) {
          zipfile.readEntry()
          return
        }
        if ((entry.generalPurposeBitFlag & 1) !== 0 || entry.isEncrypted()) {
          fail(new Error(`压缩包条目已加密，无法解压：${requestedInner}`))
          return
        }
        zipfile.openReadStream(entry, (streamErr: Error | null, stream) => {
          if (streamErr || !stream) {
            fail(streamErr ?? new Error('无法读取压缩包条目流'))
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          stream.on('data', (chunk: Buffer) => {
            if (settled) return
            total += chunk.length
            if (total > maxEntryBytes) {
              stream.destroy()
              fail(new Error(`压缩包条目超过大小上限（${maxEntryBytes} 字节）：${requestedInner}`))
              return
            }
            chunks.push(chunk)
          })
          stream.on('error', (streamError: Error) => fail(streamError))
          stream.on('end', () => done(Buffer.concat(chunks)))
        })
      })
      zipfile.readEntry()
    })
  })
}

// ---------- rar / 7z / tar.gz（外部 7z 命令，缺失时优雅降级） ----------

function parse7zListOutput(stdout: string): { entries: ArchiveEntry[]; encrypted: boolean } {
  const entries: ArchiveEntry[] = []
  let encrypted = false
  const blocks = stdout.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const fields = new Map<string, string>()
    for (const line of block.split(/\r?\n/)) {
      const idx = line.indexOf(' = ')
      if (idx <= 0) continue
      fields.set(line.slice(0, idx).trim(), line.slice(idx + 3).trim())
    }
    const path = fields.get('Path')
    if (!path) continue
    // 归档自身的信息块带有 Type 字段，非条目
    if (fields.has('Type')) continue
    const folder = fields.get('Folder') === '+'
    const attrs = fields.get('Attributes') ?? ''
    const isDirectory = folder || attrs.startsWith('D') || path.endsWith('/')
    const enc = fields.get('Encrypted') === '+'
    if (enc) encrypted = true
    const size = Number(fields.get('Size') ?? '0')
    entries.push({
      innerPath: path.replace(/\\/g, '/'),
      size: Number.isFinite(size) ? size : 0,
      encrypted: enc,
      isDirectory,
    })
  }
  return { entries, encrypted }
}

async function listSevenZipEntries(archivePath: string, format: string): Promise<ArchiveListResult> {
  const bin = find7zBinary()
  if (!bin) return { entries: [], encrypted: false, format, error: '7Z_UNAVAILABLE' }
  if (archivePath.startsWith('-') || archivePath.startsWith('@')) {
    return { entries: [], encrypted: false, format, error: 'INVALID_ARCHIVE_PATH' }
  }
  try {
    const { stdout } = await execFileAsync(bin, ['l', '-slt', '--', archivePath], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: SEVEN_ZIP_TIMEOUT_MS,
      windowsHide: true,
    })
    return { ...parse7zListOutput(String(stdout)), format }
  } catch (err: any) {
    const message = `${err?.stderr ?? ''} ${err?.message ?? ''}`
    if (/password|encrypt/i.test(message)) {
      return { entries: [], encrypted: true, format, error: 'ENCRYPTED' }
    }
    return { entries: [], encrypted: false, format, error: `7Z_LIST_FAILED：${String(err?.message ?? err)}` }
  }
}

function extractSevenZipEntry(archivePath: string, innerPath: string, maxEntryBytes: number): Promise<Buffer> {
  const bin = find7zBinary()
  if (!bin) return Promise.reject(new Error('7Z_UNAVAILABLE'))
  // 防止 7z 将以 '-' 或 '@' 开头的条目名/压缩包路径误解析为命令行开关或 listfile
  if (
    archivePath.startsWith('-') ||
    archivePath.startsWith('@') ||
    innerPath.startsWith('-') ||
    innerPath.startsWith('@')
  ) {
    return Promise.reject(new Error('非法的压缩包路径或条目名'))
  }
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['e', '-so', '--', archivePath, innerPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const chunks: Buffer[] = []
    let total = 0
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      fail(new Error(`7z 提取超时：${innerPath}`))
    }, SEVEN_ZIP_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.length
      if (total > maxEntryBytes) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        fail(new Error(`压缩包条目超过大小上限（${maxEntryBytes} 字节）：${innerPath}`))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => fail(error))
    child.on('close', (code) => {
      clearTimeout(timer)
      if (settled) return
      if (code === 0) {
        settled = true
        resolve(Buffer.concat(chunks))
      } else {
        fail(new Error(`7z 提取失败（退出码 ${code}）：${stderr.trim()}`))
      }
    })
  })
}

// ---------- 对外 API ----------

export async function listArchiveEntries(
  archivePath: string,
  opts: ArchiveListOptions = {},
): Promise<ArchiveListResult> {
  const format = archiveFormat(archivePath)
  const maxEntries = opts.maxEntries && opts.maxEntries > 0 ? opts.maxEntries : 100000
  if (format === 'zip') {
    if (hasWorkerBinary()) {
      try {
        const { data } = await runWorkerJson<{
          entries: Array<{ path: string; size: number; compressed: number; is_dir: boolean; encrypted?: boolean }>
          encrypted?: boolean
          truncated: boolean
        }>(
          ['archive-list', archivePath, '--max-entries', String(maxEntries)],
          { pool: 'preview', timeoutMs: 20_000, maxStdoutBytes: 4 * 1024 * 1024 },
        )
        const entries = (data?.entries ?? []).map((e) => ({
          innerPath: String(e.path ?? '').replace(/\\/g, '/'),
          size: Number(e.size) || 0,
          encrypted: Boolean(e.encrypted),
          isDirectory: Boolean(e.is_dir),
        }))
        return {
          entries,
          encrypted: Boolean(data?.encrypted) || entries.some((e) => e.encrypted),
          format,
        }
      } catch (err: any) {
        const message = String(err?.message ?? err)
        if (err?.code === 'ENCRYPTED' || /encrypt|password/i.test(message)) {
          return { entries: [], encrypted: true, format, error: 'ENCRYPTED' }
        }
        return { entries: [], encrypted: false, format, error: `ZIP_LIST_FAILED：${message}` }
      }
    }
    try {
      const listed = await listZipEntries(archivePath, maxEntries)
      return { ...listed, format }
    } catch (err: any) {
      const message = String(err?.message ?? err)
      if (/encrypt|password/i.test(message)) {
        return { entries: [], encrypted: true, format, error: 'ENCRYPTED' }
      }
      return { entries: [], encrypted: false, format, error: `ZIP_LIST_FAILED：${message}` }
    }
  }
  return listSevenZipEntries(archivePath, format)
}

export async function extractZipEntryToTemp(
  archivePath: string,
  innerPath: string,
  opts: ExtractToTempOptions = {},
): Promise<{ tmpPath: string; size: number; cleanup: () => void }> {
  const safeInner = assertSafeArchiveEntryPath(innerPath)
  const maxEntryBytes = opts.maxEntryBytes ?? MAX_ENTRY_BYTES_DEFAULT
  const format = archiveFormat(archivePath)
  if (format === 'zip' && hasWorkerBinary()) {
    const tmpRoot = opts.tmpRoot ?? join(tmpdir(), 'teamvault')
    mkdirSync(tmpRoot, { recursive: true })
    const rawExt = extname(String(safeInner).replace(/\\/g, '/')).toLowerCase()
    const safeExt = /^\.[A-Za-z0-9]{1,8}$/.test(rawExt) ? rawExt : '.bin'
    const tmpPath = join(tmpRoot, `tv-ex-${randomUUID()}${safeExt}`)
    try {
      const { data } = await runWorkerJson<{ bytes: number }>(
        [
          'archive-extract',
          archivePath,
          '--entry',
          safeInner,
          '--out',
          tmpPath,
          '--max-bytes',
          String(maxEntryBytes),
        ],
        { pool: 'extract', timeoutMs: 30_000, maxStdoutBytes: 256 * 1024 },
      )
      const size = Number(data?.bytes) || statSync(tmpPath).size
      let cleaned = false
      return {
        tmpPath,
        size,
        cleanup: (): void => {
          if (cleaned) return
          cleaned = true
          try {
            unlinkSync(tmpPath)
          } catch {
            /* ignore */
          }
        },
      }
    } catch (err) {
      try {
        unlinkSync(tmpPath)
      } catch {
        /* ignore */
      }
      throw err
    }
  }
  const res = await extractEntryToTemp(archivePath, safeInner, opts)
  const size = statSync(res.tmpPath).size
  return { ...res, size }
}

export async function extractEntryToBuffer(
  archivePath: string,
  innerPath: string,
  opts: ExtractEntryOptions = {},
): Promise<Buffer> {
  const safeInner = assertSafeArchiveEntryPath(innerPath)
  const maxEntryBytes = opts.maxEntryBytes ?? MAX_ENTRY_BYTES_DEFAULT
  const format = archiveFormat(archivePath)
  if (format === 'zip') return extractZipEntry(archivePath, safeInner, maxEntryBytes)
  if (!find7zBinary()) throw new Error('7Z_UNAVAILABLE')
  return extractSevenZipEntry(archivePath, safeInner, maxEntryBytes)
}

export async function extractEntryToTemp(
  archivePath: string,
  innerPath: string,
  opts: ExtractToTempOptions = {},
): Promise<{ tmpPath: string; cleanup: () => void }> {
  const buffer = await extractEntryToBuffer(archivePath, innerPath, { maxEntryBytes: opts.maxEntryBytes })
  const tmpRoot = opts.tmpRoot ?? join(tmpdir(), 'teamvault')
  mkdirSync(tmpRoot, { recursive: true })
  const rawExt = extname(String(innerPath).replace(/\\/g, '/')).toLowerCase()
  const safeExt = /^\.[A-Za-z0-9]{1,8}$/.test(rawExt) ? rawExt : '.bin'
  const tmpPath = join(tmpRoot, `tv-ex-${randomUUID()}${safeExt}`)
  writeFileSync(tmpPath, buffer)
  let cleaned = false
  return {
    tmpPath,
    cleanup: (): void => {
      if (cleaned) return
      cleaned = true
      try {
        unlinkSync(tmpPath)
      } catch {
        /* ignore */
      }
    },
  }
}

// 依据嵌套链路（根压缩包 + 各层内部路径）提取最终条目；嵌套包按需临时落地并立即清理
async function extractByChain(rootArchivePath: string, segments: string[], maxEntryBytes: number): Promise<Buffer> {
  if (segments.length === 1) {
    return extractEntryToBuffer(rootArchivePath, segments[0], { maxEntryBytes })
  }
  const parent = await extractEntryToTemp(rootArchivePath, segments[0], { maxEntryBytes })
  try {
    return await extractByChain(parent.tmpPath, segments.slice(1), maxEntryBytes)
  } finally {
    parent.cleanup()
  }
}

interface CollectState {
  totalBytes: number
  maxTotalBytes: number
  maxEntryBytes: number
  maxEntries: number
  maxDepth: number
  skippedReasons: string[]
  encrypted: boolean
  files: CollectedArchiveFile[]
}

async function collectFromArchive(
  currentArchivePath: string,
  rootArchivePath: string,
  relPathForVirtual: string,
  chainToCurrent: string[],
  depth: number,
  state: CollectState,
): Promise<void> {
  const listing = await listArchiveEntries(currentArchivePath, { maxEntries: state.maxEntries })
  if (listing.error) {
    state.skippedReasons.push(`${listing.error}:${relPathForVirtual}`)
    if (listing.encrypted) state.encrypted = true
    return
  }
  if (listing.encrypted) state.encrypted = true

  for (const entry of listing.entries) {
    if (entry.isDirectory) continue
    if (entry.encrypted) {
      state.encrypted = true
      state.skippedReasons.push(`ENCRYPTED_ENTRY:${relPathForVirtual}::${entry.innerPath}`)
      continue
    }
    let safeInner: string
    try {
      safeInner = assertSafeArchiveEntryPath(entry.innerPath)
    } catch (err: any) {
      state.skippedReasons.push(`UNSAFE_PATH:${relPathForVirtual}::${entry.innerPath}`)
      continue
    }
    if (entry.size > state.maxEntryBytes) {
      state.skippedReasons.push(`ENTRY_TOO_LARGE:${relPathForVirtual}::${safeInner}`)
      continue
    }
    if (state.totalBytes + entry.size > state.maxTotalBytes) {
      state.skippedReasons.push(`TOTAL_LIMIT_EXCEEDED:${relPathForVirtual}::${safeInner}`)
      continue
    }
    state.totalBytes += entry.size

    if (state.files.length >= state.maxEntries) {
      state.skippedReasons.push(`ENTRY_COUNT_LIMIT:${relPathForVirtual}`)
      break
    }
    const fileChain = [...chainToCurrent, safeInner]
    const virtualPath = `${relPathForVirtual}::${safeInner}`
    const entryDepth = depth + 1

    if (isArchivePath(safeInner)) {
      if (entryDepth >= state.maxDepth) {
        // 嵌套层数超过上限：熔断跳过并记录原因，避免 zip 炸弹式递归
        state.skippedReasons.push(`NESTED_TOO_DEEP:${virtualPath}`)
        continue
      }
      let nestedTemp: { tmpPath: string; cleanup: () => void } | null = null
      try {
        nestedTemp = await extractEntryToTemp(currentArchivePath, safeInner, {
          maxEntryBytes: state.maxEntryBytes,
        })
        await collectFromArchive(
          nestedTemp.tmpPath,
          rootArchivePath,
          virtualPath,
          fileChain,
          entryDepth,
          state,
        )
      } catch (err: any) {
        state.skippedReasons.push(`NESTED_ARCHIVE_FAILED:${virtualPath}:${String(err?.message ?? err)}`)
      } finally {
        nestedTemp?.cleanup()
      }
      continue
    }

    // 内层条目 extract 闭包：按 chain 从根归档逐层提取，期间临时文件用完即删
    const rootPath = rootArchivePath
    const rootChain = fileChain
    const maxBytes = state.maxEntryBytes
    state.files.push({
      virtualPath,
      innerPath: safeInner,
      archivePath: rootArchivePath,
      size: entry.size,
      depth: entryDepth,
      encrypted: false,
      extract: () => extractByChain(rootPath, rootChain, maxBytes),
    })
  }
}

export async function collectArchiveEntries(
  archivePath: string,
  relPath: string,
  opts: CollectArchiveOptions = {},
): Promise<CollectArchiveResult> {
  const maxOuterBytes = opts.maxOuterBytes ?? MAX_OUTER_ARCHIVE_BYTES_DEFAULT
  try {
    const outerSize = statSync(archivePath).size
    if (maxOuterBytes > 0 && outerSize > maxOuterBytes) {
      return {
        files: [],
        encrypted: false,
        skippedReasons: [`ARCHIVE_TOO_LARGE:${relPath}:${outerSize}`],
      }
    }
  } catch (err: any) {
    return {
      files: [],
      encrypted: false,
      skippedReasons: [`ARCHIVE_STAT_FAILED:${relPath}:${String(err?.message ?? err)}`],
    }
  }
  const state: CollectState = {
    totalBytes: 0,
    maxTotalBytes: opts.maxTotalBytes ?? MAX_TOTAL_BYTES_DEFAULT,
    maxEntryBytes: opts.maxEntryBytes ?? MAX_ENTRY_BYTES_DEFAULT,
    maxEntries: opts.maxEntries && opts.maxEntries > 0 ? opts.maxEntries : MAX_ENTRIES_DEFAULT,
    maxDepth: opts.maxDepth ?? MAX_DEPTH_DEFAULT,
    skippedReasons: [],
    encrypted: false,
    files: [],
  }
  await collectFromArchive(archivePath, archivePath, relPath, [], opts.currentDepth ?? 0, state)
  return { files: state.files, encrypted: state.encrypted, skippedReasons: state.skippedReasons }
}
