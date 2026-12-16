/**
 * 顶栏同步状态胶囊 + 右侧「资料同步与识字进度」抽屉。
 * 胶囊约 8 秒轮询一次；抽屉内展示各空间进度、今日识字页预算（仅管理员）、
 * 加密跳过与超页待手动识字文件，并支持单文件手动识字。
 */
export const drawerJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var startedFlag = false;
var openFlag = false;
var timer = null;

function $(id){ return document.getElementById(id); }
function esc(v){ return TV.esc(v); }
function isAdmin(){ return TV.can ? TV.can('is_admin') : false; }
function fmtTime(ms){
  if(!ms) return '尚未同步';
  var d = new Date(Number(ms));
  if(isNaN(d.getTime())) return '尚未同步';
  function p2(n){ return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
}
function relLabel(p){
  var s = String(p || '');
  var i = s.indexOf('::');
  if(i >= 0) return '压缩包内文件：' + s.slice(i + 2);
  return s;
}
function setCapsule(text, scanning){
  var el = $('tv-progress-capsule');
  if(!el) return;
  el.textContent = text;
  if(scanning) el.classList.add('scanning'); else el.classList.remove('scanning');
}
async function fetchSpaces(){
  try{
    var list = await TV.api('GET','/api/spaces');
    TV.state.spaces = Array.isArray(list) ? list : [];
    return TV.state.spaces;
  }catch(e){
    return (TV.state && TV.state.spaces) || [];
  }
}
async function fetchProgress(spaces){
  if(!spaces || !spaces.length) return null;
  try{
    var res = await TV.api('GET','/api/spaces/' + spaces[0].id + '/files?limit=1');
    return (res && (res.progress || res.scanProgress)) || null;
  }catch(e){ return null; }
}
async function refresh(){
  if(!(TV.state && TV.state.me)) return;
  var spaces = await fetchSpaces();
  if(!spaces.length){ setCapsule('索引正常', false); return; }
  var prog = await fetchProgress(spaces);
  if(prog && prog.scanning){
    setCapsule('资料同步中 ' + Number(prog.processed || 0) + '/' + Number(prog.total || 0), true);
  }else{
    setCapsule('索引正常', false);
  }
  if(openFlag) renderDrawer(spaces, prog);
}

function budgetHtml(settings){
  var used = Number(settings && settings.ocr_pages_today || 0);
  var budget = Number(settings && settings.daily_ocr_page_budget || 0);
  var pct = budget > 0 ? Math.min(100, Math.round(used * 100 / budget)) : 0;
  return '<div class="tv-drawer-section"><h4>今日扫描识字页数</h4>'
    + '<div class="tv-mini-bar"><span style="width:' + pct + '%"></span></div>'
    + '<div class="tv-muted" style="margin-top:4px">已用 ' + used + ' / ' + budget + ' 页</div></div>';
}
function spaceHtml(sp, prog){
  var scanning = Boolean(prog && prog.scanning && Number(prog.spaceId) === Number(sp.id));
  var total = Number(prog && prog.total || 0);
  var done = Number(prog && prog.processed || 0);
  var pct = scanning && total > 0 ? Math.min(100, Math.round(done * 100 / total)) : 0;
  var html = '<div class="tv-card" style="padding:8px;margin-bottom:6px">'
    + '<div class="tv-row"><b>' + esc(sp.name || sp.code || ('空间 #' + sp.id)) + '</b>'
    + (scanning ? ('<span class="tv-badge blue">同步中 ' + done + '/' + total + '</span>') : '<span class="tv-badge green">已就绪</span>')
    + '<span style="flex:1"></span><span class="tv-muted">上次同步：' + esc(fmtTime(sp.last_scan_at)) + '</span></div>';
  if(scanning) html += '<div class="tv-mini-bar" style="margin-top:6px"><span style="width:' + pct + '%"></span></div>';
  return html + '</div>';
}
function issueRow(spaceId, kind, f){
  var isCapped = kind === 'capped';
  var badge = isCapped ? '超页待手动识字' : '加密跳过';
  var pathText = relLabel(f.rel_path);
  var html = '<div class="tv-row" style="padding:5px 0;border-bottom:1px solid #F1F5F9;align-items:center">'
    + '<span class="tv-badge amber">' + badge + '</span>'
    + '<span style="flex:1;word-break:break-all">' + esc(pathText) + '</span>';
  if(isCapped){
    html += '<button type="button" class="tv-btn tv-btn-primary" data-pg-file="' + esc(f.id)
      + '" data-pg-space="' + esc(spaceId) + '">手动识字</button>';
  }else{
    html += '<span class="tv-muted">请解压后再放入目录</span>';
  }
  return html + '</div>';
}
async function filesByStatus(spaceId, status){
  try{
    var res = await TV.api('GET','/api/spaces/' + spaceId + '/files?status=' + encodeURIComponent(status) + '&limit=8');
    return (res && (res.files || res.items)) || [];
  }catch(e){ return []; }
}
async function renderDrawer(spaces, prog){
  var body = $('tv-progress-body');
  if(!body) return;
  var html = '';
  if(isAdmin()){
    try{
      var settings = await TV.api('GET','/api/settings');
      html += budgetHtml(settings || {});
    }catch(e){ html += ''; }
  }
  html += '<div class="tv-drawer-section"><h4>资料空间同步进度</h4>';
  if(!spaces.length) html += '<p class="tv-muted">还没有可访问的资料空间，请管理员先在「资料与知识库」里新增。</p>';
  for(var i=0;i<spaces.length;i++) html += spaceHtml(spaces[i], prog);
  html += '</div>';

  html += '<div class="tv-drawer-section"><h4>需要人工处理的文件</h4>';
  var issueCount = 0;
  var cappedStatus = 'ocr' + '_capped';
  var encStatus = 'encrypted' + '_skipped';
  for(var k=0;k<spaces.length;k++){
    var sp = spaces[k];
    var capped = await filesByStatus(sp.id, cappedStatus);
    var enc = await filesByStatus(sp.id, encStatus);
    if(!capped.length && !enc.length) continue;
    issueCount += capped.length + enc.length;
    html += '<div class="tv-muted" style="margin:6px 0 2px">' + esc(sp.name || sp.code || ('空间 #' + sp.id)) + '</div>';
    for(var a=0;a<capped.length;a++) html += issueRow(sp.id, 'capped', capped[a]);
    for(var b=0;b<enc.length;b++) html += issueRow(sp.id, 'enc', enc[b]);
  }
  if(!issueCount) html += '<p class="tv-muted">暂时没有加密跳过或超页待识字的文件。</p>';
  html += '</div>';
  body.innerHTML = html;

  body.onclick = function(ev){
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-pg-file]') : null;
    if(!btn || btn.disabled) return;
    var spaceId = btn.getAttribute('data-pg-space');
    var fileId = btn.getAttribute('data-pg-file');
    btn.disabled = true; btn.textContent = '识别中…';
    TV.api('POST','/api/spaces/' + spaceId + '/files/' + fileId + '/reindex', {}).then(function(){
      TV.toast('已重新解析该文件','ok');
      if(openFlag) loadDrawer();
    }).catch(function(e){
      btn.disabled = false; btn.textContent = '手动识字';
      TV.toast((e && e.message) || '重新解析失败','err');
    });
  };
}
async function loadDrawer(){
  var body = $('tv-progress-body');
  if(body) body.innerHTML = '<p class="tv-muted">正在加载同步进度…</p>';
  var spaces = await fetchSpaces();
  var prog = await fetchProgress(spaces);
  await renderDrawer(spaces, prog);
}
function openDrawer(){
  openFlag = true;
  var d = $('tv-progress-drawer');
  if(d){ d.removeAttribute('hidden'); d.classList.add('open'); }
  loadDrawer();
}
function closeDrawer(){
  openFlag = false;
  var d = $('tv-progress-drawer');
  if(d){ d.classList.remove('open'); d.setAttribute('hidden','hidden'); }
}
function start(){
  if(startedFlag) return;
  startedFlag = true;
  var chip = $('tv-progress-capsule');
  if(chip) chip.onclick = openDrawer;
  var refreshBtn = $('tv-progress-refresh');
  if(refreshBtn) refreshBtn.onclick = function(){ refresh(); loadDrawer(); TV.toast('已刷新同步进度','ok'); };
  var closeBtn = $('tv-progress-close');
  if(closeBtn) closeBtn.onclick = closeDrawer;
  refresh();
  timer = setInterval(refresh, 8000);
}

TV.progress = { start:start, refresh:refresh, open:openDrawer, close:closeDrawer };
})();
`
