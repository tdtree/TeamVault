/**
 * 预览纯辅助层：后缀分类、Markdown 安全排版、多工作表表格渲染、体积与时间格式化。
 * 一律先做 HTML 转义再渲染，零三方依赖、零外网请求。
 */
export const filePreviewExtJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var BT = String.fromCharCode(96);
var FENCE = new RegExp('^\\s*' + BT + BT + BT);
var INLINE_CODE = new RegExp(BT + '([^' + BT + ']+)' + BT, 'g');
var IMG=['png','jpg','jpeg','webp','gif','bmp','svg'];
var VIDEO=['mp4','webm','mov','m4v','mkv','avi'];
var AUDIO=['mp3','wav','m4a','ogg','aac','flac','opus'];
var DOC=['md','markdown','docx','doc','pptx','ppt'];
var CODE=['txt','json','log','xml','yaml','yml','sql'];
function escAttr(v){ return esc(v).replace(/\n/g,' '); }
function extOf(name){
  var clean=String(name||'').toLowerCase().split('?')[0].split('#')[0];
  var dot=clean.lastIndexOf('.');
  if(dot<0)return '';
  return clean.slice(dot+1);
}
function classify(ref, title){
  var e=extOf(title);
  if(!e)e=extOf(String(ref||'').split('::').pop());
  if(IMG.indexOf(e)>=0)return {ext:e,kind:'image'};
  if(VIDEO.indexOf(e)>=0)return {ext:e,kind:'video'};
  if(AUDIO.indexOf(e)>=0)return {ext:e,kind:'audio'};
  if(e==='pdf')return {ext:e,kind:'pdf'};
  if(e==='xlsx'||e==='xls'||e==='csv')return {ext:e,kind:'sheet'};
  if(DOC.indexOf(e)>=0)return {ext:e,kind:'doc'};
  if(CODE.indexOf(e)>=0)return {ext:e,kind:'code'};
  if(e==='zip')return {ext:e,kind:'zip'};
  if(e==='ofd')return {ext:e,kind:'ofd'};
  return {ext:e,kind:'binary'};
}
function isPreviewableRef(ref){
  var s=String(ref||'').trim();
  return /^(nas:|blob:|output:)/.test(s);
}
function previewUrl(ref, dl){
  return '/api/files/preview?source_ref='+encodeURIComponent(String(ref||''))+(dl?'&download=1':'');
}
function bytesText(n){
  var v=Number(n||0);
  if(!isFinite(v)||v<=0)return '-';
  if(v<1024)return v+' B';
  if(v<1048576)return (v/1024).toFixed(1)+' KB';
  if(v<1073741824)return (v/1048576).toFixed(1)+' MB';
  return (v/1073741824).toFixed(2)+' GB';
}
function timeText(ms){
  var v=Number(ms||0);
  if(!v)return '-';
  var d=new Date(v);
  function p(x){return (x<10?'0':'')+x}
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());
}
function cellText(v){
  if(v===undefined||v===null)return '';
  if(typeof v==='object'){try{return JSON.stringify(v)}catch(e){return String(v)}}
  return String(v);
}
function isNumVal(v){
  if(typeof v==='number')return isFinite(v);
  var s=String(v===undefined||v===null?'':v).trim();
  if(!s)return false;
  return /^-?\d+(\.\d+)?%?$/.test(s.replace(/,/g,''));
}
function colInfo(col, idx){
  if(col&&typeof col==='object'){
    var k=col.key!==undefined?col.key:(col.name!==undefined?col.name:idx);
    var l=col.label!==undefined?col.label:(col.name!==undefined?col.name:(col.key!==undefined?col.key:idx));
    return {key:String(k),label:String(l)};
  }
  var t=col!==undefined&&col!==null?col:('列 '+(idx+1));
  return {key:String(t),label:String(t)};
}
function tableHtml(sheet, cap){
  var sh=sheet||{};
  var cols=Array.isArray(sh.columns)?sh.columns.map(colInfo):[];
  var rows=Array.isArray(sh.rows)?sh.rows:[];
  if(!cols.length&&rows.length){
    var first=rows[0];
    if(Array.isArray(first)){for(var n=0;n<first.length;n++)cols.push({key:n,label:'列 '+(n+1)})}
    else if(first&&typeof first==='object'){Object.keys(first).forEach(function(k){cols.push({key:k,label:k})})}
  }
  var max=Number(cap||200);
  var html='<div class="tv-muted" style="margin-bottom:6px">共 '+Number(sh.totalRows||rows.length)+' 行，当前显示 '+Math.min(rows.length,max)+' 行</div>';
  html+='<div style="overflow:auto;max-height:56vh;border:1px solid var(--border);border-radius:8px"><table class="tv-table" style="font-variant-numeric:tabular-nums"><thead><tr>';
  for(var c=0;c<cols.length;c++)html+='<th style="position:sticky;top:0;background:var(--card);z-index:1">'+esc(cols[c].label)+'</th>';
  html+='</tr></thead><tbody>';
  if(!rows.length)html+='<tr><td colspan="'+Math.max(1,cols.length)+'" class="tv-muted">表格暂无数据</td></tr>';
  for(var r=0;r<rows.length&&r<max;r++){
    var row=rows[r];
    html+='<tr>';
    for(var j=0;j<cols.length;j++){
      var val=Array.isArray(row)?row[j]:(row?row[cols[j].key]:'');
      html+='<td'+(isNumVal(val)?' class="num"':'')+'>'+(val===undefined||val===null?'':esc(cellText(val)))+'</td>';
    }
    html+='</tr>';
  }
  return html+'</tbody></table></div>';
}
function sheetsOf(res){
  var d=res||{};
  if(Array.isArray(d.sheets)&&d.sheets.length){
    return d.sheets.map(function(s,i){
      var o=s||{};
      return {name:String(o.name||('工作表 '+(i+1))),columns:o.columns||[],rows:o.rows||[],totalRows:o.totalRows};
    });
  }
  return [{name:'工作表 1',columns:d.columns||[],rows:d.rows||[],totalRows:d.totalRows}];
}
function sheetTabsHtml(sheets, active){
  var html='<div class="tv-sheet-tabs">';
  for(var i=0;i<sheets.length;i++){
    var s=sheets[i]||{};
    html+='<button type="button" class="tv-sheet-tab'+(i===active?' active':'')+'" data-fp-sheet="'+i+'">'+esc(s.name||('工作表 '+(i+1)))+'</button>';
  }
  return html+'</div>';
}
function binaryHtml(res, ref, lanPath, fileName, note){
  var d=res||{};
  var name=String(fileName||d.fileName||'文件原件');
  var html='<div class="tv-card" style="background:var(--surface-2);padding:14px">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>'+esc(name)+'</b>';
  if(/\.(dwg|dxf)$/i.test(name))html+='<span class="tv-badge blue">CAD 图纸</span>';
  if(d.mimeType)html+='<span class="tv-badge">'+esc(String(d.mimeType))+'</span>';
  html+='</div><p class="tv-muted" style="margin:8px 0">'+esc(note||((TV.canDownload&&TV.canDownload())?'该格式暂不支持在线预览，请下载源文件查看。':'该格式暂不支持在线预览，如需原件请联系管理员开通下载权限。'))+'</p>';
  if(lanPath)html+='<div class="tv-muted" style="word-break:break-all">局域网路径：'+esc(lanPath)+'</div>';
  return html+'</div>';
}
function mdInline(s){
  var t=esc(s);
  t=t.replace(INLINE_CODE,'<code>$1</code>');
  t=t.replace(/\*\*([^*]+)\*\*/g,'<strong>$1</strong>');
  return t;
}
function splitRow(line){
  var cells=String(line).trim().split('|');
  if(cells.length&&cells[0].trim()==='')cells.shift();
  if(cells.length&&cells[cells.length-1].trim()==='')cells.pop();
  return cells.map(function(c){return c.trim()});
}
function mdToHtml(src){
  var lines=String(src||'').replace(/\r\n?/g,'\n').split('\n');
  var out=[];var i=0;
  while(i<lines.length){
    var line=lines[i];
    if(FENCE.test(line)){
      var buf=[];i++;
      while(i<lines.length&&!FENCE.test(lines[i])){buf.push(lines[i]);i++}
      i++;
      out.push('<pre><code>'+esc(buf.join('\n'))+'</code></pre>');
      continue;
    }
    var h=/^(#{1,4})\s+(.*)$/.exec(line);
    if(h){var lv=h[1].length;out.push('<h'+lv+'>'+mdInline(h[2])+'</h'+lv+'>');i++;continue}
    if(/^\s*([-*_])\1{2,}\s*$/.test(line)){out.push('<hr>');i++;continue}
    if(line.indexOf('|')>=0&&i+1<lines.length&&/^[\s:\-|]+$/.test(lines[i+1])&&lines[i+1].indexOf('-')>=0){
      var head=splitRow(line);
      var th='<tr>'+head.map(function(c){return '<th>'+mdInline(c)+'</th>'}).join('')+'</tr>';
      i+=2;var body='';
      while(i<lines.length&&lines[i].trim()&&lines[i].indexOf('|')>=0){
        body+='<tr>'+splitRow(lines[i]).map(function(c){return '<td>'+mdInline(c)+'</td>'}).join('')+'</tr>';
        i++;
      }
      out.push('<table><thead>'+th+'</thead><tbody>'+body+'</tbody></table>');
      continue;
    }
    if(/^\s*([-*+]|\d+\.)\s+/.test(line)){
      var ordered=/^\s*\d+\.\s+/.test(line);
      var tag=ordered?'ol':'ul';
      var items='';
      while(i<lines.length&&/^\s*([-*+]|\d+\.)\s+/.test(lines[i])){
        items+='<li>'+mdInline(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/,''))+'</li>';i++;
      }
      out.push('<'+tag+'>'+items+'</'+tag+'>');
      continue;
    }
    if(/^\s*>\s?/.test(line)){
      var q=[];
      while(i<lines.length&&/^\s*>\s?/.test(lines[i])){q.push(lines[i].replace(/^\s*>\s?/,''));i++}
      out.push('<blockquote>'+mdInline(q.join(' '))+'</blockquote>');
      continue;
    }
    if(!line.trim()){i++;continue}
    var para=[];
    while(i<lines.length&&lines[i].trim()&&!FENCE.test(lines[i])&&!/^#{1,4}\s+/.test(lines[i])
      &&!/^\s*([-*+]|\d+\.)\s+/.test(lines[i])&&!/^\s*>\s?/.test(lines[i])&&lines[i].indexOf('|')<0){
      para.push(lines[i]);i++;
    }
    if(!para.length){para.push(lines[i]);i++}
    out.push('<p>'+mdInline(para.join(' '))+'</p>');
  }
  return out.join('\n');
}
function mediaHtml(kind, ref){
  var url=previewUrl(ref,false);
  if(kind==='video')return '<video controls playsinline preload="metadata" src="'+esc(url)+'" style="width:100%;max-height:74vh;border-radius:8px;background:#000"></video>';
  if(kind==='audio')return '<div style="padding:24px 12px"><audio controls preload="metadata" src="'+esc(url)+'" style="width:100%"></audio></div>';
  return '<iframe title="PDF 预览" src="'+esc(url)+'" style="width:100%;height:100%;min-height:68vh;border:1px solid var(--border);border-radius:8px;background:#fff"></iframe>';
}
function pdfPageHtml(ref, page){
  var url='/api/files/pdf-page?source_ref='+encodeURIComponent(String(ref||''))+'&page='+Number(page||1);
  return '<div class="tv-preview-stage" id="fpImgScroll"><div class="tv-preview-img-wrap" id="fpImgWrap">'
    +'<img id="fpPdfImg" alt="PDF 第 '+Number(page||1)+' 页" src="'+esc(url)+'"></div></div>';
}
function imgStageHtml(ref, title){
  return '<div class="tv-preview-stage" id="fpImgScroll"><div class="tv-preview-img-wrap" id="fpImgWrap">'
    +'<img id="fpImg" alt="'+escAttr(title)+'" src="'+esc(previewUrl(ref,false))+'"></div></div>';
}
function applyTransform(wrap, img, zoomPct, rotDeg){
  if(!img||!wrap)return;
  var nw=img.naturalWidth||720, nh=img.naturalHeight||480;
  var z=Math.max(0.1,(Number(zoomPct)||100)/100);
  var w=Math.round(nw*z), h=Math.round(nh*z);
  var rot=((Number(rotDeg)||0)%360+360)%360;
  img.style.width=w+'px'; img.style.height=h+'px';
  img.style.transform='translate(-50%,-50%) rotate('+rot+'deg)';
  var swap=(rot===90||rot===270);
  wrap.style.width=(swap?h:w)+'px'; wrap.style.height=(swap?w:h)+'px';
}
function fitZoomPct(stage, img, rotDeg){
  if(!stage||!img||!img.naturalWidth||!img.naturalHeight)return 100;
  var rot=((Number(rotDeg)||0)%360+360)%360;
  var swap=(rot===90||rot===270);
  var iw=swap?img.naturalHeight:img.naturalWidth;
  var ih=swap?img.naturalWidth:img.naturalHeight;
  var sw=Math.max(200,(stage.clientWidth||800)-24);
  var sh=Math.max(200,(stage.clientHeight||520)-24);
  return Math.max(25,Math.min(100,Math.round(Math.min(sw/iw,sh/ih)*100)));
}
TV.fpExt={escAttr:escAttr,extOf:extOf,classify:classify,isPreviewableRef:isPreviewableRef,previewUrl:previewUrl,bytesText:bytesText,
  timeText:timeText,tableHtml:tableHtml,sheetsOf:sheetsOf,sheetTabsHtml:sheetTabsHtml,binaryHtml:binaryHtml,
  mdToHtml:mdToHtml,mediaHtml:mediaHtml,pdfPageHtml:pdfPageHtml,imgStageHtml:imgStageHtml,
  applyTransform:applyTransform,fitZoomPct:fitZoomPct};
})();
`
