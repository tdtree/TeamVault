/**
 * 业务板块决策报表 · 右侧全息上下文抽屉（项目变更时间线+关联知识库原件 / 合同全息明细）。
 * 暴露 rpOpenProjectDrawer / rpOpenContractDrawer / rpCloseDrawer。
 */
export const reportsDrawerJs = String.raw`
function rpIsPreviewableRef(ref){
  return TV.fpExt && TV.fpExt.isPreviewableRef ? TV.fpExt.isPreviewableRef(ref) : /^(nas:|blob:|output:)/.test(String(ref || '').trim());
}
function rpEnsureDrawer(){
  var dr = document.getElementById('tv-rpt-drawer');
  if(!dr){
    dr = document.createElement('aside');
    dr.id = 'tv-rpt-drawer';
    dr.className = 'tv-drawer tv-wb-drawer';
    dr.setAttribute('hidden', 'hidden');
    dr.innerHTML = '<div class="tv-drawer-head">'
      + '<b id="rpDrTitle" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">明细详情</b>'
      + '<span id="rpDrHeadActs" style="display:inline-flex;gap:5px"></span>'
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpDrClose">关闭</button></div>'
      + '<div class="tv-drawer-body" id="rpDrBody"></div>';
    document.body.appendChild(dr);
    var cb = dr.querySelector('#rpDrClose');
    if(cb) cb.onclick = rpCloseDrawer;
  }
  dr.removeAttribute('hidden');
  dr.classList.add('open');
  return dr;
}
function rpCloseDrawer(){
  var dr = document.getElementById('tv-rpt-drawer');
  if(dr){ dr.classList.remove('open'); dr.setAttribute('hidden', 'hidden'); }
  rpState.activePid = 0;
  rpState.activeCid = 0;
  $$('#rpGrid [data-rp-pid], #rpGrid [data-rp-cid]').forEach(function(tr){
    if(tr.tagName === 'TR') tr.classList.remove('selected');
  });
}
async function rpOpenProjectDrawer(opts, onRefresh){
  opts = opts || {};
  var pid = Number(opts.id || 0);
  var pname = String(opts.projectName || '');
  rpState.activePid = pid;
  rpState.activeCid = 0;
  var dr = rpEnsureDrawer();
  var title = dr.querySelector('#rpDrTitle');
  var acts = dr.querySelector('#rpDrHeadActs');
  var body = dr.querySelector('#rpDrBody');
  if(title) title.textContent = pname || ('项目 #' + pid);
  if(acts) acts.innerHTML = '';
  if(body) body.innerHTML = '<p class="tv-muted">正在加载项目全息跟进与关联文档…</p>';
  var qs = [];
  if(pid > 0) qs.push('id=' + pid);
  if(pname) qs.push('projectName=' + encodeURIComponent(pname));
  try{
    var d = await TV.api('GET', '/api/projects/tracks/detail?' + qs.join('&'));
    var tr = (d && d.track) || d || {};
    var changes = Array.isArray(d && d.changes) ? d.changes : [];
    var stfObj = (d && d.staffing) || {};
    var internalTasks = Array.isArray(stfObj.internalTasks) ? stfObj.internalTasks : [];
    var subs = Array.isArray(stfObj.subcontractors) ? stfObj.subcontractors : [];
    var docs = Array.isArray(d && d.linkedDocs) ? d.linkedDocs : [];
    var tid = Number(tr.id || pid || 0);
    if(title) title.textContent = tr.project_name || pname || ('项目 #' + tid);
    if(acts){
      acts.innerHTML = '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpDrEditProj">编辑</button>'
        + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpDrAddChg">+ 新变更</button>';
      var ep = acts.querySelector('#rpDrEditProj');
      if(ep) ep.onclick = function(){ rpOpenProjectModal(tr, function(){ rpOpenProjectDrawer({ id:tid, projectName:tr.project_name || pname }, onRefresh); if(onRefresh) onRefresh(); }); };
      var ac = acts.querySelector('#rpDrAddChg');
      if(ac) ac.onclick = function(){ rpOpenChangeModal({ project_id:tid, project_name:tr.project_name || pname }, function(){ rpOpenProjectDrawer({ id:tid, projectName:tr.project_name || pname }, onRefresh); if(onRefresh) onRefresh(); }); };
    }
    var pct = Math.max(0, Math.min(100, Number(tr.progress_pct || 0)));
    var h = '<div class="tv-drawer-section">'
      + '<div class="tv-row" style="gap:6px;margin-bottom:6px">' + rpStageBadge(tr.stage)
      + '<span class="tv-muted">' + esc(tr.client_name || '') + '</span>'
      + (tr.lead_owner ? ('<span class="tv-badge">负责人: ' + esc(tr.lead_owner) + '</span>') : '')
      + '</div>'
      + '<div class="tv-row" style="gap:6px;margin-bottom:6px"><span class="tv-muted">当前进度</span>'
      + '<input class="tv-input" type="range" min="0" max="100" step="5" id="rpDrPctRange" value="' + pct + '" style="flex:1">'
      + '<input class="tv-input num" type="number" min="0" max="100" id="rpDrPctNum" value="' + pct + '" style="width:54px">'
      + (tid ? '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="rpDrPctSave">更新</button>' : '')
      + '</div>'
      + '<h4>项目概况</h4><div class="tv-card" style="padding:7px 9px;background:var(--surface-2);white-space:pre-wrap;font-size:12px">' + esc(tr.overview || '暂无概况描述') + '</div></div>';
    h += '<div class="tv-drawer-section"><h4>甲方要求详情</h4>'
      + '<div class="tv-card" style="padding:7px 9px;background:var(--surface-2);white-space:pre-wrap;font-size:12px">' + esc(tr.client_requirements || '暂无记录') + '</div></div>';
    h += '<div class="tv-drawer-section"><div class="tv-row" style="margin-bottom:4px"><h4 style="margin:0;flex:1">中间多次变更时间线（' + changes.length + '）</h4></div>';
    if(!changes.length){
      h += '<p class="tv-muted">暂无变更记录，点击右上角「+ 新变更」记录历次需求与变更。</p>';
    }else{
      h += '<div class="tv-rpt-tl">' + changes.map(function(c){
        var st = RP_CHG_ST[c.status] || ['blue', c.status || '已确认'];
        return '<div class="tv-rpt-tl-item">'
          + '<div class="tv-row" style="gap:5px;margin-bottom:3px"><span class="tv-badge amber">' + esc(c.change_no || '变更') + '</span>'
          + '<span class="tv-num tv-muted">' + esc(String(c.change_date || '').slice(0, 10)) + '</span>'
          + (c.initiator ? ('<span class="tv-muted">· ' + esc(c.initiator) + '</span>') : '')
          + '<span style="flex:1"></span><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></div>'
          + '<div style="white-space:pre-wrap">' + esc(c.change_summary || '-') + '</div>'
          + (c.requirement_diff ? ('<div class="tv-muted" style="margin-top:2px">甲方要求变化：' + esc(c.requirement_diff) + '</div>') : '')
          + '<div class="tv-row" style="gap:8px;margin-top:3px;font-size:11.5px">'
          + (c.impact_schedule ? ('<span class="tv-muted">工期：' + esc(c.impact_schedule) + '</span>') : '')
          + (Number(c.impact_amount || 0) ? ('<span class="tv-num">造价：' + (Number(c.impact_amount) > 0 ? '+' : '') + rpMoney(c.impact_amount) + '</span>') : '')
          + '<span style="flex:1"></span>'
          + (rpIsPreviewableRef(c.source_ref) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(c.source_ref) + '" data-preview-title="变更单原件">预览变更单</button>') : '')
          + '</div></div>';
      }).join('') + '</div>';
    }
    h += '</div>';
    var stfCount = internalTasks.length + subs.length;
    h += '<div class="tv-drawer-section"><h4>分包与内部人员安排（' + stfCount + '）</h4>';
    if(stfObj.plan || tr.staffing_plan) h += '<div class="tv-muted" style="margin-bottom:4px">' + esc(stfObj.plan || tr.staffing_plan) + '</div>';
    internalTasks.forEach(function(s){
      h += '<div class="tv-row" style="padding:4px 0;border-bottom:1px solid var(--border);gap:5px;font-size:12px">'
        + '<span class="tv-badge blue">内部</span><b>' + esc(s.assignee || '-') + '</b>'
        + '<span class="tv-muted" style="flex:1">' + esc(s.discipline || s.task_title || '') + '</span>'
        + '<span class="tv-num tv-muted">' + esc(String(s.end_date || '').slice(0, 10)) + '</span></div>';
    });
    subs.forEach(function(s){
      h += '<div class="tv-row" style="padding:4px 0;border-bottom:1px solid var(--border);gap:5px;font-size:12px">'
        + '<span class="tv-badge amber">分包</span><b>' + esc(s.vendor_name || '-') + '</b>'
        + '<span class="tv-muted" style="flex:1">' + esc(s.specialty || '') + '</span>'
        + (s.subcontract_amount != null ? ('<span class="tv-num">' + rpMoney(s.subcontract_amount) + '</span>') : '')
        + (rpIsPreviewableRef(s.contract_source_ref) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(s.contract_source_ref) + '" data-preview-title="分包合同">原件</button>') : '') + '</div>';
    });
    if(!stfCount && !stfObj.plan && !tr.staffing_plan) h += '<p class="tv-muted">暂无人员与分包排期。</p>';
    h += '</div>';
    h += '<div class="tv-drawer-section"><h4>关联知识库文档（' + docs.length + '）</h4>';
    if(!docs.length){
      h += '<p class="tv-muted">暂未匹配到关联文档，可点击顶部「同步知识库提取」自动关联。</p>';
    }else{
      h += docs.map(function(doc){
        var rawRef = String(doc.source_ref || '');
        var isDirect = new RegExp('^(nas:|blo' + 'b:|output:)').test(rawRef);
        var dt = doc.title || rawRef;
        var btn = isDirect
          ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(rawRef) + '" data-preview-title="' + esc(dt) + '">在线预览</button>')
          : (doc.id ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-docopen="' + esc(doc.id) + '">在线预览</button>') : '');
        return '<div class="tv-row" style="padding:4px 0;border-bottom:1px solid var(--border);gap:6px;font-size:12px">'
          + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(dt) + '">' + esc(dt) + '</span>' + btn + '</div>';
      }).join('');
    }
    h += '</div>';
    if(body){
      body.innerHTML = h;
      body.onclick = function(ev){
        var db = ev.target && ev.target.closest ? ev.target.closest('[data-rp-docopen]') : null;
        if(!db) return;
        TV.api('GET', '/api/kb/docs/' + db.getAttribute('data-rp-docopen')).then(function(doc){
          var md = String((doc && (doc.content_md || doc.content)) || '');
          var rendered = (TV.fpExt && TV.fpExt.mdToHtml) ? TV.fpExt.mdToHtml(md) : ('<pre style="white-space:pre-wrap">' + esc(md) + '</pre>');
          TV.modal((doc && doc.title) || '知识库文档', '<div class="tv-md-body">' + rendered + '</div>');
        }).catch(function(e){ TV.toast((e && e.message) || '读取文档失败', 'err'); });
      };
      var rg = body.querySelector('#rpDrPctRange'), nm = body.querySelector('#rpDrPctNum');
      if(rg && nm){
        rg.oninput = function(){ nm.value = rg.value; };
        nm.oninput = function(){ rg.value = String(Math.max(0, Math.min(100, Number(nm.value || 0)))); };
      }
      var sv = body.querySelector('#rpDrPctSave');
      if(sv && tid){
        sv.onclick = function(){
          var val = Math.max(0, Math.min(100, Number((nm && nm.value) || 0)));
          sv.disabled = true;
          TV.api('PUT', '/api/projects/tracks/' + tid, { progress_pct: val }).then(function(){
            TV.toast('进度已更新为 ' + val + '%', 'ok'); sv.disabled = false;
            if(onRefresh) onRefresh();
          }).catch(function(e){ sv.disabled = false; TV.toast((e && e.message) || '更新失败', 'err'); });
        };
      }
    }
  }catch(e){
    if(body) body.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
async function rpOpenContractDrawer(cid, onRefresh){
  var id = Number(cid || 0); if(!id) return;
  rpState.activeCid = id; rpState.activePid = 0;
  var dr = rpEnsureDrawer();
  var title = dr.querySelector('#rpDrTitle'), acts = dr.querySelector('#rpDrHeadActs'), body = dr.querySelector('#rpDrBody');
  if(title) title.textContent = '合同全息明细 #' + id;
  if(acts) acts.innerHTML = '<a class="tv-btn tv-btn-ghost tv-btn-sm" href="#/contracts">完整工作簿</a>';
  if(body) body.innerHTML = '<p class="tv-muted">正在加载合同收付、发票、分包与保证金明细…</p>';
  try{
    var d = await TV.api('GET', '/api/contracts/' + id + '/workbook-detail');
    var c = (d && d.contract) || {};
    var ms = d.milestones || [], inv = d.invoices || [], pay = d.payments || [], subs = d.subcontracts || [];
    var deps = d.deposits || ((rpState.hub && rpState.hub.finance && rpState.hub.finance.deposits) || []).filter(function(x){ return Number(x.contract_id) === id; });
    if(title) title.textContent = (c.project_name || c.customer_name || ('合同 #' + id)) + (c.contract_no ? (' · ' + c.contract_no) : '');
    var isExcl = Number(c.exclude_from_finance) === 1;
    if(acts){
      acts.innerHTML = (rpCanEdit() ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpDrToggleExcl">' + (isExcl ? '恢复财务核算' : '设为仅展示') + '</button>') : '')
        + '<a class="tv-btn tv-btn-ghost tv-btn-sm" href="#/contracts">完整工作簿</a>';
      var tgEx = acts.querySelector('#rpDrToggleExcl');
      if(tgEx) tgEx.onclick = function(){
        var next = isExcl ? 0 : 1; tgEx.disabled = true;
        TV.api('PUT', '/api/contracts/' + id, { exclude_from_finance: next }).then(function(){
          TV.toast(next ? '已设为仅展示（不纳入财务核算）' : '已恢复纳入财务核算', 'ok');
          rpOpenContractDrawer(id, onRefresh); if(onRefresh) onRefresh();
        }).catch(function(e){ tgEx.disabled = false; TV.toast((e && e.message) || '更新失败', 'err'); });
      };
    }
    var h = '<div class="tv-wb-kpis" style="padding:0 0 6px;margin-bottom:8px">'
      + (isExcl ? '<span class="tv-badge">仅展示（不纳入财务核算）</span>' : '')
      + '<span class="tv-wb-kpi"><span class="tv-muted">合同</span><b>' + rpMoney(c.total_amount) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">已收</span><b style="color:var(--green)">' + rpMoney(c.paid_amount) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">未收</span><b style="color:var(--amber)">' + rpMoney(c.unpaid_amount) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">分包</span><b>' + rpMoney(c.subcontract_amount) + '</b></span></div>';
    if(rpIsPreviewableRef(c.source_ref)) h += '<div style="margin-bottom:8px"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(c.source_ref) + '" data-preview-title="合同原件">在线预览合同原件</button></div>';
    h += '<div class="tv-drawer-section"><h4>付款节点（' + ms.length + '）</h4>'
      + (ms.length ? ms.map(function(m){ return '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);font-size:12px"><span style="flex:1">' + esc(m.stage_name || '-') + '</span><span class="tv-num">' + rpMoney(m.planned_amount) + '</span><span class="tv-badge ' + (m.status === 'paid' ? 'green' : 'blue') + '">' + (m.status === 'paid' ? '已收' : (m.status === 'waived' ? '豁免' : '待收')) + '</span></div>'; }).join('') : '<p class="tv-muted">暂无节点</p>') + '</div>';
    h += '<div class="tv-drawer-section"><h4>销项发票（' + inv.length + '）与实收款（' + pay.length + '）</h4>'
      + (inv.length ? inv.map(function(i){ return '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);font-size:12px"><span class="tv-badge blue">发票</span><span class="tv-num">' + esc(i.invoice_no || ('#' + i.id)) + '</span><span class="tv-muted" style="flex:1">' + esc(String(i.issue_date || '').slice(0, 10)) + '</span><span class="tv-num">' + rpMoney(i.amount) + '</span>' + (rpIsPreviewableRef(i.source_ref) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(i.source_ref) + '" data-preview-title="发票原件">预览</button>') : '') + '</div>'; }).join('') : '<p class="tv-muted">暂无发票</p>')
      + (pay.length ? pay.map(function(p){ return '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);font-size:12px"><span class="tv-badge green">收款</span><span>' + esc(p.payer_name || p.receiver_entity || ('收款 #' + p.id)) + '</span><span class="tv-muted" style="flex:1">' + esc(String(p.pay_date || '').slice(0, 10)) + '</span><span class="tv-num" style="color:var(--green)">' + rpMoney(p.amount) + '</span>' + (rpIsPreviewableRef(p.source_ref) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(p.source_ref) + '" data-preview-title="收款回单">预览</button>') : '') + '</div>'; }).join('') : '<p class="tv-muted">暂无实收款</p>') + '</div>';
    h += '<div class="tv-drawer-section"><h4>委外分包与受票（' + subs.length + '）</h4>'
      + (subs.length ? subs.map(function(s){ var miss = Number(s.missing_invoice_amount || Math.max(0, Number(s.subcontract_amount||0) - Number(s.invoiced_amount||0))); return '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);font-size:12px"><b>' + esc(s.vendor_name || '-') + '</b><span class="tv-muted" style="flex:1">' + esc(s.specialty || '') + '</span><span class="tv-num">' + rpMoney(s.subcontract_amount) + '</span>' + (miss > 0.01 ? ('<span class="tv-badge amber">缺' + rpCompactMoney(miss) + '</span>') : '<span class="tv-badge green">齐</span>') + '</div>'; }).join('') : '<p class="tv-muted">暂无分包</p>') + '</div>';
    h += '<div class="tv-drawer-section"><div class="tv-row" style="margin-bottom:3px"><h4 style="margin:0;flex:1">保证金收退（' + deps.length + '）</h4><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="rpDrAddDep">+ 登记保证金</button></div>'
      + (deps.length ? deps.map(function(x){ var st = rpDepStatusInfo(x); return '<div class="tv-row" style="padding:3px 0;border-bottom:1px solid var(--border);font-size:12px"><span style="flex:1">' + esc(x.deposit_type || '保证金') + ' · ' + esc(x.payee_name || '') + '</span><span class="tv-num">' + rpMoney(rpDepPaid(x)) + '</span><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></div>'; }).join('') : '<p class="tv-muted">暂无保证金记录</p>') + '</div>';
    if(body){
      body.innerHTML = h;
      var ad = body.querySelector('#rpDrAddDep');
      if(ad) ad.onclick = function(){ rpOpenDepositModal({ contract_id: id, project_name: c.project_name || '' }, function(){ rpOpenContractDrawer(id, onRefresh); if(onRefresh) onRefresh(); }); };
    }
  }catch(e){
    if(body) body.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请稍后重试') + '</p>';
  }
}
`
