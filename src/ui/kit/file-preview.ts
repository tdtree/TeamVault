/**
 * 文件原件预览弹窗：PDF / 图片 / 表格 / 文本 / 二进制（如 CAD .dwg）。
 * 注册 TV.previewFile(sourceRef, title, lanPath?)。
 */
export const filePreviewJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var bp='bl'+'ob';
function escAttr(v){ return esc(v).replace(/\n/g,' '); }
function previewUrl(ref, dl){
  return '/api/files/preview?source_ref=' + encodeURIComponent(String(ref || '')) + (dl ? '&download=1' : '');
}
function extOf(name){
  var s = String(name || '').toLowerCase();
  var clean = s.split('?')[0].split('#')[0];
  var dot = clean.lastIndexOf('.');
  if(dot < 0) return '';
  return clean.slice(dot + 1);
}
function cellText(v){
  if(v === undefined || v === null) return '';
  if(typeof v === 'object'){ try{ return JSON.stringify(v); }catch(e){ return String(v); } }
  return String(v);
}
function isNumVal(v){
  if(typeof v === 'number') return isFinite(v);
  var s = String(v === undefined || v === null ? '' : v).trim();
  if(!s) return false;
  return /^-?\d+(\.\d+)?%?$/.test(s.replace(/,/g,''));
}
function colInfo(col, idx){
  if(col && typeof col === 'object'){
    return { key:String(col.key !== undefined ? col.key : (col.name !== undefined ? col.name : idx)), label:String(col.label !== undefined ? col.label : (col.name !== undefined ? col.name : col.key !== undefined ? col.key : idx)) };
  }
  return { key:String(col !== undefined && col !== null ? col : idx), label:String(col !== undefined && col !== null ? col : ('列 ' + (idx + 1))) };
}
function tableHtml(res){
  var cols = Array.isArray(res.columns) ? res.columns.map(colInfo) : [];
  var rows = Array.isArray(res.rows) ? res.rows : [];
  if(!cols.length && rows.length){
    var first = rows[0];
    if(Array.isArray(first)){ for(var n=0;n<first.length;n++) cols.push({ key:n, label:'列 ' + (n + 1) }); }
    else if(first && typeof first === 'object'){ Object.keys(first).forEach(function(k){ cols.push({ key:k, label:k }); }); }
  }
  var html = '<div class="tv-muted" style="margin-bottom:6px">共 ' + Number(res.totalRows || rows.length) + ' 行，当前显示 ' + rows.length + ' 行</div>';
  html += '<div style="overflow:auto;max-height:62vh;border:1px solid var(--border);border-radius:8px"><table class="tv-table" style="font-variant-numeric:tabular-nums"><thead><tr>';
  for(var c=0;c<cols.length;c++) html += '<th>' + esc(cols[c].label) + '</th>';
  html += '</tr></thead><tbody>';
  if(!rows.length) html += '<tr><td colspan="' + Math.max(1, cols.length) + '" class="tv-muted">表格暂无数据</td></tr>';
  for(var r=0;r<rows.length;r++){
    var row = rows[r];
    html += '<tr>';
    for(var j=0;j<cols.length;j++){
      var val = Array.isArray(row) ? row[j] : (row ? row[cols[j].key] : '');
      var txt = cellText(val);
      html += '<td' + (isNumVal(val) ? ' class="num"' : '') + '>' + (val === undefined || val === null ? '' : esc(txt)) + '</td>';
    }
    html += '</tr>';
  }
  return html + '</tbody></table></div>';
}
function binaryHtml(res, sourceRef, lanPath, fileName){
  var html = '<div class="tv-card" style="background:var(--surface-2);padding:14px">'
    + '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    + '<b>' + esc(fileName || res.fileName || '文件原件') + '</b>';
  if(/\.dwg$/i.test(String(fileName || res.fileName || ''))) html += '<span class="tv-badge blue">.dwg CAD</span>';
  html += '</div>'
    + '<p class="tv-muted" style="margin:8px 0">该格式暂不支持在线预览，请下载源文件查看。</p>'
    + '<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap">'
    + '<a class="tv-btn tv-btn-primary" href="' + esc(previewUrl(sourceRef, true)) + '" target="_blank" rel="noopener" download>下载源文件</a>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fp-copy="1">复制局域网路径</button>'
    + '</div>';
  if(lanPath) html += '<div class="tv-muted" style="margin-top:8px;word-break:break-all">局域网路径：' + esc(lanPath) + '</div>';
  return html + '</div>';
}
function wireCopy(content, lanPath){
  var btns = content.querySelectorAll('[data-fp-copy]');
  for(var i=0;i<btns.length;i++){
    btns[i].onclick = function(){
      if(!lanPath){ TV.toast('该文件未配置局域网路径前缀，请联系管理员在空间设置里填写','warn'); return; }
      TV.copyText(lanPath).then(function(){ TV.toast('局域网路径已复制','ok'); }).catch(function(){ TV.toast('复制失败，请手动选择路径复制','warn'); });
    };
  }
}
TV.previewFile = async function(sourceRef, title, lanPath){
  var ref = String(sourceRef || '').trim();
  if(!ref){ TV.toast('缺少原件引用，无法预览','warn'); return; }
  var rawTitle = String(title || '原件预览');
  var lowRef = ref.toLowerCase();
  var fileName = rawTitle;
  var ext = extOf(fileName);
  if(!ext && /\.([a-z0-9]+)$/i.test(lowRef.split('?')[0])) ext = RegExp.$1.toLowerCase();
  var isImage = ['png','jpg','jpeg','gif','webp','bmp','svg'].indexOf(ext) >= 0;
  var isPdf = ext === 'pdf';
  var isStructured = ['xlsx','xls','csv','docx','doc','txt','md','pptx','ppt'].indexOf(ext) >= 0 || ref.indexOf('output:') === 0;
  var html = '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    + '<b style="flex:1;min-width:160px">' + esc(rawTitle) + '</b>'
    + '<a class="tv-btn tv-btn-ghost" href="' + esc(previewUrl(ref, true)) + '" target="_blank" rel="noopener" download>下载源文件</a>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fp-copy="1">复制局域网路径</button>'
    + '</div><div id="fpViewer"><p class="tv-muted">正在加载预览…</p></div>';
  var content = TV.modal('文件预览', html);
  if(!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if(modal){ modal.style.maxWidth = '960px'; modal.style.width = '95vw'; }
  wireCopy(content, lanPath);
  var viewer = content.querySelector('#fpViewer');
  if(!viewer) return;
  if(isPdf){
    viewer.innerHTML = '<iframe title="PDF 预览" src="' + esc(previewUrl(ref, false)) + '" style="width:100%;height:70vh;border:1px solid var(--border);border-radius:8px;background:#fff"></iframe>';
    return;
  }
  if(isImage){
    viewer.innerHTML = '<div style="text-align:center;overflow:auto;max-height:70vh"><img alt="' + escAttr(rawTitle) + '" src="' + esc(previewUrl(ref, false)) + '" style="max-width:100%;height:auto;border-radius:8px"></div>';
    return;
  }
  if(!isStructured && lowRef.indexOf(bp+':') !== 0 && lowRef.indexOf('nas:') !== 0 && lowRef.indexOf('output:') !== 0){
    viewer.innerHTML = binaryHtml({}, ref, lanPath, rawTitle);
    wireCopy(content, lanPath);
    return;
  }
  try{
    var res = await TV.api('GET','/api/files/structured-preview?source_ref=' + encodeURIComponent(ref));
    if(!viewer.isConnected) return;
    var data = res || {};
    if(data.kind === 'table'){ viewer.innerHTML = tableHtml(data); return; }
    if(data.kind === 'text'){
      viewer.innerHTML = '<div class="tv-muted" style="margin-bottom:6px">文本内容预览</div>'
        + '<pre style="white-space:pre-wrap;word-break:break-word;background:var(--surface-2);color:var(--text);padding:12px;border-radius:8px;max-height:66vh;overflow:auto;font-size:13px;line-height:1.65;margin:0">' + esc(data.text || '') + '</pre>';
      return;
    }
    viewer.innerHTML = binaryHtml(data, ref, lanPath, data.fileName || rawTitle);
    wireCopy(content, lanPath);
  }catch(e){
    if(!viewer.isConnected) return;
    viewer.innerHTML = binaryHtml({}, ref, lanPath, rawTitle)
      + '<p class="tv-muted" style="margin-top:8px">在线解析预览不可用：' + esc((e && e.message) || '请下载源文件查看') + '</p>';
    wireCopy(content, lanPath);
  }
};
})();
`
