import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ==================== 轻量 mock worker 脚本（无外部依赖，跨平台走 process.execPath） ====================

const tempDirs: string[] = []
const savedWorkerBin = process.env.TV_WORKER_BIN
const savedMaxConcurrency = process.env.TV_WORKER_MAX_CONCURRENCY

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
      else {
        try {
          unlinkSync(full)
        } catch {
          /* ignore */
        }
      }
    }
    rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

const scriptDir = makeTempDir('tv-wb-test')
const mockWorkerScript = join(scriptDir, 'mock-worker.mjs')

writeFileSync(
  mockWorkerScript,
  `
import { appendFileSync } from 'node:fs'

const mode = process.argv[2]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  if (mode === 'echo-json') {
    const payload = JSON.parse(process.argv[3] || '{}')
    const delayMs = Number(process.argv[4] || 0)
    if (delayMs > 0) await sleep(delayMs)
    process.stdout.write(JSON.stringify({ ok: true, payload, argv: process.argv.slice(2) }))
    return
  }

  if (mode === 'track-concurrency') {
    const logFile = process.argv[3]
    const id = process.argv[4]
    const delayMs = Number(process.argv[5] || 120)
    appendFileSync(logFile, JSON.stringify({ ev: 'start', id, ts: Date.now() }) + '\\n')
    await sleep(delayMs)
    appendFileSync(logFile, JSON.stringify({ ev: 'end', id, ts: Date.now() }) + '\\n')
    process.stdout.write(JSON.stringify({ id }))
    return
  }

  if (mode === 'hold-after-mark') {
    const logFile = process.argv[3]
    const delayMs = Number(process.argv[4] || 10000)
    appendFileSync(logFile, JSON.stringify({ ev: 'start', id: 's0', ts: Date.now() }) + '\\n')
    await sleep(delayMs)
    process.stdout.write(JSON.stringify({ ok: true }))
    return
  }

  if (mode === 'hang') {
    const delayMs = Number(process.argv[3] || 10000)
    await sleep(delayMs)
    process.stdout.write(JSON.stringify({ finished: true }))
    return
  }

  if (mode === 'stderr-spam-exit') {
    const exitCode = Number(process.argv[3] || 1)
    const repeatBytes = Number(process.argv[4] || 200000)
    const jsonLine = process.argv[5] || ''
    const chunk = '警告'.repeat(500) + '\\n' // 多字节 UTF-8 分块写入，覆盖环回截断
    let written = 0
    while (written < repeatBytes) {
      const slice = chunk
      process.stderr.write(slice)
      written += Buffer.byteLength(slice, 'utf8')
    }
    if (jsonLine) process.stderr.write('\\n' + jsonLine + '\\n')
    process.exitCode = exitCode
    return
  }

  if (mode === 'exit-with-stderr') {
    const exitCode = Number(process.argv[3] || 1)
    const stderrText = process.argv[4] || ''
    if (stderrText) process.stderr.write(stderrText + '\\n')
    process.exitCode = exitCode
    return
  }

  if (mode === 'stdout-flood') {
    const totalBytes = Number(process.argv[3] || 1024 * 1024)
    const block = 'A'.repeat(64 * 1024)
    let written = 0
    while (written < totalBytes) {
      const take = Math.min(block.length, totalBytes - written)
      process.stdout.write(take === block.length ? block : block.slice(0, take))
      written += take
    }
    return
  }

  if (mode === 'invalid-json') {
    process.stdout.write('{not valid json')
    return
  }

  if (mode === 'jsonl') {
    const count = Number(process.argv[3] || 10)
    const padSize = Number(process.argv[4] || 0)
    const pad = padSize > 0 ? 'x'.repeat(padSize) : ''
    for (let i = 0; i < count; i++) {
      const line = JSON.stringify({ t: 'file', i, pad }) + '\\n'
      const ok = process.stdout.write(line)
      if (!ok) {
        await new Promise((resolve) => process.stdout.once('drain', resolve))
      }
    }
    return
  }

  if (mode === 'jsonl-then-fail') {
    process.stdout.write(JSON.stringify({ t: 'file', i: 0 }) + '\\n')
    process.stderr.write(JSON.stringify({ code: 'CORRUPT_ARCHIVE', message: '归档文件头损坏' }) + '\\n')
    process.exitCode = 5
    return
  }

  if (mode === 'jsonl-bad-line') {
    process.stdout.write(JSON.stringify({ i: 0 }) + '\\n')
    process.stdout.write('not-json\\n')
    await sleep(5000)
    return
  }

  process.stderr.write(JSON.stringify({ code: 'UNKNOWN_MODE', message: '未知模式: ' + mode }) + '\\n')
  process.exitCode = 2
}

main().catch((err) => {
  process.stderr.write(String(err))
  process.exit(1)
})
`,
  'utf8',
)

async function loadBridge(maxConcurrency?: number) {
  process.env.TV_WORKER_BIN = process.execPath
  if (maxConcurrency !== undefined) {
    process.env.TV_WORKER_MAX_CONCURRENCY = String(maxConcurrency)
  } else {
    delete process.env.TV_WORKER_MAX_CONCURRENCY
  }
  vi.resetModules()
  return import('../src/perf/worker-bridge.js')
}

async function computePeakConcurrency(logFile: string): Promise<number> {
  const { readFileSync } = await import('node:fs')
  const events = readFileSync(logFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { ev: 'start' | 'end'; id: string; ts: number })
  let active = 0
  let peak = 0
  for (const e of events) {
    if (e.ev === 'start') {
      active++
      if (active > peak) peak = active
    } else {
      active--
    }
  }
  return peak
}

afterEach(() => {
  if (savedWorkerBin === undefined) delete process.env.TV_WORKER_BIN
  else process.env.TV_WORKER_BIN = savedWorkerBin
  if (savedMaxConcurrency === undefined) delete process.env.TV_WORKER_MAX_CONCURRENCY
  else process.env.TV_WORKER_MAX_CONCURRENCY = savedMaxConcurrency
})

afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

// ==================== 1. 分组并发信号量 ====================

describe('worker-bridge：分组并发信号量排队', () => {
  it('scan 通道严格串行（并发=1）', async () => {
    const { runWorkerJson } = await loadBridge(2)
    const logFile = join(makeTempDir('tv-wb-scan'), 'events.jsonl')
    const tasks = [0, 1, 2].map((id) =>
      runWorkerJson<{ id: string }>([mockWorkerScript, 'track-concurrency', logFile, String(id), '80'], {
        pool: 'scan',
        timeoutMs: 5000,
      }),
    )
    const results = await Promise.all(tasks)
    expect(results.map((r) => r.data.id).sort()).toEqual(['0', '1', '2'])
    expect(await computePeakConcurrency(logFile)).toBe(1)
  })

  it('extract 通道按 TV_WORKER_MAX_CONCURRENCY（默认 2）排队', async () => {
    const { runWorkerJson } = await loadBridge()
    const logFile = join(makeTempDir('tv-wb-extract'), 'events.jsonl')
    const tasks = [0, 1, 2, 3, 4].map((id) =>
      runWorkerJson<{ id: string }>([mockWorkerScript, 'track-concurrency', logFile, String(id), '160'], {
        pool: 'extract',
        timeoutMs: 5000,
      }),
    )
    await Promise.all(tasks)
    const peak = await computePeakConcurrency(logFile)
    expect(peak).toBeLessThanOrEqual(2)
    expect(peak).toBe(2)
  })

  it('preview 通道并发=3 且不被 scan 通道阻塞', async () => {
    const { existsSync, readFileSync } = await import('node:fs')
    const { runWorkerJson, WorkerExecError } = await loadBridge(1)
    const scanLog = join(makeTempDir('tv-wb-preview-scan'), 'scan.jsonl')
    const previewLog = join(makeTempDir('tv-wb-preview'), 'preview.jsonl')

    // scan 持槽挂起直到所有 preview 完成，确定性验证两个池相互隔离（无耗时抖动）
    const scanAbort = new AbortController()
    const slowScan = runWorkerJson([mockWorkerScript, 'hold-after-mark', scanLog, '10000'], {
      pool: 'scan',
      timeoutMs: 10000,
      signal: scanAbort.signal,
    })

    const waitStart = Date.now()
    while (!existsSync(scanLog) || !readFileSync(scanLog, 'utf8').includes('"start"')) {
      if (Date.now() - waitStart > 3000) throw new Error('scan mock worker 未按期启动')
      await new Promise<void>((r) => setTimeout(r, 15))
    }

    const previewTasks = [0, 1, 2, 3].map((id) =>
      runWorkerJson([mockWorkerScript, 'track-concurrency', previewLog, String(id), '140'], {
        pool: 'preview',
        timeoutMs: 5000,
      }),
    )
    await Promise.all(previewTasks)
    const previewPeak = await computePeakConcurrency(previewLog)
    expect(previewPeak).toBe(3)

    scanAbort.abort(new Error('preview completed'))
    await expect(slowScan).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_ABORTED',
    )
  })

  it('shell: false 安全透传含空格与特殊字符的参数', async () => {
    const { runWorkerJson } = await loadBridge()
    const payload = { name: '合同 2026 & $(echo hacked) | `whoami`.pdf' }
    const res = await runWorkerJson<{ ok: boolean; payload: typeof payload }>(
      [mockWorkerScript, 'echo-json', JSON.stringify(payload)],
      { pool: 'preview', timeoutMs: 5000 },
    )
    expect(res.data.ok).toBe(true)
    expect(res.data.payload).toEqual(payload)
    expect(res.durationMs).toBeGreaterThanOrEqual(0)
  })
})

// ==================== 2. 超时强杀与 AbortSignal 中止 ====================

describe('worker-bridge：超时 SIGKILL 与 AbortSignal 中止', () => {
  it('子进程超时时强制终止并抛 WORKER_TIMEOUT', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    const started = Date.now()
    await expect(
      runWorkerJson([mockWorkerScript, 'hang', '10000'], {
        pool: 'extract',
        timeoutMs: 120,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof WorkerExecError &&
        err.code === 'WORKER_TIMEOUT' &&
        err.exitCode === null &&
        err.message.includes('超时')
      )
    })
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('运行中触发 AbortSignal 时立即中止子进程并抛 WORKER_ABORTED', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(new Error('client closed')), 100)

    await expect(
      runWorkerJson([mockWorkerScript, 'hang', '10000'], {
        pool: 'preview',
        timeoutMs: 5000,
        signal: controller.signal,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof WorkerExecError &&
        err.code === 'WORKER_ABORTED' &&
        err.exitCode === null &&
        err.message.includes('client closed')
      )
    })
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('排队等待信号量期间 AbortSignal 中止会立即出队且不泄露槽位', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    const first = runWorkerJson([mockWorkerScript, 'echo-json', '{}', '250'], {
      pool: 'scan',
      timeoutMs: 5000,
    })
    const controller = new AbortController()
    const queued = runWorkerJson([mockWorkerScript, 'echo-json', '{}', '10'], {
      pool: 'scan',
      timeoutMs: 5000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('queue cancelled')), 40)

    await expect(queued).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_ABORTED',
    )
    await first

    // 槽位未泄露，后续任务可正常执行
    const after = await runWorkerJson<{ ok: boolean }>([mockWorkerScript, 'echo-json', '{}', '0'], {
      pool: 'scan',
      timeoutMs: 5000,
    })
    expect(after.data.ok).toBe(true)
  })

  it('预中止的 AbortSignal 直接拒绝而不启动子进程', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    const controller = new AbortController()
    controller.abort('already aborted')
    await expect(
      runWorkerJson([mockWorkerScript, 'echo-json', '{}'], {
        pool: 'preview',
        timeoutMs: 5000,
        signal: controller.signal,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_ABORTED',
    )
  })
})

// ==================== 3. 输出上限保护与 stderr 环形截断 ====================

describe('worker-bridge：stdout 上限保护与 stderr 环形截断', () => {
  it('stderr 超过 16KB 时仅保留尾部 ≤16KB 且仍可解析末尾 JSON 错误', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    const tailJson = JSON.stringify({ code: 'PDF_ENCRYPTED', message: 'PDF 已加密，无法解析' })
    let caught: InstanceType<typeof WorkerExecError> | null = null
    try {
      await runWorkerJson([mockWorkerScript, 'stderr-spam-exit', '5', '180000', tailJson], {
        pool: 'extract',
        timeoutMs: 5000,
      })
    } catch (err) {
      caught = err as InstanceType<typeof WorkerExecError>
    }
    expect(caught).toBeInstanceOf(WorkerExecError)
    expect(caught!.code).toBe('PDF_ENCRYPTED')
    expect(caught!.exitCode).toBe(5)
    expect(caught!.message).toBe('PDF 已加密，无法解析')
    expect(Buffer.byteLength(caught!.stderr, 'utf8')).toBeLessThanOrEqual(16 * 1024)
    expect(caught!.stderr.startsWith('\uFFFD')).toBe(false)
    expect(caught!.stderr).toContain(tailJson)
  })

  it('runWorkerJson stdout 超过 maxStdoutBytes 时立即杀进程并抛 WORKER_OUTPUT_TOO_LARGE', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    await expect(
      runWorkerJson([mockWorkerScript, 'stdout-flood', String(512 * 1024)], {
        pool: 'extract',
        timeoutMs: 5000,
        maxStdoutBytes: 64 * 1024,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_OUTPUT_TOO_LARGE',
    )
  })

  it('runWorkerJson 非法 JSON 输出抛 WORKER_INVALID_JSON', async () => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    await expect(
      runWorkerJson([mockWorkerScript, 'invalid-json'], {
        pool: 'preview',
        timeoutMs: 5000,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_INVALID_JSON',
    )
  })
})

// ==================== 4. 退出码 2/3/4/5/1 结构化错误映射 ====================

describe('worker-bridge：退出码与 stderr JSON 错误映射', () => {
  it.each([
    [3, '{"code":"FILE_TOO_LARGE","message":"文件超过 50MB 上限"}', 'FILE_TOO_LARGE', '文件超过 50MB 上限'],
    [4, '{"code":"ZIP_BOMB_BLOCKED","message":"压缩比异常，已拦截"}', 'ZIP_BOMB_BLOCKED', '压缩比异常，已拦截'],
    [5, '{"code":"CORRUPT_XLSX","message":"工作簿已损坏或加密"}', 'CORRUPT_XLSX', '工作簿已损坏或加密'],
    [2, '', 'WORKER_INVALID_ARG', 'worker 参数错误或文件不存在'],
    [3, '', 'WORKER_FILE_TOO_LARGE', '文件超出大小上限'],
    [4, '', 'WORKER_SECURITY_BLOCKED', '安全策略拦截'],
    [5, '', 'WORKER_PARSE_FAILED', '文件损坏或已加密，无法解析'],
    [1, 'plain internal boom', 'WORKER_INTERNAL_ERROR', 'plain internal boom'],
  ])('exitCode=%i 映射为 WorkerExecError(code=%s)', async (exitCode, stderrText, expectedCode, expectedMsgPart) => {
    const { runWorkerJson, WorkerExecError } = await loadBridge()
    let caught: InstanceType<typeof WorkerExecError> | null = null
    try {
      await runWorkerJson([mockWorkerScript, 'exit-with-stderr', String(exitCode), stderrText], {
        pool: 'extract',
        timeoutMs: 5000,
      })
    } catch (err) {
      caught = err as InstanceType<typeof WorkerExecError>
    }
    expect(caught).toBeInstanceOf(WorkerExecError)
    expect(caught!.exitCode).toBe(exitCode)
    expect(caught!.code).toBe(expectedCode)
    expect(caught!.message).toContain(expectedMsgPart)
  })
})

// ==================== 5. JSONL 流式批次背压消费 ====================

describe('worker-bridge：runWorkerJsonl 批量背压消费', () => {
  it('超过 OS 管道缓冲区的 JSONL 输出按 batchSize 严格顺序串行背压消费', async () => {
    const { runWorkerJsonl } = await loadBridge()
    const totalRecords = 120
    const batchSize = 25
    const receivedIds: number[] = []
    const batchSizes: number[] = []
    let inFlight = 0
    let maxInFlight = 0

    const result = await runWorkerJsonl<{ t: string; i: number; pad: string }>(
      [mockWorkerScript, 'jsonl', String(totalRecords), '2048'],
      { pool: 'scan', timeoutMs: 5000 },
      async (items) => {
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        batchSizes.push(items.length)
        for (const item of items) receivedIds.push(item.i)
        await new Promise<void>((resolve) => setTimeout(resolve, 15))
        inFlight--
      },
      batchSize,
    )

    expect(result.total).toBe(totalRecords)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(maxInFlight).toBe(1)
    expect(batchSizes).toEqual([25, 25, 25, 25, 20])
    expect(receivedIds).toEqual(Array.from({ length: totalRecords }, (_, i) => i))
  })

  it('JSONL 消费正常但子进程最终非 0 退出时仍抛出结构化错误', async () => {
    const { runWorkerJsonl, WorkerExecError } = await loadBridge()
    const seen: number[] = []
    await expect(
      runWorkerJsonl<{ i: number }>(
        [mockWorkerScript, 'jsonl-then-fail'],
        { pool: 'scan', timeoutMs: 5000 },
        (items) => {
          for (const item of items) seen.push(item.i)
        },
        10,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WorkerExecError && err.code === 'CORRUPT_ARCHIVE' && err.exitCode === 5,
    )
    expect(seen).toEqual([0])
  })

  it('JSONL 行格式非法时中止子进程并抛 WORKER_INVALID_JSON', async () => {
    const { runWorkerJsonl, WorkerExecError } = await loadBridge()
    const started = Date.now()
    await expect(
      runWorkerJsonl(
        [mockWorkerScript, 'jsonl-bad-line'],
        { pool: 'scan', timeoutMs: 5000 },
        () => {},
        10,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_INVALID_JSON',
    )
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

// ==================== 6. runExternalCli 白名单校验 ====================

describe('worker-bridge：runExternalCli 白名单校验', () => {
  it('拒绝不在白名单内的外部命令', async () => {
    const { runExternalCli, WorkerExecError } = await loadBridge()
    await expect(
      runExternalCli('sh' as any, ['-c', 'echo nope'], { pool: 'preview', timeoutMs: 2000 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof WorkerExecError && err.code === 'WORKER_INVALID_ARG',
    )
  })
})

// ==================== 7. SQLite 临时表增量 Diff 辅助 ====================

describe('worker-bridge：createScanSeenSession 零内存增量 Diff', () => {
  it('正确识别新增、尺寸/mtime 变更与已删除文件并清理临时表', async () => {
    const { createScanSeenSession } = await loadBridge()
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE indexed_files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          space_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          file_size INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'indexed',
          UNIQUE(space_id, rel_path)
        );
      `)
      const ins = db.prepare(
        `INSERT INTO indexed_files (space_id, rel_path, file_size, mtime_ms, status) VALUES (?, ?, ?, ?, ?)`,
      )
      ins.run(1, 'keep.pdf', 100, 1000, 'indexed')
      ins.run(1, 'changed-size.xlsx', 200, 2000, 'indexed')
      ins.run(1, 'changed-mtime.txt', 300, 3000, 'indexed')
      ins.run(1, 'deleted.dwg', 400, 4000, 'indexed')
      ins.run(1, 'writing.pdf', 500, 5000, 'deferred_writing')
      ins.run(2, 'other-space.pdf', 600, 6000, 'indexed')

      const session = createScanSeenSession(db)
      session.prepare()
      try {
        session.insertBatch([
          { rel_path: 'keep.pdf', file_size: 100, mtime_ms: 1000, ext: 'pdf', tier: 'extractable' },
          { rel_path: 'changed-size.xlsx', file_size: 250, mtime_ms: 2000, ext: 'xlsx', tier: 'extractable' },
          { rel_path: 'changed-mtime.txt', file_size: 300, mtime_ms: 3500, ext: 'txt', tier: 'extractable' },
          { rel_path: 'added.md', file_size: 50, mtime_ms: 9000, ext: 'md', tier: 'extractable' },
        ])

        const page1 = session.listChangedBatch(1, 2, '')
        const page2 = session.listChangedBatch(1, 2, page1[page1.length - 1].rel_path)
        const page3 = session.listChangedBatch(1, 2, page2[page2.length - 1].rel_path)

        expect(page1.map((r) => r.rel_path)).toEqual(['added.md', 'changed-mtime.txt'])
        expect(page2.map((r) => r.rel_path)).toEqual(['changed-size.xlsx'])
        expect(page3).toEqual([])

        const removed = session.deleteRemoved(1, { excludeDeferred: true })
        expect(removed).toBe(1)

        const remaining = db
          .prepare(`SELECT space_id, rel_path FROM indexed_files ORDER BY space_id, rel_path`)
          .all() as Array<{ space_id: number; rel_path: string }>
        expect(remaining.map((r) => `${r.space_id}:${r.rel_path}`)).toEqual([
          '1:changed-mtime.txt',
          '1:changed-size.xlsx',
          '1:keep.pdf',
          '1:writing.pdf',
          '2:other-space.pdf',
        ])
      } finally {
        session.dispose()
      }

      const tempExists = db
        .prepare(`SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name = '_scan_seen'`)
        .get()
      expect(tempExists).toBeUndefined()
    } finally {
      db.close()
    }
  })
})
