/**
 * 合同台账工作簿附：右侧紧凑项目详情抽屉（一屏查看节点 / 销项票 / 实收 / 委外分包）。
 * 与 contracts.ts 拼进同一个闭包。
 */
export const contractsDrawerJs = String.raw`
function ctCloseDrawer(){
  var el=document.getElementById('ctWbDrawer');
  if(el){el.classList.remove('open');el.setAttribute('hidden','hidden')}
  ctState.activeCid=0;
  $$('#ctWbGrid [data-wb-cid]').forEach(function(tr){tr.classList.remove('selected')});
}
async function ctOpenDrawer(cid){
  var id=Number(cid);if(!id)return;
  ctState.activeCid=id;
  $$('#ctWbGrid [data-wb-cid]').forEach(function(tr){
    if(tr.tagName==='TR')tr.classList.toggle('selected',Number(tr.getAttribute('data-wb-cid'))===id);
  });
  var dr=document.getElementById('ctWbDrawer');
  if(!dr){
    dr=document.createElement('aside');
    dr.id='ctWbDrawer';dr.className='tv-drawer tv-wb-drawer';dr.setAttribute('hidden','hidden');
    dr.innerHTML='<div class="tv-drawer-head"><b id="ctDrTitle" style="flex:1">项目明细</b><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctDrEdit">编辑合同</button><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctDrClose">关闭</button></div><div class="tv-drawer-body" id="ctDrBody"></div>';
    document.body.appendChild(dr);
    var cb=dr.querySelector('#ctDrClose');if(cb)cb.onclick=ctCloseDrawer;
  }
  dr.removeAttribute('hidden');dr.classList.add('open');
  var body=dr.querySelector('#ctDrBody'),title=dr.querySelector('#ctDrTitle');
  if(body)body.innerHTML='<p class="tv-muted">正在加载项目明细…</p>';
  try{
    var d=await TV.api('GET','/api/contracts/'+id+'/workbook-detail');
    if(Number(ctState.activeCid)!==id)return;
    var c=d.contract||{};
    ctState.details[id]=d;
    var edBtn=dr.querySelector('#ctDrEdit');
    if(edBtn)edBtn.onclick=function(){ctEditContractModal(c)};
    if(title)title.textContent=(c.project_name||c.customer_name||('合同 #'+id))+(c.contract_no?(' · '+c.contract_no):'');
    var ms=d.milestones||[],inv=d.invoices||[],pay=d.payments||[],subs=d.subcontracts||[],deps=d.deposits||[];
    var h='<div class="tv-wb-kpis" style="padding:0 0 8px;margin-bottom:8px">'
      +'<span class="tv-wb-kpi"><span class="tv-muted">合同</span><b>'+money(c.total_amount)+'</b></span>'
      +'<span class="tv-wb-kpi"><span class="tv-muted">已收</span><b style="color:var(--green)">'+money(c.paid_amount)+'</b></span>'
      +'<span class="tv-wb-kpi"><span class="tv-muted">未收</span><b style="color:var(--amber)">'+money(c.unpaid_amount)+'</b></span>'
      +'<span class="tv-wb-kpi"><span class="tv-muted">分包</span><b>'+money(c.subcontract_amount)+'</b></span></div>';
    if(c.source_ref)h+='<div style="margin-bottom:8px">'+ctRefBtn(c.source_ref,'合同原件')+'</div>';
    h+='<div class="tv-drawer-section"><h4>收款与付款节点 ('+ms.length+')</h4>'
      +(ms.length?ms.map(ctMilestoneHtml).join(''):'<p class="tv-muted">暂无节点</p>')+'</div>';
    h+='<div class="tv-drawer-section"><h4>销项发票 ('+inv.length+')</h4>'
      +(inv.length?inv.map(ctInvoiceHtml).join(''):'<p class="tv-muted">暂无发票</p>')+'</div>';
    h+='<div class="tv-drawer-section"><h4>实收款明细 ('+pay.length+')</h4>'
      +(pay.length?pay.map(ctPaymentHtml).join(''):'<p class="tv-muted">暂无收款</p>')+'</div>';
    h+='<div class="tv-drawer-section"><div class="tv-row" style="margin-bottom:4px"><h4 style="margin:0;flex:1">委外分包与成本 ('+subs.length+')</h4>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctDrAddSub">+ 新增分包</button></div>'
      +(subs.length?subs.map(function(s){
        var miss=Number(s.missing_invoice_amount)||0;
        return '<div class="tv-row" style="padding:4px 0;border-bottom:1px solid var(--border);gap:6px">'
          +'<b>'+esc(s.vendor_name)+'</b><span class="tv-muted">'+esc(s.specialty||'')+'</span>'
          +'<span class="tv-num">'+money(s.subcontract_amount)+'</span>'
          +(miss>0?('<span class="tv-badge amber">缺票 '+money(miss)+'</span>'):'<span class="tv-badge green">已齐</span>')
          +ctRefBtn(s.contract_source_ref,'分包合同')+ctRefBtn(s.invoice_source_ref,'进项发票')+'</div>';
      }).join(''):'<p class="tv-muted">暂无分包记录</p>')+'</div>';
    h+='<div class="tv-drawer-section"><div class="tv-row" style="margin-bottom:4px"><h4 style="margin:0;flex:1">保证金收退 ('+deps.length+')</h4>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctDrAddDep">+ 登记保证金</button></div>'
      +(deps.length?deps.map(function(x){
        var paid=Number(x.paid_amount!=null?x.paid_amount:(x.amount||0));
        var unret=x.status==='forfeited'?0:Math.max(0,Number(x.unreturned_amount!=null?x.unreturned_amount:(paid-Number(x.returned_amount||0))));
        return '<div class="tv-row" style="padding:4px 0;border-bottom:1px solid var(--border);gap:6px">'
          +'<b>'+esc(x.payee_name||'-')+'</b><span class="tv-muted">'+esc(x.deposit_type||'保证金')+'</span>'
          +'<span class="tv-num">'+money(paid)+'</span>'
          +(x.status==='forfeited'?'<span class="tv-badge red">已扣除</span>':(unret>0.01?('<span class="tv-badge '+(x.is_overdue?'red':'amber')+'">未退 '+money(unret)+'</span>'):'<span class="tv-badge green">已退清</span>'))
          +ctRefBtn(x.paid_source_ref||x.return_source_ref,'保证金凭证')+'</div>';
      }).join(''):'<p class="tv-muted">暂无保证金记录</p>')+'</div>';
    h+='<div class="tv-drawer-section"><details><summary class="tv-muted" style="cursor:pointer">快速新增节点 / 销项票 / 实收款</summary>'
      +'<div style="margin-top:8px">'+ctDetailHtml(id,d)+'</div></details></div>';
    if(body){
      body.innerHTML=h;
      ctWireDetail(body,id);
      var addSub=body.querySelector('#ctDrAddSub');
      if(addSub)addSub.onclick=function(){ctSubModal(null,id)};
      var addDep=body.querySelector('#ctDrAddDep');
      if(addDep)addDep.onclick=function(){
        if(TV.sectorReports&&TV.sectorReports.openDepositModal){
          TV.sectorReports.openDepositModal({contract_id:id,project_name:c.project_name||''},function(){ctLoadAll();ctOpenDrawer(id)});
        }
      };
    }
  }catch(e){
    if(body)body.innerHTML='<p class="tv-error">加载失败：'+esc((e&&e.message)||'')+'</p>';
  }
}
`
