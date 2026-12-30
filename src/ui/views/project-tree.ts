/**
 * 项目报价与分包树（三级折叠视图）：
 * 项目总览 -> 甲方报价与成交 / 分包人员与单位分组 -> 多轮修改时间线（金额、周期、差额、来源，支持点击查看详情）。
 * 暴露 TV.projectTree = { open, openOverview, confirmCardHtml }。
 */
import { projectTreeDetailJs } from './project-tree-detail.js'

const projectTreeCoreJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function $(s, r){ return (r || document).querySelector(s); }
function ptMoney(v){if(v===null||v===undefined||v==='')return '-';var n=Number(v);if(!isFinite(n))return '-';var p=Math.abs(n).toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (n<0?'-':'')+'¥'+p.join('.');}
function ptDiffBadge(d){if(d===null||d===undefined)return '';var n=Number(d);if(!isFinite(n)||n===0)return '<span class="tv-badge">持平</span>';return '<span class="tv-badge '+(n>0?'red':'green')+'">'+(n>0?'+':'')+ptMoney(n)+'</span>';}
var PT_SRC={entry:'报价树记录',quote:'报价台账',subcontract:'分包台账',contract:'正式合同'},PT_KIND={quote:'报价',revision:'修订',final_deal:'最终成交价'};
var PT_DRAFT_SRC={project_track:'项目跟进',entry:'报价树',quote:'报价台账',subcontract:'分包台账',pending_draft:'近期草稿',alias:'项目别名',suggest:'智能相似匹配'};
var PT_SPECS=['建筑','结构','机电','给排水','暖通','幕墙','景观','预算','设计劳务','室内'];
function ptSubBadges(sub,ag,spec){return (sub==='individual'?'<span class="tv-badge blue">委外人员</span>':'<span class="tv-badge">分包单位</span>')+(ag==='contract'?' <span class="tv-badge green">有合同</span>':(ag==='agreement'?' <span class="tv-badge amber">协定/口头</span>':' <span class="tv-badge">无合同</span>'))+(spec?' <span class="tv-badge blue">'+esc(spec)+'</span>':'');}
function ptArchive(pid,pname,onDone){TV.confirmDialog('归档隐藏项目','确定将「'+(pname||('#'+pid))+'」归档隐藏吗？隐藏后不再出现在报价树与智能推荐中，后续可恢复。').then(function(yes){if(!yes)return;TV.api('POST','/api/projects/'+Number(pid)+'/archive',{reason:'手动归档隐藏'}).then(function(){TV.toast('已归档隐藏','ok');if(typeof onDone==='function')onDone();}).catch(function(e){TV.toast((e&&e.message)||'归档失败','err');});});}
function ptCanFin(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_view_finance')));}
function ptCanEdit(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_edit_ledger')));}
function ptEnsureDrawer(){
  var dr = document.getElementById('tv-pt-drawer');
  if(!dr){
    dr = document.createElement('aside'); dr.id = 'tv-pt-drawer';
    dr.className = 'tv-drawer tv-wb-drawer'; dr.style.width = 'min(760px,96vw)'; dr.setAttribute('hidden', 'hidden');
    dr.innerHTML = '<div class="tv-drawer-head"><b id="ptTitle" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">项目报价与分包树</b><span id="ptHeadActs" style="display:inline-flex;gap:5px"></span><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptClose">关闭</button></div><div class="tv-drawer-body" id="ptBody"></div>';
    document.body.appendChild(dr);
    dr.querySelector('#ptClose').onclick = function(){ dr.classList.remove('open'); dr.setAttribute('hidden', 'hidden'); };
  }
  dr.removeAttribute('hidden'); dr.classList.add('open'); return dr;
}
function ptTimelineHtml(items, opts){
  opts = opts || {};
  if(!items || !items.length) return '<p class="tv-muted" style="margin:4px 0">暂无记录</p>';
  var canEd = ptCanEdit();
  return '<div class="tv-rpt-tl">' + items.map(function(it){
    var kCls = it.kind === 'final_deal' ? 'green' : (it.kind === 'revision' ? 'amber' : 'blue');
    var src = PT_SRC[it.origin] || it.origin || '';
    var cycle = it.cycle_label ? (' · 周期 ' + esc(it.cycle_label)) : '';
    var tax = it.tax_note ? (' · ' + esc(it.tax_note)) : '';
    var acts = '';
    if(TV.projectTreeDetail && TV.projectTreeDetail.remember) TV.projectTreeDetail.remember(it.origin, it.id, it);
    if(it.editable && canEd){
      var raw = esc(JSON.stringify({ id:it.id, side:it.side, kind:it.kind, party_name:it.party_name, specialty:it.specialty, subcontract_type:it.subcontract_type||'company', agreement_type:it.agreement_type||'none', amount:it.amount, cycle_days:it.cycle_days, period_text:it.period_text, tax_note:it.tax_note, note:it.note, is_final:it.is_final }));
      acts = '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-edit="' + raw + '">编辑</button>'
        + (!it.is_final ? ' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-final="' + esc(it.id) + '">设为最终</button>' : '')
        + ' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" style="color:var(--red)" data-pt-del="' + esc(it.id) + '">删</button>';
    }
    var roundLabel = esc(it.display_round || ('R' + it.round_no));
    var kindLabel = esc(PT_KIND[it.kind] || '报价');
    var clickAttrs = 'role="button" tabindex="0" data-pt-item-origin="' + esc(it.origin || '') + '" data-pt-item-id="' + esc(it.id || '') + '" title="点击查看详情" aria-label="查看 ' + roundLabel + ' ' + kindLabel + ' 详情"';
    return '<div class="tv-rpt-tl-item tv-pt-tl-click" ' + clickAttrs + '><div class="tv-row" style="gap:5px;margin-bottom:2px;flex-wrap:wrap"><span class="tv-badge ' + kCls + '">' + roundLabel + ' · ' + kindLabel + '</span>' + (it.is_final ? '<span class="tv-badge green">当前生效</span>' : '') + (it.side === 'subcontract' ? (' ' + ptSubBadges(it.subcontract_type, it.agreement_type, '')) : '') + '<b class="tv-num">' + ptMoney(it.amount) + '</b>' + ptDiffBadge(it.diff_prev) + '<span class="tv-muted">' + esc(it.date || '-') + cycle + tax + '</span><span style="flex:1"></span><span class="tv-badge">' + esc(src) + '</span><span class="tv-pt-tl-hint">详情</span></div><div class="tv-row" style="gap:6px;font-size:11.5px"><span class="tv-muted" style="flex:1">' + esc(it.party_name || '') + (it.specialty ? (' · ' + esc(it.specialty)) : '') + (it.note ? (' — ' + esc(it.note)) : '') + '</span>' + acts + '</div></div>';
  }).join('') + '</div>';
}
function ptOpenEntryModal(opts, onSaved){
  opts = opts || {};
  var ex = opts.existing || null;
  var side = (ex && ex.side) || opts.side || 'client', kind = (ex && ex.kind) || opts.kind || 'quote';
  var subType = (ex && ex.subcontract_type) || opts.subcontractType || 'company', agreeType = (ex && ex.agreement_type) || opts.agreementType || 'none';
  var specVal = (ex && ex.specialty) || opts.specialty || '', isEdit = Boolean(ex && ex.id);
  var title = isEdit ? '编辑报价树记录' : (kind === 'final_deal' ? '登记甲方最终成交价' : (side === 'subcontract' ? '新增分包/委外报价' : '新增甲方报价 / 修订'));
  var specOpts = '<datalist id="ptSpecList">' + PT_SPECS.map(function(sp){ return '<option value="' + sp + '">'; }).join('') + '</datalist>';
  var html = '<div style="display:grid;gap:7px">' + specOpts
    + (!isEdit ? '<div style="display:grid;gap:6px;padding:7px 9px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2)"><div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr))"><label class="tv-model-row"><span class="tv-muted">搜索所属项目</span><input class="tv-input" id="ptlTargetSearch" placeholder="按名称或甲方筛选"></label><label class="tv-model-row"><span class="tv-muted">所属项目下拉选择</span><select class="tv-select" id="ptlTargetSel"><option value="0">— 按填写的名称新建项目 —</option></select></label></div><div id="ptlSuggestChips"></div></div>' : '')
    + '<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">'
    + (isEdit ? '' : '<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-ptf="project_name" value="' + esc(opts.projectName || '') + '"></label>')
    + '<label class="tv-model-row"><span class="tv-muted">报价方</span><select class="tv-select" data-ptf="side"' + (isEdit ? ' disabled' : '') + '><option value="client"' + (side === 'client' ? ' selected' : '') + '>甲方报价与成交</option>' + (ptCanFin() ? '<option value="subcontract"' + (side === 'subcontract' ? ' selected' : '') + '>分包/委外报价</option>' : '') + '</select></label>'
    + '<label class="tv-model-row"><span class="tv-muted">记录类型</span><select class="tv-select" data-ptf="kind"><option value="quote"' + (kind === 'quote' ? ' selected' : '') + '>报价</option><option value="revision"' + (kind === 'revision' ? ' selected' : '') + '>修改/修订轮次</option><option value="final_deal"' + (kind === 'final_deal' ? ' selected' : '') + '>最终成交价</option></select></label>'
    + '<label class="tv-model-row" data-pt-sub-only="1"' + (side === 'subcontract' ? '' : ' style="display:none"') + '><span class="tv-muted">分包类型</span><select class="tv-select" data-ptf="subcontract_type"><option value="company"' + (subType === 'company' ? ' selected' : '') + '>分包单位</option><option value="individual"' + (subType === 'individual' ? ' selected' : '') + '>委外人员</option></select></label>'
    + '<label class="tv-model-row" data-pt-sub-only="1"' + (side === 'subcontract' ? '' : ' style="display:none"') + '><span class="tv-muted">合作方式</span><select class="tv-select" data-ptf="agreement_type"><option value="none"' + (agreeType === 'none' ? ' selected' : '') + '>无合同</option><option value="agreement"' + (agreeType === 'agreement' ? ' selected' : '') + '>协定/口头</option><option value="contract"' + (agreeType === 'contract' ? ' selected' : '') + '>有合同</option></select></label>'
    + '<label class="tv-model-row"><span class="tv-muted" id="ptPartyLb">' + (side === 'subcontract' ? '分包人员/单位' : '甲方名称') + '</span><input class="tv-input" data-ptf="party_name" placeholder="姓名或单位" value="' + esc((ex && ex.party_name) || opts.partyName || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">专业</span><input class="tv-input" list="ptSpecList" data-ptf="specialty" placeholder="建筑/结构/机电/预算等" value="' + esc(specVal) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">金额（元，支持 12万）</span><input class="tv-input" data-ptf="amount" value="' + esc(ex && ex.amount != null ? String(ex.amount) : '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">周期天数</span><input class="tv-input" type="number" min="0" data-ptf="cycle_days" value="' + esc(ex && ex.cycle_days != null ? String(ex.cycle_days) : '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">周期说明</span><input class="tv-input" data-ptf="period_text" placeholder="如 15天 / 3周" value="' + esc((ex && ex.period_text) || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">税率备注</span><input class="tv-input" data-ptf="tax_note" placeholder="如 含税6%" value="' + esc((ex && ex.tax_note) || '') + '"></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">修改说明/备注</span><input class="tv-input" data-ptf="note" value="' + esc((ex && ex.note) || '') + '"></label></div></div><div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="ptSaveBtn">保存</button></div>';
  var c = TV.modal(title, html); if(!c) return;
  var sideSel = c.querySelector('[data-ptf="side"]');
  if(sideSel) sideSel.onchange = function(){ var isSub = sideSel.value === 'subcontract'; Array.prototype.slice.call(c.querySelectorAll('[data-pt-sub-only]')).forEach(function(el){ el.style.display = isSub ? '' : 'none'; }); var lb = c.querySelector('#ptPartyLb'); if(lb) lb.textContent = isSub ? '分包人员/单位' : '甲方名称'; };
  var ptlCtl = (!isEdit && TV.projectTreeLink) ? TV.projectTreeLink.attachSuggestControls(c, { initialProjectId: Number(opts.projectId || 0) }) : null;
  var btn = c.querySelector('#ptSaveBtn');
  btn.onclick = function(){
    var f = {}; Array.prototype.slice.call(c.querySelectorAll('[data-ptf]')).forEach(function(el){ f[el.getAttribute('data-ptf')] = String(el.value || '').trim(); });
    var chosenPid = ptlCtl ? Number(ptlCtl.getProjectId() || 0) : Number(opts.projectId || 0);
    if(!f.amount){ TV.toast('请填写金额', 'warn'); return; }
    if(!chosenPid && !isEdit && !f.project_name){ TV.toast('请选择所属项目或填写项目名称', 'warn'); return; }
    if(f.kind === 'final_deal') f.is_final = true;
    f.cycle_days = f.cycle_days ? Number(f.cycle_days) : null;
    if(!isEdit){ f.project_id = chosenPid; if(opts.projectName && !f.project_name) f.project_name = opts.projectName; }
    btn.disabled = true;
    var req = isEdit ? TV.api('PUT', '/api/projects/quote-entries/' + ex.id, f) : TV.api('POST', '/api/projects/' + chosenPid + '/quote-entries', f);
    req.then(function(res){ TV.toast('已保存到报价树', 'ok'); TV.closeModal(); if(typeof onSaved === 'function') onSaved(res); })
      .catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
}
function ptRenderDetailHtml(tree){
  if(TV.projectTreeDetail && TV.projectTreeDetail.reset){
    TV.projectTreeDetail.reset({
      projectId: tree.project_id,
      projectName: tree.project_name,
      canEdit: ptCanEdit(),
      onEdit: function(ex){ ptOpenEntryModal({ projectId:tree.project_id, projectName:tree.project_name, existing:ex }, function(){ ptOpenDetail(tree.project_id, tree.project_name); }); },
      onSetFinal: function(eid){ TV.api('PUT', '/api/projects/quote-entries/' + Number(eid), { is_final:true }).then(function(){ TV.toast('已设为当前生效','ok'); ptOpenDetail(tree.project_id, tree.project_name); }).catch(function(e){ TV.toast((e&&e.message)||'操作失败','err'); }); }
    });
  }
  var canFin = Boolean(tree.can_view_finance);
  var kpi = '<div class="tv-wb-kpis" style="padding:0 0 8px;margin-bottom:8px"><span class="tv-wb-kpi"><span class="tv-muted">最新报价</span><b>' + ptMoney(tree.latest_client_quote) + '</b></span><span class="tv-wb-kpi"><span class="tv-muted">最终成交价</span><b style="color:var(--green)">' + ptMoney(tree.final_deal_amount) + '</b></span>' + (canFin ? '<span class="tv-wb-kpi"><span class="tv-muted">分包总价</span><b>' + ptMoney(tree.subcontract_total) + '</b></span><span class="tv-wb-kpi"><span class="tv-muted">预估毛利</span><b style="color:' + (Number(tree.margin||0)<0?'var(--red)':'var(--primary)') + '">' + ptMoney(tree.margin) + '</b></span>' : '') + '<span class="tv-wb-kpi"><span class="tv-muted">周期</span><b>' + esc(tree.latest_cycle||'-') + '</b></span><span class="tv-badge blue">' + esc(tree.revision_count||0) + ' 轮</span></div>';
  var clientSec = '<details class="tv-dept-group" open><summary><span>甲方报价与成交（' + esc((tree.client_quotes||[]).length) + ' 轮）</span><span style="flex:1"></span>' + (ptCanEdit() ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-add="client:quote">+ 记报价</button> <button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-pt-add="client:final_deal">+ 定成交价</button>' : '') + '</summary><div class="tv-dept-group-body">' + ptTimelineHtml(tree.client_quotes||[], {tree:tree}) + '</div></details>';
  var subSec = '';
  if(canFin){
    var groups = tree.subcontract_groups || [];
    var inner = groups.length ? groups.map(function(g){
      return '<details class="tv-dept-group" open style="margin-bottom:4px"><summary><b>' + esc(g.party_name) + '</b>'
        + ' ' + ptSubBadges(g.subcontract_type, g.agreement_type, g.specialty)
        + '<span class="tv-num">' + ptMoney(g.effective_amount) + '</span>' + ptDiffBadge(g.diff_prev)
        + (g.cycle_label ? '<span class="tv-muted">' + esc(g.cycle_label) + '</span>' : '')
        + '<span class="tv-badge blue">' + esc(g.round_count) + ' 轮</span><span style="flex:1"></span>'
        + (ptCanEdit() ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-add="subcontract:revision" data-pt-party="' + esc(g.party_name) + '" data-pt-spec="' + esc(g.specialty || '') + '" data-pt-sub="' + esc(g.subcontract_type || 'company') + '" data-pt-ag="' + esc(g.agreement_type || 'none') + '">+ 修改报价</button>' : '')
        + '</summary><div class="tv-dept-group-body">' + ptTimelineHtml(g.items||[], {tree:tree}) + '</div></details>';
    }).join('') : '<p class="tv-muted" style="margin:4px 0">暂无分包或委外报价，点击右上角「+ 记分包」添加多位分包单位或委外人员分专业多轮报价。</p>';
    subSec = '<details class="tv-dept-group" open><summary><span>分包/委外报价（' + esc(groups.length) + ' 项，合计 ' + ptMoney(tree.subcontract_total) + '）</span><span style="flex:1"></span>'
      + (ptCanEdit() ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-add="subcontract:quote">+ 记分包</button>' : '')
      + '</summary><div class="tv-dept-group-body">' + inner + '</div></details>';
  }
  var alBar = (TV.projectTreeLink&&TV.projectTreeLink.aliasesBarHtml) ? TV.projectTreeLink.aliasesBarHtml(tree, ptCanEdit()) : '';
  var linkSec = (TV.projectTreeLink&&TV.projectTreeLink.linkedFinanceHtml) ? TV.projectTreeLink.linkedFinanceHtml(tree) : '';
  return kpi + alBar + clientSec + subSec + linkSec;
}
async function ptOpenDetail(projectId, projectName){
  var pid = Number(projectId || 0);
  var pname = String(projectName || '');
  var dr = ptEnsureDrawer();
  var titleEl = dr.querySelector('#ptTitle');
  var actsEl = dr.querySelector('#ptHeadActs');
  var bodyEl = dr.querySelector('#ptBody');
  titleEl.textContent = (pname || ('项目 #' + pid)) + ' · 报价与分包树';
  actsEl.innerHTML = '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptBackAll">全部项目树</button>';
  bodyEl.innerHTML = '<p class="tv-muted">正在加载项目报价与分包树…</p>';
  actsEl.querySelector('#ptBackAll').onclick = ptOpenOverview;
  var qs = pname ? ('?projectName=' + encodeURIComponent(pname)) : '';
  try{
    var tree = await TV.api('GET', '/api/projects/' + (pid || 0) + '/tree' + qs);
    titleEl.textContent = (tree.project_name || pname) + (tree.client_name ? (' · ' + tree.client_name) : '');
    var hBtns = '';
    if(ptCanFin() && ptCanEdit() && (tree.project_id > 0 || tree.primary_quote_id > 0)){
      hBtns += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptMergeBtn">并入某项目为分包</button>';
      if(tree.project_id > 0) hBtns += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptLinkBtn">关联待归属合同/发票</button>';
    }
    if(ptCanEdit() && tree.project_id > 0) hBtns += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" style="color:var(--muted)" id="ptArchBtn">归档隐藏</button>';
    actsEl.innerHTML = hBtns + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptBackAll">全部项目树</button>';
    actsEl.querySelector('#ptBackAll').onclick = ptOpenOverview;
    var ab = actsEl.querySelector('#ptArchBtn'); if(ab) ab.onclick = function(){ ptArchive(tree.project_id, tree.project_name, ptOpenOverview); };
    var mb = actsEl.querySelector('#ptMergeBtn');
    if(mb) mb.onclick = function(){ TV.projectTreeLink.openMergeModal({ projectId: tree.project_id, quoteId: tree.primary_quote_id, projectName: tree.project_name, partyName: tree.client_name }, function(r){ var pt = r && r.tree; if(pt) ptOpenDetail(pt.project_id, pt.project_name); else ptOpenOverview(); }); };
    var lb = actsEl.querySelector('#ptLinkBtn');
    if(lb) lb.onclick = function(){ TV.projectTreeLink.openUnlinkedModal(tree.project_id, function(){ ptOpenDetail(tree.project_id, tree.project_name); }); };
    bodyEl.innerHTML = ptRenderDetailHtml(tree);
    if(TV.projectTreeDetail && TV.projectTreeDetail.bindContainer) TV.projectTreeDetail.bindContainer(bodyEl);
    bodyEl.onclick = function(ev){
      var alAdd = ev.target && ev.target.closest ? ev.target.closest('[data-pt-al-add]') : null;
      if(alAdd){
        var ac = TV.modal('新增项目别名', '<label class="tv-model-row"><span class="tv-muted">别名（如旧项目名、分包名称）</span><input class="tv-input" id="ptAlInput"></label><div class="tv-row" style="justify-content:flex-end;margin-top:8px"><button type="button" class="tv-btn tv-btn-primary" id="ptAlSave">保存别名</button></div>');
        if(ac) ac.querySelector('#ptAlSave').onclick = function(){
          var v = String(ac.querySelector('#ptAlInput').value || '').trim(); if(!v) return;
          TV.api('POST', '/api/projects/' + tree.project_id + '/aliases', { alias_name: v }).then(function(){ TV.toast('已添加别名', 'ok'); TV.closeModal(); ptOpenDetail(tree.project_id, tree.project_name); }).catch(function(e){ TV.toast((e && e.message) || '失败', 'err'); });
        };
        return;
      }
      var alDel = ev.target && ev.target.closest ? ev.target.closest('[data-pt-al-del]') : null;
      if(alDel){ TV.api('DELETE', '/api/projects/aliases/' + Number(alDel.getAttribute('data-pt-al-del'))).then(function(){ TV.toast('已删除别名', 'ok'); ptOpenDetail(tree.project_id, tree.project_name); }).catch(function(e){ TV.toast((e&&e.message)||'失败','err'); }); return; }
      var addB = ev.target && ev.target.closest ? ev.target.closest('[data-pt-add]') : null;
      if(addB){
        ev.preventDefault(); ev.stopPropagation();
        var parts = String(addB.getAttribute('data-pt-add')||'client:quote').split(':');
        ptOpenEntryModal({ projectId:tree.project_id, projectName:tree.project_name, side:parts[0], kind:parts[1], partyName:addB.getAttribute('data-pt-party')||(parts[0]==='client'?(tree.client_name||''):''), specialty:addB.getAttribute('data-pt-spec')||'', subcontractType:addB.getAttribute('data-pt-sub')||'company', agreementType:addB.getAttribute('data-pt-ag')||'none' }, function(res){ ptOpenDetail((res&&res.tree&&res.tree.project_id)||tree.project_id, tree.project_name); });
        return;
      }
      var edB = ev.target && ev.target.closest ? ev.target.closest('[data-pt-edit]') : null;
      if(edB){ var ex=null; try{ ex=JSON.parse(edB.getAttribute('data-pt-edit')); }catch(e){} if(ex) ptOpenEntryModal({ projectId:tree.project_id, projectName:tree.project_name, existing:ex }, function(){ ptOpenDetail(tree.project_id, tree.project_name); }); return; }
      var fnB = ev.target && ev.target.closest ? ev.target.closest('[data-pt-final]') : null;
      if(fnB){ TV.api('PUT', '/api/projects/quote-entries/' + Number(fnB.getAttribute('data-pt-final')), { is_final:true }).then(function(){ TV.toast('已设为当前生效','ok'); ptOpenDetail(tree.project_id, tree.project_name); }).catch(function(e){ TV.toast((e&&e.message)||'操作失败','err'); }); return; }
      var dlB = ev.target && ev.target.closest ? ev.target.closest('[data-pt-del]') : null;
      if(dlB){ TV.confirmDialog('删除报价记录','确定删除这一轮报价记录吗？').then(function(yes){ if(!yes)return; TV.api('DELETE', '/api/projects/quote-entries/' + Number(dlB.getAttribute('data-pt-del'))).then(function(){ TV.toast('已删除','ok'); ptOpenDetail(tree.project_id, tree.project_name); }).catch(function(e){ TV.toast((e&&e.message)||'删除失败','err'); }); }); return; }
      var itemCard = ev.target && ev.target.closest ? ev.target.closest('[data-pt-item-origin]') : null;
      if(itemCard && TV.projectTreeDetail && TV.projectTreeDetail.openItem){
        var innerCtrl = ev.target && ev.target.closest ? ev.target.closest('button,a,input,select,textarea') : null;
        if(innerCtrl && innerCtrl !== itemCard) return;
        TV.projectTreeDetail.openItem(itemCard.getAttribute('data-pt-item-origin'), itemCard.getAttribute('data-pt-item-id'));
      }
    };
  }catch(e){
    bodyEl.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
async function ptOpenOverview(){
  var dr = ptEnsureDrawer();
  var titleEl = dr.querySelector('#ptTitle');
  var actsEl = dr.querySelector('#ptHeadActs');
  var bodyEl = dr.querySelector('#ptBody');
  titleEl.textContent = '项目报价与分包树总览';
  var ovBtns = '';
  if(ptCanFin() && ptCanEdit()) ovBtns += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ptUnlinkedBtn">关联待归属合同/发票</button>';
  if(ptCanEdit()) ovBtns += '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="ptNewBtn">+ 记报价</button>';
  actsEl.innerHTML = ovBtns;
  var ub = actsEl.querySelector('#ptUnlinkedBtn');
  if(ub) ub.onclick = function(){ TV.projectTreeLink.openUnlinkedModal(0, ptOpenOverview); };
  var nb = actsEl.querySelector('#ptNewBtn');
  if(nb) nb.onclick = function(){ ptOpenEntryModal({ projectId:0, side:'client', kind:'quote' }, function(res){ var t = res && res.tree; if(t) ptOpenDetail(t.project_id, t.project_name); else ptOpenOverview(); }); };
  bodyEl.innerHTML = '<p class="tv-muted">正在加载项目报价树汇总…</p>';
  try{
    var rows = await TV.api('GET', '/api/projects/tree');
    var list = Array.isArray(rows) ? rows : [];
    var canFin = ptCanFin();
    var h = '<table class="tv-table tv-table-dense"><thead><tr>'
      + '<th>项目名称 / 甲方</th><th class="num">最新报价</th><th class="num">最终成交价</th>'
      + (canFin ? '<th class="num">分包总价</th><th class="num">预估毛利</th>' : '')
      + '<th>周期</th><th class="num">轮次</th><th></th></tr></thead><tbody>';
    if(!list.length) h += '<tr><td colspan="' + (canFin ? 8 : 6) + '" class="tv-muted" style="text-align:center;padding:16px">暂无项目报价记录，点击右上角「+ 记报价」开始。</td></tr>';
    list.forEach(function(p){
      h += '<tr class="tv-wb-row-click" data-pt-open="' + esc(p.project_id || 0) + '" data-pt-name="' + esc(p.project_name || '') + '">'
        + '<td><b>' + esc(p.project_name || '-') + '</b>' + (p.client_name ? '<div class="tv-muted" style="font-size:11px">' + esc(p.client_name) + '</div>' : '') + '</td>'
        + '<td class="num">' + ptMoney(p.latest_client_quote) + '</td>'
        + '<td class="num" style="color:var(--green)">' + ptMoney(p.final_deal_amount) + '</td>'
        + (canFin ? ('<td class="num">' + ptMoney(p.subcontract_total) + (p.vendor_count ? ('<div class="tv-muted" style="font-size:10.5px">' + esc(p.vendor_count) + '位/家</div>') : '') + '</td><td class="num" style="color:' + (Number(p.margin || 0) < 0 ? 'var(--red)' : 'var(--primary)') + '">' + ptMoney(p.margin) + '</td>') : '')
        + '<td>' + esc(p.latest_cycle || '-') + '</td>'
        + '<td class="num"><span class="tv-badge blue">' + esc(p.revision_count || 0) + '</span></td>'
        + '<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-open="' + esc(p.project_id || 0) + '" data-pt-name="' + esc(p.project_name || '') + '">展开树</button>'
        + ((canFin && ptCanEdit() && (p.project_id > 0 || p.primary_quote_id > 0)) ? (' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-merge="' + esc(p.project_id || 0) + '" data-pt-mqid="' + esc(p.primary_quote_id || 0) + '" data-pt-mname="' + esc(p.project_name || '') + '" data-pt-mparty="' + esc(p.client_name || '') + '">并入某项目为分包</button>') : '')
        + ((ptCanEdit() && p.project_id > 0) ? (' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" style="color:var(--muted)" data-pt-arch="' + esc(p.project_id) + '" data-pt-aname="' + esc(p.project_name || '') + '">归档隐藏</button>') : '')
        + '</td></tr>';
    });
    bodyEl.innerHTML = h + '</tbody></table>';
  }catch(e){
    bodyEl.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
function ptConfirmCardHtml(card){
  var d = (card && card.detail) || {}, sideLb = d.side === 'subcontract' ? '分包' : '甲方', kindLb = PT_KIND[d.kind] || '报价';
  var srcs = Array.isArray(d.matched_sources) && d.matched_sources.length ? d.matched_sources.map(function(s){ return PT_DRAFT_SRC[s] || s; }).join('、') : '将新建项目节点';
  var raw = esc(JSON.stringify(d)), ready = d.project_name && d.amount !== null && d.amount !== undefined && isFinite(Number(d.amount));
  return '<div class="tv-card tv-chat-card"><div class="tv-row" style="gap:6px;margin-bottom:6px;flex-wrap:wrap"><span class="tv-badge ' + (ready ? 'green' : 'amber') + '">' + esc(sideLb + ' · ' + kindLb) + '</span>' + (d.side === 'subcontract' ? (' ' + ptSubBadges(d.subcontract_type, d.agreement_type, d.specialty)) : (d.specialty ? (' <span class="tv-badge blue">' + esc(d.specialty) + '</span>') : '')) + '<b>' + esc(d.project_name || '待补充项目名称') + '</b><span class="tv-muted">匹配来源：' + esc(srcs) + '</span></div>'
    + '<div class="tv-row" style="gap:10px;font-size:12.5px"><span>对象：<b>' + esc(d.party_name || (d.side === 'client' ? '甲方' : '待补充')) + '</b></span><span>金额：<b class="tv-num">' + (ready ? ptMoney(d.amount) : '待补充') + '</b></span>' + (d.period_text ? ('<span>周期：' + esc(d.period_text) + '</span>') : '') + (d.tax_note ? ('<span class="tv-muted">' + esc(d.tax_note) + '</span>') : '') + '</div>'
    + '<div class="tv-row" style="margin-top:8px;gap:6px">' + (ready ? ('<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-pt-confirm="' + raw + '">确认写入报价树</button>') : '') + (d.project_name ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-open="' + esc(d.project_id || 0) + '" data-pt-name="' + esc(d.project_name || '') + '">查看报价树</button>') : '') + '</div></div>';
}
if(typeof document !== 'undefined' && document.addEventListener){
  document.addEventListener('click', function(ev){
    var t = ev.target; if(!t || !t.closest) return;
    var cf = t.closest('[data-pt-confirm]');
    if(cf){
      ev.preventDefault(); ev.stopPropagation();
      var p = null; try{ p = JSON.parse(cf.getAttribute('data-pt-confirm')); }catch(e){}
      if(!p) return;
      cf.disabled = true;
      TV.api('POST', '/api/projects/' + Number(p.project_id || 0) + '/quote-entries', p).then(function(res){
        cf.textContent = '已写入报价树';
        TV.toast('已写入项目报价树', 'ok');
        var tr = res && res.tree;
        if(tr) ptOpenDetail(tr.project_id, tr.project_name);
      }).catch(function(e){ cf.disabled = false; TV.toast((e && e.message) || '写入失败', 'err'); });
      return;
    }
  var ar = t.closest('[data-pt-arch]');
  if(ar){ ev.preventDefault(); ev.stopPropagation(); ptArchive(ar.getAttribute('data-pt-arch'), ar.getAttribute('data-pt-aname'), ptOpenOverview); return; }
  var mg = t.closest('[data-pt-merge]');
  if(mg){ ev.preventDefault(); ev.stopPropagation(); TV.projectTreeLink.openMergeModal({ projectId: mg.getAttribute('data-pt-merge'), quoteId: mg.getAttribute('data-pt-mqid'), projectName: mg.getAttribute('data-pt-mname'), partyName: mg.getAttribute('data-pt-mparty') }, function(){ ptOpenOverview(); }); return; }
  var op = t.closest('[data-pt-open]');
  if(op){ ev.preventDefault(); ev.stopPropagation(); ptOpenDetail(op.getAttribute('data-pt-open'), op.getAttribute('data-pt-name')); return; }
  var ov = t.closest('[data-pt-overview]');
  if(ov){ ev.preventDefault(); ev.stopPropagation(); ptOpenOverview(); }
  }, true);
}
TV.projectTree = { open: ptOpenDetail, openOverview: ptOpenOverview, confirmCardHtml: ptConfirmCardHtml };
})();
`

export const projectTreeJs = [projectTreeDetailJs, projectTreeCoreJs].join('\n;\n')
