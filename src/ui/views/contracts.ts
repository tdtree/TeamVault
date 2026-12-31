/**
 * 视图 2：合同台账 4-Sheet 联动工作簿（#/contracts，仅财务权限可见）。
 * 顶部紧凑筛选栏 + 紧凑 KPI 条 + 中间高密度表格 + 底部 4 张工作表切换标签 + 右侧详情抽屉。
 */
import { contractsDetailJs } from './contracts-detail.js'
import { contractsSheetsJs } from './contracts-sheets.js'
import { contractsDrawerJs } from './contracts-drawer.js'
import { contractsEditJs } from './contracts-edit.js'

const contractsCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return TV.fmt.pad2(n)}
function money(v){return TV.fmt.money(v)}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}

var KEY_INV_UNPAID='invoiced'+'_unpaid';
var ctState={sheet:'summary',wb:{summary:[],milestones:[],invoices:[],payments:[],subcontracts:[],deposits:[],kpis:{}},details:{},msEdit:0,activeCid:0};

var CT_HTML='<div class="tv-workbook" id="ctWb">'
 +'<div class="tv-wb-bar">'
 +'<input class="tv-input" id="ctSearch" placeholder="搜索项目、客户、合同编号、分包单位…" style="min-width:190px;max-width:260px">'
 +'<input class="tv-input" id="ctEntity" placeholder="签约主体" style="width:110px">'
 +'<label class="tv-check"><input type="checkbox" id="ctOnlyOverdue">逾期节点</label>'
 +'<label class="tv-check"><input type="checkbox" id="ctOnlyInvUnpaid">已开票未回款</label>'
 +'<label class="tv-check"><input type="checkbox" id="ctHideExcl">隐藏仅展示合同</label>'
 +'<span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctPickBtn">导入发票</button>'
 +'<input type="file" id="ctFile" multiple hidden accept="image/*,.pdf,.txt,.csv,.xlsx,.xls">'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctNewSubBtn">+ 新增分包</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctNewDepBtn">+ 登记保证金</button>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="ctNewBtn">+ 新增合同</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctRefreshBtn">刷新</button>'
 +'<span class="tv-live-pill" id="ctLivePill"><span class="tv-live-dot"></span><span>实时</span></span>'
 +'</div>'
 +'<div class="tv-wb-kpis">'
 +'<span class="tv-wb-kpi"><span class="tv-muted">合同总额</span><b id="ctMTotal">¥0.00</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">累计已回款</span><b id="ctMPaid" style="color:var(--green)">¥0.00</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">未收余额</span><b id="ctMUnpaid" style="color:var(--amber)">¥0.00</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">已开票未回款</span><b id="ctMInvUnpaid" style="color:var(--red)">¥0.00</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">委外分包</span><b id="ctMSub">¥0.00</b></span>'
 +'</div>'
 +'<div class="tv-wb-grid" id="ctWbGrid"></div>'
 +'<div class="tv-wb-sheets" id="ctWbSheets">'
 +'<button type="button" class="tv-wb-tab active" data-ct-sheet="summary">合同总览</button>'
 +'<button type="button" class="tv-wb-tab" data-ct-sheet="projects">项目台账汇总</button>'
 +'<button type="button" class="tv-wb-tab" data-ct-sheet="milestones">收款与付款节点</button>'
 +'<button type="button" class="tv-wb-tab" data-ct-sheet="invoices">销项发票台账</button>'
 +'<button type="button" class="tv-wb-tab" data-ct-sheet="subcontracts">委外分包与成本</button>'
 +'<button type="button" class="tv-wb-tab" data-ct-sheet="deposits">保证金收退</button>'
 +'</div></div>';

function ctCollect(box){
  var out={};
  $$('input[data-k],select[data-k]',box).forEach(function(inp){out[inp.getAttribute('data-k')]=String(inp.value||'').trim()});
  return out;
}
function ctRenderKpis(){
  var k=(ctState.wb&&ctState.wb.kpis)||{};
  var set=function(id,v){var el=$(id);if(el)el.textContent=money(v)};
  set('#ctMTotal',k.contract_amount);
  set('#ctMPaid',k.paid_amount);
  set('#ctMUnpaid',k.unpaid_amount);
  set('#ctMInvUnpaid',k[KEY_INV_UNPAID]);
  set('#ctMSub',k.subcontract_amount);
}
function ctRenderSheet(){
  ctRenderKpis();
  $$('#ctWbSheets [data-ct-sheet]').forEach(function(b){
    b.classList.toggle('active',b.getAttribute('data-ct-sheet')===ctState.sheet);
  });
  var grid=$('#ctWbGrid');if(!grid)return;
  if(ctState.sheet==='projects')grid.innerHTML=ctSheetProjectsHtml();
  else if(ctState.sheet==='milestones')grid.innerHTML=ctSheet2Html();
  else if(ctState.sheet==='invoices')grid.innerHTML=ctSheet3Html();
  else if(ctState.sheet==='subcontracts')grid.innerHTML=ctSheet4Html();
  else if(ctState.sheet==='deposits')grid.innerHTML=ctSheetDepositsHtml();
  else grid.innerHTML=ctSheet1Html();
}
function ctRenderRows(){ctRenderSheet()}
async function ctLoadAll(){
  var qs=[];
  var s=$('#ctSearch')?String($('#ctSearch').value||'').trim():'';
  if(s)qs.push('search='+encodeURIComponent(s));
  if($('#ctOnlyOverdue')&&$('#ctOnlyOverdue').checked)qs.push('onlyOverdueMilestones=1');
  if($('#ctOnlyInvUnpaid')&&$('#ctOnlyInvUnpaid').checked)qs.push('onlyInvoicedUnpaid=1');
  var ent=$('#ctEntity')?String($('#ctEntity').value||'').trim():'';
  if(ent)qs.push('signingEntity='+encodeURIComponent(ent));
  qs.push('limit=300');
  try{
    var wb=await TV.api('GET','/api/contracts/workbook?'+qs.join('&'));
    ctState.wb=wb||{summary:[],milestones:[],invoices:[],payments:[],subcontracts:[],deposits:[],kpis:{}};
    var lv=$('#ctLivePill');if(lv){var nd=new Date();lv.innerHTML='<span class="tv-live-dot"></span><span>实时 · '+pad2(nd.getHours())+':'+pad2(nd.getMinutes())+':'+pad2(nd.getSeconds())+'</span>'}
  }catch(e){
    TV.toast((e&&e.message)||'加载合同工作簿失败','err');
  }
  ctRenderSheet();
}
async function ctReloadDetail(cid){
  await ctLoadAll();
  if(ctState.activeCid&&Number(ctState.activeCid)===Number(cid))ctOpenDrawer(cid);
}
function ctOpenNew(){
  var today=ctToday();
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
   +'<label class="tv-model-row"><span class="tv-muted">合同编号</span><input class="tv-input" data-k="contract_no" placeholder="如 HT-2026-001"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">客户名称</span><input class="tv-input" data-k="customer_name" placeholder="客户全称"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-k="project_name" placeholder="项目名称"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">签约主体</span><input class="tv-input" data-k="signing_entity" placeholder="如 总公司"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">合同总额</span><input class="tv-input" data-k="total_amount" placeholder="合同总额"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">签订日期</span><input class="tv-input" data-k="sign_date" type="date" value="'+today+'"></label>'
   +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-k="note" placeholder="可留空"></label>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctSaveNew">保存合同</button></div>';
  var content=TV.modal('新增合同',html);if(!content)return;
  var btn=content.querySelector('#ctSaveNew');if(!btn)return;
  btn.onclick=function(){
    var f=ctCollect(content);
    if(!f.customer_name||!f.project_name||!f.total_amount){TV.toast('请填写客户、项目与合同总额','warn');return}
    f.total_amount=Number(f.total_amount);
    btn.disabled=true;
    TV.api('POST','/api/contracts',f).then(function(){
      TV.toast('合同已保存','ok');TV.closeModal();ctLoadAll();
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
async function ctUploadFiles(fileList){
  var files=Array.prototype.slice.call(fileList||[]).filter(Boolean);
  if(!files.length)return;
  TV.toast('正在识别 '+files.length+' 份电子发票…');
  var made=0,failed=0;
  for(var i=0;i<files.length;i++){
    var fd=new FormData();
    fd.append('message','上传电子发票');
    fd.append('file',files[i],files[i].name||'invoice');
    try{var res=await TV.api('POST','/api/chat/send',fd);if(res&&res.draft)made++;else failed++}
    catch(e){failed++;TV.toast(e.message||'识别失败','err')}
  }
  if(made>0)TV.toast('已生成待确认草稿 '+made+' 份，请到首页核对后入库','ok');
  else if(failed>0)TV.toast('未生成草稿，请检查文件内容是否为发票','warn');
}
async function ctEnsureMe(){
  if(TV.state&&TV.state.me)return;
  try{var fresh=await TV.api('GET','/api/auth/me');if(TV.state&&fresh)TV.state.me=fresh}catch(e){}
}
async function ctRenderView(root){
  await ctEnsureMe();
  if(!can('can_view_finance')){
    root.innerHTML='<div class="tv-card"><b>权限不足，请联系管理员开通</b><p class="tv-muted">合同与收款台账仅对财务授权成员开放。</p></div>';
    return;
  }
  root.innerHTML=CT_HTML;
  var searchTimer=null;
  function bindFilter(id,evt){
    var el=$('#'+id);if(!el)return;
    el.addEventListener(evt,function(){
      if(evt==='input'){clearTimeout(searchTimer);searchTimer=setTimeout(ctLoadAll,260)}
      else ctLoadAll();
    });
  }
  bindFilter('ctSearch','input');bindFilter('ctEntity','input');
  bindFilter('ctOnlyOverdue','change');bindFilter('ctOnlyInvUnpaid','change');
  var heEl=$('#ctHideExcl');if(heEl)heEl.addEventListener('change',ctRenderSheet);
  var tabs=$('#ctWbSheets');
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-ct-sheet]'):null;
    if(b){ctState.sheet=b.getAttribute('data-ct-sheet')||'summary';ctRenderSheet()}
  };
  var grid=$('#ctWbGrid');
  if(grid)grid.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(t.closest('[data-preview-open]'))return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,ctRenderSheet))return;
    var msp=t.closest('[data-wb-mspaid]');
    if(msp){
      var mid=Number(msp.getAttribute('data-wb-mspaid'));
      TV.api('PUT','/api/contracts/milestones/'+mid,{status:'paid',paid_date:ctToday()}).then(function(){
        TV.toast('已标记为已收款','ok');ctLoadAll();
      }).catch(function(e){TV.toast(e.message||'更新失败','err')});return;
    }
    var mse=t.closest('[data-wb-msedit]');
    if(mse){
      var eid=Number(mse.getAttribute('data-wb-msedit'));
      var row=(ctState.wb.milestones||[]).filter(function(x){return Number(x.id)===eid})[0];
      if(row)ctMsQuickModal(row);return;
    }
    var cedit=t.closest('[data-wb-cedit]');
    if(cedit){
      var ceid=Number(cedit.getAttribute('data-wb-cedit'));
      var crow=(ctState.wb.summary||[]).filter(function(x){return Number(x.id)===ceid})[0];
      if(crow)ctEditContractModal(crow);return;
    }
    var cexcl=t.closest('[data-wb-cexcl]');
    if(cexcl){
      var xid=Number(cexcl.getAttribute('data-wb-cexcl')),xnext=Number(cexcl.getAttribute('data-wb-cexcl-next')||'0');
      TV.api('PUT','/api/contracts/'+xid,{exclude_from_finance:xnext}).then(function(){
        TV.toast(xnext?'已设为仅展示（不纳入财务核算）':'已恢复纳入财务核算','ok');ctLoadAll();
        if(Number(ctState.activeCid)===xid)ctOpenDrawer(xid);
      }).catch(function(e){TV.toast((e&&e.message)||'更新失败','err')});return;
    }
    var ie=t.closest('[data-wb-invedit]');
    if(ie){
      var ieid=Number(ie.getAttribute('data-wb-invedit'));
      var irow=(ctState.wb.invoices||[]).filter(function(x){return Number(x.id)===ieid})[0];
      if(irow)ctEditInvoiceModal(irow);return;
    }
    var invb=t.closest('[data-wb-invst]');
    if(invb){
      var iid=Number(invb.getAttribute('data-wb-inv')),next=invb.getAttribute('data-wb-invst'),w=next==='voided'?'作废':'红冲';
      TV.confirmDialog('发票'+w,'标记为「'+ctInvLabel(next)+'」后不计入已开票金额，且会留痕，确定吗？').then(function(yes){
        if(!yes)return;
        TV.api('POST','/api/invoices/'+iid+'/status',{status:next}).then(function(){TV.toast('发票已'+w,'ok');ctLoadAll()}).catch(function(e){TV.toast(e.message||'操作失败','err')});
      });return;
    }
    var se=t.closest('[data-wb-subedit]');
    if(se){
      var sid=Number(se.getAttribute('data-wb-subedit'));
      var sub=(ctState.wb.subcontracts||[]).filter(function(x){return Number(x.id)===sid})[0];
      if(sub)ctSubModal(sub);return;
    }
    var sd=t.closest('[data-wb-subdel]');
    if(sd){
      var did=Number(sd.getAttribute('data-wb-subdel'));
      TV.confirmDialog('删除委外分包','确定删除这条分包记录吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/subcontracts/'+did).then(function(){TV.toast('已删除','ok');ctLoadAll()}).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });return;
    }
    var drb=t.closest('[data-wb-depret]');
    if(drb){
      var drid=Number(drb.getAttribute('data-wb-depret'));
      var drow=(ctState.wb.deposits||[]).filter(function(x){return Number(x.id)===drid})[0];
      if(drow&&TV.sectorReports&&TV.sectorReports.openDepositReturnModal)TV.sectorReports.openDepositReturnModal(drow,ctLoadAll);return;
    }
    var deb=t.closest('[data-wb-depedit]');
    if(deb){
      var deid=Number(deb.getAttribute('data-wb-depedit'));
      var erow=(ctState.wb.deposits||[]).filter(function(x){return Number(x.id)===deid})[0];
      if(erow&&TV.sectorReports&&TV.sectorReports.openDepositModal)TV.sectorReports.openDepositModal(erow,ctLoadAll);return;
    }
    var rowEl=t.closest('[data-wb-cid]');
    if(rowEl)ctOpenDrawer(Number(rowEl.getAttribute('data-wb-cid')));
  };
  var newBtn=$('#ctNewBtn');if(newBtn)newBtn.onclick=ctOpenNew;
  var newSubBtn=$('#ctNewSubBtn');if(newSubBtn)newSubBtn.onclick=function(){ctSubModal(null)};
  var newDepBtn=$('#ctNewDepBtn');if(newDepBtn)newDepBtn.onclick=function(){if(TV.sectorReports&&TV.sectorReports.openDepositModal)TV.sectorReports.openDepositModal(null,ctLoadAll);else TV.toast('请前往业务板块报表登记保证金','warn')};
  var rfBtn=$('#ctRefreshBtn');if(rfBtn)rfBtn.onclick=ctLoadAll;
  var pickBtn=$('#ctPickBtn');if(pickBtn)pickBtn.onclick=function(){var inp=$('#ctFile');if(inp)inp.click()};
  var fileInp=$('#ctFile');if(fileInp)fileInp.onchange=function(){ctUploadFiles(fileInp.files);fileInp.value=''};
  var wb=$('#ctWb');
  if(wb){
    wb.addEventListener('dragover',function(ev){ev.preventDefault()});
    wb.addEventListener('drop',function(ev){
      ev.preventDefault();
      var fs=ev.dataTransfer&&ev.dataTransfer.files?Array.prototype.slice.call(ev.dataTransfer.files):[];
      if(fs.length)ctUploadFiles(fs);
    });
  }
  ctLoadAll();
}
`

const contractsBootJs = String.raw`
TV.registerView('contracts',{render:ctRenderView});
`

export const contractsViewJs = [contractsCoreJs, contractsDetailJs, contractsSheetsJs, contractsEditJs, contractsDrawerJs, contractsBootJs, '\n})();\n'].join('\n')
