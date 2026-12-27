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
function levelBadge(lv, parseStatus, override){
  var ps = String(parseStatus || '');
  if (ps === 'ocr_capped') {
    return '<span class="tv-badge amber" title="超过单文件自动识字上限，点击级别可手动触发">超页待识字</span>';
  }
  if (ps === 'ocr_deferred') {
    return '<span class="tv-badge amber" title="识字服务暂不可达，稍后自动重试">待识字</span>';
  }
  if (ps === 'failed') {
    return '<span class="tv-badge red">解析失败</span>';
  }
  var k = String(lv || 'meta_only');
  var cls = k === 'full_rag' ? 'green' : (k === 'text_only' ? 'blue' : '');
  var star = override ? ' *' : '';
  return '<span class="tv-badge ' + cls + '"' + (override ? ' title="已手动指定级别"' : '') + '>' + esc(levelLabel(k) + star) + '</span>';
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
    } else {
      TV.toast(msg, 'ok');
    }
    closePop();
    if (typeof onDone === 'function') onDone(res);
  }catch(e){
    TV.toast((e && e.message) || '操作失败', 'err');
  }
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
TV.indexLevelLabel = levelLabel;
TV.indexLevelBadge = levelBadge;
TV.openFileLevelModal = openLevelModal;
})();
`
