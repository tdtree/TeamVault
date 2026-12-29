/**
 * 待确认入库备选列表（表格 + 多选 + 一键确认入库 / 批量丢弃）。
 * 注册 TV.openBatchDraftsModal(onChanged, opts?)。
 */
export const draftBatchModalJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var TYPE_LABEL = { contract:'合同', invoice:'发票', payment:'实收款', quote:'报价', expiration:'到期提醒', deposit:'保证金', subcontract:'委外分包', project_track:'项目跟进', project_change:'项目变更', kb_doc:'知识文档', custom:'自定义' };
var ORIGIN_LABEL = { nas_auto:'NAS识别', upload:'上传', chat:'对话' };
var TABS = [
  ['', '全部'],
  ['invoice', '发票'],
  ['contract', '合同'],
  ['quote', '报价'],
  ['payment', '收款'],
  ['deposit', '保证金'],
  ['project_track', '跟进'],
  ['project_change', '变更'],
  ['expiration', '到期']
];
function briefFields(d){
  var f = (d && d.fields) || {};
  var t = String((d && d.record_type) || '');
  var parts = [];
  if (t === 'invoice') {
    if (f.buyer_name) parts.push(String(f.buyer_name));
    if (f.amount !== undefined && f.amount !== null && f.amount !== '') parts.push('¥' + f.amount);
    if (f.invoice_no) parts.push('票号:' + f.invoice_no);
    if (f.issue_date) parts.push(String(f.issue_date));
  } else if (t === 'contract') {
    if (f.customer_name) parts.push(String(f.customer_name));
    if (f.project_name) parts.push(String(f.project_name));
    if (f.total_amount !== undefined && f.total_amount !== null && f.total_amount !== '') parts.push('¥' + f.total_amount);
    if (f.contract_no) parts.push('号:' + f.contract_no);
    if (f.sign_date) parts.push(String(f.sign_date));
  } else {
    if (f.customer_name || f.payer_name || f.target_name || f.title) parts.push(String(f.customer_name || f.payer_name || f.target_name || f.title));
    if (f.amount !== undefined && f.amount !== null && f.amount !== '') parts.push('¥' + f.amount);
    if (f.quoted_date || f.pay_date || f.expire_date) parts.push(String(f.quoted_date || f.pay_date || f.expire_date));
  }
  return parts.join(' · ') || String((d && d.summary) || '—');
}
function openBatchDraftsModal(onChanged, opts){
  opts = opts || {};
  var state = { type:'', page:0, limit:50, total:0, allTotal:0, byType:{}, items:[], selected:{} };
  var html = '<div style="display:grid;gap:10px">'
    + '<div class="tv-row" style="gap:6px;flex-wrap:wrap;align-items:center" id="dbmTabs"></div>'
    + '<div class="tv-card" style="padding:8px 10px;background:var(--surface-2);display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
    + '<label class="tv-row" style="gap:4px;cursor:pointer"><input type="checkbox" id="dbmSelAll"><span>全选本页</span></label>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dbmSelReady">仅选信息齐全</button>'
    + '<span class="tv-muted" id="dbmSelInfo">已选 0 条</span>'
    + '<span style="flex:1"></span>'
    + (typeof opts.onOpenCards === 'function' ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dbmCardMode">卡片逐条编辑</button>' : '')
    + '<button type="button" class="tv-btn tv-btn-danger tv-btn-sm" id="dbmDiscard" disabled>批量丢弃</button>'
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dbmConfirm" disabled>一键确认入库</button>'
    + '</div>'
    + '<div id="dbmResult" class="tv-card" style="padding:8px 10px" hidden></div>'
    + '<div style="overflow-x:auto;max-height:54vh;overflow-y:auto"><table class="tv-table"><thead><tr>'
    + '<th style="width:32px"></th><th style="width:66px">类型</th><th>摘要 / 金额与日期</th><th style="width:84px">来源</th><th style="width:92px">状态</th><th style="width:66px">原件</th>'
    + '</tr></thead><tbody id="dbmBody"><tr><td colspan="6" class="tv-muted">正在加载入库备选列表…</td></tr></tbody></table></div>'
    + '<div class="tv-row" style="justify-content:space-between;align-items:center">'
    + '<span class="tv-muted" id="dbmPageInfo"></span>'
    + '<div class="tv-row" style="gap:6px">'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dbmPrev">上一页</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dbmNext">下一页</button></div></div></div>';
  var content = TV.modal('待确认入库备选（多选一键入库）', html);
  if (!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if (modal) { modal.style.maxWidth = '1060px'; modal.style.width = '96vw'; }

  function selectedIds(){
    return Object.keys(state.selected).filter(function(k){ return state.selected[k]; }).map(Number).filter(Boolean);
  }
  function updateBar(){
    var ids = selectedIds();
    var info = content.querySelector('#dbmSelInfo');
    if (info) info.textContent = '已选 ' + ids.length + ' 条';
    var okB = content.querySelector('#dbmConfirm');
    var dsB = content.querySelector('#dbmDiscard');
    if (okB) { okB.disabled = ids.length === 0; okB.textContent = ids.length ? ('一键确认入库 (' + ids.length + ')') : '一键确认入库'; }
    if (dsB) dsB.disabled = ids.length === 0;
    var allChk = content.querySelector('#dbmSelAll');
    if (allChk) {
      allChk.checked = state.items.length > 0 && state.items.every(function(it){ return Boolean(state.selected[it.id]); });
    }
  }
  function renderTabs(){
    var box = content.querySelector('#dbmTabs');
    if (!box) return;
    box.innerHTML = TABS.map(function(pair){
      var k = pair[0], label = pair[1];
      var cnt = k ? Number(state.byType[k] || 0) : Number(state.allTotal || 0);
      return '<button type="button" class="tv-chip' + (state.type === k ? ' active' : '') + '" data-dbm-tab="' + esc(k) + '">'
        + esc(label) + ' ' + cnt + '</button>';
    }).join('');
  }
  function renderRows(){
    var body = content.querySelector('#dbmBody');
    if (!body) return;
    if (!state.items.length) {
      body.innerHTML = '<tr><td colspan="6" class="tv-muted">当前筛选下没有待确认草稿。</td></tr>';
      return;
    }
    body.innerHTML = state.items.map(function(d){
      var miss = Array.isArray(d.missing_fields) ? d.missing_fields : [];
      var ready = miss.length === 0 && !d.duplicate_warning;
      var stBadge = d.duplicate_warning
        ? '<span class="tv-badge red" title="' + esc(d.duplicate_warning) + '">疑重复</span>'
        : (ready ? '<span class="tv-badge green">齐全</span>' : '<span class="tv-badge amber" title="缺少：' + esc(miss.join(',')) + '">缺项</span>');
      var ref = String(d.source_ref || '');
      var pv = (ref && ref.indexOf('chat:') !== 0)
        ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-dbm-pv="' + esc(ref) + '" data-dbm-pt="' + esc(d.summary || '原件') + '">预览</button>'
        : '<span class="tv-muted">—</span>';
      return '<tr><td><input type="checkbox" data-dbm-chk="' + esc(d.id) + '"' + (state.selected[d.id] ? ' checked' : '') + '></td>'
        + '<td><span class="tv-badge blue">' + esc(TYPE_LABEL[d.record_type] || d.record_type) + '</span></td>'
        + '<td><div style="font-weight:500">' + esc(d.summary || '待确认记录') + '</div>'
        + '<div class="tv-muted">' + esc(briefFields(d)) + '</div></td>'
        + '<td class="tv-muted">' + esc(ORIGIN_LABEL[d.source_origin] || d.source_origin || '') + '</td>'
        + '<td>' + stBadge + '</td><td>' + pv + '</td></tr>';
    }).join('');
  }
  async function load(){
    var body = content.querySelector('#dbmBody');
    if (body) body.innerHTML = '<tr><td colspan="6" class="tv-muted">正在加载…</td></tr>';
    var qs = 'status=pending&withMeta=1&limit=' + state.limit + '&offset=' + (state.page * state.limit);
    if (state.type) qs += '&record_type=' + encodeURIComponent(state.type);
    try {
      var res = await TV.api('GET', '/api/drafts?' + qs);
      var items = Array.isArray(res) ? res : ((res && res.items) || []);
      state.items = items;
      state.total = Array.isArray(res) ? items.length : Number((res && res.total) || 0);
      state.allTotal = Array.isArray(res) ? items.length : Number((res && res.allTotal) || state.total);
      state.byType = (res && res.byType) || {};
      state.selected = {};
      renderTabs();
      renderRows();
      updateBar();
      var pInfo = content.querySelector('#dbmPageInfo');
      if (pInfo) {
        var start = state.total ? (state.page * state.limit + 1) : 0;
        var end = Math.min(state.total, state.page * state.limit + state.items.length);
        pInfo.textContent = '共 ' + state.total + ' 条 · 当前 ' + start + ' - ' + end;
      }
      var prev = content.querySelector('#dbmPrev'), next = content.querySelector('#dbmNext');
      if (prev) prev.disabled = state.page <= 0;
      if (next) next.disabled = (state.page + 1) * state.limit >= state.total;
    } catch (e) {
      if (body) body.innerHTML = '<tr><td colspan="6" class="tv-error">' + esc((e && e.message) || '加载失败') + '</td></tr>';
    }
  }
  function showResult(text, failedList){
    var box = content.querySelector('#dbmResult');
    if (!box) return;
    box.removeAttribute('hidden');
    var html = '<b>' + esc(text) + '</b>';
    if (failedList && failedList.length) {
      html += '<div class="tv-muted" style="margin-top:4px;max-height:90px;overflow:auto">'
        + failedList.slice(0, 15).map(function(f){ return '#' + esc(f.id) + '：' + esc(f.reason); }).join('<br>')
        + (failedList.length > 15 ? ('<br>…另有 ' + (failedList.length - 15) + ' 条') : '') + '</div>';
    }
    box.innerHTML = html;
  }
  content.onclick = function(ev){
    var t = ev.target;
    if (!t || !t.closest) return;
    var tab = t.closest('[data-dbm-tab]');
    if (tab) { state.type = tab.getAttribute('data-dbm-tab') || ''; state.page = 0; load(); return; }
    var pv = t.closest('[data-dbm-pv]');
    if (pv && TV.previewFile) { TV.previewFile(pv.getAttribute('data-dbm-pv'), pv.getAttribute('data-dbm-pt') || '原件预览'); }
  };
  content.onchange = function(ev){
    var t = ev.target;
    if (!t) return;
    if (t.id === 'dbmSelAll') {
      state.items.forEach(function(it){ state.selected[it.id] = Boolean(t.checked); });
      renderRows(); updateBar(); return;
    }
    var id = t.getAttribute && t.getAttribute('data-dbm-chk');
    if (id) { state.selected[id] = Boolean(t.checked); updateBar(); }
  };
  var readyBtn = content.querySelector('#dbmSelReady');
  if (readyBtn) readyBtn.onclick = function(){
    state.selected = {};
    state.items.forEach(function(it){
      var miss = Array.isArray(it.missing_fields) ? it.missing_fields : [];
      if (miss.length === 0 && !it.duplicate_warning) state.selected[it.id] = true;
    });
    renderRows(); updateBar();
  };
  var cardBtn = content.querySelector('#dbmCardMode');
  if (cardBtn) cardBtn.onclick = function(){ TV.closeModal(); opts.onOpenCards(); };
  var prevBtn = content.querySelector('#dbmPrev'), nextBtn = content.querySelector('#dbmNext');
  if (prevBtn) prevBtn.onclick = function(){ if (state.page > 0) { state.page--; load(); } };
  if (nextBtn) nextBtn.onclick = function(){ if ((state.page + 1) * state.limit < state.total) { state.page++; load(); } };
  var okBtn = content.querySelector('#dbmConfirm');
  if (okBtn) okBtn.onclick = async function(){
    var ids = selectedIds(); if (!ids.length) return;
    if (typeof TV.confirmDialog === 'function') {
      var yes = await TV.confirmDialog('一键确认入库', '将尝试把已选 ' + ids.length + ' 条备选草稿写入正式台账（缺必填项或疑似重复项会被自动跳过并提示原因）。确定继续吗？');
      if (!yes) return;
    }
    okBtn.disabled = true; okBtn.textContent = '入库中…';
    TV.api('POST', '/api/drafts/batch-confirm', { draftIds: ids }).then(function(r){
      var msg = '成功入库 ' + Number(r.confirmed || 0) + ' 条' + ((r.failed && r.failed.length) ? ('，跳过/失败 ' + r.failed.length + ' 条') : '');
      showResult(msg, r.failed || []);
      TV.toast(msg, (r.confirmed > 0 ? 'ok' : 'warn'));
      load();
      if (typeof onChanged === 'function') onChanged();
    }).catch(function(e){ okBtn.disabled = false; updateBar(); TV.toast((e && e.message) || '批量入库失败', 'err'); });
  };
  var dsBtn = content.querySelector('#dbmDiscard');
  if (dsBtn) dsBtn.onclick = async function(){
    var ids = selectedIds(); if (!ids.length) return;
    if (typeof TV.confirmDialog === 'function') {
      var yes = await TV.confirmDialog('批量丢弃草稿', '确定丢弃已选 ' + ids.length + ' 条草稿吗？丢弃后不会写入正式台账。');
      if (!yes) return;
    }
    dsBtn.disabled = true; dsBtn.textContent = '丢弃中…';
    TV.api('POST', '/api/drafts/batch-discard', { draftIds: ids }).then(function(r){
      dsBtn.textContent = '批量丢弃';
      var msg = '已丢弃 ' + Number(r.discarded || 0) + ' 条' + ((r.failed && r.failed.length) ? ('，失败 ' + r.failed.length + ' 条') : '');
      showResult(msg, r.failed || []);
      TV.toast(msg, 'ok');
      load();
      if (typeof onChanged === 'function') onChanged();
    }).catch(function(e){ dsBtn.disabled = false; dsBtn.textContent = '批量丢弃'; TV.toast((e && e.message) || '批量丢弃失败', 'err'); });
  };
  load();
}
TV.openBatchDraftsModal = openBatchDraftsModal;
})();
`
