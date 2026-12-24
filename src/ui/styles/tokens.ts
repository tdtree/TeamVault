/**
 * 设计变量与全局骨架样式：双主题令牌、排版、顶栏、侧栏分组、抽屉、弹窗、登录层与移动端断点。
 * 全部本地内联，零外网字体 / 图片 / CDN。
 */
export const tokensCss = String.raw`
:root,[data-theme="light"]{
  color-scheme:light;
  --bg:#F4F6F9;--card:#FFFFFF;--surface-2:#F8FAFC;
  --border:rgba(15,23,42,.10);--border-strong:rgba(15,23,42,.20);
  --primary:#1D4ED8;--primary-hover:#1E40AF;--primary-soft:#EEF2FF;--on-primary:#FFFFFF;
  --text:#0F172A;--muted:#64748B;
  --green:#047857;--green-soft:#ECFDF5;--amber:#B45309;--amber-soft:#FFFBEB;--red:#B91C1C;--red-soft:#FEF2F2;
  --shadow-sm:0 1px 2px rgba(15,23,42,.05),0 1px 1px rgba(15,23,42,.03);--shadow:0 8px 28px rgba(15,23,42,.12);
  --ring:rgba(29,78,216,.30);--scrim:rgba(15,23,42,.42);
  --sidebar-w:228px;--topbar-h:54px;--radius:8px;--radius-sm:6px;
  --font-sans:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
[data-theme="dark"]{
  color-scheme:dark;
  --bg:#0F172A;--card:#1E293B;--surface-2:#162032;
  --border:rgba(148,163,184,.18);--border-strong:rgba(148,163,184,.34);
  --primary:#60A5FA;--primary-hover:#3B82F6;--primary-soft:rgba(59,130,246,.16);--on-primary:#0B1220;
  --text:#F1F5F9;--muted:#A3B3C9;
  --green:#34D399;--green-soft:rgba(16,185,129,.16);--amber:#FBBF24;--amber-soft:rgba(245,158,11,.16);--red:#F87171;--red-soft:rgba(239,68,68,.16);
  --shadow-sm:0 1px 2px rgba(2,6,23,.36),0 0 0 1px rgba(148,163,184,.06);--shadow:0 10px 32px rgba(2,6,23,.52);
  --ring:rgba(96,165,250,.38);--scrim:rgba(2,6,23,.62);
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font-sans);font-size:14px;line-height:1.55;overflow-x:hidden;-webkit-font-smoothing:antialiased;transition:background 150ms cubic-bezier(0.2,0,0,1),color 150ms cubic-bezier(0.2,0,0,1)}
a{color:var(--primary);text-decoration:none}
a:hover{text-decoration:underline}
button,input,select,textarea{font-family:inherit}
:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
.tv-num,.tv-table td.num{font-variant-numeric:tabular-nums;font-feature-settings:"tnum"}
#app{min-height:100vh;display:flex;flex-direction:column}
/* 顶栏 */
#tv-topbar{position:sticky;top:0;z-index:40;height:var(--topbar-h);display:flex;align-items:center;gap:8px;padding:0 16px;background:var(--card);border-bottom:1px solid var(--border)}
.tv-brand{display:inline-flex;align-items:baseline;gap:5px;font-weight:650;font-size:15px;letter-spacing:-0.01em;white-space:nowrap}
.tv-brand small{font-weight:400;color:var(--muted);margin-left:2px;font-size:12px}
.tv-topbar-spacer{flex:1}
.tv-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;padding:0;border:1px solid var(--border);background:var(--card);border-radius:var(--radius-sm);color:var(--text);cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-icon-btn:hover{border-color:var(--border-strong);background:var(--surface-2);color:var(--primary)}
#tv-menu-btn{display:none}
/* 布局与侧栏 */
#tv-layout{flex:1;display:flex;min-height:0}
#tv-sidebar{position:sticky;top:var(--topbar-h);z-index:30;height:calc(100vh - var(--topbar-h));overflow-y:auto;width:var(--sidebar-w);flex:0 0 var(--sidebar-w);background:var(--card);border-right:1px solid var(--border);padding:12px 10px;display:flex;flex-direction:column;gap:2px}
.tv-nav-group{margin:0;padding:10px 9px 4px;font-size:11px;font-weight:600;letter-spacing:.08em;color:var(--muted)}
.tv-nav-group:first-child{padding-top:2px}
.tv-nav-item{display:flex;align-items:center;gap:9px;padding:8px 9px;border-radius:var(--radius-sm);color:var(--text);font-weight:500;font-size:13.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-nav-item:hover{background:var(--surface-2);text-decoration:none}
.tv-nav-item.active{background:var(--primary-soft);color:var(--primary);font-weight:600}
.tv-nav-item .tv-nav-ico{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 18px;color:currentColor}
.tv-nav-item .tv-nav-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tv-nav-badge{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--red);color:var(--on-primary);font-size:11px;font-weight:700;font-variant-numeric:tabular-nums}
.tv-nav-sub{display:flex;align-items:center;gap:6px;padding:6px 9px 6px 36px;border-radius:var(--radius-sm);color:var(--muted);font-size:12.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-nav-sub:hover{background:var(--surface-2);color:var(--primary);text-decoration:none}
.tv-sidebar-foot{margin-top:auto;padding-top:10px;border-top:1px solid var(--border)}
#tv-main{flex:1;min-width:0;width:100%;max-width:1560px;margin:0 auto;padding:18px 20px 28px;overflow-x:hidden}
#tv-sidebar-mask{display:none}
/* 右侧滑出抽屉：引用来源 / 同步进度 / 使用说明 */
.tv-drawer{position:fixed;top:0;right:0;bottom:0;width:390px;max-width:94vw;background:var(--card);border-left:1px solid var(--border);box-shadow:var(--shadow);z-index:60;display:flex;flex-direction:column;transform:translateX(100%);transition:transform 150ms cubic-bezier(0.2,0,0,1);visibility:hidden}
.tv-drawer.open{transform:translateX(0);visibility:visible}
.tv-drawer-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border)}
.tv-drawer-body{flex:1;overflow-y:auto;padding:14px}
/* 居中弹窗 */
#tv-modal-root{position:fixed;inset:0;z-index:80;display:none}
#tv-modal-root.open{display:block}
.tv-modal-mask{position:absolute;inset:0;background:var(--scrim)}
.tv-modal{position:relative;margin:6vh auto 0;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);width:min(560px,94vw);max-height:86vh;display:flex;flex-direction:column;z-index:1}
.tv-modal-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border)}
.tv-modal-title{font-weight:700;flex:1}
.tv-modal-body{padding:14px;overflow-y:auto}
.tv-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--border)}
/* 轻提示与登录层 */
#tv-toast-root{position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:100;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
#tv-login-root{position:fixed;inset:0;background:var(--bg);z-index:120;display:none;align-items:center;justify-content:center;padding:16px}
#tv-login-root.open{display:flex}
.tv-login-card{width:min(380px,96vw);background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:26px}
/* V6：成员部门权限分段 / 弹窗文件管理器 / 叠加预览 / 极速搜索 / 到期预警 */
.tv-role-seg{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.tv-role-opt{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:8px 10px;border:1px solid var(--border-strong);border-radius:var(--radius-sm);background:var(--card);color:var(--text);cursor:pointer;text-align:left;font-size:12.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-role-opt:hover{border-color:var(--primary);background:var(--surface-2)}
.tv-role-opt.active{border-color:var(--primary);background:var(--primary-soft);color:var(--primary);font-weight:600;box-shadow:var(--shadow-sm)}
.tv-explorer-modal{width:min(1040px,95vw);max-height:84vh}
.tv-explorer-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--border);background:var(--surface-2)}
.tv-explorer-crumbs{flex:1;min-width:150px;display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:12.5px;color:var(--muted)}
.tv-explorer-grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));padding:12px 14px;overflow-y:auto}
.tv-explorer-card{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-width:0;padding:10px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--card);color:var(--text);cursor:pointer;text-align:left;font-size:12.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-explorer-card:hover{border-color:var(--border-strong);background:var(--surface-2)}
.tv-explorer-row{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 10px;border:1px solid transparent;border-radius:var(--radius-sm);color:var(--text);cursor:pointer;font-size:13px}
.tv-explorer-row:hover{border-color:var(--border);background:var(--surface-2)}
.tv-explorer-row.selected,.tv-explorer-card.selected{border-color:var(--primary);background:var(--primary-soft)}
#tv-preview-overlay{position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;padding:12px;background:var(--scrim)}
#tv-preview-overlay>.tv-modal{margin:0;width:min(1040px,95vw);max-height:90vh}
.tv-preview-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--border);background:var(--surface-2)}
.tv-sheet-tabs{display:flex;gap:4px;overflow-x:auto;padding:6px 0 0;border-bottom:1px solid var(--border)}
.tv-sheet-tab{border:none;background:transparent;padding:6px 12px;margin-bottom:-1px;border-bottom:2px solid transparent;color:var(--muted);font-size:12.5px;cursor:pointer;white-space:nowrap}
.tv-sheet-tab:hover{color:var(--text)}
.tv-sheet-tab.active{color:var(--primary);border-bottom-color:var(--primary);font-weight:600}
.tv-md-body{font-size:13.5px;line-height:1.75;word-break:break-word}
.tv-md-body h1,.tv-md-body h2,.tv-md-body h3{margin:12px 0 6px;line-height:1.4}
.tv-md-body h1{font-size:19px}.tv-md-body h2{font-size:16px}.tv-md-body h3{font-size:14px}
.tv-md-body p{margin:6px 0}
.tv-md-body ul,.tv-md-body ol{margin:6px 0;padding-left:20px}
.tv-md-body code{padding:1px 4px;border:1px solid var(--border);border-radius:4px;background:var(--surface-2);font-family:var(--font-mono);font-size:12px}
.tv-md-body pre{padding:10px 12px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);overflow:auto}
.tv-md-body pre code{padding:0;border:none;background:transparent}
.tv-md-body table{width:100%;border-collapse:collapse;font-size:12.5px}
.tv-md-body th,.tv-md-body td{padding:5px 8px;border-bottom:1px solid var(--border);text-align:left}
.tv-md-body blockquote{margin:6px 0;padding:4px 10px;border-left:3px solid var(--primary);background:var(--primary-soft);border-radius:0 6px 6px 0}
.tv-zip-tree{display:flex;flex-direction:column;gap:4px;max-height:56vh;overflow:auto;font-size:13px}
.tv-zip-tree .tv-tree-item{padding:5px 8px;font-size:12.5px}
.tv-search-mode{display:inline-flex;gap:2px;padding:2px;background:var(--surface-2);border:1px solid var(--border);border-radius:999px}
.tv-search-mode button,.tv-search-mode .tv-search-mode-btn{border:none;background:transparent;color:var(--muted);border-radius:999px;padding:3px 10px;font-size:12px;cursor:pointer;white-space:nowrap}
.tv-search-mode .active{background:var(--card);color:var(--primary);font-weight:600;box-shadow:var(--shadow-sm)}
.tv-search-meta{flex:0 0 auto;font-size:11.5px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.tv-search-hint{padding:5px 12px 7px;border-bottom:1px solid var(--border);background:var(--surface-2);font-size:11.5px;line-height:1.5;color:var(--muted)}
.tv-alert-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.tv-alert-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tv-alert-table{font-size:12.5px}
.tv-alert-cal-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;width:100%;table-layout:fixed}
.tv-alert-cal-grid>*{min-width:0;overflow:hidden;text-overflow:ellipsis}
@media (prefers-reduced-motion:reduce){
  body,.tv-nav-item,.tv-btn,.tv-input,.tv-composer,.tv-drawer,.tv-role-opt,.tv-explorer-card,.tv-search-item{transition:none!important;animation:none!important}
}
@media (max-width:768px){
  #tv-menu-btn{display:inline-flex}
  #tv-sidebar{position:fixed;top:var(--topbar-h);bottom:0;left:0;z-index:50;transform:translateX(-100%);transition:transform 150ms cubic-bezier(0.2,0,0,1);min-height:0;overflow-y:auto;box-shadow:var(--shadow)}
  #tv-sidebar.open{transform:translateX(0)}
  #tv-sidebar-mask.show{display:block;position:fixed;inset:var(--topbar-h) 0 0 0;background:var(--scrim);z-index:45}
  #tv-main{padding:12px 12px 22px}
  .tv-brand small{display:none}
  .tv-role-seg{grid-template-columns:repeat(2,minmax(0,1fr))}
  .tv-explorer-grid{grid-template-columns:repeat(auto-fill,minmax(120px,1fr));padding:10px}
  .tv-alert-cal-grid{gap:2px;font-size:11px}
}
`
