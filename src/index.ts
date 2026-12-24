import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import type { Server } from 'node:http'
import { createNasLedgerCallback } from './ai/ingest.js'
import { loadOrCreateSecretKey } from './auth/crypto.js'
import { hashPassword } from './auth/password.js'
import { ensureDefaultDepartmentMemories } from './departments/service.js'
import { startIngestJobLoop } from './ingest-fs/job-queue.js'
import { startScanLoop } from './ingest-fs/scanner.js'
import { ensureInitialAdmin, openDatabase } from './ledger/db.js'
import { startBackupLoop } from './ops/backup.js'
import { startReminderLoop } from './ops/reminder.js'
import { startServer } from './server/http.js'

export { startServer }

export interface RunningApp {
  db: Database.Database
  dataDir: string
  server: Server
  port: number
  url: string
  close: () => Promise<void>
}

export async function start(): Promise<RunningApp> {
  const dataDir = resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))
  mkdirSync(dataDir, { recursive: true })

  const dbPath = join(dataDir, 'teamvault.sqlite')
  const db = openDatabase(dbPath)
  ensureDefaultDepartmentMemories(db, dataDir)
  const secretKey = loadOrCreateSecretKey(dataDir)
  const initUser = (process.env.INIT_ADMIN_USER || 'admin').trim() || 'admin'
  const initPass = process.env.INIT_ADMIN_PASS || 'admin123'
  const admin = ensureInitialAdmin(db, {
    username: initUser,
    passwordHash: hashPassword(initPass),
    displayName: '系统管理员',
  })

  const portEnv = Number(process.env.PORT)
  const desiredPort = Number.isFinite(portEnv) && portEnv > 0 ? portEnv : 3800
  const { server, port, url } = await startServer(
    { db, dataDir, secretKey },
    desiredPort,
  )

  // 三项后台守护：NAS 增量扫描（含自动草稿回调）、每日综合提醒、每日 03:00 热备
  const stopTimers: Array<() => void> = []
  try {
    stopTimers.push(
      startScanLoop(db, {
        onLedgerCandidate: createNasLedgerCallback(db, {
          secretKey,
          userName: 'nas_scanner',
        }),
      }),
    )
    stopTimers.push(startReminderLoop(db, { dataDir, secretKey }))
    stopTimers.push(startBackupLoop(db, dataDir))
    stopTimers.push(
      startIngestJobLoop(db, {
        dataDir,
        secretKey,
      }),
    )
  } catch (err) {
    // 定时任务启动失败时不阻断服务，但需清理已启动的定时器
    for (const stop of stopTimers) {
      try {
        stop()
      } catch {
        /* ignore */
      }
    }
    throw err
  }

  console.log(`[TeamVault] 数据目录：${dataDir}`)
  if (admin.created) {
    console.log(`[TeamVault] 已创建初始管理员：${initUser}（首次登录请尽快修改密码）`)
  }
  console.log(`[TeamVault] 服务已启动：${url}`)
  console.log('[TeamVault] 后台定时任务已启动：NAS 增量扫描 / 每日综合预警 / 每日 03:00 热备')

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    // 先停止全部定时器，再关闭 HTTP 服务与数据库
    for (const stop of stopTimers) {
      try {
        stop()
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolveClose) => {
      try {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      } catch {
        resolveClose()
      }
    })
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  return { db, dataDir, server, port, url, close }
}

export async function main(): Promise<RunningApp> {
  return start()
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
let thisFile = ''
try {
  thisFile = fileURLToPath(import.meta.url)
} catch {
  thisFile = ''
}
if (entryPath && thisFile && entryPath === resolve(thisFile)) {
  let app: RunningApp | null = null
  let shuttingDown = false
  const appPromise = main()
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[TeamVault] 收到 ${signal}，正在优雅退出...`)
    appPromise
      .then(() => (app ? app.close() : Promise.resolve()))
      .then(() => {
        process.exit(0)
      })
      .catch((err) => {
        console.error(`[TeamVault] 退出时出错：${String(err?.message ?? err)}`)
        process.exit(1)
      })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  appPromise
    .then((started) => {
      app = started
      // 启动完成前若已收到退出信号，立即补做关闭
      if (shuttingDown) {
        void app.close().then(() => process.exit(0))
      }
    })
    .catch((err) => {
      console.error(`[TeamVault] 启动失败：${String(err?.message ?? err)}`)
      process.exitCode = 1
    })
}
