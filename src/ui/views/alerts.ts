/**
 * 视图：到期与异常预警（#/alerts）。
 * 汇总注册人员、企业证照、员工合同、合同收款节点、已开票未回款与超期未退保证金六类预警，
 * 全视口高密度工作簿布局，支持分类胶囊联动筛选、列表与日历视图切换。
 */
export const alertsViewJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function ic(name,size){try{return (typeof TV.icon==='function'&&TV.icon(name,size||14))||''}catch(e){return ''}}
function pad2(n){return (n<10?'0':'')+n}
function fmtMoney(v){var n=Number(v||0);if(!isFinite(n))return '0.00';return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
function fit(txt,opts){return TV.fitTextHtml?TV.fitTextHtml(txt,opts||{}):esc(txt||'-')}

var CATS=[
  {key:'registeredStaff',label:'注册人员',icon:'users'},
  {key:'companyCerts',label:'企业证照',icon:'award'},
  {key:'employees',label:'员工合同',icon:'id'},
  {key:'overdueMilestones',label:'收款节点',icon:'file'},
  {key:'overdueInvoices',label:'开票未回',icon:'receipt'},
  {key:'overdueDeposits',label:'超期未退保证金',icon:'shield'}
];
var FIELD_LABEL={contract_end:'聘用合同到期',continuing_edu_due:'继续教育到期',expire_date:'证照到期',probation_end:'试用期到期'};
var RANGES=[['all','全部'],['overdue','已逾期'],['d7','7天内'],['d30','30天内']];
var alState={data:null,cat:'all',range:'all',view:'list',month:new Date(),loading:false};

function todayStr(){var d=new Date();return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())}
function catOf(key){return CATS.filter(function(c){return c.key===key})[0]||null}
function numDays(v){if(v===undefined||v===null||v==='')return null;var n=Number(v);return isFinite(n)?n:null}
function dayBadge(days){
  var n=numDays(days);
  if(n===null)return '';
  if(n<0)return '<span class="tv-badge red num">逾期 '+Math.abs(n)+' 天</span>';
  if(n===0)return '<span class="tv-badge amber num">今天到期</span>';
  if(n<=7)return '<span class="tv-badge amber num">剩 '+n+' 天</span>';
  if(n<=30)return '<span class="tv-badge num" style="background:var(--surface-2);color:var(--amber)">剩 '+n+' 天</span>';
  return '<span class="tv-badge green num">剩 '+n+' 天</span>';
}
function alertRows(d){
  var cats=(d&&d.categories)||{};
  var out=[];
  (cats.registeredStaff||[]).forEach(function(r){
    out.push({cat:'registeredStaff',id:r.id,title:r.person_name||'注册人员',sub:[r.specialty,r.cert_no,r.reg_unit].filter(Boolean).join(' · '),due:r.due_date||'',days:numDays(r.days_left),extra:FIELD_LABEL[r.due_field]||'到期'});
  });
  (cats.companyCerts||[]).forEach(function(r){
    out.push({cat:'companyCerts',id:r.id,title:r.cert_name||'企业证照',sub:[r.holder_entity,r.cert_no].filter(Boolean).join(' · '),due:r.due_date||r.expire_date||'',days:numDays(r.days_left),extra:r.cert_category||'证照'});
  });
  (cats.employees||[]).forEach(function(r){
    out.push({cat:'employees',id:r.id,title:r.emp_name||'员工',sub:[r.department_code,r.job_title].filter(Boolean).join(' · '),due:r.due_date||'',days:numDays(r.days_left),deptCode:r.department_code||'',extra:FIELD_LABEL[r.due_field]||'到期'});
  });
  (cats.overdueMilestones||[]).forEach(function(r){
    var dleft=r.days_until_due!=null?Number(r.days_until_due):(r.overdue_days?-Math.abs(Number(r.overdue_days)):null);
    out.push({cat:'overdueMilestones',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.stage_name||'收款节点'),sub:[r.customer_name,r.project_name].filter(Boolean).join(' · '),due:r.due_date||'',days:numDays(dleft),deptCode:r.department_code||'',extra:r.status||'待收款'});
  });
  (cats.overdueInvoices||[]).forEach(function(r){
    var n=Number(r.oldest_invoice_days||r.overdue_days||0);
    var invUnpaid=Number(r['invoiced_'+'unpaid']||0);
    out.push({cat:'overdueInvoices',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.customer_name||'合同回款'),sub:r.project_name||'',due:r.oldest_invoice_date||'',days:-Math.abs(n),deptCode:r.department_code||'',extra:'未回款 '+fmtMoney(invUnpaid),amount:invUnpaid});
  });
  (cats.overdueDeposits||[]).forEach(function(r){
    out.push({cat:'overdueDeposits',id:r.id,title:(r.project_name||'项目')+' · '+(r.deposit_type||'保证金'),sub:r.payee_name||'',due:r.expected_return_date||'',days:-Math.abs(Number(r.overdue_days||1)),deptCode:'finance',extra:'未退 '+fmtMoney(r.unreturned_amount)});
  });
  return out;
}
function sortRows(rows){
  var spec={
    title:{type:'text',get:function(r){return r.title||''}},
    cat:{type:'text',get:function(r){return (catOf(r.cat)||{}).label||r.cat||''}},
    dept:{type:'text',get:function(r){return deptNameOf(r)}},
    due:{type:'date',get:function(r){return r.due||''}},
    days:{type:'num',get:function(r){return r.days===null?null:Number(r.days)}}
  };
  if(TV.tableSort)return TV.tableSort.sort(rows,'al_list',spec,'due','desc');
  rows.sort(function(a,b){
    var ad=String(a.due||''),bd=String(b.due||'');
    if(!ad&&bd)return 1;if(ad&&!bd)return -1;
    if(ad!==bd)return bd.localeCompare(ad);
    return Number(b.id||0)-Number(a.id||0);
  });
  return rows;
}
function inRange(r,key){
  if(key==='all')return true;
  var n=r.days;if(n===null)return false;
  if(key==='overdue')return n<0;
  if(key==='d7')return n>=0&&n<=7;
  if(key==='d30')return n>=0&&n<=30;
  return true;
}
function deptNameOf(r){
  var code=String(r.deptCode||'');
  var list=(TV.state&&TV.state.departments)||[];
  if(code){
    var hit=list.filter(function(d){return String(d.code)===code})[0];
    if(hit)return hit.name||hit.code||code;
    if(code==='finance')return '财务部';
    if(code==='admin_ops')return '综合部';
    return code;
  }
  return (r.cat==='overdueMilestones'||r.cat==='overdueInvoices'||r.cat==='overdueDeposits')?'财务部':'综合部';
}
function deptList(){return (TV.state&&Array.isArray(TV.state.departments))?TV.state.departments:[]}
function hasDepts(){return deptList().length>0}
function pickDeptRoute(preferredCodes,pluginCode,fallback){
  var list=deptList();
  if(!list.length)return fallback;
  for(var i=0;i<preferredCodes.length;i++){
    var c=String(preferredCodes[i]||'');
    for(var j=0;j<list.length;j++){if(String(list[j].code||'')===c)return '#/dept/'+encodeURIComponent(c)}
  }
  if(pluginCode){
    for(var k=0;k<list.length;k++){
      var ps=list[k].enabledPlugins;
      if(Array.isArray(ps)&&ps.indexOf(pluginCode)>=0)return '#/dept/'+encodeURIComponent(String(list[k].code||''));
    }
  }
  return fallback;
}
function alertLink(r){
  if(r.cat==='overdueDeposits')return pickDeptRoute(['finance','business'],'deposits','#/reports');
  if(r.cat==='overdueMilestones'||r.cat==='overdueInvoices'){
    var prefs=r.deptCode?[String(r.deptCode),'finance','business']:['finance','business'];
    return pickDeptRoute(prefs,r.cat==='overdueInvoices'?'invoices':'contracts','#/contracts');
  }
  var plugin=r.cat==='registeredStaff'?'registered_staff':r.cat==='employees'?'employees':r.cat==='companyCerts'?'company_certs':'';
  return pickDeptRoute(['admin_ops'],plugin,'#/ledger');
}
function handleLink(r){
  if(!hasDepts())return '';
  if(r.cat==='overdueDeposits'||r.cat==='overdueMilestones'||r.cat==='overdueInvoices'){
    var target=pickDeptRoute(['finance','business'],r.cat==='overdueDeposits'?'deposits':'contracts','');
    return target&&target!==alertLink(r)?target:'';
  }
  return '';
}
function catCount(d,key){
  if(key==='all')return Number((d&&d.totalAlerts)||0);
  var cats=(d&&d.categories)||{};
  return (cats[key]||[]).length;
}
function kpisHtml(d){
  var h=CATS.map(function(c){
    var n=catCount(d,c.key),on=alState.cat===c.key;
    return '<button type="button" class="tv-kpi-pill'+(on?' active':'')+'" data-al-cat="'+c.key+'">'
      +'<span class="tv-muted">'+esc(c.label)+'</span>'
      +'<b style="color:'+(n>0?'var(--red)':'var(--green)')+'">'+n+'</b></button>';
  }).join('');
  if(alState.cat!=='all')h+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-al-cat="all">全部类别</button>';
  h+='<span class="tv-muted" id="alCount" style="margin-left:auto"></span>';
  var legacy=(d&&d.legacyExpirations||[]).length;
  if(legacy)h+='<span class="tv-muted">（含历史 '+legacy+' 条）</span>';
  return h;
}
function rangesHtml(catRows){
  return RANGES.map(function(r){
    var key=r[0],n=key==='all'?catRows.length:catRows.filter(function(x){return inRange(x,key)}).length;
    var on=alState.range===key;
    return '<button type="button" class="'+(on?'active':'')+'" data-al-range="'+key+'">'+r[1]+' <span class="tv-num">'+n+'</span></button>';
  }).join('');
}
function monthCells(){
  var base=alState.month,y=base.getFullYear(),m=base.getMonth();
  var start=new Date(y,m,1).getDay(),days=new Date(y,m+1,0).getDate(),cells=[];
  for(var i=0;i<start;i++)cells.push(null);
  for(var d=1;d<=days;d++)cells.push(y+'-'+pad2(m+1)+'-'+pad2(d));
  while(cells.length%7!==0)cells.push(null);
  return cells;
}
function calendarHtml(rows){
  var base=alState.month,y=base.getFullYear(),m=base.getMonth()+1,byDay={};
  rows.forEach(function(r){if(r.due)(byDay[r.due]=byDay[r.due]||[]).push(r)});
  var html='<div style="padding:8px"><div class="tv-row" style="gap:6px;margin-bottom:6px">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-al-nav="-1">上月</button>'
    +'<b class="tv-num" style="font-size:13px">'+y+' 年 '+m+' 月</b>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-al-nav="1">下月</button>'
    +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-al-today="1">回到本月</button></div>'
    +'<div class="tv-alert-cal-grid">';
  ['日','一','二','三','四','五','六'].forEach(function(w){html+='<div class="tv-muted" style="text-align:center;font-size:11px;padding:2px 0">'+w+'</div>'});
  var today=todayStr();
  monthCells().forEach(function(dt){
    if(!dt){html+='<div style="min-height:54px"></div>';return}
    var list=byDay[dt]||[];
    html+='<div class="tv-num" style="min-width:0;min-height:54px;border:1px solid var(--border);border-radius:4px;padding:3px 4px;background:'+(dt===today?'var(--amber-soft)':'var(--card)')+'">'
      +'<div class="tv-muted" style="display:flex;justify-content:space-between;font-size:11px"><span>'+Number(dt.slice(8))+'</span>'
      +(list.length?'<b style="color:var(--red)">'+list.length+'</b>':'')+'</div>';
    list.slice(0,2).forEach(function(r){html+='<div style="font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="'+esc(r.title)+'">'+esc(r.title)+'</div>'});
    if(list.length>2)html+='<div class="tv-muted" style="font-size:10px">+'+(list.length-2)+' 项</div>';
    html+='</div>';
  });
  return html+'</div></div>';
}
function listHtml(rows){
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th('al_list',ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('title','事项名称','tv-sticky-col')+'<th>说明</th>'+th('cat','分类')+th('dept','部门')
    +th('due','到期日期','num tv-col-sep','desc')+th('days','状态 / 天数')+'<th>补充信息</th><th class="tv-col-sep">操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">当前筛选条件下暂无到期或逾期预警。</td></tr></tbody></table>';
  rows.forEach(function(r){
    var cat=catOf(r.cat)||{},link=alertLink(r),handle=handleLink(r);
    h+='<tr><td class="tv-sticky-col">'+fit(r.title,{bold:true,maxW:240})+'</td>'
      +'<td>'+fit(r.sub,{maxW:210,muted:true})+'</td>'
      +'<td><span class="tv-badge">'+esc(cat.label||'预警')+'</span></td>'
      +'<td>'+esc(deptNameOf(r))+'</td>'
      +'<td class="num tv-col-sep">'+esc(r.due||'-')+'</td>'
      +'<td>'+(dayBadge(r.days)||'<span class="tv-muted">无日期</span>')+'</td>'
      +'<td>'+fit(r.extra,{maxW:170,muted:true})+'</td>'
      +'<td class="tv-col-sep" style="white-space:nowrap"><a class="tv-btn tv-btn-ghost tv-btn-sm" href="'+link+'">查看</a>'
      +(handle?' <a class="tv-btn tv-btn-ghost tv-btn-sm" href="'+handle+'">处理</a>':'')+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function renderBody(){
  var d=alState.data||{};
  var rows=sortRows(alertRows(d));
  var catRows=alState.cat==='all'?rows:rows.filter(function(r){return r.cat===alState.cat});
  var shown=catRows.filter(function(r){return inRange(r,alState.range)});
  var kpis=$('#alKpis');if(kpis)kpis.innerHTML=kpisHtml(d);
  var ranges=$('#alRanges');if(ranges)ranges.innerHTML=rangesHtml(catRows);
  $$('#alSeg [data-al-view]').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-al-view')===alState.view)});
  var grid=$('#alGrid');
  if(grid)grid.innerHTML=alState.view==='cal'?calendarHtml(shown):listHtml(shown);
  var cnt=$('#alCount');if(cnt)cnt.textContent='共 '+shown.length+' 项';
}
async function loadAlerts(){
  if(alState.loading)return;
  alState.loading=true;
  var grid=$('#alGrid');
  if(grid&&!alState.data)grid.innerHTML='<p class="tv-muted" style="padding:16px">正在加载预警汇总…</p>';
  try{
    alState.data=(await TV.api('GET','/api/alerts/summary'))||{};
    renderBody();
  }catch(e){
    if(grid)grid.innerHTML='<p class="tv-error" style="padding:16px">预警加载失败：'+esc(e.message||'请稍后重试')+'</p>';
  }
  alState.loading=false;
}
function alertsRender(root){
  root.innerHTML='<div class="tv-workbook" id="alWb">'
    +'<div class="tv-wb-bar">'
    +'<span style="display:inline-flex;align-items:center;gap:5px;color:var(--primary)">'+ic('calendar',15)+'</span>'
    +'<b style="font-size:13px;white-space:nowrap">到期与异常预警</b>'
    +'<div class="tv-sub-seg" id="alRanges"></div>'
    +'<span style="flex:1"></span>'
    +'<div class="tv-sub-seg" id="alSeg">'
    +'<button type="button" class="active" data-al-view="list">列表视图</button>'
    +'<button type="button" data-al-view="cal">日历视图</button></div>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="alRefresh">刷新</button>'
    +'</div>'
    +'<div class="tv-wb-kpis" id="alKpis"></div>'
    +'<div class="tv-wb-grid" id="alGrid"></div>'
    +'</div>';
  root.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,renderBody))return;
    var vb=t.closest('[data-al-view]');if(vb){alState.view=vb.getAttribute('data-al-view')==='cal'?'cal':'list';renderBody();return}
    var cb=t.closest('[data-al-cat]');if(cb){var k=cb.getAttribute('data-al-cat')||'all';alState.cat=(alState.cat===k&&k!=='all'?'all':k);renderBody();return}
    var rb=t.closest('[data-al-range]');if(rb){alState.range=rb.getAttribute('data-al-range')||'all';renderBody();return}
    var nv=t.closest('[data-al-nav]');if(nv){alState.month=new Date(alState.month.getFullYear(),alState.month.getMonth()+Number(nv.getAttribute('data-al-nav')||0),1);renderBody();return}
    if(t.closest('[data-al-today]')){alState.month=new Date();renderBody();return}
    if(t.closest('#alRefresh'))loadAlerts();
  };
  loadAlerts();
}
TV.registerView('alerts',{render:function(root){return alertsRender(root)}});
})();
`
