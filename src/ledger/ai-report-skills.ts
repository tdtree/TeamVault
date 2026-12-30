// 可挂载、可版本化、可由人工纠偏自适应迭代的 AI 分析技能（SKILL.md 形态）与纠偏反馈 DAO
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAccessibleDepartmentIds, isDefaultMemberUser, resolveRealInsideRoot, type AuthUser } from '../auth/permissions.js'
import { sha1Short } from '../ai/report-digest.js'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'

export interface ReportSkillRow {
  id: number
  code: string
  name: string
  scope: string
  description: string
  trigger_hints: string
  skill_md: string
  target_schema_json: string
  target_schema: unknown[]
  version: number
  origin: 'builtin' | 'manual' | 'ai_evolved'
  enabled: boolean
  hit_count: number
  correction_count: number
  updated_by: string
  created_at: number
  updated_at: number
}

export interface ReportSkillVersionRow {
  id: number
  skill_id: number
  version: number
  skill_md: string
  target_schema_json: string
  change_summary: string
  source: 'seed' | 'manual' | 'ai_feedback_iteration' | 'rollback'
  edited_by: string
  created_at: number
}

export interface ReportFeedbackRow {
  id: number
  target_type: 'row' | 'doc_class' | 'board' | 'skill'
  board_id: number | null
  row_id: number | null
  doc_id: number | null
  skill_id: number | null
  before_json: string
  after_json: string
  before: Record<string, unknown>
  after: Record<string, unknown>
  note: string
  status: 'open' | 'distilled' | 'dismissed'
  distilled_skill_id: number | null
  created_by: string
  created_at: number
  resolved_at: number
}

export const SKILL_ITERATION_HEADING = '## 纠偏经验与迭代规则'

const STARTER_SKILLS: Array<{
  code: string
  name: string
  description: string
  trigger_hints: string
  skill_md: string
  target_schema: Array<{ key: string; label: string; type: string }>
}> = [
  {
    code: 'adaptive_table_discovery',
    name: '通用台账发现与自适应建表',
    description: '面向任意行业与目录结构，自动发现文档主题并设计高密度决策报表结构',
    trigger_hints: '所有挂载文档、未知新业务类型、跨部门综合汇总、台账、清单、记录',
    skill_md: `# 通用台账发现与自适应建表技能

## 规划原则
- 根据语料真实分布自主命名板块与报表，禁止硬套固定行业模板。
- 每张报表控制在 6–10 个核心决策列，至少指定 1 个实体归并键（entity_key_field），便于多份文档持续追踪同一事项并沉淀时间线。
- 数值列标注 agg（sum / avg / count）供系统精确汇总，严禁由模型心算总计。
- 忽略纯空白、重复草稿与无业务价值的说明页。

## 抽取纪律
- 所有金额、日期、百分比、编号必须逐字来自原文，找不到填 null。
- 长文本（名称/摘要/条款）保留区分性后缀（如期数、批次、补充协议号）。
- 若同一实体出现后续补充/修订/变更文档，使用相同 entity_key 并写入 timeline_event。`,
    target_schema: [],
  },
  {
    code: 'contract_and_funds_skill',
    name: '合同资金与往来票据核对',
    description: '识别主/分包合同、付款节点、开票受票、回款与保证金/保函/押金等资金事项（按实际文档挂载生效）',
    trigger_hints: '合同、协议、报价、发票、进项票、受票、回款、付款节点、保证金、保函、押金、结算',
    skill_md: `# 合同资金与往来票据核对技能

## 抽取要点
- 明确区分甲方（客户/发包方）、乙方（我方/受托方）与第三方分包/供应商，严禁混淆。
- 合同金额、已开票、已收款、分包受票、保证金/质保金金额分别提取，标注含税/不含税信息（若原文注明）。
- 保证金/保函类文档重点抽取：保证金类型、缴纳金额、收款单位、缴纳日期、预计退回日期/退回条件、是否已退回。
- 遇到正式合同、发票、收款、保证金单据，同时输出 financial_draft_candidates 供草稿箱合规核对。

## 风险提示
- 关注超期未收款节点、已付未受票（分包缺票）、超期未退回保证金。`,
    target_schema: [
      { key: 'title', label: '事项/合同名称', type: 'text' },
      { key: 'counterparty', label: '对方主体', type: 'text' },
      { key: 'amount', label: '涉及金额', type: 'money' },
      { key: 'status', label: '当前状态', type: 'status' },
      { key: 'due_date', label: '关键日期', type: 'date' },
    ],
  },
  {
    code: 'project_timeline_skill',
    name: '项目持续跟进与变更时间线',
    description: '追踪项目/事务的概况、关键要求、历次变更、参与人员/协作方与当前进度',
    trigger_hints: '项目概况、任务书、需求、变更、签证、洽商、会议纪要、排期、人员安排、分包、进度、验收',
    skill_md: `# 项目持续跟进与变更时间线技能

## 归并原则
- 同一项目/事务的所有文档（立项、要求、多次变更、周报、纪要、分包安排）必须归并到同一 entity_key。
- 每次新增变更/纪要/进展文档，都在 timeline_event 记录日期、变化摘要与工期/成本影响，避免覆盖历史记录。

## 抽取要点
- 项目概况：精炼总结范围、规模、目标。
- 关键要求：甲方/需求方明确提出的技术、工期、质量或交付红线。
- 人员与分包：列出内部负责人与外部分包/协作单位及各自职责。
- 进度：优先取最新日期文档中的阶段与百分比，不猜测。`,
    target_schema: [
      { key: 'project_name', label: '项目/事项名称', type: 'text' },
      { key: 'owner', label: '负责人/团队', type: 'text' },
      { key: 'progress_pct', label: '当前进度', type: 'percent' },
      { key: 'overview', label: '概况与目标', type: 'long_text' },
      { key: 'latest_update', label: '最新动态/变更', type: 'long_text' },
    ],
  },
  {
    code: 'risk_and_action_skill',
    name: '风险隐患与整改待办闭环',
    description: '识别文档中的问题、投诉、审计发现、安全/质量隐患、违约风险及整改责任与期限',
    trigger_hints: '风险、隐患、问题、整改、投诉、索赔、违约、逾期、处罚、审计、复查、待办、纪要、决议',
    skill_md: `# 风险隐患与整改待办闭环技能

## 抽取要点
- 提取具体风险/问题描述、等级（高/中/低）、责任部门或责任人、整改措施、截止期限与闭环状态。
- 对已逾期或缺失明确责任人的事项在摘要中重点标红提示。
- 保留原文关键条款或检查记录作为 evidence_quote。`,
    target_schema: [
      { key: 'issue_title', label: '风险/事项', type: 'text' },
      { key: 'severity', label: '等级', type: 'badge' },
      { key: 'owner', label: '责任人/单位', type: 'text' },
      { key: 'due_date', label: '整改期限', type: 'date' },
      { key: 'status', label: '闭环状态', type: 'status' },
      { key: 'action_plan', label: '整改措施', type: 'long_text' },
    ],
  },
]

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function slugifySkillCode(raw: string): string {
  const clean = String(raw ?? '').trim().toLowerCase()
  const ascii = clean.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (ascii && ascii.length >= 3) return ascii.slice(0, 48)
  return `skill_${sha1Short(clean || String(Date.now()), 8)}`
}

function hydrateSkill(row: any): ReportSkillRow {
  return {
    id: Number(row.id),
    code: String(row.code),
    name: String(row.name),
    scope: String(row.scope || 'global'),
    description: String(row.description || ''),
    trigger_hints: String(row.trigger_hints || ''),
    skill_md: String(row.skill_md || ''),
    target_schema_json: String(row.target_schema_json || '[]'),
    target_schema: safeJson<unknown[]>(row.target_schema_json, []),
    version: Number(row.version ?? 1),
    origin: row.origin,
    enabled: Number(row.enabled ?? 1) === 1,
    hit_count: Number(row.hit_count ?? 0),
    correction_count: Number(row.correction_count ?? 0),
    updated_by: String(row.updated_by || 'system'),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  }
}

function hydrateFeedback(row: any): ReportFeedbackRow {
  return {
    id: Number(row.id),
    target_type: row.target_type,
    board_id: row.board_id === null || row.board_id === undefined ? null : Number(row.board_id),
    row_id: row.row_id === null || row.row_id === undefined ? null : Number(row.row_id),
    doc_id: row.doc_id === null || row.doc_id === undefined ? null : Number(row.doc_id),
    skill_id: row.skill_id === null || row.skill_id === undefined ? null : Number(row.skill_id),
    before_json: String(row.before_json || '{}'),
    after_json: String(row.after_json || '{}'),
    before: safeJson<Record<string, unknown>>(row.before_json, {}),
    after: safeJson<Record<string, unknown>>(row.after_json, {}),
    note: String(row.note || ''),
    status: row.status,
    distilled_skill_id:
      row.distilled_skill_id === null || row.distilled_skill_id === undefined
        ? null
        : Number(row.distilled_skill_id),
    created_by: String(row.created_by || 'system'),
    created_at: Number(row.created_at ?? 0),
    resolved_at: Number(row.resolved_at ?? 0),
  }
}

/** 幂等预置 4 个通用可迭代起始技能（不覆盖用户已编辑版本） */
export function ensureDefaultReportSkills(db: Db, now: number = Date.now()): void {
  const ins = db.prepare(
    `INSERT OR IGNORE INTO ai_report_skills (
       code, name, scope, description, trigger_hints, skill_md, target_schema_json,
       version, origin, enabled, hit_count, correction_count, updated_by, created_at, updated_at
     ) VALUES (?, ?, 'global', ?, ?, ?, ?, 1, 'builtin', 1, 0, 0, 'system', ?, ?)`,
  )
  const insVer = db.prepare(
    `INSERT INTO ai_report_skill_versions (
       skill_id, version, skill_md, target_schema_json, change_summary, source, edited_by, created_at
     ) VALUES (?, 1, ?, ?, '预置起始技能', 'seed', 'system', ?)`,
  )
  for (const s of STARTER_SKILLS) {
    const schemaJson = JSON.stringify(s.target_schema)
    const info = ins.run(s.code, s.name, s.description, s.trigger_hints, s.skill_md, schemaJson, now, now)
    if (info.changes > 0) {
      insVer.run(Number(info.lastInsertRowid), s.skill_md, schemaJson, now)
    }
  }
}

export function listReportSkills(db: Db, opts: { onlyEnabled?: boolean } = {}): ReportSkillRow[] {
  ensureDefaultReportSkills(db)
  const sql = opts.onlyEnabled
    ? `SELECT * FROM ai_report_skills WHERE enabled = 1 ORDER BY origin ASC, updated_at DESC, id ASC`
    : `SELECT * FROM ai_report_skills ORDER BY enabled DESC, origin ASC, updated_at DESC, id ASC`
  return (db.prepare(sql).all() as any[]).map(hydrateSkill)
}

export function canAccessReportSkill(
  db: Db,
  user: AuthUser,
  skill: ReportSkillRow,
  opts?: { allowedDepts?: Set<number>; boardDeptMap?: Map<string, number | null> },
): boolean {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  if (isAdmin) return true
  if (!skill.enabled) return false
  const scope = String(skill.scope || 'global').trim() || 'global'
  if (scope === 'global') return true
  const allowedDepts = opts?.allowedDepts ?? new Set<number>(getAccessibleDepartmentIds(db, user))
  if (scope.startsWith('dept:')) {
    const deptId = Number(scope.slice(5).trim())
    return Number.isInteger(deptId) && deptId > 0 && allowedDepts.has(deptId)
  }
  if (scope.startsWith('board:')) {
    const code = scope.slice(6).trim()
    if (!code) return false
    let deptId: number | null | undefined
    if (opts?.boardDeptMap) {
      if (!opts.boardDeptMap.has(code)) return false
      deptId = opts.boardDeptMap.get(code)
    } else {
      const b = db
        .prepare(`SELECT department_id FROM ai_report_boards WHERE code = ? AND status = 'active' LIMIT 1`)
        .get(code) as { department_id?: number | null } | undefined
      if (!b) return false
      deptId = b.department_id === null || b.department_id === undefined ? null : Number(b.department_id)
    }
    return !deptId || allowedDepts.has(deptId)
  }
  // 未知自定义范围默认拒绝（最小权限）
  return false
}

export function listAuthorizedReportSkills(
  db: Db,
  user: AuthUser,
  opts: { onlyEnabled?: boolean } = {},
): ReportSkillRow[] {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  if (isAdmin) return listReportSkills(db, opts)
  const skills = listReportSkills(db, { onlyEnabled: true })
  const allowedDepts = new Set<number>(getAccessibleDepartmentIds(db, user))
  const activeBoards = db
    .prepare(`SELECT code, department_id FROM ai_report_boards WHERE status = 'active'`)
    .all() as Array<{ code: string; department_id: number | null }>
  const boardDeptMap = new Map<string, number | null>()
  for (const b of activeBoards) {
    boardDeptMap.set(
      String(b.code),
      b.department_id === null || b.department_id === undefined ? null : Number(b.department_id),
    )
  }
  return skills
    .filter((s) => canAccessReportSkill(db, user, s, { allowedDepts, boardDeptMap }))
    .map((s) => ({
      ...s,
      updated_by: s.origin === 'builtin' ? 'system' : '管理员',
    }))
}

export function getReportSkillById(db: Db, id: number): ReportSkillRow | null {
  ensureDefaultReportSkills(db)
  const row = db.prepare(`SELECT * FROM ai_report_skills WHERE id = ?`).get(id) as any
  return row ? hydrateSkill(row) : null
}

export function getReportSkillByCode(db: Db, code: string): ReportSkillRow | null {
  ensureDefaultReportSkills(db)
  const row = db.prepare(`SELECT * FROM ai_report_skills WHERE code = ?`).get(code) as any
  return row ? hydrateSkill(row) : null
}

export function computeSkillsHash(skills: ReportSkillRow[]): string {
  const sig = skills
    .map((s) => `${s.code}@v${s.version}:${sha1Short(s.skill_md, 8)}`)
    .sort()
    .join('|')
  return sha1Short(sig, 12)
}

function writeSkillFileSafe(dataDir: string | undefined, skill: ReportSkillRow): void {
  if (!dataDir) return
  try {
    const baseDir = join(dataDir, 'report-skills')
    mkdirSync(baseDir, { recursive: true })
    const safeCode = slugifySkillCode(skill.code)
    const skillDir = join(baseDir, safeCode)
    mkdirSync(skillDir, { recursive: true })
    const target = resolveRealInsideRoot(baseDir, `${safeCode}/SKILL.md`)
    const md = [
      '---',
      `code: ${skill.code}`,
      `name: ${skill.name}`,
      `version: ${skill.version}`,
      `scope: ${skill.scope}`,
      `enabled: ${skill.enabled ? 'true' : 'false'}`,
      `trigger_hints: ${skill.trigger_hints}`,
      '---',
      '',
      skill.skill_md.trim(),
      '',
    ].join('\n')
    writeFileSync(target, md, 'utf8')
  } catch {
    /* 磁盘镜像写入失败不影响数据库主存储 */
  }
}

export function readSkillMarkdownFile(dataDir: string, code: string): string | null {
  try {
    const baseDir = join(dataDir, 'report-skills')
    if (!existsSync(baseDir)) return null
    const safeCode = slugifySkillCode(code)
    const target = resolveRealInsideRoot(baseDir, `${safeCode}/SKILL.md`)
    if (!existsSync(target)) return null
    return readFileSync(target, 'utf8')
  } catch {
    return null
  }
}

export function createReportSkill(
  db: Db,
  input: {
    code?: string
    name: string
    scope?: string
    description?: string
    trigger_hints?: string
    skill_md: string
    target_schema?: unknown[]
    origin?: 'builtin' | 'manual' | 'ai_evolved'
    enabled?: boolean
  },
  username: string,
  opts: { dataDir?: string; now?: number; changeSummary?: string; source?: 'seed' | 'manual' | 'ai_feedback_iteration' } = {},
): ReportSkillRow {
  ensureDefaultReportSkills(db, opts.now)
  const name = String(input.name ?? '').trim()
  if (!name) throw new Error('技能名称不能为空')
  const skillMd = String(input.skill_md ?? '').trim()
  if (!skillMd) throw new Error('技能规则内容（SKILL.md）不能为空')
  const now = opts.now ?? Date.now()
  let code = input.code ? slugifySkillCode(input.code) : slugifySkillCode(name)
  if (db.prepare(`SELECT 1 FROM ai_report_skills WHERE code = ?`).get(code)) {
    code = `${code}_${sha1Short(String(now), 4)}`
  }
  const schemaJson = JSON.stringify(Array.isArray(input.target_schema) ? input.target_schema : [])
  const info = db
    .prepare(
      `INSERT INTO ai_report_skills (
         code, name, scope, description, trigger_hints, skill_md, target_schema_json,
         version, origin, enabled, hit_count, correction_count, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, ?)`,
    )
    .run(
      code,
      name,
      String(input.scope ?? 'global').trim() || 'global',
      String(input.description ?? '').trim(),
      String(input.trigger_hints ?? '').trim(),
      skillMd,
      schemaJson,
      input.origin ?? 'manual',
      input.enabled === false ? 0 : 1,
      username,
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  db.prepare(
    `INSERT INTO ai_report_skill_versions (
       skill_id, version, skill_md, target_schema_json, change_summary, source, edited_by, created_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    skillMd,
    schemaJson,
    opts.changeSummary || '创建挂载技能',
    opts.source ?? 'manual',
    username,
    now,
  )
  const created = getReportSkillById(db, id)!
  writeSkillFileSafe(opts.dataDir, created)
  writeAuditLog(db, {
    username,
    action: 'create_report_skill',
    target_type: 'ai_report_skill',
    target_id: id,
    summary: `挂载分析技能：${created.name}（${created.code}）`,
  }, now)
  return created
}

export function updateReportSkill(
  db: Db,
  id: number,
  patch: {
    name?: string
    scope?: string
    description?: string
    trigger_hints?: string
    skill_md?: string
    target_schema?: unknown[]
    enabled?: boolean
    change_summary?: string
  },
  username: string,
  opts: { dataDir?: string; now?: number; source?: 'manual' | 'ai_feedback_iteration' | 'rollback' } = {},
): ReportSkillRow | null {
  const existing = getReportSkillById(db, id)
  if (!existing) return null
  const now = opts.now ?? Date.now()
  const name = patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name
  const scope = patch.scope !== undefined ? String(patch.scope).trim() || 'global' : existing.scope
  const description = patch.description !== undefined ? String(patch.description).trim() : existing.description
  const triggerHints = patch.trigger_hints !== undefined ? String(patch.trigger_hints).trim() : existing.trigger_hints
  const skillMd = patch.skill_md !== undefined ? String(patch.skill_md).trim() : existing.skill_md
  const schemaJson =
    patch.target_schema !== undefined ? JSON.stringify(Array.isArray(patch.target_schema) ? patch.target_schema : []) : existing.target_schema_json
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0)
  const contentChanged = skillMd !== existing.skill_md || schemaJson !== existing.target_schema_json
  const nextVer = contentChanged ? existing.version + 1 : existing.version
  const nextOrigin =
    opts.source === 'ai_feedback_iteration' ? 'ai_evolved' : existing.origin

  db.prepare(
    `UPDATE ai_report_skills
     SET name = ?, scope = ?, description = ?, trigger_hints = ?, skill_md = ?,
         target_schema_json = ?, version = ?, origin = ?, enabled = ?, updated_by = ?, updated_at = ?
     WHERE id = ?`,
  ).run(name, scope, description, triggerHints, skillMd, schemaJson, nextVer, nextOrigin, enabled, username, now, id)

  if (contentChanged) {
    db.prepare(
      `INSERT INTO ai_report_skill_versions (
         skill_id, version, skill_md, target_schema_json, change_summary, source, edited_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      nextVer,
      skillMd,
      schemaJson,
      patch.change_summary || (opts.source === 'ai_feedback_iteration' ? '基于人工纠偏自动迭代' : '手动编辑技能规则'),
      opts.source ?? 'manual',
      username,
      now,
    )
  }
  const updated = getReportSkillById(db, id)!
  writeSkillFileSafe(opts.dataDir, updated)
  writeAuditLog(db, {
    username,
    action: opts.source === 'ai_feedback_iteration' ? 'evolve_report_skill' : 'update_report_skill',
    target_type: 'ai_report_skill',
    target_id: id,
    summary: `更新分析技能 ${updated.name} v${updated.version}：${patch.change_summary || (enabled ? '已挂载' : '已停用')}`,
  }, now)
  return updated
}

export function deleteReportSkill(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = getReportSkillById(db, id)
  if (!existing) return false
  db.prepare(`DELETE FROM ai_report_skills WHERE id = ?`).run(id)
  writeAuditLog(db, {
    username,
    action: 'delete_report_skill',
    target_type: 'ai_report_skill',
    target_id: id,
    summary: `删除分析技能：${existing.name}`,
  }, now)
  return true
}

export function listReportSkillVersions(db: Db, skillId: number): ReportSkillVersionRow[] {
  return db
    .prepare(`SELECT * FROM ai_report_skill_versions WHERE skill_id = ? ORDER BY version DESC, id DESC LIMIT 50`)
    .all(skillId) as ReportSkillVersionRow[]
}

export function rollbackReportSkill(
  db: Db,
  skillId: number,
  targetVersion: number,
  username: string,
  opts: { dataDir?: string; now?: number } = {},
): ReportSkillRow | null {
  const verRow = db
    .prepare(`SELECT * FROM ai_report_skill_versions WHERE skill_id = ? AND version = ? ORDER BY id DESC LIMIT 1`)
    .get(skillId, targetVersion) as ReportSkillVersionRow | undefined
  if (!verRow) return null
  return updateReportSkill(
    db,
    skillId,
    {
      skill_md: verRow.skill_md,
      target_schema: safeJson<unknown[]>(verRow.target_schema_json, []),
      change_summary: `回滚至 v${targetVersion}`,
    },
    username,
    { ...opts, source: 'rollback' },
  )
}

export function resolveMountedSkillsForBoard(
  db: Db,
  board: { code: string; department_id?: number | null; mounted_skill_codes?: string[] },
): ReportSkillRow[] {
  const all = listReportSkills(db, { onlyEnabled: true })
  const explicit = new Set((board.mounted_skill_codes ?? []).map((s) => String(s).trim()).filter(Boolean))
  const boardScope = `board:${board.code}`
  const deptScope = board.department_id ? `dept:${board.department_id}` : ''
  return all.filter((s) => {
    if (explicit.has(s.code)) return true
    if (s.scope === boardScope) return true
    if (deptScope && s.scope === deptScope) return true
    if (explicit.size === 0 && s.scope === 'global' && s.code === 'adaptive_table_discovery') return true
    return false
  })
}

export function bumpSkillHits(db: Db, codes: string[]): void {
  if (!codes.length) return
  const stmt = db.prepare(`UPDATE ai_report_skills SET hit_count = hit_count + 1 WHERE code = ?`)
  for (const code of Array.from(new Set(codes))) {
    try {
      stmt.run(code)
    } catch {
      /* ignore */
    }
  }
}

// ==================== 人工纠偏反馈记录 ====================

export function recordReportCorrection(
  db: Db,
  input: {
    target_type: 'row' | 'doc_class' | 'board' | 'skill'
    board_id?: number | null
    row_id?: number | null
    doc_id?: number | null
    skill_id?: number | null
    before?: Record<string, unknown>
    after?: Record<string, unknown>
    note: string
    created_by: string
  },
  now: number = Date.now(),
): ReportFeedbackRow {
  const note = String(input.note ?? '').trim() || '人工纠偏'
  const info = db
    .prepare(
      `INSERT INTO ai_report_feedback (
         target_type, board_id, row_id, doc_id, skill_id, before_json, after_json,
         note, status, created_by, created_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 0)`,
    )
    .run(
      input.target_type,
      input.board_id ?? null,
      input.row_id ?? null,
      input.doc_id ?? null,
      input.skill_id ?? null,
      JSON.stringify(input.before ?? {}),
      JSON.stringify(input.after ?? {}),
      note,
      input.created_by,
      now,
    )
  if (input.skill_id) {
    try {
      db.prepare(`UPDATE ai_report_skills SET correction_count = correction_count + 1 WHERE id = ?`).run(input.skill_id)
    } catch {
      /* ignore */
    }
  }
  const row = db.prepare(`SELECT * FROM ai_report_feedback WHERE id = ?`).get(Number(info.lastInsertRowid)) as any
  return hydrateFeedback(row)
}

export function listReportFeedback(
  db: Db,
  opts: { status?: 'open' | 'distilled' | 'dismissed'; boardId?: number; skillId?: number; limit?: number } = {},
): ReportFeedbackRow[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (opts.status) {
    where.push(`status = ?`)
    params.push(opts.status)
  }
  if (opts.boardId) {
    where.push(`board_id = ?`)
    params.push(opts.boardId)
  }
  if (opts.skillId) {
    where.push(`skill_id = ?`)
    params.push(opts.skillId)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 80)))
  const rows = db
    .prepare(`SELECT * FROM ai_report_feedback ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as any[]
  return rows.map(hydrateFeedback)
}

export function markFeedbackDistilled(
  db: Db,
  ids: number[],
  distilledSkillId: number,
  now: number = Date.now(),
): void {
  if (!ids.length) return
  const stmt = db.prepare(
    `UPDATE ai_report_feedback SET status = 'distilled', distilled_skill_id = ?, resolved_at = ? WHERE id = ?`,
  )
  for (const id of ids) stmt.run(distilledSkillId, now, id)
}
