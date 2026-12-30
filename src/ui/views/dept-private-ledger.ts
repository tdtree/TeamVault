/**
 * 部门板块附：ZBJY 高密级私账记账工作簿（Excel 式 3 工作表：收支流水表 / 账户余额汇总 / 分类统计）。
 * 暴露 TV.deptPrivateLedger.panel(container, dept)。
 */
export const deptPrivateLedgerJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function money(v){var n=Number(v||0);if(!isFinite(n))n=0;var neg=n<0;n=Math.abs(n);var p=n.toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (neg?'-':'')+'¥'+p.join('.')}
function today(){var d=new Date();function p(x){return (x<10?'0':'')+x}return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())}
var pl={dept:null,sheet:'entries',wb:{entries:[],accounts:[],categories:[],totals:{}},loading:false};

function canWrite(dept){
  if(TV.can&&TV.can('is_admin'))return true;
  var role=String((dept&&dept.role)||'');
  return role==='write'||role==='lead';
}
function pickVoucher(dept,cb){
  var spaceIds=(dept&&Array.isArray(dept.nasSpaceIds))?dept.nasSpaceIds:[];
  var all=(TV.state&&Array.isArray(TV.state.spaces))?TV.state.spaces:[];
  var bound=all.filter(function(s){return spaceIds.indexOf(Number(s.id))>=0});
  var list=bound.length?bound:all;
  if(!list.length){
    TV.api('GET','/api/spaces').then(function(rows){
      if(TV.state)TV.state.spaces=Array.isArray(rows)?rows:[];
      var b2=TV.state.spaces.filter(function(s){return spaceIds.indexOf(Number(s.id))>=0});
      openPicker(b2.length?b2:TV.state.spaces,cb);
    }).catch(function(){TV.toast('获取 NAS 空间失败','err')});
    return;
  }
  openPicker(list,cb);
}
function openPicker(spaces,cb){
  if(!spaces.length){TV.toast('尚未绑定私账 NAS 目录，请先在空间设置中关联','warn');return}
  if(spaces.length===1){
    var s0=spaces[0];
    if(TV.openFileExplorer)TV.openFileExplorer(s0.id,{spaceName:s0.name,lanPathPrefix:s0.lan_path_prefix||'',onPick:cb});
    return;
  }
  var c=TV.modal('选择凭证所在 NAS 目录','<div class="tv-list">'+spaces.map(function(s){
    return '<button type="button" class="tv-btn tv-btn-ghost" style="justify-content:flex-start" data-pl-sp="'+esc(s.id)+'">'+esc(s.name||s.code)+'</button>';
  }).join('')+'</div>');if(!c)return;
  c.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-pl-sp]'):null;if(!b)return;
    var sid=Number(b.getAttribute('data-pl-sp'));
    var sp=spaces.filter(function(x){return Number(x.id)===sid})[0]||{};
    if(TV.openFileExplorer)TV.openFileExplorer(sid,{spaceName:sp.name||'',lanPathPrefix:sp.lan_path_prefix||'',onPick:cb});
  };
}
function entriesHtml(dept){
  var writable=canWrite(dept),tk='pl_ent',spec={date:{type:'date',get:function(r){return r.entry_date||''}},dir:{type:'text',get:function(r){return r.direction==='in'?'收入':'支出'}},acc:{type:'text',get:function(r){return r.account_name||''}},cat:{type:'text',get:function(r){return r.category||''}},amount:{type:'num',get:function(r){return Number(r.amount||0)}},tag:{type:'text',get:function(r){return r.project_tag||''}}};
  var rows=TV.tableSort?TV.tableSort.sort(pl.wb.entries||[],tk,spec,'date','desc'):(pl.wb.entries||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('date','日期','tv-sticky-col','desc')+th('dir','收支类型')+th('acc','账户')+th('cat','分类')+th('amount','金额','num')
    +'<th>经手人 / 对方</th><th>事由</th>'+th('tag','所属项目 / 标签')+'<th>凭证附件</th>'
    +(writable?'<th>操作</th>':'')+'</tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="'+(writable?10:9)+'" class="tv-muted" style="text-align:center;padding:18px">暂无私账流水记录。</td></tr></tbody></table>';
  rows.forEach(function(r){
    var isIn=r.direction==='in';
    h+='<tr><td class="tv-sticky-col num">'+esc(r.entry_date||'-')+'</td>'
      +'<td><span class="tv-badge '+(isIn?'green':'red')+'">'+(isIn?'收入':'支出')+'</span></td>'
      +'<td>'+esc(r.account_name||'默认账户')+'</td>'
      +'<td>'+esc(r.category||'日常')+'</td>'
      +'<td class="num" style="color:'+(isIn?'var(--green)':'var(--red)')+'">'+(isIn?'+':'-')+money(r.amount)+'</td>'
      +'<td>'+esc(r.counterparty||'-')+'</td>'
      +'<td>'+esc(r.summary||'-')+'</td>'
      +'<td>'+(r.project_tag?('<span class="tv-badge blue">'+esc(r.project_tag)+'</span>'):'-')+'</td>'
      +'<td>'+((TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(r.source_ref):/^(nas:|blob:|output:)/.test(String(r.source_ref||'').trim()))?('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(r.source_ref)+'" data-preview-title="私账凭证">预览</button>'):'<span class="tv-muted">-</span>')+'</td>'
      +(writable?'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pl-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-pl-del="'+esc(r.id)+'">删除</button></td>':'')
      +'</tr>';
  });
  return h+'</tbody></table>';
}
function accountsHtml(){
  var tk='pl_acc',spec={name:{type:'text',get:function(a){return a.account_name||''}},in:{type:'num',get:function(a){return Number(a.total_in||0)}},out:{type:'num',get:function(a){return Number(a.total_out||0)}},bal:{type:'num',get:function(a){return Number(a.balance||0)}},cnt:{type:'num',get:function(a){return Number(a.entry_count||0)}}};
  var rows=TV.tableSort?TV.tableSort.sort(pl.wb.accounts||[],tk,spec,'bal','desc'):(pl.wb.accounts||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('name','账户名称','tv-sticky-col')+th('in','累计收入','num')+th('out','累计支出','num')
    +th('bal','当前余额','num','desc')+th('cnt','流水笔数','num')+'</tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="5" class="tv-muted" style="text-align:center;padding:18px">暂无账户汇总数据。</td></tr></tbody></table>';
  rows.forEach(function(a){
    var bal=Number(a.balance)||0;
    h+='<tr><td class="tv-sticky-col"><b>'+esc(a.account_name||'默认账户')+'</b></td>'
      +'<td class="num" style="color:var(--green)">'+money(a.total_in)+'</td>'
      +'<td class="num" style="color:var(--red)">'+money(a.total_out)+'</td>'
      +'<td class="num" style="font-weight:700;color:'+(bal>=0?'var(--text)':'var(--red)')+'">'+money(bal)+'</td>'
      +'<td class="num">'+esc(String(a.entry_count||0))+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function categoriesHtml(){
  var tk='pl_cat',spec={cat:{type:'text',get:function(r){return r.category||''}},dir:{type:'text',get:function(r){return r.direction==='in'?'收入':'支出'}},amt:{type:'num',get:function(r){return Number(r.total_amount||0)}},cnt:{type:'num',get:function(r){return Number(r.entry_count||0)}}};
  var rows=TV.tableSort?TV.tableSort.sort(pl.wb.categories||[],tk,spec,'amt','desc'):(pl.wb.categories||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var sumIn=0,sumOut=0;
  rows.forEach(function(r){if(r.direction==='in')sumIn+=Number(r.total_amount||0);else sumOut+=Number(r.total_amount||0)});
  var h='<table class="tv-table tv-table-dense"><thead><tr>'
    +th('cat','分类','tv-sticky-col')+th('dir','收支类型')+th('amt','合计金额','num','desc')
    +th('cnt','笔数','num')+'<th>占比</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="5" class="tv-muted" style="text-align:center;padding:18px">暂无分类统计数据。</td></tr></tbody></table>';
  rows.forEach(function(r){
    var isIn=r.direction==='in',denom=isIn?sumIn:sumOut,pct=denom>0?Math.round((Number(r.total_amount||0)/denom)*1000)/10:0;
    h+='<tr><td class="tv-sticky-col"><b>'+esc(r.category||'日常')+'</b></td>'
      +'<td><span class="tv-badge '+(isIn?'green':'red')+'">'+(isIn?'收入':'支出')+'</span></td>'
      +'<td class="num">'+money(r.total_amount)+'</td>'
      +'<td class="num">'+esc(String(r.entry_count||0))+'</td>'
      +'<td style="min-width:130px"><div class="tv-row" style="gap:6px;flex-wrap:nowrap"><div class="tv-wb-bar-mini" style="flex:1"><span style="width:'+pct+'%;background:'+(isIn?'var(--green)':'var(--red)')+'"></span></div><span class="tv-num" style="font-size:12px">'+pct+'%</span></div></td></tr>';
  });
  return h+'</tbody></table>';
}
function renderSheet(container){
  var t=pl.wb.totals||{};
  var set=function(id,v){var el=$(id,container);if(el)el.textContent=money(v)};
  set('#plSumIn',t.total_in);set('#plSumOut',t.total_out);set('#plNet',t.net_balance);
  $$('[data-pl-sheet]',container).forEach(function(b){b.classList.toggle('active',b.getAttribute('data-pl-sheet')===pl.sheet)});
  var grid=$('#plGrid',container);if(!grid)return;
  if(pl.loading){grid.innerHTML='<p class="tv-muted" style="padding:14px">正在加载私账数据…</p>';return}
  if(pl.sheet==='accounts')grid.innerHTML=accountsHtml();
  else if(pl.sheet==='categories')grid.innerHTML=categoriesHtml();
  else grid.innerHTML=entriesHtml(pl.dept);
}
async function loadData(container){
  if(!pl.dept)return;
  pl.loading=true;renderSheet(container);
  var qs=[];
  var s=$('#plSearch',container)?String($('#plSearch',container).value||'').trim():'';
  if(s)qs.push('search='+encodeURIComponent(s));
  var dir=$('#plDir',container)?String($('#plDir',container).value||''):'';
  if(dir)qs.push('direction='+encodeURIComponent(dir));
  var df=$('#plFrom',container)?String($('#plFrom',container).value||''):'';
  if(df)qs.push('dateFrom='+encodeURIComponent(df));
  var dt=$('#plTo',container)?String($('#plTo',container).value||''):'';
  if(dt)qs.push('dateTo='+encodeURIComponent(dt));
  try{
    pl.wb=await TV.api('GET','/api/departments/'+pl.dept.id+'/private-ledger'+(qs.length?'?'+qs.join('&'):''));
  }catch(e){
    var g=$('#plGrid',container);
    if(g)g.innerHTML='<p class="tv-error" style="padding:14px">'+esc((e&&e.message)||'私账加载失败')+'</p>';
    pl.loading=false;return;
  }
  pl.loading=false;renderSheet(container);
}
function openEntryModal(container,existing){
  var isEdit=Boolean(existing&&existing.id),r=existing||{entry_date:today(),direction:'out',account_name:'默认账户',category:'日常',amount:''};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">日期</span><input class="tv-input" type="date" data-pf="entry_date" value="'+esc(r.entry_date||today())+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">收支类型</span><select class="tv-select" data-pf="direction"><option value="out"'+(r.direction==='out'?' selected':'')+'>支出</option><option value="in"'+(r.direction==='in'?' selected':'')+'>收入</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">金额</span><input class="tv-input" data-pf="amount" value="'+esc(r.amount!=null?String(r.amount):'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">账户</span><input class="tv-input" data-pf="account_name" value="'+esc(r.account_name||'默认账户')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">分类</span><input class="tv-input" data-pf="category" value="'+esc(r.category||'日常')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">经手人 / 对方</span><input class="tv-input" data-pf="counterparty" value="'+esc(r.counterparty||'')+'"></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">事由</span><input class="tv-input" data-pf="summary" value="'+esc(r.summary||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">所属项目 / 标签</span><input class="tv-input" data-pf="project_tag" value="'+esc(r.project_tag||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-pf="note" value="'+esc(r.note||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">凭证附件（关联私账 NAS 目录）</span><div class="tv-row"><input class="tv-input" data-pf="source_ref" style="flex:1" value="'+esc(r.source_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="plPickRef">选 NAS 凭证</button></div></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="plSaveBtn">保存流水</button></div>';
  var c=TV.modal(isEdit?'编辑私账流水':'新增私账流水',html);if(!c)return;
  var pk=c.querySelector('#plPickRef');if(pk)pk.onclick=function(){pickVoucher(pl.dept,function(ref){var el=c.querySelector('[data-pf="source_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#plSaveBtn');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-pf]',c).forEach(function(el){f[el.getAttribute('data-pf')]=String(el.value||'').trim()});
    if(!f.entry_date||!f.amount){TV.toast('请填写日期和金额','warn');return}
    f.amount=Number(String(f.amount).replace(/[,，\s¥￥]/g,''));
    btn.disabled=true;
    var url='/api/departments/'+pl.dept.id+'/private-ledger'+(isEdit?('/'+existing.id):'');
    TV.api(isEdit?'PUT':'POST',url,f).then(function(){
      TV.toast('私账流水已保存','ok');TV.closeModal();loadData(container);
    }).catch(function(e){btn.disabled=false;TV.toast((e&&e.message)||'保存失败','err')});
  };
}
function openPanel(container,dept){
  pl.dept=dept;pl.sheet='entries';
  var writable=canWrite(dept);
  container.innerHTML='<div class="tv-workbook" style="min-height:460px">'
    +'<div class="tv-wb-bar">'
    +'<input class="tv-input" id="plSearch" placeholder="搜索经手人、事由、项目、分类…" style="min-width:180px">'
    +'<select class="tv-select" id="plDir"><option value="">全部类型</option><option value="in">收入</option><option value="out">支出</option></select>'
    +'<input class="tv-input" type="date" id="plFrom" title="起始日期"><span class="tv-muted">至</span>'
    +'<input class="tv-input" type="date" id="plTo" title="截止日期">'
    +'<span style="flex:1"></span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="plAddBtn">+ 记一笔</button>':'')
    +'</div>'
    +'<div class="tv-wb-kpis">'
    +'<span class="tv-wb-kpi"><span class="tv-muted">总收入</span><b id="plSumIn" style="color:var(--green)">¥0.00</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">总支出</span><b id="plSumOut" style="color:var(--red)">¥0.00</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">结余余额</span><b id="plNet">¥0.00</b></span>'
    +'<span class="tv-muted" style="margin-left:auto">高密级白名单专区 · 仅授权成员可见</span>'
    +'</div>'
    +'<div class="tv-wb-grid" id="plGrid"></div>'
    +'<div class="tv-wb-sheets">'
    +'<button type="button" class="tv-wb-tab active" data-pl-sheet="entries">收支流水表</button>'
    +'<button type="button" class="tv-wb-tab" data-pl-sheet="accounts">账户余额汇总</button>'
    +'<button type="button" class="tv-wb-tab" data-pl-sheet="categories">分类统计</button>'
    +'</div></div>';
  var timer=null;
  var si=$('#plSearch',container);if(si)si.oninput=function(){clearTimeout(timer);timer=setTimeout(function(){loadData(container)},250)};
  ['#plDir','#plFrom','#plTo'].forEach(function(sel){var el=$(sel,container);if(el)el.onchange=function(){loadData(container)}});
  var add=$('#plAddBtn',container);if(add)add.onclick=function(){openEntryModal(container,null)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,function(){renderSheet(container)}))return;
    var sh=t.closest('[data-pl-sheet]');
    if(sh){pl.sheet=sh.getAttribute('data-pl-sheet')||'entries';renderSheet(container);return}
    var ed=t.closest('[data-pl-edit]');
    if(ed){
      var eid=Number(ed.getAttribute('data-pl-edit'));
      var row=(pl.wb.entries||[]).filter(function(x){return Number(x.id)===eid})[0];
      if(row)openEntryModal(container,row);return;
    }
    var del=t.closest('[data-pl-del]');
    if(del){
      var did=Number(del.getAttribute('data-pl-del'));
      TV.confirmDialog('删除私账记录','删除后不可恢复，确定删除该条流水吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/departments/'+pl.dept.id+'/private-ledger/'+did).then(function(){
          TV.toast('已删除','ok');loadData(container);
        }).catch(function(e){TV.toast((e&&e.message)||'删除失败','err')});
      });
    }
  };
  loadData(container);
}
TV.deptPrivateLedger={panel:openPanel};
})();
`
