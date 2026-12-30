/**
 * 设计部附 2：设计委外人员查询 & 项目技术问题查询。
 */
export const deptDesignKbJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function canW(dept){if(TV.can&&TV.can('is_admin'))return true;var r=String((dept&&dept.role)||'');return r==='write'||r==='lead'}
function pvBtn(ref,label){
  var ok=TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(ref):/^(nas:|blob:|output:)/.test(String(ref||'').trim());
  if(!ok)return '<span class="tv-muted">-</span>';
  return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(ref)+'" data-preview-title="'+esc(label||'附件预览')+'">'+esc(label||'预览')+'</button>';
}
function pick(dept,cb){if(TV.designPickNas)TV.designPickNas(dept,cb)}
var DISCS=['综合','建筑','结构','机电','给排水','暖通','消防','幕墙','景观'];

/* ---------- 3. 设计委外人员查询 ---------- */
function vendorModal(dept,existing,onDone){
  var isEdit=Boolean(existing&&existing.id),r=existing||{rating:0};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">姓名 / 团队</span><input class="tv-input" data-dv="name" value="'+esc(r.name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">擅长专业</span><input class="tv-input" data-dv="specialties" value="'+esc(r.specialties||'')+'" placeholder="如 结构/幕墙"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">报价参考</span><input class="tv-input" data-dv="quote_ref" value="'+esc(r.quote_ref||'')+'" placeholder="如 35元/㎡"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">历史合作评分（0-5）</span><input class="tv-input" type="number" min="0" max="5" step="0.5" data-dv="rating" value="'+esc(String(r.rating||0))+'"></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">联系方式</span><input class="tv-input" data-dv="contact" value="'+esc(r.contact||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">资质 / 作品集附件（NAS）</span><div class="tv-row"><input class="tv-input" data-dv="portfolio_ref" style="flex:1" value="'+esc(r.portfolio_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dvPickP">选文件</button></div></div>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">历史合同附件（NAS）</span><div class="tv-row"><input class="tv-input" data-dv="contract_ref" style="flex:1" value="'+esc(r.contract_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dvPickC">选文件</button></div></div>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">备注</span><input class="tv-input" data-dv="note" value="'+esc(r.note||'')+'"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="dvSave">保存名录</button></div>';
  var c=TV.modal(isEdit?'编辑委外人员':'新增委外人员',html);if(!c)return;
  var pp=c.querySelector('#dvPickP');if(pp)pp.onclick=function(){pick(dept,function(ref){var el=c.querySelector('[data-dv="portfolio_ref"]');if(el)el.value=ref})};
  var pc=c.querySelector('#dvPickC');if(pc)pc.onclick=function(){pick(dept,function(ref){var el=c.querySelector('[data-dv="contract_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#dvSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-dv]',c).forEach(function(el){f[el.getAttribute('data-dv')]=String(el.value||'').trim()});
    if(!f.name){TV.toast('请填写姓名或团队名称','warn');return}
    f.rating=Number(f.rating||0);btn.disabled=true;
    TV.api(isEdit?'PUT':'POST','/api/departments/'+dept.id+'/design-vendors'+(isEdit?('/'+existing.id):''),f)
      .then(function(){TV.toast('已保存','ok');TV.closeModal();onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function vendorsPanel(container,dept){
  var writable=canW(dept),rows=[];
  container.innerHTML='<div class="tv-kb-bar">'
    +'<input class="tv-input" id="dvQ" placeholder="搜索姓名/团队、擅长专业、联系方式…" style="min-width:200px;flex:1;max-width:320px">'
    +'<span style="flex:1"></span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dvAdd">+ 新增委外</button>':'')
    +'</div><div id="dvBox" style="overflow-x:auto"></div>';
  function renderTable(){
    var sRows=TV.tableSort?TV.tableSort.sort(rows,'dk_v',{name:{type:'text',get:function(r){return r.name||''}},spec:{type:'text',get:function(r){return r.specialties||''}},rating:{type:'num',get:function(r){return Number(r.rating||0)}},_latest:{type:'date',get:function(r){return r.updated_at||r.created_at||''}}},'_latest','desc'):rows;
    var th=function(ck,lb,cls){return TV.tableSort?TV.tableSort.th('dk_v',ck,lb,cls):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
    var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('name','姓名 / 团队','tv-sticky-col')+th('spec','擅长专业')+'<th>报价参考</th>'+th('rating','评分','num')+'<th>联系方式</th><th>附件</th>'+(writable?'<th>操作</th>':'')+'</tr></thead><tbody>';
    if(!sRows.length)h+='<tr><td colspan="'+(writable?7:6)+'" class="tv-muted" style="text-align:center;padding:16px">暂无委外人员名录。</td></tr>';
    sRows.forEach(function(r){
      h+='<tr><td class="tv-sticky-col"><b>'+esc(r.name)+'</b></td><td>'+esc(r.specialties||'-')+'</td><td>'+esc(r.quote_ref||'-')+'</td>'
        +'<td class="num"><span class="tv-badge '+(Number(r.rating)>=4?'green':'blue')+'">'+Number(r.rating||0).toFixed(1)+' 分</span></td>'
        +'<td>'+esc(r.contact||'-')+'</td>'
        +'<td style="white-space:nowrap">'+pvBtn(r.portfolio_ref,'作品集')+' '+pvBtn(r.contract_ref,'合同')+'</td>'
        +(writable?'<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-dv-ed="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-dv-del="'+esc(r.id)+'">删除</button></td>':'')+'</tr>';
    });
    $('#dvBox',container).innerHTML=h+'</tbody></table>';
  }
  async function load(){
    var q=$('#dvQ',container)?$('#dvQ',container).value.trim():'';
    try{rows=(await TV.api('GET','/api/departments/'+dept.id+'/design-vendors'+(q?('?search='+encodeURIComponent(q)):'')))||[]}
    catch(e){$('#dvBox',container).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    renderTable();
  }
  var t=null;var qi=$('#dvQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(load,220)};
  var add=$('#dvAdd',container);if(add)add.onclick=function(){vendorModal(dept,null,load)};
  container.onclick=function(ev){
    if(TV.tableSort&&TV.tableSort.handleClick(ev,renderTable))return;
    var ed=ev.target&&ev.target.closest?ev.target.closest('[data-dv-ed]'):null;
    if(ed){var r=rows.filter(function(x){return Number(x.id)===Number(ed.getAttribute('data-dv-ed'))})[0];if(r)vendorModal(dept,r,load);return}
    var dl=ev.target&&ev.target.closest?ev.target.closest('[data-dv-del]'):null;
    if(dl)TV.confirmDialog('删除委外人员','确定删除该条委外名录吗？').then(function(yes){if(!yes)return;TV.api('DELETE','/api/departments/'+dept.id+'/design-vendors/'+dl.getAttribute('data-dv-del')).then(function(){TV.toast('已删除','ok');load()}).catch(function(e){TV.toast(e.message||'删除失败','err')})});
  };
  load();
}

/* ---------- 4. 项目技术问题查询 ---------- */
function issueModal(dept,existing,onDone){
  var isEdit=Boolean(existing&&existing.id),r=existing||{discipline:'综合'};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">所属专业</span><select class="tv-select" data-di="discipline">'+DISCS.map(function(d){return '<option value="'+d+'"'+(r.discipline===d?' selected':'')+'>'+d+'</option>'}).join('')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">关联项目</span><input class="tv-input" data-di="project_name" value="'+esc(r.project_name||'')+'"></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">问题现象</span><textarea class="tv-textarea" rows="3" data-di="symptom">'+esc(r.symptom||'')+'</textarea></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">审图意见 / 解决方案</span><textarea class="tv-textarea" rows="3" data-di="solution">'+esc(r.solution||'')+'</textarea></label>'
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">关键词标签（英文逗号分隔）</span><input class="tv-input" data-di="tags" value="'+esc(r.tags||'')+'" placeholder="如 消防疏散,防排烟"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">节点详图 / 修改前图（NAS）</span><div class="tv-row"><input class="tv-input" data-di="detail_ref" style="flex:1" value="'+esc(r.detail_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="diPickD">选文件</button></div></div>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">修改后对比图（NAS）</span><div class="tv-row"><input class="tv-input" data-di="compare_ref" style="flex:1" value="'+esc(r.compare_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="diPickC">选文件</button></div></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="diSave">保存问题</button></div>';
  var c=TV.modal(isEdit?'编辑技术问题':'新增技术问题',html);if(!c)return;
  var pd=c.querySelector('#diPickD');if(pd)pd.onclick=function(){pick(dept,function(ref){var el=c.querySelector('[data-di="detail_ref"]');if(el)el.value=ref})};
  var pc=c.querySelector('#diPickC');if(pc)pc.onclick=function(){pick(dept,function(ref){var el=c.querySelector('[data-di="compare_ref"]');if(el)el.value=ref})};
  var btn=c.querySelector('#diSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-di]',c).forEach(function(el){f[el.getAttribute('data-di')]=String(el.value||'').trim()});
    if(!f.symptom){TV.toast('请填写问题现象','warn');return}
    btn.disabled=true;
    TV.api(isEdit?'PUT':'POST','/api/departments/'+dept.id+'/design-issues'+(isEdit?('/'+existing.id):''),f)
      .then(function(){TV.toast('已保存','ok');TV.closeModal();onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function issuesPanel(container,dept){
  var writable=canW(dept),rows=[];
  container.innerHTML='<div class="tv-kb-bar">'
    +'<input class="tv-input" id="diQ" placeholder="搜索问题、审图意见、项目或标签…" style="min-width:190px;flex:1;max-width:300px">'
    +'<select class="tv-select" id="diDisc"><option value="">全部专业</option>'+DISCS.map(function(d){return '<option value="'+d+'">'+d+'</option>'}).join('')+'</select>'
    +'<span style="flex:1"></span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="diAdd">+ 记录问题</button>':'')
    +'</div><div id="diBox" class="tv-list"></div>';
  async function load(){
    var qs=[];
    var q=$('#diQ',container)?$('#diQ',container).value.trim():'';if(q)qs.push('search='+encodeURIComponent(q));
    var d=$('#diDisc',container)?$('#diDisc',container).value:'';if(d)qs.push('discipline='+encodeURIComponent(d));
    try{rows=(await TV.api('GET','/api/departments/'+dept.id+'/design-issues'+(qs.length?'?'+qs.join('&'):'')))||[]}
    catch(e){$('#diBox',container).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    if(!rows.length){$('#diBox',container).innerHTML='<div class="tv-card tv-muted">暂无技术问题记录。</div>';return}
    $('#diBox',container).innerHTML=rows.map(function(r){
      var tags=String(r.tags||'').split(/[,，]/).map(function(x){return x.trim()}).filter(Boolean);
      return '<div class="tv-issue-card">'
        +'<div class="tv-row" style="gap:6px"><span class="tv-badge blue">'+esc(r.discipline)+'</span>'
        +(r.project_name?'<b>'+esc(r.project_name)+'</b>':'')
        +tags.map(function(t){return '<span class="tv-badge">'+esc(t)+'</span>'}).join('')
        +'<span style="flex:1"></span>'
        +(r.detail_ref?pvBtn(r.detail_ref,'详图/改前'):'')
        +(r.compare_ref?pvBtn(r.compare_ref,'改后对比'):'')
        +(writable?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-di-ed="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-di-del="'+esc(r.id)+'">删除</button>':'')
        +'</div><div><b>问题：</b>'+esc(r.symptom)+'</div>'
        +(r.solution?'<div class="tv-muted" style="color:var(--text)"><b>解决：</b>'+esc(r.solution)+'</div>':'')
        +'</div>';
    }).join('');
  }
  var t=null;var qi=$('#diQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(load,220)};
  var dd=$('#diDisc',container);if(dd)dd.onchange=load;
  var add=$('#diAdd',container);if(add)add.onclick=function(){issueModal(dept,null,load)};
  container.onclick=function(ev){
    var ed=ev.target&&ev.target.closest?ev.target.closest('[data-di-ed]'):null;
    if(ed){var r=rows.filter(function(x){return Number(x.id)===Number(ed.getAttribute('data-di-ed'))})[0];if(r)issueModal(dept,r,load);return}
    var dl=ev.target&&ev.target.closest?ev.target.closest('[data-di-del]'):null;
    if(dl)TV.confirmDialog('删除问题','确定删除该条技术问题吗？').then(function(yes){if(!yes)return;TV.api('DELETE','/api/departments/'+dept.id+'/design-issues/'+dl.getAttribute('data-di-del')).then(function(){TV.toast('已删除','ok');load()}).catch(function(e){TV.toast(e.message||'删除失败','err')})});
  };
  load();
}
TV.deptDesignKb={vendorsPanel:vendorsPanel,issuesPanel:issuesPanel};
})();
`
