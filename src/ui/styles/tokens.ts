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
  --sidebar-w:184px;--sidebar-w-collapsed:48px;--topbar-h:42px;--radius:6px;--radius-sm:4px;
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
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font-sans);font-size:12.5px;line-height:1.45;overflow-x:hidden;-webkit-font-smoothing:antialiased;transition:background 150ms cubic-bezier(0.2,0,0,1),color 150ms cubic-bezier(0.2,0,0,1)}
a{color:var(--primary);text-decoration:none}
a:hover{text-decoration:underline}
button,input,select,textarea{font-family:inherit}
:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
.tv-num,.tv-table td.num{font-variant-numeric:tabular-nums;font-feature-settings:"tnum"}
#app{min-height:100vh;display:flex;flex-direction:column}
/* 顶栏 */
#tv-topbar{position:sticky;top:0;z-index:40;height:var(--topbar-h);display:flex;align-items:center;gap:6px;padding:0 10px;background:var(--card);border-bottom:1px solid var(--border)}
.tv-brand{display:inline-flex;align-items:baseline;gap:5px;font-weight:650;font-size:14px;letter-spacing:-0.01em;white-space:nowrap}
.tv-brand small{font-weight:400;color:var(--muted);margin-left:2px;font-size:11px}
.tv-topbar-spacer{flex:1}
.tv-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid var(--border);background:var(--card);border-radius:var(--radius-sm);color:var(--text);cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-icon-btn:hover{border-color:var(--border-strong);background:var(--surface-2);color:var(--primary)}
#tv-menu-btn{display:none}
/* 布局与侧栏 */
#tv-layout{flex:1;display:flex;min-height:0}
#tv-sidebar{position:sticky;top:var(--topbar-h);z-index:30;height:calc(100vh - var(--topbar-h));overflow-y:auto;width:var(--sidebar-w);flex:0 0 var(--sidebar-w);background:var(--card);border-right:1px solid var(--border);padding:6px 6px;display:flex;flex-direction:column;gap:1px}
.tv-nav-group{margin:0;padding:6px 7px 2px;font-size:10.5px;font-weight:600;letter-spacing:.06em;color:var(--muted)}
.tv-nav-group:first-child{padding-top:2px}
.tv-nav-item{display:flex;align-items:center;gap:7px;padding:5px 8px;border-radius:var(--radius-sm);color:var(--text);font-weight:500;font-size:12.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-nav-item:hover{background:var(--surface-2);text-decoration:none}
.tv-nav-item.active{background:var(--primary-soft);color:var(--primary);font-weight:600}
.tv-nav-item .tv-nav-ico{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 16px;color:currentColor}
.tv-nav-item .tv-nav-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tv-nav-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--red);color:var(--on-primary);font-size:10.5px;font-weight:700;font-variant-numeric:tabular-nums}
.tv-nav-sub{display:flex;align-items:center;gap:5px;padding:4px 8px 4px 28px;border-radius:var(--radius-sm);color:var(--muted);font-size:11.5px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-nav-sub:hover{background:var(--surface-2);color:var(--primary);text-decoration:none}
.tv-sidebar-foot{margin-top:auto;padding-top:6px;border-top:1px solid var(--border)}
#tv-main{flex:1;min-width:0;width:100%;max-width:none;margin:0;padding:6px 8px 10px;overflow-x:hidden}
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
#tv-toast-root{position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:2000;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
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
#tv-preview-overlay{position:fixed;inset:0;z-index:92;display:flex;align-items:center;justify-content:center;padding:10px;background:var(--scrim)}
#tv-preview-overlay>.tv-modal{margin:0;width:min(1280px,96vw);height:92vh;max-height:92vh}
#tv-preview-overlay .tv-modal-body{flex:1;min-height:0;display:flex;flex-direction:column}
.tv-preview-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 12px;border-bottom:1px solid var(--border);background:var(--surface-2)}
.tv-preview-stage{position:relative;flex:1;min-height:360px;overflow:auto;background:var(--surface-2);border-radius:var(--radius-sm);display:flex;align-items:center;justify-content:center}
.tv-preview-img-wrap{position:relative;margin:auto;flex:0 0 auto}
.tv-preview-img-wrap img{position:absolute;left:50%;top:50%;max-width:none;transform-origin:center center;border-radius:2px;box-shadow:var(--shadow-sm)}
.tv-preview-floatbar{position:sticky;bottom:10px;z-index:2;display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border:1px solid var(--border-strong);border-radius:999px;background:var(--card);box-shadow:var(--shadow);margin:8px auto 0}
.tv-preview-dl-icon{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:1px solid var(--border);border-radius:var(--radius-sm);color:var(--muted);background:transparent;cursor:pointer}
.tv-preview-dl-icon:hover{color:var(--primary);border-color:var(--primary);background:var(--primary-soft);text-decoration:none}
.tv-pdf-page-input{width:46px;padding:2px 4px;text-align:center;font-variant-numeric:tabular-nums}
/* 侧栏一键折叠（56px 窄图标栏） */
.tv-sidebar-toggle{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:6px 8px;margin-bottom:6px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);color:var(--muted);font-size:12px;cursor:pointer;transition:all 150ms ease}
.tv-sidebar-toggle:hover{color:var(--primary);border-color:var(--primary)}
#tv-sidebar.collapsed{width:var(--sidebar-w-collapsed);flex:0 0 var(--sidebar-w-collapsed);padding:10px 6px}
#tv-sidebar.collapsed .tv-nav-group,#tv-sidebar.collapsed .tv-nav-label,#tv-sidebar.collapsed .tv-nav-sub span,#tv-sidebar.collapsed .tv-sidebar-toggle span,#tv-sidebar.collapsed #tv-side-user,#tv-sidebar.collapsed #tv-logout-btn .tv-nav-label{display:none}
#tv-sidebar.collapsed .tv-nav-item,#tv-sidebar.collapsed .tv-nav-sub,#tv-sidebar.collapsed #tv-logout-btn{justify-content:center;padding:8px 0;position:relative}
#tv-sidebar.collapsed .tv-nav-badge{position:absolute;top:2px;right:2px;min-width:14px;height:14px;font-size:10px;padding:0 3px}
/* 紧凑工具栏、部门折叠分组、高密度表格与全局拖拽投放层 */
.tv-kb-bar{display:flex;align-items:center;gap:8px;min-height:44px;padding:5px 10px;margin-bottom:8px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);flex-wrap:wrap}
.tv-kb-tip{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;border:1px solid var(--border-strong);color:var(--muted);font-size:12px;font-weight:600;cursor:help;flex:0 0 auto}
.tv-dept-group{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);margin-bottom:8px;overflow:hidden}
.tv-dept-group>summary{display:flex;align-items:center;gap:8px;padding:7px 12px;background:var(--surface-2);cursor:pointer;list-style:none;font-size:13px;font-weight:600;border-bottom:1px solid transparent}
.tv-dept-group[open]>summary{border-bottom-color:var(--border)}
.tv-dept-group>summary::-webkit-details-marker{display:none}
.tv-dept-group-body{padding:8px;display:flex;flex-direction:column;gap:6px}
.tv-table-dense{border-collapse:separate;border-spacing:0}
.tv-table-dense th,.tv-table-dense td{height:30px;padding:3px 7px;font-size:12px;vertical-align:middle;white-space:nowrap}
.tv-table-dense thead th{position:sticky;top:0;z-index:3;height:28px;font-size:11px;background:var(--surface-2);border-bottom:1px solid var(--border-strong)}
.tv-table-dense th.tv-sticky-col,.tv-table-dense td.tv-sticky-col{position:sticky;left:0;z-index:2;background:var(--card);border-right:1px solid var(--border)}
.tv-table-dense thead th.tv-sticky-col{z-index:4;background:var(--surface-2)}
.tv-table-dense tbody tr:hover td.tv-sticky-col{background:var(--surface-2)}
.tv-table-dense td.num,.tv-table-dense th.num{text-align:right;font-family:var(--font-mono);font-variant-numeric:tabular-nums}
.tv-th-sort{cursor:pointer;user-select:none;transition:background 120ms ease,color 120ms ease}
.tv-th-sort:hover{background:var(--primary-soft)!important;color:var(--primary)}
.tv-th-sort.active{color:var(--primary)}
.tv-sort-ind{display:inline-block;margin-left:3px;font-size:9.5px;line-height:1;opacity:.42;vertical-align:middle}
.tv-th-sort:hover .tv-sort-ind,.tv-th-sort.active .tv-sort-ind{opacity:1;color:var(--primary)}
.tv-col-sep{border-left:1px solid var(--border-strong)!important}
.tv-fit-cell{max-width:250px;min-width:130px;white-space:normal;word-break:break-word;line-height:1.25}
.tv-fit-sm{font-size:11px;line-height:1.2;letter-spacing:-0.01em}
.tv-fit-xs{font-size:10.2px;line-height:1.15;letter-spacing:-0.015em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tv-kpi-pill{display:inline-flex;align-items:baseline;gap:4px;padding:1px 7px;border:1px solid var(--border);border-radius:999px;background:var(--surface-2);color:var(--text);font-size:11.5px;cursor:pointer;white-space:nowrap;transition:all 120ms ease}
.tv-kpi-pill:hover{border-color:var(--primary);background:var(--primary-soft)}
.tv-kpi-pill.active{border-color:var(--primary);background:var(--primary-soft);color:var(--primary);box-shadow:0 0 0 1px var(--primary)}
.tv-kpi-pill b{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:12px}
.tv-live-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid var(--border);border-radius:999px;background:var(--green-soft);color:var(--green);font-size:11px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}
.tv-live-dot{width:6px;height:6px;border-radius:999px;background:var(--green);display:inline-block}
.tv-dept-topbar{display:flex;align-items:center;gap:8px;min-height:36px;padding:2px 8px;margin-bottom:6px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);flex-wrap:nowrap;overflow-x:auto}
.tv-dept-brand{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;flex:0 0 auto;font-size:13.5px}
.tv-dept-brand-ico{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:5px;background:var(--primary-soft);color:var(--primary)}
.tv-dept-tabs-inline{display:flex;align-items:center;gap:2px;flex:1;min-width:0;overflow-x:auto;scrollbar-width:thin}
.tv-dept-tabs-inline .tv-tab{padding:5px 9px;font-size:12px;margin-bottom:0;border-bottom-width:2px}
.tv-rpt-tl{display:flex;flex-direction:column;gap:7px;border-left:2px solid var(--border-strong);padding-left:10px;margin:4px 0 8px 4px}
.tv-rpt-tl-item{position:relative;padding:6px 8px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:12px}
.tv-rpt-tl-item::before{content:"";position:absolute;left:-15px;top:10px;width:7px;height:7px;border-radius:999px;background:var(--primary);border:2px solid var(--card)}
.tv-dept-ov-grid{display:grid;gap:8px;padding:8px;grid-template-columns:repeat(auto-fill,minmax(270px,1fr))}
.tv-dept-ov-card{display:flex;flex-direction:column;gap:6px;padding:9px 10px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);transition:border-color 120ms ease}
.tv-dept-ov-card:hover{border-color:var(--primary)}
.tv-dept-ov-metrics{display:flex;gap:5px;flex-wrap:wrap}
.tv-sub-seg{display:inline-flex;gap:2px;padding:2px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-sub-seg button{border:none;background:transparent;color:var(--muted);padding:2px 8px;border-radius:3px;font-size:11.5px;cursor:pointer;white-space:nowrap}
.tv-sub-seg button.active{background:var(--card);color:var(--primary);font-weight:600;box-shadow:var(--shadow-sm)}
.tv-global-drop{position:fixed;inset:0;z-index:110;display:flex;align-items:center;justify-content:center;background:rgba(29,78,216,.14);backdrop-filter:blur(2px);pointer-events:none}
.tv-global-drop-box{padding:26px 38px;border:2px dashed var(--primary);border-radius:14px;background:var(--card);color:var(--primary);font-size:16px;font-weight:650;box-shadow:var(--shadow)}
.tv-doc-row.selected,.tv-space-row.selected{background:var(--primary-soft)!important;border-color:var(--primary)!important}
/* Excel 式多工作表工作簿（合同台账 4 Sheet / ZBJY 私账 3 Sheet） */
.tv-workbook{display:flex;flex-direction:column;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow-sm);min-height:calc(100vh - var(--topbar-h) - 16px);max-height:calc(100vh - var(--topbar-h) - 14px)}
.tv-wb-bar{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-height:36px;padding:3px 8px;border-bottom:1px solid var(--border);background:var(--surface-2)}
.tv-wb-kpis{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:3px 10px;border-bottom:1px solid var(--border);background:var(--card);font-size:11.5px}
.tv-wb-kpi{display:inline-flex;align-items:baseline;gap:4px;white-space:nowrap}
.tv-wb-kpi b{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:12.5px}
.tv-wb-grid{flex:1;min-height:220px;overflow:auto;background:var(--card)}
.tv-wb-sheets{display:flex;align-items:stretch;gap:2px;padding:0 6px;border-top:1px solid var(--border-strong);background:var(--surface-2);overflow-x:auto;flex:0 0 auto}
.tv-wb-tab{border:none;border-top:2px solid transparent;border-right:1px solid var(--border);background:transparent;color:var(--muted);padding:5px 11px;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:all 120ms ease}
.tv-wb-tab:hover{color:var(--text);background:var(--card)}
.tv-wb-tab.active{background:var(--card);color:var(--primary);border-top-color:var(--primary);font-weight:650}
.tv-wb-drawer{width:min(540px,95vw)}
.tv-wb-row-click{cursor:pointer}
.tv-wb-row-click.selected>td{background:var(--primary-soft)!important}
.tv-wb-bar-mini{height:6px;background:var(--border);border-radius:999px;overflow:hidden;min-width:70px}
.tv-wb-bar-mini>span{display:block;height:100%;background:var(--primary)}
/* 设计部：成果树分栏 / 技术问题卡片 / 轻量人员排期甘特表 */
.tv-deliv-split{display:grid;grid-template-columns:210px minmax(0,1fr);gap:10px;align-items:start}
.tv-deliv-tree{background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px;max-height:58vh;overflow:auto;display:flex;flex-direction:column;gap:3px}
.tv-deliv-node{display:flex;align-items:center;gap:6px;padding:4px 8px;border:none;border-radius:5px;background:transparent;color:var(--text);font-size:12.5px;cursor:pointer;text-align:left;width:100%}
.tv-deliv-node:hover{background:var(--card)}.tv-deliv-node.active{background:var(--primary-soft);color:var(--primary);font-weight:600}
.tv-issue-card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);padding:9px 12px;display:flex;flex-direction:column;gap:5px}
.tv-gantt{border:1px solid var(--border);border-radius:var(--radius-sm);overflow:auto;background:var(--card)}
.tv-gantt-head,.tv-gantt-row{display:grid;grid-template-columns:110px minmax(640px,1fr);border-bottom:1px solid var(--border)}
.tv-gantt-head{background:var(--surface-2);font-size:11.5px;color:var(--muted);font-weight:600;position:sticky;top:0;z-index:2}
.tv-gantt-name{padding:7px 10px;border-right:1px solid var(--border);position:sticky;left:0;background:inherit;z-index:1;font-weight:600;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tv-gantt-row>.tv-gantt-name{background:var(--card)}
.tv-gantt-ticks{display:grid;grid-template-columns:repeat(var(--days,30),minmax(0,1fr))}
.tv-gantt-ticks>span{text-align:center;padding:5px 0;border-right:1px solid var(--border);font-variant-numeric:tabular-nums}
.tv-gantt-lane{position:relative;min-height:40px;padding:5px 0;background:repeating-linear-gradient(to right,transparent 0,transparent calc(100%/var(--days,30) - 1px),var(--border) calc(100%/var(--days,30) - 1px),var(--border) calc(100%/var(--days,30)))}
.tv-gantt-bar{position:relative;height:24px;line-height:24px;margin:2px 0;padding:0 8px;border-radius:5px;font-size:11.5px;color:var(--on-primary,#fff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;background:var(--primary);box-shadow:var(--shadow-sm)}
.tv-gantt-bar.busy{background:var(--amber)}.tv-gantt-bar.overload{background:var(--red)}.tv-gantt-bar.done{background:var(--green)}
@media (max-width:768px){.tv-deliv-split{grid-template-columns:1fr}}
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
.tv-badge.amber{background:var(--amber-soft);color:var(--amber)}
.tv-switch{position:relative;display:inline-flex;align-items:center;width:30px;height:17px;flex:0 0 30px;padding:0;border:1px solid var(--border-strong);border-radius:999px;background:var(--surface-2);cursor:pointer;transition:background 150ms ease,border-color 150ms ease}
.tv-switch::after{content:"";width:12px;height:12px;border-radius:999px;background:var(--muted);transform:translateX(2px);transition:transform 150ms ease,background 150ms ease}
.tv-switch.on{background:var(--primary);border-color:var(--primary)}
.tv-switch.on::after{background:#fff;transform:translateX(14px)}
.tv-switch.l3.on{background:var(--green);border-color:var(--green)}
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
