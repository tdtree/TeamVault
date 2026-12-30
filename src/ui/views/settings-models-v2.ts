/**
 * 设置视图附三：OMC 风格多通道模型配置（对话 / 视觉识字 / 向量检索 / 检索精排）。
 * 行内可折叠，支持同通道降级队列、能力标签、自动获取模型清单与即时保存。
 * 交互事件与挂载逻辑拆至 settings-models-v2-events.ts。
 */
import { settingsModelsV2EventsJs } from './settings-models-v2-events.js'

const settingsModelsV2CoreJs = String.raw`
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
`

export const settingsModelsV2Js = [settingsModelsV2CoreJs, settingsModelsV2EventsJs].join('\n')
