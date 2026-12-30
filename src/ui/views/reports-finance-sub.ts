/**
 * 业务板块决策报表 · 分部门总览矩阵（dept_overview）与财务节点/开票/分包明细切表（fin_details）。
 * 暴露 rpDeptOverviewHtml / rpFinDetailsHtml / rpFinDetailKpisHtml，由 reports.ts 拼入同一闭包。
 */
export const reportsFinanceSubJs = String.raw`
var RP_SECTOR_LABEL = {
  finance:'财务板块', project:'项目板块', business:'商务板块', admin_ops:'综合资质', general:'综合板块'
};
var RP_MS_ST = { pending:['amber','待收款'], paid:['green','已收款'], waived:['','已豁免'] };
var RP_INV_ST = { valid:['green','有效'], voided:['red','已作废'], red_offset:['red','已红冲'] };
var RP_SUB_ST = { active:['blue','执行中'], completed:['green','已完工'], terminated:['red','已终止'] };

function rpFallbackMetrics(d, hub){
  var kind = String((d && d.sectorKind) || 'general');
  var canFin = rpCanFinance();
  if(kind === 'finance' && canFin){
    var fk = (hub && hub.finance && hub.finance.kpis) || {};
    var depUnret = fk.deposit_unreturned != null ? fk.deposit_unreturned : (fk.deposit_unreturned_amount || 0);
    return [
      { label:'合同总额', value:rpCompactMoney(fk.contract_amount || 0), tone:'' },
      { label:'开票未回', value:rpCompactMoney(fk[KEY_INV_UNPAID] || 0), tone:Number(fk[KEY_INV_UNPAID]||0)>0?'red':'' },
      { label:'未退保证金', value:rpCompactMoney(depUnret), tone:Number(depUnret)>0?'amber':'' }
    ];
  }
  if(kind === 'project'){
    var tracks = rpGetTracks(hub).filter(function(p){ return !d.id || !p.department_id || Number(p.department_id) === Number(d.id); });
    var chg = tracks.reduce(function(s,p){ return s + Number(p.change_count || 0); }, 0);
    return [
      { label:'跟进项目', value:tracks.length + '个', tone:'' },
      { label:'累计变更', value:chg + '次', tone:chg>0?'amber':'' }
    ];
  }
  if(kind === 'business'){
    var bk = (hub && hub.business && hub.business.kpis) || {};
    return [
      { label:'报价笔数', value:(bk.quoteCount || 0) + '条', tone:'' },
      { label:'报价金额', value:rpCompactMoney(bk.quoteTotalAmount || 0), tone:'' }
    ];
  }
  if(kind === 'admin_ops'){
    var ak = (hub && hub.adminOps && hub.adminOps.kpis) || {};
    return [
      { label:'企业证照', value:(ak.certCount || 0) + '份', tone:'' },
      { label:'临期证照', value:(ak.expiringCertCount || 0) + '份', tone:Number(ak.expiringCertCount||0)>0?'amber':'green' },
      { label:'注册人员', value:(ak.staffCount || 0) + '人', tone:'' }
    ];
  }
  var allT = rpGetTracks(hub);
  return [{ label:'关联项目', value:allT.length + '个', tone:'' }];
}
function rpDeptTargetTab(d){
  if(d && d.targetTab){
    var tt = String(d.targetTab);
    if((tt === 'fin_contracts' || tt === 'fin_deposits' || tt === 'fin_details') && !rpCanFinance()) return 'proj_tracks';
    return tt;
  }
  var kind = String((d && d.sectorKind) || 'general');
  if(kind === 'finance' && rpCanFinance()) return 'fin_contracts';
  if(kind === 'project') return 'proj_tracks';
  if(kind === 'business' || kind === 'admin_ops') return 'biz_ops';
  return 'proj_tracks';
}
function rpDeptOverviewKpisHtml(hub){
  var depts = (hub && Array.isArray(hub.departments)) ? hub.departments : [];
  var l2 = depts.reduce(function(s,d){ return s + Number(d.l2DocCount || 0); }, 0);
  var l3 = depts.reduce(function(s,d){ return s + Number(d.l3DocCount || 0); }, 0);
  var drafts = depts.length ? Number(depts[0].pendingDraftCount || 0) : 0;
  return '<span class="tv-wb-kpi"><span class="tv-muted">授权部门</span><b>' + depts.length + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">L2 全文资料</span><b>' + l2 + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">L3 深度索引</span><b style="color:var(--green)">' + l3 + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">待确认草稿</span><b style="color:' + (drafts>0?'var(--amber)':'var(--muted)') + '">' + drafts + '</b></span>'
    + '<span class="tv-muted" style="margin-left:auto">按部门自动汇总实时台账与知识库覆盖，点击直达板块明细报表</span>';
}
function rpDeptOverviewHtml(hub){
  var depts = (hub && Array.isArray(hub.departments)) ? hub.departments : [];
  if(!depts.length){
    return '<p class="tv-muted" style="padding:18px;text-align:center">暂无已授权部门板块，请联系管理员配置部门与成员权限。</p>';
  }
  return '<div class="tv-dept-ov-grid">' + depts.map(function(d){
    var icoHtml = (TV.icon && typeof TV.icon === 'function') ? TV.icon(d.icon || 'building', 15) : '';
    var sectorLabel = RP_SECTOR_LABEL[d.sectorKind] || '综合板块';
    var metrics = (Array.isArray(d.metrics) && d.metrics.length) ? d.metrics : rpFallbackMetrics(d, hub);
    var tTab = rpDeptTargetTab(d);
    var metricHtml = metrics.slice(0, 4).map(function(m){
      var color = m.tone === 'red' ? 'var(--red)' : (m.tone === 'amber' ? 'var(--amber)' : (m.tone === 'green' ? 'var(--green)' : 'var(--text)'));
      return '<span class="tv-badge" style="background:var(--surface-2);color:var(--muted)">'
        + esc(m.label || '') + ' <b style="color:' + color + ';font-family:var(--font-mono)">' + esc(m.value != null ? m.value : '-') + '</b></span>';
    }).join('');
    return '<div class="tv-dept-ov-card">'
      + '<div class="tv-row" style="gap:6px;flex-wrap:nowrap">'
      + '<span class="tv-dept-brand-ico" style="width:22px;height:22px">' + icoHtml + '</span>'
      + '<b style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(d.name || d.code || '') + '</b>'
      + '<span class="tv-badge blue">' + esc(sectorLabel) + '</span></div>'
      + '<div class="tv-row" style="gap:8px;font-size:11.5px;color:var(--muted)">'
      + '<span>L2 全文：<b class="tv-num" style="color:var(--text)">' + Number(d.l2DocCount || 0) + '</b></span>'
      + '<span>L3 深度：<b class="tv-num" style="color:var(--green)">' + Number(d.l3DocCount || 0) + '</b></span>'
      + '</div>'
      + '<div class="tv-dept-ov-metrics">' + metricHtml + '</div>'
      + '<div class="tv-row" style="margin-top:auto;padding-top:4px;border-top:1px solid var(--border)">'
      + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" style="margin-left:auto" data-rp-open-dept="' + esc(d.id) + '" data-rp-open-tab="' + esc(tTab) + '">打开该板块报表</button>'
      + '</div></div>';
  }).join('') + '</div>';
}
function rpFinDetailKpisHtml(hub, subTab){
  var fin = (hub && hub.finance) || {};
  var ms = Array.isArray(fin.milestones) ? fin.milestones : [];
  var inv = Array.isArray(fin.invoices) ? fin.invoices : [];
  var subs = Array.isArray(fin.subcontracts) ? fin.subcontracts : [];
  var seg = '<div class="tv-sub-seg">'
    + '<button type="button" class="' + (subTab === 'milestones' ? 'active' : '') + '" data-rp-finsub="milestones">付款节点明细（' + ms.length + '）</button>'
    + '<button type="button" class="' + (subTab === 'invoices' ? 'active' : '') + '" data-rp-finsub="invoices">销项开票与账龄（' + inv.length + '）</button>'
    + '<button type="button" class="' + (subTab === 'subcontracts' ? 'active' : '') + '" data-rp-finsub="subcontracts">委外分包与受票（' + subs.length + '）</button>'
    + '</div>';
  var overCnt = ms.filter(function(m){ return m.status === 'pending' && m.due_date && String(m.due_date).slice(0,10) < rpToday(); }).length;
  var missCnt = subs.filter(function(s){ return Number(s.missing_invoice_amount || Math.max(0, Number(s.subcontract_amount||0) - Number(s.invoiced_amount||0))) > 0.01; }).length;
  return seg
    + '<span class="tv-wb-kpi"><span class="tv-muted">逾期节点</span><b style="color:' + (overCnt>0?'var(--red)':'var(--green)') + '">' + overCnt + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">分包缺票</span><b style="color:' + (missCnt>0?'var(--amber)':'var(--green)') + '">' + missCnt + '</b></span>'
    + '<span class="tv-muted" style="margin-left:auto">点击项目名打开合同全息抽屉 · 原件在线预览</span>';
}
function rpRefLink(ref, title){
  var ok = TV.fpExt && TV.fpExt.isPreviewableRef ? TV.fpExt.isPreviewableRef(ref) : /^(nas:|blob:|output:)/.test(String(ref || '').trim());
  if(!ok) return '<span class="tv-muted">-</span>';
  return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(ref) + '" data-preview-title="' + esc(title || '原件') + '">预览</button>';
}
function rpFinMilestonesHtml(rows){
  var list = Array.isArray(rows) ? rows : [];
  var today = rpToday();
  var tk = 'rp_fin_ms';
  var spec = {
    project: { type:'text', get:function(m){ return m.project_name || m.contract_no || ''; } },
    stage: { type:'text', get:function(m){ return m.stage_name || ''; } },
    planned: { type:'num', get:function(m){ return Number(m.planned_amount || 0); } },
    actual: { type:'num', get:function(m){ return Number(m.actual_amount != null ? m.actual_amount : (m.status === 'paid' ? m.planned_amount : 0)); } },
    date: { type:'date', get:function(m){ return m.paid_date || m.due_date || ''; } },
    status: { type:'text', get:function(m){ var k = m.status || 'pending'; return (k === 'pending' && m.due_date && String(m.due_date).slice(0,10) < today) ? '已逾期' : ((RP_MS_ST[k] && RP_MS_ST[k][1]) || k); } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, 'date', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '关联项目 / 合同', 'tv-sticky-col') + th('stage', '节点名称') + th('planned', '比例 / 计划金额', 'num tv-col-sep')
    + th('actual', '实收金额', 'num') + th('date', '到期 / 收款日', 'num', 'desc') + th('status', '状态') + '<th class="tv-col-sep">回单 / 操作</th></tr></thead><tbody>';
  if(!list.length) return h + '<tr><td colspan="7" class="tv-muted" style="text-align:center;padding:18px">暂无付款节点明细。</td></tr></tbody></table>';
  list.forEach(function(m){
    var stKey = m.status || 'pending';
    var isOver = stKey === 'pending' && m.due_date && String(m.due_date).slice(0,10) < today;
    var st = isOver ? ['red','已逾期'] : (RP_MS_ST[stKey] || ['blue', stKey]);
    var ratio = (m.ratio_pct != null && m.ratio_pct !== '') ? (Number(m.ratio_pct) + '% / ') : '';
    var pLabel = (m.project_name || m.contract_no || ('合同 #' + m.contract_id)) + (m.contract_no && m.project_name ? (' [' + m.contract_no + ']') : '');
    var actAmt = m.actual_amount != null ? m.actual_amount : (stKey === 'paid' ? m.planned_amount : 0);
    h += '<tr><td class="tv-sticky-col"><a href="javascript:void(0)" data-rp-cid="' + esc(m.contract_id) + '">' + TV.fitTextHtml(pLabel, { bold:true, maxW:230 }) + '</a></td>'
      + '<td>' + TV.fitTextHtml(m.stage_name, { maxW:180 }) + '</td>'
      + '<td class="num tv-col-sep">' + esc(ratio) + rpMoney(m.planned_amount) + '</td>'
      + '<td class="num" style="color:' + (Number(actAmt)>0?'var(--green)':'var(--muted)') + '">' + rpMoney(actAmt) + '</td>'
      + '<td class="num">' + esc(String(m.paid_date || m.due_date || '-').slice(0,10)) + '</td>'
      + '<td><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></td>'
      + '<td class="tv-col-sep" style="white-space:nowrap">' + rpRefLink(m.source_ref, '节点回单')
      + (stKey === 'pending' && rpCanEdit() ? (' <button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-rp-mspaid="' + esc(m.id) + '">标已收</button>') : '')
      + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function rpFinInvoicesHtml(rows){
  var list = Array.isArray(rows) ? rows : [];
  var tk = 'rp_fin_inv';
  var spec = {
    project: { type:'text', get:function(x){ return x.project_name || x.contract_no || ''; } },
    no: { type:'text', get:function(x){ return x.invoice_no || ''; } },
    buyer: { type:'text', get:function(x){ return x.buyer_name || ''; } },
    amount: { type:'num', get:function(x){ return Number(x.amount || 0); } },
    date: { type:'date', get:function(x){ return x.issue_date || ''; } },
    status: { type:'text', get:function(x){ return (RP_INV_ST[x.status||'valid'] && RP_INV_ST[x.status||'valid'][1]) || x.status || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, 'date', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '关联项目', 'tv-sticky-col') + th('no', '发票号码') + th('buyer', '购买方')
    + th('amount', '开票金额', 'num tv-col-sep') + th('date', '开票日期', 'num', 'desc') + '<th>票种 / 税率</th>' + th('status', '状态') + '<th class="tv-col-sep">原件</th></tr></thead><tbody>';
  if(!list.length) return h + '<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">暂无销项开票记录。</td></tr></tbody></table>';
  list.forEach(function(inv){
    var st = RP_INV_ST[inv.status || 'valid'] || ['blue', inv.status || '有效'];
    var pCell = inv.contract_id ? ('<a href="javascript:void(0)" data-rp-cid="' + esc(inv.contract_id) + '">' + TV.fitTextHtml(inv.project_name || inv.contract_no || ('#' + inv.contract_id), { bold:true, maxW:220 }) + '</a>') : '<span class="tv-muted">未关联</span>';
    h += '<tr><td class="tv-sticky-col">' + pCell + '</td>'
      + '<td class="tv-num">' + esc(inv.invoice_no || ('#' + inv.id)) + '</td>'
      + '<td>' + TV.fitTextHtml(inv.buyer_name, { maxW:190 }) + '</td>'
      + '<td class="num tv-col-sep">' + rpMoney(inv.amount) + '</td>'
      + '<td class="num">' + esc(String(inv.issue_date || '-').slice(0,10)) + '</td>'
      + '<td>' + esc((inv.invoice_type || '普通发票') + (inv.tax_rate ? (' · ' + inv.tax_rate) : '')) + '</td>'
      + '<td><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></td>'
      + '<td class="tv-col-sep">' + rpRefLink(inv.source_ref, inv.invoice_no || '销项发票') + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function rpFinSubcontractsHtml(rows){
  var list = Array.isArray(rows) ? rows : [];
  var tk = 'rp_fin_sub';
  var spec = {
    project: { type:'text', get:function(s){ return s.project_name || s.contract_no || ''; } },
    vendor: { type:'text', get:function(s){ return s.vendor_name || ''; } },
    amount: { type:'num', get:function(s){ return Number(s.subcontract_amount || 0); } },
    paid: { type:'num', get:function(s){ return Number(s.paid_amount || 0); } },
    invoiced: { type:'num', get:function(s){ return Number(s.invoiced_amount || 0); } },
    status: { type:'text', get:function(s){ return (RP_SUB_ST[s.status] && RP_SUB_ST[s.status][1]) || s.status || ''; } },
    _latest: { type:'date', get:function(s){ return s.updated_at || s.created_at || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, '_latest', 'desc');
  var th = function(ck, lb, cls){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '关联项目', 'tv-sticky-col') + th('vendor', '分包单位') + '<th>专业与内容</th>'
    + th('amount', '分包总额', 'num tv-col-sep') + th('paid', '已付分包款', 'num') + th('invoiced', '已收进项票 / 缺票', 'num')
    + th('status', '状态') + '<th class="tv-col-sep">原件</th></tr></thead><tbody>';
  if(!list.length) return h + '<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">暂无委外分包记录。</td></tr></tbody></table>';
  list.forEach(function(s){
    var st = RP_SUB_ST[s.status] || ['blue', '执行中'];
    var miss = Number(s.missing_invoice_amount != null ? s.missing_invoice_amount : Math.max(0, Number(s.subcontract_amount||0) - Number(s.invoiced_amount||0)));
    h += '<tr><td class="tv-sticky-col"><a href="javascript:void(0)" data-rp-cid="' + esc(s.contract_id) + '">' + TV.fitTextHtml(s.project_name || s.contract_no || ('#' + s.contract_id), { bold:true, maxW:210 }) + '</a></td>'
      + '<td>' + TV.fitTextHtml(s.vendor_name, { bold:true, maxW:180 }) + '</td>'
      + '<td>' + TV.fitTextHtml(s.specialty, { maxW:180, muted:true }) + '</td>'
      + '<td class="num tv-col-sep">' + rpMoney(s.subcontract_amount) + '</td>'
      + '<td class="num">' + rpMoney(s.paid_amount) + '</td>'
      + '<td class="num">' + rpMoney(s.invoiced_amount) + (miss > 0.01 ? (' <span class="tv-badge amber">缺' + rpCompactMoney(miss) + '</span>') : ' <span class="tv-badge green">已齐</span>') + '</td>'
      + '<td><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></td>'
      + '<td class="tv-col-sep" style="white-space:nowrap">' + rpRefLink(s.contract_source_ref, '分包合同') + ' ' + rpRefLink(s.invoice_source_ref, '进项票') + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function rpFinDetailsHtml(hub, subTab){
  var fin = (hub && hub.finance) || {};
  if(subTab === 'invoices') return rpFinInvoicesHtml(fin.invoices);
  if(subTab === 'subcontracts') return rpFinSubcontractsHtml(fin.subcontracts);
  return rpFinMilestonesHtml(fin.milestones);
}
`
