/**
 * 视图 1：对话与记账（默认首页 #/home）。
 * 顶部到期提醒条 + 待确认草稿提醒条；桌面左中布局（会话列表 + 聊天区 + 独立输入区），手机单列。
 * 流式请求在 home-sse.ts，草稿卡片与批量核对弹窗在 home-drafts.ts，三部分拼进同一个闭包。
 */
import { homeDraftsJs } from './home-drafts.js'
import { homeSseJs } from './home-sse.js'
import { homeSessionsJs } from './home-sessions.js'

const homeCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return (n<10?'0':'')+n}
function money(v){var n=Number(v||0);if(!isFinite(n))n=0;var neg=n<0;n=Math.abs(n);var p=n.toFixed(2).split('.');p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');return (neg?'-':'')+'¥'+p.join('.')}
function nav(h){try{if(typeof TV.nav==='function'){TV.nav(h);return}}catch(e){}location.hash=h}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}

var hmState={sessionId:null,sessions:[],mode:'auto',files:[],sending:false};
var hmContractsCache=null;

var HM_HTML='<div class="tv-list" id="hmAlerts" style="margin-bottom:10px"></div>'
 +'<div class="tv-home-grid tv-grid">'
 +'<aside class="tv-card tv-home-sessions" id="hmSessions" style="min-width:210px">'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px"><b>历史会话</b><span style="flex:1"></span><button type="button" class="tv-btn tv-btn-primary" id="hmNewBtn">+ 新对话</button></div>'
 +'<div id="hmSessionList" class="tv-list"></div></aside>'
 +'<section class="tv-card tv-home-chat" id="hmChatPanel" style="display:flex;flex-direction:column;min-height:420px;flex:1">'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px"><b id="hmChatTitle">新对话</b><span style="flex:1"></span><span class="tv-muted" id="hmSessionHint"></span></div>'
 +'<div id="hmMsgs" style="flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:10px">'
 +'<div id="hmWelcome" class="tv-card" style="padding:12px">'
 +'<b>你好，我是 TeamVault 助手</b>'
 +'<p class="tv-muted">一句话记账、上传票据照片、查合同尾款或内部资料，识别结果都会先给出确认卡片，核对后才写入正式台账。</p>'
 +'<div class="tv-row" style="display:flex;flex-wrap:wrap;gap:8px" id="hmExamples">'
 +'<button type="button" class="tv-chip" data-example="上个月开了多少发票？">上个月开了多少发票？</button>'
 +'<button type="button" class="tv-chip" data-example="哪些合同还有尾款没收？">哪些合同还有尾款没收？</button>'
 +'<button type="button" class="tv-chip" data-example="查一下报价记录">查一下报价记录</button>'
 +'<button type="button" class="tv-chip" data-example="30 天内有哪些证书到期？">30 天内有哪些证书到期？</button>'
 +'</div></div>'
 +'<div id="hmFlow" class="tv-list" style="display:flex;flex-direction:column;gap:10px"></div>'
 +'</div></section></div>'
 +'<div class="tv-card" id="hmComposePanel" style="margin-top:10px">'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
 +'<button type="button" class="tv-chip active" data-mode="auto">智能识别</button>'
 +'<button type="button" class="tv-chip" data-mode="entry">记一笔</button>'
 +'<button type="button" class="tv-chip" data-mode="query">查一下</button>'
 +'<span class="tv-muted" id="hmModeHint">直接说事或粘贴票据信息，也可以直接提问</span></div>'
 +'<div class="tv-row" id="hmAttach" style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0"></div>'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:flex-end;margin-top:6px">'
 +'<label class="tv-btn tv-btn-ghost" title="添加附件">📎<input type="file" id="hmFile" multiple hidden accept="image/*,.pdf,.txt,.csv,.xlsx,.xls,.zip"></label>'
 +'<textarea class="tv-textarea" id="hmInput" rows="2" style="flex:1" placeholder="输入一句话记账、票据信息或提问，可附上文件…"></textarea>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="hmSendBtn">发送</button></div>'
 +'<div class="tv-muted" id="hmDropHint">点回形针选择文件，或把图片 / PDF / 压缩包拖到聊天区域。</div></div>';

var HM_MODE_HINT={auto:'直接说事或粘贴票据信息，也可以直接提问',entry:'用一句话记录一笔台账，例如：记一笔 给上海云帆贸易开票 3500 元 今天',query:'直接提问，例如：哪些合同还有尾款没收？'};
var HM_MODE_PLACEHOLDER={auto:'输入一句话记账、票据信息或提问，可附上文件…',entry:'例如：记一笔 给上海云帆贸易报价官网改版 3500 元',query:'例如：上个月开了多少发票？'};

function hmScroll(){var b=$('#hmMsgs');if(b)b.scrollTop=b.scrollHeight}
function hmShowWelcome(show){var w=$('#hmWelcome');if(w){if(show)w.removeAttribute('hidden');else w.setAttribute('hidden','hidden')}}

/* ---------- 发送 ---------- */
function hmSetSending(on){
  var b=$('#hmSendBtn');if(b){b.disabled=Boolean(on);b.textContent=on?'正在处理…':'发送'}
}
function hmRenderAttach(){
  var box=$('#hmAttach');if(!box)return;
  box.innerHTML=(hmState.files||[]).map(function(f,i){
    return '<span class="tv-badge blue">📎 '+esc(f.name||'附件')+' <button type="button" class="tv-btn tv-btn-ghost" data-rm-file="'+i+'">×</button></span>';
  }).join('');
}
async function hmSend(text,file){
  if(hmState.sending)return;
  var flow=$('#hmFlow');if(!flow)return;
  var txt=String(text||'').trim();
  if(!txt&&!file)return;
  hmShowWelcome(false);
  flow.appendChild(hmUserMsgEl(txt,file?file.name:''));
  var aiEl=hmAiMsgEl();
  flow.appendChild(aiEl);
  var statusEl=$('.tv-msg-status',aiEl);
  var textEl=$('.tv-msg-text',aiEl);
  var draftEl=$('.tv-msg-draft',aiEl);
  var citeEl=$('.tv-msg-cites',aiEl);
  var cardEl=$('.tv-msg-cards',aiEl);
  var actEl=$('.tv-msg-acts',aiEl);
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
    await hmSendChat({sessionId:hmState.sessionId,message:txt||'请识别并解析该文件内容',file:file||null},{
      status:function(d){if(statusEl)statusEl.textContent=String((d&&d.text)||'处理中…')},
      draft:function(draft){
        if(statusEl)statusEl.textContent='';
        paintDraft(draft);
        if(!hmContractsCache&&can('can_view_finance')){
          hmLoadContracts().then(function(){paintDraft(draft)});
        }
      },
      meta:function(d){
        if(d&&d.sessionId&&!hmState.sessionId)hmState.sessionId=Number(d.sessionId);
        var cits=(d&&d.citations)||[];var cards=(d&&d.cards)||[];
        if(citeEl){citeEl.innerHTML=hmCiteButtonsHtml(cits);hmWireCitations(citeEl,cits)}
        if(cardEl){cardEl.innerHTML=hmCardsHtml(cards);hmWireCards(cardEl,cards)}
        hmScroll();
      },
      delta:function(t){
        acc+=t;
        if(textEl)textEl.textContent=acc;
        hmScroll();
      },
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
  input.value='';hmState.files=[];hmRenderAttach();
  if(files.length){
    for(var i=0;i<files.length;i++){await hmSend(i===0?txt:'',files[i])}
    return;
  }
  await hmSend(txt,null);
}

function hmSetMode(mode){
  hmState.mode=mode||'auto';
  $$('#hmComposePanel [data-mode]').forEach(function(b){
    b.classList.toggle('active',b.getAttribute('data-mode')===hmState.mode);
  });
  var hint=$('#hmModeHint');if(hint)hint.textContent=HM_MODE_HINT[hmState.mode]||HM_MODE_HINT.auto;
  var input=$('#hmInput');if(input)input.placeholder=HM_MODE_PLACEHOLDER[hmState.mode]||HM_MODE_PLACEHOLDER.auto;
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
    if(input){input.value=b.getAttribute('data-example');input.focus()}
  };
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
    fileInput.value='';
    hmRenderAttach();
  };
  var input=$('#hmInput');
  if(input)input.onkeydown=function(ev){
    if(ev.key==='Enter'&&!ev.shiftKey){if(ev.preventDefault)ev.preventDefault();hmSendNow()}
  };
  var panel=$('#hmChatPanel');
  if(panel){
    ['dragenter','dragover'].forEach(function(name){
      panel.addEventListener(name,function(ev){ev.preventDefault();panel.style.outline='2px dashed #2563EB'});
    });
    ['dragleave','dragend'].forEach(function(name){
      panel.addEventListener(name,function(){panel.style.outline=''});
    });
    panel.addEventListener('drop',function(ev){
      ev.preventDefault();panel.style.outline='';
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
  root.innerHTML=HM_HTML;
  hmWire();
  hmSetMode(hmState.mode);
  hmRenderAttach();
  hmRenderSessions();
  hmLoadSessions();
  hmRefreshAlerts();
  if(hmState.sessionId)hmLoadMessages(hmState.sessionId);
  else{hmShowWelcome(true);$('#hmChatTitle').textContent='新对话'}
}});
`

export const homeViewJs = [homeCoreJs, homeSessionsJs, homeDraftsJs, homeSseJs, homeBootJs, '\n})();\n'].join('\n')
