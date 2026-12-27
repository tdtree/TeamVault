import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'

// ==================== 常量与类型契约 ====================

export type WorkerPool = 'scan' | 'extract' | 'preview'

export type ExternalCliBin = 'pdfinfo' | 'pdftotext' | 'pdftoppm' | '7z'

export interface WorkerExecOptions {
  pool: WorkerPool
  timeoutMs: number
  signal?: AbortSignal
  maxStdoutBytes?: number // 仅 runWorkerJson 生效（默认 4MB）；runExternalCli 显式传入时亦生效
}

export interface WorkerResult<T> {
  data: T
  durationMs: number
}

export interface WorkerExecErrorOptions {
  stderr?: string
  signal?: NodeJS.Signals | null
  cause?: unknown
}

export class WorkerExecError extends Error {
  readonly code: string
  readonly exitCode: number | null
  readonly stderr: string
  readonly signal: NodeJS.Signals | null

  constructor(
    code: string,
    exitCode: number | null,
    message: string,
    options: WorkerExecErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'WorkerExecError'
    this.code = code
    this.exitCode = exitCode
    this.stderr = options.stderr ?? ''
    this.signal = options.signal ?? null
  }
}

const DEFAULT_WORKER_BIN = '/usr/local/bin/tv-worker'
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_EXTERNAL_STDOUT_BYTES = 32 * 1024 * 1024
const MAX_STDERR_BYTES = 16 * 1024
const DEFAULT_BATCH_SIZE = 500
const ALLOWED_EXTERNAL_BINS = new Set<string>(['pdfinfo', 'pdftotext', 'pdftoppm', '7z'])

type PipedChild = ChildProcessByStdio<null, Readable, Readable>

// ==================== 支持排队中止的分组信号量 ====================

interface PoolWaiter {
  resolve: () => void
  reject: (err: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

interface PoolSemaphore {
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>
  readonly active: number
  readonly pending: number
}

function createAbortError(signal: AbortSignal): WorkerExecError {
  const reason = signal.reason
  const detail =
    reason instanceof Error ? reason.message : typeof reason === 'string' && reason.trim() ? reason.trim() : ''
  return new WorkerExecError(
    'WORKER_ABORTED',
    null,
    detail ? `子进程调用已中止: ${detail}` : '子进程调用已中止',
    { cause: reason },
  )
}

function createPoolSemaphore(max: number): PoolSemaphore {
  if (!Number.isInteger(max) || max < 1) {
    throw new RangeError('并发上限必须为正整数')
  }
  let active = 0
  const waiters: PoolWaiter[] = []

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(createAbortError(signal))
    if (active < max) {
      active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: PoolWaiter = { resolve, reject, signal }
      if (signal) {
        const onAbort = (): void => {
          const idx = waiters.indexOf(waiter)
          if (idx !== -1) waiters.splice(idx, 1)
          reject(createAbortError(signal))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      waiters.push(waiter)
    })
  }

  const release = (): void => {
    const next = waiters.shift()
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort)
      }
      next.resolve()
    } else {
      active--
    }
  }

  return {
    get active(): number {
      return active
    },
    get pending(): number {
      return waiters.length
    },
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      await acquire(signal)
      try {
        return await fn()
      } finally {
        release()
      }
    },
  }
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback
}

// 并发池：scan=1（防多空间打爆机械盘 IOPS），extract=TV_WORKER_MAX_CONCURRENCY（默认 2），preview=3（防前端饿死）
const poolSemaphores: Record<WorkerPool, PoolSemaphore> = {
  scan: createPoolSemaphore(1),
  extract: createPoolSemaphore(parsePositiveIntEnv('TV_WORKER_MAX_CONCURRENCY', 2)),
  preview: createPoolSemaphore(3),
}

function getPoolSemaphore(pool: WorkerPool): PoolSemaphore {
  const sem = poolSemaphores[pool]
  if (!sem) throw new RangeError(`未知的 worker 并发池: ${String(pool)}`)
  return sem
}

function resolveWorkerBin(): string {
  const configured = process.env.TV_WORKER_BIN?.trim()
  return configured ? configured : DEFAULT_WORKER_BIN
}

export function hasWorkerBinary(): boolean {
  const bin = resolveWorkerBin()
  return Boolean(bin) && existsSync(bin)
}

export function isWorkerMissingError(err: unknown): boolean {
  if (!(err instanceof WorkerExecError)) return false
  if (err.code !== 'WORKER_SPAWN_ERROR') return false
  const causeCode = (err.cause as { code?: unknown } | undefined)?.code
  return causeCode === 'ENOENT' || /ENOENT/i.test(err.message)
}

// ==================== stderr 定长环形截断缓冲（≤ 16KB） ====================

interface StderrTailBuffer {
  push(chunk: Buffer): void
  toString(): string
}

function createStderrTailBuffer(maxBytes = MAX_STDERR_BYTES): StderrTailBuffer {
  const ring = Buffer.alloc(maxBytes)
  let writePos = 0
  let filled = 0
  let wrapped = false

  return {
    push(chunk: Buffer): void {
      if (chunk.length === 0) return
      if (chunk.length >= maxBytes) {
        chunk.copy(ring, 0, chunk.length - maxBytes)
        writePos = 0
        filled = maxBytes
        wrapped = true
        return
      }
      const tailSpace = maxBytes - writePos
      if (chunk.length <= tailSpace) {
        chunk.copy(ring, writePos, 0, chunk.length)
        writePos += chunk.length
        if (writePos === maxBytes) {
          writePos = 0
          wrapped = true
        }
      } else {
        chunk.copy(ring, writePos, 0, tailSpace)
        chunk.copy(ring, 0, tailSpace)
        writePos = chunk.length - tailSpace
        wrapped = true
      }
      if (!wrapped) filled = Math.max(filled, writePos)
      else filled = maxBytes
    },
    toString(): string {
      if (filled === 0) return ''
      const out = wrapped
        ? Buffer.concat([ring.subarray(writePos, maxBytes), ring.subarray(0, writePos)])
        : ring.subarray(0, filled)
      let start = 0
      // 环形覆盖后若从多字节 UTF-8 中间截断，跳过最多 3 个前导续字节避免首字符乱码
      if (wrapped) {
        while (start < out.length && start < 3 && (out[start] & 0xc0) === 0x80) start++
      }
      return out.subarray(start).toString('utf8')
    },
  }
}

// ==================== 退出码与 stderr JSON 错误解析 ====================

function defaultErrorMetaForExitCode(exitCode: number): { code: string; message: string } {
  switch (exitCode) {
    case 2:
      return { code: 'WORKER_INVALID_ARG', message: 'worker 参数错误或文件不存在' }
    case 3:
      return { code: 'WORKER_FILE_TOO_LARGE', message: '文件超出大小上限' }
    case 4:
      return { code: 'WORKER_SECURITY_BLOCKED', message: '安全策略拦截' }
    case 5:
      return { code: 'WORKER_PARSE_FAILED', message: '文件损坏或已加密，无法解析' }
    default:
      return { code: 'WORKER_INTERNAL_ERROR', message: `worker 执行失败 (exit=${exitCode})` }
  }
}

function parseStderrJsonError(stderr: string): { code?: string; message?: string } | null {
  const lines = stderr.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line || !line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const obj = parsed as { code?: unknown; message?: unknown }
      const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : undefined
      const message = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : undefined
      if (code || message) return { code, message }
    } catch {
      /* 继续向上查找合法 JSON 错误行 */
    }
  }
  return null
}

function buildExitError(
  binLabel: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): WorkerExecError {
  if (exitCode === null) {
    return new WorkerExecError(
      'WORKER_KILLED',
      null,
      `${binLabel} 被信号中止${signal ? ` (${signal})` : ''}`,
      { stderr, signal },
    )
  }
  const fallback = defaultErrorMetaForExitCode(exitCode)
  const parsed = parseStderrJsonError(stderr)
  const stderrSnippet = stderr.trim().slice(-500)
  const message = parsed?.message ?? (stderrSnippet ? `${fallback.message}: ${stderrSnippet}` : fallback.message)
  return new WorkerExecError(parsed?.code ?? fallback.code, exitCode, message, { stderr, signal })
}

// ==================== 公共进程生命周期封装 ====================

interface SpawnGuard {
  child: PipedChild
  stderrBuf: StderrTailBuffer
  closePromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null }>
  getAbortError: () => WorkerExecError | null
  abortWith: (err: WorkerExecError, destroyStdout?: boolean) => void
  cleanup: () => void
}

function validateExecOptions(opts: WorkerExecOptions): void {
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
    throw new RangeError('timeoutMs 必须为正有限数')
  }
  if (opts.maxStdoutBytes !== undefined && (!Number.isInteger(opts.maxStdoutBytes) || opts.maxStdoutBytes < 1)) {
    throw new RangeError('maxStdoutBytes 必须为正整数')
  }
}

function startGuardedProcess(bin: string, args: string[], opts: WorkerExecOptions): SpawnGuard {
  if (opts.signal?.aborted) throw createAbortError(opts.signal)

  const child = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  })
  const stderrBuf = createStderrTailBuffer(MAX_STDERR_BYTES)

  let abortErr: WorkerExecError | null = null
  let closed = false
  let spawnError: Error | null = null
  let resolveClose!: (res: { code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null }) => void

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null }>(
    (resolve) => {
      resolveClose = resolve
    },
  )

  const finishClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (closed) return
    closed = true
    resolveClose({ code, signal, spawnError })
  }

  const killChild = (): void => {
    try {
      if (!closed) child.kill('SIGKILL')
    } catch {
      /* 进程可能已退出 */
    }
  }

  const abortWith = (err: WorkerExecError, destroyStdout = true): void => {
    if (!abortErr) abortErr = err
    killChild()
    if (destroyStdout) {
      try {
        child.stdout.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuf.push(chunk)
  })

  child.on('error', (err: Error) => {
    spawnError = err
    if (child.pid === undefined) finishClose(null, null)
  })

  child.on('close', (code, signal) => {
    finishClose(code, signal)
  })

  const timer = setTimeout(() => {
    abortWith(
      new WorkerExecError('WORKER_TIMEOUT', null, `子进程执行超时（${opts.timeoutMs}ms）`, {
        stderr: stderrBuf.toString(),
      }),
    )
  }, opts.timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  const onAbort = (): void => {
    abortWith(createAbortError(opts.signal!))
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  const cleanup = (): void => {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }

  return {
    child,
    stderrBuf,
    closePromise,
    getAbortError: () => abortErr,
    abortWith,
    cleanup,
  }
}

async function runBuffered(
  bin: string,
  args: string[],
  opts: WorkerExecOptions,
  defaultMaxStdoutBytes: number,
): Promise<{ stdout: Buffer; stderr: string; durationMs: number }> {
  validateExecOptions(opts)
  const sem = getPoolSemaphore(opts.pool)
  const maxStdoutBytes = opts.maxStdoutBytes ?? defaultMaxStdoutBytes

  return sem.run(async () => {
    const startedAt = performance.now()
    const guard = startGuardedProcess(bin, args, opts)
    const chunks: Buffer[] = []
    let stdoutBytes = 0

    try {
      guard.child.stdout.on('data', (chunk: Buffer) => {
        if (guard.getAbortError()) return
        stdoutBytes += chunk.length
        if (stdoutBytes > maxStdoutBytes) {
          guard.abortWith(
            new WorkerExecError(
              'WORKER_OUTPUT_TOO_LARGE',
              null,
              `子进程 stdout 超过上限（${maxStdoutBytes} 字节）`,
              { stderr: guard.stderrBuf.toString() },
            ),
          )
          return
        }
        chunks.push(chunk)
      })

      const { code, signal, spawnError } = await guard.closePromise
      const stderr = guard.stderrBuf.toString()
      const aborted = guard.getAbortError()
      if (aborted) throw aborted
      if (spawnError) {
        throw new WorkerExecError('WORKER_SPAWN_ERROR', null, `启动子进程失败: ${spawnError.message}`, {
          stderr,
          cause: spawnError,
        })
      }
      if (code !== 0) throw buildExitError(bin, code, signal, stderr)

      return {
        stdout: Buffer.concat(chunks, stdoutBytes),
        stderr,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      }
    } finally {
      guard.cleanup()
    }
  }, opts.signal)
}

// ==================== 对外标准桥接接口 ====================

// 1) 单次 JSON 输出（excel-preview / archive-list / text-head / hash）
export async function runWorkerJson<T>(
  args: string[],
  opts: WorkerExecOptions,
): Promise<WorkerResult<T>> {
  const { stdout, stderr, durationMs } = await runBuffered(
    resolveWorkerBin(),
    args,
    opts,
    DEFAULT_MAX_STDOUT_BYTES,
  )
  try {
    const data = JSON.parse(stdout.toString('utf8')) as T
    return { data, durationMs }
  } catch (err) {
    throw new WorkerExecError(
      'WORKER_INVALID_JSON',
      0,
      `worker JSON 输出解析失败: ${(err as Error).message}`,
      { stderr, cause: err },
    )
  }
}

// 2) 流式 JSONL 消费（scan / excel-to-jsonl），基于 readline for await 提供 OS 管道背压
export async function runWorkerJsonl<T>(
  args: string[],
  opts: WorkerExecOptions,
  onBatch: (items: T[]) => Promise<void> | void,
  batchSize = DEFAULT_BATCH_SIZE,
): Promise<{ total: number; durationMs: number }> {
  validateExecOptions(opts)
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize 必须为正整数')
  }
  const sem = getPoolSemaphore(opts.pool)
  const bin = resolveWorkerBin()

  return sem.run(async () => {
    const startedAt = performance.now()
    const guard = startGuardedProcess(bin, args, opts)
    const rl = createInterface({ input: guard.child.stdout, crlfDelay: Infinity })
    let batch: T[] = []
    let total = 0
    let consumerErr: unknown = null

    try {
      try {
        for await (const line of rl) {
          const aborted = guard.getAbortError()
          if (aborted) throw aborted
          const trimmed = line.trim()
          if (!trimmed) continue
          let item: T
          try {
            item = JSON.parse(trimmed) as T
          } catch (err) {
            const parseErr = new WorkerExecError(
              'WORKER_INVALID_JSON',
              null,
              `worker JSONL 输出解析失败: ${(err as Error).message}`,
              { stderr: guard.stderrBuf.toString(), cause: err },
            )
            guard.abortWith(parseErr)
            throw parseErr
          }
          batch.push(item)
          total++
          if (batch.length >= batchSize) {
            const current = batch
            batch = []
            // 显式暂停 stdout 管道，避免慢消费期间 readline 在堆内无限缓冲后续行
            guard.child.stdout.pause()
            try {
              await onBatch(current)
            } finally {
              guard.child.stdout.resume()
            }
            const afterBatchAbort = guard.getAbortError()
            if (afterBatchAbort) throw afterBatchAbort
          }
        }
        const loopAbort = guard.getAbortError()
        if (loopAbort) throw loopAbort
        if (batch.length > 0) {
          const current = batch
          batch = []
          await onBatch(current)
        }
      } catch (err) {
        consumerErr = err
        if (!guard.getAbortError()) {
          guard.abortWith(
            err instanceof WorkerExecError
              ? err
              : new WorkerExecError('WORKER_INTERNAL_ERROR', null, (err as Error)?.message ?? String(err), {
                  stderr: guard.stderrBuf.toString(),
                  cause: err,
                }),
          )
        }
      } finally {
        rl.close()
      }

      const { code, signal, spawnError } = await guard.closePromise
      if (consumerErr !== null) throw consumerErr
      const stderr = guard.stderrBuf.toString()
      const aborted = guard.getAbortError()
      if (aborted) throw aborted
      if (spawnError) {
        throw new WorkerExecError('WORKER_SPAWN_ERROR', null, `启动子进程失败: ${spawnError.message}`, {
          stderr,
          cause: spawnError,
        })
      }
      if (code !== 0) throw buildExitError(bin, code, signal, stderr)

      return { total, durationMs: Math.max(0, Math.round(performance.now() - startedAt)) }
    } finally {
      guard.cleanup()
    }
  }, opts.signal)
}

// 3) 通用外部 CLI（poppler: pdfinfo / pdftotext / pdftoppm 与 7z）
export async function runExternalCli(
  bin: ExternalCliBin,
  args: string[],
  opts: WorkerExecOptions,
): Promise<{ stdout: Buffer; stderr: string; durationMs: number }> {
  if (!ALLOWED_EXTERNAL_BINS.has(bin)) {
    throw new WorkerExecError('WORKER_INVALID_ARG', null, `不允许的外部命令: ${String(bin)}`)
  }
  return runBuffered(bin, args, opts, DEFAULT_MAX_EXTERNAL_STDOUT_BYTES)
}

// ==================== B2-B 增量扫盘零内存 Diff 辅助（SQLite 临时表） ====================

export interface ScanSeenRow {
  rel_path: string
  file_size: number
  mtime_ms: number
  ext: string
  tier: string
}

export interface ScanDiffDb {
  exec(sql: string): unknown
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number }
    all(...params: unknown[]): unknown[]
  }
  transaction<TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult): (...args: TArgs) => TResult
}

/**
 * 供 B2-B 阶段 `scanner.ts` 直接复用的 SQLite 会话级临时表 Diff 辅助。
 * 用法示例：
 *   const diff = createScanSeenSession(db)
 *   diff.prepare()
 *   try {
 *     await runWorkerJsonl<WorkerScanEvent>(['scan', rootReal, '--min-age-ms', '3000'], { pool: 'scan', timeoutMs: 600_000 }, (batch) => {
 *       const rows = batch.filter((e) => e.t === 'file').map((e) => ({ rel_path: e.rel, file_size: e.size, mtime_ms: e.mtime_ms, ext: e.ext, tier: e.tier }))
 *       diff.insertBatch(rows)
 *     }, 500)
 *     // 游标分批读取新增/变更，再调用 diff.deleteRemoved(spaceId, { excludeDeferred: true })
 *   } finally {
 *     diff.dispose()
 *   }
 */
export function createScanSeenSession(db: ScanDiffDb) {
  let insertMany: ((rows: ScanSeenRow[]) => void) | null = null

  return {
    prepare(): void {
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _scan_seen (
          rel_path TEXT PRIMARY KEY,
          file_size INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          ext TEXT NOT NULL,
          tier TEXT NOT NULL
        );
        DELETE FROM _scan_seen;
      `)
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO _scan_seen (rel_path, file_size, mtime_ms, ext, tier) VALUES (?, ?, ?, ?, ?)`,
      )
      insertMany = db.transaction((rows: ScanSeenRow[]) => {
        for (const row of rows) {
          stmt.run(row.rel_path, row.file_size, row.mtime_ms, row.ext, row.tier)
        }
      })
    },

    insertBatch(rows: ScanSeenRow[]): void {
      if (rows.length === 0) return
      if (!insertMany) throw new Error('_scan_seen 尚未初始化，请先调用 prepare()')
      insertMany(rows)
    },

    listChangedBatch(
      spaceId: number,
      limit = DEFAULT_BATCH_SIZE,
      afterRelPath = '',
      opts?: { includePending?: boolean },
    ): ScanSeenRow[] {
      const safeLimit = Number.isInteger(limit) && limit >= 1 ? limit : DEFAULT_BATCH_SIZE
      const pendingClause = opts?.includePending ? ` OR f.parse_status = 'pending'` : ''
      return db
        .prepare(
          `SELECT s.rel_path, s.file_size, s.mtime_ms, s.ext, s.tier
           FROM _scan_seen s
           LEFT JOIN indexed_files f ON f.space_id = ? AND f.rel_path = s.rel_path
           WHERE s.rel_path > ?
             AND (f.id IS NULL OR f.file_size != s.file_size OR f.mtime_ms != s.mtime_ms${pendingClause})
           ORDER BY s.rel_path ASC
           LIMIT ?`,
        )
        .all(spaceId, afterRelPath, safeLimit) as ScanSeenRow[]
    },

    deleteRemoved(spaceId: number, opts: { excludeDeferred?: boolean } = {}): number {
      const deferredClause = opts.excludeDeferred ? ` AND status != 'deferred_writing'` : ''
      const res = db
        .prepare(
          `DELETE FROM indexed_files
           WHERE space_id = ?${deferredClause}
             AND NOT EXISTS (SELECT 1 FROM _scan_seen s WHERE s.rel_path = indexed_files.rel_path)`,
        )
        .run(spaceId)
      return Number(res.changes)
    },

    dispose(): void {
      insertMany = null
      db.exec(`DROP TABLE IF EXISTS _scan_seen;`)
    },
  }
}
