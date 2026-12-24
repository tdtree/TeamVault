/**
 * 部门板块附：银行流水导入与核销、分公司管理费台账。
 * 暴露 TV.deptFinance.bankPanel(container, dept) 与 branchPanel(container, dept)。
 */
export const deptFinanceJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function icon(n,fb){try{return (typeof TV.icon==='function'&&TV.icon(n))||fb||''}catch(e){return fb||''}}
function fmtMoney(v){var n=Number(v||0);if(!isFinite(n))n=0;return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
function canEdit(){return Boolean(TV.can&&TV.can('can_edit_ledger'))}
function canView(){return Boolean(TV.can&&TV.can('can_view_finance'))}
var BANK_STATUS={unmatched:['amber','待核销'],matched:['green','已核销'],ignored:['','已忽略']};
var FEE_STATUS={unpaid:['red','未缴'],partial:['amber','部分缴纳'],paid:['green','已缴清'],waived:['','已豁免']};
var bkState={rows:[],filter:'',loading:false};
var feeState={rows:[],summary:[],loading:false};

function cardTitle(title,sub){return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><span style="color:var(--primary)">'+icon('bank','账')+'</span><b>'+esc(title)+'</b><span class="tv-muted">'+esc(sub||'')+'</span></div>'}
function bankRowHtml(r){
  var st=BANK_STATUS[r.reconcile_status]||['','未知'];
  var dir=r.direction==='in'?'收入':'支出';
  var html='<tr><td class="num">'+esc(r.tx_date||'')+'</td><td>'+esc(r.counterparty_name||'')+'<div class="tv-muted">'+esc(r.summary||'')+'</div></td>'
    +'<td>'+dir+'</td><td class="num" style="color:'+(r.direction==='in'?'var(--green)':'var(--red)')+'">'+fmtMoney(r.amount)+'</td>'
    +'<td><span class="tv-badge '+(st[0]||'')+'">'+esc(st[1])+'</span>'+(r.reconcile_type?('<div class="tv-muted">'+esc(r.reconcile_type)+'</div>'):'')+'</td>';
  html+='<td style="white-space:nowrap">';
  if(r.reconcile_status==='unmatched'&&canEdit()){
    html+='<button type="button" class="tv-btn tv-btn-ghost" data-bk-cand="'+esc(r.id)+'">核销候选</button> '
      +'<button type="button" class="tv-btn tv-btn-ghost" data-bk-ignore="'+esc(r.id)+'">忽略</button>';
  }else if(r.note){html+='<span class="tv-muted">'+esc(r.note)+'</span>'}
  return html+'</td></tr>';
}
function renderBank(container){
  var box=$('#dfBankList',container);if(!box)return;
  if(bkState.loading){box.innerHTML='<p class="tv-muted">正在加载银行流水…</p>';return}
  if(!bkState.rows.length){box.innerHTML='<p class="tv-muted">还没有银行流水记录，可在上方选择 CSV 或 XLSX 文件导入。</p>';return}
  box.innerHTML='<div style="overflow-x:auto"><table class="tv-table"><thead><tr><th>日期</th><th>对方户名 / 摘要</th><th>方向</th><th>金额</th><th>状态</th><th>操作</th></tr></thead><tbody>'
    +bkState.rows.map(bankRowHtml).join('')+'</tbody></table></div>';
}
async function loadBank(container){
  if(!canView())return;
  bkState.loading=true;renderBank(container);
  try{
    var q=bkState.filter?('?status='+encodeURIComponent(bkState.filter)):'';
    var res=await TV.api('GET','/api/bank-flows'+q);
    bkState.rows=Array.isArray(res)?res:[];
  }catch(e){
    var box=$('#dfBankList',container);
    if(box)box.innerHTML='<p class="tv-error">银行流水加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    bkState.loading=false;return;
  }
  bkState.loading=false;renderBank(container);
}
async function showCandidates(container,txId){
  var box=$('#dfBankCand',container);if(!box)return;
  box.setAttribute('data-tx',String(txId));
  box.innerHTML='<p class="tv-muted">正在匹配核销候选…</p>';
  try{
    var res=await TV.api('GET','/api/bank-flows/'+txId+'/candidates');
    var list=Array.isArray(res)?res:[];
    if(!list.length){box.innerHTML='<div class="tv-card tv-muted">没有找到金额接近的合同收款节点或分公司管理费记录，可继续人工核对或忽略本条流水。</div>';return}
    var html='<div class="tv-card" style="background:var(--surface-2)"><div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><b>核销候选</b><span class="tv-muted">按金额与名称相似度排序，确认后写入关联记录</span><span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost" data-bk-cand-close="1">收起</button></div>';
    list.forEach(function(c){
      html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:6px 0;border-top:1px solid var(--border)">'
        +'<span class="tv-badge blue">'+(c.type==='branch_fee'?'分公司管理费':'合同收款')+'</span>'
        +'<b>'+esc(c.label||('记录 #'+c.recordId))+'</b>'
        +'<span class="tv-muted num">剩余应收 '+fmtMoney(c.remainingAmount)+'</span>'
        +'<span class="tv-muted num">匹配分 '+Number(c.score||0).toFixed(2)+'</span>'
        +'<span class="tv-muted">'+esc((c.reasons||[]).join('；'))+'</span><span style="flex:1"></span>'
        +'<button type="button" class="tv-btn tv-btn-primary" data-bk-reconcile="'+esc(c.type)+'" data-bk-record="'+esc(c.recordId)+'">确认核销</button></div>';
    });
    box.innerHTML=html+'</div>';
  }catch(e){box.innerHTML='<div class="tv-card tv-error">候选查询失败：'+esc(e.message||'请稍后重试')+'</div>'}
}
function openBankPanel(container,dept){
  if(!canView()){
    container.innerHTML='<div class="tv-card tv-muted">权限不足，请联系管理员开通财务查看权限。</div>';return;
  }
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +cardTitle('银行流水','导入对公流水 CSV / XLSX，自动去重并匹配合同收款与分公司管理费')
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<input type="text" class="tv-input" id="dfBankAccount" placeholder="账户名称（可选）" style="max-width:200px">'
    +'<input type="file" class="tv-input" id="dfBankFile" accept=".csv,.xlsx">'
    +'<button type="button" class="tv-btn tv-btn-primary" id="dfBankImport"'+(canEdit()?'':' disabled')+'>导入流水</button>'
    +'<select class="tv-select" id="dfBankStatus"><option value="">全部状态</option><option value="unmatched">待核销</option><option value="matched">已核销</option><option value="ignored">已忽略</option></select>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="dfBankRefresh">刷新</button>'
    +'<span class="tv-muted" id="dfBankInfo"></span></div>'
    +'<div id="dfBankList" class="tv-list" style="margin-top:8px"></div>'
    +'<div id="dfBankCand" style="margin-top:8px"></div></div>';
  var imp=$('#dfBankImport',container);
  if(imp)imp.onclick=async function(){
    var fileEl=$('#dfBankFile',container);
    var file=fileEl&&fileEl.files&&fileEl.files[0];
    if(!file){TV.toast('请先选择 CSV 或 XLSX 流水文件','warn');return}
    var fd=new FormData();fd.append('file',file);
    var acc=$('#dfBankAccount',container);var accName=acc?String(acc.value||'').trim():'';
    if(accName)fd.append('account_name',accName);
    imp.disabled=true;imp.textContent='正在导入…';
    try{
      var res=await fetch('/api/bank-flows/import',{method:'POST',body:fd,credentials:'same-origin'});
      var payload=null;try{payload=await res.json()}catch(e){}
      if(!res.ok||(payload&&payload.ok===false))throw new Error((payload&&(payload.error||payload.message))||'导入失败，请检查文件格式');
      var data=(payload&&payload.data)||{};
      var dup=(data.duplicates!=null?data.duplicates:(data.skippedDuplicates!=null?data.skippedDuplicates:(data.skipped||0)));
      var errs=Array.isArray(data.errors)?data.errors.length:0;
      var msg='流水导入完成：新增 '+(data.inserted!=null?data.inserted:data.imported||0)+' 条，重复跳过 '+dup+' 条'+(errs?('，异常 '+errs+' 条'):'');
      var info=$('#dfBankInfo',container);if(info)info.textContent=msg;
      TV.toast(msg,'ok');loadBank(container);
    }catch(e){TV.toast(e.message||'导入失败','err')}
    imp.disabled=!canEdit();imp.textContent='导入流水';
  };
  var stSel=$('#dfBankStatus',container);
  if(stSel)stSel.onchange=function(){bkState.filter=stSel.value||'';loadBank(container)};
  var rf=$('#dfBankRefresh',container);
  if(rf)rf.onclick=function(){loadBank(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var candBtn=t.closest('[data-bk-cand]');
    if(candBtn){showCandidates(container,Number(candBtn.getAttribute('data-bk-cand')));return}
    if(t.closest('[data-bk-cand-close]')){var c=$('#dfBankCand',container);if(c)c.innerHTML='';return}
    var recBtn=t.closest('[data-bk-reconcile]');
    if(recBtn){
      var type=recBtn.getAttribute('data-bk-reconcile');
      var rid=Number(recBtn.getAttribute('data-bk-record'));
      var candBox=$('#dfBankCand',container);
      TV.confirmDialog('确认核销','确认将该笔银行流水核销到所选记录吗？').then(function(yes){
        if(!yes)return;
        var tx=candBox?candBox.getAttribute('data-tx'):'';
        if(!tx)return;
        TV.api('POST','/api/bank-flows/'+tx+'/reconcile',{type:type,recordId:rid,note:''}).then(function(){
          TV.toast('核销已确认','ok');if(candBox)candBox.innerHTML='';loadBank(container);
        }).catch(function(e){TV.toast(e.message||'核销失败','err')});
      });
      return;
    }
    var igBtn=t.closest('[data-bk-ignore]');
    if(igBtn){
      var tid=Number(igBtn.getAttribute('data-bk-ignore'));
      TV.confirmDialog('忽略银行流水','忽略后该条流水不再匹配核销候选，确定忽略吗？').then(function(yes){
        if(!yes)return;
        TV.api('POST','/api/bank-flows/'+tid+'/ignore',{note:''}).then(function(){TV.toast('已忽略该条流水','ok');loadBank(container)}).catch(function(e){TV.toast(e.message||'操作失败','err')});
      });
    }
  };
  loadBank(container);
}

function feeRowHtml(r){
  var st=FEE_STATUS[r.status]||['','未知'];
  var unpaid=Number(r.receivable_amount||0)-Number(r.received_amount||0);
  var html='<tr><td>'+esc(r.branch_name||'')+'</td><td>'+esc(r.period_label||'')+'</td>'
    +'<td class="num">'+fmtMoney(r.receivable_amount)+'</td><td class="num">'+fmtMoney(r.received_amount)+'</td>'
    +'<td class="num" style="color:'+(unpaid>0?'var(--red)':'var(--green)')+'">'+fmtMoney(unpaid)+'</td>'
    +'<td class="num">'+esc(r.due_date||'')+'</td><td><span class="tv-badge '+(st[0]||'')+'">'+esc(st[1])+'</span></td>'
    +'<td style="white-space:nowrap">'+(canEdit()?('<button type="button" class="tv-btn tv-btn-ghost" data-fee-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost" data-fee-del="'+esc(r.id)+'">删除</button>'):'')+'</td></tr>';
  return html;
}
function renderFees(container){
  var sum=$('#dfFeeSum',container),list=$('#dfFeeList',container);
  if(sum){
    if(!feeState.summary.length)sum.innerHTML='<div class="tv-muted">暂无分公司管理费汇总。</div>';
    else sum.innerHTML='<div style="overflow-x:auto"><table class="tv-table"><thead><tr><th>分公司</th><th>笔数</th><th>应收合计</th><th>实收合计</th><th>欠缴合计</th></tr></thead><tbody>'
      +feeState.summary.map(function(s){return '<tr><td>'+esc(s.branch_name||'')+'</td><td class="num">'+esc(s.count||0)+'</td><td class="num">'+fmtMoney(s.receivable)+'</td><td class="num">'+fmtMoney(s.received)+'</td><td class="num" style="color:'+(Number(s.unpaid)>0?'var(--red)':'var(--green)')+'">'+fmtMoney(s.unpaid)+'</td></tr>'}).join('')
      +'</tbody></table></div>';
  }
  if(!list)return;
  if(feeState.loading){list.innerHTML='<p class="tv-muted">正在加载分公司管理费…</p>';return}
  if(!feeState.rows.length){list.innerHTML='<p class="tv-muted">还没有分公司管理费记录，可点右上角新增。</p>';return}
  list.innerHTML='<div style="overflow-x:auto"><table class="tv-table"><thead><tr><th>分公司</th><th>期次</th><th>应收</th><th>实收</th><th>欠缴</th><th>到期日</th><th>状态</th><th>操作</th></tr></thead><tbody>'+feeState.rows.map(feeRowHtml).join('')+'</tbody></table></div>';
}
async function loadFees(container){
  if(!canView())return;
  feeState.loading=true;renderFees(container);
  try{
    var res=await Promise.all([TV.api('GET','/api/branch-fees'),TV.api('GET','/api/branch-fees/summary').catch(function(){return []})]);
    feeState.rows=Array.isArray(res[0])?res[0]:[];
    feeState.summary=Array.isArray(res[1])?res[1]:[];
  }catch(e){
    var list=$('#dfFeeList',container);
    if(list)list.innerHTML='<p class="tv-error">分公司管理费加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    feeState.loading=false;return;
  }
  feeState.loading=false;renderFees(container);
}
function feeModal(container,fee){
  var isEdit=Boolean(fee&&fee.id);
  var f=fee||{status:'unpaid',receivable_amount:0,received_amount:0};
  var opt=function(k,label){return '<option value="'+k+'"'+(f.status===k?' selected':'')+'>'+label+'</option>'};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">分公司名称</span><input class="tv-input" id="dfFeBranch" value="'+esc(f.branch_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">期次（如 2026-01）</span><input class="tv-input" id="dfFePeriod" value="'+esc(f.period_label||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">应收金额</span><input class="tv-input" id="dfFeRecv" type="number" step="0.01" value="'+esc(f.receivable_amount!=null?f.receivable_amount:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">实收金额</span><input class="tv-input" id="dfFeGot" type="number" step="0.01" value="'+esc(f.received_amount!=null?f.received_amount:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">到期日</span><input class="tv-input" id="dfFeDue" type="date" value="'+esc(f.due_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" id="dfFeStatus">'+opt('unpaid','未缴')+opt('partial','部分缴纳')+opt('paid','已缴清')+opt('waived','已豁免')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">计提规则</span><input class="tv-input" id="dfFeRule" value="'+esc(f.calc_rule||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" id="dfFeNote" value="'+esc(f.note||'')+'"></label></div>'
    +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="dfFeSave">保存</button></div>';
  var body=TV.modal(isEdit?'编辑分公司管理费':'新增分公司管理费',html);if(!body)return;
  var btn=$('#dfFeSave',body);if(!btn)return;
  btn.onclick=function(){
    var val=function(id){var el=$('#'+id,body);return el?String(el.value||'').trim():''};
    var payload={branch_name:val('dfFeBranch'),period_label:val('dfFePeriod'),calc_rule:val('dfFeRule'),due_date:val('dfFeDue'),status:val('dfFeStatus')||'unpaid',note:val('dfFeNote'),receivable_amount:Number(val('dfFeRecv')||0),received_amount:Number(val('dfFeGot')||0)};
    if(!payload.branch_name){TV.toast('请填写分公司名称','warn');return}
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/branch-fees/'+fee.id,payload):TV.api('POST','/api/branch-fees',payload);
    req.then(function(){TV.closeModal();TV.toast('分公司管理费已保存','ok');loadFees(container)}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function openBranchPanel(container,dept){
  if(!canView()){
    container.innerHTML='<div class="tv-card tv-muted">权限不足，请联系管理员开通财务查看权限。</div>';return;
  }
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon('briefcase','费')+'</span><b>分公司管理费</b>'
    +'<span class="tv-muted">计提、实收与欠缴跟踪，核对到账后可在这里维护</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="dfFeeRefresh">刷新</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="dfFeeAdd"'+(canEdit()?'':' disabled')+'>新增管理费</button></div>'
    +'<div id="dfFeeSum" style="margin-bottom:10px"></div>'
    +'<div id="dfFeeList" class="tv-list"></div></div>';
  var add=$('#dfFeeAdd',container);if(add)add.onclick=function(){feeModal(container,null)};
  var rf=$('#dfFeeRefresh',container);if(rf)rf.onclick=function(){loadFees(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var eb=t.closest('[data-fee-edit]');
    if(eb){
      var id=Number(eb.getAttribute('data-fee-edit'));
      var row=feeState.rows.filter(function(x){return Number(x.id)===id})[0];
      if(row)feeModal(container,row);return;
    }
    var db=t.closest('[data-fee-del]');
    if(db){
      var did=Number(db.getAttribute('data-fee-del'));
      TV.confirmDialog('删除分公司管理费','删除后无法恢复，确定删除这条记录吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/branch-fees/'+did).then(function(){TV.toast('记录已删除','ok');loadFees(container)}).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
  loadFees(container);
}
TV.deptFinance={
  bankPanel:function(container,dept){openBankPanel(container,dept)},
  branchPanel:function(container,dept){openBranchPanel(container,dept)}
};
})();
`
