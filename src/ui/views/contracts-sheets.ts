/**
 * 合同台账工作簿附：4 张联动工作表渲染、NAS 附件选择与分包/节点/发票新增编辑弹窗。
 * 与 contracts.ts 拼进同一个闭包。
 */
export const contractsSheetsJs = String.raw`
var CT_STATUS_LABEL={active:'履约中',completed:'已完工',terminated:'已终止'};
var CT_SUB_STATUS={active:['blue','执行中'],completed:['green','已完工'],terminated:['red','已终止']};
function ctPickNas(cb){
  var spaces=(TV.state&&Array.isArray(TV.state.spaces))?TV.state.spaces:[];
  if(!spaces.length){
    TV.api('GET','/api/spaces').then(function(list){
      if(TV.state)TV.state.spaces=Array.isArray(list)?list:[];
      if(!TV.state.spaces.length){TV.toast('暂无可关联的 NAS 挂载空间','warn');return}
      ctOpenSpacePicker(TV.state.spaces,cb);
    }).catch(function(){TV.toast('获取挂载空间失败','err')});
    return;
  }
  ctOpenSpacePicker(spaces,cb);
}
function ctOpenSpacePicker(spaces,cb){
  if(spaces.length===1){
    var s0=spaces[0];
    if(TV.openFileExplorer)TV.openFileExplorer(s0.id,{spaceName:s0.name,lanPathPrefix:s0.lan_path_prefix||'',onPick:cb});
    return;
  }
  var html='<div class="tv-list">'+spaces.map(function(s){
    return '<button type="button" class="tv-btn tv-btn-ghost" style="justify-content:flex-start" data-pick-sp="'+esc(s.id)+'">'+esc(s.name||s.code)+'</button>';
  }).join('')+'</div>';
  var c=TV.modal('选择 NAS 空间',html);if(!c)return;
  c.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-pick-sp]'):null;if(!b)return;
    var sid=Number(b.getAttribute('data-pick-sp'));
    var sp=spaces.filter(function(x){return Number(x.id)===sid})[0]||{};
    if(TV.openFileExplorer)TV.openFileExplorer(sid,{spaceName:sp.name||'',lanPathPrefix:sp.lan_path_prefix||'',onPick:cb});
  };
}
function ctRefBtn(ref,title){
  var ok=TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(ref):/^(nas:|blob:|output:)/.test(String(ref||'').trim());
  if(!ok)return '<span class="tv-muted">-</span>';
  return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(ref)+'" data-preview-title="'+esc(title||'附件原件')+'">预览</button>';
}
function ctFit(txt,opts){
  if(TV.fitTextHtml)return TV.fitTextHtml(txt,opts||{});
  return esc(txt||'-');
}
function ctTh(tk,ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>';}
function ctSort(rows,tk,spec,dc){return TV.tableSort?TV.tableSort.sort(rows,tk,spec,dc,'desc'):(Array.isArray(rows)?rows:[]);}
function ctSheet1Html(){
  var tk='ct_s1',spec={name:{type:'text',get:function(c){return c.project_name||c.contract_no||''}},customer:{type:'text',get:function(c){return c.customer_name||''}},date:{type:'date',get:function(c){return c.sign_date||''}},total:{type:'num',get:function(c){return Number(c.total_amount||0)}},pct:{type:'num',get:function(c){return Number(c.paid_percent||0)}},paid:{type:'num',get:function(c){return Number(c.paid_amount||0)}},unpaid:{type:'num',get:function(c){return Number(c.unpaid_amount||0)}},inv:{type:'num',get:function(c){return Number(c.invoiced_amount||0)}},sub:{type:'num',get:function(c){return Number(c.subcontract_amount||0)}},st:{type:'text',get:function(c){return CT_STATUS_LABEL[c.status]||c.status||''}}};
  var hideExcl=Boolean($('#ctHideExcl')&&$('#ctHideExcl').checked);
  var raw=(ctState.wb.summary||[]).filter(function(c){return !hideExcl||Number(c.exclude_from_finance)!==1});
  var rows=ctSort(raw,tk,spec,'date');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'name','项目名称','tv-sticky-col')+'<th>合同编号</th>'+ctTh(tk,'customer','客户')+ctTh(tk,'date','签署时间','','desc')
    +ctTh(tk,'total','合同金额','num tv-col-sep')+ctTh(tk,'pct','付款进度')+ctTh(tk,'paid','累计已收款','num')
    +ctTh(tk,'unpaid','未收余额','num')+ctTh(tk,'inv','累计已开票','num tv-col-sep')+ctTh(tk,'sub','委外分包总额','num')+ctTh(tk,'st','状态')+'</tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="11" class="tv-muted" style="text-align:center;padding:18px">暂无符合条件的合同，点右上角「+ 新增合同」。</td></tr></tbody></table>';
  rows.forEach(function(c){
    var sel=Number(ctState.activeCid)===Number(c.id);
    var p=Math.max(0,Math.min(100,Number(c.paid_percent)||0));
    var over=Number(c.overdue_milestone_count)||0;
    var missing=Number(c.missing_input_invoice)||0;
    var isExcl=Number(c.exclude_from_finance)===1;
    h+='<tr class="tv-wb-row-click'+(sel?' selected':'')+'" data-wb-cid="'+esc(c.id)+'"'+(isExcl?' style="opacity:.72"':'')+'>'
      +'<td class="tv-sticky-col">'+ctFit(c.project_name||c.contract_no||('#'+c.id),{bold:true,maxW:240})+(isExcl?' <span class="tv-badge" title="仅展示，不纳入财务核算">仅展示</span>':'')+(over>0&&!isExcl?(' <span class="tv-badge red">逾期'+over+'</span>'):'')+'</td>'
      +'<td class="tv-muted">'+esc(c.contract_no||'-')+'</td>'
      +'<td>'+ctFit(c.customer_name,{maxW:190})+'</td>'
      +'<td class="num">'+esc(c.sign_date||'-')+'</td>'
      +'<td class="num tv-col-sep">'+money(c.total_amount)+'</td>'
      +'<td style="min-width:115px"><div class="tv-row" style="gap:5px;flex-wrap:nowrap"><div class="tv-wb-bar-mini" style="flex:1"><span style="width:'+p+'%"></span></div><span class="tv-num" style="font-size:11px">'+p+'%</span></div></td>'
      +'<td class="num" style="color:var(--green)">'+money(c.paid_amount)+'</td>'
      +'<td class="num" style="color:var(--amber)">'+money(c.unpaid_amount)+'</td>'
      +'<td class="num tv-col-sep">'+money(c.invoiced_amount)+'</td>'
      +'<td class="num">'+money(c.subcontract_amount)+(missing>0?(' <span class="tv-badge amber">缺票</span>'):'')+'</td>'
      +'<td><span class="tv-badge '+(c.status==='completed'?'green':(c.status==='terminated'?'red':'blue'))+'">'+esc(CT_STATUS_LABEL[c.status]||c.status||'履约中')+'</span>'
      +' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-cedit="'+esc(c.id)+'">编辑</button>'
      +' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-cexcl="'+esc(c.id)+'" data-wb-cexcl-next="'+(isExcl?'0':'1')+'">'+(isExcl?'恢复核算':'仅展示')+'</button></td></tr>';
  });
  return h+'</tbody></table>';
}
function ctSheetProjectsHtml(){
  var map={},order=[];
  (ctState.wb.summary||[]).forEach(function(c){
    var key=String(c.project_name||c.contract_no||('合同#'+c.id)).trim();
    if(!map[key]){map[key]={name:key,customer:c.customer_name||'-',cnt:0,total:0,paid:0,unpaid:0,invoiced:0,sub:0,cid:c.id,latest:c.sign_date||'',id:c.id};order.push(key)}
    var g=map[key];g.cnt++;g.total+=Number(c.total_amount||0);g.paid+=Number(c.paid_amount||0);g.unpaid+=Number(c.unpaid_amount||0);g.invoiced+=Number(c.invoiced_amount||0);g.sub+=Number(c.subcontract_amount||0);if((c.sign_date||'')>g.latest)g.latest=c.sign_date||'';if(Number(c.id)>Number(g.id))g.id=c.id;
  });
  var tk='ct_sp',spec={name:{type:'text',get:function(g){return g.name}},customer:{type:'text',get:function(g){return g.customer}},cnt:{type:'num',get:function(g){return g.cnt}},total:{type:'num',get:function(g){return g.total}},pct:{type:'num',get:function(g){return g.total>0?g.paid/g.total*100:0}},paid:{type:'num',get:function(g){return g.paid}},unpaid:{type:'num',get:function(g){return g.unpaid}},inv:{type:'num',get:function(g){return g.invoiced}},sub:{type:'num',get:function(g){return g.sub}},margin:{type:'num',get:function(g){return g.total-g.sub}},_latest:{type:'date',get:function(g){return g.latest}}};
  var list=ctSort(order.map(function(k){return map[k]}),tk,spec,'_latest');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'name','项目名称','tv-sticky-col')+ctTh(tk,'customer','客户')+ctTh(tk,'cnt','合同数','num')
    +ctTh(tk,'total','合同总额','num')+ctTh(tk,'pct','回款率')+ctTh(tk,'paid','累计已收款','num')
    +ctTh(tk,'unpaid','未收余额','num')+ctTh(tk,'inv','累计开票','num')+ctTh(tk,'sub','分包成本','num')+ctTh(tk,'margin','合同毛利参考','num')+'</tr></thead><tbody>';
  if(!list.length)return h+'<tr><td colspan="10" class="tv-muted" style="text-align:center;padding:18px">暂无项目汇总数据。</td></tr></tbody></table>';
  list.forEach(function(g){
    var pct=g.total>0?Math.max(0,Math.min(100,Math.round(g.paid/g.total*100))):0,margin=g.total-g.sub;
    h+='<tr class="tv-wb-row-click" data-wb-cid="'+esc(g.cid)+'">'
      +'<td class="tv-sticky-col">'+ctFit(g.name,{bold:true,maxW:240})+'</td><td>'+ctFit(g.customer,{maxW:190})+'</td><td class="num">'+g.cnt+'</td>'
      +'<td class="num">'+money(g.total)+'</td>'
      +'<td style="min-width:115px"><div class="tv-row" style="gap:6px;flex-wrap:nowrap"><div class="tv-wb-bar-mini" style="flex:1"><span style="width:'+pct+'%"></span></div><span class="tv-num" style="font-size:12px">'+pct+'%</span></div></td>'
      +'<td class="num" style="color:var(--green)">'+money(g.paid)+'</td><td class="num" style="color:var(--amber)">'+money(g.unpaid)+'</td>'
      +'<td class="num">'+money(g.invoiced)+'</td><td class="num">'+money(g.sub)+'</td>'
      +'<td class="num" style="color:'+(margin>=0?'var(--text)':'var(--red)')+'">'+money(margin)+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function ctSheet2Html(){
  var tk='ct_s2',spec={project:{type:'text',get:function(m){return m.project_name||m.contract_no||''}},stage:{type:'text',get:function(m){return m.stage_name||''}},planned:{type:'num',get:function(m){return Number(m.planned_amount||0)}},actual:{type:'num',get:function(m){return Number(m.actual_amount!=null?m.actual_amount:(m.status==='paid'?m.planned_amount:0))}},date:{type:'date',get:function(m){return m.paid_date||m.due_date||''}},st:{type:'text',get:function(m){return ctMsLabel(m.status||'pending')}}};
  var rows=ctSort(ctState.wb.milestones||[],tk,spec,'date');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'project','关联项目','tv-sticky-col')+ctTh(tk,'stage','节点名称')+ctTh(tk,'planned','约定比例 / 金额','num')
    +ctTh(tk,'actual','实际收款','num')+ctTh(tk,'date','收款日期','num','desc')+ctTh(tk,'st','节点状态')+'<th>回单附件</th><th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">暂无收款与付款节点。</td></tr></tbody></table>';
  rows.forEach(function(m){
    var st=m.status||'pending';
    var ratio=m.ratio_pct!=null&&m.ratio_pct!==''?(Number(m.ratio_pct)+'% / '):'';
    h+='<tr><td class="tv-sticky-col"><a href="javascript:void(0)" data-wb-cid="'+esc(m.contract_id)+'">'+ctFit(m.project_name||m.contract_no||('#'+m.contract_id),{maxW:220})+'</a></td>'
      +'<td>'+esc(m.stage_name||'-')+'</td>'
      +'<td class="num">'+esc(ratio)+money(m.planned_amount)+'</td>'
      +'<td class="num">'+money(m.actual_amount!=null?m.actual_amount:(st==='paid'?m.planned_amount:0))+'</td>'
      +'<td class="num">'+esc(m.paid_date||m.due_date||'-')+'</td>'
      +'<td><span class="tv-badge '+(st==='paid'?'green':(st==='waived'?'amber':'blue'))+'">'+ctMsLabel(st)+'</span></td>'
      +'<td>'+ctRefBtn(m.source_ref,'节点回单')+'</td>'
      +'<td style="white-space:nowrap">'+(st==='pending'?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-mspaid="'+esc(m.id)+'">标已收</button> ':'')
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-msedit="'+esc(m.id)+'">编辑</button></td></tr>';
  });
  return h+'</tbody></table>';
}
function ctSheet3Html(){
  var tk='ct_s3',spec={project:{type:'text',get:function(x){return x.project_name||x.contract_no||''}},date:{type:'date',get:function(x){return x.issue_date||''}},no:{type:'text',get:function(x){return x.invoice_no||''}},amount:{type:'num',get:function(x){return Number(x.amount||0)}},buyer:{type:'text',get:function(x){return x.buyer_name||''}},st:{type:'text',get:function(x){return ctInvLabel(x.status||'valid')}}};
  var rows=ctSort(ctState.wb.invoices||[],tk,spec,'date');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'project','关联项目','tv-sticky-col')+ctTh(tk,'date','开票日期','num','desc')+ctTh(tk,'no','发票号码')
    +ctTh(tk,'amount','开票金额','num')+'<th>票种 / 税率</th>'+ctTh(tk,'buyer','购方名称')+ctTh(tk,'st','状态')+'<th>发票附件</th><th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="9" class="tv-muted" style="text-align:center;padding:18px">暂无销项发票记录。</td></tr></tbody></table>';
  rows.forEach(function(inv){
    var st=inv.status||'valid';
    h+='<tr><td class="tv-sticky-col">'+(inv.contract_id?'<a href="javascript:void(0)" data-wb-cid="'+esc(inv.contract_id)+'">'+ctFit(inv.project_name||inv.contract_no||('#'+inv.contract_id),{maxW:220})+'</a>':'<span class="tv-muted">未关联</span>')+'</td>'
      +'<td class="num">'+esc(inv.issue_date||'-')+'</td>'
      +'<td class="tv-num">'+esc(inv.invoice_no||('#'+inv.id))+'</td>'
      +'<td class="num">'+money(inv.amount)+'</td>'
      +'<td>'+esc(inv.invoice_type||'普通发票')+(inv.tax_rate?(' · '+esc(inv.tax_rate)):'')+'</td>'
      +'<td>'+esc(inv.buyer_name||'-')+'</td>'
      +'<td><span class="tv-badge '+(st==='valid'?'green':'red')+'">'+ctInvLabel(st)+'</span></td>'
      +'<td>'+ctRefBtn(inv.source_ref,inv.invoice_no||'销项发票')+'</td>'
      +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-invedit="'+esc(inv.id)+'">编辑</button>'
      +(st==='valid'?' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-invst="voided" data-wb-inv="'+esc(inv.id)+'">作废</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-invst="red_offset" data-wb-inv="'+esc(inv.id)+'">红冲</button>':'')+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function ctSheet4Html(){
  var tk='ct_s4',spec={project:{type:'text',get:function(s){return s.project_name||s.contract_no||''}},vendor:{type:'text',get:function(s){return s.vendor_name||''}},amount:{type:'num',get:function(s){return Number(s.subcontract_amount||0)}},paid:{type:'num',get:function(s){return Number(s.paid_amount||0)}},inv:{type:'num',get:function(s){return Number(s.invoiced_amount||0)}},st:{type:'text',get:function(s){return (CT_SUB_STATUS[s.status]&&CT_SUB_STATUS[s.status][1])||s.status||''}},_latest:{type:'date',get:function(s){return s.updated_at||s.created_at||''}}};
  var rows=ctSort(ctState.wb.subcontracts||[],tk,spec,'_latest');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'project','关联项目','tv-sticky-col')+ctTh(tk,'vendor','委外 / 分包单位')+'<th>合同内容 / 专业</th>'
    +ctTh(tk,'amount','分包金额','num')+ctTh(tk,'paid','已付分包款','num')+ctTh(tk,'inv','已收进项票 / 缺票','num')
    +ctTh(tk,'st','状态')+'<th>附件</th><th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="9" class="tv-muted" style="text-align:center;padding:18px">暂无委外分包记录，点右上角「+ 新增分包」。</td></tr></tbody></table>';
  rows.forEach(function(s){
    var st=CT_SUB_STATUS[s.status]||['blue','执行中'];
    var miss=Number(s.missing_invoice_amount)||0;
    h+='<tr><td class="tv-sticky-col"><a href="javascript:void(0)" data-wb-cid="'+esc(s.contract_id)+'">'+ctFit(s.project_name||s.contract_no||('#'+s.contract_id),{maxW:220})+'</a></td>'
      +'<td><b>'+esc(s.vendor_name||'-')+'</b></td>'
      +'<td>'+esc(s.specialty||'-')+'</td>'
      +'<td class="num">'+money(s.subcontract_amount)+'</td>'
      +'<td class="num">'+money(s.paid_amount)+'</td>'
      +'<td class="num">'+money(s.invoiced_amount)+(miss>0?(' <span class="tv-badge amber">缺 '+money(miss)+'</span>'):' <span class="tv-badge green">已齐</span>')+'</td>'
      +'<td><span class="tv-badge '+st[0]+'">'+st[1]+'</span></td>'
      +'<td style="white-space:nowrap">'+ctRefBtn(s.contract_source_ref,'分包合同')+' '+ctRefBtn(s.invoice_source_ref,'进项发票')+'</td>'
      +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-subedit="'+esc(s.id)+'">编辑</button> '
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-subdel="'+esc(s.id)+'">删除</button></td></tr>';
  });
  return h+'</tbody></table>';
}
function ctSheetDepositsHtml(){
  var tk='ct_sd',spec={project:{type:'text',get:function(d){return d.project_name||d.contract_no||''}},type:{type:'text',get:function(d){return d.deposit_type||''}},paid:{type:'num',get:function(d){return Number(d.paid_amount!=null?d.paid_amount:(d.amount||0))}},pdate:{type:'date',get:function(d){return d.paid_date||''}},due:{type:'date',get:function(d){return d.expected_return_date||''}},ret:{type:'num',get:function(d){return Number(d.returned_amount||0)}},unret:{type:'num',get:function(d){return d.status==='forfeited'?0:Math.max(0,Number(d.unreturned_amount!=null?d.unreturned_amount:(Number(d.paid_amount||0)-Number(d.returned_amount||0))))}},st:{type:'text',get:function(d){return d.status||''}}};
  var rows=ctSort(ctState.wb.deposits||[],tk,spec,'pdate');
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +ctTh(tk,'project','项目 / 关联合同','tv-sticky-col')+ctTh(tk,'type','保证金类型')+'<th>收款单位</th>'
    +ctTh(tk,'paid','缴纳金额','num tv-col-sep')+ctTh(tk,'pdate','缴纳日期','num','desc')+ctTh(tk,'due','预计退回 / 条件')
    +ctTh(tk,'ret','已退金额','num tv-col-sep')+ctTh(tk,'unret','未退余额','num')+ctTh(tk,'st','状态')+'<th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="10" class="tv-muted" style="text-align:center;padding:18px">暂无保证金记录，点上方「+ 登记保证金」新增。</td></tr></tbody></table>';
  rows.forEach(function(d){
    var paid=Number(d.paid_amount!=null?d.paid_amount:(d.amount||0));
    var unret=d.status==='forfeited'?0:Math.max(0,Number(d.unreturned_amount!=null?d.unreturned_amount:(paid-Number(d.returned_amount||0))));
    var st=d.status==='forfeited'?['red','已扣除']:(unret<=0&&paid>0?['green','已退清']:(d.is_overdue?['red','超期未退']:(Number(d.returned_amount||0)>0?['blue','部分退回']:['amber','未退回'])));
    var vref=(TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(d.paid_source_ref):/^(nas:|blob:|output:)/.test(String(d.paid_source_ref||'').trim()))?d.paid_source_ref:((TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(d.return_source_ref):/^(nas:|blob:|output:)/.test(String(d.return_source_ref||'').trim()))?d.return_source_ref:'');
    h+='<tr><td class="tv-sticky-col">'+(d.contract_id?('<a href="javascript:void(0)" data-wb-cid="'+esc(d.contract_id)+'">'+ctFit(d.project_name||d.contract_no||('#'+d.contract_id),{bold:true,maxW:220})+'</a>'):ctFit(d.project_name||'未关联',{bold:true,maxW:220}))+'</td>'
      +'<td><span class="tv-badge">'+esc(d.deposit_type||'保证金')+'</span></td>'
      +'<td>'+ctFit(d.payee_name,{maxW:170})+'</td>'
      +'<td class="num tv-col-sep">'+money(paid)+'</td>'
      +'<td class="num">'+esc(String(d.paid_date||'-').slice(0,10))+'</td>'
      +'<td>'+ctFit([d.expected_return_date||'',d.return_condition||''].filter(Boolean).join(' · '),{maxW:180,muted:true})+'</td>'
      +'<td class="num tv-col-sep" style="color:var(--green)">'+money(d.returned_amount||0)+'</td>'
      +'<td class="num" style="font-weight:700;color:'+(unret>0?(d.is_overdue?'var(--red)':'var(--amber)'):'var(--muted)')+'">'+money(unret)+'</td>'
      +'<td><span class="tv-badge '+st[0]+'">'+st[1]+'</span></td>'
      +'<td style="white-space:nowrap">'+(vref?ctRefBtn(vref,'保证金凭证')+' ':'')
      +(unret>0.01?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-wb-depret="'+esc(d.id)+'">登记退回</button> ':'')
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-wb-depedit="'+esc(d.id)+'">编辑</button></td></tr>';
  });
  return h+'</tbody></table>';
}
function ctContractOpts(selected){
  var list=ctState.wb.summary||[];
  return list.map(function(c){
    return '<option value="'+esc(c.id)+'"'+(Number(c.id)===Number(selected)?' selected':'')+'>'+esc((c.project_name||c.customer_name||('#'+c.id))+(c.contract_no?(' ('+c.contract_no+')'):''))+'</option>';
  }).join('');
}
function ctSubModal(existing,presetCid){
  var isEdit=Boolean(existing&&existing.id),s=existing||{contract_id:presetCid||'',status:'active',subcontract_amount:0,paid_amount:0,invoiced_amount:0};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">关联项目</span><select class="tv-select" data-sf="contract_id">'+ctContractOpts(s.contract_id)+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">委外 / 分包单位</span><input class="tv-input" data-sf="vendor_name" value="'+esc(s.vendor_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">内容 / 专业</span><input class="tv-input" data-sf="specialty" value="'+esc(s.specialty||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">分包金额</span><input class="tv-input" data-sf="subcontract_amount" value="'+esc(String(s.subcontract_amount||''))+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">已付分包款</span><input class="tv-input" data-sf="paid_amount" value="'+esc(String(s.paid_amount||''))+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">已收进项发票金额</span><input class="tv-input" data-sf="invoiced_amount" value="'+esc(String(s.invoiced_amount||''))+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" data-sf="status"><option value="active"'+(s.status==='active'?' selected':'')+'>执行中</option><option value="completed"'+(s.status==='completed'?' selected':'')+'>已完工</option><option value="terminated"'+(s.status==='terminated'?' selected':'')+'>已终止</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-sf="note" value="'+esc(s.note||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">分包合同附件（NAS 引用）</span><div class="tv-row"><input class="tv-input" data-sf="contract_source_ref" style="flex:1" value="'+esc(s.contract_source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctPickSubC">选 NAS 文件</button></div></div>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">进项发票附件（NAS 引用）</span><div class="tv-row"><input class="tv-input" data-sf="invoice_source_ref" style="flex:1" value="'+esc(s.invoice_source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctPickSubI">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctSubSave">保存分包</button></div>';
  var c=TV.modal(isEdit?'编辑委外分包':'新增委外分包',html);if(!c)return;
  var pc=c.querySelector('#ctPickSubC');if(pc)pc.onclick=function(){ctPickNas(function(ref){var el=c.querySelector('[data-sf="contract_source_ref"]');if(el)el.value=ref})};
  var pi=c.querySelector('#ctPickSubI');if(pi)pi.onclick=function(){ctPickNas(function(ref){var el=c.querySelector('[data-sf="invoice_source_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#ctSubSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-sf]',c).forEach(function(el){f[el.getAttribute('data-sf')]=String(el.value||'').trim()});
    if(!f.contract_id||!f.vendor_name){TV.toast('请选择项目并填写分包单位','warn');return}
    f.contract_id=Number(f.contract_id);
    f.subcontract_amount=Number(f.subcontract_amount||0);
    f.paid_amount=Number(f.paid_amount||0);
    f.invoiced_amount=Number(f.invoiced_amount||0);
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/subcontracts/'+existing.id,f):TV.api('POST','/api/subcontracts',f);
    req.then(function(){TV.toast('委外分包已保存','ok');TV.closeModal();ctLoadAll();if(ctState.activeCid)ctOpenDrawer(ctState.activeCid)}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function ctMsQuickModal(m){
  if(!m)return;
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">节点名称</span><input class="tv-input" data-qm="stage_name" value="'+esc(m.stage_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">约定比例（%）</span><input class="tv-input" data-qm="ratio_pct" value="'+esc(m.ratio_pct!=null?m.ratio_pct:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">计划金额</span><input class="tv-input" data-qm="planned_amount" value="'+esc(m.planned_amount||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">实际收款金额</span><input class="tv-input" data-qm="actual_amount" value="'+esc(m.actual_amount!=null?m.actual_amount:'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">收款日期</span><input class="tv-input" type="date" data-qm="paid_date" value="'+esc(m.paid_date||m.due_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">状态</span><select class="tv-select" data-qm="status"><option value="pending"'+(m.status==='pending'?' selected':'')+'>待收</option><option value="paid"'+(m.status==='paid'?' selected':'')+'>已收</option><option value="waived"'+(m.status==='waived'?' selected':'')+'>豁免</option></select></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">回单附件（NAS 引用）</span><div class="tv-row"><input class="tv-input" data-qm="source_ref" style="flex:1" value="'+esc(m.source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ctPickMsRef">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctQmSave">保存修改</button></div>';
  var c=TV.modal('编辑收款节点',html);if(!c)return;
  var pk=c.querySelector('#ctPickMsRef');if(pk)pk.onclick=function(){ctPickNas(function(ref){var el=c.querySelector('[data-qm="source_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#ctQmSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-qm]',c).forEach(function(el){f[el.getAttribute('data-qm')]=String(el.value||'').trim()});
    if(!f.stage_name){TV.toast('请填写节点名称','warn');return}
    f.planned_amount=Number(f.planned_amount||0);
    f.ratio_pct=f.ratio_pct===''?null:Number(f.ratio_pct);
    f.actual_amount=f.actual_amount===''?null:Number(f.actual_amount);
    btn.disabled=true;
    TV.api('PUT','/api/contracts/milestones/'+m.id,f).then(function(){
      TV.toast('收款节点已更新','ok');TV.closeModal();ctLoadAll();if(ctState.activeCid)ctOpenDrawer(ctState.activeCid);
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'更新失败','err')});
  };
}
`
