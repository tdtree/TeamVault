/**
 * 视图：部门业务板块（#/dept?id=部门编号）。
 * 按部门启用的插件动态渲染横向标签页，并拼装记忆抽屉、财务、证照与合同起草子模块。
 */
import { deptMemoryJs } from './dept-memory.js'
import { deptFinanceJs } from './dept-finance.js'
import { deptCertsGuideJs } from './dept-certs-guide.js'
import { deptCertsJs } from './dept-certs.js'
import { deptDrafterJs } from './dept-drafter.js'
import { deptOutputsJs } from './dept-outputs.js'
import { deptPrivateLedgerJs } from './dept-private-ledger.js'
import { deptDesignNasJs } from './dept-design-nas.js'
import { deptDesignKbJs } from './dept-design-kb.js'
import { deptDesignGanttJs } from './dept-design-gantt.js'
import { deptBoardTagsJs } from './dept-board-tags.js'

const deptCoreJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function ic(name,fb){try{return (typeof TV.icon==='function'&&TV.icon(name))||fb||''}catch(e){return fb||''}}
function fmtMoney(v){var n=Number(v||0);if(!isFinite(n))n=0;return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
var PLUGIN_LABEL={
  _report:'部门实时报表',
  deposits:'保证金追踪',project_tracking:'项目持续跟进',
  contracts:'合同与收款',invoices:'发票与账龄',bank_flows:'银行流水',branch_fees:'分公司管理费',
  quotes:'历史报价',aliases:'客户主体别名',contract_drafter:'合同起草',kb_docs:'知识库文档',nas_spaces:'NAS 空间',
  doc_templates:'Word 模板库',company_certs:'企业证照',registered_staff:'注册人员',employees:'员工档案',cert_packager:'证照打包',outputs:'部门成果库',private_ledger:'私账记账',
  design_standards:'规范查询',design_deliverables:'项目成果查询',design_vendors:'委外名录',design_issues:'技术问题库',design_schedule:'人员排期'
};
var PLUGIN_ICON={deposits:'shield',project_tracking:'layers',contracts:'file',invoices:'receipt',bank_flows:'bank',branch_fees:'briefcase',doc_templates:'file',contract_drafter:'edit',company_certs:'award',registered_staff:'users',employees:'id',cert_packager:'package',kb_docs:'book',nas_spaces:'folder',outputs:'layers',private_ledger:'lock',
  design_standards:'book',design_deliverables:'folder',design_vendors:'users',design_issues:'alert',design_schedule:'calendar'};
var dp={depts:[],dept:null,tab:'',loading:false};

function parseDeptTarget(){
  var h=String(location.hash||'');
  var m=/[?&]id=(\d+)/.exec(h);
  if(m)return {id:Number(m[1]),code:''};
  var cm=/#\/dept\/([^?#]+)/.exec(h);
  if(cm){var c=cm[1];try{c=decodeURIComponent(c)}catch(e){};return {id:0,code:c}}
  var sc=TV.state&&TV.state.deptCode?String(TV.state.deptCode):'';
  return {id:0,code:sc};
}
function findDept(target){
  if(target.id){for(var i=0;i<dp.depts.length;i++){if(Number(dp.depts[i].id)===target.id)return dp.depts[i]}}
  var code=String(target.code||'').trim().toLowerCase();
  if(code){for(var j=0;j<dp.depts.length;j++){if(String(dp.depts[j].code||'').trim().toLowerCase()===code)return dp.depts[j]}}
  return null;
}
function pluginLabel(p){return PLUGIN_LABEL[p]||p}
function quickCardHtml(plugin){
  if(plugin==='quotes'||plugin==='aliases'){
    return '<div class="tv-card" style="background:var(--card)"><b>'+esc(pluginLabel(plugin))+'</b>'
      +'<p class="tv-muted">历史报价与客户主体别名统一在台账页维护与查询，支持行内原地编辑。</p>'
      +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap"><a class="tv-btn tv-btn-primary" href="#/ledger">前往报价与到期台账</a>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dp-refresh="1">刷新</button></div></div>';
  }
  if(plugin==='kb_docs'||plugin==='nas_spaces'){
    return '<div class="tv-card" style="background:var(--card)"><b>'+esc(pluginLabel(plugin))+'</b>'
      +'<p class="tv-muted">资料文档与 NAS 挂载空间统一在资料与知识库页管理，智能检索会自动引用。</p>'
      +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap"><a class="tv-btn tv-btn-primary" href="#/kb">前往资料与知识库</a>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dp-refresh="1">刷新</button></div></div>';
  }
  if(plugin==='contracts'||plugin==='invoices'){
    return '<div class="tv-card" style="background:var(--card)"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
      +'<b>'+esc(pluginLabel(plugin))+'</b><span class="tv-muted">合同、收款节点与发票账龄概览</span><span style="flex:1"></span>'
      +'<a class="tv-btn tv-btn-primary" href="#/contracts">前往合同与收款</a>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dp-refresh="1">刷新</button></div>'
      +'<div id="dpContractPreview" class="tv-list" style="margin-top:8px"><p class="tv-muted">正在加载合同摘要…</p></div></div>';
  }
  return '<div class="tv-card" style="background:var(--card)"><b>'+esc(pluginLabel(plugin))+'</b><p class="tv-muted">该业务插件已启用。</p></div>';
}
async function loadContractPreview(container){
  var box=$('#dpContractPreview',container);if(!box)return;
  try{
    var res=await TV.api('GET','/api/contracts?limit=5');
    var list=Array.isArray(res)?res:((res&&(res.items||res.rows||res.contracts))||[]);
    if(!list.length){box.innerHTML='<div class="tv-muted">暂无合同记录。</div>';return}
    box.innerHTML=list.slice(0,5).map(function(c){
      var amount=c.contract_amount!=null?c.contract_amount:c.total_amount;
      return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">'
        +'<b>'+esc(c.contract_no||('合同 #'+c.id))+'</b><span>'+esc(c.customer_name||'')+'</span>'
        +'<span class="tv-muted">'+esc(c.project_name||'')+'</span><span style="flex:1"></span>'
        +'<span class="num">'+fmtMoney(amount)+'</span></div>';
    }).join('');
  }catch(e){box.innerHTML='<div class="tv-muted">合同摘要暂不可用：'+esc(e.message||'请稍后重试')+'</div>'}
}
function renderPanel(container){
  var panel=$('#dpPanel',container);if(!panel||!dp.dept)return;
  panel.ondblclick=null;
  panel.onclick=null;
  var plugin=dp.tab;
  if(!plugin){panel.innerHTML='<div class="tv-card tv-muted">该部门尚未启用任何业务插件，请联系管理员在设置页勾选。</div>';return}
  if(plugin==='_report'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept);return}
  if(plugin==='contracts'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept,'fin_contracts');return}
  if(plugin==='invoices'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept,'fin_details');return}
  if(plugin==='quotes'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept,'biz_ops');return}
  if(plugin==='deposits'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept,'fin_deposits');return}
  if(plugin==='project_tracking'&&TV.sectorReports&&TV.sectorReports.renderDeptPanel){TV.sectorReports.renderDeptPanel(panel,dp.dept,'proj_tracks');return}
  if(plugin==='bank_flows'&&TV.deptFinance&&TV.deptFinance.bankPanel){TV.deptFinance.bankPanel(panel,dp.dept);return}
  if(plugin==='branch_fees'&&TV.deptFinance&&TV.deptFinance.branchPanel){TV.deptFinance.branchPanel(panel,dp.dept);return}
  if((plugin==='company_certs'||plugin==='registered_staff'||plugin==='employees'||plugin==='cert_packager')&&TV.deptCerts&&TV.deptCerts.panel){TV.deptCerts.panel(plugin,panel,dp.dept);return}
  if((plugin==='doc_templates'||plugin==='contract_drafter')&&TV.deptDrafter&&TV.deptDrafter.panel){TV.deptDrafter.panel(plugin,panel,dp.dept);return}
  if(plugin==='outputs'&&TV.deptOutputs&&TV.deptOutputs.panel){TV.deptOutputs.panel(panel,dp.dept);return}
  if(plugin==='private_ledger'&&TV.deptPrivateLedger&&TV.deptPrivateLedger.panel){TV.deptPrivateLedger.panel(panel,dp.dept);return}
  if(plugin==='design_standards'&&TV.deptDesignNas&&TV.deptDesignNas.standardsPanel){TV.deptDesignNas.standardsPanel(panel,dp.dept);return}
  if(plugin==='design_deliverables'&&TV.deptDesignNas&&TV.deptDesignNas.deliverablesPanel){TV.deptDesignNas.deliverablesPanel(panel,dp.dept);return}
  if(plugin==='design_vendors'&&TV.deptDesignKb&&TV.deptDesignKb.vendorsPanel){TV.deptDesignKb.vendorsPanel(panel,dp.dept);return}
  if(plugin==='design_issues'&&TV.deptDesignKb&&TV.deptDesignKb.issuesPanel){TV.deptDesignKb.issuesPanel(panel,dp.dept);return}
  if(plugin==='design_schedule'&&TV.deptDesignGantt&&TV.deptDesignGantt.schedulePanel){TV.deptDesignGantt.schedulePanel(panel,dp.dept);return}
  panel.innerHTML=quickCardHtml(plugin);
  if(plugin==='contracts'||plugin==='invoices')loadContractPreview(panel);
}
function deptTabList(dept){
  var plugins=(dept&&Array.isArray(dept.enabledPlugins))?dept.enabledPlugins.slice():[];
  return ['_report'].concat(plugins);
}
function renderTabs(container){
  var tabs=$('#dpTabs',container);if(!tabs)return;
  var plugins=deptTabList(dp.dept);
  tabs.innerHTML=plugins.map(function(p){
    var active=p===dp.tab;
    return '<button type="button" class="tv-tab'+(active?' active':'')+'" data-dp-tab="'+esc(p)+'">'+esc(pluginLabel(p))+'</button>';
  }).join('')||'<span class="tv-muted" style="padding:8px">未启用插件</span>';
}
function renderHeader(root){
  var dept=dp.dept;
  var options=dp.depts.map(function(d){return '<option value="'+esc(d.id)+'"'+(dept&&Number(d.id)===Number(dept.id)?' selected':'')+'>'+esc(d.name||d.code)+'</option>'}).join('');
  root.innerHTML='<div class="tv-dept-topbar">'
    +'<div class="tv-dept-brand" title="'+esc(dept.description||dept.code||'')+'">'
    +'<span class="tv-dept-brand-ico">'+ic((dept&&dept.icon)||'building','部')+'</span>'
    +'<b>'+esc(dept.name||'部门板块')+'</b></div>'
    +'<div class="tv-dept-tabs-inline" id="dpTabs"></div>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dpSyncBtn" title="从知识库同步提取最新台账">同步提取</button>'
    +'<select class="tv-select" id="dpSwitch" title="切换部门" style="height:26px;padding:1px 6px;max-width:130px">'+options+'</select>'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dpMemoryBtn">'+ic('memory','记')+' 记忆</button>'
    +'</div>'
    +'<div id="dpPanel"></div>';
  renderTabs(root);
  var syncBtn=$('#dpSyncBtn',root);
  if(syncBtn)syncBtn.onclick=function(){
    if(TV.sectorReports&&TV.sectorReports.syncKb){
      syncBtn.disabled=true;
      TV.sectorReports.syncKb(dp.dept&&dp.dept.id).then(function(){
        syncBtn.disabled=false;renderPanel(root);
      }).catch(function(){syncBtn.disabled=false});
    }else TV.toast('同步组件暂不可用','warn');
  };
  var memBtn=$('#dpMemoryBtn',root);
  if(memBtn)memBtn.onclick=function(){
    if(TV.deptMemory&&typeof TV.deptMemory.open==='function')TV.deptMemory.open(dp.dept);
    else TV.toast('部门记忆组件暂不可用','warn');
  };
  var sw=$('#dpSwitch',root);
  if(sw)sw.onchange=function(){
    var id=Number(sw.value||0);
    if(!id)return;
    var pick=null;
    for(var k=0;k<dp.depts.length;k++){if(Number(dp.depts[k].id)===id){pick=dp.depts[k];break}}
    var code=pick&&pick.code?String(pick.code):String(id);
    var h='#/dept/'+encodeURIComponent(code);
    if(location.hash===h){loadDept(root)}else{location.hash=h}
  };
  root.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var tabBtn=t.closest('[data-dp-tab]');
    if(tabBtn){dp.tab=tabBtn.getAttribute('data-dp-tab')||'';renderTabs(root);renderPanel(root);return}
    if(t.closest('[data-dp-refresh]')){renderPanel(root)}
  };
  renderPanel(root);
}
async function loadDept(root){
  dp.loading=true;
  if(!dp.dept)root.innerHTML='<div class="tv-card tv-muted">正在加载部门板块…</div>';
  try{
    var res=await TV.api('GET','/api/departments');
    dp.depts=Array.isArray(res)?res:[];
    if(!dp.depts.length){
      root.innerHTML='<div class="tv-card tv-muted">还没有可访问的部门板块，请联系管理员在设置页配置部门与成员授权。</div>';
      dp.loading=false;return;
    }
    var target=parseDeptTarget();
    var hit=findDept(target)||dp.depts[0];
    var prev=dp.dept;
    var switched=!prev||Number(prev.id)!==Number(hit.id)||String(prev.code||'')!==String(hit.code||'');
    dp.dept=hit;
    var plugins=deptTabList(hit);
    if(switched||plugins.indexOf(dp.tab)<0)dp.tab=plugins[0]||'_report';
    dp.loading=false;
    renderHeader(root);
  }catch(e){
    dp.loading=false;
    root.innerHTML='<div class="tv-card tv-error">部门板块加载失败：'+esc(e.message||'请稍后重试')+'</div>';
  }
}
TV.registerView('dept',{render:function(root){return loadDept(root)}});
})();
`
export const deptViewJs = [deptMemoryJs, deptFinanceJs, deptCertsGuideJs, deptCertsJs, deptDrafterJs, deptOutputsJs, deptPrivateLedgerJs, deptDesignNasJs, deptDesignKbJs, deptDesignGanttJs, deptBoardTagsJs, deptCoreJs].join('\n')
