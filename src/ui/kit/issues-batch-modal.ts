/**
 * 需要人工处理的文件（超页待手动识字 / 加密跳过）批量一键处理弹窗。
 * 注册 TV.openIssuesBatchModal(onChanged)。
 */
export const issuesBatchModalJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function openIssuesBatchModal(onChanged, initialStatus){
  var st = { spaceId:0, status:initialStatus||'', page:0, limit:50, total:0, byStatus:{}, errorCount:0, spaces:[], items:[], selected:{}, selectAllFiltered:false };
  var html = '<div style="display:grid;gap:10px">'
    + '<div class="tv-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
    + '<select class="tv-select" id="ibmSpace"><option value="0">全部空间</option></select>'
    + '<span id="ibmChips" class="tv-row" style="gap:6px"></span>'
    + '<span style="flex:1"></span>'
    + '<span class="tv-muted" id="ibmScopeHint"></span></div>'
    + '<div class="tv-card" style="padding:8px 10px;background:var(--surface-2);display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
    + '<label class="tv-row" style="gap:4px;cursor:pointer"><input type="checkbox" id="ibmSelAll"><span>全选本页</span></label>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ibmSelFiltered">全选筛选全部</button>'
    + '<span class="tv-muted" id="ibmSelInfo">未勾选时可对当前筛选全部执行</span>'
    + '<span style="flex:1"></span>'
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-ibm-act="set_meta_only">一键转为 L1 仅文件</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ibm-act="set_text_only">转为 L2 全文</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ibm-act="requeue_ocr">重新入队识字</button>'
    + '<button type="button" class="tv-btn tv-btn-danger tv-btn-sm" data-ibm-act="ignore">忽略移除索引</button></div>'
    + '<div id="ibmResult" class="tv-muted" style="display:none;padding:6px 10px;border-radius:var(--radius-sm);background:var(--primary-soft);color:var(--primary)"></div>'
    + '<div style="overflow-x:auto;max-height:54vh;overflow-y:auto"><table class="tv-table"><thead><tr>'
    + '<th style="width:32px"></th><th style="width:140px">空间</th><th>文件与原因</th><th style="width:104px">状态</th><th style="width:66px">原件</th>'
    + '</tr></thead><tbody id="ibmBody"><tr><td colspan="5" class="tv-muted">正在加载…</td></tr></tbody></table></div>'
    + '<div class="tv-row" style="justify-content:space-between;align-items:center">'
    + '<span class="tv-muted" id="ibmPageInfo"></span>'
    + '<div class="tv-row" style="gap:6px">'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ibmPrev">上一页</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ibmNext">下一页</button></div></div>'
    + '<div class="tv-muted">提示：「转为 L1 仅文件」立刻消除待处理提示并保留 Ctrl+K 文件搜索（0 模型开销）；「重新入队识字」走后台队列，单批最多入队 100 项，不会阻塞页面；所有操作均不改动 NAS 原文件。</div></div>';
  var content = TV.modal('批量处理人工待处理文件', html);
  if (!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if (modal) { modal.style.maxWidth = '1060px'; modal.style.width = '96vw'; }

  function selectedIds(){
    return Object.keys(st.selected).filter(function(k){ return st.selected[k]; }).map(Number).filter(Boolean);
  }
  function updateBar(){
    var ids = selectedIds();
    var info = content.querySelector('#ibmSelInfo');
    if (info) {
      if (st.selectAllFiltered) info.textContent = '已全选当前筛选全部 ' + st.total + ' 项（跨页生效）';
      else if (ids.length) info.textContent = '已选 ' + ids.length + ' 项（仅处理勾选）';
      else info.textContent = '未勾选：点击操作将作用于当前筛选全部 ' + st.total + ' 项';
    }
    var allChk = content.querySelector('#ibmSelAll');
    if (allChk) allChk.checked = st.items.length > 0 && (st.selectAllFiltered || st.items.every(function(it){ return Boolean(st.selected[it.id]); }));
    var sfBtn = content.querySelector('#ibmSelFiltered');
    if (sfBtn) {
      sfBtn.disabled = st.total === 0;
      sfBtn.textContent = st.selectAllFiltered ? ('取消全选全部 (' + st.total + ')') : ('全选筛选全部 (' + st.total + ')');
      sfBtn.className = 'tv-btn tv-btn-sm ' + (st.selectAllFiltered ? 'tv-btn-primary' : 'tv-btn-ghost');
    }
  }
  function showResult(msg){
    var el = content.querySelector('#ibmResult');
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? 'block' : 'none';
  }
  function renderFilters(){
    var sel = content.querySelector('#ibmSpace');
    if (sel) {
      var opts = '<option value="0"' + (st.spaceId === 0 ? ' selected' : '') + '>全部空间</option>';
      st.spaces.forEach(function(sp){
        opts += '<option value="' + esc(sp.id) + '"' + (Number(sp.id) === st.spaceId ? ' selected' : '') + '>'
          + esc(sp.name) + ' (' + Number(sp.count || 0) + ')</option>';
      });
      sel.innerHTML = opts;
    }
    var chips = content.querySelector('#ibmChips');
    if (chips) {
      var c1 = Number(st.byStatus.ocr_capped || 0), c2 = Number(st.byStatus.encrypted_skipped || 0), c3 = Number(st.errorCount || 0);
      chips.innerHTML = ''
        + '<button type="button" class="tv-chip' + (st.status === '' ? ' active' : '') + '" data-ibm-st="">待处理 ' + (c1 + c2) + '</button>'
        + '<button type="button" class="tv-chip' + (st.status === 'ocr_capped' ? ' active' : '') + '" data-ibm-st="ocr_capped">超页待识字 ' + c1 + '</button>'
        + '<button type="button" class="tv-chip' + (st.status === 'encrypted_skipped' ? ' active' : '') + '" data-ibm-st="encrypted_skipped">加密跳过 ' + c2 + '</button>'
        + '<button type="button" class="tv-chip' + (st.status === 'error' ? ' active' : '') + '" data-ibm-st="error">解析异常 ' + c3 + '</button>';
    }
  }
  function renderRows(){
    var body = content.querySelector('#ibmBody');
    if (!body) return;
    if (!st.items.length) {
      body.innerHTML = '<tr><td colspan="5" class="tv-muted">当前筛选下没有需要人工处理的文件。</td></tr>';
      return;
    }
    body.innerHTML = st.items.map(function(f){
      var isCap = f.status === 'ocr_capped';
      var isErr = f.status === 'error';
      var badgeCls = isErr ? 'red' : 'amber';
      var badgeTxt = isErr ? '解析异常' : (isCap ? '超页待识字' : '加密跳过');
      var ref = 'nas:' + f.space_id + ':' + String(f.rel_path || '');
      return '<tr><td><input type="checkbox" data-ibm-chk="' + esc(f.id) + '"' + ((st.selectAllFiltered || st.selected[f.id]) ? ' checked' : '') + '></td>'
        + '<td class="tv-muted">' + esc(f.space_name || ('#' + f.space_id)) + '</td>'
        + '<td><div style="word-break:break-all">' + esc(f.rel_path || '') + '</div>'
        + (f.error_msg ? '<div class="tv-muted">' + esc(String(f.error_msg).slice(0, 140)) + '</div>' : '') + '</td>'
        + '<td><span class="tv-badge ' + badgeCls + '">' + badgeTxt + '</span></td>'
        + '<td><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ibm-pv="' + esc(ref) + '" data-ibm-pt="' + esc(f.rel_path || '原件') + '">预览</button></td></tr>';
    }).join('');
  }
  async function load(){
    var body = content.querySelector('#ibmBody');
    if (body) body.innerHTML = '<tr><td colspan="5" class="tv-muted">正在加载…</td></tr>';
    var qs = 'limit=' + st.limit + '&offset=' + (st.page * st.limit);
    if (st.spaceId) qs += '&spaceId=' + st.spaceId;
    if (st.status) qs += '&status=' + encodeURIComponent(st.status);
    try {
      var res = await TV.api('GET', '/api/kb/issues?' + qs);
      st.items = (res && res.items) || [];
      st.total = Number((res && res.total) || 0);
      st.byStatus = (res && res.byStatus) || {};
      st.errorCount = Number((res && res.errorCount) || 0);
      st.spaces = (res && res.spaces) || [];
      st.selected = {};
      if (st.total === 0) st.selectAllFiltered = false;
      renderFilters();
      renderRows();
      updateBar();
      var pInfo = content.querySelector('#ibmPageInfo');
      if (pInfo) {
        var s = st.total ? (st.page * st.limit + 1) : 0;
        var e = Math.min(st.total, st.page * st.limit + st.items.length);
        pInfo.textContent = '共 ' + st.total + ' 项 · 当前 ' + s + ' - ' + e;
      }
      var prev = content.querySelector('#ibmPrev'), next = content.querySelector('#ibmNext');
      if (prev) prev.disabled = st.page <= 0;
      if (next) next.disabled = (st.page + 1) * st.limit >= st.total;
    } catch (e) {
      if (body) body.innerHTML = '<tr><td colspan="5" class="tv-error">' + esc((e && e.message) || '加载失败') + '</td></tr>';
    }
  }
  function setBtnsDisabled(disabled){
    var btns = content.querySelectorAll('[data-ibm-act]');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = disabled;
  }
  async function runAction(action, btn){
    var useAll = st.selectAllFiltered || selectedIds().length === 0;
    var ids = useAll ? [] : selectedIds();
    var count = useAll ? st.total : ids.length;
    if (!count) { TV.toast('当前没有可处理的文件', 'warn'); return; }
    var labelMap = {
      set_meta_only: '转为 L1 仅文件（永久锁定 L1、消除提示、保留搜索）',
      set_text_only: '转为 L2 全文（锁定 L2、提取可用文本层、跳过扫描页识字）',
      requeue_ocr: '重新入队识字（单批最多入队 100 项）',
      ignore: '忽略并移除索引（不动 NAS 原文件）'
    };
    if (typeof TV.confirmDialog === 'function') {
      var yes = await TV.confirmDialog('确认批量操作', '将对' + (useAll ? ('当前筛选全部 ' + st.total + ' 项') : ('已选 ' + ids.length + ' 项')) + '执行：' + (labelMap[action] || action) + '。确定继续吗？');
      if (!yes) return;
    }
    var orig = btn.textContent;
    setBtnsDisabled(true); btn.textContent = '处理中…';
    var payload = { action: action };
    if (useAll) payload.scope = { spaceId: st.spaceId || undefined, status: st.status || undefined };
    else payload.fileIds = ids;
    TV.api('POST', '/api/kb/issues/batch-action', payload).then(function(r){
      setBtnsDisabled(false); btn.textContent = orig;
      var msg = '已处理 ' + Number((r && r.affected) || 0) + ' 项'
        + (r && r.queued ? ('（立即入队 ' + r.queued + ' 项') : '')
        + (r && r.deferred ? ((r && r.queued ? '，' : '（') + '其余 ' + r.deferred + ' 项随自动扫描处理') : '')
        + ((r && (r.queued || r.deferred)) ? '）' : '')
        + (r && r.skipped ? ('（跳过 ' + r.skipped + ' 项）') : '');
      st.selectAllFiltered = false;
      st.page = 0;
      showResult(msg);
      TV.toast(msg, 'ok');
      load();
      if (typeof onChanged === 'function') onChanged();
    }).catch(function(e){
      setBtnsDisabled(false); btn.textContent = orig;
      TV.toast((e && e.message) || '批量处理失败', 'err');
    });
  }
  content.onclick = function(ev){
    var t = ev.target; if (!t || !t.closest) return;
    if (t.closest('#ibmSelFiltered')) {
      if (!st.total) return;
      st.selectAllFiltered = !st.selectAllFiltered;
      st.selected = {};
      renderRows(); updateBar(); return;
    }
    var chip = t.closest('[data-ibm-st]');
    if (chip) { st.status = chip.getAttribute('data-ibm-st') || ''; st.page = 0; st.selectAllFiltered = false; load(); return; }
    var pv = t.closest('[data-ibm-pv]');
    if (pv && TV.previewFile) { TV.previewFile(pv.getAttribute('data-ibm-pv'), pv.getAttribute('data-ibm-pt') || '原件预览'); return; }
    var act = t.closest('[data-ibm-act]');
    if (act) runAction(act.getAttribute('data-ibm-act'), act);
  };
  content.onchange = function(ev){
    var t = ev.target; if (!t) return;
    if (t.id === 'ibmSpace') { st.spaceId = Number(t.value) || 0; st.page = 0; st.selectAllFiltered = false; load(); return; }
    if (t.id === 'ibmSelAll') {
      st.selectAllFiltered = false;
      st.items.forEach(function(it){ st.selected[it.id] = Boolean(t.checked); });
      renderRows(); updateBar(); return;
    }
    var id = t.getAttribute && t.getAttribute('data-ibm-chk');
    if (id) {
      if (st.selectAllFiltered) {
        st.selectAllFiltered = false;
        st.items.forEach(function(it){ st.selected[it.id] = true; });
      }
      st.selected[id] = Boolean(t.checked);
      updateBar();
    }
  };
  var prevBtn = content.querySelector('#ibmPrev'), nextBtn = content.querySelector('#ibmNext');
  if (prevBtn) prevBtn.onclick = function(){ if (st.page > 0) { st.page--; load(); } };
  if (nextBtn) nextBtn.onclick = function(){ if ((st.page + 1) * st.limit < st.total) { st.page++; load(); } };
  load();
}
TV.openIssuesBatchModal = openIssuesBatchModal;
})();
`
