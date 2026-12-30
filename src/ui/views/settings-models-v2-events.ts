/**
 * 设置视图附三（事件与交互）：多通道模型行动作、模型清单拉取、连通测试与挂载。
 * 导出的 JS 片段由 settings-models-v2.ts 拼入同一闭包，复用其中的状态与渲染函数。
 */
export const settingsModelsV2EventsJs = String.raw`
function stMpAddProvider(kind){
  stMpHavest();var list=stMpProviders(kind);
  var p={id:kind+'-'+Date.now().toString(36)+'-'+(list.length+1),name:list.length?('备用通道 '+list.length):'主通道',endpointUrl:'',model:'',enabled:true,apiKey:'',_hasKey:false,_keyDecryptFailed:false,_masked:'',fallbackModels:[],_models:null,_modelMsg:'',_testHtml:'',_open:true,_autoLoading:false,_isNew:true,proxyUrl:''};
  if(kind==='embed'){p.dimensions='';p.asymmetric=false}
  else if(kind==='chat'||kind==='vision'){p.supportsThinking=false;p.supportsVision=false;p.contextLength='';p.maxOutputTokens='';p.defaultThinkingLevel=''}
  p.timeoutMs='';list.push(p);stMpRender();
}
function stMpModelFetch(kind,pro,btn,silent){
  if(!pro.endpointUrl||pro.endpointUrl.indexOf('://')<=0){if(!silent)TV.toast('请先填写完整接口地址（含协议前缀）','warn');return Promise.resolve(false)}
  if(btn){btn.disabled=true;btn.textContent='获取中…'}
  return TV.api('POST','/api/settings/list-models',{endpointUrl:pro.endpointUrl,apiKey:pro.apiKey||'',providerId:pro.id,kind:kind}).then(function(res){
    var models=res&&Array.isArray(res.models)?res.models:[];
    if(res&&res.ok){pro._models=models;pro._modelMsg='';if(!silent){stMpRender();if(!models.length)TV.toast('上游未返回模型清单，可直接手动填写模型名','warn')}}
    else if(!silent){pro._modelMsg='获取模型失败'+((res&&res.errorDetail)?('：'+res.errorDetail):'');stMpRender();TV.toast('获取模型失败'+(res&&res.errorDetail?('：'+res.errorDetail):''),'err')}
    return Boolean(res&&res.ok);
  }).catch(function(e){if(btn){btn.disabled=false;btn.textContent='获取模型'}if(!silent)TV.toast('获取模型失败：'+(e.message||'请检查地址与密钥'),'err');return false});
}
function stMpTestProvider(kind,pro,btn){
  if(btn){btn.disabled=true;btn.textContent='测试中…'}
  return TV.api('POST','/api/settings/test-ai',{kind:kind,providerId:pro.id,provider:stMpPayloadProvider(pro)}).then(function(res){
    res=res||{ok:false,errorDetail:'未返回测试结果'};if(!res.targetUrl&&res.endpointUrl)res.targetUrl=res.endpointUrl;
    pro._testHtml=typeof stDiagCardHtml==='function'?stDiagCardHtml(kind,res):'';pro._open=true;stMpRender();TV.toast(res.ok?'连通成功':'连通失败',res.ok?'ok':'warn');return Boolean(res.ok);
  }).catch(function(e){if(btn){btn.disabled=false;btn.textContent='测试'}TV.toast('连通测试未通过：'+(e.message||'请检查配置后重试'),'err');return false});
}
function stMpValidateRow(pro){
  if(!pro.endpointUrl||pro.endpointUrl.indexOf('://')<=0){TV.toast('请填写完整接口地址（含协议前缀）','warn');return false}
  if(!pro.model){TV.toast('请填写或选择模型名','warn');return false}
  return true;
}
function stMpRowAction(kind,pro,act,btn,row){
  if(act==='save-row'){var oldSave=stMpEmbedSig();if(row)stMpHavestRow(row);if(!stMpValidateRow(pro))return;stMpCommit('通道已保存',oldSave);return}
  if(act==='up'||act==='down'){stMpHavest();var oldMove=stMpEmbedSig();var list=stMpProviders(kind),i=list.indexOf(pro),j=act==='up'?i-1:i+1;if(i<0||j<0||j>=list.length)return;list[i]=list[j];list[j]=pro;stMpCommit('通道顺序已更新',oldMove);return}
  if(act==='del'){stMpHavest();TV.confirmDialog('删除模型通道','删除后该通道不再参与调用，确定删除「'+String(pro.name||pro.model||'未命名通道')+'」吗？').then(function(yes){if(!yes)return;var oldDel=stMpEmbedSig();var lst=stMpProviders(kind),idx=lst.indexOf(pro);if(idx>=0)lst.splice(idx,1);stMpCommit('通道已删除',oldDel)});return}
  if(act==='models'){if(row)stMpHavestRow(row);stMpModelFetch(kind,pro,btn,false);return}
  if(act==='test'){if(row)stMpHavestRow(row);stMpTestProvider(kind,pro,btn);return}
  if(act==='fb-add'||act==='fb-add-select'){
    if(row)stMpHavestRow(row);
    var sel=act==='fb-add-select'&&row?row.querySelector('[data-mp-fb-select]'):null;
    var inp=act==='fb-add'&&row?row.querySelector('[data-mp-fb-new]'):null;
    var name=sel?String(sel.value||'').trim():(inp?String(inp.value||'').trim():'');
    if(!name){TV.toast(act==='fb-add-select'?'请先从清单选择要加入降级队列的模型':'请填写要加入降级队列的模型名称','warn');return}
    if(name===pro.model){TV.toast('降级模型不能与主模型相同','warn');return}
    pro.fallbackModels=pro.fallbackModels||[];
    if(pro.fallbackModels.indexOf(name)>=0){TV.toast('该模型已在降级队列中','warn');return}
    if(pro.fallbackModels.length>=8){TV.toast('同通道降级队列最多 8 个模型','warn');return}
    pro.fallbackModels.push(name);stMpRender();return;
  }
}
async function stMpTestAll(btn){
  stMpHavest();var targets=[];
  ['chat','vision','embed'].forEach(function(kind){stMpProviders(kind).forEach(function(p){if(p.enabled!==false&&p.endpointUrl&&p.model)targets.push([kind,p])})});
  if(stMpState.cfg&&stMpState.cfg.rerank.enabled)stMpProviders('rerank').forEach(function(p){if(p.enabled!==false&&p.endpointUrl&&p.model)targets.push(['rerank',p])});
  if(!targets.length){TV.toast('还没有启用的通道可测试','warn');return}
  if(btn){btn.disabled=true;btn.textContent='测试中…'}var okCount=0,failCount=0;
  for(var i=0;i<targets.length;i++){
    var kind=targets[i][0],pro=targets[i][1];
    try{var res=await TV.api('POST','/api/settings/test-ai',{kind:kind,providerId:pro.id,provider:stMpPayloadProvider(pro)});res=res||{ok:false,errorDetail:'未返回测试结果'};if(!res.targetUrl&&res.endpointUrl)res.targetUrl=res.endpointUrl;pro._testHtml=typeof stDiagCardHtml==='function'?stDiagCardHtml(kind,res):'';if(res.ok)okCount++;else{failCount++;pro._open=true}}
    catch(e){failCount++;pro._open=true;pro._testHtml='<div class="tv-error">连通测试未通过：'+esc((e&&e.message)||'请检查配置后重试')+'</div>'}
  }
  stMpRender();TV.toast(failCount?('测试完成：通过 '+okCount+' 个，未通过 '+failCount+' 个'):('全部 '+okCount+' 个通道连通成功'),failCount?'warn':'ok');
}
function stMpToggle(ev){
  var t=ev.target;if(!t||!t.getAttribute||!t.matches||!t.matches('details[data-mp-id]'))return;
  stMpHavestRow(t);var kind=t.getAttribute('data-mp-kind'),pro=stMpFind(kind,t.getAttribute('data-mp-id'));if(!pro)return;
  pro._open=Boolean(t.open);if(!t.open||pro._autoLoading||pro._models!==null)return;
  if(!pro.endpointUrl||pro.endpointUrl.indexOf('://')<=0)return;
  pro._autoLoading=true;
  stMpModelFetch(kind,pro,null,true).then(function(ok){pro._autoLoading=false;if(ok&&pro._models&&pro._models.length)stMpRender()}).catch(function(){pro._autoLoading=false});
}
function stMpClick(ev){
  var t=ev.target;if(!t||!t.closest)return;
  var allBtn=t.closest('#stMpTestAll');if(allBtn){ev.preventDefault();stMpTestAll(allBtn);return}
  var rb=t.closest('#stReindexBtn');if(rb){ev.preventDefault();if(typeof stRunReindex==='function')stRunReindex(rb);return}
  var nowBtn=t.closest('[data-mp-reindex-now]');if(nowBtn){ev.preventDefault();if(typeof stRunReindex==='function')stRunReindex(nowBtn).then(function(){stMpHideReindexTip()});return}
  var enWrap=t.closest('[data-mp-enable-wrap]');
  if(enWrap){ev.preventDefault();ev.stopPropagation();var row0=enWrap.closest('details[data-mp-id]');if(!row0)return;stMpHavest();var old0=stMpEmbedSig();var p0=stMpFind(row0.getAttribute('data-mp-kind'),row0.getAttribute('data-mp-id'));if(!p0)return;p0.enabled=!p0.enabled;stMpCommit('通道状态已更新',old0);return}
  var edit=t.closest('[data-mp-edit]');if(edit){ev.preventDefault();ev.stopPropagation();var r1=edit.closest('details[data-mp-id]');if(r1){r1.open=!r1.open;var p1=stMpFind(r1.getAttribute('data-mp-kind'),r1.getAttribute('data-mp-id'));if(p1)p1._open=Boolean(r1.open)}return}
  var applyUrl=t.closest('[data-mp-apply-url]');
  if(applyUrl){ev.preventDefault();ev.stopPropagation();var ru=applyUrl.closest('details[data-mp-id]');if(!ru)return;stMpHavestRow(ru);var pu=stMpFind(ru.getAttribute('data-mp-kind'),ru.getAttribute('data-mp-id'));if(!pu)return;pu.endpointUrl=String(applyUrl.getAttribute('data-mp-apply-url')||'');pu._open=true;stMpRender();TV.toast('已填入建议完整地址，请核对后点「保存本行」并重测','ok');return}
  var act=t.closest('[data-mp-action]');if(act){ev.preventDefault();ev.stopPropagation();var row=act.closest('details[data-mp-id]');if(!row)return;var kind=row.getAttribute('data-mp-kind'),pro=stMpFind(kind,row.getAttribute('data-mp-id'));if(pro)stMpRowAction(kind,pro,act.getAttribute('data-mp-action'),act,row);return}
  var add=t.closest('[data-mp-add]');if(add){ev.preventDefault();stMpAddProvider(add.getAttribute('data-mp-add'));return}
  var up=t.closest('[data-mp-fb-up]'),down=t.closest('[data-mp-fb-down]'),del=t.closest('[data-mp-fb-del]');
  if(up||down||del){ev.preventDefault();var r2=t.closest('details[data-mp-id]');if(!r2)return;stMpHavestRow(r2);var p2=stMpFind(r2.getAttribute('data-mp-kind'),r2.getAttribute('data-mp-id'));if(!p2)return;var fb=p2.fallbackModels||[];
    if(up){var iu=Number(up.getAttribute('data-mp-fb-up'));if(iu>0){var tmp=fb[iu-1];fb[iu-1]=fb[iu];fb[iu]=tmp}}
    else if(down){var idn=Number(down.getAttribute('data-mp-fb-down'));if(idn<fb.length-1){var tmp2=fb[idn+1];fb[idn+1]=fb[idn];fb[idn]=tmp2}}
    else{var idel=Number(del.getAttribute('data-mp-fb-del'));if(idel>=0)fb.splice(idel,1)}
    p2.fallbackModels=fb;stMpRender()}
}
function stMpChange(ev){
  var t=ev.target;if(!t||!t.closest)return;
  if(t.closest('[data-mp-enable]'))return;
  var rrEl=t.closest('[data-mp-rerank]');
  if(rrEl){stMpHavest();var oldRr=stMpEmbedSig();var which=rrEl.getAttribute('data-mp-rerank');if(which==='enabled')stMpState.cfg.rerank.enabled=Boolean(rrEl.checked);else if(which==='topN'){var n=Number(rrEl.value);if(isFinite(n)&&n>=1)stMpState.cfg.rerank.topN=Math.min(20,Math.floor(n))}stMpCommit('检索精排设置已更新',oldRr);return}
  var sel=t.closest('[data-mp-models]');if(sel&&sel.value){var row=sel.closest('details[data-mp-id]');if(row)stMpHavestRow(row);var pro=row?stMpFind(row.getAttribute('data-mp-kind'),row.getAttribute('data-mp-id')):null;if(pro){pro.model=String(sel.value||'');stMpRender()}}
}
function stMpInput(ev){
  var t=ev.target;if(!t||!t.matches||!t.matches('[data-mpf="endpointUrl"]'))return;
  var row=t.closest('details[data-mp-id]');if(!row)return;
  var hint=row.querySelector('[data-mp-url-hint]');if(hint)hint.innerHTML=stMpHintHtml(row.getAttribute('data-mp-kind'),t.value);
}
function stMpMount(){
  var box=$('#stMpMount');if(!box)return;
  if(!box.getAttribute('data-mp-wired')){box.setAttribute('data-mp-wired','1');box.addEventListener('click',stMpClick);box.addEventListener('change',stMpChange);box.addEventListener('input',stMpInput);box.addEventListener('toggle',stMpToggle,true)}
  if(!stMpState.cfg)stMpState.cfg=stMpEmpty();
  stMpRender();
}
function stV2Fill(s){
  s=s||{};
  if(s.modelConfig&&typeof s.modelConfig==='object'){stMpState.cfg=stMpNormalize(s.modelConfig);stMpState.reindexTip=false}
  else if(!stMpState.cfg)stMpState.cfg=stMpEmpty();
  if(typeof stBindReset==='function')stBindReset();
  stMpRender();
}
`
