/**
 * 全站搜索弹窗（Ctrl+K / Cmd+K）：分组展示知识文档、证照、合同与部门成果。
 * 支持包含历史旧版、版本徽标、CAD 徽标与一键预览/下载/打开。
 */
export const searchModalJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var bound = false;
var timer = null;
var seq = 0;
var historyOn = false;
var GROUP = { kb_doc:'知识文档', company_cert:'企业证照', registered_staff:'注册人员', contract:'合同', workspace_file:'部门成果' };
function $(id){ return document.getElementById(id); }
function isOpen(){ return Boolean($('tvSearchBox')); }
function close(){
  if(!isOpen()) return;
  if(timer){ clearTimeout(timer); timer = null; }
  TV.closeModal();
}
function escAttr(v){ return esc(v).replace(/\n/g,' '); }
var bp='bl'+'ob';
function canPreview(ref){
  var s=String(ref || '');
  return s.indexOf('nas:')===0 || s.indexOf('output:')===0 || s.indexOf(bp+':')===0;
}
function previewUrl(ref, dl){
  return '/api/files/preview?source_ref=' + encodeURIComponent(String(ref || '')) + (dl ? '&download=1' : '');
}
function itemHtml(it){
  var title = String(it.title || '未命名条目');
  var ref = String(it.sourceRef || '');
  var cad = /\.dwg($|[?#])/i.test(title + ' ' + ref);
  var latest = it.isLatest !== false;
  var html = '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--border)">';
  html += '<div style="flex:1;min-width:180px"><div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">';
  html += '<b>' + esc(title) + '</b>';
  html += '<span class="tv-badge ' + (latest ? 'green' : 'amber') + '">' + (latest ? '最新版' : '历史归档') + (it.versionLabel ? (' ' + esc(it.versionLabel)) : '') + '</span>';
  html += cad ? '<span class="tv-badge blue">.dwg CAD</span>' : '';
  html += '</div>';
  if(it.subtitle) html += '<div class="tv-muted" style="margin-top:2px">' + esc(it.subtitle) + '</div>';
  html += '</div>';
  if(canPreview(ref)){
    html += '<button type="button" class="tv-btn tv-btn-ghost" data-sr-preview="' + escAttr(ref) + '" data-sr-title="' + escAttr(title) + '">预览原件</button>';
    html += '<a class="tv-btn tv-btn-ghost" href="' + esc(previewUrl(ref, true)) + '" target="_blank" rel="noopener" download>下载</a>';
  }
  if(it.route) html += '<button type="button" class="tv-btn tv-btn-primary" data-sr-open="' + escAttr(it.route) + '">打开</button>';
  return html + '</div>';
}
function renderResults(res){
  var box = $('tvSearchResults');
  if(!box) return;
  var items = (res && res.items) || [];
  if(!items.length){ box.innerHTML = '<p class="tv-muted" style="padding:10px 0">没有找到匹配的结果，换个关键词试试。</p>'; return; }
  var groups = {};
  var order = [];
  for(var i=0;i<items.length;i++){
    var it = items[i] || {};
    var key = String(it.kind || 'other');
    if(!groups[key]){ groups[key] = []; order.push(key); }
    groups[key].push(it);
  }
  var html = '<div class="tv-muted" style="margin-bottom:6px">共 ' + Number(res.total || items.length) + ' 条结果</div>';
  for(var g=0;g<order.length;g++){
    var k = order[g];
    html += '<div class="tv-drawer-section"><h4>' + esc(GROUP[k] || k) + ' (' + groups[k].length + ')</h4>';
    for(var j=0;j<groups[k].length;j++) html += itemHtml(groups[k][j]);
    html += '</div>';
  }
  box.innerHTML = html;
}
async function runSearch(){
  var input = $('tvSearchInput');
  var box = $('tvSearchResults');
  if(!input || !box) return;
  var q = String(input.value || '').trim();
  var my = ++seq;
  if(!q){ box.innerHTML = '<p class="tv-muted" style="padding:10px 0">输入关键词搜索知识文档、证照、合同与部门成果。</p>'; return; }
  box.innerHTML = '<p class="tv-muted">正在搜索…</p>';
  try{
    var res = await TV.api('GET','/api/search?q=' + encodeURIComponent(q) + '&includeHistorical=' + (historyOn ? '1' : '0'));
    if(my !== seq) return;
    renderResults(res || { items:[], total:0 });
  }catch(e){
    if(my !== seq) return;
    box.innerHTML = '<p class="tv-error">搜索失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
function schedule(){
  if(timer) clearTimeout(timer);
  timer = setTimeout(function(){ timer = null; runSearch(); }, 220);
}
function open(){
  if(isOpen()){ var old = $('tvSearchInput'); if(old) old.focus(); return; }
  var html = '<div id="tvSearchBox">'
    + '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    + '<input class="tv-input" id="tvSearchInput" placeholder="搜索知识文档、证照、合同、部门成果" style="flex:1;min-width:220px">'
    + '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="tvSearchHist"' + (historyOn ? ' checked' : '') + '><span>包含历史旧版</span></label>'
    + '</div><div id="tvSearchResults" class="tv-list"></div></div>';
  var content = TV.modal('全站搜索', html);
  if(!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if(modal){ modal.style.maxWidth = '780px'; modal.style.width = '94vw'; }
  var input = $('tvSearchInput');
  var hist = $('tvSearchHist');
  if(input){
    input.oninput = schedule;
    input.onkeydown = function(ev){ if(ev.key === 'Enter'){ if(timer){ clearTimeout(timer); timer = null; } runSearch(); } };
    try{ input.focus(); }catch(e){}
  }
  if(hist) hist.onchange = function(){ historyOn = Boolean(hist.checked); runSearch(); };
  var box = $('tvSearchResults');
  if(box) box.onclick = function(ev){
    var t = ev.target;
    if(!t || !t.closest) return;
    var pv = t.closest('[data-sr-preview]');
    if(pv){
      var ref = pv.getAttribute('data-sr-preview');
      var title = pv.getAttribute('data-sr-title') || '原件预览';
      if(TV.previewFile){ TV.previewFile(ref, title); }
      return;
    }
    var op = t.closest('[data-sr-open]');
    if(op){
      var route = op.getAttribute('data-sr-open');
      close();
      if(route) location.hash = route;
    }
  };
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
TV.search = { open:open, close:close, bind:bind };
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
})();
`
