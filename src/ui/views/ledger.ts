/**
 * 视图 3：报价与到期（#/ledger）。
 * 三个子标签：客户报价 / 人员与资质到期（三色预警 + 一键续期）/ 客户别名库（别名部分在 ledger-aliases.ts）。
 */
import { ledgerAliasesJs } from './ledger-aliases.js'
import { ledgerInlineEditJs } from './ledger-inline-edit.js'
import { ledgerCustomJs } from './ledger-custom.js'

const ledgerCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function money(v){var n=Number(v||0);if(!isFinite(n))n=0;var neg=n<0;n=Math.abs(n);var p=n.toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (neg?'-':'')+'¥'+p.join('.')}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}
function today(){var d=new Date();return d.getFullYear()+'-'+((d.getMonth()+1)<10?'0':'')+(d.getMonth()+1)+'-'+(d.getDate()<10?'0':'')+d.getDate()}

var lgState={tab:'quotes',quotes:[],exps:[],aliasList:[],aliasEditId:0,quoteEditId:0,expEditId:0};

var LG_HTML='<div class="tv-workbook">'
 +'<div class="tv-wb-kpis" id="lgKpis">'
 +'<span class="tv-wb-kpi"><span class="tv-muted">报价笔数</span><b id="lgKQuoteCnt">0</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">报价合计</span><b id="lgKQuoteSum" class="num">¥0.00</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">自定义记录</span><b id="lgKCustomCnt">0</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">已过期提醒</span><b id="lgKExpRed" style="color:var(--red)">0</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">提醒期内</span><b id="lgKExpAmber" style="color:var(--amber)">0</b></span>'
 +'<span class="tv-wb-kpi"><span class="tv-muted">别名数</span><b id="lgKAliasCnt">0</b></span>'
 +'</div>'
 +'<div class="tv-wb-grid">'
 +'<div data-lpanel="quotes">'
 +'<div class="tv-wb-bar">'
 +'<input class="tv-input" id="lgQuoteSearch" placeholder="搜索客户或项目，报价前先查历史" style="flex:1;min-width:180px;max-width:320px">'
 +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="lgQuoteAdd">+ 新增报价</button></div>'
 +'<div style="overflow-x:auto"><table class="tv-table tv-table-dense"><thead id="lgQuoteHead"><tr>'
 +'<th class="tv-sticky-col">客户</th><th>项目 / 产品</th><th class="num">金额</th><th class="num">日期</th><th>明细 / 分类</th><th>备注</th><th>操作</th></tr></thead>'
 +'<tbody id="lgQuoteBody"></tbody></table></div></div>'
 +'<div data-lpanel="custom" hidden style="padding:8px">'+lgCustomHtml()+'</div>'
 +'<div data-lpanel="exp" hidden>'
 +'<div class="tv-wb-bar">'
 +'<span class="tv-muted">红色=已过期 · 琥珀=提醒期内 · 绿色=正常</span><span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="lgExpAdd">+ 新增到期提醒</button></div>'
 +'<div id="lgExpList" style="overflow-x:auto"></div></div>'
 +'<div data-lpanel="aliases" hidden>'
 +'<div class="tv-wb-bar">'
 +'<input class="tv-input" id="lgAliasSearch" placeholder="搜索简称或标准全称" style="min-width:150px;max-width:200px">'
 +'<input class="tv-input" id="lgAliasName" placeholder="客户简称（如 云帆贸易）" style="width:140px">'
 +'<input class="tv-input" id="lgAliasCanonical" placeholder="标准名称" style="min-width:150px;flex:1">'
 +'<select class="tv-select" id="lgAliasType"><option value="customer">客户</option><option value="internal_entity">内部主体</option></select>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="lgAliasAdd">+ 添加别名</button></div>'
 +'<div style="overflow-x:auto"><table class="tv-table tv-table-dense"><thead><tr>'
 +'<th class="tv-sticky-col">客户简称</th><th>标准名称</th><th>类型</th><th>添加人</th><th>操作</th></tr></thead>'
 +'<tbody id="lgAliasBody"></tbody></table></div></div>'
 +'</div>'
 +'<div class="tv-wb-sheets" id="lgTabs">'
 +'<button type="button" class="tv-wb-tab active" data-ltab="quotes">客户报价</button>'
 +'<button type="button" class="tv-wb-tab" data-ltab="custom">自定义分类台账</button>'
 +'<button type="button" class="tv-wb-tab" data-ltab="exp">人员与资质到期</button>'
 +'<button type="button" class="tv-wb-tab" data-ltab="aliases">客户别名库</button></div></div>';

/* ---------- 子标签切换 ---------- */
function lgSwitchTab(name){
  lgState.tab=name||'quotes';
  $$('#lgTabs .tv-wb-tab').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-ltab')===lgState.tab)});
  $$('[data-lpanel]').forEach(function(p){
    var on=p.getAttribute('data-lpanel')===lgState.tab;
    if(on)p.removeAttribute('hidden');else p.setAttribute('hidden','hidden');
  });
  if(lgState.tab==='quotes')lgLoadQuotes();
  else if(lgState.tab==='custom')lgLoadCustom();
  else if(lgState.tab==='exp')lgLoadExps();
  else lgLoadAliases();
}

/* ---------- 客户报价 ---------- */
function fit(txt,opts){return TV.fitTextHtml?TV.fitTextHtml(txt,opts||{}):esc(txt||'-')}
function lgQuoteRowHtml(q){
  if(Number(lgState.quoteEditId)===Number(q.id))return lgQuoteEditRowHtml(q);
  var items=Array.isArray(q.line_items)?q.line_items:[];
  var extra=q.extra_fields&&typeof q.extra_fields==='object'?Object.keys(q.extra_fields):[];
  var meta=(q.category?('<span class="tv-badge">'+esc(q.category)+'</span> '):'')
    +(items.length?('<span class="tv-badge blue">'+items.length+' 项明细</span> '):'')
    +(extra.length?('<span class="tv-badge">'+extra.length+' 项扩展</span>'):'');
  return '<tr><td class="tv-sticky-col">'+fit(q.customer_name,{bold:true,maxW:210})+'</td><td>'+fit(q.project_or_product,{maxW:230})+'</td>'
    +'<td class="num">'+money(q.amount)+'</td><td class="num">'+esc(q.quoted_date||'')+'</td>'
    +'<td>'+(meta||esc(q.tax_note||'-'))+'</td><td>'+fit(q.note,{maxW:200,muted:true})+'</td>'
    +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-quote-detail="'+esc(q.id)+'">明细/编辑</button> '
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-quote-edit="'+esc(q.id)+'">改行</button></td></tr>';
}
function lgRenderQuotes(){
  lgRefreshKpis();
  var hd=$('#lgQuoteHead'),body=$('#lgQuoteBody');if(!body)return;
  var tk='lg_q',spec={cust:{type:'text',get:function(q){return q.customer_name||''}},proj:{type:'text',get:function(q){return q.project_or_product||''}},amt:{type:'num',get:function(q){return Number(q.amount||0)}},date:{type:'date',get:function(q){return q.quoted_date||''}}};
  var rows=TV.tableSort?TV.tableSort.sort(lgState.quotes||[],tk,spec,'date','desc'):(lgState.quotes||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  if(hd)hd.innerHTML='<tr>'+th('cust','客户','tv-sticky-col')+th('proj','项目 / 产品')+th('amt','金额','num')+th('date','日期','num','desc')+'<th>明细 / 分类</th><th>备注</th><th>操作</th></tr>';
  if(!rows.length){body.innerHTML='<tr><td colspan="7" class="tv-muted">还没有报价记录。点「+ 新增报价」或在首页用一句话记录报价。</td></tr>';return}
  body.innerHTML=rows.map(lgQuoteRowHtml).join('');
}
async function lgLoadQuotes(){
  var body=$('#lgQuoteBody');if(!body)return;
  var s=$('#lgQuoteSearch')?String($('#lgQuoteSearch').value||'').trim():'';
  try{
    var rows=(await TV.api('GET','/api/quotes'+(s?('?search='+encodeURIComponent(s)):'')))||[];
    lgState.quotes=rows;
    lgRenderQuotes();
  }catch(e){body.innerHTML='<tr><td colspan="7" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>'}
}
function lgQuoteModal(existing){
  var q=existing||{};
  var isEdit=Boolean(q.id);
  var flex=TV.flexEditor;
  var fObj={category:q.category||'',line_items:q.line_items||[],extra_fields:q.extra_fields||{},note:q.note||''};
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">客户名称</span><input class="tv-input" data-f="customer_name" value="'+esc(q.customer_name||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">项目 / 产品</span><input class="tv-input" data-f="project_or_product" value="'+esc(q.project_or_product||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">报价金额</span><input class="tv-input" data-f="amount" value="'+esc(q.amount!=null?q.amount:'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">报价日期</span><input class="tv-input" data-f="quoted_date" type="date" value="'+esc(q.quoted_date||today())+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">税率说明</span><input class="tv-input" data-f="tax_note" value="'+esc(q.tax_note||'')+'" placeholder="如 1% 普票 / 13% 专票"></label>'
   +'<label class="tv-row"><span class="tv-muted">负责人</span><input class="tv-input" data-f="owner_name" value="'+esc(q.owner_name||'')+'"></label>'
   +'</div>'+(flex?flex.sectionHtml(fObj,'quote'):'')
   +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="lgQuoteSave">保存报价</button></div>';
  var content=TV.modal(isEdit?'编辑报价明细':'新增报价',html);
  if(!content)return;
  if(flex)flex.wire(content);
  var btn=content.querySelector('#lgQuoteSave');
  if(!btn)return;
  btn.onclick=function(){
    var f={};
    $$('[data-f]',content).forEach(function(inp){f[inp.getAttribute('data-f')]=String(inp.value||'').trim()});
    if(flex){var fx=flex.collect(content);f.line_items=fx.line_items;f.extra_fields=fx.extra_fields}
    if(!f.customer_name||!f.project_or_product||!f.amount){TV.toast('请填写客户、项目与金额','warn');return}
    f.amount=Number(String(f.amount).replace(/[,，\s¥￥元]/g,''));
    if(!isFinite(f.amount)){TV.toast('报价金额请填写数字','warn');return}
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/quotes/'+q.id,f):TV.api('POST','/api/quotes',f);
    req.then(function(){TV.toast('报价已保存','ok');TV.closeModal();lgLoadQuotes()})
      .catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}

/* ---------- 人员与资质到期 ---------- */
function lgExpTone(x){
  var st=x.status||'active';
  if(st!=='active')return {cls:'',badge:'',text:st==='renewed'?'已续期':'已归档'};
  var days=Number(x.days_left);
  if(!isFinite(days))days=9999;
  if(days<0)return {cls:'red',badge:'red',text:'已过期 '+Math.abs(days)+' 天'};
  var remind=Math.max(7,Number(x.remind_days)||30);
  if(days<=remind)return {cls:'amber',badge:'amber',text:'还剩 '+days+' 天'};
  return {cls:'green',badge:'green',text:'还剩 '+days+' 天'};
}
function lgExpItemHtml(x){
  if(Number(lgState.expEditId)===Number(x.id))return '<tr class="tv-exp-edit-row"><td colspan="7">'+lgExpEditCardHtml(x)+'</td></tr>';
  var tone=lgExpTone(x);
  return '<tr><td class="tv-sticky-col">'+fit(x.target_name,{bold:true,maxW:220})+'</td>'
    +'<td><span class="tv-badge '+(tone.badge||'blue')+'">'+esc(x.category||'到期')+'</span></td>'
    +'<td class="num">'+esc(x.expire_date||'-')+'</td>'
    +'<td><span class="tv-badge '+(tone.badge||'')+'">'+esc(tone.text)+'</span></td>'
    +'<td>'+esc(x.owner_name||'-')+'</td>'
    +'<td class="num tv-muted">'+esc(x.last_reminded_date||'-')+'</td>'
    +'<td style="white-space:nowrap">'+((x.status||'active')==='active'?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-exp-renew="'+esc(x.id)+'">续期</button> ':'')
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-exp-edit="'+esc(x.id)+'">编辑</button></td></tr>';
}
function lgRenderExps(){
  lgRefreshKpis();var box=$('#lgExpList');if(!box)return;
  var tk='lg_e',spec={name:{type:'text',get:function(x){return x.target_name||''}},cat:{type:'text',get:function(x){return x.category||''}},date:{type:'date',get:function(x){return x.expire_date||''}},days:{type:'num',get:function(x){return x.days_left!=null?Number(x.days_left):null}}};
  var rows=TV.tableSort?TV.tableSort.sort(lgState.exps||[],tk,spec,'date','desc'):(lgState.exps||[]);
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th(tk,ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('name','人员 / 资质名称','tv-sticky-col')+th('cat','类别')+th('date','到期日期','num','desc')+th('days','状态 / 天数')+'<th>负责人</th><th class="num">上次提醒</th><th>操作</th></tr></thead><tbody>';
  if(!rows.length){box.innerHTML=h+'<tr><td colspan="7" class="tv-muted" style="text-align:center;padding:18px">还没有到期提醒。点「+ 新增到期提醒」登记。</td></tr></tbody></table>';return}
  box.innerHTML=h+rows.map(lgExpItemHtml).join('')+'</tbody></table>';
}
async function lgLoadExps(){
  var box=$('#lgExpList');if(!box)return;
  try{
    var rows=(await TV.api('GET','/api/expirations?include_expired=1&limit=300'))||[];
    lgState.exps=rows;
    lgRenderExps();
  }catch(e){box.innerHTML='<p class="tv-error">加载失败：'+esc(e.message||'')+'</p>'}
}
function lgExpModal(){
  var x={};
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">人员 / 资质名称</span><input class="tv-input" data-k="target_name" value=""></label>'
   +'<label class="tv-row"><span class="tv-muted">类别</span><input class="tv-input" data-k="category" value="人员证书"></label>'
   +'<label class="tv-row"><span class="tv-muted">到期日期</span><input class="tv-input" data-k="expire_date" type="date" value="'+today()+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">提前提醒天数</span><input class="tv-input" data-k="remind_days" value="30"></label>'
   +'<label class="tv-row"><span class="tv-muted">负责人</span><input class="tv-input" data-k="owner_name" value=""></label>'
   +'<label class="tv-row"><span class="tv-muted">备注</span><input class="tv-input" data-k="note" value=""></label>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="lgExpSave">保存</button></div>';
  var content=TV.modal('新增到期提醒',html);
  if(!content)return;
  var btn=content.querySelector('#lgExpSave');
  if(!btn)return;
  btn.onclick=function(){
    var f=lgCollect(content);
    if(!f.target_name||!f.expire_date){TV.toast('请填写名称与到期日期','warn');return}
    f.remind_days=Number(f.remind_days)||30;
    btn.disabled=true;
    TV.api('POST','/api/expirations',f).then(function(){TV.toast('到期提醒已保存','ok');TV.closeModal();lgLoadExps()})
      .catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function lgRenewModal(x){
  var html='<p class="tv-muted">为「'+esc(x.target_name||'')+'」填写新的到期日期，保存后会重新开始提醒。</p>'
   +'<label class="tv-row"><span class="tv-muted">新到期日期</span><input class="tv-input" id="lgRenewDate" type="date" value="'+esc(x.expire_date||today())+'"></label>'
   +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="lgRenewSave">确认续期</button></div>';
  var content=TV.modal('一键续期',html);
  if(!content)return;
  var btn=content.querySelector('#lgRenewSave');
  if(!btn)return;
  btn.onclick=function(){
    var inp=content.querySelector('#lgRenewDate');
    var date=inp?String(inp.value||'').trim():'';
    if(!date){TV.toast('请选择新的到期日期','warn');return}
    btn.disabled=true;
    TV.api('POST','/api/expirations/'+x.id+'/renew',{expire_date:date}).then(function(){
      TV.toast('已续期','ok');TV.closeModal();lgLoadExps();
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'续期失败','err')});
  };
}

function lgCollect(el){
  var out={};
  $$('[data-k]',el).forEach(function(inp){out[inp.getAttribute('data-k')]=String(inp.value||'').trim()});
  return out;
}

function lgRender(ro, presetTab){
  ro.innerHTML=LG_HTML;
  lgState.tab=presetTab||'quotes';
  var tabs=$('#lgTabs');
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-ltab]'):null;
    if(b)lgSwitchTab(b.getAttribute('data-ltab'));
  };
  var qs=$('#lgQuoteSearch');
  if(qs){var t=null;qs.addEventListener('input',function(){clearTimeout(t);t=setTimeout(lgLoadQuotes,300)})}
  var qa=$('#lgQuoteAdd');if(qa)qa.onclick=function(){lgQuoteModal()};
  var qh=$('#lgQuoteHead');if(qh)qh.onclick=function(ev){if(TV.tableSort)TV.tableSort.handleClick(ev,lgRenderQuotes)};
  var qb=$('#lgQuoteBody');
  if(qb)qb.onclick=function(ev){
    var t=ev.target;
    var saveBtn=t&&t.closest?t.closest('[data-quote-save]'):null;
    if(saveBtn){lgQuoteSaveRow(saveBtn);return}
    var cancelBtn=t&&t.closest?t.closest('[data-quote-cancel]'):null;
    if(cancelBtn){lgState.quoteEditId=0;lgRenderQuotes();return}
    var detailBtn=t&&t.closest?t.closest('[data-quote-detail]'):null;
    if(detailBtn){
      var did=Number(detailBtn.getAttribute('data-quote-detail'));
      var qrow=lgState.quotes.filter(function(x){return Number(x.id)===did})[0];
      if(qrow)lgQuoteModal(qrow);
      return;
    }
    var editBtn=t&&t.closest?t.closest('[data-quote-edit]'):null;
    if(!editBtn)return;
    lgState.quoteEditId=Number(editBtn.getAttribute('data-quote-edit'));
    lgRenderQuotes();
  };
  var ea=$('#lgExpAdd');
  if(ea)ea.onclick=function(){lgExpModal()};
  var el=$('#lgExpList');
  if(el)el.onclick=function(ev){
    var t=ev.target;if(TV.tableSort&&TV.tableSort.handleClick(ev,lgRenderExps))return;
    var expSave=t&&t.closest?t.closest('[data-exp-save]'):null;
    if(expSave){lgExpSaveRow(expSave);return}
    var expCancel=t&&t.closest?t.closest('[data-exp-cancel]'):null;
    if(expCancel){lgState.expEditId=0;lgRenderExps();return}
    var rn=t&&t.closest?t.closest('[data-exp-renew]'):null;
    if(rn){
      var rid=Number(rn.getAttribute('data-exp-renew'));
      var row=lgState.exps.filter(function(x){return Number(x.id)===rid})[0];
      if(row)lgRenewModal(row);
      return;
    }
    var ed=t&&t.closest?t.closest('[data-exp-edit]'):null;
    if(ed){
      lgState.expEditId=Number(ed.getAttribute('data-exp-edit'));
      lgRenderExps();
    }
  };
  lgWireCustom();
  lgWireAliases();
  lgSwitchTab(lgState.tab);
}

`

const ledgerBootJs = String.raw`
TV.registerView('ledger',{render:function(root){
  var preset=TV.ledgerFocus||'quotes';
  TV.ledgerFocus=null;
  lgRender(root,preset);
}});
`

export const ledgerViewJs = [ledgerCoreJs, ledgerCustomJs, ledgerInlineEditJs, ledgerAliasesJs, ledgerBootJs, '\n})();\n'].join('\n')
