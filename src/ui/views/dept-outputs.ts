/**
 * 部门板块附：部门成果库（列表/下载/预览/历史版本/删除）与多表合并汇总向导。
 * 暴露 TV.deptOutputs.panel(container, dept)。
 */
export const deptOutputsJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function icon(n,fb){try{return (typeof TV.icon==='function'&&TV.icon(n))||fb||''}catch(e){return fb||''}}
function pad2(n){return (n<10?'0':'')+n}
function fmtTime(ms){if(!ms)return '-';var d=new Date(Number(ms));if(isNaN(d.getTime()))return '-';return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+' '+pad2(d.getHours())+':'+pad2(d.getMinutes())}
function canWrite(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_edit_ledger')))}
function canDl(){return Boolean(TV.canDownload?TV.canDownload():(TV.can&&(TV.can('is_admin')||TV.can('can_download'))))}
function extOf(row){var e=String(row&&row.file_ext||'').replace(/^\./,'').toLowerCase();if(e)return e;var m=/\.([a-z0-9]+)$/i.exec(String(row&&row.file_name||''));return m?m[1].toLowerCase():'xlsx'}
function isLatest(r){return Number(r&&r.is_latest!==undefined?r.is_latest:1)===1}
var st={dept:null,rows:[],loading:false};

function baseUrl(){return '/api/outputs?departmentId='+encodeURIComponent(String(st.dept?st.dept.id:''))}
function rowHtml(r){
  var ext=extOf(r);
  var latest=isLatest(r);
  var vLabel='v'+Number(r.version_no||1);
  var html='<tr data-preview-ref="'+esc('output:'+r.id)+'" data-preview-title="'+esc(r.file_name||'成果预览')+'" style="cursor:pointer">';
  html+='<td><b>'+esc(r.file_name||('成果 #'+r.id))+'</b><div class="tv-muted">'+esc(r.description||'')+'</div></td>';
  html+='<td><span class="tv-badge '+(latest?'green':'amber')+'">'+(latest?'现行最新版':'历史归档')+' '+esc(vLabel)+'</span></td>';
  html+='<td class="num">'+esc(fmtTime(r.updated_at))+'</td>';
  html+='<td style="white-space:nowrap">'+(canDl()?('<a class="tv-btn tv-btn-ghost" href="/api/outputs/'+esc(r.id)+'/download" download>下载 .'+esc(ext)+'</a> '):'')
    +'<button type="button" class="tv-btn tv-btn-ghost" data-out-preview="'+esc(r.id)+'">预览表格</button> '
    +'<button type="button" class="tv-btn tv-btn-ghost" data-out-ver="'+esc(r.id)+'">历史版本</button>';
  if(canWrite())html+=' <button type="button" class="tv-btn tv-btn-ghost" data-out-del="'+esc(r.id)+'">删除</button>';
  html+='</td></tr>';
  return html;
}
function renderList(container){
  var box=$('#outList',container);if(!box)return;
  if(st.loading){box.innerHTML='<p class="tv-muted">正在加载部门成果…</p>';return}
  if(!st.rows.length){box.innerHTML='<p class="tv-muted">还没有部门成果，可点右上角「多表合并汇总」把多份表格合成一份成品表。</p>';return}
  box.innerHTML='<div style="overflow-x:auto"><table class="tv-table"><thead><tr><th>文件名</th><th>版本</th><th>更新时间</th><th>操作</th></tr></thead><tbody>'
    +st.rows.map(rowHtml).join('')+'</tbody></table></div>';
}
async function loadList(container){
  st.loading=true;renderList(container);
  try{
    var res=await TV.api('GET',baseUrl());
    st.rows=Array.isArray(res)?res:[];
  }catch(e){
    var box=$('#outList',container);
    if(box)box.innerHTML='<p class="tv-error">成果加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    st.loading=false;return;
  }
  st.loading=false;renderList(container);
}
async function openVersions(container,row){
  var group=String(row.version_group_id||('out-'+String(row.department_id||'')+'-'+String(row.id||'')));
  var html='<div id="outVerBox" class="tv-list"><p class="tv-muted">正在加载历史版本…</p></div>';
  var content=TV.modal('历史版本 · '+(row.file_name||''),html);
  if(!content)return;
  var box=$('#outVerBox',content);if(!box)return;
  try{
    var list=await TV.api('GET','/api/versions/output_file/'+encodeURIComponent(group));
    var rows=Array.isArray(list)?list:[];
    if(!rows.length){box.innerHTML='<p class="tv-muted">暂无历史版本记录。</p>';return}
    box.innerHTML=rows.map(function(v){
      var latest=Number(v.is_latest)===1;
      return '<div class="tv-row" style="padding:8px 0;border-bottom:1px solid var(--border);display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        +'<span class="tv-badge '+(latest?'green':'amber')+'">'+(latest?'现行最新版':'历史归档')+'</span>'
        +'<b>'+esc(v.version_label||('v'+v.version_no))+'</b>'
        +'<span class="tv-muted">版本序号 '+esc(String(v.version_no||''))+'</span>'
        +'<span class="tv-muted">'+esc(v.effective_date||fmtTime(v.created_at))+'</span>'
        +'<span class="tv-muted" style="flex:1;min-width:140px;word-break:break-all">'+esc(v.note||v.source_ref||'')+'</span>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-out-ver-open="'+esc(v.record_id)+'">查看记录</button>'
        +'</div>';
    }).join('');
    box.onclick=function(ev){
      var t=ev.target;var btn=t&&t.closest?t.closest('[data-out-ver-open]'):null;
      if(!btn)return;
      var id=Number(btn.getAttribute('data-out-ver-open'));
      TV.api('GET','/api/outputs/'+id).then(function(r){
        if(r)TV.previewFile('output:'+id,r.file_name||'成果预览');
      }).catch(function(e){TV.toast((e&&e.message)||'打开失败','err')});
    };
  }catch(e){box.innerHTML='<p class="tv-error">历史版本加载失败：'+esc(e.message||'请稍后重试')+'</p>'}
}
function mergeModal(container){
  var rows=st.rows.slice(0,40);
  var outputsHtml=rows.length?rows.map(function(r){
    var ref='output:'+r.id;
    return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-out-src="'+esc(ref)+'"><span>'+esc(r.file_name||('成果 #'+r.id))+'</span><span class="tv-muted">v'+esc(String(r.version_no||1))+'</span></label>';
  }).join(''):'<span class="tv-muted">当前部门还没有成果文件，可从下方空间文件或手动填写来源引用。</span>';
  var html='<div class="tv-grid" style="display:grid;gap:10px">'
    +'<div><b>选择源表（至少 2 份）</b><div class="tv-muted" style="margin-bottom:4px">勾选部门已有成果，或从 NAS 空间目录挑选 CSV/XLSX 文件</div>'
    +'<div id="outPickOutputs" class="tv-list" style="max-height:120px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px">'+outputsHtml+'</div>'
    +'<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px">'
    +'<select class="tv-select" id="outSpaceSel" style="min-width:160px"><option value="">选择 NAS 空间</option></select>'
    +'<input class="tv-input" id="outSpacePath" placeholder="目录路径（可留空看根目录）" style="flex:1;min-width:150px">'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="outSpaceLoad">读取目录</button></div>'
    +'<div id="outPickSpace" class="tv-list" style="max-height:110px;overflow:auto;margin-top:4px"></div>'
    +'<label class="tv-row" style="margin-top:6px"><span class="tv-muted">手动来源引用（多个用逗号分隔）</span>'
    +'<input class="tv-input" id="outManualRefs" placeholder="例如 output:12, nas:1:目录/报价表.xlsx" style="flex:1;min-width:200px"></label></div>'
    +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-row"><span class="tv-muted">合并方式</span><select class="tv-select" id="outMode">'
    +'<option value="union">纵向合并去重表头</option><option value="group_sum">按关键列分组求和</option></select></label>'
    +'<label class="tv-row"><span class="tv-muted">输出格式</span><select class="tv-select" id="outFormat">'
    +'<option value="xlsx">.xlsx 真表格</option><option value="csv">.csv</option></select></label>'
    +'<label class="tv-row"><span class="tv-muted">文件名（可留空自动生成）</span><input class="tv-input" id="outFileName" placeholder="例如 投标汇总表"></label>'
    +'<label class="tv-row" data-out-group="1"><span class="tv-muted">关键列</span><input class="tv-input" id="outKeyCol" placeholder="例如 客户名称"></label>'
    +'<label class="tv-row" data-out-group="1"><span class="tv-muted">求和列（多个用逗号分隔）</span><input class="tv-input" id="outSumCols" placeholder="例如 金额,数量"></label>'
    +'<label class="tv-row"><span class="tv-muted">工作表名</span><input class="tv-input" id="outSheetName" placeholder="汇总"></label>'
    +'<label class="tv-row"><span class="tv-muted">说明（可选）</span><input class="tv-input" id="outDesc"></label></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="outMergeSubmit">开始合并生成成果</button></div>';
  var content=TV.modal('多表合并汇总',html);
  if(!content)return;
  var modal=content.closest?content.closest('.tv-modal'):null;
  if(modal){modal.style.maxWidth='840px';modal.style.width='94vw'}
  function val(sel){var el=$(sel,content);return el?String(el.value||'').trim():''}
  function toggleGroup(){
    var mode=val('#outMode')||'union';
    $$('[data-out-group]',content).forEach(function(el){if(mode==='group_sum')el.removeAttribute('hidden');else el.setAttribute('hidden','hidden')});
  }
  TV.api('GET','/api/spaces').then(function(list){
    var sel=$('#outSpaceSel',content);if(!sel)return;
    var arr=Array.isArray(list)?list:[];
    sel.innerHTML='<option value="">选择 NAS 空间</option>'+arr.map(function(s){return '<option value="'+esc(s.id)+'">'+esc(s.name||s.code||('空间 #'+s.id))+'</option>'}).join('');
  }).catch(function(){});
  async function loadSpaceFiles(){
    var sel=$('#outSpaceSel',content),box=$('#outPickSpace',content);
    if(!sel||!box)return;
    var sid=Number(sel.value||0);
    if(!sid){box.innerHTML='<p class="tv-muted">请先选择 NAS 空间。</p>';return}
    box.innerHTML='<p class="tv-muted">正在读取目录文件…</p>';
    try{
      var res=await TV.api('GET','/api/spaces/'+sid+'/tree?path='+encodeURIComponent(val('#outSpacePath')));
      var files=(res&&res.files)||[];
      var tab=files.filter(function(f){var e=String(f.file_ext||f.ext||'').toLowerCase();return e==='csv'||e==='xlsx'||e==='xls'});
      if(!tab.length){box.innerHTML='<p class="tv-muted">该目录下没有 CSV/XLSX/XLS 表格文件。</p>';return}
      box.innerHTML=tab.map(function(f){
        var ref=f.source_ref||('nas:'+sid+':'+String(f.relPath||''));
        return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-out-src="'+esc(ref)+'"><span>'+esc(f.name||f.relPath||'文件')+'</span></label>';
      }).join('');
    }catch(e){box.innerHTML='<p class="tv-error">目录读取失败：'+esc(e.message||'请稍后重试')+'</p>'}
  }
  content.onchange=function(ev){
    var t=ev.target;
    if(t&&t.id==='outMode')toggleGroup();
  };
  content.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    if(t.closest('#outSpaceLoad')){loadSpaceFiles();return}
    var btn=t.closest('#outMergeSubmit');if(!btn)return;
    var refs=[];
    function addRef(r){r=String(r||'').trim();if(r&&refs.indexOf(r)<0)refs.push(r)}
    $$('[data-out-src]',content).forEach(function(cb){if(cb.checked)addRef(cb.getAttribute('data-out-src'))});
    val('#outManualRefs').split(/[\n,，]+/).forEach(addRef);
    if(refs.length<2){TV.toast('请至少选择或填写 2 份源表','warn');return}
    var mode=val('#outMode')||'union';
    var fileName=val('#outFileName');
    var format=val('#outFormat')||'xlsx';
    var payload={departmentId:Number(st.dept.id),fileName:fileName||('汇总-'+Date.now()+'.'+format),format:format,mode:mode,sourceRefs:refs,sheetName:val('#outSheetName')||'汇总',description:val('#outDesc')};
    if(mode==='group_sum'){
      var key=val('#outKeyCol');
      if(!key){TV.toast('按关键列分组求和需要填写关键列','warn');return}
      payload.keyColumn=key;
      payload.sumColumns=val('#outSumCols').split(/[,，]+/).map(function(x){return x.trim()}).filter(Boolean);
    }
    btn.disabled=true;btn.textContent='正在合并…';
    TV.api('POST','/api/outputs/merge',payload).then(function(row){
      TV.closeModal();
      TV.toast('多表合并完成，已生成部门成果','ok');
      loadList(container);
      if(row&&row.id)TV.previewFile('output:'+row.id,row.file_name||fileName||'成果预览');
    }).catch(function(e){btn.disabled=false;btn.textContent='开始合并生成成果';TV.toast((e&&e.message)||'多表合并失败','err')});
  };
  toggleGroup();
}
function openPanel(container,dept){
  st.dept=dept||null;
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon('layers','表')+'</span><b>部门成果库</b>'
    +'<span class="tv-muted">多表整合汇总、新编表格与部门可读写成品库</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="outRefresh">刷新</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="outMergeBtn">多表合并汇总</button></div>'
    +'<div id="outList" class="tv-list"></div></div>';
  var rf=$('#outRefresh',container);if(rf)rf.onclick=function(){loadList(container)};
  var mg=$('#outMergeBtn',container);if(mg)mg.onclick=function(){mergeModal(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var pv=t.closest('[data-out-preview]');
    if(pv){
      var pid=Number(pv.getAttribute('data-out-preview'));
      var prow=st.rows.filter(function(x){return Number(x.id)===pid})[0];
      if(prow&&TV.previewFile)TV.previewFile('output:'+pid,prow.file_name||'成果预览');
      return;
    }
    var vb=t.closest('[data-out-ver]');
    if(vb){
      var vid=Number(vb.getAttribute('data-out-ver'));
      var vrow=st.rows.filter(function(x){return Number(x.id)===vid})[0];
      if(vrow)openVersions(container,vrow);
      return;
    }
    var db=t.closest('[data-out-del]');
    if(db){
      var did=Number(db.getAttribute('data-out-del'));
      var drow=st.rows.filter(function(x){return Number(x.id)===did})[0];
      TV.confirmDialog('删除部门成果','确定删除「'+String((drow&&drow.file_name)||('成果 #'+did))+'」吗？删除后历史版本记录保留。').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/outputs/'+did).then(function(){TV.toast('部门成果已删除','ok');loadList(container)}).catch(function(e){TV.toast((e&&e.message)||'删除失败','err')});
      });
    }
  };
  loadList(container);
}
TV.deptOutputs={panel:function(container,dept){openPanel(container,dept)}};
})();
`
