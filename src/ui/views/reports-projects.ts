/**
 * 业务板块决策报表 · 项目持续跟进、多次变更、分包人员安排与商务资质总览渲染模块。
 * 暴露 rpProjKpisHtml / rpProjTracksHtml / rpProjChangesHtml / rpProjStaffingHtml / rpBizOpsHtml。
 */
export const reportsProjectsJs = String.raw`
var RP_CHG_ST = { pending:['amber','待确认'], confirmed:['blue','已确认'], implemented:['green','已执行'], rejected:['red','已驳回'] };
var RP_STG_CLS = { '启动':'blue', '方案':'blue', '初步':'blue', '初设':'blue', '施工':'amber', '深化':'amber', '验收':'green', '竣工':'green', '暂停':'red', '归档':'green' };

function rpStageBadge(stage){
  var s = String(stage || '跟进中');
  var cls = 'blue';
  Object.keys(RP_STG_CLS).forEach(function(k){ if(s.indexOf(k) >= 0) cls = RP_STG_CLS[k]; });
  return '<span class="tv-badge ' + cls + '">' + esc(s) + '</span>';
}
function rpGetTracks(hub){
  var p = (hub && hub.projects) || {};
  var raw = Array.isArray(p.items) ? p.items : (Array.isArray(p.tracks) ? p.tracks : []);
  return raw.filter(function(r){ return !r || !r.merged_into_project_id; });
}
function rpProjKpisHtml(hub, activeFilter, tab){
  var proj = (hub && hub.projects) || {};
  var tracks = rpGetTracks(hub);
  var changes = Array.isArray(proj.changes) ? proj.changes : [];
  var staffing = Array.isArray(proj.staffing) ? proj.staffing : [];
  var business = (hub && hub.business) || {};
  var quotes = Array.isArray(business.quotes) ? business.quotes : [];
  var adminOps = (hub && hub.adminOps) || {};
  var certs = Array.isArray(adminOps.certs) ? adminOps.certs : [];
  var staff = Array.isArray(adminOps.staff) ? adminOps.staff : [];
  var avgPct = tracks.length ? Math.round(tracks.reduce(function(s,p){ return s + Math.max(0, Math.min(100, Number(p.progress_pct || 0))); }, 0) / tracks.length) : 0;
  var chgProjCnt = tracks.filter(function(p){ return Number(p.change_count || 0) > 0; }).length;
  var docTotal = tracks.reduce(function(s,p){ return s + Number(p.kb_doc_count || 0); }, 0);
  var subCnt = staffing.filter(function(s){ return s.kind === 'subcontract'; }).length;
  var expWarnCnt = certs.concat(staff).filter(function(x){ var d = Number(x.days_left); return isFinite(d) && d <= 60; }).length;
  function pill(fKey, label, val, cls){
    var on = activeFilter === fKey;
    return '<button type="button" class="tv-kpi-pill' + (on ? ' active' : '') + '" data-rp-filter="' + esc(fKey) + '">'
      + '<span class="tv-muted">' + esc(label) + '</span>'
      + '<b' + (cls ? (' style="color:var(--' + cls + ')"') : '') + '>' + esc(val) + '</b></button>';
  }
  var h = '';
  if(tab === 'biz_ops'){
    h = pill('biz_quotes', '报价记录', quotes.length + '条', '')
      + '<span class="tv-wb-kpi"><span class="tv-muted">企业证照</span><b>' + certs.length + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">注册人员</span><b>' + staff.length + '</b></span>'
      + pill('exp_warn', '60天内到期', expWarnCnt + '项', expWarnCnt > 0 ? 'amber' : 'green');
  }else{
    h = '<span class="tv-wb-kpi"><span class="tv-muted">在跟进项目</span><b>' + tracks.length + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">平均进度</span><b style="color:var(--primary)">' + avgPct + '%</b></span>'
      + pill('has_changes', '发生变更项目', chgProjCnt + '个 / 共' + changes.length + '次', chgProjCnt > 0 ? 'amber' : '')
      + pill('has_sub', '分包/排期', subCnt + '项分包 / ' + staffing.length + '条', '')
      + '<span class="tv-wb-kpi"><span class="tv-muted">关联知识库文档</span><b>' + docTotal + '</b></span>'
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-overview="1">项目报价树</button>';
  }
  if(activeFilter) h += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-filter="" style="margin-left:auto">清除筛选</button>';
  else h += '<span class="tv-muted" style="margin-left:auto">单击项目行展开全息时间线与知识库关联原件</span>';
  return h;
}
function rpFilterTracks(rows, filter){
  var list = Array.isArray(rows) ? rows : [];
  if(!filter) return list;
  if(filter === 'has_changes') return list.filter(function(p){ return Number(p.change_count || 0) > 0; });
  if(filter === 'has_sub') return list.filter(function(p){ return Boolean(String(p.staffing_summary || p.staffing_plan || '').trim()); });
  return list;
}
function rpProjTracksHtml(rows, filter, activePid){
  var list = rpFilterTracks(rows, filter);
  var tk = 'rp_proj_t';
  var spec = {
    name: { type:'text', get:function(p){ return p.project_name || ''; } },
    party: { type:'text', get:function(p){ return p.client_name || p.lead_owner || ''; } },
    progress: { type:'num', get:function(p){ return Number(p.progress_pct || 0); } },
    changes: { type:'num', get:function(p){ return Number(p.change_count || 0); } },
    docs: { type:'num', get:function(p){ return Number(p.kb_doc_count || 0); } },
    _latest: { type:'date', get:function(p){ return p.latest_change_date || p.updated_at || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, '_latest', 'desc');
  var th = function(ck, lb, cls){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('name', '项目名称 / 编号', 'tv-sticky-col') + th('party', '甲方与负责人') + th('progress', '阶段与进度')
    + '<th class="tv-col-sep">项目概况</th><th>甲方要求</th>'
    + th('changes', '中间变更', 'tv-col-sep')
    + '<th class="tv-col-sep">分包与人员安排</th>'
    + th('docs', '关联文档', 'num tv-col-sep') + '<th>操作</th></tr></thead><tbody>';
  if(!list.length){
    return h + '<tr><td colspan="9" class="tv-muted" style="text-align:center;padding:18px">暂无项目跟进档案，点击上方「+ 新建项目跟进」或「同步知识库提取」。</td></tr></tbody></table>';
  }
  list.forEach(function(p){
    var sel = Number(activePid) > 0 && Number(activePid) === Number(p.id);
    var pct = Math.max(0, Math.min(100, Number(p.progress_pct || 0)));
    var chgCnt = Number(p.change_count || 0);
    var docs = Number(p.kb_doc_count || 0);
    var titleText = (p.project_name || ('项目 #' + p.id)) + (p.project_code ? (' [' + p.project_code + ']') : '');
    var partyText = [p.client_name || '', p.lead_owner ? ('负责:' + p.lead_owner) : ''].filter(Boolean).join(' · ') || '-';
    var chgHtml = chgCnt > 0
      ? ('<div style="display:flex;flex-direction:column;gap:2px"><span class="tv-badge amber" style="align-self:flex-start">' + chgCnt + '次变更</span>'
        + (p.latest_change_summary ? TV.fitTextHtml(p.latest_change_summary, { maxW:200, muted:true }) : '') + '</div>')
      : '<span class="tv-muted">无变更</span>';
    h += '<tr class="tv-wb-row-click' + (sel ? ' selected' : '') + '" data-rp-pid="' + esc(p.id || '') + '" data-rp-pname="' + esc(p.project_name || '') + '">'
      + '<td class="tv-sticky-col">' + TV.fitTextHtml(titleText, { bold:true, maxW:220 }) + '</td>'
      + '<td>' + TV.fitTextHtml(partyText, { maxW:180, muted:true }) + '</td>'
      + '<td style="min-width:126px"><div class="tv-row" style="gap:5px;flex-wrap:nowrap">' + rpStageBadge(p.stage)
      + '<div class="tv-wb-bar-mini" style="flex:1;min-width:44px"><span style="width:' + pct + '%;background:' + (pct >= 100 ? 'var(--green)' : 'var(--primary)') + '"></span></div>'
      + '<span class="tv-num" style="font-size:11px">' + pct + '%</span></div></td>'
      + '<td class="tv-col-sep">' + TV.fitTextHtml(p.overview, { maxW:220 }) + '</td>'
      + '<td>' + TV.fitTextHtml(p.client_requirements, { maxW:220 }) + '</td>'
      + '<td class="tv-col-sep">' + chgHtml + '</td>'
      + '<td class="tv-col-sep">' + TV.fitTextHtml(p.staffing_summary || p.staffing_plan, { maxW:220 }) + '</td>'
      + '<td class="num tv-col-sep">' + (docs > 0 ? ('<span class="tv-badge blue">' + docs + '</span>') : '<span class="tv-muted">0</span>') + '</td>'
      + '<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pt-open="' + esc(p.id || 0) + '" data-pt-name="' + esc(p.project_name || '') + '">报价树</button> '
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-chgnew="' + esc(p.id || '') + '" data-rp-chgname="' + esc(p.project_name || '') + '">+变更</button> '
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-pedit="' + esc(p.id || '') + '" data-rp-peditname="' + esc(p.project_name || '') + '">编辑</button></td></tr>';
  });
  return h + '</tbody></table>';
}
function rpProjChangesHtml(rows){
  var list = Array.isArray(rows) ? rows : [];
  var tk = 'rp_proj_chg';
  var spec = {
    project: { type:'text', get:function(c){ return c.project_name || ''; } },
    batch: { type:'text', get:function(c){ return c.change_no || ''; } },
    date: { type:'date', get:function(c){ return c.change_date || ''; } },
    cost: { type:'num', get:function(c){ return Number(c.impact_amount || 0); } },
    status: { type:'text', get:function(c){ return (RP_CHG_ST[c.status] && RP_CHG_ST[c.status][1]) || c.status || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, 'date', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '所属项目', 'tv-sticky-col') + th('batch', '变更批次') + th('date', '日期', 'num', 'desc') + '<th>提出方</th>'
    + '<th class="tv-col-sep">变更内容摘要</th><th>甲方要求变化</th>'
    + '<th class="tv-col-sep">工期影响</th>' + th('cost', '造价增减', 'num')
    + th('status', '状态 / 原件', 'tv-col-sep') + '</tr></thead><tbody>';
  if(!list.length){
    return h + '<tr><td colspan="9" class="tv-muted" style="text-align:center;padding:18px">暂无项目变更记录，点击上方「+ 记录变更」添加。</td></tr></tbody></table>';
  }
  list.forEach(function(c){
    var st = RP_CHG_ST[c.status] || ['blue', c.status || '已确认'];
    var cost = Number(c.impact_amount || 0);
    var costHtml = !cost ? '<span class="tv-muted">-</span>' : ('<span style="color:' + (cost > 0 ? 'var(--red)' : 'var(--green)') + '">' + (cost > 0 ? '+' : '') + rpMoney(cost) + '</span>');
    h += '<tr class="tv-wb-row-click" data-rp-pid="' + esc(c.project_id || '') + '" data-rp-pname="' + esc(c.project_name || '') + '">'
      + '<td class="tv-sticky-col">' + TV.fitTextHtml(c.project_name, { bold:true, maxW:210 }) + '</td>'
      + '<td><span class="tv-badge amber">' + esc(c.change_no || '变更') + '</span></td>'
      + '<td class="num">' + esc(String(c.change_date || '-').slice(0, 10)) + '</td>'
      + '<td>' + TV.fitTextHtml(c.initiator, { maxW:120, muted:true }) + '</td>'
      + '<td class="tv-col-sep">' + TV.fitTextHtml(c.change_summary, { maxW:250 }) + '</td>'
      + '<td>' + TV.fitTextHtml(c.requirement_diff, { maxW:220 }) + '</td>'
      + '<td class="tv-col-sep">' + TV.fitTextHtml(c.impact_schedule, { maxW:140, muted:true }) + '</td>'
      + '<td class="num">' + costHtml + '</td>'
      + '<td class="tv-col-sep" style="white-space:nowrap"><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span> '
      + (c.source_ref && (TV.fpExt && TV.fpExt.isPreviewableRef ? TV.fpExt.isPreviewableRef(c.source_ref) : /^(nas:|blob:|output:)/.test(String(c.source_ref || '').trim())) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(c.source_ref) + '" data-preview-title="变更单原件">原件</button> ') : '')
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-chgedit="' + esc(c.id) + '">编辑</button></td></tr>';
  });
  return h + '</tbody></table>';
}
function rpProjStaffingHtml(rows, filter){
  var list = Array.isArray(rows) ? rows : [];
  if(filter === 'has_sub') list = list.filter(function(s){ return s.kind === 'subcontract'; });
  var showMoney = rpCanFinance();
  var tk = 'rp_proj_stf';
  var spec = {
    project: { type:'text', get:function(s){ return s.project_name || ''; } },
    person: { type:'text', get:function(s){ return s.person_or_vendor || ''; } },
    kind: { type:'text', get:function(s){ return s.kind === 'subcontract' ? '委外分包' : '内部排期'; } },
    schedule: { type:'date', get:function(s){ return s.schedule || ''; } },
    amount: { type:'num', get:function(s){ return s.subcontract_amount != null ? Number(s.subcontract_amount) : null; } },
    status: { type:'text', get:function(s){ return s.status || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, 'schedule', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '所属项目', 'tv-sticky-col') + th('person', '人员 / 分包单位') + th('kind', '类型')
    + '<th class="tv-col-sep">专业与分工内容</th>' + th('schedule', '周期', '', 'desc')
    + (showMoney ? th('amount', '分包金额 / 受票', 'num tv-col-sep') : '')
    + th('status', '状态', 'tv-col-sep') + '</tr></thead><tbody>';
  if(!list.length){
    return h + '<tr><td colspan="' + (showMoney ? 7 : 6) + '" class="tv-muted" style="text-align:center;padding:18px">暂无人员排期与委外分包记录。</td></tr></tbody></table>';
  }
  list.forEach(function(s){
    var isSub = s.kind === 'subcontract';
    h += '<tr>'
      + '<td class="tv-sticky-col">' + TV.fitTextHtml(s.project_name, { bold:true, maxW:220 }) + '</td>'
      + '<td>' + TV.fitTextHtml(s.person_or_vendor, { maxW:190 }) + '</td>'
      + '<td><span class="tv-badge ' + (isSub ? 'amber' : 'blue') + '">' + (isSub ? '委外分包' : '内部排期') + '</span></td>'
      + '<td class="tv-col-sep">' + TV.fitTextHtml(s.role_or_specialty, { maxW:240 }) + '</td>'
      + '<td class="num">' + esc(s.schedule || '-') + '</td>'
      + (showMoney ? ('<td class="num tv-col-sep">' + (isSub && s.subcontract_amount != null ? (rpMoney(s.subcontract_amount) + ' / ' + rpMoney(s.invoiced_amount || 0)) : '<span class="tv-muted">-</span>') + '</td>') : '')
      + '<td class="tv-col-sep">' + esc(s.status || '-') + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function rpBizOpsHtml(hub, filter){
  var business = (hub && hub.business) || {};
  var quotes = Array.isArray(business.quotes) ? business.quotes : [];
  var adminOps = (hub && hub.adminOps) || {};
  var certs = Array.isArray(adminOps.certs) ? adminOps.certs : [];
  var staff = Array.isArray(adminOps.staff) ? adminOps.staff : [];
  if(filter === 'exp_warn'){
    certs = certs.filter(function(x){ var d = Number(x.days_left); return isFinite(d) && d <= 60; });
    staff = staff.filter(function(x){ var d = Number(x.days_left); return isFinite(d) && d <= 60; });
  }
  var h = '<div style="display:grid;gap:8px;padding:6px">';
  if(filter !== 'exp_warn'){
    var qtk = 'rp_biz_q';
    var qspec = {
      customer: { type:'text', get:function(q){ return q.customer_name || ''; } },
      project: { type:'text', get:function(q){ return q.project_or_product || ''; } },
      amount: { type:'num', get:function(q){ return Number(q.amount || 0); } },
      date: { type:'date', get:function(q){ return q.quoted_date || ''; } },
      owner: { type:'text', get:function(q){ return q.owner_name || ''; } }
    };
    var qList = TV.tableSort ? TV.tableSort.sort(quotes, qtk, qspec, 'date', 'desc') : quotes;
    var qth = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(qtk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
    h += '<div style="border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden">'
      + '<div style="padding:4px 8px;background:var(--surface-2);font-weight:600;font-size:12px;border-bottom:1px solid var(--border)">商务报价动态（' + qList.length + '）</div>'
      + '<table class="tv-table tv-table-dense"><thead><tr>' + qth('customer', '客户名称', 'tv-sticky-col') + qth('project', '项目 / 产品') + qth('amount', '报价金额', 'num') + qth('date', '报价日期', 'num', 'desc') + qth('owner', '负责人') + '<th>说明</th></tr></thead><tbody>';
    if(!qList.length) h += '<tr><td colspan="6" class="tv-muted" style="text-align:center;padding:12px">暂无报价记录。</td></tr>';
    else qList.slice(0, 60).forEach(function(q){
      h += '<tr><td class="tv-sticky-col">' + TV.fitTextHtml(q.customer_name, { bold:true, maxW:200 }) + '</td>'
        + '<td>' + TV.fitTextHtml(q.project_or_product, { maxW:240 }) + '</td>'
        + '<td class="num">' + rpMoney(q.amount) + '</td>'
        + '<td class="num">' + esc(String(q.quoted_date || '-').slice(0, 10)) + '</td>'
        + '<td>' + esc(q.owner_name || '-') + '</td>'
        + '<td>' + TV.fitTextHtml(q.tax_note || q.note || '', { maxW:180, muted:true }) + '</td></tr>';
    });
    h += '</tbody></table></div>';
  }
  if(filter !== 'biz_quotes'){
    var merged = certs.map(function(c){ return { name:c.cert_name, cat:c.cert_category || '企业证照', expire:c.expire_date, days:c.days_left, owner:c.holder_entity || '', status:c.status }; })
      .concat(staff.map(function(s){ return { name:s.person_name + (s.specialty ? (' · ' + s.specialty) : ''), cat:'注册人员', expire:s.contract_end || s.continuing_edu_due, days:s.days_left, owner:s.reg_unit || '', status:s.status }; }));
    var etk = 'rp_biz_e';
    var espec = {
      name: { type:'text', get:function(x){ return x.name || ''; } },
      cat: { type:'text', get:function(x){ return x.cat || ''; } },
      expire: { type:'date', get:function(x){ return x.expire || ''; } },
      days: { type:'num', get:function(x){ return x.days != null ? Number(x.days) : null; } },
      status: { type:'text', get:function(x){ return x.status || ''; } }
    };
    if(TV.tableSort) merged = TV.tableSort.sort(merged, etk, espec, 'expire', 'desc');
    var eth = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(etk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
    h += '<div style="border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden">'
      + '<div style="padding:4px 8px;background:var(--surface-2);font-weight:600;font-size:12px;border-bottom:1px solid var(--border)">企业资质与注册人员到期速览（' + merged.length + '）</div>'
      + '<table class="tv-table tv-table-dense"><thead><tr>' + eth('name', '证照 / 注册人员', 'tv-sticky-col') + eth('cat', '类别') + eth('expire', '到期日期', 'num', 'desc') + eth('days', '剩余天数', 'num') + '<th>主体 / 单位</th>' + eth('status', '状态') + '</tr></thead><tbody>';
    if(!merged.length) h += '<tr><td colspan="6" class="tv-muted" style="text-align:center;padding:12px">暂无到期记录或当前账号未授权证照板块。</td></tr>';
    else merged.slice(0, 80).forEach(function(x){
      var d = x.days != null ? Number(x.days) : NaN;
      var cls = !isFinite(d) ? '' : (d < 0 ? 'red' : (d <= 30 ? 'red' : (d <= 60 ? 'amber' : 'green')));
      var dTxt = !isFinite(d) ? '-' : (d < 0 ? ('已过期' + Math.abs(d) + '天') : (d + '天'));
      h += '<tr><td class="tv-sticky-col">' + TV.fitTextHtml(x.name, { bold:true, maxW:220 }) + '</td>'
        + '<td><span class="tv-badge">' + esc(x.cat) + '</span></td>'
        + '<td class="num">' + esc(String(x.expire || '-').slice(0, 10)) + '</td>'
        + '<td class="num"><span class="tv-badge ' + cls + '">' + esc(dTxt) + '</span></td>'
        + '<td>' + TV.fitTextHtml(x.owner, { maxW:180, muted:true }) + '</td>'
        + '<td>' + esc(x.status || '有效') + '</td></tr>';
    });
    h += '</tbody></table></div>';
  }
  return h + '</div>';
}
`
