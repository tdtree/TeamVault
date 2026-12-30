/**
 * 项目报价与分包树 · 智能归属推荐、子项目/独立报价并入分包、待归属合同/发票关联弹窗。
 * 暴露 TV.projectTreeLink = { attachSuggestControls, openMergeModal, openUnlinkedModal }。
 */
export const projectTreeLinkJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function $(s, r){ return (r || document).querySelector(s); }
function ptlMoney(v){
  if(v === null || v === undefined || v === '') return '-';
  var n = Number(v); if(!isFinite(n)) return '-';
  var p = Math.abs(n).toFixed(2).split('.'); p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (n < 0 ? '-' : '') + '¥' + p.join('.');
}
function ptlFilterOptions(sel, list, keyword, chosenId, includeEmpty){
  var kw = String(keyword || '').trim().toLowerCase();
  var h = includeEmpty ? '<option value="0">— 按填写的名称新建项目 —</option>' : '<option value="0">— 请选择主项目 —</option>';
  (list || []).forEach(function(p){
    var pid = Number(p.project_id || 0); if(!pid) return;
    var label = (p.project_name || '') + (p.client_name ? ('（' + p.client_name + '）') : '');
    if(kw && label.toLowerCase().indexOf(kw) < 0 && pid !== Number(chosenId || 0)) return;
    h += '<option value="' + pid + '"' + (pid === Number(chosenId || 0) ? ' selected' : '') + '>' + esc(label) + '</option>';
  });
  sel.innerHTML = h;
}
function ptlRenderChips(box, items, activeId){
  if(!box) return;
  if(!items || !items.length){ box.innerHTML = ''; return; }
  box.innerHTML = '<div class="tv-muted" style="font-size:11px;margin:2px 0 4px">大概率同名项目推荐（点选直接归属）：</div>'
    + '<div class="tv-row" style="gap:5px;flex-wrap:wrap">'
    + items.map(function(sg){
      var on = Number(activeId || 0) === Number(sg.project_id || 0);
      var why = Array.isArray(sg.reasons) && sg.reasons.length ? (' · ' + sg.reasons[0]) : '';
      return '<button type="button" class="tv-chip' + (on ? ' active' : '') + '" data-ptl-pick="' + esc(sg.project_id) + '" data-ptl-pname="' + esc(sg.project_name || '') + '" data-ptl-client="' + esc(sg.client_name || '') + '">'
        + '<span>' + esc(sg.project_name || '') + '</span>'
        + (why ? '<span class="tv-muted" style="font-size:10.5px">' + esc(why) + '</span>' : '')
        + '</button>';
    }).join('') + '</div>';
}
function attachSuggestControls(modalEl, opts){
  opts = opts || {};
  var nameInput = $('[data-ptf="project_name"]', modalEl);
  var partyInput = $('[data-ptf="party_name"]', modalEl);
  var sel = $('#ptlTargetSel', modalEl);
  var kwInput = $('#ptlTargetSearch', modalEl);
  var chipBox = $('#ptlSuggestChips', modalEl);
  var state = { projectId: Number(opts.initialProjectId || 0), list: [], suggests: [], timer: null };
  function syncHidden(){
    if(sel && Number(sel.value || 0) !== state.projectId) sel.value = String(state.projectId || 0);
    ptlRenderChips(chipBox, state.suggests, state.projectId);
    if(typeof opts.onSelect === 'function') opts.onSelect(state.projectId);
  }
  function loadSuggest(){
    var q = nameInput ? String(nameInput.value || '').trim() : '';
    var party = partyInput ? String(partyInput.value || '').trim() : '';
    if(!q && !party){ state.suggests = []; ptlRenderChips(chipBox, [], state.projectId); return; }
    var qs = '?q=' + encodeURIComponent(q) + '&party=' + encodeURIComponent(party) + (opts.excludeProjectId ? ('&excludeId=' + Number(opts.excludeProjectId)) : '');
    TV.api('GET', '/api/projects/suggest' + qs).then(function(rows){
      state.suggests = Array.isArray(rows) ? rows : [];
      ptlRenderChips(chipBox, state.suggests, state.projectId);
    }).catch(function(){});
  }
  if(sel){
    TV.api('GET', '/api/projects/tree?limit=200').then(function(rows){
      state.list = (Array.isArray(rows) ? rows : []).filter(function(p){ return Number(p.project_id || 0) > 0 && Number(p.project_id || 0) !== Number(opts.excludeProjectId || 0); });
      ptlFilterOptions(sel, state.list, kwInput ? kwInput.value : '', state.projectId, true);
    }).catch(function(){});
    sel.onchange = function(){
      state.projectId = Number(sel.value || 0);
      if(state.projectId > 0 && nameInput){
        var hit = state.list.filter(function(x){ return Number(x.project_id) === state.projectId; })[0];
        if(hit) nameInput.value = hit.project_name || nameInput.value;
      }
      syncHidden();
    };
  }
  if(kwInput && sel){
    kwInput.oninput = function(){ ptlFilterOptions(sel, state.list, kwInput.value, state.projectId, true); };
  }
  if(chipBox){
    chipBox.onclick = function(ev){
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-ptl-pick]') : null;
      if(!b) return;
      state.projectId = Number(b.getAttribute('data-ptl-pick') || 0);
      var pn = b.getAttribute('data-ptl-pname') || '';
      if(nameInput && pn) nameInput.value = pn;
      if(sel) ptlFilterOptions(sel, state.list, kwInput ? kwInput.value : '', state.projectId, true);
      syncHidden();
    };
  }
  function trigger(){ clearTimeout(state.timer); state.timer = setTimeout(loadSuggest, 220); }
  if(nameInput) nameInput.addEventListener('input', trigger);
  if(partyInput) partyInput.addEventListener('input', trigger);
  trigger();
  return { getProjectId: function(){ return state.projectId; } };
}
function openMergeModal(source, onDone){
  source = source || {};
  var srcPid = Number(source.projectId || 0);
  var srcQid = Number(source.quoteId || 0);
  var html = '<div style="display:grid;gap:8px">'
    + '<div class="tv-card" style="padding:8px 10px;background:var(--surface-2)">'
    + '<div class="tv-muted" style="font-size:11.5px">将以下记录并入主项目作为分包（原名称自动保存为别名，历史报价完整保留）：</div>'
    + '<div style="margin-top:3px"><b>' + esc(source.projectName || ('记录 #' + (srcPid || srcQid))) + '</b>'
    + (source.partyName ? (' <span class="tv-badge">' + esc(source.partyName) + '</span>') : '')
    + '</div></div>'
    + '<div id="ptmChips"></div>'
    + '<label class="tv-model-row"><span class="tv-muted">搜索筛选主项目</span><input class="tv-input" id="ptmSearch" placeholder="输入项目名或甲方筛选"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">选择目标主项目</span><select class="tv-select" id="ptmParent"><option value="0">加载中…</option></select></label>'
    + '<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">'
    + '<label class="tv-model-row"><span class="tv-muted">分包人/单位（可选）</span><input class="tv-input" id="ptmParty" value="' + esc(source.partyName || '') + '" placeholder="如 张工/何彩云"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">专业（可选）</span><input class="tv-input" list="ptSpecList" id="ptmSpec" placeholder="如 建筑/结构/设计劳务"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">分包类型</span><select class="tv-select" id="ptmSubType"><option value="">保持原状</option><option value="company">分包单位</option><option value="individual">委外人员</option></select></label>'
    + '<label class="tv-model-row"><span class="tv-muted">合作方式</span><select class="tv-select" id="ptmAgree"><option value="">保持原状</option><option value="none">无合同</option><option value="agreement">协定/口头</option><option value="contract">有合同</option></select></label></div>'
    + '<label class="tv-model-row"><span class="tv-muted">备注（可选）</span><input class="tv-input" id="ptmNote" placeholder="合并说明"></label>'
    + '<div class="tv-row" style="justify-content:flex-end;gap:6px;margin-top:4px">'
    + '<button type="button" class="tv-btn tv-btn-ghost" id="ptmCancel">取消</button>'
    + '<button type="button" class="tv-btn tv-btn-primary" id="ptmSave">确认并入为分包</button></div></div>';
  var c = TV.modal('并入某项目为分包', html); if(!c) return;
  var sel = $('#ptmParent', c), srch = $('#ptmSearch', c), chips = $('#ptmChips', c), saveBtn = $('#ptmSave', c);
  var projects = [], suggests = [], picked = 0;
  $('#ptmCancel', c).onclick = TV.closeModal;
  function refreshSel(){ ptlFilterOptions(sel, projects, srch.value, picked, false); ptlRenderChips(chips, suggests, picked); }
  Promise.all([
    TV.api('GET', '/api/projects/tree?limit=200'),
    TV.api('GET', '/api/projects/suggest?q=' + encodeURIComponent(source.projectName || '') + '&party=' + encodeURIComponent(source.partyName || '') + (srcPid ? ('&excludeId=' + srcPid) : ''))
  ]).then(function(pair){
    projects = (Array.isArray(pair[0]) ? pair[0] : []).filter(function(p){ return Number(p.project_id || 0) > 0 && Number(p.project_id || 0) !== srcPid; });
    suggests = Array.isArray(pair[1]) ? pair[1] : [];
    if(suggests.length) picked = Number(suggests[0].project_id || 0);
    refreshSel();
  }).catch(function(e){ TV.toast((e && e.message) || '加载候选主项目失败', 'err'); });
  srch.oninput = refreshSel;
  sel.onchange = function(){ picked = Number(sel.value || 0); ptlRenderChips(chips, suggests, picked); };
  chips.onclick = function(ev){
    var b = ev.target && ev.target.closest ? ev.target.closest('[data-ptl-pick]') : null;
    if(!b) return;
    picked = Number(b.getAttribute('data-ptl-pick') || 0);
    refreshSel();
  };
  saveBtn.onclick = function(){
    if(!picked){ TV.toast('请选择要并入的目标主项目', 'warn'); return; }
    saveBtn.disabled = true;
    TV.api('POST', '/api/projects/' + picked + '/merge-subproject', {
      sourceProjectId: srcPid > 0 ? srcPid : undefined,
      sourceQuoteId: srcQid > 0 ? srcQid : undefined,
      partyName: String($('#ptmParty', c).value || '').trim() || undefined,
      specialty: String($('#ptmSpec', c).value || '').trim() || undefined,
      subcontractType: String($('#ptmSubType', c).value || '').trim() || undefined,
      agreementType: String($('#ptmAgree', c).value || '').trim() || undefined,
      note: String($('#ptmNote', c).value || '').trim() || undefined
    }).then(function(res){
      TV.toast('已并入主项目分包并保存别名', 'ok');
      TV.closeModal();
      if(typeof onDone === 'function') onDone(res);
    }).catch(function(e){ saveBtn.disabled = false; TV.toast((e && e.message) || '并入失败', 'err'); });
  };
}
function ptlRowHtml(r, activeProjects, defaultPid){
  var rt = r.record_type;
  var title = '', sub = '', aliasHint = '';
  if(rt === 'contract'){
    title = (r.project_name || '未填项目名') + (r.contract_no ? (' [' + r.contract_no + ']') : '');
    sub = (r.customer_name || '-') + ' · ' + ptlMoney(r.total_amount) + (r.sign_date ? (' · ' + r.sign_date) : '');
    aliasHint = r.project_name || '';
  }else if(rt === 'subcontract'){
    title = (r.vendor_name || '未填分包') + (r.specialty ? (' · ' + r.specialty) : '');
    sub = '原合同：' + (r.contract_project_name || '-') + ' · ' + ptlMoney(r.subcontract_amount);
    aliasHint = r.contract_project_name || '';
  }else{
    title = '发票 ' + (r.invoice_no || ('#' + r.id)) + ' · ' + ptlMoney(r.amount);
    sub = '开票方：' + (r.issuer_entity || '-') + ' → 购方：' + (r.buyer_name || '-') + (r.issue_date ? (' · ' + r.issue_date) : '') + (r.note ? (' · ' + r.note) : ' · 无项目备注');
  }
  var sgs = Array.isArray(r.suggested_projects) ? r.suggested_projects : [];
  var chosen = Number(defaultPid || (sgs[0] && sgs[0].project_id) || 0);
  var opts = '<option value="0">— 选择主项目 —</option>' + (activeProjects || []).map(function(p){
    return '<option value="' + p.project_id + '"' + (Number(p.project_id) === chosen ? ' selected' : '') + '>' + esc(p.project_name) + '</option>';
  }).join('');
  var sideSel = rt === 'contract'
    ? '<select class="tv-select" data-ptlu-side style="max-width:105px"><option value="client"' + (r.contract_side !== 'subcontract' ? ' selected' : '') + '>甲方合同</option><option value="subcontract"' + (r.contract_side === 'subcontract' ? ' selected' : '') + '>分包合同</option></select>'
    : (rt === 'invoice'
      ? '<select class="tv-select" data-ptlu-side style="max-width:120px"><option value="output"' + (r.invoice_side !== 'input' ? ' selected' : '') + '>销项发票</option><option value="input"' + (r.invoice_side === 'input' ? ' selected' : '') + '>进项分包发票</option></select>'
      : '<span class="tv-badge amber">分包合同</span>');
  var chipHtml = sgs.length
    ? '<div class="tv-row" style="gap:4px;flex-wrap:wrap;margin:4px 0">' + sgs.map(function(sg){
        return '<button type="button" class="tv-chip" data-ptlu-chip="' + esc(sg.project_id) + '">' + esc(sg.project_name) + (sg.reasons && sg.reasons[0] ? (' · ' + esc(sg.reasons[0])) : '') + '</button>';
      }).join('') + '</div>'
    : '';
  return '<div class="tv-card" data-ptlu-row="' + esc(rt + ':' + r.id) + '" data-ptlu-type="' + esc(rt) + '" data-ptlu-id="' + esc(r.id) + '" data-ptlu-alias="' + esc(aliasHint) + '" style="padding:8px 10px;margin-bottom:6px">'
    + '<div style="font-weight:600;font-size:12.5px">' + esc(title) + '</div>'
    + '<div class="tv-muted" style="font-size:11.5px;margin-top:2px">' + esc(sub) + '</div>'
    + chipHtml
    + '<div class="tv-row" style="gap:6px;margin-top:5px;flex-wrap:wrap">'
    + '<select class="tv-select" data-ptlu-pid style="flex:1;min-width:180px">' + opts + '</select>'
    + sideSel
    + (aliasHint ? '<label class="tv-muted" style="display:inline-flex;align-items:center;gap:3px;font-size:11px"><input type="checkbox" data-ptlu-addalias checked>记为别名</label>' : '')
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-ptlu-confirm="1">确认关联</button>'
    + '</div></div>';
}
async function openUnlinkedModal(defaultPid, onDone){
  var c = TV.modal('关联待归属合同 / 发票', '<p class="tv-muted">正在加载未归属项目的合同与发票…</p>');
  if(!c) return;
  try{
    var data = await TV.api('GET', '/api/projects/unlinked-records');
    var aps = (data && data.active_projects) || [];
    var cons = (data && data.contracts) || [];
    var subs = (data && data.subcontracts) || [];
    var invs = (data && data.invoices) || [];
    if(!cons.length && !subs.length && !invs.length){
      c.innerHTML = '<p class="tv-muted" style="padding:12px 0">当前所有合同与发票均已关联主项目。</p>';
      return;
    }
    var h = '<div id="ptluWrap" style="max-height:66vh;overflow:auto">'
      + (cons.length ? '<details class="tv-dept-group" open><summary>待归属合同（' + cons.length + '）</summary><div class="tv-dept-group-body">' + cons.map(function(r){ return ptlRowHtml(r, aps, defaultPid); }).join('') + '</div></details>' : '')
      + (subs.length ? '<details class="tv-dept-group" open><summary>待归属分包合同（' + subs.length + '）</summary><div class="tv-dept-group-body">' + subs.map(function(r){ return ptlRowHtml(r, aps, defaultPid); }).join('') + '</div></details>' : '')
      + (invs.length ? '<details class="tv-dept-group" open><summary>待归属发票（' + invs.length + '）</summary><div class="tv-dept-group-body">' + invs.map(function(r){ return ptlRowHtml(r, aps, defaultPid); }).join('') + '</div></details>' : '')
      + '</div>';
    c.innerHTML = h;
    c.onclick = function(ev){
      var chip = ev.target && ev.target.closest ? ev.target.closest('[data-ptlu-chip]') : null;
      if(chip){
        var row = chip.closest('[data-ptlu-row]');
        var sel = row && row.querySelector('[data-ptlu-pid]');
        if(sel) sel.value = String(chip.getAttribute('data-ptlu-chip') || '0');
        return;
      }
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-ptlu-confirm]') : null;
      if(!btn) return;
      var card = btn.closest('[data-ptlu-row]');
      var pid = Number((card.querySelector('[data-ptlu-pid]') || {}).value || 0);
      if(!pid){ TV.toast('请先选择目标主项目', 'warn'); return; }
      var sideEl = card.querySelector('[data-ptlu-side]');
      var aliasChk = card.querySelector('[data-ptlu-addalias]');
      var aliasVal = aliasChk && aliasChk.checked ? (card.getAttribute('data-ptlu-alias') || '') : '';
      btn.disabled = true;
      TV.api('POST', '/api/projects/' + pid + '/link-record', {
        recordType: card.getAttribute('data-ptlu-type'),
        recordId: Number(card.getAttribute('data-ptlu-id')),
        side: sideEl ? sideEl.value : undefined,
        aliasName: aliasVal || undefined
      }).then(function(){
        TV.toast('已关联到项目', 'ok');
        card.remove();
        if(typeof onDone === 'function') onDone();
      }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '关联失败', 'err'); });
    };
  }catch(e){
    c.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
function aliasesBarHtml(tree, canEd){
  if(!tree || !Number(tree.project_id || 0)) return '';
  var list = Array.isArray(tree.aliases) ? tree.aliases : [];
  if(!list.length && !canEd) return '';
  return '<div class="tv-row" style="gap:5px;flex-wrap:wrap;margin:0 0 8px;font-size:11.5px">'
    + '<span class="tv-muted">关联别名：</span>'
    + list.map(function(a){
        return '<span class="tv-badge">' + esc(a.alias_name)
          + (canEd ? (' <button type="button" style="border:0;background:none;padding:0 2px;cursor:pointer;color:var(--muted)" data-pt-al-del="' + esc(a.id) + '" title="删除别名">×</button>') : '')
          + '</span>';
      }).join('')
    + (canEd ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-al-add="' + esc(tree.project_id) + '">+ 别名</button>' : '')
    + '</div>';
}
function linkedFinanceHtml(tree){
  if(!tree || !tree.can_view_finance) return '';
  var cons = Array.isArray(tree.linked_contracts) ? tree.linked_contracts : [];
  var invs = Array.isArray(tree.linked_invoices) ? tree.linked_invoices : [];
  if(!cons.length && !invs.length) return '';
  var h = '<details class="tv-dept-group"><summary><span>关联合同与发票（合同 ' + cons.length + ' · 发票 ' + invs.length + '）</span>'
    + '<span style="flex:1"></span><span class="tv-muted">销项 ' + ptlMoney(tree.output_invoice_total || 0) + ' / 进项分包 ' + ptlMoney(tree.input_invoice_total || 0) + '</span></summary>'
    + '<div class="tv-dept-group-body">';
  if(cons.length){
    h += '<div class="tv-muted" style="font-size:11px;margin:2px 0">合同</div>'
      + cons.map(function(c){
          var isSub = c.contract_side === 'subcontract';
          if(TV.projectTreeDetail && TV.projectTreeDetail.remember) TV.projectTreeDetail.remember('contract', c.id, c);
          return '<div class="tv-row tv-pt-tl-click tv-pt-link-row" role="button" tabindex="0" data-pt-item-origin="contract" data-pt-item-id="' + esc(c.id) + '" style="gap:6px;font-size:12px" title="点击查看合同详情"><span class="tv-badge ' + (isSub ? 'amber' : 'blue') + '">' + (isSub ? '分包合同' : '甲方合同') + '</span><b>' + esc(c.contract_no || c.project_name || ('#' + c.id)) + '</b><span class="tv-muted">' + esc(c.customer_name || '') + '</span><span style="flex:1"></span><span class="tv-num">' + ptlMoney(c.total_amount) + '</span><span class="tv-pt-tl-hint">详情</span></div>';
        }).join('');
  }
  if(invs.length){
    h += '<div class="tv-muted" style="font-size:11px;margin:6px 0 2px">发票</div>'
      + invs.map(function(inv){
          var isIn = inv.invoice_side === 'input';
          var stTxt = inv.status === 'voided' ? '（作废）' : (inv.status === 'red_offset' ? '（红冲）' : '');
          if(TV.projectTreeDetail && TV.projectTreeDetail.remember) TV.projectTreeDetail.remember('invoice', inv.id, inv);
          return '<div class="tv-row tv-pt-tl-click tv-pt-link-row" role="button" tabindex="0" data-pt-item-origin="invoice" data-pt-item-id="' + esc(inv.id) + '" style="gap:6px;font-size:12px" title="点击查看发票详情"><span class="tv-badge ' + (isIn ? 'amber' : 'green') + '">' + (isIn ? '进项分包' : '销项发票') + '</span><b>' + esc(inv.invoice_no || ('#' + inv.id)) + esc(stTxt) + '</b><span class="tv-muted">' + esc(inv.issuer_entity || '') + ' → ' + esc(inv.buyer_name || '') + '</span><span style="flex:1"></span><span class="tv-num">' + ptlMoney(inv.amount) + '</span><span class="tv-pt-tl-hint">详情</span></div>';
        }).join('');
  }
  return h + '</div></details>';
}
TV.projectTreeLink = { attachSuggestControls: attachSuggestControls, openMergeModal: openMergeModal, openUnlinkedModal: openUnlinkedModal, aliasesBarHtml: aliasesBarHtml, linkedFinanceHtml: linkedFinanceHtml };
})();
`
