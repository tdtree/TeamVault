/**
 * 设置视图附二：多通道模型配置挂载、识字预算与索引重建入口。
 * 对话 / 视觉识字 / 向量检索 / 检索精排四组模型由 settings-models-v2.ts 与
 * settings-models-bindings.ts 直接渲染到本卡片挂载点；连通诊断来自 settings-model-diag.ts。
 */
import { settingsModelDiagJs } from './settings-model-diag.js'
import { settingsModelsV2Js } from './settings-models-v2.js'
import { settingsModelsBindingsJs } from './settings-models-bindings.js'

const settingsModelsCoreJs = String.raw`
function stShowEl(el,show){if(!el)return;if(show)el.removeAttribute('hidden');else el.setAttribute('hidden','hidden')}

function stAiCardHtml(){
  var html='<b>智能服务与识字预算</b>'
   +'<p class="tv-muted">四组模型均可配置主通道与备用通道，主通道失败时按顺序自动切换；密钥加密保存且不回显。扫描页识字按每日页数预算熔断。</p>'
   +'<div id="stMpMount"></div>'
   +'<div id="stBindMount"></div>'
   +'<div class="tv-model-fields" style="margin-top:10px">'
   +'<label class="tv-model-row"><span class="tv-muted">发票账龄预警天数</span><input class="tv-input" id="stAgingDays" type="number" min="0"></label>'
   +'</div>'
   +'<details style="margin-top:10px;border:1px solid var(--border);border-radius:8px;padding:6px 10px"><summary style="cursor:pointer;color:var(--muted);font-weight:600">高级参数（默认自动）</summary>'
   +'<div class="tv-model-fields" style="margin-top:8px">'
   +'<label class="tv-model-row"><span class="tv-muted">相似度阈值（0-1）</span><input class="tv-input" id="stSimilarity" type="number" step="0.01" min="0" max="1"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">单文件识字页数上限（0 表示不限制）</span><input class="tv-input" id="stMaxPages" type="number" min="0" placeholder="0 表示不限制"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">每日总页数预算（0 表示不限制，默认 2000）</span><input class="tv-input" id="stDailyBudget" type="number" min="0" placeholder="0 表示不限制，默认 2000"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">单次同步最大入账识别数（0 表示不限制）</span><input class="tv-input" id="stMaxIngest" type="number" min="0" placeholder="0 表示不限制"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">并发识别数（默认 3）</span><input class="tv-input" id="stOcrConc" type="number" min="1" max="10" placeholder="3"></label>'
   +'<label class="tv-model-row"><span class="tv-muted">资料夹自动同步间隔（分钟）</span><input class="tv-input" id="stScanMin" type="number" min="1"></label>'
   +'</div></details>'
   +'<div class="tv-muted" id="stBudgetInfo" style="margin-top:6px"></div>'
   +'<div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
   +'<button type="button" class="tv-btn tv-btn-primary" id="stSaveBudget">保存预算与策略</button>'
   +'<span class="tv-muted">保存后立即生效，模型配置请在上方各通道行内单独保存。</span></div>';
  return html;
}
function stMountAiCard(){
  var box=$('#stAiCard');
  if(box)box.innerHTML=stAiCardHtml();
  if(typeof stMpMount==='function')stMpMount();
}

function stFillAiFields(s){
  s=s||{};
  var set=function(id,val){var el=$('#'+id);if(el)el.value=val==null?'':String(val)};
  set('stSimilarity',s[K_SIM]!=null?s[K_SIM]:'');
  set('stMaxPages',s[K_MAX_PAGES]!=null?s[K_MAX_PAGES]:'');
  set('stDailyBudget',s[K_BUDGET]!=null?s[K_BUDGET]:'');
  set('stAgingDays',s[K_AGING]!=null?s[K_AGING]:'');
  set('stScanMin',s[K_SCAN]!=null?s[K_SCAN]:'');
  set('stMaxIngest',s[K_MAX_INGEST]!=null?s[K_MAX_INGEST]:0);
  set('stOcrConc',s[K_CONC]!=null?s[K_CONC]:3);
  var info=$('#stBudgetInfo');
  if(info){
    var used=Number(s[K_TODAY]||0),budget=Number(s[K_BUDGET]||0),cap=Number(s[K_MAX_PAGES]||0);
    var budgetTxt=budget>0?('今日已用识字页数：'+used+' / '+budget+' 页'):('今日已用识字页数：'+used+' 页 · 每日预算不限制');
    var capTxt=cap>0?('单文件上限 '+cap+' 页'):'单文件上限不限制';
    info.textContent=budgetTxt+' · '+capTxt+' · 发票账龄预警 '+(s[K_AGING]||60)+' 天';
  }
  if(typeof stV2Fill==='function')stV2Fill(s);
}

/* ---------- 保存预算与策略 ---------- */
async function stSaveBudget(){
  var btn=$('#stSaveBudget');if(!btn)return;
  var val=function(id){var el=$('#'+id);return el?String(el.value||'').trim():''};
  var payload={};
  payload[K_SIM]=Number(val('stSimilarity')||0.5);
  payload[K_MAX_PAGES]=Number(val('stMaxPages'));
  payload[K_BUDGET]=Number(val('stDailyBudget'));
  payload[K_AGING]=Number(val('stAgingDays'));
  payload[K_SCAN]=Number(val('stScanMin')||3);
  payload[K_MAX_INGEST]=Number(val('stMaxIngest')||0);
  var conc=Number(val('stOcrConc')||3);
  payload[K_CONC]=conc<1?1:(conc>10?10:conc);
  btn.disabled=true;
  try{
    var updated=await TV.api('PUT','/api/settings',payload);
    stState.settings=updated||payload;
    stFillSettings(stState.settings);
    TV.toast('预算与策略已保存','ok');
  }catch(e){TV.toast(e.message||'保存失败','err')}
  btn.disabled=false;
}

/* ---------- 重建知识库索引 ---------- */
async function stRunReindex(btn){
  var b=btn||$('#stReindexBtn');
  var info=$('#stReindexInfo');
  var oldLabel=b?b.textContent:'';
  if(b){b.disabled=true;b.textContent='正在重建索引…'}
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
  if(b){b.disabled=false;b.textContent=oldLabel||'重建知识库索引'}
}

function stWireAi(){
  var save=$('#stSaveBudget');if(save)save.onclick=function(){stSaveBudget()};
}
`

export const settingsModelsJs = [settingsModelsCoreJs, settingsModelsV2Js, settingsModelsBindingsJs, settingsModelDiagJs].join('\n')
