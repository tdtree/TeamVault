#!/usr/bin/env node
/**
 * 噪声项目软归档脚本（可逆、幂等、绝不物理删除）。
 * 将 project_tracks 中的噪声行置为 status = 'archived' 并写入审计日志。
 *
 * 用法：
 *   node scripts/archive-noise-projects.mjs --dry-run --db /path/to/teamvault.sqlite --ids 1,2,3,4,5,7
 *   node scripts/archive-noise-projects.mjs --db /path/to/teamvault.sqlite --ids 1,2,3,4,5,7
 *   node scripts/archive-noise-projects.mjs --dry-run --db /path/to/teamvault.sqlite --auto
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'

const PROJECT_KEYWORD_RE = /(项目|工程|建设|设计|改造|装修|消防|景观|规划|站|楼|校|馆|院|厂|村|路|桥|河|区|期)/
const NOISE_PROJECT_NAME_RE =
  /^(?:模板.*|.*模板|成果文件.*|.*成果文件|.*专业|.*合同|.*花名册|.*范本|.*示例|.*样例)$/i

function isNoiseProjectName(raw) {
  const clean = String(raw ?? '').trim().replace(/\s+/g, '')
  if (clean.length < 2) return true
  if (/^\d{4}年?$/.test(clean) || /^[\d\-_./]+$/.test(clean)) return true
  if (NOISE_PROJECT_NAME_RE.test(clean)) return true
  const zhCount = (clean.match(/[\u4e00-\u9fa5]/g) ?? []).length
  if (zhCount <= 2 && !PROJECT_KEYWORD_RE.test(clean)) return true
  if (/^模板|\d{4}年?人才/.test(clean) && !PROJECT_KEYWORD_RE.test(clean)) return true
  return false
}

function parseIds(raw) {
  const parts = String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const out = []
  const seen = new Set()
  for (const p of parts) {
    if (!/^\d+$/.test(p)) throw new Error(`无效的项目 ID：${p}`)
    const n = Number(p)
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的项目 ID：${p}`)
    if (!seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out
}

function parseArgs(argv) {
  let dryRun = false
  let auto = false
  let dbPath = ''
  let ids = []
  let reason = '噪声项目清理归档'

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--auto') {
      auto = true
    } else if (arg === '--db') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) throw new Error('缺少 --db 参数值')
      dbPath = next
      i++
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice(5)
      if (!dbPath) throw new Error('缺少 --db 参数值')
    } else if (arg === '--ids') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) throw new Error('缺少 --ids 参数值')
      ids = ids.concat(parseIds(next))
      i++
    } else if (arg.startsWith('--ids=')) {
      ids = ids.concat(parseIds(arg.slice(6)))
    } else if (arg === '--reason') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) throw new Error('缺少 --reason 参数值')
      reason = next.trim() || reason
      i++
    } else if (arg.startsWith('--reason=')) {
      reason = arg.slice(9).trim() || reason
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }

  ids = Array.from(new Set(ids))
  if (!auto && ids.length === 0) {
    throw new Error('请至少指定 --ids 1,2,3 或 --auto')
  }
  if (!dbPath) {
    const dataDir = resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))
    dbPath = join(dataDir, 'teamvault.sqlite')
  }
  return { dryRun, auto, dbPath: resolve(dbPath), ids, reason }
}

function main() {
  const { dryRun, auto, dbPath, ids, reason } = parseArgs(process.argv.slice(2))
  if (!existsSync(dbPath)) {
    throw new Error(`数据库文件不存在：${dbPath}`)
  }

  const db = new Database(dbPath, dryRun ? { readonly: true, fileMustExist: true } : { fileMustExist: true })
  try {
    const selectById = db.prepare(`SELECT id, project_name, status FROM project_tracks WHERE id = ?`)
    const selectActive = db.prepare(
      `SELECT id, project_name, status FROM project_tracks WHERE COALESCE(status, 'active') != 'archived' ORDER BY id ASC`,
    )
    const updateArchive = db.prepare(`UPDATE project_tracks SET status = 'archived', updated_at = ? WHERE id = ?`)
    const insertAudit = db.prepare(
      `INSERT INTO audit_logs (username, action, target_type, target_id, summary, snapshot_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )

    const targetMap = new Map()
    const notFound = []
    for (const id of ids) {
      const row = selectById.get(id)
      if (!row) notFound.push(id)
      else targetMap.set(Number(row.id), { ...row, matchedBy: 'ids' })
    }
    if (auto) {
      for (const row of selectActive.all()) {
        if (isNoiseProjectName(row.project_name) && !targetMap.has(Number(row.id))) {
          targetMap.set(Number(row.id), { ...row, matchedBy: 'auto' })
        }
      }
    }

    const targets = Array.from(targetMap.values()).sort((a, b) => Number(a.id) - Number(b.id))
    const now = Date.now()
    const report = {
      dryRun,
      auto,
      dbPath,
      reason,
      matchedCount: targets.length,
      archivedCount: 0,
      alreadyArchivedCount: 0,
      notFound,
      archived: [],
      alreadyArchived: [],
    }

    const runPass = () => {
      for (const row of targets) {
        if (row.status === 'archived') {
          report.alreadyArchivedCount++
          report.alreadyArchived.push({ id: Number(row.id), project_name: row.project_name, matchedBy: row.matchedBy })
          continue
        }
        if (!dryRun) {
          updateArchive.run(now, row.id)
          insertAudit.run(
            'script:archive-noise',
            'archive_project_track',
            'project_track',
            String(row.id),
            `脚本软归档噪声项目 #${row.id}：${row.project_name}（${reason}）`,
            JSON.stringify({
              previous_status: row.status,
              project_name: row.project_name,
              matched_by: row.matchedBy,
              reason,
            }),
            now,
          )
        }
        report.archivedCount++
        report.archived.push({ id: Number(row.id), project_name: row.project_name, matchedBy: row.matchedBy })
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
