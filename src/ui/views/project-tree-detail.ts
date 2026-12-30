/**
 * 项目报价与分包树 · 历史记录与关联单据详情弹层（点击 / 回车 / 空格打开）。
 * 暴露 TV.projectTreeDetail = { reset, remember, openItem, bindContainer }。
 */
export const projectTreeDetailJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
var ptDetCache = {};
var ptDetSeq = 0;
var ptDetActiveSeq = 0;
var ptDetCtx = null;

var PTD_SRC = { entry:'报价树记录', quote:'报价台账', subcontract:'分包台账', contract:'正式合同', invoice:'发票台账' };
var PTD_KIND = { quote:'报价', revision:'修订', final_deal:'最终成交价' };
var PTD_STATUS = { active:'有效', completed:'已完成', terminated:'已终止', valid:'有效', voided:'已作废', red_offset:'已红冲' };

function ptdEnsureStyle(){
  if(typeof document === 'undefined' || document.getElementById('tv-pt-det-style')) return;
  var st = document.createElement('style');
  st.id = 'tv-pt-det-style';
  st.textContent = '.tv-pt-tl-click{cursor:pointer;transition:border-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease}'
    + '.tv-pt-tl-click:hover{border-color:var(--primary);background:var(--primary-soft)}'
    + '.tv-pt-tl-click:focus-visible{outline:2px solid var(--primary);outline-offset:1px;border-color:var(--primary)}'
    + '.tv-pt-tl-hint{font-size:10.5px;color:var(--muted);white-space:nowrap}'
    + '.tv-pt-tl-click:hover .tv-pt-tl-hint,.tv-pt-tl-click:focus-visible .tv-pt-tl-hint{color:var(--primary)}'
    + '.tv-pt-det-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:6px 12px;margin:8px 0}'
    + '.tv-pt-det-kv{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2)}'
    + '.tv-pt-det-kv>span{font-size:11px;color:var(--muted)}'
    + '.tv-pt-det-kv>b{font-size:12.5px;font-weight:600;word-break:break-word}'
    + '.tv-pt-det-note{white-space:pre-wrap;word-break:break-word;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);font-size:12.5px;line-height:1.55}'
    + '.tv-pt-link-row{padding:4px 6px;border-radius:var(--radius-sm);border:1px solid transparent;margin:1px 0}';
  document.head.appendChild(st);
}
function ptdMoney(v){
  if(v === null || v === undefined || v === '') return '-';
  var n = Number(v); if(!isFinite(n)) return '-';
  var p = Math.abs(n).toFixed(2).split('.');
  p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (n < 0 ? '-' : '') + '¥' + p.join('.');
}
function ptdTime(ms){
  if(TV.fpExt && TV.fpExt.timeText) return TV.fpExt.timeText(ms);
  var v = Number(ms || 0); if(!v) return '';
  var d = new Date(v);
  function p(x){ return (x < 10 ? '0' : '') + x; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function ptdCanDl(){
  return typeof TV.canDownload === 'function' ? TV.canDownload() : Boolean(TV.can && (TV.can('is_admin') || TV.can('can_download')));
}
function ptdLanFromSpaces(ref){
  var s = String(ref || '');
  if(s.indexOf('nas:') !== 0) return '';
  var rest = s.slice(4), sep = rest.indexOf(':');
  if(sep <= 0) return '';
  var sid = rest.slice(0, sep), relMain = rest.slice(sep + 1).split('::')[0];
  var spaces = (TV.state && TV.state.spaces) || [];
  for(var i = 0; i < spaces.length; i++){
    if(String(spaces[i].id) === String(sid)){
      var pre = String(spaces[i].lan_path_prefix || '').trim();
      return pre ? (pre.replace(/[\\/]+$/, '') + '/' + relMain.replace(/^[\\/]+/, '')) : '';
    }
  }
  return '';
}
function ptdSubBadges(sub, ag){
  return (sub === 'individual' ? '<span class="tv-badge blue">委外人员</span>' : '<span class="tv-badge">分包单位</span>')
    + (ag === 'contract' ? ' <span class="tv-badge green">有合同</span>' : (ag === 'agreement' ? ' <span class="tv-badge amber">协定/口头</span>' : ' <span class="tv-badge">无合同</span>'));
}
function ptdKv(label, val, mono){
  if(val === null || val === undefined || String(val).trim() === '') return '';
  return '<div class="tv-pt-det-kv"><span>' + esc(label) + '</span><b' + (mono ? ' class="tv-num"' : '') + '>' + esc(String(val)) + '</b></div>';
}
function ptdSourceBlock(label, ref, info){
  var raw = String((info && info.raw) || ref || '').trim();
  var deniedRef = info && info.space_allowed === false && (info.kind === 'nas' || info.kind === 'upload' || info.kind === 'output');
  if(!raw && !deniedRef){
    return '<div class="tv-muted" style="font-size:12px">' + esc(label) + '：暂无关联原件或来源附件</div>';
  }
  if(deniedRef){
    return '<div class="tv-pt-det-note" style="color:var(--muted)">' + esc(label) + '：' + esc(info.label || '原件位于未授权位置') + '</div>';
  }
  var isPv = info ? Boolean(info.previewable) : (TV.fpExt && TV.fpExt.isPreviewableRef ? TV.fpExt.isPreviewableRef(raw) : false);
  var title = (info && info.label) || raw;
  var lan = (info && info.lan_path) || ptdLanFromSpaces(raw);
  if(info && info.kind === 'chat'){
    var h = '<div class="tv-card" style="padding:8px 10px;background:var(--surface-2);margin-top:4px">'
      + '<div class="tv-row" style="gap:6px;flex-wrap:wrap"><span class="tv-badge blue">对话来源</span><b>' + esc(title) + '</b></div>';
    var cs = info.chat_session;
    if(cs && Array.isArray(cs.messages) && cs.messages.length){
      h += '<div style="display:grid;gap:4px;margin-top:6px">' + cs.messages.map(function(m){
        var roleLb = m.role === 'assistant' ? '助手' : '成员';
        return '<div style="font-size:11.5px;padding:4px 6px;border-radius:4px;background:var(--card);border:1px solid var(--border);white-space:pre-wrap;word-break:break-word"><span class="tv-muted">' + roleLb + '：</span>' + esc(m.content || '') + '</div>';
      }).join('') + '</div>';
    }else if(info.space_allowed === false){
      h += '<div class="tv-muted" style="font-size:11.5px;margin-top:4px">仅发起该对话的成员或管理员可查看原文。</div>';
    }
    return h + '</div>';
  }
  var acts = '';
  if(isPv && raw){
    var dlUrl = TV.fpExt && TV.fpExt.previewUrl ? TV.fpExt.previewUrl(raw, true) : ('/api/files/preview?source_ref=' + encodeURIComponent(raw) + '&download=1');
    acts = '<div class="tv-row" style="gap:6px;margin-top:6px;flex-wrap:wrap">'
      + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-ptd-pv="' + esc(raw) + '" data-ptd-pvtitle="' + esc(title) + '" data-ptd-pvlan="' + esc(lan) + '">在线预览原件</button>'
      + (lan ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ptd-copy="' + esc(lan) + '">复制局域网路径</button>' : '')
      + (ptdCanDl() ? '<a class="tv-btn tv-btn-ghost tv-btn-sm" href="' + esc(dlUrl) + '" target="_blank" rel="noopener" download>下载原件</a>' : '')
      + '</div>';
  }
  return '<div class="tv-card" style="padding:8px 10px;background:var(--surface-2);margin-top:4px">'
    + '<div style="font-size:12px;word-break:break-all"><span class="tv-muted">' + esc(label) + '：</span><b>' + esc(title) + '</b></div>'
    + (lan ? '<div class="tv-muted" style="font-size:11px;margin-top:3px;word-break:break-all">局域网路径：' + esc(lan) + '</div>' : '')
    + acts + '</div>';
}
function ptdLineItemsHtml(items){
  if(!Array.isArray(items) || !items.length) return '';
  var cols = [];
  items.forEach(function(row){
    if(row && typeof row === 'object'){
      Object.keys(row).forEach(function(k){ if(cols.indexOf(k) < 0) cols.push(k); });
    }
  });
  var labelMap = { name:'名称', item:'项目/明细', spec:'规格', model:'型号', unit:'单位', qty:'数量', quantity:'数量', price:'单价', unit_price:'单价', amount:'金额', subtotal:'小计', note:'备注', remark:'备注' };
  if(!cols.length) return '';
  var h = '<div class="tv-drawer-section" style="margin-top:10px"><h4>明细清单（' + items.length + ' 项）</h4><div style="overflow:auto;max-height:220px;border:1px solid var(--border);border-radius:var(--radius-sm)"><table class="tv-table tv-table-dense"><thead><tr>'
    + cols.map(function(c){ return '<th>' + esc(labelMap[c] || c) + '</th>'; }).join('') + '</tr></thead><tbody>';
  items.forEach(function(row){
    h += '<tr>' + cols.map(function(c){ return '<td>' + esc(row && row[c] !== undefined && row[c] !== null ? String(row[c]) : '') + '</td>'; }).join('') + '</tr>';
  });
  return h + '</tbody></table></div></div>';
}
function ptdExtraFieldsHtml(obj){
  if(!obj || typeof obj !== 'object') return '';
  var keys = Object.keys(obj).filter(function(k){ return obj[k] !== null && obj[k] !== undefined && String(obj[k]).trim() !== ''; });
  if(!keys.length) return '';
  return '<div class="tv-drawer-section" style="margin-top:10px"><h4>扩展字段</h4><div class="tv-pt-det-grid">'
    + keys.map(function(k){ return ptdKv(k, obj[k]); }).join('') + '</div></div>';
}
function ptdRenderBody(origin, d, opts){
  opts = opts || {};
  var kCls = origin === 'contract' ? 'blue' : (origin === 'invoice' ? 'green' : (d.kind === 'final_deal' ? 'green' : (d.kind === 'revision' ? 'amber' : 'blue')));
  var roundTxt = d.display_round || (d.round_no ? ('R' + d.round_no) : '');
  var typeTxt = origin === 'contract' ? (d.side === 'subcontract' ? '分包合同' : '甲方合同')
    : (origin === 'invoice' ? (d.invoice_side === 'input' ? '进项分包发票' : '销项发票')
    : (origin === 'subcontract' ? '分包台账' : (PTD_KIND[d.kind] || '报价')));
  var badges = '<span class="tv-badge ' + kCls + '">' + esc((roundTxt ? (roundTxt + ' · ') : '') + typeTxt) + '</span>'
    + (d.is_final ? ' <span class="tv-badge green">当前生效</span>' : '')
    + (d.status && PTD_STATUS[d.status] ? (' <span class="tv-badge ' + (d.status === 'voided' || d.status === 'terminated' ? 'red' : (d.status === 'red_offset' ? 'amber' : 'green')) + '">' + esc(PTD_STATUS[d.status]) + '</span>') : '')
    + ((origin === 'entry' && d.side === 'subcontract') ? (' ' + ptdSubBadges(d.subcontract_type, d.agreement_type)) : '')
    + ' <span class="tv-badge">' + esc(PTD_SRC[origin] || origin) + '</span>';
  var diffTxt = '';
  if(d.diff_prev !== null && d.diff_prev !== undefined && isFinite(Number(d.diff_prev))){
    var dn = Number(d.diff_prev);
    diffTxt = dn === 0 ? '持平' : ((dn > 0 ? '+' : '') + ptdMoney(dn));
  }
  var amtVal = d.amount !== undefined && d.amount !== null ? d.amount : (d.total_amount !== undefined ? d.total_amount : d.subcontract_amount);
  var grid = ptdKv('金额', amtVal !== undefined ? ptdMoney(amtVal) : '-', true)
    + (diffTxt ? ptdKv('较上轮差额', diffTxt, true) : '')
    + ptdKv('日期', d.date || d.quoted_date || d.sign_date || d.issue_date || '-', true)
    + (origin === 'invoice'
      ? (ptdKv('发票号码', d.invoice_no, true) + ptdKv('发票类型', d.invoice_type) + ptdKv('税率', d.tax_rate) + ptdKv('开票方', d.issuer_entity) + ptdKv('购方', d.buyer_name))
      : origin === 'contract'
        ? (ptdKv('合同编号', d.contract_no, true) + ptdKv('客户', d.customer_name) + ptdKv('签约主体', d.signing_entity) + ptdKv('项目名称', d.project_name))
        : origin === 'subcontract'
          ? (ptdKv('分包方', d.vendor_name || d.party_name) + ptdKv('专业', d.specialty) + ptdKv('所属合同', d.contract_no || d.contract_project_name) + ptdKv('已付金额', d.paid_amount !== undefined ? ptdMoney(d.paid_amount) : '', true) + ptdKv('已收票金额', d.invoiced_amount !== undefined ? ptdMoney(d.invoiced_amount) : '', true) + ptdKv('缺票金额', d.missing_invoice_amount !== undefined ? ptdMoney(d.missing_invoice_amount) : '', true))
          : (ptdKv(d.side === 'subcontract' ? '分包对象' : '客户 / 甲方', d.party_name || d.customer_name) + ptdKv('项目 / 产品', d.project_or_product || d.project_name) + ptdKv('专业', d.specialty) + ptdKv('周期', d.cycle_label || d.period_text || (d.cycle_days ? (d.cycle_days + '天') : '')) + ptdKv('税率 / 含税说明', d.tax_note) + ptdKv('类别', d.category) + ptdKv('负责人', d.owner_name)))
    + (d.parent_entry ? ptdKv('上一轮记录', 'R' + d.parent_entry.round_no + ' · ' + ptdMoney(d.parent_entry.amount) + (d.parent_entry.date ? (' · ' + d.parent_entry.date) : '')) : '')
    + ptdKv('录入人', d.created_by)
    + (d.created_at ? ptdKv('录入时间', ptdTime(d.created_at), true) : '');
  var sumHtml = '';
  if(origin === 'contract' && d.summary){
    sumHtml = '<div class="tv-wb-kpis" style="padding:6px 0;margin:6px 0;border:0">'
      + '<span class="tv-wb-kpi"><span class="tv-muted">付款节点</span><b>' + esc(d.summary.milestone_count || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">关联发票</span><b>' + esc(d.summary.invoice_count || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">实收金额</span><b style="color:var(--green)">' + ptdMoney(d.summary.paid_sum || 0) + '</b></span>'
      + '<span class="tv-wb-kpi"><span class="tv-muted">分包数</span><b>' + esc(d.summary.subcontract_count || 0) + '</b></span></div>';
  }
  var noteText = String(d.note || '').trim();
  var noteHtml = '<div class="tv-drawer-section" style="margin-top:8px"><h4>备注 / 原文说明</h4>'
    + (noteText ? '<div class="tv-pt-det-note">' + esc(noteText) + '</div>' : '<div class="tv-muted" style="font-size:12px">暂无备注说明</div>') + '</div>';
  var oqHtml = '';
  if(d.origin_quote){
    var oq = d.origin_quote;
    oqHtml = '<div class="tv-drawer-section" style="margin-top:10px"><h4>并入前原始报价台账快照</h4>'
      + '<div class="tv-pt-det-grid">' + ptdKv('原客户', oq.customer_name) + ptdKv('原项目', oq.project_or_product) + ptdKv('原报价日期', oq.quoted_date, true) + ptdKv('原负责人', oq.owner_name) + ptdKv('原类别', oq.category) + '</div>'
      + ptdLineItemsHtml(oq.line_items) + ptdExtraFieldsHtml(oq.extra_fields) + '</div>';
  }
  var srcHtml = '<div class="tv-drawer-section" style="margin-top:10px"><h4>来源与原件附件</h4>';
  if(origin === 'subcontract'){
    srcHtml += ptdSourceBlock('分包合同原件', d.contract_source_ref, d.contract_source_info)
      + '<div style="margin-top:5px">' + ptdSourceBlock('进项发票原件', d.invoice_source_ref, d.invoice_source_info) + '</div>';
  }else{
    srcHtml += ptdSourceBlock('来源文件', d.source_ref, d.source_info);
  }
  srcHtml += '</div>';
  var statusLine = opts.loading ? '<div class="tv-muted" style="font-size:11.5px;margin:4px 0">正在读取完整详情与来源信息…</div>'
    : (opts.error ? '<div class="tv-badge amber" style="margin:4px 0">未能加载完整详情：' + esc(opts.error) + '（已显示当前快照）</div>' : '');
  var acts = [];
  if(origin === 'entry' && d.editable && ptDetCtx && ptDetCtx.canEdit){
    acts.push('<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-ptd-edit="1">编辑记录</button>');
    if(!d.is_final) acts.push('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ptd-final="1">设为当前生效</button>');
  }
  if(origin === 'quote' && d.can_edit_in_ledger){
    acts.push('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ptd-nav="#/ledger" data-ptd-focus="quotes">前往报价台账</button>');
  }
  if((origin === 'contract' || origin === 'subcontract') && TV.can && (TV.can('is_admin') || TV.can('can_view_finance'))){
    acts.push('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ptd-nav="#/contracts">前往合同台账</button>');
  }
  var actHtml = acts.length ? ('<div class="tv-row" style="gap:6px;margin-top:12px;justify-content:flex-end">' + acts.join('') + '</div>') : '';
  return '<div class="tv-row" style="gap:5px;flex-wrap:wrap;margin-bottom:6px">' + badges + '</div>'
    + statusLine + sumHtml + '<div class="tv-pt-det-grid">' + grid + '</div>'
    + noteHtml + ptdLineItemsHtml(d.line_items) + ptdExtraFieldsHtml(d.extra_fields) + oqHtml + srcHtml + actHtml;
}
function ptdWire(c, origin, data){
  c.onclick = function(ev){
    var t = ev.target; if(!t || !t.closest) return;
    var pv = t.closest('[data-ptd-pv]');
    if(pv && TV.previewFile){ TV.previewFile(pv.getAttribute('data-ptd-pv'), pv.getAttribute('data-ptd-pvtitle') || '原件预览', pv.getAttribute('data-ptd-pvlan') || ''); return; }
    var cp = t.closest('[data-ptd-copy]');
    if(cp && TV.copyText){
      TV.copyText(cp.getAttribute('data-ptd-copy') || '').then(function(){ TV.toast('局域网路径已复制', 'ok'); }).catch(function(){ TV.toast('复制失败，请手动复制', 'warn'); });
      return;
    }
    var ed = t.closest('[data-ptd-edit]');
    if(ed && ptDetCtx && typeof ptDetCtx.onEdit === 'function'){ TV.closeModal(); ptDetCtx.onEdit(data); return; }
    var fn = t.closest('[data-ptd-final]');
    if(fn && ptDetCtx && typeof ptDetCtx.onSetFinal === 'function'){ TV.closeModal(); ptDetCtx.onSetFinal(data.id); return; }
    var nv = t.closest('[data-ptd-nav]');
    if(nv){
      var f = nv.getAttribute('data-ptd-focus');
      if(f) TV.ledgerFocus = f;
      TV.closeModal();
      var dr = document.getElementById('tv-pt-drawer');
      if(dr){ dr.classList.remove('open'); dr.setAttribute('hidden', 'hidden'); }
      if(TV.nav) TV.nav(nv.getAttribute('data-ptd-nav'));
    }
  };
}
function ptdOpenItem(origin, id, snapOverride){
  ptdEnsureStyle();
  var orig = String(origin || '').trim(), numId = Number(id || 0);
  if(!orig || !numId) return;
  var snap = snapOverride || ptDetCache[orig + ':' + numId] || {};
  var merged = Object.assign({ origin:orig, id:numId }, snap);
  var title = (merged.display_round ? (merged.display_round + ' · ') : '') + (PTD_SRC[orig] || '记录') + '详情';
  var c = TV.modal(title, ptdRenderBody(orig, merged, { loading:true }));
  if(!c) return;
  ptdWire(c, orig, merged);
  var seq = ++ptDetSeq;
  ptDetActiveSeq = seq;
  if(!TV.api){ c.innerHTML = ptdRenderBody(orig, merged, {}); ptdWire(c, orig, merged); return; }
  TV.api('GET', '/api/projects/history-detail?origin=' + encodeURIComponent(orig) + '&id=' + encodeURIComponent(String(numId)))
    .then(function(detail){
      if(seq !== ptDetActiveSeq || !document.body || !document.body.contains(c)) return;
      var full = Object.assign({}, merged, detail || {});
      c.innerHTML = ptdRenderBody(orig, full, {});
      ptdWire(c, orig, full);
    })
    .catch(function(e){
      if(seq !== ptDetActiveSeq || !document.body || !document.body.contains(c)) return;
      c.innerHTML = ptdRenderBody(orig, merged, { error:(e && e.message) || '请稍后重试' });
      ptdWire(c, orig, merged);
    });
}
function ptdBindContainer(el){
  if(!el) return;
  ptdEnsureStyle();
  el.onkeydown = function(ev){
    var k = String(ev.key || '');
    if(k !== 'Enter' && k !== ' ') return;
    var t = ev.target;
    if(!t || !t.getAttribute) return;
    var orig = t.getAttribute('data-pt-item-origin');
    var numId = t.getAttribute('data-pt-item-id');
    if(!orig || !numId) return;
    ev.preventDefault();
    ptdOpenItem(orig, numId);
  };
}
function ptdReset(ctx){ ptDetCache = {}; ptDetCtx = ctx || null; ptdEnsureStyle(); }
function ptdRemember(origin, id, item){
  var o = String(origin || '').trim(), n = Number(id || 0);
  if(o && n && item) ptDetCache[o + ':' + n] = item;
}
TV.projectTreeDetail = { reset:ptdReset, remember:ptdRemember, openItem:ptdOpenItem, bindContainer:ptdBindContainer };
})();
`
