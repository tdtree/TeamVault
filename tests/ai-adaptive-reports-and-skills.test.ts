import { afterAll, describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { hashPassword } from '../src/auth/password.js'
import { createSession, SESSION_COOKIE_NAME } from '../src/auth/session.js'
import { createLlmClient, type LlmCallMeta, type LlmClient } from '../src/ai/llm-client.js'
import { sliceDocForExtraction, verifyExtractedEvidence } from '../src/ai/report-digest.js'
import { createReportSkill } from '../src/ledger/ai-report-skills.js'
import { upsertAiReportBoard, upsertReportRowWithTimeline } from '../src/ledger/ai-reports.js'
import { openDatabase, type Db } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'
import { reportsAiJs } from '../src/ui/views/reports-ai.js'
import { reportsAiDrawerJs } from '../src/ui/views/reports-ai-drawer.js'
import { reportsSkillsJs } from '../src/ui/views/reports-skills.js'

const tempDirs: string[] = []
const openDbs: Db[] = []
const servers: Array<{ close: () => Promise<void> }> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tv-ai-reports-'))
  tempDirs.push(dir)
  return dir
}

function cleanupDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) cleanupDir(full)
      else {
        try { unlinkSync(full) } catch { /* ignore */ }
      }
    }
    rmdirSync(dir)
  } catch { /* ignore */ }
}

afterAll(async () => {
  for (const s of servers) {
    try { await s.close() } catch { /* ignore */ }
  }
  for (const db of openDbs) {
    try { db.close() } catch { /* ignore */ }
  }
  for (const dir of tempDirs) cleanupDir(dir)
})

async function setupEnv(llm?: LlmClient) {
  const dataDir = makeTempDir()
  const db = openDatabase(join(dataDir, 'teamvault.sqlite'))
  openDbs.push(db)
  const pwdHash = await hashPassword('Passw0rd!Test')
  const now = Date.now()

  const adminId = Number(
    db.prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('admin', '管理员', ?, 1, 1, 1, 1, 1, 1, 0, ?)`,
    ).run(pwdHash, now).lastInsertRowid,
  )
  const limitedId = Number(
    db.prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
       VALUES ('viewer', '普通成员', ?, 0, 0, 0, 0, 0, 1, 0, ?)`,
    ).run(pwdHash, now).lastInsertRowid,
  )

  const spacePub = Number(
    db.prepare(`INSERT INTO mount_spaces (code, name, host_mount_path, ingest_mode, enabled, created_at) VALUES ('sp_pub', '公开质量库', '', 'kb_only', 1, ?)`).run(now).lastInsertRowid,
  )
  const spaceSec = Number(
    db.prepare(`INSERT INTO mount_spaces (code, name, host_mount_path, ingest_mode, enabled, created_at) VALUES ('sp_sec', '保密采购库', '', 'both', 1, ?)`).run(now).lastInsertRowid,
  )
  db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(limitedId, spacePub)

  const adminToken = createSession(db, adminId).token
  const viewerToken = createSession(db, limitedId).token
  const { server } = createApp({ db, dataDir, llm })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  async function req(method: string, path: string, token: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, json: (await res.json()) as any }
  }

  return { db, dataDir, spacePub, spaceSec, adminToken, viewerToken, req }
}

describe('adaptive AI-planned reports, precision node routing & evolvable skills', () => {
  it('createLlmClient 按 nodeKey 路由通道/思考档位，response_format 400 自动降级并回报 usage', async () => {
    const calls: Array<{ body: any }> = []
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push({ body })
      if (body.response_format) {
        return new Response('unsupported field: response_format', { status: 400 })
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const client = createLlmClient(
      {
        baseUrl: '',
        apiKey: '',
        chatModel: '',
        visionModel: '',
        embedModel: '',
        modelConfigV2: {
          version: 2,
          chat: [
            { id: 'fast', name: 'Fast', endpointUrl: 'http://mock/v1/chat/completions', apiKeyEnc: '', apiKey: 'sk-fast', model: 'qwen-fast', enabled: true, supportsThinking: true },
            { id: 'deep', name: 'Deep', endpointUrl: 'http://mock/v1/chat/completions', apiKeyEnc: '', apiKey: 'sk-deep', model: 'deepseek-r1', enabled: true, supportsThinking: true },
          ],
          vision: [],
          embed: [],
          rerank: { enabled: false, topN: 6, providers: [] },
          nodeBindings: {
            strict_qa: { nodeKey: 'strict_qa', providerId: 'fast', thinkingLevel: 'low', useVisionWhenImagesPresent: false },
            general_office: { nodeKey: 'general_office', providerId: 'fast', thinkingLevel: 'low', useVisionWhenImagesPresent: false },
            vision_ocr: { nodeKey: 'vision_ocr', providerId: 'fast', thinkingLevel: 'low', useVisionWhenImagesPresent: true },
            batch_ingest: { nodeKey: 'batch_ingest', providerId: 'fast', thinkingLevel: 'minimal', useVisionWhenImagesPresent: false },
            memory_compile: { nodeKey: 'memory_compile', providerId: 'deep', thinkingLevel: 'high', useVisionWhenImagesPresent: false },
            report_planner: { nodeKey: 'report_planner', providerId: 'deep', modelId: 'deepseek-r1-plan', thinkingLevel: 'high', useVisionWhenImagesPresent: false },
            report_extract: { nodeKey: 'report_extract', providerId: 'fast', thinkingLevel: 'low', useVisionWhenImagesPresent: false },
            report_summarize: { nodeKey: 'report_summarize', providerId: 'deep', thinkingLevel: 'medium', useVisionWhenImagesPresent: false },
          },
        },
      },
      { fetchImpl: mockFetch },
    )

    let meta: LlmCallMeta | null = null
    const out = await client.chat([{ role: 'user', content: 'plan' }], {
      nodeKey: 'report_planner',
      responseFormat: 'json_object',
      onUsage: (m) => { meta = m },
    })
    expect(out).toBe('{"ok":true}')
    expect(calls.length).toBe(2)
    expect(calls[0].body.model).toBe('deepseek-r1-plan')
    expect(calls[0].body.reasoning_effort).toBe('high')
    expect(calls[0].body.response_format).toEqual({ type: 'json_object' })
    expect(calls[1].body.response_format).toBeUndefined()
    const captured = meta as unknown as LlmCallMeta | null
    expect(captured?.promptTokens).toBe(120)
    expect(captured?.completionTokens).toBe(18)
    expect(captured?.responseFormatFallback).toBe(true)
  })

  it('智能关键窗口切片保留头尾签章 + 确定性防幻觉核验精准识别编造数字', () => {
    const filler = Array.from({ length: 120 }, (_, i) => `第${i}段无关背景说明内容，仅作凑字数填充测试。`).join('\n\n')
    const keyMid = '关键整改期限：2026-08-15，涉及违约金 18.5万元，负责人张工。'
    const doc = `标题：供应链质量检验报告\n受检单位：华科精密\n\n${filler}\n\n${keyMid}\n\n${filler}\n\n落款签章：已签字盖章，总金额：185000元。`
    const sliced = sliceDocForExtraction(doc, ['整改期限', '违约金', '负责人'], 4000)
    expect(sliced.length).toBeLessThanOrEqual(4200)
    expect(sliced).toContain('供应链质量检验报告')
    expect(sliced).toContain('18.5万元')
    expect(sliced).toContain('落款签章：已签字盖章')

    const okVer = verifyExtractedEvidence(
      doc,
      { supplier: '华科精密', penalty: 185000, due_date: '2026-08-15' },
      { supplier: 'text', penalty: 'money', due_date: 'date' },
      [{ field: 'penalty', quote: '涉及违约金 18.5万元' }],
    )
    expect(okVer.status).toBe('verified')
    expect(okVer.unverifiedFields).toEqual([])

    const badVer = verifyExtractedEvidence(
      doc,
      { supplier: '华科精密', penalty: 999999, due_date: '2099-01-01' },
      { supplier: 'text', penalty: 'money', due_date: 'date' },
      [{ field: 'penalty', quote: '不存在的句子' }],
    )
    expect(badVer.status).toBe('unverified')
    expect(badVer.unverifiedFields).toEqual(['penalty', 'due_date'])
  })

  it('端到端闭环：非财务任意领域自适应规划 -> 缓存命中分类 -> 证据抽取与时间线合并 -> 人工纠偏锁定 -> Skills 提炼迭代与回滚 -> RBAC 隔离', async () => {
    const calledNodes: string[] = []
    let repairTriggered = false
    let extractRound = 0

    const mockLlm: LlmClient = {
      isConfigured: () => true,
      chatStream: async () => '',
      vision: async () => '',
      embed: async () => [],
      chat: async (messages, opts) => {
        const nk = opts?.nodeKey || 'unknown'
        calledNodes.push(nk)
        const usr = messages.map((m) => m.content).join('\n')
        opts?.onUsage?.({
          model: nk === 'report_planner' ? 'reasoner-v1' : 'fast-v1',
          nodeKey: nk as any,
          promptTokens: 100,
          completionTokens: 50,
          latencyMs: 25,
        })

        // 1) Planner：自主发现非财务全新业务报表 + 提炼新技能
        if (nk === 'report_planner') {
          return JSON.stringify({
            plan_notes: '根据挂载文档自动规划《供应商质量整改台账》与《保密采购索赔追踪》。',
            boards: [
              {
                code: 'supplier_qa',
                name: '供应商质量整改台账',
                sector_group: '供应链质量',
                description: '追踪供应商不良品问题、整改期限与复查结论',
                doc_hints: '来料检验、不良品、整改报告、供应商复查',
                entity_key_field: 'supplier_name',
                extract_prompt: '抽取供应商名称、问题摘要、赔偿金额、整改期限、闭环状态。',
                mounted_skill_codes: ['risk_and_action_skill', 'supplier_qa_skill'],
                columns: [
                  { key: 'supplier_name', label: '供应商', type: 'text', primary: true },
                  { key: 'issue_summary', label: '质量问题', type: 'long_text' },
                  { key: 'claim_amount', label: '赔偿金额', type: 'money', agg: 'sum' },
                  { key: 'due_date', label: '整改期限', type: 'date' },
                  { key: 'status', label: '状态', type: 'status' },
                ],
              },
            ],
            new_skills: [
              {
                code: 'supplier_qa_skill',
                name: '供应商质量复查技能',
                description: '识别来料不良与复查整改',
                trigger_hints: '来料检验、不良品、复查',
                skill_md: '# 供应商质量复查技能\n\n## 抽取要点\n- 区分初检与复查日期。\n',
              },
            ],
          })
        }

        // 2) Classifier：批量路由（故意对第一次输出制造坏 JSON，测试 1 次自愈修复！）
        if (nk === 'batch_ingest') {
          if (!repairTriggered) {
            repairTriggered = true
            return '这里不是合法 JSON'
          }
          const ids = Array.from(usr.matchAll(/\[#(\d+)\]/g)).map((m) => Number(m[1]))
          return JSON.stringify({
            items: ids.map((id) => ({
              doc_id: id,
              boards: usr.includes(`#${id}]`) && !usr.includes(`#${id}] 闲聊`) ? ['supplier_qa'] : [],
              skills: ['supplier_qa_skill'],
              suggested_dept: '品质部',
              doc_type: '质量整改单',
              importance: 'high',
              needs_deep_extract: true,
              digest: '供应商质量整改跟踪文件',
              reason: '含检验不良与整改措施',
            })),
          })
        }

        // 3) Extractor：区分公开库两份（同一供应商合并时间线）与保密库一份
        if (nk === 'report_extract') {
          extractRound++
          if (usr.includes('整改复查单')) {
            return JSON.stringify({
              rows: [{
                entity_key: '华科精密',
                data: {
                  supplier_name: '华科精密',
                  issue_summary: '复查良率提升至99.2%，待最终放行',
                  claim_amount: 12000,
                  due_date: '2026-07-20',
                  status: '待复查',
                },
                timeline_event: { date: '2026-07-18', summary: '完成二次整改复查', delta_note: '良率回升', evidence_quote: '复查良率提升至99.2%' },
                evidence: [{ field: 'claim_amount', quote: '扣除返工赔偿 12000元' }],
                confidence: 0.92,
              }],
            })
          }
          if (usr.includes('华科精密')) {
            return JSON.stringify({
              rows: [{
                entity_key: '华科精密',
                data: {
                  supplier_name: '华科精密',
                  issue_summary: '批次外壳毛刺超标',
                  claim_amount: 12000,
                  due_date: '2026-07-20',
                  status: '整改中',
                },
                timeline_event: { date: '2026-07-10', summary: '初检发现外壳毛刺超标', delta_note: '冻结批次', evidence_quote: '批次外壳毛刺超标' },
                evidence: [{ field: 'claim_amount', quote: '扣除返工赔偿 12000元' }],
                confidence: 0.9,
              }],
            })
          }
          return JSON.stringify({
            rows: [{
              entity_key: '保密钛材厂',
              data: {
                supplier_name: '保密钛材厂',
                issue_summary: '特种材料成分偏差',
                claim_amount: 88000,
                due_date: '2026-08-01',
                status: '高风险',
              },
              evidence: [{ field: 'claim_amount', quote: '索赔金额 88000元' }],
              confidence: 0.9,
            }],
          })
        }

        // 4) Summarizer / Briefing
        if (nk === 'report_summarize') {
          if (usr.includes('跨板块') || usr.includes('最新摘要')) {
            return JSON.stringify({
              title: '本周跨板块决策简报',
              briefing_md: '当前重点关注供应链质量整改，累计赔偿 100000 元。',
              priorities: [{ text: '盯紧保密钛材厂复检', board: '供应商质量整改台账' }],
              risks: [{ level: 'high', text: '特种材料成分偏差' }],
            })
          }
          return JSON.stringify({
            headline: '2 家供应商待闭环，涉及赔偿 100000 元',
            summary_md: '华科精密已完成复查待放行，保密钛材厂仍处于高风险。',
            highlights: ['华科精密良率回升至 99.2%'],
            key_risks: [{ level: 'high', text: '保密钛材厂索赔 88000 元', row_ids: [2] }],
            action_items: [{ text: '跟进复查放行单', owner_hint: '品质主管', row_ids: [1] }],
          })
        }

        // 5) Skill Evolver
        if (nk === 'memory_compile') {
          return JSON.stringify({
            skill_name: '供应商质量复查技能',
            trigger_hints: '来料检验、不良品、复查、索赔',
            change_summary: '新增：赔偿金额统一取含税最终结算金额',
            rules_added: ['赔偿金额以含税结算口径为准，若正文同时列出未税与含税，优先取含税总额'],
            next_skill_md: '# 供应商质量复查技能\n\n## 抽取要点\n- 区分初检与复查日期。\n\n## 纠偏经验与迭代规则\n- 赔偿金额统一取含税最终结算金额，不得填入未税价。\n',
          })
        }
        return '{}'
      },
    }

    const { db, dataDir, spacePub, spaceSec, adminToken, viewerToken, req } = await setupEnv(mockLlm)
    const now = Date.now()
    const doc1 = Number(db.prepare(`INSERT INTO kb_documents (space_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at) VALUES (?, 'nas', '华科精密-来料检验报告.md', '质量', 'nas:1:qa/hk-01.md', '2026-07-10', '供应商：华科精密，问题：批次外壳毛刺超标，扣除返工赔偿 12000元，整改期限 2026-07-20。', 'h-hk-1', 1, 1, 'admin', ?)`).run(spacePub, now).lastInsertRowid)
    db.prepare(`INSERT INTO kb_documents (space_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at) VALUES (?, 'nas', '华科精密-整改复查单.md', '质量', 'nas:1:qa/hk-02.md', '2026-07-18', '供应商：华科精密，复查良率提升至99.2%，扣除返工赔偿 12000元，整改期限 2026-07-20。', 'h-hk-2', 1, 1, 'admin', ?)`).run(spacePub, now)
    db.prepare(`INSERT INTO kb_documents (space_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at) VALUES (?, 'nas', '保密钛材厂-索赔单.md', '采购', 'nas:2:sec/tc-01.md', '2026-07-19', '供应商：保密钛材厂，问题：特种材料成分偏差，索赔金额 88000元，整改期限 2026-08-01。', 'h-tc-1', 1, 1, 'admin', ?)`).run(spaceSec, now)

    // 首次全量执行
    const run1 = await req('POST', '/api/ai-reports/run', adminToken, { mode: 'full' })
    expect(run1.status).toBe(200)
    expect(run1.json.data.status).toBe('done')
    expect(run1.json.data.stats.boardsCreated).toBe(1)
    expect(run1.json.data.stats.skillsCreated).toBe(1)
    expect(run1.json.data.stats.upsertedRows).toBe(3)
    expect(run1.json.data.stats.briefingUpdated).toBe(true)
    expect(repairTriggered).toBe(true)
    expect(calledNodes).toContain('report_planner')
    expect(calledNodes).toContain('batch_ingest')
    expect(calledNodes).toContain('report_extract')
    expect(calledNodes).toContain('report_summarize')

    // 检查管理员视图：2 行合并（华科精密 2 条时间线 + 保密钛材厂 1 行），确定性总额 100000
    const adminHub = await req('GET', '/api/ai-reports/hub', adminToken)
    expect(adminHub.status).toBe(200)
    const qaBoard = adminHub.json.data.boards.find((b: any) => b.code === 'supplier_qa')
    expect(qaBoard).toBeTruthy()
    expect(qaBoard.rows.length).toBe(2)
    expect(qaBoard.stats.metrics.find((m: any) => m.key === 'claim_amount')?.value).toBe(100000)
    const hkRow = qaBoard.rows.find((r: any) => r.entity_key === '华科精密')
    expect(hkRow.timeline.length).toBe(2)
    expect(hkRow.verification_status).toBe('verified')

    // 检查 RBAC 隔离：普通成员只能看到公开库华科精密，看不到保密钛材厂，也看不到全局缓存摘要
    const viewerHub = await req('GET', '/api/ai-reports/hub', viewerToken)
    expect(viewerHub.status).toBe(200)
    const vBoard = viewerHub.json.data.boards.find((b: any) => b.code === 'supplier_qa')
    expect(vBoard.rows.length).toBe(1)
    expect(vBoard.rows[0].entity_key).toBe('华科精密')
    expect(vBoard.summary.headline).toContain('基于您有权限的 1 条记录')
    expect(viewerHub.json.data.briefing).toBeNull()

    // 增量缓存验证：不改文档再跑 classify+extract -> 0 新抽取调用，全命中缓存！
    const prevExtractRound = extractRound
    const run2 = await req('POST', '/api/ai-reports/run', adminToken, { mode: 'extract' })
    expect(run2.status).toBe(200)
    expect(run2.json.data.stats.cachedDocs).toBe(3)
    expect(run2.json.data.stats.cachedPairs).toBe(3)
    expect(extractRound).toBe(prevExtractRound)

    // 人工纠偏行字段 -> 自动锁定，且强制重抽不得覆盖！
    const corr = await req('PUT', `/api/ai-reports/rows/${hkRow.id}`, adminToken, {
      data: { claim_amount: 13560 },
      correction_note: '含13%增值税最终赔偿金额应为13560',
    })
    expect(corr.status).toBe(200)
    expect(corr.json.data.row.human_locked_fields).toContain('claim_amount')
    await req('POST', '/api/ai-reports/run', adminToken, { mode: 'extract', boardId: qaBoard.id, forceExtract: true })
    const afterReextract = await req('GET', `/api/ai-reports/boards/${qaBoard.id}`, adminToken)
    const hkAfter = afterReextract.json.data.rows.find((r: any) => r.entity_key === '华科精密')
    expect(hkAfter.row_data.claim_amount).toBe(13560)

    // 人工改判文档分类 -> 标记 manual
    const rec = await req('POST', `/api/ai-reports/docs/${doc1}/reclassify`, adminToken, {
      boards: ['supplier_qa'],
      note: '确实属于供应商质量整改',
    })
    expect(rec.status).toBe(200)
    const clsRow = db.prepare(`SELECT source FROM ai_doc_classifications WHERE doc_id = ?`).get(doc1) as any
    expect(clsRow.source).toBe('manual')

    // 闭环：AI 提炼人工纠偏迭代技能 -> v2 + 落盘 SKILL.md + 回滚至 v1！
    const skillsBefore = await req('GET', '/api/ai-reports/skills', adminToken)
    const qaSkill = skillsBefore.json.data.find((s: any) => s.code === 'supplier_qa_skill')
    expect(qaSkill.version).toBe(1)

    const evolved = await req('POST', '/api/ai-reports/skills/evolve', adminToken, { skillId: qaSkill.id })
    expect(evolved.status).toBe(200)
    expect(evolved.json.data.skill.version).toBe(2)
    expect(evolved.json.data.skill.skill_md).toContain('含税最终结算金额')
    const diskPath = join(dataDir, 'report-skills', 'supplier_qa_skill', 'SKILL.md')
    expect(existsSync(diskPath)).toBe(true)
    expect(readFileSync(diskPath, 'utf8')).toContain('含税最终结算金额')

    const rolled = await req('POST', `/api/ai-reports/skills/${qaSkill.id}/rollback`, adminToken, { version: 1 })
    expect(rolled.status).toBe(200)
    expect(rolled.json.data.version).toBe(3)
    expect(rolled.json.data.skill_md).not.toContain('含税最终结算金额')

    // 可观测账本校验
    const tel = await req('GET', '/api/ai-reports/telemetry', adminToken)
    expect(tel.status).toBe(200)
    expect(tel.json.data.totals.repairCalls).toBeGreaterThanOrEqual(1)
    expect(tel.json.data.totals.cacheHits).toBeGreaterThanOrEqual(6)
    expect(tel.json.data.byNode.length).toBeGreaterThanOrEqual(4)
  })

  it('权限收口：普通成员与非管理员编辑者不可越权读写技能/纠偏/编排/观测，且无跨部门泄密', async () => {
    const { db, dataDir, spacePub, spaceSec, adminToken, viewerToken, req } = await setupEnv()
    const pwdHash = await hashPassword('Passw0rd!Test')
    const now = Date.now()
    const deptPub = Number(
      db.prepare(`INSERT INTO departments (code, name, memory_file_path, sort_order, enabled, updated_at) VALUES ('d_pub', '公开部', 'depts/d_pub.md', 1, 1, ?)`).run(now).lastInsertRowid,
    )
    const deptSec = Number(
      db.prepare(`INSERT INTO departments (code, name, memory_file_path, sort_order, enabled, updated_at) VALUES ('d_sec', '机密财务部', 'depts/d_sec.md', 2, 1, ?)`).run(now).lastInsertRowid,
    )
    const editorId = Number(
      db.prepare(
        `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes, can_edit_ledger, can_manage_kb, active, must_change_pwd, created_at)
         VALUES ('editor', '常规成员(默认双开)', ?, 0, 0, 0, 1, 1, 1, 0, ?)`,
      ).run(pwdHash, now).lastInsertRowid,
    )
    db.prepare(`INSERT INTO user_spaces (user_id, space_id) VALUES (?, ?)`).run(editorId, spacePub)
    db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'write')`).run(editorId, deptPub)
    const viewerRow = db.prepare(`SELECT id FROM users WHERE username = 'viewer'`).get() as { id: number }
    db.prepare(`INSERT INTO user_departments (user_id, department_id, can_edit_memory, role) VALUES (?, ?, 0, 'read')`).run(viewerRow.id, deptPub)
    const editorToken = createSession(db, editorId).token

    const pubBoard = upsertAiReportBoard(db, {
      code: 'pub_board',
      name: '公开项目表',
      department_id: deptPub,
      extract_prompt: '机密内部提示词-公开',
      mounted_skill_codes: ['adaptive_table_discovery', 'sec_disabled_skill', 'sec_dept_skill'],
      columns: [{ key: 'title', label: '名称', type: 'text', primary: true }],
    }, 'admin', now).board
    const secBoard = upsertAiReportBoard(db, {
      code: 'sec_board',
      name: '机密预算表',
      department_id: deptSec,
      extract_prompt: '机密内部提示词-财务',
      columns: [{ key: 'title', label: '名称', type: 'text', primary: true }],
    }, 'admin', now).board

    const docPub = Number(db.prepare(`INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at) VALUES (?, ?, 'nas', '公开纪要', '综合', 'nas:1:pub.md', '2026-07-01', '公开内容超过十个字用于统计测试', 'hp1', 1, 1, 'admin', ?)`).run(spacePub, deptPub, now).lastInsertRowid)
    const docPubOtherDept = Number(db.prepare(`INSERT INTO kb_documents (space_id, department_id, doc_source, title, category, source_path, file_mtime_date, content_md, content_hash, chunk_count, enabled, created_by, updated_at) VALUES (?, ?, 'nas', '同空间跨部门机密', '财务', 'nas:1:sec.md', '2026-07-01', '同空间内其他部门的机密文档内容', 'hp2', 1, 1, 'admin', ?)`).run(spacePub, deptSec, now).lastInsertRowid)
    db.prepare(`INSERT INTO ai_doc_classifications (doc_id, content_hash, catalog_hash, space_id, department_id, matched_board_codes_json, matched_skill_codes_json, doc_type, source, classified_at) VALUES (?, 'hp1', 'c1', ?, ?, ?, ?, '纪要', 'ai', ?)`).run(docPub, spacePub, deptPub, JSON.stringify(['pub_board', 'sec_board']), JSON.stringify(['adaptive_table_discovery', 'sec_dept_skill']), now)
    db.prepare(`INSERT INTO ai_doc_classifications (doc_id, content_hash, catalog_hash, space_id, department_id, matched_board_codes_json, matched_skill_codes_json, doc_type, source, classified_at) VALUES (?, 'hp2', 'c1', ?, ?, ?, '[]', '预算', 'ai', ?)`).run(docPubOtherDept, spacePub, deptSec, JSON.stringify(['sec_board']), now)

    const pubRow = upsertReportRowWithTimeline(db, {
      boardId: pubBoard.id, entityKeyRaw: '公开项A', data: { title: '公开项A' }, sourceDocId: docPub,
      sourceRef: 'nas:1:pub.md', spaceId: spacePub, departmentId: deptPub, evidence: [],
      verificationStatus: 'verified', unverifiedFields: [], confidence: 0.9, schemaHash: 's1', contentHash: 'c1',
    }, now).row
    const secRow = upsertReportRowWithTimeline(db, {
      boardId: pubBoard.id, entityKeyRaw: '机密项B', data: { title: '机密项B' }, sourceDocId: docPubOtherDept,
      sourceRef: 'nas:2:sec.md', spaceId: spaceSec, departmentId: deptSec, evidence: [],
      verificationStatus: 'verified', unverifiedFields: [], confidence: 0.9, schemaHash: 's1', contentHash: 'c2',
    }, now).row
    const secBoardRow = upsertReportRowWithTimeline(db, {
      boardId: secBoard.id, entityKeyRaw: '预算项C', data: { title: '预算项C' }, sourceDocId: docPub,
      sourceRef: 'nas:1:pub.md', spaceId: spacePub, departmentId: null, evidence: [],
      verificationStatus: 'verified', unverifiedFields: [], confidence: 0.9, schemaHash: 's1', contentHash: 'c3',
    }, now).row

    // 插入敏感全局简报、运行错误、纠偏样本与不同 scope 技能
    db.prepare(`INSERT INTO ai_report_briefings (scope_key, title, briefing_md, priorities_json, risks_json, input_hash, generated_by, model_used, created_at, updated_at) VALUES ('global', '机密简报', '含机密财务金额 999 万', '[]', '[]', 'h', 'admin', 'm', ?, ?)`).run(now, now)
    db.prepare(`INSERT INTO ai_report_runs (mode, instruction, status, stage, stats_json, plan_notes, error_msg, started_by, started_at, finished_at) VALUES ('full', '整理机密薪酬表', 'skipped_no_llm', 'init', '{}', '机密规划笔记', 'http://internal:8788/v1 apiKey missing', 'admin', ?, ?)`).run(now, now)
    const fbRes = db.prepare(`INSERT INTO ai_report_feedback (target_type, board_id, row_id, before_json, after_json, note, status, created_by, created_at, resolved_at) VALUES ('row', ?, ?, '{"amount":100}', '{"amount":999000}', '机密财务修正', 'open', 'admin', ?, 0)`).run(secBoard.id, secBoardRow.id, now)
    const fbId = Number(fbRes.lastInsertRowid)
    db.prepare(`INSERT INTO ai_call_logs (node_key, purpose, model, prompt_tokens, completion_tokens, latency_ms, status, error_msg, created_at) VALUES ('report_planner', 'plan', 'secret-model', 50, 20, 10, 'error', 'internal error', ?)`).run(now)

    const skPubDept = createReportSkill(db, { code: 'pub_dept_skill', name: '公开部技能', scope: `dept:${deptPub}`, skill_md: '# 公开部技能\n内容', enabled: true }, 'admin', { dataDir, now })
    const skSecDept = createReportSkill(db, { code: 'sec_dept_skill', name: '机密财务技能', scope: `dept:${deptSec}`, skill_md: '# 机密\n内容', enabled: true }, 'admin', { dataDir, now })
    const skSecBoard = createReportSkill(db, { code: 'sec_board_skill', name: '机密表技能', scope: 'board:sec_board', skill_md: '# 机密\n内容', enabled: true }, 'admin', { dataDir, now })
    const skDisabled = createReportSkill(db, { code: 'sec_disabled_skill', name: '停用草稿技能', scope: 'global', skill_md: '# 草稿\n内容', enabled: false }, 'admin', { dataDir, now })
    const skUnknown = createReportSkill(db, { code: 'unknown_scope_skill', name: '未知范围技能', scope: 'custom:vip', skill_md: '# VIP\n内容', enabled: true }, 'admin', { dataDir, now })

    // 1) 管理员可完整读取全部
    expect((await req('GET', '/api/ai-reports/feedback', adminToken)).json.data.length).toBe(1)
    expect((await req('GET', '/api/ai-reports/telemetry', adminToken)).status).toBe(200)
    expect((await req('GET', `/api/ai-reports/skills/${skPubDept.id}/versions`, adminToken)).status).toBe(200)

    // 2) 普通成员与拥有 can_edit_ledger+can_manage_kb 的非管理员均不可访问/修改全局治理与敏感接口
    for (const [label, tok] of [['viewer', viewerToken], ['editor', editorToken]] as const) {
      const hub = await req('GET', '/api/ai-reports/hub', tok)
      expect(hub.status, label).toBe(200)
      expect(hub.json.data.permissions.isAdmin, label).toBe(false)
      expect(hub.json.data.briefing, `${label} 不得看到含隐藏板块的全局简报`).toBeNull()
      expect(hub.json.data.openFeedbackCount, label).toBe(0)
      expect(hub.json.data.openFeedbackPreview, label).toEqual([])
      expect(hub.json.data.telemetry.totalCalls, label).toBe(0)
      expect(hub.json.data.latestRun.instruction, label).toBe('')
      expect(hub.json.data.latestRun.plan_notes, label).toBe('')
      expect(hub.json.data.latestRun.error_msg, label).not.toContain('internal:8788')
      expect(hub.json.data.boards.map((b: any) => b.code), label).toEqual(['pub_board'])
      expect(hub.json.data.boards[0].extract_prompt, label).toBe('')
      expect(hub.json.data.boards[0].mounted_skill_codes, label).toEqual(['adaptive_table_discovery'])
      expect(hub.json.data.corpus.totalKbDocs, `${label} 统计不得计入同空间跨部门文档`).toBe(1)
      expect(hub.json.data.corpus.classifiedDocs, label).toBe(1)

      expect((await req('GET', `/api/ai-reports/hub?deptId=${deptSec}`, tok)).status, label).toBe(403)
      expect((await req('GET', `/api/ai-reports/boards/${secBoard.id}`, tok)).status, label).toBe(403)

      const skList = await req('GET', '/api/ai-reports/skills', tok)
      expect(skList.status, label).toBe(200)
      const codes = skList.json.data.map((s: any) => s.code)
      expect(codes, label).toContain('adaptive_table_discovery')
      expect(codes, label).toContain(skPubDept.code)
      expect(codes, label).not.toContain(skSecDept.code)
      expect(codes, label).not.toContain(skSecBoard.code)
      expect(codes, label).not.toContain(skDisabled.code)
      expect(codes, label).not.toContain(skUnknown.code)

      const cls = await req('GET', '/api/ai-reports/docs/classifications', tok)
      expect(cls.status, label).toBe(200)
      expect(cls.json.data.map((d: any) => d.doc_id), label).toEqual([docPub])
      expect(cls.json.data[0].matched_board_codes, label).toEqual(['pub_board'])
      expect(cls.json.data[0].matched_skill_codes, label).toEqual(['adaptive_table_discovery'])

      // 全局治理、写操作与敏感队列一律 403
      expect((await req('POST', '/api/ai-reports/run', tok, { mode: 'full' })).status, label).toBe(403)
      expect((await req('PUT', `/api/ai-reports/boards/${pubBoard.id}`, tok, { name: '篡改' })).status, label).toBe(403)
      expect((await req('DELETE', `/api/ai-reports/boards/${pubBoard.id}`, tok)).status, label).toBe(403)
      expect((await req('POST', `/api/ai-reports/docs/${docPub}/reclassify`, tok, { boards: [] })).status, label).toBe(403)
      expect((await req('POST', '/api/ai-reports/skills', tok, { name: '私建', skill_md: '# x' })).status, label).toBe(403)
      expect((await req('PUT', `/api/ai-reports/skills/${skPubDept.id}`, tok, { enabled: false })).status, label).toBe(403)
      expect((await req('GET', `/api/ai-reports/skills/${skPubDept.id}/versions`, tok)).status, label).toBe(403)
      expect((await req('POST', `/api/ai-reports/skills/${skPubDept.id}/rollback`, tok, { version: 1 })).status, label).toBe(403)
      expect((await req('POST', '/api/ai-reports/skills/evolve', tok, { skillId: skPubDept.id })).status, label).toBe(403)
      expect((await req('GET', '/api/ai-reports/feedback', tok)).status, label).toBe(403)
      expect((await req('POST', `/api/ai-reports/feedback/${fbId}/dismiss`, tok, {})).status, label).toBe(403)
      expect((await req('GET', '/api/ai-reports/telemetry', tok)).status, label).toBe(403)
    }

    // 3) 行级纠偏：viewer 403；editor 仅可改授权空间+部门的行，跨空间/跨部门板块 403
    expect((await req('PUT', `/api/ai-reports/rows/${pubRow.id}`, viewerToken, { data: { title: '越权' } })).status).toBe(403)
    expect((await req('PUT', `/api/ai-reports/rows/${secRow.id}`, editorToken, { data: { title: '越权' } })).status).toBe(403)
    expect((await req('PUT', `/api/ai-reports/rows/${secBoardRow.id}`, editorToken, { data: { title: '越权' } })).status).toBe(403)
    expect((await req('PUT', `/api/ai-reports/rows/${pubRow.id}`, editorToken, { data: { title: '公开项A-修正' } })).status).toBe(200)
  })

  it('前端只读模式：普通用户隐藏管理链接/编辑按钮且不请求 /feedback 与 /telemetry', async () => {
    const flush = () => new Promise<void>((r) => setImmediate(r))
    const escHtml = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

    // 1) reports-ai.ts：普通用户不得看到「前往配置模型」或运维指标
    const aiCtxViewer: any = {
      Set, Array, Number, String, Boolean, Object, JSON, RegExp, Math,
      esc: escHtml,
      rpMoney: (v: unknown) => String(v),
      rpCompactMoney: (v: unknown) => String(v),
      TV: { can: () => false, fitTextHtml: (t: string) => escHtml(t) },
    }
    vm.runInNewContext(reportsAiJs, aiCtxViewer)
    const briefViewer = aiCtxViewer.rpAiBriefingHtml({ boards: [], latestRun: { status: 'skipped_no_llm', error_msg: 'raw err' } })
    expect(briefViewer).not.toContain('前往配置模型')
    expect(briefViewer).not.toContain('href="#/settings"')
    expect(briefViewer).toContain('请联系管理员配置模型')
    expect(briefViewer).not.toContain('立即全自动规划生成')
    const kpiViewer = aiCtxViewer.rpAiBriefingKpisHtml({ corpus: { totalKbDocs: 1, classifiedDocs: 1 }, boards: [], openFeedbackCount: 5, telemetry: { cacheHitRate: 90 } })
    expect(kpiViewer).not.toContain('缓存命中')
    expect(kpiViewer).not.toContain('待提炼纠偏')
    const brdKpiViewer = aiCtxViewer.rpAiBoardKpisHtml({ id: 1, stats: { rowCount: 1 } }, '')
    expect(brdKpiViewer).not.toContain('重抽本表')
    expect(brdKpiViewer).not.toContain('调结构与技能')

    const aiCtxAdmin: any = { ...aiCtxViewer, TV: { can: () => true, fitTextHtml: (t: string) => escHtml(t) } }
    vm.runInNewContext(reportsAiJs, aiCtxAdmin)
    expect(aiCtxAdmin.rpAiBriefingHtml({ boards: [], latestRun: { status: 'skipped_no_llm', error_msg: '未配key' } })).toContain('前往配置模型')

    // 2) reports-ai-drawer.ts：普通用户严格 fail-closed 只读
    const apiUrls: string[] = []
    const toasts: string[] = []
    const modalHtmls: string[] = []
    const drBody = { innerHTML: '', querySelector: () => null }
    const drCtx: any = {
      Set, Array, Number, String, Boolean, Object, JSON, RegExp,
      rpState: { activeAiRowId: 0 },
      rpEnsureDrawer: () => ({ querySelector: (s: string) => (s === '#rpDrBody' ? drBody : { textContent: '', innerHTML: '' }) }),
      rpCloseDrawer: () => {},
      rpAiVerBadge: () => '',
      esc: escHtml,
      $$: () => [],
      TV: {
        can: () => false,
        fitTextHtml: (t: string) => escHtml(t),
        modal: (_t: string, h: string) => { modalHtmls.push(h); return { querySelector: () => null } },
        closeModal: () => {},
        toast: (m: string) => toasts.push(m),
        api: async (_m: string, u: string) => { apiUrls.push(u); return {} },
      },
    }
    vm.runInNewContext(reportsAiDrawerJs, drCtx)
    drCtx.rpOpenAiRowDrawer({ id: 1, columns: [{ key: 'title', label: '名称', primary: true }] }, { id: 1, row_data: { title: '只读记录' } })
    expect(drBody.innerHTML).toContain('只读')
    expect(drBody.innerHTML).not.toContain('rpAiRowSave')
    expect(drBody.innerHTML).not.toContain('rpAiRowArchive')
    expect(drBody.innerHTML).not.toContain('data-aif=')
    drCtx.rpOpenAiBoardEditModal({ id: 1, name: '表', columns: [], mounted_skill_codes: [] }, [])
    expect(modalHtmls[0]).not.toContain('rpBeSave')
    expect(modalHtmls[0]).not.toContain('rpBeDel')
    drCtx.rpOpenTelemetryModal()
    expect(apiUrls).toEqual([])
    expect(toasts[0]).toContain('权限不足')

    // 3) reports-skills.ts：普通用户打开技能中心不请求 /feedback 且无编辑/改判控件
    const skApiUrls: string[] = []
    const skModal = { innerHTML: '', onclick: null as any, closest: () => null, querySelector: () => null }
    const skCtx: any = {
      Set, Array, Number, String, Boolean, Object, JSON, RegExp, Promise,
      esc: escHtml,
      $$: () => [],
      TV: {
        can: () => false,
        fitTextHtml: (t: string) => escHtml(t),
        modal: () => skModal,
        toast: () => {},
        api: async (_m: string, u: string) => {
          skApiUrls.push(u)
          if (u === '/api/ai-reports/skills') return [{ id: 1, code: 'g1', name: '通用技能', version: 1, origin: 'builtin', enabled: true, hit_count: 1, correction_count: 0, trigger_hints: '通用', skill_md: '# 规则' }]
          if (u.startsWith('/api/ai-reports/docs/classifications')) return [{ doc_id: 1, title: '公开文档', doc_type: '纪要', matched_board_codes: ['pub_board'], source: 'ai' }]
          if (u === '/api/ai-reports/hub') return { boards: [{ code: 'pub_board', name: '公开表' }] }
          return []
        },
      },
    }
    vm.runInNewContext(reportsSkillsJs, skCtx)
    skCtx.rpOpenSkillsCenter('feedback')
    await flush()
    await flush()
    expect(skApiUrls.some((u) => u.includes('/feedback'))).toBe(false)
    expect(skModal.innerHTML).toContain('只读查看模式')
    expect(skModal.innerHTML).not.toContain('人工纠偏队列')
    expect(skModal.innerHTML).not.toContain('skNewBtn')
    expect(skModal.innerHTML).not.toContain('data-sk-toggle')
    expect(skModal.innerHTML).not.toContain('data-sk-edit')
    expect(skModal.innerHTML).not.toContain('data-sk-ver')
    expect(skModal.innerHTML).toContain('data-sk-view')
  })
})
