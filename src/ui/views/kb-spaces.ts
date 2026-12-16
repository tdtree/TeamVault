/**
 * 资料视图附：NAS 挂载空间卡片、文件统计与异常提示、立即同步、手动识字、空间表单与文件分页清单。
 * 与 kb.ts 拼进同一个闭包。
 */
export const kbSpacesJs = String.raw`
function kbRelPath(p){
  var s=String(p||'');
  var parts=s.split('::');
  if(parts.length>1)return '压缩包内文件：'+parts[parts.length-1]+'（压缩包 '+parts[0]+'）';
  return s;
}
function kbModeBadge(mode){return '<span class="tv-badge blue">'+esc(MODE_LABEL[mode]||'仅查资料')+'</span>'}

function kbSpaceCardHtml(s){
  var html='<div class="tv-card" data-space-card="'+esc(s.id)+'">';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">';
  html+='<b>'+esc(s.name||'')+'</b>'+kbModeBadge(s.ingest_mode);
  html+='<span class="tv-badge '+(Number(s.enabled)?'green':'red')+'">'+(Number(s.enabled)?'已启用':'已停用')+'</span>';
  html+='<span class="tv-badge">'+(Number(s[F_ALLOW_OCR])?'允许云端识字':'仅解析文本层')+'</span>';
  html+='<span style="flex:1"></span>';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-sp-scan="'+esc(s.id)+'">立即同步</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-sp-files="'+esc(s.id)+'">查看文件</button>';
  if(can('is_admin'))html+='<button type="button" class="tv-btn tv-btn-ghost" data-sp-edit="'+esc(s.id)+'">编辑</button>';
  html+='</div>';
  html+='<div class="tv-muted" style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px">'
   +'<span>编码：'+esc(s.code||'')+'</span>'
   +'<span>路径：'+esc(s.host_mount_path||'（网页文档空间）')+'</span>'
   +(s.lan_path_prefix?('<span>局域网前缀：'+esc(s.lan_path_prefix)+'</span>'):'')
   +'<span>上次同步：'+esc(fmtTime(s.last_scan_at))+'</span>'
   +'<span data-sp-count="'+esc(s.id)+'">正在统计文件…</span></div>';
  html+='<div class="tv-list" data-sp-issues="'+esc(s.id)+'" style="margin-top:6px"></div>';
  html+='<div data-sp-files-box="'+esc(s.id)+'"></div>';
  return html+'</div>';
}

function kbIssueHtml(spaceId,f){
  var st=f.status;
  if(st===ST_CAPPED){
    return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="tv-badge amber">超页待手动识字</span>'
      +'<span>'+esc(kbRelPath(f.rel_path))+'</span><span class="tv-muted">'+esc(f.error_msg||'扫描页数超过单文件上限')+'</span><span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-primary" data-reindex="'+esc(f.id)+'" data-reindex-space="'+esc(spaceId)+'">手动识字</button></div>';
  }
  if(st===ST_ENCRYPTED){
    return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="tv-badge amber">加密压缩包已跳过</span>'
      +'<span>'+esc(kbRelPath(f.rel_path))+'</span><span class="tv-muted">请解压后再放入目录</span></div>';
  }
  if(st==='error'){
    return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="tv-badge red">解析失败</span>'
      +'<span>'+esc(kbRelPath(f.rel_path))+'</span><span class="tv-muted">'+esc(f.error_msg||'')+'</span><span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-ghost" data-reindex="'+esc(f.id)+'" data-reindex-space="'+esc(spaceId)+'">重新解析</button></div>';
  }
  return '';
}

async function kbLoadIssues(id){
  var countEl=$('[data-sp-count="'+id+'"]');
  var box=$('[data-sp-issues="'+id+'"]');
  function get(q){return TV.api('GET','/api/spaces/'+id+'/files?'+q).catch(function(){return {total:0,files:[]}})}
  try{
    var res=await Promise.all([
      get('limit=1'),
      get('status=indexed&limit=1'),
      get('status='+encodeURIComponent(ST_ENCRYPTED)+'&limit=5'),
      get('status='+encodeURIComponent(ST_CAPPED)+'&limit=5'),
      get('status=error&limit=5')
    ]);
    var total=Number(res[0].total||0), indexed=Number(res[1].total||0);
    var encTotal=Number(res[2].total||0), capTotal=Number(res[3].total||0), errTotal=Number(res[4].total||0);
    if(countEl)countEl.textContent='已生效 '+indexed+' / 文件 '+total+' · 加密跳过 '+encTotal+' · 超页待识字 '+capTotal+' · 失败 '+errTotal;
    if(!box)return;
    var rows=[];
    [res[3],res[2],res[4]].forEach(function(r){
      var items=r.files||r.items||[];
      for(var i=0;i<items.length;i++)rows.push(kbIssueHtml(id,items[i]));
    });
    box.innerHTML=rows.join('');
  }catch(e){
    if(countEl)countEl.textContent='文件统计暂不可用';
  }
}

async function kbLoadSpaces(){
  var box=$('#kbSpaceList');if(!box)return;
  try{
    var res=await TV.api('GET','/api/spaces');
    var list=Array.isArray(res)?res:((res&&(res.spaces||res.items))||[]);
    kbState.spaces=list;
    if(!list.length){box.innerHTML='<div class="tv-card"><p class="tv-muted">还没有可访问的挂载空间，请联系管理员为你勾选可访问的 NAS 空间。</p></div>';return}
    box.innerHTML=list.map(kbSpaceCardHtml).join('');
    list.forEach(function(s){kbLoadIssues(s.id)});
  }catch(e){box.innerHTML='<p class="tv-error">空间加载失败：'+esc(e.message||'')+'</p>'}
}

function kbSpaceModal(space){
  var isEdit=Boolean(space&&space.id);
  var s=space||{ingest_mode:MODE_SEARCH,enabled:1,inbox_hints:''};
  if(!space)s[F_ALLOW_OCR]=1;
  var cur=s.ingest_mode||MODE_SEARCH;
  function opt(val,label){return '<option value="'+esc(val)+'"'+(cur===val?' selected':'')+'>'+label+'</option>'}
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">空间编码（字母、数字、下划线）</span><input class="tv-input" data-k="code" value="'+esc(s.code||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">空间名称</span><input class="tv-input" data-k="name" value="'+esc(s.name||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">只读挂载路径（纯网页文档可留空）</span><input class="tv-input" data-k="host_mount_path" value="'+esc(s.host_mount_path||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">局域网路径前缀（复制路径时用）</span><input class="tv-input" data-k="lan_path_prefix" value="'+esc(s.lan_path_prefix||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">空间模式</span><select class="tv-select" data-k="ingest_mode">'
   +opt(MODE_SEARCH,'仅查资料')+opt(MODE_LEDGER,'自动识别入账')+opt(MODE_BOTH,'资料与入账双开启')+'</select></label>'
   +'<label class="tv-row"><span class="tv-muted">入库提示（英文逗号分隔，可留空）</span><input class="tv-input" data-k="inbox_hints" value="'+esc(s.inbox_hints||'')+'"></label>'
   +'<label class="tv-row"><input type="checkbox" id="kbSpAllowOcr"'+(Number(s[F_ALLOW_OCR])?' checked':'')+'> <span>允许云端识字（扫描页自动识字）</span></label>'
   +'<label class="tv-row"><input type="checkbox" id="kbSpEnabled"'+(Number(s.enabled)?' checked':'')+'> <span>启用该空间</span></label>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="kbSpSave">保存空间</button></div>';
  var content=TV.modal(isEdit?'编辑挂载空间':'新增挂载空间',html);
  if(!content)return;
  var btn=content.querySelector('#kbSpSave');
  if(!btn)return;
  btn.onclick=function(){
    var payload={};
    $$('[data-k]',content).forEach(function(inp){payload[inp.getAttribute('data-k')]=String(inp.value||'').trim()});
    var allow=content.querySelector('#kbSpAllowOcr');
    var enabled=content.querySelector('#kbSpEnabled');
    payload[F_ALLOW_OCR]=allow&&allow.checked?1:0;
    payload.enabled=enabled&&enabled.checked?1:0;
    if(!payload.code||!payload.name){TV.toast('请填写空间编码与名称','warn');return}
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/spaces/'+space.id,payload):TV.api('POST','/api/spaces',payload);
    req.then(function(){
      TV.toast('空间已保存','ok');TV.closeModal();
      if(typeof TV.refreshSpaces==='function'){try{TV.refreshSpaces()}catch(e){}}
      kbLoadSpaces();
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}

async function kbScanSpace(spaceId,btn){
  if(btn){btn.disabled=true;btn.textContent='同步中…'}
  try{
    var res=await TV.api('POST','/api/spaces/'+spaceId+'/scan',{});
    var summary='同步完成：处理 '+(res.processed||0)+' 个，生效 '+(res.indexed||0)+' 个，跳过 '+(res.skipped||0)+' 个';
    if(res.encrypted)summary+='，加密跳过 '+(res.encrypted)+' 个';
    if(res.capped)summary+='，超页待识字 '+(res.capped)+' 个';
    if(res.errors)summary+='，失败 '+(res.errors)+' 个';
    TV.toast(summary,'ok');
    await kbLoadSpaces();
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='立即同步'}
    TV.toast(e.message||'同步失败','err');
  }
}
async function kbReindex(spaceId,fileId,btn){
  if(btn){btn.disabled=true;btn.textContent='识别中…'}
  try{
    await TV.api('POST','/api/spaces/'+spaceId+'/files/'+fileId+'/reindex',{});
    TV.toast('已重新解析该文件','ok');
    await kbLoadSpaces();
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='手动识字'}
    TV.toast(e.message||'重新解析失败','err');
  }
}

function kbFileRowHtml(spaceId,f){
  var st=f.status||'';
  var cls=st==='indexed'?'green':(st==='error'?'red':(st==='skipped'?'blue':'amber'));
  var html='<tr><td>'+esc(kbRelPath(f.rel_path))+'</td>';
  html+='<td><span class="tv-badge '+cls+'">'+esc(FILE_STATUS_LABEL[st]||st||'未知')+'</span></td>';
  html+='<td class="tv-muted">'+esc(f.error_msg||'')+(Number(f[OCR+'_pages_used'])?(' · 已识字 '+esc(String(f[OCR+'_pages_used']))+' 页'):'')+'</td>';
  html+='<td>';
  if(st===ST_CAPPED||st==='error')html+='<button type="button" class="tv-btn tv-btn-ghost" data-reindex="'+esc(f.id)+'" data-reindex-space="'+esc(spaceId)+'">'+(st===ST_CAPPED?'手动识字':'重新解析')+'</button>';
  html+='</td></tr>';
  return html;
}
async function kbRenderFiles(spaceId){
  var box=$('[data-sp-files-box="'+spaceId+'"]');if(!box)return;
  var st=kbState.files[spaceId]||{status:'',offset:0,limit:20,total:0,items:[],open:false};
  if(!st.open){box.innerHTML='';return}
  var qs=['limit='+st.limit,'offset='+st.offset];
  if(st.status)qs.push('status='+encodeURIComponent(st.status));
  var html='<div class="tv-card" style="margin-top:8px"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
   +'<b>文件清单</b><select class="tv-select" data-file-status="'+esc(spaceId)+'">'
   +'<option value="">全部状态</option>';
  ['indexed',ST_ENCRYPTED,ST_CAPPED,'error','skipped'].forEach(function(v){
    html+='<option value="'+esc(v)+'"'+(st.status===v?' selected':'')+'>'+esc(FILE_STATUS_LABEL[v]||v)+'</option>';
  });
  html+='</select><span class="tv-muted" data-file-total="'+esc(spaceId)+'">…</span><span style="flex:1"></span>'
   +'<button type="button" class="tv-btn tv-btn-ghost" data-file-close="'+esc(spaceId)+'">收起</button></div>';
  html+='<div style="overflow-x:auto;margin-top:6px"><table class="tv-table"><thead><tr><th>文件</th><th>状态</th><th>说明</th><th>操作</th></tr></thead><tbody data-file-body="'+esc(spaceId)+'"><tr><td colspan="4" class="tv-muted">正在加载…</td></tr></tbody></table></div>';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-top:6px"><button type="button" class="tv-btn tv-btn-ghost" data-file-page="prev" data-file-space="'+esc(spaceId)+'">上一页</button>'
   +'<button type="button" class="tv-btn tv-btn-ghost" data-file-page="next" data-file-space="'+esc(spaceId)+'">下一页</button></div></div>';
  box.innerHTML=html;
  var body=box.querySelector('[data-file-body="'+spaceId+'"]');
  try{
    var res=await TV.api('GET','/api/spaces/'+spaceId+'/files?'+qs.join('&'));
    var items=res.files||res.items||[];
    st.items=items;st.total=Number(res.total||0);
    kbState.files[spaceId]=st;
    var totalEl=box.querySelector('[data-file-total="'+spaceId+'"]');
    if(totalEl)totalEl.textContent='共 '+st.total+' 个，当前显示 '+(st.total?((st.offset+1)+' - '+(st.offset+items.length)):'0');
    if(!items.length){if(body)body.innerHTML='<tr><td colspan="4" class="tv-muted">该状态下没有文件</td></tr>';return}
    if(body)body.innerHTML=items.map(function(f){return kbFileRowHtml(spaceId,f)}).join('');
  }catch(e){
    if(body)body.innerHTML='<tr><td colspan="4" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>';
  }
}
`
