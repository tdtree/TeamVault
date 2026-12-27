import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type Database from 'better-sqlite3'
import type { Server } from 'node:http'
import { createLlmClient, loadLlmConfig } from './ai/llm-client.js'
import { createNasLedgerCallback } from './ai/ingest.js'
import { loadOrCreateSecretKey } from './auth/crypto.js'
import { hashPassword } from './auth/password.js'
import { ensureDefaultDepartmentMemories } from './departments/service.js'
import { startIngestJobLoop } from './ingest-fs/job-queue.js'
import { createOcrProvider, hasConfiguredRapidOcr } from './ingest-fs/ocr-provider.js'
import type { ParseOptions } from './ingest-fs/parser.js'
import { startRagCleanupLoop } from './ingest-fs/rag-retention.js'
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

function isEnabledV2Provider(provider: any): boolean {
  return Boolean(
    provider &&
      provider.enabled !== false &&
      String(provider.endpointUrl ?? '').trim().length > 0,
  )
}

function hasConfiguredVision(cfg: any): boolean {
  const v2 = cfg?.modelConfigV2
  if (v2) {
    if (Array.isArray(v2.vision) && v2.vision.some(isEnabledV2Provider)) return true
    return (
      Array.isArray(v2.chat) &&
      v2.chat.some((p: any) => isEnabledV2Provider(p) && p.supportsVision === true)
    )
  }
  return Boolean(String(cfg?.visionBaseUrl ?? '').trim() && String(cfg?.visionApiKey ?? '').trim())
}

function hasConfiguredEmbed(cfg: any): boolean {
  if (String(process.env.EMBED_BASE_URL ?? '').trim()) return true
  const v2 = cfg?.modelConfigV2
  if (v2) return Array.isArray(v2.embed) && v2.embed.some(isEnabledV2Provider)
  return Boolean(String(cfg?.embedBaseUrl ?? '').trim() && String(cfg?.embedApiKey ?? '').trim())
}

// 后台扫描/入库队列共享的动态解析钩子：每次取用时按数据库最新模型配置与环境变量构造客户端
function createBackgroundParserOptions(
  db: Database.Database,
  secretKey: Buffer,
): Partial<ParseOptions> {
  const buildVisionFn = () => {
    try {
      const cfg = loadLlmConfig(db, secretKey) as any
      if (!hasConfiguredVision(cfg)) return undefined
      const client = createLlmClient(cfg, { db, secretKey })
      return (input: { imageBase64: string; mimeType: string; prompt: string }) =>
        client.vision(input.prompt, input.imageBase64, input.mimeType)
    } catch {
      return undefined
    }
  }
  return {
    // 后台扫描与队列默认关闭自动临时放宽页数，超限标记 ocr_capped 待人工确认
    autoRaiseOcrLimit: false,
    get vision() {
      return buildVisionFn()
    },
    get ocrProvider() {
      if (!hasConfiguredRapidOcr()) return undefined
      return createOcrProvider({ visionFallback: buildVisionFn() })
    },
    get embed() {
      try {
        const cfg = loadLlmConfig(db, secretKey) as any
        if (!hasConfiguredEmbed(cfg)) return undefined
        const envEmbedUrl = String(process.env.EMBED_BASE_URL ?? '').trim()
        const effectiveCfg = envEmbedUrl
          ? {
              ...cfg,
              embedBaseUrl: envEmbedUrl,
              modelConfigV2: undefined,
            }
          : cfg
        const client = createLlmClient(effectiveCfg, { db, secretKey })
        return (texts: string[]) => client.embed(texts, { inputType: 'passage' })
      } catch {
        return undefined
      }
    },
    get embedModel() {
      try {
        return loadLlmConfig(db, secretKey).embedModel
      } catch {
        return ''
      }
    },
  }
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
  const parserOptions = createBackgroundParserOptions(db, secretKey)
  try {
    stopTimers.push(
      startScanLoop(db, {
        parserOptions,
        onLedgerCandidate: createNasLedgerCallback(db, {
          dataDir,
          secretKey,
          userName: 'nas_scanner',
        }),
      }),
    )
    stopTimers.push(startReminderLoop(db, { dataDir, secretKey }))
    stopTimers.push(startBackupLoop(db, dataDir, { compress: true }))
    stopTimers.push(startRagCleanupLoop(db))
    stopTimers.push(
      startIngestJobLoop(db, {
        dataDir,
        secretKey,
        parserOptions,
      }),
    )
  } catch (err) {
    for (const stop of stopTimers) {
      try {
        stop()
      } catch {
        /* ignore */
      }
    }
    try {
      server.close()
      server.closeAllConnections?.()
    } catch {
      /* ignore */
    }
    try {
      db.close()
    } catch {
      /* ignore */
    }
    throw err
  }

  console.log(`[TeamVault] 数据目录：${dataDir}`)
  if (admin.created) {
    console.log(`[TeamVault] 已创建初始管理员：${initUser}（首次登录请尽快修改密码）`)
  }
  console.log(`[TeamVault] 服务已启动：${url}`)
  console.log('[TeamVault] 后台定时任务已启动：NAS 增量扫描 / 每日综合预警 / 每日 03:00 热备')

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      // 先停止全部定时器，再关闭 HTTP 服务与数据库
      for (const stop of stopTimers) {
        try {
          stop()
        } catch {
          /* ignore */
        }
      }
      await new Promise<void>((resolveClose) => {
        const forceTimer = setTimeout(() => {
          try {
            server.closeAllConnections?.()
          } catch {
            /* ignore */
          }
          resolveClose()
        }, 5000)
        if (typeof forceTimer.unref === 'function') forceTimer.unref()
        try {
          server.close(() => {
            clearTimeout(forceTimer)
            resolveClose()
          })
          server.closeIdleConnections?.()
        } catch {
          clearTimeout(forceTimer)
          resolveClose()
        }
      })
      try {
        db.close()
      } catch {
        /* ignore */
      }
    })()
    return closePromise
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
