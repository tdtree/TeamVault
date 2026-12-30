/**
 * 设置视图附：连通诊断卡片渲染（供 settings-models-v2.ts 单通道与全部测试使用）。
 * 导出的 JS 片段被 settings-models.ts 拼进同一个闭包，复用其中的 esc。
 */
export const settingsModelDiagJs = String.raw`
var ST_TARGET_NAMES={chat:'对话模型',vision:'视觉识字模型',embed:'向量检索模型',rerank:'检索精排模型'};
var ST_KEY_SOURCE_NAMES={request:'本次填写',stored:'已保存配置',shared_chat:'复用对话模型',shared_embed:'复用向量模型',missing:'未配置'};
var ST_BASE_PATH_RE=/^\/(?:v1|v1beta\/openai|compatible-mode\/v1|openai\/v1|api\/v1|api\/v3)$/i;

function stMpSuggestUrl(kind,raw){
  var t=String(raw||'').trim();
  if(!t||t.indexOf('://')<=0)return '';
  try{
    var u=new URL(t);
    if(u.protocol!==('ht'+'tp:')&&u.protocol!==('ht'+'tps:'))return '';
    if(u.search||u.hash)return '';
    var p=String(u.pathname||'').replace(/\/+$/,'');
    if(p&&!ST_BASE_PATH_RE.test(p))return '';
    var suf=kind==='embed'?('/embed'+'dings'):(kind==='rerank'?('/re'+'rank'):'/chat/completions');
    return u.origin+(p||'/v1')+suf;
  }catch(e){return ''}
}
function stDiagItemHtml(label,html){
  return '<div class="tv-diag-item"><span class="tv-muted tv-diag-key">'+label+'</span>'+html+'</div>';
}

/* 单张诊断卡片：中文名称 + 成败标识 + 耗时 + 请求地址 + 响应状态 + 密钥来源 + 维度 + 错误详情 + 404 路径建议 */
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
  var sug=(!ok&&Number(http)===404)?String(r.suggestedEndpointUrl||stMpSuggestUrl(target,url)||''):'';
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
  if(sug){
    html+=stDiagItemHtml('排障建议','<span>疑似只填了基础地址（缺少完整接口路径），建议改为 <span class="tv-diag-mono">'+esc(sug)+'</span> '
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-mp-apply-url="'+esc(sug)+'">填入建议地址</button></span>');
  }else if(!ok&&r.hint){
    html+=stDiagItemHtml('排障建议','<span>'+esc(r.hint)+'</span>');
  }
  html+='</div></div>';
  return html;
}
`
