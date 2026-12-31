/**
 * 超期 RAG 自动清理管理弹窗（独立模块，保持单文件 <= 300 行）：
 * - 展示 L2/L3 宽限期策略、数据库体积与空闲可回收空间
 * - 触发异步分批清理时立即禁用按钮、显示实时进度条并自动轮询
 * - 支持管理员清理存量 >2MB parse_cache.chunks_json
 */
export const ragCleanupModalJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function fmtSize(bytes){
  var n = Number(bytes || 0);
  if (!isFinite(n) || n <= 0) return '0 B';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}
function isAdm(){
  var m = TV.state && TV.state.me;
  return Boolean(m && (m.is_admin || (m.permissions && m.permissions.is_admin)));
}
function ragCleanupModal(){
  var html = '<div style="display:grid;gap:10px">'
    + '<div id="tvRagClPolicy" class="tv-card" style="padding:10px;background:var(--surface-2)">正在加载宽限期策略…</div>'
    + '<div id="tvRagClProg" class="tv-card" style="padding:8px 10px" hidden></div>'
    + '<div class="tv-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
    + '<span id="tvRagClStats" class="tv-muted"></span><span style="flex:1"></span>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tvRagClPruneCache" hidden>清理超大缓存</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tvRagClRunExp">立即清理已到期项</button>'
    + '<button type="button" class="tv-btn tv-btn-danger tv-btn-sm" id="tvRagClRunAll">全部立即清理</button></div>'
    + '<div id="tvRagClDb" class="tv-muted"></div>'
    + '<div style="overflow-x:auto"><table class="tv-table"><thead><tr>'
    + '<th>空间</th><th>文件</th><th>原级别</th><th>剩余天数</th><th>文档数</th>'
    + '</tr></thead><tbody id="tvRagClBody"><tr><td colspan="5" class="tv-muted">正在加载…</td></tr></tbody></table></div>'
    + '<div class="tv-muted">清理只删除旧的 RAG 切片、全文索引与向量，绝不删除文件索引（Ctrl+K 仍可秒搜文件名）或 NAS 原文件；批量清理在后台分批执行，不会卡住其他操作。</div></div>';
  var content = TV.modal('超期 RAG 自动清理', html);
  if (!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if (modal) { modal.style.maxWidth = '840px'; modal.style.width = '94vw'; }
  var pollTimer = null;
  var wasRunning = false;
  var bExp = content.querySelector('#tvRagClRunExp');
  var bAll = content.querySelector('#tvRagClRunAll');
  var bPrune = content.querySelector('#tvRagClPruneCache');
  if (bPrune && isAdm()) bPrune.removeAttribute('hidden');

  function setBusy(running, mode){
    if (bExp) { bExp.disabled = running; bExp.textContent = (running && mode === 'expired') ? '清理中…' : '立即清理已到期项'; }
    if (bAll) { bAll.disabled = running; bAll.textContent = (running && mode !== 'expired') ? '清理中…' : '全部立即清理'; }
  }
  function renderProg(cl){
    var box = content.querySelector('#tvRagClProg');
    if (!box) return;
    if (!cl || (!cl.running && !cl.lastError)) { box.setAttribute('hidden', 'hidden'); return; }
    box.removeAttribute('hidden');
    if (cl.running) {
      var tot = Math.max(0, Number(cl.totalFiles || 0));
      var done = Math.max(0, Number(cl.purgedFiles || 0));
      var pct = tot > 0 ? Math.min(100, Math.round(done * 100 / tot)) : 0;
      box.innerHTML = '<div class="tv-row" style="justify-content:space-between;margin-bottom:6px">'
        + '<b>后台清理进行中（' + (cl.mode === 'all' ? '全部待清理项' : '已到期项') + '）</b>'
        + '<span class="tv-muted">' + done + ' / ' + tot + ' 个文件 · 已清 ' + Number(cl.purgedDocs || 0) + ' 份旧索引</span></div>'
        + '<div class="tv-mini-bar"><span style="width:' + pct + '%"></span></div>';
    } else if (cl.lastError) {
      box.innerHTML = '<span class="tv-error">上次清理出错：' + esc(cl.lastError) + '</span>';
    }
  }
  function stopPoll(){
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }
  function schedulePoll(){
    stopPoll();
    if (!content.isConnected) return;
    pollTimer = setTimeout(function(){ if (content.isConnected) load(); }, 1500);
  }
  async function load(){
    if (!content.isConnected) { stopPoll(); return; }
    try {
      var res = await TV.api('GET', '/api/kb/rag-cleanup');
      if (!content.isConnected) return;
      var p = (res && res.policy) || { l2Days: 14, l3Days: 30 };
      var polEl = content.querySelector('#tvRagClPolicy');
      if (polEl && !polEl.querySelector('#tvClSavePol')) {
        polEl.innerHTML = isAdm()
          ? '<div class="tv-row" style="gap:10px;flex-wrap:wrap;align-items:center">'
            + '<b>自动清理宽限期</b>'
            + '<label class="tv-row" style="gap:4px"><span class="tv-muted">L2 全文</span><input class="tv-input" id="tvClL2" type="number" min="1" max="365" value="' + Number(p.l2Days) + '" style="width:68px"><span class="tv-muted">天</span></label>'
            + '<label class="tv-row" style="gap:4px"><span class="tv-muted">L3 智能识字与入账</span><input class="tv-input" id="tvClL3" type="number" min="1" max="365" value="' + Number(p.l3Days) + '" style="width:68px"><span class="tv-muted">天</span></label>'
            + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="tvClSavePol">保存策略</button></div>'
          : '<b>自动清理宽限期</b>：<span class="tv-muted">L2 全文 ' + Number(p.l2Days) + ' 天 · L3 智能识字与入账 ' + Number(p.l3Days) + ' 天</span>';
        var sv = content.querySelector('#tvClSavePol');
        if (sv) sv.onclick = function(){
          sv.disabled = true; sv.textContent = '保存中…';
          TV.api('PUT', '/api/kb/rag-cleanup/policy', {
            l2Days: Number(content.querySelector('#tvClL2').value) || 14,
            l3Days: Number(content.querySelector('#tvClL3').value) || 30
          }).then(function(){
            sv.disabled = false; sv.textContent = '保存策略';
            TV.toast('宽限期策略已保存', 'ok'); load();
          }).catch(function(e){
            sv.disabled = false; sv.textContent = '保存策略';
            TV.toast((e && e.message) || '保存失败', 'err');
          });
        };
      }
      var stEl = content.querySelector('#tvRagClStats');
      if (stEl) stEl.textContent = '待清理 ' + Number(res.total || 0) + ' 个文件（其中已到期 ' + Number(res.expiredCount || 0) + ' 个）';
      var dbEl = content.querySelector('#tvRagClDb');
      if (dbEl && res.dbStats && Number(res.dbStats.dbBytes) > 0) {
        dbEl.textContent = '主库体积 ' + fmtSize(res.dbStats.dbBytes) + ' · 其中删除后可回收空闲页 ' + fmtSize(res.dbStats.reclaimableBytes);
      }
      var cl = res && res.cleanup ? res.cleanup : null;
      var running = Boolean(cl && cl.running);
      setBusy(running, cl ? cl.mode : '');
      renderProg(cl);
      if (running) {
        wasRunning = true;
        schedulePoll();
      } else if (wasRunning) {
        wasRunning = false;
        TV.toast('后台清理已完成：处理 ' + Number(cl.purgedFiles || 0) + ' 个文件，清除 ' + Number(cl.purgedDocs || 0) + ' 份旧索引', 'ok');
      }
      var body = content.querySelector('#tvRagClBody');
      var items = (res && Array.isArray(res.items)) ? res.items : [];
      if (!body) return;
      if (!items.length) {
        body.innerHTML = '<tr><td colspan="5" class="tv-muted">当前没有已移出范围、等待清理的历史 RAG 索引。</td></tr>';
        return;
      }
      body.innerHTML = items.map(function(it){
        var badge = TV.indexLevelBadge ? TV.indexLevelBadge(it.prev_level, '', false) : esc(it.prev_level);
        return '<tr><td>' + esc(it.space_name || ('#' + it.space_id)) + '</td>'
          + '<td>' + esc(it.rel_path || '') + '</td>'
          + '<td>' + badge + '</td>'
          + '<td>' + (it.expired ? '<span class="tv-badge red">已到期</span>' : (Number(it.days_left || 0) + ' 天')) + '</td>'
          + '<td>' + Number(it.doc_count || 0) + '</td></tr>';
      }).join('');
    } catch (e) {
      var bodyErr = content.querySelector('#tvRagClBody');
      if (bodyErr) bodyErr.innerHTML = '<tr><td colspan="5" class="tv-error">' + esc((e && e.message) || '加载失败') + '</td></tr>';
      setBusy(false, '');
    }
  }
  async function runClean(all){
    if (all && typeof TV.confirmDialog === 'function') {
      var ok = await TV.confirmDialog('全部立即清理', '将立即清除所有已移出 RAG 范围的旧切片与向量（包含未到宽限期的项），但保留 Ctrl+K 文件搜索索引与 NAS 原文件。确定继续吗？');
      if (!ok) return;
    }
    setBusy(true, all ? 'all' : 'expired');
    TV.api('POST', '/api/kb/rag-cleanup/run', { includeNotExpired: Boolean(all), async: true }).then(function(r){
      if (r && r.async) {
        if (r.started === false) {
          TV.toast('已有清理任务正在后台执行中，请等待进度完成', 'warn');
        } else if (Number(r.targetCount || 0) === 0) {
          TV.toast(all ? '当前没有可清理的旧索引' : '当前没有已到期需要清理的旧索引', 'ok');
        } else {
          TV.toast('已启动后台清理，预计处理 ' + Number(r.targetCount || 0) + ' 个文件', 'ok');
        }
        wasRunning = Number((r && r.targetCount) || 0) > 0 || (r && r.started === false);
        renderProg(r.cleanup);
        schedulePoll();
      } else {
        setBusy(false, '');
        TV.toast('已清理 ' + Number((r && r.purgedFiles) || 0) + ' 个文件的旧索引（' + Number((r && r.purgedDocs) || 0) + ' 份）', 'ok');
        load();
      }
    }).catch(function(e){
      setBusy(false, '');
      TV.toast((e && e.message) || '清理失败', 'err');
    });
  }
  if (bExp) bExp.onclick = function(){ runClean(false); };
  if (bAll) bAll.onclick = function(){ runClean(true); };
  if (bPrune) bPrune.onclick = function(){
    bPrune.disabled = true; bPrune.textContent = '清理中…';
    TV.api('POST', '/api/kb/rag-cleanup/prune-cache', {}).then(function(r){
      bPrune.disabled = false; bPrune.textContent = '清理超大缓存';
      TV.toast('已精简 ' + Number((r && r.cleared) || 0) + ' 条超大解析缓存记录', 'ok');
      load();
    }).catch(function(e){
      bPrune.disabled = false; bPrune.textContent = '清理超大缓存';
      TV.toast((e && e.message) || '操作失败', 'err');
    });
  };
  load();
}
TV.ragCleanupModal = ragCleanupModal;
})();
`
