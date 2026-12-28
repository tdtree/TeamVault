/**
 * 资料视图附：NAS 挂载空间「文件治理清单」面板（关键词/状态/级别筛选 + 多选批量改级 + 预览/查看切片/标签）。
 * 与 kb.ts 拼进同一个闭包。
 */
export const kbSpaceFilesJs = String.raw`
var kbFileSearchTimers={};
function kbFileStateOf(spaceId){
  var cur=kbState.files[spaceId];
  if(!cur){
    cur={status:'',level:'',q:'',offset:0,limit:20,total:0,items:[],selected:{},open:false};
    kbState.files[spaceId]=cur;
  }
  if(!cur.selected)cur.selected={};
  if(cur.level===undefined)cur.level='';
  if(cur.q===undefined)cur.q='';
  return cur;
}
function kbFileSelectedIds(st){
  var map=(st&&st.selected)||{};
  return Object.keys(map).filter(function(k){return map[k]}).map(Number).filter(Boolean);
}
function kbFileUpdateBatchBar(spaceId){
  var box=$('[data-sp-files-box="'+spaceId+'"]');if(!box)return;
  var st=kbFileStateOf(spaceId);
  var ids=kbFileSelectedIds(st);
  var cnt=box.querySelector('[data-file-selcnt="'+spaceId+'"]');
  if(cnt)cnt.textContent='已选 '+ids.length+' 项';
  var all=box.querySelector('[data-file-selall="'+spaceId+'"]');
  if(all)all.checked=st.items.length>0&&st.items.every(function(f){return Boolean(st.selected[f.id])});
}
function kbFileRowHtml(spaceId,f){
  var st=f.status||'';
  var cls=st==='indexed'?'green':(st==='error'?'red':(st==='skipped'?'blue':'amber'));
  var manage=can('is_admin')||can('can_manage_kb');
  var selSt=kbFileStateOf(spaceId);
  var checked=Boolean(selSt.selected[f.id]);
  var rel=String(f.rel_path||'');
  var ref='nas:'+spaceId+':'+rel;
  var effLv=String(f.effective_index_level||f.index_level||'meta_only');
  var pstat=String(f.parse_status||st);
  var ovr=f.index_level_override||null;
  var oosDays=f.cleanup_days_left;
  var badge=TV.indexLevelBadge?TV.indexLevelBadge(effLv,pstat,ovr,{oosDaysLeft:oosDays}):esc(effLv);
  var lvlCell=manage
    ? '<span data-sf-lvl="'+esc(f.id)+'" data-sf-space="'+esc(spaceId)+'" style="display:inline-flex">'+badge+'</span>'
    : '<span style="display:inline-flex">'+badge+'</span>';
  var note=String(f.error_msg||'');
  if(Number(f[OCR+'_pages_used']))note+=(note?' · ':'')+'已识字 '+Number(f[OCR+'_pages_used'])+' 页';
  if(oosDays!==undefined&&oosDays!==null&&oosDays!=='')note+=(note?' · ':'')+'宽限期剩 '+Number(oosDays)+' 天';
  var chunks=Number(f.chunk_count||0);
  var html='<tr>';
  if(manage)html+='<td><input type="checkbox" data-file-chk="'+esc(f.id)+'" data-file-space="'+esc(spaceId)+'"'+(checked?' checked':'')+'></td>';
  html+='<td style="max-width:300px;word-break:break-all">'
    +'<a href="javascript:void(0)" data-sf-pv="'+esc(ref)+'" data-sf-pt="'+esc(rel)+'">'+esc(kbRelPath(rel))+'</a></td>';
  html+='<td style="white-space:nowrap">'+lvlCell+'</td>';
  html+='<td><span class="tv-badge '+cls+'">'+esc(FILE_STATUS_LABEL[st]||st||'未知')+'</span>'
    +(note?'<div class="tv-muted" style="font-size:11.5px;margin-top:2px">'+esc(note)+'</div>':'')+'</td>';
  html+='<td class="num">'+chunks+'</td>';
  html+='<td style="white-space:nowrap;display:flex;gap:4px;flex-wrap:wrap">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-pv="'+esc(ref)+'" data-sf-pt="'+esc(rel)+'">预览</button>';
  if(Number(f.doc_id)>0){
    html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-doc="'+esc(f.doc_id)+'">查看切片</button>';
  }
  html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-tag="'+esc(ref)+'" data-sf-tt="'+esc(rel)+'" data-sf-space="'+esc(spaceId)+'">标签</button>';
  if(manage&&(st===ST_CAPPED||st==='error')){
    html+='<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-reindex="'+esc(f.id)+'" data-reindex-space="'+esc(spaceId)+'">'+(st===ST_CAPPED?'手动识字':'重新解析')+'</button>';
  }
  return html+'</td></tr>';
}
async function kbFetchFiles(spaceId){
  var box=$('[data-sp-files-box="'+spaceId+'"]');if(!box)return;
  var st=kbFileStateOf(spaceId);
  var body=box.querySelector('[data-file-body="'+spaceId+'"]');
  var manage=can('is_admin')||can('can_manage_kb');
  var cols=manage?6:5;
  var qs=['limit='+st.limit,'offset='+st.offset];
  if(st.status)qs.push('status='+encodeURIComponent(st.status));
  if(st.level)qs.push('level='+encodeURIComponent(st.level));
  if(st.q)qs.push('q='+encodeURIComponent(st.q));
  try{
    var res=await TV.api('GET','/api/spaces/'+spaceId+'/files?'+qs.join('&'));
    var items=res.files||res.items||[];
    st.items=items;st.total=Number(res.total||0);st.selected={};
    var totalEl=box.querySelector('[data-file-total="'+spaceId+'"]');
    if(totalEl)totalEl.textContent='共 '+st.total+' 个，当前显示 '+(st.total?((st.offset+1)+' - '+(st.offset+items.length)):'0');
    if(!items.length){if(body)body.innerHTML='<tr><td colspan="'+cols+'" class="tv-muted">当前筛选下没有文件</td></tr>';kbFileUpdateBatchBar(spaceId);return}
    if(body)body.innerHTML=items.map(function(f){return kbFileRowHtml(spaceId,f)}).join('');
    kbFileUpdateBatchBar(spaceId);
  }catch(e){
    if(body)body.innerHTML='<tr><td colspan="'+cols+'" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>';
  }
}
function kbRenderFiles(spaceId){
  var box=$('[data-sp-files-box="'+spaceId+'"]');if(!box)return;
  var st=kbFileStateOf(spaceId);
  if(!st.open){box.innerHTML='';return}
  var manage=can('is_admin')||can('can_manage_kb');
  var cols=manage?6:5;
  var statusOpts='<option value="">全部状态</option>';
  ['indexed',ST_ENCRYPTED,ST_CAPPED,'error','skipped'].forEach(function(v){
    statusOpts+='<option value="'+esc(v)+'"'+(st.status===v?' selected':'')+'>'+esc(FILE_STATUS_LABEL[v]||v)+'</option>';
  });
  var lvItems=[['','全部级别'],['full_rag','L3 核心问答'],['text_only','L2 全文'],['meta_only','L1 仅文件'],['overridden','手动锁定项'],['pending','排队待同步']];
  var lvOpts=lvItems.map(function(it){
    return '<option value="'+it[0]+'"'+(st.level===it[0]?' selected':'')+'>'+it[1]+'</option>';
  }).join('');
  var html='<div class="tv-card" style="margin-top:8px;padding:10px">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
    +'<b>文件清单</b>'
    +'<input class="tv-input" data-file-q="'+esc(spaceId)+'" value="'+esc(st.q||'')+'" placeholder="搜索文件名 / 路径" style="width:180px">'
    +'<select class="tv-select" data-file-status="'+esc(spaceId)+'">'+statusOpts+'</select>'
    +'<select class="tv-select" data-file-level="'+esc(spaceId)+'">'+lvOpts+'</select>'
    +'<span class="tv-muted" data-file-total="'+esc(spaceId)+'">…</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-file-close="'+esc(spaceId)+'">收起</button></div>';
  if(manage){
    html+='<div class="tv-row" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:8px;padding:6px 8px;background:var(--surface-2);border-radius:6px">'
      +'<label class="tv-row" style="gap:4px;cursor:pointer;font-size:12.5px"><input type="checkbox" data-file-selall="'+esc(spaceId)+'"><span>全选本页</span></label>'
      +'<span class="tv-muted" data-file-selcnt="'+esc(spaceId)+'" style="font-size:12.5px">已选 0 项</span>'
      +'<span style="flex:1"></span>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-batch="full_rag" data-sf-space="'+esc(spaceId)+'">设为 L3</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-batch="text_only" data-sf-space="'+esc(spaceId)+'">设为 L2</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-batch="meta_only" data-sf-space="'+esc(spaceId)+'">设为 L1</button>'
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sf-batch="reset" data-sf-space="'+esc(spaceId)+'">恢复默认</button></div>';
  }
  html+='<div style="overflow-x:auto;margin-top:6px"><table class="tv-table"><thead><tr>'
    +(manage?'<th style="width:28px"></th>':'')
    +'<th>文件相对路径</th><th>级别</th><th>状态与说明</th><th class="num">切片</th><th>操作</th></tr></thead>'
    +'<tbody data-file-body="'+esc(spaceId)+'"><tr><td colspan="'+cols+'" class="tv-muted">正在加载…</td></tr></tbody></table></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;margin-top:6px">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-file-page="prev" data-file-space="'+esc(spaceId)+'">上一页</button>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-file-page="next" data-file-space="'+esc(spaceId)+'">下一页</button></div></div>';
  box.innerHTML=html;
  kbFetchFiles(spaceId);
}
function kbRunBatchLevel(spaceId,action,btn){
  var st=kbFileStateOf(spaceId);
  var ids=kbFileSelectedIds(st);
  if(!ids.length){TV.toast('请先勾选至少 1 个文件','warn');return}
  var lv=action==='reset'?null:action;
  if(btn)btn.disabled=true;
  TV.api('POST','/api/spaces/'+spaceId+'/files/batch-level',{fileIds:ids,level:lv}).then(function(r){
    if(btn)btn.disabled=false;
    var n=Number((r&&(r.updated||r.affected))||ids.length);
    TV.toast('已批量调整 '+n+' 个文件的索引级别','ok');
    kbFetchFiles(spaceId);kbLoadSpaces();
    if(typeof kbLoadOverview==='function')kbLoadOverview();
  }).catch(function(e){
    if(btn)btn.disabled=false;
    TV.toast((e&&e.message)||'批量改级失败','err');
  });
}
function kbSpaceFilesClick(ev){
  var t=ev.target;if(!t||!t.closest)return false;
  var pv=t.closest('[data-sf-pv]');
  if(pv&&TV.previewFile){
    ev.preventDefault();
    TV.previewFile(pv.getAttribute('data-sf-pv'),pv.getAttribute('data-sf-pt')||'原件预览');
    return true;
  }
  var dc=t.closest('[data-sf-doc]');
  if(dc&&typeof kbInspectDoc==='function'){kbInspectDoc(Number(dc.getAttribute('data-sf-doc')));return true}
  var tg=t.closest('[data-sf-tag]');
  if(tg&&TV.fileTagsModal){
    var tsid=Number(tg.getAttribute('data-sf-space')||0);
    TV.fileTagsModal({sourceRef:tg.getAttribute('data-sf-tag'),title:tg.getAttribute('data-sf-tt'),spaceId:tsid},function(){kbFetchFiles(tsid)});
    return true;
  }
  var lv=t.closest('[data-sf-lvl]');
  if(lv&&TV.openFileLevelModal){
    var lsid=Number(lv.getAttribute('data-sf-space')||0);
    var lfid=Number(lv.getAttribute('data-sf-lvl')||0);
    var st=kbFileStateOf(lsid);
    var row=(st.items||[]).filter(function(x){return Number(x.id)===lfid})[0];
    if(row){
      TV.openFileLevelModal({
        spaceId:lsid,fileId:lfid,name:String(row.rel_path||''),
        level:String(row.effective_index_level||row.index_level||'meta_only'),
        parseStatus:String(row.parse_status||row.status||''),override:row.index_level_override||'',
        onDone:function(){kbFetchFiles(lsid);kbLoadSpaces();if(typeof kbLoadOverview==='function')kbLoadOverview()}
      });
    }
    return true;
  }
  var bt=t.closest('[data-sf-batch]');
  if(bt){kbRunBatchLevel(Number(bt.getAttribute('data-sf-space')),bt.getAttribute('data-sf-batch'),bt);return true}
  return false;
}
function kbSpaceFilesChange(ev){
  var t=ev.target;if(!t||!t.closest)return false;
  var lvSel=t.closest('[data-file-level]');
  if(lvSel){
    var sid=Number(lvSel.getAttribute('data-file-level'));
    var s=kbFileStateOf(sid);s.level=lvSel.value;s.offset=0;kbFetchFiles(sid);return true;
  }
  var all=t.closest('[data-file-selall]');
  if(all){
    var asid=Number(all.getAttribute('data-file-selall'));
    var as=kbFileStateOf(asid);
    as.items.forEach(function(f){as.selected[f.id]=Boolean(all.checked)});
    var box=$('[data-sp-files-box="'+asid+'"]');
    if(box)$$('.tv-table [data-file-chk]',box).forEach(function(c){c.checked=Boolean(all.checked)});
    kbFileUpdateBatchBar(asid);return true;
  }
  var chk=t.closest('[data-file-chk]');
  if(chk){
    var csid=Number(chk.getAttribute('data-file-space'));
    var cs=kbFileStateOf(csid);
    cs.selected[chk.getAttribute('data-file-chk')]=Boolean(chk.checked);
    kbFileUpdateBatchBar(csid);return true;
  }
  return false;
}
function kbSpaceFilesInput(ev){
  var t=ev.target;if(!t||!t.closest)return;
  var qEl=t.closest('[data-file-q]');if(!qEl)return;
  var sid=Number(qEl.getAttribute('data-file-q'));
  var st=kbFileStateOf(sid);st.q=String(qEl.value||'').trim();st.offset=0;
  if(kbFileSearchTimers[sid])clearTimeout(kbFileSearchTimers[sid]);
  kbFileSearchTimers[sid]=setTimeout(function(){kbFileSearchTimers[sid]=null;kbFetchFiles(sid)},240);
}
`
