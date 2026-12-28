/**
 * 资料视图附：NAS 挂载空间卡片、批量设置、连接方式编辑（本地/SMB/WebDAV）、浏览选择目录、立即同步与手动识字。
 * 文件治理清单在 kb-space-files.ts。与 kb.ts 拼进同一个闭包。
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
  return '已生效 '+Number(fs.indexed||0)+' / 文件 '+Number(fs.total||0)+' · 加密跳过 '+Number(fs[ST_ENCRYPTED]||0)+' · 超页待识字 '+Number(fs[ST_CAPPED]||0)+' · 失败 '+Number(fs.error||0);
}
function kbSelectedSpaceIds(){
  var map=kbState.selectedSpaceIds||{};
  return Object.keys(map).filter(function(k){return map[k]}).map(Number).filter(Boolean);
}
function kbUpdateBatchBtn(){
  var n=kbSelectedSpaceIds().length;
  var b=$('#kbSpaceBatchSet');
  if(b){b.textContent=n?('批量设置 ('+n+')'):'批量设置';b.className='tv-btn '+(n?'tv-btn-primary':'tv-btn-ghost')+' tv-btn-sm'}
}
function kbToggleSelectAllSpaces(){
  var ids=(kbState.spaces||[]).map(function(s){return Number(s.id)}).filter(Boolean);
  var allOn=ids.length>0&&ids.every(function(id){return Boolean(kbState.selectedSpaceIds[id])});
  kbState.selectedSpaceIds={};
  if(!allOn)ids.forEach(function(id){kbState.selectedSpaceIds[id]=true});
  kbRenderSpacesList();
}
function kbBatchSpaceSettingsModal(){
  var ids=kbSelectedSpaceIds();
  if(!ids.length){TV.toast('请先勾选至少 1 个挂载空间','warn');return}
  var html='<div style="display:grid;gap:10px">'
    +'<div class="tv-muted">已选 <b>'+ids.length+'</b> 个挂载空间；只修改勾选了左侧复选框的参数，未勾选的保持原值不变。</div>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkIdx" checked><span style="width:120px">默认索引级别</span><select class="tv-select" id="bsValIdx"><option value="meta_only">L1 仅文件（最省算力）</option><option value="text_only">L2 全文（不耗模型）</option><option value="full_rag">L3 核心问答</option></select></label>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkMode"><span style="width:120px">空间模式</span><select class="tv-select" id="bsValMode"><option value="'+MODE_SEARCH+'">仅查资料</option><option value="'+MODE_LEDGER+'">自动识别入账</option><option value="'+MODE_BOTH+'">资料与入账双开启</option></select></label>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkOcr"><span style="width:120px">允许云端识字</span><select class="tv-select" id="bsValOcr"><option value="0">关闭（仅文本层）</option><option value="1">开启</option></select></label>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkPromo"><span style="width:120px">标签自动升 L3</span><select class="tv-select" id="bsValPromo"><option value="0">关闭</option><option value="1">开启</option></select></label>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkImg"><span style="width:120px">允许图片识字</span><select class="tv-select" id="bsValImg"><option value="0">关闭</option><option value="1">开启</option></select></label>'
    +'<label class="tv-row"><input type="checkbox" id="bsChkEn"><span style="width:120px">启用状态</span><select class="tv-select" id="bsValEn"><option value="1">启用</option><option value="0">停用</option></select></label>'
    +'<div class="tv-row" style="justify-content:flex-end;gap:8px;margin-top:6px"><button type="button" class="tv-btn tv-btn-primary" id="bsSave">应用到所选 '+ids.length+' 个空间</button></div></div>';
  var c=TV.modal('批量设置挂载空间参数',html);if(!c)return;
  var btn=c.querySelector('#bsSave');if(!btn)return;
  btn.onclick=function(){
    var patch={};
    if(c.querySelector('#bsChkIdx').checked)patch.index_mode=c.querySelector('#bsValIdx').value;
    if(c.querySelector('#bsChkMode').checked)patch.ingest_mode=c.querySelector('#bsValMode').value;
    if(c.querySelector('#bsChkOcr').checked)patch[F_ALLOW_OCR]=Number(c.querySelector('#bsValOcr').value);
    if(c.querySelector('#bsChkPromo').checked)patch.auto_promote_by_tag=Number(c.querySelector('#bsValPromo').value);
    if(c.querySelector('#bsChkImg').checked)patch.allow_image_ocr=Number(c.querySelector('#bsValImg').value);
    if(c.querySelector('#bsChkEn').checked)patch.enabled=Number(c.querySelector('#bsValEn').value);
    if(!Object.keys(patch).length){TV.toast('请至少勾选 1 项要修改的参数','warn');return}
    btn.disabled=true;btn.textContent='应用中…';
    TV.api('POST','/api/spaces/batch-update',{spaceIds:ids,patch:patch}).then(function(r){
      TV.toast('已批量更新 '+Number((r&&r.updated)||ids.length)+' 个空间','ok');
      kbState.selectedSpaceIds={};TV.closeModal();kbLoadSpaces();
    }).catch(function(e){btn.disabled=false;btn.textContent='应用到所选 '+ids.length+' 个空间';TV.toast((e&&e.message)||'批量更新失败','err')});
  };
}
function kbSpaceCardHtml(s){
  var sel=Number(kbState.selectedSpaceId)===Number(s.id);
  var chk=Boolean(kbState.selectedSpaceIds&&kbState.selectedSpaceIds[s.id]);
  var manage=can('is_admin')||can('can_manage_kb');
  var srcType=String(s.source_type||'local');
  var pathText=srcType==='local'?(s.host_mount_path||'（站内文档库）'):((srcType==='smb'?'SMB ':'WebDAV ')+(s.remote_host||'')+(s.remote_share?('/'+s.remote_share):'')+(s.remote_subpath?('/'+s.remote_subpath):''));
  var html='<div class="tv-card tv-space-row'+(sel?' selected':'')+'" data-space-card="'+esc(s.id)+'" style="padding:8px 12px">';
  html+='<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'+(can('is_admin')?'<input type="checkbox" data-sp-chk="'+esc(s.id)+'"'+(chk?' checked':'')+' aria-label="选择空间">':'')+'<b>'+esc(s.name||'')+'</b>'+kbModeBadge(s.ingest_mode)+kbIndexBadge(s.index_mode||'text_only');
  html+='<span class="tv-badge '+(Number(s.enabled)?'green':'red')+'">'+(Number(s.enabled)?'已启用':'已停用')+'</span><span class="tv-badge">'+(Number(s[F_ALLOW_OCR])?'允许云端识字':'仅解析文本层')+'</span>';
  if(Number(s.rule_count||0)>0)html+='<span class="tv-badge">规则 '+Number(s.rule_count)+'</span>';
  html+='<span style="flex:1"></span>';
  if(manage)html+='<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-sp-scan="'+esc(s.id)+'">立即同步</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sp-explore="'+esc(s.id)+'">浏览文件</button>';
  if(manage)html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sp-rules="'+esc(s.id)+'">目录规则</button>';
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sp-files="'+esc(s.id)+'">文件清单</button>';
  if(can('is_admin'))html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sp-edit="'+esc(s.id)+'">设置</button>';
  html+='</div><div class="tv-muted" style="display:flex;gap:12px;flex-wrap:wrap;margin-top:4px"><span>路径：'+esc(pathText)+'</span>'
   +'<span>上次同步：'+esc(fmtTime(s.last_scan_at))+'</span><span data-sp-count="'+esc(s.id)+'">'+esc(kbStatsText(s))+'</span></div>';
  return html+'<div data-sp-files-box="'+esc(s.id)+'"></div></div>';
}
function kbRenderSpacesList(){
  var box=$('#kbSpaceList');if(!box)return;
  var filter=String(kbState.spaceDeptFilter||'');
  var list=(kbState.spaces||[]).filter(function(s){
    var did=s&&s.department_id?Number(s.department_id):0;
    if(!filter)return true;
    if(filter==='public')return did<=0;
    return did===Number(filter);
  });
  if(!list.length){box.innerHTML='<div class="tv-card"><p class="tv-muted">当前筛选下没有可访问的挂载空间。</p></div>';return}
  var groups={},order=[];
  list.forEach(function(s){
    var did=s&&s.department_id?String(s.department_id):'public';
    if(!groups[did]){groups[did]=[];order.push(did)}
    groups[did].push(s);
  });
  order.sort(function(a,b){if(a==='public')return 1;if(b==='public')return -1;return Number(a)-Number(b)});
  box.innerHTML=order.map(function(k){
    var label=k==='public'?'全员公共':kbDeptName(k);
    return '<details open class="tv-dept-group"><summary><span>'+esc(label)+'</span><span class="tv-badge">'+groups[k].length+'</span></summary>'
      +'<div class="tv-dept-group-body">'+groups[k].map(kbSpaceCardHtml).join('')+'</div></details>';
  }).join('');
  kbUpdateBatchBtn();
}
async function kbLoadSpaces(){
  var box=$('#kbSpaceList');if(!box)return;
  try{
    var res=await TV.api('GET','/api/spaces');
    kbState.spaces=Array.isArray(res)?res:((res&&(res.spaces||res.items))||[]);
    if(TV.state)TV.state.spaces=kbState.spaces;
    kbRenderSpacesList();
  }catch(e){box.innerHTML='<p class="tv-error">空间加载失败：'+esc(e.message||'')+'</p>'}
}
function kbPickLocalDir(onPick){
  var old=$('#tv-spdir-overlay');if(old&&old.parentNode)old.parentNode.removeChild(old);
  var ov=document.createElement('div');
  ov.id='tv-spdir-overlay';
  ov.style.cssText='position:fixed;inset:0;z-index:96;display:flex;align-items:center;justify-content:center;padding:12px';
  ov.innerHTML='<div class="tv-modal-mask" data-spd-close="1" style="position:fixed;inset:0"></div>'
    +'<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;margin:0;width:min(520px,94vw)">'
    +'<div class="tv-modal-head"><div class="tv-modal-title">选择宿主机共享目录</div>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-spd-close="1">关闭</button></div>'
    +'<div class="tv-modal-body"><div id="spdCrumbs" class="tv-row" style="gap:4px;flex-wrap:wrap;margin-bottom:8px"></div>'
    +'<div id="spdList" class="tv-list" style="max-height:50vh;overflow:auto"></div></div></div>';
  document.body.appendChild(ov);
  function close(){if(ov.parentNode)ov.parentNode.removeChild(ov)}
  $$('[data-spd-close]',ov).forEach(function(b){b.onclick=close});
  function load(sub){
    var cr=$('#spdCrumbs',ov),ls=$('#spdList',ov);
    var ch='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-spd-go="">根目录</button>',acc='';
    String(sub||'').split('/').filter(Boolean).forEach(function(seg){
      acc=acc?(acc+'/'+seg):seg;
      ch+='<span class="tv-muted">/</span><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-spd-go="'+esc(acc)+'">'+esc(seg)+'</button>';
    });
    if(cr)cr.innerHTML=ch;
    if(ls)ls.innerHTML='<p class="tv-muted">正在读取目录…</p>';
    TV.api('POST','/api/spaces/browse-dirs',{sourceType:'local',subPath:sub||'',includeFiles:false}).then(function(res){
      var dirs=(res&&(res.dirs||res.entries||res.items))||[];
      if(!dirs.length){ls.innerHTML='<p class="tv-muted">当前目录下没有子文件夹。</p>';return}
      ls.innerHTML=dirs.map(function(d){
        var full=String(d.fullPath||d.relPath||d.name||'');
        return '<div class="tv-row" style="gap:8px;padding:5px 6px;border-bottom:1px solid var(--border);align-items:center">'
          +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-spd-go="'+esc(d.relPath||'')+'">'+esc(d.name||full)+'</button>'
          +'<span style="flex:1"></span>'
          +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-spd-pick="'+esc(full)+'">选用</button></div>';
      }).join('');
    }).catch(function(e){if(ls)ls.innerHTML='<p class="tv-error">'+esc((e&&e.message)||'读取失败')+'</p>'});
  }
  ov.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var go=t.closest('[data-spd-go]');if(go){load(go.getAttribute('data-spd-go')||'');return}
    var pk=t.closest('[data-spd-pick]');if(pk){var v=pk.getAttribute('data-spd-pick')||'';close();if(onPick)onPick(v)}
  };
  load('');
}
async function kbSpaceModal(space){
  await kbEnsureDepts();
  var isEdit=Boolean(space&&space.id),s=space||{ingest_mode:MODE_SEARCH,enabled:1,inbox_hints:'',source_type:'local'};
  if(!space)s[F_ALLOW_OCR]=1;
  var cur=s.ingest_mode||MODE_SEARCH;
  var curIdx=String(s.index_mode||'text_only');
  var curSrc=String(s.source_type||'local');
  var curDept=isEdit?(s.department_id?String(s.department_id):'public'):'';
  function opt(val,label){return '<option value="'+esc(val)+'"'+(cur===val?' selected':'')+'>'+label+'</option>'}
  function idxOpt(val,label){return '<option value="'+esc(val)+'"'+(curIdx===val?' selected':'')+'>'+label+'</option>'}
  function srcOpt(val,label){return '<option value="'+esc(val)+'"'+(curSrc===val?' selected':'')+'>'+label+'</option>'}
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">归属部门（必选）</span><select class="tv-select" data-k="department_id">'+kbDeptOptsHtml(curDept,true,'')+'</select></label>'
   +'<label class="tv-row"><span class="tv-muted">空间编码（字母、数字、下划线）</span><input class="tv-input" data-k="code" value="'+esc(s.code||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">空间名称</span><input class="tv-input" data-k="name" value="'+esc(s.name||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">连接方式</span><select class="tv-select" data-k="source_type" id="kbSpSrcType">'+srcOpt('local','本地挂载目录')+srcOpt('smb','SMB 共享')+srcOpt('webdav','WebDAV')+'</select></label>'
   +'<div data-sp-sec="local"'+(curSrc==='local'?'':' hidden')+'><div class="tv-row" style="gap:6px;align-items:center">'
   +'<span class="tv-muted">只读挂载路径（纯网页文档可留空）</span>'
   +'<input class="tv-input" data-k="host_mount_path" id="kbSpMountPath" style="flex:1;min-width:160px" value="'+esc(s.host_mount_path||'')+'">'
   +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbSpBrowseDir">浏览选择</button></div></div>'
   +'<div data-sp-sec="remote"'+(curSrc==='local'?' hidden':'')+' style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
   +'<label class="tv-row"><span class="tv-muted">远程主机 / 地址</span><input class="tv-input" data-k="remote_host" value="'+esc(s.remote_host||'')+'"></label>'
   +'<label class="tv-row" data-sp-smb'+(curSrc==='smb'?'':' hidden')+'><span class="tv-muted">共享名</span><input class="tv-input" data-k="remote_share" value="'+esc(s.remote_share||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">子目录</span><input class="tv-input" data-k="remote_subpath" value="'+esc(s.remote_subpath||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">账号</span><input class="tv-input" data-k="remote_user" value="'+esc(s.remote_user||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">密码</span><input class="tv-input" type="password" autocomplete="new-password" data-k="remote_pass" placeholder="'+(s.has_remote_pass?'已保存，留空表示不修改':'可选')+'"></label></div>'
   +'<label class="tv-row"><span class="tv-muted">局域网路径前缀（复制路径时用）</span><input class="tv-input" data-k="lan_path_prefix" value="'+esc(s.lan_path_prefix||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">空间模式</span><select class="tv-select" data-k="ingest_mode">'+opt(MODE_SEARCH,'仅查资料')+opt(MODE_LEDGER,'自动识别入账')+opt(MODE_BOTH,'资料与入账双开启')+'</select></label>'
   +'<label class="tv-row"><span class="tv-muted">默认索引级别</span><select class="tv-select" data-k="index_mode">'+idxOpt('meta_only','L1 仅文件（最省算力）')+idxOpt('text_only','L2 全文（不耗模型）')+idxOpt('full_rag','L3 核心问答')+'</select></label>'
   +'<label class="tv-row"><span class="tv-muted">入库提示（英文逗号分隔，可留空）</span><input class="tv-input" data-k="inbox_hints" value="'+esc(s.inbox_hints||'')+'"></label>'
   +'<label class="tv-row"><input type="checkbox" id="kbSpAutoPromote"'+(Number(s.auto_promote_by_tag===undefined?1:s.auto_promote_by_tag)?' checked':'')+'> <span>命中核心业务标签（合同/发票/流水/报价/证照）自动升至 L3</span></label>'
   +'<label class="tv-row"><input type="checkbox" id="kbSpAllowImgOcr"'+(Number(s.allow_image_ocr||0)?' checked':'')+'> <span>允许图片自动识字（仅 L3 生效；设计部建议关闭）</span></label>'
   +'<label class="tv-row"><input type="checkbox" id="kbSpAllowOcr"'+(Number(s[F_ALLOW_OCR])?' checked':'')+'> <span>允许云端识字（扫描页自动识字）</span></label><label class="tv-row"><input type="checkbox" id="kbSpEnabled"'+(Number(s.enabled)?' checked':'')+'> <span>启用该空间</span></label>'
   +'</div><div class="tv-row" style="margin-top:10px;gap:8px"><button type="button" class="tv-btn tv-btn-primary" id="kbSpSave">保存空间</button>'
   +(isEdit?'<button type="button" class="tv-btn tv-btn-ghost" id="kbSpOpenRules">管理目录规则</button>':'')+'</div>';
  var content=TV.modal(isEdit?'编辑挂载空间':'新增挂载空间',html);if(!content)return;
  var srcSel=content.querySelector('#kbSpSrcType');
  if(srcSel)srcSel.onchange=function(){
    var v=srcSel.value||'local';
    var lSec=content.querySelector('[data-sp-sec="local"]'),rSec=content.querySelector('[data-sp-sec="remote"]'),smbEl=content.querySelector('[data-sp-smb]');
    if(lSec)lSec.hidden=v!=='local';
    if(rSec)rSec.hidden=v==='local';
    if(smbEl)smbEl.hidden=v!=='smb';
  };
  var brBtn=content.querySelector('#kbSpBrowseDir');
  if(brBtn)brBtn.onclick=function(){
    kbPickLocalDir(function(path){var inp=content.querySelector('#kbSpMountPath');if(inp)inp.value=path});
  };
  var rBtn=content.querySelector('#kbSpOpenRules');if(rBtn)rBtn.onclick=function(){kbSpaceRulesModal(space)};
  var btn=content.querySelector('#kbSpSave');if(!btn)return;
  btn.onclick=function(){
    var payload={};
    $$('[data-k]',content).forEach(function(inp){payload[inp.getAttribute('data-k')]=String(inp.value||'').trim()});
    if(!payload.department_id){TV.toast('请选择归属部门（或全员公共）','warn');return}
    payload.department_id=payload.department_id==='public'?null:Number(payload.department_id);
    if(isEdit&&!payload.remote_pass)delete payload.remote_pass;
    var allow=content.querySelector('#kbSpAllowOcr'),enabled=content.querySelector('#kbSpEnabled');
    var promo=content.querySelector('#kbSpAutoPromote'),imgOcr=content.querySelector('#kbSpAllowImgOcr');
    payload[F_ALLOW_OCR]=allow&&allow.checked?1:0;payload.enabled=enabled&&enabled.checked?1:0;
    payload.auto_promote_by_tag=promo&&promo.checked?1:0;payload.allow_image_ocr=imgOcr&&imgOcr.checked?1:0;
    if(!payload.code||!payload.name){TV.toast('请填写空间编码与名称','warn');return}
    btn.disabled=true;btn.textContent='保存中…';
    var req=isEdit?TV.api('PUT','/api/spaces/'+space.id,payload):TV.api('POST','/api/spaces',payload);
    req.then(function(){TV.toast('空间已保存','ok');TV.closeModal();if(typeof TV.refreshSpaces==='function'){try{TV.refreshSpaces()}catch(e){}}
      kbLoadSpaces();if(typeof kbLoadOverview==='function')kbLoadOverview();
    }).catch(function(e){btn.disabled=false;btn.textContent='保存空间';TV.toast(e.message||'保存失败','err')});
  };
}
async function kbScanSpace(spaceId,btn){
  if(btn){btn.disabled=true;btn.textContent='同步中…'}
  try{
    var res=await TV.api('POST','/api/spaces/'+spaceId+'/scan',{});
    if(res&&res.skippedReason){
      TV.toast(String(res.skippedReason),'warn');
    }else{
      var summary='同步完成：处理 '+(res.processed||0)+' 个，生效 '+(res.indexed||0)+' 个，跳过 '+(res.skipped||0)+' 个';
      if(res.encrypted)summary+='，加密跳过 '+res.encrypted+' 个';
      if(res.capped)summary+='，超页待识字 '+res.capped+' 个';
      if(res.errors)summary+='，失败 '+res.errors+' 个';
      TV.toast(summary,'ok');
    }
    if(btn){btn.disabled=false;btn.textContent='立即同步'}
    await kbLoadSpaces();if(typeof kbLoadOverview==='function')kbLoadOverview();
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='立即同步'}
    TV.toast(e.message||'同步失败','err');
  }
}
async function kbRunReindex(spaceId,fileId,maxOcrPages,btn){
  if(btn){btn.disabled=true;btn.textContent='识别中…'}
  try{
    var res=await TV.api('POST','/api/spaces/'+spaceId+'/files/'+fileId+'/reindex',{maxOcrPages:maxOcrPages||200});
    var st=res&&res.status?String(res.status):'';
    if(st==='indexed')TV.toast('已重新解析完成（识字 '+Number(res[OCR+'_pages_used']||0)+' 页）','ok');
    else if(st===ST_CAPPED||st==='error')TV.toast('仍未全部识别：'+String(res.error_msg||'请检查视觉模型配置与服务端渲染组件'),'warn');
    else if(st==='missing')TV.toast('未在挂载目录中找到该文件，请确认文件是否被移动或忽略','warn');
    else TV.toast('已重新解析该文件','ok');
    var prevOpen=Boolean(kbState.files[spaceId]&&kbState.files[spaceId].open);
    await kbLoadSpaces();
    if(prevOpen)kbFetchFiles(spaceId);
    if(typeof kbLoadOverview==='function')kbLoadOverview();
  }catch(e){
    if(btn){btn.disabled=false;btn.textContent='手动识字'}
    TV.toast(e.message||'重新解析失败','err');
  }
}
function kbReindex(spaceId,fileId,btn){
  var stObj=kbState.files[spaceId];
  var row=stObj&&Array.isArray(stObj.items)?stObj.items.filter(function(x){return Number(x.id)===Number(fileId)})[0]:null;
  if(!row||row.status!==ST_CAPPED){kbRunReindex(spaceId,fileId,200,btn);return}
  var reason=String(row.error_msg||'可能超过默认单文件 20 页识字上限');
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
    +'<div class="tv-card" style="background:var(--surface-2);padding:8px 10px"><b>当前原因提示</b><div class="tv-muted" style="margin-top:4px">'+esc(reason)+'</div></div>'
    +'<div class="tv-muted">点击执行将仅重新解析该文件（临时放宽本文件页数上限并跳过每日预算限制），不会重扫整个空间。若提示缺少渲染组件或视觉模型失败，请先在「系统设置」检查视觉识字模型并确认容器已安装 pdftoppm。</div>'
    +'<label class="tv-row"><span class="tv-muted">本次允许最大识字页数</span>'
    +'<select class="tv-select" id="kbOcrCapSel"><option value="50">50 页</option><option value="200" selected>200 页（推荐）</option><option value="500">500 页（上限）</option></select></label>'
    +'</div><div class="tv-row" style="margin-top:10px;justify-content:flex-end;gap:8px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="kbOcrCancel">取消</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="kbOcrGo">开始手动识字</button></div>';
  var c=TV.modal('手动识字 · '+kbRelPath(row.rel_path),html);if(!c)return;
  var cancel=c.querySelector('#kbOcrCancel');if(cancel)cancel.onclick=function(){TV.closeModal()};
  var go=c.querySelector('#kbOcrGo');if(go)go.onclick=function(){
    var sel=c.querySelector('#kbOcrCapSel');
    var cap=sel?Number(sel.value)||200:200;
    TV.closeModal();
    kbRunReindex(spaceId,fileId,cap,btn);
  };
}
`
