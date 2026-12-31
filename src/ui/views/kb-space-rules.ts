/**
 * 资料视图附：空间目录级分级规则管理弹窗 + 路径预览测试。
 * 与 kb.ts 拼进同一个闭包。
 */
export const kbSpaceRulesJs = String.raw`
var INDEX_MODE_LABEL = {
  meta_only: 'L1 仅建目录',
  text_only: 'L2 全文检索',
  full_rag: 'L3 智能识字与入账',
  ignore: 'L0 忽略'
};
var RULE_SRC_LABEL = {
  file_override: '单文件手动覆写',
  ragignore: '目录 .ragignore',
  space_rule: '目录规则表',
  file_tagger: '标签规则',
  space_default: '空间默认'
};
function kbIndexBadge(mode){
  var m = String(mode || 'text_only');
  var cls = m === 'full_rag' ? 'green' : (m === 'text_only' ? 'blue' : '');
  return '<span class="tv-badge ' + cls + '">' + esc(INDEX_MODE_LABEL[m] || m) + '</span>';
}
function kbSpaceRulesModal(space){
  if (!space || !space.id) return;
  var sid = Number(space.id);
  var canEdit = can('is_admin') || can('can_manage_kb');
  var html = '<div id="kbRulesWrap" style="display:grid;gap:10px">'
    + '<div class="tv-muted">规则按「优先级数值越小越优先，同优先级按路径长度降序」匹配；修改规则后点击「立即同步」即可生效。</div>'
    + '<div style="overflow-x:auto"><table class="tv-table"><thead><tr>'
    + '<th>路径前缀 / Glob</th><th>级别</th><th>识字</th><th>台账</th><th>业务说明</th><th>优先级</th><th>状态</th>'
    + (canEdit ? '<th>操作</th>' : '')
    + '</tr></thead><tbody id="kbRulesBody"><tr><td colspan="8" class="tv-muted">正在加载…</td></tr></tbody></table></div>';
  if (canEdit) {
    html += '<div class="tv-card" style="padding:10px;background:var(--surface-2)"><b id="kbRuleFormTitle">新增目录规则</b>'
      + '<div style="display:grid;gap:8px;margin-top:8px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">'
      + '<input class="tv-input" id="kbRulePat" placeholder="例如 规范库/** 或 01_效果图/">'
      + '<select class="tv-select" id="kbRuleLv">'
      + '<option value="meta_only">L1 仅建目录（0 成本）</option>'
      + '<option value="text_only">L2 全文检索（不调 AI）</option>'
      + '<option value="full_rag" selected>L3 智能识字与入账</option>'
      + '<option value="ignore">L0 彻底忽略</option></select>'
      + '<input class="tv-input" id="kbRulePrio" type="number" min="1" max="9999" value="100" placeholder="优先级">'
      + '<input class="tv-input" id="kbRuleNote" placeholder="业务说明（如 2026差旅报销制度）">'
      + '</div><div class="tv-row" style="gap:12px;margin-top:8px;flex-wrap:wrap;align-items:center">'
      + '<label class="tv-row"><input type="checkbox" id="kbRuleOcr" checked><span>允许识字</span></label>'
      + '<label class="tv-row"><input type="checkbox" id="kbRuleLedger"><span>允许台账提取</span></label>'
      + '<label class="tv-row"><input type="checkbox" id="kbRuleEn" checked><span>启用</span></label>'
      + '<span style="flex:1"></span>'
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbRuleReset" hidden>取消编辑</button>'
      + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="kbRuleSave">保存规则</button></div></div>';
  }
  html += '<div class="tv-card" style="padding:10px"><b>路径规则测试</b>'
    + '<div class="tv-row" style="gap:8px;margin-top:6px">'
    + '<input class="tv-input" id="kbRuleTestPath" placeholder="输入示例相对路径，如 规范库/GB50016.pdf" style="flex:1">'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbRuleTestBtn">预览命中</button></div>'
    + '<div id="kbRuleTestOut" class="tv-muted" style="margin-top:6px"></div></div></div>';
  var content = TV.modal('目录索引规则 · ' + String(space.name || ''), html);
  if (!content) return;
  var modal = content.closest ? content.closest('.tv-modal') : null;
  if (modal) { modal.style.maxWidth = '860px'; modal.style.width = '95vw'; }
  var editingId = 0;
  var cached = [];
  function resetForm(){
    editingId = 0;
    var titleEl = content.querySelector('#kbRuleFormTitle');
    if (titleEl) titleEl.textContent = '新增目录规则';
    var p = content.querySelector('#kbRulePat'); if (p) p.value = '';
    var n = content.querySelector('#kbRuleNote'); if (n) n.value = '';
    var pr = content.querySelector('#kbRulePrio'); if (pr) pr.value = '100';
    var lv = content.querySelector('#kbRuleLv'); if (lv) lv.value = 'full_rag';
    var o = content.querySelector('#kbRuleOcr'); if (o) o.checked = true;
    var lg = content.querySelector('#kbRuleLedger'); if (lg) lg.checked = false;
    var en = content.querySelector('#kbRuleEn'); if (en) en.checked = true;
    var rb = content.querySelector('#kbRuleReset'); if (rb) rb.setAttribute('hidden', 'hidden');
  }
  function renderRows(){
    var body = content.querySelector('#kbRulesBody');
    if (!body) return;
    if (!cached.length) {
      body.innerHTML = '<tr><td colspan="8" class="tv-muted">暂无目录规则，当前全部文件按空间默认级别处理。</td></tr>';
      return;
    }
    body.innerHTML = cached.map(function(r){
      var h = '<tr><td><code>' + esc(r.path_pattern) + '</code></td>'
        + '<td>' + kbIndexBadge(r.target_level) + '</td>'
        + '<td>' + (Number(r.allow_ocr) ? '是' : '否') + '</td>'
        + '<td>' + (Number(r.allow_ledger) ? '是' : '否') + '</td>'
        + '<td class="tv-muted">' + esc(r.context_note || '') + '</td>'
        + '<td>' + esc(String(r.priority || 100)) + '</td>'
        + '<td><span class="tv-badge ' + (Number(r.enabled) ? 'green' : '') + '">' + (Number(r.enabled) ? '启用' : '停用') + '</span></td>';
      if (canEdit) {
        h += '<td style="white-space:nowrap">'
          + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rl-edit="' + esc(r.id) + '">编辑</button> '
          + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rl-del="' + esc(r.id) + '">删除</button></td>';
      }
      return h + '</tr>';
    }).join('');
  }
  async function loadRules(){
    try{
      var res = await TV.api('GET', '/api/spaces/' + sid + '/rules');
      cached = Array.isArray(res && res.rules) ? res.rules : [];
      renderRows();
    }catch(e){
      var body = content.querySelector('#kbRulesBody');
      if (body) body.innerHTML = '<tr><td colspan="8" class="tv-error">' + esc((e && e.message) || '加载失败') + '</td></tr>';
    }
  }
  var bodyEl = content.querySelector('#kbRulesBody');
  if (bodyEl && canEdit) bodyEl.onclick = function(ev){
    var t = ev.target;
    var eb = t && t.closest ? t.closest('[data-rl-edit]') : null;
    if (eb) {
      var eid = Number(eb.getAttribute('data-rl-edit'));
      var r = cached.filter(function(x){ return Number(x.id) === eid; })[0];
      if (!r) return;
      editingId = eid;
      content.querySelector('#kbRuleFormTitle').textContent = '编辑目录规则 #' + eid;
      content.querySelector('#kbRulePat').value = r.path_pattern || '';
      content.querySelector('#kbRuleLv').value = r.target_level || 'text_only';
      content.querySelector('#kbRulePrio').value = String(r.priority || 100);
      content.querySelector('#kbRuleNote').value = r.context_note || '';
      content.querySelector('#kbRuleOcr').checked = Boolean(Number(r.allow_ocr));
      content.querySelector('#kbRuleLedger').checked = Boolean(Number(r.allow_ledger));
      content.querySelector('#kbRuleEn').checked = Boolean(Number(r.enabled));
      content.querySelector('#kbRuleReset').removeAttribute('hidden');
      return;
    }
    var db = t && t.closest ? t.closest('[data-rl-del]') : null;
    if (db) {
      var did = Number(db.getAttribute('data-rl-del'));
      TV.api('DELETE', '/api/spaces/' + sid + '/rules/' + did).then(function(){
        TV.toast('规则已删除', 'ok'); loadRules(); kbLoadSpaces();
      }).catch(function(e){ TV.toast((e && e.message) || '删除失败', 'err'); });
    }
  };
  var rb = content.querySelector('#kbRuleReset');
  if (rb) rb.onclick = resetForm;
  var sb = content.querySelector('#kbRuleSave');
  if (sb) sb.onclick = function(){
    var payload = {
      path_pattern: String(content.querySelector('#kbRulePat').value || '').trim(),
      target_level: String(content.querySelector('#kbRuleLv').value || 'text_only'),
      priority: Number(content.querySelector('#kbRulePrio').value) || 100,
      context_note: String(content.querySelector('#kbRuleNote').value || '').trim(),
      allow_ocr: content.querySelector('#kbRuleOcr').checked ? 1 : 0,
      allow_ledger: content.querySelector('#kbRuleLedger').checked ? 1 : 0,
      enabled: content.querySelector('#kbRuleEn').checked ? 1 : 0
    };
    if (!payload.path_pattern) { TV.toast('请填写路径前缀或 Glob', 'warn'); return; }
    sb.disabled = true; sb.textContent = '保存中…';
    var req = editingId
      ? TV.api('PUT', '/api/spaces/' + sid + '/rules/' + editingId, payload)
      : TV.api('POST', '/api/spaces/' + sid + '/rules', payload);
    req.then(function(){
      sb.disabled = false; sb.textContent = '保存规则'; resetForm(); TV.toast('规则已保存（下次同步生效）', 'ok'); loadRules(); kbLoadSpaces();
    }).catch(function(e){ sb.disabled = false; sb.textContent = '保存规则'; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
  var tb = content.querySelector('#kbRuleTestBtn');
  if (tb) tb.onclick = function(){
    var relPath = String(content.querySelector('#kbRuleTestPath').value || '').trim();
    var out = content.querySelector('#kbRuleTestOut');
    if (!relPath) { TV.toast('请输入要测试的相对路径', 'warn'); return; }
    TV.api('POST', '/api/spaces/' + sid + '/rules/preview', { relPath: relPath }).then(function(res){
      var p = (res && res.policy) || {};
      var src = RULE_SRC_LABEL[p.matchedRuleSource] || p.matchedRuleSource || '';
      out.innerHTML = '命中结果：' + kbIndexBadge(p.level)
        + ' · 来源：<b>' + esc(src) + '</b>'
        + ' · 识字：' + (p.allowOcr ? '开' : '关')
        + ' · 图片识字：' + (p.allowImageOcr ? '开' : '关')
        + ' · 向量：' + (p.allowEmbed ? '开' : '关')
        + ' · 台账：' + (p.allowLedgerExtract ? '开' : '关')
        + (p.contextNote ? (' · 说明：' + esc(p.contextNote)) : '');
    }).catch(function(e){ out.textContent = (e && e.message) || '测试失败'; });
  };
  loadRules();
}
`
