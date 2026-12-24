/**
 * 视图 2：合同与收款（#/contracts，仅财务权限可见）。
 * 4 指标卡 + 筛选 + 双色进度条 + 展开三栏明细 + 拖入电子发票生成待确认草稿 + 导出对账 CSV。
 * 展开行明细的渲染与行内新增在 contracts-detail.ts，与本文件拼进同一个闭包。
 */
import { contractsDetailJs } from './contracts-detail.js'

const contractsCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return (n<10?'0':'')+n}
function money(v){var n=Number(v||0);if(!isFinite(n))n=0;var neg=n<0;n=Math.abs(n);var p=n.toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (neg?'-':'')+'¥'+p.join('.')}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}

var KEY_INV_UNPAID='invoiced'+'_unpaid';
var ctState={rows:[],details:{},expanded:{},overdue:{},msEdit:0};

var CT_HTML='<div class="tv-grid" style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));margin-bottom:10px">'
 +'<div class="tv-card"><div class="tv-muted">合同总额</div><b class="num" id="ctMTotal" style="font-size:20px">¥0.00</b></div>'
 +'<div class="tv-card"><div class="tv-muted">累计已回款</div><b class="num" id="ctMPaid" style="font-size:20px;color:var(--green)">¥0.00</b></div>'
 +'<div class="tv-card"><div class="tv-muted">待收尾款</div><b class="num" id="ctMUnpaid" style="font-size:20px;color:var(--amber)">¥0.00</b></div>'
 +'<div class="tv-card"><div class="tv-muted">已开票未回款</div><b class="num" id="ctMInvUnpaid" style="font-size:20px;color:var(--red)">¥0.00</b></div>'
 +'</div>'
 +'<div class="tv-card" style="margin-bottom:10px"><div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
 +'<input class="tv-input" id="ctSearch" placeholder="搜索合同编号、客户、项目…" style="flex:1;min-width:160px">'
 +'<input class="tv-input" id="ctEntity" placeholder="签约主体" style="width:140px">'
 +'<label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="ctOnlyOverdue"> 仅看逾期节点</label>'
 +'<label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="ctOnlyInvUnpaid"> 仅看已开票未回款</label>'
 +'<span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="ctNewBtn">+ 新增合同</button>'
 +'<a class="tv-btn tv-btn-ghost" href="/api/contracts/export.csv" download>导出对账 CSV</a>'
 +'</div></div>'
 +'<div class="tv-card" id="ctDropZone" style="margin-bottom:10px;border:1px dashed #93C5FD;text-align:center;padding:14px">'
 +'<span>'+((TV.icon&&TV.icon('upload',15))||'')+' 把多份电子发票拖到这里（或 <button type="button" class="tv-btn tv-btn-ghost" id="ctPickBtn">选择文件</button>），自动识别并生成待确认草稿，不会直接入账</span>'
 +'<input type="file" id="ctFile" multiple hidden accept="image/*,.pdf,.txt,.csv,.xlsx,.xls"></div>'
 +'<div class="tv-card" style="overflow-x:auto"><table class="tv-table" id="ctTable"><thead><tr>'
 +'<th>合同编号</th><th>客户</th><th>项目</th><th>签约主体</th><th>合同总额</th><th>已开票</th><th>已回款</th><th>未收尾款</th><th>进度</th><th>操作</th>'
 +'</tr></thead><tbody id="ctBody"></tbody></table></div>';

function ctBar(paidPct,invPct){
  var p=Math.max(0,Math.min(100,Number(paidPct)||0));
  var i=Math.max(0,Math.min(100,Number(invPct)||0));
  return '<div class="tv-progress" style="position:relative;height:8px;background:#E5E7EB;border-radius:4px;overflow:hidden">'
   +'<div class="invoiced" style="position:absolute;left:0;top:0;bottom:0;width:'+i+'%;background:#93C5FD"></div>'
   +'<div class="paid" style="position:absolute;left:0;top:0;bottom:0;width:'+p+'%;background:#1D4ED8"></div></div>'
   +'<div class="tv-muted">已收 '+p+'% · 已开票 '+i+'%</div>';
}
function ctRowHtml(c){
  var open=Boolean(ctState.expanded[c.id]);
  var overdueMs=Number(c.overdue_milestone_count)||0;
  var oldest=Number(c.oldest_invoice_days)||0;
  var overdueInv=ctState.overdue&&ctState.overdue[Number(c.id)]!==undefined?Number(ctState.overdue[Number(c.id)]):(oldest>=60?oldest:0);
  var html='<tr data-cid="'+esc(c.id)+'">';
  html+='<td>'+esc(c.contract_no||('#'+c.id))+'</td>';
  html+='<td>'+esc(c.customer_name||'')+(overdueMs>0?(' <span class="tv-badge red">逾期节点 '+overdueMs+'</span>'):'')+(overdueInv>0?(' <span class="tv-badge red">开票超期 '+overdueInv+' 天</span>'):'')+'</td>';
  html+='<td>'+esc(c.project_name||'')+'</td>';
  html+='<td>'+esc(c.signing_entity||'-')+'</td>';
  html+='<td>'+money(c.total_amount)+'</td>';
  html+='<td>'+money(c.invoiced_amount)+'</td>';
  html+='<td>'+money(c.paid_amount)+'</td>';
  html+='<td>'+money(c.unpaid_amount)+'</td>';
  html+='<td style="min-width:140px">'+ctBar(c.paid_percent,c.invoiced_percent)+'</td>';
  html+='<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost" data-detail="'+esc(c.id)+'">'+(open?'收起':'展开')+'</button>'
    +(c.source_ref?(' <a class="tv-btn tv-btn-ghost" href="/api/files/preview?source_ref='+encodeURIComponent(c.source_ref)+'" target="_blank" rel="noopener">查看原件</a>'):'')+'</td>';
  html+='</tr>';
  if(open){
    var d=ctState.details[c.id];
    html+='<tr><td colspan="10" style="background:#F8FAFC"><div data-detail-box="'+esc(c.id)+'">'+(d?ctDetailHtml(c.id,d):'<p class="tv-muted">正在加载合同明细…</p>')+'</div></td></tr>';
  }
  return html;
}
function ctRenderRows(){
  var body=$('#ctBody');if(!body)return;
  var rows=ctState.rows||[];
  if(!rows.length){body.innerHTML='<tr><td colspan="10" class="tv-muted">还没有符合条件的合同记录。点「+ 新增合同」录入第一份，或在首页用一句话记账。</td></tr>';return}
  body.innerHTML=rows.map(ctRowHtml).join('');
  Object.keys(ctState.expanded||{}).forEach(function(k){
    if(!ctState.expanded[k])return;
    var cid=Number(k);
    var box=$('[data-detail-box="'+cid+'"]');
    var d=ctState.details[cid];
    if(box&&d){box.innerHTML=ctDetailHtml(cid,d);ctWireDetail(box,cid)}
  });
}
async function ctLoadSummary(){
  try{
    var sum=await TV.api('GET','/api/finance/summary?groupBy=none');
    var row=(sum&&sum.rows&&sum.rows[0])||{};
    var el1=$('#ctMTotal');if(el1)el1.textContent=money(row.contract_amount);
    var el2=$('#ctMPaid');if(el2)el2.textContent=money(row.paid_amount);
    var el3=$('#ctMUnpaid');if(el3)el3.textContent=money(row.unpaid_amount);
    var el4=$('#ctMInvUnpaid');if(el4)el4.textContent=money(row[KEY_INV_UNPAID]);
  }catch(e){}
}
async function ctLoadRows(){
  var qs=[];
  var s=$('#ctSearch')?String($('#ctSearch').value||'').trim():'';
  if(s)qs.push('search='+encodeURIComponent(s));
  if($('#ctOnlyOverdue')&&$('#ctOnlyOverdue').checked)qs.push('onlyOverdueMilestones=1');
  if($('#ctOnlyInvUnpaid')&&$('#ctOnlyInvUnpaid').checked)qs.push('onlyInvoicedUnpaid=1');
  var ent=$('#ctEntity')?String($('#ctEntity').value||'').trim():'';
  if(ent)qs.push('signingEntity='+encodeURIComponent(ent));
  qs.push('limit=300');
  var rows=await TV.api('GET','/api/contracts?'+qs.join('&'));
  ctState.rows=rows||[];
}
async function ctLoadOverdue(){
  try{
    var res=await TV.api('GET','/api/finance/overdue');
    var set={};
    ((res&&res.contracts)||[]).forEach(function(r){set[Number(r.id)]=Number(r.oldest_invoice_days)||0});
    ctState.overdue=set;
  }catch(e){ctState.overdue={}}
}
async function ctLoadAll(){
  try{await Promise.all([ctLoadSummary(),ctLoadRows(),ctLoadOverdue()])}
  catch(e){TV.toast(e.message||'加载合同失败','err')}
  ctRenderRows();
}
async function ctReloadDetail(cid){
  try{ctState.details[cid]=await TV.api('GET','/api/contracts/'+cid+'/details')}catch(e){delete ctState.details[cid]}
  try{await Promise.all([ctLoadSummary(),ctLoadRows(),ctLoadOverdue()])}catch(e){}
  ctRenderRows();
}
function ctToggleDetail(cid){
  var exp=ctState.expanded;
  if(exp[cid]){delete exp[cid];ctRenderRows();return}
  exp[cid]=true;
  ctRenderRows();
  if(!ctState.details[cid]){
    TV.api('GET','/api/contracts/'+cid+'/details').then(function(d){
      ctState.details[cid]=d;
      var box=$('[data-detail-box="'+cid+'"]');
      if(box){box.innerHTML=ctDetailHtml(cid,d);ctWireDetail(box,cid)}
    }).catch(function(e){TV.toast(e.message||'明细加载失败','err')});
  }
}
function ctOpenNew(){
  var today=ctToday();
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">合同编号</span><input class="tv-input" data-k="contract_no" placeholder="如 HT-2026-001"></label>'
   +'<label class="tv-row"><span class="tv-muted">客户名称</span><input class="tv-input" data-k="customer_name" placeholder="客户全称"></label>'
   +'<label class="tv-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-k="project_name" placeholder="项目名称"></label>'
   +'<label class="tv-row"><span class="tv-muted">签约主体</span><input class="tv-input" data-k="signing_entity" placeholder="如 总公司"></label>'
   +'<label class="tv-row"><span class="tv-muted">合同总额</span><input class="tv-input" data-k="total_amount" placeholder="合同总额"></label>'
   +'<label class="tv-row"><span class="tv-muted">签订日期</span><input class="tv-input" data-k="sign_date" type="date" value="'+today+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">备注</span><input class="tv-input" data-k="note" placeholder="可留空"></label>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctSaveNew">保存合同</button></div>';
  var content=TV.modal('新增合同',html);
  if(!content)return;
  var btn=content.querySelector('#ctSaveNew');
  if(btn)btn.onclick=function(){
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
  var made=0;var failed=0;
  for(var i=0;i<files.length;i++){
    var fd=new FormData();
    fd.append('message','上传电子发票');
    fd.append('file',files[i],files[i].name||'invoice');
    try{
      var res=await TV.api('POST','/api/chat/send',fd);
      if(res&&res.draft)made++;else failed++;
    }catch(e){failed++;TV.toast(e.message||'识别失败','err')}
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
      if(evt==='input'){clearTimeout(searchTimer);searchTimer=setTimeout(ctLoadAll,300)}
      else ctLoadAll();
    });
  }
  bindFilter('ctSearch','input');
  bindFilter('ctEntity','input');
  bindFilter('ctOnlyOverdue','change');
  bindFilter('ctOnlyInvUnpaid','change');
  var body=$('#ctBody');
  if(body)body.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-detail]'):null;
    if(b)ctToggleDetail(Number(b.getAttribute('data-detail')));
  };
  var newBtn=$('#ctNewBtn');if(newBtn)newBtn.onclick=ctOpenNew;
  var pickBtn=$('#ctPickBtn');
  if(pickBtn)pickBtn.onclick=function(){var inp=$('#ctFile');if(inp)inp.click()};
  var fileInp=$('#ctFile');
  if(fileInp)fileInp.onchange=function(){ctUploadFiles(fileInp.files);fileInp.value=''};
  var drop=$('#ctDropZone');
  if(drop){
    ['dragenter','dragover'].forEach(function(name){drop.addEventListener(name,function(ev){ev.preventDefault();drop.style.background='#EEF4FF'})});
    ['dragleave','dragend'].forEach(function(name){drop.addEventListener(name,function(){drop.style.background=''})});
    drop.addEventListener('drop',function(ev){
      ev.preventDefault();drop.style.background='';
      var files=ev.dataTransfer&&ev.dataTransfer.files?Array.prototype.slice.call(ev.dataTransfer.files):[];
      ctUploadFiles(files);
    });
  }
  ctLoadAll();
}

`

const contractsBootJs = String.raw`
TV.registerView('contracts',{render:ctRenderView});
`

export const contractsViewJs = [contractsCoreJs, contractsDetailJs, contractsBootJs, '\n})();\n'].join('\n')
