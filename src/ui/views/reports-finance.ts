/**
 * 业务板块决策报表 · 财务与保证金高密度渲染模块（合同收付受票表 + 保证金收退表）。
 * 暴露 rpFinKpisHtml / rpFinContractsHtml / rpFinDepositsHtml，由 reports.ts 拼入同一闭包。
 */
export const reportsFinanceJs = String.raw`
var RP_DEP_TYPES = ['投标保证金', '履约保证金', '质量保证金', '农民工工资保证金', '押金', '其他保证金'];
var RP_DEP_ST = {
  unreturned:['amber','未退回'],
  partial:['blue','部分退回'],
  returned:['green','已退清'],
  forfeited:['red','已扣除'],
  overdue:['red','超期未退']
};
var RP_CT_ST = { active:['blue','履约中'], completed:['green','已完工'], terminated:['red','已终止'] };

function rpIsPreviewableRef(ref){ var s = String(ref || ''); return (TV.fpExt && TV.fpExt.isPreviewableRef) ? TV.fpExt.isPreviewableRef(s) : /^(nas:|blob:|output:)/.test(s); }
function rpDepPaid(d){ return Number(d && (d.paid_amount != null ? d.paid_amount : d.amount) || 0); }
function rpDepUnret(d){
  if(d && d.status === 'forfeited') return 0;
  var v = d && d.unreturned_amount != null ? Number(d.unreturned_amount) : (rpDepPaid(d) - Number(d && d.returned_amount || 0));
  return isFinite(v) ? Math.max(0, v) : 0;
}
function rpIsOverdueDeposit(d){
  if(!d || d.status === 'forfeited' || d.status === 'returned') return false;
  if(d.is_overdue) return true;
  var unret = rpDepUnret(d);
  if(unret <= 0) return false;
  var due = String(d.expected_return_date || '').slice(0, 10);
  return Boolean(due && due < rpToday());
}
function rpDepStatusInfo(d){
  if(d && d.status === 'forfeited') return RP_DEP_ST.forfeited;
  var unret = rpDepUnret(d);
  if(unret <= 0 && rpDepPaid(d) > 0) return RP_DEP_ST.returned;
  if(rpIsOverdueDeposit(d)){
    var od = Number(d && d.overdue_days || 0);
    return ['red', od > 0 ? ('超期' + od + '天') : '超期未退'];
  }
  if(Number(d && d.returned_amount || 0) > 0) return RP_DEP_ST.partial;
  return RP_DEP_ST.unreturned;
}
function rpFinKpisHtml(hub, activeFilter, tab){
  var fin = (hub && hub.finance) || {};
  var k = fin.kpis || {};
  var contracts = Array.isArray(fin.contracts) ? fin.contracts : [];
  var deposits = Array.isArray(fin.deposits) ? fin.deposits : [];
  var acctContracts = contracts.filter(function(c){ return Number(c.exclude_from_finance) !== 1; });
  var cTotal = k.contract_amount != null ? Number(k.contract_amount) : acctContracts.reduce(function(s,c){ return s + Number(c.total_amount||0); }, 0);
  var cInv = k.invoiced_amount != null ? Number(k.invoiced_amount) : acctContracts.reduce(function(s,c){ return s + Number(c.invoiced_amount||0); }, 0);
  var cPaid = k.paid_amount != null ? Number(k.paid_amount) : acctContracts.reduce(function(s,c){ return s + Number(c.paid_amount||0); }, 0);
  var cInvUnpaid = k[KEY_INV_UNPAID] != null ? Number(k[KEY_INV_UNPAID]) : acctContracts.reduce(function(s,c){ return s + Math.max(0, Number(c.invoiced_amount||0) - Number(c.paid_amount||0)); }, 0);
  var overMsCnt = acctContracts.filter(function(c){ return Number(c.overdue_milestone_count||0) > 0; }).length;
  var subMissCnt = acctContracts.filter(function(c){ return Number(c.missing_input_invoice||0) > 0; }).length;
  var depUnret = k.deposit_unreturned != null ? Number(k.deposit_unreturned) : (k.deposit_unreturned_amount != null ? Number(k.deposit_unreturned_amount) : deposits.reduce(function(s,d){ return s + rpDepUnret(d); }, 0));
  var depOverCnt = k.deposit_overdue_count != null ? Number(k.deposit_overdue_count) : deposits.filter(rpIsOverdueDeposit).length;
  function pill(fKey, label, val, cls){
    var on = activeFilter === fKey;
    return '<button type="button" class="tv-kpi-pill' + (on ? ' active' : '') + '" data-rp-filter="' + esc(fKey) + '">'
      + '<span class="tv-muted">' + esc(label) + '</span>'
      + '<b' + (cls ? (' style="color:var(--' + cls + ')"') : '') + '>' + esc(val) + '</b></button>';
  }
  var h = '<span class="tv-wb-kpi"><span class="tv-muted">合同</span><b>' + rpMoney(cTotal) + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">已开票</span><b>' + rpMoney(cInv) + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">已收款</span><b style="color:var(--green)">' + rpMoney(cPaid) + '</b></span>'
    + pill('inv_unpaid', '开票未回', rpMoney(cInvUnpaid), 'red')
    + pill('overdue_ms', '逾期节点', overMsCnt + '项', overMsCnt > 0 ? 'red' : '')
    + pill('sub_missing', '分包缺票', subMissCnt + '项', subMissCnt > 0 ? 'amber' : '')
    + pill('dep_unreturned', '未退保证金', rpMoney(depUnret), depUnret > 0 ? 'amber' : '')
    + pill('dep_overdue', '超期未退', depOverCnt + '笔', depOverCnt > 0 ? 'red' : '');
  if(activeFilter){
    h += '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-filter="" style="margin-left:auto">清除筛选</button>';
  }else if(tab === 'fin_deposits'){
    h += '<span class="tv-muted" style="margin-left:auto">点击指标胶囊可筛选 · 单击「登记退回」即时核销</span>';
  }else{
    h += '<span class="tv-muted" style="margin-left:auto">点击指标胶囊联动筛选 · 单击行滑出全息明细</span>';
  }
  return h;
}
function rpFilterContracts(rows, filter, deposits){
  var list = Array.isArray(rows) ? rows : [];
  if(!filter) return list;
  var depByCid = {};
  (Array.isArray(deposits) ? deposits : []).forEach(function(d){
    var cid = Number(d.contract_id || 0); if(!cid) return;
    if(!depByCid[cid]) depByCid[cid] = { unret:0, over:false };
    depByCid[cid].unret += rpDepUnret(d);
    if(rpIsOverdueDeposit(d)) depByCid[cid].over = true;
  });
  return list.filter(function(c){
    if(filter === 'overdue_ms') return Number(c.overdue_milestone_count || 0) > 0;
    if(filter === 'inv_unpaid') return Math.max(0, Number(c.invoiced_amount || 0) - Number(c.paid_amount || 0)) > 0.01;
    if(filter === 'sub_missing') return Number(c.missing_input_invoice || 0) > 0;
    var di = depByCid[Number(c.id)] || { unret: Number(c.deposit_unreturned || c.unreturned_deposit_amount || c.deposit_unreturned_amount || 0), over: Boolean(c.deposit_overdue_count > 0) };
    if(filter === 'dep_unreturned') return di.unret > 0.01;
    if(filter === 'dep_overdue') return di.over;
    return true;
  });
}
function rpContractDepositCellHtml(c, depInfo){
  var cnt = depInfo.count || Number(c.deposit_count || 0);
  var paid = depInfo.paid || Number(c.deposit_paid || 0);
  var ret = depInfo.returned || Number(c.deposit_returned || 0);
  var unret = depInfo.unret != null ? depInfo.unret : Number(c.deposit_unreturned || c.deposit_unreturned_amount || c.unreturned_deposit_amount || 0);
  var forfeited = depInfo.forfeited || Number(c.deposit_forfeited_count || 0);
  if(cnt <= 0 && paid <= 0 && unret <= 0) return '<span class="tv-muted">无</span>';
  var badge = unret > 0.01 ? (depInfo.over ? '<span class="tv-badge red">超期未退</span>' : '<span class="tv-badge amber">未退</span>')
    : (forfeited > 0 && ret <= 0.01 ? '<span class="tv-badge red">已扣除</span>' : '<span class="tv-badge green">已退清</span>');
  return '<div>' + rpMoney(paid || unret) + ' ' + badge + '</div>'
    + (unret > 0.01 ? ('<div class="tv-muted" style="font-size:10.5px">未退 ' + rpMoney(unret) + '</div>') : '');
}
function rpFinContractsHtml(rows, filter, activeId, deposits){
  var depMap = {};
  (Array.isArray(deposits) ? deposits : []).forEach(function(d){
    var cid = Number(d.contract_id || 0); if(!cid) return;
    if(!depMap[cid]) depMap[cid] = { count:0, paid:0, returned:0, unret:0, forfeited:0, over:false };
    var di = depMap[cid];
    di.count++; di.paid += rpDepPaid(d); di.returned += Number(d.returned_amount || 0); di.unret += rpDepUnret(d);
    if(d.status === 'forfeited') di.forfeited++;
    if(rpIsOverdueDeposit(d)) di.over = true;
  });
  var list = rpFilterContracts(rows, filter, deposits);
  var tk = 'rp_fin_c';
  var spec = {
    name: { type:'text', get:function(c){ return c.project_name || c.contract_no || ''; } },
    customer: { type:'text', get:function(c){ return c.customer_name || ''; } },
    total: { type:'num', get:function(c){ return Number(c.total_amount || 0); } },
    progress: { type:'num', get:function(c){ return Number(c.paid_percent) || (Number(c.total_amount||0) > 0 ? Number(c.paid_amount||0)/Number(c.total_amount)*100 : 0); } },
    invoiced: { type:'num', get:function(c){ return Number(c.invoiced_amount || 0); } },
    paid: { type:'num', get:function(c){ return Number(c.paid_amount || 0); } },
    unpaid: { type:'num', get:function(c){ return Number(c.unpaid_amount || 0); } },
    sub: { type:'num', get:function(c){ return Number(c.subcontract_amount || 0); } },
    dep: { type:'num', get:function(c){ var di = depMap[Number(c.id)]; return di ? di.unret : Number(c.deposit_unreturned || c.deposit_unreturned_amount || c.unreturned_deposit_amount || 0); } },
    status: { type:'text', get:function(c){ return (RP_CT_ST[c.status] && RP_CT_ST[c.status][1]) || c.status || ''; } },
    _latest: { type:'date', get:function(c){ return c.sign_date || ''; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, '_latest', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('name', '合同 / 项目名称', 'tv-sticky-col') + th('customer', '甲方名称')
    + th('total', '合同金额', 'num tv-col-sep') + th('progress', '付款节点进度')
    + th('invoiced', '已开票', 'num tv-col-sep') + th('paid', '已收款', 'num') + th('unpaid', '未收尾款', 'num')
    + th('sub', '分包总额', 'num tv-col-sep') + '<th class="num">分包受票 / 缺票</th>'
    + th('dep', '保证金 / 状态', 'num tv-col-sep')
    + th('status', '状态 / 原件', 'tv-col-sep') + '</tr></thead><tbody>';
  if(!list.length){
    return h + '<tr><td colspan="11" class="tv-muted" style="text-align:center;padding:18px">当前筛选下暂无合同财务记录。</td></tr></tbody></table>';
  }
  list.forEach(function(c){
    var sel = Number(activeId) === Number(c.id);
    var p = Math.max(0, Math.min(100, Number(c.paid_percent) || (Number(c.total_amount||0) > 0 ? Math.round(Number(c.paid_amount||0) / Number(c.total_amount) * 100) : 0)));
    var over = Number(c.overdue_milestone_count || 0);
    var msTotal = Number(c.milestone_total_count != null ? c.milestone_total_count : (c.milestone_count || 0));
    var msPaid = Number(c.milestone_paid_count != null ? c.milestone_paid_count : (c.paid_milestone_count || 0));
    var subAmt = Number(c.subcontract_amount || 0);
    var subInv = Number(c.subcontract_invoiced || c.subcontract_invoiced_amount || 0);
    var subMiss = Math.max(0, subAmt - subInv);
    var missFlag = Number(c.missing_input_invoice || 0) > 0 || subMiss > 0.01;
    var depInfo = depMap[Number(c.id)] || { count:0, paid:0, returned:0, unret:Number(c.deposit_unreturned || c.deposit_unreturned_amount || c.unreturned_deposit_amount || 0), forfeited:0, over:false };
    var isExcl = Number(c.exclude_from_finance) === 1;
    var st = RP_CT_ST[c.status] || ['blue', c.status || '履约中'];
    var titleText = (c.project_name || c.contract_no || ('合同 #' + c.id)) + (c.contract_no && c.project_name ? (' [' + c.contract_no + ']') : '');
    var msText = msTotal > 0 ? (msPaid + '/' + msTotal + '节点') : (p + '%');
    h += '<tr class="tv-wb-row-click' + (sel ? ' selected' : '') + '" data-rp-cid="' + esc(c.id) + '"' + (isExcl ? ' style="opacity:.72"' : '') + '>'
      + '<td class="tv-sticky-col">' + TV.fitTextHtml(titleText, { bold:true, maxW:240 }) + (isExcl ? ' <span class="tv-badge">仅展示</span>' : '') + (over > 0 && !isExcl ? ('<span class="tv-badge red" style="margin-top:1px">逾期' + over + '</span>') : '') + '</td>'
      + '<td>' + TV.fitTextHtml(c.customer_name, { maxW:190, muted:true }) + '</td>'
      + '<td class="num tv-col-sep">' + rpMoney(c.total_amount) + '</td>'
      + '<td style="min-width:118px"><div class="tv-row" style="gap:5px;flex-wrap:nowrap"><div class="tv-wb-bar-mini" style="flex:1;min-width:52px"><span style="width:' + p + '%"></span></div><span class="tv-num" style="font-size:11px">' + esc(msText) + '</span></div></td>'
      + '<td class="num tv-col-sep">' + rpMoney(c.invoiced_amount) + '</td>'
      + '<td class="num" style="color:var(--green)">' + rpMoney(c.paid_amount) + '</td>'
      + '<td class="num" style="color:var(--amber)">' + rpMoney(c.unpaid_amount) + '</td>'
      + '<td class="num tv-col-sep">' + (subAmt > 0 ? rpMoney(subAmt) : '<span class="tv-muted">-</span>') + '</td>'
      + '<td class="num">' + (subAmt > 0 ? (rpMoney(subInv) + (missFlag ? (' <span class="tv-badge amber">缺' + rpCompactMoney(subMiss) + '</span>') : ' <span class="tv-badge green">齐</span>')) : '<span class="tv-muted">-</span>') + '</td>'
      + '<td class="num tv-col-sep">' + rpContractDepositCellHtml(c, depInfo) + '</td>'
      + '<td class="tv-col-sep" style="white-space:nowrap"><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span> '
      + (rpIsPreviewableRef(c.source_ref) ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(c.source_ref) + '" data-preview-title="合同原件">原件</button>') : '')
      + '</td></tr>';
  });
  return h + '</tbody></table>';
}
function rpFilterDeposits(rows, filter){
  var list = Array.isArray(rows) ? rows : [];
  if(!filter) return list;
  if(filter === 'dep_unreturned') return list.filter(function(d){ return rpDepUnret(d) > 0.01; });
  if(filter === 'dep_overdue') return list.filter(rpIsOverdueDeposit);
  return list;
}
function rpFinDepositsHtml(rows, filter, canEdit){
  var list = rpFilterDeposits(rows, filter);
  var tk = 'rp_fin_d';
  var spec = {
    project: { type:'text', get:function(d){ return d.project_name || d.contract_no || ''; } },
    type: { type:'text', get:function(d){ return d.deposit_type || ''; } },
    paid: { type:'num', get:rpDepPaid },
    paid_date: { type:'date', get:function(d){ return d.paid_date || ''; } },
    due: { type:'date', get:function(d){ return d.expected_return_date || ''; } },
    returned: { type:'num', get:function(d){ return Number(d.returned_amount || 0); } },
    unret: { type:'num', get:rpDepUnret },
    status: { type:'text', get:function(d){ return rpDepStatusInfo(d)[1]; } }
  };
  if(TV.tableSort) list = TV.tableSort.sort(list, tk, spec, 'paid_date', 'desc');
  var th = function(ck, lb, cls, dd){ return TV.tableSort ? TV.tableSort.th(tk, ck, lb, cls, dd) : '<th class="' + (cls||'') + '">' + esc(lb) + '</th>'; };
  var h = '<table class="tv-table tv-table-dense"><thead><tr>'
    + th('project', '项目 / 关联合同', 'tv-sticky-col') + th('type', '保证金类型') + '<th>收款单位</th>'
    + th('paid', '支付金额', 'num tv-col-sep') + th('paid_date', '支付日期', 'num', 'desc') + th('due', '应退日期 / 条件')
    + th('returned', '已退金额', 'num tv-col-sep') + th('unret', '未退余额', 'num') + th('status', '是否退回')
    + '<th class="tv-col-sep">凭证 / 操作</th></tr></thead><tbody>';
  if(!list.length){
    return h + '<tr><td colspan="10" class="tv-muted" style="text-align:center;padding:18px">暂无保证金记录，可点击上方「+ 登记保证金」录入，扫描或上传相关资料后也会自动提取同步。</td></tr></tbody></table>';
  }
  list.forEach(function(d){
    var unret = rpDepUnret(d);
    var st = rpDepStatusInfo(d);
    var projLabel = (d.project_name || d.contract_no || '未关联项目') + (d.contract_no && d.project_name ? (' [' + d.contract_no + ']') : '');
    var condText = [d.expected_return_date || '', d.return_condition || ''].filter(Boolean).join(' · ') || '-';
    var vref = rpIsPreviewableRef(d.paid_source_ref) ? d.paid_source_ref : (rpIsPreviewableRef(d.return_source_ref) ? d.return_source_ref : '');
    h += '<tr>'
      + '<td class="tv-sticky-col">' + (d.contract_id ? ('<a href="javascript:void(0)" data-rp-cid="' + esc(d.contract_id) + '">' + TV.fitTextHtml(projLabel, { bold:true, maxW:230 }) + '</a>') : TV.fitTextHtml(projLabel, { bold:true, maxW:230 })) + '</td>'
      + '<td><span class="tv-badge">' + esc(d.deposit_type || '保证金') + '</span></td>'
      + '<td>' + TV.fitTextHtml(d.payee_name, { maxW:180 }) + '</td>'
      + '<td class="num tv-col-sep">' + rpMoney(rpDepPaid(d)) + '</td>'
      + '<td class="num">' + esc(String(d.paid_date || '-').slice(0, 10)) + '</td>'
      + '<td>' + TV.fitTextHtml(condText, { maxW:190, muted:true }) + '</td>'
      + '<td class="num tv-col-sep" style="color:var(--green)">' + rpMoney(d.returned_amount || 0) + '</td>'
      + '<td class="num" style="font-weight:700;color:' + (unret > 0 ? (rpIsOverdueDeposit(d) ? 'var(--red)' : 'var(--amber)') : 'var(--muted)') + '">' + rpMoney(unret) + '</td>'
      + '<td><span class="tv-badge ' + st[0] + '">' + esc(st[1]) + '</span></td>'
      + '<td class="tv-col-sep" style="white-space:nowrap">'
      + (vref ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(vref) + '" data-preview-title="保证金凭证">凭证</button> ') : '')
      + (canEdit && unret > 0.01 ? ('<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-rp-depret="' + esc(d.id) + '">登记退回</button> ') : '')
      + (canEdit ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-depedit="' + esc(d.id) + '">编辑</button>') : '')
      + '</td></tr>';
  });
  return h + '</tbody></table>';
}
`
