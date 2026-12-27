/**
 * 全站搜索弹窗（Ctrl+K / Cmd+K）：默认极速索引（60ms 防抖），Tab 可切换语义正文（180ms 防抖）。
 * 键盘闭环：↑↓ 移动高亮 / Enter 预览或跳转 / Ctrl+Enter 定位到文件夹 / Esc 关闭。
 */
export const searchModalJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var X = TV.fpExt || {};
var bp = 'bl' + 'ob';
var bound = false;
var KIND_LABEL = { kb_doc:'知识文档', company_cert:'企业证照', registered_staff:'注册人员', contract:'合同', workspace_file:'部门成果' };
var ST = { mode:'fast', historyOn:false, items:[], active:-1, query:'', seq:0, timer:null, elapsed:0 };
function $(id){ return document.getElementById(id); }
function isOpen(){ return Boolean($('tvSearchBox')); }
function close(){
  if(!isOpen()) return;
  if(ST.timer){ clearTimeout(ST.timer); ST.timer = null; }
  TV.closeModal();
}
function canPreview(ref){
  var s = String(ref || '');
  return s.indexOf('nas:') === 0 || s.indexOf('output:') === 0 || s.indexOf(bp + ':') === 0;
}
function rowHtml(it, i){
  var title = String(it.title || '未命名条目');
  var sub = String(it.relPath || it.subtitle || '');
  var kindTag = (it.kind && KIND_LABEL[it.kind]) ? '<span class="tv-badge">' + esc(KIND_LABEL[it.kind]) + '</span>' : '';
  var verTag = '';
  if (it.versionLabel || it.isLatest === false) {
    verTag = '<span class="tv-badge ' + (it.isLatest !== false ? 'green' : 'amber') + '">'
      + (it.isLatest !== false ? '最新版' : '历史归档') + (it.versionLabel ? (' ' + esc(it.versionLabel)) : '') + '</span>';
  }
  var sizeTag = Number(it.size) > 0 ? '<span class="tv-muted tv-search-meta">' + esc(X.bytesText(it.size)) + '</span>' : '';
  var lvlTag = '';
  var lvlBtn = '';
  if (it.kind === 'indexed_file' && Number(it.spaceId) > 0) {
    if (TV.indexLevelBadge) lvlTag = TV.indexLevelBadge(it.effectiveIndexLevel, it.parseStatus, it.indexLevelOverride);
    lvlBtn = '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-si-lvl="' + i + '">级别</button>';
  }
  return '<div class="tv-explorer-row' + (i === ST.active ? ' selected' : '') + '" data-si="' + i + '">'
    + '<b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(title) + '</b>'
    + lvlTag + kindTag + verTag + sizeTag + lvlBtn + '</div>'
    + (sub ? '<div class="tv-muted" style="padding:0 10px 4px 10px;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(sub) + '</div>' : '');
}
function updateMeta(){
  var box = $('tvSearchMeta');
  if(!box) return;
  var parts = [];
  var it = (ST.active >= 0 && ST.items[ST.active]) ? ST.items[ST.active] : null;
  if(it){
    var p = String(it.fullPath || it.relPath || it.subtitle || it.route || '');
    if(p) parts.push(p);
    if(Number(it.size) > 0) parts.push(X.bytesText(it.size));
    if(Number(it.mtimeMs) > 0) parts.push(X.timeText(it.mtimeMs));
  }
  parts.push((Number(ST.elapsed) > 0 ? Number(ST.elapsed).toFixed(1) : '0.0') + 'ms');
  box.textContent = parts.join(' · ');
}
function setActive(i){
  if(!ST.items.length) ST.active = -1;
  else ST.active = Math.max(0, Math.min(ST.items.length - 1, i));
  var rows = document.querySelectorAll('#tvSearchResults [data-si]');
  for(var k = 0; k < rows.length; k++){
    var on = Number(rows[k].getAttribute('data-si')) === ST.active;
    rows[k].classList.toggle('selected', on);
    if(on && rows[k].scrollIntoView){
      try{ rows[k].scrollIntoView({ block:'nearest' }); }catch(e){}
    }
  }
  updateMeta();
}
function placeholderText(){
  return ST.mode === 'fast'
    ? '输入关键词，立刻列出匹配的文件与资料。'
    : '输入关键词，按正文内容查找相关资料。';
}
async function runSearch(){
  var input = $('tvSearchInput');
  var box = $('tvSearchResults');
  if(!input || !box) return;
  var q = String(input.value || '').trim();
  var my = ++ST.seq;
  if(!q){
    ST.items = []; ST.active = -1; ST.query = ''; ST.elapsed = 0;
    box.innerHTML = '<p class="tv-muted" style="padding:10px 0">' + placeholderText() + '</p>';
    updateMeta();
    return;
  }
  box.innerHTML = '<p class="tv-muted" style="padding:10px 0">正在搜索…</p>';
  var tail = '&includeHistorical=' + (ST.historyOn ? '1' : '0');
  var url = ST.mode === 'fast'
    ? '/api/search/fast?q=' + encodeURIComponent(q) + tail + '&limit=50'
    : '/api/search?q=' + encodeURIComponent(q) + tail;
  try{
    var res = await TV.api('GET', url);
    if(my !== ST.seq) return;
    var d = res || {};
    ST.items = Array.isArray(d.items) ? d.items : [];
    ST.elapsed = Number(d.elapsedMs || 0);
    ST.query = q;
    if(!ST.items.length){
      ST.active = -1;
      box.innerHTML = '<p class="tv-muted" style="padding:10px 0">没有找到匹配的结果，换个关键词试试。</p>';
      updateMeta();
      return;
    }
    box.innerHTML = ST.items.map(rowHtml).join('');
    setActive(0);
  }catch(e){
    if(my !== ST.seq) return;
    ST.items = []; ST.active = -1;
    box.innerHTML = '<p class="tv-error">搜索失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
    updateMeta();
  }
}
function schedule(){
  if(ST.timer) clearTimeout(ST.timer);
  var delay = ST.mode === 'fast' ? 60 : 180;
  ST.timer = setTimeout(function(){ ST.timer = null; runSearch(); }, delay);
}
function setMode(m){
  ST.mode = (m === 'semantic') ? 'semantic' : 'fast';
  var btns = document.querySelectorAll('[data-smode]');
  for(var i = 0; i < btns.length; i++){
    btns[i].classList.toggle('active', btns[i].getAttribute('data-smode') === ST.mode);
  }
  runSearch();
}
function goRoute(it){
  var route = String((it && it.route) || '');
  if(!route) return;
  close();
  location.hash = route;
}
function openActive(){
  var it = ST.items[ST.active];
  if(!it) return;
  var ref = String(it.sourceRef || '');
  if(canPreview(ref)){
    if(TV.previewFile) TV.previewFile(ref, String(it.title || '原件预览'));
    return;
  }
  goRoute(it);
}
function locate(){
  var it = ST.items[ST.active];
  if(!it) return;
  var sid = Number(it.spaceId || 0);
  if(sid && TV.openFileExplorer){
    var initPath = String(it.parentPath || '');
    var highlight = String(it.relPath || '');
    close();
    TV.openFileExplorer(sid, { initialPath: initPath, highlightPath: highlight });
    return;
  }
  goRoute(it);
}
function open(){
  if(isOpen()){ var old = $('tvSearchInput'); if(old) old.focus(); return; }
  if(ST.timer){ clearTimeout(ST.timer); ST.timer = null; }
  var html = '<div id="tvSearchBox">'
    + '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    + '<div class="tv-search-mode">'
    + '<button type="button" data-smode="fast"' + (ST.mode === 'fast' ? ' class="active"' : '') + '>极速索引</button>'
    + '<button type="button" data-smode="semantic"' + (ST.mode === 'semantic' ? ' class="active"' : '') + '>语义正文</button>'
    + '</div>'
    + '<input class="tv-input" id="tvSearchInput" placeholder="输入文件名、扩展名或部门关键词" style="flex:1;min-width:200px">'
    + '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="tvSearchHist"'
    + (ST.historyOn ? ' checked' : '') + '><span>包含历史旧版</span></label>'
    + '</div>'
    + '<div class="tv-search-hint" style="border:1px solid var(--border);border-radius:6px;margin-bottom:8px">单击选中 · 双击/回车打开 · 空格多词 · ext:pdf · dept:财务部 · Tab 切模式 · Ctrl+Enter 定位文件夹</div>'
    + '<div id="tvSearchResults" class="tv-list" style="max-height:50vh;overflow:auto;padding-top:6px"></div>'
    + '<div class="tv-search-meta" id="tvSearchMeta" style="padding:8px 2px 0;white-space:normal;word-break:break-all"></div>'
    + '</div>';
  var content = TV.modal('全站搜索', html);
  if(!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if(modal){ modal.style.maxWidth = '820px'; modal.style.width = '94vw'; }
  var input = $('tvSearchInput');
  var hist = $('tvSearchHist');
  var box = $('tvSearchResults');
  if(input){
    input.oninput = schedule;
    input.onkeydown = function(ev){
      var k = String(ev.key || '');
      if(k === 'Tab'){ ev.preventDefault(); setMode(ST.mode === 'fast' ? 'semantic' : 'fast'); return; }
      if(k === 'ArrowDown'){ ev.preventDefault(); setActive(ST.active + 1); return; }
      if(k === 'ArrowUp'){ ev.preventDefault(); setActive(ST.active - 1); return; }
      if(k === 'Enter'){
        ev.preventDefault();
        if(ST.timer){ clearTimeout(ST.timer); ST.timer = null; }
        if(String(input.value || '').trim() !== ST.query){ runSearch(); return; }
        if(ev.ctrlKey || ev.metaKey){ locate(); return; }
        openActive();
      }
    };
    try{ input.focus(); }catch(e){}
  }
  if(hist) hist.onchange = function(){ ST.historyOn = Boolean(hist.checked); runSearch(); };
  var modeBox = content.querySelector('.tv-search-mode');
  if(modeBox) modeBox.onclick = function(ev){
    var t = ev.target;
    var b = t && t.closest ? t.closest('[data-smode]') : null;
    if(b) setMode(b.getAttribute('data-smode'));
  };
  if(box){
    box.onclick = function(ev){
      var t = ev.target;
      if(!t || !t.closest) return;
      var lb = t.closest('[data-si-lvl]');
      if(lb && TV.openFileLevelModal){
        var idx = Number(lb.getAttribute('data-si-lvl')) || 0;
        var it = ST.items[idx];
        if(it) TV.openFileLevelModal({
          spaceId: Number(it.spaceId || 0), fileId: Number(it.id || 0), name: String(it.title || ''),
          level: String(it.effectiveIndexLevel || ''), parseStatus: String(it.parseStatus || ''),
          override: it.indexLevelOverride || '', onDone: function(){ runSearch(); }
        });
        return;
      }
      var row = t.closest('[data-si]');
      if(!row) return;
      setActive(Number(row.getAttribute('data-si')) || 0);
    };
    box.ondblclick = function(ev){
      var t = ev.target;
      if(!t || !t.closest) return;
      var row = t.closest('[data-si]');
      if(!row) return;
      setActive(Number(row.getAttribute('data-si')) || 0);
      openActive();
    };
  }
  runSearch();
}
function bind(){
  if(bound) return;
  bound = true;
  document.addEventListener('keydown', function(ev){
    if(!(ev.ctrlKey || ev.metaKey) || ev.shiftKey || ev.altKey) return;
    var k = String(ev.key || '').toLowerCase();
    if(k !== 'k') return;
    ev.preventDefault();
    if(isOpen()) close(); else open();
  });
  var btn = $('tv-search-btn');
  if(btn) btn.onclick = function(ev){ if(ev && ev.preventDefault) ev.preventDefault(); open(); };
}
TV.search = { open:open, close:close, bind:bind, setMode:setMode };
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
})();
`
