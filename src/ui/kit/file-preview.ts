/**
 * 叠加式大尺寸预览（#tv-preview-overlay）：图片 Lightbox（适应窗口/缩放/旋转/翻张）/
 * PDF 双模预览（高清画布翻页旋转缩放 + 原生内嵌自动兜底）/ 多工作表 / Markdown / 压缩包 / OFD。
 */
export const filePreviewJs = String.raw`
(function(){
var TV=window.TV=window.TV||{},esc=TV.esc,X=TV.fpExt||{},S=null;
function ico(n,s){return (typeof TV.icon==='function')?TV.icon(n,s||15):''}
function canDl(){return (typeof TV.canDownload==='function')?TV.canDownload():Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_download')))}
var SHELL='<div class="tv-modal" role="dialog" aria-modal="true">'
  +'<div class="tv-modal-head"><div class="tv-modal-title" id="fpTitle"></div>'
  +'<a class="tv-preview-dl-icon" id="fpDl" target="_blank" rel="noopener" download title="下载源文件" aria-label="下载源文件"></a>'
  +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fp-act="relations" title="查看关联业务记录与所属标签">关联/标签</button>'
  +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fp-act="copy" title="复制局域网路径">复制路径</button>'
  +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fp-act="close" aria-label="关闭">×</button></div>'
  +'<div class="tv-preview-toolbar" id="fpBar"></div>'
  +'<div class="tv-modal-body" id="fpViewer"></div></div>';
function rootEl(){return document.getElementById('tv-preview-overlay')}
function vw(){var el=rootEl();return el?el.querySelector('#fpViewer'):null}
function closePreview(){var el=rootEl();if(el&&el.parentNode)el.parentNode.removeChild(el);S=null}
function actBtn(act,label,title){return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fp-act="'+act+'"'+(title?' title="'+esc(title)+'"':'')+'>'+label+'</button>'}
function copyLan(){
  if(!S)return;
  if(!S.lanPath){TV.toast('该文件未配置局域网路径前缀，请联系管理员在空间设置里填写','warn');return}
  var p=TV.copyText(S.lanPath);
  if(p&&p.then)p.then(function(){TV.toast('局域网路径已复制','ok')},function(){TV.toast('复制失败，请手动选择路径复制','warn')});
}
function barHtml(){
  if(!S)return '';
  var h='';
  if(S.kind==='image'){
    if((S.siblings||[]).length>1)h+=actBtn('prev','上一张')+actBtn('next','下一张');
    h+=actBtn('rotl',ico('rotateCcw',14)+' 左旋90°')+actBtn('rotr',ico('rotateCw',14)+' 右旋90°')
      +actBtn('zoomout',ico('zoomOut',14))+actBtn('zoomin',ico('zoomIn',14))
      +actBtn('fit','适应窗口')+actBtn('zoom100','1:1 原图');
    h+='<span class="tv-muted" id="fpZoom" style="margin-left:auto"></span>';return h;
  }
  if(S.kind==='pdf'){
    h+=actBtn('pdfmode',(S.pdfMode==='pages')?'原生预览':'画布翻页');
    if(S.pdfMode==='pages'){
      h+=actBtn('pdfprev','上一页')
        +'<input class="tv-input tv-pdf-page-input" id="fpPdfJump" type="number" min="1" max="'+Number(S.pdfTotal||1)+'" value="'+Number(S.pdfPage||1)+'">'
        +'<span class="tv-muted">/ '+Number(S.pdfTotal||1)+' 页</span>'+actBtn('pdfnext','下一页')
        +actBtn('rotl',ico('rotateCcw',14)+' 左旋90°')+actBtn('rotr',ico('rotateCw',14)+' 右旋90°')
        +actBtn('zoomout',ico('zoomOut',14))+actBtn('zoomin',ico('zoomIn',14))+actBtn('fit','适应')+actBtn('zoom100','1:1');
    }
    h+='<span class="tv-muted" id="fpZoom" style="margin-left:auto">PDF 预览</span>';return h;
  }
  if(S.kind==='doc')h+=actBtn('toggle',(S.view==='layout')?'查看原文':'排版视图');
  return h+'<span class="tv-muted" style="margin-left:auto">'+esc(String(S.ext||'').toUpperCase()||'文件')+' 预览</span>';
}
function paint(){
  var el=rootEl();if(!el||!S)return;
  var t=el.querySelector('#fpTitle');if(t)t.textContent=String(S.title||'原件预览');
  var dl=el.querySelector('#fpDl');if(dl){if(canDl()){dl.hidden=false;dl.style.display='';dl.setAttribute('href',X.previewUrl(S.ref,true));dl.innerHTML=ico('download',15)}else{dl.hidden=true;dl.style.display='none';if(dl.removeAttribute)dl.removeAttribute('href');else dl.setAttribute('href','');dl.innerHTML=''}}
  var bar=el.querySelector('#fpBar');if(bar)bar.innerHTML=barHtml();
  bindPdfJump();
  var v=vw();if(!v)return;
  v.innerHTML='<p class="tv-muted" style="padding:12px">正在加载预览…</p>';
  if(S.kind==='image'){renderImage();return}
  if(S.kind==='video'||S.kind==='audio'){v.innerHTML=X.mediaHtml(S.kind,S.ref);return}
  if(S.kind==='pdf'){if(S.pdfMode==='pages'){loadPdfPages();return}v.innerHTML=X.mediaHtml('pdf',S.ref);return}
  if(S.kind==='sheet'){loadSheet();return}
  if(S.kind==='doc'||S.kind==='code'){loadText();return}
  if(S.kind==='zip'){loadZip();return}
  if(S.kind==='ofd'){loadOfd();return}
  v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,canDl()?'该格式暂不支持在线预览，请点右上角下载图标查看。':'该格式暂不支持在线预览，如需原件请联系管理员开通下载权限。');
}
function activeImg(){var el=rootEl();return el?(el.querySelector('#fpImg')||el.querySelector('#fpPdfImg')):null}
function applyImg(){
  var el=rootEl();if(!el||!S)return;
  var img=activeImg(),wrap=el.querySelector('#fpImgWrap');
  if(!img||!wrap)return;
  X.applyTransform(wrap,img,S.zoom,S.rot);
  var zl=el.querySelector('#fpZoom');
  if(zl)zl.textContent=S.zoom+'% · '+(((S.rot||0)%360+360)%360)+'°';
}
function setZoom(z){
  if(!S)return;
  var v=Math.round(Number(z));if(!isFinite(v))v=100;
  S.fit=false;S.zoom=Math.max(25,Math.min(400,v));applyImg();
}
function fitCurrent(){
  var el=rootEl();if(!el||!S)return;
  var img=activeImg(),stage=el.querySelector('#fpImgScroll');
  S.fit=true;S.zoom=X.fitZoomPct(stage,img,S.rot);applyImg();
}
function wireStageZoom(){
  var el=rootEl();var img=activeImg(),sc=el&&el.querySelector('#fpImgScroll');
  if(img)img.onload=function(){if(S&&S.fit)fitCurrent();else applyImg()};
  if(sc)sc.addEventListener('wheel',function(ev){
    if(!S)return;if(ev.ctrlKey||S.kind==='image'){ev.preventDefault();setZoom(S.zoom+(ev.deltaY<0?20:-20))}
  },{passive:false});
}
function renderImage(){
  var v=vw();if(!v||!S)return;
  v.innerHTML=X.imgStageHtml(S.ref,S.title);
  wireStageZoom();applyImg();
}
function step(delta){
  if(!S)return;var list=S.siblings||[];if(list.length<2)return;
  var cur=-1;for(var i=0;i<list.length;i++){if(String(list[i].sourceRef)===String(S.ref)){cur=i;break}}
  if(cur<0)return;var next=list[(cur+delta+list.length)%list.length];
  if(next)TV.previewFile(next.sourceRef,next.title||next.sourceRef,S.lanPath,{siblings:list,lanPath:S.lanPath});
}
function bindPdfJump(){
  var el=rootEl();var inp=el&&el.querySelector('#fpPdfJump');if(!inp)return;
  inp.onchange=function(){
    if(!S)return;var n=Math.max(1,Math.min(S.pdfTotal||1,Math.floor(Number(inp.value)||1)));
    S.pdfPage=n;renderPdfPage();
  };
}
function renderPdfPage(){
  var v=vw();if(!v||!S)return;
  v.innerHTML=X.pdfPageHtml(S.ref,S.pdfPage||1);
  var img=v.querySelector('#fpPdfImg');
  if(img)img.onerror=function(){
    if(!S)return;S.pdfMode='iframe';
    TV.toast('当前环境未启用高清分页渲染，已自动切换为原生 PDF 预览','warn');paint();
  };
  wireStageZoom();
  var el=rootEl();var bar=el&&el.querySelector('#fpBar');if(bar)bar.innerHTML=barHtml();
  bindPdfJump();
}
function loadPdfPages(){
  S.pdfPage=S.pdfPage||1;
  TV.api('GET','/api/files/pdf-pages?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return;
    if(res&&res.available===false){S.pdfMode='iframe';paint();return}
    S.pdfTotal=Math.max(1,Number((res&&res.pageCount)||1));renderPdfPage();
  }).catch(function(){if(!S)return;S.pdfMode='iframe';paint()});
}
function renderSheet(loading,errMsg){
  var v=vw();if(!v||!S)return;var sheets=S.sheets||[];
  var idx=Math.min(S.sheetIdx||0,Math.max(0,sheets.length-1));S.sheetIdx=idx;
  var head=sheets.length>1?X.sheetTabsHtml(sheets,idx):'';
  var body=loading?'<p class="tv-muted" style="padding:12px">正在加载工作表…</p>'
    :(errMsg?'<p class="tv-muted" style="padding:12px">'+esc(errMsg)+'</p>':X.tableHtml(sheets[idx]||{}));
  v.innerHTML=head+body;
  var tabs=v.querySelectorAll('[data-fp-sheet]');
  for(var i=0;i<tabs.length;i++)tabs[i].onclick=function(){selectSheet(Number(this.getAttribute('data-fp-sheet'))||0)};
}
function selectSheet(idx){
  if(!S)return;var sheets=S.sheets||[];
  if(idx<0||idx>=sheets.length)return;
  S.sheetIdx=idx;var sh=sheets[idx]||{};
  if(sh._loaded!==false){renderSheet();return}
  var reqId=(S.sheetReqId||0)+1;S.sheetReqId=reqId;
  renderSheet(true);
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)+'&sheet='+encodeURIComponent(sh.name||'')).then(function(res){
    if(!S||S.sheetReqId!==reqId)return;var d=res||{};
    if(d.kind!=='table'){renderSheet(false,'该工作表暂不支持表格预览');return}
    var fetched=X.sheetsOf(d),match=null;
    for(var j=0;j<fetched.length;j++){if(fetched[j].name===sh.name){match=fetched[j];break}}
    sheets[idx]={name:sh.name,columns:match?match.columns:(d.columns||[]),rows:match?match.rows:(d.rows||[]),
      totalRows:match?match.totalRows:(d.totalRows||0),_loaded:true};
    renderSheet();
  }).catch(function(e){
    if(!S||S.sheetReqId!==reqId)return;
    renderSheet(false,'加载工作表失败：'+((e&&e.message)||(canDl()?'请稍后重试或下载源文件查看':'请稍后重试或联系管理员')));
  });
}
function loadSheet(){
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return;var d=res||{};
    if(d.kind==='text'){S.kind='doc';S.view='raw';S.text=String(d.text||'');paint();return}
    if(d.kind!=='table'){S.kind='binary';paint();return}
    var list=X.sheetsOf(d),hasActive=Boolean(d.activeSheet),activeIdx=0;
    for(var i=0;i<list.length;i++){
      if(hasActive&&list[i].name===d.activeSheet)activeIdx=i;
      list[i]._loaded=!hasActive||(list[i].name===d.activeSheet);
    }
    S.sheets=list;S.sheetIdx=activeIdx;S.sheetReqId=0;renderSheet();
  }).catch(function(e){fail(e,'表格预览不可用')});
}
function renderText(){
  var v=vw();if(!v||!S)return;var text=S.text===undefined?'':String(S.text);
  if(S.kind==='doc'&&S.view==='layout'){
    v.innerHTML='<div class="tv-md-body" style="flex:1;overflow:auto;padding:8px">'+(X.mdToHtml(text)||'<p class="tv-muted">文档内容为空</p>')+'</div>';return;
  }
  v.innerHTML='<pre style="flex:1;white-space:pre-wrap;word-break:break-word;background:var(--surface-2);color:var(--text);padding:12px;border-radius:8px;overflow:auto;font-family:var(--font-mono);font-size:13px;line-height:1.65;margin:0">'+esc(text)+'</pre>';
}
function loadText(){
  if(S.text!==undefined){renderText();return}
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return;var d=res||{};if(d.kind!=='text'){S.kind='binary';paint();return}
    S.text=String(d.text||'');renderText();
  }).catch(function(e){fail(e,'在线解析预览不可用')});
}
function loadZip(){
  var v=vw();if(!v||!S)return;v.innerHTML='<p class="tv-muted">正在读取压缩包目录…</p>';
  TV.api('GET','/api/files/archive-tree?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    var v2=vw();if(!v2||!S)return;var d=res||{},entries=Array.isArray(d.entries)?d.entries:[];
    if(!entries.length){v2.innerHTML='<p class="tv-muted">压缩包内没有可列出的文件。</p>';return}
    var h='<div class="tv-muted" style="margin-bottom:6px">共 '+entries.length+' 个条目'+(d.encrypted?' · 已加密':'')+'</div><div class="tv-zip-tree">';
    for(var i=0;i<entries.length;i++){
      var e=entries[i]||{},name=String(e.name||e.innerPath||''),depth=Math.max(0,String(e.innerPath||'').split('/').length-1);
      h+='<div class="tv-explorer-row tv-tree-item" style="margin-left:'+(depth*12)+'px">';
      if(e.isDirectory)h+='<span class="tv-badge">目录</span><b>'+esc(name)+'</b>';
      else h+='<span class="tv-badge blue">'+esc(String(e.ext||'').toUpperCase()||'文件')+'</span>'
        +'<b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">'+esc(name)+'</b>'
        +'<span class="tv-muted">'+esc(X.bytesText(e.size))+'</span>'
        +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fp-zippv="'+X.escAttr(e.sourceRef||'')+'" data-fp-ziptitle="'+X.escAttr(name)+'">预览</button>';
      h+='</div>';
    }
    v2.innerHTML=h+'</div>';
  }).catch(function(e){fail(e,'压缩包目录读取失败')});
}
function loadOfd(){
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    var v=vw();if(!v||!S)return;var d=res||{};
    if(d.kind==='text'&&d.text){v.innerHTML='<div class="tv-md-body">'+X.mdToHtml(String(d.text))+'</div>';return}
    v.innerHTML=X.binaryHtml(d,S.ref,S.lanPath,S.title,canDl()?'数电发票 / 公文原件暂未提取到文字摘要，可点右上角下载图标查看。':'数电发票 / 公文原件暂未提取到文字摘要，如需原件请联系管理员开通下载权限。');
  }).catch(function(){var v=vw();if(v&&S)v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,canDl()?'数电发票 / 公文原件暂未提取到文字摘要，可点右上角下载图标查看。':'数电发票 / 公文原件暂未提取到文字摘要，如需原件请联系管理员开通下载权限。')});
}
function fail(e,prefix){var v=vw();if(v&&S)v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,(prefix||'在线解析预览不可用')+'：'+((e&&e.message)||(canDl()?'请下载源文件查看':'如需原件请联系管理员开通下载权限')))}
function onClick(ev){
  var el=rootEl();if(!el)return;if(ev.target===el){closePreview();return}
  var t=ev.target;if(!t||!t.closest)return;
  var zip=t.closest('[data-fp-zippv]');
  if(zip){TV.previewFile(zip.getAttribute('data-fp-zippv'),zip.getAttribute('data-fp-ziptitle')||'原件预览',S?S.lanPath:'');return}
  var b=t.closest('[data-fp-act]');if(!b)return;
  var act=b.getAttribute('data-fp-act');
  if(act==='close'){closePreview();return}
  if(!S)return;
  if(act==='copy'){copyLan();return}
  if(act==='relations'){if(typeof TV.openFileRelations==='function')TV.openFileRelations(S.ref,S.title);return}
  if(act==='prev'){step(-1);return}
  if(act==='next'){step(1);return}
  if(act==='zoomin'){setZoom(S.zoom+25);return}
  if(act==='zoomout'){setZoom(S.zoom-25);return}
  if(act==='fit'){fitCurrent();return}
  if(act==='zoom100'){S.fit=false;setZoom(100);return}
  if(act==='rotl'){S.rot=(S.rot+270)%360;if(S.fit)fitCurrent();else applyImg();return}
  if(act==='rotr'){S.rot=(S.rot+90)%360;if(S.fit)fitCurrent();else applyImg();return}
  if(act==='pdfmode'){S.pdfMode=(S.pdfMode==='pages')?'iframe':'pages';paint();return}
  if(act==='pdfprev'){if((S.pdfPage||1)>1){S.pdfPage--;renderPdfPage()}return}
  if(act==='pdfnext'){if((S.pdfPage||1)<(S.pdfTotal||1)){S.pdfPage++;renderPdfPage()}return}
  if(act==='toggle'){S.view=(S.view==='layout')?'raw':'layout';var bar=el.querySelector('#fpBar');if(bar)bar.innerHTML=barHtml();renderText()}
}
TV.previewFile=function(sourceRef,title,lanPath,opts){
  var ref=String(sourceRef||'').trim();if(!ref){TV.toast('缺少原件引用，无法预览','warn');return}
  var o=opts||{},rawTitle=String(title||'原件预览'),c=X.classify(ref,rawTitle);
  S={ref:ref,title:rawTitle,lanPath:String(lanPath||o.lanPath||''),ext:c.ext,kind:c.kind,
    siblings:Array.isArray(o.siblings)?o.siblings:[],zoom:100,fit:true,rot:0,
    pdfMode:o.pdfMode||'pages',pdfPage:1,pdfTotal:1,view:(c.kind==='doc')?'layout':'raw'};
  var el=rootEl();if(!el){el=document.createElement('div');el.id='tv-preview-overlay';document.body.appendChild(el)}
  el.innerHTML=SHELL;el.onclick=onClick;paint();
};
TV.previewClose=closePreview;
document.addEventListener('keydown',function(ev){
  if(!rootEl())return;var k=String(ev.key||'');
  if(k==='Escape'){ev.preventDefault();ev.stopPropagation();closePreview();return}
  if(!S)return;
  if(S.kind==='image'&&(k==='ArrowLeft'||k==='ArrowRight')){ev.preventDefault();ev.stopPropagation();step(k==='ArrowRight'?1:-1)}
},true);
document.addEventListener('dblclick',function(ev){
  var t=ev.target,node=t&&t.closest?t.closest('[data-preview-ref]'):null;
  if(!node||!TV.previewFile)return;var ref=node.getAttribute('data-preview-ref')||'';
  if(!ref)return;ev.preventDefault();
  TV.previewFile(ref,node.getAttribute('data-preview-title')||'原件预览',node.getAttribute('data-preview-lan')||'');
});
document.addEventListener('click',function(ev){
  var t=ev.target,btn=t&&t.closest?t.closest('[data-preview-open]'):null;
  if(!btn||!TV.previewFile)return;var ref=btn.getAttribute('data-preview-open')||'';
  if(!ref)return;ev.preventDefault();ev.stopPropagation();
  TV.previewFile(ref,btn.getAttribute('data-preview-title')||'原件预览',btn.getAttribute('data-preview-lan')||'');
});
})();
`
