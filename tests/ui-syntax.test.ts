import { afterAll, describe, expect, it } from 'vitest'
import vm from 'node:vm'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { renderAppHtml } from '../src/ui/index.js'
import { viewAsJs } from '../src/ui/kit/view-as.js'
import { settingsModelsJs } from '../src/ui/views/settings-models.js'
import { kbDocsJs } from '../src/ui/views/kb-docs.js'
import { kbDocDetailJs } from '../src/ui/views/kb-doc-detail.js'
import { ledgerInlineEditJs } from '../src/ui/views/ledger-inline-edit.js'
import { ledgerAliasesJs } from '../src/ui/views/ledger-aliases.js'
import { contractsMilestoneEditJs } from '../src/ui/views/contracts-milestone-edit.js'
import { openDatabase } from '../src/ledger/db.js'
import { createApp } from '../src/server/http.js'

const HTML = renderAppHtml()

function extractInlineScripts(html: string): string[] {
  const out: string[] = []
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] ?? ''
    if (/\bsrc\s*=/i.test(attrs)) continue
    out.push(m[2] ?? '')
  }
  return out
}

function stripNonVisible(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

// 仅逐项清理的临时目录工具（不使用批量递归删除命令）
const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}
function removeTempDir(dir: string): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) removeTempDir(full)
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
afterAll(() => {
  for (const dir of tempDirs) removeTempDir(dir)
})

function listUiTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listUiTsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out.sort()
}

describe('ui-syntax · 渲染输出与内联脚本结构', () => {
  it('返回完整 HTML：doctype、viewport、骨架 ID 与非空内联脚本', () => {
    expect(typeof HTML).toBe('string')
    expect(HTML.length).toBeGreaterThan(2000)
    expect(HTML.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(HTML).toMatch(/<meta\s+name="viewport"[^>]*width=device-width/i)
    expect(HTML).toContain('<div id="app">')
    expect(HTML).toContain('id="tv-main"')
    expect(HTML).toContain('id="tv-topbar"')
    expect(HTML).toContain('id="tv-sidebar"')
    expect(HTML).toContain('id="tv-toast-root"')
    expect(HTML).toContain('id="tv-modal-root"')
    expect(HTML).toContain('id="tv-citation-drawer"')
    expect(HTML).toContain('id="tv-progress-drawer"')
    expect(HTML).toContain('id="tv-progress-capsule"')
    expect(HTML).toContain('id="tv-help-btn"')
    expect(HTML).toContain('id="tv-help-drawer"')
    expect(HTML).toContain('id="tv-help-body"')
    expect(HTML).toContain('id="tv-login-root"')
    const scripts = extractInlineScripts(HTML)
    expect(scripts.length).toBeGreaterThanOrEqual(1)
    expect(scripts.some((code) => code.trim().length > 1000)).toBe(true)
  })

  it('所有内联脚本通过 node:vm 语法校验且不含 import / export 语句', () => {
    const scripts = extractInlineScripts(HTML)
    expect(scripts.length).toBeGreaterThanOrEqual(1)
    for (const code of scripts) {
      expect(() => new vm.Script(code)).not.toThrow()
      expect(code).not.toMatch(/(^|[\n;])\s*(import|export)\s/m)
    }
  })
})

describe('ui-syntax · 零外网 CDN', () => {
  it('无外链脚本/样式/图片，无 http(s):// 资源地址与常见 CDN 域名', () => {
    expect(HTML).not.toMatch(/<script\b[^>]*\bsrc\s*=/i)
    expect(HTML).not.toMatch(/<link\b[^>]*\bhref\s*=\s*["']?https?:/i)
    expect(HTML).not.toMatch(/<[a-z][^>]*\b(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//gi)
    expect(HTML).not.toMatch(/\/\/cdn/i)
    const lower = HTML.toLowerCase()
    for (const domain of ['unpkg', 'jsdelivr', 'cdnjs', 'googleapis']) {
      expect(lower).not.toContain(domain)
    }
    expect(lower).not.toContain('http://')
    expect(lower).not.toContain('https://')
  })
})

describe('ui-syntax · 0 黑话与人话映射', () => {
  it('可见文本不含工程黑话术语', () => {
    // 模拟浏览器：去掉脚本/样式后只剩用户看到的文字
    const visible = stripNonVisible(HTML)
    const banned = [
      'FTS5',
      'Vector',
      'RRF',
      'Embedding',
      'kb_only',
      'ledger_inbox',
      'pages_needing_ocr',
      'ocr_capped',
      'invoiced_unpaid',
      'RBAC',
      'Pre-filtering',
      'Blob',
      'Archive Virtual Path',
    ]
    for (const term of banned) {
      const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      expect(re.test(visible), `可见文本不应出现黑话：${term}`).toBe(false)
    }
    expect(/\bboth\b/i.test(visible), '可见文本不应出现 both').toBe(false)
  })

  it('页面与脚本包含约定的人话业务文案', () => {
    const keywords = [
      '仅查资料',
      '自动识别入账',
      '双开启',
      '超页待手动识字',
      '允许识字（扫描 PDF 与图片）',
      '已开票未回款',
      '权限不足，请联系管理员开通',
      '原件附件',
      '压缩包内文件',
      '智能检索',
    ]
    for (const kw of keywords) {
      expect(HTML, `缺少人话文案：${kw}`).toContain(kw)
    }
  })
})

describe('ui-syntax · 路由、SSE、抽屉与交互约束', () => {
  const scripts = extractInlineScripts(HTML)
  const allJs = scripts.join('\n')

  it('注册五个视图并包含五个 hash 路由', () => {
    for (const route of ['home', 'contracts', 'ledger', 'kb', 'settings']) {
      expect(HTML).toContain(`#/${route}`)
      expect(allJs).toMatch(new RegExp(`registerView\\(['"]${route}['"]`))
    }
    expect(allJs).toContain('hashchange')
  })

  it('使用流式对话（text/event-stream + getReader）并支持非流式降级', () => {
    expect(allJs).toContain('text/event-stream')
    expect(allJs).toContain('getReader')
    expect(allJs).toContain('/api/chat/send')
    expect(allJs).toContain('/api/chat/feedback')
  })

  it('引用抽屉与进度抽屉元素与接口函数齐备', () => {
    expect(allJs).toContain('TV.cit')
    expect(allJs).toContain('TV.progress')
    expect(allJs).toContain('/api/files/preview')
    expect(allJs).toContain('&download=1')
    expect(allJs).toContain('/api/system/backups')
    expect(allJs).toContain('TV.mdTable')
    expect(allJs).toContain('TV.copyText')
    expect(allJs).toContain('TV.downloadCardCsv')
    expect(allJs).toContain('/api/cards/export.csv')
    expect(allJs).toContain('lan_path_prefix')
  })

  it('帮助入口、抽屉与 /api/help 请求逻辑齐备', () => {
    expect(HTML).toContain('? ')
    expect(allJs).toContain('tv-help-btn')
    expect(allJs).toContain('/api/help')
    expect(allJs).toContain('TV.help')
    expect(allJs).toContain(':::admin-only')
    expect(allJs).toContain('管理员专属')
    expect(allJs).toContain('tv-help-admin')
    expect(allJs).toContain('使用说明')
    expect(allJs).toContain('Escape')
    expect(HTML).toMatch(/max-width:\s*768px/)
  })

  it('移动端断点、拖拽上传与事件委托存在', () => {
    expect(HTML).toMatch(/max-width:\s*768px/)
    expect(allJs).toContain('dragover')
    expect(allJs).toMatch(/['"]drop['"]/)
    expect(allJs).toContain('closest(')
  })

  it('禁止原生 alert / confirm / prompt 调用', () => {
    // 排除 URL 路径字符串（如 /confirm）与自定义函数名（如 confirmDialog）
    const nativeDialog = /(?<![\w/'.\-])(window\.)?(alert|confirm|prompt)\s*\(/g
    for (const code of scripts) {
      const hit = code.match(nativeDialog)
      expect(hit, `内联脚本不应调用原生弹窗：${hit?.join(',')}`).toBeNull()
    }
    expect(allJs).toContain('TV.confirmDialog')
    expect(allJs).toContain('TV.toast')
  })
})

describe('ui-syntax · src/ui 文件行数红线', () => {
  it('src/ui 下所有 .ts 文件逐文件不超过 300 行', () => {
    const root = join(process.cwd(), 'src', 'ui')
    const files = listUiTsFiles(root)
    expect(files.length).toBeGreaterThanOrEqual(15)
    const offenders: string[] = []
    const rows: Array<{ file: string; lines: number }> = []
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      const lines = content.split(/\r?\n/).length
      rows.push({ file: file.slice(root.length + 1), lines })
      if (lines > 300) offenders.push(`${file.slice(root.length + 1)}: ${lines} 行`)
    }
    expect(offenders, `以下文件超过 300 行：\n${offenders.join('\n')}`).toEqual([])
    for (const row of rows) expect(row.lines).toBeLessThanOrEqual(300)
    const helpFile = join(root, 'kit', 'help-drawer.ts')
    expect(readFileSync(helpFile, 'utf8').split(/\r?\n/).length).toBeLessThanOrEqual(200)
  })

  it('index.ts、styles、kit 与视图导出契约齐备', () => {
    const root = join(process.cwd(), 'src', 'ui')
    const required = [
      'index.ts',
      'styles/tokens.ts',
      'styles/components.ts',
      'kit/core.ts',
      'kit/drawer.ts',
      'kit/citation.ts',
      'kit/help-drawer.ts',
      'views/home.ts',
      'views/contracts.ts',
      'views/ledger.ts',
      'views/kb.ts',
      'views/settings.ts',
    ]
    for (const rel of required) {
      expect(statSync(join(root, rel)).isFile(), `缺少文件 ${rel}`).toBe(true)
    }
    const expects: Array<[string, string, RegExp]> = [
      ['styles/tokens.ts', 'tokensCss', /export\s+const\s+tokensCss\s*:\s*string|export\s+const\s+tokensCss\s*=/],
      ['styles/components.ts', 'componentsCss', /export\s+const\s+componentsCss/],
      ['kit/core.ts', 'coreJs', /export\s+const\s+coreJs/],
      ['kit/drawer.ts', 'drawerJs', /export\s+const\s+drawerJs/],
      ['kit/citation.ts', 'citationJs', /export\s+const\s+citationJs/],
      ['kit/help-drawer.ts', 'helpDrawerJs', /export\s+const\s+helpDrawerJs/],
      ['views/home.ts', 'homeViewJs', /export\s+const\s+homeViewJs/],
      ['views/contracts.ts', 'contractsViewJs', /export\s+const\s+contractsViewJs/],
      ['views/ledger.ts', 'ledgerViewJs', /export\s+const\s+ledgerViewJs/],
      ['views/kb.ts', 'kbViewJs', /export\s+const\s+kbViewJs/],
      ['views/settings.ts', 'settingsViewJs', /export\s+const\s+settingsViewJs/],
    ]
    for (const [rel, , re] of expects) {
      expect(readFileSync(join(root, rel), 'utf8'), `${rel} 导出契约缺失`).toMatch(re)
    }
    const indexSrc = readFileSync(join(root, 'index.ts'), 'utf8')
    expect(indexSrc).toMatch(/export\s+function\s+renderAppHtml/)
    expect(indexSrc).toMatch(/export\s+default\s+renderAppHtml/)
  })
})

describe('ui-syntax · 扩展功能（视角预览 / 三组模型 / 文档编辑 / 台账就地编辑）', () => {
  const scripts = extractInlineScripts(HTML)
  const allJs = scripts.join('\n')
  const newHelperJs: Array<[string, string]> = [
    ['kit/view-as.ts', viewAsJs],
    ['views/settings-models.ts', settingsModelsJs],
    ['views/kb-docs.ts', kbDocsJs],
    ['views/kb-doc-detail.ts', kbDocDetailJs],
    ['views/ledger-inline-edit.ts', ledgerInlineEditJs],
    ['views/ledger-aliases.ts', ledgerAliasesJs],
    ['views/contracts-milestone-edit.ts', contractsMilestoneEditJs],
  ]

  it('查看他人视角入口、只读横幅与恢复管理员视角逻辑内联存在', () => {
    expect(HTML).toContain('id="tv-view-as-slot"')
    expect(HTML).toContain('id="tv-view-as-banner"')
    expect(HTML).toContain('tv-view-as')
    expect(allJs).toContain('/api/auth/view-as')
    expect(allJs).toContain('realIsAdmin')
    expect(allJs).toContain('正在以')
    expect(allJs).toContain('恢复管理员视角')
    expect(allJs).toContain('TV.viewAs')
    expect(HTML).toContain('正在以')
    expect(HTML).toContain('恢复管理员视角')
  })

  it('设置页已移除旧版单通道表单并落地 OMC 风格多通道模型配置、节点分配与索引重建', () => {
    for (const kw of [
      '对话模型',
      '视觉识字模型',
      '向量检索模型',
      '检索精排模型（可选）',
      'model-row',
      'model-fold',
      'fallbackModels',
      'nodeBindings',
      'geminiBypass',
      '/api/settings/test-ai',
      '/api/settings/list-models',
      '/api/kb/reindex',
      '重建',
      '立即重建',
      '测试全部',
    ]) {
      expect(allJs, `缺少 V1.2 多通道设置标记：${kw}`).toContain(kw)
    }
    // 旧版单通道 UI 与 settings-rerank.ts 必须已彻底删除
    expect(allJs).not.toContain('stChatBaseUrl')
    expect(allJs).not.toContain('stVisionSame')
    expect(allJs).not.toContain('stEmbedSame')
    expect(allJs).not.toContain('stRerankBaseUrl')
    expect(allJs).not.toContain('stRerankKey')
    let rerankExists = false
    try {
      rerankExists = statSync(join(process.cwd(), 'src', 'ui', 'views', 'settings-rerank.ts')).isFile()
    } catch {
      rerankExists = false
    }
    expect(rerankExists, 'settings-rerank.ts 应已删除').toBe(false)
    expect(allJs).toContain('stReindexBtn')
  })

  it('知识文档 NAS 只读提示、原件链接与手写文档保存修改逻辑齐备', () => {
    for (const kw of [
      '来自 NAS 挂载资料',
      '只读',
      '查看原件',
      '下载原件',
      '保存修改',
      'indexed_file_id',
      '复制局域网路径',
      'read_only',
    ]) {
      expect(allJs, `缺少文档编辑/只读标记：${kw}`).toContain(kw)
    }
    expect(allJs).toMatch(/TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/kb\/docs\//)
  })

  it('别名、报价、到期与合同节点均支持行内原地编辑', () => {
    expect(allJs).toMatch(/TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/aliases\//)
    expect(allJs).toMatch(/TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/quotes\//)
    expect(allJs).toMatch(/TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/expirations\//)
    expect(allJs).toMatch(
      /TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/contracts\/milestones\//,
    )
    for (const kw of ['编辑', '保存修改', '行内']) {
      expect(allJs, `缺少就地编辑标记：${kw}`).toContain(kw)
    }
  })

  it('新增 UI helper 全部通过 node:vm 语法校验，且无外链/工程黑话', () => {
    expect(newHelperJs.length).toBeGreaterThanOrEqual(7)
    const banned = [
      'FTS5',
      'Vector',
      'RRF',
      'Embedding',
      'kb_only',
      'ledger_inbox',
      'pages_needing_ocr',
      'ocr_capped',
      'invoiced_unpaid',
      'RBAC',
      'Pre-filtering',
      'Blob',
      'Archive Virtual Path',
    ]
    for (const [name, code] of newHelperJs) {
      expect(() => new vm.Script(code), `${name} 语法错误`).not.toThrow()
      expect(code, `${name} 不应含 import/export`).not.toMatch(/(^|[\n;])\s*(import|export)\s/m)
      expect(code, `${name} 不应含外链`).not.toMatch(/https?:\/\//i)
      expect(code, `${name} 不应含外链资源`).not.toMatch(
        /<(script|link)[^>]*(src|href)\s*=\s*["']?https?:/i,
      )
      for (const term of banned) {
        const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        expect(re.test(code), `${name} 不应含黑话：${term}`).toBe(false)
      }
      expect(/\bboth\b/i.test(code), `${name} 不应含 both`).toBe(false)
    }
    // 全部内联脚本（含新 helper）整体仍 0 语法错误、无外链
    for (const code of scripts) expect(() => new vm.Script(code)).not.toThrow()
    expect(HTML).not.toMatch(/<link\b[^>]*\bhref\s*=\s*["']?https?:/i)
    expect(HTML).not.toMatch(/<script\b[^>]*\bsrc\s*=/i)
  })

  it('全站 src/ui 零系统 Emoji 图标且已启用双主题、新板块路由、Ctrl+K 秒搜与源文件预览', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
    const uiFiles = listUiTsFiles(join(process.cwd(), 'src', 'ui'))
    const offenders: string[] = []
    for (const file of uiFiles) {
      const content = readFileSync(file, 'utf8')
      if (emojiRe.test(content)) offenders.push(file)
    }
    expect(offenders, `以下 UI 文件仍含系统 Emoji：${offenders.join(', ')}`).toEqual([])
    expect(HTML).toContain('data-theme')
    expect(allJs).toContain('TV.icon')
    expect(allJs).toContain('TV.theme')
    expect(allJs).toContain('TV.search')
    expect(allJs).toContain('TV.previewFile')
    expect(allJs).toContain('/api/departments/matrix')
    expect(allJs).toContain('/api/spaces/browse-dirs')
    expect(allJs).toContain('/api/kb/import-batch')
    expect(allJs).toContain('/api/ingest/jobs')
    expect(allJs).toContain('/api/outputs/merge')
    expect(allJs).toMatch(/registerView\(['"]alerts['"]/)
    expect(allJs).toMatch(/registerView\(['"]dept['"]/)
  })
})

describe('ui-syntax · HTTP 服务集成', () => {
  it('GET / 返回完整前端页面（非占位页），/api/health 仍 200', async () => {
    const dataDir = makeTempDir('tv-ui-http')
    const db = openDatabase(':memory:')
    const { server } = createApp({ db, dataDir })
    await new Promise<void>((resolve, reject) => {
      server.once('error', (err: Error) => reject(err))
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const port = (server.address() as AddressInfo).port
      const base = `http://127.0.0.1:${port}`

      const pageRes = await fetch(`${base}/`)
      expect(pageRes.status).toBe(200)
      expect(String(pageRes.headers.get('content-type') ?? '')).toContain('text/html')
      const page = await pageRes.text()
      expect(page).toContain('<!DOCTYPE html>')
      expect(page).toContain('id="tv-main"')
      const inline = extractInlineScripts(page)
      expect(inline.length).toBeGreaterThanOrEqual(1)
      expect(inline.some((c) => c.trim().length > 1000)).toBe(true)
      expect(() => new vm.Script(inline.join('\n;\n'))).not.toThrow()
      // 不再回退 Phase 3 占位页
      expect(page).not.toContain('前端界面将在 Phase 4 加载')
      expect(page).not.toContain('后端接口已就绪')
      // 新功能标记随前端一起下发
      const inlineAll = inline.join('\n')
      for (const marker of [
        'tv-view-as',
        '/api/auth/view-as',
        'realIsAdmin',
        '正在以',
        '恢复管理员视角',
        '对话模型',
        '视觉识字模型',
        '向量检索模型',
        '/api/settings/test-ai',
        '/api/kb/reindex',
        'model-row',
        'indexed_file_id',
        '复制局域网路径',
        '/api/aliases',
        '/api/quotes/',
        '/api/expirations/',
        '/api/contracts/milestones/',
      ]) {
        expect(inlineAll, `前端页面缺少新功能标记：${marker}`).toContain(marker)
      }
      expect(inlineAll).toMatch(/TV\.api\(\s*['"]PUT['"]\s*,\s*['"]\/api\/kb\/docs\//)
      // 新增内联脚本同样通过 vm 语法校验、无外链资源
      expect(page).not.toMatch(/<link\b[^>]*\bhref\s*=\s*["']?https?:/i)
      expect(page).not.toMatch(/<script\b[^>]*\bsrc\s*=/i)

      // 前端路由 hash 直达同样返回完整页面
      const hashRes = await fetch(`${base}/#/contracts`)
      expect(hashRes.status).toBe(200)
      const hashPage = await hashRes.text()
      expect(hashPage).toContain('id="tv-main"')

      const healthRes = await fetch(`${base}/api/health`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as any
      expect(health.ok).toBe(true)
      expect(health.data?.status).toBe('ok')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      try {
        db.close()
      } catch {
        /* ignore */
      }
    }
  })
})

describe('ui-syntax · 模型宽输入 / 检索精排模型（可选）/ 连通诊断', () => {
  const scripts = extractInlineScripts(HTML)
  const allJs = scripts.join('\n')

  it('宽输入样式保留且多通道 OMC 风格折叠表单与诊断卡片齐备', () => {
    expect(HTML).toMatch(/width:\s*100%/)
    expect(HTML).toMatch(/min-width:\s*360px/)
    expect(HTML).toMatch(/font-family\s*:[^;}]*monospace/i)
    const wideRule = /\.tv-model-input-wide[^{]*\{([^}]*)\}/.exec(HTML)
    expect(wideRule, '缺少模型宽输入样式规则').toBeTruthy()
    const ruleBody = wideRule![1]
    expect(ruleBody).toMatch(/width:\s*100%/)
    expect(ruleBody).toMatch(/min-width:\s*360px/)
    expect(ruleBody).toMatch(/font-family\s*:[^;]*monospace/i)
    expect(settingsModelsJs).toContain('model-form-group')
    expect(settingsModelsJs).toContain('model-fb-box')
    expect(settingsModelsJs).toContain('各业务节点思考档位分配表')
    expect(settingsModelsJs).toContain('Gemini 地区限制绕行')
    expect(settingsModelsJs).toContain('同通道')
  })

  it('精排多通道分组、启用开关、保留条数与单通道测试请求齐备，用语一律中文', () => {
    for (const kw of [
      '检索精排模型（可选）',
      '启用检索精排',
      '保留条数',
      '测试全部',
    ]) {
      expect(allJs, `缺少精排文案：${kw}`).toContain(kw)
    }
    expect(allJs).toContain('/api/settings/test-ai')
    expect(allJs).toContain('ST_TARGET_NAMES')
    expect(allJs).toContain('检索精排模型')
  })

  it('连通诊断展示处理 latencyMs / targetUrl / httpStatus / keySource / errorDetail / dim 字段并带中文标签', () => {
    for (const field of ['latencyMs', 'targetUrl', 'httpStatus', 'keySource', 'errorDetail', 'dim']) {
      expect(allJs, `诊断渲染缺少字段处理：${field}`).toContain(field)
    }
    for (const label of [
      '耗时',
      '请求地址',
      '响应状态',
      '密钥来源',
      '向量维度',
      '错误详情',
      '连通成功',
      '连通失败',
    ]) {
      expect(allJs, `诊断卡片缺少中文标签：${label}`).toContain(label)
    }
    // 密钥来源用中文展示而非裸英文
    for (const sourceLabel of ['已保存配置', '复用对话模型', '复用向量模型', '未配置']) {
      expect(allJs, `缺少密钥来源中文文案：${sourceLabel}`).toContain(sourceLabel)
    }
  })

  it('可见文本不出现禁用黑话（含裸 Rerank / Embedding / Vector / RRF / FTS5）', () => {
    const visible = stripNonVisible(HTML)
    const banned = [
      'FTS5',
      'Vector',
      'RRF',
      'Embedding',
      'Rerank',
      'kb_only',
      'ledger_inbox',
      'pages_needing_ocr',
      'ocr_capped',
      'invoiced_unpaid',
      'RBAC',
      'Pre-filtering',
      'Blob',
      'Archive Virtual Path',
    ]
    for (const term of banned) {
      const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
      expect(re.test(visible), `可见文本不应出现黑话：${term}`).toBe(false)
    }
    // 可见中文文案使用「检索精排模型（可选）」「精排」表述
    expect(allJs).not.toMatch(/['"][^'"]*裸\s*Rerank[^'"]*['"]/i)
    for (const [name, code] of [
      ['views/settings-models.ts', settingsModelsJs],
    ] as Array<[string, string]>) {
      expect(() => new vm.Script(code), `${name} 语法错误`).not.toThrow()
      expect(code, `${name} 不应含 import/export`).not.toMatch(/(^|[\n;])\s*(import|export)\s/m)
      expect(code, `${name} 不应含外链`).not.toMatch(/https?:\/\//i)
    }
  })
})

describe('ui-syntax · 通用表格默认最新优先与列头排序', () => {
  it('TV.tableSort 默认最新优先、空值沉底、数值/日期/文本排序与点击切换状态机正确', () => {
    const scripts = extractInlineScripts(HTML)
    const allJs = scripts.join('\n')
    expect(allJs).toContain('TV.tableSort')
    expect(allJs).toContain('data-tsort-table')
    expect(allJs).toContain('tv-th-sort')

    const sandbox: any = { window: {} }
    vm.createContext(sandbox)
    const tsScript = readFileSync(join(process.cwd(), 'src', 'ui', 'kit', 'table-sort.ts'), 'utf8')
    const match = /String\.raw`([\s\S]*)`/.exec(tsScript)
    expect(match).toBeTruthy()
    vm.runInContext(match![1], sandbox)
    const ts = sandbox.window.TV.tableSort
    const rows = [
      { id: 1, name: '乙项目', date: '2025-03-01', amount: '¥50,000' },
      { id: 2, name: '甲项目', date: '', amount: '' },
      { id: 3, name: '丙项目', date: '2026-12-20', amount: '¥1,200,000' },
      { id: 4, name: '丁项目', date: '2026-01-15', amount: '¥80,000' },
    ]
    const spec = {
      name: { type: 'text', get: (r: any) => r.name },
      date: { type: 'date', get: (r: any) => r.date },
      amount: { type: 'num', get: (r: any) => r.amount },
    }
    // 默认按日期降序（最新优先），空值沉底
    expect(ts.sort(rows, 't1', spec, 'date', 'desc').map((r: any) => r.id)).toEqual([3, 4, 1, 2])
    // 默认降序表头首击直接切为升序，空值仍沉底
    ts.toggle('t1', 'date', 'desc')
    expect(ts.sort(rows, 't1', spec, 'date', 'desc').map((r: any) => r.id)).toEqual([1, 4, 3, 2])
    // 切换至金额列：首击降序，次击升序，三次恢复默认日期最新优先
    ts.toggle('t1', 'amount', '')
    expect(ts.sort(rows, 't1', spec, 'date', 'desc').map((r: any) => r.id)).toEqual([3, 4, 1, 2])
    ts.toggle('t1', 'amount', '')
    expect(ts.sort(rows, 't1', spec, 'date', 'desc').map((r: any) => r.id)).toEqual([1, 4, 3, 2])
    ts.toggle('t1', 'amount', '')
    expect(ts.get('t1')).toBeNull()
    expect(ts.sort(rows, 't1', spec, 'date', 'desc').map((r: any) => r.id)).toEqual([3, 4, 1, 2])
    // 默认表头渲染蓝色激活降序符号
    expect(ts.th('t1', 'date', '日期', 'num', 'desc')).toContain('active')
    expect(ts.th('t1', 'date', '日期', 'num', 'desc')).toContain('▼')
  })
})
