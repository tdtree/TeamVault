/**
 * 资料视图附：知识文档详情工作区（手写文档就地编辑 / 来自 NAS 挂载资料只读预览）与切片气泡。
 * 与 kb.ts / kb-docs.ts 拼进同一个闭包，直接复用 esc/$/$$/can、kbState 与 kb-docs.ts 的辅助函数。
 */
export const kbDocDetailJs = String.raw`
function kbEnsureSpaces(){
  var list=(TV.state&&TV.state.spaces)||[];
  if(list.length)return Promise.resolve(list);
  if(kbState.spacesLoading)return kbState.spacesLoading;
  kbState.spacesLoading=TV.api('GET','/api/spaces').then(function(res){
    var rows=Array.isArray(res)?res:[];
    if(TV.state)TV.state.spaces=rows;
    kbState.spacesLoading=null;
    return rows;
  }).catch(function(){
    kbState.spacesLoading=null;
    return (TV.state&&TV.state.spaces)||[];
  });
  return kbState.spacesLoading;
}
function kbNasRef(d){
  return 'nas:'+String(d&&d.space_id!==undefined&&d.space_id!==null?d.space_id:'')+':'+String(d&&d.source_path?d.source_path:'');
}
function kbPreviewHref(d,download){
  return '/api/files/preview?source_ref='+encodeURIComponent(kbNasRef(d))+(download?'&download=1':'');
}
function kbLanPathFor(d){
  var sp=kbFindSpace(d&&d.space_id);
  if(!sp)return '';
  var prefix=String(sp.lan_path_prefix||'').trim();
  if(!prefix)return '';
  var rel=String(d&&d.source_path?d.source_path:'').split('::')[0];
  rel=rel.replace(/^[\\/]+/,'');
  if(!rel)return '';
  return prefix.replace(/[\\/]+$/,'')+'/'+rel;
}
function kbCopyLanPath(){
  var doc=kbState.active;
  if(!doc){TV.toast('请先选择一份文档','warn');return}
  var path=kbLanPathFor(doc);
  if(!path){TV.toast('该空间未配置局域网路径前缀，请联系管理员在空间设置里填写','warn');return}
  TV.copyText(path).then(function(){
    TV.toast('局域网路径已复制','ok');
  }).catch(function(){
    TV.toast('复制失败，请手动选择路径复制','warn');
  });
}
function kbVersionBarHtml(d){
  if(!d||!d.id)return '';
  var latest=Number(d.is_latest!==undefined?d.is_latest:1)===1;
  var label=String(d.version_label||(latest?'':'v1'));
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span class="tv-badge '+(latest?'green':'amber')+'">'+(latest?'现行最新版':'历史归档')+(label?(' '+esc(label)):'')+'</span>'
    +(label?'<span class="tv-muted">版本 '+esc(label)+'</span>':'')+'<span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-kd-versions="1">历史版本</button>';
  if(can('can_manage_kb'))html+=' <button type="button" class="tv-btn tv-btn-primary" data-kd-renew="1">更新换版</button>';
  return html+'</div>';
}
function kbDocRenewModal(){
  var doc=kbState.active;
  if(!doc||!doc.id){TV.toast('请先选择一份文档','warn');return}
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
    +'<label class="tv-model-row"><span class="tv-muted">新版本号（可留空自动生成）</span><input class="tv-input" data-kdr="version_label" placeholder="例如 2026 修订版"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">生效日期</span><input class="tv-input" type="date" data-kdr="effective_date"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">换版说明（可选）</span><input class="tv-input" data-kdr="note" placeholder="例如 更新制度条款"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="kdRenewSave">保存新版本</button></div>';
  var content=TV.modal('更新换版 · '+(doc.title||''),html);if(!content)return;var btn=content.querySelector('#kdRenewSave');if(!btn)return;
  btn.onclick=function(){
    var payload={};$$('[data-kdr]',content).forEach(function(el){payload[el.getAttribute('data-kdr')]=String(el.value||'').trim()});
    btn.disabled=true;btn.textContent='正在生成…';
    TV.api('POST','/api/kb/docs/'+doc.id+'/renew',payload).then(function(res){
      TV.closeModal();TV.toast('已生成新版本，旧版自动归档','ok');
      kbLoadDocs().then(function(){kbDocOpen(res&&res.id?Number(res.id):Number(doc.id))});
    }).catch(function(e){btn.disabled=false;btn.textContent='保存新版本';TV.toast((e&&e.message)||'换版失败','err')});
  };
}
async function kbDocVersionsModal(){
  var doc=kbState.active;if(!doc||!doc.id)return;
  var group=String(doc.version_group_id||('kb-'+doc.id));
  var content=TV.modal('历史版本 · '+(doc.title||''),'<div id="kdVerBox" class="tv-list"><p class="tv-muted">正在加载历史版本…</p></div>');
  if(!content)return;var box=content.querySelector('#kdVerBox');if(!box)return;
  try{
    var list=await TV.api('GET','/api/versions/kb_doc/'+encodeURIComponent(group));
    var rows=Array.isArray(list)?list:[];
    if(!rows.length){box.innerHTML='<p class="tv-muted">暂无历史版本记录，更新换版后会自动保留旧版。</p>';return}
    box.innerHTML=rows.map(function(v){
      var latest=Number(v.is_latest)===1;
      return '<div class="tv-row" style="padding:8px 0;border-bottom:1px solid var(--border);display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        +'<span class="tv-badge '+(latest?'green':'amber')+'">'+(latest?'现行最新版':'历史归档')+'</span>'
        +'<b>'+esc(v.version_label||('v'+v.version_no))+'</b><span class="tv-muted">'+esc(v.effective_date||'')+'</span>'
        +'<span class="tv-muted" style="flex:1;min-width:120px">'+esc(v.note||'')+'</span>'
        +(v.record_id?'<button type="button" class="tv-btn tv-btn-ghost" data-kd-ver-open="'+esc(v.record_id)+'">查看该版</button>':'')+'</div>';
    }).join('');
    box.onclick=function(ev){
      var t=ev.target;var b=t&&t.closest?t.closest('[data-kd-ver-open]'):null;
      if(!b)return;TV.closeModal();kbDocOpen(Number(b.getAttribute('data-kd-ver-open')));
    };
  }catch(e){box.innerHTML='<p class="tv-error">历史版本加载失败：'+esc(e.message||'请稍后重试')+'</p>'}
}
function kbNasDetailHtml(d,spaceName){
  var lan=kbLanPathFor(d);
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">';
  html+='<b>'+esc(d.title||'未命名文档')+'</b><span class="tv-badge amber">来自 NAS 挂载资料</span><span class="tv-badge">只读</span></div>';
  html+='<p class="tv-muted" style="margin:6px 0">来自 NAS 挂载资料，仅支持只读查看（原件在资料夹里，网页上不能改写）。</p>';
  html+='<div class="tv-row" style="display:flex;gap:12px;flex-wrap:wrap"><span class="tv-muted">分类：'+esc(d.category||'通用')+'</span><span class="tv-muted">所属空间：'+esc(spaceName)+'</span>';
  if(d.file_mtime_date)html+='<span class="tv-muted">资料日期：'+esc(d.file_mtime_date)+'</span>';
  html+='</div><div class="tv-muted" style="margin-top:4px;word-break:break-all">来源路径：'+esc(d.source_path||'未记录')+'</div>';
  html+='<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">';
  html+='<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-kd-preview="1">查看原件</button>'
   +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-kd-copy="1">复制局域网路径</button>'
   +'<a class="tv-btn tv-btn-ghost tv-btn-sm" href="'+esc(kbPreviewHref(d,true))+'" target="_blank" rel="noopener" download>下载原件</a></div>';
  if(lan)html+='<div class="tv-muted" style="margin-top:6px;word-break:break-all">局域网路径：'+esc(lan)+'</div>';
  else html+='<div class="tv-muted" style="margin-top:6px">该空间还没有配置局域网路径前缀，复制前请先让管理员在空间设置里填写。</div>';
  html+='<div class="tv-muted" style="margin-top:10px">提取的 Markdown 原文</div>';
  html+='<textarea class="tv-textarea" readonly rows="18" style="width:100%;margin-top:4px;background:var(--surface-2);color:var(--text);min-height:320px;font-size:14px;line-height:1.7">'+esc(d.content_md||'')+'</textarea>';
  return html;
}
function kbPlainDetailHtml(d,spaceName){
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">';
  html+='<b>'+esc(d.title||'未命名文档')+'</b><span class="tv-badge blue">网页手写文档</span><span class="tv-badge">只读</span></div>';
  html+='<p class="tv-muted" style="margin:6px 0">当前账号没有编辑知识库的权限，仅可查看正文。</p>';
  html+='<div class="tv-row" style="display:flex;gap:12px;flex-wrap:wrap"><span class="tv-muted">分类：'+esc(d.category||'通用')+'</span><span class="tv-muted">所属空间：'+esc(spaceName)+'</span></div>';
  html+='<textarea class="tv-textarea" readonly rows="18" style="width:100%;margin-top:8px;background:var(--surface-2);color:var(--text);min-height:360px;font-size:14px;line-height:1.7">'+esc(d.content_md||'')+'</textarea>';
  return html;
}
function kbDocEditHtml(d,spaces){
  var cats=[];
  (kbState.docs||[]).forEach(function(x){var c=String(x.category||'通用');if(cats.indexOf(c)<0)cats.push(c)});
  var catList='<datalist id="kbDocCatList">'+cats.map(function(c){return '<option value="'+esc(c)+'"></option>'}).join('')+'</datalist>';
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">';
  html+='<b>网页手写文档</b><span class="tv-badge blue">可编辑</span><span style="flex:1"></span>';
  if(d.file_mtime_date)html+='<span class="tv-muted">更新于 '+esc(d.file_mtime_date)+'</span>';
  html+='</div><div class="tv-grid" style="display:grid;gap:8px;margin-top:8px">';
  html+='<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:64px">标题</span>'
    +'<input class="tv-input" data-kd="title" style="flex:1;min-width:140px" value="'+esc(d.title||'')+'"></label>';
  html+='<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:64px">分类</span>'
    +'<input class="tv-input" data-kd="category" list="kbDocCatList" style="flex:1;min-width:140px" value="'+esc(d.category||'通用')+'">'+catList+'</label>';
  html+='<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:64px">归属部门</span>'
    +'<select class="tv-select" data-kd="department_id" style="flex:1;min-width:140px">'+kbDeptOptsHtml(d.department_id?String(d.department_id):'public',false,'')+'</select></label>'
    +'<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:64px">所属空间</span>'
    +'<select class="tv-select" data-kd="space_id" style="flex:1;min-width:140px">'+kbSpaceOptionsHtml(d.space_id,spaces)+'</select></label>';
  html+='<label class="tv-row" style="display:flex;gap:6px;align-items:flex-start"><span class="tv-muted" style="min-width:64px">正文</span>'
    +'<textarea class="tv-textarea" data-kd="content_md" rows="16" style="flex:1;width:100%;min-width:140px;min-height:280px;background:var(--surface-2);color:var(--text)">'+esc(d.content_md||'')+'</textarea></label>';
  html+='</div><div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-kd-save="'+esc(d.id)+'">保存修改</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-kd-cancel="1">取消</button>';
  html+='<span class="tv-muted">保存后会自动重新整理切片，智能检索立刻生效。</span></div>';
  return html;
}
function kbDocDetailHtml(doc){
  var d=doc||{};
  var spaceName=kbSpaceName(d.space_id);
  if(kbDocIsNas(d))return kbNasDetailHtml(d,spaceName);
  if(!can('can_manage_kb'))return kbPlainDetailHtml(d,spaceName);
  return kbDocEditHtml(d,(TV.state&&TV.state.spaces)||kbDocList());
}
function kbRenderDetail(){
  var box=$('#kbDocDetail');if(!box)return;
  var doc=kbState.active;
  if(!doc){box.innerHTML='<p class="tv-muted">点击左侧文档查看正文；网页手写文档可直接修改。</p>';return}
  var spaces=(TV.state&&TV.state.spaces)||[];
  if(!spaces.length&&!kbState.spacesTried){kbState.spacesTried=true;box.innerHTML=kbDocDetailHtml(doc);kbEnsureSpaces().then(function(){kbRenderDetail()});return}
  box.innerHTML=kbVersionBarHtml(doc)+kbDocDetailHtml(doc);
}
function kbResetDetail(){
  var box=$('#kbDocDetail');
  if(box)box.innerHTML='<p class="tv-muted">点击左侧文档查看正文；网页手写文档可直接在这里修改，来自 NAS 挂载的资料只能只读查看。</p>';
  var chunkBox=$('#kbChunkBox');
  if(chunkBox)chunkBox.innerHTML='<p class="tv-muted">点击左侧文档查看切片。</p>';
  kbState.chunks=[];kbState.chunkEditing=null;
}
function kbDocSave(btn){
  var box=$('#kbDocDetail');if(!box)return;
  var id=btn.getAttribute('data-kd-save');
  var title='',category='',spaceId='',deptId='',content='';
  $$('[data-kd]',box).forEach(function(inp){
    var k=inp.getAttribute('data-kd');
    if(k==='title')title=String(inp.value||'').trim();
    else if(k==='category')category=String(inp.value||'').trim();
    else if(k==='space_id')spaceId=String(inp.value||'').trim();
    else if(k==='department_id')deptId=String(inp.value||'').trim();
    else if(k==='content_md')content=String(inp.value||'');
  });
  if(!title){TV.toast('请填写文档标题','warn');return}
  if(!content.trim()){TV.toast('请填写或粘贴文档正文','warn');return}
  var payload={title:title,category:category||'通用',content_md:content,department_id:deptId==='public'||!deptId?null:Number(deptId)};
  var sid=Number(spaceId);if(spaceId&&isFinite(sid))payload.space_id=sid;
  btn.disabled=true;
  TV.api('PUT','/api/kb/docs/'+id,payload).then(function(res){
    var doc=res||{};
    var merged=Object.assign({},kbState.active||{},payload,doc);
    if(doc.content_md===undefined)merged.content_md=content;
    if(!merged.id)merged.id=Number(id);
    kbState.active=merged;kbState.activeId=Number(merged.id);
    kbState.docs=(kbState.docs||[]).map(function(x){return Number(x.id)===Number(merged.id)?Object.assign({},x,merged):x});
    kbRenderDetail();kbLoadDocs();kbLoadChunks(merged.id);
    TV.toast('文档已保存','ok');
    if(res&&res.rechunked===false)TV.toast('正文未变化，已复用已有切片','ok');
  }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
}
function kbDocDetailClick(ev){
  var t=ev.target;
  var saveBtn=t&&t.closest?t.closest('[data-kd-save]'):null;
  if(saveBtn){kbDocSave(saveBtn);return}
  if(t&&t.closest&&t.closest('[data-kd-cancel]')){kbRenderDetail();return}
  if(t&&t.closest&&t.closest('[data-kd-copy]')){kbCopyLanPath();return}
  if(t&&t.closest&&t.closest('[data-kd-preview]')){
    var doc=kbState.active;
    if(doc&&typeof TV.previewFile==='function')TV.previewFile(kbNasRef(doc),doc.title||'原件预览',kbLanPathFor(doc));
    return;
  }
  if(t&&t.closest&&t.closest('[data-kd-renew]')){kbDocRenewModal();return}
  if(t&&t.closest&&t.closest('[data-kd-versions]')){kbDocVersionsModal();return}
}
function kbChunkEditing(cid){
  return Boolean(kbState.chunkEditing&&Number(kbState.chunkEditing.id)===Number(cid));
}
function kbChunkHtml(c){
  var cid=Number(c.id);
  var editing=kbChunkEditing(cid);
  var html='<div class="tv-card" data-kbc-card="'+esc(cid)+'" style="padding:8px;background:var(--surface-2);border-color:var(--border)">';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<div class="tv-muted">第 '+esc(String(c.chunk_index!=null?c.chunk_index:c.id))+' 块'
    +(c.heading_path?(' · '+esc(c.heading_path)):'')+(c.page_hint?(' · '+esc(c.page_hint)):'')+'</div>'
    +'<span style="flex:1"></span>';
  if(can('can_manage_kb')&&!editing)html+='<button type="button" class="tv-btn tv-btn-ghost" data-kbc-edit="'+esc(cid)+'">微调本块</button>';
  html+='</div>';
  if(editing){
    var ed=kbState.chunkEditing||{};
    html+='<label class="tv-model-row" style="margin-top:6px"><span class="tv-muted">切片正文</span>'
      +'<textarea class="tv-textarea" data-kbc-field="content" rows="6" style="width:100%;background:var(--surface-2);color:var(--text)">'+esc(ed.content||'')+'</textarea></label>'
      +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">'
      +'<label class="tv-model-row"><span class="tv-muted">标题路径（可选）</span><input class="tv-input" data-kbc-field="heading_path" value="'+esc(ed.heading_path||'')+'"></label>'
      +'<label class="tv-model-row"><span class="tv-muted">页码提示（可选）</span><input class="tv-input" data-kbc-field="page_hint" value="'+esc(ed.page_hint||'')+'"></label></div>'
      +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
      +'<button type="button" class="tv-btn tv-btn-primary" data-kbc-save="'+esc(cid)+'">保存修改</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-kbc-cancel="1">取消</button></div>';
  }else{
    html+='<div style="white-space:pre-wrap;margin-top:4px;color:var(--text)">'+esc(c.content||'')+'</div>';
    if(c.context_text&&c.context_text!==c.content){
      html+='<div class="tv-muted" style="white-space:pre-wrap;margin-top:4px">检索时会带上的上下文：'+esc(c.context_text)+'</div>';
    }
  }
  return html+'</div>';
}
function kbRenderChunks(){
  var box=$('#kbChunkBox');if(!box)return;
  var chunks=kbState.chunks||[];
  if(!chunks.length){box.innerHTML='<p class="tv-muted">这份文档还没有切片，保存正文后会自动整理出知识点。</p>';return}
  box.innerHTML='<p class="tv-muted">共 '+chunks.length+' 块，每块是一个可被智能检索命中的知识点（长表格每一块都会带上表头行）。</p>'
    +chunks.map(kbChunkHtml).join('');
}
async function kbChunkSave(btn){
  var cid=Number(btn.getAttribute('data-kbc-save'));
  if(!cid||!kbChunkEditing(cid))return;
  var card=btn.closest('[data-kbc-card]');
  var val=function(name){var el=card?card.querySelector('[data-kbc-field="'+name+'"]'):null;return el?String(el.value||''):''};
  var content=val('content');
  if(!content.trim()){TV.toast('切片正文不能为空','warn');return}
  var payload={content:content,heading_path:val('heading_path').trim(),page_hint:val('page_hint').trim()};
  btn.disabled=true;btn.textContent='正在保存…';
  try{
    await TV.api('PUT','/api/kb/chunks/'+cid,payload);
    kbState.chunkEditing=null;
    TV.toast('切片已保存','ok');
    await kbLoadChunks(kbState.activeId);
  }catch(e){btn.disabled=false;btn.textContent='保存修改';TV.toast('切片保存失败：'+(e.message||'请稍后重试'),'err')}
}
function kbChunkClick(ev){
  var t=ev.target;if(!t||!t.closest)return;
  var editBtn=t.closest('[data-kbc-edit]');
  if(editBtn){
    var cid=Number(editBtn.getAttribute('data-kbc-edit'));
    var row=(kbState.chunks||[]).filter(function(c){return Number(c.id)===cid})[0];
    if(!row)return;
    kbState.chunkEditing={id:cid,docId:Number(kbState.activeId),content:row.content||'',heading_path:row.heading_path||'',page_hint:row.page_hint||''};
    kbRenderChunks();return;
  }
  if(t.closest('[data-kbc-cancel]')){kbState.chunkEditing=null;kbRenderChunks();return}
  var saveBtn=t.closest('[data-kbc-save]');
  if(saveBtn)kbChunkSave(saveBtn);
}
async function kbLoadChunks(id){
  var box=$('#kbChunkBox');if(!box)return;
  box.onclick=function(ev){kbChunkClick(ev)};
  box.innerHTML='<p class="tv-muted">正在加载切片…</p>';
  try{
    var res=await TV.api('GET','/api/kb/docs/'+id+'/chunks');
    if(Number(kbState.activeId)!==Number(id))return;
    var chunks=Array.isArray(res)?res:((res&&(res.chunks||res.items))||[]);
    kbState.chunks=chunks;
    if(kbState.chunkEditing&&Number(kbState.chunkEditing.docId)!==Number(id))kbState.chunkEditing=null;
    kbRenderChunks();
  }catch(e){box.innerHTML='<p class="tv-error">切片加载失败：'+esc(e.message||'')+'</p>'}
}
`
