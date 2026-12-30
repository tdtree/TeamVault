/**
 * 前端底座第一部分：全局 TV 命名空间、统一请求封装、提示/弹窗/确认框、表格复制与 CSV 导出。
 * 侧栏 / 登录 / 路由在 core-helper.ts，由本文件拼进同一个闭包导出 coreJs。
 */
import { coreHelperJs } from './core-helper.js'

const coreBaseJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
TV.state = { me:null, spaces:[], route:'home', deptCode:null, query:{}, departments:[], alertCount:0 };
var views = {};
var startedFlag = false;
var pendingConfirm = null;

TV.esc = function(value){
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
};

TV.fitTextHtml = function(text, opts){
  opts = opts || {};
  var raw = String(text === undefined || text === null ? '' : text).trim();
  if(!raw) return '<span class="tv-muted">' + TV.esc(opts.fallback || '-') + '</span>';
  var len = raw.length;
  var cls = 'tv-fit-cell' + (len >= 31 ? ' tv-fit-xs' : (len >= 17 ? ' tv-fit-sm' : ''));
  var st = '';
  if(opts.maxW) st += 'max-width:' + Number(opts.maxW) + 'px;';
  if(opts.muted) st += 'color:var(--muted);';
  if(opts.bold) st += 'font-weight:600;';
  return '<div class="' + cls + '"' + (st ? (' style="' + st + '"') : '') + ' title="' + TV.esc(raw) + '">' + TV.esc(raw) + '</div>';
};

TV.can = function(key){
  var m = TV.state && TV.state.me;
  if(!m) return false;
  var p = m.permissions || m;
  if(p && p[key] !== undefined) return Boolean(p[key]);
  if(m[key] !== undefined) return Boolean(m[key]);
  if(m.user && m.user[key] !== undefined) return Boolean(m.user[key]);
  return false;
};
TV.canDownload = function(){
  return TV.can('is_admin') || TV.can('can_download');
};

function $(id){ return document.getElementById(id); }

/* ---------- 轻提示 ---------- */
TV.toast = function(message, kind){
  var root = $('tv-toast-root');
  if(!root) return;
  var el = document.createElement('div');
  el.className = 'tv-toast' + (kind ? (' ' + kind) : '');
  el.textContent = String(message === undefined || message === null ? '' : message);
  root.appendChild(el);
  setTimeout(function(){ if(el.parentNode) el.parentNode.removeChild(el); }, 3200);
};

/* ---------- 统一请求 ---------- */
function buildOpts(method, body){
  var opts = { method:String(method || 'GET').toUpperCase(), credentials:'same-origin', headers:{} };
  var isForm = false;
  try{ isForm = (typeof FormData !== 'undefined') && (body instanceof FormData); }catch(e){ isForm = false; }
  if(isForm){ opts.body = body; return opts; }
  if(body !== undefined && body !== null){
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  return opts;
}
TV.api = async function(method, path, body){
  var opts = buildOpts(method, body);
  var res;
  try{ res = await fetch(path, opts); }
  catch(e){ throw new Error('网络异常，请检查连接后重试'); }
  var payload = null;
  try{ payload = await res.json(); }catch(e){ payload = null; }
  if(res.status === 401){
    showLogin();
    throw new Error((payload && (payload.error || payload.message)) || '请先登录');
  }
  if(!res.ok || !payload || payload.ok === false){
    throw new Error((payload && (payload.error || payload.message)) || '请求失败，请稍后重试');
  }
  return payload.data;
};
TV.apiText = async function(method, path, body){
  var opts = buildOpts(method, body);
  var res;
  try{ res = await fetch(path, opts); }
  catch(e){ throw new Error('网络异常，请检查连接后重试'); }
  if(res.status === 401){ showLogin(); throw new Error('请先登录'); }
  var text = await res.text();
  if(!res.ok){
    var msg = '请求失败，请稍后重试';
    try{ var j = JSON.parse(text); if(j && (j.error || j.message)) msg = j.error || j.message; }catch(e){}
    throw new Error(msg);
  }
  return text;
};

/* ---------- 弹窗 / 确认框 ---------- */
TV.closeModal = function(){
  var root = $('tv-modal-root');
  if(!root) return;
  root.classList.remove('open');
  root.innerHTML = '';
};
TV.modal = function(title, html, opts){
  opts = opts || {};
  var root = $('tv-modal-root');
  if(!root) return null;
  root.innerHTML = '<div class="tv-modal-mask" data-modal-close="1"></div>'
    + '<div class="tv-modal" role="dialog" aria-modal="true">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">' + TV.esc(title || '') + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-modal-x="1" aria-label="关闭">×</button></div>'
    + '<div class="tv-modal-body">' + (html || '') + '</div>'
    + '<div class="tv-modal-foot"><button type="button" class="tv-btn tv-btn-ghost" data-modal-close="1">关闭</button></div>'
    + '</div>';
  root.classList.add('open');
  var content = root.querySelector('.tv-modal-body');
  var closeBtns = root.querySelectorAll('[data-modal-x],[data-modal-close]');
  for(var i=0;i<closeBtns.length;i++){ closeBtns[i].onclick = function(){ TV.closeModal(); }; }
  if(typeof opts.onMount === 'function'){ try{ opts.onMount(content); }catch(e){} }
  return content;
};
TV.confirmDialog = function(title, message){
  return new Promise(function(resolve){
    var oldOv = $('tv-confirm-overlay');
    if(oldOv && oldOv.parentNode) oldOv.parentNode.removeChild(oldOv);
    if(pendingConfirm){ var prev = pendingConfirm; pendingConfirm = null; prev(false); }
    var ov = document.createElement('div');
    ov.id = 'tv-confirm-overlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:110;display:flex;align-items:center;justify-content:center;padding:16px';
    ov.innerHTML = '<div class="tv-modal-mask" data-cf="cancel"></div>'
      + '<div class="tv-modal" role="dialog" aria-modal="true" style="margin:0;width:min(460px,94vw)">'
      + '<div class="tv-modal-head"><div class="tv-modal-title">' + TV.esc(title || '请确认') + '</div>'
      + '<button type="button" class="tv-btn tv-btn-ghost" data-cf="cancel">×</button></div>'
      + '<div class="tv-modal-body"><p style="margin:0">' + TV.esc(message || '') + '</p></div>'
      + '<div class="tv-modal-foot"><button type="button" class="tv-btn tv-btn-ghost" data-cf="cancel">取消</button>'
      + '<button type="button" class="tv-btn tv-btn-primary" data-cf="ok">确定</button></div></div>';
    document.body.appendChild(ov);
    pendingConfirm = function(v){
      pendingConfirm = null;
      if(ov.parentNode) ov.parentNode.removeChild(ov);
      resolve(Boolean(v));
    };
    var els = ov.querySelectorAll('[data-cf]');
    for(var i=0;i<els.length;i++){
      els[i].onclick = function(){
        var fn = pendingConfirm; if(!fn) return;
        fn(this.getAttribute('data-cf') === 'ok');
      };
    }
  });
};

/* ---------- 表格复制 / 下载 ---------- */
function mdCell(v){ return String(v === undefined || v === null ? '' : v).replace(/\|/g,'\\|').replace(/\r?\n/g,' '); }
TV.mdTable = function(columns, rows){
  var cols = columns || [];
  var lines = [];
  lines.push('| ' + cols.map(function(c){ return mdCell(c && (c.label || c.key) || ''); }).join(' | ') + ' |');
  lines.push('| ' + cols.map(function(){ return '---'; }).join(' | ') + ' |');
  (rows || []).forEach(function(r){
    lines.push('| ' + cols.map(function(c){
      var key = c && c.key;
      return mdCell(r ? r[key] : '');
    }).join(' | ') + ' |');
  });
  return lines.join('\n');
};
function legacyCopy(s){
  return new Promise(function(resolve, reject){
    try{
      var ta = document.createElement('textarea');
      ta.value = s; ta.setAttribute('readonly','readonly');
      ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      if(ta.parentNode) ta.parentNode.removeChild(ta);
      if(ok) resolve(true); else reject(new Error('复制失败'));
    }catch(e){ reject(e); }
  });
}
TV.copyText = function(text){
  var s = String(text === undefined || text === null ? '' : text);
  if(navigator.clipboard && typeof navigator.clipboard.writeText === 'function'){
    return navigator.clipboard.writeText(s).catch(function(){ return legacyCopy(s); });
  }
  return legacyCopy(s);
};
TV.downloadCardCsv = function(card){
  var payload = { columns:(card && card.columns) || [], rows:(card && card.rows) || [] };
  return TV.apiText('POST','/api/cards/export.csv',payload).then(function(csv){
    var text = String(csv === undefined || csv === null ? '' : csv);
    var blob = new Blob([text], { type:'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var name = String((card && card.title) || '查询结果');
    a.href = url;
    a.download = name.replace(/[\\/:*?"<>|]/g,'_') + '.csv';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function(){
      if(a.parentNode) a.parentNode.removeChild(a);
      try{ URL.revokeObjectURL(url); }catch(e){}
    }, 800);
    return text;
  });
};

/* ---------- 身份 / 空间 / 视图注册 ---------- */
TV.refreshMe = function(){
  return TV.api('GET','/api/auth/me').then(function(me){
    TV.state.me = me || null;
    if(me && Array.isArray(me.spaces) && me.spaces.length) TV.state.spaces = me.spaces;
    renderSidebar();
    if(TV.viewAs && typeof TV.viewAs.sync === 'function'){ try{ TV.viewAs.sync(); }catch(e){} }
    return me;
  });
};
TV.refreshSpaces = function(){
  return TV.api('GET','/api/spaces').then(function(list){
    TV.state.spaces = Array.isArray(list) ? list : [];
    return TV.state.spaces;
  });
};
/* 部门板块列表（侧栏分组与首页部门选择共用） */
TV.refreshDepartments = function(){
  return TV.api('GET','/api/departments').then(function(list){
    TV.state.departments = Array.isArray(list) ? list : [];
    renderSidebar();
    return TV.state.departments;
  }).catch(function(){
    TV.state.departments = [];
    renderSidebar();
    return TV.state.departments;
  });
};
/* 到期预警总数（侧栏入口红色计数） */
TV.refreshAlertCount = function(){
  return TV.api('GET','/api/alerts/summary').then(function(sum){
    var n = Number(sum && sum.totalAlerts);
    TV.state.alertCount = isFinite(n) && n > 0 ? n : 0;
    renderSidebar();
    return TV.state.alertCount;
  }).catch(function(){
    TV.state.alertCount = 0;
    renderSidebar();
    return 0;
  });
};
TV.findDepartment = function(code){
  var list = TV.state.departments || [];
  var key = String(code || '');
  for(var i=0;i<list.length;i++){
    if(String(list[i] && list[i].code) === key) return list[i];
  }
  return null;
};
TV.registerView = function(name, view){ views[name] = view; };
TV.nav = function(hash){
  var h = String(hash || '#/home');
  if(location.hash === h){ route(); return; }
  location.hash = h;
};
`

export const coreJs = [coreBaseJs, coreHelperJs, '\n})();\n'].join('\n')
