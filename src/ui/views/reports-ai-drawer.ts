/**
 * 业务板块决策报表 · AI 行级全息抽屉（证据/时间线/在线纠偏锁定）、报表结构编辑与调用统计弹窗。
 */
export const reportsAiDrawerJs = String.raw`
function rpOpenAiRowDrawer(board, row, onRefresh){
  if(!board || !row) return;
  rpState.activeAiRowId = Number(row.id);
  var dr = rpEnsureDrawer();
  var title = dr.querySelector('#rpDrTitle'), acts = dr.querySelector('#rpDrHeadActs'), body = dr.querySelector('#rpDrBody');
  var cols = Array.isArray(board.columns) ? board.columns : [];
  var primaryKey = (cols.find(function(c){ return c.primary; }) || cols[0] || {}).key;
  var headTxt = (row.row_data && primaryKey && row.row_data[primaryKey]) || row.entity_key || ('记录 #' + row.id);
  if(title) title.textContent = String(headTxt);
  if(acts) acts.innerHTML = rpAiVerBadge(row);
  var lockedSet = {};
  (row.human_locked_fields || []).forEach(function(k){ lockedSet[k] = true; });
  var unvSet = {};
  (row.unverified_fields || []).forEach(function(k){ unvSet[k] = true; });
  var evByField = {};
  (row.evidence || []).forEach(function(e){ if(e && e.field && !evByField[e.field]) evByField[e.field] = e; });

  var isAdmin = Boolean(TV.can && TV.can('is_admin'));
  var canEdit = Boolean(TV.can && (TV.can('is_admin') || TV.can('can_edit_ledger')));
  var h = '<div class="tv-drawer-section"><h4>' + (canEdit ? '字段明细与在线纠偏（修改后自动锁定，不被 AI 覆盖）' : '字段明细与原文证据（只读）') + '</h4>'
    + '<div style="display:grid;gap:6px;grid-template-columns:1fr">';
  cols.forEach(function(c){
    var v = row.row_data ? row.row_data[c.key] : '';
    var valStr = Array.isArray(v) ? v.join('，') : (v == null ? '' : String(v));
    var ev = evByField[c.key];
    var flag = lockedSet[c.key] ? ' <span class="tv-badge blue">已锁</span>' : (unvSet[c.key] ? ' <span class="tv-badge red">未在原文匹配</span>' : '');
    var valHtml = canEdit
      ? (c.type === 'long_text'
        ? '<textarea class="tv-textarea" rows="2" data-aif="' + esc(c.key) + '">' + esc(valStr) + '</textarea>'
        : '<input class="tv-input" data-aif="' + esc(c.key) + '" value="' + esc(valStr) + '">')
      : '<div style="padding:4px 7px;background:var(--surface-2);border-radius:4px;font-size:12.5px;white-space:pre-wrap">' + esc(valStr || '-') + '</div>';
    h += '<label class="tv-model-row"><span class="tv-muted" style="font-size:11.5px">' + esc(c.label) + flag + '</span>' + valHtml
      + (ev && ev.quote ? ('<span class="tv-muted" style="font-size:10.5px;border-left:2px solid var(--border-strong);padding-left:6px">原文证据：' + esc(ev.quote) + '</span>') : '')
      + '</label>';
  });
  if(canEdit){
    h += '<label class="tv-model-row"><span class="tv-muted" style="font-size:11.5px">' + (isAdmin ? '纠偏说明（供 AI 提炼规则迭代挂载技能）' : '纠偏说明（提交后进入管理员纠偏审核队列）') + '</span>'
      + '<input class="tv-input" id="rpAiCorrNote" placeholder="例如：此金额应取含税价，不要取不含税价；主体应写乙方全称"></label>'
      + '<div class="tv-row" style="gap:6px;justify-content:flex-end;margin-top:4px">'
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpAiRowArchive">归档移除</button>'
      + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpAiRowSave">' + (isAdmin ? '保存纠偏并记入迭代' : '保存纠偏') + '</button>'
      + '</div>';
  }else{
    h += '<div class="tv-muted" style="font-size:11.5px;padding-top:2px">当前为只读视图，如需修正数据请联系有台账编辑权限的成员或管理员。</div>';
  }
  h += '</div></div>';

  var tl = Array.isArray(row.timeline) ? row.timeline : [];
  h += '<div class="tv-drawer-section"><h4>跨文档演变时间线（' + tl.length + '）</h4>';
  if(!tl.length) h += '<p class="tv-muted">暂无后续更新或变更事件。</p>';
  else h += '<div class="tv-rpt-tl">' + tl.map(function(ev){
    var isDir = ev.source_ref && new RegExp('^(nas:|blo' + 'b:|output:)').test(ev.source_ref);
    return '<div class="tv-rpt-tl-item"><div class="tv-row" style="gap:5px;margin-bottom:2px">'
      + '<span class="tv-num tv-muted">' + esc(String(ev.date || '').slice(0, 10)) + '</span>'
      + (ev.title ? ('<b style="font-size:11.5px">' + esc(ev.title) + '</b>') : '')
      + '<span style="flex:1"></span>'
      + (isDir ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(ev.source_ref) + '" data-preview-title="来源原件">原件</button>') : '')
      + '</div><div>' + esc(ev.summary || '') + '</div>'
      + (ev.delta_note ? ('<div class="tv-muted" style="font-size:11px">影响：' + esc(ev.delta_note) + '</div>') : '')
      + (ev.evidence_quote ? ('<div class="tv-muted" style="font-size:10.5px">依据：' + esc(ev.evidence_quote) + '</div>') : '')
      + '</div>';
  }).join('') + '</div>';
  h += '</div>';

  var refs = Array.isArray(row.source_refs) ? row.source_refs : [];
  var docIds = Array.isArray(row.source_doc_ids) ? row.source_doc_ids : [];
  h += '<div class="tv-drawer-section"><h4>来源文档（' + Math.max(refs.length, docIds.length) + '）</h4>';
  refs.forEach(function(rf){
    var isDir = new RegExp('^(nas:|blo' + 'b:|output:)').test(rf);
    h += '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);gap:6px;font-size:11.5px">'
      + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(rf) + '">' + esc(rf) + '</span>'
      + (isDir ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(rf) + '" data-preview-title="来源原件">在线预览</button>') : '')
      + '</div>';
  });
  h += '</div>';
  if(!body) return;
  body.innerHTML = h;
  if(!canEdit) return;
  var sv = body.querySelector('#rpAiRowSave');
  if(sv) sv.onclick = function(){
    var patch = {};
    $$('[data-aif]', body).forEach(function(el){
      var k = el.getAttribute('data-aif');
      patch[k] = String(el.value || '').trim();
    });
    var noteEl = body.querySelector('#rpAiCorrNote');
    sv.disabled = true;
    TV.api('PUT', '/api/ai-reports/rows/' + row.id, { data: patch, correction_note: noteEl ? String(noteEl.value || '').trim() : '' }).then(function(res){
      TV.toast('已保存纠偏，锁定 ' + ((res && res.changedFields) || []).length + ' 项字段并记入技能迭代队列', 'ok');
      if(onRefresh) onRefresh();
      rpCloseDrawer();
    }).catch(function(e){ sv.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
  var ar = body.querySelector('#rpAiRowArchive');
  if(ar) ar.onclick = function(){
    TV.confirmDialog('归档移除记录', '确认将本条记录归档移除？').then(function(yes){
      if(!yes) return;
      TV.api('PUT', '/api/ai-reports/rows/' + row.id, { status: 'archived', correction_note: '人工判断为无效/错误记录并归档移除' }).then(function(){
        TV.toast('已归档移除并记入纠偏记录', 'ok'); rpCloseDrawer(); if(onRefresh) onRefresh();
      }).catch(function(e){ TV.toast((e && e.message) || '操作失败', 'err'); });
    });
  };
}

function rpOpenAiBoardEditModal(board, skills, onDone){
  if(!board) return;
  var isAdmin = Boolean(TV.can && TV.can('is_admin'));
  var skList = Array.isArray(skills) ? skills : [];
  var mounted = new Set(board.mounted_skill_codes || []);
  if(!isAdmin){
    var mNames = skList.filter(function(s){ return mounted.has(s.code); }).map(function(s){ return '<span class="tv-badge blue">' + esc(s.name) + ' v' + Number(s.version || 1) + '</span>'; }).join(' ');
    var colTxt = (board.columns || []).map(function(c){ return '<span class="tv-badge">' + esc(c.label || c.key) + '</span>'; }).join(' ');
    TV.modal('报表结构与挂载技能（只读）：' + board.name,
      '<div style="display:grid;gap:7px">'
      + '<div class="tv-muted" style="font-size:12px">仅系统管理员可调整报表结构、挂载技能或删除报表。</div>'
      + '<div><span class="tv-muted">板块分组：</span>' + esc(board.sector_group || '综合业务') + '</div>'
      + '<div><span class="tv-muted">文档匹配提示：</span>' + esc(board.doc_hints || '-') + '</div>'
      + '<div><span class="tv-muted">已挂载技能：</span><div class="tv-row" style="gap:5px;flex-wrap:wrap;margin-top:4px">' + (mNames || '<span class="tv-muted">默认通用技能</span>') + '</div></div>'
      + '<div><span class="tv-muted">报表列：</span><div class="tv-row" style="gap:5px;flex-wrap:wrap;margin-top:4px">' + (colTxt || '<span class="tv-muted">-</span>') + '</div></div></div>');
    return;
  }
  var skHtml = skList.map(function(s){
    return '<label class="tv-badge" style="cursor:pointer;gap:4px"><input type="checkbox" data-bsk="' + esc(s.code) + '"' + (mounted.has(s.code) ? ' checked' : '') + '> ' + esc(s.name) + ' v' + s.version + '</label>';
  }).join(' ');
  var colsJson = JSON.stringify(board.columns || [], null, 2);
  var html = '<div style="display:grid;gap:7px">'
    + '<div style="display:grid;gap:7px;grid-template-columns:1fr 1fr">'
    + '<label class="tv-model-row"><span class="tv-muted">报表名称</span><input class="tv-input" id="rpBeName" value="' + esc(board.name) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">板块/部门分组</span><input class="tv-input" id="rpBeGroup" value="' + esc(board.sector_group || '') + '"></label></div>'
    + '<label class="tv-model-row"><span class="tv-muted">文档匹配提示（供路由器精准分流）</span><input class="tv-input" id="rpBeHints" value="' + esc(board.doc_hints || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">精准抽取指令（告诉大模型如何抓取）</span><textarea class="tv-textarea" rows="3" id="rpBePrompt">' + esc(board.extract_prompt || '') + '</textarea></label>'
    + '<div class="tv-model-row"><span class="tv-muted">挂载分析技能</span><div class="tv-row" style="gap:5px;flex-wrap:wrap">' + (skHtml || '<span class="tv-muted">暂无技能</span>') + '</div></div>'
    + '<label class="tv-model-row"><span class="tv-muted">纠偏指导（可选，记入技能迭代队列）</span><input class="tv-input" id="rpBeSteer" placeholder="例如：把交期延迟原因单独抽出来"></label>'
    + '<details><summary class="tv-muted" style="cursor:pointer;font-size:11.5px">高级：编辑列定义 JSON（共 ' + (board.columns || []).length + ' 列）</summary>'
    + '<textarea class="tv-textarea" rows="7" style="font-family:var(--font-mono);font-size:11.5px;margin-top:4px" id="rpBeCols">' + esc(colsJson) + '</textarea></details>'
    + '<div class="tv-row" style="justify-content:space-between;margin-top:6px">'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" style="color:var(--red)" id="rpBeDel">删除报表</button>'
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpBeSave">保存结构并生效</button></div></div>';
  var c = TV.modal('调整报表结构与挂载技能：' + board.name, html); if(!c) return;
  var sv = c.querySelector('#rpBeSave');
  if(sv) sv.onclick = function(){
    var cols;
    try{ cols = JSON.parse(String(c.querySelector('#rpBeCols').value || '[]')); }
    catch(e){ TV.toast('列定义 JSON 格式有误', 'err'); return; }
    var skCodes = [];
    $$('[data-bsk]', c).forEach(function(cb){ if(cb.checked) skCodes.push(cb.getAttribute('data-bsk')); });
    sv.disabled = true;
    TV.api('PUT', '/api/ai-reports/boards/' + board.id, {
      name: c.querySelector('#rpBeName').value.trim(),
      sector_group: c.querySelector('#rpBeGroup').value.trim(),
      doc_hints: c.querySelector('#rpBeHints').value.trim(),
      extract_prompt: c.querySelector('#rpBePrompt').value.trim(),
      steering_note: c.querySelector('#rpBeSteer').value.trim(),
      mounted_skill_codes: skCodes,
      columns: cols
    }).then(function(){
      TV.toast('报表结构已保存，点击「重抽本表」即可按新结构刷新', 'ok'); TV.closeModal(); if(onDone) onDone();
    }).catch(function(e){ sv.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
  var dl = c.querySelector('#rpBeDel');
  if(dl) dl.onclick = function(){
    TV.confirmDialog('删除 AI 报表', '确认删除《' + board.name + '》及其提取记录？原知识库文档不受影响。').then(function(yes){
      if(!yes) return;
      TV.api('DELETE', '/api/ai-reports/boards/' + board.id).then(function(){
        TV.toast('已删除报表', 'ok'); TV.closeModal(); if(onDone) onDone('deleted');
      }).catch(function(e){ TV.toast((e && e.message) || '删除失败', 'err'); });
    });
  };
}

function rpOpenTelemetryModal(){
  if(!(TV.can && TV.can('is_admin'))){ TV.toast('权限不足，请联系管理员开通', 'warn'); return; }
  var c = TV.modal('在线大模型精准调用观测', '<p class="tv-muted">正在加载调用账本…</p>');
  if(!c) return;
  TV.api('GET', '/api/ai-reports/telemetry?limit=30').then(function(res){
    var t = (res && res.totals) || {};
    var byNode = (res && res.byNode) || [];
    var recent = (res && res.recent) || [];
    var h = '<div class="tv-wb-kpis" style="padding:0 0 8px;margin-bottom:8px">'
      + '<span class="tv-wb-kpi"><span class="tv-muted">总调用</span><b>' + Number(t.totalCalls || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">缓存命中</span><b style="color:var(--green)">' + Number(t.cacheHits || 0) + '（' + Number(t.cacheHitRate || 0) + '%）</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">自愈修复</span><b style="color:var(--amber)">' + Number(t.repairCalls || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">失败</span><b style="color:var(--red)">' + Number(t.errorCalls || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">输入令牌</span><b>' + Number(t.promptTokens || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">输出令牌</span><b>' + Number(t.completionTokens || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">均耗</span><b>' + Number(t.avgLatencyMs || 0) + 'ms</b></span></div>'
      + '<table class="tv-table tv-table-dense" style="margin-bottom:10px"><thead><tr><th>业务节点</th><th class="num">调用</th><th class="num">缓存</th><th class="num">修复</th><th class="num">输入/输出令牌</th><th class="num">均耗</th></tr></thead><tbody>'
      + (byNode.length ? byNode.map(function(n){
        return '<tr><td><b>' + esc(n.nodeKey || '-') + '</b></td><td class="num">' + n.calls + '</td><td class="num">' + n.cacheHits + '</td><td class="num">' + n.repairCalls + '</td><td class="num">' + n.promptTokens + '/' + n.completionTokens + '</td><td class="num">' + n.avgLatencyMs + 'ms</td></tr>';
      }).join('') : '<tr><td colspan="6" class="tv-muted" style="text-align:center">暂无调用记录</td></tr>') + '</tbody></table>'
      + '<div style="max-height:240px;overflow:auto"><table class="tv-table tv-table-dense"><thead><tr><th>用途</th><th>模型</th><th class="num">令牌</th><th class="num">耗时</th><th>状态</th></tr></thead><tbody>'
      + recent.map(function(r){
        var st = r.cache_hit ? '<span class="tv-badge green">缓存</span>' : (r.status === 'error' ? '<span class="tv-badge red">失败</span>' : (r.repair_used ? '<span class="tv-badge amber">修复</span>' : '<span class="tv-badge blue">成功</span>'));
        return '<tr><td>' + esc(r.purpose || '-') + '</td><td>' + TV.fitTextHtml(r.model || '-', { maxW: 160, muted: true }) + '</td><td class="num">' + (Number(r.prompt_tokens || 0) + Number(r.completion_tokens || 0)) + '</td><td class="num">' + Number(r.latency_ms || 0) + 'ms</td><td>' + st + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    c.innerHTML = h;
  }).catch(function(e){ c.innerHTML = '<p class="tv-error">' + esc((e && e.message) || '加载失败') + '</p>'; });
}
`
