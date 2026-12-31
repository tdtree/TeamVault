/**
 * 合同工作簿附：合同主信息、销项发票与实收款明细的人工调整编辑弹窗。
 * 复用已有 PUT /api/contracts/:id、PUT /api/invoices/:id、PUT /api/payments/:id，
 * 全部保留后端审计日志留痕，且保存后自动刷新 data/ai-ledger/ 导出表。
 */
export const contractsEditJs = String.raw`
function ctContractOptWithEmpty(selected){
  return '<option value=""'+(!selected?' selected':'')+'>未关联合同</option>'+ctContractOpts(selected);
}
function ctEditContractModal(c){
  if(!c||!c.id)return;
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(195px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">合同编号</span><input class="tv-input" data-ce="contract_no" value="'+esc(c.contract_no||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">客户名称</span><input class="tv-input" data-ce="customer_name" value="'+esc(c.customer_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-ce="project_name" value="'+esc(c.project_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">签约主体</span><input class="tv-input" data-ce="signing_entity" value="'+esc(c.signing_entity||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">合同总额</span><input class="tv-input" data-ce="total_amount" value="'+esc(c.total_amount!=null?String(c.total_amount):'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">签订日期</span><input class="tv-input" type="date" data-ce="sign_date" value="'+esc(c.sign_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">合同状态</span><select class="tv-select" data-ce="status">'
    +'<option value="active"'+(c.status==='active'?' selected':'')+'>履约中</option>'
    +'<option value="completed"'+(c.status==='completed'?' selected':'')+'>已完工</option>'
    +'<option value="terminated"'+(c.status==='terminated'?' selected':'')+'>已终止</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-ce="note" value="'+esc(c.note||'')+'"></label>'
    +'<label class="tv-check" style="grid-column:1/-1"><input type="checkbox" data-ce="exclude_from_finance"'+(Number(c.exclude_from_finance)===1?' checked':'')+'> <span>仅展示，不纳入财务核算（剔除出总额、回款、逾期提醒与银行流水核销）</span></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">合同原件引用</span>'
    +'<div class="tv-row"><input class="tv-input" data-ce="source_ref" style="flex:1" value="'+esc(c.source_ref||'')+'">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctCePickRef">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="justify-content:flex-end;gap:8px;margin-top:10px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="ctCeCancel">取消</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="ctCeSave">保存修改</button></div>';
  var box=TV.modal('编辑合同 · '+(c.contract_no||('#'+c.id)),html);if(!box)return;
  var pk=box.querySelector('#ctCePickRef');if(pk)pk.onclick=function(){ctPickNas(function(ref){var el=box.querySelector('[data-ce="source_ref"]');if(el)el.value=ref})};
  var cc=box.querySelector('#ctCeCancel');if(cc)cc.onclick=function(){TV.closeModal()};
  var btn=box.querySelector('#ctCeSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-ce]',box).forEach(function(el){var k=el.getAttribute('data-ce');f[k]=el.type==='checkbox'?(el.checked?1:0):String(el.value||'').trim()});
    if(!f.customer_name||!f.project_name){TV.toast('客户名称与项目名称不能为空','warn');return}
    var amt=Number(String(f.total_amount||'').replace(/[,，\s¥￥]/g,''));
    if(!isFinite(amt)||amt<0){TV.toast('请填写有效的合同总额','warn');return}
    f.total_amount=amt;
    btn.disabled=true;btn.textContent='保存中…';
    TV.api('PUT','/api/contracts/'+c.id,f).then(function(){
      TV.toast('合同已更新（已写入审计留痕）','ok');TV.closeModal();ctLoadAll();
      if(Number(ctState.activeCid)===Number(c.id))ctOpenDrawer(c.id);
    }).catch(function(e){btn.disabled=false;btn.textContent='保存修改';TV.toast((e&&e.message)||'更新合同失败','err')});
  };
}
function ctEditInvoiceModal(inv,fallbackCid){
  if(!inv||!inv.id)return;
  var curCid=inv.contract_id||fallbackCid||'';
  var st=String(inv.status||'valid');
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(195px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">关联合同</span><select class="tv-select" data-ie="contract_id">'+ctContractOptWithEmpty(curCid)+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">发票号码</span><input class="tv-input" data-ie="invoice_no" value="'+esc(inv.invoice_no||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">开票主体</span><input class="tv-input" data-ie="issuer_entity" value="'+esc(inv.issuer_entity||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">购方名称</span><input class="tv-input" data-ie="buyer_name" value="'+esc(inv.buyer_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">开票金额</span><input class="tv-input" data-ie="amount" value="'+esc(inv.amount!=null?String(inv.amount):'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">开票日期</span><input class="tv-input" type="date" data-ie="issue_date" value="'+esc(inv.issue_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">票种</span><input class="tv-input" data-ie="invoice_type" value="'+esc(inv.invoice_type||'普通发票')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">税率</span><input class="tv-input" data-ie="tax_rate" placeholder="如 6%" value="'+esc(inv.tax_rate||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" data-ie="status">'
    +'<option value="valid"'+(st==='valid'?' selected':'')+'>有效</option>'
    +'<option value="voided"'+(st==='voided'?' selected':'')+'>已作废</option>'
    +'<option value="red_offset"'+(st==='red_offset'?' selected':'')+'>已红冲</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-ie="note" value="'+esc(inv.note||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">发票原件引用</span>'
    +'<div class="tv-row"><input class="tv-input" data-ie="source_ref" style="flex:1" value="'+esc(inv.source_ref||'')+'">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctIePickRef">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="justify-content:flex-end;gap:8px;margin-top:10px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="ctIeCancel">取消</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="ctIeSave">保存修改</button></div>';
  var box=TV.modal('编辑销项发票 · '+(inv.invoice_no||('#'+inv.id)),html);if(!box)return;
  var pk=box.querySelector('#ctIePickRef');if(pk)pk.onclick=function(){ctPickNas(function(ref){var el=box.querySelector('[data-ie="source_ref"]');if(el)el.value=ref})};
  var cc=box.querySelector('#ctIeCancel');if(cc)cc.onclick=function(){TV.closeModal()};
  var btn=box.querySelector('#ctIeSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-ie]',box).forEach(function(el){f[el.getAttribute('data-ie')]=String(el.value||'').trim()});
    var amt=Number(String(f.amount||'').replace(/[,，\s¥￥]/g,''));
    if(!isFinite(amt)||amt<0){TV.toast('请填写有效的开票金额','warn');return}
    if(!f.issue_date){TV.toast('请填写开票日期','warn');return}
    f.amount=amt;
    f.contract_id=f.contract_id?Number(f.contract_id):null;
    btn.disabled=true;btn.textContent='保存中…';
    TV.api('PUT','/api/invoices/'+inv.id,f).then(function(){
      TV.toast('发票已更新（已写入审计留痕）','ok');TV.closeModal();ctLoadAll();
      if(ctState.activeCid)ctOpenDrawer(ctState.activeCid);
    }).catch(function(e){btn.disabled=false;btn.textContent='保存修改';TV.toast((e&&e.message)||'更新发票失败','err')});
  };
}
function ctEditPaymentModal(p,fallbackCid){
  if(!p||!p.id)return;
  var curCid=p.contract_id||fallbackCid||'';
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(195px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">关联合同</span><select class="tv-select" data-pe="contract_id">'+ctContractOptWithEmpty(curCid)+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">付款方</span><input class="tv-input" data-pe="payer_name" value="'+esc(p.payer_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">收款主体</span><input class="tv-input" data-pe="receiver_entity" value="'+esc(p.receiver_entity||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">收款金额</span><input class="tv-input" data-pe="amount" value="'+esc(p.amount!=null?String(p.amount):'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">收款日期</span><input class="tv-input" type="date" data-pe="pay_date" value="'+esc(p.pay_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-pe="note" value="'+esc(p.note||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">回单原件引用</span>'
    +'<div class="tv-row"><input class="tv-input" data-pe="source_ref" style="flex:1" value="'+esc(p.source_ref||'')+'">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctPePickRef">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="justify-content:flex-end;gap:8px;margin-top:10px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="ctPeCancel">取消</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="ctPeSave">保存修改</button></div>';
  var box=TV.modal('编辑实收款记录 #'+p.id,html);if(!box)return;
  var pk=box.querySelector('#ctPePickRef');if(pk)pk.onclick=function(){ctPickNas(function(ref){var el=box.querySelector('[data-pe="source_ref"]');if(el)el.value=ref})};
  var cc=box.querySelector('#ctPeCancel');if(cc)cc.onclick=function(){TV.closeModal()};
  var btn=box.querySelector('#ctPeSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-pe]',box).forEach(function(el){f[el.getAttribute('data-pe')]=String(el.value||'').trim()});
    var amt=Number(String(f.amount||'').replace(/[,，\s¥￥]/g,''));
    if(!isFinite(amt)||amt<0){TV.toast('请填写有效的收款金额','warn');return}
    if(!f.pay_date){TV.toast('请填写收款日期','warn');return}
    f.amount=amt;
    f.contract_id=f.contract_id?Number(f.contract_id):null;
    btn.disabled=true;btn.textContent='保存中…';
    TV.api('PUT','/api/payments/'+p.id,f).then(function(){
      TV.toast('实收款已更新（已写入审计留痕）','ok');TV.closeModal();ctLoadAll();
      if(ctState.activeCid)ctOpenDrawer(ctState.activeCid);
    }).catch(function(e){btn.disabled=false;btn.textContent='保存修改';TV.toast((e&&e.message)||'更新收款失败','err')});
  };
}
`
