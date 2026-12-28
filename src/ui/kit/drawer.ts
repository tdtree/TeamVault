/**
 * 顶栏同步状态胶囊 + 右侧「资料同步与识字进度」抽屉。
 * 抽屉同时展示 NAS 同步进度、异步解析队列（ingest_jobs）与需人工处理的文件，
 * 支持暂挂任务确认识字（预估页数）、取消排队任务与单文件手动识字。
 */
export const drawerJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var startedFlag = false;
var openFlag = false;
var timer = null;
var JOB_LABEL = { queued:'排队中', running:'解析中', done:'已完成', ocr_held:'待确认识字', failed:'失败', cancelled:'已取消', skipped_poison:'已熔断跳过' };
var JOB_BADGE = { queued:'blue', running:'blue', done:'green', ocr_held:'amber', failed:'red', cancelled:'', skipped_poison:'amber' };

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
async function fetchProgressSnapshot(full){
  return TV.api('GET', full ? '/api/progress?full=1' : '/api/progress');
}
function applyCapsule(prog, cleanup){
  if(prog && prog.scanning){
    setCapsule('资料同步中 ' + Number(prog.processed || 0) + '/' + Number(prog.total || 0), true);
  }else if(cleanup && cleanup.running){
    setCapsule('清理旧索引 ' + Number(cleanup.purgedFiles || 0) + '/' + Number(cleanup.totalFiles || 0), true);
  }else{
    setCapsule('索引正常', false);
  }
}
function mergeSpaces(nextList){
  var prev = Array.isArray(TV.state.spaces) ? TV.state.spaces : [];
  var byId = {};
  for(var i=0;i<prev.length;i++){
    var p = prev[i];
    if(p && p.id !== undefined && p.id !== null) byId[String(p.id)] = p;
  }
  return (Array.isArray(nextList) ? nextList : []).map(function(sp){
    if(!sp) return sp;
    return Object.assign({}, byId[String(sp.id)] || {}, sp);
  });
}
async function refresh(){
  if(!(TV.state && TV.state.me)) return;
  try{
    var snap = await fetchProgressSnapshot(openFlag);
    var spaces = (snap && Array.isArray(snap.spaces)) ? snap.spaces : [];
    TV.state.spaces = mergeSpaces(spaces);
    applyCapsule(snap && snap.progress, snap && snap.cleanup);
    if(openFlag) renderDrawer(snap);
  }catch(e){
    if(openFlag){
      var body = $('tv-progress-body');
      if(body) body.innerHTML = '<p class="tv-error">进度加载失败：' + esc((e && e.message) || '请稍后点击刷新') + '</p>';
    }
  }
}

function budgetHtml(settings){
  var used = Number(settings && settings.ocr_pages_today || 0);
  var budget = Number(settings && settings.daily_ocr_page_budget || 0);
  var pct = budget > 0 ? Math.min(100, Math.round(used * 100 / budget)) : 0;
  var quota = budget > 0 ? ('已用 ' + used + ' / ' + budget + ' 页') : ('已用 ' + used + ' 页 · 每日预算不限制');
  return '<div class="tv-drawer-section"><h4>今日扫描识字页数</h4>'
    + '<div class="tv-mini-bar"><span style="width:' + pct + '%"></span></div>'
    + '<div class="tv-muted" style="margin-top:4px">' + quota + '</div></div>';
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
function jobsSectionHtml(jobRes){
  var jobs = (jobRes && jobRes.jobs) || [];
  var stats = (jobRes && jobRes.stats) || {};
  var html = '<div class="tv-drawer-section"><h4>异步解析队列</h4>';
  html += '<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">';
  var keys = ['queued','running','done','ocr_held','failed','skipped_poison'];
  for(var k=0;k<keys.length;k++){
    var key = keys[k];
    html += '<span class="tv-badge ' + (JOB_BADGE[key] || '') + '">' + JOB_LABEL[key] + ' ' + Number(stats[key] || 0) + '</span>';
  }
  html += '</div>';
  if(!jobs.length){ return html + '<p class="tv-muted">当前没有排队或解析中的任务。</p></div>'; }
  var shown = 0;
  for(var i=0;i<jobs.length && shown<12;i++){
    var j = jobs[i] || {};
    var st = String(j.status || 'queued');
    var name = String(j.original_name || j.rel_path || ('任务 #' + j.id));
    html += '<div class="tv-row" style="padding:6px 0;border-bottom:1px solid var(--border);display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
      + '<span class="tv-badge ' + (JOB_BADGE[st] || '') + '">' + esc(JOB_LABEL[st] || st) + '</span>'
      + '<span style="flex:1;min-width:120px;word-break:break-all">' + esc(name) + '</span>';
    if(st === 'ocr_held'){
      var pages = Math.max(0, Number(j.est_ocr_pages || 0));
      html += '<button type="button" class="tv-btn tv-btn-primary" data-job-ocr="' + esc(j.id) + '">确认识字 (预计 ' + pages + ' 页)</button>';
    }else if(st === 'queued'){
      html += '<button type="button" class="tv-btn tv-btn-ghost" data-job-cancel="' + esc(j.id) + '">取消</button>';
    }else if((st === 'failed' || st === 'skipped_poison') && j.error_msg){
      html += '<span class="tv-muted" style="width:100%">' + esc(j.error_msg) + '</span>';
    }
    html += '</div>';
    shown++;
  }
  return html + '</div>';
}
function canManageKb(){ return TV.can ? (TV.can('is_admin') || TV.can('can_manage_kb')) : false; }
function issueRow(spaceId, kind, f){
  var isCapped = kind === 'capped';
  var badge = isCapped ? '超页待手动识字' : '加密跳过';
  var html = '<div class="tv-row" style="padding:5px 0;border-bottom:1px solid var(--border);align-items:center">'
    + '<span class="tv-badge amber">' + badge + '</span>'
    + '<span style="flex:1;word-break:break-all">' + esc(relLabel(f.rel_path)) + '</span>';
  if(canManageKb()){
    if(isCapped){
      html += '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-pg-file="' + esc(f.id)
        + '" data-pg-space="' + esc(spaceId) + '">手动识字</button> '
        + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pg-l1="' + esc(f.id) + '">转L1</button>';
    }else{
      html += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pg-l1="' + esc(f.id) + '">消提示</button>';
    }
  }
  return html + '</div>';
}
function renderDrawer(snap){
  var body = $('tv-progress-body');
  if(!body) return;
  var spaces = (snap && Array.isArray(snap.spaces)) ? snap.spaces : [];
  var prog = (snap && snap.progress) || null;
  var cleanup = (snap && snap.cleanup) || null;
  var jobRes = { jobs:(snap && snap.jobs) || [], stats:(snap && snap.stats) || {} };
  var issues = (snap && Array.isArray(snap.issues)) ? snap.issues : [];
  var html = '';
  if(cleanup && cleanup.running){
    var ctot = Math.max(0, Number(cleanup.totalFiles || 0));
    var cdone = Math.max(0, Number(cleanup.purgedFiles || 0));
    var cpct = ctot > 0 ? Math.min(100, Math.round(cdone * 100 / ctot)) : 0;
    html += '<div class="tv-drawer-section"><h4>后台旧索引清理进度</h4>'
      + '<div class="tv-mini-bar"><span style="width:' + cpct + '%"></span></div>'
      + '<div class="tv-muted" style="margin-top:4px">' + cdone + ' / ' + ctot + ' 个文件 · 已清 ' + Number(cleanup.purgedDocs || 0) + ' 份</div></div>';
  }
  if(isAdmin() && snap && snap.ocrBudget){
    html += budgetHtml(snap.ocrBudget);
  }
  html += '<div class="tv-drawer-section"><h4>资料空间同步进度</h4>';
  if(!spaces.length) html += '<p class="tv-muted">还没有可访问的资料空间，请管理员先在「资料与知识库」里新增。</p>';
  for(var i=0;i<spaces.length;i++) html += spaceHtml(spaces[i], prog);
  html += '</div>';
  html += jobsSectionHtml(jobRes);

  var issuesTotal = Number((snap && snap.issuesTotal !== undefined) ? snap.issuesTotal : issues.length);
  html += '<div class="tv-drawer-section"><div class="tv-row" style="justify-content:space-between;align-items:center;margin-bottom:6px">'
    + '<h4 style="margin:0">需要人工处理的文件' + (issuesTotal > 0 ? ('（共 ' + issuesTotal + '）') : '') + '</h4>'
    + (issuesTotal > 0 && canManageKb() ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tvIssuesBatchBtn">批量一键处理</button>' : '')
    + '</div>';
  if(!issues.length){
    html += '<p class="tv-muted">暂时没有加密跳过或超页待识字的文件。</p>';
  }else{
    var lastSp = '';
    for(var k=0;k<issues.length;k++){
      var it = issues[k] || {};
      var spLabel = String(it.space_name || ('空间 #' + it.space_id));
      if(spLabel !== lastSp){ html += '<div class="tv-muted" style="margin:6px 0 2px">' + esc(spLabel) + '</div>'; lastSp = spLabel; }
      html += issueRow(it.space_id, it.status === ('ocr' + '_capped') ? 'capped' : 'enc', it);
    }
  }
  html += '</div>';
  body.innerHTML = html;

  body.onclick = function(ev){
    var t = ev.target;
    if(!t || !t.closest) return;
    if(t.closest('#tvIssuesBatchBtn') && TV.openIssuesBatchModal){
      TV.openIssuesBatchModal(function(){ if(openFlag) loadDrawer(); refresh(); });
      return;
    }
    var l1Btn = t.closest('[data-pg-l1]');
    if(l1Btn && !l1Btn.disabled){
      var lid = Number(l1Btn.getAttribute('data-pg-l1') || 0);
      l1Btn.disabled = true; l1Btn.textContent = '处理中…';
      TV.api('POST','/api/kb/issues/batch-action',{ action:'set_meta_only', fileIds:[lid] }).then(function(){
        TV.toast('已转为 L1 仅文件（保留文件搜索）','ok');
        if(openFlag) loadDrawer();
      }).catch(function(e){ l1Btn.disabled = false; l1Btn.textContent = '转L1'; TV.toast((e && e.message) || '处理失败','err'); });
      return;
    }
    var ocrBtn = t.closest('[data-job-ocr]');
    if(ocrBtn){ confirmJobOcr(ocrBtn); return; }
    var cancelBtn = t.closest('[data-job-cancel]');
    if(cancelBtn){ cancelJob(cancelBtn); return; }
    var fileBtn = t.closest('[data-pg-file]');
    if(!fileBtn || fileBtn.disabled) return;
    var spaceId = fileBtn.getAttribute('data-pg-space');
    var fileId = fileBtn.getAttribute('data-pg-file');
    fileBtn.disabled = true; fileBtn.textContent = '识别中…';
    TV.api('POST','/api/spaces/' + encodeURIComponent(String(spaceId || '')) + '/files/' + encodeURIComponent(String(fileId || '')) + '/reindex', {}).then(function(){
      TV.toast('已重新解析该文件','ok');
      if(openFlag) loadDrawer();
    }).catch(function(e){
      fileBtn.disabled = false; fileBtn.textContent = '手动识字';
      TV.toast((e && e.message) || '重新解析失败','err');
    });
  };
}
function confirmJobOcr(btn){
  var id = btn.getAttribute('data-job-ocr');
  if(!id || btn.disabled) return;
  btn.disabled = true; btn.textContent = '确认中…';
  TV.api('POST','/api/ingest/jobs/' + id + '/confirm-ocr', {}).then(function(){
    TV.toast('已确认继续识字，任务重新排队','ok');
    if(openFlag) loadDrawer();
  }).catch(function(e){
    btn.disabled = false; btn.textContent = '确认识字';
    TV.toast((e && e.message) || '确认失败，请稍后重试','err');
  });
}
function cancelJob(btn){
  var id = btn.getAttribute('data-job-cancel');
  if(!id || btn.disabled) return;
  btn.disabled = true;
  TV.api('POST','/api/ingest/jobs/' + id + '/cancel', {}).then(function(){
    TV.toast('已取消该任务','ok');
    if(openFlag) loadDrawer();
  }).catch(function(e){
    btn.disabled = false;
    TV.toast((e && e.message) || '取消失败，请稍后重试','err');
  });
}
async function loadDrawer(){
  var body = $('tv-progress-body');
  if(body) body.innerHTML = '<p class="tv-muted">正在加载同步进度…</p>';
  try{
    var snap = await fetchProgressSnapshot(true);
    if(snap && Array.isArray(snap.spaces)) TV.state.spaces = mergeSpaces(snap.spaces);
    applyCapsule(snap && snap.progress, snap && snap.cleanup);
    renderDrawer(snap);
  }catch(e){
    if(body) body.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请点击右上角刷新重试') + '</p>';
  }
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
