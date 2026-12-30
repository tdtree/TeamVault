/**
 * 部门板块附：模板与合同起草工作台。
 * 支持 .docx 模板上传、一句话起草、缺失变量补全、合规检查、下载 Word 与同步待确认草稿。
 * 暴露 TV.deptDrafter.panel(kind, container, dept)。
 */
export const deptDrafterJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function icon(n,fb){try{return (typeof TV.icon==='function'&&TV.icon(n))||fb||''}catch(e){return fb||''}}
function canManage(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_manage_kb')||TV.can('can_edit_ledger')))}
function canDelete(){return Boolean(TV.can&&(TV.can('is_admin')||TV.can('can_manage_kb')))}
function canSync(){return Boolean(TV.can&&TV.can('can_edit_ledger'))}
function canDl(){return Boolean(TV.canDownload?TV.canDownload():(TV.can&&(TV.can('is_admin')||TV.can('can_download'))))}
var dt={templates:[],selectedId:0,values:{},missing:[],questions:[],lint:null,prompt:'',busy:false};

function templateById(id){return dt.templates.filter(function(t){return Number(t.id)===Number(id)})[0]||null}
function currentTemplate(){
  var t=templateById(dt.selectedId);
  if(t)return t;
  return dt.lastTemplate||null;
}
function lintHtml(lint){
  if(!lint)return '';
  var errors=lint.errors||[],warnings=lint.warnings||[];
  var html='<div class="tv-card" style="padding:8px;background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center"><b>合规核验</b><span class="tv-badge '+(lint.ok?'green':'red')+'">'+(lint.ok?'通过':'需修正')+'</span></div>';
  if(errors.length)html+='<div class="tv-error" style="margin-top:4px">'+errors.map(function(e){return '<div>'+esc(e)+'</div>'}).join('')+'</div>';
  if(warnings.length)html+='<div class="tv-muted" style="margin-top:4px">'+warnings.map(function(w){return '<div>'+esc(w)+'</div>'}).join('')+'</div>';
  if(!errors.length&&!warnings.length)html+='<div class="tv-muted" style="margin-top:4px">必填变量与金额大小写校验均正常。</div>';
  return html+'</div>';
}
function pullValues(container){
  $$('[data-dtv]',container).forEach(function(inp){
    dt.values[inp.getAttribute('data-dtv')]=String(inp.value||'');
  });
}
function renderAll(container){
  var tplList=$('#dtTplList',container);
  if(tplList){
    if(!dt.templates.length)tplList.innerHTML='<p class="tv-muted">还没有 Word 模板，可上传 .docx 模板（变量用 {变量名} 占位）。</p>';
    else tplList.innerHTML=dt.templates.map(function(t){
      var active=Number(t.id)===Number(dt.selectedId);
      return '<div class="tv-card" style="padding:8px;background:'+(active?'var(--surface-2)':'var(--card)')+'">'
        +'<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap"><b>'+esc(t.name||('模板 #'+t.id))+'</b>'
        +'<span class="tv-badge">'+esc(t.category||'通用')+'</span>'
        +'<span class="tv-muted">'+(t.variables||[]).length+' 个变量</span><span style="flex:1"></span>'
        +'<button type="button" class="tv-btn tv-btn-ghost" data-dt-pick="'+esc(t.id)+'">选用</button>'
        +(canDelete()?'<button type="button" class="tv-btn tv-btn-ghost" data-dt-del="'+esc(t.id)+'">删除</button>':'')
        +'</div><div class="tv-muted" style="margin-top:4px">变量：'+esc((t.variables||[]).join('、')||'未扫描到变量')+'</div></div>';
    }).join('');
  }
  var sel=$('#dtTplSelect',container);
  if(sel){
    var opts='<option value="">请选择模板</option>'+dt.templates.map(function(t){return '<option value="'+esc(t.id)+'"'+(Number(t.id)===Number(dt.selectedId)?' selected':'')+'>'+esc(t.name||('模板 #'+t.id))+'</option>'}).join('');
    sel.innerHTML=opts;
  }
  var vals=$('#dtVarsBox',container);
  if(vals){
    var tpl=currentTemplate();
    var vars=(tpl&&tpl.variables)||[];
    if(!vars.length){vals.innerHTML='<p class="tv-muted">选择模板或生成草稿后，这里会列出需要补全的变量。</p>'}
    else{
      vals.innerHTML='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))">'
        +vars.map(function(v){
          var missing=dt.missing.indexOf(v)>=0;
          return '<label class="tv-model-row"><span class="tv-muted">'+esc(v)+(missing?' <span class="tv-badge amber">待补全</span>':'')+'</span>'
            +'<input class="tv-input" data-dtv="'+esc(v)+'" value="'+esc(dt.values[v]!=null?dt.values[v]:((tpl.sampleValues||{})[v]||''))+'"></label>';
        }).join('')+'</div>';
    }
  }
  var qBox=$('#dtQuestions',container);
  if(qBox){
    var html='';
    if(dt.missing.length)html+='<div class="tv-badge amber">仍缺 '+dt.missing.length+' 个变量：'+esc(dt.missing.join('、'))+'</div>';
    if(dt.questions.length)html+='<div class="tv-muted" style="margin-top:4px">追问建议：'+esc(dt.questions.join('；'))+'</div>';
    qBox.innerHTML=html;
  }
  var lintBox=$('#dtLintBox',container);
  if(lintBox)lintBox.innerHTML=lintHtml(dt.lint);
  var info=$('#dtInfo',container);
  if(info)info.textContent=dt.busy?'正在处理，请稍候…':'';
}
async function loadTemplates(container,dept){
  try{
    var q=dept&&dept.id?('?departmentId='+encodeURIComponent(dept.id)):'';
    var res=await TV.api('GET','/api/templates'+q);
    dt.templates=Array.isArray(res)?res:[];
    var hasSel=dt.templates.some(function(t){return Number(t.id)===Number(dt.selectedId)});
    if(!hasSel)dt.selectedId=dt.templates.length?Number(dt.templates[0].id):0;
  }catch(e){
    var list=$('#dtTplList',container);
    if(list)list.innerHTML='<p class="tv-error">模板加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    return;
  }
  renderAll(container);
}
async function uploadTemplate(container,dept){
  var fileEl=$('#dtFile',container);
  var file=fileEl&&fileEl.files&&fileEl.files[0];
  if(!file){TV.toast('请先选择 .docx 模板文件','warn');return}
  var nameEl=$('#dtName',container);var catEl=$('#dtCat',container);
  var fd=new FormData();
  fd.append('file',file);
  fd.append('name',nameEl?String(nameEl.value||'').trim()||file.name.replace(/\.docx$/i,''):'');
  fd.append('category',catEl?String(catEl.value||'').trim():'');
  if(dept&&dept.id)fd.append('departmentId',String(dept.id));
  var btn=$('#dtUpload',container);
  if(btn){btn.disabled=true;btn.textContent='正在上传…'}
  try{
    var res=await fetch('/api/templates',{method:'POST',body:fd,credentials:'same-origin'});
    var payload=null;try{payload=await res.json()}catch(e){}
    if(!res.ok||(payload&&payload.ok===false))throw new Error((payload&&(payload.error||payload.message))||'模板上传失败');
    TV.toast('模板已上传并扫描变量','ok');
    if(fileEl)fileEl.value='';
    await loadTemplates(container,dept);
  }catch(e){TV.toast(e.message||'模板上传失败','err')}
  if(btn){btn.disabled=!canManage();btn.textContent='上传模板'}
}
async function runDraft(container,dept){
  var tpl=currentTemplate();
  if(!tpl){TV.toast('请先选择或上传 Word 模板','warn');return}
  var pEl=$('#dtPrompt',container);
  var text=pEl?String(pEl.value||'').trim():'';
  if(!text){TV.toast('请输入合同要点描述','warn');return}
  pullValues(container);
  dt.busy=true;renderAll(container);
  try{
    var res=await TV.api('POST','/api/templates/'+tpl.id+'/draft',{prompt:text,values:dt.values,departmentId:dept&&dept.id?Number(dept.id):undefined});
    if(res&&res.template){dt.lastTemplate=res.template}
    dt.values=Object.assign({},dt.values,res&&res.filledValues?res.filledValues:{});
    dt.missing=Array.isArray(res&&res.missingVariables)?res.missingVariables:[];
    dt.questions=Array.isArray(res&&res.followUpQuestions)?res.followUpQuestions:[];
    dt.lint=res&&res.compliance?res.compliance:null;
    TV.toast(dt.missing.length?('草稿已生成，还需补全 '+dt.missing.length+' 个变量'):'草稿已生成','ok');
  }catch(e){TV.toast(e.message||'起草失败','err')}
  dt.busy=false;renderAll(container);
}
function fileFromResponse(res){
  var cd=String(res.headers.get('Content-Disposition')||'');
  var name='contract.docx';
  var m=/filename\*=UTF-8''([^;]+)/i.exec(cd);
  if(m){try{name=decodeURIComponent(m[1])}catch(e){}}
  else{var m2=/filename="?([^";]+)"?/i.exec(cd);if(m2&&m2[1])name=m2[1]}
  return name;
}
async function downloadDocx(container){
  var tpl=currentTemplate();
  if(!tpl){TV.toast('请先选择模板','warn');return}
  pullValues(container);
  var btn=$('#dtRenderBtn',container);
  if(btn){btn.disabled=true;btn.textContent='正在生成…'}
  try{
    var res=await fetch('/api/templates/'+tpl.id+'/render',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({values:dt.values,strict:true})});
    if(!res.ok){var msg='生成失败';try{var j=await res.json();msg=(j&&(j.error||j.message))||msg}catch(e){}throw new Error(msg)}
    var bin=await res['bl'+'ob']();
    var url=URL.createObjectURL(bin);var name=fileFromResponse(res);
    var a=document.createElement('a');a.href=url;a.download=name;a.style.display='none';document.body.appendChild(a);a.click();
    setTimeout(function(){if(a.parentNode)a.parentNode.removeChild(a);try{URL.revokeObjectURL(url)}catch(e){}},800);
    TV.toast('Word 文档已开始下载','ok');
  }catch(e){TV.toast(e.message||'生成失败','err')}
  if(btn){btn.disabled=false;btn.textContent='下载 .docx'}
}
async function syncDraft(container){
  var tpl=currentTemplate();
  if(!tpl){TV.toast('请先选择模板','warn');return}
  pullValues(container);
  var btn=$('#dtSyncBtn',container);
  if(btn){btn.disabled=true;btn.textContent='正在校验…'}
  try{
    var res=await TV.api('POST','/api/templates/'+tpl.id+'/sync-draft',{values:dt.values});
    dt.lint=res&&res.lint?res.lint:null;
    if(res&&res.skipped){TV.toast((dt.lint&&dt.lint.ok)?'草稿已存在，已跳过重复生成':'草稿已跳过（重复），且存在合规提醒，请按下方提示修正','warn')}
    else if(dt.lint&&dt.lint.ok){TV.toast('合规核验通过，已同步到待确认草稿箱','ok')}
    else{TV.toast('草稿已生成并入待确认箱，但存在合规提醒，请核对修正后再确认','warn')}
  }catch(e){TV.toast(e.message||'同步草稿失败','err')}
  if(btn){btn.disabled=!canSync();btn.textContent='合规自检并同步草稿'}
  renderAll(container);
}
function openPanel(container,dept){
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--border)">'
    +'<span style="color:var(--primary)">'+icon('edit','起')+'</span><b>模板与合同起草</b>'
    +'<span class="tv-muted">'+(canDl()?'管理 .docx 模板（{变量名} 占位），一句话起草并补全变量后下载 Word 或转待确认草稿':'管理 .docx 模板（{变量名} 占位），一句话起草并补全变量后转待确认草稿（下载 Word 需管理员开通下载权限）')+'</span>'
    +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost" id="dtRefresh">刷新</button></div>'
    +'<div style="margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--border)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon('file','模')+'</span><b>模板管理</b><span class="tv-muted" id="dtInfo"></span></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<input class="tv-input" id="dtName" placeholder="模板名称（默认取文件名）" style="max-width:220px">'
    +'<input class="tv-input" id="dtCat" placeholder="分类（如 施工合同）" style="max-width:170px">'
    +'<input type="file" class="tv-input" id="dtFile" accept=".docx">'
    +'<button type="button" class="tv-btn tv-btn-primary" id="dtUpload"'+(canManage()?'':' disabled')+'>上传模板</button></div>'
    +'<div id="dtTplList" class="tv-list"></div></div>'
    +'<div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon('edit','起')+'</span><b>合同起草</b></div>'
    +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">选择模板</span><select class="tv-select" id="dtTplSelect"></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">合同要点描述</span><textarea class="tv-textarea" id="dtPrompt" rows="3" placeholder="例如：为某某公司起草一份装修施工合同，总价 50 万元，分 3 期付款">'+esc(dt.prompt||'')+'</textarea></label></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">'
    +'<button type="button" class="tv-btn tv-btn-primary" id="dtDraftBtn">生成草稿</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="dtSyncBtn"'+(canSync()?'':' disabled')+'>合规自检并同步草稿</button>'
    +(canDl()?'<button type="button" class="tv-btn tv-btn-ghost" id="dtRenderBtn">下载 .docx</button>':'')+'</div>'
    +'<div id="dtQuestions" style="margin-top:8px"></div>'
    +'<div id="dtVarsBox" style="margin-top:8px"></div>'
    +'<div id="dtLintBox" style="margin-top:8px"></div></div></div>';
  var up=$('#dtUpload',container);if(up)up.onclick=function(){uploadTemplate(container,dept)};
  var rf=$('#dtRefresh',container);if(rf)rf.onclick=function(){loadTemplates(container,dept)};
  var sel=$('#dtTplSelect',container);
  if(sel)sel.onchange=function(){dt.selectedId=Number(sel.value||0);dt.values={};dt.missing=[];dt.questions=[];dt.lint=null;renderAll(container)};
  var dr=$('#dtDraftBtn',container);if(dr)dr.onclick=function(){runDraft(container,dept)};
  var sy=$('#dtSyncBtn',container);if(sy)sy.onclick=function(){syncDraft(container)};
  var re=$('#dtRenderBtn',container);if(re)re.onclick=function(){downloadDocx(container)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var pick=t.closest('[data-dt-pick]');
    if(pick){dt.selectedId=Number(pick.getAttribute('data-dt-pick'));dt.values={};dt.missing=[];dt.questions=[];dt.lint=null;renderAll(container);return}
    var del=t.closest('[data-dt-del]');
    if(del){
      var id=Number(del.getAttribute('data-dt-del'));
      TV.confirmDialog('删除模板','删除后使用该模板的起草功能将不可用，确定删除吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/templates/'+id).then(function(){
          if(Number(dt.selectedId)===id){dt.selectedId=0;dt.values={};dt.missing=[];dt.lint=null}
          TV.toast('模板已删除','ok');loadTemplates(container,dept);
        }).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
  var promptEl=$('#dtPrompt',container);
  if(promptEl)promptEl.oninput=function(){dt.prompt=String(promptEl.value||'')};
  loadTemplates(container,dept);
}
TV.deptDrafter={panel:function(_kind,container,dept){openPanel(container,dept)}};
})();
`
