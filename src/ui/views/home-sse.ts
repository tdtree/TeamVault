/**
 * 首页附：对话流式请求（SSE + JSON 降级）、引用徽章、结构化卡片（复制表格）、反馈按钮与历史消息渲染。
 * 本文件导出的 JS 片段被 home.ts 拼进同一个闭包。
 */
export const homeSseJs = String.raw`
function hmCellText(key,val){
  if(val==null||val==='')return '';
  if(typeof val==='number'){
    var k=String(key||'');
    if(k.indexOf('percent')>=0)return String(Math.round(val*10)/10)+'%';
    if(k.indexOf('amount')>=0||k.indexOf('unpaid')>=0||k.indexOf('total')>=0)return money(val);
    return String(val);
  }
  return String(val);
}
function hmCardHtml(card,idx){
  if(card&&card.type==='memory_update_suggestion'&&typeof hmMemoryCardHtml==='function')return hmMemoryCardHtml(card,idx);
  if(card&&card.type==='project_quote_confirm'&&TV.projectTree&&typeof TV.projectTree.confirmCardHtml==='function')return TV.projectTree.confirmCardHtml(card,idx);
  var cols=card.columns||[];var rows=card.rows||[];
  var html='<div class="tv-card tv-chat-card" data-card-idx="'+idx+'">';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center"><b>'+esc(card.title||'查询结果')+'</b><span style="flex:1"></span>';
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-card-copy="'+idx+'">复制表格</button></div>';
  html+='<div style="overflow-x:auto"><table class="tv-table"><thead><tr>';
  cols.forEach(function(c){html+='<th>'+esc(c&&(c.label||c.key)||'')+'</th>'});
  html+='</tr></thead><tbody>';
  if(!rows.length)html+='<tr><td class="tv-muted" colspan="'+(cols.length||1)+'">暂无数据</td></tr>';
  rows.forEach(function(r){
    html+='<tr>';
    cols.forEach(function(c){html+='<td>'+esc(hmCellText(c&&c.key,r?r[c.key]:''))+'</td>'});
    html+='</tr>';
  });
  html+='</tbody></table></div></div>';
  return html;
}
function hmCardsHtml(cards){
  return (cards||[]).map(function(c,i){return hmCardHtml(c||{},i)}).join('');
}
function hmWireCards(container,cards){
  if(!container)return;
  var list=cards||[];
  container.onclick=function(ev){
    var t=ev.target;
    var copyBtn=t&&t.closest?t.closest('[data-card-copy]'):null;
    var csvBtn=t&&t.closest?t.closest('[data-card-csv]'):null;
    var memBtn=t&&t.closest?t.closest('[data-mem-confirm]'):null;
    if(memBtn){
      var cm=list[Number(memBtn.getAttribute('data-mem-confirm'))];
      if(cm&&typeof hmConfirmMemoryCard==='function')hmConfirmMemoryCard(cm,memBtn);
      return;
    }
    if(copyBtn){
      var c1=list[Number(copyBtn.getAttribute('data-card-copy'))];
      if(!c1)return;
      try{TV.copyText(TV.mdTable(c1.columns||[],c1.rows||[])).then(function(){TV.toast('表格已复制，可直接粘贴到聊天或表格软件','ok')}).catch(function(){TV.toast('复制失败，请手动选中表格内容','warn')})}
      catch(e){TV.toast('复制失败，请手动选中表格内容','warn')}
      return;
    }
    if(csvBtn){
      if(!(TV.canDownload&&TV.canDownload())){TV.toast('权限不足，请联系管理员开通下载权限','warn');return}
      var c2=list[Number(csvBtn.getAttribute('data-card-csv'))];
      if(!c2)return;
      try{
        var p=TV.downloadCardCsv(c2);
        if(p&&typeof p.catch==='function')p.catch(function(e){TV.toast((e&&e.message)||'导出失败','err')});
      }catch(e){TV.toast((e&&e.message)||'导出失败','err')}
    }
  };
}
function hmCiteButtonsHtml(citations){
  var list=citations||[];
  if(!list.length)return '';
  var html='<div class="tv-row" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center"><span class="tv-muted">引用来源：</span>';
  list.forEach(function(c,i){
    var idx=Number(c&&c.index!=null?c.index:(i+1));
    var title=(c&&(c.title||c.source_path||''))||'来源';
    var tip=(c&&(c.snippet||c.content||''))||'';
    html+='<button type="button" class="tv-chip tv-cite" data-cite-idx="'+idx+'" title="'+esc(tip)+'">['+idx+'] '+esc(title)+'</button>';
  });
  return html+'</div>';
}
function hmWireCitations(container,citations){
  if(!container)return;
  container.onclick=function(ev){
    var btn=ev.target&&ev.target.closest?ev.target.closest('[data-cite-idx]'):null;
    if(!btn)return;
    var idx=Number(btn.getAttribute('data-cite-idx'));
    if(TV.cit&&typeof TV.cit.set==='function')TV.cit.set(citations||[]);
    if(TV.cit&&typeof TV.cit.open==='function')TV.cit.open(idx);
  };
}
function hmFeedbackHtml(messageId,rating){
  if(!messageId)return '';
  return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm'+(rating==='up'?' active':'')+'" data-fb="up" data-mid="'+esc(messageId)+'">'+ico('check',13)+' 有用</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm'+(rating==='down'?' active':'')+'" data-fb="down" data-mid="'+esc(messageId)+'">'+ico('alert',13)+' 没帮助</button>';
}
function hmWireFeedback(el){
  if(!el)return;
  el.onclick=function(ev){
    var btn=ev.target&&ev.target.closest?ev.target.closest('[data-fb]'):null;
    if(!btn)return;
    var mid=Number(btn.getAttribute('data-mid'));
    var rating=btn.getAttribute('data-fb');
    TV.api('POST','/api/chat/feedback',{messageId:mid,rating:rating,note:''}).then(function(){
      TV.toast(rating==='up'?'感谢反馈':'已记录，我们会尽快补充资料','ok');
      $$('[data-fb]',el).forEach(function(b){b.classList.toggle('active',b===btn)});
    }).catch(function(e){TV.toast(e.message||'反馈提交失败','err')});
  };
}

/* ---------- 消息气泡 ---------- */
function hmAiMsgEl(){
  var el=document.createElement('div');
  el.className='tv-msg tv-msg-ai';
  el.innerHTML='<div class="tv-msg-status tv-muted"></div>'
    +'<div class="tv-msg-text" style="white-space:pre-wrap"></div>'
    +'<div class="tv-msg-draft"></div>'
    +'<div class="tv-msg-cites"></div>'
    +'<div class="tv-msg-cards"></div>'
    +'<div class="tv-msg-acts tv-row" style="display:flex;gap:8px;align-items:center"></div>';
  return el;
}
function hmUserMsgEl(text,fileName){
  var el=document.createElement('div');
  el.className='tv-msg tv-msg-user';
  var inner=esc(text||'');
  if(fileName)inner+=(inner?'\n':'')+'附件：'+esc(fileName);
  el.innerHTML='<div class="tv-msg-text" style="white-space:pre-wrap">'+inner+'</div>';
  return el;
}
function hmHistoryMsgHtml(m){
  var ai=m.role!=='user';
  var html='<div class="tv-msg '+(ai?'tv-msg-ai':'tv-msg-user')+'">';
  html+='<div class="tv-msg-text" style="white-space:pre-wrap">'+esc(m.content||'')+'</div>';
  if(ai){
    html+='<div class="tv-msg-draft"></div><div class="tv-msg-cites"></div><div class="tv-msg-cards"></div>';
    html+='<div class="tv-msg-acts tv-row" style="display:flex;gap:8px;align-items:center"></div>';
  }
  return html+'</div>';
}
function hmRenderHistory(flowEl,messages){
  if(!flowEl)return;
  var list=messages||[];
  if(!list.length){flowEl.innerHTML='';return}
  flowEl.innerHTML=list.map(hmHistoryMsgHtml).join('');
  var nodes=flowEl.querySelectorAll('.tv-msg');
  for(var i=0;i<list.length&&i<nodes.length;i++){
    var m=list[i];var el=nodes[i];
    if(m.role==='user')continue;
    var citeBox=el.querySelector('.tv-msg-cites');
    if(citeBox){citeBox.innerHTML=hmCiteButtonsHtml(m.citations);hmWireCitations(citeBox,m.citations||[])}
    var cardBox=el.querySelector('.tv-msg-cards');
    if(cardBox){cardBox.innerHTML=hmCardsHtml(m.cards||[]);hmWireCards(cardBox,m.cards||[])}
    var actBox=el.querySelector('.tv-msg-acts');
    if(actBox){actBox.innerHTML=hmFeedbackHtml(m.id,'');hmWireFeedback(actBox)}
  }
  flowEl.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-open-drafts]'):null;
    if(b)hmOpenDraftDrawer(null);
  };
}

/* ---------- SSE 事件分发 ---------- */
function hmDispatchEvent(evName,data,h){
  var d=data||{};
  if(evName==='status'){if(h.status)h.status(d);return}
  if(evName==='draft'){if(h.draft)h.draft(d.draft||d,d);return}
  if(evName==='meta'){if(h.meta)h.meta(d);return}
  if(evName==='delta'){if(h.delta)h.delta(String(d.text!=null?d.text:(d.delta!=null?d.delta:'')));return}
  if(evName==='done'){if(h.done)h.done(d);return}
  if(evName==='error'){if(h.error)h.error(String(d.error||d.message||'处理失败，请稍后重试'));return}
}
function hmSseHandleBlock(block,h){
  var raw=String(block||'').replace(/\r/g,'');
  if(!raw.trim())return;
  var lines=raw.split('\n');
  var evName='message';var dataLines=[];
  for(var i=0;i<lines.length;i++){
    var ln=lines[i];
    if(ln.indexOf('event:')===0)evName=ln.slice(6).trim();
    else if(ln.indexOf('data:')===0)dataLines.push(ln.slice(5).trim());
  }
  if(!dataLines.length)return;
  var payloadText=dataLines.join('\n');
  var data=null;
  try{data=JSON.parse(payloadText)}catch(e){data={text:payloadText}}
  hmDispatchEvent(evName,data,h);
}

/* opts={sessionId, message, file, chatMode, inputMode, departmentId, useDeptMemory}; h={status,draft,meta,delta,done,error} */
async function hmSendChat(opts,h){
  h=h||{};
  var headers={'Accept':'text/event-stream'};
  var inputMode=(opts.inputMode==='entry'||opts.inputMode==='query')?opts.inputMode:'auto';
  var body;
  if(opts.file){
    var fd=new FormData();
    if(opts.sessionId)fd.append('sessionId',String(opts.sessionId));
    fd.append('message',opts.message||'请识别并解析该文件内容');
    fd.append('chatMode',String(opts.chatMode||'strict_kb'));
    fd.append('inputMode',inputMode);
    fd.append('departmentId',opts.departmentId?String(opts.departmentId):'');
    if(opts.department)fd.append('department',String(opts.department));
    fd.append('useDeptMemory',opts.useDeptMemory?'1':'0');
    fd.append('file',opts.file,opts.file.name||'attachment');
    body=fd;
  }else{
    var payload={message:opts.message||'',chatMode:String(opts.chatMode||'strict_kb'),inputMode:inputMode};
    if(opts.sessionId)payload.sessionId=opts.sessionId;
    payload.departmentId=opts.departmentId?Number(opts.departmentId):null;
    if(opts.department)payload.department=String(opts.department);
    payload.useDeptMemory=Boolean(opts.useDeptMemory);
    headers['Content-Type']='application/json';
    body=JSON.stringify(payload);
  }
  var res=null;
  try{
    res=await fetch('/api/chat/send',{method:'POST',credentials:'same-origin',headers:headers,body:body});
  }catch(e){
    throw new Error('网络异常，请检查连接后重试');
  }
  var ctype=String((res.headers&&res.headers.get&&res.headers.get('content-type'))||'').toLowerCase();
  if(res.ok&&ctype.indexOf('text/event-stream')>=0&&res.body&&typeof res.body.getReader==='function'){
    var reader=res.body.getReader();
    var dec=new TextDecoder('utf-8');
    var buf='';
    while(true){
      var step=await reader.read();
      if(step&&step.done)break;
      buf+=dec.decode(step.value,{stream:true});
      var at;
      while((at=buf.indexOf('\n\n'))>=0){
        var blk=buf.slice(0,at);buf=buf.slice(at+2);
        hmSseHandleBlock(blk,h);
      }
    }
    buf+=dec.decode();
    if(buf.trim())hmSseHandleBlock(buf,h);
    return;
  }
  var json=null;
  try{json=await res.json()}catch(e){}
  if(!res.ok||!json||json.ok===false){
    var msg=(json&&(json.error||json.message))||'请求失败，请稍后重试';
    if(res.status===401)msg='登录已失效，请重新登录';
    throw new Error(msg);
  }
  var data=json.data!==undefined?json.data:json;
  if(data&&Array.isArray(data.events)&&data.events.length){
    data.events.forEach(function(ev){
      var name=ev&&(ev.event||ev.type);
      var payloadEv=ev&&ev.data!==undefined?ev.data:ev;
      hmDispatchEvent(name,payloadEv,h);
    });
    if(!data.events.some(function(ev){return ev&&ev.event==='done'})){
      if(h.done)h.done({messageId:data.messageId,sessionId:data.sessionId});
    }
    return;
  }
  if(data&&(data.citations||data.cards)&&h.meta)h.meta({sessionId:data.sessionId,citations:data.citations||[],cards:data.cards||[]});
  if(data&&data.draft&&h.draft)h.draft(data.draft,data);
  if(data&&data.reply&&h.delta)h.delta(String(data.reply));
  if(h.done)h.done({messageId:data&&data.messageId,sessionId:data&&data.sessionId});
}
`
