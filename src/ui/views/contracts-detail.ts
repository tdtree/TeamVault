/**
 * 合同视图附：展开行三栏明细（收款节点 / 关联发票 / 实收款明细）的渲染与行内新增、状态流转。
 * 收款节点的行内原地编辑表单在 contracts-milestone-edit.ts，与本文件拼在一起导出。
 */
import { contractsMilestoneEditJs } from './contracts-milestone-edit.js'

const contractsDetailBaseJs = String.raw`
function ctMsLabel(s){return s==='paid'?'已收款':(s==='waived'?'已豁免':'待收款')}
function ctInvLabel(s){return s==='voided'?'已作废':(s==='red_offset'?'已红冲':'有效')}
function ctToday(){var d=new Date();return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())}
function ctIsPreviewableRef(ref){return TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(ref):/^(nas:|blob:|output:)/.test(String(ref||'').trim())}

function ctMilestoneHtml(m){
  if(Number(ctState.msEdit)===Number(m.id))return ctMsEditHtml(m);
  var st=m.status||'pending';
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">';
  html+='<b>'+esc(m.stage_name||'收款节点')+'</b><span>'+money(m.planned_amount)+'</span>';
  html+='<span class="tv-muted">'+esc(m.due_date||'未约定收款日')+'</span>';
  html+='<span class="tv-badge '+(st==='paid'?'green':(st==='waived'?'amber':'blue'))+'">'+ctMsLabel(st)+'</span>';
  if(st==='pending'){
    html+='<button type="button" class="tv-btn tv-btn-ghost" data-ms="'+esc(m.id)+'" data-ms-status="paid">标已收</button>';
    html+='<button type="button" class="tv-btn tv-btn-ghost" data-ms="'+esc(m.id)+'" data-ms-status="waived">豁免</button>';
  }
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-ms-edit-btn="'+esc(m.id)+'">编辑</button>';
  return html+'</div>';
}
function ctInvoiceHtml(inv){
  var st=inv.status||'valid';
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">';
  html+='<b>'+esc(inv.invoice_no||('#'+inv.id))+'</b><span>'+money(inv.amount)+'</span>';
  html+='<span class="tv-muted">'+esc(inv.issue_date||'')+'</span>';
  html+='<span class="tv-muted">'+esc(inv.issuer_entity||'开票方未填写')+'</span>';
  html+='<span class="tv-badge '+(st==='valid'?'green':'red')+'">'+ctInvLabel(st)+'</span>';
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-inv-edit="'+esc(inv.id)+'">编辑</button>';
  if(st==='valid'){
    html+='<button type="button" class="tv-btn tv-btn-ghost" data-inv="'+esc(inv.id)+'" data-inv-status="voided">作废</button>';
    html+='<button type="button" class="tv-btn tv-btn-ghost" data-inv="'+esc(inv.id)+'" data-inv-status="red_offset">红冲</button>';
  }
  if(ctIsPreviewableRef(inv.source_ref))html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(inv.source_ref)+'" data-preview-title="'+esc(inv.invoice_no||'发票原件')+'">预览</button>';
  return html+'</div>';
}
function ctPaymentHtml(p){
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">';
  html+='<b>'+money(p.amount)+'</b><span class="tv-muted">'+esc(p.pay_date||'')+'</span>';
  html+='<span>'+esc(p.payer_name||'付款方未填写')+'</span>';
  html+='<span class="tv-muted">收款主体：'+esc(p.receiver_entity||'未填写')+'</span>';
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pay-edit="'+esc(p.id)+'">编辑</button>';
  if(ctIsPreviewableRef(p.source_ref))html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(p.source_ref)+'" data-preview-title="收款回单">预览</button>';
  return html+'</div>';
}

function ctDetailHtml(cid, detail){
  if(!detail)return '<p class="tv-muted">正在加载合同明细…</p>';
  var contract=detail.contract||{};
  var ms=detail.milestones||[];var inv=detail.invoices||[];var pay=detail.payments||[];
  var today=ctToday();
  var html='<div class="tv-grid" style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))">';
  html+='<div class="tv-card"><div class="tv-row"><b>收款节点</b><span class="tv-muted">到期未收的节点会在列表标红</span></div>';
  html+=ms.length?ms.map(ctMilestoneHtml).join(''):'<p class="tv-muted">还没有收款节点</p>';
  html+='<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">'
    +'<input class="tv-input" data-k="stage_name" placeholder="节点名称（如 预付款）" style="flex:1;min-width:100px">'
    +'<input class="tv-input" data-k="planned_amount" placeholder="金额" style="width:86px">'
    +'<input class="tv-input" data-k="due_date" type="date" style="width:132px" value="'+today+'">'
    +'<button type="button" class="tv-btn tv-btn-primary" data-add-ms="'+esc(cid)+'">+ 新增节点</button></div></div>';

  html+='<div class="tv-card"><div class="tv-row"><b>关联发票</b><span class="tv-muted">开具错误请标作废或红冲，不物理删除</span></div>';
  html+=inv.length?inv.map(ctInvoiceHtml).join(''):'<p class="tv-muted">还没有发票</p>';
  html+='<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">'
    +'<input class="tv-input" data-k="invoice_no" placeholder="发票号" style="width:110px">'
    +'<input class="tv-input" data-k="issuer_entity" placeholder="开票主体" style="flex:1;min-width:90px">'
    +'<input class="tv-input" data-k="amount" placeholder="金额" style="width:86px">'
    +'<input class="tv-input" data-k="issue_date" type="date" style="width:132px" value="'+today+'">'
    +'<button type="button" class="tv-btn tv-btn-primary" data-add-inv="'+esc(cid)+'">+ 新增发票</button></div></div>';

  html+='<div class="tv-card"><div class="tv-row"><b>实收款明细</b><span class="tv-muted">客户实付到账记录</span></div>';
  html+=pay.length?pay.map(ctPaymentHtml).join(''):'<p class="tv-muted">还没有实收款记录</p>';
  html+='<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">'
    +'<input class="tv-input" data-k="receiver_entity" placeholder="收款主体" style="flex:1;min-width:90px">'
    +'<input class="tv-input" data-k="payer_name" placeholder="付款方" value="'+esc(contract.customer_name||'')+'" style="flex:1;min-width:90px">'
    +'<input class="tv-input" data-k="amount" placeholder="金额" style="width:86px">'
    +'<input class="tv-input" data-k="pay_date" type="date" style="width:132px" value="'+today+'">'
    +'<button type="button" class="tv-btn tv-btn-primary" data-add-pay="'+esc(cid)+'">+ 新增实收款</button></div></div>';
  return html+'</div>';
}

function ctCollect(box){
  var out={};
  $$('input[data-k],select[data-k]',box).forEach(function(inp){out[inp.getAttribute('data-k')]=String(inp.value||'').trim()});
  return out;
}
function ctWireDetail(box,cid){
  if(!box)return;
  box.onclick=function(ev){
    var t=ev.target;
    var msSave=t&&t.closest?t.closest('[data-ms-save]'):null;
    if(msSave){ctMsSave(msSave,cid);return}
    var msCancel=t&&t.closest?t.closest('[data-ms-edit-cancel]'):null;
    if(msCancel){ctState.msEdit=0;ctRenderRows();return}
    var msEditBtn=t&&t.closest?t.closest('[data-ms-edit-btn]'):null;
    if(msEditBtn){ctState.msEdit=Number(msEditBtn.getAttribute('data-ms-edit-btn'));ctRenderRows();return}
    var msBtn=t&&t.closest?t.closest('[data-ms]'):null;
    if(msBtn){
      var mid=Number(msBtn.getAttribute('data-ms'));
      var st=msBtn.getAttribute('data-ms-status');
      msBtn.disabled=true;
      TV.api('PUT','/api/contracts/milestones/'+mid,{status:st}).then(function(){
        TV.toast(st==='paid'?'已标记为已收款':'已标记为豁免','ok');ctReloadDetail(cid);
      }).catch(function(e){msBtn.disabled=false;TV.toast(e.message||'更新节点失败','err')});
      return;
    }
    var invEdit=t&&t.closest?t.closest('[data-inv-edit]'):null;
    if(invEdit){
      var ieid=Number(invEdit.getAttribute('data-inv-edit'));
      var det=ctState.details[cid]||{};
      var irow=(det.invoices||[]).filter(function(x){return Number(x.id)===ieid})[0];
      if(irow)ctEditInvoiceModal(irow,cid);
      return;
    }
    var payEdit=t&&t.closest?t.closest('[data-pay-edit]'):null;
    if(payEdit){
      var peid=Number(payEdit.getAttribute('data-pay-edit'));
      var det2=ctState.details[cid]||{};
      var prow=(det2.payments||[]).filter(function(x){return Number(x.id)===peid})[0];
      if(prow)ctEditPaymentModal(prow,cid);
      return;
    }
    var invBtn=t&&t.closest?t.closest('[data-inv]'):null;
    if(invBtn){
      var iid=Number(invBtn.getAttribute('data-inv'));
      var next=invBtn.getAttribute('data-inv-status');
      var word=next==='voided'?'作废':'红冲';
      TV.confirmDialog('发票'+word,'标记为「'+ctInvLabel(next)+'」后不计入已开票金额，且会留痕，确定吗？').then(function(yes){
        if(!yes)return;
        TV.api('POST','/api/invoices/'+iid+'/status',{status:next}).then(function(){
          TV.toast('发票已'+word,'ok');ctReloadDetail(cid);
        }).catch(function(e){TV.toast(e.message||'操作失败','err')});
      });
      return;
    }
    var addMs=t&&t.closest?t.closest('[data-add-ms]'):null;
    if(addMs){
      var col=addMs.closest?addMs.closest('.tv-card'):null;
      var f=ctCollect(col);
      if(!f.stage_name||!f.planned_amount){TV.toast('请填写节点名称与金额','warn');return}
      f.planned_amount=Number(f.planned_amount);
      TV.api('POST','/api/contracts/'+addMs.getAttribute('data-add-ms')+'/milestones',f).then(function(){
        TV.toast('已新增收款节点','ok');ctReloadDetail(cid);
      }).catch(function(e){TV.toast(e.message||'新增节点失败','err')});
      return;
    }
    var addInv=t&&t.closest?t.closest('[data-add-inv]'):null;
    if(addInv){
      var col2=addInv.closest?addInv.closest('.tv-card'):null;
      var f2=ctCollect(col2);
      if(!f2.amount||!f2.issue_date){TV.toast('请填写开票金额与开票日期','warn');return}
      var contract=(ctState.details[cid]&&ctState.details[cid].contract)||{};
      f2.contract_id=cid;f2.amount=Number(f2.amount);
      if(contract.customer_name)f2.buyer_name=contract.customer_name;
      TV.api('POST','/api/invoices',f2).then(function(){
        TV.toast('已新增发票','ok');ctReloadDetail(cid);
      }).catch(function(e){TV.toast(e.message||'新增发票失败','err')});
      return;
    }
    var addPay=t&&t.closest?t.closest('[data-add-pay]'):null;
    if(addPay){
      var col3=addPay.closest?addPay.closest('.tv-card'):null;
      var f3=ctCollect(col3);
      if(!f3.amount||!f3.pay_date){TV.toast('请填写收款金额与收款日期','warn');return}
      f3.contract_id=cid;f3.amount=Number(f3.amount);
      TV.api('POST','/api/payments',f3).then(function(){
        TV.toast('已新增实收款','ok');ctReloadDetail(cid);
      }).catch(function(e){TV.toast(e.message||'新增实收款失败','err')});
    }
  };
}
`

export const contractsDetailJs = [contractsDetailBaseJs, contractsMilestoneEditJs].join('\n')
