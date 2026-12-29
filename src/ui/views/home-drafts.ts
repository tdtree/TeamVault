/**
 * 首页附：待确认入账草稿卡片（可编辑字段 / 合同匹配下拉 / 记住客户简称 / 10 秒撤销）、
 * 部门记忆迭代建议 Diff 卡片（人工确认后才写入）与批量核对弹窗。
 * 本文件导出的 JS 片段被 home.ts 拼进同一个闭包，直接复用 home.ts 里的辅助函数。
 */
export const homeDraftsJs = String.raw`
var DRAFT_TYPE_LABEL={contract:'合同',invoice:'发票',payment:'实收款',quote:'报价',expiration:'到期提醒',deposit:'保证金',subcontract:'委外分包',project_track:'项目跟进',project_change:'项目变更',kb_doc:'知识文档',custom:'自定义业务'};
var DRAFT_FIELD_META={
  contract:[['customer_name','客户名称'],['project_name','项目名称'],['contract_no','合同编号'],['total_amount','合同总额'],['sign_date','签约日期'],['signing_entity','签约主体']],
  invoice:[['buyer_name','购买方'],['invoice_no','发票号'],['amount','开票金额'],['issue_date','开票日期'],['issuer_entity','开票方']],
  payment:[['payer_name','付款方'],['amount','收款金额'],['pay_date','收款日期'],['receiver_entity','收款主体']],
  quote:[['customer_name','客户名称'],['project_or_product','项目/产品'],['amount','报价金额'],['quoted_date','报价日期'],['tax_note','税率说明'],['owner_name','负责人']],
  expiration:[['target_name','人员/资质名称'],['category','类别'],['expire_date','到期日期'],['remind_days','提醒天数'],['owner_name','负责人']],
  deposit:[['project_name','项目名称'],['deposit_type','保证金类型'],['payee_name','收款单位'],['paid_amount','缴纳金额'],['paid_date','缴纳日期'],['expected_return_date','预计退回日期']],
  subcontract:[['project_name','所属项目'],['vendor_name','分包单位'],['specialty','专业内容'],['subcontract_amount','分包金额'],['paid_amount','已付金额'],['invoiced_amount','已收进项票']],
  project_track:[['project_name','项目名称'],['client_name','甲方名称'],['lead_owner','负责人'],['stage','当前阶段'],['progress_pct','进度%'],['overview','项目概况']],
  project_change:[['project_name','所属项目'],['change_no','变更批次'],['change_date','变更日期'],['initiator','提出方'],['change_summary','变更内容'],['impact_amount','造价增减']],
  kb_doc:[['title','文档标题'],['category','分类']],
  custom:[['custom_category_name','分类名称（可新创）'],['title','记录标题'],['counterparty','对方单位/联系人'],['amount','金额'],['record_date','日期']]
};
function hmOriginLabel(o){return o==='nas_auto'?'NAS 自动识别':(o==='upload'?'上传文件':'聊天录入')}

function hmFindContract(id,opts){
  var list=(opts&&opts.contracts)||[];
  for(var i=0;i<list.length;i++){if(Number(list[i].id)===Number(id))return list[i]}
  return null;
}
function hmContractOptions(selectedId,candidates,contracts){
  var seen={},ids=[],all=contracts||[];
  var cands=candidates||[];
  for(var i=0;i<cands.length;i++){
    var c=cands[i];if(!c)continue;
    var cid=Number(c.contract_id||c.id||0);
    if(cid>0&&!seen[cid]){seen[cid]=1;ids.push(cid)}
  }
  for(var j=0;j<all.length;j++){
    var r=all[j];if(!r||!r.id)continue;
    if(!seen[Number(r.id)]){seen[Number(r.id)]=1;ids.push(Number(r.id))}
  }
  var html='<option value="">不关联合同</option>';
  ids.forEach(function(id){
    var row=hmFindContract(id,{contracts:all});
    var label='';
    if(row){
      label='['+(row.contract_no||('#'+row.id))+'] '+(row.customer_name||'')+(row.project_name?(' · '+row.project_name):'')+(row.unpaid_amount!=null?('（待收 '+money(row.unpaid_amount)+'）'):'');
    }else{
      var c2=null;for(var k=0;k<cands.length;k++){var cc=cands[k];if(cc&&Number(cc.contract_id||cc.id)===id)c2=cc}
      label=(c2&&c2.contract_no)?('['+c2.contract_no+'] '+(c2.customer_name||'')):('合同 #'+id);
    }
    html+='<option value="'+esc(id)+'"'+(Number(id)===Number(selectedId)?' selected':'')+'>'+esc(label)+'</option>';
  });
  return html;
}

function hmDraftCardHtml(d,opts){
  opts=opts||{};
  var id=d.id||d.draft_id;
  var type=d.record_type||d.draft_type||'contract';
  var fields=d.fields||{};
  var status=d.status||'pending';
  var missing=Array.isArray(d.missing_fields)?d.missing_fields:[];
  var missingMap={};for(var mi=0;mi<missing.length;mi++)missingMap[missing[mi]]=1;
  var assumptions=Array.isArray(d.assumptions)?d.assumptions:[];
  var ds=d.draft_status||(missing.length?'draft_needs_info':'draft_ready');
  var html='<div class="tv-card tv-draft" data-draft-id="'+esc(id)+'">';
  html+='<div class="tv-row"><span class="tv-badge blue">'+esc(DRAFT_TYPE_LABEL[type]||type)+'</span>';
  html+='<span class="tv-badge '+(ds==='draft_ready'?'green':'amber')+'">'+(ds==='draft_ready'?'信息齐全':'待补充信息')+'</span>';
  html+='<b>'+esc(d.summary||'待确认记录')+'</b>';
  html+='<span class="tv-muted">'+esc(hmOriginLabel(d.source_origin))+(d.department?(' · '+esc(d.department)):'')+(d.confidence?(' · 把握度 '+Math.round(Number(d.confidence)*100)+'%'):'')+'</span></div>';
  if(assumptions.length)html+='<div class="tv-muted" style="margin-top:4px">默认补全：'+esc(assumptions.join('；'))+'</div>';
  if(missing.length)html+='<div class="tv-muted" style="margin-top:2px;color:var(--amber)">可直接回复补充缺失信息，或在下方填写后再确认入库。</div>';
  if(d.duplicate_warning)html+='<div class="tv-error">提示：'+esc(d.duplicate_warning)+'</div>';
  if(status!=='pending'){html+='<div class="tv-muted">该草稿已处理，无需再次确认。</div></div>';return html}
  html+='<div class="tv-grid tv-draft-fields">';
  (DRAFT_FIELD_META[type]||[]).forEach(function(m){
    var v=fields[m[0]];if(v==null)v='';
    var isMiss=Boolean(missingMap[m[0]]||(!String(v).trim()&&missingMap[m[0]]));
    html+='<label class="tv-row"><span class="tv-muted">'+esc(m[1])+(isMiss?' <span class="tv-badge amber">待补充</span>':'')+'</span>';
    html+='<input class="tv-input"'+(isMiss?' style="border-color:var(--amber)"':'')+' data-f="'+esc(m[0])+'" value="'+esc(v)+'"'+(isMiss?' placeholder="请填写'+esc(m[1])+'"':'')+'></label>';
  });
  html+='</div>';
  html+=hmFlexSectionHtml(fields,type);
  if(type==='invoice'||type==='payment'){
    var sel=d.suggested_contract_id||fields.contract_id||'';
    var matched=hmFindContract(sel,opts);
    var baseName=type==='invoice'?(fields.buyer_name||''):(fields.payer_name||'');
    var canonical=(matched&&matched.customer_name)||fields.customer_name||baseName||'';
    html+='<label class="tv-row"><span class="tv-muted">关联合同（自动匹配，可改选）</span><select class="tv-select" data-role="contract">'+hmContractOptions(sel,d.candidates,opts.contracts)+'</select></label>';
    html+='<label class="tv-row"><input type="checkbox" data-role="remember"> <span>记住该客户简称</span></label>';
    html+='<div class="tv-row"><input class="tv-input" data-role="alias-name" placeholder="客户简称（如 云帆贸易）" value="'+esc(baseName)+'"><input class="tv-input" data-role="alias-canonical" placeholder="标准客户全称" value="'+esc(canonical)+'"></div>';
  }
  if(d.source_ref){
    var isChat=String(d.source_ref).indexOf('chat:')===0;
    if(isChat)html+='<div class="tv-row tv-muted">来源：对话录入 <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-act="raw">查看原文</button></div>';
    else html+='<div class="tv-row tv-muted">来源：'+esc(hmSourceLabel(d.source_ref))+' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-act="preview">预览原件</button></div>';
  }
  html+='<div class="tv-row"><button type="button" class="tv-btn tv-btn-primary" data-act="confirm">确认入库</button><button type="button" class="tv-btn tv-btn-ghost" data-act="discard">丢弃</button></div>';
  html+='</div>';
  return html;
}

function hmSourceLabel(ref){
  var s=String(ref||'');
  if(s.indexOf('chat:')===0)return '对话录入';
  if(s.indexOf('upload:')===0)return '网页上传';
  if(s.indexOf('blo')===0)return '上传的原件附件';
  return s.length>60?(s.slice(0,58)+'…'):s;
}

function hmCollectDraftFields(el){
  var out={};
  $$('[data-f]',el).forEach(function(inp){out[inp.getAttribute('data-f')]=String(inp.value||'').trim()});
  var flex=hmCollectFlex(el);
  if(flex.line_items.length)out.line_items=flex.line_items;
  if(Object.keys(flex.extra_fields).length)out.extra_fields=flex.extra_fields;
  return out;
}

function hmShowUndo(draftId,onAfter){
  var old=$('#hmUndoBar');if(old&&old.parentNode)old.parentNode.removeChild(old);
  var bar=document.createElement('div');
  bar.id='hmUndoBar';
  bar.setAttribute('style','position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:9999;background:var(--text);color:var(--bg);padding:10px 14px;border-radius:10px;box-shadow:var(--shadow);display:flex;gap:10px;align-items:center');
  bar.innerHTML='<span>已确认入库，<b class="tv-num" id="hmUndoCount">10</b> 秒内可撤销</span><button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-act="undo">撤销</button>';
  document.body.appendChild(bar);
  var left=10;
  var timer=setInterval(function(){
    left--;
    var c=$('#hmUndoCount',bar);if(c)c.textContent=String(Math.max(0,left));
    if(left<=0){clearInterval(timer);if(bar.parentNode)bar.parentNode.removeChild(bar)}
  },1000);
  var undoBtn=$('[data-act="undo"]',bar);
  if(undoBtn)undoBtn.onclick=function(){
    clearInterval(timer);if(bar.parentNode)bar.parentNode.removeChild(bar);
    TV.api('POST','/api/drafts/'+draftId+'/undo',{}).then(function(){
      TV.toast('已撤销确认','ok');
      if(typeof onAfter==='function')onAfter();
    }).catch(function(e){TV.toast(e.message||'撤销失败','err')});
  };
}

function hmWireDraft(el,draft,opts){
  opts=opts||{};
  hmWireFlex(el);
  var rawBtn=$('[data-act="raw"]',el);
  if(rawBtn)rawBtn.onclick=function(){hmShowChatRawModal(draft)};
  var pvBtn=$('[data-act="preview"]',el);
  if(pvBtn)pvBtn.onclick=function(){if(TV.previewFile)TV.previewFile(draft.source_ref,draft.summary||'原件预览')};
  var id=draft.id||draft.draft_id;
  var okBtn=$('[data-act="confirm"]',el);
  var discardBtn=$('[data-act="discard"]',el);
  if(okBtn)okBtn.onclick=function(){
    var fields=hmCollectDraftFields(el);
    var payload={fields:fields};
    var sel=$('[data-role="contract"]',el);
    if(sel){payload.overrideContractId=sel.value?Number(sel.value):null}
    var rem=$('[data-role="remember"]',el);
    if(rem&&rem.checked){
      var aliasInp=$('[data-role="alias-name"]',el);
      var canonInp=$('[data-role="alias-canonical"]',el);
      var alias=aliasInp?String(aliasInp.value||'').trim():'';
      var canon=canonInp?String(canonInp.value||'').trim():'';
      if(alias&&canon)payload.rememberAlias={canonical_name:canon,alias_name:alias};
    }
    okBtn.disabled=true;
    TV.api('POST','/api/drafts/'+id+'/confirm',payload).then(function(){
      TV.toast('已确认入库','ok');
      hmShowUndo(id,function(){if(typeof opts.onChanged==='function')opts.onChanged()});
      if(typeof opts.onChanged==='function')opts.onChanged();
    }).catch(function(e){okBtn.disabled=false;TV.toast(e.message||'确认失败','err')});
  };
  if(discardBtn)discardBtn.onclick=function(){
    TV.confirmDialog('丢弃草稿','丢弃后不会写入正式台账，确定丢弃吗？').then(function(yes){
      if(!yes)return;
      TV.api('POST','/api/drafts/'+id+'/discard',{}).then(function(){
        TV.toast('已丢弃','ok');
        if(typeof opts.onChanged==='function')opts.onChanged();
      }).catch(function(e){TV.toast(e.message||'操作失败','err')});
    });
  };
}

/* ---------- 部门记忆迭代建议（只出 Diff，人工确认后才写） ---------- */
function hmDiffLineHtml(op){
  var kind=String((op&&op.kind)||'same');
  var cls=kind==='add'?'tv-diff-add':(kind==='del'?'tv-diff-del':'tv-diff-same');
  var sign=kind==='add'?'+':(kind==='del'?'-':' ');
  return '<div class="tv-diff-line '+cls+'"><span class="tv-diff-sign">'+sign+'</span><span>'+esc((op&&op.line)||'')+'</span></div>';
}
function hmMemoryCardHtml(card,idx){
  var html='<div class="tv-card tv-chat-card" data-card-idx="'+esc(idx)+'">';
  html+='<div class="tv-row"><b>'+esc(card.title||'部门记忆更新建议')+'</b>';
  if(card.departmentName)html+='<span class="tv-badge blue">'+esc(card.departmentName)+'</span>';
  html+='<span class="tv-topbar-spacer"></span>';
  if(card.canEditMemory)html+='<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-mem-confirm="'+esc(idx)+'">'+ico('check',13)+'<span>确认迭代</span></button>';
  else html+='<span class="tv-badge amber">仅可查看</span>';
  html+='</div>';
  if(card.changeSummary)html+='<div class="tv-muted" style="margin-top:4px">'+esc(card.changeSummary)+'</div>';
  var lines=card.diffLines||[];
  var body=lines.length?lines.map(hmDiffLineHtml).join(''):'<div class="tv-diff-line tv-diff-same"><span>与当前版本一致</span></div>';
  html+='<div class="tv-diff-box">'+body+'</div>';
  return html+'</div>';
}
function hmConfirmMemoryCard(card,btn){
  if(!card||!card.departmentId)return;
  var deptId=Number(card.departmentId);
  TV.confirmDialog('确认迭代部门记忆','将把本次建议写入「'+String(card.departmentName||'该部门板块')+'」的部门记忆，历史版本仍可回滚。').then(function(yes){
    if(!yes)return;
    if(btn)btn.disabled=true;
    TV.api('PUT','/api/departments/'+deptId+'/memory',{
      contentMd:String(card.proposedMd||''),
      changeSummary:String(card.changeSummary||'按对话迭代部门记忆'),
      source:'chat_iteration'
    }).then(function(){
      TV.toast('部门记忆已更新','ok');
      var cardEl=btn&&btn.closest?btn.closest('.tv-card'):null;
      var box=cardEl?cardEl.querySelector('.tv-diff-box'):null;
      if(box)box.innerHTML='<div class="tv-diff-line tv-diff-same"><span>该建议已写入部门记忆，可在「查看记忆」里回滚。</span></div>';
      if(TV.refreshDepartments)TV.refreshDepartments();
    }).catch(function(e){
      if(btn)btn.disabled=false;
      TV.toast((e&&e.message)||'保存部门记忆失败','err');
    });
  });
}

async function hmLoadContracts(){
  if(hmContractsCache)return hmContractsCache;
  if(!can('can_view_finance'))return [];
  try{hmContractsCache=(await TV.api('GET','/api/contracts?limit=200'))||[]}catch(e){hmContractsCache=[]}
  return hmContractsCache;
}

async function hmOpenDraftDrawer(onChanged){
  var content=TV.modal('待确认入账草稿','<div id="hmDrawerBody" class="tv-list"><p class="tv-muted">正在加载待确认草稿…</p></div>');
  var box=content&&content.querySelector?content.querySelector('#hmDrawerBody'):document.getElementById('hmDrawerBody');
  if(!box)return;
  var contracts=await hmLoadContracts();
  async function load(){
    var list=[];
    try{list=(await TV.api('GET','/api/drafts?status=pending'))||[]}
    catch(e){box.innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    if(!list.length){box.innerHTML='<p class="tv-muted">当前没有待确认草稿，识别结果确认后才会写入正式台账。</p>';return}
    var html='<p class="tv-muted">共 '+esc(list.length)+' 份待确认。可编辑字段、改选关联合同、勾选记住客户简称，确认后 10 秒内可撤销。</p>';
    html+=list.map(function(d){return hmDraftCardHtml(d,{contracts:contracts})}).join('');
    box.innerHTML=html;
    $$('.tv-draft',box).forEach(function(cardEl){
      var did=Number(cardEl.getAttribute('data-draft-id'));
      var d=null;
      for(var i=0;i<list.length;i++){if(Number(list[i].id)===did)d=list[i]}
      if(d)hmWireDraft(cardEl,d,{contracts:contracts,onChanged:function(){load();if(typeof onChanged==='function')onChanged()}});
    });
  }
  load();
}
`
