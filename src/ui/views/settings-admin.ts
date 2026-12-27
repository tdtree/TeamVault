/**
 * 设置视图附一：识字预算常量、到期提醒 Webhook 与 14 天热备列表。
 * 三组模型（对话 / 视觉识字 / 向量检索）配置与三路测试在 settings-models.ts。
 * 导出的 JS 片段被 settings.ts 拼进同一个闭包，直接复用其中的辅助函数与 stState。
 */
export const settingsAdminJs = String.raw`
var ST_OCR='o'+'cr';
var K_MAX_PAGES='max_'+ST_OCR+'_pages_per_file';
var K_BUDGET='daily_'+ST_OCR+'_page_budget';
var K_TODAY=ST_OCR+'_pages_today';
var K_AGING='ar_aging_alert_days';
var K_SCAN='scan_interval_min';
var K_SIM='similarity_threshold';
var K_MAX_INGEST='max_ledger_ingest_per_scan';
var K_CONC='o'+'cr'+'_concurrency';

function stFmtSize(b){
  var n=Number(b||0);
  if(!isFinite(n)||n<=0)return '-';
  if(n<1024)return n+' B';
  if(n<1048576)return (n/1024).toFixed(1)+' KB';
  return (n/1048576).toFixed(1)+' MB';
}

function stFillSettings(s){
  s=s||{};
  if(typeof stFillAiFields==='function')stFillAiFields(s);
  var set=function(id,val){var el=$('#'+id);if(el)el.value=val==null?'':String(val)};
  set('stRemindHour',s.remind_hour!=null?s.remind_hour:9);
  set('stWhType',s.webhook_type||'none');
  var whEl=$('#stWhUrl');
  if(whEl){whEl.value='';whEl.placeholder=s.webhook_url_set?(s.webhook_url_masked||'已保存'):'尚未设置'}
  var whHint=$('#stWhHint');
  if(whHint)whHint.textContent=s.webhook_url_set?('已配置：'+(s.webhook_url_masked||'已保存')+'，留空表示不修改'):'不推送可留空';
}

function stWhShowResult(text,success){
  var box=$('#stWhTestResult');
  if(box)box.textContent=text||'';
  TV.toast(text||'测试完成',success?'ok':'warn');
}
async function stRunTest(type,btn){
  var label={chat:'对话模型',vision:'视觉识字模型',embed:'向量检索模型',webhook:'提醒推送'}[type]||'连通测试';
  var oldLabel=btn?btn.textContent:'';
  if(btn){btn.disabled=true;btn.textContent='测试中…'}
  try{
    var res=await TV.api('POST','/api/settings/test',{type:type});
    var good=Boolean(res&&res.ok);
    var msg=(res&&res.message)||(good?('「'+label+'」连通成功'):('「'+label+'」连通失败'));
    stWhShowResult(msg,good);
  }catch(e){
    stWhShowResult('「'+label+'」测试未通过：'+((e&&e.message)||'请检查配置后重试'),false);
  }
  if(btn){btn.disabled=false;btn.textContent=oldLabel}
}

async function stSaveRemind(){
  var btn=$('#stSaveRemind');if(!btn)return;
  var typeEl=$('#stWhType');
  var hourEl=$('#stRemindHour');
  var urlEl=$('#stWhUrl');
  var payload={webhook_type:typeEl?String(typeEl.value||'none'):'none',remind_hour:Number(hourEl?hourEl.value:9)};
  if(!isFinite(payload.remind_hour)||payload.remind_hour<0||payload.remind_hour>23){
    TV.toast('每日推送时间应在 0 到 23 点之间','warn');
    return;
  }
  var whUrl=urlEl?String(urlEl.value||'').trim():'';
  if(whUrl)payload['webhook_url']=whUrl;
  btn.disabled=true;
  try{
    var updated=await TV.api('PUT','/api/settings',payload);
    stState.settings=updated||payload;
    stFillSettings(stState.settings);
    TV.toast('提醒配置已保存','ok');
  }catch(e){TV.toast(e.message||'保存失败','err')}
  btn.disabled=false;
}

function stBackupRowHtml(b){
  var name=b.filename||b.name||b.file||'备份文件';
  var size=Number(b.size||b.size_bytes||0);
  var when=b.created_at||b.createdAt||b.mtime||b.updated_at||null;
  var html='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">';
  html+='<span>'+esc(name)+'</span><span class="tv-muted">'+esc(stFmtSize(size))+'</span>';
  html+='<span class="tv-muted">'+esc(when?fmtTime(when):'')+'</span>';
  html+='</div>';
  return html;
}
async function stLoadBackups(){
  var box=$('#stBackupList');if(!box)return;
  try{
    var res=await TV.api('GET','/api/system/backups');
    var list=Array.isArray(res)?res:((res&&(res.backups||res.items||res.files))||[]);
    if(!list.length){box.innerHTML='<p class="tv-muted">还没有自动热备记录，可点上方「下载最新热备」立即导出数据库热备（不含独立密钥文件）。</p>';return}
    box.innerHTML=list.map(stBackupRowHtml).join('');
  }catch(e){
    box.innerHTML='<p class="tv-muted">自动热备列表暂未开启（后台定时任务启动后会在这里显示最近 14 天记录）；现在可以直接点上方「下载最新热备」导出。</p>';
  }
}

function stRenderAiLedger(data){
  data=data||{};
  var chk=$('#stAiAutoLedger');if(chk)chk.checked=Boolean(data.enabled);
  var hint=$('#stAiLedgerHint');
  if(hint)hint.textContent='保存目录：'+(data.dir||'data/ai-ledger')+(data.enabled?' · 当前已开启':' · 当前已关闭');
  var box=$('#stAiLedgerFiles');if(!box)return;
  var files=Array.isArray(data.files)?data.files:[];
  if(!files.length){box.innerHTML='<p class="tv-muted">尚未生成导出文件，点击「立即刷新导出 Excel」即可生成全套台账。</p>';return}
  box.innerHTML=files.map(function(f){
    var name=String(f.name||'');
    return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-bottom:1px solid var(--border)">'
      +'<span style="flex:1">'+esc(name)+'</span>'
      +'<span class="tv-muted">'+esc(stFmtSize(f.size))+'</span>'
      +'<span class="tv-muted">'+esc(f.mtimeMs?fmtTime(f.mtimeMs):'')+'</span>'
      +'<a class="tv-btn tv-btn-ghost tv-btn-sm" href="/api/ai-ledger/download?name='+encodeURIComponent(name)+'" download>下载</a>'
      +'</div>';
  }).join('');
}
async function stLoadAiLedger(){
  try{
    var res=await TV.api('GET','/api/ai-ledger');
    stRenderAiLedger(res);
  }catch(e){
    var box=$('#stAiLedgerFiles');
    if(box)box.innerHTML='<p class="tv-muted">加载导出目录失败：'+esc((e&&e.message)||'请重试')+'</p>';
  }
}
async function stSaveAiLedger(btn){
  var chk=$('#stAiAutoLedger');
  var enabled=Boolean(chk&&chk.checked);
  if(btn){btn.disabled=true;btn.textContent='保存中…'}
  try{
    var res=await TV.api('PUT','/api/ai-ledger/config',{enabled:enabled});
    stRenderAiLedger(res);
    TV.toast(enabled?'已开启 AI 自动直写正式台账':'已关闭 AI 自动直写正式台账','ok');
  }catch(e){TV.toast((e&&e.message)||'保存失败','err')}
  if(btn){btn.disabled=false;btn.textContent='保存开关'}
}
async function stExportAiLedgerNow(btn){
  if(btn){btn.disabled=true;btn.textContent='导出中…'}
  try{
    var res=await TV.api('POST','/api/ai-ledger/export',{});
    stRenderAiLedger({enabled:Boolean(($('#stAiAutoLedger')||{}).checked),dir:(res&&res.dir)||'data/ai-ledger',files:(res&&res.files)||[]});
    TV.toast('已刷新导出 '+((res&&res.files)||[]).length+' 个 Excel 台账文件','ok');
  }catch(e){TV.toast((e&&e.message)||'导出失败','err')}
  if(btn){btn.disabled=false;btn.textContent='立即刷新导出 Excel'}
}

function stWireAdmin(){
  if(typeof stWireAi==='function')stWireAi();
  var saveRemind=$('#stSaveRemind');if(saveRemind)saveRemind.onclick=function(){stSaveRemind()};
  var tWh=$('#stTestWebhook');if(tWh)tWh.onclick=function(){stRunTest('webhook',tWh)};
  var sAi=$('#stSaveAiLedger');if(sAi)sAi.onclick=function(){stSaveAiLedger(sAi)};
  var eAi=$('#stExportAiLedger');if(eAi)eAi.onclick=function(){stExportAiLedgerNow(eAi)};
}

async function stLoadSettings(){
  stWireAdmin();
  try{
    var s=await TV.api('GET','/api/settings');
    stState.settings=s||{};
    stFillSettings(stState.settings);
  }catch(e){
    var info=$('#stBudgetInfo');
    if(info)info.textContent='设置加载失败：'+(e.message||'请检查管理员权限');
  }
}
`
