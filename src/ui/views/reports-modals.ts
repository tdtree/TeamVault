/**
 * 业务板块决策报表 · 紧凑新增/编辑弹窗（保证金登记/退回、项目跟进、项目变更）。
 * 暴露 rpOpenDepositModal / rpOpenDepositReturnModal / rpOpenProjectModal / rpOpenChangeModal。
 */
export const reportsModalsJs = String.raw`
function rpPickNas(cb){
  function go(spaces){
    if(!spaces.length){ TV.toast('暂无可关联的 NAS 挂载空间', 'warn'); return; }
    if(spaces.length === 1){
      var s0 = spaces[0];
      if(TV.openFileExplorer) TV.openFileExplorer(s0.id, { spaceName:s0.name, lanPathPrefix:s0.lan_path_prefix || '', onPick:cb });
      return;
    }
    var c = TV.modal('选择 NAS 空间', '<div class="tv-list">' + spaces.map(function(s){
      return '<button type="button" class="tv-btn tv-btn-ghost" style="justify-content:flex-start" data-rpsp="' + esc(s.id) + '">' + esc(s.name || s.code) + '</button>';
    }).join('') + '</div>');
    if(!c) return;
    c.onclick = function(ev){
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-rpsp]') : null; if(!b) return;
      var sid = Number(b.getAttribute('data-rpsp'));
      var sp = spaces.filter(function(x){ return Number(x.id) === sid; })[0] || {};
      if(TV.openFileExplorer) TV.openFileExplorer(sid, { spaceName:sp.name || '', lanPathPrefix:sp.lan_path_prefix || '', onPick:cb });
    };
  }
  var cached = (TV.state && Array.isArray(TV.state.spaces)) ? TV.state.spaces : [];
  if(cached.length){ go(cached); return; }
  TV.api('GET', '/api/spaces').then(function(rows){
    var list = Array.isArray(rows) ? rows : [];
    if(TV.state) TV.state.spaces = list;
    go(list);
  }).catch(function(){ TV.toast('获取 NAS 空间失败', 'err'); });
}
function rpCollect(box, attr){
  var out = {};
  $$('[' + attr + ']', box).forEach(function(el){
    out[el.getAttribute(attr)] = String(el.value || '').trim();
  });
  return out;
}
function rpContractOpts(selId){
  var list = (rpState.hub && rpState.hub.finance && Array.isArray(rpState.hub.finance.contracts)) ? rpState.hub.finance.contracts : [];
  return '<option value="">不关联合同</option>' + list.map(function(c){
    return '<option value="' + esc(c.id) + '"' + (Number(c.id) === Number(selId) ? ' selected' : '') + '>'
      + esc((c.project_name || c.customer_name || ('#' + c.id)) + (c.contract_no ? (' (' + c.contract_no + ')') : '')) + '</option>';
  }).join('');
}
function rpOpenDepositModal(existing, onDone){
  var isEdit = Boolean(existing && existing.id);
  var d = existing || { deposit_type:'履约保证金', paid_date:rpToday(), paid_amount:'' };
  var typeOpts = RP_DEP_TYPES.map(function(k){
    return '<option value="' + esc(k) + '"' + (d.deposit_type === k ? ' selected' : '') + '>' + esc(k) + '</option>';
  }).join('');
  var html = '<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    + '<label class="tv-model-row"><span class="tv-muted">关联合同</span><select class="tv-select" data-df="contract_id">' + rpContractOpts(d.contract_id) + '</select></label>'
    + '<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-df="project_name" value="' + esc(d.project_name || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">保证金类型</span><select class="tv-select" data-df="deposit_type">' + typeOpts + '</select></label>'
    + '<label class="tv-model-row"><span class="tv-muted">收款单位</span><input class="tv-input" data-df="payee_name" value="' + esc(d.payee_name || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">缴纳金额</span><input class="tv-input" data-df="paid_amount" value="' + esc(d.paid_amount != null ? String(d.paid_amount) : '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">缴纳日期</span><input class="tv-input" type="date" data-df="paid_date" value="' + esc(String(d.paid_date || rpToday()).slice(0, 10)) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">预计退回日期</span><input class="tv-input" type="date" data-df="expected_return_date" value="' + esc(String(d.expected_return_date || '').slice(0, 10)) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">退回条件</span><input class="tv-input" data-df="return_condition" placeholder="如 竣工验收满1年" value="' + esc(d.return_condition || '') + '"></label>'
    + '<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">付款凭证（NAS 文件引用）</span><div class="tv-row"><input class="tv-input" data-df="paid_source_ref" style="flex:1" value="' + esc(d.paid_source_ref || '') + '"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpPickDepRef">选 NAS 凭证</button></div></div>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-df="note" value="' + esc(d.note || '') + '"></label>'
    + '</div><div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="rpDepSave">保存保证金</button></div>';
  var c = TV.modal(isEdit ? '编辑保证金' : '登记保证金', html); if(!c) return;
  var pk = c.querySelector('#rpPickDepRef');
  if(pk) pk.onclick = function(){ rpPickNas(function(ref){ var el = c.querySelector('[data-df="paid_source_ref"]'); if(el) el.value = ref; }); };
  var btn = c.querySelector('#rpDepSave'); if(!btn) return;
  btn.onclick = function(){
    var f = rpCollect(c, 'data-df');
    if(!f.project_name || !f.payee_name || !f.paid_amount){ TV.toast('请填写项目名称、收款单位和缴纳金额', 'warn'); return; }
    f.paid_amount = Number(String(f.paid_amount).replace(/[,，\s¥￥]/g, ''));
    f.contract_id = f.contract_id ? Number(f.contract_id) : null;
    btn.disabled = true;
    var req = isEdit ? TV.api('PUT', '/api/deposits/' + existing.id, f) : TV.api('POST', '/api/deposits', f);
    req.then(function(){
      TV.toast('保证金已保存', 'ok'); TV.closeModal();
      if(typeof onDone === 'function') onDone();
    }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
}
function rpOpenDepositReturnModal(dep, onDone){
  if(!dep || !dep.id) return;
  var unret = rpDepUnret(dep);
  var totalPaid = rpDepPaid(dep);
  var html = '<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    + '<div style="grid-column:1/-1" class="tv-muted">项目：<b>' + esc(dep.project_name || dep.payee_name || '') + '</b> · 缴纳：' + rpMoney(totalPaid) + ' · 当前未退：<b style="color:var(--amber)">' + rpMoney(unret) + '</b></div>'
    + '<label class="tv-model-row"><span class="tv-muted">累计已退金额</span><input class="tv-input" data-rf="returned_amount" value="' + esc(String(totalPaid)) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">退回日期</span><input class="tv-input" type="date" data-rf="returned_date" value="' + rpToday() + '"></label>'
    + '<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">退回回单（可选）</span><div class="tv-row"><input class="tv-input" data-rf="return_source_ref" style="flex:1" value="' + esc(dep.return_source_ref || '') + '"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpPickRetRef">选 NAS 回单</button></div></div>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-rf="note" value="' + esc(dep.note || '') + '"></label>'
    + '</div><div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="rpDepRetSave">确认登记退回</button></div>';
  var c = TV.modal('登记保证金退回', html); if(!c) return;
  var pk = c.querySelector('#rpPickRetRef');
  if(pk) pk.onclick = function(){ rpPickNas(function(ref){ var el = c.querySelector('[data-rf="return_source_ref"]'); if(el) el.value = ref; }); };
  var btn = c.querySelector('#rpDepRetSave'); if(!btn) return;
  btn.onclick = function(){
    var f = rpCollect(c, 'data-rf');
    var amt = Number(String(f.returned_amount || '').replace(/[,，\s¥￥]/g, ''));
    if(!isFinite(amt) || amt < 0){ TV.toast('请填写有效的累计已退金额', 'warn'); return; }
    btn.disabled = true;
    TV.api('POST', '/api/deposits/' + dep.id + '/return', { returned_amount:amt, returned_date:f.returned_date, return_source_ref:f.return_source_ref, note:f.note }).then(function(){
      TV.toast('已登记退回至 ' + rpMoney(amt), 'ok'); TV.closeModal();
      if(typeof onDone === 'function') onDone();
    }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '登记失败', 'err'); });
  };
}
function rpOpenProjectModal(existing, onDone){
  var isEdit = Boolean(existing && existing.id);
  var p = existing || { stage:'方案设计', progress_pct:10 };
  var html = '<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    + '<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-pf="project_name" value="' + esc(p.project_name || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">项目编号</span><input class="tv-input" data-pf="project_code" value="' + esc(p.project_code || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">甲方名称</span><input class="tv-input" data-pf="client_name" value="' + esc(p.client_name || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">负责人</span><input class="tv-input" data-pf="lead_owner" value="' + esc(p.lead_owner || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">当前阶段</span><input class="tv-input" data-pf="stage" placeholder="方案设计/初设/施工图/验收" value="' + esc(p.stage || '方案设计') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">进度百分比（0-100）</span><input class="tv-input" type="number" min="0" max="100" data-pf="progress_pct" value="' + esc(String(p.progress_pct != null ? p.progress_pct : 0)) + '"></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">项目概况</span><textarea class="tv-textarea" data-pf="overview" rows="2">' + esc(p.overview || '') + '</textarea></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">甲方要求</span><textarea class="tv-textarea" data-pf="client_requirements" rows="2">' + esc(p.client_requirements || '') + '</textarea></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">分包与内部人员安排</span><input class="tv-input" data-pf="staffing_plan" value="' + esc(p.staffing_plan || '') + '"></label>'
    + '</div><div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="rpProjSave">保存项目档案</button></div>';
  var c = TV.modal(isEdit ? '编辑项目跟进档案' : '新建项目跟进档案', html); if(!c) return;
  var btn = c.querySelector('#rpProjSave'); if(!btn) return;
  btn.onclick = function(){
    var f = rpCollect(c, 'data-pf');
    if(!f.project_name){ TV.toast('请填写项目名称', 'warn'); return; }
    f.progress_pct = Math.max(0, Math.min(100, Number(f.progress_pct || 0)));
    if(rpState.deptId && !isEdit) f.department_id = rpState.deptId;
    btn.disabled = true;
    var req = isEdit ? TV.api('PUT', '/api/projects/tracks/' + existing.id, f) : TV.api('POST', '/api/projects/tracks', f);
    req.then(function(){
      TV.toast('项目档案已保存', 'ok'); TV.closeModal();
      if(typeof onDone === 'function') onDone();
    }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
}
function rpOpenChangeModal(existing, onDone){
  var isEdit = Boolean(existing && existing.id);
  var ch = existing || { change_date:rpToday(), status:'confirmed' };
  var trList = rpGetTracks(rpState.hub);
  var opts = '<option value="">按项目名称新建或匹配</option>' + trList.filter(function(t){ return Number(t.id) > 0; }).map(function(t){
    return '<option value="' + esc(t.id) + '"' + (Number(t.id) === Number(ch.project_id) ? ' selected' : '') + '>' + esc(t.project_name || ('#' + t.id)) + '</option>';
  }).join('');
  var html = '<div class="tv-grid" style="display:grid;gap:7px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    + '<label class="tv-model-row"><span class="tv-muted">关联项目档案</span><select class="tv-select" data-cf="project_id">' + opts + '</select></label>'
    + '<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-cf="project_name" value="' + esc(ch.project_name || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">变更批次</span><input class="tv-input" data-cf="change_no" placeholder="如 第2次变更" value="' + esc(ch.change_no || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">变更日期</span><input class="tv-input" type="date" data-cf="change_date" value="' + esc(String(ch.change_date || rpToday()).slice(0, 10)) + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">提出方</span><input class="tv-input" data-cf="initiator" placeholder="甲方变更/审图意见/现场签证" value="' + esc(ch.initiator || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" data-cf="status"><option value="pending"' + (ch.status === 'pending' ? ' selected' : '') + '>待确认</option><option value="confirmed"' + (ch.status === 'confirmed' ? ' selected' : '') + '>已确认</option><option value="implemented"' + (ch.status === 'implemented' ? ' selected' : '') + '>已执行</option><option value="rejected"' + (ch.status === 'rejected' ? ' selected' : '') + '>已驳回</option></select></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">变更内容摘要</span><textarea class="tv-textarea" data-cf="change_summary" rows="2">' + esc(ch.change_summary || '') + '</textarea></label>'
    + '<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">甲方新要求 / 变化点</span><textarea class="tv-textarea" data-cf="requirement_diff" rows="2">' + esc(ch.requirement_diff || '') + '</textarea></label>'
    + '<label class="tv-model-row"><span class="tv-muted">工期影响</span><input class="tv-input" data-cf="impact_schedule" placeholder="如 顺延10天" value="' + esc(ch.impact_schedule || '') + '"></label>'
    + '<label class="tv-model-row"><span class="tv-muted">造价增减（元，负为核减）</span><input class="tv-input" data-cf="impact_amount" value="' + esc(ch.impact_amount != null ? String(ch.impact_amount) : '') + '"></label>'
    + '<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">变更单原件（NAS 文件引用）</span><div class="tv-row"><input class="tv-input" data-cf="source_ref" style="flex:1" value="' + esc(ch.source_ref || '') + '"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpPickChgRef">选 NAS 原件</button></div></div>'
    + '</div><div class="tv-row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary" id="rpChgSave">保存变更记录</button></div>';
  var c = TV.modal(isEdit ? '编辑项目变更' : '记录项目变更', html); if(!c) return;
  var pk = c.querySelector('#rpPickChgRef');
  if(pk) pk.onclick = function(){ rpPickNas(function(ref){ var el = c.querySelector('[data-cf="source_ref"]'); if(el) el.value = ref; }); };
  var btn = c.querySelector('#rpChgSave'); if(!btn) return;
  btn.onclick = function(){
    var f = rpCollect(c, 'data-cf');
    if(!f.change_summary){ TV.toast('请填写变更内容摘要', 'warn'); return; }
    f.project_id = f.project_id ? Number(f.project_id) : null;
    if(!f.project_name && f.project_id){
      var hit = trList.filter(function(t){ return Number(t.id) === f.project_id; })[0];
      if(hit) f.project_name = hit.project_name || '';
    }
    if(!f.project_id && !f.project_name){ TV.toast('请选择项目或填写项目名称', 'warn'); return; }
    f.impact_amount = f.impact_amount ? Number(String(f.impact_amount).replace(/[,，\s¥￥]/g, '')) : 0;
    if(rpState.deptId && !isEdit) f.department_id = rpState.deptId;
    btn.disabled = true;
    var req = isEdit ? TV.api('PUT', '/api/projects/changes/' + existing.id, f) : TV.api('POST', '/api/projects/changes', f);
    req.then(function(){
      TV.toast('变更记录已保存', 'ok'); TV.closeModal();
      if(typeof onDone === 'function') onDone();
    }).catch(function(e){ btn.disabled = false; TV.toast((e && e.message) || '保存失败', 'err'); });
  };
}
`
