import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import type { Db } from '../ledger/db.js'
import { runSqliteMaintenance } from '../perf/sqlite-pragmas.js'

// 兼容未压缩（.sqlite）与 gzip 压缩（.sqlite.gz）两种备份文件
const BACKUP_NAME_RE = /^teamvault-\d{8}\.sqlite(\.gz)?$/
const DEFAULT_KEEP = 14
const BACKUP_HOUR = 3
const DEFAULT_CHECK_INTERVAL_MS = 10 * 60 * 1000

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function compactDateFromDate(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
}

// 接受 YYYY-MM-DD 或 YYYYMMDD，统一成 YYYYMMDD
function normalizeDateKey(date: string): string {
  const digits = String(date ?? '').replace(/[^0-9]/g, '')
  if (digits.length !== 8) throw new Error(`日期格式非法：${date}`)
  const y = Number(digits.slice(0, 4))
  const m = Number(digits.slice(4, 6))
  const d = Number(digits.slice(6, 8))
  const check = new Date(Date.UTC(y, m - 1, d))
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw new Error(`日期格式非法：${date}`)
  }
  return digits
}

export function backupDirOf(dataDir: string): string {
  return join(dataDir, 'backups')
}

export function backupFileNameFor(date: string, compress: boolean = false): string {
  const suffix = compress ? '.sqlite.gz' : '.sqlite'
  return `teamvault-${normalizeDateKey(date)}${suffix}`
}

export interface BackupResult {
  path: string
  name: string
  size: number
}

export interface RunBackupOptions {
  nowMs?: number
  date?: string
  /** true => 输出 teamvault-YYYYMMDD.sqlite.gz（gzip 流式压缩） */
  compress?: boolean
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

// 流式 gzip 压缩到临时文件（不把整库读入内存，遵循 --max-old-space-size=192 红线）
async function gzipFileTo(sourcePath: string, targetPath: string): Promise<void> {
  await pipeline(
    createReadStream(sourcePath),
    createGzip({ level: 6 }),
    createWriteStream(targetPath),
  )
}

// 进程内按 dataDir 串行互斥：防止手动热备与定时热备并发覆盖同名 .tmp-YYYYMMDD.sqlite 或翻倍占内存
const activeBackupLocks = new Map<string, Promise<unknown>>()

async function withBackupLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(dataDir)
  const prev = activeBackupLocks.get(key) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  activeBackupLocks.set(key, next)
  try {
    return await next
  } finally {
    if (activeBackupLocks.get(key) === next) activeBackupLocks.delete(key)
  }
}

export async function runBackup(
  db: Db,
  dataDir: string,
  opts: RunBackupOptions = {},
): Promise<BackupResult> {
  return withBackupLock(dataDir, () => runBackupLocked(db, dataDir, opts))
}

async function runBackupLocked(
  db: Db,
  dataDir: string,
  opts: RunBackupOptions = {},
): Promise<BackupResult> {
  const compact =
    opts.date !== undefined
      ? normalizeDateKey(opts.date)
      : compactDateFromDate(new Date(opts.nowMs ?? Date.now()))
  const compress = opts.compress === true
  const dir = backupDirOf(dataDir)
  mkdirSync(dir, { recursive: true })

  const name = backupFileNameFor(compact, compress)
  const target = join(dir, name)
  const tmpDb = join(dir, `.tmp-${compact}.sqlite`)
  const tmpGz = join(dir, `.tmp-${compact}.sqlite.gz`)

  // 清理上次异常中断可能残留的同名临时文件（单文件）
  safeUnlink(tmpDb)
  safeUnlink(tmpGz)

  try {
    await (db as any).backup(tmpDb)
    if (compress) {
      await gzipFileTo(tmpDb, tmpGz)
      // gzip 成功后才删除未压缩临时库，再原子 rename 覆盖目标
      safeUnlink(tmpDb)
      try {
        renameSync(tmpGz, target)
      } catch (renameErr: any) {
        if (renameErr?.code === 'EPERM' || renameErr?.code === 'EEXIST') {
          if (existsSync(target)) unlinkSync(target)
          renameSync(tmpGz, target)
        } else {
          throw renameErr
        }
      }
    } else {
      try {
        renameSync(tmpDb, target)
      } catch (renameErr: any) {
        if (renameErr?.code === 'EPERM' || renameErr?.code === 'EEXIST') {
          if (existsSync(target)) unlinkSync(target)
          renameSync(tmpDb, target)
        } else {
          throw renameErr
        }
      }
    }
    const info = statSync(target)
    pruneBackups(dataDir, DEFAULT_KEEP)
    return { path: target, name, size: info.size }
  } catch (err) {
    safeUnlink(tmpDb)
    safeUnlink(tmpGz)
    throw err
  }
}

// 只按文件名日期滚动保留最新 keep 份，逐文件 unlink（绝不递归删目录）
export function pruneBackups(dataDir: string, keep: number = DEFAULT_KEEP): string[] {
  const dir = backupDirOf(dataDir)
  if (!existsSync(dir)) return []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const names = entries.filter((n) => BACKUP_NAME_RE.test(n)).sort((a, b) => b.localeCompare(a))
  const keepCount =
    typeof keep === 'number' && Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : DEFAULT_KEEP
  const keepSet = new Set(names.slice(0, keepCount))
  const deleted: string[] = []
  for (const name of names) {
    if (keepSet.has(name)) continue
    const full = join(dir, name)
    try {
      const info = statSync(full)
      if (!info.isFile()) continue
      unlinkSync(full)
      deleted.push(name)
    } catch {
      /* 文件可能已被移除，忽略 */
    }
  }
  return deleted.sort((a, b) => a.localeCompare(b))
}

export interface BackupFileInfo {
  name: string
  size: number
  mtimeMs: number
}

export function listBackups(dataDir: string): BackupFileInfo[] {
  const dir = backupDirOf(dataDir)
  if (!existsSync(dir)) return []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const out: BackupFileInfo[] = []
  for (const name of entries) {
    if (!BACKUP_NAME_RE.test(name)) continue
    try {
      const info = statSync(join(dir, name))
      if (!info.isFile()) continue
      out.push({ name, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      /* ignore */
    }
  }
  out.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
  return out
}

export interface RunBackupIfDueOptions {
  nowMs?: number
  hour?: number
  force?: boolean
  /** true => 当日备份输出 .sqlite.gz */
  compress?: boolean
}

export interface RunBackupIfDueResult {
  ran: boolean
  reason?: string
  file?: { name: string; size: number }
}

export async function runBackupIfDue(
  db: Db,
  dataDir: string,
  opts: RunBackupIfDueOptions = {},
): Promise<RunBackupIfDueResult> {
  const nowMs = opts.nowMs ?? Date.now()
  const nowDate = new Date(nowMs)
  const hour = typeof opts.hour === 'number' ? opts.hour : nowDate.getHours()
  if (!opts.force && hour !== BACKUP_HOUR) {
    return { ran: false, reason: 'outside_hour' }
  }

  const compact = compactDateFromDate(nowDate)
  const dir = backupDirOf(dataDir)
  const compress = opts.compress === true
  const target = join(dir, backupFileNameFor(compact, compress))
  const otherTarget = join(dir, backupFileNameFor(compact, !compress))
  if (existsSync(target) || existsSync(otherTarget)) {
    return { ran: false, reason: 'already_backed_up' }
  }

  const res = await runBackup(db, dataDir, { date: compact, compress })
  runSqliteMaintenance(db)
  return { ran: true, file: { name: res.name, size: res.size } }
}

export interface BackupLoopOptions {
  intervalMs?: number
  hour?: number
  compress?: boolean
}

export function startBackupLoop(
  db: Db,
  dataDir: string,
  opts: BackupLoopOptions = {},
): () => void {
  const intervalMs =
    typeof opts.intervalMs === 'number' && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
      ? opts.intervalMs
      : DEFAULT_CHECK_INTERVAL_MS
  let running = false
  const tick = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      await runBackupIfDue(db, dataDir, { hour: opts.hour, compress: opts.compress })
    } catch (err: any) {
      console.warn(`[TeamVault] 自动热备任务异常：${String(err?.message ?? err)}`)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  ;(timer as any).unref?.()
  return () => clearInterval(timer)
}
