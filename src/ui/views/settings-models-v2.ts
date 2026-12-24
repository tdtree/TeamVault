/**
 * 设置视图附三：多通道模型配置（对话 / 视觉识字 / 向量检索 / 检索精排）。
 * 由 settings-models.ts 拼进同一个闭包挂载到 #stMpMount，旧版单通道表单折叠保留。
 */
export const settingsModelsV2Js = String.raw`
var ST_MP_GROUPS=[{kind:'chat',label:'对话模型',hint:'问答与台账提取使用，按顺序自动降级'},{kind:'vision',label:'视觉识字模型',hint:'扫描页与图片识字使用，按顺序自动降级'},{kind:'embed',label:'向量检索模型',hint:'知识库切片与提问的语义检索使用'},{kind:'rerank',label:'检索精排模型（可选）',hint:'开启后先粗筛召回结果，再按相关度重排'}];
var ST_MP_LEVELS=[['','默认'],['off','关闭'],['minimal','极简'],['low','低'],['medium','中'],['high','高'],['xhigh','较高'],['max','最高']];
var stMpState={cfg:null};
function stMpEmpty(){return {version:2,chat:[],vision:[],embed:[],rerank:{enabled:false,topN:6,providers:[]}}}
function stMpToInternal(p){
  p=p||{};
  return {id:p.id||'',name:p.name||'',endpointUrl:p.endpointUrl||'',model:p.model||'',enabled:p.enabled!==false,apiKey:'',_hasKey:Boolean(p.hasKey),_masked:p.apiKey||'',
    fallbackModels:Array.isArray(p.fallbackModels)?p.fallbackModels.slice():[],dimensions:p.dimensions,asymmetric:p.asymmetric,timeoutMs:p.timeoutMs!=null?p.timeoutMs:'',
    supportsThinking:p.supportsThinking,supportsVision:p.supportsVision,contextLength:p.contextLength!=null?p.contextLength:'',maxOutputTokens:p.maxOutputTokens!=null?p.maxOutputTokens:'',
    defaultThinkingLevel:p.defaultThinkingLevel||'',_models:null,_modelMsg:'',_testHtml:'',_open:false};
}
function stMpNormalize(cfg){
  cfg=cfg&&typeof cfg==='object'?cfg:{};var map=function(list){return (Array.isArray(list)?list:[]).map(stMpToInternal)};
  var rr=cfg.rerank&&typeof cfg.rerank==='object'?cfg.rerank:{};
  return {version:2,chat:map(cfg.chat),vision:map(cfg.vision),embed:map(cfg.embed),rerank:{enabled:Boolean(rr.enabled),topN:rr.topN!=null?rr.topN:6,providers:map(rr.providers)}};
}
function stMpProviders(kind){
  if(!stMpState.cfg)stMpState.cfg=stMpEmpty();
  return kind==='rerank'?stMpState.cfg.rerank.providers:stMpState.cfg[kind];
}
function stMpFind(kind,id){
  var list=stMpProviders(kind);
  for(var i=0;i<list.length;i++)if(String(list[i].id)===String(id))return list[i];
  return null;
}
function stMpField(label,name,val,type,ph){
  var t=type?' type="'+type+'"':'';var ac=type==='password'?' autocomplete="off"':'';
  return '<label class="tv-model-row"><span class="tv-muted">'+label+'</span><input class="tv-input" data-mpf="'+name+'"'+t+ac+' value="'+esc(val==null?'':String(val))+'"'+(ph?' placeholder="'+esc(ph)+'"':'')+'></label>';
}
function stMpCheck(label,name,on){
  return '<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" data-mpf="'+name+'"'+(on?' checked':'')+'> <span>'+label+'</span></label>';
}
function stMpSelect(label,name,val,opts){
  var inner=opts.map(function(o){return '<option value="'+esc(o[0])+'"'+(String(val||'')===o[0]?' selected':'')+'>'+esc(o[1])+'</option>'}).join('');
  return '<label class="tv-model-row"><span class="tv-muted">'+label+'</span><select class="tv-select" data-mpf="'+name+'">'+inner+'</select></label>';
}
function stMpRowHtml(kind,p,idx,total){
  var title=p.name||p.model||('通道 #'+(idx+1));var badge=idx===0?'主通道':'备用通道 '+idx;
  var summary='<summary><span class="tv-badge '+(p.enabled?'green':'')+'">'+badge+'</span>'
    +'<span class="tv-mp-sum">'+esc(title)+(p.model?(' · '+esc(p.model)):'')+(p.endpointUrl?(' · '+esc(p.endpointUrl)):'')+'</span>'
    +'<input type="checkbox" data-mp-enable="1" title="启用该通道"'+(p.enabled?' checked':'')+'>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-toggle="1">编辑</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="test">测试</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="up"'+(idx===0?' disabled':'')+'>上移</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="down"'+(idx===total-1?' disabled':'')+'>下移</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="del">删除</button></summary>';
  var body='<div class="tv-mp-body"><div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))">'
    +stMpField('名称','name',p.name,'text','例如 主通道')
    +stMpField('完整接口地址','endpointUrl',p.endpointUrl,'text',kind==='embed'?'api.example.com/v1/embed':(kind==='rerank'?'api.example.com/v1/rerank':'api.example.com/v1/chat/completions'))
    +stMpField('密钥（留空表示不修改）','apiKey',p.apiKey,'password',p._hasKey?(p._masked||'已保存'):'尚未设置')
    +'</div><div class="tv-muted">请填写完整接口地址（不自动补全），例如 api.example.com/v1/chat/completions</div>'
    +'<label class="tv-model-row"><span class="tv-muted">模型名</span><div class="tv-row" style="display:flex;gap:6px;align-items:center">'
    +'<input class="tv-input" data-mpf="model" value="'+esc(p.model)+'" placeholder="模型名称" style="flex:1;min-width:160px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="models">获取模型</button></div></label>';
  if(p._modelMsg)body+='<div class="tv-muted">'+esc(p._modelMsg)+'</div>';
  if(p._models&&p._models.length){
    body+='<label class="tv-model-row"><span class="tv-muted">已获取模型（共 '+p._models.length+' 个）</span>'
      +'<select class="tv-select" data-mp-models="1"><option value="">从已获取的模型中选择</option>'
      +p._models.map(function(m){return '<option value="'+esc(m)+'">'+esc(m)+'</option>'}).join('')+'</select></label>';
  }
  var fb=p.fallbackModels||[];
  body+='<div class="tv-mp-fb"><b style="color:var(--text)">同通道降级队列</b><span>主模型失败时按顺序尝试</span></div>';
  if(fb.length){
    body+='<div class="tv-row" style="display:flex;gap:6px;flex-wrap:wrap">';
    fb.forEach(function(m,i){
      body+='<span class="tv-badge">'+esc(m)+'</span>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-fb-up="'+i+'"'+(i===0?' disabled':'')+'>上移</button>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-fb-down="'+i+'"'+(i===fb.length-1?' disabled':'')+'>下移</button>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-fb-del="'+i+'">移除</button>';
    });
    body+='</div>';
  }else body+='<div class="tv-muted">未配置降级模型。</div>';
  body+='<div class="tv-row" style="display:flex;gap:6px;align-items:center">'
    +'<input class="tv-input" data-mp-fb-new="1" placeholder="填入降级模型名称" style="max-width:260px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-mp-action="fb-add">加入降级队列</button></div>';
  if(kind==='embed'){
    body+='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">'+stMpField('向量维度','dimensions',p.dimensions,'number','例如 1024')+'</div>'
      +stMpCheck('非对称检索（查询与文档使用不同向量）','asymmetric',Boolean(p.asymmetric));
  }
  if(kind==='chat'||kind==='vision'){
    body+='<div class="tv-row" style="display:flex;gap:12px;flex-wrap:wrap">'+stMpCheck('支持思考','supportsThinking',Boolean(p.supportsThinking))+stMpCheck('支持图片输入','supportsVision',Boolean(p.supportsVision))+'</div>'
      +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">'
      +stMpSelect('思考深度','defaultThinkingLevel',p.defaultThinkingLevel,ST_MP_LEVELS)
      +stMpField('上下文长度','contextLength',p.contextLength,'number','例如 128000')
      +stMpField('最大输出','maxOutputTokens',p.maxOutputTokens,'number','例如 8192')+'</div>';
  }
  body+=stMpField('超时(ms)','timeoutMs',p.timeoutMs,'number','例如 60000');
  if(p._testHtml)body+='<div class="tv-list" style="margin-top:4px">'+p._testHtml+'</div>';
  body+='</div>';
  return '<details class="tv-mp-row" data-mp-id="'+esc(p.id)+'" data-mp-kind="'+kind+'"'+(p._open?' open':'')+'>'+summary+body+'</details>';
}
function stMpGroupHtml(g){
  var cfg=stMpState.cfg||stMpEmpty();var list=stMpProviders(g.kind);
  var html='<div class="tv-mp-group" data-mp-kind="'+g.kind+'"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<b>'+esc(g.label)+'</b><span class="tv-muted" style="flex:1">'+esc(g.hint)+'</span>';
  if(g.kind==='rerank'){
    html+='<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" data-mp-rerank="enabled"'+(cfg.rerank.enabled?' checked':'')+'> <span>启用精排</span></label>'
      +'<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center"><span class="tv-muted">精排结果数</span><input class="tv-input" data-mp-rerank="topN" type="number" min="1" max="20" value="'+esc(cfg.rerank.topN)+'" style="width:80px"></label>';
  }
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-mp-add="'+g.kind+'">+ 新增通道</button></div>';
  if(!list.length)html+='<div class="tv-muted">还没有配置通道，点右上角新增。</div>';
  else html+=list.map(function(p,i){return stMpRowHtml(g.kind,p,i,list.length)}).join('');
  return html+'</div>';
}
function stMpRender(){
  var box=$('#stMpMount');if(!box)return;
  box.innerHTML='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><b>多通道模型配置</b><span class="tv-muted">四组模型均可配置多个备用通道，主通道失败时按顺序自动降级；密钥加密保存且不回显。</span></div>'
    +ST_MP_GROUPS.map(stMpGroupHtml).join('')
    +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button type="button" class="tv-btn tv-btn-primary" id="stMpSave">保存多通道模型配置</button><span class="tv-muted">保存后立即生效。</span></div>';
  var save=$('#stMpSave');if(save)save.onclick=function(){stMpSave(save)};
}
function stMpHarvest(){
  var box=$('#stMpMount');if(!box||!stMpState.cfg)return;
  $$('#stMpMount details[data-mp-id]').forEach(function(row){
    var kind=row.getAttribute('data-mp-kind');var pro=stMpFind(kind,row.getAttribute('data-mp-id'));if(!pro)return;
    pro._open=Boolean(row.open);
    var en=row.querySelector('summary [data-mp-enable]');if(en)pro.enabled=Boolean(en.checked);
    $$('[data-mpf]',row).forEach(function(el){
      var k=el.getAttribute('data-mpf');
      if(el.type==='checkbox'){pro[k]=Boolean(el.checked);return}
      var v=String(el.value||'');
      if(k==='apiKey'){var tv=v.trim();if(tv&&!/\*{3,}/.test(tv))pro.apiKey=tv;return}
      if(k==='timeoutMs'||k==='dimensions'||k==='contextLength'||k==='maxOutputTokens'){var t=v.trim(),n=Number(t);pro[k]=(t!==''&&isFinite(n)&&n>0)?Math.floor(n):'';return}
      if(k==='defaultThinkingLevel'){pro[k]=v||'';return}
      pro[k]=v.trim();
    });
  });
  var rr=stMpState.cfg.rerank;
  var enEl=$('#stMpMount [data-mp-rerank="enabled"]');if(enEl)rr.enabled=Boolean(enEl.checked);
  var topEl=$('#stMpMount [data-mp-rerank="topN"]');if(topEl){var n=Number(topEl.value);if(isFinite(n)&&n>=1)rr.topN=Math.min(20,Math.floor(n))}
}
function stMpPayloadProvider(p){
  var out={id:p.id,name:p.name,endpointUrl:p.endpointUrl,model:p.model,enabled:p.enabled!==false,fallbackModels:(p.fallbackModels||[]).slice()};
  if(p.apiKey&&!/\*{3,}/.test(p.apiKey))out.apiKey=p.apiKey;
  ['dimensions','timeoutMs','contextLength','maxOutputTokens'].forEach(function(k){if(typeof p[k]==='number'&&isFinite(p[k])&&p[k]>0)out[k]=Math.floor(p[k])});
  ['asymmetric','supportsThinking','supportsVision'].forEach(function(k){if(p[k]!==undefined)out[k]=Boolean(p[k])});
  if(p.defaultThinkingLevel)out.defaultThinkingLevel=p.defaultThinkingLevel;
  return out;
}
async function stMpSave(btn){
  stMpHarvest();if(btn){btn.disabled=true;btn.textContent='正在保存…'}
  try{
    var cfg=stMpState.cfg||stMpEmpty();
    var payload={modelConfig:{version:2,chat:stMpProviders('chat').map(stMpPayloadProvider),vision:stMpProviders('vision').map(stMpPayloadProvider),embed:stMpProviders('embed').map(stMpPayloadProvider),rerank:{enabled:Boolean(cfg.rerank.enabled),topN:Number(cfg.rerank.topN)||6,providers:stMpProviders('rerank').map(stMpPayloadProvider)}}};
    var updated=await TV.api('PUT','/api/settings',payload);
    stState.settings=updated||payload;
    if(typeof stFillSettings==='function')stFillSettings(stState.settings);
    TV.toast('多通道模型配置已保存','ok');
  }catch(e){TV.toast(e.message||'保存失败','err')}
  if(btn){btn.disabled=false;btn.textContent='保存多通道模型配置'}
}
function stMpAddProvider(kind){
  stMpHarvest();var list=stMpProviders(kind);
  var p={id:kind+'-'+Date.now().toString(36)+'-'+(list.length+1),name:list.length?('备用通道 '+list.length):'主通道',endpointUrl:'',model:'',enabled:true,apiKey:'',_hasKey:false,_masked:'',fallbackModels:[],_models:null,_modelMsg:'',_testHtml:'',_open:true};
  if(kind==='embed'){p.dimensions='';p.asymmetric=false}
  else if(kind==='chat'||kind==='vision'){p.supportsThinking=false;p.supportsVision=false;p.contextLength='';p.maxOutputTokens='';p.defaultThinkingLevel=''}
  p.timeoutMs='';list.push(p);stMpRender();
}
function stMpRowAction(kind,pro,act,btn,row){
  if(act==='up'||act==='down'){
    stMpHarvest();var list=stMpProviders(kind),i=list.indexOf(pro),j=act==='up'?i-1:i+1;
    if(i<0||j<0||j>=list.length)return;
    list[i]=list[j];list[j]=pro;stMpRender();return;
  }
  if(act==='del'){
    stMpHarvest();
    TV.confirmDialog('删除模型通道','删除后该通道不再参与调用，确定删除「'+String(pro.name||pro.model||'未命名通道')+'」吗？').then(function(yes){
      if(!yes)return;var list=stMpProviders(kind),i=list.indexOf(pro);if(i>=0)list.splice(i,1);stMpRender();
    });
    return;
  }
  if(act==='fb-add'){
    stMpHarvest();var inp=row?row.querySelector('[data-mp-fb-new]'):null;var name=inp?String(inp.value||'').trim():'';
    if(!name){TV.toast('请填写要加入降级队列的模型名称','warn');return}
    if(name===pro.model){TV.toast('降级模型不能与主模型相同','warn');return}
    pro.fallbackModels=pro.fallbackModels||[];
    if(pro.fallbackModels.indexOf(name)>=0){TV.toast('该模型已在降级队列中','warn');return}
    pro.fallbackModels.push(name);stMpRender();return;
  }
  if(act==='models'){
    stMpHarvest();if(btn){btn.disabled=true;btn.textContent='获取中…'}
    TV.api('POST','/api/settings/list-models',{endpointUrl:pro.endpointUrl,apiKey:pro.apiKey||'',providerId:pro.id,kind:kind}).then(function(res){
      var models=(res&&res.models)||[];pro._models=models;
      pro._modelMsg=models.length?('已获取 '+models.length+' 个模型，可在下方下拉中选择'):('上游未返回模型清单'+((res&&res.errorDetail)?('：'+res.errorDetail):''));
      stMpRender();
    }).catch(function(e){if(btn){btn.disabled=false;btn.textContent='获取模型'}TV.toast('获取模型失败：'+(e.message||'请检查地址与密钥'),'err')});
    return;
  }
  if(act==='test'){
    stMpHarvest();if(btn){btn.disabled=true;btn.textContent='测试中…'}
    TV.api('POST','/api/settings/test-ai',{kind:kind,providerId:pro.id,provider:stMpPayloadProvider(pro)}).then(function(res){
      res=res||{ok:false,errorDetail:'未返回测试结果'};
      if(!res.targetUrl&&res.endpointUrl)res.targetUrl=res.endpointUrl;
      pro._testHtml=typeof stDiagCardHtml==='function'?stDiagCardHtml(kind,res):'';pro._open=true;
      stMpRender();TV.toast(res.ok?'连通成功':'连通失败',res.ok?'ok':'warn');
    }).catch(function(e){if(btn){btn.disabled=false;btn.textContent='测试'}TV.toast('连通测试未通过：'+(e.message||'请检查配置后重试'),'err')});
  }
}
function stMpClick(ev){
  var t=ev.target;if(!t||!t.closest)return;
  var toggle=t.closest('[data-mp-toggle]');
  if(toggle){
    ev.preventDefault();var row0=toggle.closest('details[data-mp-id]');
    if(row0){row0.open=!row0.open;var p0=stMpFind(row0.getAttribute('data-mp-kind'),row0.getAttribute('data-mp-id'));if(p0)p0._open=Boolean(row0.open)}
    return;
  }
  var act=t.closest('[data-mp-action]');
  if(act){
    ev.preventDefault();var row=act.closest('details[data-mp-id]');if(!row)return;
    var kind=row.getAttribute('data-mp-kind'),pro=stMpFind(kind,row.getAttribute('data-mp-id'));
    if(pro)stMpRowAction(kind,pro,act.getAttribute('data-mp-action'),act,row);
    return;
  }
  var add=t.closest('[data-mp-add]');if(add){stMpAddProvider(add.getAttribute('data-mp-add'));return}
  var up=t.closest('[data-mp-fb-up]'),down=t.closest('[data-mp-fb-down]'),del=t.closest('[data-mp-fb-del]');
  if(up||down||del){
    ev.preventDefault();var r=t.closest('details[data-mp-id]');if(!r)return;
    var p=stMpFind(r.getAttribute('data-mp-kind'),r.getAttribute('data-mp-id'));if(!p)return;
    stMpHarvest();var fb=p.fallbackModels||[];
    if(up){var iu=Number(up.getAttribute('data-mp-fb-up'));if(iu>0){var tmp=fb[iu-1];fb[iu-1]=fb[iu];fb[iu]=tmp}}
    else if(down){var idn=Number(down.getAttribute('data-mp-fb-down'));if(idn<fb.length-1){var tmp2=fb[idn+1];fb[idn+1]=fb[idn];fb[idn]=tmp2}}
    else{var idel=Number(del.getAttribute('data-mp-fb-del'));fb.splice(idel,1)}
    p.fallbackModels=fb;stMpRender();
  }
}
function stMpChange(ev){
  var t=ev.target;if(!t||!t.closest)return;
  if(t.closest('[data-mp-enable]')){stMpHarvest();stMpRender();return}
  var rrEl=t.closest('[data-mp-rerank]');
  if(rrEl){
    stMpHarvest();var which=rrEl.getAttribute('data-mp-rerank');
    if(which==='enabled')stMpState.cfg.rerank.enabled=Boolean(rrEl.checked);
    else if(which==='topN'){var n=Number(rrEl.value);if(isFinite(n)&&n>=1)stMpState.cfg.rerank.topN=Math.min(20,Math.floor(n))}
    return;
  }
  var sel=t.closest('[data-mp-models]');
  if(sel&&sel.value){
    stMpHarvest();var row=sel.closest('details[data-mp-id]');
    var pro=row?stMpFind(row.getAttribute('data-mp-kind'),row.getAttribute('data-mp-id')):null;
    if(pro){pro.model=String(sel.value||'');stMpRender()}
  }
}
function stMpMount(){
  var box=$('#stMpMount');if(!box)return;
  if(!box.getAttribute('data-mp-wired')){box.setAttribute('data-mp-wired','1');box.addEventListener('click',stMpClick);box.addEventListener('change',stMpChange)}
  if(!stMpState.cfg)stMpState.cfg=stMpEmpty();stMpRender();
}
function stV2Fill(s){
  s=s||{};
  if(s.modelConfig&&typeof s.modelConfig==='object')stMpState.cfg=stMpNormalize(s.modelConfig);
  else if(!stMpState.cfg)stMpState.cfg=stMpEmpty();
  stMpRender();
}
`
