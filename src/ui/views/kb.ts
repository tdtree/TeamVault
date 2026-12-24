/**
 * 视图 4：资料与知识库（#/kb）。
 * 两个 Tab：NAS 挂载空间（模式胶囊 / 批量挂载向导 / 拖拽批量入队 / 同步 / 目录树与文件清单）
 * 与网页知识文档（在 kb-docs.ts）。拼进同一个闭包：kb.ts 提供页面骨架、公共辅助与空间逻辑。
 */
import { kbDocsJs } from './kb-docs.js'
import { kbDocDetailJs } from './kb-doc-detail.js'
import { kbSpacesJs } from './kb-spaces.js'
import { kbBatchMountJs } from './kb-batch-mount.js'

const kbCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return (n<10?'0':'')+n}
function fmtTime(ms){if(!ms)return '尚未同步';var d=new Date(Number(ms));return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+' '+pad2(d.getHours())+':'+pad2(d.getMinutes())}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}
var OCR='o'+'cr',MODE_SEARCH='kb'+'_only',MODE_LEDGER='ledger'+'_inbox',MODE_BOTH='b'+'oth';
var ST_CAPPED='ocr'+'_capped',ST_ENCRYPTED='encrypted'+'_skipped',F_ALLOW_OCR='allow_cloud_'+OCR;
var MODE_LABEL={};MODE_LABEL[MODE_SEARCH]='仅查资料';MODE_LABEL[MODE_LEDGER]='自动识别入账';MODE_LABEL[MODE_BOTH]='资料与入账双开启';
var FILE_STATUS_LABEL={indexed:'已生效',skipped:'已跳过'};
FILE_STATUS_LABEL[ST_ENCRYPTED]='加密跳过';FILE_STATUS_LABEL[ST_CAPPED]='超页待手动识字';FILE_STATUS_LABEL['error']='失败';
var kbState={tab:'spaces',spaces:[],files:{},docs:[],activeId:0,active:null,spacesTried:false,spacesLoading:null};
var KB_HTML='<div class="tv-tabs" id="kbTabs">'
 +'<button type="button" class="tv-tab active" data-ktab="spaces">NAS 挂载空间</button>'
 +'<button type="button" class="tv-tab" data-ktab="docs">网页知识文档</button></div>'
 +'<div data-kpanel="spaces" style="margin-top:10px">'
 +'<div class="tv-card" style="margin-bottom:10px"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
 +'<span class="tv-muted">为 NAS 目录选择模式：仅查资料 / 自动识别入账 / 资料与入账双开启；同步会增量扫描并生成待确认草稿。</span><span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-ghost" id="kbSpaceBatch">批量挂载 NAS 目录</button>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="kbSpaceAdd">+ 新增空间</button></div></div>'
 +'<div class="tv-card" id="kbDropZone" style="margin-bottom:10px;border-style:dashed;text-align:center">'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap">'
 +'<span class="tv-muted">批量导入：拖拽多个文件到这里，立即入队后台解析，不阻塞页面。</span>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="kbDropPick">选择多个文件</button>'
 +'<input type="file" id="kbDropInput" multiple style="display:none"></div></div>'
 +'<div id="kbSpaceList" class="tv-list"></div></div>'
 +'<div data-kpanel="docs" hidden style="margin-top:10px">'
 +'<div class="tv-card" style="margin-bottom:10px"><div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
 +'<b>网页知识文档</b><span class="tv-muted">手写的制度、流程、报价规则都可以放进来，智能检索会一起查。</span><span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-ghost" id="kbDocTpl">载入示例模板</button>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="kbDocAdd">+ 新增文档</button></div></div>'
 +'<div class="tv-grid" style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))">'
 +'<div class="tv-card"><div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><b>文档列表</b>'
 +'<span class="tv-muted">点任意一条查看正文与切片</span></div>'
 +'<div id="kbDocList" class="tv-list" style="margin-top:8px"></div></div>'
 +'<div class="tv-card"><div id="kbDocDetail" class="tv-list"><p class="tv-muted">点击左侧文档查看正文；网页手写文档可直接在这里修改，来自 NAS 挂载的资料只能只读查看。</p></div>'
 +'<div style="margin-top:12px"><b>切片预览</b><p class="tv-muted">保存后自动切成知识点气泡，长表格每一块都会带上表头行。</p>'
 +'<div id="kbChunkBox" class="tv-list"><p class="tv-muted">点击左侧文档查看切片。</p></div></div></div></div></div>';
function kbSwitchTab(name){
  kbState.tab=name||'spaces';
  $$('#kbTabs .tv-tab').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-ktab')===kbState.tab)});
  $$('[data-kpanel]').forEach(function(p){
    var on=p.getAttribute('data-kpanel')===kbState.tab;
    if(on)p.removeAttribute('hidden');else p.setAttribute('hidden','hidden');
  });
  if(kbState.tab==='spaces')kbLoadSpaces();else kbLoadDocs();
}
async function kbImportBatch(files){
  if(!files||!files.length)return;
  var form=new FormData();
  for(var i=0;i<files.length;i++)form.append('files',files[i],files[i].name||('file-'+(i+1)));
  try{
    TV.toast('正在提交 '+files.length+' 个文件到后台队列…','ok');
    var res=await TV.api('POST','/api/kb/import-batch',form);
    var n=Number((res&&res.queued)||files.length);
    TV.toast('已入队 '+n+' 个文件，后台会自动解析','ok');
    if(TV.progress&&typeof TV.progress.open==='function')TV.progress.open();
  }catch(e){TV.toast((e&&e.message)||'批量导入失败','err')}
}
function kbWireDrop(){
  var zone=$('#kbDropZone'),pick=$('#kbDropPick'),input=$('#kbDropInput');
  if(pick&&input)pick.onclick=function(){input.click()};
  if(input)input.onchange=function(){var fs=Array.prototype.slice.call(input.files||[]);input.value='';if(fs.length)kbImportBatch(fs)};
  if(!zone)return;
  zone.addEventListener('dragover',function(ev){ev.preventDefault();zone.style.borderColor='var(--primary)'});
  zone.addEventListener('dragleave',function(){zone.style.borderColor=''});
  zone.addEventListener('drop',function(ev){
    ev.preventDefault();zone.style.borderColor='';
    var fs=ev.dataTransfer&&ev.dataTransfer.files?Array.prototype.slice.call(ev.dataTransfer.files):[];
    if(fs.length)kbImportBatch(fs);
  });
}
function kbWire(){
  var tabs=$('#kbTabs');
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-ktab]'):null;
    if(b)kbSwitchTab(b.getAttribute('data-ktab'));
  };
  var addBtn=$('#kbSpaceAdd');
  if(addBtn)addBtn.onclick=function(){
    if(!can('is_admin')){TV.toast('权限不足，请联系管理员开通','warn');return}
    kbSpaceModal(null);
  };
  var batchBtn=$('#kbSpaceBatch');
  if(batchBtn)batchBtn.onclick=function(){kbBatchMountModal()};
  kbWireDrop();
  var list=$('#kbSpaceList');
  if(list)list.onclick=function(ev){
    var t=ev.target;
    var scan=t&&t.closest?t.closest('[data-sp-scan]'):null;
    if(scan){kbScanSpace(Number(scan.getAttribute('data-sp-scan')),scan);return}
    var edit=t&&t.closest?t.closest('[data-sp-edit]'):null;
    if(edit){
      var eid=Number(edit.getAttribute('data-sp-edit'));
      var sp=kbState.spaces.filter(function(x){return Number(x.id)===eid})[0];
      if(sp)kbSpaceModal(sp);return;
    }
    var re=t&&t.closest?t.closest('[data-reindex]'):null;
    if(re){kbReindex(Number(re.getAttribute('data-reindex-space')),Number(re.getAttribute('data-reindex')),re);return}
    var fl=t&&t.closest?t.closest('[data-sp-files]'):null;
    if(fl){
      var fid=Number(fl.getAttribute('data-sp-files'));
      var st=kbState.files[fid]||{status:'',offset:0,limit:20,total:0,items:[],open:false,mode:'tree',path:''};
      st.open=!st.open;if(st.open){st.offset=0;st.status='';if(!st.mode)st.mode='tree'}
      kbState.files[fid]=st;kbRenderFiles(fid);return;
    }
    var modeBtn=t&&t.closest?t.closest('[data-sp-mode]'):null;
    if(modeBtn){
      var mid=Number(modeBtn.getAttribute('data-sp-mode-space'));
      var ms=kbState.files[mid]||{open:true,mode:'tree',path:'',status:'',offset:0,limit:20,total:0,items:[]};
      ms.mode=modeBtn.getAttribute('data-sp-mode')||'tree';ms.open=true;kbState.files[mid]=ms;
      kbRenderFiles(mid);return;
    }
    var treeDir=t&&t.closest?t.closest('[data-tree-dir]'):null;
    if(treeDir){
      var card=treeDir.closest('[data-space-card]');
      var tsid=card?Number(card.getAttribute('data-space-card')):0;if(!tsid)return;
      var ts=kbState.files[tsid]||{open:true,mode:'tree',path:'',status:'',offset:0,limit:20,total:0,items:[]};
      ts.mode='tree';ts.path=treeDir.getAttribute('data-tree-dir')||'';ts.open=true;kbState.files[tsid]=ts;
      kbRenderFiles(tsid);return;
    }
    var treePv=t&&t.closest?t.closest('[data-tree-preview]'):null;
    if(treePv){
      if(TV.previewFile)TV.previewFile(treePv.getAttribute('data-tree-preview'),treePv.getAttribute('data-tree-title')||'原件预览');
      return;
    }
    var closeBtn=t&&t.closest?t.closest('[data-file-close]'):null;
    if(closeBtn){
      var cid=Number(closeBtn.getAttribute('data-file-close'));
      var s2=kbState.files[cid]||{};s2.open=false;kbState.files[cid]=s2;kbRenderFiles(cid);return;
    }
    var pageBtn=t&&t.closest?t.closest('[data-file-page]'):null;
    if(pageBtn){
      var pid=Number(pageBtn.getAttribute('data-file-space'));
      var s3=kbState.files[pid]||{offset:0,limit:20,total:0,open:true};
      var dir=pageBtn.getAttribute('data-file-page');
      var next=dir==='next'?s3.offset+s3.limit:Math.max(0,s3.offset-s3.limit);
      if(dir==='next'&&next>=s3.total)return;
      s3.offset=next;kbState.files[pid]=s3;kbRenderFiles(pid);
    }
  };
  var listEl=$('#kbSpaceList');
  if(listEl)listEl.addEventListener('change',function(ev){
    var sel=ev.target&&ev.target.closest?ev.target.closest('[data-file-status]'):null;
    if(!sel)return;
    var sid=Number(sel.getAttribute('data-file-status'));
    var s=kbState.files[sid]||{offset:0,limit:20,total:0,open:true,mode:'list'};
    s.status=sel.value;s.offset=0;s.mode='list';kbState.files[sid]=s;
    kbRenderFiles(sid);
  });
  kbWireDocs();
}

`

const kbBootJs = String.raw`
TV.registerView('kb',{render:function(root){
  if(!(TV.state&&TV.state.me)){
    return TV.api('GET','/api/auth/me').then(function(fresh){
      if(TV.state&&fresh)TV.state.me=fresh;
      root.innerHTML=KB_HTML;kbWire();kbSwitchTab(kbState.tab||'spaces');
    }).catch(function(){
      root.innerHTML=KB_HTML;kbWire();kbSwitchTab(kbState.tab||'spaces');
    });
  }
  root.innerHTML=KB_HTML;
  kbWire();
  kbSwitchTab(kbState.tab||'spaces');
}});
`

export const kbViewJs = [kbCoreJs, kbSpacesJs, kbBatchMountJs, kbDocsJs, kbDocDetailJs, kbBootJs, '\n})();\n'].join('\n')
