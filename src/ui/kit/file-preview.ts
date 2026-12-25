/**
 * 叠加式文件预览（#tv-preview-overlay，层级高于文件夹弹窗）：图片缩放旋转 /
 * PDF / 多工作表表格 / Markdown 排版 / 压缩包目录 / 发票公文 / CAD 与二进制。
 * 注册 TV.previewFile(sourceRef, title, lanPath?, opts?)。
 */
export const filePreviewJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var X = TV.fpExt || {};
var S = null;
var SHELL = '<div class="tv-modal" role="dialog" aria-modal="true">'
  +'<div class="tv-modal-head"><div class="tv-modal-title" id="fpTitle"></div>'
  +'<button type="button" class="tv-btn tv-btn-ghost" data-fp-act="close" aria-label="关闭">×</button></div>'
  +'<div class="tv-preview-toolbar" id="fpBar"></div>'
  +'<div class="tv-modal-body" id="fpViewer"></div>'
  +'<div class="tv-modal-foot">'
  +'<a class="tv-btn tv-btn-ghost" id="fpDl" target="_blank" rel="noopener" download>下载源文件</a>'
  +'<button type="button" class="tv-btn tv-btn-ghost" data-fp-act="copy">复制局域网路径</button>'
  +'<button type="button" class="tv-btn tv-btn-primary" data-fp-act="close">关闭</button>'
  +'</div></div>';
function rootEl(){ return document.getElementById('tv-preview-overlay'); }
function vw(){ var el=rootEl(); return el?el.querySelector('#fpViewer'):null; }
function closePreview(){
  var el=rootEl();
  if(el&&el.parentNode)el.parentNode.removeChild(el);
  S=null;
}
function actBtn(act,label){ return '<button type="button" class="tv-btn tv-btn-ghost" data-fp-act="'+act+'">'+label+'</button>'; }
function copyLan(){
  if(!S)return;
  if(!S.lanPath){ TV.toast('该文件未配置局域网路径前缀，请联系管理员在空间设置里填写','warn'); return; }
  var p=TV.copyText(S.lanPath);
  if(p&&p.then)p.then(function(){TV.toast('局域网路径已复制','ok')},function(){TV.toast('复制失败，请手动选择路径复制','warn')});
}
function barHtml(){
  if(!S)return '';
  var h='';
  if(S.kind==='image'){
    if((S.siblings||[]).length>1)h+=actBtn('prev','上一张')+actBtn('next','下一张');
    h+=actBtn('zoomin','放大')+actBtn('zoomout','缩小')+actBtn('zoom100','100%')
      +actBtn('rotl','左旋 90 度')+actBtn('rotr','右旋 90 度');
    h+='<span class="tv-muted" id="fpZoom" style="margin-left:auto"></span>';
    return h;
  }
  if(S.kind==='pdf'){
    h+=actBtn('pdfmode',(S.pdfMode==='pages')?'原生 PDF 预览':'高清图片翻页');
    if(S.pdfMode==='pages'){
      h+=actBtn('pdfprev','上一页')+actBtn('pdfnext','下一页')
        +'<span class="tv-muted" id="fpPdfInfo">第 '+(S.pdfPage||1)+' / '+(S.pdfTotal||'?')+' 页</span>';
    }
    h+='<a class="tv-btn tv-btn-ghost" href="'+esc(X.previewUrl(S.ref,false))+'" target="_blank" rel="noopener">新窗口打开</a>';
  }
  if(S.kind==='doc')h+=actBtn('toggle',(S.view==='layout')?'查看原文':'排版视图');
  h+='<span class="tv-muted" style="margin-left:auto">'+esc(String(S.ext||'').toUpperCase()||'文件')+' 预览</span>';
  return h;
}
function paint(){
  var el=rootEl(); if(!el||!S)return;
  var titleEl=el.querySelector('#fpTitle');
  if(titleEl)titleEl.textContent=String(S.title||'原件预览');
  var dl=el.querySelector('#fpDl');
  if(dl)dl.setAttribute('href',X.previewUrl(S.ref,true));
  var bar=el.querySelector('#fpBar');
  if(bar)bar.innerHTML=barHtml();
  var v=vw(); if(!v)return;
  v.innerHTML='<p class="tv-muted">正在加载预览…</p>';
  if(S.kind==='image'){ renderImage(); return; }
  if(S.kind==='video'||S.kind==='audio'){ v.innerHTML=X.mediaHtml(S.kind,S.ref); return; }
  if(S.kind==='pdf'){ if(S.pdfMode==='pages'){ loadPdfPages(); return; } v.innerHTML=X.mediaHtml('pdf',S.ref); return; }
  if(S.kind==='sheet'){ loadSheet(); return; }
  if(S.kind==='doc'||S.kind==='code'){ loadText(); return; }
  if(S.kind==='zip'){ loadZip(); return; }
  if(S.kind==='ofd'){ loadOfd(); return; }
  v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,'该格式暂不支持在线预览，请下载源文件查看。');
}
/* ---------- 图片：缩放 / 旋转 / 同目录切换 ---------- */
function applyImage(){
  var el=rootEl(); if(!el||!S)return;
  var img=el.querySelector('#fpImg'), wrap=el.querySelector('#fpImgWrap');
  if(!img||!wrap)return;
  var nw=img.naturalWidth||720, nh=img.naturalHeight||480;
  var z=Math.max(0.1,(S.zoom||100)/100);
  var w=Math.round(nw*z), h=Math.round(nh*z);
  var rot=((S.rot||0)%360+360)%360;
  img.style.width=w+'px'; img.style.height=h+'px';
  img.style.transform='translate(-50%,-50%) rotate('+rot+'deg)';
  var swap=(rot===90||rot===270);
  wrap.style.width=(swap?h:w)+'px';
  wrap.style.height=(swap?w:h)+'px';
  var zl=el.querySelector('#fpZoom');
  if(zl)zl.textContent='缩放 '+S.zoom+'% · 旋转 '+rot+' 度';
}
function setZoom(z){
  if(!S)return;
  var v=Math.round(Number(z));
  if(!isFinite(v))v=100;
  S.zoom=Math.max(25,Math.min(400,v));
  applyImage();
}
function renderImage(){
  var v=vw(); if(!v||!S)return;
  v.innerHTML='<div id="fpImgScroll" style="overflow:auto;max-height:64vh">'
    +'<div id="fpImgWrap" style="position:relative;margin:6px auto">'
    +'<img id="fpImg" alt="'+X.escAttr(S.title)+'" src="'+esc(X.previewUrl(S.ref,false))
    +'" style="position:absolute;left:50%;top:50%;max-width:none;transform-origin:center center"></div></div>';
  var img=v.querySelector('#fpImg');
  if(img)img.onload=function(){ applyImage(); };
  var scroll=v.querySelector('#fpImgScroll');
  if(scroll)scroll.addEventListener('wheel',function(ev){
    if(!S)return;
    ev.preventDefault();
    setZoom(S.zoom+(ev.deltaY<0?25:-25));
  },{passive:false});
  applyImage();
}
function step(delta){
  if(!S)return;
  var list=S.siblings||[];
  if(list.length<2)return;
  var cur=-1;
  for(var i=0;i<list.length;i++){ if(String(list[i].sourceRef)===String(S.ref)){ cur=i; break; } }
  if(cur<0)return;
  var next=list[(cur+delta+list.length)%list.length];
  if(!next)return;
  TV.previewFile(next.sourceRef,next.title||next.sourceRef,S.lanPath,{siblings:list,lanPath:S.lanPath});
}
/* ---------- 表格 / 文本 / 压缩包 / 发票 ---------- */
function renderPdfPage(){
  var v=vw(); if(!v||!S)return;
  v.innerHTML=X.pdfPageHtml(S.ref,S.pdfPage||1);
  var el=rootEl(); var bar=el&&el.querySelector('#fpBar'); if(bar)bar.innerHTML=barHtml();
}
function loadPdfPages(){
  S.pdfPage=S.pdfPage||1;
  TV.api('GET','/api/files/pdf-pages?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return; S.pdfTotal=Math.max(1,Number((res&&res.pageCount)||1)); renderPdfPage();
  }).catch(function(e){ fail(e,'PDF 图片模式加载失败'); });
}
function renderSheet(){
  var v=vw(); if(!v||!S)return;
  var sheets=S.sheets||[];
  var idx=Math.min(S.sheetIdx||0,Math.max(0,sheets.length-1));
  S.sheetIdx=idx;
  v.innerHTML=(sheets.length>1?X.sheetTabsHtml(sheets,idx):'')+X.tableHtml(sheets[idx]||{});
  var tabs=v.querySelectorAll('[data-fp-sheet]');
  for(var i=0;i<tabs.length;i++)tabs[i].onclick=function(){
    S.sheetIdx=Number(this.getAttribute('data-fp-sheet'))||0;
    renderSheet();
  };
}
function loadSheet(){
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return;
    var d=res||{};
    if(d.kind==='text'){ S.kind='doc'; S.view='raw'; S.text=String(d.text||''); paint(); return; }
    if(d.kind!=='table'){ S.kind='binary'; paint(); return; }
    S.sheets=X.sheetsOf(d); S.sheetIdx=0;
    renderSheet();
  }).catch(function(e){ fail(e,'表格预览不可用'); });
}
function renderText(){
  var v=vw(); if(!v||!S)return;
  var text=S.text===undefined?'':String(S.text);
  if(S.kind==='doc'&&S.view==='layout'){
    v.innerHTML='<div class="tv-md-body" style="max-height:62vh;overflow:auto">'+(X.mdToHtml(text)||'<p class="tv-muted">文档内容为空</p>')+'</div>';
    return;
  }
  v.innerHTML='<pre style="white-space:pre-wrap;word-break:break-word;background:var(--surface-2);color:var(--text);padding:12px;border-radius:8px;max-height:62vh;overflow:auto;font-family:var(--font-mono);font-size:13px;line-height:1.65;margin:0">'+esc(text)+'</pre>';
}
function loadText(){
  if(S.text!==undefined){ renderText(); return; }
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    if(!S)return;
    var d=res||{};
    if(d.kind!=='text'){ S.kind='binary'; paint(); return; }
    S.text=String(d.text||'');
    renderText();
  }).catch(function(e){ fail(e,'在线解析预览不可用'); });
}
function loadZip(){
  var v=vw(); if(!v||!S)return;
  v.innerHTML='<p class="tv-muted">正在读取压缩包目录…</p>';
  TV.api('GET','/api/files/archive-tree?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    var v2=vw(); if(!v2||!S)return;
    var d=res||{};
    var entries=Array.isArray(d.entries)?d.entries:[];
    if(!entries.length){ v2.innerHTML='<p class="tv-muted">压缩包内没有可列出的文件。</p>'; return; }
    var html='<div class="tv-muted" style="margin-bottom:6px">共 '+entries.length+' 个条目'+(d.encrypted?' · 已加密':'')+'</div><div class="tv-zip-tree">';
    for(var i=0;i<entries.length;i++){
      var e=entries[i]||{};
      var name=String(e.name||e.innerPath||'');
      var depth=Math.max(0,String(e.innerPath||'').split('/').length-1);
      html+='<div class="tv-explorer-row tv-tree-item" style="margin-left:'+(depth*12)+'px">';
      if(e.isDirectory){
        html+='<span class="tv-badge">目录</span><b>'+esc(name)+'</b>';
      }else{
        html+='<span class="tv-badge blue">'+esc(String(e.ext||'').toUpperCase()||'文件')+'</span>'
          +'<b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">'+esc(name)+'</b>'
          +'<span class="tv-muted">'+esc(X.bytesText(e.size))+'</span>'
          +'<button type="button" class="tv-btn tv-btn-ghost" data-fp-zippv="'+X.escAttr(e.sourceRef||'')
          +'" data-fp-ziptitle="'+X.escAttr(name)+'">预览</button>'
          +'<a class="tv-btn tv-btn-ghost" href="'+esc(X.previewUrl(e.sourceRef||'',true))+'" target="_blank" rel="noopener" download>下载</a>';
      }
      html+='</div>';
    }
    v2.innerHTML=html+'</div>';
  }).catch(function(e){ fail(e,'压缩包目录读取失败'); });
}
function loadOfd(){
  TV.api('GET','/api/files/structured-preview?source_ref='+encodeURIComponent(S.ref)).then(function(res){
    var v=vw(); if(!v||!S)return;
    var d=res||{};
    if(d.kind==='text'&&d.text){ v.innerHTML='<div class="tv-md-body">'+X.mdToHtml(String(d.text))+'</div>'; return; }
    v.innerHTML=X.binaryHtml(d,S.ref,S.lanPath,S.title,'数电发票 / 公文原件暂未提取到文字摘要，可下载源文件查看。');
  }).catch(function(){
    var v=vw(); if(!v||!S)return;
    v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,'数电发票 / 公文原件暂未提取到文字摘要，可下载源文件查看。');
  });
}
function fail(e,prefix){
  var v=vw(); if(!v||!S)return;
  v.innerHTML=X.binaryHtml({},S.ref,S.lanPath,S.title,(prefix||'在线解析预览不可用')+'：'+((e&&e.message)||'请下载源文件查看'));
}
function onClick(ev){
  var el=rootEl(); if(!el)return;
  if(ev.target===el){ closePreview(); return; }
  var t=ev.target;
  if(!t||!t.closest)return;
  var zip=t.closest('[data-fp-zippv]');
  if(zip){ TV.previewFile(zip.getAttribute('data-fp-zippv'),zip.getAttribute('data-fp-ziptitle')||'原件预览',S?S.lanPath:''); return; }
  var b=t.closest('[data-fp-act]');
  if(!b)return;
  var act=b.getAttribute('data-fp-act');
  if(act==='close'){ closePreview(); return; }
  if(!S)return;
  if(act==='copy'){ copyLan(); return; }
  if(act==='prev'){ step(-1); return; }
  if(act==='next'){ step(1); return; }
  if(act==='zoomin'){ setZoom(S.zoom+25); return; }
  if(act==='zoomout'){ setZoom(S.zoom-25); return; }
  if(act==='zoom100'){ setZoom(100); return; }
  if(act==='rotl'){ S.rot=(S.rot+270)%360; applyImage(); return; }
  if(act==='rotr'){ S.rot=(S.rot+90)%360; applyImage(); return; }
  if(act==='pdfmode'){ S.pdfMode=(S.pdfMode==='pages')?'iframe':'pages'; paint(); return; }
  if(act==='pdfprev'){ if((S.pdfPage||1)>1){ S.pdfPage--; renderPdfPage(); } return; }
  if(act==='pdfnext'){ if((S.pdfPage||1)<(S.pdfTotal||1)){ S.pdfPage++; renderPdfPage(); } return; }
  if(act==='toggle'){
    S.view=(S.view==='layout')?'raw':'layout';
    var bar=el.querySelector('#fpBar');
    if(bar)bar.innerHTML=barHtml();
    renderText();
  }
}
TV.previewFile = function(sourceRef, title, lanPath, opts){
  var ref=String(sourceRef||'').trim();
  if(!ref){ TV.toast('缺少原件引用，无法预览','warn'); return; }
  var o=opts||{};
  var rawTitle=String(title||'原件预览');
  var c=X.classify(ref,rawTitle);
  S={ ref:ref, title:rawTitle, lanPath:String(lanPath||o.lanPath||''), ext:c.ext, kind:c.kind,
      siblings:Array.isArray(o.siblings)?o.siblings:[], zoom:100, rot:0,
      pdfMode:'iframe', pdfPage:1, pdfTotal:1,
      view:(c.kind==='doc')?'layout':'raw' };
  var el=rootEl();
  if(!el){ el=document.createElement('div'); el.id='tv-preview-overlay'; document.body.appendChild(el); }
  el.innerHTML=SHELL;
  el.onclick=onClick;
  paint();
};
TV.previewClose = closePreview;
document.addEventListener('keydown',function(ev){
  if(!rootEl())return;
  var k=String(ev.key||'');
  if(k==='Escape'){ ev.preventDefault(); ev.stopPropagation(); closePreview(); return; }
  if(!S)return;
  if(S.kind==='image'&&(k==='ArrowLeft'||k==='ArrowRight')){
    ev.preventDefault(); ev.stopPropagation();
    step(k==='ArrowRight'?1:-1);
  }
},true);
document.addEventListener('dblclick',function(ev){
  var t=ev.target; var node=t&&t.closest?t.closest('[data-preview-ref]'):null;
  if(!node||!TV.previewFile)return; var ref=node.getAttribute('data-preview-ref')||'';
  if(!ref)return; ev.preventDefault();
  TV.previewFile(ref,node.getAttribute('data-preview-title')||'原件预览',node.getAttribute('data-preview-lan')||'');
});
})();
`
