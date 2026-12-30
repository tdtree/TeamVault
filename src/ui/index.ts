/**
 * 服务端内联拼装入口：把样式、底座、图标、主题、抽屉与各视图的浏览器 JS 拼成单页 HTML。
 * http.ts 动态 import 本模块并调用 renderAppHtml() 返回完整页面。
 */
import { tokensCss } from './styles/tokens.js'
import { componentsCss } from './styles/components.js'
import { coreJs } from './kit/core.js'
import { formatJs } from './kit/format.js'
import { tableSortJs } from './kit/table-sort.js'
import { registerAuthJs } from './kit/register-auth.js'
import { iconsJs } from './kit/icons.js'
import { themeNoFoucScript, themeToggleJs } from './kit/theme-toggle.js'
import { viewAsJs } from './kit/view-as.js'
import { drawerJs } from './kit/drawer.js'
import { citationJs } from './kit/citation.js'
import { helpDrawerJs } from './kit/help-drawer.js'
import { searchModalJs } from './kit/search-modal.js'
import { filePreviewExtJs } from './kit/file-preview-ext.js'
import { filePreviewJs } from './kit/file-preview.js'
import { fileLevelJs } from './kit/file-level.js'
import { ragCleanupModalJs } from './kit/rag-cleanup-modal.js'
import { draftBatchModalJs } from './kit/draft-batch-modal.js'
import { issuesBatchModalJs } from './kit/issues-batch-modal.js'
import { fileExplorerJs } from './kit/file-explorer.js'
import { homeViewJs } from './views/home.js'
import { alertsViewJs } from './views/alerts.js'
import { reportsViewJs } from './views/reports.js'
import { projectTreeLinkJs } from './views/project-tree-link.js'
import { projectTreeJs } from './views/project-tree.js'
import { deptViewJs } from './views/dept.js'
import { contractsViewJs } from './views/contracts.js'
import { ledgerViewJs } from './views/ledger.js'
import { kbViewJs } from './views/kb.js'
import { settingsViewJs } from './views/settings.js'

const bootJs = String.raw`
(function(){
  function boot(){
    if(window.TV && typeof window.TV.start === 'function') window.TV.start();
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
`

const MENU_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>'
const SEARCH_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.2 16.2 21 21"/></svg>'

const BODY_HTML = String.raw`<body>
<div id="app">
  <header id="tv-topbar">
    <button type="button" id="tv-menu-btn" class="tv-icon-btn" aria-label="打开导航">` + MENU_SVG + String.raw`</button>
    <div class="tv-brand"><img src="/assets/logo-icon.png" alt="TeamVault" class="tv-brand-logo"><span>TeamVault</span><small>企业私有知识库与智能业务台账</small></div>
    <span class="tv-topbar-spacer"></span>
    <button type="button" id="tv-search-btn" class="tv-capsule tv-search-btn" aria-label="搜索 Ctrl+K" title="搜索 Ctrl+K">` + SEARCH_SVG + String.raw`<span>搜索 Ctrl+K</span></button>
    <button type="button" id="tv-progress-capsule" class="tv-capsule">索引状态</button>
    <button type="button" id="tv-help-btn" class="tv-capsule tv-help-btn" aria-label="打开使用说明">? <span class="tv-help-btn-label">帮助</span></button>
    <span id="tv-view-as-slot" class="tv-view-as-slot" hidden></span>
    <button type="button" id="tv-theme-btn" class="tv-icon-btn" aria-label="切换外观" title="切换外观"></button>
    <span id="tv-user-chip" class="tv-muted"></span>
  </header>
  <div id="tv-view-as-banner" hidden></div>
  <div id="tv-layout">
    <aside id="tv-sidebar"></aside>
    <div id="tv-sidebar-mask"></div>
    <main id="tv-main"></main>
  </div>
</div>
<div id="tv-toast-root"></div>
<div id="tv-modal-root"></div>
<aside id="tv-citation-drawer" class="tv-drawer" hidden>
  <div class="tv-drawer-head">
    <b style="flex:1">引用来源与原件</b>
    <button type="button" class="tv-btn tv-btn-ghost" id="tv-citation-close">关闭</button>
  </div>
  <div class="tv-drawer-body" id="tv-citation-body">
    <p class="tv-muted">在回答里点击引用编号，即可查看原文片段与原件附件。</p>
  </div>
</aside>
<aside id="tv-progress-drawer" class="tv-drawer" hidden>
  <div class="tv-drawer-head">
    <b style="flex:1">资料同步与识字进度</b>
    <button type="button" class="tv-btn tv-btn-ghost" id="tv-progress-refresh">刷新</button>
    <button type="button" class="tv-btn tv-btn-ghost" id="tv-progress-close">关闭</button>
  </div>
  <div class="tv-drawer-body" id="tv-progress-body">
    <p class="tv-muted">正在准备同步进度…</p>
  </div>
</aside>
<div id="tv-login-root"></div>
<aside id="tv-help-drawer" class="tv-drawer tv-help-drawer" hidden aria-label="使用说明">
  <div class="tv-drawer-head">
    <b style="flex:1">使用说明</b>
    <button type="button" class="tv-btn tv-btn-ghost" id="tv-help-close">关闭</button>
  </div>
  <div class="tv-drawer-body tv-help-body" id="tv-help-body">
    <p class="tv-muted">正在加载使用说明…</p>
  </div>
</aside>
<div id="tv-help-mask" class="tv-help-mask" hidden></div>`

const STATIC_APP_HTML = (() => {
  const rawJs = [
    coreJs,
    formatJs,
    tableSortJs,
    registerAuthJs,
    iconsJs,
    themeToggleJs,
    viewAsJs,
    drawerJs,
    citationJs,
    helpDrawerJs,
    filePreviewExtJs,
    filePreviewJs,
    fileLevelJs,
    ragCleanupModalJs,
    draftBatchModalJs,
    issuesBatchModalJs,
    fileExplorerJs,
    searchModalJs,
    homeViewJs,
    alertsViewJs,
    projectTreeLinkJs,
    projectTreeJs,
    reportsViewJs,
    deptViewJs,
    contractsViewJs,
    ledgerViewJs,
    kbViewJs,
    settingsViewJs,
    bootJs,
  ].join('\n;\n')
  // 防止脚本正文中偶发闭合标签或模板插值破坏单页内联（当前源码已规避，此处兜底）
  const safeJs = rawJs.split('<' + '/script').join('<' + '\\/script')
  const css = tokensCss + '\n' + componentsCss
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<title>TeamVault 企业私有知识库与智能业务台账</title>',
    '<link rel="icon" type="image/png" href="/assets/logo-icon.png">',
    '<script>',
    themeNoFoucScript,
    '</script>',
    '<style>',
    css,
    '</style>',
    '</head>',
    BODY_HTML,
    '<script>',
    safeJs,
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
})()

export function renderAppHtml(): string {
  return STATIC_APP_HTML
}

export default renderAppHtml
