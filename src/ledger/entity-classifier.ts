import { writeAuditLog, type Db } from './db.js'
import { loadEntityAliases } from './matcher.js'
import type { EntityProfileRow, EntityRelation } from './types.js'

export const ENTITY_RELATIONS: readonly EntityRelation[] = [
  'self',
  'branch',
  'subcontractor',
  'partner',
  'client',
  'unknown',
] as const

export const ENTITY_RELATION_LABELS: Record<EntityRelation, string> = {
  self: '本公司',
  branch: '分公司',
  subcontractor: '分包商',
  partner: '合作单位',
  client: '客户',
  unknown: '待确认',
}

export interface EntityClassification {
  relation: EntityRelation
  matchedName: string
  reason: string
  needsReview: number
}

export interface ParsedGuidanceRule {
  entity_name: string
  relation: EntityRelation
  confidence: number
  reason: string
}

const GENERIC_FOLDER_TOKENS = new Set([
  '资质整理',
  '资质',
  '执照',
  '证照',
  '营业执照',
  '资质证书',
  '企业证照',
  '证书',
  '扫描件',
  '归档',
  '资料',
  '原件',
  '附件',
  'pdf',
  'jpg',
  'png',
])

const ENTITY_HINT_PARENTS = /资质|执照|证照|证书|分包|合作|单位|供应商|委外/

function norm(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toLowerCase()
}

function asText(value: unknown): string {
  return String(value ?? '').trim()
}

function cleanEntityCandidate(raw: string): string {
  return raw
    .trim()
    .replace(/^[「『“"'（(【\[]+|[」』”"'）)】\]]+$/g, '')
    .replace(/^(?:其实|另外|还有|其中|这个|那个|这里面|里面的|文件夹里的|目录里的|关于|至于|把|将)/, '')
    .replace(/(?:这个|那个|他们|它们|的资料|的执照|的资质|的证照|的证书|应该|其实|都|均|也|还是|本来)+$/g, '')
    .trim()
}

/**
 * 从文件路径中提取可能的外部单位文件夹名（例如 `资质整理/中凡/营业执照.pdf` -> `中凡`）。
 */
export function extractFolderEntityHint(sourceRef: string): string {
  const raw = asText(sourceRef).replace(/\\/g, '/')
  if (!raw) return ''
  // 去掉空间前缀如 `nas:1:` / `space:2:`
  const cleaned = raw.replace(/^[a-z]+:\d+:/i, '').split('::').join('/')
  const parts = cleaned.split('/').map((p) => p.trim()).filter(Boolean)
  if (parts.length <= 1) return ''
  // 倒数第二个通常是直接父目录
  const dirParts = parts.slice(0, -1)
  for (let i = dirParts.length - 1; i >= 0; i--) {
    const seg = dirParts[i]
    if (GENERIC_FOLDER_TOKENS.has(seg.toLowerCase())) continue
    if (/^\d{4}(?:年|-\d{2})?$/.test(seg)) continue
    // 如 `资质整理（中凡、兴发、中欧）` 不直接当单个单位名
    if (/[、，,\/]/.test(seg) && ENTITY_HINT_PARENTS.test(seg)) continue
    if (i > 0 && ENTITY_HINT_PARENTS.test(dirParts[i - 1])) return seg
    if (ENTITY_HINT_PARENTS.test(dirParts[0])) return seg
  }
  return ''
}

function matchHaystack(haystack: string, name: string): boolean {
  const h = norm(haystack)
  const n = norm(name)
  if (!h || !n || n.length < 2) return false
  return h.includes(n)
}

function isValidRelation(v: unknown): v is EntityRelation {
  return typeof v === 'string' && (ENTITY_RELATIONS as readonly string[]).includes(v)
}

// ==================== 规则库 CRUD ====================

export function listEntityProfiles(
  db: Db,
  opts: { relation?: string; search?: string; limit?: number; offset?: number } = {},
): EntityProfileRow[] {
  const conds: string[] = []
  const params: unknown[] = []
  const rel = asText(opts.relation)
  if (rel) {
    if (!isValidRelation(rel)) throw new Error('单位关系类型无效')
    conds.push('relation = ?')
    params.push(rel)
  }
  const search = asText(opts.search)
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    conds.push(`(entity_name LIKE ? ESCAPE '\\' OR guidance_text LIKE ? ESCAPE '\\')`)
    params.push(like, like)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const rawLimit = Number(opts.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 500
  const rawOffset = Number(opts.offset)
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
  return db
    .prepare(
      `SELECT * FROM entity_profiles ${where}
       ORDER BY LENGTH(entity_name) DESC, updated_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as EntityProfileRow[]
}

export function upsertEntityProfile(
  db: Db,
  input: {
    entity_name?: string
    entityName?: string
    relation?: string
    guidance_text?: string
    guidanceText?: string
    source?: 'auto' | 'manual' | 'guidance'
  },
  username = 'system',
  now = Date.now(),
): EntityProfileRow {
  const entityName = cleanEntityCandidate(asText(input.entity_name ?? input.entityName))
  if (!entityName) throw new Error('单位名称不能为空')
  const rawRel = asText(input.relation) || 'unknown'
  if (!isValidRelation(rawRel)) throw new Error('单位关系类型无效')
  const guidanceText = asText(input.guidance_text ?? input.guidanceText)
  const source =
    input.source === 'auto' || input.source === 'guidance' || input.source === 'manual'
      ? input.source
      : 'manual'
  db.prepare(
    `INSERT INTO entity_profiles
       (entity_name, relation, guidance_text, source, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_name) DO UPDATE SET
       relation = excluded.relation,
       guidance_text = CASE WHEN excluded.guidance_text != '' THEN excluded.guidance_text ELSE entity_profiles.guidance_text END,
       source = excluded.source,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).run(entityName, rawRel, guidanceText, source, username || 'system', now, now)

  // 自有主体同步写入内部别名库（幂等），方便后续合同/发票识别复用
  if (rawRel === 'self' || rawRel === 'branch') {
    db.prepare(
      `INSERT OR IGNORE INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
       VALUES (?, ?, 'internal_entity', ?, ?)`,
    ).run(entityName, entityName, username || 'system', now)
  }
  return db
    .prepare(`SELECT * FROM entity_profiles WHERE entity_name = ?`)
    .get(entityName) as EntityProfileRow
}

export function deleteEntityProfile(
  db: Db,
  id: number,
  username?: string,
  now = Date.now(),
): boolean {
  const row = db.prepare(`SELECT * FROM entity_profiles WHERE id = ?`).get(id) as
    | EntityProfileRow
    | undefined
  if (!row) return false
  const info = db.prepare(`DELETE FROM entity_profiles WHERE id = ?`).run(id)
  if (username && info.changes > 0) {
    writeAuditLog(
      db,
      {
        username,
        action: 'delete_entity_profile',
        target_type: 'entity_profile',
        target_id: id,
        summary: `删除单位关系档案 #${id}：${row.entity_name}（${ENTITY_RELATION_LABELS[row.relation]}）`,
        snapshot: row,
      },
      now,
    )
  }
  return info.changes > 0
}

// ==================== 自动归属判断 ====================

interface MatchRule {
  name: string
  relation: EntityRelation
  reason: string
}

function loadKnownRules(db: Db): MatchRule[] {
  const rules: MatchRule[] = []
  const add = (name: unknown, relation: EntityRelation, reason: string): void => {
    const clean = asText(name)
    if (clean.length < 2) return
    rules.push({ name: clean, relation, reason })
  }

  // 1. 人工/引导沉淀的单位关系档案优先级最高
  try {
    const profiles = db
      .prepare(`SELECT entity_name, relation, source FROM entity_profiles WHERE relation != 'unknown' ORDER BY updated_at DESC LIMIT 500`)
      .all() as Array<{ entity_name: string; relation: EntityRelation; source: string }>
    for (const p of profiles) {
      const srcLabel = p.source === 'guidance' ? '用户白话引导' : p.source === 'manual' ? '单位关系档案' : '自动档案'
      add(p.entity_name, p.relation, `命中${srcLabel}：${p.entity_name}（${ENTITY_RELATION_LABELS[p.relation]}）`)
    }
  } catch {
    /* ignore */
  }

  // 2. 主体别名表（复用统一受限查询）
  try {
    const aliases = loadEntityAliases(db, 500)
    for (const a of aliases) {
      const rel: EntityRelation = a.entity_type === 'internal_entity' ? 'self' : 'client'
      const label = rel === 'self' ? '内部主体别名' : '客户别名'
      add(a.alias_name, rel, `命中${label}：${a.alias_name}`)
      add(a.canonical_name, rel, `命中${label}：${a.canonical_name}`)
    }
  } catch {
    /* ignore */
  }

  // 3. 委外分包与设计委外名录 -> subcontractor
  try {
    const subs = db
      .prepare(`SELECT DISTINCT vendor_name FROM contract_subcontracts WHERE vendor_name != '' LIMIT 500`)
      .all() as Array<{ vendor_name: string }>
    for (const s of subs) add(s.vendor_name, 'subcontractor', `命中合同分包记录：${s.vendor_name}`)
  } catch {
    /* ignore */
  }
  try {
    const vendors = db
      .prepare(`SELECT DISTINCT name FROM design_vendors WHERE name != '' LIMIT 500`)
      .all() as Array<{ name: string }>
    for (const v of vendors) add(v.name, 'subcontractor', `命中设计委外名录：${v.name}`)
  } catch {
    /* ignore */
  }

  // 4. 合同签约主体 -> self；合同客户 -> client
  try {
    const signers = db
      .prepare(`SELECT DISTINCT signing_entity FROM contracts WHERE signing_entity != '' LIMIT 500`)
      .all() as Array<{ signing_entity: string }>
    for (const s of signers) add(s.signing_entity, 'self', `命中合同签约主体：${s.signing_entity}`)
  } catch {
    /* ignore */
  }
  try {
    const customers = db
      .prepare(`SELECT DISTINCT customer_name FROM contracts WHERE customer_name != '' LIMIT 500`)
      .all() as Array<{ customer_name: string }>
    for (const c of customers) add(c.customer_name, 'client', `命中合同客户记录：${c.customer_name}`)
  } catch {
    /* ignore */
  }

  return rules
}

function findBestRule(rules: MatchRule[], text: string): MatchRule | null {
  if (!text) return null
  let best: MatchRule | null = null
  for (const r of rules) {
    if (!matchHaystack(text, r.name)) continue
    if (!best || norm(r.name).length > norm(best.name).length) {
      best = r
    }
  }
  return best
}

export function classifyEntityWithRules(
  rules: MatchRule[],
  input: { holderEntity?: string; certName?: string; sourceRef?: string },
): EntityClassification {
  const holder = asText(input.holderEntity)
  const certName = asText(input.certName)
  const sourceRef = asText(input.sourceRef)
  const folderHint = extractFolderEntityHint(sourceRef)

  // 先查明确的持有主体，再查路径提示，最后查证照标题
  const checks = [holder, folderHint, sourceRef, certName]
  // 按优先级分层匹配：entity_profiles 排在最前，避免别名模糊匹配压过用户明确引导
  const profileRules = rules.filter((r) => r.reason.startsWith('命中用户白话引导') || r.reason.startsWith('命中单位关系档案') || r.reason.startsWith('命中自动档案'))
  const fallbackRules = rules.filter((r) => !profileRules.includes(r))

  for (const tier of [profileRules, fallbackRules]) {
    for (const hay of checks) {
      const hit = findBestRule(tier, hay)
      if (hit) {
        return {
          relation: hit.relation,
          matchedName: hit.name,
          reason: hit.reason,
          needsReview: 0,
        }
      }
    }
  }

  const guess = holder || folderHint
  return {
    relation: 'unknown',
    matchedName: guess,
    reason: guess
      ? `暂未识别「${guess}」与本公司的关系，请用白话文告知（如本公司/分公司/分包商/合作单位）`
      : '缺少持有主体信息，请补充说明归属关系',
    needsReview: 1,
  }
}

export function classifyEntity(
  db: Db,
  input: { holderEntity?: string; certName?: string; sourceRef?: string },
): EntityClassification {
  return classifyEntityWithRules(loadKnownRules(db), input)
}

// ==================== 白话文引导解析（AI 优先 + 离线中文兜底） ====================

function inferRelationFromPhrase(phrase: string): EntityRelation | null {
  const p = asText(phrase)
  if (!p) return null
  if (/分公司|分支机构|驻外分部/.test(p)) return 'branch'
  if (/总公司|本公司|我们公司|自己公司|自有|母公司|我司|集团总部|本单位|我们自己|自己的/.test(p)) return 'self'
  if (/分包|委外|外包|供应商|协作方/.test(p)) return 'subcontractor'
  if (/合作|联合体|联营|投标伙伴|友商|挂靠|借用|伙伴/.test(p)) return 'partner'
  if (/客户|甲方|业主|发包人|建设单位/.test(p)) return 'client'
  return null
}

function splitEntityList(raw: string): string[] {
  const stripped = raw
    .replace(/(?:文件夹|目录)?(?:里|中|下)?的/g, ' ')
    .replace(/[（(][^）)]*[）)]/g, ' ')
  return stripped
    .split(/[、，,和与及\/]+|\s+/)
    .map(cleanEntityCandidate)
    .filter((name) => name.length >= 2 && !/^(我们|他们|这些|那些|公司|单位|执照|资质|证书|其余|其他)$/.test(name))
}

export function parsePlainGuidanceOffline(text: string): ParsedGuidanceRule[] {
  const raw = asText(text)
  if (!raw) return []
  const byName = new Map<string, ParsedGuidanceRule>()
  // 按中文句号、分号、换行以及"逗号+新主语谓语"拆成独立从句
  const segments = raw
    .split(/[。；;!\n！]+/)
    .flatMap((s) => s.split(/[，,](?=[^，,]{1,40}(?:是|属于|算作?|归为|归类为|作为|当成))/))
    .map((s) => s.trim())
    .filter(Boolean)

  const clauseRe = /^(.+?)\s*(?:应该|其实|都|均|也|本来|暂时)?(?:是|属于|算作?|归为|归类为|作为|当成)\s*(.+)$/
  for (const seg of segments) {
    const m = clauseRe.exec(seg)
    if (!m) continue
    const relation = inferRelationFromPhrase(m[2])
    if (!relation) continue
    const entities = splitEntityList(m[1])
    for (const name of entities) {
      byName.set(norm(name), {
        entity_name: name,
        relation,
        confidence: 0.9,
        reason: `由白话文「${seg.slice(0, 60)}」解析为${ENTITY_RELATION_LABELS[relation]}`,
      })
    }
  }
  return Array.from(byName.values())
}

function extractJsonObject(raw: string): any {
  const text = asText(raw)
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced ? fenced[1].trim() : text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1))
  }
  return JSON.parse(candidate)
}

export async function parsePlainGuidance(
  text: string,
  opts: { llm?: any; candidates?: string[] } = {},
): Promise<{ mode: 'llm' | 'offline'; rules: ParsedGuidanceRule[] }> {
  const trimmed = asText(text)
  if (!trimmed) return { mode: 'offline', rules: [] }

  const llm = opts.llm
  const canUseLlm =
    llm &&
    typeof llm.chat === 'function' &&
    (typeof llm.isConfigured !== 'function' || llm.isConfigured())

  if (canUseLlm) {
    try {
      const hintLine =
        opts.candidates && opts.candidates.length > 0
          ? `\n系统中待确认的单位/目录候选：${opts.candidates.slice(0, 30).join('、')}`
          : ''
      const reply = await llm.chat(
        [
          {
            role: 'system',
            content:
              '你是企业资质归属解析助手。根据用户的中文白话说明，把每个提到的单位归类为以下枚举之一：' +
              'self(本公司/总公司/母公司)、branch(分公司/分支机构)、subcontractor(分包商/委外单位/供应商)、' +
              'partner(合作单位/联合体/投标伙伴)、client(客户/甲方/业主)。' +
              '严格只输出 JSON 对象：{"rules":[{"entity_name":"单位名","relation":"枚举","reason":"简短中文原因"}]}，不要输出多余文字。',
          },
          { role: 'user', content: `${trimmed}${hintLine}` },
        ],
        { temperature: 0.1, maxTokens: 800 },
      )
      const parsed = extractJsonObject(String(reply ?? ''))
      const rawRules = Array.isArray(parsed?.rules) ? parsed.rules : []
      const rules: ParsedGuidanceRule[] = []
      const seen = new Set<string>()
      for (const item of rawRules) {
        const name = cleanEntityCandidate(asText(item?.entity_name ?? item?.entityName ?? item?.name))
        const rel = asText(item?.relation)
        if (!name || !isValidRelation(rel) || rel === 'unknown') continue
        const key = norm(name)
        if (seen.has(key)) continue
        seen.add(key)
        rules.push({
          entity_name: name,
          relation: rel,
          confidence: 0.95,
          reason: asText(item?.reason) || `AI 根据引导识别为${ENTITY_RELATION_LABELS[rel]}`,
        })
      }
      if (rules.length > 0) return { mode: 'llm', rules }
    } catch {
      /* 模型异常时回退离线中文解析 */
    }
  }

  return { mode: 'offline', rules: parsePlainGuidanceOffline(trimmed) }
}

// ==================== 批量重算与规则落库 ====================

export function collectUncertainEntityCandidates(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT holder_entity, source_ref FROM company_certs
       WHERE is_latest = 1 AND (needs_review = 1 OR entity_relation = 'unknown')
       LIMIT 200`,
    )
    .all() as Array<{ holder_entity: string; source_ref: string }>
  const set = new Set<string>()
  for (const r of rows) {
    const h = asText(r.holder_entity)
    if (h) set.add(h)
    const hint = extractFolderEntityHint(r.source_ref)
    if (hint) set.add(hint)
  }
  return Array.from(set)
}

export function reclassifyCompanyCerts(
  db: Db,
  opts: { onlyNeedsReview?: boolean; guidanceText?: string; matchedEntities?: string[] } = {},
): { scanned: number; updated: number; remainingNeedsReview: number } {
  const rules = loadKnownRules(db)
  const where = opts.onlyNeedsReview
    ? `is_latest = 1 AND (needs_review = 1 OR entity_relation = 'unknown')`
    : `is_latest = 1`
  const rows = db
    .prepare(
      `SELECT id, cert_name, holder_entity, source_ref, entity_relation, relation_reason, needs_review, user_guidance
       FROM company_certs WHERE ${where}`,
    )
    .all() as Array<{
    id: number
    cert_name: string
    holder_entity: string
    source_ref: string
    entity_relation: EntityRelation
    relation_reason: string
    needs_review: number
    user_guidance: string
  }>

  const upd = db.prepare(
    `UPDATE company_certs
     SET entity_relation = ?, relation_reason = ?, needs_review = ?, user_guidance = ?
     WHERE id = ?`,
  )
  let updated = 0
  const guidanceText = asText(opts.guidanceText)
  const guidedSet =
    Array.isArray(opts.matchedEntities) && opts.matchedEntities.length > 0
      ? new Set(opts.matchedEntities.map(norm))
      : null
  for (const r of rows) {
    const cls = classifyEntityWithRules(rules, {
      holderEntity: r.holder_entity,
      certName: r.cert_name,
      sourceRef: r.source_ref,
    })
    const hitGuidedEntity = guidedSet === null || guidedSet.has(norm(cls.matchedName))
    const nextGuidance =
      cls.needsReview === 0 && guidanceText && hitGuidedEntity ? guidanceText : r.user_guidance
    if (
      cls.relation !== r.entity_relation ||
      cls.reason !== r.relation_reason ||
      cls.needsReview !== Number(r.needs_review) ||
      nextGuidance !== r.user_guidance
    ) {
      upd.run(cls.relation, cls.reason, cls.needsReview, nextGuidance, r.id)
      updated++
    }
  }
  const rem = db
    .prepare(
      `SELECT COUNT(*) AS c FROM company_certs
       WHERE is_latest = 1 AND (needs_review = 1 OR entity_relation = 'unknown')`,
    )
    .get() as { c: number } | undefined
  return {
    scanned: rows.length,
    updated,
    remainingNeedsReview: Number(rem?.c ?? 0),
  }
}

export function applyGuidanceAndReclassify(
  db: Db,
  rules: ParsedGuidanceRule[],
  guidanceText: string,
  username: string,
  now = Date.now(),
): {
  savedProfiles: EntityProfileRow[]
  updatedCerts: number
  remainingNeedsReview: number
} {
  const savedProfiles: EntityProfileRow[] = []
  const tx = db.transaction(() => {
    for (const rule of rules) {
      if (!rule.entity_name || !isValidRelation(rule.relation)) continue
      const saved = upsertEntityProfile(
        db,
        {
          entity_name: rule.entity_name,
          relation: rule.relation,
          guidance_text: guidanceText || rule.reason,
          source: 'guidance',
        },
        username,
        now,
      )
      savedProfiles.push(saved)
    }
    const stat = reclassifyCompanyCerts(db, {
      onlyNeedsReview: false,
      guidanceText,
      matchedEntities: savedProfiles.map((p) => p.entity_name),
    })
    if (username && savedProfiles.length > 0) {
      writeAuditLog(
        db,
        {
          username,
          action: 'apply_entity_guidance',
          target_type: 'entity_profile',
          target_id: savedProfiles.map((p) => p.id).join(','),
          summary: `保存 ${savedProfiles.length} 条单位关系规则并重分类 ${stat.updated} 条证照`,
          snapshot: { guidanceText, rules, updatedCerts: stat.updated },
        },
        now,
      )
    }
    return stat
  })
  const stat = tx()
  return {
    savedProfiles,
    updatedCerts: stat.updated,
    remainingNeedsReview: stat.remainingNeedsReview,
  }
}
