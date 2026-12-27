/**
 * 顶栏「切换预览视角」控件与只读预览横幅。
 * 仅真实管理员（me.realIsAdmin === true）可用：可切换为某个普通成员或「默认普通成员」视角，
 * 预览期间显示常驻琥珀色提示条并提供「恢复管理员视角」按钮。
 */
export const viewAsJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var usersCache = null;
var usersTried = false;
var loadingUsers = false;
var switching = false;

function $(id){ return document.getElementById(id); }
function esc(v){ return TV.esc(v); }
function meObj(){ return (TV.state && TV.state.me) || {}; }
function isRealAdmin(){ return meObj().realIsAdmin === true; }
function viewing(){
  var va = meObj().viewingAs;
  if(!va || !va.active) return null;
  return va;
}
function clearHelpCache(){
  if(TV.help && typeof TV.help.clearCache === 'function'){
    try{ TV.help.clearCache(); }catch(e){}
  }
}
function currentTargetKey(va){
  if(!va) return '';
  if(va.targetUserId !== undefined && va.targetUserId !== null) return String(va.targetUserId);
  if(va.targetUsername) return String(va.targetUsername);
  if(va.label) return 'default_member';
  return '';
}

/* 仅真实管理员且未处于预览时拉取成员列表；失败静默处理，不阻塞页面 */
async function ensureUsers(){
  if(usersCache || usersTried || loadingUsers) return;
  if(!isRealAdmin() || viewing()) return;
  loadingUsers = true;
  usersTried = true;
  try{
    var list = await TV.api('GET','/api/users');
    usersCache = Array.isArray(list) ? list : (((list && (list.users || list.items)) || []));
  }catch(e){
    usersCache = [];
  }
  loadingUsers = false;
  renderControl();
}

function renderControl(){
  var slot = $('tv-view-as-slot');
  if(!slot) return;
  if(!isRealAdmin()){
    slot.innerHTML = '';
    slot.setAttribute('hidden','hidden');
    return;
  }
  slot.removeAttribute('hidden');
  var va = viewing();
  var current = currentTargetKey(va);
  var list = usersCache || [];
  var html = '<select id="tv-view-as-select" class="tv-select tv-view-as-select" aria-label="切换预览视角" title="切换预览视角">';
  html += '<option value="">切换预览视角</option>';
  html += '<option value="default_member"' + (current === 'default_member' ? ' selected' : '') + '>默认普通成员</option>';
  for(var i = 0; i < list.length; i++){
    var u = list[i] || {};
    if(u.id === undefined || u.id === null) continue;
    var label = u.display_name || u.username || ('成员 #' + u.id);
    if(u.display_name && u.username) label = label + '（' + u.username + '）';
    html += '<option value="' + esc(u.id) + '"' + (current === String(u.id) ? ' selected' : '') + '>' + esc(label) + '</option>';
  }
  html += '</select>';
  slot.innerHTML = html;
  var sel = $('tv-view-as-select');
  if(sel){
    sel.disabled = switching;
    sel.onchange = function(){
      var v = String(sel.value || '');
      if(!v) return;
      if(v === current){ return; }
      var target = (v === 'default_member') ? 'default_member' : Number(v);
      applyViewAs(target);
    };
  }
  if(!usersCache && !usersTried) ensureUsers();
}

function renderBanner(){
  var host = $('tv-view-as-banner');
  if(!host) return;
  var va = viewing();
  if(!va || !isRealAdmin()){
    host.innerHTML = '';
    host.setAttribute('hidden','hidden');
    return;
  }
  host.removeAttribute('hidden');
  var label = va.label || va.targetUsername || '普通成员';
  host.innerHTML = '<div class="tv-view-as-inner">'
    + '<span class="tv-view-as-text">正在以「' + esc(label) + '」视角预览（只读，写操作会被拒绝）</span>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-view-as-restore" id="tv-view-as-restore">恢复管理员视角</button>'
    + '</div>';
  var btn = $('tv-view-as-restore');
  if(btn){
    btn.disabled = switching;
    btn.onclick = function(){ applyViewAs(null); };
  }
}

async function applyViewAs(target){
  if(switching) return;
  switching = true;
  sync();
  try{
    await TV.api('POST','/api/auth/view-as',{ targetUserId: target });
    clearHelpCache();
    var me = null;
    try{ me = await TV.api('GET','/api/auth/me'); }catch(e){ me = null; }
    if(me) TV.state.me = me;
    try{ await TV.refreshSpaces(); }catch(e){}
    try{ if(TV.refreshDepartments) await TV.refreshDepartments(); }catch(e){}
    switching = false;
    if(typeof TV.reloadView === 'function') TV.reloadView();
    else sync();
    TV.toast(target === null ? '已恢复管理员视角' : '已切换预览视角','ok');
  }catch(e){
    switching = false;
    sync();
    TV.toast((e && e.message) || '视角切换失败','err');
  }
}

function sync(){
  renderBanner();
  renderControl();
}
function mount(){
  sync();
  if(isRealAdmin() && !viewing()) ensureUsers();
}
function reset(){
  usersCache = null;
  usersTried = false;
  loadingUsers = false;
  switching = false;
  sync();
}

TV.viewAs = { mount:mount, sync:sync, reset:reset, switchTo:applyViewAs };
})();
`
