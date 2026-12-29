/**
 * 部门板块附：银行流水导入与核销、分公司管理费台账（全视口紧凑工作簿风格）。
 * 暴露 TV.deptFinance.bankPanel(container, dept) 与 branchPanel(container, dept)。
 */
export const deptFinanceJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function fmtMoney(v){var n=Number(v||0);if(!isFinite(n))n=0;return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
function fit(txt,opts){return TV.fitTextHtml?TV.fitTextHtml(txt,opts||{}):esc(txt||'-')}
function canEdit(){return Boolean(TV.can&&TV.can('can_edit_ledger'))}
function canView(){return Boolean(TV.can&&TV.can('can_view_finance'))}
var BANK_STATUS={unmatched:['amber','待核销'],matched:['green','已核销'],ignored:['','已忽略']};
var FEE_STATUS={unpaid:['red','未缴'],partial:['amber','部分缴纳'],paid:['green','已缴清'],waived:['','已豁免']};
var bkState={rows:[],filter:'',loading:false};
var feeState={rows:[],summary:[],loading:false};

function bankRowHtml(r){
  var st=BANK_STATUS[r.reconcile_status]||['','未知'];
  var isIn=r.direction==='in';
  var html='<tr><td class="tv-sticky-col num">'+esc(r.tx_date||'-')+'</td>'
    +'<td>'+fit(r.counterparty_name,{bold:true,maxW:200})+'</td>'
    +'<td>'+fit(r.summary,{maxW:230,muted:true})+'</td>'
    +'<td><span class="tv-badge '+(isIn?'green':'red')+'">'+(isIn?'收入':'支出')+'</span></td>'
    +'<td class="num" style="color:'+(isIn?'var(--green)':'var(--red)')+'">'+fmtMoney(r.amount)+'</td>'
    +'<td class="tv-col-sep"><span class="tv-badge '+(st[0]||'')+'">'+esc(st[1])+'</span>'+(r.reconcile_type?(' <span class="tv-muted" style="font-size:11px">'+esc(r.reconcile_type)+'</span>'):'')+'</td>'
    +'<td style="white-space:nowrap">';
  if(r.reconcile_status==='unmatched'&&canEdit()){
    html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-bk-cand="'+esc(r.id)+'">核销候选</button> '
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-bk-ignore="'+esc(r.id)+'">忽略</button>';
  }else if(r.note){html+=fit(r.note,{maxW:140,muted:true})}
  return html+'</td></tr>';
}
function renderBankKpis(container){
  var k=$('#dfBankKpis',container);if(!k)return;
  var rows=bkState.rows||[],uCnt=0,uSum=0,mCnt=0,mSum=0;
  rows.forEach(function(r){
    var amt=Number(r.amount||0);
    if(r.reconcile_status==='unmatched'){uCnt++;uSum+=amt}
    else if(r.reconcile_status==='matched'){mCnt++;mSum+=amt}
  });
  k.innerHTML='<span class="tv-wb-kpi"><span class="tv-muted">总笔数</span><b>'+rows.length+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">待核销</span><b style="color:var(--amber)">'+uCnt+'笔 / ¥'+fmtMoney(uSum)+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">已核销</span><b style="color:var(--green)">'+mCnt+'笔 / ¥'+fmtMoney(mSum)+'</b></span>'
    +'<span class="tv-muted" style="margin-left:auto">支持对公流水 CSV / XLSX 导入自动去重与匹配</span>';
}
function renderBank(container){
  renderBankKpis(container);
  var box=$('#dfBankList',container);if(!box)return;
  if(bkState.loading){box.innerHTML='<p class="tv-muted" style="padding:14px">正在加载银行流水…</p>';return}
  var tk='df_bank',spec={date:{type:'date',get:function(r){return r.tx_date||''}},party:{type:'text',get:function(r){return r.counterparty_name||''}},dir:{type:'text',get:function(r){return r.direction==='in'?'收入':'支出'}},amount:{type:'num',get:function(r){return Number(r.amount||0)}},st:{type:'text',get:function(r){return (BANK_STATUS[r.reconcile_status]&&BANK_STATUS[r.reconcile_status][1])||''}}};
  var rows=TV.tableSort?TV.tableSort.sort(bkState.rows||[],tk,spec,'date','desc'):(bkState.rows||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('date','交易日期','tv-sticky-col','desc')+th('party','对方户名')+'<th>摘要</th>'+th('dir','方向')+th('amount','金额','num')
    +th('st','核销状态','tv-col-sep')+'<th>操作</th></tr></thead><tbody>';
  if(!rows.length){box.innerHTML=h+'<tr><td colspan="7" class="tv-muted" style="text-align:center;padding:18px">还没有银行流水记录，可在上方选择 CSV 或 XLSX 文件导入。</td></tr></tbody></table>';return}
  box.innerHTML=h+rows.map(bankRowHtml).join('')+'</tbody></table>';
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
    if(box)box.innerHTML='<p class="tv-error" style="padding:14px">银行流水加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    bkState.loading=false;return;
  }
  bkState.loading=false;renderBank(container);
}
async function showCandidates(container,txId){
  var box=$('#dfBankCand',container);if(!box)return;
  box.setAttribute('data-tx',String(txId));
  box.innerHTML='<p class="tv-muted" style="padding:6px 8px">正在匹配核销候选…</p>';
  try{
    var res=await TV.api('GET','/api/bank-flows/'+txId+'/candidates');
    var list=Array.isArray(res)?res:[];
    if(!list.length){box.innerHTML='<div style="padding:6px 8px;background:var(--surface-2);border-top:1px solid var(--border)" class="tv-muted">没有找到金额接近的合同收款节点或分公司管理费记录。</div>';return}
    var html='<div style="padding:6px 10px;background:var(--surface-2);border-top:1px solid var(--border-strong)"><div class="tv-row" style="gap:6px;margin-bottom:4px"><b>核销候选</b><span class="tv-muted">按金额与名称相似度排序</span><span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-bk-cand-close="1">收起</button></div>';
    list.forEach(function(c){
      html+='<div class="tv-row" style="gap:6px;padding:3px 0;border-top:1px solid var(--border);font-size:12px">'
        +'<span class="tv-badge blue">'+(c.type==='branch_fee'?'分公司管理费':'合同收款')+'</span>'
        +'<b>'+esc(c.label||('记录 #'+c.recordId))+'</b>'
        +'<span class="tv-muted num">剩余 '+fmtMoney(c.remainingAmount)+'</span>'
        +'<span class="tv-muted num">分 '+Number(c.score||0).toFixed(2)+'</span>'
        +'<span class="tv-muted">'+esc((c.reasons||[]).join('；'))+'</span><span style="flex:1"></span>'
        +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-bk-reconcile="'+esc(c.type)+'" data-bk-record="'+esc(c.recordId)+'">确认核销</button></div>';
    });
    box.innerHTML=html+'</div>';
  }catch(e){box.innerHTML='<div style="padding:6px 8px" class="tv-error">候选查询失败：'+esc(e.message||'请稍后重试')+'</div>'}
}
function openBankPanel(container){
  if(!canView()){container.innerHTML='<div class="tv-card tv-muted">权限不足，请联系管理员开通财务查看权限。</div>';return}
  container.innerHTML='<div class="tv-workbook">'
    +'<div class="tv-wb-bar">'
    +'<b style="font-size:12.5px">银行流水</b>'
    +'<input type="text" class="tv-input" id="dfBankAccount" placeholder="账户名称（可选）" style="width:130px;height:26px">'
    +'<input type="file" class="tv-input" id="dfBankFile" accept=".csv,.xlsx" style="max-width:210px;height:26px;padding:1px 4px">'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dfBankImport"'+(canEdit()?'':' disabled')+'>导入流水</button>'
    +'<select class="tv-select" id="dfBankStatus" style="height:26px"><option value="">全部状态</option><option value="unmatched">待核销</option><option value="matched">已核销</option><option value="ignored">已忽略</option></select>'
    +'<span class="tv-muted" id="dfBankInfo"></span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dfBankRefresh">刷新</button></div>'
    +'<div class="tv-wb-kpis" id="dfBankKpis"></div>'
    +'<div class="tv-wb-grid" id="dfBankList"></div>'
    +'<div id="dfBankCand"></div></div>';
  var imp=$('#dfBankImport',container);
  if(imp)imp.onclick=async function(){
    var fileEl=$('#dfBankFile',container),file=fileEl&&fileEl.files&&fileEl.files[0];
    if(!file){TV.toast('请先选择 CSV 或 XLSX 流水文件','warn');return}
    var fd=new FormData();fd.append('file',file);
    var acc=$('#dfBankAccount',container),accName=acc?String(acc.value||'').trim():'';
    if(accName)fd.append('account_name',accName);
    imp.disabled=true;imp.textContent='导入中…';
    try{
      var res=await fetch('/api/bank-flows/import',{method:'POST',body:fd,credentials:'same-origin'});
      var payload=null;try{payload=await res.json()}catch(e){}
      if(!res.ok||(payload&&payload.ok===false))throw new Error((payload&&(payload.error||payload.message))||'导入失败，请检查文件格式');
      var data=(payload&&payload.data)||{};
      var dup=(data.duplicates!=null?data.duplicates:(data.skippedDuplicates!=null?data.skippedDuplicates:(data.skipped||0)));
      var errs=Array.isArray(data.errors)?data.errors.length:0;
      var msg='新增 '+(data.inserted!=null?data.inserted:data.imported||0)+' 条，跳过重复 '+dup+' 条'+(errs?('，异常 '+errs+' 条'):'');
      var info=$('#dfBankInfo',container);if(info)info.textContent=msg;
      TV.toast(msg,'ok');loadBank(container);
    }catch(e){TV.toast(e.message||'导入失败','err')}
    imp.disabled=!canEdit();imp.textContent='导入流水';
  };
  var stSel=$('#dfBankStatus',container);if(stSel)stSel.onchange=function(){bkState.filter=stSel.value||'';loadBank(container)};
  var rf=$('#dfBankRefresh',container);if(rf)rf.onclick=function(){loadBank(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,function(){renderBank(container)}))return;
    var candBtn=t.closest('[data-bk-cand]');if(candBtn){showCandidates(container,Number(candBtn.getAttribute('data-bk-cand')));return}
    if(t.closest('[data-bk-cand-close]')){var c=$('#dfBankCand',container);if(c)c.innerHTML='';return}
    var recBtn=t.closest('[data-bk-reconcile]');
    if(recBtn){
      var type=recBtn.getAttribute('data-bk-reconcile'),rid=Number(recBtn.getAttribute('data-bk-record')),candBox=$('#dfBankCand',container);
      TV.confirmDialog('确认核销','确认将该笔银行流水核销到所选记录吗？').then(function(yes){
        if(!yes)return;var tx=candBox?candBox.getAttribute('data-tx'):'';if(!tx)return;
        TV.api('POST','/api/bank-flows/'+tx+'/reconcile',{type:type,recordId:rid,note:''}).then(function(){
          TV.toast('核销已确认','ok');if(candBox)candBox.innerHTML='';loadBank(container);
        }).catch(function(e){TV.toast(e.message||'核销失败','err')});
      });return;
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
  return '<tr><td class="tv-sticky-col">'+fit(r.branch_name,{bold:true,maxW:200})+'</td>'
    +'<td>'+esc(r.period_label||'-')+'</td>'
    +'<td class="num tv-col-sep">'+fmtMoney(r.receivable_amount)+'</td>'
    +'<td class="num" style="color:var(--green)">'+fmtMoney(r.received_amount)+'</td>'
    +'<td class="num" style="color:'+(unpaid>0?'var(--red)':'var(--green)')+'">'+fmtMoney(unpaid)+'</td>'
    +'<td class="num">'+esc(r.due_date||'-')+'</td>'
    +'<td><span class="tv-badge '+(st[0]||'')+'">'+esc(st[1])+'</span></td>'
    +'<td style="white-space:nowrap">'+(canEdit()?('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fee-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fee-del="'+esc(r.id)+'">删除</button>'):'')+'</td></tr>';
}
function renderFees(container){
  var k=$('#dfFeeKpis',container),grid=$('#dfFeeGrid',container);
  var rows=feeState.rows||[],sum=feeState.summary||[];
  var totR=0,totG=0;
  rows.forEach(function(r){totR+=Number(r.receivable_amount||0);totG+=Number(r.received_amount||0)});
  var totU=totR-totG;
  if(k)k.innerHTML='<span class="tv-wb-kpi"><span class="tv-muted">记录数</span><b>'+rows.length+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">应收合计</span><b>¥'+fmtMoney(totR)+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">实收合计</span><b style="color:var(--green)">¥'+fmtMoney(totG)+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">欠缴合计</span><b style="color:'+(totU>0?'var(--red)':'var(--green)')+'">¥'+fmtMoney(totU)+'</b></span>';
  if(!grid)return;
  if(feeState.loading){grid.innerHTML='<p class="tv-muted" style="padding:14px">正在加载分公司管理费…</p>';return}
  var h='';
  if(sum.length){
    h+='<div style="padding:6px 6px 0"><table class="tv-table tv-table-dense" style="margin-bottom:8px;border:1px solid var(--border)"><thead><tr><th class="tv-sticky-col">分公司汇总</th><th class="num">笔数</th><th class="num">应收合计</th><th class="num">实收合计</th><th class="num">欠缴合计</th></tr></thead><tbody>'
      +sum.map(function(s){return '<tr><td class="tv-sticky-col">'+fit(s.branch_name,{bold:true,maxW:200})+'</td><td class="num">'+esc(s.count||0)+'</td><td class="num">'+fmtMoney(s.receivable)+'</td><td class="num">'+fmtMoney(s.received)+'</td><td class="num" style="color:'+(Number(s.unpaid)>0?'var(--red)':'var(--green)')+'">'+fmtMoney(s.unpaid)+'</td></tr>'}).join('')
      +'</tbody></table></div>';
  }
  var tk='df_fee',spec={branch:{type:'text',get:function(r){return r.branch_name||''}},period:{type:'text',get:function(r){return r.period_label||''}},recv:{type:'num',get:function(r){return Number(r.receivable_amount||0)}},got:{type:'num',get:function(r){return Number(r.received_amount||0)}},unpaid:{type:'num',get:function(r){return Number(r.receivable_amount||0)-Number(r.received_amount||0)}},due:{type:'date',get:function(r){return r.due_date||''}},st:{type:'text',get:function(r){return (FEE_STATUS[r.status]&&FEE_STATUS[r.status][1])||''}}};
  var sRows=TV.tableSort?TV.tableSort.sort(rows,tk,spec,'due','desc'):rows;
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  h+='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('branch','分公司','tv-sticky-col')+th('period','期次')+th('recv','应收','num tv-col-sep')+th('got','实收','num')
    +th('unpaid','欠缴','num')+th('due','到期日','num','desc')+th('st','状态')+'<th>操作</th></tr></thead><tbody>';
  if(!sRows.length)h+='<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">还没有分公司管理费记录，可点上方新增。</td></tr>';
  else h+=sRows.map(feeRowHtml).join('');
  grid.innerHTML=h+'</tbody></table>';
}
async function loadFees(container){
  if(!canView())return;
  feeState.loading=true;renderFees(container);
  try{
    var res=await Promise.all([TV.api('GET','/api/branch-fees'),TV.api('GET','/api/branch-fees/summary').catch(function(){return []})]);
    feeState.rows=Array.isArray(res[0])?res[0]:[];
    feeState.summary=Array.isArray(res[1])?res[1]:[];
  }catch(e){
    var g=$('#dfFeeGrid',container);
    if(g)g.innerHTML='<p class="tv-error" style="padding:14px">分公司管理费加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    feeState.loading=false;return;
  }
  feeState.loading=false;renderFees(container);
}
function feeModal(container,fee){
  var isEdit=Boolean(fee&&fee.id),f=fee||{status:'unpaid',receivable_amount:0,received_amount:0};
  var opt=function(k,label){return '<option value="'+k+'"'+(f.status===k?' selected':'')+'>'+label+'</option>'};
  var html='<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">分公司名称</span><input class="tv-input" id="dfFeBranch" value="'+esc(f.branch_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">期次（如 2026-01）</span><input class="tv-input" id="dfFePeriod" value="'+esc(f.period_label||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">应收金额</span><input class="tv-input" id="dfFeRecv" type="number" step="0.01" value="'+esc(f.receivable_amount!=null?f.receivable_amount:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">实收金额</span><input class="tv-input" id="dfFeGot" type="number" step="0.01" value="'+esc(f.received_amount!=null?f.received_amount:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">到期日</span><input class="tv-input" id="dfFeDue" type="date" value="'+esc(f.due_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" id="dfFeStatus">'+opt('unpaid','未缴')+opt('partial','部分缴纳')+opt('paid','已缴清')+opt('waived','已豁免')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">计提规则</span><input class="tv-input" id="dfFeRule" value="'+esc(f.calc_rule||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" id="dfFeNote" value="'+esc(f.note||'')+'"></label></div>'
    +'<div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="dfFeSave">保存</button></div>';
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
function openBranchPanel(container){
  if(!canView()){container.innerHTML='<div class="tv-card tv-muted">权限不足，请联系管理员开通财务查看权限。</div>';return}
  container.innerHTML='<div class="tv-workbook">'
    +'<div class="tv-wb-bar"><b style="font-size:12.5px">分公司管理费</b>'
    +'<span class="tv-muted">计提、实收与欠缴在线跟踪</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dfFeeRefresh">刷新</button>'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dfFeeAdd"'+(canEdit()?'':' disabled')+'>+ 新增管理费</button></div>'
    +'<div class="tv-wb-kpis" id="dfFeeKpis"></div>'
    +'<div class="tv-wb-grid" id="dfFeeGrid"></div></div>';
  var add=$('#dfFeeAdd',container);if(add)add.onclick=function(){feeModal(container,null)};
  var rf=$('#dfFeeRefresh',container);if(rf)rf.onclick=function(){loadFees(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,function(){renderFees(container)}))return;
    var eb=t.closest('[data-fee-edit]');if(eb){var row=feeState.rows.filter(function(x){return Number(x.id)===Number(eb.getAttribute('data-fee-edit'))})[0];if(row)feeModal(container,row);return}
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
TV.deptFinance={bankPanel:function(c){openBankPanel(c)},branchPanel:function(c){openBranchPanel(c)}};
})();
`
