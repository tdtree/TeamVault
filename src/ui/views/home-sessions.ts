/**
 * 首页附：顶部提醒条（到期预警 / 待确认草稿）与会话列表（新建 / 选择 / 删除 / 历史消息）。与 home.ts 拼进同一个闭包。
 */
export const homeSessionsJs = String.raw`
function hmRenderAlerts(expCount,pending){
  var box=$('#hmAlerts');if(!box)return;
  var html='';
  var exp=Number(expCount||0);
  if(exp>0){
    html+='<div class="tv-card tv-row" style="display:flex;gap:8px;align-items:center;border-left:4px solid #D97706"><span class="tv-badge amber">到期提醒</span><span>30 天内有 <b>'+exp+'</b> 项人员或资质即将到期</span><span style="flex:1"></span><button type="button" class="tv-btn tv-btn-primary" data-alert="exp">去查看</button></div>';
  }
  var list=pending||[];
  if(list.length>0){
    var nas=0;
    for(var i=0;i<list.length;i++){if(list[i]&&list[i].source_origin==='nas_auto')nas++}
    var text=nas>0?('NAS 资料夹新识别出 <b>'+nas+'</b> 份发票/合同待确认'):('有 <b>'+list.length+'</b> 份票据/合同待确认入账');
    html+='<div class="tv-card tv-row" style="display:flex;gap:8px;align-items:center;border-left:4px solid #2563EB"><span class="tv-badge blue">待确认</span><span>'+text+'</span><span style="flex:1"></span><button type="button" class="tv-btn tv-btn-primary" data-alert="draft">去核对</button></div>';
  }
  box.innerHTML=html;
  box.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-alert]'):null;
    if(!b)return;
    if(b.getAttribute('data-alert')==='exp'){TV.ledgerFocus='exp';nav('#/ledger');return}
    hmOpenDraftDrawer(function(){hmRefreshAlerts()});
  };
}
async function hmRefreshAlerts(){
  var m=me();
  var exp=Number(m.expiring_soon_count||0);
  if(!exp&&m.expiring_soon_count===undefined){
    try{var fresh=await TV.api('GET','/api/auth/me');exp=Number(fresh&&fresh.expiring_soon_count||0)}catch(e){}
  }
  var pending=[];
  try{pending=(await TV.api('GET','/api/drafts?status=pending'))||[]}catch(e){pending=[]}
  hmRenderAlerts(exp,pending);
  return pending;
}

/* ---------- 会话列表 ---------- */
function hmRenderSessions(){
  var box=$('#hmSessionList');if(!box)return;
  var list=hmState.sessions||[];
  if(!list.length){box.innerHTML='<p class="tv-muted">还没有历史会话，发一句话试试。</p>';return}
  var html='';
  list.forEach(function(s){
    var on=Number(s.id)===Number(hmState.sessionId);
    html+='<div class="tv-row tv-session-item'+(on?' active':'')+'" data-sid="'+esc(s.id)+'" style="display:flex;gap:6px;align-items:center;padding:6px 8px;border-radius:8px;cursor:pointer;background:'+(on?'#EEF4FF':'transparent')+'">'
      +'<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+esc(s.title||'新对话')+'</span>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-del-sid="'+esc(s.id)+'" title="删除会话">×</button></div>';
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
  $('#hmChatTitle').textContent=(s&&s.title)||'对话';
  var flow=$('#hmFlow');if(flow)flow.innerHTML='';
  hmShowWelcome(false);
  hmRenderSessions();
  hmLoadMessages(id);
}
async function hmResetChat(){
  hmState.sessionId=null;
  var flow=$('#hmFlow');if(flow)flow.innerHTML='';
  hmShowWelcome(true);
  $('#hmChatTitle').textContent='新对话';
  hmRenderSessions();
}
async function hmNewChat(){
  try{
    var s=await TV.api('POST','/api/chat/sessions',{title:'新对话'});
    await hmLoadSessions();
    if(s&&s.id){hmSelectSession(s.id);$('#hmChatTitle').textContent='新对话'}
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
