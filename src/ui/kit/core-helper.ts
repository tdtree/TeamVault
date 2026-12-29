/**
 * 前端底座第二部分：分组侧栏、移动端抽屉、登录/退出、hash 路由（含 #/alerts 与 #/dept/<code>）与启动。
 * 由 core.ts 拼进同一个闭包（共享 $、views、pendingConfirm 等）。
 */
export const coreHelperJs = String.raw`
/* ---------- 侧栏（核心入口 / 部门板块 / 公共底座）/ 移动端菜单 ---------- */
var DEPT_ICON_BY_CODE = { finance:'wallet', certs:'shield', hr:'users', ops:'layers', contracts:'briefcase', sales:'compass', quote:'compass' };
function ico(name, size){ return (TV.icon && typeof TV.icon === 'function') ? TV.icon(name, size) : ''; }
function navLinkHtml(hash, name, iconName, label, badge, code){
  var active = TV.state.route === name;
  if(code !== undefined) active = active && String(TV.state.deptCode || '') === String(code);
  var html = '<a class="tv-nav-item' + (active ? ' active' : '') + '" href="' + hash + '" title="' + TV.esc(label) + '">'
    + '<span class="tv-nav-ico">' + ico(iconName, 18) + '</span>'
    + '<span class="tv-nav-label">' + TV.esc(label) + '</span>';
  var n = Number(badge || 0);
  if(n > 0) html += '<span class="tv-nav-badge">' + TV.esc(n > 99 ? '99+' : String(n)) + '</span>';
  return html + '</a>';
}
function isSidebarCollapsed(){
  try{ return localStorage.getItem('tv_sidebar_collapsed') === '1'; }catch(e){ return false; }
}
function applySidebarCollapse(side){
  if(!side) return;
  side.classList.toggle('collapsed', isSidebarCollapsed());
}
function toggleSidebarCollapse(){
  var next = !isSidebarCollapsed();
  try{ localStorage.setItem('tv_sidebar_collapsed', next ? '1' : '0'); }catch(e){}
  applySidebarCollapse($('tv-sidebar'));
}
function updateUserChip(){
  var m = TV.state.me || {};
  var u = m.user || {};
  var name = u.display_name || u.username || '';
  var chip = $('tv-user-chip'); if(chip) chip.textContent = name ? ('当前：' + name) : '';
  var side = $('tv-side-user'); if(side) side.textContent = name ? ('已登录：' + name) : '';
}
function renderSidebar(){
  var side = $('tv-sidebar');
  if(!side) return;
  var html = '<button type="button" class="tv-sidebar-toggle" id="tv-sidebar-fold" title="收起/展开侧边栏">'
    + ico('panelLeft', 16) + '<span>收起侧栏</span></button>'
    + '<div class="tv-nav-group">核心入口</div>';
  html += navLinkHtml('#/home', 'home', 'home', '智能工作台');
  html += navLinkHtml('#/reports', 'reports', 'layers', '业务板块报表');
  html += navLinkHtml('#/alerts', 'alerts', 'bell', '到期预警', TV.state.alertCount);
  html += '<div class="tv-nav-group">部门板块</div>';
  var depts = TV.state.departments || [];
  if(depts.length){
    for(var i=0;i<depts.length;i++){
      var d = depts[i] || {};
      var code = String(d.code || '');
      var iconName = (TV.iconHas && TV.iconHas(d.icon)) ? d.icon : (DEPT_ICON_BY_CODE[code] || 'building');
      html += navLinkHtml('#/dept/' + encodeURIComponent(code), 'dept', iconName, d.name || code, 0, code);
    }
  }else{
    if(TV.can('can_view_finance')) html += navLinkHtml('#/contracts', 'contracts', 'briefcase', '合同与收款');
    html += navLinkHtml('#/ledger', 'ledger', 'wallet', '报价与到期');
  }
  if(TV.can('is_admin')){
    html += '<a class="tv-nav-sub" href="#/settings?tab=dept&action=create">' + ico('plus', 14) + '<span>新增板块与授权</span></a>';
  }
  html += '<div class="tv-nav-group">公共底座</div>';
  html += navLinkHtml('#/kb', 'kb', 'book', '资料与知识库');
  html += navLinkHtml('#/settings', 'settings', 'settings', '团队与设置');
  html += '<div class="tv-sidebar-foot"><div class="tv-muted" id="tv-side-user" style="margin-bottom:6px"></div>'
    + '<button type="button" class="tv-btn tv-btn-ghost" id="tv-logout-btn" title="退出登录" style="width:100%">'
    + ico('arrowRight', 15) + '<span class="tv-nav-label">退出登录</span></button></div>';
  side.innerHTML = html;
  applySidebarCollapse(side);
  var fold = $('tv-sidebar-fold'); if(fold) fold.onclick = toggleSidebarCollapse;
  updateUserChip();
  var logout = $('tv-logout-btn'); if(logout) logout.onclick = doLogout;
  var links = side.querySelectorAll('a.tv-nav-item,a.tv-nav-sub');
  for(var j=0;j<links.length;j++) links[j].addEventListener('click', closeMobileSidebar);
}
function closeMobileSidebar(){
  var side = $('tv-sidebar'); if(side) side.classList.remove('open');
  var mask = $('tv-sidebar-mask'); if(mask) mask.classList.remove('show');
}
function toggleMobileSidebar(){
  var side = $('tv-sidebar'); if(!side) return;
  var on = !side.classList.contains('open');
  if(on) side.classList.add('open'); else side.classList.remove('open');
  var mask = $('tv-sidebar-mask'); if(mask) mask.classList.toggle('show', on);
}

/* ---------- 登录 / 退出 ---------- */
function hideLogin(){ var root = $('tv-login-root'); if(root) root.classList.remove('open'); }
function showLogin(opts){
  var root = $('tv-login-root');
  if(!root) return;
  if(root.classList.contains('open') && !(opts && opts.force)) return;
  opts = opts || {};
  var noticeHtml = opts.notice
    ? '<div class="tv-card" style="padding:8px 10px;margin-bottom:10px;background:var(--green-soft);border-color:var(--green);color:var(--green);font-size:12.5px">' + TV.esc(opts.notice) + '</div>'
    : '';
  root.innerHTML = '<div class="tv-login-card">'
    + '<div class="tv-login-brand"><img src="/assets/logo-full.png" alt="TeamVault" class="tv-login-logo"></div>'
    + '<p class="tv-login-sub">企业私有知识库与智能业务台账</p>'
    + noticeHtml
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-login-user">用户名</label>'
    + '<input class="tv-input" id="tv-login-user" autocomplete="username" value="' + TV.esc(opts.username || '') + '"></div>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-login-pass">密码</label>'
    + '<input class="tv-input" id="tv-login-pass" type="password" autocomplete="current-password"></div>'
    + '<div class="tv-login-err" id="tv-login-err"></div>'
    + '<button type="button" class="tv-btn tv-btn-primary" id="tv-login-btn" style="width:100%">登录</button>'
    + '<div id="tv-login-reg-slot" style="margin-top:12px;text-align:center"></div>'
    + '</div>';
  root.classList.add('open');
  var userEl = $('tv-login-user'), passEl = $('tv-login-pass'), btn = $('tv-login-btn'), errEl = $('tv-login-err');
  function onLoginSuccess(me){
    TV.state.me = me || null;
    if(me && Array.isArray(me.spaces)) TV.state.spaces = me.spaces;
    hideLogin();
    if(TV.viewAs && typeof TV.viewAs.reset === 'function'){ try{ TV.viewAs.reset(); }catch(e){} }
    route();
    if(TV.viewAs && typeof TV.viewAs.mount === 'function'){ try{ TV.viewAs.mount(); }catch(e){} }
    if(TV.progress && typeof TV.progress.refresh === 'function') TV.progress.refresh();
    try{ TV.refreshDepartments(); TV.refreshAlertCount(); }catch(e){}
  }
  function submit(){
    var u = userEl ? String(userEl.value || '').trim() : '';
    var p = passEl ? String(passEl.value || '') : '';
    if(!u || !p){ if(errEl) errEl.textContent = '请输入用户名和密码'; return; }
    if(errEl) errEl.textContent = '';
    if(btn){ btn.disabled = true; btn.textContent = '正在登录…'; }
    TV.api('POST','/api/auth/login',{ username:u, password:p }).then(function(){
      return TV.api('GET','/api/auth/me');
    }).then(onLoginSuccess).catch(function(e){
      if(errEl) errEl.textContent = (e && e.message) || '登录失败';
      if(btn){ btn.disabled = false; btn.textContent = '登录'; }
    });
  }
  if(btn) btn.onclick = submit;
  if(passEl) passEl.onkeydown = function(ev){ if(ev.key === 'Enter') submit(); };
  if(userEl) userEl.onkeydown = function(ev){ if(ev.key === 'Enter' && passEl) passEl.focus(); };
  if(opts.username && passEl && typeof passEl.focus === 'function') passEl.focus();
  else if(userEl && typeof userEl.focus === 'function') userEl.focus();
  if(TV.authRegister && typeof TV.authRegister.mountLoginFooter === 'function'){
    TV.authRegister.mountLoginFooter(onLoginSuccess, function(backOpts){
      showLogin(Object.assign({ force:true }, backOpts || {}));
    });
  }
}
function closeTransientOverlays(){
  try{ if(TV.fileLevel && typeof TV.fileLevel.close === 'function') TV.fileLevel.close(); }catch(e){}
  var lvlPop = $('tv-file-lvl-pop'); if(lvlPop && lvlPop.parentNode) lvlPop.parentNode.removeChild(lvlPop);
  var tg = $('tv-tags-overlay'); if(tg && tg.parentNode) tg.parentNode.removeChild(tg);
  var spd = $('tv-spdir-overlay'); if(spd && spd.parentNode) spd.parentNode.removeChild(spd);
  try{ if(TV.fileExplorerClose) TV.fileExplorerClose(); }catch(e){}
  var pv = $('tv-preview-overlay'); if(pv && pv.parentNode) pv.parentNode.removeChild(pv);
  var wb = $('ctWbDrawer'); if(wb && wb.parentNode) wb.parentNode.removeChild(wb);
  var rd = $('tv-rpt-drawer'); if(rd && rd.parentNode) rd.parentNode.removeChild(rd);
  var md = $('tv-dept-memory-drawer'); if(md){ md.classList.remove('open'); md.setAttribute('hidden','hidden'); }
  TV.closeModal();
}
function doLogout(){
  TV.api('POST','/api/auth/logout',{}).then(function(){
    TV.state.me = null; TV.state.spaces = []; TV.state.route = 'home';
    TV.state.departments = []; TV.state.alertCount = 0; TV.state.deptCode = null;
    closeTransientOverlays();
    if(TV.cit && typeof TV.cit.close === 'function'){ try{ TV.cit.close(); }catch(e){} }
    if(TV.progress && typeof TV.progress.close === 'function'){ try{ TV.progress.close(); }catch(e){} }
    hideLogin(); showLogin();
    if(TV.viewAs && typeof TV.viewAs.reset === 'function'){ try{ TV.viewAs.reset(); }catch(e){} }
    TV.toast('已退出登录','ok');
  }).catch(function(e){ TV.toast((e && e.message) || '退出失败','err'); });
}

/* ---------- 路由（home / alerts / dept / contracts / ledger / kb / settings） ---------- */
function parseQuery(qs){
  var out = {};
  String(qs || '').split('&').forEach(function(pair){
    if(!pair) return;
    var at = pair.indexOf('=');
    var k = at >= 0 ? pair.slice(0, at) : pair;
    var v = at >= 0 ? pair.slice(at + 1) : '';
    try{ out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); }catch(e){ out[k] = v; }
  });
  return out;
}
function route(){
  var full = String(location.hash || '').replace(/^#\/?/, '');
  var mark = full.indexOf('?');
  var query = mark >= 0 ? full.slice(mark + 1) : '';
  var raw = (mark >= 0 ? full.slice(0, mark) : full).replace(/\/+$/,'');
  var name = raw || 'home';
  TV.state.deptCode = null;
  if(name.indexOf('dept/') === 0){
    var code = name.slice(5);
    try{ code = decodeURIComponent(code); }catch(e){}
    TV.state.deptCode = code;
    name = 'dept';
  }
  TV.state.query = parseQuery(query);
  if(!views[name]) name = 'home';
  TV.state.route = name;
  closeMobileSidebar();
  renderSidebar();
  if(TV.viewAs && typeof TV.viewAs.sync === 'function'){ try{ TV.viewAs.sync(); }catch(e){} }
  closeTransientOverlays();
  if(TV.cit && typeof TV.cit.close === 'function'){ try{ TV.cit.close(); }catch(e){} }
  var main = $('tv-main');
  if(!main) return;
  main.innerHTML = '';
  var view = views[name];
  if(!view || typeof view.render !== 'function'){
    main.innerHTML = '<div class="tv-card"><div class="tv-error">页面暂不可用</div></div>';
    return;
  }
  try{
    var ret = view.render(main);
    if(ret && typeof ret.catch === 'function'){
      ret.catch(function(e){ main.innerHTML = '<div class="tv-card"><div class="tv-error">' + TV.esc((e && e.message) || '页面加载失败') + '</div></div>'; });
    }
  }catch(e){
    main.innerHTML = '<div class="tv-card"><div class="tv-error">' + TV.esc((e && e.message) || '页面加载失败') + '</div></div>';
  }
  if(TV.refreshAlertCount) TV.refreshAlertCount();
}
TV.reloadView = route;

function wireGlobal(){
  window.addEventListener('hashchange', route);
  var menuBtn = $('tv-menu-btn'); if(menuBtn) menuBtn.onclick = toggleMobileSidebar;
  var searchBtn = $('tv-search-btn');
  if(searchBtn) searchBtn.onclick = function(){ if(TV.search && typeof TV.search.open === 'function') TV.search.open(); };
  var mask = $('tv-sidebar-mask'); if(mask) mask.onclick = closeMobileSidebar;
  document.addEventListener('keydown', function(ev){
    if(ev.key !== 'Escape') return;
    if(pendingConfirm){ var fn = pendingConfirm; fn(false); return; }
    var lvlPop = $('tv-file-lvl-pop');
    if(lvlPop && lvlPop.parentNode){ lvlPop.parentNode.removeChild(lvlPop); return; }
    var tg = $('tv-tags-overlay');
    if(tg && tg.parentNode){ tg.parentNode.removeChild(tg); return; }
    var spd = $('tv-spdir-overlay');
    if(spd && spd.parentNode){ spd.parentNode.removeChild(spd); return; }
    var pv = $('tv-preview-overlay');
    if(pv && pv.parentNode){ pv.parentNode.removeChild(pv); return; }
    var fx = $('tv-explorer-overlay');
    if(fx && fx.parentNode && TV.fileExplorerClose){ TV.fileExplorerClose(); return; }
    var modalRoot = $('tv-modal-root');
    if(modalRoot && modalRoot.classList.contains('open')){ TV.closeModal(); return; }
    var wb = $('ctWbDrawer');
    if(wb && wb.parentNode){ wb.parentNode.removeChild(wb); return; }
    var rd = $('tv-rpt-drawer');
    if(rd && rd.parentNode){ rd.parentNode.removeChild(rd); return; }
    var md = $('tv-dept-memory-drawer');
    if(md && md.classList.contains('open')){ md.classList.remove('open'); md.setAttribute('hidden','hidden'); return; }
    if(TV.search && typeof TV.search.close === 'function'){ try{ TV.search.close(); }catch(e){} }
    if(TV.cit && typeof TV.cit.close === 'function') TV.cit.close();
    if(TV.progress && typeof TV.progress.close === 'function') TV.progress.close();
    closeMobileSidebar();
  });
}

/* ---------- 启动 ---------- */
TV.start = function(){
  if(startedFlag) return;
  startedFlag = true;
  wireGlobal();
  if(TV.progress && typeof TV.progress.start === 'function') TV.progress.start();
  if(TV.help && typeof TV.help.start === 'function') TV.help.start();
  TV.api('GET','/api/auth/me').then(function(me){
    TV.state.me = me || null;
    if(me && Array.isArray(me.spaces)) TV.state.spaces = me.spaces;
    hideLogin();
    renderSidebar();
    route();
    if(TV.viewAs && typeof TV.viewAs.mount === 'function'){ try{ TV.viewAs.mount(); }catch(e){} }
    try{ TV.refreshDepartments(); TV.refreshAlertCount(); }catch(e){}
  }).catch(function(){
    renderSidebar();
    showLogin();
  });
};
`
