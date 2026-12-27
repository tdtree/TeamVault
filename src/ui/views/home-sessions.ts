/**
 * 首页附：顶部提醒条（到期预警 / 待确认草稿）与会话列表（新建 / 选择 / 删除 / 历史消息）。
 * 与 home.ts 拼进同一个闭包，直接复用 esc / $ / $$ / ico 等辅助函数。
 */
export const homeSessionsJs = String.raw`
function hmAlertsBar(kind, badgeCls, badgeText, text, btnLabel){
  return '<div class="tv-card tv-row" style="gap:10px"><span class="tv-badge '+badgeCls+'">'+esc(badgeText)+'</span>'
    +'<span>'+text+'</span><span class="tv-topbar-spacer"></span>'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-alert="'+kind+'">'+esc(btnLabel)+'</button></div>';
}
function hmRenderAlerts(expCount,pendingInfo){
  var box=$('#hmAlerts');if(!box)return;
  var html='';
  var exp=Number(expCount||0);
  if(exp>0){
    html+=hmAlertsBar('exp','amber','到期提醒','30 天内有 <b class="tv-num">'+esc(exp)+'</b> 项人员或资质即将到期','去查看');
  }
  var total=Array.isArray(pendingInfo)?pendingInfo.length:Number((pendingInfo&&pendingInfo.total)||0);
  var nas=Array.isArray(pendingInfo)
    ? pendingInfo.filter(function(x){return x&&x.source_origin==='nas_auto'}).length
    : Number((pendingInfo&&pendingInfo.nasCount)||0);
  if(total>0){
    var text=nas>0?('NAS 资料夹新识别出 <b class="tv-num">'+esc(nas)+'</b> 份发票/合同待确认（共 '+esc(total)+' 份）'):('有 <b class="tv-num">'+esc(total)+'</b> 份票据/合同待确认入账');
    html+=hmAlertsBar('draft','blue','待确认',text,'多选入库 / 核对');
  }
  box.innerHTML=html;
  box.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-alert]'):null;
    if(!b)return;
    if(b.getAttribute('data-alert')==='exp'){TV.ledgerFocus='exp';nav('#/ledger');return}
    if(TV.openBatchDraftsModal){
      TV.openBatchDraftsModal(function(){hmRefreshAlerts()},{onOpenCards:function(){hmOpenDraftDrawer(function(){hmRefreshAlerts()})}});
    }else{
      hmOpenDraftDrawer(function(){hmRefreshAlerts()});
    }
  };
}
async function hmRefreshAlerts(){
  var m=me();
  var exp=Number(m.expiring_soon_count||0);
  if(!exp&&m.expiring_soon_count===undefined){
    try{var fresh=await TV.api('GET','/api/auth/me');exp=Number(fresh&&fresh.expiring_soon_count||0)}catch(e){}
  }
  var pending={total:0,nasCount:0};
  try{pending=(await TV.api('GET','/api/drafts?status=pending&withMeta=1&limit=1'))||pending}catch(e){}
  hmRenderAlerts(exp,pending);
  return pending;
}

/* ---------- 会话列表（扁平条目，无嵌套边框） ---------- */
function hmRenderSessions(){
  var box=$('#hmSessionList');if(!box)return;
  var list=hmState.sessions||[];
  if(!list.length){box.innerHTML='<p class="tv-muted" style="padding:6px 9px">还没有历史会话，发一句话试试。</p>';return}
  var html='';
  list.forEach(function(s){
    var on=Number(s.id)===Number(hmState.sessionId);
    html+='<div class="tv-session-item'+(on?' active':'')+'" data-sid="'+esc(s.id)+'" role="button" tabindex="0">'
      +'<span class="tv-session-title">'+esc(s.title||'新对话')+'</span>'
      +'<button type="button" class="tv-session-del" data-del-sid="'+esc(s.id)+'" title="删除会话" aria-label="删除会话">'+ico('trash',14)+'</button></div>';
  });
  box.innerHTML=html;
}
async function hmLoadSessions(){
  try{hmState.sessions=(await TV.api('GET','/api/chat/sessions'))||[]}catch(e){hmState.sessions=[]}
  hmRenderSessions();
}
async function hmLoadMessages(id){
  var flow=$('#hmFlow');if(!flow)return;
  try{
    var rows=(await TV.api('GET','/api/chat/sessions/'+id+'/messages'))||[];
    hmRenderHistory(flow,rows);
    if(rows.length)hmShowWelcome(false);
    hmScroll();
  }catch(e){TV.toast(e.message||'加载会话失败','err')}
}
function hmSelectSession(id){
  hmState.sessionId=Number(id);
  var s=(hmState.sessions||[]).filter(function(x){return Number(x.id)===Number(id)})[0];
  var title=$('#hmChatTitle');if(title)title.textContent=(s&&s.title)||'对话';
  var flow=$('#hmFlow');if(flow)flow.innerHTML='';
  hmShowWelcome(false);
  hmRenderSessions();
  hmLoadMessages(id);
}
async function hmResetChat(){
  hmState.sessionId=null;
  var flow=$('#hmFlow');if(flow)flow.innerHTML='';
  hmShowWelcome(true);
  var title=$('#hmChatTitle');if(title)title.textContent='新对话';
  hmRenderSessions();
}
async function hmNewChat(){
  try{
    var s=await TV.api('POST','/api/chat/sessions',{title:'新对话'});
    await hmLoadSessions();
    if(s&&s.id){hmSelectSession(s.id);var title=$('#hmChatTitle');if(title)title.textContent='新对话'}
    else await hmResetChat();
  }catch(e){TV.toast(e.message||'新建对话失败','err')}
}
async function hmDeleteSession(id){
  var yes=await TV.confirmDialog('删除会话','删除后该会话的消息记录不可恢复，确定删除吗？');
  if(!yes)return;
  try{
    await TV.api('DELETE','/api/chat/sessions/'+id);
    if(Number(hmState.sessionId)===Number(id))await hmResetChat();
    await hmLoadSessions();
    TV.toast('会话已删除','ok');
  }catch(e){TV.toast(e.message||'删除失败','err')}
}
`
