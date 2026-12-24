/**
 * 部门板块附：部门记忆 MEMORY.md 滑出抽屉（预览 / 编辑 / 历史版本 / 行级差异 / 回滚）。
 * 通过 TV.deptMemory.open(dept) 打开，独立挂载到 body，不依赖部门页面闭包。
 */
export const deptMemoryJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return (n<10?'0':'')+n}
function fmtTime(ms){if(!ms)return '-';var d=new Date(Number(ms));if(isNaN(d.getTime()))return '-';return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+' '+pad2(d.getHours())+':'+pad2(d.getMinutes())}
var SRC_LABEL={manual:'人工编辑',chat_iteration:'对话沉淀',rollback:'版本回滚'};
var dm={dept:null,data:null,history:[],mode:'preview',diff:null,diffLabel:'',loading:false,canEdit:false};

function splitLines(t){var s=String(t==null?'':t).replace(/\r\n/g,'\n').replace(/\r/g,'\n');if(!s)return [];var a=s.split('\n');if(a.length&&a[a.length-1]==='')a.pop();return a}
function lineDiff(oldMd,newMd){
  var a=splitLines(oldMd),b=splitLines(newMd),n=a.length,m=b.length,out=[];
  if(n*m>250000){
    var p=0;while(p<n&&p<m&&a[p]===b[p])p++;
    var s=0;while(s<n-p&&s<m-p&&a[n-1-s]===b[m-1-s])s++;
    for(var i=0;i<p;i++)out.push({k:'same',t:a[i]});
    for(var i2=p;i2<n-s;i2++)out.push({k:'del',t:a[i2]});
    for(var j2=p;j2<m-s;j2++)out.push({k:'add',t:b[j2]});
    for(var k=n-s;k<n;k++)out.push({k:'same',t:a[k]});
    return out;
  }
  var dp=[];for(var r=0;r<=n;r++){dp.push(new Array(m+1).fill(0))}
  for(var i=n-1;i>=0;i--){for(var j=m-1;j>=0;j--){dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1])}}
  var x=0,y=0;
  while(x<n&&y<m){
    if(a[x]===b[y]){out.push({k:'same',t:a[x]});x++;y++}
    else if(dp[x+1][y]>=dp[x][y+1]){out.push({k:'del',t:a[x]});x++}
    else{out.push({k:'add',t:b[y]});y++}
  }
  while(x<n)out.push({k:'del',t:a[x++]});
  while(y<m)out.push({k:'add',t:b[y++]});
  return out;
}
function diffHtml(ops){
  if(!ops||!ops.length)return '<div class="tv-muted">两个版本内容一致，没有差异。</div>';
  var html='<div style="border:1px solid var(--border);border-radius:8px;overflow:auto;max-height:320px;font-family:ui-monospace,Consolas,monospace;font-size:12px;background:var(--card)">';
    ops.forEach(function(op){
    var kind=op.k||op.kind||'same';var text=(op.t!==undefined?op.t:(op.line!==undefined?op.line:''));
    var bg=kind==='add'?'var(--green-soft)':(kind==='del'?'var(--red-soft)':'transparent');
    var mark=kind==='add'?'+':(kind==='del'?'-':' ');
    var color=kind==='add'?'var(--green)':(kind==='del'?'var(--red)':'var(--muted)');
    html+='<div style="padding:1px 8px;white-space:pre-wrap;word-break:break-word;background:'+bg+'"><span style="color:'+color+';display:inline-block;width:14px">'+mark+'</span>'+esc(text)+'</div>';
  });
  return html+'</div>';
}
function ensureDrawer(){
  var el=$('#tv-dept-memory-drawer');
  if(el)return el;
  el=document.createElement('aside');
  el.id='tv-dept-memory-drawer';
  el.className='tv-drawer';
  el.setAttribute('hidden','hidden');
  el.innerHTML='<div class="tv-drawer-head"><b style="flex:1" id="dmTitle">部门记忆</b>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-dm-close="1">关闭</button></div>'
    +'<div class="tv-drawer-body" id="dmBody"></div>';
  document.body.appendChild(el);
  el.addEventListener('click',function(ev){
    var t=ev.target;
    if(!t||!t.closest)return;
    if(t.closest('[data-dm-close]')){close();return}
    var mode=t.closest('[data-dm-mode]');
    if(mode){dm.mode=mode.getAttribute('data-dm-mode')||'preview';dm.diff=null;render();return}
    if(t.closest('[data-dm-cancel]')){dm.mode='preview';dm.diff=null;render();return}
    if(t.closest('[data-dm-save]')){save();return}
    if(t.closest('[data-dm-clear-diff]')){dm.diff=null;dm.diffLabel='';render();return}
    var hist=t.closest('[data-dm-history]');
    if(hist){showHistoryDiff(Number(hist.getAttribute('data-dm-history')));return}
    var rb=t.closest('[data-dm-rollback]');
    if(rb){rollback(Number(rb.getAttribute('data-dm-rollback')));return}
  });
  return el;
}
function headerHtml(){
  var d=dm.data||{};
  var dept=dm.dept||{};
  var html='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<b style="flex:1">'+esc(dept.name||d.name||'部门记忆')+'</b>'
    +'<button type="button" class="tv-btn tv-btn-ghost'+(dm.mode==='preview'?' active':'')+'" data-dm-mode="preview">预览</button>';
  if(dm.canEdit)html+='<button type="button" class="tv-btn tv-btn-ghost'+(dm.mode==='edit'?' active':'')+'" data-dm-mode="edit">编辑</button>';
  html+='</div>';
  html+='<div class="tv-muted" style="margin:6px 0 10px">最近更新：<span class="num">'+esc(fmtTime(d.updatedAt||dept.updatedAt))+'</span> · '
    +'对话与起草时自动注入，建议控制在 3000 字以内'+(d.truncated?' · 内容较长已截断显示':'')+'</div>';
  return html;
}
function render(){
  var body=$('#dmBody');if(!body)return;
  var d=dm.data||{};
  var title=$('#dmTitle');if(title)title.textContent='部门记忆'+(dm.dept&&dm.dept.name?(' · '+dm.dept.name):'');
  if(dm.loading){body.innerHTML='<p class="tv-muted">正在加载部门记忆…</p>';return}
  var html=headerHtml();
  if(dm.mode==='edit'&&dm.canEdit){
    html+='<textarea class="tv-textarea" id="dmEditText" rows="16" style="width:100%;background:var(--surface-2);color:var(--text)">'+esc(d.contentMd||'')+'</textarea>'
      +'<label class="tv-model-row" style="margin-top:8px"><span class="tv-muted">本次修改说明（可选）</span>'
      +'<input class="tv-input" id="dmChangeSummary" placeholder="例如：补充开票口径"></label>'
      +'<div class="tv-row" style="display:flex;gap:8px;margin-top:8px">'
      +'<button type="button" class="tv-btn tv-btn-primary" data-dm-save="1">保存部门记忆</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dm-cancel="1">取消</button></div>';
  }else{
    html+='<div style="white-space:pre-wrap;word-break:break-word;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:10px;min-height:120px;max-height:42vh;overflow:auto;color:var(--text)">'
      +(d.contentMd?esc(d.contentMd):'<span class="tv-muted">还没有部门记忆内容。</span>')+'</div>';
    if(!dm.canEdit)html+='<div class="tv-muted" style="margin-top:6px">当前账号可查看部门记忆，编辑需由管理员授予「可编辑部门记忆」权限。</div>';
  }
  if(dm.diff){
    html+='<div style="margin-top:12px"><div class="tv-row" style="display:flex;gap:8px;align-items:center"><b>差异预览</b><span class="tv-muted">'+esc(dm.diffLabel||'')+'</span><span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dm-clear-diff="1">收起差异</button></div>'
      +'<div style="margin-top:6px">'+diffHtml(dm.diff)+'</div></div>';
  }
  html+='<div style="margin-top:14px"><div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><b>历史版本</b><span class="tv-muted">最多显示最近 20 条</span></div>';
  if(!dm.history.length)html+='<div class="tv-muted">还没有历史版本记录。</div>';
  dm.history.forEach(function(h){
    html+='<div class="tv-card" style="padding:8px;margin-bottom:6px;background:var(--card)">'
      +'<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
      +'<span class="tv-badge">'+esc(SRC_LABEL[h.source]||h.source||'版本')+'</span>'
      +'<b class="num">#'+esc(h.id)+'</b><span class="tv-muted num">'+esc(fmtTime(h.created_at))+'</span>'
      +'<span class="tv-muted">'+esc(h.edited_by||'')+'</span><span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-dm-history="'+esc(h.id)+'">查看差异</button>';
    if(dm.canEdit)html+='<button type="button" class="tv-btn tv-btn-ghost" data-dm-rollback="'+esc(h.id)+'">回滚到此版本</button>';
    html+='</div>'+(h.change_summary?'<div class="tv-muted" style="margin-top:4px">'+esc(h.change_summary)+'</div>':'')+'</div>';
  });
  html+='</div>';
  body.innerHTML=html;
}
async function load(){
  if(!dm.dept||!dm.dept.id)return;
  dm.loading=true;render();
  var id=Number(dm.dept.id);
  try{
    var res=await TV.api('GET','/api/departments/'+id+'/memory');
    dm.data=res||{};
    dm.canEdit=Boolean(res&&res.canEditMemory);
    if(!dm.canEdit&&dm.mode==='edit')dm.mode='preview';
    var hist=await TV.api('GET','/api/departments/'+id+'/memory/history?limit=20').catch(function(){return []});
    dm.history=Array.isArray(hist)?hist:[];
  }catch(e){
    dm.loading=false;
    var body=$('#dmBody');
    if(body)body.innerHTML='<p class="tv-error">部门记忆加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    return;
  }
  dm.loading=false;render();
}
async function save(){
  if(!dm.canEdit||!dm.dept)return;
  var ta=$('#dmEditText');if(!ta)return;
  var content=String(ta.value||'');
  if(!content.trim()){TV.toast('部门记忆内容不能为空','warn');return}
  var sumEl=$('#dmChangeSummary');
  var payload={contentMd:content,changeSummary:sumEl?String(sumEl.value||'').trim():''};
  var btn=$('[data-dm-save]');
  if(btn)btn.disabled=true;
  try{
    var res=await TV.api('PUT','/api/departments/'+Number(dm.dept.id)+'/memory',payload);
    if(res&&res.contentMd!==undefined&&dm.data)dm.data.contentMd=res.contentMd;
    dm.diff=res&&res.diff?res.diff:null;
    dm.diffLabel='保存后的变更';
    dm.mode='preview';
    TV.toast('部门记忆已保存','ok');
    await load();
  }catch(e){if(btn)btn.disabled=false;TV.toast(e.message||'保存失败','err')}
}
function showHistoryDiff(hid){
  var row=dm.history.filter(function(h){return Number(h.id)===hid})[0];
  if(!row||!dm.data){TV.toast('找不到该历史版本','warn');return}
  dm.diff=lineDiff(dm.data.contentMd||'',row.content_md||'');
  dm.diffLabel='当前内容 → 历史版本 #'+hid;
  render();
}
function rollback(hid){
  if(!dm.canEdit||!dm.dept)return;
  TV.confirmDialog('回滚部门记忆','将把部门记忆恢复到历史版本 #'+hid+'，并生成一条新的回滚记录，确定继续吗？').then(function(yes){
    if(!yes)return;
    TV.api('POST','/api/departments/'+Number(dm.dept.id)+'/memory/rollback',{historyId:hid}).then(function(res){
      dm.mode='preview';
      dm.diff=res&&res.diff?res.diff:null;
      dm.diffLabel='回滚后的变更';
      TV.toast('已回滚到历史版本 #'+hid,'ok');
      return load();
    }).catch(function(e){TV.toast(e.message||'回滚失败','err')});
  });
}
function close(){
  var el=$('#tv-dept-memory-drawer');
  if(el){el.classList.remove('open');el.setAttribute('hidden','hidden')}
}
function open(dept){
  if(!dept||!dept.id){TV.toast('请先选择部门板块','warn');return}
  dm.dept=dept;dm.data=null;dm.history=[];dm.diff=null;dm.diffLabel='';dm.mode='preview';dm.canEdit=Boolean(dept.canEditMemory);
  var el=ensureDrawer();
  el.removeAttribute('hidden');
  el.classList.add('open');
  load();
}
TV.deptMemory={open:open,close:close};
})();
`
