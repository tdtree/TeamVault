/**
 * 视图：AI 自适应规划报表与内置业务板块实时报表中心（#/reports）。
 * 主屏优先呈现大模型自主规划的《决策简报》与动态报表，底部切换条兼容内置财务/项目台账；
 * 支持 12 秒轻量版本戳刷新、在线纠偏锁定、Skills 挂载迭代与调用观测。
 */
import { reportsFinanceJs } from './reports-finance.js'
import { reportsFinanceSubJs } from './reports-finance-sub.js'
import { reportsProjectsJs } from './reports-projects.js'
import { reportsDrawerJs } from './reports-drawer.js'
import { reportsModalsJs } from './reports-modals.js'
import { reportsAiJs } from './reports-ai.js'
import { reportsAiDrawerJs } from './reports-ai-drawer.js'
import { reportsSkillsJs } from './reports-skills.js'

const reportsCoreJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function $(s, r){ return (r || document).querySelector(s); }
function $$(s, r){ return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
var KEY_INV_UNPAID = 'invoiced' + '_unpaid';
function rpToday(){ var d = new Date(); function p(x){ return (x<10?'0':'')+x; } return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate()); }
function rpNowClock(){ var d = new Date(); function p(x){ return (x<10?'0':'')+x; } return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()); }
function rpMoney(v){ var n = Number(v||0); if(!isFinite(n)) n = 0; var neg = n<0; n = Math.abs(n); var p = n.toFixed(2).split('.'); p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g,','); return (neg?'-':'')+'¥'+p.join('.'); }
function rpCompactMoney(v){ var n = Math.abs(Number(v||0)); return n >= 10000 ? (Math.round(n/100)/100)+'万' : Math.round(n)+'元'; }

var rpState = {
  hub: null, aiHub: null, tab: 'ai_briefing', finSub: 'milestones', deptId: 0, filter: '', search: '',
  activePid: 0, activeCid: 0, activeAiRowId: 0, loading: false, timer: null, verTimer: null,
  lastVersion: '', verOk: false, container: null, allowedTabs: null, singleSheet: false, lastAt: ''
};
var RP_TAB_META = [
  ['dept_overview', '部门总览', false],
  ['fin_contracts', '财务·合同', true],
  ['fin_details', '财务·节点票据', true],
  ['fin_deposits', '财务·保证金', true],
  ['proj_tracks', '项目·跟进', false],
  ['proj_changes', '项目·变更', false],
  ['proj_staffing', '项目·分包人员', false],
  ['biz_ops', '历史报价', false]
];
function rpCanFinance(){
  if(rpState.hub && rpState.hub.permissions && rpState.hub.permissions.canViewFinance !== undefined) return Boolean(rpState.hub.permissions.canViewFinance);
  return Boolean(TV.can && TV.can('can_view_finance'));
}
function rpCanAdmin(){ return Boolean(TV.can && TV.can('is_admin')); }
function rpCanEdit(){ return Boolean(TV.can && (TV.can('is_admin') || TV.can('can_edit_ledger'))); }
function rpIsAiTab(t){ return t === 'ai_briefing' || String(t || '').indexOf('ai:') === 0; }
function rpFindAiBoard(t){
  if(String(t||'').indexOf('ai:')!==0) return null;
  var bid = Number(String(t).slice(3));
  return ((rpState.aiHub && rpState.aiHub.boards) || []).filter(function(b){ return Number(b.id) === bid; })[0] || null;
}
function rpVisibleBuiltinTabs(){
  var canFin = rpCanFinance(), list = RP_TAB_META.filter(function(t){ return !t[2] || canFin; });
  if(Array.isArray(rpState.allowedTabs) && rpState.allowedTabs.length){
    var f = list.filter(function(t){ return rpState.allowedTabs.indexOf(t[0]) >= 0; });
    if(f.length) return f;
  }
  return list;
}
function rpDeptTabsFor(dept){
  var code = String((dept && dept.code) || '').toLowerCase(), plugins = (dept && Array.isArray(dept.enabledPlugins)) ? dept.enabledPlugins : [];
  if(code.indexOf('fin') >= 0 || plugins.indexOf('contracts') >= 0 || plugins.indexOf('invoices') >= 0) return ['fin_contracts', 'fin_details', 'fin_deposits'];
  if(code.indexOf('design') >= 0 || code.indexOf('eng') >= 0 || code.indexOf('proj') >= 0 || plugins.indexOf('design_schedule') >= 0) return ['proj_tracks', 'proj_changes', 'proj_staffing'];
  if(code.indexOf('biz') >= 0 || code.indexOf('business') >= 0 || code.indexOf('sale') >= 0 || code.indexOf('quote') >= 0) return ['biz_ops', 'proj_tracks'];
  if(code.indexOf('admin') >= 0 || code.indexOf('cert') >= 0 || code.indexOf('hr') >= 0) return ['biz_ops'];
  return ['proj_tracks', 'proj_changes', 'proj_staffing', 'biz_ops'];
}
function rpStopTimers(){ if(rpState.timer){ clearInterval(rpState.timer); rpState.timer=null; } if(rpState.verTimer){ clearInterval(rpState.verTimer); rpState.verTimer=null; } }
function rpCheckVersion(){
  if(document.hidden) return;
  if(!rpState.container || !document.body.contains(rpState.container)){ rpStopTimers(); return; }
  TV.api('GET', '/api/reports/version').then(function(res){
    var ver = String((res && (res.version != null ? res.version : res.ver)) || '');
    if(!ver) return;
    rpState.verOk = true;
    if(!rpState.lastVersion){ rpState.lastVersion = ver; return; }
    if(ver !== rpState.lastVersion){ rpState.lastVersion = ver; rpLoadData(rpState.container, true); }
    else{ rpState.lastAt = rpNowClock(); var lv = $('#rpLivePill', rpState.container); if(lv) lv.innerHTML = '<span class="tv-live-dot"></span><span>实时 · ' + esc(rpState.lastAt) + '</span>'; }
  }).catch(function(){});
}
function rpStartTimers(){
  rpStopTimers(); rpState.verOk = false;
  rpState.verTimer = setInterval(rpCheckVersion, 12000);
  rpState.timer = setInterval(function(){ if(!document.hidden && rpState.container && document.body.contains(rpState.container) && !rpState.verOk) rpLoadData(rpState.container, true); }, 30000);
}
function rpRenderSheetsBar(root){
  if(rpState.singleSheet) return;
  var bar = $('#rpSheets', root); if(!bar) return;
  var aiBoards = (!rpState.allowedTabs && rpState.aiHub && Array.isArray(rpState.aiHub.boards)) ? rpState.aiHub.boards : [];
  var builtin = rpVisibleBuiltinTabs();
  if(!rpState.allowedTabs){
    if(String(rpState.tab).indexOf('ai:') === 0 && !rpFindAiBoard(rpState.tab)) rpState.tab = 'ai_briefing';
  }else if(!builtin.some(function(t){ return t[0] === rpState.tab; })){
    rpState.tab = (builtin[0] && builtin[0][0]) || 'proj_tracks';
  }
  var h = '';
  if(!rpState.allowedTabs){
    h += '<button type="button" class="tv-wb-tab' + (rpState.tab === 'ai_briefing' ? ' active' : '') + '" data-rp-tab="ai_briefing">AI 决策简报</button>';
    aiBoards.forEach(function(b){
      var key = 'ai:' + b.id;
      h += '<button type="button" class="tv-wb-tab' + (rpState.tab === key ? ' active' : '') + '" data-rp-tab="' + esc(key) + '" title="' + esc(b.sector_group || '') + '">' + esc(b.name) + '</button>';
    });
    h += '<span style="border-left:1px solid var(--border-strong);margin:4px 4px;flex:0 0 auto"></span>';
  }
  h += builtin.map(function(t){
    return '<button type="button" class="tv-wb-tab' + (rpState.tab === t[0] ? ' active' : '') + '" data-rp-tab="' + esc(t[0]) + '">' + esc(t[1]) + '</button>';
  }).join('');
  bar.innerHTML = h;
}
function rpRenderActionButtons(root){
  var slot = $('#rpCtxActs', root); if(!slot) return;
  var h = '';
  if(rpState.tab === 'fin_deposits') h += '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpNewDepBtn">+ 登记保证金</button>';
  else if(rpState.tab === 'proj_tracks') h += '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpNewProjBtn">+ 新建项目跟进</button>';
  else if(rpState.tab === 'proj_changes') h += '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpNewChgBtn">+ 记录变更</button>';
  slot.innerHTML = h;
  var nd = $('#rpNewDepBtn', slot); if(nd) nd.onclick = function(){ rpOpenDepositModal(null, function(){ rpLoadData(root, true); }); };
  var np = $('#rpNewProjBtn', slot); if(np) np.onclick = function(){ rpOpenProjectModal(null, function(){ rpLoadData(root, true); }); };
  var nc = $('#rpNewChgBtn', slot); if(nc) nc.onclick = function(){ rpOpenChangeModal(null, function(){ rpLoadData(root, true); }); };
}
function rpRenderBody(root){
  rpRenderSheetsBar(root);
  rpRenderActionButtons(root);
  var live = $('#rpLivePill', root);
  if(live) live.innerHTML = '<span class="tv-live-dot"></span><span>实时 · ' + esc(rpState.lastAt || rpNowClock()) + '</span>';
  var kpis = $('#rpKpis', root), grid = $('#rpGrid', root);
  if(!grid) return;
  if(rpState.loading && !rpState.hub && !rpState.aiHub){ grid.innerHTML = '<p class="tv-muted" style="padding:16px">正在加载实时业务报表…</p>'; return; }
  if(rpState.tab === 'ai_briefing'){
    if(kpis) kpis.innerHTML = rpAiBriefingKpisHtml(rpState.aiHub);
    grid.innerHTML = rpAiBriefingHtml(rpState.aiHub); return;
  }
  var aiBoard = rpFindAiBoard(rpState.tab);
  if(aiBoard){
    if(kpis) kpis.innerHTML = rpAiBoardKpisHtml(aiBoard, rpState.filter);
    grid.innerHTML = rpAiBoardHtml(aiBoard, rpState.filter, rpState.activeAiRowId); return;
  }
  var hub = rpState.hub || { departments:[], finance:{ contracts:[], deposits:[], milestones:[], invoices:[], subcontracts:[] }, projects:{ items:[], changes:[], staffing:[] }, business:{ quotes:[] }, adminOps:{ certs:[], staff:[] } };
  if(rpState.tab === 'dept_overview'){
    if(kpis) kpis.innerHTML = rpDeptOverviewKpisHtml(hub);
    grid.innerHTML = rpDeptOverviewHtml(hub); return;
  }
  if(rpState.tab === 'fin_details'){
    if(kpis) kpis.innerHTML = rpFinDetailKpisHtml(hub, rpState.finSub);
    grid.innerHTML = rpFinDetailsHtml(hub, rpState.finSub); return;
  }
  var isFin = rpState.tab === 'fin_contracts' || rpState.tab === 'fin_deposits';
  if(kpis) kpis.innerHTML = isFin ? rpFinKpisHtml(hub, rpState.filter, rpState.tab) : rpProjKpisHtml(hub, rpState.filter, rpState.tab);
  if(rpState.tab === 'fin_contracts') grid.innerHTML = rpFinContractsHtml(hub.finance && hub.finance.contracts, rpState.filter, rpState.activeCid, hub.finance && hub.finance.deposits);
  else if(rpState.tab === 'fin_deposits') grid.innerHTML = rpFinDepositsHtml(hub.finance && hub.finance.deposits, rpState.filter, rpCanEdit() || rpCanFinance());
  else if(rpState.tab === 'proj_changes') grid.innerHTML = rpProjChangesHtml(hub.projects && hub.projects.changes);
  else if(rpState.tab === 'proj_staffing') grid.innerHTML = rpProjStaffingHtml(hub.projects && hub.projects.staffing, rpState.filter);
  else if(rpState.tab === 'biz_ops') grid.innerHTML = rpBizOpsHtml(hub, rpState.filter);
  else grid.innerHTML = rpProjTracksHtml(rpGetTracks(hub), rpState.filter, rpState.activePid);
}
async function rpLoadData(root, silent){
  if(!root) return;
  if(!silent){ rpState.loading = true; rpRenderBody(root); }
  var qs = [];
  if(rpState.deptId) qs.push('deptId=' + rpState.deptId);
  if(rpState.search) qs.push('search=' + encodeURIComponent(rpState.search));
  var qStr = qs.length ? ('?' + qs.join('&')) : '';
  try{
    var pair = await Promise.all([
      TV.api('GET', '/api/reports/hub' + qStr),
      TV.api('GET', '/api/ai-reports/hub' + qStr).catch(function(){ return null; })
    ]);
    rpState.hub = pair[0] || {};
    if(pair[1]) rpState.aiHub = pair[1];
    if(pair[0] && pair[0].version != null) rpState.lastVersion = String(pair[0].version);
    rpState.lastAt = rpNowClock();
  }catch(e){
    if(!silent){ var g = $('#rpGrid', root); if(g) g.innerHTML = '<p class="tv-error" style="padding:16px">报表加载失败：' + esc((e && e.message) || '请检查后端服务状态') + '</p>'; }
  }
  rpState.loading = false;
  rpRenderBody(root);
}
function rpRunAiPipeline(mode, extra, root){
  var payload = Object.assign({ mode: mode || 'full' }, extra || {});
  var btn = $('#rpAiGoBtn', root);
  if(btn){ btn.disabled = true; btn.textContent = '规划执行中…'; }
  return TV.api('POST', '/api/ai-reports/run', payload).then(function(r){
    if(btn){ btn.disabled = false; btn.textContent = 'AI 规划生成'; }
    if(r && r.status === 'skipped_no_llm'){ TV.toast(r.error || '请先在设置页配置在线大模型', 'warn'); }
    else if(r && r.status === 'failed'){ TV.toast('AI 执行失败：' + (r.error || '请查看调用观测'), 'err'); }
    else{
      var s = (r && r.stats) || {};
      TV.toast('完成：规划表 ' + (s.boardsCreated||0) + ' 新 / ' + (s.boardsUpdated||0) + ' 更，抽取 ' + (s.upsertedRows||0) + ' 行，缓存命中 ' + (s.cachedDocs||0) + ' 篇', 'ok');
    }
    rpLoadData(root, true); return r;
  }).catch(function(e){
    if(btn){ btn.disabled = false; btn.textContent = 'AI 规划生成'; }
    TV.toast((e && e.message) || 'AI 编排失败', 'err');
  });
}
function rpSyncKb(deptId){
  var body = deptId ? { departmentId:Number(deptId) } : {};
  return TV.api('POST', '/api/reports/sync-kb', body).then(function(r){
    var msg = r && r.scannedDocs != null ? ('已扫描 ' + r.scannedDocs + ' 篇：项目 ' + (r.syncedProjects||0) + '，变更 ' + (r.syncedChanges||0) + '，新草稿 ' + (r.createdDrafts||0)) : '已完成知识库提取同步';
    TV.toast(msg, 'ok'); return r;
  }).catch(function(e){ TV.toast((e && e.message) || '同步提取失败', 'err'); throw e; });
}
function rpMount(root, opts){
  opts = opts || {};
  rpState.container = root;
  rpState.deptId = Number(opts.deptId || 0);
  rpState.allowedTabs = Array.isArray(opts.allowedTabs) ? opts.allowedTabs : null;
  rpState.singleSheet = Boolean(opts.singleSheet && rpState.allowedTabs && rpState.allowedTabs.length === 1);
  rpState.filter = ''; rpState.search = ''; rpState.lastVersion = '';
  rpState.finSub = opts.defaultFinSub || 'milestones';
  if(opts.defaultTab) rpState.tab = opts.defaultTab;
  else if(rpState.allowedTabs && rpState.allowedTabs.length) rpState.tab = rpState.allowedTabs[0];
  else rpState.tab = 'ai_briefing';
  var isAdm = rpCanAdmin();
  var aiBar = opts.embed ? '' : (
    (isAdm ? '<input class="tv-input" id="rpAiPrompt" placeholder="告诉 AI 想规划什么报表（留空全自动发现）" style="min-width:210px;max-width:300px;height:26px"><button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpAiGoBtn">AI 规划生成</button>' : '')
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpAiSkillBtn">' + (isAdm ? '技能与纠偏' : '查看技能') + '</button>'
    + (isAdm ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpAiTelBtn">调用观测</button>' : '')
  );
  root.innerHTML = '<div class="tv-workbook" id="rpWb"><div class="tv-wb-bar">'
    + '<input class="tv-input" id="rpSearch" placeholder="检索…" style="min-width:110px;max-width:150px;height:26px">'
    + aiBar + '<span id="rpCtxActs" style="display:inline-flex;gap:5px"></span><span style="flex:1"></span>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpRefreshBtn" title="扫描或上传资料后自动同步提取台账，点击可立即刷新">刷新</button>'
    + '<span class="tv-live-pill" id="rpLivePill" title="扫描或上传资料后自动同步提取台账"><span class="tv-live-dot"></span><span>实时 · --:--:--</span></span></div>'
    + '<div class="tv-wb-kpis" id="rpKpis"></div><div class="tv-wb-grid" id="rpGrid"></div>'
    + (rpState.singleSheet ? '' : '<div class="tv-wb-sheets" id="rpSheets"></div>')
    + '</div>';
  var si = $('#rpSearch', root), timer = null;
  if(si) si.oninput = function(){ clearTimeout(timer); timer = setTimeout(function(){ rpState.search = String(si.value||'').trim(); rpLoadData(root); }, 260); };
  var go = $('#rpAiGoBtn', root);
  if(go) go.onclick = function(){
    var inp = $('#rpAiPrompt', root), txt = inp ? String(inp.value || '').trim() : '';
    rpRunAiPipeline(txt ? 'ask_board' : 'full', txt ? { instruction: txt } : {}, root).then(function(r){
      if(inp && r && r.status === 'done') inp.value = '';
      if(r && r.boards && r.boards.length && txt) rpState.tab = 'ai:' + r.boards[0].id;
      rpRenderBody(root);
    });
  };
  var sk = $('#rpAiSkillBtn', root); if(sk) sk.onclick = function(){ rpOpenSkillsCenter('skills', function(){ rpLoadData(root, true); }); };
  var tl = $('#rpAiTelBtn', root); if(tl) tl.onclick = rpOpenTelemetryModal;
  var rf = $('#rpRefreshBtn', root); if(rf) rf.onclick = function(){ rpLoadData(root); };
  root.onclick = function(ev){
    var t = ev.target; if(!t || !t.closest || t.closest('[data-preview-open]')) return;
    if(TV.tableSort && TV.tableSort.handleClick(ev, function(){ rpRenderBody(root); })) return;
    var rRun = t.closest('[data-rp-ai-run]'); if(rRun){ if(rpCanAdmin()) rpRunAiPipeline(rRun.getAttribute('data-rp-ai-run'), {}, root); return; }
    var rSk = t.closest('[data-rp-open-skills]'); if(rSk){ rpOpenSkillsCenter(rSk.getAttribute('data-rp-open-skills'), function(){ rpLoadData(root, true); }); return; }
    var bRun = t.closest('[data-rp-aiboard-run]'); if(bRun){ if(rpCanAdmin()) rpRunAiPipeline('extract', { boardId:Number(bRun.getAttribute('data-rp-aiboard-run')), forceExtract:true }, root); return; }
    var bEd = t.closest('[data-rp-aiboard-edit]');
    if(bEd){ if(!rpCanAdmin()) return; var brd = rpFindAiBoard('ai:' + bEd.getAttribute('data-rp-aiboard-edit')); TV.api('GET', '/api/ai-reports/skills').then(function(sks){ rpOpenAiBoardEditModal(brd, sks, function(flag){ if(flag === 'deleted') rpState.tab = 'ai_briefing'; rpLoadData(root, true); }); }); return; }
    var ar = t.closest('[data-rp-airow]');
    if(ar){ var br = rpFindAiBoard('ai:' + ar.getAttribute('data-rp-aibid')); var rw = br && (br.rows || []).filter(function(x){ return Number(x.id) === Number(ar.getAttribute('data-rp-airow')); })[0]; if(br && rw) rpOpenAiRowDrawer(br, rw, function(){ rpLoadData(root, true); }); return; }
    var od = t.closest('[data-rp-open-dept]'); if(od){ rpState.deptId = Number(od.getAttribute('data-rp-open-dept') || 0); rpState.tab = od.getAttribute('data-rp-open-tab') || 'proj_tracks'; rpState.filter = ''; rpLoadData(root); return; }
    var fs = t.closest('[data-rp-finsub]'); if(fs){ rpState.finSub = fs.getAttribute('data-rp-finsub') || 'milestones'; rpRenderBody(root); return; }
    var mp = t.closest('[data-rp-mspaid]'); if(mp){ TV.api('PUT', '/api/contracts/milestones/' + Number(mp.getAttribute('data-rp-mspaid')), { status:'paid', paid_date:rpToday() }).then(function(){ TV.toast('已标记为已收款', 'ok'); rpLoadData(root, true); }); return; }
    var tb = t.closest('[data-rp-tab]'); if(tb){ rpState.tab = tb.getAttribute('data-rp-tab') || 'ai_briefing'; rpState.filter = ''; rpRenderBody(root); return; }
    var fb = t.closest('[data-rp-filter]'); if(fb){ var fk = fb.getAttribute('data-rp-filter') || ''; rpState.filter = (rpState.filter === fk ? '' : fk); rpRenderBody(root); return; }
    var dr = t.closest('[data-rp-depret]'); if(dr){ var drow = ((rpState.hub&&rpState.hub.finance&&rpState.hub.finance.deposits)||[]).filter(function(x){return Number(x.id)===Number(dr.getAttribute('data-rp-depret'))})[0]; if(drow) rpOpenDepositReturnModal(drow, function(){ rpLoadData(root, true); }); return; }
    var de = t.closest('[data-rp-depedit]'); if(de){ var erow = ((rpState.hub&&rpState.hub.finance&&rpState.hub.finance.deposits)||[]).filter(function(x){return Number(x.id)===Number(de.getAttribute('data-rp-depedit'))})[0]; if(erow) rpOpenDepositModal(erow, function(){ rpLoadData(root, true); }); return; }
    var cn = t.closest('[data-rp-chgnew]'); if(cn){ rpOpenChangeModal({ project_id:Number(cn.getAttribute('data-rp-chgnew')||0), project_name:cn.getAttribute('data-rp-chgname')||'' }, function(){ rpLoadData(root, true); }); return; }
    var pe = t.closest('[data-rp-pedit]'); if(pe){ var peid = Number(pe.getAttribute('data-rp-pedit')||0), pename = pe.getAttribute('data-rp-peditname')||''; var prow = rpGetTracks(rpState.hub).filter(function(x){ return (peid > 0 && Number(x.id) === peid) || (pename && x.project_name === pename); })[0]; if(prow) rpOpenProjectModal(prow, function(){ rpLoadData(root, true); }); return; }
    var ce = t.closest('[data-rp-chgedit]'); if(ce){ var crow = ((rpState.hub&&rpState.hub.projects&&rpState.hub.projects.changes)||[]).filter(function(x){return Number(x.id)===Number(ce.getAttribute('data-rp-chgedit'))})[0]; if(crow) rpOpenChangeModal(crow, function(){ rpLoadData(root, true); }); return; }
    var cidEl = t.closest('[data-rp-cid]'); if(cidEl){ rpOpenContractDrawer(Number(cidEl.getAttribute('data-rp-cid')), function(){ rpLoadData(root, true); }); return; }
    var pidEl = t.closest('[data-rp-pid]'); if(pidEl){ rpOpenProjectDrawer({ id:Number(pidEl.getAttribute('data-rp-pid')||0), projectName:pidEl.getAttribute('data-rp-pname')||'' }, function(){ rpLoadData(root, true); }); }
  };
  rpStartTimers(); rpLoadData(root);
}
if(typeof document !== 'undefined' && document.addEventListener){
  document.addEventListener('visibilitychange', function(){ if(!document.hidden && rpState.container && document.body.contains(rpState.container)){ rpCheckVersion(); rpLoadData(rpState.container, true); } });
}
TV.sectorReports = {
  renderDeptPanel: function(panel, dept, forceTabOrOpts){
    if(forceTabOrOpts && typeof forceTabOrOpts === 'object'){
      var optTabs = Array.isArray(forceTabOrOpts.allowedTabs) && forceTabOrOpts.allowedTabs.length ? forceTabOrOpts.allowedTabs : rpDeptTabsFor(dept);
      rpMount(panel, {
        embed: true, deptId: Number(forceTabOrOpts.deptId || (dept && dept.id) || 0),
        allowedTabs: optTabs, defaultTab: forceTabOrOpts.defaultTab || optTabs[0],
        defaultFinSub: forceTabOrOpts.defaultFinSub,
        singleSheet: Boolean(forceTabOrOpts.singleSheet && optTabs.length === 1)
      });
      return;
    }
    var tabs = rpDeptTabsFor(dept);
    if(forceTabOrOpts && tabs.indexOf(forceTabOrOpts) < 0) tabs = [forceTabOrOpts].concat(tabs);
    rpMount(panel, { embed:true, deptId:(dept && dept.id) || 0, allowedTabs:tabs, defaultTab:forceTabOrOpts || tabs[0], singleSheet:false });
  },
  openHub: function(root){ rpMount(root, { embed:false }); },
  syncKb: rpSyncKb, openProjectDrawer: rpOpenProjectDrawer, openContractDrawer: rpOpenContractDrawer,
  openDepositModal: rpOpenDepositModal, openDepositReturnModal: rpOpenDepositReturnModal,
  openSkillsCenter: rpOpenSkillsCenter, openTelemetry: rpOpenTelemetryModal
};
TV.registerView('reports', { render: function(root){ rpMount(root, { embed:false }); } });
`

export const reportsViewJs = [reportsCoreJs, reportsFinanceJs, reportsFinanceSubJs, reportsProjectsJs, reportsDrawerJs, reportsModalsJs, reportsAiJs, reportsAiDrawerJs, reportsSkillsJs, '\n})();\n'].join('\n')
