import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../ledger/db.js'

const BACKUP_NAME_RE = /^teamvault-\d{8}\.sqlite$/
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

export function backupFileNameFor(date: string): string {
  return `teamvault-${normalizeDateKey(date)}.sqlite`
}

export interface BackupResult {
  path: string
  name: string
  size: number
}

export interface RunBackupOptions {
  nowMs?: number
  date?: string
}

export async function runBackup(
  db: Db,
  dataDir: string,
  opts: RunBackupOptions = {},
): Promise<BackupResult> {
  const compact =
    opts.date !== undefined
      ? normalizeDateKey(opts.date)
      : compactDateFromDate(new Date(opts.nowMs ?? Date.now()))
  const dir = backupDirOf(dataDir)
  mkdirSync(dir, { recursive: true })

  const name = backupFileNameFor(compact)
  const target = join(dir, name)
  const tmp = join(dir, `.tmp-${compact}.sqlite`)

  // 清理上次异常中断可能残留的同名临时文件（单文件）
  if (existsSync(tmp)) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }

  try {
    await (db as any).backup(tmp)
    // 覆盖旧同日备份时逐个 unlink 目标文件后再 rename
    if (existsSync(target)) unlinkSync(target)
    renameSync(tmp, target)
    const info = statSync(target)
    pruneBackups(dataDir, DEFAULT_KEEP)
    return { path: target, name, size: info.size }
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* ignore */
    }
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
  const target = join(backupDirOf(dataDir), backupFileNameFor(compact))
  if (existsSync(target)) return { ran: false, reason: 'already_backed_up' }

  const res = await runBackup(db, dataDir, { date: compact })
  return { ran: true, file: { name: res.name, size: res.size } }
}

export interface BackupLoopOptions {
  intervalMs?: number
  hour?: number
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
  const tick = async (): Promise<void> => {
    try {
      await runBackupIfDue(db, dataDir, { hour: opts.hour })
    } catch (err: any) {
      console.warn(`[TeamVault] 自动热备任务异常：${String(err?.message ?? err)}`)
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  ;(timer as any).unref?.()
  return () => clearInterval(timer)
}
