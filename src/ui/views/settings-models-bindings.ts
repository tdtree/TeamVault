/**
 * 设置视图附四：Gemini 地区限制绕行、各业务节点思考档位分配表与接口地址填写说明。
 * 导出的 JS 片段拼进设置视图同一闭包，复用 stMpState、stMpCommit、stMpRender。
 */
export const settingsModelsBindingsJs = String.raw`
var ST_BIND_NODES=[
  {key:'strict_qa',label:'严审查库查账'},
  {key:'general_office',label:'常规办公助手'},
  {key:'vision_ocr',label:'扫描件与图片识字'},
  {key:'batch_ingest',label:'批量分类与导入路由'},
  {key:'memory_compile',label:'记忆与技能纠偏迭代'},
  {key:'report_planner',label:'智能报表自动规划'},
  {key:'report_extract',label:'报表结构化精准抽取'},
  {key:'report_summarize',label:'决策摘要与跨板块简报'}
];
var ST_BIND_DEFAULT={strict_qa:'low',general_office:'low',vision_ocr:'low',batch_ingest:'minimal',memory_compile:'high',report_planner:'high',report_extract:'low',report_summarize:'medium'};
var stBindDraft=null;
function stBindReset(){stBindDraft=null}
function stBindEnsure(){
  if(!stMpState.cfg)stMpState.cfg=stMpEmpty();
  if(stBindDraft&&typeof stBindDraft==='object')return;
  stBindDraft={};
  var src=stMpState.cfg.nodeBindings&&typeof stMpState.cfg.nodeBindings==='object'?stMpState.cfg.nodeBindings:{};
  ST_BIND_NODES.forEach(function(n){
    var it=src[n.key]&&typeof src[n.key]==='object'?src[n.key]:{};
    stBindDraft[n.key]={providerId:it.providerId||'',thinkingLevel:it.thinkingLevel||ST_BIND_DEFAULT[n.key]||'low',
      useVisionWhenImagesPresent:it.useVisionWhenImagesPresent!==undefined?Boolean(it.useVisionWhenImagesPresent):n.key==='vision_ocr'};
  });
}
function stBindProviderOptions(selectedId){
  var seen={},items=[];
  ['chat','vision'].forEach(function(kind){
    stMpProviders(kind).forEach(function(p){
      if(!p.id||seen[p.id]||p.enabled===false)return;
      seen[p.id]=true;
      items.push({id:p.id,label:(p.name||p.model||p.id)+' · '+(kind==='chat'?'对话':'视觉')});
    });
  });
  if(selectedId&&!seen[selectedId]){
    var found=null;
    ['chat','vision'].forEach(function(kind){stMpProviders(kind).forEach(function(p){if(String(p.id)===String(selectedId))found=p})});
    if(found)items.push({id:selectedId,label:(found.name||found.model||selectedId)+'（当前已停用）'});
    else items.push({id:selectedId,label:String(selectedId)});
  }
  var html='<option value="">不指定（跟随默认）</option>';
  return html+items.map(function(it){
    return '<option value="'+esc(it.id)+'"'+(String(selectedId||'')===String(it.id)?' selected':'')+'>'+esc(it.label)+'</option>';
  }).join('');
}
function stBindNodeRowHtml(n){
  stBindEnsure();
  var d=stBindDraft[n.key]||{};
  var level=d.thinkingLevel||ST_BIND_DEFAULT[n.key]||'low';
  var useVision=d.useVisionWhenImagesPresent!==undefined?Boolean(d.useVisionWhenImagesPresent):n.key==='vision_ocr';
  var levelOpts=ST_MP_LEVELS.map(function(o){
    return '<option value="'+esc(o[0])+'"'+(String(level)===o[0]?' selected':'')+'>'+esc(o[0]+' · '+o[1])+'</option>';
  }).join('');
  return '<tr data-bind-node="'+n.key+'"><td><b>'+esc(n.label)+'</b><div class="tv-muted">'+esc(n.key)+'</div></td>'
    +'<td><select class="tv-select" data-bind-field="providerId">'+stBindProviderOptions(d.providerId||'')+'</select></td>'
    +'<td><select class="tv-select" data-bind-field="thinkingLevel">'+levelOpts+'</select></td>'
    +'<td><label class="model-check"><input type="checkbox" data-bind-field="useVisionWhenImagesPresent"'+(useVision?' checked':'')+'> <span>允许</span></label></td></tr>';
}
function stBindRender(){
  var box=$('#stBindMount');if(!box)return;
  if(!box.getAttribute('data-bind-wired')){
    box.setAttribute('data-bind-wired','1');
    box.addEventListener('click',stBindClick);
    box.addEventListener('change',stBindChange);
  }
  stBindEnsure();
  var cfg=stMpState.cfg||stMpEmpty();
  var gb=cfg.geminiBypass&&typeof cfg.geminiBypass==='object'?cfg.geminiBypass:{enabled:false,proxyUrl:''};
  var html='<div class="model-form-group"><div class="model-form-head"><b>Gemini 地区限制绕行</b>'
    +'<span class="tv-muted model-group-hint">访问 Gemini 受限时可启用本地代理绕行，仅对 Gemini 接口生效，修改后立即保存。</span></div>'
    +'<div class="model-inline"><label class="model-check"><input type="checkbox" data-bind-gb="enabled"'+(gb.enabled?' checked':'')+'> <span>启用 Gemini 绕行</span></label>'
    +'<label class="tv-model-row model-gb-proxy"><span class="tv-muted">绕行代理地址（可不带协议前缀）</span>'
    +'<input class="tv-input" data-bind-gb="proxyUrl" value="'+esc(gb.proxyUrl!=null?String(gb.proxyUrl):'')+'" placeholder="127.0.0.1:17897"></label></div></div>';
  html+='<div class="model-form-group"><div class="model-form-head"><b>各业务节点思考档位分配表</b>'
    +'<span class="tv-muted model-group-hint">为每类任务指定使用通道与思考深度，图片输入按需开启。</span></div>'
    +'<div style="overflow-x:auto"><table class="tv-table"><thead><tr>'
    +'<th>业务节点</th><th>指定模型</th><th>思考档位</th><th>图片输入</th></tr></thead><tbody>'
    +ST_BIND_NODES.map(stBindNodeRowHtml).join('')
    +'</tbody></table></div><div class="model-row-actions">'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="stBindSave">保存节点分配</button></div></div>';
  html+='<details class="model-url-help"><summary>接口地址填写说明</summary><ul>'
    +'<li>对话与视觉识字：api.example.com/v1/chat/completions</li>'
    +'<li>向量检索模型：api.example.com/v1/embed'+'dings</li>'
    +'<li>检索精排模型：api.example.com/v1/re'+'rank（或 /re'+'ranking）</li>'
    +'<li>从其他工具复制的地址若只到 /v1，请补全为上述完整路径（表单也会提示并支持一键补全）。</li>'
    +'<li>请按完整地址填写，系统不会自动补全路径；开头补上协议前缀即可。</li></ul></details>';
  box.innerHTML=html;
}
async function stBindSaveGemini(){
  var box=$('#stBindMount');if(!box||!stMpState.cfg)return;
  var enEl=box.querySelector('[data-bind-gb="enabled"]');
  var prEl=box.querySelector('[data-bind-gb="proxyUrl"]');
  if(!enEl||!prEl)return;
  var old=stMpState.cfg.geminiBypass&&typeof stMpState.cfg.geminiBypass==='object'
    ?{enabled:Boolean(stMpState.cfg.geminiBypass.enabled),proxyUrl:String(stMpState.cfg.geminiBypass.proxyUrl||'')}
    :null;
  stMpState.cfg.geminiBypass={enabled:Boolean(enEl.checked),proxyUrl:String(prEl.value||'').trim()};
  var ok=await stMpCommit('Gemini 绕行设置已更新');
  if(!ok){stMpState.cfg.geminiBypass=old||{enabled:false,proxyUrl:''};stMpRender()}
}
async function stBindSave(btn){
  var box=$('#stBindMount');if(!box||!stMpState.cfg)return;
  var payload={};
  $$('tr[data-bind-node]',box).forEach(function(row){
    var key=row.getAttribute('data-bind-node');
    var pEl=row.querySelector('[data-bind-field="providerId"]');
    var lEl=row.querySelector('[data-bind-field="thinkingLevel"]');
    var vEl=row.querySelector('[data-bind-field="useVisionWhenImagesPresent"]');
    var pid=pEl?String(pEl.value||'').trim():'';
    if(!pid)return;
    var found=null;['chat','vision'].forEach(function(k){var hit=stMpFind(k,pid);if(hit)found=hit});
    payload[key]={nodeKey:key,providerId:pid,thinkingLevel:(lEl&&lEl.value)?String(lEl.value):'low',useVisionWhenImagesPresent:Boolean(vEl&&vEl.checked)};
    if(found&&found.model)payload[key].modelId=found.model;
  });
  var old=stMpState.cfg.nodeBindings;
  stMpState.cfg.nodeBindings=payload;
  if(btn){btn.disabled=true;btn.textContent='保存中…'}
  var ok=await stMpCommit('节点分配已保存');
  if(!ok){stMpState.cfg.nodeBindings=old||{};stMpRender();return}
  stBindDraft=null;stBindRender();
}
function stBindClick(ev){
  var t=ev.target;if(!t||!t.closest)return;
  var save=t.closest('#stBindSave');
  if(save){ev.preventDefault();stBindSave(save)}
}
function stBindChange(ev){
  var t=ev.target;if(!t||!t.closest)return;
  if(t.closest('[data-bind-gb]')){stBindSaveGemini();return}
  var row=t.closest('tr[data-bind-node]');if(!row)return;
  stBindEnsure();
  var key=row.getAttribute('data-bind-node'),d=stBindDraft[key]||{};
  if(t.matches('[data-bind-field="providerId"]'))d.providerId=String(t.value||'');
  else if(t.matches('[data-bind-field="thinkingLevel"]'))d.thinkingLevel=String(t.value||'low');
  else if(t.matches('[data-bind-field="useVisionWhenImagesPresent"]'))d.useVisionWhenImagesPresent=Boolean(t.checked);
  stBindDraft[key]=d;
}
`
