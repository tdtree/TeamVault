/**
 * 部门资料看板附：多标签自动归类、待分标签人工确认弹窗（支持多选、新建标签、归入其他杂类）与文件关联抽屉。
 * 暴露 TV.fileTagsModal / TV.openFileRelations。
 */
export const deptBoardTagsJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
var tagCache=[];

function ensureTags(){
  return TV.api('GET','/api/tags').then(function(res){
    tagCache=(res&&Array.isArray(res.tags))?res.tags:[];
    return res||{tags:[],pendingCount:0};
  });
}
function closeTagsOverlay(){
  var old=$('#tv-tags-overlay');
  if(old&&old.parentNode)old.parentNode.removeChild(old);
}
function mountTagsOverlay(title,html){
  closeTagsOverlay();
  var ov=document.createElement('div');
  ov.id='tv-tags-overlay';
  ov.style.cssText='position:fixed;inset:0;z-index:96;display:flex;align-items:center;justify-content:center;padding:12px';
  ov.innerHTML='<div class="tv-modal-mask" data-tg-close="1" style="position:fixed;inset:0"></div>'
    +'<div class="tv-modal" role="dialog" aria-modal="true" style="position:relative;z-index:1;margin:0;width:min(540px,94vw);max-height:86vh;display:flex;flex-direction:column">'
    +'<div class="tv-modal-head"><div class="tv-modal-title">'+esc(title||'标签')+'</div>'
    +'<button type="button" class="tv-btn tv-btn-ghost" data-tg-close="1" aria-label="关闭">×</button></div>'
    +'<div class="tv-modal-body">'+(html||'')+'</div></div>';
  document.body.appendChild(ov);
  $$('[data-tg-close]',ov).forEach(function(b){b.onclick=closeTagsOverlay});
  return ov.querySelector('.tv-modal-body');
}
function openTagPicker(item,onDone){
  ensureTags().then(function(){
    var cur={};
    (item.tags||[]).forEach(function(t){cur[t.code]=1});
    var checks=tagCache.map(function(t){
      var label=t.kind==='misc'?(t.name+'（杂类）'):(t.kind==='custom'?(t.name+'（自定义）'):t.name);
      return '<label class="tv-check" style="padding:4px 8px;border:1px solid var(--border);border-radius:6px">'
        +'<input type="checkbox" data-ft-chk="'+esc(t.code)+'"'+(cur[t.code]?' checked':'')+'>'+esc(label)+'</label>';
    }).join('');
    var html='<div class="tv-grid" style="display:grid;gap:8px">'
      +'<div class="tv-muted">同一份文件可同时勾选多个标签（仅建立虚拟标签索引，不复制源文件）。若拿不准可放「其他杂类」或下方新建标签。</div>'
      +'<div style="display:flex;gap:6px;flex-wrap:wrap;max-height:240px;overflow:auto">'+checks+'</div>'
      +'<div class="tv-row" style="gap:6px;border-top:1px solid var(--border);padding-top:8px">'
      +'<input class="tv-input" id="ftNewTag" placeholder="需要新标签？输入名称如 竣工备案 / 环保评估" style="flex:1">'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ftNewTagBtn">+ 新建标签</button></div>'
      +'<div class="tv-row" style="justify-content:flex-end;gap:8px">'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ftCancelBtn">取消</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="ftMiscBtn">放入其他杂类</button>'
      +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="ftSaveBtn">保存标签</button></div></div>';
    var c=mountTagsOverlay('多标签归类 · '+(item.title||'文件'),html);if(!c)return;
    var ref=item.sourceRef||(item.docId?('doc:'+item.docId):'');
    var spaceId=item.spaceId||null;
    if(!spaceId&&ref){
      var m=/^nas:(\d+):/.exec(String(ref));
      if(m)spaceId=Number(m[1]);
    }
    function commit(codes){
      TV.api('PUT','/api/files/tags',{sourceRef:ref,title:item.title||'',spaceId:spaceId,departmentId:item.departmentId||null,tagCodes:codes}).then(function(){
        closeTagsOverlay();TV.toast('标签已更新','ok');if(typeof onDone==='function')onDone();
      }).catch(function(e){TV.toast(e.message||'保存标签失败','err')});
    }
    var cb=$('#ftCancelBtn',c);if(cb)cb.onclick=closeTagsOverlay;
    var nb=$('#ftNewTagBtn',c);
    if(nb)nb.onclick=function(){
      var name=String(($('#ftNewTag',c)||{}).value||'').trim();
      if(!name){TV.toast('请输入标签名称','warn');return}
      nb.disabled=true;
      TV.api('POST','/api/tags',{name:name}).then(function(tag){
        TV.toast('已新建标签：'+tag.name,'ok');
        item.tags=(item.tags||[]).concat([{code:tag.code,name:tag.name}]);
        openTagPicker(item,onDone);
      }).catch(function(e){nb.disabled=false;TV.toast(e.message||'新建失败','err')});
    };
    var mb=$('#ftMiscBtn',c);if(mb)mb.onclick=function(){commit(['other_misc'])};
    var sb=$('#ftSaveBtn',c);if(sb)sb.onclick=function(){
      var picked=$$('[data-ft-chk]',c).filter(function(el){return el.checked}).map(function(el){return el.getAttribute('data-ft-chk')});
      commit(picked);
    };
  }).catch(function(e){TV.toast(e.message||'加载标签失败','err')});
}
function openFileRelations(sourceRef,title){
  var c=mountTagsOverlay('文件关联与标签 · '+(title||'原件'),'<p class="tv-muted">正在查询关联记录…</p>');if(!c)return;
  TV.api('GET','/api/files/relations?source_ref='+encodeURIComponent(sourceRef)).then(function(res){
    var tags=(res&&res.tags)||[],rels=(res&&res.relations)||[];
    var tagHtml=tags.length?tags.map(function(t){return '<span class="tv-badge blue">'+esc(t.name)+'</span>'}).join(' ')
      :'<span class="tv-badge amber">待确认归类</span>';
    var relHtml=rels.length?rels.map(function(r){
      return '<div class="tv-row" style="padding:6px 0;border-bottom:1px solid var(--border);gap:8px">'
        +'<span class="tv-badge">'+esc(r.typeLabel)+'</span><b>'+esc(r.title)+'</b>'
        +'<span class="tv-muted" style="flex:1">'+esc(r.subtitle||'')+'</span>'
        +'<a class="tv-btn tv-btn-ghost tv-btn-sm" href="'+esc(r.route||'#/')+'" data-rel-go="1">前往</a></div>';
    }).join(''):'<p class="tv-muted">暂未发现被合同、发票、证照或设计记录引用的关联项。</p>';
    c.innerHTML='<div class="tv-grid" style="display:grid;gap:10px">'
      +'<div class="tv-card" style="background:var(--surface-2);padding:8px 10px"><div class="tv-row" style="gap:6px;flex-wrap:wrap">'
      +'<b style="margin-right:4px">所属标签：</b>'+tagHtml
      +'<span style="flex:1"></span><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="relEditTag">调整标签</button></div></div>'
      +'<div><b style="display:block;margin-bottom:4px">关联业务记录（'+rels.length+'）</b>'+relHtml+'</div></div>';
    $$('[data-rel-go]',c).forEach(function(a){a.onclick=closeTagsOverlay});
    var eb=$('#relEditTag',c);
    if(eb)eb.onclick=function(){openTagPicker({sourceRef:sourceRef,title:title,tags:tags},function(){openFileRelations(sourceRef,title)})};
  }).catch(function(e){c.innerHTML='<p class="tv-error">'+esc(e.message||'读取关联失败')+'</p>'});
}
TV.fileTagsModal=openTagPicker;
TV.openFileRelations=openFileRelations;
})();
`
