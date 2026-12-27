/**
 * 台账视图附：客户报价与人员/资质到期的「行内原地编辑」表单渲染与保存。
 * 与 ledger.ts / ledger-aliases.ts 拼进同一个闭包，直接复用 esc/$/$$/money/today/can 与 lgState。
 */
export const ledgerInlineEditJs = String.raw`
function lgEditField(label,attr,key,value,type){
  return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:76px">'+label+'</span>'
    +'<input class="tv-input" '+attr+'="'+key+'"'+(type?(' type="'+type+'"'):'')+' value="'+esc(value==null?'':String(value))+'" style="flex:1;min-width:110px;width:100%"></label>';
}
function lgEditSelect(label,attr,key,value,opts){
  var inner='';
  (opts||[]).forEach(function(o){
    inner+='<option value="'+esc(o[0])+'"'+(String(value==null?'':value)===String(o[0])?' selected':'')+'>'+esc(o[1])+'</option>';
  });
  return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><span class="tv-muted" style="min-width:76px">'+label+'</span>'
    +'<select class="tv-select" '+attr+'="'+key+'" style="flex:1;min-width:110px">'+inner+'</select></label>';
}
function lgCollectInline(scope,attr){
  var out={};
  $$('['+attr+']',scope).forEach(function(inp){out[inp.getAttribute(attr)]=String(inp.value||'').trim()});
  return out;
}

/* ---------- 客户报价：行内编辑 ---------- */
function lgQuoteEditRowHtml(q){
  var id=esc(q.id);
  var html='<tr data-quote-edit-row="'+id+'" style="background:var(--surface-2)"><td colspan="7">';
  html+='<div class="tv-muted" style="margin-bottom:6px">编辑报价单</div>';
  html+='<div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">';
  html+=lgEditField('客户名称','data-qf','customer_name',q.customer_name||'','');
  html+=lgEditField('项目 / 产品','data-qf','project_or_product',q.project_or_product||'','');
  html+=lgEditField('报价金额','data-qf','amount',q.amount!=null?q.amount:'','');
  html+=lgEditField('报价日期','data-qf','quoted_date',q.quoted_date||today(),'date');
  html+=lgEditField('负责人','data-qf','owner_name',q.owner_name||'','');
  html+=lgEditField('税率说明','data-qf','tax_note',q.tax_note||'','');
  html+=lgEditField('备注','data-qf','note',q.note||'','');
  html+='</div>';
  html+='<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-quote-save="'+id+'">保存修改</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-quote-cancel="1">取消</button></div>';
  return html+'</td></tr>';
}
function lgQuoteSaveRow(btn){
  var id=Number(btn.getAttribute('data-quote-save'));
  var row=btn.closest?btn.closest('tr'):null;
  if(!row)return;
  var f=lgCollectInline(row,'data-qf');
  if(!f.customer_name||!f.project_or_product||!f.amount){TV.toast('请填写客户、项目与金额','warn');return}
  var amount=Number(String(f.amount).replace(/[,，\s¥￥]/g,''));
  if(!isFinite(amount)){TV.toast('报价金额请填写数字','warn');return}
  var payload={
    customer_name:f.customer_name,
    project_or_product:f.project_or_product,
    amount:amount,
    tax_note:f.tax_note||'',
    quoted_date:f.quoted_date||today(),
    owner_name:f.owner_name||'',
    note:f.note||''
  };
  btn.disabled=true;
  TV.api('PUT','/api/quotes/'+id,payload).then(function(){
    TV.toast('报价已更新','ok');
    lgState.quoteEditId=0;
    lgLoadQuotes();
  }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
}

/* ---------- 人员与资质到期：行内编辑 ---------- */
function lgExpEditCardHtml(x){
  var id=esc(x.id);
  var html='<div class="tv-card" data-exp-edit-card="'+id+'" style="border-left:4px solid var(--primary);background:var(--surface-2)">';
  html+='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><b>编辑到期提醒</b>'
    +'<span class="tv-muted">'+esc(x.target_name||'')+'</span></div>';
  html+='<div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-top:6px">';
  html+=lgEditField('人员 / 资质','data-ef','target_name',x.target_name||'','');
  html+=lgEditField('类别','data-ef','category',x.category||'人员证书','');
  html+=lgEditField('到期日期','data-ef','expire_date',x.expire_date||today(),'date');
  html+=lgEditField('提前提醒天数','data-ef','remind_days',x.remind_days!=null?x.remind_days:'30','');
  html+=lgEditField('负责人','data-ef','owner_name',x.owner_name||'','');
  html+=lgEditSelect('状态','data-ef','status',x.status||'active',[['active','生效'],['renewed','已续期'],['archived','已归档']]);
  html+=lgEditField('备注','data-ef','note',x.note||'','');
  html+='</div>';
  html+='<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-exp-save="'+id+'">保存修改</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-exp-cancel="1">取消</button></div>';
  return html+'</div>';
}
function lgExpSaveRow(btn){
  var id=Number(btn.getAttribute('data-exp-save'));
  var box=(btn.closest?btn.closest('[data-exp-edit-card]'):null)||(btn.closest?btn.closest('.tv-card'):null);
  if(!box)return;
  var f=lgCollectInline(box,'data-ef');
  if(!f.target_name){TV.toast('请填写人员或资质名称','warn');return}
  if(!f.expire_date){TV.toast('请选择到期日期','warn');return}
  var days=Number(f.remind_days);
  if(!isFinite(days)||days<0)days=30;
  var payload={
    target_name:f.target_name,
    category:f.category||'人员证书',
    expire_date:f.expire_date,
    remind_days:Math.floor(days),
    owner_name:f.owner_name||'',
    status:f.status||'active',
    note:f.note||''
  };
  btn.disabled=true;
  TV.api('PUT','/api/expirations/'+id,payload).then(function(){
    TV.toast('到期提醒已更新','ok');
    lgState.expEditId=0;
    lgLoadExps();
  }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
}
`
