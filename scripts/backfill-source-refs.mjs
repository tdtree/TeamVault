#!/usr/bin/env node
/**
 * 一次性/可重复执行的 source_ref 回填脚本。
 * 将 invoices / contracts / pending_drafts 中历史遗留的裸相对路径回填为 `nas:<space_id>:<rel_path>`。
 *
 * 用法：
 *   node scripts/backfill-source-refs.mjs --dry-run --db /path/to/teamvault.sqlite
 *   node scripts/backfill-source-refs.mjs --db /path/to/teamvault.sqlite
 *
 * 规则：
 * - 幂等：跳过已带 `nas:` / `blob:` / `output:` 前缀以及 `chat:*` 的记录（绝不改写 chat:*）。
 * - 匹配优先级：先按 `file_hash` 匹配 `indexed_files.content_hash`（多命中时再按 rel_path、space_id 消歧），
 *   未命中再按 `rel_path` 匹配 `indexed_files.rel_path`（多空间同名且无 space_id 时跳过并记为 ambiguous）。
 * - 全部更新在单个 SQLite 事务内执行；`--dry-run` 以只读模式打开数据库，零写入。
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'

const SKIP_PREFIX_RE = /^(nas:|blob:|output:|chat:)/

function parseArgs(argv) {
  let dryRun = false
  let dbPath = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--db') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        throw new Error('缺少 --db 参数值')
      }
      dbPath = next
      i++
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice(5)
      if (!dbPath) throw new Error('缺少 --db 参数值')
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!dbPath) {
    const dataDir = resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))
    dbPath = join(dataDir, 'teamvault.sqlite')
  }
  return { dryRun, dbPath: resolve(dbPath) }
}

function normalizeRelPath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/')
}

function resolveTarget(row, byHashStmt, byPathStmt) {
  const rawRef = String(row.source_ref ?? '').trim()
  if (!rawRef || SKIP_PREFIX_RE.test(rawRef)) {
    return { status: 'skipped' }
  }
  const relNorm = normalizeRelPath(rawRef)
  const fileHash = String(row.file_hash ?? '').trim()
  const spaceId = Number(row.space_id ?? 0)
  const hasSpace = Number.isInteger(spaceId) && spaceId > 0

  if (fileHash) {
    const hashMatches = byHashStmt.all(fileHash)
    if (hashMatches.length > 0) {
      let chosen = null
      if (hasSpace) {
        chosen = hashMatches.find(
          (m) => m.space_id === spaceId && normalizeRelPath(m.rel_path) === relNorm,
        )
      }
      if (!chosen) {
        chosen = hashMatches.find((m) => normalizeRelPath(m.rel_path) === relNorm)
      }
      if (!chosen && hasSpace) {
        chosen = hashMatches.find((m) => m.space_id === spaceId)
      }
      if (!chosen) {
        chosen = hashMatches[0]
      }
      return {
        status: 'updated',
        method: 'file_hash',
        nextRef: `nas:${chosen.space_id}:${chosen.rel_path}`,
        ambiguousHash: hashMatches.length > 1 && chosen === hashMatches[0] && !hasSpace,
      }
    }
  }

  let pathMatches = byPathStmt.all(relNorm)
  if (pathMatches.length === 0 && rawRef !== relNorm) {
    pathMatches = byPathStmt.all(rawRef)
  }
  if (pathMatches.length === 0) {
    return { status: 'unmatched' }
  }
  if (hasSpace) {
    const scoped = pathMatches.filter((m) => m.space_id === spaceId)
    if (scoped.length === 1) {
      return {
        status: 'updated',
        method: 'rel_path',
        nextRef: `nas:${scoped[0].space_id}:${scoped[0].rel_path}`,
      }
    }
  }
  if (pathMatches.length === 1) {
    return {
      status: 'updated',
      method: 'rel_path',
      nextRef: `nas:${pathMatches[0].space_id}:${pathMatches[0].rel_path}`,
    }
  }
  return { status: 'ambiguous' }
}

function main() {
  const { dryRun, dbPath } = parseArgs(process.argv.slice(2))
  if (!existsSync(dbPath)) {
    throw new Error(`数据库文件不存在：${dbPath}`)
  }

  const db = new Database(dbPath, dryRun ? { readonly: true, fileMustExist: true } : { fileMustExist: true })
  try {
    const byHashStmt = db.prepare(
      `SELECT id, space_id, rel_path FROM indexed_files WHERE content_hash = ? ORDER BY space_id ASC, id ASC`,
    )
    const byPathStmt = db.prepare(
      `SELECT id, space_id, rel_path FROM indexed_files WHERE rel_path = ? ORDER BY space_id ASC, id ASC`,
    )

    const tables = [
      {
        name: 'invoices',
        select: db.prepare(
          `SELECT id, source_ref, file_hash, NULL AS space_id FROM invoices WHERE COALESCE(source_ref, '') != ''`,
        ),
        update: db.prepare(`UPDATE invoices SET source_ref = ? WHERE id = ?`),
      },
      {
        name: 'contracts',
        select: db.prepare(
          `SELECT id, source_ref, file_hash, NULL AS space_id FROM contracts WHERE COALESCE(source_ref, '') != ''`,
        ),
        update: db.prepare(`UPDATE contracts SET source_ref = ? WHERE id = ?`),
      },
      {
        name: 'pending_drafts',
        select: db.prepare(
          `SELECT id, source_ref, file_hash, space_id FROM pending_drafts WHERE COALESCE(source_ref, '') != ''`,
        ),
        update: db.prepare(`UPDATE pending_drafts SET source_ref = ? WHERE id = ?`),
      },
    ]

    const report = {
      dryRun,
      dbPath,
      tables: {},
      samples: [],
    }

    const runPass = () => {
      for (const tbl of tables) {
        const stats = {
          scanned: 0,
          skipped: 0,
          updatedByHash: 0,
          updatedByPath: 0,
          ambiguous: 0,
          unmatched: 0,
        }
        const rows = tbl.select.all()
        for (const row of rows) {
          stats.scanned++
          const res = resolveTarget(row, byHashStmt, byPathStmt)
          if (res.status === 'skipped') {
            stats.skipped++
          } else if (res.status === 'unmatched') {
            stats.unmatched++
          } else if (res.status === 'ambiguous') {
            stats.ambiguous++
          } else if (res.status === 'updated') {
            if (res.nextRef === row.source_ref) {
              stats.skipped++
              continue
            }
            if (!dryRun) {
              tbl.update.run(res.nextRef, row.id)
            }
            if (res.method === 'file_hash') stats.updatedByHash++
            else stats.updatedByPath++
            if (report.samples.length < 10) {
              report.samples.push({
                table: tbl.name,
                id: row.id,
                method: res.method,
                from: row.source_ref,
                to: res.nextRef,
              })
            }
          }
        }
        report.tables[tbl.name] = stats
      }
    }

    if (dryRun) {
      runPass()
    } else {
      const tx = db.transaction(runPass)
      tx()
    }

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    db.close()
  }
}

main()
