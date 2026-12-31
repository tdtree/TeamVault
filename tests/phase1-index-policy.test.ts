import { mkdtempSync, mkdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import {
  compileSpaceRules,
  resolveIndexPolicy,
} from '../src/ingest-fs/index-policy.js'
import {
  loadIgnoreRules,
  loadRagIgnoreRules,
  parseIgnoreRulesText,
  toWorkerExcludeGlobs,
} from '../src/ingest-fs/ignore.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { initSchema, openDatabase } from '../src/ledger/db.js'
import { hashPassword } from '../src/auth/password.js'
import { startServer } from '../src/server/http.js'
import { executeTool } from '../src/ai/chat-router.js'
import type { SpaceIndexRuleRow } from '../src/ledger/types.js'

const CREATED_FILES: string[] = []
const CREATED_DIRS: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  CREATED_DIRS.push(dir)
  return dir
}

function trackFile(path: string, content: string | Buffer): string {
  writeFileSync(path, content)
  // 将 mtime 调回 60s 前，避免被 3s 防半写跳过
  const past = new Date(Date.now() - 60_000)
  try {
    utimesSync(path, past, past)
  } catch {
    /* ignore */
  }
  CREATED_FILES.push(path)
  return path
}

function trackDir(path: string): string {
  mkdirSync(path, { recursive: true })
  CREATED_DIRS.push(path)
  return path
}

function cleanupTracked(): void {
  while (CREATED_FILES.length > 0) {
    const f = CREATED_FILES.pop()!
    try {
      unlinkSync(f)
    } catch {
      /* ignore */
    }
  }
  while (CREATED_DIRS.length > 0) {
    const d = CREATED_DIRS.pop()!
    try {
      rmdirSync(d)
    } catch {
      /* ignore */
    }
  }
}

function mkRule(partial: Partial<SpaceIndexRuleRow> & { path_pattern: string; target_level: SpaceIndexRuleRow['target_level'] }): SpaceIndexRuleRow {
  return {
    id: partial.id ?? 1,
    space_id: partial.space_id ?? 1,
    dept_id: partial.dept_id ?? null,
    path_pattern: partial.path_pattern,
    target_level: partial.target_level,
    allow_ocr: partial.allow_ocr ?? (partial.target_level === 'full_rag' ? 1 : 0),
    allow_ledger: partial.allow_ledger ?? 0,
    context_note: partial.context_note ?? '',
    priority: partial.priority ?? 100,
    enabled: partial.enabled ?? 1,
    updated_at: partial.updated_at ?? Date.now(),
  }
}

describe('Phase 1 · 四级索引策略（resolveIndexPolicy）与 ignore 转换', () => {
  it('严格遵循 4 层覆盖优先级：单文件覆写 > .ragignore > space_index_rules > file-tagger > 空间默认', () => {
    const rules = compileSpaceRules([
      mkRule({ id: 1, path_pattern: '规范库/**', target_level: 'full_rag', allow_ocr: 1, priority: 100, context_note: '国家规范库' }),
      mkRule({ id: 2, path_pattern: '规范库/作废', target_level: 'meta_only', allow_ocr: 0, priority: 100, context_note: '作废归档' }),
      mkRule({ id: 3, path_pattern: '规范库/作废/特批', target_level: 'text_only', priority: 50 }),
    ])
    const ragIgnore = { rootDir: '/x', sourcePath: '/x/.ragignore', rules: parseIgnoreRulesText('过程稿/\n') }
    const designSpace = { ingestMode: 'kb_only', indexMode: 'meta_only', allowCloudOcr: 1, autoPromoteByTag: 0, allowImageOcr: 0 }

    // 空间默认 L1
    const pDefault = resolveIndexPolicy({ relPath: '项目A/说明.md', fileExt: 'md' }, designSpace, rules, ragIgnore)
    expect(pDefault.level).toBe('meta_only')
    expect(pDefault.matchedRuleSource).toBe('space_default')

    // 目录规则 + 同优先级最长前缀胜出 + 小 priority 胜出
    const pStd = resolveIndexPolicy({ relPath: '规范库/GB50016.pdf', fileExt: 'pdf' }, designSpace, rules, ragIgnore)
    expect(pStd.level).toBe('full_rag')
    expect(pStd.allowOcr).toBe(true)
    expect(pStd.allowEmbed).toBe(true)
    expect(pStd.contextNote).toBe('国家规范库')
    expect(pStd.matchedRuleSource).toBe('space_rule')

    const pObs = resolveIndexPolicy({ relPath: '规范库/作废/old.pdf', fileExt: 'pdf' }, designSpace, rules, ragIgnore)
    expect(pObs.level).toBe('meta_only')
    expect(pObs.matchedRuleSource).toBe('space_rule')

    const pSpecial = resolveIndexPolicy({ relPath: '规范库/作废/特批/keep.pdf', fileExt: 'pdf' }, designSpace, rules, ragIgnore)
    expect(pSpecial.level).toBe('text_only')
    expect(pSpecial.allowEmbed).toBe(false)

    // .ragignore 降级 L1 且高于空间默认 L3
    const finSpace = { ingestMode: 'both', indexMode: 'full_rag', allowCloudOcr: 1, autoPromoteByTag: 1, allowImageOcr: 1 }
    const pRagIgn = resolveIndexPolicy({ relPath: '过程稿/合同草稿.pdf', fileExt: 'pdf' }, finSpace, rules, ragIgnore)
    expect(pRagIgn.level).toBe('meta_only')
    expect(pRagIgn.matchedRuleSource).toBe('ragignore')

    // 单文件手动覆写高于 .ragignore
    const pOvr = resolveIndexPolicy(
      { relPath: '过程稿/重要票据.jpg', fileExt: 'jpg', indexLevelOverride: 'full_rag' },
      designSpace,
      rules,
      ragIgnore,
    )
    expect(pOvr.level).toBe('full_rag')
    expect(pOvr.allowOcr).toBe(true)
    expect(pOvr.allowImageOcr).toBe(true)
    expect(pOvr.matchedRuleSource).toBe('file_override')
  })

  it('L2 text_only 不再隐式自动升档；L3 统一识字开关同时覆盖 PDF 与图片；不支持格式降级 L1', () => {
    const bizSpace = { ingestMode: 'both', indexMode: 'text_only', allowCloudOcr: 1, autoPromoteByTag: 0, allowImageOcr: 0 }
    const designSpace = { ingestMode: 'kb_only', indexMode: 'meta_only', allowCloudOcr: 1, autoPromoteByTag: 0, allowImageOcr: 0 }

    // L2 空间即使命中合同标签也保持 L2，不隐式升档 L3 或自动入账
    const pContract = resolveIndexPolicy({ relPath: '2026/某客户项目合同.pdf', fileExt: 'pdf' }, bizSpace, [])
    expect(pContract.level).toBe('text_only')
    expect(pContract.allowEmbed).toBe(false)
    expect(pContract.allowLedgerExtract).toBe(false)
    expect(pContract.matchedRuleSource).toBe('space_default')

    const pNotes = resolveIndexPolicy({ relPath: '2026/周会纪要.md', fileExt: 'md' }, bizSpace, [])
    expect(pNotes.level).toBe('text_only')
    expect(pNotes.allowOcr).toBe(false)
    expect(pNotes.allowEmbed).toBe(false)
    expect(pNotes.allowLedgerExtract).toBe(false)

    // 设计部渲染图 -> L1；L3 空间关闭统一识字开关 (allowCloudOcr=0) -> 降级 L1
    const pImgDesign = resolveIndexPolicy({ relPath: '效果图/大厅.jpg', fileExt: 'jpg' }, designSpace, [])
    expect(pImgDesign.level).toBe('meta_only')
    const pImgNoFlag = resolveIndexPolicy(
      { relPath: '发票/扫描.png', fileExt: 'png' },
      { ingestMode: 'kb_only', indexMode: 'full_rag', allowCloudOcr: 0, autoPromoteByTag: 0, allowImageOcr: 0 },
      [],
    )
    expect(pImgNoFlag.level).toBe('meta_only')

    // L3 空间开启统一识字开关 (allowCloudOcr=1) -> 同时允许扫描 PDF 与图片 OCR，不再受 ingest_mode 门控
    const pImgFin = resolveIndexPolicy(
      { relPath: '发票/扫描.png', fileExt: 'png' },
      { ingestMode: 'kb_only', indexMode: 'full_rag', allowCloudOcr: 1, autoPromoteByTag: 0, allowImageOcr: 0 },
      [],
    )
    expect(pImgFin.level).toBe('full_rag')
    expect(pImgFin.allowOcr).toBe(true)
    expect(pImgFin.allowImageOcr).toBe(true)
    expect(pImgFin.allowLedgerExtract).toBe(true)

    // Node 不支持的格式一律回落 L1
    for (const ext of ['tif', 'tiff', 'bmp', 'xlsb', 'ofd']) {
      const p = resolveIndexPolicy(
        { relPath: `archive/file.${ext}`, fileExt: ext },
        { ingestMode: 'both', indexMode: 'full_rag', allowCloudOcr: 1, autoPromoteByTag: 0, allowImageOcr: 1 },
        [],
      )
      expect(p.level).toBe('meta_only')
    }
  })

  it('toWorkerExcludeGlobs 正确转换正向规则，遇到 ! 反选则安全回退空数组', () => {
    const pos = {
      rootDir: '/tmp',
      sourcePath: '/tmp/.vaultignore',
      rules: parseIgnoreRulesText('temp_exports/\n*.cache\n/secret_dir/\n'),
    }
    const globs = toWorkerExcludeGlobs(pos)
    expect(globs).toContain('**/temp_exports')
    expect(globs).toContain('**/temp_exports/**')
    expect(globs).toContain('**/*.cache')
    expect(globs).toContain('secret_dir')
    expect(globs).toContain('secret_dir/**')

    const withNeg = {
      rootDir: '/tmp',
      sourcePath: '/tmp/.vaultignore',
      rules: parseIgnoreRulesText('logs/\n!logs/keep.log\n'),
    }
    expect(toWorkerExcludeGlobs(withNeg)).toEqual([])
  })
})

describe('Phase 1 · 存量迁移与扫描端到端验证', () => {
  it('老库迁移按部门回填 mount_spaces.index_mode 与 indexed_files.parse_status', () => {
    const db = new Database(':memory:')
    try {
      // 先模拟老表结构（不含 index_mode / parse_status）
      db.exec(`
        CREATE TABLE mount_spaces (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          host_mount_path TEXT NOT NULL DEFAULT '',
          lan_path_prefix TEXT NOT NULL DEFAULT '',
          ingest_mode TEXT NOT NULL DEFAULT 'kb_only',
          inbox_hints TEXT NOT NULL DEFAULT '',
          allow_cloud_ocr INTEGER NOT NULL DEFAULT 1,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_scan_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE indexed_files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          space_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          archive_parent TEXT NOT NULL DEFAULT '',
          file_ext TEXT NOT NULL,
          mtime_ms INTEGER NOT NULL,
          file_size INTEGER NOT NULL,
          content_hash TEXT NOT NULL DEFAULT '',
          ocr_pages_used INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'indexed',
          error_msg TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL,
          UNIQUE(space_id, rel_path)
        );
      `)
      const now = Date.now()
      db.prepare(`INSERT INTO mount_spaces (code,name,created_at) VALUES ('fin','财务部票据',?)`).run(now)
      db.prepare(`INSERT INTO mount_spaces (code,name,created_at) VALUES ('des','设计部成果',?)`).run(now)
      db.prepare(`INSERT INTO mount_spaces (code,name,created_at) VALUES ('biz','业务部资料',?)`).run(now)
      db.prepare(`INSERT INTO indexed_files (space_id,rel_path,file_ext,mtime_ms,file_size,status,updated_at) VALUES (1,'a.pdf','pdf',1,10,'ocr_capped',?)`).run(now)
      db.prepare(`INSERT INTO indexed_files (space_id,rel_path,file_ext,mtime_ms,file_size,status,updated_at) VALUES (2,'b.dwg','dwg',1,10,'skipped',?)`).run(now)

      initSchema(db, now)

      const fin = db.prepare(`SELECT index_mode, allow_image_ocr FROM mount_spaces WHERE code='fin'`).get() as any
      const des = db.prepare(`SELECT index_mode, auto_promote_by_tag, allow_image_ocr FROM mount_spaces WHERE code='des'`).get() as any
      const biz = db.prepare(`SELECT index_mode, auto_promote_by_tag, allow_image_ocr FROM mount_spaces WHERE code='biz'`).get() as any
      expect(fin).toEqual({ index_mode: 'full_rag', allow_image_ocr: 1 })
      expect(des).toEqual({ index_mode: 'meta_only', auto_promote_by_tag: 0, allow_image_ocr: 0 })
      expect(biz).toEqual({ index_mode: 'text_only', auto_promote_by_tag: 1, allow_image_ocr: 0 })

      const fA = db.prepare(`SELECT parse_status, effective_index_level FROM indexed_files WHERE rel_path='a.pdf'`).get() as any
      const fB = db.prepare(`SELECT parse_status, effective_index_level FROM indexed_files WHERE rel_path='b.dwg'`).get() as any
      expect(fA).toEqual({ parse_status: 'ocr_capped', effective_index_level: 'full_rag' })
      expect(fB).toEqual({ parse_status: 'meta_only', effective_index_level: 'meta_only' })
    } finally {
      db.close()
    }
  })

  it('设计部空间默认 L1 不入 kb_documents；规则晋升 规范库/** -> L3 后仅该子目录触发 Embedding', async () => {
    const dir = makeTempDir('tv-p1-design-')
    const stdDir = trackDir(join(dir, '规范库'))
    trackFile(join(dir, '平面图.dwg'), 'DWG-BIN')
    trackFile(join(dir, '渲染图.jpg'), Buffer.alloc(1024, 0xff))
    trackFile(join(dir, '过程笔记.md'), '# 过程草稿\n无需进向量库')
    trackFile(join(stdDir, 'GB50016.md'), '# 建筑设计防火规范\n耐火等级一级。')
    // 确认 loadIgnoreRules / loadRagIgnoreRules 正常工作
    expect(loadIgnoreRules(dir).rules.length).toBeGreaterThan(0)
    expect(loadRagIgnoreRules(dir).rules.length).toBe(0)

    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const info = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES ('design', '设计部', ?, '', 'kb_only', '', 1, 1, 0, ?, 'meta_only', 0, 0)`,
        )
        .run(dir, now)
      const spaceId = Number(info.lastInsertRowid)
      const embed = vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3, 0.4]))
      const vision = vi.fn(async () => 'ocr text')
      const onLedgerCandidate = vi.fn(async () => ({ skipped: false }))

      await scanSpace(db, spaceId, {
        parserOptions: { embed, vision, embedModel: 'test-embed' },
        onLedgerCandidate,
      })

      expect(db.prepare(`SELECT COUNT(*) AS c FROM indexed_files WHERE space_id=?`).get(spaceId)).toEqual({ c: 4 })
      expect(db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE space_id=?`).get(spaceId)).toEqual({ c: 0 })
      expect(embed).not.toHaveBeenCalled()
      expect(vision).not.toHaveBeenCalled()
      expect(onLedgerCandidate).not.toHaveBeenCalled()

      // 新增规则：规范库/** -> full_rag，标记 pending 并重扫
      db.prepare(
        `INSERT INTO space_index_rules (space_id, path_pattern, target_level, allow_ocr, allow_ledger, context_note, priority, enabled, updated_at)
         VALUES (?, '规范库/**', 'full_rag', 1, 0, '国家规范', 100, 1, ?)`,
      ).run(spaceId, now)
      db.prepare(`UPDATE indexed_files SET parse_status='pending' WHERE space_id=? AND index_level_override IS NULL`).run(spaceId)

      await scanSpace(db, spaceId, {
        parserOptions: { embed, vision, embedModel: 'test-embed' },
        onLedgerCandidate,
      })

      const docs = db.prepare(`SELECT source_path FROM kb_documents WHERE space_id=?`).all(spaceId) as Array<{ source_path: string }>
      expect(docs.map((d) => d.source_path)).toEqual(['规范库/GB50016.md'])
      expect(embed).toHaveBeenCalledTimes(1)
      expect(vision).not.toHaveBeenCalled()

      const rows = db.prepare(`SELECT rel_path, effective_index_level, parse_status FROM indexed_files WHERE space_id=?`).all(spaceId) as any[]
      const byPath = new Map(rows.map((r) => [r.rel_path, r]))
      expect(byPath.get('平面图.dwg')?.effective_index_level).toBe('meta_only')
      expect(byPath.get('渲染图.jpg')?.effective_index_level).toBe('meta_only')
      expect(byPath.get('过程笔记.md')?.effective_index_level).toBe('meta_only')
      expect(byPath.get('规范库/GB50016.md')?.effective_index_level).toBe('full_rag')
      expect(byPath.get('规范库/GB50016.md')?.parse_status).toBe('indexed_l3')
    } finally {
      db.close()
      cleanupTracked()
    }
  })

  it('.ragignore 命中文件保留 L1 可搜但不入 kb_documents；非白名单标签不触发台账 LLM', async () => {
    const dir = makeTempDir('tv-p1-ragign-')
    const draftDir = trackDir(join(dir, 'drafts'))
    trackFile(join(dir, '.ragignore'), 'drafts/\n')
    trackFile(join(draftDir, '草稿合同.md'), '# 草稿合同\n不进 RAG')
    trackFile(join(dir, '会议纪要.md'), '# 周会\n普通讨论')
    trackFile(join(dir, '2026项目合同.md'), '# 销售合同\n甲方：测试公司\n金额：10000')

    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const info = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES ('fin', '财务综合', ?, '', 'both', 'contract', 1, 1, 0, ?, 'full_rag', 1, 1)`,
        )
        .run(dir, now)
      const spaceId = Number(info.lastInsertRowid)
      const embed = vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3, 0.4]))
      const onLedgerCandidate = vi.fn(async () => ({ skipped: false }))

      await scanSpace(db, spaceId, {
        parserOptions: { embed, embedModel: 'test-embed' },
        onLedgerCandidate,
      })

      const docs = (db.prepare(`SELECT source_path FROM kb_documents WHERE space_id=? ORDER BY source_path`).all(spaceId) as Array<{ source_path: string }>).map((r) => r.source_path)
      expect(docs).toEqual(['2026项目合同.md', '会议纪要.md'])
      // 仅命中 contracts 白名单标签的合同调用 onLedgerCandidate
      expect(onLedgerCandidate).toHaveBeenCalledTimes(1)
      expect((onLedgerCandidate.mock.calls[0] as any)[0].relPath).toBe('2026项目合同.md')

      // search_files 工具可命中 L1 drafts/草稿合同.md 且零向量依赖
      const user = { id: 1, username: 'admin', is_admin: 1, can_view_finance: 1, can_manage_kb: 1 } as any
      const res = await executeTool(db, user, 'search_files', { query: '草稿合同', ext: 'md' })
      expect(res.ok).toBe(true)
      expect((res.data as any).files.some((f: any) => f.relPath === 'drafts/草稿合同.md')).toBe(true)
    } finally {
      db.close()
      cleanupTracked()
    }
  })

  it('HTTP API：PATCH /api/spaces/:id、规则 CRUD/preview 与单文件 override-level 闭环', async () => {
    const dataDir = makeTempDir('tv-p1-data-')
    const mountDir = makeTempDir('tv-p1-mount-')
    trackFile(join(mountDir, 'readme.md'), '# 测试文档\n用于单文件升档 L3。')
    const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
    const secretKey = Buffer.alloc(32, 7)
    const now = Date.now()
    db.prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('admin', '管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
    ).run(hashPassword('Pass123!'), now)
    db.prepare(`INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES ('tok-p1', 1, ?, ?)`).run(now + 3600_000, now)
    const spInfo = db
      .prepare(
        `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
         VALUES ('des', '设计测试', ?, '', 'kb_only', '', 1, 1, 0, ?, 'meta_only', 0, 0)`,
      )
      .run(mountDir, now)
    const spaceId = Number(spInfo.lastInsertRowid)
    const started = await startServer({ db, dataDir, secretKey }, 0)
    const headers = { 'Content-Type': 'application/json', Cookie: 'tv_session=tok-p1' }

    try {
      // 1) PATCH 更新 index_mode
      const patchRes = await fetch(`${started.url}/api/spaces/${spaceId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ index_mode: 'meta_only', auto_promote_by_tag: 0, allow_image_ocr: 0 }),
      })
      expect(patchRes.status).toBe(200)
      const patchJson = (await patchRes.json()) as any
      expect(patchJson.data.index_mode).toBe('meta_only')

      // 2) 新增目录规则 + preview
      const ruleRes = await fetch(`${started.url}/api/spaces/${spaceId}/rules`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path_pattern: '规范库/**', target_level: 'full_rag', allow_ocr: 1, context_note: '重点规范' }),
      })
      expect(ruleRes.status).toBe(200)
      const ruleJson = (await ruleRes.json()) as any
      const ruleId = Number(ruleJson.data.id)

      const prevRes = await fetch(`${started.url}/api/spaces/${spaceId}/rules/preview`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ relPath: '规范库/GB1234.pdf' }),
      })
      const prevJson = (await prevRes.json()) as any
      expect(prevJson.data.policy.level).toBe('full_rag')
      expect(prevJson.data.policy.contextNote).toBe('重点规范')

      // 3) 扫盘 -> readme.md 初始为 L1
      await scanSpace(db, spaceId)
      const fileRow = db.prepare(`SELECT id, effective_index_level FROM indexed_files WHERE space_id=? AND rel_path='readme.md'`).get(spaceId) as any
      expect(fileRow.effective_index_level).toBe('meta_only')

      // 4) 单文件 override-level 升档 L3 -> 入 kb_documents
      const ovrRes = await fetch(`${started.url}/api/spaces/${spaceId}/files/${fileRow.id}/override-level`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ level: 'full_rag', reindex: true }),
      })
      expect(ovrRes.status).toBe(200)
      const ovrJson = (await ovrRes.json()) as any
      expect(ovrJson.data.effective_index_level).toBe('full_rag')
      expect(ovrJson.data.parse_status).toBe('indexed_l3')
      expect(db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE space_id=?`).get(spaceId)).toEqual({ c: 1 })

      // 5) 删除规则
      const delRes = await fetch(`${started.url}/api/spaces/${spaceId}/rules/${ruleId}`, {
        method: 'DELETE',
        headers,
      })
      expect(delRes.status).toBe(200)
    } finally {
      await new Promise<void>((r) => started.server.close(() => r()))
      db.close()
      try {
        unlinkSync(join(dataDir, 'teamvault.sqlite'))
        unlinkSync(join(dataDir, 'teamvault.sqlite-wal'))
        unlinkSync(join(dataDir, 'teamvault.sqlite-shm'))
      } catch {
        /* ignore */
      }
      cleanupTracked()
    }
  })
})
