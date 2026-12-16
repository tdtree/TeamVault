/**
 * 前端底座第二部分：侧栏与权限隐藏、移动端汉堡菜单、登录/退出、hash 路由与启动。
 * 由 core.ts 拼进同一个闭包（共享 $、views、pendingConfirm 等）。
 */
export const coreHelperJs = String.raw`
/* ---------- 侧栏 / 移动端菜单 ---------- */
var NAV_ITEMS = [
  { hash:'#/home', name:'home', ico:'💬', label:'对话与记账' },
  { hash:'#/contracts', name:'contracts', ico:'📑', label:'合同与收款', perm:'can_view_finance' },
  { hash:'#/ledger', name:'ledger', ico:'📒', label:'报价与到期' },
  { hash:'#/kb', name:'kb', ico:'📚', label:'资料与知识库' },
  { hash:'#/settings', name:'settings', ico:'⚙️', label:'团队与设置' }
];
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
  var html = '';
  for(var i=0;i<NAV_ITEMS.length;i++){
    var it = NAV_ITEMS[i];
    if(it.perm && !TV.can(it.perm)) continue;
    var active = TV.state.route === it.name;
    html += '<a class="tv-nav-item' + (active ? ' active' : '') + '" href="' + it.hash + '">'
      + '<span class="tv-nav-ico">' + it.ico + '</span><span>' + TV.esc(it.label) + '</span></a>';
  }
  html += '<div class="tv-sidebar-foot"><div class="tv-muted" id="tv-side-user" style="margin-bottom:6px"></div>'
    + '<button type="button" class="tv-btn tv-btn-ghost" id="tv-logout-btn" style="width:100%">退出登录</button></div>';
  side.innerHTML = html;
  updateUserChip();
  var logout = $('tv-logout-btn'); if(logout) logout.onclick = doLogout;
  var links = side.querySelectorAll('a.tv-nav-item');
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
function showLogin(){
  var root = $('tv-login-root');
  if(!root || root.classList.contains('open')) return;
  root.innerHTML = '<div class="tv-login-card">'
    + '<h1 class="tv-login-title">TeamVault 登录</h1>'
    + '<p class="tv-login-sub">企业私有知识库与智能业务台账</p>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-login-user">用户名</label>'
    + '<input class="tv-input" id="tv-login-user" autocomplete="username"></div>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-login-pass">密码</label>'
    + '<input class="tv-input" id="tv-login-pass" type="password" autocomplete="current-password"></div>'
    + '<div class="tv-login-err" id="tv-login-err"></div>'
    + '<button type="button" class="tv-btn tv-btn-primary" id="tv-login-btn" style="width:100%">登录</button>'
    + '</div>';
  root.classList.add('open');
  var userEl = $('tv-login-user'), passEl = $('tv-login-pass'), btn = $('tv-login-btn'), errEl = $('tv-login-err');
  function submit(){
    var u = userEl ? String(userEl.value || '').trim() : '';
    var p = passEl ? String(passEl.value || '') : '';
    if(!u || !p){ if(errEl) errEl.textContent = '请输入用户名和密码'; return; }
    if(errEl) errEl.textContent = '';
    if(btn){ btn.disabled = true; btn.textContent = '正在登录…'; }
    TV.api('POST','/api/auth/login',{ username:u, password:p }).then(function(){
      return TV.api('GET','/api/auth/me');
    }).then(function(me){
      TV.state.me = me || null;
      if(me && Array.isArray(me.spaces)) TV.state.spaces = me.spaces;
      hideLogin();
      if(TV.viewAs && typeof TV.viewAs.reset === 'function'){ try{ TV.viewAs.reset(); }catch(e){} }
      route();
      if(TV.viewAs && typeof TV.viewAs.mount === 'function'){ try{ TV.viewAs.mount(); }catch(e){} }
      if(TV.progress && typeof TV.progress.refresh === 'function') TV.progress.refresh();
    }).catch(function(e){
      if(errEl) errEl.textContent = (e && e.message) || '登录失败';
      if(btn){ btn.disabled = false; btn.textContent = '登录'; }
    });
  }
  if(btn) btn.onclick = submit;
  if(passEl) passEl.onkeydown = function(ev){ if(ev.key === 'Enter') submit(); };
  if(userEl) userEl.onkeydown = function(ev){ if(ev.key === 'Enter' && passEl) passEl.focus(); };
  if(userEl && typeof userEl.focus === 'function') userEl.focus();
}
function doLogout(){
  TV.api('POST','/api/auth/logout',{}).then(function(){
    TV.state.me = null; TV.state.spaces = []; TV.state.route = 'home';
    hideLogin(); showLogin();
    if(TV.viewAs && typeof TV.viewAs.reset === 'function'){ try{ TV.viewAs.reset(); }catch(e){} }
    TV.toast('已退出登录','ok');
  }).catch(function(e){ TV.toast((e && e.message) || '退出失败','err'); });
}

/* ---------- 路由 ---------- */
function route(){
  var raw = String(location.hash || '').replace(/^#\/?/, '').split('?')[0].replace(/\/+$/,'');
  var name = raw || 'home';
  if(!views[name]) name = 'home';
  TV.state.route = name;
  closeMobileSidebar();
  renderSidebar();
  if(TV.viewAs && typeof TV.viewAs.sync === 'function'){ try{ TV.viewAs.sync(); }catch(e){} }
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
}
TV.reloadView = route;

function wireGlobal(){
  window.addEventListener('hashchange', route);
  var menuBtn = $('tv-menu-btn'); if(menuBtn) menuBtn.onclick = toggleMobileSidebar;
  var mask = $('tv-sidebar-mask'); if(mask) mask.onclick = closeMobileSidebar;
  document.addEventListener('keydown', function(ev){
    if(ev.key !== 'Escape') return;
    if(pendingConfirm){ var fn = pendingConfirm; fn(false); return; }
    var modalRoot = $('tv-modal-root');
    if(modalRoot && modalRoot.classList.contains('open')){ TV.closeModal(); return; }
    if(TV.cit && typeof TV.cit.close === 'function') TV.cit.close();
    if(TV.progress && typeof TV.progress.close === 'function') TV.progress.close();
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
  }).catch(function(){
    renderSidebar();
    showLogin();
  });
};
`
