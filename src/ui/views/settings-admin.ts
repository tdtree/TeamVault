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
  set('stAgingDays',s[K_AGING]!=null?s[K_AGING]:60);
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
  var label={webhook:'提醒推送'}[type]||'连通测试';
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
  var agingEl=$('#stAgingDays');
  var urlEl=$('#stWhUrl');
  var payload={webhook_type:typeEl?String(typeEl.value||'none'):'none',remind_hour:Number(hourEl?hourEl.value:9)};
  if(!isFinite(payload.remind_hour)||payload.remind_hour<0||payload.remind_hour>23){
    TV.toast('每日推送时间应在 0 到 23 点之间','warn');
    return;
  }
  if(agingEl){
    var agingRaw=String(agingEl.value||'').trim();
    var agingNum=agingRaw===''?60:Number(agingRaw);
    if(!isFinite(agingNum)||agingNum<0){
      TV.toast('发票账龄预警天数需为不小于 0 的数字','warn');
      return;
    }
    payload[K_AGING]=Math.floor(agingNum);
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

var stAiLedgerState={enabled:false,dir:'data/ai-ledger',files:[],sheets:[],deptAcl:{},depts:[]};
function stRenderAiLedgerAcl(){
  var box=$('#stAiLedgerAcl');if(!box)return;
  var sheets=Array.isArray(stAiLedgerState.sheets)?stAiLedgerState.sheets:[];
  var depts=Array.isArray(stAiLedgerState.depts)?stAiLedgerState.depts:[];
  if(!sheets.length){box.innerHTML='';return}
  var acl=stAiLedgerState.deptAcl||{};
  var rows=sheets.map(function(s){
    var allowed=Array.isArray(acl[s.key])?acl[s.key].map(Number):[];
    var chks=depts.length?depts.map(function(d){
      var on=allowed.indexOf(Number(d.id))>=0;
      return '<label style="display:inline-flex;gap:4px;align-items:center;margin-right:10px;cursor:pointer;font-size:12.5px">'
        +'<input type="checkbox" data-al-sheet="'+esc(s.key)+'" data-al-dept="'+esc(d.id)+'"'+(on?' checked':'')+'>'
        +'<span>'+esc(d.name||d.code||('部门 #'+d.id))+'</span></label>';
    }).join(''):'<span class="tv-muted">暂无启用部门</span>';
    return '<tr><td style="white-space:nowrap"><b>'+esc(s.label||s.filename)+'</b>'
      +(s.sensitive?' <span class="tv-badge amber">财务/报价敏感</span>':'')+'</td>'
      +'<td>'+chks+'</td></tr>';
  }).join('');
  box.innerHTML='<div style="background:var(--surface-2);border-radius:6px;padding:8px 10px">'
    +'<div class="tv-row" style="gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px">'
    +'<b style="font-size:12.5px">分表部门查看与下载权限</b>'
    +'<span class="tv-muted" style="font-size:12px">勾选后，授权对应部门在线查阅相关台账数据；总表始终仅管理员可管。</span>'
    +'<span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="stSaveAiLedgerAcl">保存部门权限</button></div>'
    +'<div style="overflow-x:auto"><table class="tv-table tv-table-dense"><thead><tr><th style="width:180px">台账工作簿</th><th>允许查看与下载的部门</th></tr></thead><tbody>'+rows+'</tbody></table></div></div>';
  var saveBtn=$('#stSaveAiLedgerAcl',box);
  if(saveBtn)saveBtn.onclick=function(){stSaveAiLedgerAcl(saveBtn)};
}
function stRenderAiLedger(data){
  data=data||{};
  stAiLedgerState.enabled=Boolean(data.enabled);
  stAiLedgerState.dir=data.dir||'data/ai-ledger';
  stAiLedgerState.files=Array.isArray(data.files)?data.files:[];
  if(Array.isArray(data.sheets))stAiLedgerState.sheets=data.sheets;
  if(data.deptAcl&&typeof data.deptAcl==='object')stAiLedgerState.deptAcl=data.deptAcl;
  var chk=$('#stAiAutoLedger');if(chk)chk.checked=stAiLedgerState.enabled;
  var hint=$('#stAiLedgerHint');
  if(hint)hint.textContent='保存目录：'+stAiLedgerState.dir+(stAiLedgerState.enabled?' · 当前已开启':' · 当前已关闭');
  var box=$('#stAiLedgerFiles');if(box){
    var files=stAiLedgerState.files;
    if(!files.length){box.innerHTML='<p class="tv-muted">尚未生成导出文件，点击「立即刷新导出 Excel」即可生成全套台账。</p>'}
    else{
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
  }
  stRenderAiLedgerAcl();
}
async function stLoadAiLedger(){
  try{
    var [res,deptRes]=await Promise.all([
      TV.api('GET','/api/ai-ledger'),
      TV.api('GET','/api/departments').catch(function(){return (TV.state&&TV.state.departments)||[]})
    ]);
    var depts=Array.isArray(deptRes)?deptRes:((deptRes&&deptRes.departments)||[]);
    stAiLedgerState.depts=depts.filter(function(d){return d&&d.enabled!==0&&d.enabled!==false});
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
async function stSaveAiLedgerAcl(btn){
  var box=$('#stAiLedgerAcl');if(!box)return;
  var acl={};
  $$('input[data-al-sheet]',box).forEach(function(inp){
    if(!inp.checked)return;
    var k=inp.getAttribute('data-al-sheet');
    var did=Number(inp.getAttribute('data-al-dept'));
    if(!k||!did)return;
    if(!acl[k])acl[k]=[];
    if(acl[k].indexOf(did)<0)acl[k].push(did);
  });
  if(btn){btn.disabled=true;btn.textContent='保存中…'}
  try{
    var res=await TV.api('PUT','/api/ai-ledger/config',{deptAcl:acl});
    stRenderAiLedger(res);
    TV.toast('已保存各台账表的部门查看与下载权限','ok');
  }catch(e){TV.toast((e&&e.message)||'保存权限失败','err')}
  if(btn){btn.disabled=false;btn.textContent='保存部门权限'}
}
async function stExportAiLedgerNow(btn){
  if(btn){btn.disabled=true;btn.textContent='导出中…'}
  try{
    var res=await TV.api('POST','/api/ai-ledger/export',{});
    stRenderAiLedger({enabled:Boolean(($('#stAiAutoLedger')||{}).checked),dir:(res&&res.dir)||'data/ai-ledger',files:(res&&res.files)||[],sheets:(res&&res.sheets)||stAiLedgerState.sheets,deptAcl:(res&&res.deptAcl)||stAiLedgerState.deptAcl});
    TV.toast('已刷新导出 '+((res&&res.files)||[]).length+' 个 Excel 台账文件','ok');
  }catch(e){TV.toast((e&&e.message)||'导出失败','err')}
  if(btn){btn.disabled=false;btn.textContent='立即刷新导出 Excel'}
}

async function stBackfillLedgerNow(btn){
  var box=$('#stBackfillResult');
  if(btn){btn.disabled=true;btn.textContent='补提中…'}
  try{
    var res=await TV.api('POST','/api/spaces/backfill-ledger',{});
    res=res||{};
    var msg=String(res.message||('已扫描 '+(res.scanned||0)+' 份，排队 '+(res.queued||0)+' 份，跳过 '+(res.skipped||0)+' 份'));
    if(box)box.textContent=msg;
    TV.toast(msg,(res.queued||0)>0?'ok':'warn');
  }catch(e){
    var em=(e&&e.message)||'补提失败，请重试';
    if(box)box.textContent=em;
    TV.toast(em,'err');
  }
  if(btn){btn.disabled=false;btn.textContent='补提存量挂载文件'}
}
function stEnsureBackfillButton(){
  var exp=$('#stExportAiLedger');
  if(!exp||$('#stBackfillLedger'))return;
  var btn=document.createElement('button');
  btn.type='button';btn.className='tv-btn tv-btn-ghost tv-btn-sm';btn.id='stBackfillLedger';
  btn.textContent='补提存量挂载文件';btn.title='重新扫描 L3 智能识字与入账空间内尚未提取的存量文件';
  btn.onclick=function(){stBackfillLedgerNow(btn)};
  exp.parentNode.insertBefore(btn,exp.nextSibling);
  var res=document.createElement('div');
  res.id='stBackfillResult';res.className='tv-muted';res.style.marginTop='6px';
  res.textContent='仅补提已设为「L3 智能识字与入账」的挂载空间内的存量文件。';
  exp.parentNode.parentNode.insertBefore(res,exp.parentNode.nextSibling);
}
function stWireAdmin(){
  if(typeof stWireAi==='function')stWireAi();
  var saveRemind=$('#stSaveRemind');if(saveRemind)saveRemind.onclick=function(){stSaveRemind()};
  var tWh=$('#stTestWebhook');if(tWh)tWh.onclick=function(){stRunTest('webhook',tWh)};
  var sAi=$('#stSaveAiLedger');if(sAi)sAi.onclick=function(){stSaveAiLedger(sAi)};
  var eAi=$('#stExportAiLedger');if(eAi)eAi.onclick=function(){stExportAiLedgerNow(eAi)};
  stEnsureBackfillButton();
}

async function stLoadSettings(){
  try{
    var s=await TV.api('GET','/api/settings');
    stState.settings=s||{};
    stFillSettings(stState.settings);
    return stState.settings;
  }catch(e){
    var info=$('#stBudgetInfo');
    if(info)info.textContent='设置加载失败：'+(e.message||'请检查管理员权限');
    throw e;
  }
}
`
