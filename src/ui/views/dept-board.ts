/**
 * 部门板块虚拟标签：资料看板（快速查询、来源/格式筛选、清单/卡片视图切换、双击直开在线预览）。
 * 暴露 TV.deptBoard.panel(container, dept)。
 */
export const deptBoardJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function ico(n,s){try{return (typeof TV.icon==='function'&&TV.icon(n,s||14))||''}catch(e){return ''}}
function fmtSize(n){
  var b=Number(n||0);if(!isFinite(b)||b<=0)return '-';
  if(b>=1024*1024)return (b/(1024*1024)).toFixed(1)+' MB';
  if(b>=1024)return (b/1024).toFixed(1)+' KB';
  return b+' B';
}
function fmtDate(ms){
  if(!ms)return '-';var d=new Date(Number(ms));if(isNaN(d.getTime()))return '-';
  var p=function(x){return x<10?'0'+x:''+x};
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate());
}
var SRC_LABEL={all:'全部',nas:'NAS 空间',web:'网页文档',upload:'上传资料',output:'部门成果'};
var SRC_BADGE={nas:'blue',web:'green',upload:'amber',output:'blue'};
var st={deptId:0,q:'',source:'all',ext:'',tag:'',view:'table',data:{items:[],counts:{},exts:[],tags:[],pendingTagCount:0,spaces:[]},selectedKey:''};

function openDocModal(docId,title){
  TV.api('GET','/api/kb/docs/'+docId).then(function(doc){
    var body=String((doc&&(doc.content_md||doc.content))||'');
    var rendered=(TV.fpExt&&typeof TV.fpExt.mdToHtml==='function')?TV.fpExt.mdToHtml(body):('<pre style="white-space:pre-wrap">'+esc(body)+'</pre>');
    var html='<div class="tv-muted" style="margin-bottom:8px">分类：'+esc((doc&&doc.category)||'通用')+' · 更新：'+esc(fmtDate(doc&&doc.updated_at))+'</div>'
      +'<div class="tv-md-body">'+rendered+'</div>';
    TV.modal((doc&&doc.title)||title||'文档预览',html);
  }).catch(function(e){TV.toast(e.message||'读取文档失败','err')});
}
function openItem(it){
  if(!it)return;
  if(it.sourceRef&&typeof TV.previewFile==='function'){
    TV.previewFile(it.sourceRef,it.title||'文件预览',it.lanPath||'');
    return;
  }
  if(it.docId){openDocModal(it.docId,it.title);return}
  TV.toast('该条目暂无可预览原件','warn');
}
function boardTableHtml(items){
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +'<th class="tv-sticky-col">名称</th><th>来源</th><th>标签</th><th>格式</th><th>位置 / 分类</th><th class="num">大小</th><th class="num">更新时间</th><th>操作</th>'
    +'</tr></thead><tbody>';
  if(!items.length)return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">当前筛选下没有资料，可尝试清空关键词或切换来源。</td></tr></tbody></table>';
  items.forEach(function(it){
    var sel=st.selectedKey===it.key;
    var loc=it.kind==='nas'?((it.spaceName?it.spaceName+' / ':'')+it.relPath):(it.category||it.relPath||'部门资料');
    var warn=it.status==='ocr_capped'?' <span class="tv-badge amber">待识字</span>':'';
    var dup=Number(it.dupCount||0)>0?(' <span class="tv-badge" title="'+esc('已合并副本：'+(it.dupLocations||[]).join('；'))+'">已合并'+Number(it.dupCount)+'份</span>'):'';
    var tgHtml=(it.tags&&it.tags.length)?it.tags.slice(0,3).map(function(tg){return '<span class="tv-badge blue">'+esc(tg.name)+'</span>'}).join(' ')+(it.tags.length>3?(' +'+Number(it.tags.length-3)):''):(it.needsTagReview?'<span class="tv-badge red">待分标签</span>':'<span class="tv-muted">-</span>');
    h+='<tr class="tv-wb-row-click'+(sel?' selected':'')+'" data-bd-key="'+esc(it.key)+'">'
      +'<td class="tv-sticky-col"><b>'+esc(it.title||'-')+'</b>'+warn+dup+'</td>'
      +'<td><span class="tv-badge '+(SRC_BADGE[it.source]||'')+'">'+esc(SRC_LABEL[it.source]||it.source)+'</span></td>'
      +'<td style="white-space:nowrap">'+tgHtml+'</td>'
      +'<td class="tv-num">'+esc(String(it.ext||'-').toUpperCase())+'</td>'
      +'<td class="tv-muted" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+esc(loc)+'">'+esc(loc)+'</td>'
      +'<td class="num">'+esc(it.kind==='doc'?('约 '+it.size+' 字'):fmtSize(it.size))+'</td>'
      +'<td class="num">'+esc(fmtDate(it.updatedAt))+'</td>'
      +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-bd-tag="'+esc(it.key)+'">标签</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-bd-open="'+esc(it.key)+'">预览</button></td></tr>';
  });
  return h+'</tbody></table>';
}
function boardGridHtml(items){
  if(!items.length)return '<div class="tv-muted" style="text-align:center;padding:24px">当前筛选下没有资料。</div>';
  return '<div class="tv-explorer-grid">'+items.map(function(it){
    var sel=st.selectedKey===it.key;
    var ext=String(it.ext||'DOC').toUpperCase().slice(0,5);
    return '<button type="button" class="tv-explorer-card'+(sel?' selected':'')+'" data-bd-key="'+esc(it.key)+'" style="text-align:left">'
      +'<div class="tv-row" style="justify-content:space-between;width:100%"><span class="tv-badge '+(SRC_BADGE[it.source]||'')+'">'+esc(ext)+'</span>'
      +'<span class="tv-muted" style="font-size:11px">'+esc(SRC_LABEL[it.source]||'')+'</span></div>'
      +'<div style="font-weight:600;font-size:12.5px;line-height:1.35;word-break:break-word;margin-top:4px">'+esc(it.title||'-')+'</div>'
      +'<div class="tv-muted" style="font-size:11px;margin-top:4px">'+esc(fmtDate(it.updatedAt))+' · '+esc(it.kind==='doc'?(it.size+' 字'):fmtSize(it.size))+'</div></button>';
  }).join('')+'</div>';
}
function renderBody(container){
  var d=st.data||{};
  var counts=d.counts||{};
  var items=Array.isArray(d.items)?d.items:[];
  var srcBox=$('#bdSrcBar',container);
  if(srcBox){
    srcBox.innerHTML=['all','nas','web','upload','output'].map(function(k){
      return '<button type="button" class="tv-chip'+(st.source===k?' active':'')+'" data-bd-src="'+k+'">'+esc(SRC_LABEL[k])+' '+Number(counts[k]||0)+'</button>';
    }).join('');
  }
  var extBox=$('#bdExtBar',container);
  if(extBox){
    var exts=Array.isArray(d.exts)?d.exts:[];
    extBox.innerHTML='<button type="button" class="tv-chip'+(!st.ext?' active':'')+'" data-bd-ext="">全部格式</button>'
      +exts.map(function(x){
        return '<button type="button" class="tv-chip'+(st.ext===x.ext?' active':'')+'" data-bd-ext="'+esc(x.ext)+'">'+esc(String(x.ext).toUpperCase())+' '+Number(x.count||0)+'</button>';
      }).join('');
  }
  var tagBox=$('#bdTagBar',container);
  if(tagBox){
    var tgs=Array.isArray(d.tags)?d.tags:[];
    var pt=Number(d.pendingTagCount||0);
    var th='<button type="button" class="tv-chip'+(!st.tag?' active':'')+'" data-bd-tagf="">全部标签</button>';
    if(pt>0||st.tag==='_pending')th+='<button type="button" class="tv-chip'+(st.tag==='_pending'?' active':'')+'" data-bd-tagf="_pending">待分标签 '+pt+'</button>';
    tgs.forEach(function(tg){th+='<button type="button" class="tv-chip'+(st.tag===tg.code?' active':'')+'" data-bd-tagf="'+esc(tg.code)+'">'+esc(tg.name)+' '+Number(tg.count||0)+'</button>'});
    tagBox.innerHTML=th;
  }
  var info=$('#bdCountInfo',container);
  if(info){
    var dc=Number(d.duplicateCount||0);
    info.textContent='共 '+Number(d.total||items.length)+' 份资料'+(dc>0?('（已去重 '+dc+' 份）'):'')+' · 单击选中，双击预览';
  }
  var spBtn=$('#bdOpenNas',container);
  if(spBtn)spBtn.style.display=(d.spaces&&d.spaces.length)?'inline-flex':'none';
  var grid=$('#bdGrid',container);
  if(grid)grid.innerHTML=st.view==='grid'?boardGridHtml(items):boardTableHtml(items);
  var vt=$('#bdViewTable',container),vg=$('#bdViewGrid',container);
  if(vt)vt.classList.toggle('active',st.view==='table');
  if(vg)vg.classList.toggle('active',st.view==='grid');
}
async function loadBoard(container){
  var grid=$('#bdGrid',container);
  var qs=[];
  if(st.q)qs.push('q='+encodeURIComponent(st.q));
  if(st.source&&st.source!=='all')qs.push('source='+encodeURIComponent(st.source));
  if(st.ext)qs.push('ext='+encodeURIComponent(st.ext));
  if(st.tag)qs.push('tag='+encodeURIComponent(st.tag));
  qs.push('limit=180');
  try{
    var res=await TV.api('GET','/api/departments/'+st.deptId+'/board?'+qs.join('&'));
    st.data=res||{items:[],counts:{},exts:[],spaces:[]};
    renderBody(container);
  }catch(e){
    if(grid)grid.innerHTML='<p class="tv-error" style="padding:12px">资料看板加载失败：'+esc(e.message||'请稍后重试')+'</p>';
  }
}
async function loadDeptAiLedgers(container,deptId){
  var box=$('#bdAiLedgerBar',container);if(!box)return;
  try{
    var res=await TV.api('GET','/api/ai-ledger/dept/'+deptId);
    if(st.deptId!==Number(deptId))return;
    var files=(res&&Array.isArray(res.files))?res.files:[];
    if(!files.length){box.setAttribute('hidden','hidden');box.innerHTML='';return}
    box.removeAttribute('hidden');
    box.innerHTML='<span class="tv-muted" style="font-size:12px"><b>可下载台账表：</b></span>'
      +files.map(function(f){
        var name=String(f.name||'');
        return '<a class="tv-btn tv-btn-ghost tv-btn-sm" href="/api/ai-ledger/download?name='+encodeURIComponent(name)+'" download>'
          +esc(f.label||name)+'（'+esc(fmtSize(f.size))+'）</a>';
      }).join('');
  }catch(e){
    box.setAttribute('hidden','hidden');box.innerHTML='';
  }
}
function boardPanel(container,dept){
  if(st.deptId!==Number(dept.id)){
    st.deptId=Number(dept.id);st.q='';st.source='all';st.ext='';st.tag='';st.selectedKey='';
  }
  container.innerHTML='<div class="tv-workbook">'
    +'<div class="tv-row" id="bdAiLedgerBar" hidden style="gap:6px;flex-wrap:wrap;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border);background:var(--surface-2)"></div>'
    +'<div class="tv-wb-bar">'
    +'<input class="tv-input" id="bdSearch" value="'+esc(st.q)+'" placeholder="检索本部门资料、图纸、文档、成果、标签…" style="min-width:210px;flex:1;max-width:340px">'
    +'<span class="tv-muted" id="bdCountInfo">正在加载…</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="bdAutoTag">自动分标签</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="bdOpenNas" style="display:none">浏览 NAS 目录</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="bdViewTable">清单</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="bdViewGrid">卡片</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="bdRefresh">刷新</button>'
    +'</div>'
    +'<div class="tv-row" style="gap:6px;flex-wrap:wrap;padding:6px 10px;border-bottom:1px solid var(--border);background:var(--surface-2)">'
    +'<div class="tv-row" id="bdSrcBar" style="gap:5px;flex-wrap:wrap"></div>'
    +'<span style="width:1px;height:14px;background:var(--border);margin:0 4px"></span>'
    +'<div class="tv-row" id="bdExtBar" style="gap:5px;flex-wrap:wrap"></div>'
    +'</div>'
    +'<div class="tv-row" id="bdTagBar" style="gap:5px;flex-wrap:wrap;padding:5px 10px;border-bottom:1px solid var(--border)"></div>'
    +'<div class="tv-wb-grid" id="bdGrid"><p class="tv-muted" style="padding:14px">正在聚合本部门资料…</p></div>'
    +'</div>';
  var findItem=function(k){return ((st.data&&st.data.items)||[]).filter(function(x){return x.key===k})[0]||null};
  var t=null;
  var inp=$('#bdSearch',container);
  if(inp)inp.oninput=function(){clearTimeout(t);t=setTimeout(function(){st.q=String(inp.value||'').trim();loadBoard(container)},220)};
  var vt=$('#bdViewTable',container);if(vt)vt.onclick=function(){st.view='table';renderBody(container)};
  var vg=$('#bdViewGrid',container);if(vg)vg.onclick=function(){st.view='grid';renderBody(container)};
  var rf=$('#bdRefresh',container);if(rf)rf.onclick=function(){loadBoard(container)};
  var at=$('#bdAutoTag',container);if(at)at.onclick=function(){
    at.disabled=true;
    TV.api('POST','/api/tags/auto-classify',{departmentId:st.deptId}).then(function(r){
      at.disabled=false;
      TV.toast('已打标 '+Number(r.tagged||0)+' 份（多标签 '+Number(r.multiTagged||0)+' 份），待人工确认 '+Number(r.pendingReview||0)+' 份','ok');
      loadBoard(container);
    }).catch(function(e){at.disabled=false;TV.toast(e.message||'自动分标签失败','err')});
  };
  var onas=$('#bdOpenNas',container);
  if(onas)onas.onclick=function(){
    var sps=(st.data&&st.data.spaces)||[];if(!sps.length)return;
    if(sps.length===1){var s0=sps[0];if(TV.openFileExplorer)TV.openFileExplorer(s0.id,{spaceName:s0.name,lanPathPrefix:s0.lan_path_prefix||''});return}
    var c=TV.modal('选择 NAS 空间','<div class="tv-list">'+sps.map(function(s){
      return '<button type="button" class="tv-btn tv-btn-ghost" style="justify-content:flex-start" data-bd-sp="'+esc(s.id)+'">'+esc(s.name||s.code)+'</button>';
    }).join('')+'</div>');if(!c)return;
    c.onclick=function(ev){
      var b=ev.target&&ev.target.closest?ev.target.closest('[data-bd-sp]'):null;if(!b)return;
      var sp=sps.filter(function(x){return Number(x.id)===Number(b.getAttribute('data-bd-sp'))})[0];
      if(sp&&TV.openFileExplorer)TV.openFileExplorer(sp.id,{spaceName:sp.name,lanPathPrefix:sp.lan_path_prefix||''});
    };
  };
  var grid=$('#bdGrid',container);
  if(grid)grid.ondblclick=function(ev){
    var row=ev.target&&ev.target.closest?ev.target.closest('[data-bd-key]'):null;
    if(row)openItem(findItem(row.getAttribute('data-bd-key')));
  };
  container.onclick=function(ev){
    var tg=ev.target;if(!tg||!tg.closest)return;
    var sb=tg.closest('[data-bd-src]');if(sb){st.source=sb.getAttribute('data-bd-src')||'all';loadBoard(container);return}
    var eb=tg.closest('[data-bd-ext]');if(eb){st.ext=eb.getAttribute('data-bd-ext')||'';loadBoard(container);return}
    var tf=tg.closest('[data-bd-tagf]');if(tf){st.tag=tf.getAttribute('data-bd-tagf')||'';loadBoard(container);return}
    var tgb=tg.closest('[data-bd-tag]');if(tgb){var it=findItem(tgb.getAttribute('data-bd-tag'));if(it&&typeof TV.fileTagsModal==='function'){it.departmentId=st.deptId;TV.fileTagsModal(it,function(){loadBoard(container)})}return}
    var ob=tg.closest('[data-bd-open]');if(ob){openItem(findItem(ob.getAttribute('data-bd-open')));return}
    var rw=tg.closest('[data-bd-key]');
    if(rw){
      st.selectedKey=rw.getAttribute('data-bd-key')||'';
      $$('[data-bd-key]',container).forEach(function(el){el.classList.toggle('selected',el.getAttribute('data-bd-key')===st.selectedKey)});
    }
  };
  loadBoard(container);
  loadDeptAiLedgers(container,dept.id);
}
TV.deptBoard={panel:boardPanel};
})();
`
