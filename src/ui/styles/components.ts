/**
 * 复用组件样式（卡片 / 按钮 / 表单 / 表格 / 徽标 / 进度条 / 消息气泡 / 抽屉小节）。
 * 视图里只使用这些约定类名，不重复写样式。
 */
export const componentsCss = String.raw`
.tv-card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:12px}
.tv-section-title{font-weight:700;font-size:15px;margin:0 0 8px}
.tv-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tv-grid{display:grid;gap:12px}
.tv-muted{color:var(--muted);font-size:12px}
.tv-error{color:var(--red);font-size:13px}
.tv-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;border:1px solid var(--border);background:var(--card);color:var(--text);border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer;line-height:1.4;white-space:nowrap;text-decoration:none;vertical-align:middle}
.tv-btn:hover{background:var(--bg)}
.tv-btn:disabled{opacity:.55;cursor:not-allowed}
.tv-btn-primary{background:var(--primary);border-color:var(--primary);color:#fff}
.tv-btn-primary:hover{background:#1D4ED8}
.tv-btn-ghost{background:transparent;border-color:var(--border);color:var(--text)}
.tv-btn-ghost:hover{background:var(--bg)}
.tv-btn-ghost.active{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
.tv-btn-danger{background:var(--red);border-color:var(--red);color:#fff}
.tv-input,.tv-textarea,.tv-select{border:1px solid var(--border);border-radius:8px;padding:6px 9px;font-size:13px;background:var(--card);color:var(--text);font-family:inherit}
.tv-input:focus,.tv-textarea:focus,.tv-select:focus{outline:2px solid #BFDBFE;border-color:var(--primary)}
.tv-textarea{resize:vertical;min-height:64px}
.tv-table{width:100%;border-collapse:collapse;font-size:13px}
.tv-table th,.tv-table td{padding:8px 9px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
.tv-table th{background:#F9FAFB;font-weight:600;white-space:nowrap}
.tv-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:12px;background:#F3F4F6;color:#374151;white-space:nowrap}
.tv-badge.green{background:#DCFCE7;color:#166534}
.tv-badge.amber{background:#FEF3C7;color:#92400E}
.tv-badge.red{background:#FEE2E2;color:#991B1B}
.tv-badge.blue{background:#DBEAFE;color:#1E40AF}
.tv-chip{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border);background:var(--card);border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer;color:var(--text)}
.tv-chip:hover{border-color:var(--primary);color:var(--primary)}
.tv-chip.active{background:var(--primary-soft);border-color:var(--primary);color:var(--primary)}
.tv-tabs{display:flex;gap:6px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.tv-tab{border:none;background:transparent;padding:8px 14px;font-size:14px;cursor:pointer;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px}
.tv-tab.active{color:var(--primary);border-bottom-color:var(--primary);font-weight:600}
.tv-progress{height:8px;background:var(--border);border-radius:999px;overflow:hidden}
.tv-progress .paid{background:var(--primary);height:100%}
.tv-progress .invoiced{background:#93C5FD;height:100%}
.tv-list{display:flex;flex-direction:column;gap:8px}
.tv-toast{pointer-events:auto;background:#111827;color:#fff;border-radius:10px;padding:9px 14px;font-size:13px;box-shadow:var(--shadow);max-width:82vw}
.tv-toast.ok{background:#166534}
.tv-toast.warn{background:#92400E}
.tv-toast.err{background:#991B1B}
.tv-capsule{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--border);background:var(--card);border-radius:999px;padding:5px 11px;font-size:12px;cursor:pointer;color:var(--text);white-space:nowrap}
.tv-capsule:hover{border-color:var(--primary);color:var(--primary)}
.tv-capsule.scanning{border-color:var(--primary);color:var(--primary);background:var(--primary-soft)}
/* 首页对话 */
.tv-home-grid{display:grid;grid-template-columns:220px minmax(0,1fr);gap:12px;align-items:start}
.tv-msg{max-width:86%;padding:9px 11px;border-radius:12px;font-size:13px;line-height:1.6;word-break:break-word}
.tv-msg-user{align-self:flex-end;background:var(--primary);color:#fff}
.tv-msg-ai{align-self:flex-start;background:var(--card);border:1px solid var(--border);width:100%;max-width:100%}
.tv-chat-card{margin-top:8px;padding:10px}
.tv-draft-fields{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin:8px 0}
.tv-session-item:hover{background:var(--bg)}
.tv-cite-hl{background:#FEF3C7;padding:0 2px;border-radius:3px}
.tv-mini-bar{height:8px;border-radius:999px;background:var(--border);overflow:hidden}
.tv-mini-bar>span{display:block;height:100%;background:var(--primary)}
.tv-drawer-section{margin-bottom:14px}
.tv-drawer-section h4{margin:0 0 6px;font-size:13px}
/* 帮助入口与使用说明抽屉 */
.tv-help-mask{position:fixed;inset:0;background:rgba(15,23,42,.35);z-index:55}
.tv-help-drawer{width:min(460px,94vw)}
.tv-help-body{font-size:13px;line-height:1.7}
.tv-help-body h1{font-size:18px;margin:0 0 8px}
.tv-help-body h2{font-size:15px;margin:14px 0 6px}
.tv-help-body h3,.tv-help-body h4{font-size:14px;margin:12px 0 5px}
.tv-help-body p{margin:6px 0}
.tv-help-body ul,.tv-help-body ol{margin:6px 0;padding-left:20px}
.tv-help-list li{margin:3px 0}
.tv-help-code{background:#F3F4F6;border-radius:4px;padding:1px 4px;font-size:12px}
.tv-help-quote{margin:6px 0;padding:6px 10px;border-left:3px solid var(--primary);background:var(--primary-soft);border-radius:0 8px 8px 0}
.tv-help-table{margin:8px 0}
.tv-help-hr{border:none;border-top:1px solid var(--border);margin:10px 0}
.tv-help-admin{border:1px solid #FCD34D;background:#FFFBEB;border-radius:10px;padding:8px 12px;margin:10px 0}
.tv-help-admin-tag{display:inline-block;font-size:12px;font-weight:600;color:#92400E;background:#FEF3C7;border-radius:999px;padding:1px 8px;margin-bottom:4px}
.tv-help-error{padding:4px 0}
/* 模型配置宽输入框（接口地址 / 模型名称 / API Key 独占整行或宽两列） */
.tv-model-fields{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));margin-top:8px;overflow-x:auto}
.tv-model-row{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:13px}
.tv-model-row>span{font-size:12px}
.tv-model-input-wide,.tv-model-wide{width:100%;min-width:360px;box-sizing:border-box;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.tv-model-select{width:100%;min-width:200px;box-sizing:border-box}
.tv-model-row .tv-input{width:100%;box-sizing:border-box}
/* 连通诊断卡片（三路测试与精排测试共用） */
.tv-diag-card{border:1px solid var(--border);border-radius:10px;padding:8px 10px;background:var(--card)}
.tv-diag-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px}
.tv-diag-items{display:flex;flex-direction:column;gap:4px}
.tv-diag-item{display:flex;gap:6px;flex-wrap:wrap;font-size:12px;line-height:1.55}
.tv-diag-key{flex:0 0 64px;white-space:nowrap}
.tv-diag-mono{font-family:monospace;word-break:break-all;white-space:pre-wrap;min-width:0}
/* 登录表单 */
.tv-login-title{font-size:18px;font-weight:700;margin:0 0 4px}
.tv-login-sub{color:var(--muted);font-size:13px;margin:0 0 16px}
.tv-login-field{margin-bottom:10px;display:flex;flex-direction:column;gap:4px}
.tv-login-err{color:var(--red);font-size:13px;min-height:18px}
/* 顶栏视角预览与只读预览提示条 */
.tv-view-as-slot{display:inline-flex;align-items:center;min-width:0;flex:0 0 auto}
.tv-view-as-select{max-width:170px;height:30px;padding:2px 8px;font-size:12px;border-radius:999px;cursor:pointer}
#tv-view-as-banner{background:#FEF3C7;border-bottom:1px solid #FCD34D;color:#92400E;font-size:13px}
.tv-view-as-inner{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 14px}
.tv-view-as-text{flex:1;min-width:0;word-break:break-word}
.tv-view-as-restore{border-color:#FCD34D;background:#FFFBEB;color:#92400E;padding:3px 10px;font-size:12px}
.tv-view-as-restore:hover{background:#FEF3C7}
@media (max-width:768px){
  .tv-msg{max-width:100%}
  .tv-modal{margin:4vh auto 0}
  .tv-draft-fields{grid-template-columns:1fr}
  .tv-model-fields{grid-template-columns:1fr;overflow-x:auto}
  .tv-model-input-wide,.tv-model-wide{min-width:360px}
  .tv-diag-key{flex:0 0 56px}
  .tv-help-btn-label{display:none}
  #tv-help-btn{padding:5px 9px}
  .tv-help-drawer{width:100vw;max-width:100vw}
  .tv-view-as-select{max-width:104px;height:28px}
  .tv-view-as-inner{padding:6px 10px}
  #tv-topbar{gap:6px;padding:0 10px}
  #tv-user-chip{display:none}
}
`
