/**
 * 设置视图附二：对话模型 / 视觉识字模型 / 向量检索模型三组独立配置、三路连通测试与索引重建。
 * 导出的 JS 片段被 settings.ts 拼进同一个闭包，直接复用其中的辅助函数与 stState。
 */
export const settingsModelsJs = String.raw`
var AI_PRESETS={
  siliconflow:{base_url:'https:'+'//api.siliconflow.cn/v1',chat_model:'Qwen/Qwen2.5-32B-Instruct',vision_model:'Qwen/Qwen2.5-VL-72B-Instruct',embed_model:'BAAI/bge-m3'},
  bailian:{base_url:'https:'+'//dashscope.aliyuncs.com/compatible-mode/v1',chat_model:'qwen-plus',vision_model:'qwen-vl-max',embed_model:'text-embed'+'ding-v3'},
  deepseek:{base_url:'https:'+'//api.deepseek.com/v1',chat_model:'deepseek-chat'},
  custom:{}
};

function stKeyField(inputId,hintId,isSet,masked){
  var el=$('#'+inputId);
  if(el){el.value='';el.placeholder=isSet?(masked||'已保存'):'尚未设置'}
  var hint=$('#'+hintId);
  if(hint)hint.textContent=isSet?('已配置：'+(masked||'已保存')+'，留空表示不修改'):'未配置，请填写 API Key';
}
function stSameOn(id){var el=$('#'+id);return Boolean(el&&el.checked)}
function stShowEl(el,show){if(!el)return;if(show)el.removeAttribute('hidden');else el.setAttribute('hidden','hidden')}
function stSyncSame(){
  var vs=stSameOn('stVisionSame'),es=stSameOn('stEmbedSame');
  stShowEl($('#stVisionConn'),!vs);stShowEl($('#stVisionSameHint'),vs);
  stShowEl($('#stEmbedConn'),!es);stShowEl($('#stEmbedSameHint'),es);
  var vh=$('#stVisionKeyHint');if(vh&&vs)vh.textContent='';
}

function stAiCardHtml(){
  var grid='display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));margin-top:8px';
  var sub='margin-top:8px;padding:10px';
  var html='<b>智能服务与识字预算</b>'
   +'<p class="tv-muted">对话、视觉识字、向量检索三组模型可分别配置接口地址与密钥；密钥加密保存且不回显。三组模型都就绪后可一键测通，扫描页识字按每日页数预算熔断。</p>'
   +'<div class="tv-card" style="'+sub+'"><b>对话模型</b>'
   +'<div class="tv-grid" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">服务商预设</span><select class="tv-select" id="stChatPreset">'
   +'<option value="">请选择预设（可自动填充）</option><option value="siliconflow">硅基流动</option><option value="bailian">阿里云百炼</option><option value="deepseek">DeepSeek</option><option value="custom">自定义</option></select></label>'
   +'<label class="tv-row"><span class="tv-muted">接口地址</span><input class="tv-input" id="stChatBaseUrl" placeholder="接口地址"></label>'
   +'<label class="tv-row"><span class="tv-muted">模型名称</span><input class="tv-input" id="stChatModel" placeholder="例如 qwen-plus"></label>'
   +'<label class="tv-row"><span class="tv-muted">API Key（留空表示不修改）</span><input class="tv-input" id="stChatKey" type="password" autocomplete="off"><span class="tv-muted" id="stChatKeyHint"></span></label>'
   +'</div></div>'
   +'<div class="tv-card" style="'+sub+'"><b>视觉识字模型</b>'
   +'<label class="tv-row" style="margin-top:6px"><input type="checkbox" id="stVisionSame"> <span>与对话模型共用地址与密钥</span></label>'
   +'<div class="tv-muted" id="stVisionSameHint" hidden>当前复用对话模型的接口地址与 API Key</div>'
   +'<div class="tv-grid" id="stVisionConn" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">接口地址</span><input class="tv-input" id="stVisionBaseUrl" placeholder="接口地址"></label>'
   +'<label class="tv-row"><span class="tv-muted">API Key（留空表示不修改）</span><input class="tv-input" id="stVisionKey" type="password" autocomplete="off"><span class="tv-muted" id="stVisionKeyHint"></span></label>'
   +'</div>'
   +'<div class="tv-grid" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">模型名称</span><input class="tv-input" id="stVisionModel" placeholder="识字用的视觉模型"></label>'
   +'</div></div>'
   +'<div class="tv-card" style="'+sub+'"><b>向量检索模型</b>'
   +'<label class="tv-row" style="margin-top:6px"><input type="checkbox" id="stEmbedSame"> <span>与对话模型共用地址与密钥</span></label>'
   +'<div class="tv-muted" id="stEmbedSameHint" hidden>当前复用对话模型的接口地址与 API Key</div>'
   +'<div class="tv-grid" id="stEmbedConn" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">接口地址</span><input class="tv-input" id="stEmbedBaseUrl" placeholder="接口地址"></label>'
   +'<label class="tv-row"><span class="tv-muted">API Key（留空表示不修改）</span><input class="tv-input" id="stEmbedKey" type="password" autocomplete="off"><span class="tv-muted" id="stEmbedKeyHint"></span></label>'
   +'</div>'
   +'<div class="tv-grid" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">模型名称</span><input class="tv-input" id="stEmbedModel" placeholder="语义检索用的向量模型"></label>'
   +'</div>'
   +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
   +'<button type="button" class="tv-btn tv-btn-ghost" id="stReindexBtn">重建知识库索引</button>'
   +'<span class="tv-muted" id="stReindexInfo">更换向量模型后需要重建索引，已有切片才会按新模型重新计算。</span></div>'
   +'</div>'
   +'<div class="tv-grid" style="'+grid+'">'
   +'<label class="tv-row"><span class="tv-muted">相似度阈值（0-1）</span><input class="tv-input" id="stSimilarity" type="number" step="0.01" min="0" max="1"></label>'
   +'<label class="tv-row"><span class="tv-muted">单文件识字页数上限</span><input class="tv-input" id="stMaxPages" type="number" min="0"></label>'
   +'<label class="tv-row"><span class="tv-muted">每日总页数预算</span><input class="tv-input" id="stDailyBudget" type="number" min="0"></label>'
   +'<label class="tv-row"><span class="tv-muted">发票账龄预警天数</span><input class="tv-input" id="stAgingDays" type="number" min="0"></label>'
   +'<label class="tv-row"><span class="tv-muted">资料夹自动同步间隔（分钟）</span><input class="tv-input" id="stScanMin" type="number" min="1"></label>'
   +'</div>'
   +'<div class="tv-muted" id="stBudgetInfo" style="margin-top:6px"></div>'
   +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
   +'<button type="button" class="tv-btn tv-btn-primary" id="stSaveAi">保存智能服务与预算</button>'
   +'<button type="button" class="tv-btn tv-btn-ghost" id="stTestAi">三路连通测试</button></div>'
   +'<div class="tv-list" id="stTestResult" style="margin-top:6px"></div>';
  return html;
}
function stMountAiCard(){
  var box=$('#stAiCard');
  if(box)box.innerHTML=stAiCardHtml();
}

function stFillAiFields(s){
  s=s||{};
  var set=function(id,val){var el=$('#'+id);if(el)el.value=val==null?'':String(val)};
  var chk=function(id,v){var el=$('#'+id);if(el)el.checked=Boolean(v)};
  var chatBase=s.chat_base_url!=null&&s.chat_base_url!==''?s.chat_base_url:(s.base_url||'');
  set('stChatBaseUrl',chatBase);
  set('stChatModel',s.chat_model||'');
  var chatSet=s.chat_api_key_set!=null?Boolean(s.chat_api_key_set):Boolean(s.api_key_set);
  var chatMasked=s.chat_api_key_masked||s.api_key_masked||'';
  stKeyField('stChatKey','stChatKeyHint',chatSet,chatMasked);
  chk('stVisionSame',s.vision_same_as_chat);
  set('stVisionBaseUrl',s.vision_base_url||'');
  set('stVisionModel',s.vision_model||'');
  stKeyField('stVisionKey','stVisionKeyHint',Boolean(s.vision_api_key_set),s.vision_api_key_masked||'');
  chk('stEmbedSame',s.embed_same_as_chat);
  set('stEmbedBaseUrl',s.embed_base_url||'');
  set('stEmbedModel',s.embed_model||'');
  stKeyField('stEmbedKey','stEmbedKeyHint',Boolean(s.embed_api_key_set),s.embed_api_key_masked||'');
  set('stSimilarity',s[K_SIM]!=null?s[K_SIM]:'');
  set('stMaxPages',s[K_MAX_PAGES]!=null?s[K_MAX_PAGES]:'');
  set('stDailyBudget',s[K_BUDGET]!=null?s[K_BUDGET]:'');
  set('stAgingDays',s[K_AGING]!=null?s[K_AGING]:'');
  set('stScanMin',s[K_SCAN]!=null?s[K_SCAN]:'');
  var info=$('#stBudgetInfo');
  if(info)info.textContent='今日已用识字页数：'+(s[K_TODAY]||0)+' / '+(s[K_BUDGET]||0)+' 页 · 单文件上限 '+(s[K_MAX_PAGES]||0)+' 页 · 发票账龄预警 '+(s[K_AGING]||60)+' 天';
  stSyncSame();
}

/* ---------- 三路连通测试 ---------- */
var ST_AI_FAMILIES=[['chat','对话模型'],['vision','视觉识字模型'],['embed','向量检索模型']];
function stRenderTestResult(res){
  res=res||{};
  var html='';
  ST_AI_FAMILIES.forEach(function(f){
    var r=res[f[0]]||{};
    var ok=Boolean(r.ok);
    html+='<div class="tv-row" data-ai-test="'+f[0]+'" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid #F1F5F9">';
    html+='<b>'+f[1]+'</b>';
    html+='<span class="tv-badge '+(ok?'green':'red')+'">'+(ok?'连通成功':'连通失败')+'</span>';
    if(r.model)html+='<span class="tv-muted">模型：'+esc(r.model)+'</span>';
    if(r.ms!=null)html+='<span class="tv-muted">耗时 '+esc(r.ms)+' 毫秒</span>';
    if(r.dimension!=null)html+='<span class="tv-muted">向量维度 '+esc(r.dimension)+'</span>';
    if(r.status)html+='<span class="tv-muted">状态码 '+esc(r.status)+'</span>';
    if(!ok&&r.error)html+='<span class="tv-error">'+esc(String(r.error).slice(0,140))+'</span>';
    html+='</div>';
  });
  var box=$('#stTestResult');
  if(box)box.innerHTML=html;
  var allOk=Boolean(res.chat&&res.chat.ok&&res.vision&&res.vision.ok&&res.embed&&res.embed.ok);
  TV.toast(allOk?'三路连通测试全部通过':'三路连通测试有未通过的模型',allOk?'ok':'warn');
}
async function stRunTestAll(btn){
  var oldLabel=btn?btn.textContent:'三路连通测试';
  if(btn){btn.disabled=true;btn.textContent='正在测试三路连通…'}
  var box=$('#stTestResult');
  if(box)box.innerHTML='<span class="tv-muted">正在逐个测试三组模型，请稍候…</span>';
  try{
    var res=await TV.api('POST','/api/settings/test-ai',{});
    stRenderTestResult(res);
  }catch(e){
    var msg=(e&&e.message)||'请检查配置后重试';
    if(box)box.innerHTML='<span class="tv-error">三路连通测试未通过：'+esc(msg)+'</span>';
    TV.toast('三路连通测试未通过：'+msg,'err');
  }
  if(btn){btn.disabled=false;btn.textContent=oldLabel||'三路连通测试'}
}

/* ---------- 重建知识库索引 ---------- */
async function stRunReindex(){
  var btn=$('#stReindexBtn');
  var info=$('#stReindexInfo');
  if(btn){btn.disabled=true;btn.textContent='正在重建索引…'}
  if(info)info.textContent='正在按当前向量模型重新计算全部知识库切片，请稍候…';
  try{
    var r=await TV.api('POST','/api/kb/reindex',{});
    r=r||{};
    var updated=(r.updatedChunks!=null?r.updatedChunks:0);
    var dim=(r.dimension!=null?r.dimension:'-');
    var ms=(r.ms!=null?r.ms:0);
    var msg='索引重建完成：更新 '+updated+' 条切片，维度 '+dim+'，耗时 '+ms+'ms';
    if(info)info.textContent=msg;
    TV.toast(msg,'ok');
  }catch(e){
    var err=(e&&e.message)||'请稍后重试';
    if(info)info.textContent='索引重建失败：'+err;
    TV.toast('索引重建失败：'+err,'err');
  }
  if(btn){btn.disabled=false;btn.textContent='重建知识库索引'}
}

/* ---------- 保存三组模型配置 ---------- */
async function stSaveAi(){
  var btn=$('#stSaveAi');if(!btn)return;
  var val=function(id){var el=$('#'+id);return el?String(el.value||'').trim():''};
  var prev=stState.settings||{};
  var chatBase=val('stChatBaseUrl'),chatModel=val('stChatModel'),chatKey=val('stChatKey');
  var visionSame=stSameOn('stVisionSame'),visionBase=val('stVisionBaseUrl'),visionModel=val('stVisionModel'),visionKey=val('stVisionKey');
  var embedSame=stSameOn('stEmbedSame'),embedBase=val('stEmbedBaseUrl'),embedModel=val('stEmbedModel'),embedKey=val('stEmbedKey');
  if(!chatBase||!chatModel||!visionModel||!embedModel){
    TV.toast('请填写对话模型的接口地址与三组模型名称','warn');return;
  }
  if(!visionSame&&!visionBase){TV.toast('请填写视觉识字模型的接口地址','warn');return}
  if(!embedSame&&!embedBase){TV.toast('请填写向量检索模型的接口地址','warn');return}
  var payload={};
  payload.chat_base_url=chatBase;
  payload.chat_model=chatModel;
  if(chatKey)payload.chat_api_key=chatKey;
  payload.vision_same_as_chat=visionSame;
  payload.vision_model=visionModel;
  if(!visionSame){payload.vision_base_url=visionBase;if(visionKey)payload.vision_api_key=visionKey}
  payload.embed_same_as_chat=embedSame;
  payload.embed_model=embedModel;
  if(!embedSame){payload.embed_base_url=embedBase;if(embedKey)payload.embed_api_key=embedKey}
  payload[K_SIM]=Number(val('stSimilarity')||0.5);
  payload[K_MAX_PAGES]=Number(val('stMaxPages'));
  payload[K_BUDGET]=Number(val('stDailyBudget'));
  payload[K_AGING]=Number(val('stAgingDays'));
  payload[K_SCAN]=Number(val('stScanMin')||3);
  /* 判断本次是否改动了向量检索模型：共用模式下对话地址/密钥变化同样影响向量模型 */
  var sameToggled=embedSame!==Boolean(prev.embed_same_as_chat);
  var embedModelChanged=embedModel!==String(prev.embed_model||'');
  var chatTouched=(chatBase!==String(prev.chat_base_url||prev.base_url||''))||Boolean(chatKey);
  var embedTouched=(embedBase!==String(prev.embed_base_url||''))||Boolean(embedKey);
  var embedChanged=embedSame?(sameToggled||embedModelChanged||chatTouched):(sameToggled||embedModelChanged||embedTouched);
  btn.disabled=true;
  try{
    var updated=await TV.api('PUT','/api/settings',payload);
    stState.settings=updated||payload;
    stFillSettings(stState.settings);
    TV.toast('智能服务与预算已保存','ok');
    btn.disabled=false;
    if(embedChanged){
      TV.confirmDialog('重建知识库索引','向量模型配置已更新，是否立即重建全部知识库向量索引？已有切片将按新模型重新计算。').then(function(yes){
        if(yes)stRunReindex();
      });
    }
  }catch(e){TV.toast(e.message||'保存失败','err');btn.disabled=false}
}

function stWireAi(){
  var preset=$('#stChatPreset');
  if(preset)preset.onchange=function(){
    var p=AI_PRESETS[preset.value];if(!p)return;
    var set=function(id,val){var el=$('#'+id);if(el&&val)el.value=val};
    set('stChatBaseUrl',p.base_url);
    set('stChatModel',p.chat_model);
    if(!stSameOn('stVisionSame'))set('stVisionBaseUrl',p.base_url);
    set('stVisionModel',p.vision_model);
    if(!stSameOn('stEmbedSame'))set('stEmbedBaseUrl',p.base_url);
    set('stEmbedModel',p.embed_model);
    if(preset.value==='deepseek')TV.toast('DeepSeek 暂未提供视觉与向量模型，可保留原配置或稍后单独填写','warn');
  };
  var vSame=$('#stVisionSame');if(vSame)vSame.onchange=stSyncSame;
  var eSame=$('#stEmbedSame');if(eSame)eSame.onchange=stSyncSame;
  stSyncSame();
  var saveAi=$('#stSaveAi');if(saveAi)saveAi.onclick=function(){stSaveAi()};
  var tAll=$('#stTestAi');if(tAll)tAll.onclick=function(){stRunTestAll(tAll)};
  var reindex=$('#stReindexBtn');if(reindex)reindex.onclick=function(){stRunReindex()};
}
`
