/**
 * 资料视图附：NAS 挂载空间卡片（直接使用接口返回的 file_stats 统计）、立即同步、
 * 手动识字、空间表单、目录树浏览（可进入子目录、预览/下载原件）与状态筛选文件清单。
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
function kbStatsText(s){
  var fs=s&&s.file_stats?s.file_stats:{total:0,indexed:0,skipped:0,error:0};
  return '已生效 '+Number(fs.indexed||0)+' / 文件 '+Number(fs.total||0)
    +' · 加密跳过 '+Number(fs[ST_ENCRYPTED]||0)
    +' · 超页待识字 '+Number(fs[ST_CAPPED]||0)
    +' · 失败 '+Number(fs.error||0);
}
function kbSpaceCardHtml(s){
  var html='<div class="tv-card" data-space-card="'+esc(s.id)+'">';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">';
  html+='<b>'+esc(s.name||'')+'</b>'+kbModeBadge(s.ingest_mode);
  html+='<span class="tv-badge '+(Number(s.enabled)?'green':'red')+'">'+(Number(s.enabled)?'已启用':'已停用')+'</span>';
  html+='<span class="tv-badge">'+(Number(s[F_ALLOW_OCR])?'允许云端识字':'仅解析文本层')+'</span>';
  html+='<span style="flex:1"></span>';
  html+='<button type="button" class="tv-btn tv-btn-primary" data-sp-scan="'+esc(s.id)+'">立即同步</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost" data-sp-files="'+esc(s.id)+'">浏览文件</button>';
  if(can('is_admin'))html+='<button type="button" class="tv-btn tv-btn-ghost" data-sp-edit="'+esc(s.id)+'">编辑</button>';
  html+='</div>';
  html+='<div class="tv-muted" style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px">'
   +'<span>编码：'+esc(s.code||'')+'</span>'
   +'<span>路径：'+esc(s.host_mount_path||'（网页文档空间）')+'</span>'
   +(s.lan_path_prefix?('<span>局域网前缀：'+esc(s.lan_path_prefix)+'</span>'):'')
   +'<span>上次同步：'+esc(fmtTime(s.last_scan_at))+'</span>'
   +'<span data-sp-count="'+esc(s.id)+'">'+esc(kbStatsText(s))+'</span></div>';
  html+='<div data-sp-files-box="'+esc(s.id)+'"></div>';
  return html+'</div>';
}

async function kbLoadSpaces(){
  var box=$('#kbSpaceList');if(!box)return;
  try{
    var res=await TV.api('GET','/api/spaces');
    var list=Array.isArray(res)?res:((res&&(res.spaces||res.items))||[]);
    kbState.spaces=list;
    if(!list.length){box.innerHTML='<div class="tv-card"><p class="tv-muted">还没有可访问的挂载空间，请联系管理员为你勾选可访问的 NAS 空间。</p></div>';return}
    box.innerHTML=list.map(kbSpaceCardHtml).join('');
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
function kbTreeCrumbsHtml(path){
  var html='<button type="button" class="tv-btn tv-btn-ghost" data-tree-dir="">根目录</button>';
  var segs=String(path||'').split('/').filter(Boolean);
  var acc='';
  for(var i=0;i<segs.length;i++){
    acc=acc?(acc+'/'+segs[i]):segs[i];
    html+='<span class="tv-muted">/</span><button type="button" class="tv-btn tv-btn-ghost" data-tree-dir="'+esc(acc)+'">'+esc(segs[i])+'</button>';
  }
  return html;
}
function kbTreeFileRowHtml(spaceId,f){
  var name=f.name||f.relPath||'';
  var ext=String(f.file_ext||f.ext||'').toLowerCase();
  var isCad=ext==='dwg'||/\.dwg$/i.test(name);
  var ref=f.source_ref||('nas:'+String(spaceId)+':'+String(f.relPath||''));
  var html='<tr><td>'+esc(name)+(isCad?' <span class="tv-badge blue">.dwg CAD</span>':'')+'</td>';
  var kind=isCad?'<span class="tv-badge">CAD 图纸</span>':((ext==='xlsx'||ext==='xls'||ext==='csv')?'<span class="tv-badge blue">表格</span>':(ext?'<span class="tv-badge">'+esc(ext)+'</span>':''));
  html+='<td>'+kind+'</td>';
  if(f.version_label)html+='<td>'+(f.is_latest===false?'<span class="tv-badge amber">历史归档 '+esc(f.version_label)+'</span>':'<span class="tv-badge green">最新版 '+esc(f.version_label)+'</span>')+'</td>';
  else html+='<td class="tv-muted">-</td>';
  html+='<td style="white-space:nowrap"><button type="button" class="tv-btn tv-btn-ghost" data-tree-preview="'+esc(ref)+'" data-tree-title="'+esc(name)+'">预览</button> '
    +'<a class="tv-btn tv-btn-ghost" href="/api/files/preview?source_ref='+encodeURIComponent(ref)+'&download=1" target="_blank" rel="noopener" download>下载</a></td></tr>';
  return html;
}
async function kbRenderTree(spaceId,st,box){
  var body=box.querySelector('[data-tree-body="'+spaceId+'"]');
  var crumbs=box.querySelector('[data-tree-crumbs="'+spaceId+'"]');
  if(crumbs)crumbs.innerHTML=kbTreeCrumbsHtml(st.path||'');
  if(body)body.innerHTML='<tr><td colspan="4" class="tv-muted">正在加载目录…</td></tr>';
  try{
    var res=await TV.api('GET','/api/spaces/'+spaceId+'/tree?path='+encodeURIComponent(st.path||''));
    var dirs=(res&&res.dirs)||[];var files=(res&&res.files)||[];
    var html='';
    for(var i=0;i<dirs.length;i++){
      var d=dirs[i]||{};
      html+='<tr><td colspan="4"><button type="button" class="tv-btn tv-btn-ghost" data-tree-dir="'+esc(d.relPath||d.path||'')+'" style="display:inline-flex;gap:6px;align-items:center">'
        +((typeof TV.icon==='function')?TV.icon('folder',16):'')+' <b>'+esc(d.name||'')+'</b></button></td></tr>';
    }
    for(var j=0;j<files.length;j++)html+=kbTreeFileRowHtml(spaceId,files[j]);
    if(!dirs.length&&!files.length)html='<tr><td colspan="4" class="tv-muted">当前目录为空</td></tr>';
    if(body)body.innerHTML=html;
  }catch(e){if(body)body.innerHTML='<tr><td colspan="4" class="tv-error">'+esc(e.message||'目录加载失败')+'</td></tr>'}
}
async function kbRenderFiles(spaceId){
  var box=$('[data-sp-files-box="'+spaceId+'"]');if(!box)return;
  var st=kbState.files[spaceId]||{status:'',offset:0,limit:20,total:0,items:[],open:false,mode:'tree',path:''};
  if(!st.open){box.innerHTML='';return}
  var mode=st.mode||'tree';
  var html='<div class="tv-card" style="margin-top:8px"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
   +'<b>文件浏览</b>'
   +'<button type="button" class="tv-btn '+(mode==='tree'?'tv-btn-primary':'tv-btn-ghost')+'" data-sp-mode="tree" data-sp-mode-space="'+esc(spaceId)+'">目录树浏览</button>'
   +'<button type="button" class="tv-btn '+(mode==='list'?'tv-btn-primary':'tv-btn-ghost')+'" data-sp-mode="list" data-sp-mode-space="'+esc(spaceId)+'">状态筛选列表</button>';
  if(mode==='tree'){
    html+='<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost" data-file-close="'+esc(spaceId)+'">收起</button></div>';
    html+='<div class="tv-row" style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin-top:6px" data-tree-crumbs="'+esc(spaceId)+'">'+kbTreeCrumbsHtml(st.path||'')+'</div>';
    html+='<div style="overflow-x:auto;margin-top:6px"><table class="tv-table"><thead><tr><th>名称</th><th>类型</th><th>版本</th><th>操作</th></tr></thead>'
      +'<tbody data-tree-body="'+esc(spaceId)+'"><tr><td colspan="4" class="tv-muted">正在加载目录…</td></tr></tbody></table></div></div>';
    box.innerHTML=html;
    await kbRenderTree(spaceId,st,box);
    return;
  }
  html+='<select class="tv-select" data-file-status="'+esc(spaceId)+'">'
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
  var qs=['limit='+st.limit,'offset='+st.offset];
  if(st.status)qs.push('status='+encodeURIComponent(st.status));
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
