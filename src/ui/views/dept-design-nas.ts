/**
 * 设计部附 1：规范查询系统 & 项目成果查询系统（树状筛选 + 在线预览 NAS 图纸/规范）。
 * 同时暴露公共 NAS 选取器 TV.designPickNas(dept, cb)。
 */
export const deptDesignNasJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function canW(dept){if(TV.can&&TV.can('is_admin'))return true;var r=String((dept&&dept.role)||'');return r==='write'||r==='lead'}
function openSpaces(spaces,cb){
  if(!spaces.length){TV.toast('暂无关联的 NAS 挂载空间，请先在空间设置中配置','warn');return}
  if(spaces.length===1){var s0=spaces[0];if(TV.openFileExplorer)TV.openFileExplorer(s0.id,{spaceName:s0.name,lanPathPrefix:s0.lan_path_prefix||'',onPick:cb});return}
  var c=TV.modal('选择 NAS 空间','<div class="tv-list">'+spaces.map(function(s){
    return '<button type="button" class="tv-btn tv-btn-ghost" style="justify-content:flex-start" data-dn-sp="'+esc(s.id)+'">'+esc(s.name||s.code)+'</button>';
  }).join('')+'</div>');if(!c)return;
  c.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-dn-sp]'):null;if(!b)return;
    var sid=Number(b.getAttribute('data-dn-sp'));
    var sp=spaces.filter(function(x){return Number(x.id)===sid})[0]||{};
    if(TV.openFileExplorer)TV.openFileExplorer(sid,{spaceName:sp.name||'',lanPathPrefix:sp.lan_path_prefix||'',onPick:cb});
  };
}
function pickNas(dept,cb){
  var ids=(dept&&Array.isArray(dept.nasSpaceIds))?dept.nasSpaceIds:[];
  var all=(TV.state&&Array.isArray(TV.state.spaces))?TV.state.spaces:[];
  var bound=all.filter(function(s){return ids.indexOf(Number(s.id))>=0});
  if(all.length){openSpaces(bound.length?bound:all,cb);return}
  TV.api('GET','/api/spaces').then(function(rows){
    if(TV.state)TV.state.spaces=Array.isArray(rows)?rows:[];
    var b2=TV.state.spaces.filter(function(s){return ids.indexOf(Number(s.id))>=0});
    openSpaces(b2.length?b2:TV.state.spaces,cb);
  }).catch(function(){TV.toast('获取 NAS 空间失败','err')});
}
function pvBtn(ref,title){
  var ok=TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(ref):/^(nas:|blob:|output:)/.test(String(ref||'').trim());
  if(!ok)return '<span class="tv-muted">-</span>';
  return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(ref)+'" data-preview-title="'+esc(title||'原件预览')+'">预览</button>';
}
var DISCS=['综合','建筑','结构','机电','给排水','暖通','消防','幕墙','景观'];
var STAGES=['方案','初设','施工图','盖章版','竣工图'];
function discOpts(cur,allLabel){
  return (allLabel?'<option value="">'+allLabel+'</option>':'')+DISCS.map(function(d){return '<option value="'+d+'"'+(cur===d?' selected':'')+'>'+d+'</option>'}).join('');
}

/* ---------- 1. 规范查询系统 ---------- */
function stdModal(dept,existing,onDone){
  var isEdit=Boolean(existing&&existing.id),r=existing||{discipline:'建筑',status:'active'};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">规范编号</span><input class="tv-input" data-ds="code" value="'+esc(r.code||'')+'" placeholder="如 GB 50016-2014"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">专业分类</span><select class="tv-select" data-ds="discipline">'+discOpts(r.discipline||'综合','')+'</select></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">规范名称</span><input class="tv-input" data-ds="name" value="'+esc(r.name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" data-ds="status"><option value="active"'+(r.status==='active'?' selected':'')+'>现行</option><option value="deprecated"'+(r.status==='deprecated'?' selected':'')+'>作废</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">实施日期</span><input class="tv-input" type="date" data-ds="effective_date" value="'+esc(r.effective_date||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">规范 PDF 附件（NAS）</span><div class="tv-row"><input class="tv-input" data-ds="source_ref" style="flex:1" value="'+esc(r.source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dsPick">选 NAS 文件</button></div></div>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-ds="note" value="'+esc(r.note||'')+'"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="dsSave">保存规范</button></div>';
  var c=TV.modal(isEdit?'编辑规范':'新增规范',html);if(!c)return;
  var pk=c.querySelector('#dsPick');if(pk)pk.onclick=function(){pickNas(dept,function(ref){var el=c.querySelector('[data-ds="source_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#dsSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-ds]',c).forEach(function(el){f[el.getAttribute('data-ds')]=String(el.value||'').trim()});
    if(!f.code||!f.name){TV.toast('请填写规范编号与名称','warn');return}
    btn.disabled=true;
    TV.api(isEdit?'PUT':'POST','/api/departments/'+dept.id+'/design-standards'+(isEdit?('/'+existing.id):''),f)
      .then(function(){TV.toast('已保存','ok');TV.closeModal();onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function standardsPanel(container,dept){
  var writable=canW(dept),rows=[];
  container.innerHTML='<div class="tv-kb-bar">'
    +'<input class="tv-input" id="dsQ" placeholder="搜索规范编号、名称、关键词…" style="min-width:190px;flex:1;max-width:300px">'
    +'<select class="tv-select" id="dsDisc">'+discOpts('','全部专业')+'</select>'
    +'<select class="tv-select" id="dsSt"><option value="">全部状态</option><option value="active">现行</option><option value="deprecated">作废</option></select>'
    +'<span style="flex:1"></span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dsAdd">+ 新增规范</button>':'')
    +'</div><div id="dsBox" style="overflow-x:auto"></div>';
  function renderTable(){
    var sRows=TV.tableSort?TV.tableSort.sort(rows,'dn_std',{code:{type:'text',get:function(r){return r.code||''}},name:{type:'text',get:function(r){return r.name||''}},disc:{type:'text',get:function(r){return r.discipline||''}},st:{type:'text',get:function(r){return r.status||''}},date:{type:'date',get:function(r){return r.effective_date||''}}},'date','desc'):rows;
    var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th('dn_std',ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
    var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('code','规范编号','tv-sticky-col')+th('name','名称')+th('disc','专业分类')+th('st','状态')+th('date','实施日期','num','desc')+'<th>在线阅览</th>'+(writable?'<th>操作</th>':'')+'</tr></thead><tbody>';
    if(!sRows.length)h+='<tr><td colspan="'+(writable?7:6)+'" class="tv-muted" style="text-align:center;padding:16px">暂无规范记录。</td></tr>';
    sRows.forEach(function(r){
      var attr=r.source_ref?(' data-preview-ref="'+esc(r.source_ref)+'" data-preview-title="'+esc(r.code+' '+r.name)+'"'):'';
      h+='<tr'+attr+'><td class="tv-sticky-col tv-num"><b>'+esc(r.code)+'</b></td><td>'+esc(r.name)+'</td><td><span class="tv-badge">'+esc(r.discipline)+'</span></td>'
        +'<td><span class="tv-badge '+(r.status==='active'?'green':'red')+'">'+(r.status==='active'?'现行':'作废')+'</span></td>'
        +'<td class="num">'+esc(r.effective_date||'-')+'</td><td>'+pvBtn(r.source_ref,r.code+' '+r.name)+'</td>'
        +(writable?'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ds-ed="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ds-del="'+esc(r.id)+'">删除</button></td>':'')+'</tr>';
    });
    $('#dsBox',container).innerHTML=h+'</tbody></table>';
  }
  async function load(){
    var qs=[];
    var q=$('#dsQ',container)?$('#dsQ',container).value.trim():'';if(q)qs.push('search='+encodeURIComponent(q));
    var d=$('#dsDisc',container)?$('#dsDisc',container).value:'';if(d)qs.push('discipline='+encodeURIComponent(d));
    var s=$('#dsSt',container)?$('#dsSt',container).value:'';if(s)qs.push('status='+encodeURIComponent(s));
    try{rows=(await TV.api('GET','/api/departments/'+dept.id+'/design-standards'+(qs.length?'?'+qs.join('&'):'')))||[]}
    catch(e){$('#dsBox',container).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    renderTable();
  }
  var t=null;
  var qi=$('#dsQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(load,220)};
  ['#dsDisc','#dsSt'].forEach(function(sel){var el=$(sel,container);if(el)el.onchange=load});
  var add=$('#dsAdd',container);if(add)add.onclick=function(){stdModal(dept,null,load)};
  container.onclick=function(ev){
    if(TV.tableSort&&TV.tableSort.handleClick(ev,renderTable))return;
    var ed=ev.target&&ev.target.closest?ev.target.closest('[data-ds-ed]'):null;
    if(ed){var r=rows.filter(function(x){return Number(x.id)===Number(ed.getAttribute('data-ds-ed'))})[0];if(r)stdModal(dept,r,load);return}
    var dl=ev.target&&ev.target.closest?ev.target.closest('[data-ds-del]'):null;
    if(dl)TV.confirmDialog('删除规范','确定删除该条规范记录吗？').then(function(yes){if(!yes)return;TV.api('DELETE','/api/departments/'+dept.id+'/design-standards/'+dl.getAttribute('data-ds-del')).then(function(){TV.toast('已删除','ok');load()}).catch(function(e){TV.toast(e.message||'删除失败','err')})});
  };
  load();
}

/* ---------- 2. 项目成果查询系统 ---------- */
function delivModal(dept,existing,onDone){
  var isEdit=Boolean(existing&&existing.id),r=existing||{stage:'施工图',discipline:'建筑'};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-dd="project_name" value="'+esc(r.project_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">阶段</span><select class="tv-select" data-dd="stage">'+STAGES.map(function(s){return '<option value="'+s+'"'+(r.stage===s?' selected':'')+'>'+s+'</option>'}).join('')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">专业</span><select class="tv-select" data-dd="discipline">'+discOpts(r.discipline||'综合','')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">版本标签</span><input class="tv-input" data-dd="version_label" value="'+esc(r.version_label||'')+'" placeholder="如 2026 盖章版"></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">成果名称</span><input class="tv-input" data-dd="file_name" value="'+esc(r.file_name||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">归档盘文件（NAS）</span><div class="tv-row"><input class="tv-input" data-dd="source_ref" style="flex:1" value="'+esc(r.source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ddPick">选 NAS 文件</button></div></div>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-dd="note" value="'+esc(r.note||'')+'"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ddSave">保存成果</button></div>';
  var c=TV.modal(isEdit?'编辑项目成果':'新增项目成果',html);if(!c)return;
  var pk=c.querySelector('#ddPick');if(pk)pk.onclick=function(){pickNas(dept,function(ref,name){var el=c.querySelector('[data-dd="source_ref"]');if(el)el.value=ref;var fn=c.querySelector('[data-dd="file_name"]');if(fn&&!fn.value)fn.value=name})};
  var btn=c.querySelector('#ddSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-dd]',c).forEach(function(el){f[el.getAttribute('data-dd')]=String(el.value||'').trim()});
    if(!f.project_name||!f.file_name){TV.toast('请填写项目名称与成果名称','warn');return}
    btn.disabled=true;
    TV.api(isEdit?'PUT':'POST','/api/departments/'+dept.id+'/design-deliverables'+(isEdit?('/'+existing.id):''),f)
      .then(function(){TV.toast('已保存','ok');TV.closeModal();onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function deliverablesPanel(container,dept){
  var writable=canW(dept),state={proj:'',stage:'',disc:'',items:[],tree:[]};
  container.innerHTML='<div class="tv-kb-bar">'
    +'<input class="tv-input" id="ddQ" placeholder="搜索项目、成果文件名、版本…" style="min-width:190px;flex:1;max-width:300px">'
    +'<select class="tv-select" id="ddStage"><option value="">全部阶段</option>'+STAGES.map(function(s){return '<option value="'+s+'">'+s+'</option>'}).join('')+'</select>'
    +'<select class="tv-select" id="ddDisc">'+discOpts('','全部专业')+'</select>'
    +'<span style="flex:1"></span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="ddAdd">+ 新增成果</button>':'')
    +'</div><div class="tv-deliv-split"><div class="tv-deliv-tree" id="ddTree"></div><div id="ddBox" style="overflow-x:auto"></div></div>';
  function renderTree(){
    var projs={};
    state.tree.forEach(function(r){if(!projs[r.project_name])projs[r.project_name]=[];if(projs[r.project_name].indexOf(r.stage)<0)projs[r.project_name].push(r.stage)});
    var h='<button type="button" class="tv-deliv-node'+(!state.proj?' active':'')+'" data-dt-p="">全部项目</button>';
    Object.keys(projs).forEach(function(p){
      h+='<button type="button" class="tv-deliv-node'+(state.proj===p&&!state.stage?' active':'')+'" data-dt-p="'+esc(p)+'">'+esc(p)+'</button>';
      projs[p].forEach(function(st){
        h+='<button type="button" class="tv-deliv-node'+(state.proj===p&&state.stage===st?' active':'')+'" style="padding-left:20px" data-dt-p="'+esc(p)+'" data-dt-s="'+esc(st)+'">'+esc(st)+'</button>';
      });
    });
    $('#ddTree',container).innerHTML=h;
  }
  function renderTable(){
    var sRows=TV.tableSort?TV.tableSort.sort(state.items,'dn_del',{name:{type:'text',get:function(r){return r.file_name||''}},proj:{type:'text',get:function(r){return r.project_name||''}},stage:{type:'text',get:function(r){return r.stage||''}},disc:{type:'text',get:function(r){return r.discipline||''}},ver:{type:'text',get:function(r){return r.version_label||''}},_latest:{type:'date',get:function(r){return r.updated_at||r.created_at||''}}},'_latest','desc'):state.items;
    var th=function(ck,lb,cls){return TV.tableSort?TV.tableSort.th('dn_del',ck,lb,cls):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
    var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('name','成果名称','tv-sticky-col')+th('proj','项目')+th('stage','阶段')+th('disc','专业')+th('ver','版本')+'<th>在线阅览</th>'+(writable?'<th>操作</th>':'')+'</tr></thead><tbody>';
    if(!sRows.length)h+='<tr><td colspan="'+(writable?7:6)+'" class="tv-muted" style="text-align:center;padding:16px">暂无匹配的项目成果。</td></tr>';
    sRows.forEach(function(r){
      var attr=r.source_ref?(' data-preview-ref="'+esc(r.source_ref)+'" data-preview-title="'+esc(r.file_name)+'"'):'';
      h+='<tr'+attr+'><td class="tv-sticky-col"><b>'+esc(r.file_name)+'</b></td><td>'+esc(r.project_name)+'</td><td><span class="tv-badge blue">'+esc(r.stage)+'</span></td>'
        +'<td><span class="tv-badge">'+esc(r.discipline)+'</span></td><td class="tv-muted">'+esc(r.version_label||'-')+'</td><td>'+pvBtn(r.source_ref,r.file_name)+'</td>'
        +(writable?'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-dd-ed="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-dd-del="'+esc(r.id)+'">删除</button></td>':'')+'</tr>';
    });
    $('#ddBox',container).innerHTML=h+'</tbody></table>';
  }
  async function load(){
    var qs=[];
    var q=$('#ddQ',container)?$('#ddQ',container).value.trim():'';if(q)qs.push('search='+encodeURIComponent(q));
    if(state.proj)qs.push('projectName='+encodeURIComponent(state.proj));
    var st=state.stage||($('#ddStage',container)?$('#ddStage',container).value:'');if(st)qs.push('stage='+encodeURIComponent(st));
    var d=$('#ddDisc',container)?$('#ddDisc',container).value:'';if(d)qs.push('discipline='+encodeURIComponent(d));
    try{var res=await TV.api('GET','/api/departments/'+dept.id+'/design-deliverables'+(qs.length?'?'+qs.join('&'):''));state.items=(res&&res.items)||[];state.tree=(res&&res.tree)||[]}
    catch(e){$('#ddBox',container).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    renderTree();renderTable();
  }
  var t=null;
  var qi=$('#ddQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(load,220)};
  var ds=$('#ddStage',container);if(ds)ds.onchange=function(){state.stage=ds.value;load()};
  var dd=$('#ddDisc',container);if(dd)dd.onchange=load;
  var add=$('#ddAdd',container);if(add)add.onclick=function(){delivModal(dept,null,load)};
  container.onclick=function(ev){
    if(TV.tableSort&&TV.tableSort.handleClick(ev,renderTable))return;
    var nd=ev.target&&ev.target.closest?ev.target.closest('[data-dt-p]'):null;
    if(nd){state.proj=nd.getAttribute('data-dt-p')||'';state.stage=nd.getAttribute('data-dt-s')||'';if(ds)ds.value=state.stage;load();return}
    var ed=ev.target&&ev.target.closest?ev.target.closest('[data-dd-ed]'):null;
    if(ed){var r=state.items.filter(function(x){return Number(x.id)===Number(ed.getAttribute('data-dd-ed'))})[0];if(r)delivModal(dept,r,load);return}
    var dl=ev.target&&ev.target.closest?ev.target.closest('[data-dd-del]'):null;
    if(dl)TV.confirmDialog('删除成果','确定删除该成果记录吗？').then(function(yes){if(!yes)return;TV.api('DELETE','/api/departments/'+dept.id+'/design-deliverables/'+dl.getAttribute('data-dd-del')).then(function(){TV.toast('已删除','ok');load()}).catch(function(e){TV.toast(e.message||'删除失败','err')})});
  };
  load();
}
TV.designPickNas=pickNas;
TV.deptDesignNas={standardsPanel:standardsPanel,deliverablesPanel:deliverablesPanel};
})();
`
