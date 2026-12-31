// 四级索引漏斗（L0–L3）统一策略解析器：纯函数 + 规则加载
// 优先级：单文件手动覆写 > .ragignore (L1) > space_index_rules > file-tagger 自动晋升 > 空间默认 index_mode
import type Database from 'better-sqlite3'
import { classifyFileTags } from '../ledger/file-tagger.js'
import type { IndexLevel, MountSpaceRow, SpaceIndexMode, SpaceIndexRuleRow } from '../ledger/types.js'
import { isIgnored, parseIgnoreRulesText, type IgnoreRule, type IgnoreRules } from './ignore.js'

export type { IndexLevel, SpaceIndexMode }

export type IndexRuleSource =
  | 'file_override'
  | 'ragignore'
  | 'space_rule'
  | 'file_tagger'
  | 'space_default'

export interface ResolvedIndexPolicy {
  level: IndexLevel
  allowOcr: boolean
  allowImageOcr: boolean
  allowEmbed: boolean
  allowLedgerExtract: boolean
  contextNote: string
  matchedRuleSource: IndexRuleSource
  matchedRuleId: number | null
  matchedTagCodes: string[]
}

// 与 crates/tv-worker/src/classify.rs 和 src/ingest-fs/parser.ts 严格对齐的硬上限
export const MAX_PDF_SCAN_BYTES = 20 * 1024 * 1024
export const MAX_DOC_SCAN_BYTES = 20 * 1024 * 1024
export const MAX_IMG_SCAN_BYTES = 6 * 1024 * 1024

export const IMAGE_CANDIDATE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp'])
export const UNSUPPORTED_META_ONLY_EXTS = new Set(['tif', 'tiff', 'bmp', 'xlsb', 'ofd'])
// 仅命中业务台账白名单标签的文件才允许自动升档 L3 或进入 LLM 台账提取
export const LEDGER_WHITELIST_TAGS = new Set([
  'contracts',
  'invoices',
  'bank_flows',
  'branch_fees',
  'quotes',
  'company_certs',
  'registered_staff',
  'design_vendors',
])

export const VALID_INDEX_LEVELS = new Set<IndexLevel>(['ignore', 'meta_only', 'text_only', 'full_rag'])
export const VALID_SPACE_INDEX_MODES = new Set<SpaceIndexMode>(['meta_only', 'text_only', 'full_rag'])

export function normalizeIndexLevel(raw: unknown): IndexLevel | null {
  const s = String(raw ?? '').trim().toLowerCase()
  return VALID_INDEX_LEVELS.has(s as IndexLevel) ? (s as IndexLevel) : null
}

export function normalizeSpaceIndexMode(raw: unknown, fallback: SpaceIndexMode = 'text_only'): SpaceIndexMode {
  const s = String(raw ?? '').trim().toLowerCase()
  return VALID_SPACE_INDEX_MODES.has(s as SpaceIndexMode) ? (s as SpaceIndexMode) : fallback
}

function normalizeRel(raw: string): string {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function normalizePattern(raw: string): string {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
}

function isGlobPattern(pat: string): boolean {
  return /[*?[\]]/.test(pat)
}

interface CompiledSpaceRule {
  row: SpaceIndexRuleRow
  normPattern: string
  normLen: number
  isGlob: boolean
  globRule: IgnoreRule | null
}

export function compileSpaceRules(rows: SpaceIndexRuleRow[]): CompiledSpaceRule[] {
  const out: CompiledSpaceRule[] = []
  for (const row of rows ?? []) {
    if (Number(row.enabled ?? 1) !== 1) continue
    const normPattern = normalizePattern(row.path_pattern)
    if (!normPattern) continue
    const cleanForLen = normPattern.replace(/\/+$/, '')
    const glob = isGlobPattern(cleanForLen)
    let globRule: IgnoreRule | null = null
    if (glob) {
      const parsed = parseIgnoreRulesText(normPattern)
      globRule = parsed.length > 0 ? parsed[0] : null
    }
    out.push({
      row,
      normPattern: cleanForLen,
      normLen: cleanForLen.length,
      isGlob: glob,
      globRule,
    })
  }
  // 数值越小越优先；同优先级按路径长度降序（最长前缀优先）；再按 id 降序
  out.sort((a, b) => {
    const pa = Number(a.row.priority ?? 100)
    const pb = Number(b.row.priority ?? 100)
    if (pa !== pb) return pa - pb
    if (b.normLen !== a.normLen) return b.normLen - a.normLen
    return Number(b.row.id ?? 0) - Number(a.row.id ?? 0)
  })
  return out
}

function matchesCompiledRule(rule: CompiledSpaceRule, relNorm: string): boolean {
  if (!relNorm) return false
  if (rule.isGlob) {
    if (!rule.globRule) return false
    if ((!rule.globRule.dirOnly || false) && rule.globRule.regex.test(relNorm)) return true
    const parts = relNorm.split('/')
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/')
      if (rule.globRule.regex.test(ancestor)) return true
    }
    return false
  }
  return relNorm === rule.normPattern || relNorm.startsWith(`${rule.normPattern}/`)
}

export function matchSpaceRule(
  compiledRules: CompiledSpaceRule[],
  relPath: string,
): SpaceIndexRuleRow | null {
  const relNorm = normalizeRel(relPath)
  for (const rule of compiledRules) {
    if (matchesCompiledRule(rule, relNorm)) return rule.row
  }
  return null
}

export function loadSpaceIndexRules(db: Database.Database, spaceId: number): SpaceIndexRuleRow[] {
  try {
    return db
      .prepare(
        `SELECT * FROM space_index_rules
         WHERE space_id = ? AND enabled = 1
         ORDER BY priority ASC, LENGTH(path_pattern) DESC, id DESC`,
      )
      .all(spaceId) as SpaceIndexRuleRow[]
  } catch {
    return []
  }
}

export interface PolicyFileInput {
  relPath: string
  fileExt: string
  fileSize?: number
  indexLevelOverride?: string | null
  tagCodes?: string[]
}

export interface PolicySpaceInput {
  ingestMode?: string
  indexMode?: string | null
  allowCloudOcr?: number | boolean
  autoPromoteByTag?: number | boolean
  allowImageOcr?: number | boolean
  extraLedgerTags?: Iterable<string>
}

export function loadLedgerExtraTags(db: Database.Database): string[] {
  try {
    const row = db.prepare(`SELECT ledger_extra_tags_json FROM app_settings WHERE id = 1`).get() as
      | { ledger_extra_tags_json?: string | null }
      | undefined
    const raw = String(row?.ledger_extra_tags_json ?? '').trim()
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    for (const v of parsed) {
      const code = String(v ?? '').trim()
      if (code && code !== '_pending' && !out.includes(code)) out.push(code)
    }
    return out
  } catch {
    return []
  }
}

export function isImageCandidateExt(ext: string): boolean {
  return IMAGE_CANDIDATE_EXTS.has(String(ext ?? '').toLowerCase().replace(/^\./, '').trim())
}

export function isUnsupportedMetaOnlyExt(ext: string): boolean {
  return UNSUPPORTED_META_ONLY_EXTS.has(String(ext ?? '').toLowerCase().replace(/^\./, '').trim())
}

export function extractTagCodesForFile(relPath: string, fileExt: string): string[] {
  const clean = normalizeRel(relPath)
  const title = clean.split('/').pop() ?? clean
  try {
    const res = classifyFileTags({ title, relPath: clean, ext: fileExt })
    return res.tags.map((t) => t.tag_code)
  } catch {
    return []
  }
}

export interface FileTagMapEntry {
  hasManual: boolean
  manualCodes: string[]
  autoCodes: string[]
}

// 预加载某空间在 file_tags 中的人工/自动标签，供扫盘与批量策略重算复用（避免 N+1 查询）
export function loadManualTagMapForSpace(
  db: Database.Database | null | undefined,
  spaceId: number | null | undefined,
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const sid = Number(spaceId)
  if (!db || !Number.isInteger(sid) || sid <= 0) return out
  const prefix = `nas:${sid}:`
  const escaped = prefix.replace(/[\\%_]/g, '\\$&')
  try {
    const rows = db
      .prepare(
        `SELECT source_ref, tag_code, source
         FROM file_tags
         WHERE (space_id = ? OR source_ref LIKE ? ESCAPE '\\')
           AND source_ref LIKE ? ESCAPE '\\'
           AND needs_review = 0`,
      )
      .all(sid, `${escaped}%`, `${escaped}%`) as Array<{
      source_ref: string
      tag_code: string
      source: string
    }>
    const grouped = new Map<string, { manual: Set<string>; auto: Set<string>; hasManual: boolean }>()
    for (const r of rows) {
      const ref = String(r.source_ref ?? '')
      if (!ref.startsWith(prefix)) continue
      const rel = normalizeRel(ref.slice(prefix.length))
      if (!rel) continue
      const code = String(r.tag_code ?? '').trim()
      if (!code) continue
      let g = grouped.get(rel)
      if (!g) {
        g = { manual: new Set(), auto: new Set(), hasManual: false }
        grouped.set(rel, g)
      }
      if (r.source === 'manual' || r.source === 'user_confirmed') {
        g.hasManual = true
        g.manual.add(code)
      } else {
        g.auto.add(code)
      }
    }
    for (const [rel, g] of grouped.entries()) {
      if (g.hasManual) out.set(rel, Array.from(g.manual))
      else if (g.auto.size > 0) out.set(rel, Array.from(g.auto))
    }
  } catch {
    /* 旧库或无 file_tags 表时静默回退文件名推断 */
  }
  return out
}

// 统一解析文件业务标签：存在人工确认（manual / user_confirmed）标签时以人工为准，否则合并库标签与文件名推断
export function resolveFileTagCodes(
  db: Database.Database | null | undefined,
  spaceId: number | null | undefined,
  relPath: string,
  fileExt: string,
  preloadedTagMap?: Map<string, string[]>,
): string[] {
  const clean = normalizeRel(relPath)
  const sid = Number(spaceId)
  const fallback = extractTagCodesForFile(clean, fileExt)
  if (preloadedTagMap) {
    const hit = preloadedTagMap.get(clean)
    if (!hit) return fallback
    // 如果 preloadedMap 来自 loadManualTagMapForSpace，人工覆盖可能不含自动项；为精确区分，单查场景走下面 SQL，
    // 批量场景直接用 preloaded（若要严格区分 manual/auto 可调用 loadDetailedTagMapForSpace）。
    return hit
  }
  if (!db || !Number.isInteger(sid) || sid <= 0) return fallback
  const sourceRef = `nas:${sid}:${clean}`
  try {
    const rows = db
      .prepare(
        `SELECT tag_code, source FROM file_tags WHERE source_ref = ? AND needs_review = 0`,
      )
      .all(sourceRef) as Array<{ tag_code: string; source: string }>
    if (rows.length === 0) return fallback
    const manual = new Set<string>()
    const auto = new Set<string>()
    let hasManual = false
    for (const r of rows) {
      const code = String(r.tag_code ?? '').trim()
      if (!code) continue
      if (r.source === 'manual' || r.source === 'user_confirmed') {
        hasManual = true
        manual.add(code)
      } else {
        auto.add(code)
      }
    }
    if (hasManual) return Array.from(manual)
    return Array.from(new Set([...auto, ...fallback]))
  } catch {
    return fallback
  }
}

export function resolveTagCodesFromMap(
  tagMap: Map<string, FileTagMapEntry> | null | undefined,
  relPath: string,
  fileExt: string,
): string[] {
  const clean = normalizeRel(relPath)
  const fallback = extractTagCodesForFile(clean, fileExt)
  const entry = tagMap?.get(clean)
  if (!entry) return fallback
  if (entry.hasManual) return entry.manualCodes
  return Array.from(new Set([...entry.autoCodes, ...fallback]))
}

export function loadDetailedTagMapForSpace(
  db: Database.Database | null | undefined,
  spaceId: number | null | undefined,
): Map<string, FileTagMapEntry> {
  const out = new Map<string, FileTagMapEntry>()
  const sid = Number(spaceId)
  if (!db || !Number.isInteger(sid) || sid <= 0) return out
  const prefix = `nas:${sid}:`
  const escaped = prefix.replace(/[\\%_]/g, '\\$&')
  try {
    const rows = db
      .prepare(
        `SELECT source_ref, tag_code, source
         FROM file_tags
         WHERE (space_id = ? OR source_ref LIKE ? ESCAPE '\\')
           AND source_ref LIKE ? ESCAPE '\\'
           AND needs_review = 0`,
      )
      .all(sid, `${escaped}%`, `${escaped}%`) as Array<{
      source_ref: string
      tag_code: string
      source: string
    }>
    for (const r of rows) {
      const ref = String(r.source_ref ?? '')
      if (!ref.startsWith(prefix)) continue
      const rel = normalizeRel(ref.slice(prefix.length))
      if (!rel) continue
      const code = String(r.tag_code ?? '').trim()
      if (!code) continue
      let entry = out.get(rel)
      if (!entry) {
        entry = { hasManual: false, manualCodes: [], autoCodes: [] }
        out.set(rel, entry)
      }
      if (r.source === 'manual' || r.source === 'user_confirmed') {
        entry.hasManual = true
        if (!entry.manualCodes.includes(code)) entry.manualCodes.push(code)
      } else if (!entry.autoCodes.includes(code)) {
        entry.autoCodes.push(code)
      }
    }
  } catch {
    /* ignore */
  }
  return out
}

export function toPolicySpaceInput(
  space: Partial<MountSpaceRow>,
  overrideAllowCloudOcr?: boolean,
  db?: Database.Database,
): PolicySpaceInput {
  const allowOcr =
    overrideAllowCloudOcr !== undefined ? overrideAllowCloudOcr : Number(space.allow_cloud_ocr ?? 1) === 1
  return {
    ingestMode: space.ingest_mode ?? 'kb_only',
    indexMode: space.index_mode ?? 'text_only',
    allowCloudOcr: allowOcr,
    autoPromoteByTag: false,
    allowImageOcr: allowOcr,
    ...(db ? { extraLedgerTags: loadLedgerExtraTags(db) } : {}),
  }
}

export function resolveIndexPolicy(
  file: PolicyFileInput,
  space: PolicySpaceInput,
  rules: SpaceIndexRuleRow[] | CompiledSpaceRule[],
  ragIgnoreRules?: IgnoreRules | null,
): ResolvedIndexPolicy {
  const relNorm = normalizeRel(file.relPath)
  const ext = String(file.fileExt ?? '').toLowerCase().replace(/^\./, '').trim()
  const isImage = IMAGE_CANDIDATE_EXTS.has(ext)
  const isUnsupported = UNSUPPORTED_META_ONLY_EXTS.has(ext)
  // 统一识字开关：以 allowCloudOcr 为准（同时覆盖扫描 PDF 与图片），不再受 ingest_mode 门控
  const spaceAllowsOcr = space.allowCloudOcr === true || Number(space.allowCloudOcr) === 1
  const spaceDefaultLevel = normalizeSpaceIndexMode(space.indexMode, 'text_only')

  const compiled: CompiledSpaceRule[] =
    rules.length > 0 && 'globRule' in (rules[0] as any)
      ? (rules as CompiledSpaceRule[])
      : compileSpaceRules(rules as SpaceIndexRuleRow[])

  const matchedRule = matchSpaceRule(compiled, relNorm)
  const contextNote = String(matchedRule?.context_note ?? '').trim()
  const matchedRuleId = matchedRule ? Number(matchedRule.id) : null

  const tagCodes = Array.isArray(file.tagCodes) ? file.tagCodes : extractTagCodesForFile(relNorm, ext)
  const extraSet = space.extraLedgerTags ? new Set(space.extraLedgerTags) : null
  const hasLedgerTag = tagCodes.some((c) => LEDGER_WHITELIST_TAGS.has(c) || Boolean(extraSet?.has(c)))

  const finalize = (
    policy: Omit<ResolvedIndexPolicy, 'contextNote' | 'matchedRuleId' | 'matchedTagCodes'>,
    isExplicitFileOverride = false,
  ): ResolvedIndexPolicy => {
    let { level, allowOcr, allowImageOcr, allowEmbed, allowLedgerExtract } = policy
    // 不支持的格式强制回落 L1（避免毒丸重试）
    if (isUnsupported && level !== 'ignore') {
      level = 'meta_only'
      allowOcr = false
      allowImageOcr = false
      allowEmbed = false
      allowLedgerExtract = false
    }
    // 图片候选：非显式单文件覆写时，仅 L3 + 允许识字 才送 OCR，其余一律降级 L1
    if (isImage && !isExplicitFileOverride && level !== 'ignore') {
      if (!(level === 'full_rag' && allowImageOcr)) {
        level = 'meta_only'
        allowOcr = false
        allowImageOcr = false
        allowEmbed = false
        allowLedgerExtract = false
      }
    }
    return {
      level,
      allowOcr,
      allowImageOcr,
      allowEmbed,
      allowLedgerExtract,
      contextNote,
      matchedRuleSource: policy.matchedRuleSource,
      matchedRuleId,
      matchedTagCodes: tagCodes,
    }
  }

  // 1) 最高优先级：单文件手动覆写
  const override = normalizeIndexLevel(file.indexLevelOverride)
  if (override) {
    if (override === 'ignore' || override === 'meta_only') {
      return finalize(
        {
          level: override,
          allowOcr: false,
          allowImageOcr: false,
          allowEmbed: false,
          allowLedgerExtract: false,
          matchedRuleSource: 'file_override',
        },
        true,
      )
    }
    if (override === 'text_only') {
      return finalize(
        {
          level: isImage ? 'meta_only' : 'text_only',
          allowOcr: false,
          allowImageOcr: false,
          allowEmbed: false,
          allowLedgerExtract: false,
          matchedRuleSource: 'file_override',
        },
        true,
      )
    }
    return finalize(
      {
        level: 'full_rag',
        allowOcr: true,
        allowImageOcr: true,
        allowEmbed: true,
        allowLedgerExtract: hasLedgerTag,
        matchedRuleSource: 'file_override',
      },
      true,
    )
  }

  // 2a) .ragignore：照常入 indexed_files (L1)，禁止进入 L2/L3
  if (ragIgnoreRules && ragIgnoreRules.rules.length > 0 && isIgnored(relNorm, false, ragIgnoreRules)) {
    return finalize({
      level: 'meta_only',
      allowOcr: false,
      allowImageOcr: false,
      allowEmbed: false,
      allowLedgerExtract: false,
      matchedRuleSource: 'ragignore',
    })
  }

  // 2b) space_index_rules 目录规则
  if (matchedRule) {
    const ruleLevel = normalizeIndexLevel(matchedRule.target_level) ?? spaceDefaultLevel
    const allowOcr = ruleLevel === 'full_rag' && Number(matchedRule.allow_ocr) === 1
    return finalize({
      level: ruleLevel,
      allowOcr,
      allowImageOcr: allowOcr,
      allowEmbed: ruleLevel === 'full_rag',
      allowLedgerExtract: Number(matchedRule.allow_ledger) === 1 && hasLedgerTag,
      matchedRuleSource: 'space_rule',
    })
  }

  // 3) 空间默认级别（L2 严格全文检索，不再隐式自动升档 L3）
  if (spaceDefaultLevel === 'full_rag') {
    return finalize({
      level: 'full_rag',
      allowOcr: spaceAllowsOcr,
      allowImageOcr: spaceAllowsOcr,
      allowEmbed: true,
      allowLedgerExtract: hasLedgerTag,
      matchedRuleSource: 'space_default',
    })
  }

  if (spaceDefaultLevel === 'text_only') {
    return finalize({
      level: 'text_only',
      allowOcr: false,
      allowImageOcr: false,
      allowEmbed: false,
      allowLedgerExtract: false,
      matchedRuleSource: 'space_default',
    })
  }

  return finalize({
    level: 'meta_only',
    allowOcr: false,
    allowImageOcr: false,
    allowEmbed: false,
    allowLedgerExtract: false,
    matchedRuleSource: 'space_default',
  })
}
