/**
 * 视图：到期预警日历（#/alerts）。
 * 汇总注册人员、企业证照、员工合同、合同收款节点与已开票未回款五类预警，
 * 以月历 + 分类清单展示；日期与天数统一使用等宽数字。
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
var alState={data:null,cat:'all',month:new Date(),loading:false};

function todayStr(){var d=new Date();return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())}
function dayBadge(days){
  if(days===undefined||days===null||days==='')return '';
  var n=Number(days);
  if(!isFinite(n))return '';
  if(n<0)return '<span class="tv-badge red num">已逾期 '+Math.abs(n)+' 天</span>';
  if(n===0)return '<span class="tv-badge amber num">今天到期</span>';
  return '<span class="tv-badge green num">剩余 '+n+' 天</span>';
}
function alertRows(d){
  var cats=(d&&d.categories)||{};
  var out=[];
  (cats.registeredStaff||[]).forEach(function(r){
    out.push({cat:'registeredStaff',id:r.id,title:r.person_name||'注册人员',sub:[r.specialty,r.cert_no,r.reg_unit].filter(Boolean).join(' · '),due:r.due_date||'',days:r.days_left,extra:FIELD_LABEL[r.due_field]||'到期'});
  });
  (cats.companyCerts||[]).forEach(function(r){
    out.push({cat:'companyCerts',id:r.id,title:r.cert_name||'企业证照',sub:[r.holder_entity,r.cert_no].filter(Boolean).join(' · '),due:r.due_date||r.expire_date||'',days:r.days_left,extra:r.cert_category||'证照'});
  });
  (cats.employees||[]).forEach(function(r){
    out.push({cat:'employees',id:r.id,title:r.emp_name||'员工',sub:[r.department_code,r.job_title].filter(Boolean).join(' · '),due:r.due_date||'',days:r.days_left,extra:FIELD_LABEL[r.due_field]||'到期'});
  });
  (cats.overdueMilestones||[]).forEach(function(r){
    var dleft=r.days_until_due!=null?Number(r.days_until_due):(r.overdue_days? -Math.abs(Number(r.overdue_days)):null);
    out.push({cat:'overdueMilestones',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.stage_name||'收款节点'),sub:[r.customer_name,r.project_name].filter(Boolean).join(' · '),due:r.due_date||'',days:dleft,extra:r.status||'待收款'});
  });
  (cats.overdueInvoices||[]).forEach(function(r){
    var n=Number(r.oldest_invoice_days||r.overdue_days||0);
    var invUnpaid=Number(r['invoiced_'+'unpaid']||0);
    out.push({cat:'overdueInvoices',id:r.id,title:(r.contract_no?r.contract_no+' · ':'')+(r.customer_name||'合同回款'),sub:r.project_name||'',due:r.oldest_invoice_date||'',days:-Math.abs(n),extra:'已开票未回款 '+fmtMoney(invUnpaid),amount:invUnpaid});
  });
  return out;
}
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
  var html='<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-al-nav="-1">上个月</button>'
    +'<b class="num">'+y+' 年 '+m+' 月</b>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-al-nav="1">下个月</button>'
    +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost" data-al-today="1">回到本月</button></div>';
  html+='<div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px">';
  ['日','一','二','三','四','五','六'].forEach(function(w){html+='<div class="tv-muted" style="text-align:center;padding:2px 0">'+w+'</div>'});
  var today=todayStr();
  cells.forEach(function(dt){
    if(!dt){html+='<div style="min-height:58px"></div>';return}
    var list=byDay[dt]||[];
    var isToday=dt===today;
    html+='<div class="num" style="min-height:58px;border:1px solid var(--border);border-radius:8px;padding:4px;background:'+(isToday?'var(--amber-soft)':'var(--card)')+'">'
      +'<div class="tv-muted" style="display:flex;justify-content:space-between"><span>'+Number(dt.slice(8))+'</span>'
      +(list.length?'<span style="color:var(--red);font-weight:700">'+list.length+'</span>':'')+'</div>';
    list.slice(0,2).forEach(function(r){html+='<div style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)">'+esc(r.title)+'</div>'});
    if(list.length>2)html+='<div class="tv-muted" style="font-size:11px">还有 '+(list.length-2)+' 项</div>';
    html+='</div>';
  });
  html+='</div>';
  return html;
}
function rowHtml(r){
  var cat=CATS.filter(function(c){return c.key===r.cat})[0]||{};
  var due=dayBadge(r.days);
  var color=r.days!=null&&Number(r.days)<0?'var(--red-soft)':(r.days!=null&&Number(r.days)<=7?'var(--amber-soft)':'var(--card)');
  var html='<div class="tv-card" style="padding:10px;background:'+color+'">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<span class="tv-badge">'+esc(cat.label||'预警')+'</span>'
    +'<b>'+esc(r.title)+'</b><span class="tv-muted">'+esc(r.extra||'')+'</span>'
    +'<span style="flex:1"></span>'+due+'</div>';
  if(r.sub)html+='<div class="tv-muted" style="margin-top:4px">'+esc(r.sub)+'</div>';
  if(r.due)html+='<div class="tv-muted num" style="margin-top:4px">日期：'+esc(r.due)+'</div>';
  if(r.cat==='overdueInvoices')html+='<div class="tv-muted num" style="margin-top:4px">已开票未回款：'+fmtMoney(r.amount)+'</div>';
  return html+'</div>';
}
function renderBody(){
  var d=alState.data||{};
  var rows=alertRows(d);
  var filtered=alState.cat==='all'?rows:rows.filter(function(r){return r.cat===alState.cat});
  var sum=$('#alSummary');if(sum)sum.innerHTML=summaryHtml(d);
  var cal=$('#alCalendar');if(cal)cal.innerHTML=calendarHtml(rows);
  var list=$('#alList');
  if(list){
    list.innerHTML=filtered.length?filtered.map(rowHtml).join(''):'<div class="tv-card tv-muted">当前分类暂无到期或逾期预警。</div>';
  }
  var legacy=(d.legacyExpirations||[]).length;
  var lg=$('#alLegacy');
  if(lg)lg.textContent=legacy?('另有 '+legacy+' 条历史到期记录已并入提醒推送。'):'';
}
async function loadAlerts(){
  if(alState.loading)return;
  alState.loading=true;
  var box=$('#alBody');
  if(box&&!alState.data)box.innerHTML='<div class="tv-card tv-muted">正在加载预警汇总…</div>';
  try{
    var res=await TV.api('GET','/api/alerts/summary');
    alState.data=res||{};
    renderBody();
  }catch(e){
    if(box)box.innerHTML='<div class="tv-card tv-error">预警加载失败：'+esc(e.message||'请稍后重试')+'</div>';
  }
  alState.loading=false;
}
function wire(){
  var box=$('#alBody');if(!box)return;
  box.onclick=function(ev){
    var t=ev.target;
    var catBtn=t&&t.closest?t.closest('[data-al-cat]'):null;
    if(catBtn){alState.cat=catBtn.getAttribute('data-al-cat')||'all';renderBody();return}
    var nav=t&&t.closest?t.closest('[data-al-nav]'):null;
    if(nav){var step=Number(nav.getAttribute('data-al-nav')||0);alState.month=new Date(alState.month.getFullYear(),alState.month.getMonth()+step,1);renderBody();return}
    var todayBtn=t&&t.closest?t.closest('[data-al-today]'):null;
    if(todayBtn){alState.month=new Date();renderBody();return}
  };
  var refresh=$('#alRefresh');
  if(refresh)refresh.onclick=function(){loadAlerts()};
  var allBtn=$('#alShowAll');
  if(allBtn)allBtn.onclick=function(){alState.cat='all';renderBody()};
}
function alertsRender(root){
  root.innerHTML='<div class="tv-card" style="margin-bottom:10px;background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<span style="color:var(--primary)">'+ic('calendar','日')+'</span>'
    +'<b style="font-size:16px">到期预警日历</b>'
    +'<span class="tv-muted">五类红灯到期项一屏总览，日期按天标红，金额与天数等宽显示</span>'
    +'<span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="alRefresh">刷新</button></div></div>'
    +'<div id="alBody">'
    +'<div id="alSummary" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:10px"></div>'
    +'<div class="tv-card" id="alCalendar" style="margin-bottom:10px;overflow-x:auto"></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">'
    +'<b>预警清单</b><span class="tv-muted" id="alLegacy"></span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="alShowAll">查看全部</button></div>'
    +'<div class="tv-list" id="alList"></div></div>';
  wire();
  loadAlerts();
}
TV.registerView('alerts',{render:function(root){return alertsRender(root)}});
})();
`
