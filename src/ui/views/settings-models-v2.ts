/**
 * 设置视图附三：OMC 风格多通道模型配置（对话 / 视觉识字 / 向量检索 / 检索精排）。
 * 行内可折叠，支持同通道降级队列、能力标签、自动获取模型清单与即时保存。
 */
export const settingsModelsV2Js = String.raw`
var ST_MP_GROUPS=[
  {kind:'chat',label:'对话模型（主备自动切换）',hint:'问答与台账提取使用，按顺序自动切换'},{kind:'vision',label:'视觉识字模型（留空自动复用支持视觉的对话通道）',hint:'扫描页与图片识字使用，按顺序自动切换'},
  {kind:'embed',label:'向量检索模型（主备自动切换）',hint:'知识库切片与提问的语义检索使用'},{kind:'rerank',label:'检索精排模型（可选）',hint:'开启后先粗筛候选，再按相关度重排'}];
var ST_MP_LEVELS=[['off','关闭'],['minimal','极简'],['low','低'],['medium','中'],['high','高'],['xhigh','较高'],['max','最高']];
var ST_MP_LEVEL_CN={off:'关闭',minimal:'极简',low:'低',medium:'中',high:'高',xhigh:'较高',max:'最高'};var stMpState={cfg:null,reindexTip:false};
function stMpEmpty(){return {version:2,chat:[],vision:[],embed:[],rerank:{enabled:false,topN:6,providers:[]},nodeBindings:{},geminiBypass:{enabled:false,proxyUrl:''}}}
function stMpToInternal(p){
  p=p||{};return {id:p.id||'',name:p.name||'',endpointUrl:p.endpointUrl||'',model:p.model||'',enabled:p.enabled!==false,apiKey:'',_hasKey:Boolean(p.hasKey),_keyDecryptFailed:Boolean(p.keyDecryptFailed),_masked:p.apiKey||'',
    fallbackModels:Array.isArray(p.fallbackModels)?p.fallbackModels.slice():[],dimensions:p.dimensions,asymmetric:p.asymmetric,timeoutMs:p.timeoutMs!=null?p.timeoutMs:'',
    supportsThinking:p.supportsThinking,supportsVision:p.supportsVision,contextLength:p.contextLength!=null?p.contextLength:'',maxOutputTokens:p.maxOutputTokens!=null?p.maxOutputTokens:'',
    defaultThinkingLevel:p.defaultThinkingLevel||'',proxyUrl:p.proxyUrl!=null?String(p.proxyUrl):'',_models:null,_modelMsg:'',_testHtml:'',_open:false,_autoLoading:false,_isNew:false};}
function stMpNormalize(cfg){
  cfg=cfg&&typeof cfg==='object'?cfg:{};var map=function(list){return (Array.isArray(list)?list:[]).map(stMpToInternal)};
  var rr=cfg.rerank&&typeof cfg.rerank==='object'?cfg.rerank:{};var gb=cfg.geminiBypass&&typeof cfg.geminiBypass==='object'?cfg.geminiBypass:{};
  return {version:2,chat:map(cfg.chat),vision:map(cfg.vision),embed:map(cfg.embed),rerank:{enabled:Boolean(rr.enabled),topN:rr.topN!=null?(Number(rr.topN)||6):6,providers:map(rr.providers)},
    nodeBindings:cfg.nodeBindings&&typeof cfg.nodeBindings==='object'?cfg.nodeBindings:{},geminiBypass:{enabled:Boolean(gb.enabled),proxyUrl:gb.proxyUrl!=null?String(gb.proxyUrl):''}};
}
function stMpProxyNorm(raw){var t=String(raw||'').trim();if(!t)return '';if(t.indexOf('://')>0)return t;return 'http'+'://'+t}
function stMpProviders(kind){if(!stMpState.cfg)stMpState.cfg=stMpEmpty();return kind==='rerank'?stMpState.cfg.rerank.providers:stMpState.cfg[kind]}
function stMpFind(kind,id){var list=stMpProviders(kind);for(var i=0;i<list.length;i++)if(String(list[i].id)===String(id))return list[i];return null}
function stMpField(label,name,val,type,ph,cls){
  var t=type?' type="'+type+'"':'';var ac=type==='password'?' autocomplete="off"':'';var v=name==='apiKey'?'':val;
  return '<label class="tv-model-row"><span class="tv-muted">'+label+'</span><input class="tv-input'+(cls?' '+cls:'')+'" data-mpf="'+name+'"'+t+ac+' value="'+esc(v==null?'':String(v))+'"'+(ph?' placeholder="'+esc(ph)+'"':'')+'></label>';
}
function stMpCheck(label,name,on){return '<label class="model-check"><input type="checkbox" data-mpf="'+name+'"'+(on?' checked':'')+'> <span>'+label+'</span></label>'}
function stMpSelect(label,name,val,opts){
  var inner=opts.map(function(o){return '<option value="'+esc(o[0])+'"'+(String(val||'')===o[0]?' selected':'')+'>'+esc(o[1])+'</option>'}).join('');
  return '<label class="tv-model-row"><span class="tv-muted">'+label+'</span><select class="tv-select" data-mpf="'+name+'">'+inner+'</select></label>';
}
function stMpChips(p,kind){
  var out=[];
  if((kind==='chat'||kind==='vision')&&p.supportsThinking)out.push('思考:'+(ST_MP_LEVEL_CN[p.defaultThinkingLevel]||'默认'));
  if((kind==='chat'||kind==='vision')&&(p.supportsVision||kind==='vision'))out.push('视觉');
  if(kind==='embed'&&p.dimensions)out.push(esc(p.dimensions)+'维');
  if(p.proxyUrl)out.push('代理');
  if(p.fallbackModels&&p.fallbackModels.length)out.push('+'+p.fallbackModels.length+' 降级模型');
  return out.map(function(t){return '<span class="model-chip">'+t+'</span>'}).join('');
}
function stMpExample(kind){if(kind==='embed')return 'api.example.com/v1/embed'+'dings';if(kind==='rerank')return 'api.example.com/v1/re'+'rank';return 'api.example.com/v1/chat/completions'}
function stMpHintHtml(kind,url){
  var sug=typeof stMpSuggestUrl==='function'?stMpSuggestUrl(kind,url):'';
  if(sug)return '疑似基础地址，缺少完整路径；建议：<span class="tv-diag-mono">'+esc(sug)+'</span> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-apply-url="'+esc(sug)+'">一键补全</button>';
  return '请填写完整接口地址，系统不会自动补全路径，例：'+esc(stMpExample(kind))+'（开头补上协议前缀）';
}
function stMpRowHtml(kind,p,idx,total){
  var title=p.name||p.model||('通道 #'+(idx+1));var badge=idx===0?'主通道':'备用通道 '+idx;
  var summary='<summary class="model-row-sum"><span class="model-fold-tri" aria-hidden="true"></span>'
    +'<span class="model-badge'+(idx===0?' is-main':'')+'">'+badge+'</span>'
    +'<span class="model-row-title">'+esc(title)+(p.model&&title!==p.model?(' · '+esc(p.model)):'')+'</span>'+stMpChips(p,kind)
    +'<label class="model-enable" data-mp-enable-wrap="1" title="启用该通道"><input type="checkbox" data-mp-enable="1"'+(p.enabled?' checked':'')+'> <span>启用</span></label>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-edit="1">编辑</button><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="test">测试</button></summary>';
  var body='<div class="model-row-body"><div class="model-form-grid">'
    +stMpField('名称','name',p.name,'text','例如 主通道')+stMpField('完整接口地址','endpointUrl',p.endpointUrl,'text',stMpExample(kind),'tv-model-input-wide')
    +'<div class="tv-muted model-hint" data-mp-url-hint="1">'+stMpHintHtml(kind,p.endpointUrl)+'</div>'
    +stMpField(p._keyDecryptFailed?'密钥（原密钥解密失败，请重填）':'密钥（留空不改；改域名/端口需重填）','apiKey','','password',p._keyDecryptFailed?'解密失败，请重新填写':(p._hasKey?(p._masked||'已保存'):'尚未设置'))+stMpField('模型名（可手动填写）','model',p.model,'text','模型名称');
  var models=p._models||[];var opts='<option value="">'+(models.length?'从已获取清单选择':'先点「获取模型」拉取可选清单')+'</option>';
  if(p.model&&models.indexOf(p.model)<0)opts+='<option value="'+esc(p.model)+'" selected>'+esc(p.model)+'</option>';
  opts+=models.map(function(m){return '<option value="'+esc(m)+'"'+(m===p.model?' selected':'')+'>'+esc(m)+'</option>'}).join('');
  body+='<label class="tv-model-row"><span class="tv-muted">模型名</span><div class="model-inline"><select class="tv-select" data-mp-models="1">'+opts+'</select>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="models">获取模型</button></div></label>';
  if(p._modelMsg)body+='<div class="tv-muted model-hint">'+esc(p._modelMsg)+'</div>';
  if(kind==='embed')body+=stMpField('向量维度','dimensions',p.dimensions,'number','例如 1024')+'<div class="model-check-wrap">'+stMpCheck('非对称检索（查询与文档使用不同向量）','asymmetric',Boolean(p.asymmetric))+'</div>';
  if(kind==='chat'||kind==='vision'){
    body+=stMpSelect('思考深度','defaultThinkingLevel',p.defaultThinkingLevel,ST_MP_LEVELS)
      +'<div class="model-check-wrap">'+stMpCheck('支持思考','supportsThinking',Boolean(p.supportsThinking))+stMpCheck('支持图片输入','supportsVision',Boolean(p.supportsVision))+'</div>'
      +stMpField('上下文长度','contextLength',p.contextLength,'number','例如 128000')+stMpField('最大输出','maxOutputTokens',p.maxOutputTokens,'number','例如 8192');
  }
  body+=stMpField('可选代理地址','proxyUrl',p.proxyUrl,'text','127.0.0.1:7890')+stMpField('超时(ms)','timeoutMs',p.timeoutMs,'number','例如 60000')+'</div>';
  var fb=p.fallbackModels||[];
  var fbPool=(p._models||[]).filter(function(m){return m!==p.model&&fb.indexOf(m)<0});
  var fbOpts=fbPool.length?fbPool.map(function(m){return '<option value="'+esc(m)+'">'+esc(m)+'</option>'}).join(''):'<option value="">'+((p._models&&p._models.length)?'没有其他可选模型':'先点「获取模型」拉取可选清单')+'</option>';
  body+='<div class="model-fb-box"><div class="model-fb-head"><b>同通道降级队列</b><span>主模型失败时按顺序尝试</span></div>';
  if(fb.length){
    body+='<div class="model-fb-list">';
    fb.forEach(function(m,i){
      body+='<span class="model-fb-item"><span class="model-badge">#'+(i+2)+'</span><span class="model-chip">'+esc(m)+'</span>'
        +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-fb-up="'+i+'"'+(i===0?' disabled':'')+'>上移</button>'
        +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-fb-down="'+i+'"'+(i===fb.length-1?' disabled':'')+'>下移</button>'
        +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-fb-del="'+i+'">移除</button></span>';
    });body+='</div>';
  }else body+='<div class="tv-muted">未配置降级模型。</div>';
  body+='<div class="model-fb-add"><select class="tv-select" data-mp-fb-select="1">'+fbOpts+'</select>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="fb-add-select">+ 下拉加入</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="models">获取模型</button>'
    +'<input class="tv-input" data-mp-fb-new="1" placeholder="填入降级模型名称">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="fb-add">+ 手动加入</button></div></div>';
  if(p._testHtml)body+='<div class="tv-list model-test-result">'+p._testHtml+'</div>';
  body+='<div class="model-row-actions">'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-mp-action="save-row">保存本行</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="up"'+(idx===0?' disabled':'')+'>上移</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="down"'+(idx===total-1?' disabled':'')+'>下移</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-action="del">删除通道</button></div></div>';
  return '<details class="model-row model-fold" data-mp-id="'+esc(p.id)+'" data-mp-kind="'+kind+'"'+(p._open?' open':'')+'>'+summary+body+'</details>';
}
function stMpGroupHtml(g){
  var cfg=stMpState.cfg||stMpEmpty();var list=stMpProviders(g.kind);
  var html='<div class="model-form-group" data-mp-kind="'+g.kind+'"><div class="model-form-head"><b>'+esc(g.label)+'</b><span class="tv-muted model-group-hint">'+esc(g.hint)+'</span>';
  if(g.kind==='rerank'){
    html+='<label class="model-check"><input type="checkbox" data-mp-rerank="enabled"'+(cfg.rerank.enabled?' checked':'')+'> <span>启用检索精排</span></label>'
      +'<label class="model-inline model-topn"><span class="tv-muted">保留条数</span><input class="tv-input" data-mp-rerank="topN" type="number" min="1" max="20" value="'+esc(cfg.rerank.topN)+'"></label>';
  }
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-add="'+g.kind+'">+ 新增通道</button></div>';
  if(!list.length)html+='<div class="tv-muted">还没有配置通道，点右上角新增。</div>';
  else html+=list.map(function(p,i){return stMpRowHtml(g.kind,p,i,list.length)}).join('');
  return html+'</div>';
}
function stMpRender(){
  var box=$('#stMpMount');if(!box)return;
  box.innerHTML='<div class="model-topbar"><b>多通道模型配置</b><span class="tv-muted">四组模型均可配置主通道与备用通道，按顺序自动切换；密钥加密保存且不回显。</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="stMpTestAll">测试全部</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="stReindexBtn">重建知识库索引</button></div>'
    +'<div id="stReindexTip" class="model-reindex-tip"'+(stMpState.reindexTip?'':' hidden')+'><span>向量检索模型已变更，是否立即重建知识库索引以匹配新的切片？</span>'
    +'<button type="button" class="tv-btn tv-btn-sm model-reindex-btn" data-mp-reindex-now="1">立即重建向量索引</button></div>'
    +'<div id="stReindexInfo" class="tv-muted"></div>'+ST_MP_GROUPS.map(stMpGroupHtml).join('');
  if(typeof stBindRender==='function')stBindRender();
}
function stMpHavestRow(row){
  var kind=row.getAttribute('data-mp-kind'),pro=stMpFind(kind,row.getAttribute('data-mp-id'));if(!pro)return;
  pro._open=Boolean(row.open);var en=row.querySelector('summary [data-mp-enable]');if(en)pro.enabled=Boolean(en.checked);
  $$('[data-mpf]',row).forEach(function(el){
    var k=el.getAttribute('data-mpf');
    if(el.type==='checkbox'){pro[k]=Boolean(el.checked);return}
    var v=String(el.value||'');
    if(k==='apiKey'){var tv=v.trim();if(tv&&!/\*{3,}/.test(tv))pro.apiKey=tv;return}
    if(k==='timeoutMs'||k==='dimensions'||k==='contextLength'||k==='maxOutputTokens'){var t=v.trim(),n=Number(t);pro[k]=(t!==''&&isFinite(n)&&n>0)?Math.floor(n):'';return}
    if(k==='defaultThinkingLevel'){pro[k]=v||'';return}
    pro[k]=v.trim();
  });
}
function stMpHavest(){
  var box=$('#stMpMount');if(!box||!stMpState.cfg)return;
  $$('details[data-mp-id]',box).forEach(stMpHavestRow);
  var rr=stMpState.cfg.rerank;var enEl=$('#stMpMount [data-mp-rerank="enabled"]');if(enEl)rr.enabled=Boolean(enEl.checked);
  var topEl=$('#stMpMount [data-mp-rerank="topN"]');if(topEl){var n=Number(topEl.value);if(isFinite(n)&&n>=1)rr.topN=Math.min(20,Math.floor(n))}
}
function stMpPayloadProvider(p){
  var out={id:p.id,name:p.name,endpointUrl:p.endpointUrl,model:p.model,enabled:p.enabled!==false,fallbackModels:(p.fallbackModels||[]).slice(),proxyUrl:stMpProxyNorm(p.proxyUrl)};
  if(p.apiKey&&!/\*{3,}/.test(p.apiKey))out.apiKey=p.apiKey;
  out.timeoutMs=(p.timeoutMs===''||p.timeoutMs==null)?'':p.timeoutMs;
  if(p.dimensions!==undefined)out.dimensions=p.dimensions===''?undefined:p.dimensions;
  if(p.asymmetric!==undefined)out.asymmetric=Boolean(p.asymmetric);
  if(p.supportsThinking!==undefined)out.supportsThinking=Boolean(p.supportsThinking);
  if(p.supportsVision!==undefined)out.supportsVision=Boolean(p.supportsVision);
  if(p.contextLength!==undefined)out.contextLength=p.contextLength===''?undefined:p.contextLength;
  if(p.maxOutputTokens!==undefined)out.maxOutputTokens=p.maxOutputTokens===''?undefined:p.maxOutputTokens;
  out.defaultThinkingLevel=p.defaultThinkingLevel||'';return out;
}
function stMpConfigPayload(){
  var c=stMpState.cfg||stMpEmpty();
  var mapList=function(kind){return stMpProviders(kind).filter(function(p){return !(p._isNew&&(!p.endpointUrl||!p.model))}).map(stMpPayloadProvider)};
  var out={version:2,chat:mapList('chat'),vision:mapList('vision'),embed:mapList('embed'),
    rerank:{enabled:Boolean(c.rerank.enabled),topN:Math.min(20,Math.max(1,Number(c.rerank.topN)||6)),providers:mapList('rerank')},
    nodeBindings:c.nodeBindings&&typeof c.nodeBindings==='object'?c.nodeBindings:{}};
  if(c.geminiBypass)out.geminiBypass={enabled:Boolean(c.geminiBypass.enabled),proxyUrl:stMpProxyNorm(c.geminiBypass.proxyUrl)};
  return out;
}
function stMpEmbedSig(){return stMpProviders('embed').map(function(p){return [p.id,p.enabled!==false?'1':'0',p.endpointUrl,p.model,p.apiKey||''].join('|')}).join(';')}
function stMpClearSentKeys(){
  ['chat','vision','embed','rerank'].forEach(function(kind){stMpProviders(kind).forEach(function(p){
    if(p.apiKey&&!/\*{3,}/.test(p.apiKey)){p._hasKey=true;p._keyDecryptFailed=false;p._masked='sk-***';p.apiKey=''}
    if(p.endpointUrl&&p.model)p._isNew=false;
  })});
}
async function stMpPut(payload){
  var updated=await TV.api('PUT','/api/settings',{modelConfig:payload});
  stState.settings=updated||stState.settings;var mc=updated&&updated.modelConfig;
  if(mc&&stMpState.cfg&&mc.geminiBypass&&typeof mc.geminiBypass==='object'){
    stMpState.cfg.geminiBypass={enabled:Boolean(mc.geminiBypass.enabled),proxyUrl:mc.geminiBypass.proxyUrl!=null?String(mc.geminiBypass.proxyUrl):''};
  }
  if(updated&&Array.isArray(updated.warnings)&&updated.warnings.length)TV.toast(String(updated.warnings[0]),'warn');
}
async function stMpCommit(okMsg,oldEmbedSig){
  var newSig=oldEmbedSig!==undefined?stMpEmbedSig():'';
  try{
    await stMpPut(stMpConfigPayload());stMpClearSentKeys();
    if(oldEmbedSig!==undefined&&oldEmbedSig!==newSig)stMpState.reindexTip=true;
    stMpRender();if(okMsg)TV.toast(okMsg,'ok');return true;
  }catch(e){TV.toast(e.message||'保存失败','err');stMpRender();return false}
}
function stMpHideReindexTip(){stMpState.reindexTip=false;var tip=$('#stReindexTip');if(tip)tip.setAttribute('hidden','hidden')}
function stMpAddProvider(kind){
  stMpHavest();var list=stMpProviders(kind);
  var p={id:kind+'-'+Date.now().toString(36)+'-'+(list.length+1),name:list.length?('备用通道 '+list.length):'主通道',endpointUrl:'',model:'',enabled:true,apiKey:'',_hasKey:false,_masked:'',fallbackModels:[],_models:null,_modelMsg:'',_testHtml:'',_open:true,_autoLoading:false,_isNew:true,proxyUrl:''};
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
