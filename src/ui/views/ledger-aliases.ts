/**
 * 台账视图附：客户别名库（GET/POST/PUT/DELETE /api/aliases，行内原地编辑）。与 ledger.ts 拼进同一个闭包。
 */
export const ledgerAliasesJs = String.raw`
function lgAliasRowHtml(a){
  if(Number(lgState.aliasEditId)===Number(a.id))return lgAliasEditRowHtml(a);
  var typeLabel=a.entity_type==='internal_entity'?'内部主体':'客户';
  return '<tr><td class="tv-sticky-col">'+(TV.fitTextHtml?TV.fitTextHtml(a.alias_name,{bold:true,maxW:190}):esc(a.alias_name||''))+'</td>'
    +'<td>'+(TV.fitTextHtml?TV.fitTextHtml(a.canonical_name,{maxW:250}):esc(a.canonical_name||''))+'</td>'
    +'<td>'+esc(typeLabel)+'</td><td>'+esc(a.created_by||'-')+'</td>'
    +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-alias-edit="'+esc(a.id)+'">编辑</button> '
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-alias-del="'+esc(a.id)+'">删除</button></td></tr>';
}
function lgAliasEditRowHtml(a){
  var id=esc(a.id);
  var type=a.entity_type==='internal_entity'?'internal_entity':'customer';
  var html='<tr data-alias-edit-row="'+id+'" style="background:var(--surface-2)">';
  html+='<td><input class="tv-input" data-af="alias_name" value="'+esc(a.alias_name||'')+'" style="width:100%;min-width:110px" placeholder="客户简称"></td>';
  html+='<td><input class="tv-input" data-af="canonical_name" value="'+esc(a.canonical_name||'')+'" style="width:100%;min-width:140px" placeholder="标准全称"></td>';
  html+='<td><select class="tv-select" data-af="entity_type" style="width:100%;min-width:90px">'
    +'<option value="customer"'+(type==='customer'?' selected':'')+'>客户</option>'
    +'<option value="internal_entity"'+(type==='internal_entity'?' selected':'')+'>内部主体</option></select></td>';
  html+='<td class="tv-muted">'+esc(a.created_by||'-')+'</td>';
  html+='<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-primary" data-alias-save="'+id+'">保存</button> '
    +'<button type="button" class="tv-btn tv-btn-ghost" data-alias-cancel="1">取消</button></td>';
  return html+'</tr>';
}
function lgRenderAliases(){
  if(typeof lgRefreshKpis==='function')lgRefreshKpis();
  var body=$('#lgAliasBody');if(!body)return;
  var rows=lgState.aliasList||[];
  if(!rows.length){body.innerHTML='<tr><td colspan="5" class="tv-muted">还没有别名。把客户常用的简称登记进来，识别合同时会自动对上号。</td></tr>';return}
  body.innerHTML=rows.map(lgAliasRowHtml).join('');
}
async function lgLoadAliases(){
  var body=$('#lgAliasBody');if(!body)return;
  var s=$('#lgAliasSearch')?String($('#lgAliasSearch').value||'').trim():'';
  try{
    var rows=(await TV.api('GET','/api/aliases'+(s?('?search='+encodeURIComponent(s)):'')))||[];
    lgState.aliasList=rows;
    lgRenderAliases();
  }catch(e){body.innerHTML='<tr><td colspan="5" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>'}
}
function lgAliasSaveRow(btn){
  var id=Number(btn.getAttribute('data-alias-save'));
  var row=btn.closest?btn.closest('tr'):null;
  if(!row)return;
  var f={};
  $$('[data-af]',row).forEach(function(inp){f[inp.getAttribute('data-af')]=String(inp.value||'').trim()});
  if(!f.alias_name||!f.canonical_name){TV.toast('请填写客户简称与标准名称','warn');return}
  var payload={
    canonical_name:f.canonical_name,
    alias_name:f.alias_name,
    entity_type:f.entity_type==='internal_entity'?'internal_entity':'customer'
  };
  btn.disabled=true;
  TV.api('PUT','/api/aliases/'+id,payload).then(function(){
    TV.toast('别名已更新','ok');
    lgState.aliasEditId=0;
    lgLoadAliases();
  }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
}
function lgWireAliases(){
  var search=$('#lgAliasSearch');
  if(search){
    var timer=null;
    search.addEventListener('input',function(){clearTimeout(timer);timer=setTimeout(lgLoadAliases,300)});
  }
  var addBtn=$('#lgAliasAdd');
  if(addBtn)addBtn.onclick=function(){
    var aliasInp=$('#lgAliasName');
    var canonInp=$('#lgAliasCanonical');
    var typeInp=$('#lgAliasType');
    var alias=aliasInp?String(aliasInp.value||'').trim():'';
    var canonical=canonInp?String(canonInp.value||'').trim():'';
    var entityType=typeInp?String(typeInp.value||'customer'):'customer';
    if(!alias||!canonical){TV.toast('请填写客户简称与标准名称','warn');return}
    addBtn.disabled=true;
    TV.api('POST','/api/aliases',{alias_name:alias,canonical_name:canonical,entity_type:entityType}).then(function(){
      TV.toast('别名已添加','ok');
      if(aliasInp)aliasInp.value='';
      if(canonInp)canonInp.value='';
      addBtn.disabled=false;
      lgLoadAliases();
    }).catch(function(e){addBtn.disabled=false;TV.toast(e.message||'添加失败','err')});
  };
  var body=$('#lgAliasBody');
  if(body)body.onclick=function(ev){
    var t=ev.target;
    var saveBtn=t&&t.closest?t.closest('[data-alias-save]'):null;
    if(saveBtn){lgAliasSaveRow(saveBtn);return}
    var cancelBtn=t&&t.closest?t.closest('[data-alias-cancel]'):null;
    if(cancelBtn){lgState.aliasEditId=0;lgRenderAliases();return}
    var editBtn=t&&t.closest?t.closest('[data-alias-edit]'):null;
    if(editBtn){
      lgState.aliasEditId=Number(editBtn.getAttribute('data-alias-edit'));
      lgRenderAliases();
      return;
    }
    var btn=t&&t.closest?t.closest('[data-alias-del]'):null;
    if(!btn)return;
    var id=Number(btn.getAttribute('data-alias-del'));
    TV.confirmDialog('删除别名','删除后这条简称不再自动对上标准名称，确定删除吗？').then(function(yes){
      if(!yes)return;
      TV.api('DELETE','/api/aliases/'+id).then(function(){
        if(Number(lgState.aliasEditId)===id)lgState.aliasEditId=0;
        TV.toast('别名已删除','ok');lgLoadAliases();
      }).catch(function(e){TV.toast(e.message||'删除失败','err')});
    });
  };
}
`
