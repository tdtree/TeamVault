/**
 * 资料视图附：批量挂载向导（本机共享目录 / SMB / WebDAV，支持目录与单文件导入）。
 * 与 kb.ts 拼进同一个闭包，由 kb.ts 在 kbSpacesJs 之后引入。
 */
export const kbBatchMountJs = String.raw`
kbBatchMountModal=function(){
  if(!can('is_admin')){TV.toast('权限不足，请联系管理员开通','warn');return}
  var depts=(TV.state&&TV.state.departments)||[];
  var bm={mode:'local',subPath:'',dirs:[],files:[],selectedFolders:{},selectedFiles:{},loading:false};
  function val(sel){var el=$(sel,content);return el?String(el.value||'').trim():''}
  function fmtSize(n){n=Number(n||0);if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(1)+' MB'}
  var html='<div class="tv-grid" style="display:grid;gap:8px"><div class="tv-row" style="display:flex;gap:10px;flex-wrap:wrap"><b>挂载来源</b>'
   +'<label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="radio" name="bmMode" value="local" checked><span>本机共享目录</span></label><label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="radio" name="bmMode" value="smb"><span>SMB 共享</span></label><label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="radio" name="bmMode" value="webdav"><span>WebDAV</span></label></div>'
   +'<div data-bm-sec="local"><label class="tv-row"><span class="tv-muted">本机共享目录（下拉选择，含 ZBJY / 推广部）</span><select class="tv-select" id="bmRoot"><option value="">默认共享目录（含 ZBJY / 推广部）</option><option value="/mnt/nas_root/ZBJY">ZBJY</option><option value="/mnt/nas_root/推广部">推广部</option></select></label></div>'
   +'<div data-bm-sec="smb" hidden><div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">'
   +'<label class="tv-row"><span class="tv-muted">SMB 主机</span><input class="tv-input" id="bmHost" placeholder="主机名或 IP"></label><label class="tv-row"><span class="tv-muted">共享名（可选，留空先列共享）</span><input class="tv-input" id="bmShare"></label><label class="tv-row"><span class="tv-muted">账号</span><input class="tv-input" id="bmUser"></label><label class="tv-row"><span class="tv-muted">密码</span><input class="tv-input" id="bmPass" type="password"></label></div></div>'
   +'<div data-bm-sec="webdav" hidden><div class="tv-grid" style="display:grid;gap:6px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">'
   +'<label class="tv-row"><span class="tv-muted">WebDAV 地址</span><input class="tv-input" id="bmEndpoint" placeholder="例如 nas.example.com/dav"></label><label class="tv-row"><span class="tv-muted">账号</span><input class="tv-input" id="bmDavUser"></label><label class="tv-row"><span class="tv-muted">密码</span><input class="tv-input" id="bmDavPass" type="password"></label></div></div>'
   +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button type="button" class="tv-btn tv-btn-primary" id="bmBrowse">浏览目录</button><button type="button" class="tv-btn tv-btn-ghost" id="bmSelectFiles">全选本层文件</button><span class="tv-muted" id="bmSelCount">已选 0 个文件夹、0 个文件</span></div>'
   +'<div class="tv-row" id="bmCrumbs" style="display:flex;gap:4px;align-items:center;flex-wrap:wrap"></div>'
   +'<div class="tv-list" id="bmDirs" style="max-height:260px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px"><p class="tv-muted">点「浏览目录」开始选择要挂载的文件夹或要导入的文件。</p></div>'
   +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))"><div><div class="tv-muted" style="margin-bottom:4px">归属部门板块（必选其一）</div><div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap">'
   +'<label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="bmPublic"><span>全员公共</span></label>'
   +(depts.length?depts.map(function(d){return '<label class="tv-row" style="display:flex;gap:4px;align-items:center"><input type="checkbox" data-bm-dept="'+esc(d.id)+'"><span>'+esc(d.name||d.code||('部门 #'+d.id))+'</span></label>'}).join(''):'<span class="tv-muted">暂无部门板块。</span>')
   +'</div></div><label class="tv-row"><span class="tv-muted">工作模式</span><select class="tv-select" id="bmModeSel">'
   +'<option value="'+esc(MODE_SEARCH)+'">仅查资料</option><option value="'+esc(MODE_LEDGER)+'">自动识别入账</option><option value="'+esc(MODE_BOTH)+'">资料与入账双开启</option></select></label>'
   +'<label class="tv-row"><span class="tv-muted">默认索引级别</span><select class="tv-select" id="bmIndexMode">'
   +'<option value="">按部门智能推荐</option><option value="meta_only">L1 仅文件</option><option value="text_only">L2 全文</option><option value="full_rag">L3 核心问答</option></select></label></div>'
   +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="bmSubmit">一键批量挂载</button></div>';
  var content=TV.modal('批量挂载 NAS 目录',html);if(!content)return;
  var modal=content.closest?content.closest('.tv-modal'):null;if(modal){modal.style.maxWidth='820px';modal.style.width='94vw'}
  function renderCount(){var el=$('#bmSelCount',content);if(el)el.textContent='已选 '+Object.keys(bm.selectedFolders).length+' 个文件夹、'+Object.keys(bm.selectedFiles).length+' 个文件'}
  function renderCrumbs(){
    var el=$('#bmCrumbs',content);if(!el)return;
    var html='<button type="button" class="tv-btn tv-btn-ghost" data-bm-crumb="">根目录</button>',acc='';
    String(bm.subPath||'').split('/').filter(Boolean).forEach(function(seg){acc=acc?(acc+'/'+seg):seg;html+='<span class="tv-muted">/</span><button type="button" class="tv-btn tv-btn-ghost" data-bm-crumb="'+esc(acc)+'">'+esc(seg)+'</button>'});
    el.innerHTML=html;
  }
  function renderItems(message){
    var el=$('#bmDirs',content);if(!el)return;
    if(message){el.innerHTML=message;return}
    var html='<div class="tv-muted" style="font-weight:600;margin:2px 0">文件夹</div>';
    if(!bm.dirs.length)html+='<p class="tv-muted">该目录下没有可选子文件夹。</p>';
    else html+=bm.dirs.map(function(d){
      var key=d.fullPath||d.relPath||d.name,checked=bm.selectedFolders[key]?' checked':'';
      return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0">'
        +'<input type="checkbox" data-bm-dir="'+esc(key)+'" data-bm-name="'+esc(d.name||'')+'" data-bm-rel="'+esc(d.relPath||'')+'" data-bm-full="'+esc(d.fullPath||'')+'"'+checked+'>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-bm-enter="'+esc(d.relPath||'')+'">'+((typeof TV.icon==='function')?TV.icon('folder',16):'')+' '+esc(d.name||'')+'</button>'
        +(d.hasChildren?'<span class="tv-muted">可进入</span>':'')+'</div>';
    }).join('');
    html+='<div class="tv-muted" style="font-weight:600;margin:8px 0 2px">当前文件夹下的文件</div>';
    if(!bm.files.length)html+='<p class="tv-muted">当前文件夹下没有可导入文件。</p>';
    else html+=bm.files.map(function(f){
      var key=f.fullPath||f.relPath||f.name,isCad=/\.dwg$/i.test(f.name||f.relPath||''),checked=bm.selectedFiles[key]?' checked':'';
      return '<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 0">'
        +'<input type="checkbox" data-bm-file="'+esc(key)+'" data-bm-fname="'+esc(f.name||'')+'" data-bm-frel="'+esc(f.relPath||'')+'" data-bm-ffull="'+esc(f.fullPath||'')+'" data-bm-fsize="'+esc(String(f.size||0))+'"'+checked+'>'
        +'<span>'+esc(f.name||f.relPath||'')+'</span>'+(isCad?'<span class="tv-badge blue">.dwg CAD</span>':'')
        +'<span class="tv-muted">'+esc(fmtSize(f.size))+'</span></div>';
    }).join('');
    el.innerHTML=html;
  }
  async function browse(path){
    if(bm.loading)return;
    var body={sourceType:bm.mode,subPath:path||'',includeFiles: true};
    if(bm.mode==='local'){var rv=val('#bmRoot');if(rv)body.rootDirs=[rv]}
    else if(bm.mode==='smb'){body.host=val('#bmHost');body.share=val('#bmShare');body.user=val('#bmUser');body.password=val('#bmPass')}
    else{body.endpointUrl=val('#bmEndpoint');body.user=val('#bmDavUser');body.password=val('#bmDavPass')}
    bm.loading=true;renderItems('<p class="tv-muted">正在读取目录…</p>');
    try{
      var res=await TV.api('POST','/api/spaces/browse-dirs',body);
      bm.subPath=path||'';bm.dirs=(res&&(res.dirs||res.entries||res.items))||[];bm.files=(res&&res.files)||[];
      renderCrumbs();renderItems('');renderCount();
    }catch(e){renderItems('<p class="tv-error">'+esc((e&&e.message)||'读取目录失败')+'</p>')}
    bm.loading=false;
  }
  content.onchange=function(ev){
    var t=ev.target;if(!t)return;
    if(t.name==='bmMode'){
      bm.mode=t.value;bm.subPath='';bm.dirs=[];bm.files=[];bm.selectedFolders={};bm.selectedFiles={};
      $$('[data-bm-sec]',content).forEach(function(sec){sec.hidden=sec.getAttribute('data-bm-sec')!==bm.mode});
      renderCrumbs();renderItems('<p class="tv-muted">点「浏览目录」选择文件夹或文件。</p>');renderCount();return;
    }
    var cb=t.closest?t.closest('[data-bm-dir]'):null;
    if(cb){var key=cb.getAttribute('data-bm-dir');if(cb.checked)bm.selectedFolders[key]={name:cb.getAttribute('data-bm-name')||'',relPath:cb.getAttribute('data-bm-rel')||'',fullPath:cb.getAttribute('data-bm-full')||key,sourceType:bm.mode};else delete bm.selectedFolders[key];renderCount();return}
    var fc=t.closest?t.closest('[data-bm-file]'):null;
    if(fc){var fk=fc.getAttribute('data-bm-file');if(fc.checked)bm.selectedFiles[fk]={name:fc.getAttribute('data-bm-fname')||'',relPath:fc.getAttribute('data-bm-frel')||'',fullPath:fc.getAttribute('data-bm-ffull')||fk,size:Number(fc.getAttribute('data-bm-fsize')||0),sourceType:bm.mode};else delete bm.selectedFiles[fk];renderCount()}
  };
  content.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(t.closest('#bmBrowse')){browse(bm.subPath);return}
    if(t.closest('#bmSelectFiles')){bm.files.forEach(function(f){var key=f.fullPath||f.relPath||f.name;bm.selectedFiles[key]={name:f.name||'',relPath:f.relPath||'',fullPath:f.fullPath||key,size:Number(f.size||0),sourceType:bm.mode}});renderItems('');renderCount();return}
    var crumb=t.closest('[data-bm-crumb]');if(crumb){browse(crumb.getAttribute('data-bm-crumb')||'');return}
    var enter=t.closest('[data-bm-enter]');if(enter){browse(enter.getAttribute('data-bm-enter')||'');return}
    var submit=t.closest('#bmSubmit');if(!submit)return;
    var fkeys=Object.keys(bm.selectedFolders),fikeys=Object.keys(bm.selectedFiles);
    if(!fkeys.length&&!fikeys.length){TV.toast('请先勾选至少一个文件夹或文件','warn');return}
    var isPub=Boolean($('#bmPublic',content)&&$('#bmPublic',content).checked);
    var deptIds=isPub?[]:$$('[data-bm-dept]',content).filter(function(x){return x.checked}).map(function(x){return Number(x.getAttribute('data-bm-dept'))}).filter(function(n){return n>0});
    if(!isPub&&!deptIds.length){TV.toast('请选择归属部门或勾选「全员公共」','warn');return}
    var mode=val('#bmModeSel')||MODE_SEARCH;
    var indexMode=val('#bmIndexMode');
    var folders=fkeys.map(function(key){
      var it=bm.selectedFolders[key]||{};var f={name:it.name||'目录',ingestMode:mode,departmentIds:deptIds};
      if(bm.mode==='local'){f.sourceType='local';f.hostMountPath=it.fullPath||it.relPath||''}
      else if(bm.mode==='smb'){f.sourceType='smb';f.hostMountPath='';f.remoteHost=val('#bmHost');f.remoteShare=val('#bmShare');f.remoteSubpath=it.relPath||'';f.remoteUser=val('#bmUser');f.remotePass=val('#bmPass')}
      else{f.sourceType='webdav';f.hostMountPath='';f.remoteHost=val('#bmEndpoint');f.remoteSubpath=it.relPath||'';f.remoteUser=val('#bmDavUser');f.remotePass=val('#bmDavPass')}
      return f;
    });
    var files=fikeys.map(function(key){
      var it=bm.selectedFiles[key]||{};
      var f={name:it.name||'文件',fullPath:it.fullPath||it.relPath||key,relPath:it.relPath||'',size:Number(it.size||0),sourceType:bm.mode,ingestMode:mode,departmentIds:deptIds};
      if(bm.mode==='smb'){f.remoteHost=val('#bmHost');f.remoteShare=val('#bmShare');f.remoteSubpath=it.relPath||'';f.remoteUser=val('#bmUser');f.remotePass=val('#bmPass')}
      else if(bm.mode==='webdav'){f.remoteHost=val('#bmEndpoint');f.remoteSubpath=it.relPath||'';f.remoteUser=val('#bmDavUser');f.remotePass=val('#bmDavPass')}
      return f;
    });
    submit.disabled=true;submit.textContent='正在批量挂载…';
    var batchPayload={folders:folders,files:files};
    if(indexMode)batchPayload.indexMode=indexMode;
    TV.api('POST','/api/spaces/batch',batchPayload).then(function(res){
      var mounted=res&&(res.createdSpaces||res.spaces||res.created),mCount=Array.isArray(mounted)?mounted.length:folders.length;
      var q=res&&res.queuedFiles,qCount=Array.isArray(q)?q.length:(typeof q==='number'?q:files.length);
      var errs=(res&&Array.isArray(res.errors))?res.errors.length:0;
      TV.closeModal();TV.toast('已挂载 '+mCount+' 个空间，已入队 '+qCount+' 个文件'+(errs?'，失败 '+errs+' 个（'+(res.errors[0]||'')+'）':''),errs?'warn':'ok');
      if(typeof TV.refreshSpaces==='function'){try{TV.refreshSpaces()}catch(e){}}
      kbLoadSpaces();
      if((qCount>0||folders.length)&&TV.progress&&typeof TV.progress.open==='function')TV.progress.open();
    }).catch(function(e){submit.disabled=false;submit.textContent='一键批量挂载';TV.toast((e&&e.message)||'批量挂载失败','err')});
  };
};
`
