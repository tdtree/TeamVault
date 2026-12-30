/**
 * 视图 1：智能工作台（默认首页 #/home）。
 * 一体化画布：左侧历史会话栏（1px 分隔线）+ 右侧对话区；欢迎态为居中起始画面（双模式切换 + 部门板块选择），
 * 底部悬浮输入台。流式请求在 home-sse.ts，草稿与记忆迭代卡片在 home-drafts.ts，会话与提醒在 home-sessions.ts。
 */
import { homeDraftItemsJs } from './home-draft-items.js'
import { homeDraftsJs } from './home-drafts.js'
import { homeSseJs } from './home-sse.js'
import { homeSessionsJs } from './home-sessions.js'

const homeCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function ico(n,s){return (TV.icon&&typeof TV.icon==='function')?TV.icon(n,s):''}
function money(v){var n=Number(v||0);if(!isFinite(n))n=0;var neg=n<0;n=Math.abs(n);var p=n.toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (neg?'-':'')+'¥'+p.join('.')}
function nav(h){try{if(typeof TV.nav==='function'){TV.nav(h);return}}catch(e){}location.hash=h}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){return TV.can?TV.can(k):false}

var hmState={sessionId:null,sessions:[],mode:'auto',chatMode:'strict_kb',deptId:null,useMemory:true,files:[],sending:false};
var hmContractsCache=null;
var HM_MODES=[
  {key:'strict_kb',label:'查账查库 · 智能助理',icon:'shield',hint:'查合同发票与内部资料严谨核对数字；录入单据自动生成可续填草稿；也能帮您安排工作、起草邮件与方案。'},
  {key:'general_office',label:'常规办公助手',icon:'sparkles',hint:'通用办公问答与写作，不检索内部资料，也不会写入台账。'}
];
var HM_MODE_HINT={auto:'直接说事或粘贴票据信息，也可以直接提问',entry:'用一句话记录一笔台账，例如：记一笔 给上海云帆贸易开票 3500 元 今天',query:'直接提问，例如：哪些合同还有尾款没收？'};
var HM_MODE_PLACEHOLDER={auto:'输入一句话记账、票据信息或提问，可附上文件…',entry:'例如：记一笔 给上海云帆贸易报价官网改版 3500 元',query:'例如：上个月开了多少发票？'};
var HM_PROMPTS=['有哪些保证金还没退回？','汇总在跟进项目的最新进度与变更','哪些合同还有尾款或分包缺票？','30 天内有哪些证书到期？'];

function hmHtml(){
  var seg=HM_MODES.map(function(m){return '<button type="button" class="tv-seg-btn" data-chatmode="'+m.key+'">'+ico(m.icon,15)+'<span>'+esc(m.label)+'</span></button>'}).join('');
  var chips=HM_PROMPTS.map(function(t){return '<button type="button" class="tv-prompt-chip" data-example="'+esc(t)+'">'+ico('compass',15)+'<span>'+esc(t)+'</span></button>'}).join('');
  var p=[
    '<div class="tv-home-wrap"><div class="tv-list tv-home-alerts" id="hmAlerts"></div><div class="tv-home-shell">',
    '<aside class="tv-home-rail" id="hmSessions"><div class="tv-rail-head"><span class="tv-rail-title">历史会话</span>',
    '<button type="button" class="tv-icon-btn" id="hmNewBtn" title="新建对话" aria-label="新建对话">'+ico('plus',16)+'</button></div>',
    '<div class="tv-rail-list" id="hmSessionList"></div></aside><section class="tv-home-pane" id="hmChatPanel">',
    '<div class="tv-pane-head"><b id="hmChatTitle">新对话</b><span class="tv-topbar-spacer"></span><span class="tv-muted" id="hmSessionHint"></span></div>',
    '<div class="tv-pane-body" id="hmMsgs"><div class="tv-home-welcome" id="hmWelcome"><div class="tv-hero">',
    '<img src="/assets/logo-icon.png" alt="TeamVault" class="tv-hero-logo"><h1 class="tv-hero-title">你好，我是 TeamVault 助手</h1>',
    '<p class="tv-hero-sub" id="hmWelcomeHint"></p><div class="tv-seg" id="hmModeSeg" role="tablist">'+seg+'</div>',
    '<div class="tv-hero-row"><span class="tv-dept-pill">'+ico('building',14),
    '<select id="hmDeptSelect" aria-label="部门板块"><option value="">未指定部门板块</option></select></span>',
    '<label class="tv-check"><input type="checkbox" id="hmUseMemory" checked> 部门记忆</label>',
    '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="hmDeptMemBtn">'+ico('memory',14)+'<span>查看记忆</span></button></div>',
    '<div class="tv-hero-chips" id="hmExamples">'+chips+'</div></div></div><div id="hmFlow" class="tv-flow"></div></div>',
    '<div class="tv-composer" id="hmComposePanel"><div class="tv-composer-bar">',
    '<button type="button" class="tv-chip active" data-mode="auto">智能识别</button>',
    '<button type="button" class="tv-chip" data-mode="entry">记一笔</button>',
    '<button type="button" class="tv-chip" data-mode="query">查一下</button>',
    '<span class="tv-composer-tag" id="hmChatModeTag"></span><span class="tv-composer-tag" id="hmDeptTag" hidden></span>',
    '<span class="tv-topbar-spacer"></span><span class="tv-muted" id="hmModeHint"></span></div>',
    '<div class="tv-attach-row" id="hmAttach"></div><div class="tv-composer-row">',
    '<label class="tv-composer-ico" title="添加附件" aria-label="添加附件">'+ico('paperclip',18),
    '<input type="file" id="hmFile" multiple hidden accept="image/*,.pdf,.txt,.csv,.xlsx,.xls,.zip"></label>',
    '<textarea class="tv-composer-input" id="hmInput" rows="1" placeholder="'+esc(HM_MODE_PLACEHOLDER.auto)+'"></textarea>',
    '<button type="button" class="tv-composer-send" id="hmSendBtn" title="发送" aria-label="发送">'+ico('send',18)+'</button></div>',
    '<div class="tv-composer-foot"><span id="hmDropHint">可把图片 / PDF / 压缩包拖到这里</span>',
    '<span class="tv-topbar-spacer"></span><span>Enter 发送 / Shift+Enter 换行</span></div></div></section></div></div>'
  ];
  return p.join('');
}
function hmScroll(){var b=$('#hmMsgs');if(b)b.scrollTop=b.scrollHeight}
function hmShowWelcome(show){var w=$('#hmWelcome');if(w){if(show)w.removeAttribute('hidden');else w.setAttribute('hidden','hidden')}}
function hmAutoGrow(){var t=$('#hmInput');if(!t||!t.style)return;t.style.height='auto';t.style.height=Math.min(180,Math.max(38,t.scrollHeight||38))+'px'}

/* ---------- 交互模式 / 部门板块 ---------- */
function hmSetMode(mode){
  hmState.mode=mode||'auto';
  $$('#hmComposePanel [data-mode]').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-mode')===hmState.mode)});
  var hint=$('#hmModeHint');if(hint)hint.textContent=HM_MODE_HINT[hmState.mode]||HM_MODE_HINT.auto;
  var input=$('#hmInput');if(input)input.placeholder=HM_MODE_PLACEHOLDER[hmState.mode]||HM_MODE_PLACEHOLDER.auto;
}
function hmSetChatMode(mode){
  hmState.chatMode=(mode==='general_office')?'general_office':'strict_kb';
  $$('#hmModeSeg [data-chatmode]').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-chatmode')===hmState.chatMode)});
  var cur=HM_MODES.filter(function(m){return m.key===hmState.chatMode})[0]||HM_MODES[0];
  var tag=$('#hmChatModeTag');if(tag)tag.innerHTML=ico(cur.icon,12)+'<span>'+esc(cur.label)+'</span>';
  var hint=$('#hmWelcomeHint');if(hint)hint.textContent=cur.hint;
}
function hmDeptById(){
  var list=(TV.state&&TV.state.departments)||[];var want=Number(hmState.deptId||0);
  for(var i=0;i<list.length;i++){if(Number(list[i]&&list[i].id)===want)return list[i]}
  return null;
}
function hmRenderDept(){
  var sel=$('#hmDeptSelect');if(!sel)return;
  var list=(TV.state&&TV.state.departments)||[];
  var html='<option value="">未指定部门板块</option>';
  for(var i=0;i<list.length;i++){var d=list[i]||{};html+='<option value="'+esc(d.id)+'">'+esc(d.name||d.code||'')+'</option>'}
  sel.innerHTML=html;
  if(!hmDeptById()&&list.length>0)hmState.deptId=null;
  sel.value=hmState.deptId?String(hmState.deptId):'';
  hmSyncDeptUi();
}
function hmSyncDeptUi(){
  var dept=hmDeptById();
  var tag=$('#hmDeptTag');
  if(tag){if(dept){tag.textContent=dept.name||dept.code||'';tag.removeAttribute('hidden')}else{tag.setAttribute('hidden','hidden')}}
  var cb=$('#hmUseMemory');if(cb)cb.disabled=!dept;
  var btn=$('#hmDeptMemBtn');if(btn)btn.disabled=!(dept&&TV.deptMemory);
  var hint=$('#hmSessionHint');if(hint)hint.textContent=dept?'当前部门板块：'+(dept.name||dept.code||''):'';
}
function hmOpenDeptMemory(){
  var dept=hmDeptById();
  if(!dept){TV.toast('请先在上方选择一个部门板块','warn');return}
  if(TV.deptMemory&&typeof TV.deptMemory.open==='function'){TV.deptMemory.open(dept);return}
  TV.toast('部门记忆暂不可用','warn');
}

/* ---------- 发送 ---------- */
function hmSetSending(on){
  var b=$('#hmSendBtn');if(!b)return;
  b.disabled=Boolean(on);
  b.innerHTML=on?'<span class="tv-pulse-dot"></span>':ico('send',18);
  b.setAttribute('aria-label',on?'正在处理':'发送');
}
function hmRenderAttach(){
  var box=$('#hmAttach');if(!box)return;
  box.innerHTML=(hmState.files||[]).map(function(f,i){
    return '<span class="tv-badge blue">'+ico('paperclip',12)+'<span>'+esc(f.name||'附件')+'</span>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rm-file="'+i+'" aria-label="移除附件">'+ico('x',12)+'</button></span>';
  }).join('');
}
function hmChatPayload(file,text){
  var dept=hmDeptById();
  var out={sessionId:hmState.sessionId,message:text,file:file||null,chatMode:hmState.chatMode,inputMode:hmState.mode||'auto'};
  out.departmentId=hmState.deptId?Number(hmState.deptId):null;
  out.department=dept?String(dept.name||dept.code||''):'';
  out.useDeptMemory=Boolean(hmState.deptId&&hmState.useMemory);
  return out;
}
async function hmSend(text,file){
  if(hmState.sending)return;
  var flow=$('#hmFlow');if(!flow)return;
  var txt=String(text||'').trim();
  if(!txt&&!file)return;
  hmShowWelcome(false);
  flow.appendChild(hmUserMsgEl(txt,file?file.name:''));
  var aiEl=hmAiMsgEl();flow.appendChild(aiEl);
  var statusEl=$('.tv-msg-status',aiEl),textEl=$('.tv-msg-text',aiEl),draftEl=$('.tv-msg-draft',aiEl);
  var citeEl=$('.tv-msg-cites',aiEl),cardEl=$('.tv-msg-cards',aiEl),actEl=$('.tv-msg-acts',aiEl);
  var acc='';
  hmState.sending=true;hmSetSending(true);
  if(statusEl)statusEl.textContent='正在思考…';
  hmScroll();
  function paintDraft(draft){
    if(!draftEl||draftEl.getAttribute('data-done')==='1')return;
    draftEl.innerHTML=hmDraftCardHtml(draft,{contracts:hmContractsCache||[]});
    var one=$('.tv-draft',draftEl);
    if(one)hmWireDraft(one,draft,{contracts:hmContractsCache||[],onChanged:function(){
      draftEl.setAttribute('data-done','1');
      draftEl.innerHTML='<div class="tv-muted">该草稿已处理。</div>';
      hmRefreshAlerts();hmLoadSessions();
    }});
  }
  try{
    await hmSendChat(hmChatPayload(file,txt||'请识别并解析该文件内容'),{
      status:function(d){if(statusEl)statusEl.textContent=String((d&&d.text)||'处理中…')},
      draft:function(draft){
        if(statusEl)statusEl.textContent='';
        paintDraft(draft);
        if(!hmContractsCache&&can('can_view_finance'))hmLoadContracts().then(function(){paintDraft(draft)});
      },
      meta:function(d){
        if(d&&d.sessionId&&!hmState.sessionId)hmState.sessionId=Number(d.sessionId);
        var cits=(d&&d.citations)||[],cards=(d&&d.cards)||[];
        if(citeEl){citeEl.innerHTML=hmCiteButtonsHtml(cits);hmWireCitations(citeEl,cits)}
        if(cardEl){cardEl.innerHTML=hmCardsHtml(cards);hmWireCards(cardEl,cards)}
        hmScroll();
      },
      delta:function(t){acc+=t;if(textEl)textEl.textContent=acc;hmScroll()},
      done:function(d){
        if(statusEl)statusEl.textContent='';
        if(d&&d.sessionId&&!hmState.sessionId)hmState.sessionId=Number(d.sessionId);
        if(d&&d.messageId&&actEl){actEl.innerHTML=hmFeedbackHtml(d.messageId,'');hmWireFeedback(actEl)}
        hmLoadSessions();hmRefreshAlerts();
      },
      error:function(msg){
        if(statusEl)statusEl.textContent='';
        if(!acc&&textEl)textEl.textContent=msg;
        TV.toast(msg||'处理失败，请稍后重试','err');
      }
    });
  }catch(e){
    var em=(e&&e.message)||'发送失败，请稍后重试';
    if(statusEl)statusEl.textContent='';
    if(textEl&&!acc)textEl.textContent=em;
    TV.toast(em,'err');
  }finally{
    hmState.sending=false;hmSetSending(false);hmScroll();
  }
}
async function hmSendNow(){
  if(hmState.sending)return;
  var input=$('#hmInput');if(!input)return;
  var txt=String(input.value||'').trim();
  var files=(hmState.files||[]).slice();
  if(!txt&&!files.length){TV.toast('请输入内容或选择文件','warn');return}
  input.value='';hmState.files=[];hmRenderAttach();hmAutoGrow();
  if(files.length){for(var i=0;i<files.length;i++){await hmSend(i===0?txt:'',files[i])}return}
  await hmSend(txt,null);
}

function hmWire(){
  var sessions=$('#hmSessions');
  if(sessions)sessions.onclick=function(ev){
    var t=ev.target;
    var del=t&&t.closest?t.closest('[data-del-sid]'):null;
    if(del){ev.stopPropagation();hmDeleteSession(del.getAttribute('data-del-sid'));return}
    var item=t&&t.closest?t.closest('[data-sid]'):null;
    if(item)hmSelectSession(item.getAttribute('data-sid'));
  };
  var newBtn=$('#hmNewBtn');if(newBtn)newBtn.onclick=hmNewChat;
  var examples=$('#hmExamples');
  if(examples)examples.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-example]'):null;
    if(!b)return;
    var input=$('#hmInput');
    if(input){input.value=b.getAttribute('data-example');input.focus();hmAutoGrow()}
  };
  var seg=$('#hmModeSeg');
  if(seg)seg.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-chatmode]'):null;
    if(b)hmSetChatMode(b.getAttribute('data-chatmode'));
  };
  var deptSel=$('#hmDeptSelect');
  if(deptSel)deptSel.onchange=function(){hmState.deptId=deptSel.value?Number(deptSel.value):null;hmSyncDeptUi()};
  var memCb=$('#hmUseMemory');if(memCb)memCb.onchange=function(){hmState.useMemory=Boolean(memCb.checked)};
  var memBtn=$('#hmDeptMemBtn');if(memBtn)memBtn.onclick=hmOpenDeptMemory;
  var compose=$('#hmComposePanel');
  if(compose)compose.onclick=function(ev){
    var m=ev.target&&ev.target.closest?ev.target.closest('[data-mode]'):null;
    if(m){hmSetMode(m.getAttribute('data-mode'));return}
    var rm=ev.target&&ev.target.closest?ev.target.closest('[data-rm-file]'):null;
    if(rm){hmState.files.splice(Number(rm.getAttribute('data-rm-file')),1);hmRenderAttach()}
  };
  var sendBtn=$('#hmSendBtn');if(sendBtn)sendBtn.onclick=function(){hmSendNow()};
  var fileInput=$('#hmFile');
  if(fileInput)fileInput.onchange=function(){
    var picked=Array.prototype.slice.call(fileInput.files||[]);
    for(var i=0;i<picked.length;i++)hmState.files.push(picked[i]);
    fileInput.value='';hmRenderAttach();
  };
  var input=$('#hmInput');
  if(input){
    input.onkeydown=function(ev){if(ev.key==='Enter'&&!ev.shiftKey){if(ev.preventDefault)ev.preventDefault();hmSendNow()}};
    input.oninput=hmAutoGrow;
  }
  var panel=$('#hmChatPanel');
  if(panel&&compose){
    ['dragenter','dragover'].forEach(function(name){
      panel.addEventListener(name,function(ev){ev.preventDefault();compose.classList.add('is-dragover')});
    });
    ['dragleave','dragend'].forEach(function(name){
      panel.addEventListener(name,function(){compose.classList.remove('is-dragover')});
    });
    panel.addEventListener('drop',function(ev){
      ev.preventDefault();compose.classList.remove('is-dragover');
      var files=ev.dataTransfer&&ev.dataTransfer.files?Array.prototype.slice.call(ev.dataTransfer.files):[];
      if(!files.length)return;
      for(var i=0;i<files.length;i++)hmState.files.push(files[i]);
      hmRenderAttach();
      TV.toast('已添加 '+files.length+' 个附件，点发送开始识别','ok');
    });
  }
}
`

const homeBootJs = String.raw`
TV.sseChat = hmSendChat;
TV.registerView('home',{render:function(root){
  root.innerHTML=hmHtml();
  hmWire();
  hmSetMode(hmState.mode);
  hmSetChatMode(hmState.chatMode);
  hmRenderAttach();
  hmRenderDept();
  hmRenderSessions();
  hmLoadSessions();
  hmRefreshAlerts();
  hmAutoGrow();
  if(TV.refreshDepartments)TV.refreshDepartments().then(function(){hmRenderDept()});
  if(hmState.sessionId)hmLoadMessages(hmState.sessionId);
  else{hmShowWelcome(true);var t=$('#hmChatTitle');if(t)t.textContent='新对话'}
}});
`

export const homeViewJs = [homeCoreJs, homeSessionsJs, homeDraftItemsJs, homeDraftsJs, homeSseJs, homeBootJs, '\n})();\n'].join('\n')
