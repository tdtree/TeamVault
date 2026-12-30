/**
 * 右侧「引用来源与原件」抽屉：展示引用片段、标题/路径/页码/日期，
 * 提供查看原件、下载原件、复制局域网路径（按 source_ref 解析空间前缀）。
 */
export const citationJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var list = [];

function $(id){ return document.getElementById(id); }
function esc(v){ return TV.esc(v); }
function drawerEl(){ return $('tv-citation-drawer'); }
function bodyEl(){ return $('tv-citation-body'); }

function findCitation(index){
  var idx = Number(index);
  for(var i=0;i<list.length;i++){
    var c = list[i] || {};
    if(Number(c.index) === idx) return c;
  }
  if(idx >= 1 && idx <= list.length) return list[idx - 1] || {};
  if(idx >= 0 && idx < list.length) return list[idx] || {};
  return null;
}
function canDl(){
  return (typeof TV.canDownload === 'function') ? TV.canDownload() : Boolean(TV.can && (TV.can('is_admin') || TV.can('can_download')));
}
function previewUrl(ref, download){
  return '/api/files/preview?source_ref=' + encodeURIComponent(String(ref || '')) + (download ? '&download=1' : '');
}
function lanPathFor(ref){
  var s = String(ref || '');
  if(s.indexOf('nas:') !== 0) return '';
  var rest = s.slice(4);
  var sep = rest.indexOf(':');
  if(sep <= 0) return '';
  var spaceId = rest.slice(0, sep);
  var rel = rest.slice(sep + 1);
  var spaces = (TV.state && TV.state.spaces) || [];
  var sp = null;
  for(var i=0;i<spaces.length;i++){
    if(String(spaces[i].id) === String(spaceId)){ sp = spaces[i]; break; }
  }
  if(!sp) return '';
  var prefix = String(sp.lan_path_prefix || '').trim();
  if(!prefix) return '';
  var relMain = rel.split('::')[0];
  return prefix.replace(/[\\/]+$/,'') + '/' + relMain.replace(/^[\\/]+/,'');
}
function copyLanPath(ref){
  var path = lanPathFor(ref);
  if(!path){
    TV.toast('该空间未配置局域网路径前缀，请联系管理员在空间设置里填写','warn');
    return;
  }
  TV.copyText(path).then(function(){
    TV.toast('局域网路径已复制','ok');
  }).catch(function(){
    TV.toast('复制失败，请手动选择路径复制','warn');
  });
}
function close(){
  var d = drawerEl();
  if(!d) return;
  d.classList.remove('open');
  d.setAttribute('hidden','hidden');
}
function render(c){
  var d = drawerEl();
  var body = bodyEl();
  if(!d || !body) return;
  c = c || {};
  var title = c.title || c.source_path || '来源';
  var ref = c.source_ref || '';
  var html = '<div class="tv-muted">引用 [' + esc(c.index !== undefined && c.index !== null ? c.index : '') + ']</div>';
  html += '<div class="tv-section-title" style="margin-top:4px">' + esc(title) + '</div>';
  if(c.source_path && c.source_path !== title){
    html += '<div class="tv-muted" style="word-break:break-all">路径：' + esc(c.source_path) + '</div>';
  }
  var meta = [];
  if(c.page_hint) meta.push('页码：' + c.page_hint);
  if(c.file_mtime_date) meta.push('文件日期：' + c.file_mtime_date);
  if(c.kind) meta.push('类型：' + c.kind);
  if(meta.length) html += '<div class="tv-muted">' + esc(meta.join(' · ')) + '</div>';
  var snippet = c.snippet || c.content || '';
  if(snippet){
    html += '<div class="tv-card" style="margin-top:10px"><div class="tv-muted" style="margin-bottom:4px">相关内容片段</div>'
      + '<div style="white-space:pre-wrap"><mark class="tv-cite-hl">' + esc(snippet) + '</mark></div></div>';
  }
  if(ref){
    html += '<div class="tv-row" style="margin-top:12px">'
      + '<button type="button" class="tv-btn tv-btn-primary" data-cit-preview="1">查看原件</button>'
      + '<button type="button" class="tv-btn tv-btn-ghost" data-cit-copy="1">复制局域网路径</button>'
      + (canDl() ? ('<a class="tv-btn tv-btn-ghost tv-btn-sm" href="' + esc(previewUrl(ref, true)) + '" target="_blank" rel="noopener" download>下载原件</a>') : '')
      + '</div>';
    if(String(ref).indexOf('nas:') === 0){
      var lp = lanPathFor(ref);
      html += '<div class="tv-muted" style="margin-top:6px;word-break:break-all">局域网路径：'
        + (lp ? esc(lp) : '未配置前缀') + '</div>';
    }
  }else{
    html += '<div class="tv-muted" style="margin-top:10px">该条引用没有可预览的原件附件。</div>';
  }
  if(list.length > 1){
    html += '<div class="tv-drawer-section" style="margin-top:14px"><h4>本次回答的其他引用</h4>';
    for(var i=0;i<list.length;i++){
      var item = list[i] || {};
      var ii = item.index !== undefined && item.index !== null ? item.index : (i + 1);
      html += '<button type="button" class="tv-chip" style="margin:2px 4px 2px 0" data-cit-jump="' + esc(ii) + '">['
        + esc(ii) + '] ' + esc(item.title || item.source_path || '来源') + '</button>';
    }
    html += '</div>';
  }
  body.innerHTML = html;
  var pvBtn = body.querySelector('[data-cit-preview]');
  if(pvBtn) pvBtn.onclick = function(){
    if(TV.previewFile) TV.previewFile(ref, title, lanPathFor(ref));
  };
  var copyBtn = body.querySelector('[data-cit-copy]');
  if(copyBtn) copyBtn.onclick = function(){ copyLanPath(ref); };
  var jumps = body.querySelectorAll('[data-cit-jump]');
  for(var j=0;j<jumps.length;j++){
    jumps[j].onclick = function(){ open(Number(this.getAttribute('data-cit-jump'))); };
  }
  d.removeAttribute('hidden');
  d.classList.add('open');
  var closeBtn = $('tv-citation-close');
  if(closeBtn) closeBtn.onclick = close;
}
function open(index){
  var c = findCitation(index);
  if(!c){ TV.toast('该引用暂无详细信息','warn'); return; }
  render(c);
}

TV.cit = {
  set: function(citations){ list = Array.isArray(citations) ? citations.slice() : []; },
  open: open,
  close: close
};
var closeBtn = document.getElementById('tv-citation-close');
if(closeBtn) closeBtn.onclick = close;
})();
`
