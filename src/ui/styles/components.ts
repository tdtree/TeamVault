/**
 * 复用组件样式：卡片 / 按钮 / 表单 / 表格 / 徽标 / 首页画布 / 部门板块 / 多通道设置 / 诊断 / 帮助。
 * 一律使用语义令牌，浅色与深色主题共用一套规则；视图里只使用这些约定类名。
 */
export const componentsCss = String.raw`
.tv-card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:9px 11px;box-shadow:var(--shadow-sm)}
.tv-brand{display:inline-flex;align-items:center;gap:6px}
.tv-brand-logo{width:22px;height:22px;border-radius:6px;object-fit:cover;flex-shrink:0;display:block}
.tv-section-title{font-weight:650;font-size:15px;margin:0 0 8px}
.tv-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tv-grid{display:grid;gap:12px}
.tv-muted{color:var(--muted);font-size:12.5px}
.tv-error{color:var(--red);font-size:13px}
.tv-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;border:1px solid var(--border-strong);background:var(--card);color:var(--text);border-radius:var(--radius-sm);padding:4px 10px;font-size:12.5px;cursor:pointer;line-height:1.35;white-space:nowrap;text-decoration:none;vertical-align:middle;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-btn:hover{background:var(--surface-2);border-color:var(--primary);color:var(--primary);box-shadow:var(--shadow-sm);text-decoration:none}
.tv-btn:disabled{opacity:.55;cursor:not-allowed}
.tv-btn svg{flex:0 0 auto}
.tv-btn-primary{background:var(--primary);border-color:var(--primary);color:var(--on-primary);font-weight:600}
.tv-btn-primary:hover{background:var(--primary-hover);border-color:var(--primary-hover);color:var(--on-primary)}
.tv-btn-ghost{background:var(--card);border-color:var(--border-strong);color:var(--text)}
.tv-btn-ghost:hover{background:var(--primary-soft);border-color:var(--primary);color:var(--primary)}
.tv-btn-ghost.active{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
.tv-btn-danger{background:var(--red-soft);border-color:var(--red);color:var(--red);font-weight:600}
.tv-btn-danger:hover{background:var(--red);border-color:var(--red);color:var(--on-primary)}
.tv-btn-sm{padding:2px 7px;font-size:11.5px;border-radius:4px}
.tv-input,.tv-textarea,.tv-select{border:1px solid var(--border-strong);border-radius:var(--radius-sm);padding:3px 7px;font-size:12px;line-height:1.4;background:var(--card);color:var(--text);font-family:inherit;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-input:focus,.tv-textarea:focus,.tv-select:focus{outline:2px solid var(--ring);border-color:var(--primary)}
.tv-input::placeholder,.tv-textarea::placeholder{color:var(--muted)}
.tv-textarea{resize:vertical;min-height:64px}
.tv-table{width:100%;border-collapse:collapse;font-size:12px}
.tv-table th,.tv-table td{padding:4px 6px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
.tv-table th{background:var(--surface-2);font-weight:600;white-space:nowrap;color:var(--muted);font-size:11px}
.tv-table tbody tr:hover{background:var(--surface-2)}
.tv-badge{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:999px;font-size:11px;background:var(--surface-2);color:var(--muted);white-space:nowrap}
.tv-badge.green{background:var(--green-soft);color:var(--green)}
.tv-badge.amber{background:var(--amber-soft);color:var(--amber)}
.tv-badge.red{background:var(--red-soft);color:var(--red)}
.tv-badge.blue{background:var(--primary-soft);color:var(--primary)}
.tv-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border);background:var(--card);border-radius:999px;padding:4px 11px;font-size:12.5px;cursor:pointer;color:var(--text);transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-chip:hover{border-color:var(--primary);color:var(--primary)}
.tv-chip.active{background:var(--primary-soft);border-color:var(--primary);color:var(--primary);font-weight:600}
.tv-tabs{display:flex;gap:4px;border-bottom:1px solid var(--border);flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin;-webkit-overflow-scrolling:touch}
.tv-tab{border:none;background:transparent;padding:8px 14px;font-size:14px;cursor:pointer;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap;flex:0 0 auto;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-tab:hover{color:var(--text)}
.tv-tab.active{color:var(--primary);border-bottom-color:var(--primary);font-weight:600}
.tv-progress{height:8px;background:var(--border);border-radius:999px;overflow:hidden}
.tv-progress .paid{background:var(--primary);height:100%}
.tv-progress .invoiced{background:var(--primary-soft);height:100%}
.tv-list{display:flex;flex-direction:column;gap:8px}
.tv-toast{pointer-events:auto;background:var(--text);color:var(--bg);border-radius:10px;padding:9px 14px;font-size:13px;box-shadow:var(--shadow);max-width:82vw}
.tv-toast.ok{background:var(--green);color:var(--on-primary)}
.tv-toast.warn{background:var(--amber);color:var(--on-primary)}
.tv-toast.err{background:var(--red);color:var(--on-primary)}
.tv-capsule{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border);background:var(--card);border-radius:999px;padding:3px 9px;height:28px;font-size:12px;cursor:pointer;color:var(--text);white-space:nowrap;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-capsule:hover{border-color:var(--primary);color:var(--primary)}
.tv-capsule.scanning{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
.tv-mini-bar{height:8px;border-radius:999px;background:var(--border);overflow:hidden}
.tv-mini-bar>span{display:block;height:100%;background:var(--primary)}
.tv-drawer-section{margin-bottom:14px}
.tv-drawer-section h4{margin:0 0 6px;font-size:13px}
.tv-cite-hl{background:var(--amber-soft);color:var(--amber);padding:0 2px;border-radius:3px}
/* 首页：一体化工作画布（会话栏 + 对话区，仅 1px 分隔线） */
.tv-home-wrap{display:flex;flex-direction:column;gap:10px}
.tv-home-alerts:empty{display:none}
.tv-home-shell{display:grid;grid-template-columns:210px minmax(0,1fr);height:calc(100vh - var(--topbar-h) - 24px);min-height:500px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow-sm);overflow:hidden}
.tv-home-rail{border-right:1px solid var(--border);display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--card)}
.tv-rail-head{display:flex;align-items:center;gap:8px;padding:12px 12px 6px}
.tv-rail-title{flex:1;font-size:11.5px;font-weight:600;letter-spacing:.08em;color:var(--muted)}
.tv-rail-list{flex:1;overflow-y:auto;padding:0 8px 12px;display:flex;flex-direction:column;gap:2px}
.tv-home-pane{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--card)}
.tv-pane-head{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--border)}
.tv-pane-body{flex:1;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px;min-height:0}
.tv-flow{display:flex;flex-direction:column;gap:12px}
/* 欢迎态：居中克制的起始画面 */
.tv-home-welcome{flex:1;display:flex;align-items:center;justify-content:center;padding:0 0 6px}
.tv-hero{width:100%;max-width:600px;display:flex;flex-direction:column;align-items:center;gap:11px;text-align:center}
.tv-hero-logo{width:52px;height:52px;border-radius:14px;box-shadow:var(--shadow-sm);display:block}
.tv-hero-title{margin:0;font-size:21px;font-weight:650;letter-spacing:-0.01em}
.tv-hero-sub{margin:0;color:var(--muted);font-size:13px;max-width:470px;line-height:1.7}
.tv-seg{display:inline-flex;padding:3px;gap:3px;background:var(--surface-2);border:1px solid var(--border);border-radius:999px}
.tv-seg-btn{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;color:var(--muted);border-radius:999px;padding:6px 14px;font-size:13px;font-weight:500;cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-seg-btn:hover{color:var(--text)}
.tv-seg-btn.active{background:var(--card);color:var(--primary);font-weight:600;box-shadow:var(--shadow-sm)}
.tv-hero-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:center}
.tv-dept-pill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--border);background:var(--surface-2);border-radius:999px;padding:4px 11px;color:var(--text);font-size:12.5px}
.tv-dept-pill select{border:none;background:transparent;color:inherit;font-size:12.5px;cursor:pointer;max-width:180px}
.tv-dept-pill select:focus{outline:none}
.tv-check{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted);cursor:pointer}
.tv-hero-chips{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;width:100%}
.tv-prompt-chip{display:flex;align-items:center;gap:8px;border:1px solid var(--border);background:var(--card);border-radius:var(--radius-sm);padding:9px 12px;font-size:13px;color:var(--text);cursor:pointer;text-align:left;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-prompt-chip:hover{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
.tv-prompt-chip svg{flex:0 0 auto;color:var(--muted)}
.tv-prompt-chip:hover svg{color:var(--primary)}
/* 悬浮输入台 */
.tv-composer{margin:0 16px 16px;padding:10px 12px 8px;background:var(--card);border:1px solid var(--border-strong);border-radius:14px;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:8px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-composer.is-dragover{border-color:var(--primary);box-shadow:0 0 0 3px var(--primary-soft),var(--shadow)}
.tv-composer-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tv-composer-tag{display:inline-flex;align-items:center;gap:5px;border-radius:999px;background:var(--primary-soft);color:var(--primary);padding:2px 9px;font-size:11.5px;font-weight:600}
.tv-composer-row{display:flex;align-items:flex-end;gap:8px}
.tv-composer-ico{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;flex:0 0 34px;border-radius:var(--radius-sm);border:1px solid var(--border);color:var(--muted);cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-composer-ico:hover{color:var(--primary);border-color:var(--primary);background:var(--primary-soft)}
.tv-composer-input{flex:1;min-width:0;border:none;background:transparent;color:var(--text);font-size:14px;line-height:1.6;resize:none;outline:none;padding:7px 2px;max-height:180px}
.tv-composer-send{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:0 0 36px;border-radius:10px;border:1px solid var(--primary);background:var(--primary);color:var(--on-primary);cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-composer-send:hover{background:var(--primary-hover);border-color:var(--primary-hover)}
.tv-composer-send:disabled{opacity:.6;cursor:not-allowed}
.tv-composer-foot{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted)}
.tv-attach-row{display:flex;gap:6px;flex-wrap:wrap}
.tv-attach-row:empty{display:none}
.tv-pulse-dot{width:8px;height:8px;border-radius:999px;background:var(--primary);display:inline-block;animation:tvPulse 1.1s ease-in-out infinite}
@keyframes tvPulse{0%,100%{opacity:.35;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}
/* 对话气泡与结构化卡片 */
.tv-msg{max-width:86%;padding:10px 12px;border-radius:12px;font-size:13.5px;line-height:1.65;word-break:break-word}
.tv-msg-user{align-self:flex-end;background:var(--primary);color:var(--on-primary);border-bottom-right-radius:4px}
.tv-msg-ai{align-self:flex-start;width:100%;max-width:100%;background:var(--surface-2);border:1px solid var(--border)}
.tv-msg-status:empty,.tv-msg-draft:empty,.tv-msg-cites:empty,.tv-msg-cards:empty,.tv-msg-acts:empty{display:none}
.tv-chat-card{margin-top:8px;padding:10px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-draft-fields{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin:8px 0}
.tv-flex-box{margin:8px 0;padding:8px 10px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm)}.tv-li-sm{min-width:0;text-align:right}
.tv-li-row{display:grid;grid-template-columns:minmax(130px,2fr) 64px 56px 76px 76px minmax(110px,1.5fr) auto;gap:5px;align-items:center}
.tv-kv-row{display:grid;grid-template-columns:minmax(120px,1fr) minmax(160px,2fr) auto;gap:5px;align-items:center}@media (max-width:720px){.tv-li-row,.tv-kv-row{grid-template-columns:1fr 1fr}}
/* 部门记忆 Diff 卡片 */
.tv-diff-box{display:flex;flex-direction:column;margin-top:8px;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;font-family:var(--font-mono);font-size:12px;max-height:300px;overflow-y:auto}
.tv-diff-line{display:flex;gap:8px;padding:3px 10px;line-height:1.55;white-space:pre-wrap;word-break:break-word}
.tv-diff-sign{flex:0 0 10px;font-weight:700}
.tv-diff-add{background:var(--green-soft);color:var(--green)}
.tv-diff-del{background:var(--red-soft);color:var(--red)}
.tv-diff-same{background:var(--surface-2);color:var(--muted)}
/* 会话列表（扁平化，无嵌套边框） */
.tv-session-item{display:flex;align-items:center;gap:6px;padding:7px 9px;border-radius:var(--radius-sm);cursor:pointer;color:var(--text);font-size:13px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-session-item:hover{background:var(--surface-2)}
.tv-session-item.active{background:var(--primary-soft);color:var(--primary);font-weight:600}
.tv-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tv-session-del{display:inline-flex;align-items:center;justify-content:center;border:none;background:transparent;color:var(--muted);cursor:pointer;padding:2px;border-radius:6px;opacity:0;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-session-item:hover .tv-session-del,.tv-session-del:focus-visible{opacity:1}
.tv-session-del:hover{color:var(--red);background:var(--red-soft)}
@media (hover:none){.tv-session-del{opacity:1}}
/* 部门板块与到期预警（Wave 3B 视图共用） */
.tv-dept-tabs{display:flex;gap:4px;overflow-x:auto;padding:4px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-dept-tab{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;color:var(--muted);border-radius:6px;padding:6px 12px;font-size:13px;cursor:pointer;white-space:nowrap;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-dept-tab:hover{color:var(--text)}
.tv-dept-tab.active{background:var(--card);color:var(--primary);font-weight:600;box-shadow:var(--shadow-sm)}
.tv-plugin-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-alert-grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}
.tv-alert-kpi{display:flex;flex-direction:column;gap:2px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px;cursor:pointer;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.tv-alert-kpi:hover{border-color:var(--border-strong);box-shadow:var(--shadow-sm)}
.tv-alert-kpi b{font-size:22px;font-weight:650;letter-spacing:-0.01em;font-variant-numeric:tabular-nums}
.tv-alert-kpi.is-warn b{color:var(--amber)}
.tv-alert-kpi.is-danger b{color:var(--red)}
.tv-alert-kpi span{font-size:12px;color:var(--muted)}
/* OMC 风格多通道模型设置：分组 / 折叠行 / 能力标签 / 降级队列 / URL 帮助 */
.model-topbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.model-reindex-tip{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;margin:6px 0 8px;border:1px solid var(--amber);border-radius:var(--radius-sm);background:var(--amber-soft);color:var(--amber);font-size:12.5px}
.model-reindex-tip[hidden]{display:none}
.model-reindex-btn{border-color:var(--amber);color:var(--amber);background:var(--card)}
.model-form-group{display:flex;flex-direction:column;gap:8px;padding:12px;margin-bottom:12px;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius)}
.model-form-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.model-form-head b{font-size:13.5px}
.model-group-hint{flex:1;min-width:160px}
.model-row{background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px 12px;transition:all 150ms cubic-bezier(0.2,0,0,1)}
.model-row[open]{border-color:var(--border-strong);box-shadow:var(--shadow-sm)}
.model-row-sum{display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;list-style:none;font-size:13px}
.model-row-sum::-webkit-details-marker,.model-fold>summary::-webkit-details-marker{display:none}
.model-fold-tri{width:0;height:0;flex:0 0 auto;border-left:5px solid var(--muted);border-top:4px solid transparent;border-bottom:4px solid transparent;transition:transform 150ms ease}
.model-row[open]>.model-row-sum .model-fold-tri{transform:rotate(90deg)}
.model-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--surface-2);color:var(--muted);white-space:nowrap}
.model-badge.is-main{background:var(--primary-soft);color:var(--primary)}
.model-row-title{min-width:0;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:var(--text)}
.model-chip{display:inline-flex;align-items:center;padding:1px 7px;border:1px solid var(--border);border-radius:999px;background:var(--surface-2);color:var(--muted);font-size:11px;white-space:nowrap}
.model-enable{display:inline-flex;align-items:center;gap:4px;margin-left:auto;font-size:12px;color:var(--muted);cursor:pointer;white-space:nowrap}
.model-row-body{padding-top:10px;margin-top:8px;border-top:1px solid var(--border)}
.model-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 10px}
.model-form-grid .tv-model-row{min-width:0}
.model-form-grid .tv-model-row .tv-input,.model-form-grid .tv-select{width:100%;box-sizing:border-box}
.model-form-grid input[data-mpf="endpointUrl"]{min-width:0}
.model-hint{grid-column:1/-1;font-size:11.5px;line-height:1.5}
.model-inline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.model-inline .tv-input,.model-inline .tv-select{flex:1;min-width:120px;width:auto;box-sizing:border-box}
.model-topn{flex:0 0 auto}
.model-topn input{width:78px;flex:0 0 78px}
.model-gb-proxy{flex:1;min-width:180px}
.model-check{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;color:var(--text);cursor:pointer;white-space:nowrap}
.model-check-wrap{display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;padding-bottom:2px}
.model-fb-box{display:flex;flex-direction:column;gap:6px;margin-top:8px;padding:8px 10px;border:1px dashed var(--border);border-radius:var(--radius-sm);background:var(--surface-2)}
.model-fb-head{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--muted)}
.model-fb-head b{color:var(--text)}
.model-fb-list{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.model-fb-item{display:inline-flex;align-items:center;gap:4px;padding:2px 5px;border:1px solid var(--border);border-radius:999px;background:var(--card)}
.model-fb-add{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.model-fb-add .tv-input{flex:1;min-width:130px;max-width:240px}
.model-row-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px}
.model-test-result{margin-top:8px}
.model-url-help{margin-top:10px;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);color:var(--muted);font-size:12.5px}
.model-url-help summary{cursor:pointer;color:var(--text);font-weight:600}
.model-url-help ul{margin:6px 0 0;padding-left:18px;line-height:1.7}
.model-url-help li{font-family:var(--font-mono);font-size:12px;word-break:break-all}
.tv-user-space-borrow{margin-top:8px;padding:6px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2)}
.tv-user-space-borrow summary{cursor:pointer;font-size:12.5px;color:var(--muted);font-weight:600}
/* 目录树浏览（文件夹与文件行） */
.tv-tree-crumbs{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-bottom:8px;font-size:12.5px;color:var(--muted)}
.tv-tree-crumb{border:none;background:transparent;color:var(--primary);cursor:pointer;padding:2px 5px;border-radius:4px;font-size:12.5px}
.tv-tree-crumb:hover{background:var(--primary-soft)}
.tv-tree-list{display:flex;flex-direction:column;gap:4px}
.tv-tree-item{display:flex;align-items:center;gap:8px;padding:7px 9px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--card);color:var(--text);cursor:pointer;font-size:13px}
.tv-tree-item:hover{border-color:var(--border-strong);background:var(--surface-2)}
.tv-tree-folder{color:var(--primary);display:inline-flex;flex:0 0 auto}
.tv-tree-file{color:var(--muted);display:inline-flex;flex:0 0 auto}
.tv-tree-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tv-tree-meta{font-size:12px;color:var(--muted);white-space:nowrap}
.tv-tree-empty{padding:12px;color:var(--muted);font-size:13px;text-align:center}
/* Ctrl+K 全局搜索弹窗 */
.tv-search-mask{position:fixed;inset:0;z-index:60;display:flex;align-items:flex-start;justify-content:center;padding-top:12vh;background:var(--scrim)}
.tv-search-modal{display:flex;flex-direction:column;width:min(680px,94vw);max-height:74vh;overflow:hidden;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow)}
.tv-search-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border)}
.tv-search-input{flex:1;min-width:0;padding:4px 2px;border:none;background:transparent;color:var(--text);font-size:15px;outline:none}
.tv-search-list{flex:1;display:flex;flex-direction:column;gap:4px;overflow-y:auto;padding:8px}
.tv-search-group{padding:6px 6px 2px;font-size:11.5px;font-weight:600;letter-spacing:.04em;color:var(--muted)}
.tv-search-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid transparent;border-radius:var(--radius-sm);color:var(--text);font-size:13px;cursor:pointer}
.tv-search-item:hover{background:var(--surface-2);border-color:var(--border)}
.tv-search-item.active{background:var(--primary-soft);border-color:var(--primary);color:var(--primary);font-weight:600}
.tv-search-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tv-search-sub{font-size:12px;color:var(--muted)}
.tv-search-empty{padding:18px;text-align:center;color:var(--muted);font-size:13px}
.tv-search-foot{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
/* 原件预览查看器（PDF / 图片 / 表格 / 文本 / 二进制） */
.tv-preview-wrap{display:flex;flex-direction:column;gap:10px}
.tv-preview-frame{width:100%;height:72vh;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2)}
.tv-preview-img{display:block;max-width:100%;max-height:72vh;margin:0 auto;border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-preview-table-wrap{max-height:68vh;overflow:auto;border:1px solid var(--border);border-radius:var(--radius-sm)}
.tv-preview-table{width:100%;border-collapse:collapse;font-size:12.5px}
.tv-preview-table th,.tv-preview-table td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap}
.tv-preview-table th{position:sticky;top:0;background:var(--surface-2);color:var(--muted)}
.tv-preview-pre{margin:0;padding:12px;max-height:68vh;overflow:auto;background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);white-space:pre-wrap;word-break:break-word;font-family:var(--font-mono);font-size:12.5px;line-height:1.65}
.tv-preview-info{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2)}
.tv-preview-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
/* 帮助入口与使用说明抽屉 */
.tv-help-mask{position:fixed;inset:0;background:var(--scrim);z-index:55}
.tv-help-drawer{width:min(460px,94vw)}
.tv-help-body{font-size:13px;line-height:1.7}
.tv-help-body h1{font-size:18px;margin:0 0 8px}
.tv-help-body h2{font-size:15px;margin:14px 0 6px}
.tv-help-body h3,.tv-help-body h4{font-size:14px;margin:12px 0 5px}
.tv-help-body p{margin:6px 0}
.tv-help-body ul,.tv-help-body ol{margin:6px 0;padding-left:20px}
.tv-help-list li{margin:3px 0}
.tv-help-code{background:var(--surface-2);border:1px solid var(--border);border-radius:4px;padding:1px 4px;font-size:12px;font-family:var(--font-mono)}
.tv-help-quote{margin:6px 0;padding:6px 10px;border-left:3px solid var(--primary);background:var(--primary-soft);border-radius:0 8px 8px 0}
.tv-help-table{margin:8px 0}
.tv-help-hr{border:none;border-top:1px solid var(--border);margin:10px 0}
.tv-help-admin{border:1px solid var(--amber);background:var(--amber-soft);border-radius:10px;padding:8px 12px;margin:10px 0}
.tv-help-admin-tag{display:inline-block;font-size:12px;font-weight:600;color:var(--amber);background:var(--card);border:1px solid var(--border);border-radius:999px;padding:1px 8px;margin-bottom:4px}
.tv-help-error{padding:4px 0}
/* 模型配置宽输入框（接口地址 / 模型名称 / API Key 独占整行或宽两列） */
.tv-model-fields{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));margin-top:8px;overflow-x:auto}
.tv-model-row{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:13px}
.tv-model-row>span{font-size:12px;color:var(--muted)}
.tv-model-input-wide,.tv-model-wide{width:100%;min-width:360px;box-sizing:border-box;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.tv-model-select{width:100%;min-width:200px;box-sizing:border-box}
.tv-model-row .tv-input{width:100%;box-sizing:border-box}
/* 连通诊断卡片（三路测试与精排测试共用） */
.tv-diag-card{border:1px solid var(--border);border-radius:10px;padding:8px 10px;background:var(--card)}
.tv-diag-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px}
.tv-diag-items{display:flex;flex-direction:column;gap:4px}
.tv-diag-item{display:flex;gap:6px;flex-wrap:wrap;font-size:12px;line-height:1.55}
.tv-diag-key{flex:0 0 64px;white-space:nowrap;color:var(--muted)}
.tv-diag-mono{font-family:var(--font-mono);word-break:break-all;white-space:pre-wrap;min-width:0}
/* 登录表单 */
.tv-login-brand{display:flex;align-items:center;justify-content:center;background:#fff;border-radius:12px;padding:8px 14px;margin-bottom:10px}
.tv-login-logo{height:44px;width:auto;max-width:100%;display:block}
.tv-login-title{font-size:18px;font-weight:700;margin:0 0 4px}
.tv-login-sub{color:var(--muted);font-size:13px;margin:0 0 16px}
.tv-login-field{margin-bottom:10px;display:flex;flex-direction:column;gap:4px}
.tv-login-err{color:var(--red);font-size:13px;min-height:18px}
/* 顶栏视角预览与只读预览提示条 */
.tv-view-as-slot{display:inline-flex;align-items:center;min-width:0;flex:0 0 auto}
.tv-view-as-select{max-width:170px;height:30px;padding:2px 8px;font-size:12px;border-radius:999px;cursor:pointer}
#tv-view-as-banner{background:var(--amber-soft);border-bottom:1px solid var(--border);color:var(--amber);font-size:13px}
.tv-view-as-inner{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 14px}
.tv-view-as-text{flex:1;min-width:0;word-break:break-word}
.tv-view-as-restore{border-color:var(--amber);background:var(--card);color:var(--amber);padding:3px 10px;font-size:12px}
.tv-view-as-restore:hover{background:var(--amber-soft)}
@media (max-width:768px){
  .tv-home-shell{grid-template-columns:1fr;height:auto;min-height:0}
  .tv-home-rail{border-right:none;border-bottom:1px solid var(--border);max-height:170px}
  .tv-hero-chips{grid-template-columns:1fr}
  .tv-composer{margin:0 10px 12px}
  .tv-pane-body{padding:12px}
  .tv-msg{max-width:100%}
  .tv-modal{margin:4vh auto 0}
  .tv-draft-fields{grid-template-columns:1fr}
  .tv-model-fields{grid-template-columns:1fr;overflow-x:auto}
  .tv-model-input-wide,.tv-model-wide{min-width:360px}
  .tv-diag-key{flex:0 0 56px}
  .tv-help-btn-label{display:none}#tv-help-btn{padding:5px 9px}.tv-help-drawer{width:100vw;max-width:100vw}
  .tv-view-as-select{max-width:104px;height:28px}.tv-view-as-inner{padding:6px 10px}
  #tv-topbar{gap:6px;padding:0 10px}#tv-user-chip{display:none}
}
`
