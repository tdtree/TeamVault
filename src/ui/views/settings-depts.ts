/**
 * 设置视图附四：部门板块管理（管理员可见）。
 * 挂载在设置页「部门板块」标签下，提供自定义部门增删改、插件勾选与成员权限分配弹窗。
 * 导出的 JS 片段被 settings.ts 拼进同一个闭包，复用 $、$$、esc、TV 等辅助，并调用 sdInit。
 */
export const settingsDeptsJs = String.raw`
var sdState={depts:[],plugins:[],spaces:[],matrix:null,matrixLoading:false,loading:false};
function sdIcon(name,fb){
  try{return (typeof TV.icon==='function'&&TV.icon(name||'folder'))||fb||''}catch(e){return fb||''}
}
function sdPluginName(code){
  var hit=(sdState.plugins||[]).filter(function(p){return p.code===code})[0];
  return hit?hit.name:code;
}
function sdDeptRowHtml(d){
  var plugins=(d.enabledPlugins||[]).map(sdPluginName);
  var html='<div class="tv-card" style="padding:10px;background:var(--card);border-color:var(--border);margin-bottom:8px">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<span style="color:var(--primary)">'+sdIcon(d.icon,'部')+'</span>'
    +'<b>'+esc(d.name||d.code||'')+'</b><span class="tv-badge">'+esc(d.code||'')+'</span>'
    +'<span class="tv-badge '+(d.enabled?'green':'red')+'">'+(d.enabled?'已启用':'已停用')+'</span>'
    +'<span class="tv-muted num">排序 '+esc(d.sortOrder!=null?d.sortOrder:0)+'</span>'
    +'<span style="flex:1"></span>'
    +'<a class="tv-btn tv-btn-ghost" href="#/dept?id='+esc(d.id)+'">打开</a>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-sd-edit="'+esc(d.id)+'">编辑</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-sd-users="'+esc(d.id)+'">成员授权</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-sd-del="'+esc(d.id)+'">删除</button></div>';
  if(d.description)html+='<div class="tv-muted" style="margin-top:4px">'+esc(d.description)+'</div>';
  html+='<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">'
    +(plugins.length?plugins.map(function(n){return '<span class="tv-badge blue">'+esc(n)+'</span>'}).join(''):'<span class="tv-muted">未启用任何业务插件</span>')
    +'</div></div>';
  return html;
}
function sdRenderList(){
  var box=$('#sdList');if(!box)return;
  if(sdState.loading){box.innerHTML='<p class="tv-muted">正在加载部门板块…</p>';return}
  if(!sdState.depts.length){box.innerHTML='<p class="tv-muted">还没有部门板块，点右上角「新增部门板块」创建。</p>';return}
  box.innerHTML=sdState.depts.map(sdDeptRowHtml).join('');
}
async function sdLoad(){
  sdState.loading=true;sdRenderList();
  try{
    var res=await Promise.all([
      TV.api('GET','/api/departments?all=1'),
      TV.api('GET','/api/departments/plugins').catch(function(){return []}),
      TV.api('GET','/api/spaces').catch(function(){return []})
    ]);
    sdState.depts=Array.isArray(res[0])?res[0]:[];
    sdState.plugins=Array.isArray(res[1])?res[1]:[];
    var sp=res[2];
    sdState.spaces=Array.isArray(sp)?sp:((sp&&(sp.spaces||sp.items))||[]);
  }catch(e){
    sdState.loading=false;
    var box=$('#sdList');if(box)box.innerHTML='<p class="tv-error">部门板块加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    return;
  }
  sdState.loading=false;sdRenderList();sdLoadMatrix();
}
function sdRoleOptions(role){
  var opts=[['none','无权限'],['read','只读'],['write','读写'],['lead','负责人']];
  return opts.map(function(o){return '<option value="'+o[0]+'"'+(String(role||'none')===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('');
}
function sdMatrixRender(){
  var box=$('#sdMatrixCard');if(!box)return;
  if(sdState.matrixLoading){box.innerHTML='<div class="tv-muted">正在加载权限矩阵…</div>';return}
  var m=sdState.matrix;
  var html='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><b>成员 × 部门权限矩阵</b>'
    +'<span class="tv-muted">按成员逐部门选择无权限、只读、读写或负责人，保存后立即生效</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="sdMatrixSave">保存权限矩阵</button></div>';
  if(!m||!Array.isArray(m.users)||!m.users.length||!Array.isArray(m.departments)||!m.departments.length){
    box.innerHTML=html+'<p class="tv-muted">还没有可配置的成员或部门板块。</p>';return;
  }
  html+='<div style="overflow-x:auto"><table class="tv-table"><thead><tr><th>成员</th>'
    +m.departments.map(function(d){return '<th>'+esc(d.name||d.code||('部门 #'+d.id))+'</th>'}).join('')+'</tr></thead><tbody>';
  m.users.forEach(function(u){
    var uid=String(u.id);var rowRoles=(m.roles&&m.roles[uid])||{};
    html+='<tr><td><b>'+esc(u.displayName||u.username||('成员 #'+u.id))+'</b><div class="tv-muted">'+esc(u.username||'')
      +(u.isAdmin?' · 管理员':'')+(u.active?'':' · 已停用')+'</div></td>';
    m.departments.forEach(function(d){
      var did=String(d.id);var role=rowRoles[did]||'none';
      html+='<td><select class="tv-select" data-sd-mx-user="'+esc(uid)+'" data-sd-mx-dept="'+esc(did)+'">'+sdRoleOptions(role)+'</select></td>';
    });
    html+='</tr>';
  });
  box.innerHTML=html+'</tbody></table></div>';
  var btn=$('#sdMatrixSave',box);if(btn)btn.onclick=function(){sdSaveMatrix(btn)};
}
async function sdLoadMatrix(){
  sdState.matrixLoading=true;sdMatrixRender();
  try{
    var m=await TV.api('GET','/api/departments/matrix');
    sdState.matrix=m||null;
  }catch(e){
    sdState.matrixLoading=false;
    var box=$('#sdMatrixCard');if(box)box.innerHTML='<p class="tv-error">权限矩阵加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    return;
  }
  sdState.matrixLoading=false;sdMatrixRender();
}
async function sdSaveMatrix(btn){
  var box=$('#sdMatrixCard');if(!box)return;
  var roles={};
  $$('[data-sd-mx-user]',box).forEach(function(sel){
    var uid=sel.getAttribute('data-sd-mx-user'),did=sel.getAttribute('data-sd-mx-dept');
    if(!roles[uid])roles[uid]={};
    roles[uid][did]=String(sel.value||'none');
  });
  btn.disabled=true;btn.textContent='保存中…';
  try{
    var m=await TV.api('PUT','/api/departments/matrix',{roles:roles});
    sdState.matrix=m||{users:(sdState.matrix&&sdState.matrix.users)||[],departments:(sdState.matrix&&sdState.matrix.departments)||[],roles:roles};
    TV.toast('权限矩阵已保存','ok');sdMatrixRender();sdAfterChange();
  }catch(e){btn.disabled=false;btn.textContent='保存权限矩阵';TV.toast(e.message||'保存失败','err')}
}
function sdFindDept(id){return (sdState.depts||[]).filter(function(d){return Number(d.id)===Number(id)})[0]||null}
function sdDeptModal(dept){
  var isEdit=Boolean(dept&&dept.id);var d=dept||{enabled:true,icon:'folder',sortOrder:10,enabledPlugins:['kb_docs'],nasSpaceIds:[]};
  var selected=(d.enabledPlugins||[]).map(String);
  var spaceSel=(d.nasSpaceIds||[]).map(Number);
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(210px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">部门编码（英文/数字/下划线）</span><input class="tv-input" id="sdFCode" value="'+esc(d.code||'')+'"'+(isEdit?' disabled':'')+'></label>'
    +'<label class="tv-model-row"><span class="tv-muted">部门名称</span><input class="tv-input" id="sdFName" value="'+esc(d.name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">图标名称（可选）</span><input class="tv-input" id="sdFIcon" value="'+esc(d.icon||'folder')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">排序号（越小越靠前）</span><input class="tv-input" id="sdFSort" type="number" value="'+esc(d.sortOrder!=null?d.sortOrder:10)+'"></label></div>'
    +'<label class="tv-model-row" style="margin-top:8px"><span class="tv-muted">部门说明</span><input class="tv-input" id="sdFDesc" value="'+esc(d.description||'')+'"></label>'
    +'<label class="tv-row" style="margin-top:8px"><input type="checkbox" id="sdFEnabled"'+(d.enabled!==false?' checked':'')+'> <span>启用该部门板块</span></label>'
    +'<div style="margin-top:10px"><div class="tv-muted">启用的业务插件</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">';
  (sdState.plugins||[]).forEach(function(p){
    var on=selected.indexOf(String(p.code))>=0;
    html+='<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;border:1px solid var(--border);border-radius:8px;padding:4px 8px" title="'+esc(p.description||'')+'"><input type="checkbox" data-sd-plugin="'+esc(p.code)+'"'+(on?' checked':'')+'> <span>'+esc(p.name)+'</span></label>';
  });
  html+='</div></div><div style="margin-top:10px"><div class="tv-muted">关联 NAS 资料空间（可选）</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">';
  if(!(sdState.spaces||[]).length)html+='<span class="tv-muted">暂无可关联的资料空间</span>';
  (sdState.spaces||[]).forEach(function(s){
    var on=spaceSel.indexOf(Number(s.id))>=0;
    html+='<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" data-sd-space="'+esc(s.id)+'"'+(on?' checked':'')+'> <span>'+esc(s.name||s.code||('空间 #'+s.id))+'</span></label>';
  });
  html+='</div></div><div class="tv-row" style="margin-top:12px"><button type="button" class="tv-btn tv-btn-primary" id="sdDeptSave">保存部门板块</button></div>';
  var body=TV.modal(isEdit?'编辑部门板块':'新增部门板块',html);if(!body)return;
  var btn=$('#sdDeptSave',body);if(!btn)return;
  btn.onclick=function(){
    var val=function(id){var el=$('#'+id,body);return el?String(el.value||'').trim():''};
    var code=isEdit?String(dept.code||''):val('sdFCode');
    var name=val('sdFName');
    if(!code){TV.toast('请填写部门编码','warn');return}
    if(!name){TV.toast('请填写部门名称','warn');return}
    var enabledEl=$('#sdFEnabled',body);
    var payload={name:name,icon:val('sdFIcon')||'folder',description:val('sdFDesc'),sortOrder:Number(val('sdFSort')||10),enabled:Boolean(enabledEl&&enabledEl.checked),enabledPlugins:[],nasSpaceIds:[]};
    if(!isEdit)payload.code=code;
    $$('[data-sd-plugin]',body).forEach(function(inp){if(inp.checked)payload.enabledPlugins.push(inp.getAttribute('data-sd-plugin'))});
    $$('[data-sd-space]',body).forEach(function(inp){if(inp.checked)payload.nasSpaceIds.push(Number(inp.getAttribute('data-sd-space')))});
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/departments/'+dept.id,payload):TV.api('POST','/api/departments',payload);
    req.then(function(){TV.closeModal();TV.toast('部门板块已保存','ok');sdLoad();sdAfterChange()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
async function sdUsersModal(dept){
  try{
    var res=await Promise.all([TV.api('GET','/api/users'),TV.api('GET','/api/departments/'+Number(dept.id)+'/users')]);
    var users=Array.isArray(res[0])?res[0]:[];
    var grants=Array.isArray(res[1])?res[1]:[];
    var map={};
    grants.forEach(function(g){map[Number(g.userId)]=Boolean(g.canEditMemory)});
    var html='<p class="tv-muted">勾选可进入「'+esc(dept.name||dept.code||'')+'」的成员；再勾选右列可允许其编辑部门记忆。</p>'
      +'<div style="overflow-x:auto;margin-top:8px"><table class="tv-table"><thead><tr><th>成员</th><th>用户名</th><th>可进入部门</th><th>可编辑部门记忆</th></tr></thead><tbody>';
    if(!users.length)html+='<tr><td colspan="4" class="tv-muted">还没有可分配的成员账号</td></tr>';
    users.forEach(function(u){
      var uid=Number(u.id);var on=map[uid]!==undefined;
      html+='<tr><td>'+esc(u.display_name||u.username||'')+'</td><td>'+esc(u.username||'')+'</td>'
        +'<td><input type="checkbox" data-sdu-user="'+uid+'"'+(on?' checked':'')+'></td>'
        +'<td><input type="checkbox" data-sdu-edit="'+uid+'"'+(on&&map[uid]?' checked':'')+'> <span class="tv-muted">可编辑部门记忆</span></td></tr>';
    });
    html+='</tbody></table></div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="sdUsersSave">保存成员授权</button></div>';
    var body=TV.modal('成员授权 · '+(dept.name||dept.code||''),html);if(!body)return;
    body.addEventListener('change',function(ev){
      var t=ev.target;if(!t||!t.getAttribute)return;
      var eid=t.getAttribute('data-sdu-edit');
      if(eid&&t.checked){var uEl=body.querySelector('[data-sdu-user="'+eid+'"]');if(uEl)uEl.checked=true}
    });
    var btn=$('#sdUsersSave',body);if(!btn)return;
    btn.onclick=function(){
      var list=[];
      $$('[data-sdu-user]',body).forEach(function(inp){
        if(!inp.checked)return;
        var uid=Number(inp.getAttribute('data-sdu-user'));
        var editEl=body.querySelector('[data-sdu-edit="'+uid+'"]');
        list.push({userId:uid,canEditMemory:Boolean(editEl&&editEl.checked)});
      });
      btn.disabled=true;
      TV.api('PUT','/api/departments/'+Number(dept.id)+'/users',{users:list}).then(function(){
        TV.closeModal();TV.toast('成员授权已保存','ok');sdLoad();sdAfterChange();
      }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
    };
  }catch(e){TV.toast('成员列表加载失败：'+(e.message||'请稍后重试'),'err')}
}
function sdAfterChange(){
  try{if(typeof TV.refreshDepartments==='function')TV.refreshDepartments()}catch(e){}
}
var sdQueryDone=false;
var sdHashWired=false;
/* 读取路由参数：tab=dept/depts 直接切到部门板块；action=create 数据加载后自动弹出新建弹窗（只触发一次并温和清理地址） */
function sdQueryIntent(){
  var q=(TV.state&&TV.state.query)||{};
  var tab=String(q.tab||'');
  if(tab!=='dept'&&tab!=='depts')return '';
  sdShowTab('dept');
  if(String(q.action||'')!=='create'||sdQueryDone)return '';
  sdQueryDone=true;
  try{if(typeof history!=='undefined'&&history.replaceState)history.replaceState(null,'','#/settings?tab=dept')}catch(e){}
  return 'create';
}
function sdShowTab(name){
  var tab=name==='dept'?'dept':'general';
  $$('.tv-card.st-admin').forEach(function(el){
    var hide=tab==='dept'?(el.id!=='stDeptPanel'):(el.id==='stDeptPanel');
    if(hide)el.setAttribute('hidden','hidden');else el.removeAttribute('hidden');
  });
  $$('#stTabs [data-sttab]').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-sttab')===tab)});
}
function sdInit(root){
  if(!isAdmin())return;
  var panel=$('#stDeptPanel',root);
  if(panel&&!panel.getAttribute('data-sd-built')){
    panel.setAttribute('data-sd-built','1');
    panel.innerHTML='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
      +'<b>部门板块</b><span class="tv-muted">自定义部门入口、启用的业务插件、关联资料空间与成员权限</span><span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-ghost" id="sdRefresh">刷新</button>'
      +'<button type="button" class="tv-btn tv-btn-primary" id="sdAdd">+ 新增部门板块</button></div>'
      +'<div id="sdList" class="tv-list"></div>'
      +'<div id="sdMatrixCard" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)"></div>';
  }
  var tabs=$('#stTabs',root);
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-sttab]'):null;
    if(b)sdShowTab(b.getAttribute('data-sttab'));
  };
  var add=$('#sdAdd',root);if(add)add.onclick=function(){sdDeptModal(null)};
  var rf=$('#sdRefresh',root);if(rf)rf.onclick=function(){sdLoad()};
  var list=$('#sdList',root);
  if(list)list.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var eb=t.closest('[data-sd-edit]');
    if(eb){var d=sdFindDept(eb.getAttribute('data-sd-edit'));if(d)sdDeptModal(d);return}
    var ub=t.closest('[data-sd-users]');
    if(ub){var d2=sdFindDept(ub.getAttribute('data-sd-users'));if(d2)sdUsersModal(d2);return}
    var db=t.closest('[data-sd-del]');
    if(db){
      var did=Number(db.getAttribute('data-sd-del'));
      TV.confirmDialog('删除部门板块','删除后该部门入口与成员授权将不可用（被模板引用时改为停用并保留数据），确定继续吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/departments/'+did).then(function(res){
          TV.toast(res&&res.disabled?'部门仍被引用，已改为停用':'部门板块已删除','ok');sdLoad();sdAfterChange();
        }).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
  var intent=sdQueryIntent();
  if(!intent)sdShowTab('general');
  var p=sdLoad();
  if(intent==='create'&&p&&typeof p.then==='function')p.then(function(){sdDeptModal(null)});
  if(!sdHashWired){sdHashWired=true;window.addEventListener('hashchange',function(){if(TV.state&&TV.state.route==='settings')sdQueryIntent()})}
}
`
