/**
 * 设置视图附：连通诊断卡片渲染（三路模型测试与精排测试共用）与统一测试入口。
 * 导出的 JS 片段被 settings-models.ts 拼进同一个闭包，复用其中的 $、esc、TV。
 */
export const settingsModelDiagJs = String.raw`
var ST_TARGET_NAMES={chat:'对话模型',vision:'视觉识字模型',embed:'向量检索模型',rerank:'检索精排模型'};
var ST_KEY_SOURCE_NAMES={request:'本次填写',stored:'已保存配置',shared_chat:'复用对话模型',shared_embed:'复用向量模型',missing:'未配置'};

function stDiagItemHtml(label,html){
  return '<div class="tv-diag-item"><span class="tv-muted tv-diag-key">'+label+'</span>'+html+'</div>';
}

/* 单张诊断卡片：中文名称 + 成败标识 + 耗时 + 请求地址 + 响应状态 + 密钥来源 + 维度 + 错误详情 */
function stDiagCardHtml(target,r){
  r=r||{};
  var name=ST_TARGET_NAMES[target]||target;
  var ok=Boolean(r.ok);
  var ms=(r.latencyMs!=null?r.latencyMs:r.ms);
  var url=(r.targetUrl!=null?r.targetUrl:(r.url!=null?r.url:''));
  var http=(r.httpStatus!=null?r.httpStatus:r.status);
  var src=(r.keySource!=null?r.keySource:'');
  var dim=(r.dim!=null?r.dim:r.dimension);
  var detail=(r.errorDetail!=null?r.errorDetail:(r.error!=null?r.error:''));
  var detailText=String(detail==null?'':detail);
  if(!detailText&&!ok)detailText='未返回详细错误信息';
  var html='<div class="tv-diag-card" data-ai-test="'+esc(target)+'">';
  html+='<div class="tv-diag-head"><b>'+esc(name)+'</b>'
    +'<span class="tv-badge '+(ok?'green':'red')+'">'+(ok?'连通成功':'连通失败')+'</span>'
    +(ms!=null&&ms!==''?'<span class="tv-muted">耗时 '+esc(ms)+' 毫秒</span>':'')
    +(r.model?'<span class="tv-muted">模型：'+esc(r.model)+'</span>':'')+'</div>';
  html+='<div class="tv-diag-items">';
  if(url!=='')html+=stDiagItemHtml('请求地址','<span class="tv-diag-mono">'+esc(url)+'</span>');
  html+=stDiagItemHtml('响应状态',(http!=null&&http!=='')?'<span class="tv-diag-mono">'+esc(http)+'</span>':'<span class="tv-muted">无响应</span>');
  if(src!=='')html+=stDiagItemHtml('密钥来源','<span>'+esc(ST_KEY_SOURCE_NAMES[String(src)]||String(src))+'</span>');
  if(dim&&Number(dim)!==0)html+=stDiagItemHtml('向量维度','<span class="tv-diag-mono">'+esc(dim)+'</span>');
  if(detailText!=='')html+=stDiagItemHtml('错误详情','<span class="tv-diag-mono '+(ok?'tv-muted':'tv-error')+'">'+esc(detailText)+'</span>');
  html+='</div></div>';
  return html;
}

function stRenderDiagCards(targets,res,boxId){
  res=res||{};
  var failNames=[];
  var html='';
  targets.forEach(function(t){
    var r=res[t];
    if(!r)r={ok:false,errorDetail:'本次测试未返回该模型的结果'};
    if(!r.ok)failNames.push(ST_TARGET_NAMES[t]||t);
    html+=stDiagCardHtml(t,r);
  });
  var box=$('#'+boxId);
  if(box)box.innerHTML=html;
  var single=targets.length===1;
  var scope=single?(ST_TARGET_NAMES[targets[0]]||'模型'):'三路';
  var allOk=failNames.length===0;
  var msg=allOk
    ?(single?scope+'连通成功':'三路连通测试全部通过')
    :(single?scope+'连通未通过：'+failNames.join('、'):'三路连通测试有未通过的模型：'+failNames.join('、'));
  TV.toast(msg,allOk?'ok':'warn');
}

/* 统一测试入口：只请求指定目标，结果写入指定诊断区域，不覆盖其他区域 */
async function stRunTestTargets(targets,btn,boxId,idleLabel,busyLabel){
  var box=$('#'+boxId);
  var oldLabel=btn?btn.textContent:(idleLabel||'连通测试');
  if(btn){btn.disabled=true;btn.textContent=busyLabel||'正在测试…'}
  if(box)box.innerHTML='<span class="tv-muted">正在逐项测试所选模型，请稍候…</span>';
  try{
    var res=await TV.api('POST','/api/settings/test-ai',{targets:targets});
    stRenderDiagCards(targets,res,boxId);
  }catch(e){
    var msg=(e&&e.message)||'请检查配置后重试';
    if(box)box.innerHTML='<span class="tv-error">连通测试未通过：'+esc(msg)+'</span>';
    TV.toast('连通测试未通过：'+msg,'err');
  }
  if(btn){btn.disabled=false;btn.textContent=oldLabel||idleLabel||'连通测试'}
}
`
