/**
 * 资料视图附：知识文档库列表 / 来源-部门-分类-关键词筛选 / 新建 / 删除 / 载入示例模板。
 * 详情工作区（手写文档就地编辑、NAS 挂载资料只读预览、治理栏、切片过滤）在 kb-doc-detail.ts。
 */
export const kbDocsJs = String.raw`
var kbDocSearchTimer=null;
function kbDocIsNas(d){
  if(!d)return false;
  if(d.indexed_file_id!==undefined&&d.indexed_file_id!==null&&d.indexed_file_id!=='')return true;
  if(d.read_only===true)return true;
  return false;
}
function kbDocList(){
  var list=kbState.spaces||[];
  if(!list.length)list=(TV.state&&TV.state.spaces)||[];
  return list;
}
function kbFindSpace(id){
  var list=(TV.state&&TV.state.spaces)||[];
  if(!list.length)list=kbState.spaces||[];
  for(var i=0;i<list.length;i++){
    if(Number(list[i].id)===Number(id))return list[i];
  }
  return null;
}
function kbSpaceName(id){
  var sp=kbFindSpace(id);
  if(sp)return sp.name||sp.code||('空间 #'+sp.id);
  return '空间 #'+id;
}
function kbSpaceOptionsHtml(selectedId,spaces){
  var list=spaces||[];
  var html='';var hit=false;
  for(var i=0;i<list.length;i++){
    var s=list[i]||{};
    var sel=Number(s.id)===Number(selectedId);
    if(sel)hit=true;
    html+='<option value="'+esc(s.id)+'"'+(sel?' selected':'')+'>'+esc(s.name||s.code||('空间 #'+s.id))+'</option>';
  }
  if(selectedId&&!hit){
    html='<option value="'+esc(selectedId)+'" selected>'+esc(kbSpaceName(selectedId))+'</option>'+html;
  }
  return html||'<option value="">默认空间</option>';
}
function kbDocSourceBadge(d){
  if(kbDocIsNas(d))return '<span class="tv-badge amber">来自 NAS 挂载资料</span>';
  var src=String(d&&d.doc_source||'web');
  return src==='upload'?'<span class="tv-badge">零星上传</span>':'<span class="tv-badge blue">站内文档</span>';
}
function kbRefreshCatSelect(){
  var sel=$('#kbDocCatFilter');if(!sel)return;
  var cats=[];
  (kbState.docs||[]).forEach(function(d){
    var c=String(d&&d.category||'通用');
    if(cats.indexOf(c)<0)cats.push(c);
  });
  var cur=String(kbState.docCatFilter||'');
  if(cur&&cats.indexOf(cur)<0)cats.push(cur);
  cats.sort();
  var html='<option value="">全部分类</option>';
  cats.forEach(function(c){
    html+='<option value="'+esc(c)+'"'+(cur===c?' selected':'')+'>'+esc(c)+'</option>';
  });
  sel.innerHTML=html;
}
function kbDocItemHtml(d,manage){
  var isNas=kbDocIsNas(d);
  var active=Number(kbState.activeId)===Number(d.id);
  var disabled=d.enabled!==undefined&&Number(d.enabled)===0;
  var pvAttr=(isNas&&d.source_path)?(' data-preview-ref="'+esc('nas:'+String(d.space_id||'')+':'+String(d.source_path))+'" data-preview-title="'+esc(d.title||'原件预览')+'"'):'';
  var html='<div class="tv-row tv-doc-row'+(active?' selected':'')+'" data-doc-open="'+esc(d.id)+'"'+pvAttr+' style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:6px 8px;border-bottom:1px solid var(--border);cursor:pointer">';
  html+='<b style="flex:1;min-width:120px">'+esc(d.title||'未命名文档')+'</b>';
  if(disabled)html+='<span class="tv-badge red">已停用</span>';
  html+='<span class="tv-badge">'+esc(d.category||'通用')+'</span>'+kbDocSourceBadge(d);
  html+='<span class="tv-muted">'+esc(String(d.chunk_count||0))+' 块</span>';
  if(manage&&!isNas&&d.editable!==false){
    html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-doc-del="'+esc(d.id)+'">删除</button>';
  }
  return html+'</div>';
}
function kbRenderDocsList(){
  var box=$('#kbDocList');if(!box)return;
  var manage=can('can_manage_kb');
  var cat=String(kbState.docCatFilter||'');
  var rows=(kbState.docs||[]).filter(function(d){
    return !cat||String(d&&d.category||'通用')===cat;
  });
  if(!rows.length){box.innerHTML='<p class="tv-muted" style="padding:8px">当前筛选下没有匹配的知识文档。可切换来源筛选或点右上角「+ 新增文档」「上传文件」。</p>';return}
  var groups={},order=[];
  rows.forEach(function(d){
    var k=(d&&d.department_id&&Number(d.department_id)>0)?String(d.department_id):'public';
    if(!groups[k]){groups[k]=[];order.push(k)}
    groups[k].push(d);
  });
  order.sort(function(a,b){if(a==='public')return 1;if(b==='public')return -1;return Number(a)-Number(b)});
  box.innerHTML=order.map(function(k){
    var label=k==='public'?'全员公共':kbDeptName(k);
    return '<details open class="tv-dept-group"><summary><span>'+esc(label)+'</span><span class="tv-badge">'+groups[k].length+'</span></summary>'
      +'<div class="tv-dept-group-body" style="padding:0;gap:0">'+groups[k].map(function(d){return kbDocItemHtml(d,manage)}).join('')+'</div></details>';
  }).join('');
}
async function kbLoadDocs(){
  var box=$('#kbDocList');if(!box)return;
  try{
    var qs=[];
    if(kbState.docSourceFilter)qs.push('doc_source='+encodeURIComponent(kbState.docSourceFilter));
    if(kbState.docDeptFilter)qs.push('department_id='+encodeURIComponent(kbState.docDeptFilter));
    if(kbState.docSearch)qs.push('search='+encodeURIComponent(kbState.docSearch));
    var url='/api/kb/docs'+(qs.length?('?'+qs.join('&')):'');
    var rows=(await TV.api('GET',url))||[];
    kbState.docs=rows;
    kbRefreshCatSelect();
    if(kbState.activeId&&!rows.some(function(d){return Number(d.id)===Number(kbState.activeId)})){
      kbState.activeId=0;kbState.active=null;kbResetDetail();
    }
    kbRenderDocsList();
  }catch(e){box.innerHTML='<p class="tv-error">加载失败：'+esc(e.message||'')+'</p>'}
}
async function kbDocOpen(id){
  var docId=Number(id);
  if(!docId)return;
  kbState.activeId=docId;
  kbState.chunkFilter='';
  kbRenderDocsList();
  var box=$('#kbDocDetail');
  if(box)box.innerHTML='<p class="tv-muted">正在加载文档正文…</p>';
  var chunkBox=$('#kbChunkBox');
  if(chunkBox)chunkBox.innerHTML='<p class="tv-muted">正在加载切片…</p>';
  try{
    var full=await TV.api('GET','/api/kb/docs/'+docId);
    if(Number(kbState.activeId)!==docId)return;
    kbState.active=full||{id:docId};
    kbRenderDetail();
  }catch(e){
    kbState.active=null;
    if(box)box.innerHTML='<p class="tv-error">文档加载失败：'+esc(e.message||'')+'</p>';
  }
  kbLoadChunks(docId);
}
function kbDocModal(){
  var spaces=kbDocList();
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">归属部门（必选）</span><select class="tv-select" data-kd="department_id">'+kbDeptOptsHtml('',true,'')+'</select></label>'
   +'<label class="tv-row"><span class="tv-muted">文档标题</span><input class="tv-input" data-kd="title" value=""></label>'
   +'<label class="tv-row"><span class="tv-muted">分类</span><input class="tv-input" data-kd="category" value="通用"></label>'
   +'<label class="tv-row"><span class="tv-muted">所属空间</span><select class="tv-select" data-kd="space_id">'+kbSpaceOptionsHtml('',spaces)+'</select></label>'
   +'<label class="tv-row" style="align-items:flex-start"><span class="tv-muted">正文（支持 Markdown，可直接粘贴）</span>'
   +'<textarea class="tv-textarea" data-kd="content_md" rows="10" style="width:100%"></textarea></label>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="kbDocSave">保存文档</button></div>';
  var content=TV.modal('新增知识文档',html);
  if(!content)return;
  if(!spaces.length&&!kbState.spacesTried){
    kbState.spacesTried=true;
    kbEnsureSpaces().then(function(list){
      var sel=content.querySelector('[data-kd="space_id"]');
      if(sel)sel.innerHTML=kbSpaceOptionsHtml('',list);
    });
  }
  var btn=content.querySelector('#kbDocSave');
  if(!btn)return;
  btn.onclick=function(){
    var payload={};
    $$('[data-kd]',content).forEach(function(inp){payload[inp.getAttribute('data-kd')]=String(inp.value||'')});
    payload.title=String(payload.title||'').trim();
    payload.category=String(payload.category||'').trim()||'通用';
    if(!payload.department_id){TV.toast('请选择归属部门（或全员公共）','warn');return}
    payload.department_id=payload.department_id==='public'?null:Number(payload.department_id);
    if(!payload.title){TV.toast('请填写文档标题','warn');return}
    if(!String(payload.content_md||'').trim()){TV.toast('请填写或粘贴文档正文','warn');return}
    if(payload.space_id)payload.space_id=Number(payload.space_id);else delete payload.space_id;
    btn.disabled=true;
    TV.api('POST','/api/kb/docs',payload).then(function(doc){
      TV.toast('文档已保存并自动切片','ok');
      TV.closeModal();
      var id=doc&&doc.id;
      return kbLoadDocs().then(function(){if(id)kbDocOpen(id);if(typeof kbLoadOverview==='function')kbLoadOverview()});
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function kbWireDocs(){
  var srcF=$('#kbDocSrcFilter');
  if(srcF){srcF.value=kbState.docSourceFilter;srcF.onchange=function(){kbState.docSourceFilter=String(srcF.value||'');kbLoadDocs()}}
  var df=$('#kbDocDeptFilter');
  if(df)df.onchange=function(){kbState.docDeptFilter=String(df.value||'');kbLoadDocs()};
  var cf=$('#kbDocCatFilter');
  if(cf)cf.onchange=function(){kbState.docCatFilter=String(cf.value||'');kbRenderDocsList()};
  var qf=$('#kbDocSearch');
  if(qf){
    qf.value=kbState.docSearch||'';
    qf.oninput=function(){
      kbState.docSearch=String(qf.value||'').trim();
      if(kbDocSearchTimer)clearTimeout(kbDocSearchTimer);
      kbDocSearchTimer=setTimeout(function(){kbDocSearchTimer=null;kbLoadDocs()},220);
    };
  }
  var addBtn=$('#kbDocAdd');
  if(addBtn)addBtn.onclick=function(){
    if(!can('can_manage_kb')){TV.toast('权限不足，请联系管理员开通','warn');return}
    kbDocModal();
  };
  var tplBtn=$('#kbDocTpl');
  if(tplBtn)tplBtn.onclick=function(){
    tplBtn.disabled=true;
    TV.api('POST','/api/kb/docs/load-templates',{}).then(function(res){
      tplBtn.disabled=false;
      var loaded=Number((res&&res.loaded)||0),skipped=Number((res&&res.skipped)||0);
      TV.toast('已载入 '+loaded+' 篇示例文档'+(skipped?('，跳过已存在的 '+skipped+' 篇'):''),'ok');
      kbLoadDocs();if(typeof kbLoadOverview==='function')kbLoadOverview();
    }).catch(function(e){tplBtn.disabled=false;TV.toast(e.message||'载入模板失败','err')});
  };
  var list=$('#kbDocList');
  if(list)list.onclick=function(ev){
    var t=ev.target;
    var delBtn=t&&t.closest?t.closest('[data-doc-del]'):null;
    if(delBtn){
      var did=Number(delBtn.getAttribute('data-doc-del'));
      TV.confirmDialog('删除知识文档','删除后该文档的切片不再参与智能检索，确定删除吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/kb/docs/'+did).then(function(){
          TV.toast('文档已删除','ok');
          if(Number(kbState.activeId)===did){kbState.activeId=0;kbState.active=null;kbResetDetail()}
          kbLoadDocs();if(typeof kbLoadOverview==='function')kbLoadOverview();
        }).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
      return;
    }
    var openBtn=t&&t.closest?t.closest('[data-doc-open]'):null;
    if(openBtn){kbDocOpen(Number(openBtn.getAttribute('data-doc-open')))}
  };
  var detail=$('#kbDocDetail');
  if(detail)detail.onclick=function(ev){kbDocDetailClick(ev)};
}
`
