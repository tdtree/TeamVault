/**
 * 共享的四级索引徽章与单文件覆写浮层（供文件浏览器与 Ctrl+K 搜索弹窗复用）。
 * 使用独立浮层容器，避免覆盖底层 TV.modal 弹窗。
 */
export const fileLevelJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var LEVEL_LABEL = {
  ignore: '已忽略',
  meta_only: 'L1 仅文件',
  text_only: 'L2 全文',
  full_rag: 'L3 核心RAG'
};
function levelLabel(lv){
  var k = String(lv || 'meta_only');
  return LEVEL_LABEL[k] || 'L1 仅文件';
}
function levelBadge(lv, parseStatus, override, extra){
  var ps = String(parseStatus || '');
  extra = extra || {};
  var oosDays = (extra.oosDaysLeft !== undefined && extra.oosDaysLeft !== null && extra.oosDaysLeft !== '')
    ? Number(extra.oosDaysLeft) : null;
  if (ps === 'ocr_capped') {
    return '<span class="tv-badge amber" title="超过单文件自动识字上限，点击可手动触发">超页待识字</span>';
  }
  if (ps === 'ocr_deferred') {
    return '<span class="tv-badge amber" title="识字服务暂不可达，稍后自动重试">待识字</span>';
  }
  if (ps === 'failed') {
    return '<span class="tv-badge red">解析失败</span>';
  }
  var k = String(lv || 'meta_only');
  if (k === 'meta_only' && oosDays !== null && !isNaN(oosDays)) {
    return '<span class="tv-badge amber" title="已移出问答范围，保留旧索引，约 ' + oosDays + ' 天后自动清除（保留文件搜索）">待清·' + oosDays + '天</span>';
  }
  var cls = k === 'full_rag' ? 'green' : (k === 'text_only' ? 'blue' : '');
  var star = override ? ' *' : '';
  var tip = extra.tip || (override ? '已手动指定级别' : '点击可切换 L1 / L2 / L3');
  return '<span class="tv-badge ' + cls + '" style="cursor:pointer" title="' + esc(tip) + '">' + esc(levelLabel(k) + star) + '</span>';
}
function ragSwitchHtml(level, attrs, title){
  var k = String(level || 'meta_only');
  var on = (k === 'text_only' || k === 'full_rag');
  var cls = 'tv-switch' + (on ? ' on' : '') + (k === 'full_rag' ? ' l3' : '');
  return '<button type="button" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" class="' + cls + '" ' + (attrs || '') + ' title="' + esc(title || (on ? '点击关闭 RAG（移出问答）' : '点击开启 RAG 并自选 L2/L3')) + '"></button>';
}
function closePop(){
  var old = document.getElementById('tv-file-lvl-pop');
  if (old && old.parentNode) old.parentNode.removeChild(old);
}
async function applyOverride(spaceId, fileId, payload, onDone){
  try{
    var res = await TV.api('POST', '/api/spaces/' + spaceId + '/files/' + fileId + '/override-level', payload);
    var msg = payload.level === 'full_rag'
      ? (payload.forceOcr ? '已完成单文件识字并加入语义问答' : '已加入语义问答（L3）')
      : (payload.level === 'meta_only' ? '已移出语义问答，仅保留文件搜索（L1）'
        : (payload.level === 'text_only' ? '已设为全文检索（L2）' : '已恢复空间默认规则'));
    if (res && res.status === 'ocr_capped') {
      msg = '仍未完成全部识字：' + String(res.error_msg || '请检查视觉模型配置');
      TV.toast(msg, 'warn');
    } else if (res && res.restored) {
      TV.toast('已从宽限期秒恢复问答索引（免重解析）', 'ok');
    } else {
      TV.toast(msg, 'ok');
    }
    closePop();
    if (typeof onDone === 'function') onDone(res);
  }catch(e){
    TV.toast((e && e.message) || '操作失败', 'err');
  }
}
function openFolderLevelModal(opts){
  opts = opts || {};
  var sid = Number(opts.spaceId || 0);
  var dirPath = String(opts.path || '');
  if (!sid || !dirPath) { TV.toast('缺少目录路径', 'warn'); return; }
  closePop();
  var wrap = document.createElement('div');
  wrap.id = 'tv-file-lvl-pop';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center';
  var srcLabel = opts.ruleSource === 'direct' ? '本目录已设定' : (opts.ruleSource === 'parent' ? '继承上级目录规则' : '继承空间默认');
  var curBadge = levelBadge(opts.level, '', opts.ruleSource === 'direct', { tip: srcLabel });
  var noteVal = String(opts.contextNote || '');
  var ocrChecked = opts.allowOcr !== false;
  wrap.innerHTML = '<div class="tv-modal-mask" data-flp-close="1" style="position:fixed;inset:0"></div>'
    + '<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;max-width:460px;width:92vw">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">目录 RAG 设置 · ' + esc(String(opts.name || dirPath)) + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-flp-close="1">关闭</button></div>'
    + '<div class="tv-modal-body" style="display:grid;gap:8px">'
    + '<div class="tv-row" style="gap:8px;align-items:center"><span class="tv-muted">当前：</span>' + curBadge + '<span class="tv-muted">' + esc(srcLabel) + '</span></div>'
    + '<div class="tv-muted">请选择该目录的索引等级（目录内仍受文件格式与单文件覆写规则约束）：</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fld-act="text_only">开启 L2 全文（不耗模型，可搜正文）</button>'
    + '<button type="button" class="tv-btn tv-btn-primary" data-fld-act="full_rag">开启 L3 核心RAG（向量语义问答）</button>'
    + '<label class="tv-row" style="gap:6px"><input type="checkbox" id="tvFldOcr"' + (ocrChecked ? ' checked' : '') + '><span class="tv-muted">L3 同时允许扫描页识字（OCR）</span></label>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-fld-act="meta_only">关闭 RAG（仅保留 L1 文件搜索，旧索引宽限期后清理）</button>'
    + (opts.ruleSource === 'direct' ? '<button type="button" class="tv-btn tv-btn-ghost" data-fld-act="inherit">恢复继承上级 / 空间默认</button>' : '')
    + '<label style="display:grid;gap:4px"><span class="tv-muted">业务说明（可选，提升召回准确度）</span>'
    + '<input class="tv-input" id="tvFldNote" value="' + esc(noteVal) + '" placeholder="如：2026年财务报销制度"></label>'
    + '</div></div>';
  document.body.appendChild(wrap);
  wrap.onclick = function(ev){
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-flp-close]')) { closePop(); return; }
    var btn = t.closest('[data-fld-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-fld-act');
    var noteEl = wrap.querySelector('#tvFldNote');
    var ocrEl = wrap.querySelector('#tvFldOcr');
    var payload = {
      path: dirPath,
      level: act === 'inherit' ? null : act,
      allowOcr: ocrEl ? Boolean(ocrEl.checked) : false,
      contextNote: noteEl ? String(noteEl.value || '').trim() : ''
    };
    btn.disabled = true;
    TV.api('POST', '/api/spaces/' + sid + '/folders/set-level', payload).then(function(res){
      var msg = act === 'inherit' ? '已恢复继承默认规则'
        : (act === 'meta_only' ? ('已关闭目录 RAG（暂停 ' + Number((res && res.paused) || 0) + ' 份旧索引，到期自动清除）')
          : ('已设为 ' + levelLabel(act) + (res && res.restored ? ('（秒恢复 ' + Number(res.restored) + ' 份）') : '（同步后生效）')));
      TV.toast(msg, 'ok');
      closePop();
      if (typeof opts.onDone === 'function') opts.onDone(res);
    }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '设置失败', 'err'); });
  };
}
function ragCleanupModal(){
  var html = '<div style="display:grid;gap:10px">'
    + '<div id="tvRagClPolicy" class="tv-card" style="padding:10px;background:var(--surface-2)">正在加载宽限期策略…</div>'
    + '<div class="tv-row" style="gap:8px;flex-wrap:wrap">'
    + '<span id="tvRagClStats" class="tv-muted"></span><span style="flex:1"></span>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tvRagClRunExp">立即清理已到期项</button>'
    + '<button type="button" class="tv-btn tv-btn-danger tv-btn-sm" id="tvRagClRunAll">全部立即清理</button></div>'
    + '<div style="overflow-x:auto"><table class="tv-table"><thead><tr>'
    + '<th>空间</th><th>文件</th><th>原级别</th><th>剩余天数</th><th>文档数</th>'
    + '</tr></thead><tbody id="tvRagClBody"><tr><td colspan="5" class="tv-muted">正在加载…</td></tr></tbody></table></div>'
    + '<div class="tv-muted">清理只删除旧的 RAG 切片、全文索引与向量，绝不删除文件索引（Ctrl+K 仍可秒搜文件名）或 NAS 原文件。</div></div>';
  var content = TV.modal('超期 RAG 自动清理', html);
  if (!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if (modal) { modal.style.maxWidth = '820px'; modal.style.width = '94vw'; }
  async function load(){
    try{
      var res = await TV.api('GET', '/api/kb/rag-cleanup');
      var p = (res && res.policy) || { l2Days: 14, l3Days: 30 };
      var isAdm = TV.state && TV.state.me && (TV.state.me.is_admin || (TV.state.me.permissions && TV.state.me.permissions.is_admin));
      var polEl = content.querySelector('#tvRagClPolicy');
      if (polEl) {
        polEl.innerHTML = isAdm
          ? '<div class="tv-row" style="gap:10px;flex-wrap:wrap;align-items:center">'
            + '<b>自动清理宽限期</b>'
            + '<label class="tv-row" style="gap:4px"><span class="tv-muted">L2 全文</span><input class="tv-input" id="tvClL2" type="number" min="1" max="365" value="' + Number(p.l2Days) + '" style="width:68px"><span class="tv-muted">天</span></label>'
            + '<label class="tv-row" style="gap:4px"><span class="tv-muted">L3 核心RAG</span><input class="tv-input" id="tvClL3" type="number" min="1" max="365" value="' + Number(p.l3Days) + '" style="width:68px"><span class="tv-muted">天</span></label>'
            + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="tvClSavePol">保存策略</button></div>'
          : '<b>自动清理宽限期</b>：<span class="tv-muted">L2 全文 ' + Number(p.l2Days) + ' 天 · L3 核心RAG ' + Number(p.l3Days) + ' 天</span>';
        var sv = content.querySelector('#tvClSavePol');
        if (sv) sv.onclick = function(){
          TV.api('PUT', '/api/kb/rag-cleanup/policy', {
            l2Days: Number(content.querySelector('#tvClL2').value) || 14,
            l3Days: Number(content.querySelector('#tvClL3').value) || 30
          }).then(function(){ TV.toast('宽限期策略已保存', 'ok'); load(); }).catch(function(e){ TV.toast((e && e.message) || '保存失败', 'err'); });
        };
      }
      var stEl = content.querySelector('#tvRagClStats');
      if (stEl) stEl.textContent = '待清理 ' + Number(res.total || 0) + ' 个文件（其中已到期 ' + Number(res.expiredCount || 0) + ' 个）';
      var body = content.querySelector('#tvRagClBody');
      var items = (res && Array.isArray(res.items)) ? res.items : [];
      if (!body) return;
      if (!items.length) {
        body.innerHTML = '<tr><td colspan="5" class="tv-muted">当前没有已移出范围、等待清理的历史 RAG 索引。</td></tr>';
        return;
      }
      body.innerHTML = items.map(function(it){
        return '<tr><td>' + esc(it.space_name || ('#' + it.space_id)) + '</td>'
          + '<td>' + esc(it.rel_path || '') + '</td>'
          + '<td>' + levelBadge(it.prev_level, '', false) + '</td>'
          + '<td>' + (it.expired ? '<span class="tv-badge red">已到期</span>' : (Number(it.days_left || 0) + ' 天')) + '</td>'
          + '<td>' + Number(it.doc_count || 0) + '</td></tr>';
      }).join('');
    }catch(e){
      var bodyErr = content.querySelector('#tvRagClBody');
      if (bodyErr) bodyErr.innerHTML = '<tr><td colspan="5" class="tv-error">' + esc((e && e.message) || '加载失败') + '</td></tr>';
    }
  }
  function runClean(all){
    TV.api('POST', '/api/kb/rag-cleanup/run', { includeNotExpired: Boolean(all) }).then(function(r){
      TV.toast('已清理 ' + Number((r && r.purgedFiles) || 0) + ' 个文件的旧索引（' + Number((r && r.purgedDocs) || 0) + ' 份）', 'ok');
      load();
    }).catch(function(e){ TV.toast((e && e.message) || '清理失败', 'err'); });
  }
  var bExp = content.querySelector('#tvRagClRunExp'); if (bExp) bExp.onclick = function(){ runClean(false); };
  var bAll = content.querySelector('#tvRagClRunAll'); if (bAll) bAll.onclick = function(){ runClean(true); };
  load();
}
function openLevelModal(opts){
  opts = opts || {};
  var sid = Number(opts.spaceId || 0);
  var fid = Number(opts.fileId || 0);
  if (!sid || !fid) { TV.toast('缺少文件编号，无法调整级别', 'warn'); return; }
  closePop();
  var wrap = document.createElement('div');
  wrap.id = 'tv-file-lvl-pop';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center';
  var curBadge = levelBadge(opts.level, opts.parseStatus, opts.override);
  wrap.innerHTML = '<div class="tv-modal-mask" data-flp-close="1" style="position:fixed;inset:0"></div>'
    + '<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;max-width:440px;width:92vw">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">索引级别 · ' + esc(String(opts.name || '')) + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-flp-close="1">关闭</button></div>'
    + '<div class="tv-modal-body" style="display:grid;gap:8px">'
    + '<div class="tv-row" style="gap:8px;align-items:center"><span class="tv-muted">当前状态：</span>' + curBadge + '</div>'
    + '<button type="button" class="tv-btn tv-btn-primary" data-flp-act="l3">加入语义问答（L3）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="ocr">触发单文件识字（OCR · 最多200页）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="l2">仅做全文检索（L2 · 不耗模型）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="l1">移出问答（仅保留文件 L1）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="reset">恢复空间默认规则</button>'
    + '</div></div>';
  document.body.appendChild(wrap);
  wrap.onclick = function(ev){
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-flp-close]')) { closePop(); return; }
    var btn = t.closest('[data-flp-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-flp-act');
    btn.disabled = true;
    var payload = null;
    if (act === 'l3') payload = { level: 'full_rag', reindex: true };
    else if (act === 'ocr') payload = { level: 'full_rag', forceOcr: true, maxOcrPages: 200, reindex: true };
    else if (act === 'l2') payload = { level: 'text_only', reindex: true };
    else if (act === 'l1') payload = { level: 'meta_only', reindex: true };
    else if (act === 'reset') payload = { level: null, reindex: true };
    if (payload) applyOverride(sid, fid, payload, opts.onDone);
  };
}
function handleExplorerLevelAction(ctx, btn, onDone){
  var lrow = btn && btn.closest ? btn.closest('[data-fx-row]') : null;
  if (!lrow || !ctx) return;
  var act = btn.getAttribute('data-fx-act');
  var lkind = lrow.getAttribute('data-fx-kind');
  var curLv = lrow.getAttribute('data-fx-level') || 'meta_only';
  var isOn = (curLv === 'text_only' || curLv === 'full_rag');
  if (act === 'toggle' && isOn) {
    btn.disabled = true;
    var reqOff = lkind === 'dir'
      ? TV.api('POST', '/api/spaces/' + ctx.sid + '/folders/set-level', { path: lrow.getAttribute('data-fx-path') || '', level: 'meta_only' })
      : TV.api('POST', '/api/spaces/' + ctx.sid + '/files/' + Number(lrow.getAttribute('data-fx-id') || 0) + '/override-level', { level: 'meta_only', reindex: false });
    reqOff.then(function(){ TV.toast('已移出问答（旧索引宽限期后自动清除）', 'ok'); if (onDone) onDone(); })
      .catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '操作失败', 'err'); });
    return;
  }
  if (lkind === 'dir') {
    openFolderLevelModal({
      spaceId: ctx.sid, path: lrow.getAttribute('data-fx-path') || '', name: lrow.getAttribute('data-fx-name') || '',
      level: curLv, ruleSource: lrow.getAttribute('data-fx-rsrc') || 'space_default',
      allowOcr: lrow.getAttribute('data-fx-ocr') === '1', contextNote: lrow.getAttribute('data-fx-note') || '',
      onDone: onDone
    });
  } else {
    openLevelModal({
      spaceId: ctx.sid, fileId: Number(lrow.getAttribute('data-fx-id') || 0),
      name: lrow.getAttribute('data-fx-name') || '', level: curLv,
      parseStatus: lrow.getAttribute('data-fx-pstat') || '', override: lrow.getAttribute('data-fx-ovr') || '',
      onDone: onDone
    });
  }
}
TV.indexLevelLabel = levelLabel;
TV.indexLevelBadge = levelBadge;
TV.ragSwitchHtml = ragSwitchHtml;
TV.openFileLevelModal = openLevelModal;
TV.openFolderLevelModal = openFolderLevelModal;
TV.ragCleanupModal = ragCleanupModal;
TV.handleExplorerLevelAction = handleExplorerLevelAction;
})();
`
