/**
 * 视图 4：资料与知识库（#/kb）。
 * 两个 Tab：NAS 挂载空间 与 知识文档库，顶部含资产与治理总览条。
 * 拼进同一个闭包：kb.ts 提供页面骨架、公共辅助与空间事件分发。
 */
import { kbOverviewJs } from './kb-overview.js'
import { kbDocsJs } from './kb-docs.js'
import { kbDocDetailJs } from './kb-doc-detail.js'
import { kbSpacesJs } from './kb-spaces.js'
import { kbSpaceFilesJs } from './kb-space-files.js'
import { kbSpaceRulesJs } from './kb-space-rules.js'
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
var kbState={tab:'spaces',spaces:[],files:{},docs:[],activeId:0,active:null,spacesTried:false,spacesLoading:null,spaceDeptFilter:'',docSourceFilter:'non_nas',docDeptFilter:'',docCatFilter:'',docSearch:'',chunkFilter:'',selectedSpaceId:0,selectedSpaceIds:{}};
function kbDepts(){return (TV.state&&Array.isArray(TV.state.departments))?TV.state.departments:[]}
function kbEnsureDepts(){
  if(kbDepts().length)return Promise.resolve(kbDepts());
  if(TV.refreshDepartments)return TV.refreshDepartments().catch(function(){return []});
  return Promise.resolve([]);
}
function kbDeptName(id){
  if(id===null||id===undefined||id===''||id==='public'||Number(id)<=0)return '全员公共';
  var list=kbDepts();for(var i=0;i<list.length;i++){if(Number(list[i].id)===Number(id))return list[i].name||list[i].code||('部门 #'+id)}
  return '部门 #'+id;
}
function kbDeptOptsHtml(selected,withPlaceholder,allLabel){
  var cur=(selected===null||selected===undefined)?'':String(selected);
  var h=withPlaceholder?('<option value=""'+(cur===''?' selected':'')+'>请选择归属部门</option>'):(allLabel?('<option value=""'+(cur===''?' selected':'')+'>'+esc(allLabel)+'</option>'):'');
  h+='<option value="public"'+(cur==='public'?' selected':'')+'>全员公共</option>';
  var hit=false;
  kbDepts().forEach(function(d){
    var sel=cur===String(d.id);if(sel)hit=true;
    h+='<option value="'+esc(d.id)+'"'+(sel?' selected':'')+'>'+esc(d.name||d.code)+'</option>';
  });
  if(cur&&cur!=='public'&&!hit&&Number(cur)>0){
    h+='<option value="'+esc(cur)+'" selected>部门 #'+esc(cur)+'</option>';
  }
  return h;
}
function kbRefreshDeptSelects(){
  var sf=$('#kbSpaceDeptFilter');if(sf)sf.innerHTML=kbDeptOptsHtml(kbState.spaceDeptFilter,false,'全部部门');
  var df=$('#kbDocDeptFilter');if(df)df.innerHTML=kbDeptOptsHtml(kbState.docDeptFilter,false,'全部部门');
}
var KB_HTML='<div id="kbOverviewBar" style="margin-bottom:8px"></div>'
 +'<div class="tv-tabs" id="kbTabs">'
 +'<button type="button" class="tv-tab active" data-ktab="spaces">NAS 挂载空间</button>'
 +'<button type="button" class="tv-tab" data-ktab="docs">知识文档库</button></div>'
 +'<div data-kpanel="spaces" style="margin-top:8px">'
 +'<div class="tv-kb-bar">'
 +'<select class="tv-select" id="kbSpaceDeptFilter" aria-label="按部门筛选"></select>'
 +'<span class="tv-kb-tip" title="模式说明：仅查资料 / 自动识别入账 / 资料与入账双开启；拖放文件到页面任意位置即可上传入队。">?</span>'
 +'<span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbSpaceSelAll" hidden>全选</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbSpaceBatchSet" hidden>批量设置</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbRagCleanup" hidden>超期清理</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbSpaceBatch" hidden>批量挂载</button>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="kbSpaceAdd" hidden>+ 新增空间</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbDropPick">上传文件</button>'
 +'<input type="file" id="kbDropInput" multiple style="display:none"></div>'
 +'<div id="kbSpaceList" class="tv-list"></div></div>'
 +'<div data-kpanel="docs" hidden style="margin-top:8px">'
 +'<div class="tv-kb-bar">'
 +'<select class="tv-select" id="kbDocSrcFilter" aria-label="按来源筛选">'
 +'<option value="non_nas">站内与上传（不含NAS）</option><option value="">全部知识文档（含NAS）</option>'
 +'<option value="web">仅站内手写</option><option value="upload">仅零星上传</option><option value="nas">仅NAS挂载解析</option></select>'
 +'<select class="tv-select" id="kbDocDeptFilter" aria-label="按部门筛选文档"></select>'
 +'<select class="tv-select" id="kbDocCatFilter" aria-label="按分类筛选文档"><option value="">全部分类</option></select>'
 +'<input class="tv-input" id="kbDocSearch" placeholder="搜索标题 / 路径 / 分类" style="width:190px">'
 +'<span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbDocTpl">载入示例模板</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="kbDocUpload">上传文件</button>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="kbDocAdd">+ 新增文档</button></div>'
 +'<div class="tv-grid" style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))">'
 +'<div class="tv-card" style="padding:8px"><div id="kbDocList" class="tv-list"></div></div>'
 +'<div class="tv-card"><div id="kbDocDetail" class="tv-list"><p class="tv-muted">点击左侧文档查看正文；网页手写文档可直接修改。</p></div>'
 +'<div style="margin-top:12px"><b>切片预览</b><p class="tv-muted">保存后自动切成知识点气泡，长表格每一块都会带上表头行。</p>'
 +'<div id="kbChunkBox" class="tv-list"><p class="tv-muted">点击左侧文档查看切片。</p></div></div></div></div></div>'
 +'<div id="kbGlobalDrop" class="tv-global-drop" hidden><div class="tv-global-drop-box">松开鼠标上传文件（随后选择归属部门）</div></div>';
function kbSwitchTab(name){
  kbState.tab=name||'spaces';
  $$('#kbTabs .tv-tab').forEach(function(b){b.classList.toggle('active',b.getAttribute('data-ktab')===kbState.tab)});
  $$('[data-kpanel]').forEach(function(p){
    var on=p.getAttribute('data-kpanel')===kbState.tab;
    if(on)p.removeAttribute('hidden');else p.setAttribute('hidden','hidden');
  });
  kbRefreshDeptSelects();
  if(kbState.tab==='spaces')kbLoadSpaces();else kbLoadDocs();
}
function kbOpenUploadModal(files){
  if(!files||!files.length)return;
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
    +'<div class="tv-muted">待上传 '+files.length+' 个文件，请先指定归属部门（未授权同事不可见、搜不到）。</div>'
    +'<label class="tv-model-row"><span class="tv-muted">归属部门（必选）</span>'
    +'<select class="tv-select" id="kbUpDept">'+kbDeptOptsHtml('',true,'')+'</select></label></div>'
    +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="kbUpGo">确认上传并后台解析</button></div>';
  var content=TV.modal('上传零星文件',html);if(!content)return;
  var btn=content.querySelector('#kbUpGo');if(!btn)return;
  btn.onclick=async function(){
    var sel=content.querySelector('#kbUpDept');
    var dv=sel?String(sel.value||''):'';
    if(!dv){TV.toast('请选择归属部门（或全员公共）','warn');return}
    var form=new FormData();
    if(dv!=='public')form.append('department_id',dv);
    for(var i=0;i<files.length;i++)form.append('files',files[i],files[i].name||('file-'+(i+1)));
    btn.disabled=true;
    try{
      var res=await TV.api('POST','/api/kb/import-batch',form);
      var n=Number((res&&res.queued)||files.length);
      TV.closeModal();
      TV.toast('已入队 '+n+' 个文件，后台会自动解析','ok');
      if(TV.progress&&typeof TV.progress.open==='function')TV.progress.open();
    }catch(e){btn.disabled=false;TV.toast((e&&e.message)||'批量导入失败','err')}
  };
}
var kbDropWired=false;
function kbWireDrop(){
  var pick=$('#kbDropPick'),docUp=$('#kbDocUpload'),input=$('#kbDropInput');
  if(pick&&input)pick.onclick=function(){input.click()};
  if(docUp&&input)docUp.onclick=function(){input.click()};
  if(input)input.onchange=function(){var fs=Array.prototype.slice.call(input.files||[]);input.value='';if(fs.length)kbOpenUploadModal(fs)};
  if(kbDropWired)return;
  kbDropWired=true;
  var depth=0;
  function activeKb(){return Boolean($('#kbTabs'))}
  window.addEventListener('dragenter',function(ev){
    if(!activeKb())return;
    var types=ev.dataTransfer&&ev.dataTransfer.types;
    if(!types||Array.prototype.indexOf.call(types,'Files')<0)return;
    var ov=$('#kbGlobalDrop');depth++;if(ov)ov.removeAttribute('hidden');
  });
  window.addEventListener('dragover',function(ev){if(!activeKb())return;ev.preventDefault()});
  window.addEventListener('dragleave',function(){if(!activeKb())return;var ov=$('#kbGlobalDrop');depth=Math.max(0,depth-1);if(depth===0&&ov)ov.setAttribute('hidden','hidden')});
  window.addEventListener('drop',function(ev){
    if(!activeKb())return;
    var ov=$('#kbGlobalDrop');ev.preventDefault();depth=0;if(ov)ov.setAttribute('hidden','hidden');
    var fs=ev.dataTransfer&&ev.dataTransfer.files?Array.prototype.slice.call(ev.dataTransfer.files):[];
    if(fs.length)kbOpenUploadModal(fs);
  });
}
function kbWire(){
  var tabs=$('#kbTabs');
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-ktab]'):null;
    if(b)kbSwitchTab(b.getAttribute('data-ktab'));
  };
  var isAdm=can('is_admin');
  var addBtn=$('#kbSpaceAdd'),batchBtn=$('#kbSpaceBatch'),clBtn=$('#kbRagCleanup'),selAllBtn=$('#kbSpaceSelAll'),bSetBtn=$('#kbSpaceBatchSet');
  if(addBtn){if(isAdm)addBtn.removeAttribute('hidden');addBtn.onclick=function(){if(!can('is_admin')){TV.toast('权限不足，请联系管理员开通','warn');return}kbSpaceModal(null)}}
  if(batchBtn){if(isAdm)batchBtn.removeAttribute('hidden');batchBtn.onclick=function(){kbBatchMountModal()}}
  if(selAllBtn){if(isAdm)selAllBtn.removeAttribute('hidden');selAllBtn.onclick=function(){kbToggleSelectAllSpaces()}}
  if(bSetBtn){if(isAdm)bSetBtn.removeAttribute('hidden');bSetBtn.onclick=function(){kbBatchSpaceSettingsModal()}}
  if(clBtn){if(isAdm||can('can_manage_kb'))clBtn.removeAttribute('hidden');clBtn.onclick=function(){if(TV.ragCleanupModal)TV.ragCleanupModal()}}
  var sf=$('#kbSpaceDeptFilter');if(sf)sf.onchange=function(){kbState.spaceDeptFilter=String(sf.value||'');kbRenderSpacesList()};
  kbRefreshDeptSelects();
  kbWireDrop();
  var list=$('#kbSpaceList');
  if(list)list.addEventListener('dblclick',function(ev){
    var card=ev.target&&ev.target.closest?ev.target.closest('[data-space-card]'):null;
    if(!card||ev.target.closest('[data-sp-files-box]')||ev.target.closest('button,input,select,a'))return;
    var xsid=Number(card.getAttribute('data-space-card'));
    var spx=kbState.spaces.filter(function(x){return Number(x.id)===xsid})[0];
    if(TV.openFileExplorer)TV.openFileExplorer(xsid,{spaceName:spx?String(spx.name||''):'',lanPathPrefix:spx?String(spx.lan_path_prefix||''):''});
  });
  if(list)list.onclick=function(ev){
    if(kbSpaceFilesClick(ev))return;
    var t=ev.target;
    var scan=t&&t.closest?t.closest('[data-sp-scan]'):null;
    if(scan){kbScanSpace(Number(scan.getAttribute('data-sp-scan')),scan);return}
    var edit=t&&t.closest?t.closest('[data-sp-edit]'):null;
    if(edit){var eid=Number(edit.getAttribute('data-sp-edit'));var sp=kbState.spaces.filter(function(x){return Number(x.id)===eid})[0];if(sp)kbSpaceModal(sp);return}
    var rulesBtn=t&&t.closest?t.closest('[data-sp-rules]'):null;
    if(rulesBtn){var rid=Number(rulesBtn.getAttribute('data-sp-rules'));var rsp=kbState.spaces.filter(function(x){return Number(x.id)===rid})[0];if(rsp)kbSpaceRulesModal(rsp);return}
    var re=t&&t.closest?t.closest('[data-reindex]'):null;
    if(re){kbReindex(Number(re.getAttribute('data-reindex-space')),Number(re.getAttribute('data-reindex')),re);return}
    var ex=t&&t.closest?t.closest('[data-sp-explore]'):null;
    if(ex){var xsid=Number(ex.getAttribute('data-sp-explore'));var spx=kbState.spaces.filter(function(x){return Number(x.id)===xsid})[0];
      if(TV.openFileExplorer)TV.openFileExplorer(xsid,{spaceName:spx?String(spx.name||''):'',lanPathPrefix:spx?String(spx.lan_path_prefix||''):''});return}
    var fl=t&&t.closest?t.closest('[data-sp-files]'):null;
    if(fl){var fid=Number(fl.getAttribute('data-sp-files'));var st=kbFileStateOf(fid);st.open=!st.open;if(st.open){st.offset=0;st.status=''}kbRenderFiles(fid);return}
    var closeBtn=t&&t.closest?t.closest('[data-file-close]'):null;
    if(closeBtn){var cid=Number(closeBtn.getAttribute('data-file-close'));var s2=kbFileStateOf(cid);s2.open=false;kbRenderFiles(cid);return}
    var pageBtn=t&&t.closest?t.closest('[data-file-page]'):null;
    if(pageBtn){
      var pid=Number(pageBtn.getAttribute('data-file-space'));var s3=kbFileStateOf(pid);
      var dir=pageBtn.getAttribute('data-file-page');
      var next=dir==='next'?s3.offset+s3.limit:Math.max(0,s3.offset-s3.limit);
      if(dir==='next'&&next>=s3.total)return;
      s3.offset=next;kbFetchFiles(pid);
    }
  };
  if(list)list.addEventListener('change',function(ev){
    if(kbSpaceFilesChange(ev))return;
    var chk=ev.target&&ev.target.closest?ev.target.closest('[data-sp-chk]'):null;
    if(chk){kbState.selectedSpaceIds[chk.getAttribute('data-sp-chk')]=Boolean(chk.checked);kbUpdateBatchBtn();return}
    var sel=ev.target&&ev.target.closest?ev.target.closest('[data-file-status]'):null;
    if(!sel)return;
    var sid=Number(sel.getAttribute('data-file-status'));
    var s=kbFileStateOf(sid);s.status=sel.value;s.offset=0;kbFetchFiles(sid);
  });
  if(list)list.addEventListener('input',kbSpaceFilesInput);
  kbWireDocs();
}
`

const kbBootJs = String.raw`
TV.registerView('kb',{render:function(root){
  function init(){
    root.innerHTML=KB_HTML;kbWire();kbLoadOverview();
    if(!kbCheckDeepLink())kbSwitchTab(kbState.tab||'spaces');
    kbEnsureDepts().then(kbRefreshDeptSelects);
  }
  if(!(TV.state&&TV.state.me)){
    return TV.api('GET','/api/auth/me').then(function(fresh){if(TV.state&&fresh)TV.state.me=fresh;init()}).catch(init);
  }
  init();
}});
`

export const kbViewJs = [kbCoreJs, kbOverviewJs, kbSpaceRulesJs, kbSpaceFilesJs, kbSpacesJs, kbBatchMountJs, kbDocsJs, kbDocDetailJs, kbBootJs, '\n})();\n'].join('\n')
