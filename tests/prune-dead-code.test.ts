import { afterAll, describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import * as kbTemplates from '../src/kb/templates.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'
import { renderAppHtml } from '../src/ui/index.js'
import { formatJs } from '../src/ui/kit/format.js'
import { settingsAdminJs } from '../src/ui/views/settings-admin.js'
import { settingsModelsJs } from '../src/ui/views/settings-models.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) cleanupDir(full)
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

afterAll(async () => {
  for (const s of servers) {
    try {
      await s.close()
    } catch {
      /* ignore */
    }
  }
  for (const db of openDbs) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

function loadFmt(): any {
  const win: any = {}
  win.window = win
  vm.runInNewContext(formatJs, { window: win, Date, Number, String, Array, Math, isNaN, isFinite })
  return win.TV.fmt
}

async function setupAuthedServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tv-prune-dead-code-'))
  tempDirs.push(dataDir)
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)

  const pwdHash = await hashPassword('Passw0rd!Test')
  const now = Date.now()
  const adminId = Number(
    db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('admin', '管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
      )
      .run(pwdHash, now).lastInsertRowid,
  )
  const { token } = createSession(db, adminId, now)

  const { server } = createApp({ db, dataDir, secretKey: Buffer.alloc(32, 7) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  servers.push({
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  })

  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  }

  return { req }
}

describe('TV.fmt 公共格式化模块', () => {
  it('src/ui/index.ts 在 core.ts 之后立即注册 format.ts 并内联挂载 TV.fmt', () => {
    const indexSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'index.ts'), 'utf8')
    const corePos = indexSrc.indexOf('coreJs,')
    const fmtPos = indexSrc.indexOf('formatJs,')
    expect(corePos).toBeGreaterThan(-1)
    expect(fmtPos).toBeGreaterThan(corePos)
    expect(indexSrc.slice(corePos, fmtPos + 'formatJs,'.length)).toMatch(/coreJs,\s*formatJs,/)

    const html = renderAppHtml()
    expect(html).toContain('TV.fmt={pad2:pad2,fmtTime:fmtTime,money:money,lineDiff:lineDiff}')
    expect(readFileSync(join(process.cwd(), 'src', 'ui', 'kit', 'format.ts'), 'utf8').split(/\r?\n/).length).toBeLessThanOrEqual(100)
    expect(readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'dept-memory.ts'), 'utf8')).toContain('TV.fmt.lineDiff')
    expect(readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'dept-memory.ts'), 'utf8')).toContain('TV.fmt.fmtTime')
    expect(readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'contracts.ts'), 'utf8')).toContain('TV.fmt.pad2')
    expect(readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'contracts.ts'), 'utf8')).toContain('TV.fmt.money')
  })

  it('pad2 / fmtTime / money / lineDiff 行为与原实现完全一致', () => {
    const fmt = loadFmt()

    expect(fmt.pad2(0)).toBe('00')
    expect(fmt.pad2(5)).toBe('05')
    expect(fmt.pad2(10)).toBe('10')
    expect(fmt.pad2(42)).toBe('42')

    expect(fmt.fmtTime(0)).toBe('-')
    expect(fmt.fmtTime(null)).toBe('-')
    expect(fmt.fmtTime('not-a-date')).toBe('-')
    expect(fmt.fmtTime(0, '尚未同步')).toBe('尚未同步')
    const sample = new Date(2026, 2, 7, 9, 5)
    expect(fmt.fmtTime(sample.getTime())).toBe('2026-03-07 09:05')

    expect(fmt.money(0)).toBe('¥0.00')
    expect(fmt.money(null)).toBe('¥0.00')
    expect(fmt.money(Number.NaN)).toBe('¥0.00')
    expect(fmt.money(Number.POSITIVE_INFINITY)).toBe('¥0.00')
    expect(fmt.money(1234567.8)).toBe('¥1,234,567.80')
    expect(fmt.money(-9876.543)).toBe('-¥9,876.54')

    expect(fmt.lineDiff('', '')).toEqual([])
    expect(fmt.lineDiff('a\r\nb\r\n', 'a\nb\n')).toEqual([
      { k: 'same', t: 'a' },
      { k: 'same', t: 'b' },
    ])
    expect(fmt.lineDiff('a\nb\nc', 'a\nx\nc\nd')).toEqual([
      { k: 'same', t: 'a' },
      { k: 'del', t: 'b' },
      { k: 'add', t: 'x' },
      { k: 'same', t: 'c' },
      { k: 'add', t: 'd' },
    ])

    // 超大输入走前缀/后缀快路径（n * m > 250000）
    const oldLines = Array.from({ length: 510 }, (_, i) => (i === 250 ? 'old-mid' : `L${i}`))
    const newLines = Array.from({ length: 510 }, (_, i) => (i === 250 ? 'new-mid' : `L${i}`))
    const bigDiff = fmt.lineDiff(oldLines.join('\n'), newLines.join('\n'))
    expect(bigDiff.filter((op: any) => op.k === 'del')).toEqual([{ k: 'del', t: 'old-mid' }])
    expect(bigDiff.filter((op: any) => op.k === 'add')).toEqual([{ k: 'add', t: 'new-mid' }])
    expect(bigDiff.filter((op: any) => op.k === 'same').length).toBe(509)
  })
})

describe('已验证死导出与死代码清理', () => {
  it('移除无调用导出与废弃分支，同时保留仍在使用的诊断与提醒逻辑', () => {
    expect('listTemplates' in kbTemplates).toBe(false)
    expect('getTemplateBySlug' in kbTemplates).toBe(false)
    expect(kbTemplates.KB_TEMPLATES.length).toBe(3)

    expect(settingsModelsJs).not.toContain('stRenderDiagCards')
    expect(settingsModelsJs).not.toContain('stRunTestTargets')
    expect(settingsModelsJs).toContain('stDiagCardHtml')
    expect(settingsModelsJs).toContain('ST_TARGET_NAMES')

    const labelLine = settingsAdminJs.match(/async function stRunTest[\s\S]*?var label=\{[^}]*\}/)?.[0] ?? ''
    expect(labelLine).toContain("webhook:'提醒推送'")
    expect(labelLine).not.toContain('chat:')
    expect(labelLine).not.toContain('vision:')
    expect(labelLine).not.toContain('embed:')
  })
})

describe('已裁剪死路由返回 404，保留路由仍正常响应', () => {
  it('11 个已裁剪的 0-UI/0-test 路由均返回 404', async () => {
    const { req } = await setupAuthedServer()

    const deadRoutes: Array<[string, string, unknown?]> = [
      ['POST', '/api/tags/auto-classify', {}],
      ['GET', '/api/tags/pending'],
      ['POST', '/api/ai-reports/ask-board', { instruction: '测试' }],
      ['GET', '/api/ai-reports/runs'],
      ['DELETE', '/api/ai-reports/skills/1'],
      ['GET', '/api/files/preview-config'],
      ['GET', '/api/outputs/1/table'],
      ['GET', '/api/projects/changes'],
      ['DELETE', '/api/deposits/1'],
      ['DELETE', '/api/projects/tracks/1'],
      ['DELETE', '/api/projects/changes/1'],
    ]
    for (const [method, path, body] of deadRoutes) {
      const res = await req(method, path, body)
      expect(res.status, `${method} ${path} 应返回 404`).toBe(404)
    }

    for (const keptPath of ['/api/tags', '/api/ai-reports/skills', '/api/deposits', '/api/projects/tracks']) {
      const res = await req('GET', keptPath)
      expect(res.status, `保留路由 GET ${keptPath} 应返回 200`).toBe(200)
    }
  })
})
