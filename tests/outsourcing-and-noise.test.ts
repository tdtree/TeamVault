import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import vm from 'node:vm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import {
  addProjectQuoteEntry,
  archiveProjectTrack,
  ensureProjectTreeSchema,
  findMatchingRecordedProjects,
  getProjectTree,
  listProjectTrees,
  suggestProjectsForText,
  updateProjectQuoteEntry,
} from '../src/ledger/project-tree.js'
import { getProjectTrackDetail, listProjectTracksEnriched } from '../src/ledger/project-tracks.js'
import { isLikelyValidProjectName, syncReportsFromMountedKb } from '../src/ledger/sector-reports.js'
import { createApp } from '../src/server/http.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-outsourcing-noise-'))
  tempDirs.push(dir)
  return dir
}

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

async function setupEnv() {
  const dataDir = makeTempDir()
  const dbPath = join(dataDir, 'teamvault.sqlite')
  const db = openDatabase(dbPath)
  openDbs.push(db)
  ensureProjectTreeSchema(db)
  ensureProjectTreeSchema(db)

  const pwdHash = await hashPassword('Passw0rd!Test')
  const now = Date.now()
  const insertUser = (
    username: string,
    displayName: string,
    perms: {
      is_admin: number
      can_view_finance: number
      can_view_all_quotes: number
      can_edit_ledger: number
      can_manage_kb: number
    },
  ) =>
    Number(
      db
        .prepare(
          `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
        )
        .run(
          username,
          displayName,
          pwdHash,
          perms.is_admin,
          perms.can_view_finance,
          perms.can_view_all_quotes,
          perms.can_edit_ledger,
          perms.can_manage_kb,
          now,
        ).lastInsertRowid,
    )

  const adminId = insertUser('admin', '管理员', {
    is_admin: 1,
    can_view_finance: 1,
    can_view_all_quotes: 1,
    can_edit_ledger: 1,
    can_manage_kb: 1,
  })
  const readerId = insertUser('reader', '只读成员', {
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 1,
    can_edit_ledger: 0,
    can_manage_kb: 0,
  })
  const deptWriterId = insertUser('dept_writer', '设计部成员', {
    is_admin: 0,
    can_view_finance: 0,
    can_view_all_quotes: 1,
    can_edit_ledger: 0,
    can_manage_kb: 0,
  })
  const designDept = db.prepare(`SELECT id FROM departments WHERE code = 'design'`).get() as { id: number }
  const financeDept = db.prepare(`SELECT id FROM departments WHERE code = 'finance'`).get() as { id: number }
  db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(
    deptWriterId,
    designDept.id,
  )

  const loadUser = (id: number) => db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as any
  const adminUser = loadUser(adminId)
  const adminToken = createSession(db, adminId).token
  const readerToken = createSession(db, readerId).token
  const deptWriterToken = createSession(db, deptWriterId).token

  const { server } = createApp({ db, dataDir })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) })
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  async function req(method: string, path: string, token: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = (await res.json()) as any
    return { status: res.status, json }
  }

  return {
    db,
    dbPath,
    adminUser,
    adminToken,
    readerToken,
    deptWriterToken,
    designDeptId: designDept.id,
    financeDeptId: financeDept.id,
    req,
  }
}

describe('outsourcing-and-noise · 委外人员多专业多轮报价', () => {
  it('同一委外人员（张工）在同项目下分「建筑」和「结构」独立多轮计次、差额与毛利汇总', async () => {
    const { db, adminUser, adminToken, req } = await setupEnv()
    const t0 = 1_760_000_000_000

    const clientDeal = addProjectQuoteEntry(
      db,
      {
        project_name: '某医院消防改造工程',
        side: 'client',
        kind: 'final_deal',
        party_name: '某医院',
        amount: 50000,
      },
      'admin',
      t0,
    )
    const pid = clientDeal.project_id

    // 张工 - 建筑：R1=8000, R2=7500, agreement_type='agreement'
    const archR1 = addProjectQuoteEntry(
      db,
      {
        project_id: pid,
        side: 'subcontract',
        kind: 'quote',
        party_name: '张工',
        specialty: '建筑',
        subcontract_type: 'individual',
        agreement_type: 'agreement',
        amount: 8000,
        note: '建筑专业初报',
      },
      'admin',
      t0 + 1000,
    )
    const archR2 = addProjectQuoteEntry(
      db,
      {
        project_id: pid,
        side: 'subcontract',
        kind: 'revision',
        party_name: '张工',
        specialty: '建筑',
        subcontract_type: 'individual',
        agreement_type: 'agreement',
        amount: 7500,
        note: '建筑专业让价',
      },
      'admin',
      t0 + 2000,
    )

    // 张工 - 结构：通过 HTTP POST 传入 subcontract_type / agreement_type
    const strR1Res = await req('POST', `/api/projects/${pid}/quote-entries`, adminToken, {
      side: 'subcontract',
      kind: 'quote',
      party_name: '张工',
      specialty: '结构',
      subcontract_type: 'individual',
      agreement_type: 'none',
      amount: 6000,
      note: '结构专业初报',
    })
    expect(strR1Res.status).toBe(200)
    const strR2Res = await req('POST', `/api/projects/${pid}/quote-entries`, adminToken, {
      side: 'subcontract',
      kind: 'revision',
      party_name: '张工',
      specialty: '结构',
      subcontract_type: 'individual',
      agreement_type: 'none',
      amount: 5500,
      note: '结构专业让价',
    })
    expect(strR2Res.status).toBe(200)

    expect(archR1.round_no).toBe(1)
    expect(archR2.round_no).toBe(2)
    expect(archR2.parent_entry_id).toBe(archR1.id)
    expect(strR1Res.json.data.entry.round_no).toBe(1)
    expect(strR2Res.json.data.entry.round_no).toBe(2)
    expect(strR2Res.json.data.entry.parent_entry_id).toBe(strR1Res.json.data.entry.id)

    const tree = getProjectTree(db, adminUser, { projectId: pid })!
    expect(tree.subcontract_groups).toHaveLength(2)
    expect(tree.subcontract_total).toBe(13000)
    expect(tree.margin).toBe(37000)

    const archBranch = tree.subcontract_groups.find((g) => g.party_name === '张工' && g.specialty === '建筑')!
    const strBranch = tree.subcontract_groups.find((g) => g.party_name === '张工' && g.specialty === '结构')!
    expect(archBranch).toBeTruthy()
    expect(strBranch).toBeTruthy()

    expect(archBranch.subcontract_type).toBe('individual')
    expect(archBranch.agreement_type).toBe('agreement')
    expect(archBranch.round_count).toBe(2)
    expect(archBranch.effective_amount).toBe(7500)
    expect(archBranch.diff_prev).toBe(-500)
    expect(archBranch.items.map((i) => i.display_round)).toEqual(['R1', 'R2'])
    expect(archBranch.items[0].diff_prev).toBeNull()
    expect(archBranch.items[1].diff_prev).toBe(-500)

    expect(strBranch.subcontract_type).toBe('individual')
    expect(strBranch.agreement_type).toBe('none')
    expect(strBranch.round_count).toBe(2)
    expect(strBranch.effective_amount).toBe(5500)
    expect(strBranch.diff_prev).toBe(-500)
    expect(strBranch.items.map((i) => i.display_round)).toEqual(['R1', 'R2'])
    expect(strBranch.items[0].diff_prev).toBeNull()
    expect(strBranch.items[1].diff_prev).toBe(-500)

    // PUT 更新协定状态与最终生效标记，仅影响「建筑」分支，不影响「结构」分支
    const updRes = await req('PUT', `/api/projects/quote-entries/${archR2.id}`, adminToken, {
      agreement_type: 'contract',
      is_final: true,
    })
    expect(updRes.status).toBe(200)
    expect(updRes.json.data.agreement_type).toBe('contract')
    const afterTree = getProjectTree(db, adminUser, { projectId: pid })!
    expect(afterTree.subcontract_groups.find((g) => g.specialty === '建筑')!.agreement_type).toBe('contract')
    expect(afterTree.subcontract_groups.find((g) => g.specialty === '结构')!.agreement_type).toBe('none')
  })

  it('旧表幂等补充 subcontract_type / agreement_type 字段且兼容空专业', async () => {
    const { db } = await setupEnv()
    const row = updateProjectQuoteEntry(
      db,
      addProjectQuoteEntry(
        db,
        { project_name: '空专业兼容测试项目', side: 'subcontract', kind: 'quote', party_name: '李工', amount: 4000 },
        'admin',
      ).id,
      { subcontract_type: 'individual', agreement_type: 'agreement' },
      'admin',
    )!
    expect(row.subcontract_type).toBe('individual')
    expect(row.agreement_type).toBe('agreement')
    expect(row.specialty).toBe('')
  })
})

describe('outsourcing-and-noise · 噪声拦截与软归档隔离', () => {
  it('sector-reports 过滤噪声项目名并保留真实项目名', async () => {
    for (const bad of ['模板2026人才', '模板2025人才', '成果文件', '绿建专业', '罗成', '2026年人才合同']) {
      expect(isLikelyValidProjectName(bad), `应拦截噪声：${bad}`).toBe(false)
    }
    for (const good of ['小金县新桥乡砂石加工及混凝土搅拌站建设项目', '某医院消防改造工程', '云谷中心', '星耀广场']) {
      expect(isLikelyValidProjectName(good), `应放行真实项目：${good}`).toBe(true)
    }

    const { db, adminUser } = await setupEnv()
    const now = Date.now()
    const spId = Number(
      db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, enabled, created_at)
           VALUES ('nas_noise', '噪声测试盘', '', '', 'kb_only', 1, ?)`,
        )
        .run(now).lastInsertRowid,
    )
    const insertDoc = (title: string, path: string, content: string, hash: string) =>
      db
        .prepare(
          `INSERT INTO kb_documents (space_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at)
           VALUES (?, 'nas', ?, '通用', ?, '2026-12-01', ?, ?, 1, 1, 'system', ?)`,
        )
        .run(spId, title, path, content, hash, now)

    insertDoc('模板2026人才-设计任务书.md', '模板2026人才/设计任务书.md', '# 工程概况\n人才配置模板内容', 'h1')
    insertDoc('成果文件-立项说明.md', '成果文件/立项说明.md', '# 项目概况\n汇总文件夹说明', 'h2')
    insertDoc('绿建专业-设计变更.md', '绿建专业/设计变更.md', '变更内容：绿建专业示例说明', 'h3')
    insertDoc('罗成-甲方要求.md', '罗成/甲方要求.md', '# 项目概况\n个人目录文档', 'h4')
    insertDoc('2026年人才合同-项目概况.md', '2026年人才合同/项目概况.md', '# 项目概况\n人才合同清单', 'h5')
    insertDoc(
      '小金县新桥乡砂石加工及混凝土搅拌站建设项目-项目概况.md',
      '小金县新桥乡砂石加工及混凝土搅拌站建设项目/项目概况.md',
      '# 项目概况\n砂石加工与搅拌站建设内容',
      'h6',
    )
    insertDoc(
      '某医院消防改造工程-设计任务书.md',
      '某医院消防改造工程/设计任务书.md',
      '# 工程概况\n消防改造施工图设计任务',
      'h7',
    )

    await syncReportsFromMountedKb(db, adminUser, { spaceId: spId, allowFinancialDrafts: false })
    const names = (
      db.prepare(`SELECT project_name FROM project_tracks ORDER BY id ASC`).all() as Array<{ project_name: string }>
    ).map((r) => r.project_name)
    expect(names).toContain('小金县新桥乡砂石加工及混凝土搅拌站建设项目')
    expect(names).toContain('某医院消防改造工程')
    for (const bad of ['模板2026人才', '成果文件', '绿建专业', '罗成', '2026年人才合同']) {
      expect(names).not.toContain(bad)
    }
  })

  it('已归档项目不会出现在 listProjectTrees / suggest / findMatching / project-tracks，且路由校验权限与审计', async () => {
    const { db, adminUser, adminToken, readerToken, deptWriterToken, designDeptId, financeDeptId, req } = await setupEnv()
    const pReal = addProjectQuoteEntry(
      db,
      {
        project_name: '真实主项目工程',
        department_id: designDeptId,
        side: 'client',
        kind: 'quote',
        amount: 200000,
      },
      'admin',
    )
    const pNoise = addProjectQuoteEntry(
      db,
      {
        project_name: '模板2026人才',
        department_id: designDeptId,
        side: 'client',
        kind: 'quote',
        amount: 1000,
      },
      'admin',
    )
    const pFin = addProjectQuoteEntry(
      db,
      {
        project_name: '财务部项目工程',
        department_id: financeDeptId,
        side: 'client',
        kind: 'quote',
        amount: 50000,
      },
      'admin',
    )

    // 权限校验：只读成员 403、跨部门写成员 403、本部门写成员 200
    expect((await req('POST', `/api/projects/${pNoise.project_id}/archive`, readerToken, {})).status).toBe(403)
    expect((await req('POST', `/api/projects/${pFin.project_id}/archive`, deptWriterToken, {})).status).toBe(403)
    const archRes = await req('POST', `/api/projects/${pNoise.project_id}/archive`, deptWriterToken, {
      reason: '正则表达式误建噪声',
    })
    expect(archRes.status).toBe(200)
    expect(archRes.json.data.project.status).toBe('archived')
    expect(archRes.json.data.already_archived).toBe(false)

    // 幂等再归档
    const archAgain = archiveProjectTrack(db, adminUser, pNoise.project_id, '重复归档')
    expect(archAgain?.already_archived).toBe(true)

    // 审计日志存在，行未被物理删除
    const kept = db.prepare(`SELECT status FROM project_tracks WHERE id = ?`).get(pNoise.project_id) as { status: string }
    expect(kept.status).toBe('archived')
    const audit = db
      .prepare(`SELECT action, summary FROM audit_logs WHERE action = 'archive_project_track' AND target_id = ?`)
      .get(String(pNoise.project_id)) as any
    expect(audit).toBeTruthy()
    expect(audit.summary).toContain('模板2026人才')

    // 所有列表/推荐/匹配/详情均排除已归档行
    expect(listProjectTrees(db, adminUser).map((p) => p.project_id)).not.toContain(pNoise.project_id)
    expect(listProjectTrees(db, adminUser).map((p) => p.project_id)).toContain(pReal.project_id)
    expect(suggestProjectsForText(db, adminUser, { projectName: '模板2026人才' })).toEqual([])
    expect(findMatchingRecordedProjects(db, '模板2026人才 报价', adminUser)).toEqual([])
    expect(listProjectTracksEnriched(db, adminUser).map((p) => p.id)).not.toContain(pNoise.project_id)
    expect(listProjectTracksEnriched(db, adminUser, { includeArchived: true }).map((p) => p.id)).toContain(
      pNoise.project_id,
    )
    expect(getProjectTrackDetail(db, adminUser, { id: pNoise.project_id })).toBeNull()
    expect(getProjectTrackDetail(db, adminUser, { id: pNoise.project_id }, { includeArchived: true })).toBeTruthy()

    // admin 正常归档财务部项目
    expect((await req('POST', `/api/projects/${pFin.project_id}/archive`, adminToken, { reason: '测试' })).status).toBe(
      200,
    )
  })

  it('scripts/archive-noise-projects.mjs 支持 --dry-run、正式执行、--auto 与幂等重跑', async () => {
    const { db, dbPath } = await setupEnv()
    const now = Date.now()
    const ins = db.prepare(
      `INSERT INTO project_tracks (id, project_name, status, created_by, created_at, updated_at)
       VALUES (?, ?, 'active', 'system', ?, ?)`,
    )
    ins.run(1, '成果文件', now, now)
    ins.run(2, '模板2026人才', now, now)
    ins.run(3, '模板2025人才', now, now)
    ins.run(4, '2026年人才合同', now, now)
    ins.run(5, '绿建专业', now, now)
    ins.run(7, '罗成', now, now)
    ins.run(8, '小金县新桥乡砂石加工及混凝土搅拌站建设项目', now, now)

    const scriptPath = join(process.cwd(), 'scripts', 'archive-noise-projects.mjs')

    // 1) --dry-run --auto：预览 6 条噪声，数据库零改动
    const dryJson = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--dry-run', '--db', dbPath, '--auto'], { encoding: 'utf8' }),
    )
    expect(dryJson.dryRun).toBe(true)
    expect(dryJson.archivedCount).toBe(6)
    expect(dryJson.archived.map((r: any) => r.id)).toEqual([1, 2, 3, 4, 5, 7])
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM project_tracks WHERE status = 'archived'`).get() as any).c,
    ).toBe(0)

    // 2) 正式执行 --ids 1,2,3,4,5,7
    const applyJson = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--db', dbPath, '--ids', '1,2,3,4,5,7'], { encoding: 'utf8' }),
    )
    expect(applyJson.dryRun).toBe(false)
    expect(applyJson.archivedCount).toBe(6)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM project_tracks WHERE status = 'active'`).get() as any).c,
    ).toBe(1)
    expect((db.prepare(`SELECT project_name FROM project_tracks WHERE id = 8`).get() as any).project_name).toBe(
      '小金县新桥乡砂石加工及混凝土搅拌站建设项目',
    )
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE username = 'script:archive-noise'`).get() as any).c,
    ).toBe(6)

    // 3) 幂等重跑
    const rerunJson = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--db', dbPath, '--ids', '1,2,3,4,5,7'], { encoding: 'utf8' }),
    )
    expect(rerunJson.archivedCount).toBe(0)
    expect(rerunJson.alreadyArchivedCount).toBe(6)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM audit_logs WHERE username = 'script:archive-noise'`).get() as any).c,
    ).toBe(6)
    // 绝无物理删除
    expect((db.prepare(`SELECT COUNT(*) AS c FROM project_tracks`).get() as any).c).toBe(7)
  })
})

describe('outsourcing-and-noise · UI 行数、语法与文案契约', () => {
  it('project-tree.ts 和 project-tree-link.ts 均 <= 300 行且包含委外/合作方式/归档隐藏 UI', () => {
    const ptSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'project-tree.ts'), 'utf8')
    const ptlSrc = readFileSync(join(process.cwd(), 'src', 'ui', 'views', 'project-tree-link.ts'), 'utf8')
    expect(ptSrc.split(/\r?\n/).length).toBeLessThanOrEqual(300)
    expect(ptlSrc.split(/\r?\n/).length).toBeLessThanOrEqual(300)

    for (const [name, src] of [
      ['project-tree.ts', ptSrc],
      ['project-tree-link.ts', ptlSrc],
    ] as const) {
      const m = /String\.raw`([\s\S]*)`/.exec(src)
      expect(m, `${name} 缺少内联脚本`).toBeTruthy()
      expect(() => new vm.Script(m![1]), `${name} 语法错误`).not.toThrow()
      expect(m![1]).not.toMatch(/https?:\/\//i)
    }
    for (const kw of ['委外人员', '分包单位', '协定/口头', '有合同', '无合同', '归档隐藏', 'ptSpecList', '/archive']) {
      expect(ptSrc, `project-tree.ts 缺少 ${kw}`).toContain(kw)
    }
  })
})
