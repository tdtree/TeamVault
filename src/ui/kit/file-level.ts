/**
 * 共享的四级索引徽章与单文件/目录覆写浮层（供文件浏览器、文件治理清单与 Ctrl+K 搜索弹窗复用）。
 * 使用独立浮层容器（z-index:98），位于预览层（92）之上、确认框（110）与提示层（2000）之下。
 */
export const fileLevelJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var ST_CAP = 'ocr' + '_capped';
var ST_DEF = 'ocr' + '_deferred';
var LEVEL_LABEL = {
  ignore: '已忽略',
  meta_only: 'L1 仅文件',
  text_only: 'L2 全文',
  full_rag: 'L3 核心问答'
};
function canManage(){
  return Boolean(TV.can && (TV.can('is_admin') || TV.can('can_manage_kb')));
}
function denyToast(){
  TV.toast('权限不足，请联系管理员开通知识库管理权限', 'warn');
}
function levelLabel(lv){
  var k = String(lv || 'meta_only');
  return LEVEL_LABEL[k] || 'L1 仅文件';
}
function levelBadge(lv, parseStatus, override, extra){
  var ps = String(parseStatus || '');
  extra = extra || {};
  var oosDays = (extra.oosDaysLeft !== undefined && extra.oosDaysLeft !== null && extra.oosDaysLeft !== '')
    ? Number(extra.oosDaysLeft) : null;
  if (ps === ST_CAP) {
    return '<span class="tv-badge amber" title="超过单文件自动识字上限，点击可手动触发">超页待识字</span>';
  }
  if (ps === ST_DEF) {
    return '<span class="tv-badge amber" title="识字服务暂不可达，稍后自动重试">待识字</span>';
  }
  if (ps === 'failed') {
    return '<span class="tv-badge red">解析失败</span>';
  }
  var k = String(lv || 'meta_only');
  if (k === 'meta_only' && oosDays !== null && !isNaN(oosDays)) {
    return '<span class="tv-badge amber" title="已移出问答范围，保留旧索引，约 ' + oosDays + ' 天后自动清除（保留文件搜索）">待清·' + oosDays + '天</span>';
  }
  var cls = ps === 'pending' ? 'blue' : (k === 'full_rag' ? 'green' : (k === 'text_only' ? 'blue' : ''));
  var star = override ? ' *' : '';
  var pendingSuffix = ps === 'pending' ? ' · 待同步' : '';
  var tip = extra.tip || (ps === 'pending' ? '已排入同步队列，同步后生效' : (override ? '已手动指定级别' : '点击可切换 L1 / L2 / L3'));
  var style = canManage() ? 'cursor:pointer' : 'cursor:default';
  return '<span class="tv-badge ' + cls + '" style="' + style + '" title="' + esc(tip) + '">' + esc(levelLabel(k) + star + pendingSuffix) + '</span>';
}
function ragSwitchHtml(level, attrs, title){
  var k = String(level || 'meta_only');
  var on = (k === 'text_only' || k === 'full_rag');
  var cls = 'tv-switch' + (on ? ' on' : '') + (k === 'full_rag' ? ' l3' : '');
  return '<button type="button" role="switch" aria-checked="' + (on ? 'true' : 'false') + '" class="' + cls + '" ' + (attrs || '') + ' title="' + esc(title || (on ? '点击关闭问答（移出问答）' : '点击开启问答并自选 L2/L3')) + '"></button>';
}
function closePop(){
  var old = document.getElementById('tv-file-lvl-pop');
  if (old && old.parentNode) old.parentNode.removeChild(old);
}
async function applyOverride(spaceId, fileId, payload, onDone){
  try{
    var res = await TV.api('POST', '/api/spaces/' + spaceId + '/files/' + fileId + '/override-level', payload);
    if (res && res.savedOnly) {
      TV.toast(res.notice || '设置已保存，待空间启用同步后生效', 'warn');
    } else if (res && (res.status === ST_CAP || res.status === 'error' || res.applied === false)) {
      TV.toast(res.notice || res.error_msg || '文件未能按目标级别完成解析，请检查文件状态', 'warn');
    } else if (res && res.restored) {
      TV.toast('已从宽限期秒恢复问答索引（免重解析）', 'ok');
    } else {
      var msg = payload.level === 'full_rag'
        ? (payload.forceOcr ? '已完成单文件识字并加入语义问答' : '已加入语义问答（L3）')
        : (payload.level === 'meta_only' ? '已移出语义问答，仅保留文件搜索（L1）'
          : (payload.level === 'text_only' ? '已设为全文检索（L2）'
            : (payload.level === 'ignore' ? '已忽略该文件并移出索引（未改动原文件）' : '已恢复空间默认规则')));
      TV.toast(msg, 'ok');
    }
    closePop();
    if (typeof onDone === 'function') onDone(res);
  }catch(e){
    TV.toast((e && e.message) || '操作失败', 'err');
  }
}
function openFolderLevelModal(opts){
  if (!canManage()) { denyToast(); return; }
  opts = opts || {};
  var sid = Number(opts.spaceId || 0);
  var dirPath = String(opts.path || '');
  if (!sid || !dirPath) { TV.toast('缺少目录路径', 'warn'); return; }
  closePop();
  var wrap = document.createElement('div');
  wrap.id = 'tv-file-lvl-pop';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:98;display:flex;align-items:center;justify-content:center;padding:12px';
  var srcLabel = opts.ruleSource === 'direct' ? '本目录已设定' : (opts.ruleSource === 'parent' ? '继承上级目录规则' : '继承空间默认');
  var curLv = String(opts.level || 'meta_only');
  var curBadge = levelBadge(curLv, '', opts.ruleSource === 'direct', { tip: srcLabel });
  var noteVal = String(opts.contextNote || '');
  var ocrChecked = opts.allowOcr !== false;
  var ledgerChecked = Boolean(opts.allowLedger);
  var choices = [
    ['full_rag', 'L3 核心问答（深度语义检索）'],
    ['text_only', 'L2 全文检索（零模型开销，可搜正文）'],
    ['meta_only', 'L1 仅文件索引（仅搜文件名，宽限期后清旧切片）'],
    ['ignore', 'L0 彻底忽略（不建任何索引）']
  ];
  if (opts.ruleSource === 'direct') choices.push(['inherit', '继承上级 / 空间默认规则']);
  var radiosHtml = choices.map(function(c){
    return '<label class="tv-row" style="gap:8px;align-items:center;padding:6px 8px;border:1px solid var(--border);border-radius:6px;cursor:pointer">'
      + '<input type="radio" name="tvFldLv" value="' + c[0] + '"' + (curLv === c[0] ? ' checked' : '') + '>'
      + '<span>' + esc(c[1]) + '</span></label>';
  }).join('');
  wrap.innerHTML = '<div class="tv-modal-mask" data-flp-close="1" style="position:fixed;inset:0"></div>'
    + '<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;margin:0;max-width:480px;width:94vw">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">目录索引设置 · ' + esc(String(opts.name || dirPath)) + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-flp-close="1">关闭</button></div>'
    + '<div class="tv-modal-body" style="display:grid;gap:8px">'
    + '<div class="tv-row" style="gap:8px;align-items:center"><span class="tv-muted">当前：</span>' + curBadge + '<span class="tv-muted">' + esc(srcLabel) + '</span></div>'
    + '<div style="display:grid;gap:6px">' + radiosHtml + '</div>'
    + '<label class="tv-row" style="gap:6px;cursor:pointer"><input type="checkbox" id="tvFldOcr"' + (ocrChecked ? ' checked' : '') + '><span>允许扫描页识字</span></label>'
    + '<label class="tv-row" style="gap:6px;cursor:pointer"><input type="checkbox" id="tvFldLedger"' + (ledgerChecked ? ' checked' : '') + '><span>允许自动提取业务台账草稿</span></label>'
    + '<label style="display:grid;gap:4px"><span class="tv-muted">业务说明（可选，提升问答召回准确度）</span>'
    + '<input class="tv-input" id="tvFldNote" value="' + esc(noteVal) + '" placeholder="如：2026年财务报销制度"></label>'
    + '</div>'
    + '<div class="tv-modal-foot">'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-close="1">取消</button>'
    + '<button type="button" class="tv-btn tv-btn-primary" id="tvFldSave">保存目录设置</button>'
    + '</div></div>';
  document.body.appendChild(wrap);
  wrap.onclick = function(ev){
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-flp-close]')) { closePop(); return; }
    var saveBtn = t.closest('#tvFldSave');
    if (!saveBtn) return;
    var checked = wrap.querySelector('input[name="tvFldLv"]:checked');
    var picked = checked ? String(checked.value || curLv) : curLv;
    var noteEl = wrap.querySelector('#tvFldNote');
    var ocrEl = wrap.querySelector('#tvFldOcr');
    var ledgerEl = wrap.querySelector('#tvFldLedger');
    var payload = {
      path: dirPath,
      level: picked === 'inherit' ? null : picked,
      allowOcr: ocrEl ? Boolean(ocrEl.checked) : false,
      allowLedger: ledgerEl ? Boolean(ledgerEl.checked) : false,
      contextNote: noteEl ? String(noteEl.value || '').trim() : ''
    };
    saveBtn.disabled = true; saveBtn.textContent = '保存中…';
    TV.api('POST', '/api/spaces/' + sid + '/folders/set-level', payload).then(function(res){
      var msg = picked === 'inherit' ? '已恢复继承上级 / 空间默认规则'
        : (picked === 'ignore' ? '已设为 L0 忽略（同步后移出索引，不动原文件）'
          : (picked === 'meta_only' ? ('已关闭目录问答（暂停 ' + Number((res && res.paused) || 0) + ' 份旧索引，到期自动清除）')
            : ('已保存目录设置：' + levelLabel(picked) + (res && res.restored ? ('（秒恢复 ' + Number(res.restored) + ' 份）') : ''))));
      TV.toast(msg, 'ok');
      closePop();
      if (typeof opts.onDone === 'function') opts.onDone(res);
    }).catch(function(e){
      saveBtn.disabled = false; saveBtn.textContent = '保存目录设置';
      TV.toast((e && e.message) || '设置失败', 'err');
    });
  };
}
function openLevelModal(opts){
  if (!canManage()) { denyToast(); return; }
  opts = opts || {};
  var sid = Number(opts.spaceId || 0);
  var fid = Number(opts.fileId || 0);
  if (!sid || !fid) { TV.toast('缺少文件编号，无法调整级别', 'warn'); return; }
  closePop();
  var wrap = document.createElement('div');
  wrap.id = 'tv-file-lvl-pop';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:98;display:flex;align-items:center;justify-content:center;padding:12px';
  var curBadge = levelBadge(opts.level, opts.parseStatus, opts.override);
  wrap.innerHTML = '<div class="tv-modal-mask" data-flp-close="1" style="position:fixed;inset:0"></div>'
    + '<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;margin:0;max-width:440px;width:92vw">'
    + '<div class="tv-modal-head"><div class="tv-modal-title">索引级别 · ' + esc(String(opts.name || '')) + '</div>'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-flp-close="1">关闭</button></div>'
    + '<div class="tv-modal-body" style="display:grid;gap:8px">'
    + '<div class="tv-row" style="gap:8px;align-items:center"><span class="tv-muted">当前状态：</span>' + curBadge + '</div>'
    + '<button type="button" class="tv-btn tv-btn-primary" data-flp-act="l3">加入语义问答（L3）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="ocr">触发单文件识字（最多200页）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="l2">仅做全文检索（L2 · 不耗模型）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="l1">移出问答（仅保留文件 L1）</button>'
    + '<button type="button" class="tv-btn tv-btn-ghost" data-flp-act="reset">恢复空间默认规则</button>'
    + '<button type="button" class="tv-btn tv-btn-danger" data-flp-act="ignore">忽略该文件（移出索引，不动原文件）</button>'
    + '</div></div>';
  document.body.appendChild(wrap);
  wrap.onclick = function(ev){
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-flp-close]')) { closePop(); return; }
    var btn = t.closest('[data-flp-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-flp-act');
    if (act === 'ignore') {
      TV.confirmDialog('忽略文件', '确定忽略「' + String(opts.name || '该文件') + '」并将其移出索引吗？NAS 原文件不会被删除或修改。').then(function(yes){
        if (!yes) return;
        btn.disabled = true;
        applyOverride(sid, fid, { level: 'ignore', reindex: false }, opts.onDone);
      });
      return;
    }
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
  if (!canManage()) { denyToast(); return; }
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
      allowOcr: lrow.getAttribute('data-fx-ocr') === '1', allowLedger: lrow.getAttribute('data-fx-ledger') === '1',
      contextNote: lrow.getAttribute('data-fx-note') || '', onDone: onDone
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
TV.handleExplorerLevelAction = handleExplorerLevelAction;
TV.fileLevel = { close: closePop };
})();
`
