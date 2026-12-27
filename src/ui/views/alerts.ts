/**
 * 视图：到期预警（#/alerts）。
 * 汇总注册人员、企业证照、员工合同、合同收款节点与已开票未回款五类预警，
 * 默认列表视图，可切换日历视图；强制按紧急程度排序并支持胶囊联动筛选。
 */
export const alertsViewJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function ic(name,fb){try{return (typeof TV.icon==='function'&&TV.icon(name))||fb||''}catch(e){return fb||''}}
function pad2(n){return (n<10?'0':'')+n}
function fmtMoney(v){var n=Number(v||0);if(!isFinite(n))return '0.00';return n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}
var CATS=[
  {key:'registeredStaff',label:'注册人员到期',icon:'users'},
  {key:'companyCerts',label:'企业证照到期',icon:'award'},
  {key:'employees',label:'员工合同到期',icon:'id'},
  {key:'overdueMilestones',label:'合同收款节点',icon:'file'},
  {key:'overdueInvoices',label:'已开票未回款',icon:'receipt'}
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
  if(n<0)return '<span class="tv-badge red num">已逾期 '+Math.abs(n)+' 天</span>';
  if(n===0)return '<span class="tv-badge amber num">今天到期</span>';
  if(n<=7)return '<span class="tv-badge amber num">剩 '+n+' 天到期</span>';
  if(n<=30)return '<span class="tv-badge num" style="background:var(--surface-2);color:var(--amber)">剩 '+n+' 天到期</span>';
  return '<span class="tv-badge green num">剩 '+n+' 天到期</span>';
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
    var dleft=r.days_until_due!=null?Number(r.days_until_due):(r.overdue_days? -Math.abs(Number(r.overdue_days)):null);
    out.push({cat:'overdueMilestones',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.stage_name||'收款节点'),sub:[r.customer_name,r.project_name].filter(Boolean).join(' · '),due:r.due_date||'',days:numDays(dleft),deptCode:r.department_code||'',extra:r.status||'待收款'});
  });
  (cats.overdueInvoices||[]).forEach(function(r){
    var n=Number(r.oldest_invoice_days||r.overdue_days||0);
    var invUnpaid=Number(r['invoiced_'+'unpaid']||0);
    out.push({cat:'overdueInvoices',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.customer_name||'合同回款'),sub:r.project_name||'',due:r.oldest_invoice_date||'',days:-Math.abs(n),deptCode:r.department_code||'',extra:'已开票未回款 '+fmtMoney(invUnpaid),amount:invUnpaid});
  });
  return out;
}
/* 紧急程度排序：已逾期（超期越久越靠前）→ 今天到期 → 即将到期（剩余天数正序）→ 无日期最后 */
function sortRows(rows){
  rows.sort(function(a,b){
    var x=a.days===null?1e9:a.days;
    var y=b.days===null?1e9:b.days;
    if(x!==y)return x-y;
    return String(a.due||'').localeCompare(String(b.due||''));
  });
  return rows;
}
function inRange(r,key){
  if(key==='all')return true;
  var n=r.days;
  if(n===null)return false;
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
  return (r.cat==='overdueMilestones'||r.cat==='overdueInvoices')?'财务部':'综合部';
}
function alertLink(r){return (r.cat==='overdueMilestones'||r.cat==='overdueInvoices')?'#/contracts':'#/dept/admin_ops'}
function handleLink(r){return (r.cat==='overdueMilestones'||r.cat==='overdueInvoices')?'#/dept/finance':''}
function catCount(d,key){
  if(key==='all')return Number((d&&d.totalAlerts)||0);
  var cats=(d&&d.categories)||{};
  return (cats[key]||[]).length;
}
function summaryHtml(d){
  var html='';
  CATS.forEach(function(c){
    var n=catCount(d,c.key);
    var active=alState.cat===c.key;
    html+='<button type="button" class="tv-card" data-al-cat="'+c.key+'" style="text-align:left;cursor:pointer;border-color:'+(active?'var(--primary)':'var(--border)')+';background:'+(active?'var(--primary-soft)':'var(--card)')+'">'
      +'<div class="tv-row" style="display:flex;gap:6px;align-items:center"><span>'+ic(c.icon,'')+'</span><span class="tv-muted">'+esc(c.label)+'</span></div>'
      +'<div style="font-size:22px;font-weight:700;margin-top:4px;color:'+(n>0?'var(--red)':'var(--green)')+'" class="num">'+n+'</div></button>';
  });
  return html;
}
function pillsHtml(catRows){
  var html='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span class="tv-muted">快捷筛选</span>';
  RANGES.forEach(function(r){
    var key=r[0];
    var n=key==='all'?catRows.length:catRows.filter(function(x){return inRange(x,key)}).length;
    var on=alState.range===key;
    html+='<button type="button" class="tv-btn '+(on?'tv-btn-primary':'tv-btn-ghost')+'" data-al-range="'+key+'" style="padding:3px 10px;font-size:12.5px">'+r[1]+' <span class="num">'+n+'</span></button>';
  });
  return html+'</div>';
}
function monthCells(){
  var base=alState.month;
  var y=base.getFullYear(),m=base.getMonth();
  var first=new Date(y,m,1);
  var start=first.getDay();
  var days=new Date(y,m+1,0).getDate();
  var cells=[];
  for(var i=0;i<start;i++)cells.push(null);
  for(var d=1;d<=days;d++)cells.push(y+'-'+pad2(m+1)+'-'+pad2(d));
  while(cells.length%7!==0)cells.push(null);
  return cells;
}
function calendarHtml(rows){
  var base=alState.month;
  var y=base.getFullYear(),m=base.getMonth()+1;
  var byDay={};
  rows.forEach(function(r){if(r.due){byDay[r.due]=(byDay[r.due]||[]).concat([r])}});
  var cells=monthCells();
  var html='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-al-nav="-1">上个月</button>'
    +'<b class="num">'+y+' 年 '+m+' 月</b>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-al-nav="1">下个月</button>'
    +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost" data-al-today="1">回到本月</button></div>';
  html+='<div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;width:100%;min-width:0">';
  ['日','一','二','三','四','五','六'].forEach(function(w){html+='<div class="tv-muted" style="text-align:center;padding:2px 0">'+w+'</div>'});
  var today=todayStr();
  cells.forEach(function(dt){
    if(!dt){html+='<div style="min-height:58px"></div>';return}
    var list=byDay[dt]||[];
    var isToday=dt===today;
    html+='<div class="num" style="min-width:0;min-height:58px;border:1px solid var(--border);border-radius:8px;padding:4px;background:'+(isToday?'var(--amber-soft)':'var(--card)')+'">'
      +'<div class="tv-muted" style="display:flex;justify-content:space-between"><span>'+Number(dt.slice(8))+'</span>'
      +(list.length?'<span style="color:var(--red);font-weight:700">'+list.length+'</span>':'')+'</div>';
    list.slice(0,2).forEach(function(r){html+='<div style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)">'+esc(r.title)+'</div>'});
    if(list.length>2)html+='<div class="tv-muted" style="font-size:11px">还有 '+(list.length-2)+' 项</div>';
    html+='</div>';
  });
  html+='</div>';
  return html;
}
function listHtml(rows){
  if(!rows.length)return '<div class="tv-card tv-muted">当前筛选条件下暂无到期或逾期预警。</div>';
  var html='<div class="tv-card" style="padding:0;overflow-x:auto"><table class="tv-table" style="width:100%;min-width:760px"><thead><tr>'
    +'<th>事项名称</th><th>所属分类</th><th>所属部门</th><th>到期日期</th><th>状态/天数差</th><th>快捷操作</th></tr></thead><tbody>';
  rows.forEach(function(r){
    var cat=catOf(r.cat)||{};
    var link=alertLink(r);
    var handle=handleLink(r);
    html+='<tr><td><b>'+esc(r.title)+'</b>'+(r.sub?'<div class="tv-muted">'+esc(r.sub)+'</div>':'')+'</td>'
      +'<td><span class="tv-badge">'+esc(cat.label||'预警')+'</span></td>'
      +'<td>'+esc(deptNameOf(r))+'</td>'
      +'<td class="num">'+esc(r.due||'-')+'</td>'
      +'<td>'+(dayBadge(r.days)||'<span class="tv-muted">无日期</span>')+'</td>'
      +'<td style="white-space:nowrap"><a class="tv-btn tv-btn-ghost" href="'+link+'">查看详情</a>'
      +(handle?' <a class="tv-btn tv-btn-ghost" href="'+handle+'">前往处理</a>':'')+'</td></tr>';
  });
  return html+'</tbody></table></div>';
}
function renderBody(){
  var d=alState.data||{};
  var rows=sortRows(alertRows(d));
  var catRows=alState.cat==='all'?rows:rows.filter(function(r){return r.cat===alState.cat});
  var shown=catRows.filter(function(r){return inRange(r,alState.range)});
  var sum=$('#alSummary');if(sum)sum.innerHTML=summaryHtml(d);
  var pills=$('#alPills');if(pills)pills.innerHTML=pillsHtml(catRows);
  $$('#alSeg [data-al-view]').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-al-view')===alState.view)});
  var cal=$('#alCalendar');
  if(cal){cal.innerHTML=calendarHtml(shown);cal.hidden=alState.view!=='cal'}
  var list=$('#alList');
  if(list){list.innerHTML=listHtml(shown);list.hidden=alState.view!=='list'}
  var cnt=$('#alCount');if(cnt)cnt.textContent='共 '+shown.length+' 项';
  var legacy=(d.legacyExpirations||[]).length;
  var lg=$('#alLegacy');
  if(lg)lg.textContent=legacy?('另有 '+legacy+' 条历史到期记录已并入提醒推送。'):'';
}
async function loadAlerts(){
  if(alState.loading)return;
  alState.loading=true;
  var list=$('#alList');
  if(list&&!alState.data){list.hidden=false;list.innerHTML='<div class="tv-card tv-muted">正在加载预警汇总…</div>';}
  try{
    var res=await TV.api('GET','/api/alerts/summary');
    alState.data=res||{};
    renderBody();
  }catch(e){
    if(list){list.hidden=false;list.innerHTML='<div class="tv-card tv-error">预警加载失败：'+esc(e.message||'请稍后重试')+'</div>';}
  }
  alState.loading=false;
}
function wire(root){
  var box=root||$('#alBody');if(!box)return;
  box.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var viewBtn=t.closest('[data-al-view]');
    if(viewBtn){alState.view=viewBtn.getAttribute('data-al-view')==='cal'?'cal':'list';renderBody();return}
    var catBtn=t.closest('[data-al-cat]');
    if(catBtn){var k=catBtn.getAttribute('data-al-cat')||'all';alState.cat=(alState.cat===k?'all':k);renderBody();return}
    var rangeBtn=t.closest('[data-al-range]');
    if(rangeBtn){alState.range=rangeBtn.getAttribute('data-al-range')||'all';renderBody();return}
    var nav=t.closest('[data-al-nav]');
    if(nav){var step=Number(nav.getAttribute('data-al-nav')||0);alState.month=new Date(alState.month.getFullYear(),alState.month.getMonth()+step,1);renderBody();return}
    var todayBtn=t.closest('[data-al-today]');
    if(todayBtn){alState.month=new Date();renderBody();return}
  };
  var refresh=$('#alRefresh');
  if(refresh)refresh.onclick=function(){loadAlerts()};
}
function alertsRender(root){
  var seg='<div class="tv-seg" id="alSeg">'
    +'<button type="button" class="tv-seg-btn active" data-al-view="list">列表视图</button>'
    +'<button type="button" class="tv-seg-btn" data-al-view="cal">日历视图</button></div>';
  root.innerHTML='<div class="tv-card" style="margin-bottom:10px;background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<span style="color:var(--primary)">'+ic('calendar','日')+'</span>'
    +'<b style="font-size:16px">到期预警</b>'
    +'<span class="tv-muted">五类到期项按紧急程度排序，已逾期在前、无日期最后</span>'
    +'<span style="flex:1"></span>'+seg
    +'<button type="button" class="tv-btn tv-btn-ghost" id="alRefresh">刷新</button></div></div>'
    +'<div id="alBody">'
    +'<div id="alSummary" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:10px"></div>'
    +'<div id="alPills"></div>'
    +'<div class="tv-card" id="alCalendar" style="margin-bottom:10px;overflow-x:auto" hidden></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><b>预警清单</b>'
    +'<span class="tv-muted num" id="alCount"></span><span class="tv-muted" id="alLegacy"></span></div>'
    +'<div id="alList"></div></div>';
  wire(root);
  loadAlerts();
}
TV.registerView('alerts',{render:function(root){return alertsRender(root)}});
})();
`
