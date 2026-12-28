/**
 * 弹窗式文件夹浏览（.tv-explorer-modal）：面包屑 + 返回上一级 + 目录内筛选 + 列表/网格切换 + 分页加载更多，
 * 双击文件夹进入、双击文件拉起叠加预览（同目录图片作为左右切换兄弟项）。
 */
export const fileExplorerJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var X = TV.fpExt || {};
var IMG = ['png','jpg','jpeg','webp','gif','bmp','svg'];
var PAGE_LIMIT = 200;
var F = null;
var REQ = 0;
function icon(name, size){ return (typeof TV.icon === 'function') ? TV.icon(name, size) : ''; }
function canManage(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_manage_kb')))}
function crumbsHtml(){
  var html='<button type="button" class="tv-btn tv-btn-ghost" data-fx-act="dir" data-fx-path="">根目录</button>';
  var segs=String(F.path||'').split('/').filter(Boolean),acc='';
  for(var i=0;i<segs.length;i++){acc=acc?(acc+'/'+segs[i]):segs[i];html+='<span class="tv-muted">/</span><button type="button" class="tv-btn tv-btn-ghost" data-fx-act="dir" data-fx-path="'+esc(acc)+'">'+esc(segs[i])+'</button>'}
  return html;
}
function rowsModel(){
  var kw=String(F.filter||'').trim().toLowerCase(),out=[];
  for(var i=0;i<F.dirs.length;i++){
    var d=F.dirs[i]||{},name=String(d.name||d.relPath||'');
    if(kw&&name.toLowerCase().indexOf(kw)<0)continue;
    out.push({kind:'dir',name:name,path:String(d.relPath||d.path||''),ref:'',size:0,ext:'',
      level:String(d.effective_level||'meta_only'),ruleSource:String(d.rule_source||'space_default'),
      allowOcr:Boolean(d.allow_ocr),allowLedger:Boolean(d.allow_ledger),contextNote:String(d.context_note||'')});
  }
  for(var j=0;j<F.files.length;j++){
    var f=F.files[j]||{},fn=String(f.name||f.relPath||'');
    if(kw&&fn.toLowerCase().indexOf(kw)<0)continue;
    var rel=String(f.relPath||f.path||'');
    out.push({kind:'file',id:Number(f.file_id||f.id||0),name:fn,path:rel,
      ref:String(f.source_ref||('nas:'+F.sid+':'+rel)),size:Number(f.size||f.file_size||0),
      ext:String(f.file_ext||f.ext||X.extOf(fn)).toLowerCase(),level:String(f.effective_index_level||'meta_only'),
      parseStatus:String(f.parse_status||''),override:f.index_level_override||null,oosDays:f.cleanup_days_left});
  }
  return out;
}
function attrs(it){
  return ' data-fx-row="1" data-fx-kind="'+it.kind+'" data-fx-id="'+String(it.id||0)+'" data-fx-name="'+X.escAttr(it.name)
    +'" data-fx-path="'+X.escAttr(it.path)+'" data-fx-ref="'+X.escAttr(it.ref)+'" data-fx-level="'+X.escAttr(it.level||'')
    +'" data-fx-pstat="'+X.escAttr(it.parseStatus||'')+'" data-fx-rsrc="'+X.escAttr(it.ruleSource||'')
    +'" data-fx-ocr="'+(it.allowOcr?'1':'0')+'" data-fx-ledger="'+(it.allowLedger?'1':'0')
    +'" data-fx-note="'+X.escAttr(it.contextNote||'')+'" data-fx-ovr="'+X.escAttr(it.override||'')+'" tabindex="0"';
}
function levelHtml(it,editable){
  var isDir=it.kind==='dir';
  var lvl=TV.indexLevelBadge?TV.indexLevelBadge(it.level,isDir?'':it.parseStatus,isDir?(it.ruleSource==='direct'):it.override,{oosDaysLeft:isDir?null:it.oosDays}):'';
  if(!lvl)return '';
  return editable?('<span data-fx-act="level" style="display:inline-flex">'+lvl+'</span>'):('<span style="display:inline-flex;opacity:.9">'+lvl+'</span>');
}
function rowActions(it){
  if(it.kind==='dir')return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fx-act="open">打开</button>';
  return (F&&typeof F.onPick==='function'?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-fx-act="pick">选取</button> ':'')
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fx-act="preview">预览</button>';
}
function moreHtml(){
  if(!F||!F.hasMore)return '';
  var shown=F.dirs.length+F.files.length,tot=Math.max(shown,Number(F.total||0));
  return '<div style="padding:10px;text-align:center"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fx-act="more"'+(F.loadingMore?' disabled':'')+'>'
    +(F.loadingMore?'正在加载更多…':('加载更多（已显示 '+shown+' / 共 '+tot+' 项）'))+'</button></div>';
}
function listHtml(list){
  var ed=canManage(),html='<div style="padding:6px">';
  for(var i=0;i<list.length;i++){
    var it=list[i],isDir=it.kind==='dir';
    var sw=(ed&&TV.ragSwitchHtml)?TV.ragSwitchHtml(it.level,'data-fx-act="toggle"'):'';
    html+='<div class="tv-explorer-row"'+attrs(it)+'><span style="display:inline-flex;align-items:center;color:var(--muted)">'+icon(isDir?'folder':'file',16)+'</span>'
      +'<b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(it.name)+'</b>'
      +(!isDir?'<span class="tv-badge">'+esc(it.ext.toUpperCase()||'文件')+'</span><span class="tv-muted tv-search-meta">'+esc(X.bytesText(it.size))+'</span>':'')
      +levelHtml(it,ed)+sw+rowActions(it)+'</div>';
  }
  return html+'</div>'+moreHtml();
}
function gridHtml(list){
  var ed=canManage(),html='<div class="tv-explorer-grid">';
  for(var i=0;i<list.length;i++){
    var it=list[i];
    html+='<div class="tv-explorer-card"'+attrs(it)+'><span style="display:inline-flex;align-items:center;color:var(--muted)">'+icon(it.kind==='dir'?'folder':'file',20)+'</span>'
      +'<b style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(it.name)+'</b>'
      +'<span class="tv-muted">'+(it.kind==='dir'?'文件夹':esc((it.ext.toUpperCase()||'文件')+' · '+X.bytesText(it.size)))+'</span>'
      +levelHtml(it,ed)+rowActions(it)+'</div>';
  }
  return html+'</div>'+moreHtml();
}
function bodyHtml(){
  var list=rowsModel();
  if(!F.dirs.length&&!F.files.length)return '<p class="tv-muted" style="padding:20px">当前目录为空。</p>';
  if(!list.length)return '<p class="tv-muted" style="padding:20px">当前目录内没有匹配「'+esc(F.filter)+'」的内容。</p>';
  return F.view==='grid'?gridHtml(list):listHtml(list);
}
function markSelected(){
  if(!F||!F.el)return;
  var rows=F.el.querySelectorAll('[data-fx-row]');
  for(var i=0;i<rows.length;i++)rows[i].classList.toggle('selected',String(rows[i].getAttribute('data-fx-path'))===String(F.selected));
}
function render(){
  if(!F||!F.el)return;
  var crumbs=F.el.querySelector('[data-fx-crumbs]');if(crumbs)crumbs.innerHTML=crumbsHtml();
  var cnt=F.el.querySelector('[data-fx-count]'),shown=F.dirs.length+F.files.length;
  var totTxt=(F.hasMore&&Number(F.total)>shown)?(' / 共 '+Number(F.total)+' 项'):'';
  if(cnt)cnt.textContent=F.dirs.length+' 个文件夹 · '+F.files.length+' 个文件'+totTxt;
  var vbtns=F.el.querySelectorAll('[data-fx-act="view"]');
  for(var i=0;i<vbtns.length;i++)vbtns[i].className='tv-btn '+(vbtns[i].getAttribute('data-fx-view')===F.view?'tv-btn-primary':'tv-btn-ghost');
  var body=F.el.querySelector('[data-fx-body]');if(body)body.innerHTML=bodyHtml();
  markSelected();
}
function siblingsOfImages(){
  var out = [];
  if (!F) return out;
  for (var i = 0; i < F.files.length; i++) {
    var f = F.files[i] || {};
    var name = String(f.name || '');
    var ext = String(f.file_ext || f.ext || X.extOf(name)).toLowerCase();
    if (IMG.indexOf(ext) < 0) continue;
    out.push({ sourceRef: String(f.source_ref || ('nas:' + F.sid + ':' + String(f.relPath || ''))), title: name, ext: ext });
  }
  return out;
}
function lanFor(rel){
  if (!F || !F.prefix) return '';
  var path = String(rel || '').replace(/^[\\/]+/, '');
  return path ? (F.prefix.replace(/[\\/]+$/, '') + '/' + path) : '';
}
function previewRow(row){
  if (!row || !TV.previewFile) return;
  var ref = row.getAttribute('data-fx-ref') || '';
  if (!ref) return;
  var lan = lanFor(row.getAttribute('data-fx-path') || '');
  TV.previewFile(ref, row.getAttribute('data-fx-name') || '原件预览', lan, { siblings: siblingsOfImages(), lanPath: lan });
}
function openRow(row){
  if (!row || !F) return;
  if (row.getAttribute('data-fx-kind') === 'dir') { load(row.getAttribute('data-fx-path') || '', false); return; }
  previewRow(row);
}
function load(path, append){
  if (!F) return;
  if (append && F.loadingMore) return;
  if (!append) {
    F.path = String(path || '');
    F.offset = 0; F.total = 0; F.hasMore = false; F.loadingMore = false;
    var crumbs = F.el.querySelector('[data-fx-crumbs]');
    if (crumbs) crumbs.innerHTML = crumbsHtml();
    var body = F.el.querySelector('[data-fx-body]');
    if (body) body.innerHTML = '<p class="tv-muted" style="padding:20px">正在加载目录…</p>';
  } else {
    F.loadingMore = true; render();
  }
  var seq = ++REQ;
  var qs = 'path=' + encodeURIComponent(F.path) + '&limit=' + PAGE_LIMIT + '&offset=' + F.offset;
  TV.api('GET', '/api/spaces/' + F.sid + '/tree?' + qs).then(function(res){
    if (!F || seq !== REQ || !F.el || F.el.isConnected === false) return;
    var d = res || {};
    var nd = Array.isArray(d.dirs) ? d.dirs : [];
    var nf = Array.isArray(d.files) ? d.files : [];
    F.dirs = append ? F.dirs.concat(nd) : nd;
    F.files = append ? F.files.concat(nf) : nf;
    F.offset = d.nextOffset !== undefined ? Number(d.nextOffset) : (F.offset + nd.length + nf.length);
    F.total = Number(d.total !== undefined ? d.total : (F.dirs.length + F.files.length));
    F.hasMore = Boolean(d.hasMore);
    F.loadingMore = false;
    render();
    if (!append) focusHighlight();
  }).catch(function(e){
    if (!F || seq !== REQ || !F.el) return;
    F.loadingMore = false;
    if (append) { TV.toast((e && e.message) || '加载更多失败', 'err'); render(); return; }
    var box = F.el.querySelector('[data-fx-body]');
    if (box) box.innerHTML = '<p class="tv-error" style="padding:20px">目录加载失败：' + esc((e && e.message) || '') + '</p>';
  });
}
function focusHighlight(){
  if (!F || !F.highlight) return;
  var target = String(F.highlight);
  var rows = F.el.querySelectorAll('[data-fx-row]');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].getAttribute('data-fx-path')) !== target) continue;
    F.selected = target; markSelected();
    if (rows[i].scrollIntoView) { try { rows[i].scrollIntoView({ block: 'center' }); } catch (e) { rows[i].scrollIntoView(); } }
    F.highlight = ''; return;
  }
}
function select(row){
  if (!F || !row) return;
  F.selected = String(row.getAttribute('data-fx-path') || ''); markSelected();
}
function onContentClick(ev){
  var t = ev.target;
  if (!t || !t.closest || !F) return;
  var btn = t.closest('[data-fx-act]');
  if (btn) {
    var act = btn.getAttribute('data-fx-act');
    if (act === 'up') { var segs = String(F.path || '').split('/').filter(Boolean); segs.pop(); load(segs.join('/'), false); return; }
    if (act === 'dir') { load(btn.getAttribute('data-fx-path') || '', false); return; }
    if (act === 'more') { load(F.path, true); return; }
    if (act === 'view') { F.view = btn.getAttribute('data-fx-view') === 'grid' ? 'grid' : 'list'; render(); return; }
    if (act === 'close') { TV.fileExplorerClose(); return; }
    if (act === 'level' || act === 'toggle') {
      if (TV.handleExplorerLevelAction) TV.handleExplorerLevelAction(F, btn, function(){ load(F.path, false); });
      return;
    }
    if (act === 'pick') {
      var prow = btn.closest('[data-fx-row]');
      if (prow && F.onPick) {
        var pref = prow.getAttribute('data-fx-ref') || '';
        var pname = prow.getAttribute('data-fx-name') || '';
        var plan = lanFor(prow.getAttribute('data-fx-path') || '');
        var fn = F.onPick;
        TV.fileExplorerClose();
        try { fn(pref, pname, plan); } catch (e) {}
      }
      return;
    }
    var host = btn.closest('[data-fx-row]');
    if (host) { select(host); openRow(host); }
    return;
  }
  var row = t.closest('[data-fx-row]');
  if (row) select(row);
}
function onContentDblClick(ev){
  var t = ev.target;
  if (!t || !t.closest || t.closest('[data-fx-act]')) return;
  var row = t.closest('[data-fx-row]');
  if (row) openRow(row);
}
function onContentKey(ev){
  if (String(ev.key || '') !== 'Enter') return;
  var t = ev.target;
  if (!t || !t.closest || t.closest('[data-fx-act]')) return;
  var row = t.closest('[data-fx-row]');
  if (!row) return;
  ev.preventDefault(); select(row); openRow(row);
}
TV.openFileExplorer = function(spaceId, opts){
  var o = opts || {};
  var sid = Number(spaceId) || 0;
  if (!sid) { TV.toast('缺少空间编号，无法浏览', 'warn'); return; }
  var initPath = String(o.initialPath || '');
  var highlight = String(o.highlightPath || '');
  if (!initPath && highlight) { var segs = highlight.split('/'); segs.pop(); initPath = segs.join('/'); }
  var html = '<div style="display:flex;flex-direction:column;min-height:0">'
    + '<div class="tv-explorer-bar">'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fx-act="up">返回上一级</button>'
    + '<div class="tv-explorer-crumbs" data-fx-crumbs></div>'
    + '<input class="tv-input" data-fx-filter placeholder="在当前目录中筛选" style="width:170px">'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fx-act="view" data-fx-view="list">列表</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fx-act="view" data-fx-view="grid">网格</button></div>'
    + '<div data-fx-body style="min-height:240px;max-height:58vh;overflow:auto"></div>'
    + '<div class="tv-explorer-bar" style="border-top:1px solid var(--border);border-bottom:none">'
    + '<span class="tv-muted" data-fx-count></span><span style="flex:1"></span>'
    + '<span class="tv-muted">双击文件夹进入，双击文件预览</span></div></div>';
  var oldOv = document.getElementById('tv-explorer-overlay');
  if (oldOv && oldOv.parentNode) oldOv.parentNode.removeChild(oldOv);
  var ov = document.createElement('div');
  ov.id = 'tv-explorer-overlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:88;display:flex;align-items:center;justify-content:center;padding:12px';
  ov.innerHTML = '<div class="tv-modal-mask" data-fx-close="1"></div>'
    + '<div class="tv-modal tv-explorer-modal" role="dialog" aria-modal="true" style="margin:0">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">' + esc(o.spaceName ? ('文件浏览 · ' + String(o.spaceName)) : '文件浏览') + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fx-close="1" aria-label="关闭">×</button></div>'
    + '<div class="tv-modal-body" style="padding:0">' + html + '</div></div>';
  document.body.appendChild(ov);
  var content = ov.querySelector('.tv-modal-body');
  if (!content) return;
  var closeBtns = ov.querySelectorAll('[data-fx-close]');
  for (var ci = 0; ci < closeBtns.length; ci++) closeBtns[ci].onclick = function(){ TV.fileExplorerClose(); };
  F = { sid: sid, prefix: String(o.lanPathPrefix || ''), path: initPath, view: 'list', filter: '',
    selected: '', highlight: highlight, dirs: [], files: [], total: 0, offset: 0, hasMore: false, loadingMore: false,
    el: content, onPick: (typeof o.onPick === 'function' ? o.onPick : null) };
  content.onclick = onContentClick; content.ondblclick = onContentDblClick; content.onkeydown = onContentKey;
  var input = content.querySelector('[data-fx-filter]');
  if (input) input.oninput = function(){ if (F) { F.filter = String(input.value || ''); render(); } };
  load(initPath, false);
};
TV.fileExplorerClose = function(){
  F = null;
  var ov = document.getElementById('tv-explorer-overlay');
  if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
};
})();
`
