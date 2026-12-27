/**
 * 合同视图附：收款节点的「行内原地编辑」表单渲染与保存。
 * 与 contracts.ts / contracts-detail.ts 拼进同一个闭包，复用 esc/$/$$/money/can 与 ctState。
 */
export const contractsMilestoneEditJs = String.raw`
function ctMsEditField(label,key,value,type){
  return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:76px">'+label+'</span>'
    +'<input class="tv-input" data-mf="'+key+'"'+(type?(' type="'+type+'"'):'')+' value="'+esc(value==null?'':String(value))+'" style="flex:1;min-width:110px;width:100%"></label>';
}
function ctMsEditSelect(label,key,value,opts){
  var inner='';
  (opts||[]).forEach(function(o){
    inner+='<option value="'+esc(o[0])+'"'+(String(value==null?'':value)===String(o[0])?' selected':'')+'>'+esc(o[1])+'</option>';
  });
  return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:76px">'+label+'</span>'
    +'<select class="tv-select" data-mf="'+key+'" style="flex:1;min-width:110px">'+inner+'</select></label>';
}
function ctMsEditHtml(m){
  var id=esc(m.id);
  var html='<div class="tv-card" data-ms-edit="'+id+'" style="border:1px solid var(--border-strong);background:var(--surface-2);padding:8px;margin:4px 0">';
  html+='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><b>编辑收款节点</b>'
    +'<span class="tv-muted">'+esc(m.stage_name||'')+'</span></div>';
  html+='<div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));margin-top:6px">';
  html+=ctMsEditField('节点名称','stage_name',m.stage_name||'','');
  html+=ctMsEditField('计划金额','planned_amount',m.planned_amount!=null?m.planned_amount:'','');
  html+=ctMsEditField('约定收款日','due_date',m.due_date||'','date');
  html+=ctMsEditField('收款条件','trigger_condition',m.trigger_condition||'','');
  html+=ctMsEditSelect('状态','status',m.status||'pending',[['pending','待收'],['paid','已收'],['waived','豁免']]);
  html+=ctMsEditField('备注','note',m.note||'','');
  html+='</div>';
  html+='<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-ms-save="'+id+'">保存修改</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-ms-edit-cancel="1">取消</button></div>';
  return html+'</div>';
}
function ctMsSave(btn,cid){
  var id=Number(btn.getAttribute('data-ms-save'));
  var box=btn.closest?btn.closest('[data-ms-edit]'):null;
  if(!box)return;
  var f={};
  $$('[data-mf]',box).forEach(function(inp){f[inp.getAttribute('data-mf')]=String(inp.value||'').trim()});
  if(!f.stage_name){TV.toast('请填写收款节点名称','warn');return}
  if(!f.planned_amount){TV.toast('请填写节点金额','warn');return}
  var amount=Number(String(f.planned_amount).replace(/[,，\s¥￥]/g,''));
  if(!isFinite(amount)){TV.toast('节点金额请填写数字','warn');return}
  var payload={
    stage_name:f.stage_name,
    planned_amount:amount,
    due_date:f.due_date||'',
    trigger_condition:f.trigger_condition||'',
    status:f.status||'pending',
    note:f.note||''
  };
  btn.disabled=true;
  TV.api('PUT','/api/contracts/milestones/'+id,payload).then(function(){
    TV.toast('收款节点已更新','ok');
    ctState.msEdit=0;
    ctReloadDetail(cid);
  }).catch(function(e){btn.disabled=false;TV.toast(e.message||'更新节点失败','err')});
}
`
