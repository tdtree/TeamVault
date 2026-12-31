/**
 * 设置视图附：管理员动态 AI 提取标签白名单 + 拿不准文件一键交由 AI 识别。
 * 无需改代码即可在「系统设置 → 自动台账」放开新标签或确认待复核文件。
 */
export const settingsAiPolicyJs = String.raw`
var stTagPolicyState = { tags: [], pendingCount: 0, pendingFiles: [] };

function stRenderLedgerTagPolicy(){
  var box = $('#stLedgerTagPolicy');
  if (!box) return;
  var tags = stTagPolicyState.tags || [];
  var chks = tags.map(function(t){
    var locked = Boolean(t.builtinWhitelist);
    return '<label style="display:inline-flex;gap:4px;align-items:center;margin:2px 12px 2px 0;cursor:' + (locked ? 'default' : 'pointer') + ';font-size:12.5px">'
      + '<input type="checkbox" data-ltp-code="' + esc(t.code) + '"' + (t.enabled ? ' checked' : '') + (locked ? ' disabled' : '') + '>'
      + '<span>' + esc(t.name || t.code) + '</span>'
      + (locked ? '<span class="tv-muted" style="font-size:11px">内置</span>' : '')
      + '</label>';
  }).join('');
  var pf = stTagPolicyState.pendingFiles || [];
  var pendHtml = '';
  if (!pf.length) {
    pendHtml = '<p class="tv-muted" style="margin:6px 0 0">当前没有拿不准的待确认文件。</p>';
  } else {
    pendHtml = '<div style="max-height:240px;overflow:auto;margin-top:6px">'
      + pf.map(function(f){
        return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:5px 0;border-bottom:1px solid var(--border)">'
          + '<span style="flex:1;min-width:180px"><b>' + esc(f.title) + '</b>'
          + (f.spaceName ? (' <span class="tv-badge">' + esc(f.spaceName) + '</span>') : '')
          + '<br><span class="tv-muted" style="font-size:12px">' + esc(f.reason || '待管理员确认') + '</span></span>'
          + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ltp-ai="' + esc(f.sourceRef) + '">放心交由 AI 提取</button>'
          + '</div>';
      }).join('')
      + '</div>';
  }
  box.innerHTML = '<div style="background:var(--surface-2);border-radius:6px;padding:10px;display:grid;gap:10px">'
    + '<div><div class="tv-row" style="gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px">'
    + '<b style="font-size:12.5px">允许 AI 自动提取的业务标签（无需改代码）</b>'
    + '<span class="tv-muted" style="font-size:12px">勾选后，L3 空间命中对应标签的文件会自动进入 AI 提取流程。</span>'
    + '<span style="flex:1"></span>'
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="stSaveLedgerTagPolicy">保存提取标签</button></div>'
    + '<div>' + (chks || '<span class="tv-muted">暂无标签</span>') + '</div></div>'
    + '<div style="border-top:1px solid var(--border);padding-top:8px">'
    + '<div class="tv-row" style="gap:8px;align-items:center">'
    + '<b style="font-size:12.5px">拿不准的文件 · 待确认交由 AI 提取</b>'
    + '<span class="tv-badge ' + (stTagPolicyState.pendingCount > 0 ? 'amber' : '') + '">' + Number(stTagPolicyState.pendingCount || 0) + '</span>'
    + '<span class="tv-muted" style="font-size:12px">点按钮后自动升为 L3 排队识别，结果仍进待确认台账。</span></div>'
    + pendHtml + '</div></div>';
  var saveBtn = $('#stSaveLedgerTagPolicy', box);
  if (saveBtn) saveBtn.onclick = function(){ stSaveLedgerTagPolicy(saveBtn); };
  $$('[data-ltp-ai]', box).forEach(function(btn){
    btn.onclick = function(){ stConfirmAiExtract(btn.getAttribute('data-ltp-ai'), btn); };
  });
}

async function stLoadLedgerTagPolicy(){
  var box = $('#stLedgerTagPolicy');
  if (!box) return;
  try {
    var res = await TV.api('GET', '/api/ledger-tags/policy');
    stTagPolicyState.tags = Array.isArray(res && res.tags) ? res.tags : [];
    stTagPolicyState.pendingCount = Number((res && res.pendingCount) || 0);
    stTagPolicyState.pendingFiles = Array.isArray(res && res.pendingFiles) ? res.pendingFiles : [];
    stRenderLedgerTagPolicy();
  } catch (e) {
    box.innerHTML = '<p class="tv-muted">动态提取策略加载失败：' + esc((e && e.message) || '请重试') + '</p>';
  }
}

async function stSaveLedgerTagPolicy(btn){
  var box = $('#stLedgerTagPolicy');
  if (!box) return;
  var extra = [];
  $$('input[data-ltp-code]', box).forEach(function(inp){
    if (!inp.disabled && inp.checked) extra.push(String(inp.getAttribute('data-ltp-code') || ''));
  });
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    await TV.api('PUT', '/api/ledger-tags/policy', { extraTagCodes: extra });
    TV.toast('已更新允许 AI 自动提取的标签范围', 'ok');
    await stLoadLedgerTagPolicy();
  } catch (e) {
    TV.toast((e && e.message) || '保存失败', 'err');
  }
  if (btn) { btn.disabled = false; btn.textContent = '保存提取标签'; }
}

async function stConfirmAiExtract(sourceRef, btn){
  if (!sourceRef) return;
  if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
  try {
    var res = await TV.api('POST', '/api/files/confirm-ai-extract', { sourceRef: sourceRef });
    TV.toast((res && res.message) || '已交由系统 AI 排队识别', 'ok');
    if (btn) { btn.textContent = '已交由 AI'; }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '放心交由 AI 提取'; }
    TV.toast((e && e.message) || '提交失败', 'err');
  }
}
`
