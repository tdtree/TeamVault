/**
 * 设置视图附：检索精排模型（可选）配置块 —— 启用开关、与向量检索模型共用、精排结果数与单独连通测试。
 * 导出的 JS 片段被 settings-models.ts 拼进同一个闭包，复用其中的 $、stSameOn、stShowEl、stKeyField、stRunTestTargets。
 */
export const settingsRerankJs = String.raw`
var stRerankOpen=false;

/* 精排配置块：默认关闭，未启用时内容折叠，可点「展开设置」查看与编辑，保存始终提交全部字段 */
function stRerankCardHtml(){
  var sub='margin-top:8px;padding:10px';
  var html='<div class="tv-card" id="stRerankCard" style="'+sub+'">'
   +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
   +'<b style="flex:1">检索精排模型（可选）</b>'
   +'<span class="tv-badge" id="stRerankState">未启用</span>'
   +'<label class="tv-row" style="gap:4px"><input type="checkbox" id="stRerankEnabled"> <span>启用精排</span></label>'
   +'<button type="button" class="tv-btn tv-btn-ghost" id="stRerankToggle">展开设置</button></div>'
   +'<div class="tv-muted">开启后先粗筛召回结果再做精排重排，答案更贴合提问；默认关闭，不影响现有检索效果。</div>'
   +'<div id="stRerankBody" hidden>'
   +'<label class="tv-row" style="margin-top:6px"><input type="checkbox" id="stRerankSame" checked> <span>与向量检索模型共用地址与密钥</span></label>'
   +'<div class="tv-muted" id="stRerankSameHint">当前复用向量检索模型的地址与密钥</div>'
   +'<div class="tv-model-fields" id="stRerankConn">'
   +'<label class="tv-model-row"><span class="tv-muted">接口地址</span><input class="tv-input tv-model-input-wide" id="stRerankBaseUrl" placeholder="接口地址"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">API Key（留空表示不修改）</span><input class="tv-input tv-model-input-wide" id="stRerankKey" type="password" autocomplete="off" placeholder="尚未设置"><span class="tv-muted" id="stRerankKeyHint"></span></label>'
   +'</div>'
   +'<div class="tv-model-fields">'
   +'<label class="tv-model-row"><span class="tv-muted">模型名称</span><input class="tv-input tv-model-input-wide" id="stRerankModel" placeholder="例如 BAAI/bge-reranker-v2-m3"></label>'
   +'</div>'
   +'<label class="tv-model-row" style="margin-top:8px;max-width:220px"><span class="tv-muted">精排结果数（1-50）</span><input class="tv-input" id="stRerankTopN" type="number" min="1" max="50" placeholder="6"></label>'
   +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
   +'<button type="button" class="tv-btn tv-btn-ghost" id="stRerankTestBtn">测试精排连通</button>'
   +'<span class="tv-muted">只测试精排模型本身，不影响上面三组模型</span></div>'
   +'<div class="tv-list" id="stRerankTestResult" style="margin-top:6px"></div>'
   +'</div></div>';
  return html;
}

function stRerankExpanded(){return stSameOn('stRerankEnabled')||stRerankOpen}

function stSyncRerank(){
  var on=stSameOn('stRerankEnabled');
  var same=stSameOn('stRerankSame');
  var body=$('#stRerankBody');
  if(body){if(stRerankExpanded())body.removeAttribute('hidden');else body.setAttribute('hidden','hidden')}
  stShowEl($('#stRerankConn'),!same);
  stShowEl($('#stRerankSameHint'),same);
  var kh=$('#stRerankKeyHint');
  if(kh&&same)kh.textContent='';
  var tg=$('#stRerankToggle');
  if(tg){
    if(on)tg.setAttribute('hidden','hidden');
    else{tg.removeAttribute('hidden');tg.textContent=stRerankOpen?'收起设置':'展开设置'}
  }
  var label=$('#stRerankState');
  if(label)label.textContent=on?'已启用':'未启用';
}

function stFillRerankFields(s){
  s=s||{};
  var set=function(id,val){var el=$('#'+id);if(el)el.value=val==null?'':String(val)};
  var chk=function(id,v){var el=$('#'+id);if(el)el.checked=Boolean(v)};
  chk('stRerankEnabled',s.rerank_enabled);
  var sameVal=(s.rerank_same_as_embed==null?true:Boolean(s.rerank_same_as_embed));
  chk('stRerankSame',sameVal);
  set('stRerankBaseUrl',s.rerank_base_url||'');
  set('stRerankModel',s.rerank_model||'');
  set('stRerankTopN',s.rerank_top_n!=null?s.rerank_top_n:6);
  stKeyField('stRerankKey','stRerankKeyHint',Boolean(s.rerank_api_key_set),s.rerank_api_key_masked||'');
  stSyncRerank();
}

function stWireRerank(){
  var en=$('#stRerankEnabled');
  if(en)en.onchange=function(){stSyncRerank()};
  var same=$('#stRerankSame');
  if(same)same.onchange=function(){stSyncRerank()};
  var tg=$('#stRerankToggle');
  if(tg)tg.onclick=function(){
    if(stSameOn('stRerankEnabled')){stRerankOpen=true}
    else stRerankOpen=!stRerankOpen;
    stSyncRerank();
  };
  var tBtn=$('#stRerankTestBtn');
  if(tBtn)tBtn.onclick=function(){
    stRunTestTargets(['rerank'],tBtn,'stRerankTestResult','测试精排连通','正在测试精排连通…');
  };
  stSyncRerank();
}

/* 精排配置字段装配（保存时调用）；共用模式下地址留空则沿用已保存值 */
function stCollectRerankPayload(){
  var val=function(id){var el=$('#'+id);return el?String(el.value||'').trim():''};
  var enabled=stSameOn('stRerankEnabled');
  var same=stSameOn('stRerankSame');
  var base=val('stRerankBaseUrl');
  var model=val('stRerankModel');
  var topN=Number(val('stRerankTopN')||6);
  if(!isFinite(topN)||topN<1)topN=6;
  if(topN>50)topN=50;
  if(same&&!base){
    var prev=(stState&&stState.settings)||{};
    if(prev.rerank_base_url)base=String(prev.rerank_base_url);
  }
  var key=stReadKey('stRerankKey');
  return {
    enabled:enabled,same:same,base:base,model:model,topN:topN,key:key,
    payload:{
      rerank_enabled:enabled,
      rerank_same_as_embed:same,
      rerank_base_url:base,
      rerank_model:model,
      rerank_top_n:topN
    }
  };
}
`
