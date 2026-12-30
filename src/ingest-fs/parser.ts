import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import type Database from 'better-sqlite3'
import { toMarkdown, toMarkdownBytes, formatFromExtension } from '@firecrawl/anydoc'
import {
  classifyPdf,
  classifyPdfAsync,
  extractPagesMarkdown,
  extractPagesMarkdownAsync,
  processPdf,
} from '@firecrawl/pdf-inspector'
import { createSemaphore } from '../perf/concurrency.js'
import { cachedStatement } from '../perf/sqlite-stmt.js'
import { sha256Buffer, sha256File } from '../perf/stream-blob.js'
import { LruCache } from '../perf/lru-cache.js'
import { runExternalCli } from '../perf/worker-bridge.js'
import {
  applyChunkContextPrefix,
  chunkMarkdownStream,
  compactSpreadsheetMarkdown,
  extractMarkdownToc,
} from '../kb/chunker.js'
import { applySpreadsheetSheetBudget } from '../kb/spreadsheet-budget.js'
import { segmentText } from '../kb/tokenizer.js'
import { hydrateChunkEmbeddingsFromDb } from '../kb/vec-prewarm.js'
import { float32ToBase64, toFloat32Normalized } from '../kb/vector.js'
import {
  createOcrProvider,
  hasConfiguredRapidOcr,
  isOcrDeferredError,
  type OcrProvider,
} from './ocr-provider.js'
import { fillXlsxMergedCellsInMarkdown } from './xlsx-merges.js'

const execFileAsync = promisify(execFile)

// ==================== 对外类型（跨 agent 契约） ====================

export interface CachedChunk {
  chunk_index: number
  heading_path: string
  page_hint: string
  content: string
  context_text: string
  segmented_text: string
  embedding: string | null
  embed_dim: number
}

export interface ParseOptions {
  db?: Database.Database
  relPath?: string
  mtimeDate?: string
  title?: string
  fileExt?: string
  /** 目录级 Contextual Retrieval 注入字段（0 LLM 成本） */
  departmentName?: string
  spaceName?: string
  contextNote?: string
  allowCloudOcr?: boolean
  /** 是否允许调用向量模型（L2 text_only 传入 false 跳过 Embedding） */
  allowEmbed?: boolean
  embed?: (texts: string[]) => Promise<number[][]>
  embedModel?: string
  vision?: (input: { imageBase64: string; mimeType: string; prompt: string }) => Promise<string>
  /** 可选无状态 OCR Provider（RapidOCR / hybrid）；未显式传入时按 OCR_ENDPOINT 自动构造或沿用 vision */
  ocrProvider?: OcrProvider
  renderPdfPage?: (filePath: string | null, pageNo: number) => Promise<Buffer | null>
  maxOcrPagesPerFile?: number
  dailyOcrBudget?: number
  /** 超出单文件 OCR 页数上限时是否自动临时放宽上限并给出提示（默认 false 保持显式上限兼容） */
  autoRaiseOcrLimit?: boolean
  /** 自动临时放宽时的安全页数封顶（默认 200 页） */
  autoRaiseOcrCeiling?: number
  today?: string
  nowMs?: number
  maxFileBytes?: number
  maxImageBytes?: number
}

export interface ParseResult {
  contentHash: string
  markdown: string
  ocrPagesUsed: number
  pagesNeedingOcr: number[]
  fromCache: boolean
  status: 'indexed' | 'ocr_capped' | 'ocr_deferred' | 'error'
  pdfType?: string
  /** 长文档目录树 JSON（≥4 个标题时生成，预留 Agentic 翻目录） */
  tocJson?: string
  chunks: CachedChunk[]
  errorMsg?: string
  /** 非致命提示（如超上限已临时放宽页数自动识别） */
  notice?: string
}

// ==================== 常量 ====================

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'xml', 'yaml', 'yml',
  'html', 'htm', 'css', 'js', 'ts', 'sql', 'ini', 'conf', 'toml',
])
const OFFICE_EXTS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'odt', 'ods', 'odp'])
const PDF_EXTS = new Set(['pdf'])
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp'])

const MAX_IMAGE_BYTES_DEFAULT = 6 * 1024 * 1024
const MAX_IMAGE_BYTES_HARD = 8 * 1024 * 1024
const MAX_PARSE_FILE_BYTES_DEFAULT = 20 * 1024 * 1024
const DEFAULT_MAX_OCR_PAGES_PER_FILE = 20
const DEFAULT_DAILY_OCR_BUDGET = 2000
// 防巨型 Excel/LSP/XML 撑爆 192MB 堆与 SQLite：正文/切片数/缓存 JSON 硬上限
export const MAX_PARSED_MD_CHARS = 500_000
export const MAX_CHUNKS_PER_DOC = 1_500
export const MAX_PARSE_CACHE_JSON_BYTES = 2 * 1024 * 1024
const SPREADSHEET_EXTS = new Set(['xlsx', 'xls', 'ods'])
// 电子表格解析单并发信号量：避免多份大 xlsx 同时在 anydoc 原生堆解压导致 RSS 飙升
const spreadsheetParseSlots = createSemaphore(1)

const DEFAULT_AUTO_RAISE_OCR_CEILING = 200

function truncateParsedMarkdown(
  markdown: string,
  maxChars: number = MAX_PARSED_MD_CHARS,
): { text: string; truncated: boolean } {
  const raw = String(markdown ?? '')
  if (raw.length <= maxChars) return { text: raw, truncated: false }
  const minCut = Math.floor(maxChars * 0.8)
  const nl = raw.lastIndexOf('\n', maxChars)
  const cut = nl >= minCut ? nl : maxChars
  const text = `${raw.slice(0, cut).trimEnd()}\n\n> [文档正文过长，已截断保留前 ${cut} 字符；完整内容请下载或预览原文件]`
  return { text, truncated: true }
}

const VISION_PDF_PAGE_PROMPT = [
  '请识别这一页图片中的全部文字，按原有阅读顺序输出为 Markdown（保留标题层级，表格输出为 Markdown 表格），不要添加任何解释或额外说明。',
  '若页面包含合同信息，请务必完整保留：甲方/乙方名称、合同金额（大小写）、付款节点与比例、交付日期/工期、签订日期、重点条款（违约/验收/质保/变更/开票）。',
  '若本页出现手写签字或红色/黑色公章、合同专用章、骑缝章等，请在页末单独一行注明 `[签章识别] ...`（仅按实际画面如实描述，看不清请写不明确）。',
].join('\n')
const VISION_IMAGE_PROMPT = [
  '请识别图片中的全部文字与结构化信息并输出为 Markdown；若包含合同、发票、付款、报价等业务信息，请完整保留关键字段、金额与日期。',
  '合同类图片请务必重点保留：甲方/乙方、合同金额、付款节点、重点条款、交付日期、签订日期，并在末尾单独一行注明 `[签章识别] ...`（如实描述是否见签字或盖章）。不要添加多余解释。',
].join('\n')

// ==================== 小工具 ====================

function localDateString(input: number | Date = Date.now()): string {
  const d = input instanceof Date ? input : new Date(input)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function tmpRootDir(): string {
  return join(tmpdir(), 'teamvault')
}

function ensureTmpRoot(): string {
  const dir = tmpRootDir()
  mkdirSync(dir, { recursive: true })
  return dir
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

function findInPath(names: string[], envVar?: string): string | null {
  if (envVar) {
    const envValue = process.env[envVar]
    if (envValue && existsSync(envValue)) return envValue
  }
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export function findPdftoppmBinary(): string | null {
  const names = process.platform === 'win32' ? ['pdftoppm.exe', 'pdftoppm'] : ['pdftoppm']
  return findInPath(names, 'PDFTOPPM_BIN')
}

export function findPdftotextBinary(): string | null {
  const names = process.platform === 'win32' ? ['pdftotext.exe', 'pdftotext'] : ['pdftotext']
  return findInPath(names, 'PDFTOTEXT_BIN')
}

export function findPdfinfoBinary(): string | null {
  const names = process.platform === 'win32' ? ['pdfinfo.exe', 'pdfinfo'] : ['pdfinfo']
  return findInPath(names, 'PDFINFO_BIN')
}

function normalizeExt(ext: string | undefined | null): string {
  return String(ext ?? '').toLowerCase().replace(/^\./, '').trim()
}

function extFromPath(p: string): string {
  const clean = String(p ?? '').replace(/\\/g, '/')
  const base = clean.split('/').pop() ?? ''
  const idx = base.lastIndexOf('.')
  if (idx <= 0) return ''
  return base.slice(idx + 1).toLowerCase()
}

function basenameNoExt(p: string): string {
  const clean = String(p ?? '').replace(/\\/g, '/')
  const base = clean.split('/').pop() ?? ''
  const idx = base.lastIndexOf('.')
  return idx > 0 ? base.slice(0, idx) : base
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function normalizePageNumbers(input: unknown): number[] {
  if (!Array.isArray(input)) return []
  const set = new Set<number>()
  for (const raw of input) {
    const n = Number(raw)
    if (Number.isInteger(n) && n >= 1) set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

// ==================== parse_cache ====================

interface ParseCacheRow {
  content_hash: string
  parsed_md: string
  ocr_pages: number
  chunks_json: string
  embed_model: string
  updated_at: number
  oversized_chunks?: boolean
}

const PARSE_CACHE_MAX_ROWS = 5000
let parseCacheWritesSincePrune = 0

// 拆列读取：先验元数据（embed_model + chunks_json 字节长度），超大存量 JSON 跳过反序列化并改为按上限重切
function readCacheRow(db: Database.Database, contentHash: string, opts: ParseOptions): ParseCacheRow | null {
  const meta = cachedStatement(
    db,
    `SELECT content_hash, ocr_pages, embed_model, updated_at,
            (chunks_json IS NOT NULL AND chunks_json != '' AND chunks_json != '[]') AS has_chunks,
            COALESCE(LENGTH(CAST(chunks_json AS BLOB)), 0) AS chunks_len
     FROM parse_cache WHERE content_hash = ?`,
  ).get(contentHash) as
    | {
        content_hash: string
        ocr_pages: number
        embed_model: string
        updated_at: number
        has_chunks: number
        chunks_len: number
      }
    | undefined
  if (!meta) return null
  const wantsEmbed = Boolean(opts.embed) && opts.allowEmbed !== false
  if (wantsEmbed) {
    if (opts.embedModel && meta.embed_model !== opts.embedModel) return null
    if (!meta.has_chunks) return null
  }
  const oversized = Number(meta.chunks_len ?? 0) > MAX_PARSE_CACHE_JSON_BYTES
  const row = oversized
    ? (cachedStatement(db, `SELECT parsed_md FROM parse_cache WHERE content_hash = ?`).get(contentHash) as
        | { parsed_md: string }
        | undefined)
    : (cachedStatement(db, `SELECT parsed_md, chunks_json FROM parse_cache WHERE content_hash = ?`).get(contentHash) as
        | { parsed_md: string; chunks_json: string }
        | undefined)
  if (!row || typeof row.parsed_md !== 'string') return null
  return {
    content_hash: meta.content_hash,
    parsed_md: row.parsed_md,
    ocr_pages: meta.ocr_pages,
    chunks_json: oversized ? '[]' : String((row as { chunks_json?: string }).chunks_json ?? '[]'),
    embed_model: meta.embed_model,
    updated_at: meta.updated_at,
    oversized_chunks: oversized,
  }
}

function parseCachedChunks(chunksJson: string): CachedChunk[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(chunksJson || '[]')
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: CachedChunk[] = []
  for (let i = 0; i < parsed.length; i++) {
    const raw = parsed[i] as Partial<CachedChunk> | null
    if (!raw || typeof raw !== 'object') continue
    const content = String(raw.content ?? '')
    const contextText = String(raw.context_text ?? content)
    const segRaw = typeof raw.segmented_text === 'string' && raw.segmented_text ? raw.segmented_text : segmentText(contextText)
    out.push({
      chunk_index: Number.isFinite(Number(raw.chunk_index)) ? Number(raw.chunk_index) : i,
      heading_path: String(raw.heading_path ?? ''),
      page_hint: String(raw.page_hint ?? ''),
      content,
      context_text: contextText,
      segmented_text: segRaw,
      embedding: typeof raw.embedding === 'string' && raw.embedding.length > 0 ? raw.embedding : null,
      embed_dim: Number(raw.embed_dim) || 0,
    })
  }
  return out
}

// PM-4 / P0-5：parse_cache 仅落盘文本切片；同进程内仅缓存轻量向量摘要（不含文本字段），硬限 4MB / 32 条 / 15 分钟 TTL
interface ChunkEmbedMemoItem {
  embedding: string | null
  embed_dim: number
}
const CHUNK_MEMO_LIMIT = 32
const CHUNK_MEMO_MAX_BYTES = 4 * 1024 * 1024
const CHUNK_MEMO_TTL_MS = 15 * 60 * 1000
const chunkMemo = new LruCache<string, ChunkEmbedMemoItem[]>(
  CHUNK_MEMO_LIMIT,
  CHUNK_MEMO_TTL_MS,
  Date.now,
  {
    maxBytes: CHUNK_MEMO_MAX_BYTES,
    sizeOf: (items, key) => {
      let bytes = key.length * 2 + 64
      for (let i = 0; i < items.length; i++) {
        bytes += (items[i].embedding?.length ?? 0) + 16
      }
      return bytes
    },
  },
)

function chunkMemoKey(contentHash: string, embedModel: string): string {
  return `${contentHash}\u0000${embedModel ?? ''}`
}

function rememberChunks(contentHash: string, embedModel: string, chunks: CachedChunk[]): void {
  if (!contentHash) return
  const hasEmbed = chunks.some((c) => typeof c.embedding === 'string' && c.embedding.length > 0)
  if (!hasEmbed) return
  const key = chunkMemoKey(contentHash, embedModel)
  chunkMemo.set(
    key,
    chunks.map((c) => ({
      embedding: typeof c.embedding === 'string' && c.embedding ? c.embedding : null,
      embed_dim: Number(c.embed_dim) || 0,
    })),
  )
}

function hydrateCachedChunks(
  contentHash: string,
  embedModel: string,
  chunks: CachedChunk[],
): CachedChunk[] {
  const memo = chunkMemo.get(chunkMemoKey(contentHash, embedModel))
  if (!memo || memo.length !== chunks.length) return chunks
  return chunks.map((c, i) => {
    if (c.embedding) return c
    const remembered = memo[i]?.embedding ?? null
    const dim = c.embed_dim || memo[i]?.embed_dim || 0
    return { ...c, embedding: remembered, embed_dim: dim }
  })
}

function writeParseCache(
  db: Database.Database,
  contentHash: string,
  markdown: string,
  ocrPages: number,
  chunks: CachedChunk[],
  embedModel: string,
  nowMs: number,
): void {
  // 持久化副本剥离 embedding 与可重建的 segmented_text，且超过 2MB 不落盘 chunks_json 防止缓存膨胀爆堆
  const persistedChunks = chunks.map((c) => ({
    chunk_index: c.chunk_index,
    heading_path: c.heading_path,
    page_hint: c.page_hint,
    content: c.content,
    context_text: c.context_text,
    embedding: null,
    embed_dim: c.embed_dim,
  }))
  const serialized = JSON.stringify(persistedChunks)
  const storedJson = serialized.length <= MAX_PARSE_CACHE_JSON_BYTES ? serialized : '[]'
  rememberChunks(contentHash, embedModel, chunks)
  db.prepare(
    `INSERT OR REPLACE INTO parse_cache (content_hash, parsed_md, ocr_pages, chunks_json, embed_model, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(contentHash, markdown, ocrPages, storedJson, embedModel, nowMs)
  parseCacheWritesSincePrune += 1
  if (parseCacheWritesSincePrune >= 50) {
    parseCacheWritesSincePrune = 0
    try {
      db.prepare(
        `DELETE FROM parse_cache WHERE content_hash NOT IN (
           SELECT content_hash FROM parse_cache ORDER BY updated_at DESC LIMIT ?
         )`,
      ).run(PARSE_CACHE_MAX_ROWS)
    } catch {
      /* ignore */
    }
  }
}

// ==================== OCR 预算设置 ====================

interface OcrSettings {
  // Infinity 表示不限制（数据库配置为 0 时）
  maxPerFile: number
  dailyBudget: number
  usedToday: number
  today: string
  nowMs: number
}

// 配置语义：0 表示不限制；负数/非法值同样视为不限制
function unlimitedWhenZero(value: number): number {
  return value > 0 ? value : Number.POSITIVE_INFINITY
}

function loadOcrSettings(opts: ParseOptions): OcrSettings {
  const nowMs = opts.nowMs ?? Date.now()
  const today = opts.today ?? localDateString(nowMs)
  let maxPerFile = DEFAULT_MAX_OCR_PAGES_PER_FILE
  let dailyBudget = DEFAULT_DAILY_OCR_BUDGET
  let usedToday = 0

  if (opts.db) {
    try {
      const row = cachedStatement(opts.db, `SELECT * FROM app_settings WHERE id = 1`).get() as
        | {
            max_ocr_pages_per_file?: number
            daily_ocr_page_budget?: number
            ocr_pages_today?: number
            ocr_budget_date?: string
          }
        | undefined
      if (row) {
        if (Number.isFinite(Number(row.max_ocr_pages_per_file))) {
          maxPerFile = unlimitedWhenZero(Number(row.max_ocr_pages_per_file))
        }
        if (Number.isFinite(Number(row.daily_ocr_page_budget))) {
          dailyBudget = unlimitedWhenZero(Number(row.daily_ocr_page_budget))
        }
        if (row.ocr_budget_date === today) usedToday = Math.max(0, Number(row.ocr_pages_today) || 0)
      }
    } catch {
      /* 无 app_settings 表时退回默认值 */
    }
  }
  // 显式传参：maxOcrPagesPerFile=0 保持旧语义（上限 0 页），dailyOcrBudget=0 表示不限制
  if (opts.maxOcrPagesPerFile !== undefined && Number.isFinite(Number(opts.maxOcrPagesPerFile))) {
    maxPerFile = Math.max(0, Number(opts.maxOcrPagesPerFile))
  }
  if (opts.dailyOcrBudget !== undefined && Number.isFinite(Number(opts.dailyOcrBudget))) {
    dailyBudget = unlimitedWhenZero(Math.max(0, Number(opts.dailyOcrBudget)))
  }
  return { maxPerFile, dailyBudget, usedToday, today, nowMs }
}

function persistOcrUsage(opts: ParseOptions, today: string, usedToday: number, nowMs: number): void {
  if (!opts.db) return
  try {
    opts.db
      .prepare(
        `INSERT INTO app_settings (id, ocr_pages_today, ocr_budget_date, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           ocr_pages_today = excluded.ocr_pages_today,
           ocr_budget_date = excluded.ocr_budget_date,
           updated_at = excluded.updated_at`,
      )
      .run(usedToday, today, nowMs)
  } catch {
    /* 写回失败（如缺表）不阻断解析 */
  }
}

// ==================== 来源抽象 ====================

type ParseSource = { kind: 'file'; filePath: string } | { kind: 'buffer'; buffer: Buffer }

async function readSourceBuffer(source: ParseSource): Promise<Buffer> {
  if (source.kind === 'buffer') return source.buffer
  return readFile(source.filePath)
}

async function readSourceText(source: ParseSource): Promise<string> {
  const buf = await readSourceBuffer(source)
  return stripBom(buf.toString('utf8'))
}

function resolveExt(source: ParseSource, opts: ParseOptions): string {
  if (opts.fileExt) return normalizeExt(opts.fileExt)
  if (opts.relPath) return extFromPath(opts.relPath)
  if (source.kind === 'file') return extFromPath(source.filePath)
  return ''
}

function defaultRelPath(source: ParseSource, opts: ParseOptions): string {
  if (opts.relPath) return opts.relPath
  if (source.kind === 'file') return basename(source.filePath.replace(/\\/g, '/'))
  return 'upload'
}

function defaultTitle(source: ParseSource, opts: ParseOptions): string {
  if (opts.title) return opts.title
  const rel = defaultRelPath(source, opts)
  const inner = rel.includes('::') ? rel.slice(rel.lastIndexOf('::') + 2) : rel
  return basenameNoExt(inner) || '未命名文档'
}

// ==================== 文件类型解析 ====================

interface ParsedContent {
  markdown: string
  ocrPagesUsed: number
  pagesNeedingOcr: number[]
  status: 'indexed' | 'ocr_capped' | 'ocr_deferred'
  pdfType?: string
  errorMsg?: string
  notice?: string
}

function resolveEffectiveOcrProvider(opts: ParseOptions): OcrProvider | null {
  if (opts.ocrProvider) return opts.ocrProvider
  if (hasConfiguredRapidOcr()) {
    return createOcrProvider({ visionFallback: opts.vision })
  }
  return null
}

function hasSevereEncodingIssue(text: string): boolean {
  if (!text) return false
  let bad = 0
  let nonSpace = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch <= 32) continue
    nonSpace++
    if (ch === 0xfffd) bad++
  }
  return bad >= 3 && bad / Math.max(1, nonSpace) > 0.05
}

interface UsageCounter {
  ocrPagesUsed: number
}

async function parseOfficeSource(source: ParseSource, ext: string): Promise<ParsedContent> {
  const isSpreadsheet = SPREADSHEET_EXTS.has(ext)
  const isXlsx = ext === 'xlsx' || ext === 'xlsm'
  const run = async (): Promise<ParsedContent> => {
    try {
      let md: string
      if (source.kind === 'file') {
        md = await toMarkdown(source.filePath)
      } else {
        const format = ext ? formatFromExtension(ext) : null
        md = await toMarkdownBytes(source.buffer, format ?? null)
      }
      const normalized = isXlsx ? await fillXlsxMergedCellsInMarkdown(source, md ?? '') : (md ?? '')
      const compacted = isSpreadsheet || isXlsx ? compactSpreadsheetMarkdown(normalized) : normalized
      const cleaned =
        isSpreadsheet || isXlsx
          ? applySpreadsheetSheetBudget(compacted, {
              totalMaxChars: MAX_PARSED_MD_CHARS,
              totalMaxChunks: MAX_CHUNKS_PER_DOC,
              chunkMaxChars: 500,
            })
          : compacted
      return { markdown: cleaned, ocrPagesUsed: 0, pagesNeedingOcr: [], status: 'indexed' }
    } catch (err: any) {
      throw new Error(`文档解析失败（${ext || '未知格式'}）：${String(err?.message ?? err)}`)
    }
  }
  return isSpreadsheet || isXlsx ? spreadsheetParseSlots.run(run) : run()
}

async function parseImageSource(
  source: ParseSource,
  ext: string,
  opts: ParseOptions,
): Promise<ParsedContent> {
  const maxImageBytes = Math.min(
    opts.maxImageBytes ?? MAX_IMAGE_BYTES_DEFAULT,
    MAX_IMAGE_BYTES_HARD,
  )
  // 读盘前前置 stat / length 校验，禁止超大图片整包读入堆
  const rawSize =
    source.kind === 'file' ? (await stat(source.filePath)).size : source.buffer.length
  if (rawSize > maxImageBytes) {
    throw new Error(`图片超过大小上限（${maxImageBytes} 字节）`)
  }
  const ocrRunner = resolveEffectiveOcrProvider(opts)
  if (!ocrRunner && typeof opts.vision !== 'function') {
    throw new Error('未配置视觉模型或 RapidOCR，无法识别图片')
  }
  const buffer = await readSourceBuffer(source)
  const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
  if (ocrRunner) {
    try {
      const rec = await ocrRunner.recognize({
        imageBuffer: buffer,
        mimeType,
        prompt: VISION_IMAGE_PROMPT,
        filename: basename(defaultRelPath(source, opts)),
      })
      return {
        markdown: rec.text,
        ocrPagesUsed: 0,
        pagesNeedingOcr: [],
        status: 'indexed',
      }
    } catch (err: any) {
      if (isOcrDeferredError(err)) {
        return {
          markdown: '',
          ocrPagesUsed: 0,
          pagesNeedingOcr: [1],
          status: 'ocr_deferred',
          errorMsg: err.message,
        }
      }
      throw err
    }
  }
  const text = await opts.vision!({
    imageBase64: buffer.toString('base64'),
    mimeType,
    prompt: VISION_IMAGE_PROMPT,
  })
  return {
    markdown: String(text ?? '').trim(),
    ocrPagesUsed: 0,
    pagesNeedingOcr: [],
    status: 'indexed',
  }
}

async function renderPdfPageWithPdftoppm(pdfPath: string, pageNo: number): Promise<Buffer | null> {
  const bin = findPdftoppmBinary()
  if (!bin) return null
  const root = ensureTmpRoot()
  const prefix = join(root, `tv-pg-${randomUUID()}`)
  const singleOut = `${prefix}.png`
  const numberedOut = `${prefix}-${pageNo}.png`
  try {
    await runExternalCli(
      'pdftoppm',
      ['-png', '-r', '150', '-f', String(pageNo), '-l', String(pageNo), '-singlefile', pdfPath, prefix],
      { pool: 'preview', timeoutMs: 30_000, maxStdoutBytes: 256 * 1024 },
    )
    const actual = existsSync(singleOut) ? singleOut : existsSync(numberedOut) ? numberedOut : null
    if (!actual) return null
    return await readFile(actual)
  } catch {
    return null
  } finally {
    safeUnlink(singleOut)
    safeUnlink(numberedOut)
  }
}

interface PdfPageMarkdown {
  page: number
  markdown: string
  needsOcr: boolean
}

function assemblePdfMarkdownWithOcr(
  pageMarkdowns: PdfPageMarkdown[] | null,
  fallbackMd: string,
  ocrTexts: Map<number, string>,
): string {
  if (pageMarkdowns && pageMarkdowns.length > 0) {
    const parts: string[] = []
    for (const page of pageMarkdowns) {
      const pageNo = page.page + 1
      const ocrText = ocrTexts.get(pageNo)
      const text = ocrText !== undefined ? ocrText : page.markdown
      if (text && text.trim()) parts.push(text.trim())
    }
    const joined = parts.join('\n\n').trim()
    if (joined) return joined
  }
  // 页级信息不可用时：整篇 markdown + 追加 OCR 文本
  const additions = [...ocrTexts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pageNo, text]) => `\n\n## 第 ${pageNo} 页（OCR）\n\n${text}`)
    .join('')
  return `${fallbackMd}${additions}`.trim()
}

const MIN_TEXT_CHARS_PER_PDF_PAGE = 25
const MAX_PDFTOTEXT_STDOUT_BYTES = 8 * 1024 * 1024

async function extractPdfWithPoppler(
  pdfPath: string,
): Promise<{ markdown: string; pageMarkdowns: PdfPageMarkdown[]; pagesNeedingOcr: number[] }> {
  let declaredPages = 0
  if (findPdfinfoBinary()) {
    try {
      const { stdout } = await runExternalCli('pdfinfo', [pdfPath], {
        pool: 'preview',
        timeoutMs: 15_000,
        maxStdoutBytes: 256 * 1024,
      })
      const infoText = stdout.toString('utf8')
      if (/^Encrypted:\s*yes\b/im.test(infoText)) {
        throw new Error('PDF 已加密，无法解析')
      }
      const m = /^Pages:\s*(\d+)/m.exec(infoText)
      if (m) declaredPages = Math.max(0, Number(m[1]) || 0)
    } catch (err: any) {
      const msg = String(err?.message ?? err)
      if (/encrypt|password|已加密/i.test(msg)) {
        throw new Error(`PDF 已加密，无法解析：${msg}`)
      }
    }
  }

  let text = ''
  try {
    const { stdout } = await runExternalCli('pdftotext', ['-enc', 'UTF-8', '-layout', pdfPath, '-'], {
      pool: 'extract',
      timeoutMs: 45_000,
      maxStdoutBytes: MAX_PDFTOTEXT_STDOUT_BYTES,
    })
    text = stdout.toString('utf8')
  } catch (err: any) {
    const msg = String(err?.message ?? err)
    if (/encrypt|password|incorrect password/i.test(msg)) {
      throw new Error(`PDF 已加密，无法解析：${msg}`)
    }
    throw new Error(`PDF 解析失败：${msg}`)
  }

  const rawPages = text.split('\f')
  if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === '') {
    rawPages.pop()
  }
  const pageCount = Math.max(declaredPages, rawPages.length, 1)
  const pageMarkdowns: PdfPageMarkdown[] = []
  const pagesNeedingOcr: number[] = []
  const mdParts: string[] = []
  for (let i = 0; i < pageCount; i++) {
    const pageText = String(rawPages[i] ?? '').trim()
    const nonSpaceLen = pageText.replace(/\s+/g, '').length
    const needsOcr = nonSpaceLen < MIN_TEXT_CHARS_PER_PDF_PAGE
    pageMarkdowns.push({ page: i, markdown: pageText, needsOcr })
    if (needsOcr) pagesNeedingOcr.push(i + 1)
    if (pageText) mdParts.push(pageText)
  }
  return {
    markdown: mdParts.join('\n\n').trim(),
    pageMarkdowns,
    pagesNeedingOcr: normalizePageNumbers(pagesNeedingOcr),
  }
}

async function parsePdfSource(
  source: ParseSource,
  opts: ParseOptions,
  usage: UsageCounter,
): Promise<ParsedContent> {
  let markdown = ''
  let pageMarkdowns: PdfPageMarkdown[] | null = null
  let pagesNeedingOcr: number[] = []
  let pdfType: string | undefined
  let buffer: Buffer | null = await readSourceBuffer(source)

  // Phase 2：优先用 @firecrawl/pdf-inspector 做 10–50ms 异步预检与逐页选择性 OCR 分流
  let inspectorSucceeded = false
  try {
    const cls = await classifyPdfAsync(buffer)
    pdfType = cls?.pdfType ? String(cls.pdfType) : undefined
    const clsNeed = normalizePageNumbers((cls?.pagesNeedingOcr ?? []).map((n) => Number(n) + 1))

    if (pdfType === 'Scanned' || pdfType === 'ImageBased') {
      // 纯扫描/图片型 PDF：先用预检页数直接决定是否跳过/熔断 OCR，零多余全文抽取
      const totalPages = Math.max(1, Number(cls?.pageCount) || clsNeed.length || 1)
      pageMarkdowns = Array.from({ length: totalPages }, (_, i) => ({
        page: i,
        markdown: '',
        needsOcr: true,
      }))
      pagesNeedingOcr = clsNeed.length > 0 ? clsNeed : Array.from({ length: totalPages }, (_, i) => i + 1)
      markdown = ''
      inspectorSucceeded = true
    } else {
      // TextBased / Mixed：在 libuv 线程池抽取保留多栏顺序与双模式表格的 Markdown
      const pageResult = await extractPagesMarkdownAsync(buffer)
      const pages = pageResult?.pages ?? []
      pageMarkdowns = pages.map((p) => {
        const md = String(p.markdown ?? '')
        const badEnc = !p.needsOcr && hasSevereEncodingIssue(md)
        return {
          page: Number(p.page),
          markdown: md,
          needsOcr: Boolean(p.needsOcr) || badEnc,
        }
      })
      const extractedNeed = normalizePageNumbers(pageResult?.pagesNeedingOcr)
      const flaggedNeed = normalizePageNumbers(
        pageMarkdowns.filter((p) => p.needsOcr).map((p) => p.page + 1),
      )
      pagesNeedingOcr = normalizePageNumbers([...clsNeed, ...extractedNeed, ...flaggedNeed])
      markdown = pageMarkdowns
        .map((p) => p.markdown.trim())
        .filter(Boolean)
        .join('\n\n')
        .trim()
      if (!markdown && typeof (pageResult as any)?.markdown === 'string') {
        markdown = String((pageResult as any).markdown)
      }
      inspectorSucceeded = true
    }
  } catch (inspErr: any) {
    const inspMsg = String(inspErr?.message ?? inspErr)
    if (inspErr?.code === 'encrypted' || /encrypt|password/i.test(inspMsg)) {
      throw new Error(`PDF 已加密，无法解析：${inspMsg}`)
    }
  }

  if (!inspectorSucceeded) {
    // 兼容回退：pdf-inspector 失败时尝试 poppler（pdftotext），再退回同步 processPdf
    if (source.kind === 'file' && findPdftotextBinary()) {
      buffer = null
      const extracted = await extractPdfWithPoppler(source.filePath)
      markdown = extracted.markdown
      pageMarkdowns = extracted.pageMarkdowns
      pagesNeedingOcr = extracted.pagesNeedingOcr
    } else {
      try {
        const pageResult = extractPagesMarkdown(buffer!)
        const pages = pageResult?.pages ?? []
        pageMarkdowns = pages.map((p) => ({
          page: Number(p.page),
          markdown: String(p.markdown ?? ''),
          needsOcr: Boolean(p.needsOcr) || hasSevereEncodingIssue(String(p.markdown ?? '')),
        }))
        pagesNeedingOcr = normalizePageNumbers([
          ...(pageResult?.pagesNeedingOcr ?? []),
          ...pageMarkdowns.filter((p) => p.needsOcr).map((p) => p.page + 1),
        ])
        markdown = pageMarkdowns.map((p) => p.markdown.trim()).filter(Boolean).join('\n\n').trim()
      } catch (pageErr: any) {
        const pageMsg = String(pageErr?.message ?? pageErr)
        if (pageErr?.code === 'encrypted' || /encrypt|password/i.test(pageMsg)) {
          throw new Error(`PDF 已加密，无法解析：${pageMsg}`)
        }
        try {
          const result = processPdf(buffer!)
          markdown = String(result.markdown ?? '')
          pdfType = result.pdfType ? String(result.pdfType) : pdfType
        } catch (err: any) {
          const message = String(err?.message ?? err)
          if (err?.code === 'encrypted' || /encrypt|password/i.test(message)) {
            throw new Error(`PDF 已加密，无法解析：${message}`)
          }
          throw new Error(`PDF 解析失败：${message}`)
        }
        try {
          const cls = classifyPdf(buffer!)
          pagesNeedingOcr = normalizePageNumbers((cls?.pagesNeedingOcr ?? []).map((n) => Number(n) + 1))
        } catch {
          pagesNeedingOcr = []
        }
      }
    }
  }

  if (pagesNeedingOcr.length === 0) {
    buffer = null
    return { markdown, ocrPagesUsed: 0, pagesNeedingOcr: [], status: 'indexed', pdfType }
  }

  const ocrTexts = new Map<number, string>()
  let used = 0
  let usedToday = 0
  let today = localDateString(opts.nowMs ?? Date.now())
  let failureReason: string | null = null
  let ocrDeferred = false
  let customRenderEmpty = false
  let ocrSettings: OcrSettings | null = null
  const allowCloudOcr = opts.allowCloudOcr === true
  const ocrRunner = resolveEffectiveOcrProvider(opts)
  const canOcr = allowCloudOcr && (Boolean(ocrRunner) || typeof opts.vision === 'function')
  if (!allowCloudOcr) {
    failureReason = '该空间已关闭云端识字（允许云端识字=关）'
  } else if (!ocrRunner && typeof opts.vision !== 'function') {
    failureReason = '未配置视觉识字模型或 RapidOCR，无法识别扫描页/电子票据图片文字'
  }

  if (canOcr) {
    const settings = loadOcrSettings(opts)
    ocrSettings = settings
    today = settings.today
    usedToday = settings.usedToday
    const ceilingRaw = Number(opts.autoRaiseOcrCeiling)
    const ceiling =
      Number.isFinite(ceilingRaw) && ceilingRaw > 0
        ? Math.floor(ceilingRaw)
        : DEFAULT_AUTO_RAISE_OCR_CEILING
    let effectiveMaxPerFile = settings.maxPerFile
    let autoRaiseNotice: string | undefined
    if (
      opts.autoRaiseOcrLimit === true &&
      Number.isFinite(settings.maxPerFile) &&
      settings.maxPerFile > 0 &&
      pagesNeedingOcr.length > settings.maxPerFile
    ) {
      effectiveMaxPerFile = Math.min(ceiling, pagesNeedingOcr.length)
      if (effectiveMaxPerFile > settings.maxPerFile) {
        autoRaiseNotice =
          pagesNeedingOcr.length > ceiling
            ? `提示：需识字 ${pagesNeedingOcr.length} 页，超过默认上限 ${settings.maxPerFile} 页；已临时放宽至安全封顶 ${effectiveMaxPerFile} 页自动识别`
            : `提示：需识字 ${pagesNeedingOcr.length} 页，超过默认上限 ${settings.maxPerFile} 页；已临时放宽至 ${effectiveMaxPerFile} 页自动识别`
        console.warn(`[OCR] ${opts.relPath ?? 'PDF'}：${autoRaiseNotice}`)
      }
    }
    const remainingBudget = Math.max(0, settings.dailyBudget - usedToday)
    const cap = Math.max(0, Math.min(effectiveMaxPerFile, remainingBudget, pagesNeedingOcr.length))
    const targets = pagesNeedingOcr.slice(0, cap)
    const usingCustomRender = typeof opts.renderPdfPage === 'function'
    const sourceFilePath = source.kind === 'file' ? source.filePath : null

    if (remainingBudget <= 0) {
      failureReason = '超出每日总识字页数预算'
    } else if (effectiveMaxPerFile <= 0) {
      failureReason = '超出单文件识字页数上限'
    }

    let tmpPdf: string | null = null
    let pdfPathForRender = sourceFilePath
    let renderAvailable = true
    if (!usingCustomRender) {
      if (targets.length === 0) {
        renderAvailable = false
      } else if (!findPdftoppmBinary()) {
        renderAvailable = false
        if (!failureReason) failureReason = 'PDF 页面渲染为图片失败（请检查 pdftoppm）'
      } else if (!pdfPathForRender && buffer) {
        tmpPdf = join(ensureTmpRoot(), `tv-src-${randomUUID()}.pdf`)
        writeFileSync(tmpPdf, buffer)
        pdfPathForRender = tmpPdf
      }
      buffer = null
    } else {
      buffer = null
    }

    try {
      if (renderAvailable) {
        for (const pageNo of targets) {
          if (usedToday >= settings.dailyBudget) {
            if (!failureReason) failureReason = '超出每日总识字页数预算'
            break
          }
          if (used >= effectiveMaxPerFile) {
            if (!failureReason) failureReason = '超出单文件识字页数上限'
            break
          }
          let image: Buffer | null = null
          try {
            image = usingCustomRender
              ? await opts.renderPdfPage!(sourceFilePath, pageNo)
              : await renderPdfPageWithPdftoppm(pdfPathForRender as string, pageNo)
          } catch {
            image = null
          }
          if (!image || image.length === 0) {
            if (usingCustomRender) {
              customRenderEmpty = true
            } else if (!failureReason) {
              failureReason = 'PDF 页面渲染为图片失败（请检查 pdftoppm）'
            }
            break // 渲染不可用：优雅停止，剩余页标 ocr_capped
          }
          let text: string
          try {
            if (ocrRunner) {
              const rec = await ocrRunner.recognize({
                imageBuffer: image,
                mimeType: 'image/png',
                prompt: VISION_PDF_PAGE_PROMPT,
                filename: `page-${pageNo}.png`,
              })
              text = rec.text
            } else {
              text = await opts.vision!({
                imageBase64: image.toString('base64'),
                mimeType: 'image/png',
                prompt: VISION_PDF_PAGE_PROMPT,
              })
            }
          } catch (err: any) {
            if (isOcrDeferredError(err)) {
              ocrDeferred = true
              failureReason = err.message
              break // RapidOCR 端点暂不可达：停止后续页并标 ocr_deferred（不计毒丸）
            }
            const raw = String(err?.message ?? err ?? '').replace(/\s+/g, ' ').trim()
            const shortErr = (raw || '未知错误').slice(0, 160)
            failureReason = `视觉识字调用失败：${shortErr}`
            break // 视觉模型失败：停止后续页，优雅降级
          }
          ocrTexts.set(pageNo, String(text ?? '').trim())
          used++
          usedToday++
          usage.ocrPagesUsed = used
          persistOcrUsage(opts, today, usedToday, settings.nowMs)
        }
      }
    } finally {
      if (tmpPdf) safeUnlink(tmpPdf)
    }

    if (ocrTexts.size > 0) {
      markdown = assemblePdfMarkdownWithOcr(pageMarkdowns, markdown, ocrTexts)
    }
    usage.ocrPagesUsed = used
    const allDone = pagesNeedingOcr.every((p) => ocrTexts.has(p))
    const status: ParsedContent['status'] = allDone
      ? 'indexed'
      : ocrDeferred
        ? 'ocr_deferred'
        : 'ocr_capped'
    let errorMsg: string | undefined
    if (!allDone) {
      if (!failureReason && !customRenderEmpty) {
        if (used >= effectiveMaxPerFile) {
          failureReason = '超出单文件识字页数上限'
        } else if (settings.dailyBudget - usedToday <= 0) {
          failureReason = '超出每日总识字页数预算'
        } else {
          failureReason = 'PDF 页面渲染为图片失败（请检查 pdftoppm）'
        }
      }
      if (failureReason) errorMsg = autoRaiseNotice ? `${autoRaiseNotice}；${failureReason}` : failureReason
    }
    return {
      markdown,
      ocrPagesUsed: used,
      pagesNeedingOcr,
      status,
      pdfType,
      ...(errorMsg ? { errorMsg } : {}),
      ...(autoRaiseNotice ? { notice: autoRaiseNotice } : {}),
    }
  }

  if (ocrTexts.size > 0) {
    markdown = assemblePdfMarkdownWithOcr(pageMarkdowns, markdown, ocrTexts)
  }
  usage.ocrPagesUsed = used
  const allDone = pagesNeedingOcr.every((p) => ocrTexts.has(p))
  const status: ParsedContent['status'] = allDone
    ? 'indexed'
    : ocrDeferred
      ? 'ocr_deferred'
      : 'ocr_capped'
  let errorMsg: string | undefined
  if (!allDone) {
    if (!failureReason && !customRenderEmpty) {
      const settingsSnap = ocrSettings as OcrSettings | null
      if (settingsSnap) {
        if (used >= settingsSnap.maxPerFile) {
          failureReason = '超出单文件识字页数上限'
        } else if (settingsSnap.dailyBudget - usedToday <= 0) {
          failureReason = '超出每日总识字页数预算'
        } else {
          failureReason = 'PDF 页面渲染为图片失败（请检查 pdftoppm）'
        }
      } else {
        failureReason = allowCloudOcr
          ? '未配置视觉识字模型，无法识别扫描页/电子票据图片文字'
          : '该空间已关闭云端识字（允许云端识字=关）'
      }
    }
    if (failureReason) errorMsg = failureReason
  }
  return {
    markdown,
    ocrPagesUsed: used,
    pagesNeedingOcr,
    status,
    pdfType,
    ...(errorMsg ? { errorMsg } : {}),
  }
}

async function parseSource(
  source: ParseSource,
  ext: string,
  opts: ParseOptions,
  usage: UsageCounter,
): Promise<ParsedContent> {
  if (TEXT_EXTS.has(ext)) {
    return { markdown: await readSourceText(source), ocrPagesUsed: 0, pagesNeedingOcr: [], status: 'indexed' }
  }
  if (PDF_EXTS.has(ext)) return parsePdfSource(source, opts, usage)
  if (IMAGE_EXTS.has(ext)) return parseImageSource(source, ext, opts)
  if (OFFICE_EXTS.has(ext)) return parseOfficeSource(source, ext)

  // 未知后缀：文本启发式判断，二进制则交给 anydoc 按内容识别
  const buffer = await readSourceBuffer(source)
  if (!looksBinary(buffer)) {
    return {
      markdown: stripBom(buffer.toString('utf8')),
      ocrPagesUsed: 0,
      pagesNeedingOcr: [],
      status: 'indexed',
    }
  }
  return parseOfficeSource(source, ext)
}

// ==================== 主流程 ====================

// 流式构造切片数组（免除 drafts + chunks 双数组峰值），并在允许时批量向量化
const EMBED_BATCH_SIZE = 32

async function embedTextsInBatches(
  embedFn: (texts: string[]) => Promise<number[][]>,
  texts: string[],
): Promise<Array<number[] | Float32Array | null>> {
  const out: Array<number[] | Float32Array | null> = new Array(texts.length).fill(null)
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const slice = texts.slice(i, i + EMBED_BATCH_SIZE)
    const vecs = await embedFn(slice)
    if (!Array.isArray(vecs) || vecs.length !== slice.length) {
      throw new Error(`向量批次返回数量不一致（期望 ${slice.length}，实际 ${Array.isArray(vecs) ? vecs.length : 0}）`)
    }
    for (let j = 0; j < slice.length; j++) out[i + j] = vecs[j] as any
  }
  return out
}

async function buildChunksFromStream(
  stream: ReturnType<typeof chunkMarkdownStream>,
  opts: ParseOptions,
): Promise<CachedChunk[]> {
  const chunks: CachedChunk[] = []
  for (const d of stream) {
    chunks.push({
      chunk_index: Number.isFinite(Number(d.chunk_index)) ? Number(d.chunk_index) : chunks.length,
      heading_path: String(d.heading_path ?? ''),
      page_hint: String(d.page_hint ?? ''),
      content: String(d.content ?? ''),
      context_text: String(d.context_text ?? ''),
      segmented_text: String(d.segmented_text ?? ''),
      embedding: null,
      embed_dim: 0,
    })
  }

  const wantsEmbed = Boolean(opts.embed) && opts.allowEmbed !== false
  if (wantsEmbed && chunks.length > 0) {
    try {
      const vectors = await embedTextsInBatches(opts.embed!, chunks.map((c) => c.context_text))
      for (let i = 0; i < chunks.length; i++) {
        const rawVec = vectors[i] as any
        if (!Array.isArray(rawVec) && !(rawVec instanceof Float32Array)) continue
        const normalized = toFloat32Normalized(rawVec as number[])
        if (normalized.length === 0) continue
        chunks[i].embedding = float32ToBase64(normalized)
        chunks[i].embed_dim = normalized.length
      }
    } catch {
      /* 向量化失败优雅降级：保留文本切片与 FTS5 全文检索 */
    }
  }
  return chunks
}

async function parseWithHash(
  source: ParseSource,
  contentHash: string,
  opts: ParseOptions,
): Promise<ParseResult> {
  const db = opts.db
  if (db) {
    const row = readCacheRow(db, contentHash, opts)
    if (row) {
      const cappedMd = truncateParsedMarkdown(row.parsed_md, MAX_PARSED_MD_CHARS)
      let cachedChunks: CachedChunk[]
      if (row.oversized_chunks) {
        // 存量超大 chunks_json 不反序列化，改为按安全上限从正文流式重切（先不触发 embed，留给下方 DB 向量复用）
        cachedChunks = await buildChunksFromStream(
          chunkMarkdownStream({
            title: defaultTitle(source, opts),
            contentMd: cappedMd.text,
            relPath: defaultRelPath(source, opts),
            mtimeDate: opts.mtimeDate ?? '',
            departmentName: opts.departmentName,
            spaceName: opts.spaceName,
            contextNote: opts.contextNote,
            maxChunks: MAX_CHUNKS_PER_DOC,
          }),
          { ...opts, embed: undefined, allowEmbed: false },
        )
      } else {
        const rawJson = row.chunks_json
        row.chunks_json = ''
        cachedChunks = hydrateCachedChunks(
          contentHash,
          row.embed_model ?? '',
          parseCachedChunks(rawJson),
        )
        if (opts.departmentName || opts.spaceName || opts.contextNote) {
          cachedChunks = applyChunkContextPrefix(cachedChunks, {
            relPath: defaultRelPath(source, opts),
            title: defaultTitle(source, opts),
            mtimeDate: opts.mtimeDate ?? '',
            departmentName: opts.departmentName,
            spaceName: opts.spaceName,
            contextNote: opts.contextNote,
          })
        }
      }
      const wantsEmbed = Boolean(opts.embed) && opts.allowEmbed !== false
      if (wantsEmbed && cachedChunks.some((c) => !c.embedding)) {
        // 内存 chunkMemo（32 条）淘汰后优先从 kb_chunks 复用同 content_hash 已有向量，避免写入空向量覆盖 kb_chunk_vec
        const hydrated = hydrateChunkEmbeddingsFromDb(db, contentHash, cachedChunks)
        cachedChunks = hydrated.chunks
        if (hydrated.missingIndexes.length > 0 && opts.embed) {
          try {
            const missingTexts = hydrated.missingIndexes.map((idx) => cachedChunks[idx].context_text)
            const vectors = await embedTextsInBatches(opts.embed, missingTexts)
            for (let k = 0; k < hydrated.missingIndexes.length; k++) {
              const rawVec = vectors[k] as any
              if (!Array.isArray(rawVec) && !(rawVec instanceof Float32Array)) continue
              const normalized = toFloat32Normalized(rawVec as number[])
              if (normalized.length === 0) continue
              const target = cachedChunks[hydrated.missingIndexes[k]]
              target.embedding = float32ToBase64(normalized)
              target.embed_dim = normalized.length
            }
            rememberChunks(contentHash, row.embed_model ?? (opts.embedModel ?? ''), cachedChunks)
          } catch {
            /* 补向量失败时保留已有向量与文本切片 */
          }
        }
      }
      const cachedToc = extractMarkdownToc(cappedMd.text)
      return {
        contentHash,
        markdown: cappedMd.text,
        ocrPagesUsed: Number(row.ocr_pages) || 0,
        pagesNeedingOcr: [],
        fromCache: true,
        status: 'indexed',
        ...(cachedToc.length >= 4 ? { tocJson: JSON.stringify(cachedToc) } : {}),
        chunks: cachedChunks,
      }
    }
  }

  const usage: UsageCounter = { ocrPagesUsed: 0 }
  try {
    const ext = resolveExt(source, opts)
    const parsed = await parseSource(source, ext, opts, usage)
    const nowMs = opts.nowMs ?? Date.now()
    const capped = truncateParsedMarkdown(parsed.markdown, MAX_PARSED_MD_CHARS)
    const effectiveMd = capped.text
    const effectiveNotice = capped.truncated
      ? parsed.notice
        ? `${parsed.notice}；正文超长已截断`
        : `文档正文超过 ${MAX_PARSED_MD_CHARS} 字符，已截断保留前部内容`
      : parsed.notice

    const tocEntries = extractMarkdownToc(effectiveMd)
    const tocJson = tocEntries.length >= 4 ? JSON.stringify(tocEntries) : ''
    const chunks = await buildChunksFromStream(
      chunkMarkdownStream({
        title: defaultTitle(source, opts),
        contentMd: effectiveMd,
        relPath: defaultRelPath(source, opts),
        mtimeDate: opts.mtimeDate ?? '',
        departmentName: opts.departmentName,
        spaceName: opts.spaceName,
        contextNote: opts.contextNote,
        maxChunks: MAX_CHUNKS_PER_DOC,
      }),
      opts,
    )

    if (db && parsed.status === 'indexed') {
      writeParseCache(
        db,
        contentHash,
        effectiveMd,
        parsed.ocrPagesUsed,
        chunks,
        opts.embed && opts.allowEmbed !== false ? (opts.embedModel ?? '') : '',
        nowMs,
      )
    }

    return {
      contentHash,
      markdown: effectiveMd,
      ocrPagesUsed: parsed.ocrPagesUsed,
      pagesNeedingOcr: parsed.pagesNeedingOcr,
      fromCache: false,
      status: parsed.status,
      pdfType: parsed.pdfType,
      ...(tocJson ? { tocJson } : {}),
      chunks,
      ...(parsed.errorMsg ? { errorMsg: parsed.errorMsg } : {}),
      ...(effectiveNotice ? { notice: effectiveNotice } : {}),
    }
  } catch (err: any) {
    return {
      contentHash,
      markdown: '',
      ocrPagesUsed: usage.ocrPagesUsed,
      pagesNeedingOcr: [],
      fromCache: false,
      status: 'error',
      chunks: [],
      errorMsg: String(err?.message ?? err),
    }
  }
}

export async function parseFileToMarkdown(filePath: string, opts: ParseOptions = {}): Promise<ParseResult> {
  const maxFileBytes = opts.maxFileBytes ?? MAX_PARSE_FILE_BYTES_DEFAULT
  let contentHash: string
  try {
    const st = await stat(filePath)
    if (st.size > maxFileBytes) {
      return {
        contentHash: '',
        markdown: '',
        ocrPagesUsed: 0,
        pagesNeedingOcr: [],
        fromCache: false,
        status: 'error',
        chunks: [],
        errorMsg: `文件超过大小上限（${maxFileBytes} 字节）`,
      }
    }
    const ext = resolveExt({ kind: 'file', filePath }, opts)
    if (IMAGE_EXTS.has(ext)) {
      const maxImageBytes = Math.min(
        opts.maxImageBytes ?? MAX_IMAGE_BYTES_DEFAULT,
        MAX_IMAGE_BYTES_HARD,
      )
      if (st.size > maxImageBytes) {
        return {
          contentHash: '',
          markdown: '',
          ocrPagesUsed: 0,
          pagesNeedingOcr: [],
          fromCache: false,
          status: 'error',
          chunks: [],
          errorMsg: `图片超过大小上限（${maxImageBytes} 字节）`,
        }
      }
    }
    contentHash = await sha256File(filePath)
  } catch (err: any) {
    return {
      contentHash: '',
      markdown: '',
      ocrPagesUsed: 0,
      pagesNeedingOcr: [],
      fromCache: false,
      status: 'error',
      chunks: [],
      errorMsg: `读取文件失败：${String(err?.message ?? err)}`,
    }
  }
  return parseWithHash({ kind: 'file', filePath }, contentHash, opts)
}

export async function parseBufferToMarkdown(buffer: Buffer, opts: ParseOptions = {}): Promise<ParseResult> {
  const maxFileBytes = opts.maxFileBytes ?? MAX_PARSE_FILE_BYTES_DEFAULT
  if (buffer.length > maxFileBytes) {
    return {
      contentHash: '',
      markdown: '',
      ocrPagesUsed: 0,
      pagesNeedingOcr: [],
      fromCache: false,
      status: 'error',
      chunks: [],
      errorMsg: `文件超过大小上限（${maxFileBytes} 字节）`,
    }
  }
  const contentHash = sha256Buffer(buffer)
  return parseWithHash({ kind: 'buffer', buffer }, contentHash, opts)
}
