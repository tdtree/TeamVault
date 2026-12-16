/**
 * 设计变量与全局骨架样式（配色、顶栏、侧栏、抽屉、弹窗、登录层、移动端断点）。
 * 全部本地内联，零外网字体 / 图片 / CDN。
 */
export const tokensCss = String.raw`
:root{
  --bg:#F7F8FA;
  --card:#FFFFFF;
  --border:#E5E7EB;
  --primary:#2563EB;
  --primary-soft:#EEF4FF;
  --green:#16A34A;
  --amber:#D97706;
  --red:#DC2626;
  --text:#111827;
  --muted:#6B7280;
  --radius:12px;
  --shadow:0 6px 24px rgba(15,23,42,.10);
  --sidebar-w:212px;
  --topbar-h:56px;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.55}
a{color:var(--primary);text-decoration:none}
a:hover{text-decoration:underline}
button{font-family:inherit}
#app{min-height:100vh;display:flex;flex-direction:column}
#tv-topbar{position:sticky;top:0;z-index:40;height:var(--topbar-h);display:flex;align-items:center;gap:10px;padding:0 14px;background:var(--card);border-bottom:1px solid var(--border)}
.tv-brand{font-weight:700;font-size:15px;white-space:nowrap}
.tv-brand small{font-weight:400;color:var(--muted);margin-left:6px;font-size:12px}
.tv-topbar-spacer{flex:1}
#tv-menu-btn{display:none;border:1px solid var(--border);background:var(--card);border-radius:8px;width:34px;height:34px;font-size:16px;cursor:pointer;color:var(--text)}
#tv-layout{flex:1;display:flex;min-height:0}
#tv-sidebar{width:var(--sidebar-w);flex:0 0 var(--sidebar-w);background:var(--card);border-right:1px solid var(--border);padding:12px 10px;display:flex;flex-direction:column;gap:2px;min-height:calc(100vh - var(--topbar-h))}
.tv-nav-item{display:flex;align-items:center;gap:8px;padding:9px 10px;border-radius:8px;color:var(--text);font-weight:500}
.tv-nav-item:hover{background:var(--bg);text-decoration:none}
.tv-nav-item.active{background:var(--primary-soft);color:var(--primary)}
.tv-nav-item .tv-nav-ico{width:18px;text-align:center}
.tv-sidebar-foot{margin-top:auto;padding-top:10px;border-top:1px solid var(--border)}
#tv-main{flex:1;min-width:0;padding:16px;max-width:1280px;width:100%;margin:0 auto}
#tv-sidebar-mask{display:none}
/* 右侧滑出抽屉：引用来源 / 同步进度 */
.tv-drawer{position:fixed;top:0;right:0;bottom:0;width:390px;max-width:94vw;background:var(--card);border-left:1px solid var(--border);box-shadow:var(--shadow);z-index:60;display:flex;flex-direction:column;transform:translateX(100%);transition:transform .18s ease;visibility:hidden}
.tv-drawer.open{transform:translateX(0);visibility:visible}
.tv-drawer-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border)}
.tv-drawer-body{flex:1;overflow-y:auto;padding:12px 14px}
/* 居中弹窗 */
#tv-modal-root{position:fixed;inset:0;z-index:80;display:none}
#tv-modal-root.open{display:block}
.tv-modal-mask{position:absolute;inset:0;background:rgba(15,23,42,.42)}
.tv-modal{position:relative;margin:6vh auto 0;background:var(--card);border-radius:var(--radius);box-shadow:var(--shadow);width:min(560px,94vw);max-height:86vh;display:flex;flex-direction:column;z-index:1}
.tv-modal-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--border)}
.tv-modal-title{font-weight:700;flex:1}
.tv-modal-body{padding:14px;overflow-y:auto}
.tv-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;border-top:1px solid var(--border)}
/* 轻提示与登录层 */
#tv-toast-root{position:fixed;top:62px;left:50%;transform:translateX(-50%);z-index:100;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
#tv-login-root{position:fixed;inset:0;background:var(--bg);z-index:120;display:none;align-items:center;justify-content:center;padding:16px}
#tv-login-root.open{display:flex}
.tv-login-card{width:min(380px,96vw);background:var(--card);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:24px}
@media (max-width:768px){
  #tv-menu-btn{display:inline-block}
  #tv-sidebar{position:fixed;top:var(--topbar-h);bottom:0;left:0;z-index:50;transform:translateX(-100%);transition:transform .18s ease;min-height:0;overflow-y:auto;box-shadow:var(--shadow)}
  #tv-sidebar.open{transform:translateX(0)}
  #tv-sidebar-mask.show{display:block;position:fixed;inset:var(--topbar-h) 0 0 0;background:rgba(15,23,42,.35);z-index:45}
  #tv-main{padding:10px}
  .tv-brand small{display:none}
  .tv-home-grid{display:block!important}
  .tv-home-grid>*{width:100%!important;min-width:0!important;margin-bottom:10px}
}
`
