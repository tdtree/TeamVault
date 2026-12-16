/** 顶栏「? 帮助」与右侧「使用说明」抽屉：首次打开请求 GET /api/help 并缓存，内置零依赖 Markdown 渲染（先转义后渲染，管理员区块高亮）。 */
export const helpDrawerJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var startedFlag = false;
var state = { open:false, loading:false, cached:null };
var TICK = String.fromCharCode(96);
function $(id){ return document.getElementById(id); }
function esc(v){ return TV.esc(v); }
function clearCache(){
  state.cached = null; state.loading = false;
  var body = $('tv-help-body');
  if(body) body.innerHTML = '<p class="tv-muted">正在加载使用说明…</p>';
  if(state.open) loadHelp();
}
/* 行内 Markdown：先转义，再处理行内代码与加粗（反引号用字符码避免嵌套模板） */
function inlineMd(text){
  var s = String(text === undefined || text === null ? '' : text);
  var ticks = 0;
  for(var t=0;t<s.length;t++){ if(s.charAt(t) === TICK) ticks++; }
  if(ticks % 2 === 1) s += TICK;
  var parts = s.split(TICK);
  var out = '';
  for(var i=0;i<parts.length;i++){
    var seg = esc(parts[i]);
    if(i % 2 === 1) out += '<code class="tv-help-code">' + seg + '</code>';
    else out += seg.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }
  return out;
}
function listItemOf(line){
  var m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(String(line || ''));
  if(!m) return null;
  return { indent: m[1].replace(/\t/g, '  ').length, ordered: /\d/.test(m[2]), text: m[3] };
}
function renderList(items){
  if(!items.length) return '';
  var html = '';
  var stack = [];
  for(var i=0;i<items.length;i++){
    var it = items[i];
    var tag = it.ordered ? 'ol' : 'ul';
    while(stack.length && it.indent < stack[stack.length - 1].indent){
      html += '</li></' + stack.pop().tag + '>';
    }
    if(!stack.length || it.indent > stack[stack.length - 1].indent){
      html += '<' + tag + ' class="tv-help-list"><li>' + inlineMd(it.text);
      stack.push({ indent:it.indent, tag:tag });
    }else{ html += '</li><li>' + inlineMd(it.text); }
  }
  while(stack.length){ html += '</li></' + stack.pop().tag + '>'; }
  return html;
}
function splitRow(line){
  var s = String(line || '').trim();
  if(s.charAt(0) === '|') s = s.slice(1);
  if(s.charAt(s.length - 1) === '|') s = s.slice(0, s.length - 1);
  var cells = s.split('|');
  for(var i=0;i<cells.length;i++) cells[i] = cells[i].trim();
  return cells;
}
function isTableSep(line){
  var s = String(line || '').trim();
  return s.indexOf('-') >= 0 && /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(s);
}

/* 区块 Markdown：标题 / 分隔线 / 引用 / 列表 / 表格 / 管理员区块，其余按普通文本转义 */
function renderMarkdown(md){
  var text = String(md === undefined || md === null ? '' : md).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  var lines = text.split('\n');
  var out = [];
  var para = [];
  var i = 0;
  function flushPara(){
    if(!para.length) return;
    out.push('<p class="tv-help-p">' + inlineMd(para.join(' ')) + '</p>');
    para = [];
  }
  while(i < lines.length){
    var line = lines[i], trimmed = line.trim();
    if(!trimmed){ flushPara(); i++; continue; }
    if(trimmed === ':::admin-only'){
      flushPara(); var inner = []; i++;
      while(i < lines.length && lines[i].trim() !== ':::'){ inner.push(lines[i]); i++; }
      if(i < lines.length && lines[i].trim() === ':::') i++;
      out.push('<div class="tv-help-admin"><div class="tv-help-admin-tag">管理员专属</div>'
        + renderMarkdown(inner.join('\n')) + '</div>');
      continue;
    }
    var hm = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if(hm){
      flushPara(); var lv = hm[1].length;
      out.push('<h' + lv + ' class="tv-help-h">' + inlineMd(hm[2]) + '</h' + lv + '>');
      i++; continue;
    }
    if(/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)){
      flushPara(); out.push('<hr class="tv-help-hr">'); i++; continue;
    }
    if(trimmed.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])){
      flushPara();
      var header = splitRow(trimmed), rows = [];
      i += 2;
      while(i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0){ rows.push(splitRow(lines[i])); i++; }
      var thtml = '<table class="tv-table tv-help-table"><thead><tr>';
      for(var h=0;h<header.length;h++) thtml += '<th>' + inlineMd(header[h]) + '</th>';
      thtml += '</tr></thead><tbody>';
      for(var r=0;r<rows.length;r++){
        thtml += '<tr>';
        for(var c=0;c<header.length;c++) thtml += '<td>' + inlineMd(rows[r][c] === undefined ? '' : rows[r][c]) + '</td>';
        thtml += '</tr>';
      }
      out.push(thtml + '</tbody></table>'); continue;
    }
    if(trimmed.charAt(0) === '>'){
      flushPara(); var qlines = [];
      while(i < lines.length && lines[i].trim().charAt(0) === '>'){
        qlines.push(lines[i].trim().replace(/^>\s?/, '')); i++;
      }
      out.push('<blockquote class="tv-help-quote">' + renderMarkdown(qlines.join('\n')) + '</blockquote>');
      continue;
    }
    if(listItemOf(line)){
      flushPara();
      var items = [];
      while(i < lines.length){
        var cur = lines[i];
        if(!cur.trim()) break;
        var li = listItemOf(cur);
        if(li){ items.push(li); i++; continue; }
        if(/^\s+/.test(cur) && items.length){
          items[items.length - 1].text += ' ' + cur.trim(); i++; continue;
        }
        break;
      }
      out.push(renderList(items)); continue;
    }
    para.push(trimmed); i++;
  }
  flushPara();
  return out.join('\n');
}

/* 抽屉加载与交互：首次打开请求并缓存，失败不缓存并可重试 */
function renderBody(){
  var body = $('tv-help-body');
  if(!body) return;
  if(state.loading){ body.innerHTML = '<p class="tv-muted">正在加载使用说明…</p>'; return; }
  if(!state.cached){
    body.innerHTML = '<div class="tv-help-error"><p class="tv-error">使用说明暂时没能加载出来，请稍后重试。</p>'
      + '<button type="button" class="tv-btn tv-btn-primary" id="tv-help-retry">重试</button></div>';
    var retry = $('tv-help-retry');
    if(retry) retry.onclick = function(){ loadHelp(); };
    return;
  }
  body.innerHTML = renderMarkdown(state.cached.markdown);
}
function loadHelp(){
  if(state.loading) return;
  if(state.cached){ renderBody(); return; }
  state.loading = true; renderBody();
  TV.api('GET','/api/help').then(function(data){
    state.loading = false;
    state.cached = { markdown:(data && data.markdown) || '', isAdmin:Boolean(data && data.isAdmin) };
    renderBody();
  }).catch(function(){
    state.loading = false; state.cached = null; renderBody();
  });
}
function openHelp(){
  state.open = true;
  var d = $('tv-help-drawer'), mask = $('tv-help-mask');
  if(d){ d.removeAttribute('hidden'); d.classList.add('open'); }
  if(mask){ mask.removeAttribute('hidden'); mask.classList.add('show'); }
  loadHelp();
}
function closeHelp(){
  state.open = false;
  var d = $('tv-help-drawer'), mask = $('tv-help-mask');
  if(d){ d.classList.remove('open'); d.setAttribute('hidden','hidden'); }
  if(mask){ mask.classList.remove('show'); mask.setAttribute('hidden','hidden'); }
}

function start(){
  if(startedFlag) return;
  startedFlag = true;
  var btn = $('tv-help-btn');
  if(btn) btn.onclick = function(){ if(state.open) closeHelp(); else openHelp(); };
  var closeBtn = $('tv-help-close');
  if(closeBtn) closeBtn.onclick = closeHelp;
  var mask = $('tv-help-mask');
  if(mask) mask.onclick = closeHelp;
  document.addEventListener('keydown', function(ev){
    if(ev.key === 'Escape' && state.open) closeHelp();
  });
}

TV.help = { start:start, open:openHelp, close:closeHelp, clearCache:clearCache, isOpen:function(){ return state.open; } };
})();
`
