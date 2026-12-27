/**
 * 台账附：动态自定义业务分类台账（支持查看/新建 AI 自动创建或人工新建的分类、
 * 自由增减明细项次与自定义扩展项次、多行备注）。
 */
export const ledgerCustomJs = String.raw`
var lgCatState={cats:[],records:[],activeCode:''};
function lgCustomHtml(){
  return '<div class="tv-row" style="gap:8px;align-items:center;flex-wrap:wrap">'
    +'<input class="tv-input" id="lgCustomSearch" placeholder="搜索标题、对方、明细或备注…" style="flex:1;min-width:180px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="lgCatAdd">+ 新建分类</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="lgCustomAdd">+ 新增记录</button></div>'
    +'<div class="tv-row" id="lgCatChips" style="gap:6px;flex-wrap:wrap;margin-top:8px"></div>'
    +'<div style="overflow-x:auto;margin-top:8px"><table class="tv-table"><thead><tr>'
    +'<th>分类</th><th>标题</th><th>对方</th><th>金额</th><th>日期</th><th>明细 / 扩展</th><th>备注</th><th>操作</th></tr></thead>'
    +'<tbody id="lgCustomBody"></tbody></table></div>';
}
async function lgLoadCustom(){
  var body=$('#lgCustomBody');if(!body)return;
  try{
    lgCatState.cats=(await TV.api('GET','/api/custom-categories'))||[];
    var kw=$('#lgCustomSearch')?String($('#lgCustomSearch').value||'').trim():'';
    var q=[];
    if(lgCatState.activeCode)q.push('category_code='+encodeURIComponent(lgCatState.activeCode));
    if(kw)q.push('search='+encodeURIComponent(kw));
    lgCatState.records=(await TV.api('GET','/api/custom-records'+(q.length?('?'+q.join('&')):'')))||[];
    lgRenderCustom();
  }catch(e){body.innerHTML='<tr><td colspan="8" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>'}
}
function lgRefreshKpis(){
  var q=lgState.quotes||[],sum=0;
  q.forEach(function(r){sum+=Number(r.amount||0)});
  var e=lgState.exps||[],red=0,amb=0;
  e.forEach(function(x){
    if((x.status||'active')!=='active')return;
    var d=Number(x.days_left);if(!isFinite(d))return;
    var rm=Math.max(7,Number(x.remind_days)||30);
    if(d<0)red++;else if(d<=rm)amb++;
  });
  var set=function(id,v){var el=$(id);if(el)el.textContent=v};
  set('#lgKQuoteCnt',String(q.length));
  set('#lgKQuoteSum',money(sum));
  set('#lgKCustomCnt',String(lgCatState.records?lgCatState.records.length:0));
  set('#lgKExpRed',String(red));
  set('#lgKExpAmber',String(amb));
  set('#lgKAliasCnt',String((lgState.aliasList||[]).length));
}
function lgRenderCustom(){
  lgRefreshKpis();
  var chips=$('#lgCatChips');
  if(chips){
    var html='<button type="button" class="tv-chip'+(!lgCatState.activeCode?' active':'')+'" data-cat-code="">全部分类</button>';
    lgCatState.cats.forEach(function(c){
      var on=c.code===lgCatState.activeCode;
      html+='<button type="button" class="tv-chip'+(on?' active':'')+'" data-cat-code="'+esc(c.code)+'">'
        +esc(c.name)+(c.auto_created?' · 自动':'')+' ('+esc(String(c.record_count||0))+')</button>';
    });
    chips.innerHTML=html;
  }
  var body=$('#lgCustomBody');if(!body)return;
  var rows=lgCatState.records||[];
  if(!rows.length){
    body.innerHTML='<tr><td colspan="8" class="tv-muted">还没有动态分类记录。直接在首页聊天录入非标准单据（如保证金/报销/借用），AI 会自动归类或建类；也可点「+ 新增记录」。</td></tr>';
    return;
  }
  body.innerHTML=rows.map(function(r){
    var liCnt=Array.isArray(r.line_items)?r.line_items.length:0;
    var kvCnt=r.fields&&typeof r.fields==='object'?Object.keys(r.fields).length:0;
    var meta=(liCnt?('<span class="tv-badge blue">'+liCnt+' 项明细</span> '):'')+(kvCnt?('<span class="tv-badge">'+kvCnt+' 项扩展</span>'):'');
    return '<tr><td><span class="tv-badge">'+esc(r.category_name||r.category_code)+'</span></td>'
      +'<td><b>'+esc(r.title||'')+'</b></td><td>'+esc(r.counterparty||'-')+'</td>'
      +'<td class="num">'+(r.amount!=null?money(r.amount):'-')+'</td><td>'+esc(r.record_date||'-')+'</td>'
      +'<td>'+(meta||'-')+'</td><td style="max-width:220px">'+esc(r.note||'-')+'</td>'
      +'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-cr-edit="'+esc(r.id)+'">查看/编辑</button> '
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-cr-del="'+esc(r.id)+'">删除</button></td></tr>';
  }).join('');
}
function lgCatModal(){
  var html='<div class="tv-grid" style="gap:8px">'
    +'<label class="tv-row"><span class="tv-muted">分类名称</span><input class="tv-input" id="lgNewCatName" placeholder="如 投标保证金 / 车辆维修 / 印章借用" style="flex:1"></label>'
    +'<label class="tv-row"><span class="tv-muted">分类说明</span><input class="tv-input" id="lgNewCatDesc" placeholder="可选" style="flex:1"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="lgNewCatSave">保存分类</button></div>';
  var content=TV.modal('新建业务分类',html);if(!content)return;
  var btn=content.querySelector('#lgNewCatSave');if(!btn)return;
  btn.onclick=function(){
    var name=String((content.querySelector('#lgNewCatName')||{}).value||'').trim();
    var desc=String((content.querySelector('#lgNewCatDesc')||{}).value||'').trim();
    if(!name){TV.toast('请填写分类名称','warn');return}
    btn.disabled=true;
    TV.api('POST','/api/custom-categories',{name:name,description:desc}).then(function(){
      TV.toast('分类已创建','ok');TV.closeModal();lgLoadCustom();
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'创建失败','err')});
  };
}
function lgCustomRecordModal(rec){
  var r=rec||{};
  var isEdit=Boolean(r.id);
  var flex=TV.flexEditor;
  var fObj={line_items:r.line_items||[],extra_fields:r.fields||{},note:r.note||''};
  var html='<div class="tv-grid" style="gap:8px">'
    +'<label class="tv-row"><span class="tv-muted">分类名称</span><input class="tv-input" data-f="category_name" placeholder="输入已有或新分类名（自动创建）" value="'+esc(r.category_name||'')+'"'+(isEdit?' disabled':'')+' style="flex:1"></label>'
    +'<label class="tv-row"><span class="tv-muted">标题</span><input class="tv-input" data-f="title" value="'+esc(r.title||'')+'" style="flex:1"></label>'
    +'<label class="tv-row"><span class="tv-muted">对方单位/人</span><input class="tv-input" data-f="counterparty" value="'+esc(r.counterparty||'')+'" style="flex:1"></label>'
    +'<label class="tv-row"><span class="tv-muted">金额（可选）</span><input class="tv-input" data-f="amount" value="'+esc(r.amount!=null?r.amount:'')+'"></label>'
    +'<label class="tv-row"><span class="tv-muted">日期（可选）</span><input class="tv-input" data-f="record_date" type="date" value="'+esc(r.record_date||today())+'"></label>'
    +'</div>'+(flex?flex.sectionHtml(fObj,'custom'):'')
    +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="lgCrSave">保存记录</button></div>';
  var content=TV.modal(isEdit?'编辑业务记录':'新增自定义业务记录',html);if(!content)return;
  if(flex)flex.wire(content);
  var btn=content.querySelector('#lgCrSave');if(!btn)return;
  btn.onclick=function(){
    var payload={};
    $$('[data-f]',content).forEach(function(inp){payload[inp.getAttribute('data-f')]=String(inp.value||'').trim()});
    if(flex){var fx=flex.collect(content);payload.line_items=fx.line_items;payload.fields=fx.extra_fields}
    if(!payload.title){TV.toast('请填写标题','warn');return}
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/custom-records/'+r.id,payload):TV.api('POST','/api/custom-records',payload);
    req.then(function(){TV.toast('已保存','ok');TV.closeModal();lgLoadCustom()})
      .catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function lgWireCustom(){
  var ks=$('#lgCustomSearch');
  if(ks){var t=null;ks.addEventListener('input',function(){clearTimeout(t);t=setTimeout(lgLoadCustom,300)})}
  var ca=$('#lgCatAdd');if(ca)ca.onclick=lgCatModal;
  var ra=$('#lgCustomAdd');if(ra)ra.onclick=function(){lgCustomRecordModal(null)};
  var chips=$('#lgCatChips');
  if(chips)chips.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-cat-code]'):null;
    if(!b)return;
    lgCatState.activeCode=b.getAttribute('data-cat-code')||'';
    lgLoadCustom();
  };
  var body=$('#lgCustomBody');
  if(body)body.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var ed=t.closest('[data-cr-edit]');
    if(ed){
      var eid=Number(ed.getAttribute('data-cr-edit'));
      var row=lgCatState.records.filter(function(x){return Number(x.id)===eid})[0];
      if(row)lgCustomRecordModal(row);
      return;
    }
    var del=t.closest('[data-cr-del]');
    if(del){
      var did=Number(del.getAttribute('data-cr-del'));
      TV.confirmDialog('删除记录','确定删除该条自定义记录吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/custom-records/'+did).then(function(){TV.toast('已删除','ok');lgLoadCustom()})
          .catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
}
`
