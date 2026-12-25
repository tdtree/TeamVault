/**
 * 首页与台账共用的灵活草稿/记录扩展编辑器：
 * 明细项次（自由增减 + 按明细合计填入金额）、自定义项次（任意键值自由增减）、重要备注、查看聊天原文。
 */
export const homeDraftItemsJs = String.raw`
function hmLineItemRowHtml(it){
  var o=it||{};
  return '<div class="tv-li-row" data-li-row="1">'
    +'<input class="tv-input" data-li="name" placeholder="项次名称（如 效果图）" value="'+esc(o.name||'')+'">'
    +'<input class="tv-input tv-li-sm" data-li="qty" placeholder="数量" value="'+esc(o.qty!=null?o.qty:'')+'">'
    +'<input class="tv-input tv-li-sm" data-li="unit" placeholder="单位" value="'+esc(o.unit||'')+'">'
    +'<input class="tv-input tv-li-sm" data-li="unit_price" placeholder="单价" value="'+esc(o.unit_price!=null?o.unit_price:'')+'">'
    +'<input class="tv-input tv-li-sm" data-li="amount" placeholder="小计" value="'+esc(o.amount!=null?o.amount:'')+'">'
    +'<input class="tv-input" data-li="spec" placeholder="专业/说明" value="'+esc(o.spec||'')+'">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-li-del="1" title="删除此项">×</button></div>';
}
function hmExtraRowHtml(k,v){
  return '<div class="tv-kv-row" data-kv-row="1">'
    +'<input class="tv-input" data-kv="k" placeholder="项次名（如 工期/专业）" value="'+esc(k||'')+'">'
    +'<input class="tv-input" data-kv="v" placeholder="内容" value="'+esc(v||'')+'">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-kv-del="1" title="删除此项">×</button></div>';
}
function hmFlexSectionHtml(fields,type){
  var f=fields||{};
  var items=Array.isArray(f.line_items)?f.line_items:[];
  var extra=(f.extra_fields&&typeof f.extra_fields==='object'&&!Array.isArray(f.extra_fields))?f.extra_fields:{};
  var extraKeys=Object.keys(extra);
  var showItems=(type==='quote'||type==='contract'||type==='invoice'||type==='custom'||items.length>0);
  var html='';
  if(type!=='custom'){
    html+='<label class="tv-row" style="margin:6px 0"><span class="tv-muted">业务分类</span>'
      +'<input class="tv-input" data-f="category" placeholder="如 外装设计 / 结构图审（可选，支持自由填写）" value="'+esc(f.category||'')+'" style="min-width:200px;flex:1"></label>';
  }
  if(showItems){
    html+='<div class="tv-flex-box"><div class="tv-row" style="justify-content:space-between;margin-bottom:4px">'
      +'<span class="tv-muted"><b>明细项次</b>（支持自由增减）</span>'
      +'<span class="tv-row" style="gap:6px">';
    if(type==='quote'||type==='contract'||type==='invoice'||type==='custom'){
      html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-li-sum="1">按明细合计填入金额</button>';
    }
    html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-li-add="1">+ 添加明细项</button></span></div>'
      +'<div data-li-list="1" class="tv-list" style="gap:4px">'
      +items.map(hmLineItemRowHtml).join('')+'</div></div>';
  }
  html+='<div class="tv-flex-box"><div class="tv-row" style="justify-content:space-between;margin-bottom:4px">'
    +'<span class="tv-muted"><b>其他自定义项次</b>（任意键值对）</span>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-kv-add="1">+ 添加项次</button></div>'
    +'<div data-kv-list="1" class="tv-list" style="gap:4px">'
    +extraKeys.map(function(k){return hmExtraRowHtml(k,extra[k])}).join('')+'</div></div>';
  html+='<label style="display:flex;flex-direction:column;gap:4px;margin:8px 0">'
    +'<span class="tv-muted"><b>备注</b>（重要补充与不好归类的信息都放这里）</span>'
    +'<textarea class="tv-textarea" data-f="note" rows="2" placeholder="记录特殊约定、专业归属、交付要求等重要信息…">'+esc(f.note||'')+'</textarea></label>';
  return html;
}
function hmCollectFlex(el){
  var lineItems=[];
  $$('[data-li-row]',el).forEach(function(row){
    var name=String(($('[data-li="name"]',row)||{}).value||'').trim();
    var spec=String(($('[data-li="spec"]',row)||{}).value||'').trim();
    if(!name&&!spec)return;
    var obj={name:name||spec.slice(0,24)};
    var qty=String(($('[data-li="qty"]',row)||{}).value||'').trim();
    var unit=String(($('[data-li="unit"]',row)||{}).value||'').trim();
    var up=String(($('[data-li="unit_price"]',row)||{}).value||'').trim();
    var amt=String(($('[data-li="amount"]',row)||{}).value||'').trim();
    if(qty!=='')obj.qty=Number(qty.replace(/[,，\s]/g,''))||qty;
    if(unit)obj.unit=unit;
    if(up!=='')obj.unit_price=Number(up.replace(/[,，\s¥￥元]/g,''))||up;
    if(amt!=='')obj.amount=Number(amt.replace(/[,，\s¥￥元]/g,''))||amt;
    if(spec)obj.spec=spec;
    lineItems.push(obj);
  });
  var extra={};
  $$('[data-kv-row]',el).forEach(function(row){
    var k=String(($('[data-kv="k"]',row)||{}).value||'').trim();
    var v=String(($('[data-kv="v"]',row)||{}).value||'').trim();
    if(k&&v)extra[k]=v;
  });
  return {line_items:lineItems,extra_fields:extra};
}
function hmWireFlex(el){
  el.addEventListener('click',function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(t.closest('[data-li-add]')){
      var list=$('[data-li-list]',el);
      if(list){var tmp=document.createElement('div');tmp.innerHTML=hmLineItemRowHtml({});list.appendChild(tmp.firstChild)}
      return;
    }
    var liDel=t.closest('[data-li-del]');
    if(liDel){var row=liDel.closest('[data-li-row]');if(row&&row.parentNode)row.parentNode.removeChild(row);return}
    if(t.closest('[data-li-sum]')){
      var sum=0;var found=0;
      $$('[data-li-row]',el).forEach(function(r){
        var aRaw=String(($('[data-li="amount"]',r)||{}).value||'').replace(/[,，\s¥￥元]/g,'');
        var qRaw=String(($('[data-li="qty"]',r)||{}).value||'').replace(/[,，\s]/g,'');
        var uRaw=String(($('[data-li="unit_price"]',r)||{}).value||'').replace(/[,，\s¥￥元]/g,'');
        var n=aRaw!==''?Number(aRaw):(qRaw!==''&&uRaw!==''?Number(qRaw)*Number(uRaw):NaN);
        if(isFinite(n)&&n>=0){sum+=n;found++}
      });
      if(!found){TV.toast('请先在明细项次中填写小计或数量×单价','warn');return}
      var target=$('[data-f="amount"]',el)||$('[data-f="total_amount"]',el);
      if(target){target.value=String(Math.round(sum*100)/100);target.style.borderColor='';TV.toast('已按明细合计填入：¥'+(Math.round(sum*100)/100),'ok')}
      return;
    }
    if(t.closest('[data-kv-add]')){
      var kvList=$('[data-kv-list]',el);
      if(kvList){var tmp2=document.createElement('div');tmp2.innerHTML=hmExtraRowHtml('','');kvList.appendChild(tmp2.firstChild)}
      return;
    }
    var kvDel=t.closest('[data-kv-del]');
    if(kvDel){var krow=kvDel.closest('[data-kv-row]');if(krow&&krow.parentNode)krow.parentNode.removeChild(krow)}
  });
}
function hmShowChatRawModal(draft){
  var ref=String((draft&&draft.source_ref)||'');
  var raws=Array.isArray(draft&&draft.raw_inputs)?draft.raw_inputs:[];
  if(raws.length){
    TV.modal('原始对话内容','<div class="tv-list">'+raws.map(function(t){return '<div class="tv-card" style="white-space:pre-wrap;background:var(--surface-2)">'+esc(t)+'</div>'}).join('')+'</div>');
    return;
  }
  var m=/^chat:(\d+)/.exec(ref);
  if(!m){TV.toast('暂无原始对话内容','warn');return}
  TV.api('GET','/api/chat/sessions/'+m[1]+'/messages').then(function(rows){
    var users=(rows||[]).filter(function(r){return r&&r.role==='user'});
    var html=users.length?users.slice(-6).map(function(u){return '<div class="tv-card" style="white-space:pre-wrap;background:var(--surface-2)">'+esc(u.content||'')+'</div>'}).join(''):'<p class="tv-muted">暂无原始消息。</p>';
    TV.modal('原始对话记录','<div class="tv-list">'+html+'</div>');
  }).catch(function(e){TV.toast((e&&e.message)||'读取原始对话失败','err')});
}
window.TV=window.TV||{};
window.TV.flexEditor={sectionHtml:hmFlexSectionHtml,collect:hmCollectFlex,wire:hmWireFlex};
`
