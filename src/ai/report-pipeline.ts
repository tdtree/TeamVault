// 自适应 4 阶段 AI 报表编排引擎 + 可挂载 Skills 纠偏迭代引擎
import {
  getAccessibleDepartmentIds,
  getSpaceScope,
  isDefaultMemberUser,
  type AuthUser,
} from '../auth/permissions.js'
import { listDepartmentsForUser } from '../departments/service.js'
import {
  bumpSkillHits,
  computeSkillsHash,
  createReportSkill,
  ensureDefaultReportSkills,
  getReportSkillById,
  listReportFeedback,
  listReportSkills,
  markFeedbackDistilled,
  resolveMountedSkillsForBoard,
  updateReportSkill,
  type ReportSkillRow,
} from '../ledger/ai-report-skills.js'
import {
  computeBoardAggregations,
  computeCatalogHash,
  getAiReportBoardById,
  listAiReportBoards,
  normalizeColumns,
  upsertAiReportBoard,
  upsertReportRowWithTimeline,
  type AiBoardColumn,
  type AiReportBoardRow,
  type AiReportRowItem,
  type AiTimelineEvent,
} from '../ledger/ai-reports.js'
import type { Db } from '../ledger/db.js'
import { writeAuditLog } from '../ledger/db.js'
import { confirmDraft, createDraft } from '../ledger/drafts.js'
import { exportAiLedgerWorkbooks, isAiAutoCommitEnabled } from '../ledger/ai-ledger-export.js'
import { validateDraft } from './draft-validator.js'
import { todayDateString } from '../ledger/queries.js'
import type { LlmClient } from './llm-client.js'
import { callLlmJson, recordAiCallLog, resolveConfiguredLlm } from './llm-json.js'
import {
  buildCorpusProfile,
  buildDocDigest,
  extractDocSourceRef,
  sha1Short,
  sliceDocForExtraction,
  verifyExtractedEvidence,
  type DigestableDoc,
  type EvidenceEntry,
} from './report-digest.js'

export interface AiPipelineOptions {
  mode?: 'plan' | 'classify' | 'extract' | 'summarize' | 'full' | 'ask_board'
  instruction?: string
  boardId?: number
  spaceId?: number
  maxDocs?: number
  allowFinancialDrafts?: boolean
  forceReclassify?: boolean
  forceExtract?: boolean
  llm?: LlmClient | null
  secretKey?: Buffer | null
  fetchImpl?: typeof fetch
  dataDir?: string
  today?: string
}

export interface AiPipelineStats {
  totalDocs: number
  cachedDocs: number
  classifiedDocs: number
  skippedNoiseDocs: number
  extractedPairs: number
  cachedPairs: number
  upsertedRows: number
  createdRows: number
  draftsCreated: number
  boardsCreated: number
  boardsUpdated: number
  skillsCreated: number
  summarizedBoards: number
  briefingUpdated: boolean
  unverifiedRows: number
  llmCalls: number
  promptTokens: number
  completionTokens: number
}

function emptyStats(totalDocs = 0): AiPipelineStats {
  return {
    totalDocs,
    cachedDocs: 0,
    classifiedDocs: 0,
    skippedNoiseDocs: 0,
    extractedPairs: 0,
    cachedPairs: 0,
    upsertedRows: 0,
    createdRows: 0,
    draftsCreated: 0,
    boardsCreated: 0,
    boardsUpdated: 0,
    skillsCreated: 0,
    summarizedBoards: 0,
    briefingUpdated: false,
    unverifiedRows: 0,
    llmCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
  }
}

function loadAuthorizedDocs(
  db: Db,
  user: AuthUser,
  opts: { spaceId?: number; maxDocs?: number },
): DigestableDoc[] {
  const allowedSpaces = getSpaceScope(db, user)
  const targetSpaces =
    opts.spaceId && Number.isInteger(opts.spaceId) && opts.spaceId > 0
      ? allowedSpaces.filter((id) => id === opts.spaceId)
      : allowedSpaces
  if (targetSpaces.length === 0) return []
  const ph = targetSpaces.map(() => '?').join(',')
  const cap = Math.max(1, Math.min(250, Math.floor(opts.maxDocs ?? 80)))
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const allowedDepts = new Set<number>(getAccessibleDepartmentIds(db, user))
  const rows = db
    .prepare(
      `SELECT d.id, d.space_id, s.name AS space_name, d.department_id, d.title, d.category,
              d.source_path, f.rel_path AS rel_path, d.file_mtime_date, d.content_md, d.content_hash
       FROM kb_documents d
       JOIN mount_spaces s ON s.id = d.space_id
       LEFT JOIN indexed_files f ON f.id = d.indexed_file_id
       WHERE d.enabled = 1 AND length(d.content_md) > 10 AND d.space_id IN (${ph})
       ORDER BY d.updated_at DESC, d.id DESC
       LIMIT ?`,
    )
    .all(...targetSpaces, cap) as DigestableDoc[]
  return rows.filter((r) => isAdmin || !r.department_id || allowedDepts.has(Number(r.department_id)))
}

function startRun(db: Db, mode: string, instruction: string, username: string): number {
  const now = Date.now()
  const info = db
    .prepare(
      `INSERT INTO ai_report_runs (mode, instruction, status, stage, stats_json, started_by, started_at)
       VALUES (?, ?, 'running', 'profiling', '{}', ?, ?)`,
    )
    .run(mode, instruction.slice(0, 500), username, now)
  return Number(info.lastInsertRowid)
}

function updateRun(
  db: Db,
  runId: number,
  patch: { status?: string; stage?: string; stats?: AiPipelineStats; planNotes?: string; errorMsg?: string; finished?: boolean },
): void {
  const cur = db.prepare(`SELECT status, stage, stats_json, plan_notes, error_msg, finished_at FROM ai_report_runs WHERE id = ?`).get(runId) as any
  if (!cur) return
  db.prepare(
    `UPDATE ai_report_runs
     SET status = ?, stage = ?, stats_json = ?, plan_notes = ?, error_msg = ?, finished_at = ?
     WHERE id = ?`,
  ).run(
    patch.status ?? cur.status,
    patch.stage ?? cur.stage,
    patch.stats ? JSON.stringify(patch.stats) : cur.stats_json,
    patch.planNotes !== undefined ? patch.planNotes.slice(0, 2000) : cur.plan_notes,
    patch.errorMsg !== undefined ? patch.errorMsg.slice(0, 500) : cur.error_msg,
    patch.finished ? Date.now() : Number(cur.finished_at ?? 0),
    runId,
  )
}

function recordUsage(stats: AiPipelineStats, r: { promptTokens: number; completionTokens: number }): void {
  stats.llmCalls++
  stats.promptTokens += r.promptTokens
  stats.completionTokens += r.completionTokens
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

// ==================== Stage 1: 自适应报表蓝图规划 ====================

interface PlanOutput {
  plan_notes: string
  boards: Array<{
    code: string
    name: string
    sector_group: string
    department_code?: string
    description: string
    doc_hints: string
    entity_key_field: string
    extract_prompt: string
    mounted_skill_codes: string[]
    builtin_link?: string
    columns: AiBoardColumn[]
  }>
  new_skills?: Array<{
    code: string
    name: string
    description: string
    trigger_hints: string
    skill_md: string
  }>
}

function validatePlanOutput(parsed: unknown, singleFocus: boolean): { ok: true; value: PlanOutput } | { ok: false; error: string } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '顶层必须是 JSON 对象' }
  }
  const obj = parsed as Record<string, any>
  if (!Array.isArray(obj.boards) || obj.boards.length === 0) {
    return { ok: false, error: 'boards 必须为非空数组' }
  }
  const boards: PlanOutput['boards'] = []
  for (const b of obj.boards.slice(0, singleFocus ? 3 : 8)) {
    if (!b || typeof b !== 'object') continue
    const name = asText(b.name).slice(0, 40)
    const cols = normalizeColumns(b.columns)
    if (!name || cols.length < 2) continue
    boards.push({
      code: asText(b.code) || name,
      name,
      sector_group: asText(b.sector_group) || '综合业务',
      department_code: asText(b.department_code) || undefined,
      description: asText(b.description),
      doc_hints: asText(b.doc_hints) || name,
      entity_key_field: asText(b.entity_key_field) || cols[0].key,
      extract_prompt: asText(b.extract_prompt) || `围绕「${name}」准确提取结构化字段与原文依据。`,
      mounted_skill_codes: Array.isArray(b.mounted_skill_codes)
        ? b.mounted_skill_codes.map((x: unknown) => asText(x)).filter(Boolean)
        : [],
      builtin_link: asText(b.builtin_link) || '',
      columns: cols,
    })
  }
  if (boards.length === 0) {
    return { ok: false, error: '没有包含至少 2 个有效列的报表定义' }
  }
  const newSkills: NonNullable<PlanOutput['new_skills']> = []
  if (Array.isArray(obj.new_skills)) {
    for (const s of obj.new_skills.slice(0, 3)) {
      if (!s || typeof s !== 'object') continue
      const name = asText(s.name)
      const md = asText(s.skill_md)
      if (!name || !md) continue
      newSkills.push({
        code: asText(s.code) || name,
        name,
        description: asText(s.description),
        trigger_hints: asText(s.trigger_hints) || name,
        skill_md: md,
      })
    }
  }
  return {
    ok: true,
    value: {
      plan_notes: asText(obj.plan_notes) || `已规划 ${boards.length} 张在线决策报表`,
      boards,
      new_skills: newSkills.length ? newSkills : undefined,
    },
  }
}

async function runStagePlan(
  db: Db,
  user: AuthUser,
  docs: DigestableDoc[],
  skills: ReportSkillRow[],
  runId: number,
  stats: AiPipelineStats,
  opts: AiPipelineOptions,
): Promise<{ boards: AiReportBoardRow[]; planNotes: string }> {
  updateRun(db, runId, { stage: 'planning' })
  const profile = buildCorpusProfile(docs, 40)
  const existingBoards = listAiReportBoards(db)
  const depts = listDepartmentsForUser(db, user)
  const singleFocus = opts.mode === 'ask_board' && Boolean(opts.instruction?.trim())

  const deptText = depts.length
    ? depts.map((d) => `${d.code}（${d.name}）`).join('、')
    : '无预设部门'
  const skillText = skills
    .map((s) => `- ${s.code}｜${s.name}：${s.description}（触发线索：${s.trigger_hints}）`)
    .join('\n')
  const existText = existingBoards.length
    ? existingBoards
        .map((b) => `- ${b.code}｜${b.name}（板块:${b.sector_group}，列:${b.columns.map((c) => c.key).join(',')}，触发:${b.doc_hints}）`)
        .join('\n')
    : '（当前尚无 AI 规划报表）'

  const sysPrompt = `你是企业知识库与决策报表首席架构师。请根据真实挂载文档画像、团队部门与已挂载技能，自主规划高密度、可在线实时决策的业务板块报表。
严格规则：
1. 只输出一个合法 JSON 对象，禁止 Markdown 代码块与多余解释。
2. 禁止硬套固定行业模板！如果文档里主要是招投标、质检整改、采购供应链、会议纪要、研发需求、法务合规、人事行政等，就按真实主题建表；只有确实出现合同资金/项目跟进类文档时才建相关表。
3. ${singleFocus ? '本次为用户定向需求：请重点规划 1–2 张最契合用户指令的新表（或增量升级已有表），保留原有无关报表。' : '请规划 3–5 张最核心、彼此正交的高价值决策报表。'}
4. 若某张已有报表的主题相同，请直接复用其 code 进行增量优化，避免重复建表导致数据分裂。
5. 每张表 5–8 个核心列，column.type 仅限：text|long_text|money|date|percent|status|badge|count|list|link_ref；column.agg 仅限：sum|avg|count|max|none；务必指定一个适合多文档归并时间线的 entity_key_field。extract_prompt 保持精炼（≤80字）。
6. 每张表挂载最相关的 mounted_skill_codes（只能选现有技能 code 或本次 new_skills 里的 code）。new_skills 非必要不输出（最多 1 个且 skill_md ≤300 字）。
JSON 格式：
{"plan_notes":"规划思路简述","boards":[{"code":"english_slug","name":"简洁中文表名","sector_group":"板块/部门分组名","department_code":"可选匹配部门code","description":"该表解决什么决策问题","doc_hints":"适用文档特征","entity_key_field":"归并列key","extract_prompt":"精准抽取指令","mounted_skill_codes":["skill_code"],"builtin_link":"","columns":[{"key":"col_key","label":"中文列名","type":"text","agg":"none","primary":true,"filterable":false}]}],"new_skills":[{"code":"optional_slug","name":"新技能名","description":"用途","trigger_hints":"触发关键词","skill_md":"# 技能名称\\n\\n## 抽取要点\\n- ..."}]}`

  const userPrompt = [
    `团队已有部门：${deptText}`,
    `已挂载可用技能：\n${skillText || '无'}`,
    `现有 AI 报表：\n${existText}`,
    opts.instruction?.trim() ? `【用户定向指令（最高优先级）】\n${opts.instruction.trim()}` : '【模式】请根据下列语料分布全自动自主规划。',
    '',
    profile.promptText,
  ].join('\n\n')

  const res = await callLlmJson<PlanOutput>({
    db,
    llm: opts.llm,
    secretKey: opts.secretKey,
    fetchImpl: opts.fetchImpl,
    nodeKey: 'report_planner',
    purpose: singleFocus ? 'ask_board_plan' : 'auto_plan_boards',
    runId,
    maxTokens: 8192,
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userPrompt },
    ],
    validate: (p) => validatePlanOutput(p, singleFocus),
  })
  recordUsage(stats, res)

  // 自动创建 LLM 建议的新技能
  if (res.value.new_skills?.length) {
    for (const ns of res.value.new_skills) {
      if (!db.prepare(`SELECT 1 FROM ai_report_skills WHERE code = ?`).get(ns.code)) {
        createReportSkill(
          db,
          { ...ns, origin: 'ai_evolved', enabled: true },
          user.username,
          { dataDir: opts.dataDir, changeSummary: '规划报表时由 AI 自动提炼挂载', source: 'ai_feedback_iteration' },
        )
        stats.skillsCreated++
      }
    }
  }

  const deptByCode = new Map(depts.map((d) => [d.code.toLowerCase(), d.id]))
  const touchedBoards: AiReportBoardRow[] = []
  res.value.boards.forEach((b, idx) => {
    const deptId = b.department_code ? (deptByCode.get(b.department_code.toLowerCase()) ?? null) : null
    const saved = upsertAiReportBoard(
      db,
      {
        code: b.code,
        name: b.name,
        sector_group: b.sector_group,
        department_id: deptId,
        description: b.description,
        doc_hints: b.doc_hints,
        columns: b.columns,
        entity_key_field: b.entity_key_field,
        extract_prompt: b.extract_prompt,
        mounted_skill_codes: b.mounted_skill_codes,
        builtin_link: b.builtin_link || '',
        sort_order: singleFocus ? 10 : (idx + 1) * 10,
        origin: opts.instruction?.trim() ? 'ai_prompt' : 'ai_auto',
      },
      user.username,
    )
    if (saved.created) stats.boardsCreated++
    else stats.boardsUpdated++
    touchedBoards.push(saved.board)
  })

  updateRun(db, runId, { planNotes: res.value.plan_notes })
  return { boards: touchedBoards, planNotes: res.value.plan_notes }
}

// ==================== Stage 2: 增量多标签文档分类路由 ====================

interface ClassifyItem {
  doc_id: number
  boards: string[]
  skills: string[]
  suggested_dept: string
  doc_type: string
  importance: 'high' | 'normal' | 'low'
  needs_deep_extract: boolean
  digest: string
  reason: string
}

async function runStageClassify(
  db: Db,
  docs: DigestableDoc[],
  boards: AiReportBoardRow[],
  skills: ReportSkillRow[],
  runId: number,
  stats: AiPipelineStats,
  opts: AiPipelineOptions,
): Promise<Map<number, { boards: string[]; skills: string[]; needsDeep: boolean }>> {
  updateRun(db, runId, { stage: 'classifying' })
  const outMap = new Map<number, { boards: string[]; skills: string[]; needsDeep: boolean }>()
  if (docs.length === 0 || boards.length === 0) return outMap

  const catalogHash = computeCatalogHash(boards, skills)
  const validBoardCodes = new Set(boards.map((b) => b.code))
  const validSkillCodes = new Set(skills.map((s) => s.code))
  const existingStmt = db.prepare(
    `SELECT content_hash, catalog_hash, matched_board_codes_json, matched_skill_codes_json, needs_deep_extract, source
     FROM ai_doc_classifications WHERE doc_id = ?`,
  )
  const toClassify: DigestableDoc[] = []

  for (const doc of docs) {
    const cur = existingStmt.get(doc.id) as any
    // 人工纠偏过的分类（且文档未变）绝不被自动重分类覆盖
    const keepManual = cur && cur.source === 'manual' && cur.content_hash === doc.content_hash
    const cacheHit = !opts.forceReclassify && cur && cur.content_hash === doc.content_hash && cur.catalog_hash === catalogHash
    if (keepManual || cacheHit) {
      stats.cachedDocs++
      recordAiCallLog(db, {
        runId,
        nodeKey: 'batch_ingest',
        purpose: 'classify_cache_hit',
        cacheHit: true,
        status: 'ok',
        docId: doc.id,
      })
      const bCodes = safeJson<string[]>(cur.matched_board_codes_json, []).filter((c) => validBoardCodes.has(c))
      const sCodes = safeJson<string[]>(cur.matched_skill_codes_json, []).filter((c) => validSkillCodes.has(c))
      outMap.set(doc.id, { boards: bCodes, skills: sCodes, needsDeep: Number(cur.needs_deep_extract ?? 1) === 1 })
      continue
    }
    toClassify.push(doc)
  }

  const upsertCls = db.prepare(
    `INSERT INTO ai_doc_classifications (
       doc_id, content_hash, catalog_hash, space_id, department_id,
       matched_board_codes_json, matched_skill_codes_json, suggested_dept_name,
       doc_type, importance, needs_deep_extract, digest_md, reason, source, classified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?)
     ON CONFLICT(doc_id) DO UPDATE SET
       content_hash = excluded.content_hash,
       catalog_hash = excluded.catalog_hash,
       space_id = excluded.space_id,
       department_id = excluded.department_id,
       matched_board_codes_json = excluded.matched_board_codes_json,
       matched_skill_codes_json = excluded.matched_skill_codes_json,
       suggested_dept_name = excluded.suggested_dept_name,
       doc_type = excluded.doc_type,
       importance = excluded.importance,
       needs_deep_extract = excluded.needs_deep_extract,
       digest_md = excluded.digest_md,
       reason = excluded.reason,
       source = 'ai',
       classified_at = excluded.classified_at`,
  )

  const boardCatalogText = boards
    .map((b) => `- ${b.code}｜${b.name}（板块:${b.sector_group}；匹配提示:${b.doc_hints}）`)
    .join('\n')
  const skillCatalogText = skills
    .map((s) => `- ${s.code}｜${s.name}（触发:${s.trigger_hints}）`)
    .join('\n')

  // 每批 10 篇文档摘要一次性快速路由（最小思考档位 + 省 80%+ Token）
  const BATCH_SIZE = 10
  for (let i = 0; i < toClassify.length; i += BATCH_SIZE) {
    const batch = toClassify.slice(i, i + BATCH_SIZE)
    const digests = batch.map((d) => buildDocDigest(d, 180))
    const sys = `你是企业文档精准分类路由器。请把每篇文档指纹按多标签路由到最相关的报表与挂载技能。
规则：
1. 只输出一个合法 JSON 对象：{"items":[{"doc_id":123,"boards":["board_code"],"skills":["skill_code"],"suggested_dept":"建议归属部门","doc_type":"简洁文档类型","importance":"high|normal|low","needs_deep_extract":true,"digest":"一句话摘要","reason":"路由依据"}]}
2. boards 只能从给定报表 code 中选（允许 0–3 个）；skills 只能从给定技能 code 中选。
3. 对无实质业务信息的空白页、纯目录说明、废稿，设 needs_deep_extract=false、boards=[]。`
    const usr = `可选报表：\n${boardCatalogText}\n\n可选技能：\n${skillCatalogText}\n\n待分类文档指纹（共 ${batch.length} 篇）：\n${digests.map((x) => x.text).join('\n')}`

    const res = await callLlmJson<{ items: ClassifyItem[] }>({
      db,
      llm: opts.llm,
      secretKey: opts.secretKey,
      fetchImpl: opts.fetchImpl,
      nodeKey: 'batch_ingest',
      purpose: 'classify_docs_batch',
      runId,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: usr },
      ],
      validate: (parsed) => {
        const arr = (parsed as any)?.items
        if (!Array.isArray(arr)) return { ok: false, error: 'items 必须是数组' }
        return {
          ok: true,
          value: {
            items: arr
              .filter((x: any) => x && Number.isInteger(Number(x.doc_id)))
              .map((x: any) => ({
                doc_id: Number(x.doc_id),
                boards: (Array.isArray(x.boards) ? x.boards : []).map((c: unknown) => asText(c)).filter((c: string) => validBoardCodes.has(c)),
                skills: (Array.isArray(x.skills) ? x.skills : []).map((c: unknown) => asText(c)).filter((c: string) => validSkillCodes.has(c)),
                suggested_dept: asText(x.suggested_dept),
                doc_type: asText(x.doc_type) || '业务文档',
                importance: (['high', 'normal', 'low'].includes(asText(x.importance)) ? asText(x.importance) : 'normal') as 'high' | 'normal' | 'low',
                needs_deep_extract: x.needs_deep_extract !== false && Array.isArray(x.boards) && x.boards.length > 0,
                digest: asText(x.digest),
                reason: asText(x.reason),
              })),
          },
        }
      },
    })
    recordUsage(stats, res)

    const now = Date.now()
    const itemById = new Map(res.value.items.map((it) => [it.doc_id, it]))
    for (const doc of batch) {
      const it = itemById.get(doc.id)
      const matchedBoards = it?.boards ?? []
      const matchedSkills = it?.skills ?? []
      const needsDeep = Boolean(it?.needs_deep_extract && matchedBoards.length > 0)
      upsertCls.run(
        doc.id,
        doc.content_hash,
        catalogHash,
        doc.space_id,
        doc.department_id ?? null,
        JSON.stringify(matchedBoards),
        JSON.stringify(matchedSkills),
        it?.suggested_dept ?? '',
        it?.doc_type ?? '业务文档',
        it?.importance ?? 'normal',
        needsDeep ? 1 : 0,
        it?.digest ?? '',
        it?.reason ?? '',
        now,
      )
      stats.classifiedDocs++
      if (!needsDeep) stats.skippedNoiseDocs++
      outMap.set(doc.id, { boards: matchedBoards, skills: matchedSkills, needsDeep })
    }
  }
  return outMap
}

// ==================== Stage 3: 技能驱动结构化精准抽取 + 证据核验 + 实体归并 ====================

interface ExtractOutput {
  skip_reason?: string
  rows: Array<{
    entity_key: string
    data: Record<string, unknown>
    timeline_event?: AiTimelineEvent | null
    evidence: EvidenceEntry[]
    confidence: number
  }>
  financial_draft_candidates?: Array<{
    record_type:
      | 'contract'
      | 'invoice'
      | 'payment'
      | 'quote'
      | 'deposit'
      | 'subcontract'
      | 'bank_flow'
      | 'branch_fee'
      | 'registered_staff'
      | 'company_cert'
    summary: string
    fields: Record<string, unknown>
    confidence?: number
  }>
}

const FIN_DRAFT_TYPES = new Set([
  'contract',
  'invoice',
  'payment',
  'quote',
  'deposit',
  'subcontract',
  'bank_flow',
  'branch_fee',
  'registered_staff',
  'company_cert',
])

async function runStageExtract(
  db: Db,
  user: AuthUser,
  docs: DigestableDoc[],
  boards: AiReportBoardRow[],
  clsMap: Map<number, { boards: string[]; skills: string[]; needsDeep: boolean }>,
  runId: number,
  stats: AiPipelineStats,
  opts: AiPipelineOptions,
): Promise<Set<number>> {
  updateRun(db, runId, { stage: 'extracting' })
  const affectedBoardIds = new Set<number>()
  const boardByCode = new Map(boards.map((b) => [b.code, b]))
  const allowFinDrafts = opts.allowFinancialDrafts !== false
  const docById = new Map(docs.map((d) => [d.id, d]))
  const stateGet = db.prepare(`SELECT content_hash, schema_hash, skill_hash FROM ai_doc_extract_state WHERE doc_id = ? AND board_id = ?`)
  const stateUpsert = db.prepare(
    `INSERT INTO ai_doc_extract_state (doc_id, board_id, content_hash, schema_hash, skill_hash, status, row_count, error_msg, extracted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id, board_id) DO UPDATE SET
       content_hash = excluded.content_hash,
       schema_hash = excluded.schema_hash,
       skill_hash = excluded.skill_hash,
       status = excluded.status,
       row_count = excluded.row_count,
       error_msg = excluded.error_msg,
       extracted_at = excluded.extracted_at`,
  )

  const pairs: Array<{ doc: DigestableDoc; board: AiReportBoardRow; docSkills: string[] }> = []
  for (const [docId, route] of clsMap.entries()) {
    if (!route.needsDeep) continue
    const doc = docById.get(docId)
    if (!doc) continue
    for (const code of route.boards) {
      const board = boardByCode.get(code)
      if (!board) continue
      pairs.push({ doc, board, docSkills: route.skills })
    }
  }

  for (const { doc, board, docSkills } of pairs) {
    const mergedSkillCodes = Array.from(new Set([...board.mounted_skill_codes, ...docSkills]))
    const mountedSkills = resolveMountedSkillsForBoard(db, {
      code: board.code,
      department_id: board.department_id,
      mounted_skill_codes: mergedSkillCodes,
    })
    const skillHash = computeSkillsHash(mountedSkills)
    const prev = stateGet.get(doc.id, board.id) as any
    if (
      !opts.forceExtract &&
      prev &&
      prev.content_hash === doc.content_hash &&
      prev.schema_hash === board.schema_hash &&
      prev.skill_hash === skillHash
    ) {
      stats.cachedPairs++
      recordAiCallLog(db, {
        runId,
        nodeKey: 'report_extract',
        purpose: 'extract_cache_hit',
        cacheHit: true,
        status: 'ok',
        boardId: board.id,
        docId: doc.id,
      })
      continue
    }

    const colMap: Record<string, string> = {}
    const colLines = board.columns.map((c) => {
      colMap[c.key] = c.type
      return `- ${c.key}（${c.label}，类型:${c.type}）`
    })
    const existingEntities = (db
      .prepare(`SELECT entity_key, row_data_json FROM ai_report_rows WHERE board_id = ? AND status != 'archived' ORDER BY updated_at DESC LIMIT 40`)
      .all(board.id) as Array<{ entity_key: string; row_data_json: string }>)
      .map((r) => {
        const d = safeJson<Record<string, unknown>>(r.row_data_json, {})
        const mainVal = String(d[board.entity_key_field] ?? d[board.columns[0]?.key] ?? r.entity_key)
        return `- ${r.entity_key} => ${mainVal}`
      })

    const skillBlock = mountedSkills
      .map((s) => `### 已挂载技能：${s.name}（v${s.version}）\n${s.skill_md.slice(0, 1800)}`)
      .join('\n\n')

    const sliceKeywords = [
      board.name,
      board.doc_hints,
      ...board.columns.map((c) => c.label),
      ...mountedSkills.map((s) => s.trigger_hints),
    ]
    const slicedText = sliceDocForExtraction(doc.content_md, sliceKeywords, 12000)
    const sourceRef = extractDocSourceRef(doc)

    const sys = `你是高精度企业报表信息抽取引擎。严格遵守以下纪律：
1. 只输出一个合法 JSON 对象，禁止 Markdown 代码块与额外文字。
2. 所有金额（纯数字）、百分比（纯数字）、日期（YYYY-MM-DD）、编号与名称必须逐字依据原文，严禁编造或心算；未提及字段填 null。
3. entity_key 必须用于同一项目/合同/供应商/事项的跨文档连续归并；优先复用上方「已有实体键」。
4. 每行必须提供 evidence 数组（从原文逐字截取 10–40 字短句作证据）。若本篇是对该实体的变更/更新/进展/复查，请填写 timeline_event。
5. 若本文同时包含可入账的正式财务单据（合同/发票/收款/报价/保证金/分包），可选输出 financial_draft_candidates（仅限原文事实齐全）。
${skillBlock ? `\n${skillBlock}\n` : ''}
JSON 格式：
{"skip_reason":"","rows":[{"entity_key":"归一化实体名","data":{},"timeline_event":{"date":"YYYY-MM-DD","summary":"简洁变更/进展摘要","delta_note":"影响","evidence_quote":"原文短句"},"evidence":[{"field":"字段key","quote":"原文逐字短句"}],"confidence":0.85}],"financial_draft_candidates":[]}`

    const usr = [
      `目标报表：${board.name}（${board.sector_group}）`,
      `报表抽取指令：${board.extract_prompt}`,
      `归并键字段：${board.entity_key_field}`,
      `字段定义：\n${colLines.join('\n')}`,
      existingEntities.length ? `已有实体键（如属同一事项请直接复用）：\n${existingEntities.join('\n')}` : '已有实体键：暂无',
      `来源文档：[#${doc.id}] ${doc.title}（路径：${doc.rel_path || doc.source_path}，修改日期：${doc.file_mtime_date || todayDateString()}）`,
      `--- 文档关键内容（已智能切片）---\n${slicedText}\n--- 内容结束 ---`,
    ].join('\n\n')

    try {
      const res = await callLlmJson<ExtractOutput>({
        db,
        llm: opts.llm,
        secretKey: opts.secretKey,
        fetchImpl: opts.fetchImpl,
        nodeKey: 'report_extract',
        purpose: 'extract_doc_board',
        runId,
        boardId: board.id,
        docId: doc.id,
        maxTokens: 4096,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: usr },
        ],
        validate: (parsed) => {
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, error: '输出必须是 JSON 对象' }
          }
          const o = parsed as Record<string, any>
          const rows = Array.isArray(o.rows) ? o.rows : []
          const cleanedRows = rows
            .filter((r: any) => r && typeof r === 'object' && r.data && typeof r.data === 'object')
            .slice(0, 20)
            .map((r: any) => ({
              entity_key: asText(r.entity_key) || asText(r.data[board.entity_key_field]) || doc.title,
              data: r.data as Record<string, unknown>,
              timeline_event: r.timeline_event && asText(r.timeline_event.summary)
                ? {
                    date: asText(r.timeline_event.date) || doc.file_mtime_date || todayDateString(),
                    doc_id: doc.id,
                    source_ref: sourceRef,
                    title: doc.title,
                    summary: asText(r.timeline_event.summary),
                    delta_note: asText(r.timeline_event.delta_note),
                    evidence_quote: asText(r.timeline_event.evidence_quote),
                  }
                : null,
              evidence: (Array.isArray(r.evidence) ? r.evidence : [])
                .filter((e: any) => e && asText(e.quote))
                .map((e: any) => ({
                  field: asText(e.field),
                  quote: asText(e.quote).slice(0, 160),
                  doc_id: doc.id,
                  source_ref: sourceRef,
                })),
              confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 0.75,
            }))
          return {
            ok: true,
            value: {
              skip_reason: asText(o.skip_reason),
              rows: cleanedRows,
              financial_draft_candidates: Array.isArray(o.financial_draft_candidates) ? o.financial_draft_candidates : [],
            },
          }
        },
      })
      recordUsage(stats, res)
      bumpSkillHits(db, mountedSkills.map((s) => s.code))
      stats.extractedPairs++

      let rowCount = 0
      for (const r of res.value.rows) {
        const ver = verifyExtractedEvidence(doc.content_md, r.data, colMap, r.evidence)
        if (ver.status === 'unverified') stats.unverifiedRows++
        const up = upsertReportRowWithTimeline(db, {
          boardId: board.id,
          entityKeyRaw: r.entity_key,
          data: r.data,
          timelineEvent: r.timeline_event,
          sourceDocId: doc.id,
          sourceRef,
          spaceId: doc.space_id,
          departmentId: board.department_id ?? doc.department_id ?? null,
          evidence: r.evidence,
          verificationStatus: ver.status,
          unverifiedFields: ver.unverifiedFields,
          confidence: r.confidence,
          schemaHash: board.schema_hash,
          contentHash: doc.content_hash,
        })
        rowCount++
        stats.upsertedRows++
        if (up.created) stats.createdRows++
        affectedBoardIds.add(board.id)
      }

      // 财务红线：敏感单据一律先校验后入 pending_drafts；仅显式开启 ai_auto_commit_ledger 且字段齐全无重复警告才经 confirmDraft 自动入账
      if (allowFinDrafts && res.value.financial_draft_candidates?.length) {
        const autoCommitOn = isAiAutoCommitEnabled(db)
        for (const cand of res.value.financial_draft_candidates.slice(0, 3)) {
          const rt = asText(cand?.record_type).toLowerCase()
          if (!FIN_DRAFT_TYPES.has(rt) || !cand?.fields || typeof cand.fields !== 'object') continue
          const existsDraft = db
            .prepare(`SELECT 1 FROM pending_drafts WHERE record_type = ? AND source_ref = ? AND source_ref != '' LIMIT 1`)
            .get(rt, sourceRef)
          if (existsDraft) continue
          try {
            const validated = validateDraft(
              rt,
              { ...(cand.fields as Record<string, any>), source_ref: sourceRef, file_hash: doc.content_hash },
              { today: opts.today },
            )
            const dr = createDraft(db, {
              source_origin: 'nas_auto',
              space_id: doc.space_id,
              source_ref: sourceRef,
              file_hash: doc.content_hash,
              record_type: rt as any,
              summary: asText(cand.summary) || `${doc.title}`,
              fields: { ...validated.fields, source_ref: sourceRef, file_hash: doc.content_hash },
              confidence: Number.isFinite(Number(cand.confidence)) ? Number(cand.confidence) : 0.75,
              created_by: user.username,
            })
            if (!dr.skipped && dr.draft) {
              stats.draftsCreated++
              const dupWarn = asText(dr.draft.duplicate_warning)
              if (autoCommitOn && validated.missing_fields.length === 0 && !dupWarn) {
                const committed = confirmDraft(db, Number(dr.draft.id), { username: 'ai_auto' })
                let exportOk = false
                if (opts.dataDir) {
                  try {
                    exportAiLedgerWorkbooks(db, opts.dataDir)
                    exportOk = true
                  } catch (expErr: any) {
                    try {
                      writeAuditLog(db, {
                        username: 'ai_auto',
                        action: 'ai_auto_export_failed',
                        target_type: 'ai_ledger',
                        target_id: dr.draft.id,
                        summary: `报表流水线自动入账导出 Excel 失败：${String(expErr?.message ?? expErr)}`,
                      })
                    } catch {
                      /* ignore audit failure */
                    }
                  }
                }
                try {
                  writeAuditLog(db, {
                    username: 'ai_auto',
                    action: 'ai_auto_commit',
                    target_type: 'pending_draft',
                    target_id: dr.draft.id,
                    summary: `AI 报表流水线自动入账：${rt} #${committed.record_id}`,
                    snapshot: {
                      record_type: rt,
                      source_origin: 'nas_auto',
                      committed_record_id: committed.record_id,
                      export_ok: exportOk,
                    },
                  })
                } catch {
                  /* ignore audit failure */
                }
              }
            }
          } catch (candErr: any) {
            try {
              writeAuditLog(db, {
                username: user.username,
                action: 'report_draft_error',
                target_type: 'pending_draft',
                target_id: doc.id,
                summary: `报表抽取生成草稿失败（${rt} / ${doc.title}）：${String(candErr?.message ?? candErr)}`,
                snapshot: { doc_id: doc.id, record_type: rt, source_ref: sourceRef },
              })
            } catch {
              /* ignore audit failure */
            }
          }
        }
      }

      stateUpsert.run(doc.id, board.id, doc.content_hash, board.schema_hash, skillHash, rowCount > 0 ? 'extracted' : 'skipped', rowCount, res.value.skip_reason || '', Date.now())
    } catch (err: any) {
      const em = String(err?.message ?? err)
      stateUpsert.run(doc.id, board.id, doc.content_hash, board.schema_hash, skillHash, 'failed', 0, em.slice(0, 200), Date.now())
      if (/routing_cooldown/i.test(em)) {
        throw new Error(`上游模型限流冷却中，已中止本轮剩余抽取：${em.slice(0, 140)}`)
      }
    }
  }
  return affectedBoardIds
}

// ==================== Stage 4: 基于确定性聚合的高管决策摘要 & 跨板块简报 ====================

async function runStageSummarize(
  db: Db,
  user: AuthUser,
  boards: AiReportBoardRow[],
  runId: number,
  stats: AiPipelineStats,
  opts: AiPipelineOptions,
): Promise<void> {
  updateRun(db, runId, { stage: 'summarizing' })
  const boardDigests: string[] = []
  let lastModel = ''

  for (const board of boards) {
    const rawRows = db
      .prepare(`SELECT * FROM ai_report_rows WHERE board_id = ? AND status != 'archived' ORDER BY updated_at DESC LIMIT 80`)
      .all(board.id) as any[]
    const rows: AiReportRowItem[] = rawRows.map((r) => ({
      ...r,
      row_data: safeJson<Record<string, unknown>>(r.row_data_json, {}),
      timeline: safeJson<AiTimelineEvent[]>(r.timeline_json, []),
      source_doc_ids: safeJson<number[]>(r.source_doc_ids_json, []),
      source_refs: safeJson<string[]>(r.source_refs_json, []),
      space_ids: safeJson<number[]>(r.space_ids_json, []),
      evidence: safeJson<any[]>(r.evidence_json, []),
      unverified_fields: safeJson<string[]>(r.unverified_fields_json, []),
      human_locked_fields: safeJson<string[]>(r.human_locked_fields_json, []),
    }))
    if (rows.length === 0) continue

    const inputHash = sha1Short(
      JSON.stringify({
        s: board.schema_hash,
        r: rows.map((r) => `${r.id}:${r.updated_at}:${r.verification_status}`),
      }),
      12,
    )
    if (board.summary_input_hash === inputHash && board.summary?.headline && opts.mode !== 'summarize') {
      boardDigests.push(`- 《${board.name}》(${rows.length}条)：${board.summary.headline}`)
      continue
    }

    const aggs = computeBoardAggregations(board, rows)
    const compactRows = rows.slice(0, 25).map((r) => {
      const fields = board.columns
        .slice(0, 7)
        .map((c) => `${c.label}=${r.row_data[c.key] ?? ''}`)
        .join(' | ')
      const latestEv = r.timeline[0] ? ` | 最新动态:${r.timeline[0].date} ${r.timeline[0].summary}` : ''
      const flag = r.verification_status === 'unverified' ? ' [待复核]' : ''
      return `[#${r.id}] ${fields}${latestEv}${flag}`
    })

    const sys = `你是企业高管决策简报分析助手。
强制规则：
1. 只输出一个合法 JSON 对象，禁止 Markdown 代码块与额外文字。
2. 所有合计/均值/数量必须逐字引用提供的「精确统计」，禁止自己心算！
3. 突出风险、异常、待复核项与下一步可执行动作，每条尽量关联对应行号 row_ids。
JSON 格式：{"headline":"一句话核心结论(<=36字)","summary_md":"2-4句精炼Markdown摘要","highlights":["亮点1"],"key_risks":[{"level":"high|medium|low","text":"风险描述","row_ids":[1]}],"action_items":[{"text":"建议动作","owner_hint":"责任角色","row_ids":[1]}]}`

    const usr = [
      `报表：《${board.name}》（板块：${board.sector_group}）`,
      `精确统计（系统已计算）：记录总数 ${aggs.rowCount}，已核验 ${aggs.verifiedCount}，待复核 ${aggs.needsReviewCount}，人工纠偏锁定 ${aggs.humanLockedCount}，累计变更时间线 ${aggs.timelineCount}。`,
      aggs.metrics.length ? `数值汇总：${aggs.metrics.map((m) => `${m.label}(${m.agg})=${m.value}`).join('，')}` : '',
      `优先样本行（共展示 ${compactRows.length}/${rows.length} 条）：\n${compactRows.join('\n')}`,
    ].filter(Boolean).join('\n\n')

    try {
      const res = await callLlmJson<any>({
        db,
        llm: opts.llm,
        secretKey: opts.secretKey,
        fetchImpl: opts.fetchImpl,
        nodeKey: 'report_summarize',
        purpose: 'summarize_board',
        runId,
        boardId: board.id,
        maxTokens: 3072,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: usr },
        ],
        validate: (p) => {
          if (!p || typeof p !== 'object' || !asText((p as any).headline)) {
            return { ok: false, error: '缺少 headline 字段' }
          }
          const o = p as Record<string, any>
          return {
            ok: true,
            value: {
              headline: asText(o.headline).slice(0, 80),
              summary_md: asText(o.summary_md),
              highlights: Array.isArray(o.highlights) ? o.highlights.map(asText).filter(Boolean).slice(0, 5) : [],
              key_risks: Array.isArray(o.key_risks) ? o.key_risks.slice(0, 6) : [],
              action_items: Array.isArray(o.action_items) ? o.action_items.slice(0, 6) : [],
            },
          }
        },
      })
      recordUsage(stats, res)
      if (res.model) lastModel = res.model
      const summary = { ...res.value, generated_at: Date.now(), based_on_count: rows.length, model_used: res.model }
      db.prepare(`UPDATE ai_report_boards SET summary_json = ?, summary_input_hash = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify(summary),
        inputHash,
        Date.now(),
        board.id,
      )
      stats.summarizedBoards++
      boardDigests.push(`- 《${board.name}》(${rows.length}条)：${summary.headline}${summary.key_risks.length ? `；风险${summary.key_risks.length}项` : ''}`)
    } catch (err: any) {
      const em = String(err?.message ?? err)
      if (/routing_cooldown/i.test(em)) {
        throw new Error(`上游模型限流冷却中，已中止本轮剩余摘要：${em.slice(0, 140)}`)
      }
      /* 单表摘要失败不阻断全局 */
    }
  }

  // 生成跨板块决策简报（仅在至少有 1 个报表有摘要数据时调用）
  if (boardDigests.length > 0) {
    const bHash = sha1Short(boardDigests.join('\n'), 12)
    const existBrief = db.prepare(`SELECT input_hash FROM ai_report_briefings WHERE scope_key = 'global'`).get() as any
    if (!existBrief || existBrief.input_hash !== bHash || opts.mode === 'summarize') {
      try {
        const res = await callLlmJson<any>({
          db,
          llm: opts.llm,
          secretKey: opts.secretKey,
          fetchImpl: opts.fetchImpl,
          nodeKey: 'report_summarize',
          purpose: 'cross_board_briefing',
          runId,
          maxTokens: 1600,
          messages: [
            {
              role: 'system',
              content: '你是企业经营决策参谋。基于各在线报表摘要生成跨板块一页纸简报。只输出合法 JSON：{"title":"简报标题","briefing_md":"精炼跨板块总览","priorities":[{"text":"最优先推进事项","board":"报表名"}],"risks":[{"level":"high|medium","text":"跨板块风险"}]}',
            },
            {
              role: 'user',
              content: `日期：${todayDateString()}\n各板块报表最新摘要：\n${boardDigests.join('\n')}`,
            },
          ],
          validate: (p) => {
            if (!p || typeof p !== 'object' || !asText((p as any).briefing_md)) {
              return { ok: false, error: '缺少 briefing_md' }
            }
            const o = p as Record<string, any>
            return {
              ok: true,
              value: {
                title: asText(o.title) || '全板块经营决策简报',
                briefing_md: asText(o.briefing_md),
                priorities: Array.isArray(o.priorities) ? o.priorities.slice(0, 6) : [],
                risks: Array.isArray(o.risks) ? o.risks.slice(0, 6) : [],
              },
            }
          },
        })
        recordUsage(stats, res)
        const now = Date.now()
        db.prepare(
          `INSERT INTO ai_report_briefings (scope_key, title, briefing_md, priorities_json, risks_json, input_hash, generated_by, model_used, created_at, updated_at)
           VALUES ('global', ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             title = excluded.title, briefing_md = excluded.briefing_md,
             priorities_json = excluded.priorities_json, risks_json = excluded.risks_json,
             input_hash = excluded.input_hash, generated_by = excluded.generated_by,
             model_used = excluded.model_used, updated_at = excluded.updated_at`,
        ).run(
          res.value.title,
          res.value.briefing_md,
          JSON.stringify(res.value.priorities),
          JSON.stringify(res.value.risks),
          bHash,
          user.username,
          res.model || lastModel,
          now,
          now,
        )
        stats.briefingUpdated = true
      } catch {
        /* ignore */
      }
    }
  }
}

// ==================== 主入口：4 阶段流水线编排 ====================

export async function runAiReportPipeline(
  db: Db,
  user: AuthUser,
  opts: AiPipelineOptions = {},
) {
  ensureDefaultReportSkills(db)
  const mode = opts.mode ?? 'full'
  const instruction = asText(opts.instruction)
  const { ready } = resolveConfiguredLlm(db, { llm: opts.llm, secretKey: opts.secretKey, fetchImpl: opts.fetchImpl })
  const runId = startRun(db, mode, instruction, user.username)
  const stats = emptyStats()

  if (!ready) {
    updateRun(db, runId, {
      status: 'skipped_no_llm',
      stage: 'done',
      stats,
      errorMsg: '尚未配置在线对话大模型，请先在「团队与设置 → 智能服务」配置 API 地址与密钥。',
      finished: true,
    })
    return { runId, status: 'skipped_no_llm' as const, stats, planNotes: '', boards: [] as AiReportBoardRow[], error: '尚未配置在线对话大模型' }
  }

  try {
    const docs = loadAuthorizedDocs(db, user, { spaceId: opts.spaceId, maxDocs: opts.maxDocs ?? 80 })
    stats.totalDocs = docs.length
    const skills = listReportSkills(db, { onlyEnabled: true })
    let planNotes = ''
    let activeBoards = listAiReportBoards(db)
    if (opts.boardId) {
      const target = getAiReportBoardById(db, opts.boardId)
      if (!target) throw new Error(`报表板块 #${opts.boardId} 不存在`)
      activeBoards = [target]
    }

    if ((mode === 'plan' || mode === 'full' || mode === 'ask_board') && docs.length > 0) {
      const planned = await runStagePlan(db, user, docs, skills, runId, stats, opts)
      planNotes = planned.planNotes
      activeBoards = mode === 'ask_board' ? planned.boards : listAiReportBoards(db)
    } else if (mode === 'full' && activeBoards.length === 0 && docs.length === 0) {
      planNotes = '当前授权空间内暂无已完成解析的 L2/L3 文档，请先挂载或上传资料。'
    }

    const latestSkills = listReportSkills(db, { onlyEnabled: true })
    let clsMap = new Map<number, { boards: string[]; skills: string[]; needsDeep: boolean }>()

    if ((mode === 'classify' || mode === 'full' || mode === 'ask_board' || mode === 'extract') && activeBoards.length > 0 && docs.length > 0) {
      clsMap = await runStageClassify(db, docs, activeBoards, latestSkills, runId, stats, opts)
    }

    let affectedBoardIds = new Set<number>()
    if ((mode === 'extract' || mode === 'full' || mode === 'ask_board') && activeBoards.length > 0 && docs.length > 0) {
      affectedBoardIds = await runStageExtract(db, user, docs, activeBoards, clsMap, runId, stats, opts)
    }

    if (mode === 'summarize' || mode === 'full' || mode === 'ask_board') {
      const boardsToSum =
        mode === 'summarize' || affectedBoardIds.size === 0
          ? activeBoards
          : activeBoards.filter((b) => affectedBoardIds.has(b.id) || !b.summary?.headline)
      await runStageSummarize(db, user, boardsToSum, runId, stats, opts)
    }

    updateRun(db, runId, { status: 'done', stage: 'done', stats, planNotes, finished: true })
    writeAuditLog(db, {
      username: user.username,
      action: `ai_report_run_${mode}`,
      target_type: 'ai_report_run',
      target_id: runId,
      summary: `AI 智能报表(${mode})完成：文档${stats.totalDocs}，缓存命中${stats.cachedDocs}/${stats.cachedPairs}，更新${stats.upsertedRows}行，LLM调用${stats.llmCalls}次`,
    })
    return { runId, status: 'done' as const, stats, planNotes, boards: activeBoards }
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    updateRun(db, runId, { status: 'failed', stage: 'done', stats, errorMsg: msg, finished: true })
    return { runId, status: 'failed' as const, stats, planNotes: '', boards: [] as AiReportBoardRow[], error: msg }
  }
}

// ==================== 闭环：基于人工纠偏自动迭代/铸造 Skills ====================

export async function evolveSkillFromFeedback(
  db: Db,
  user: AuthUser,
  opts: {
    skillId?: number
    boardId?: number
    instruction?: string
    feedbackIds?: number[]
    autoApply?: boolean
    llm?: LlmClient | null
    secretKey?: Buffer | null
    fetchImpl?: typeof fetch
    dataDir?: string
  } = {},
) {
  ensureDefaultReportSkills(db)
  const targetSkill = opts.skillId ? getReportSkillById(db, opts.skillId) : null
  let allOpen = listReportFeedback(db, {
    status: 'open',
    boardId: opts.boardId,
    skillId: opts.skillId,
    limit: 30,
  })
  // 当指定了目标技能但严格匹配为空时，自动纳入该技能挂载板块上的纠偏及未绑定技能的通用/分类纠偏
  if (allOpen.length === 0 && targetSkill) {
    const mountedBoardIds = new Set(
      listAiReportBoards(db)
        .filter((b) => b.mounted_skill_codes.includes(targetSkill.code))
        .map((b) => b.id),
    )
    allOpen = listReportFeedback(db, { status: 'open', boardId: opts.boardId, limit: 30 }).filter(
      (f) => f.skill_id === targetSkill.id || f.skill_id === null || (f.board_id !== null && mountedBoardIds.has(f.board_id)),
    )
  }
  const picked = opts.feedbackIds?.length
    ? allOpen.filter((f) => opts.feedbackIds!.includes(f.id))
    : allOpen

  if (picked.length === 0 && !asText(opts.instruction)) {
    throw new Error('当前没有待提炼的人工纠偏记录，也没有填写迭代指令')
  }

  const runId = startRun(db, 'evolve', asText(opts.instruction) || `提炼 ${picked.length} 条纠偏`, user.username)
  const fbText = picked
    .map(
      (f, i) =>
        `${i + 1}. [类型:${f.target_type}] 人工说明：${f.note}\n   修正前：${JSON.stringify(f.before).slice(0, 260)}\n   修正后：${JSON.stringify(f.after).slice(0, 260)}`,
    )
    .join('\n')

  const sys = `你是企业知识库分析技能（SKILL.md）自适应迭代专家。
请根据人工纠偏案例与额外指导，提炼出**精炼、可泛化、无矛盾**的规则更新到技能文档。
强制规则：
1. 只输出一个合法 JSON 对象，禁止 Markdown 代码块与额外文字。
2. 保留原有技能的有效规则，把新增/修订的纠偏规则集中归纳到「## 纠偏经验与迭代规则」小节下。
3. 禁止把某一次偶然的客户名硬编码成死规则，而应总结通用判断标准与字段边界。
JSON 格式：{"skill_name":"技能名称","trigger_hints":"更新后的触发线索","change_summary":"一句话说明本次迭代改进了什么","rules_added":["新规则1"],"next_skill_md":"完整的新版 SKILL.md 正文"}`

  const usr = [
    targetSkill
      ? `当前技能：${targetSkill.name}（${targetSkill.code}，v${targetSkill.version}）\n触发线索：${targetSkill.trigger_hints}\n当前 SKILL.md：\n${targetSkill.skill_md}`
      : '目标：尚无指定技能，请基于下列纠偏创建一个可直接挂载的新技能。',
    opts.instruction?.trim() ? `人工额外指导：${opts.instruction.trim()}` : '',
    picked.length ? `待提炼人工纠偏样本（共 ${picked.length} 条）：\n${fbText}` : '',
  ].filter(Boolean).join('\n\n')

  const res = await callLlmJson<{
    skill_name: string
    trigger_hints: string
    change_summary: string
    rules_added: string[]
    next_skill_md: string
  }>({
    db,
    llm: opts.llm,
    secretKey: opts.secretKey,
    fetchImpl: opts.fetchImpl,
    nodeKey: 'memory_compile',
    thinkingLevel: 'high',
    purpose: 'evolve_report_skill',
    runId,
    maxTokens: 6144,
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: usr },
    ],
    validate: (p) => {
      if (!p || typeof p !== 'object') return { ok: false, error: '输出必须是对象' }
      const o = p as Record<string, any>
      const md = asText(o.next_skill_md)
      if (!md || md.length < 20) return { ok: false, error: 'next_skill_md 不能为空' }
      return {
        ok: true,
        value: {
          skill_name: asText(o.skill_name) || targetSkill?.name || '自适应纠偏技能',
          trigger_hints: asText(o.trigger_hints) || targetSkill?.trigger_hints || '通用业务文档',
          change_summary: asText(o.change_summary) || '基于人工纠偏迭代规则',
          rules_added: Array.isArray(o.rules_added) ? o.rules_added.map(asText).filter(Boolean).slice(0, 8) : [],
          next_skill_md: md,
        },
      }
    },
  })

  if (opts.autoApply === false) {
    updateRun(db, runId, { status: 'done', stage: 'done', planNotes: res.value.change_summary, finished: true })
    return {
      applied: false,
      proposal: res.value,
      targetSkillId: targetSkill?.id ?? null,
      feedbackIds: picked.map((f) => f.id),
    }
  }

  let savedSkill: ReportSkillRow
  if (targetSkill) {
    savedSkill = updateReportSkill(
      db,
      targetSkill.id,
      {
        name: res.value.skill_name,
        trigger_hints: res.value.trigger_hints,
        skill_md: res.value.next_skill_md,
        change_summary: res.value.change_summary,
      },
      user.username,
      { dataDir: opts.dataDir, source: 'ai_feedback_iteration' },
    )!
  } else {
    savedSkill = createReportSkill(
      db,
      {
        name: res.value.skill_name,
        description: res.value.change_summary,
        trigger_hints: res.value.trigger_hints,
        skill_md: res.value.next_skill_md,
        origin: 'ai_evolved',
        enabled: true,
      },
      user.username,
      { dataDir: opts.dataDir, changeSummary: res.value.change_summary, source: 'ai_feedback_iteration' },
    )
    if (opts.boardId) {
      const b = getAiReportBoardById(db, opts.boardId)
      if (b && !b.mounted_skill_codes.includes(savedSkill.code)) {
        db.prepare(`UPDATE ai_report_boards SET mounted_skill_codes_json = ?, updated_at = ? WHERE id = ?`).run(
          JSON.stringify([...b.mounted_skill_codes, savedSkill.code]),
          Date.now(),
          b.id,
        )
      }
    }
  }
  markFeedbackDistilled(db, picked.map((f) => f.id), savedSkill.id)
  updateRun(db, runId, { status: 'done', stage: 'done', planNotes: res.value.change_summary, finished: true })
  return {
    applied: true,
    skill: savedSkill,
    changeSummary: res.value.change_summary,
    rulesAdded: res.value.rules_added,
    distilledCount: picked.length,
  }
}

// ==================== 扫描/入库后轻量增量自动触发 ====================

const SYSTEM_AI_USER: AuthUser = {
  id: 1,
  username: 'system',
  is_admin: 1,
  can_view_finance: 1,
  can_view_all_quotes: 1,
  can_edit_ledger: 1,
  can_manage_kb: 1,
  active: 1,
}

export async function autoRunAiReportsAfterScan(
  db: Db,
  opts: { spaceId?: number; dataDir?: string; secretKey?: Buffer | null; fetchImpl?: typeof fetch; llm?: LlmClient | null } = {},
): Promise<void> {
  try {
    const { ready } = resolveConfiguredLlm(db, opts)
    if (!ready) return
    const activeBoards = listAiReportBoards(db)
    let allowFinancialDrafts = false
    if (opts.spaceId) {
      const sp = db.prepare(`SELECT index_mode FROM mount_spaces WHERE id = ?`).get(opts.spaceId) as
        | { index_mode?: string }
        | undefined
      const hasL3Rule = Boolean(
        db
          .prepare(
            `SELECT 1 FROM space_index_rules WHERE space_id = ? AND enabled = 1 AND target_level = 'full_rag' LIMIT 1`,
          )
          .get(opts.spaceId),
      )
      allowFinancialDrafts = String(sp?.index_mode ?? 'text_only') === 'full_rag' || hasL3Rule
    }
    if (activeBoards.length > 0) {
      await runAiReportPipeline(db, SYSTEM_AI_USER, {
        mode: 'full',
        spaceId: opts.spaceId,
        maxDocs: 20,
        allowFinancialDrafts,
        dataDir: opts.dataDir,
        secretKey: opts.secretKey,
        fetchImpl: opts.fetchImpl,
        llm: opts.llm,
      })
    } else {
      const docCnt = Number(
        (db.prepare(`SELECT COUNT(*) AS c FROM kb_documents WHERE enabled = 1 AND length(content_md) > 10`).get() as any)?.c ?? 0,
      )
      if (docCnt >= 3) {
        await runAiReportPipeline(db, SYSTEM_AI_USER, {
          mode: 'full',
          spaceId: opts.spaceId,
          maxDocs: 20,
          allowFinancialDrafts,
          dataDir: opts.dataDir,
          secretKey: opts.secretKey,
          fetchImpl: opts.fetchImpl,
          llm: opts.llm,
        })
      }
    }
  } catch {
    /* 自动 AI 编排异常绝不影响扫描/入库主流程 */
  }
}
