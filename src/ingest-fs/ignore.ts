import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// .vaultignore 规则模型（gitignore 语义子集：注释 / 空行 / ! 反选 / 结尾 / 仅目录 / 前导 / 锚定 / * 与 **）
export interface IgnoreRule {
  raw: string
  pattern: string
  negated: boolean
  dirOnly: boolean
  anchored: boolean
  regex: RegExp
}

export interface IgnoreRules {
  rootDir: string
  sourcePath: string
  rules: IgnoreRule[]
}

export const IGNORE_FILE_NAME = '.vaultignore'
export const RAG_IGNORE_FILE_NAME = '.ragignore'

// 默认忽略：Office/CAD 临时锁文件 / 系统垃圾文件 / NAS 系统目录 / 依赖与版本库目录 / 规则文件自身
// 注意：`.dwg` 是工程设计图纸，绝不可忽略（仅忽略 .dwl/.dwl2 等 CAD 临时锁文件）
export const DEFAULT_IGNORE_PATTERNS = [
  '~$*',
  '.DS_Store',
  'Thumbs.db',
  'node_modules/',
  '.git/',
  '.vaultignore',
  '.ragignore',
  // NAS（群晖/威联通/铁威马）系统与缩略图目录
  '@eaDir/',
  '@thumbnail/',
  '@appstore/',
  '@docker/',
  '@exif/',
  '@FileManager/',
  '@search/',
  '@tmp/',
  '@uninstall/',
  '@upload/',
  '@version_explorer_cache/',
  '@video/',
  '@video_web/',
  '#recycle/',
  '.Trash*/',
  'lost+found/',
  // CAD / Office 临时锁与备份文件
  '*.dwl',
  '*.dwl2',
  '*.bak',
  '*.tmp',
]

function globToRegexSource(glob: string): string {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const end = glob.indexOf(']', i + 1)
      if (end > i + 1) {
        let cls = glob.slice(i + 1, end)
        if (cls.startsWith('!')) cls = '^' + cls.slice(1)
        out += '[' + cls.replace(/\\/g, '\\\\') + ']'
        i = end
      } else {
        out += '\\['
      }
    } else if ('\\^$.|+(){}'.includes(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  return out
}

function parseIgnoreLine(rawLine: string): IgnoreRule | null {
  let line = String(rawLine ?? '').replace(/\r$/, '')
  if (line.trim() === '') return null
  if (line.trimStart().startsWith('#')) return null
  // 去掉未转义的尾随空白
  line = line.replace(/\s+$/, '')
  if (!line) return null

  let negated = false
  if (line.startsWith('!')) {
    negated = true
    line = line.slice(1)
  } else if (line.startsWith('\\!') || line.startsWith('\\#')) {
    line = line.slice(1)
  }
  if (!line) return null

  let dirOnly = false
  if (line.endsWith('/')) {
    dirOnly = true
    line = line.replace(/\/+$/, '')
  }
  let anchored = false
  if (line.startsWith('/')) {
    anchored = true
    line = line.replace(/^\/+/, '')
  }
  if (!line) return null

  const hasSlash = line.includes('/')
  const src = globToRegexSource(line)
  const regex = anchored || hasSlash ? new RegExp(`^${src}$`) : new RegExp(`(?:^|/)${src}$`)
  return { raw: rawLine, pattern: line, negated, dirOnly, anchored, regex }
}

export function parseIgnoreRulesText(text: string): IgnoreRule[] {
  const out: IgnoreRule[] = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const rule = parseIgnoreLine(line)
    if (rule) out.push(rule)
  }
  return out
}

function defaultRules(): IgnoreRule[] {
  const out: IgnoreRule[] = []
  for (const p of DEFAULT_IGNORE_PATTERNS) {
    // '#' 开头的 NAS 回收站目录不能被当作注释行，转义后解析
    const rule = parseIgnoreLine(p.startsWith('#') ? `\\${p}` : p)
    if (rule) out.push(rule)
  }
  return out
}

export function loadIgnoreRules(rootDir: string): IgnoreRules {
  const sourcePath = join(rootDir, IGNORE_FILE_NAME)
  const userRules: IgnoreRule[] = []
  if (existsSync(sourcePath)) {
    try {
      const text = readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/, '')
      userRules.push(...parseIgnoreRulesText(text))
    } catch {
      // 规则文件读不到时仅使用默认忽略，不阻断扫描
    }
  }
  return {
    rootDir,
    sourcePath,
    rules: [...defaultRules(), ...userRules],
  }
}

// 加载 .ragignore（命中后降级为 L1 meta_only，仍保留在 indexed_files 供 Ctrl+K 搜索）
export function loadRagIgnoreRules(rootDir: string): IgnoreRules {
  const sourcePath = join(rootDir, RAG_IGNORE_FILE_NAME)
  const userRules: IgnoreRule[] = []
  if (existsSync(sourcePath)) {
    try {
      const text = readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/, '')
      userRules.push(...parseIgnoreRulesText(text))
    } catch {
      /* .ragignore 读取失败时不阻断扫描 */
    }
  }
  return {
    rootDir,
    sourcePath,
    rules: userRules,
  }
}

// 将无反选(!)的正向忽略规则转换为 Rust tv-worker 可用的 --exclude-glob 参数；
// 若存在任意 ! 反选规则则返回空数组，交由 Node 端 isIgnored 做完整语义判定，避免误剪枝
const WORKER_BUILTIN_IGNORED_DIRS = new Set([
  '@eadir',
  '#recycle',
  '.git',
  'node_modules',
  '__macosx',
  '$recycle.bin',
  'system volume information',
])

const WORKER_BUILTIN_IGNORED_FILES = new Set([
  '~$*',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '*.tmp',
  '*.temp',
  '*.bak',
  '*.part',
  '*.crdownload',
  '*.dwl',
  '*.dwl2',
])

export function toWorkerExcludeGlobs(ignoreRules: IgnoreRules, maxGlobs = 64): string[] {
  const rules = ignoreRules?.rules ?? []
  if (rules.length === 0) return []
  // 任何反选规则都可能拯救被父目录命中的子文件，此时跳过下推保证 100% 语义正确
  if (rules.some((r) => r.negated)) return []

  const out: string[] = []
  const seen = new Set<string>()
  const push = (glob: string): void => {
    const clean = glob.trim()
    if (!clean || seen.has(clean) || out.length >= maxGlobs) return
    seen.add(clean)
    out.push(clean)
  }

  for (const rule of rules) {
    const pat = String(rule.pattern ?? '').replace(/^\/+|\/+$/g, '')
    if (!pat) continue
    const lower = pat.toLowerCase()
    if (rule.dirOnly && !rule.anchored && !pat.includes('/') && WORKER_BUILTIN_IGNORED_DIRS.has(lower)) {
      continue
    }
    if (!rule.dirOnly && !rule.anchored && !pat.includes('/') && WORKER_BUILTIN_IGNORED_FILES.has(lower)) {
      continue
    }
    if (rule.dirOnly) {
      if (rule.anchored || pat.includes('/')) {
        push(pat)
        push(`${pat}/**`)
      } else {
        push(`**/${pat}`)
        push(`**/${pat}/**`)
      }
    } else if (rule.anchored || pat.includes('/')) {
      push(pat)
    } else {
      push(`**/${pat}`)
    }
  }
  return out
}

function ruleMatches(rule: IgnoreRule, relPath: string, isDir: boolean): boolean {
  if ((!rule.dirOnly || isDir) && rule.regex.test(relPath)) return true
  // 祖先目录命中（目录被忽略时其下全部内容一并忽略；.git/config 这类任意层级由非锚定正则覆盖）
  const parts = relPath.split('/')
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/')
    if (rule.regex.test(ancestor)) return true
  }
  return false
}

function normalizeRel(relPath: string): string {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

export function isIgnored(relPath: string, isDir: boolean, rules: IgnoreRules): boolean {
  const norm = normalizeRel(relPath)
  if (!norm) return false
  let ignored = false
  for (const rule of rules?.rules ?? []) {
    if (ruleMatches(rule, norm, isDir)) ignored = !rule.negated
  }
  return ignored
}
