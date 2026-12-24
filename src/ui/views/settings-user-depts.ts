/**
 * 设置视图附五：成员弹窗内的「所属主部门」与「部门访问权限」一体化配置。
 * 由 settings.ts 拼进同一个设置闭包，复用 $、$$、esc 与 sdState / sdLoadMatrix。
 */
export const settingsUserDeptsJs = String.raw`
var SUD_ROLES=[['none','不可见'],['read','只读'],['write','可读写'],['lead','负责人']];
function sudDepts(){return (typeof sdState!=='undefined'&&sdState&&Array.isArray(sdState.depts))?sdState.depts:[]}
async function sudEnsureDepts(user){
  try{
    if(!sudDepts().length){
      var list=await TV.api('GET','/api/departments?all=1');
      if(typeof sdState!=='undefined'&&sdState&&Array.isArray(list))sdState.depts=list;
    }
  }catch(e){}
  try{
    if(user&&user.id&&!user.department_roles&&typeof sdState!=='undefined'&&sdState&&!sdState.matrix&&typeof sdLoadMatrix==='function'){
      await sdLoadMatrix();
    }
  }catch(e){}
}
function sudRoleMap(user){
  var uid=String((user&&user.id)||'');
  var src=(user&&user.department_roles)||null;
  var out={};
  if(Array.isArray(src)){
    src.forEach(function(it){
      if(!it)return;
      var k=String(it.department_id!=null?it.department_id:it.deptId);
      if(k&&k!=='undefined')out[k]=String(it.role||'none');
    });
  }else if(src&&typeof src==='object'){
    Object.keys(src).forEach(function(k){out[k]=String(src[k]||'none')});
  }
  if(!Object.keys(out).length&&typeof sdState!=='undefined'&&sdState&&sdState.matrix&&sdState.matrix.roles&&uid){
    var fb=sdState.matrix.roles[uid]||{};
    Object.keys(fb).forEach(function(k){out[k]=String(fb[k]||'none')});
  }
  return out;
}
function sudUserDeptsHtml(user){
  var depts=sudDepts();
  var roles=sudRoleMap(user);
  var primary=(user&&user.primary_department_id!=null)?String(user.primary_department_id):'';
  var opts='<option value="">无</option>';
  depts.forEach(function(d){
    var v=String(d.id);
    opts+='<option value="'+esc(v)+'"'+(v===primary?' selected':'')+'>'+esc(d.name||d.code||('部门 #'+d.id))+'</option>';
  });
  var html='<div class="tv-grid" style="display:grid;gap:8px;margin-top:8px">'
    +'<label class="tv-row"><span class="tv-muted">所属主部门</span><select class="tv-select" id="stFPrimary">'+opts+'</select></label>'
    +'<div><div class="tv-muted">部门访问权限</div>';
  if(!depts.length)html+='<div class="tv-muted" style="margin-top:4px">还没有可配置的部门板块</div>';
  depts.forEach(function(d){
    var did=String(d.id);
    var cur=roles[did]||'none';
    html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">'
      +'<span style="min-width:110px">'+esc(d.name||d.code||('部门 #'+d.id))+'</span>'
      +'<div class="tv-seg" data-sud-dept="'+esc(did)+'" data-sud-role="'+esc(cur)+'">';
    SUD_ROLES.forEach(function(r){
      html+='<button type="button" class="tv-seg-btn'+(cur===r[0]?' active':'')+'" data-sud-opt="'+r[0]+'" data-sud-row="'+esc(did)+'">'+r[1]+'</button>';
    });
    html+='</div></div>';
  });
  return html+'</div></div>';
}
function sudWireDepts(content){
  if(!content)return;
  content.addEventListener('click',function(ev){
    var t=ev.target;
    var b=t&&t.closest?t.closest('[data-sud-opt]'):null;
    if(!b)return;
    var seg=b.closest('[data-sud-dept]');
    if(!seg)return;
    $$('[data-sud-opt]',seg).forEach(function(x){x.classList.toggle('active',x===b)});
    seg.setAttribute('data-sud-role',b.getAttribute('data-sud-opt')||'none');
  });
}
function sudReadUserDepts(content,user){
  var out={primary_department_id:null,department_roles:{}};
  var sel=content?content.querySelector('#stFPrimary'):null;
  if(sel&&String(sel.value||'')!=='')out.primary_department_id=Number(sel.value);
  var rows=$$('[data-sud-dept]',content||document);
  rows.forEach(function(seg){
    var did=String(seg.getAttribute('data-sud-dept')||'');
    if(!did)return;
    var active=seg.querySelector('[data-sud-opt].active');
    var role=String(seg.getAttribute('data-sud-role')||(active?active.getAttribute('data-sud-opt'):'')||'none');
    out.department_roles[did]=role;
  });
  return out;
}
`
