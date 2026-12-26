import type { Db } from './db.js'
import { normalizeName } from './dedup.js'
import type { ContractCandidate, ContractProgressRow, EntityAliasRow, EntityType } from './types.js'

// ==================== 别名表（受控小表，加载后内存匹配） ====================

interface AliasLiteRow {
  id: number
  canonical_name: string
  alias_name: string
  entity_type: EntityType
  created_by: string
  created_at: number
}

export function loadEntityAliases(db: Db, limit = 5000): AliasLiteRow[] {
  const safeLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 5000)))
  return db
    .prepare(
      `SELECT id, canonical_name, alias_name, entity_type, created_by, created_at
       FROM entity_aliases ORDER BY LENGTH(alias_name) DESC, id ASC LIMIT ?`,
    )
    .all(safeLimit) as AliasLiteRow[]
}

const loadAliasRows = loadEntityAliases

export function resolveCanonicalNameWithAliases(
  rows: ReadonlyArray<{ canonical_name: string; alias_name: string }>,
  name: string | null | undefined,
): string {
  const raw = (name ?? '').trim()
  if (!raw) return ''
  const key = normalizeName(raw)
  if (!key) return raw
  for (const row of rows) {
    if (normalizeName(row.alias_name) === key) return row.canonical_name
  }
  for (const row of rows) {
    if (normalizeName(row.canonical_name) === key) return row.canonical_name
  }
  return raw
}

const resolveWithRows = resolveCanonicalNameWithAliases

// 将名称还原为标准客户名：先匹配别名，再匹配标准名本身，否则返回 trim 后的原名
export function resolveCanonicalName(db: Db, name: string | null | undefined): string {
  return resolveCanonicalNameWithAliases(loadEntityAliases(db), name)
}

// 学习/更新别名；已存在则忽略或更新指向，不重复插入
export function learnAlias(
  db: Db,
  input: {
    canonical_name: string
    alias_name: string
    entity_type?: EntityType
    created_by?: string
  },
): { ok: boolean } {
  const canonical = (input.canonical_name ?? '').trim()
  const alias = (input.alias_name ?? '').trim()
  if (!canonical || !alias) return { ok: false }
  const aliasKey = normalizeName(alias)
  const canonicalKey = normalizeName(canonical)
  if (!aliasKey || !canonicalKey) return { ok: false }
  // 别名与标准名等价时无需落库
  if (aliasKey === canonicalKey) return { ok: false }

  const entityType: EntityType = input.entity_type === 'internal_entity' ? 'internal_entity' : 'customer'
  const rows = loadAliasRows(db)

  const existing = rows.find((r) => normalizeName(r.alias_name) === aliasKey)
  if (existing) {
    if (existing.canonical_name !== canonical || existing.entity_type !== entityType) {
      db.prepare(`UPDATE entity_aliases SET canonical_name = ?, entity_type = ? WHERE id = ?`).run(
        canonical,
        entityType,
        existing.id,
      )
    }
    return { ok: true }
  }

  // 别名撞上某个已是标准名的名称时，避免形成环
  if (rows.some((r) => normalizeName(r.canonical_name) === aliasKey)) return { ok: false }

  db.prepare(
    `INSERT INTO entity_aliases (canonical_name, alias_name, entity_type, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(canonical, alias, entityType, input.created_by ?? 'system', Date.now())
  return { ok: true }
}

export function getAliasByAliasName(db: Db, aliasName: string): EntityAliasRow | null {
  const rows = loadAliasRows(db)
  const key = normalizeName(aliasName)
  const hit = rows.find((r) => normalizeName(r.alias_name) === key)
  return hit ? (hit as EntityAliasRow) : null
}

// ==================== 项目关键词提取 ====================

const SPLIT_RE = /[\s()[\]{}<>（）【】《》「」『』〈〉,，.。、;；:：!！?？"'“”‘’`~·\-—–_/\\|]+/

export function extractProjectKeywords(...texts: Array<string | null | undefined>): string[] {
  const out = new Set<string>()
  for (const text of texts) {
    const raw = (text ?? '').trim()
    if (!raw) continue
    const whole = normalizeName(raw)
    if (whole.length >= 2) out.add(whole)
    for (const part of raw.split(SPLIT_RE)) {
      const norm = normalizeName(part)
      if (norm.length >= 2) out.add(norm)
    }
  }
  return [...out]
}

// ==================== 合同匹配打分 ====================

export interface ScoreContractsInput {
  record_type: 'invoice' | 'payment'
  fields: Record<string, any>
  contract_id?: number | null
}

export interface ContractScoreResult {
  candidates: ContractCandidate[]
  suggested_contract_id: number | null
  auto_selected: boolean
}

export const AUTO_SELECT_MIN_SCORE = 70
export const AUTO_SELECT_MIN_LEAD = 20
export const MAX_CANDIDATES = 3

function pickText(fields: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const v = fields[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return ''
}

function pickNumber(fields: Record<string, any>, keys: string[]): number | null {
  for (const k of keys) {
    const v = fields[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v.replace(/[,，\s¥￥]/g, ''))
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

/**
 * 对一条发票/收款记录打分匹配合同：
 * - contract_no 精确（忽略空格大小写）+100
 * - 标准客户名一致（别名展开后）+40，包含 +20
 * - 项目关键词命中 +30
 * - 金额不超过该合同未收尾款 +10
 * 最高分 ≥70 且领先第二名 ≥20 才 auto_selected；候选按分数倒序取前 3。
 */
export function scoreContractsForRecord(db: Db, input: ScoreContractsInput): ContractScoreResult {
  const fields = (input.fields ?? {}) as Record<string, any>

  // 显式指定合同：直接锁定，无需打分
  if (typeof input.contract_id === 'number' && Number.isInteger(input.contract_id) && input.contract_id > 0) {
    const exists = db
      .prepare(`SELECT id FROM contracts WHERE id = ?`)
      .get(input.contract_id) as { id: number } | undefined
    if (exists) {
      return {
        candidates: [{ contract_id: exists.id, score: 100, reasons: ['contract_id_explicit'] }],
        suggested_contract_id: exists.id,
        auto_selected: true,
      }
    }
  }

  const rows = loadAliasRows(db)
  const contractNo = pickText(fields, ['contract_no', 'contractNo'])
  const rawCustomer = pickText(fields, [
    'customer_name',
    'customerName',
    'buyer_name',
    'buyerName',
    'payer_name',
    'payerName',
    'customer',
  ])
  const canonicalCustomer = resolveWithRows(rows, rawCustomer)
  const customerKeys = new Set<string>()
  for (const n of [rawCustomer, canonicalCustomer]) {
    const k = normalizeName(n)
    if (k) customerKeys.add(k)
  }
  const keywords = extractProjectKeywords(
    pickText(fields, ['project_name', 'projectName']),
    pickText(fields, ['project_or_product', 'projectOrProduct']),
    pickText(fields, ['summary', 'note']),
  )
  const amount = pickNumber(fields, ['amount', 'total_amount', 'totalAmount'])

  const contracts = db
    .prepare(`SELECT * FROM v_contract_progress ORDER BY id DESC LIMIT 500`)
    .all() as ContractProgressRow[]

  const scored: ContractCandidate[] = []
  for (const contract of contracts) {
    let score = 0
    const reasons: string[] = []

    // 1) 合同号精确
    const inNo = normalizeName(contractNo)
    if (inNo && inNo === normalizeName(contract.contract_no ?? '')) {
      score += 100
      reasons.push('contract_no_exact')
    }

    // 2) 标准客户名（别名还原后）一致 +40 / 包含 +20
    const contractCanonical = normalizeName(resolveWithRows(rows, contract.customer_name))
    const contractRaw = normalizeName(contract.customer_name)
    if (contractCanonical || contractRaw) {
      const contractKeys = new Set<string>()
      if (contractCanonical) contractKeys.add(contractCanonical)
      if (contractRaw) contractKeys.add(contractRaw)
      const customerList = [...customerKeys]
      const contractList = [...contractKeys]
      if (customerList.length > 0 && contractList.length > 0) {
        if (customerList.some((c) => contractList.includes(c))) {
          score += 40
          reasons.push('customer_exact')
        } else if (
          customerList.some((c) => contractList.some((k) => k.includes(c) || c.includes(k)))
        ) {
          score += 20
          reasons.push('customer_contains')
        }
      }
    }

    // 3) 项目关键词命中
    const projectNorm = normalizeName(contract.project_name)
    if (projectNorm && keywords.length > 0) {
      const hit = keywords.some((kw) => {
        const k = normalizeName(kw)
        if (k.length < 2) return false
        if (projectNorm.includes(k)) return true
        return projectNorm.length >= 4 && k.includes(projectNorm)
      })
      if (hit) {
        score += 30
        reasons.push('project_keyword')
      }
    }

    // 4) 金额不超过该合同未收尾款（按分比较避免浮点误差）
    if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
      const amountCents = Math.round(amount * 100)
      const unpaidCents = Math.round(Number(contract.unpaid_amount) * 100)
      if (amountCents <= unpaidCents) {
        score += 10
        reasons.push('amount_within_unpaid')
      }
    }

    if (score > 0) scored.push({ contract_id: contract.id, score, reasons })
  }

  scored.sort((a, b) => b.score - a.score || a.contract_id - b.contract_id)
  const top = scored[0]
  const second = scored[1]
  const autoSelected = Boolean(
    top && top.score >= AUTO_SELECT_MIN_SCORE && (!second || top.score - second.score >= AUTO_SELECT_MIN_LEAD),
  )

  return {
    candidates: scored.slice(0, MAX_CANDIDATES),
    suggested_contract_id: autoSelected && top ? top.contract_id : null,
    auto_selected: autoSelected,
  }
}
