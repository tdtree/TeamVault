/**
 * 资料与知识库顶部总览条 + 文档深链直达与跨 Tab 切片检视。
 * 与 kb.ts 拼进同一个闭包，复用 esc/$/TV/kbState。
 */
export const kbOverviewJs = String.raw`
function kbPickNum(obj, keys){
  if(!obj)return 0;
  for(var i=0;i<keys.length;i++){
    var v=obj[keys[i]];
    if(v!==undefined&&v!==null&&v!==''&&!isNaN(Number(v)))return Number(v);
  }
  return 0;
}
function kbRenderOverview(d){
  var box=$('#kbOverviewBar');if(!box)return;
  if(!d){box.innerHTML='';return}
  var sp=d.spaces||{};
  var spEn=kbPickNum(sp,['enabled','active'])||kbPickNum(d,['enabledSpaces','spaces_enabled']);
  var spTot=kbPickNum(sp,['total','count'])||kbPickNum(d,['totalSpaces','spaces_total']);
  var fl=d.files||{};
  var fTot=kbPickNum(fl,['total','count'])||kbPickNum(d,['totalFiles','files_total']);
  var fL3=kbPickNum(fl,['l3','full_rag','fullRag'])||kbPickNum(d,['l3Count','full_rag_count']);
  var fL2=kbPickNum(fl,['l2','text_only','textOnly'])||kbPickNum(d,['l2Count','text_only_count']);
  var fL1=kbPickNum(fl,['l1','meta_only','metaOnly'])||kbPickNum(d,['l1Count','meta_only_count']);
  var fPend=kbPickNum(fl,['pending','queued'])||kbPickNum(d,['pendingFiles','pending_count']);
  var fIssues=kbPickNum(fl,['issues','need_action'])||kbPickNum(d,['issues','issuesCount']);
  var fErrs=kbPickNum(fl,['errors','failed','error'])||kbPickNum(d,['errors','errorCount']);
  var fOos=kbPickNum(fl,['outOfScope','out_of_scope','cleanup'])||kbPickNum(d,['outOfScope','cleanupCount']);
  var dc=d.docs||d.documents||{};
  var ck=d.chunks||{};
  var dTot=dc.active!==undefined?Number(dc.active):kbPickNum(dc,['total','enabled','count'])||kbPickNum(d,['activeDocs','totalDocs']);
  var dChunks=ck.total!==undefined?Number(ck.total):(kbPickNum(dc,['chunks','chunkCount','chunk_count'])||kbPickNum(d,['totalChunks']));
  var ckEmb=ck.embedded!==undefined?Number(ck.embedded):kbPickNum(dc,['embedded','vectorized']);
  var vecPct=dChunks>0&&ck.embedded!==undefined?Math.round(ckEmb*100/dChunks)
    :(dc.vectorCoveragePct!==undefined?Number(dc.vectorCoveragePct):0);
  if(!isFinite(vecPct)||vecPct<0)vecPct=0;
  var html='<div class="tv-card" style="padding:8px 12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:12.5px;background:var(--surface-2)">'
    +'<span>启用空间 <b class="tv-num">'+spEn+'/'+spTot+'</b></span>'
    +'<span class="tv-muted">·</span>'
    +'<span>纳管文件 <b class="tv-num">'+fTot+'</b>（L3 深度问答 <b class="tv-num">'+fL3+'</b> · L2 全文 <b class="tv-num">'+fL2+'</b> · L1 仅文件 <b class="tv-num">'+fL1+'</b> · 待同步 <b class="tv-num">'+fPend+'</b>）</span>'
    +'<span class="tv-muted">·</span>'
    +'<span>生效知识文档 <b class="tv-num">'+dTot+'</b> 篇（知识点切片 <b class="tv-num">'+dChunks+'</b> 块 · 向量覆盖率 <b class="tv-num">'+Math.round(vecPct)+'%</b>）</span>'
    +'<span style="flex:1"></span>';
  if(fIssues>0){
    html+='<button type="button" class="tv-badge amber" id="kbOvIssues" style="border:none;cursor:pointer">待人工处理 '+fIssues+'</button>';
  }
  if(fErrs>0){
    html+='<button type="button" class="tv-badge red" id="kbOvErrors" style="border:none;cursor:pointer">解析异常 '+fErrs+'</button>';
  }
  if(fOos>0){
    html+='<button type="button" class="tv-badge amber" id="kbOvCleanup" style="border:none;cursor:pointer">待清理旧索引 '+fOos+'</button>';
  }
  html+='</div>';
  box.innerHTML=html;
  var ib=$('#kbOvIssues',box);
  if(ib)ib.onclick=function(){
    if(TV.openIssuesBatchModal){
      TV.openIssuesBatchModal(function(){kbLoadOverview();kbLoadSpaces()});
    }
  };
  var eb=$('#kbOvErrors',box);
  if(eb)eb.onclick=function(){
    if(TV.openIssuesBatchModal){
      TV.openIssuesBatchModal(function(){kbLoadOverview();kbLoadSpaces()},'error');
    }
  };
  var cb=$('#kbOvCleanup',box);
  if(cb)cb.onclick=function(){
    if(TV.ragCleanupModal)TV.ragCleanupModal();
  };
}
async function kbLoadOverview(){
  var box=$('#kbOverviewBar');if(!box)return;
  try{
    var d=await TV.api('GET','/api/kb/overview');
    kbRenderOverview(d);
  }catch(e){
    box.innerHTML='';
  }
}
function kbInspectDoc(docId){
  var id=Number(docId||0);
  if(!id)return;
  kbState.docSourceFilter='';
  kbState.docDeptFilter='';
  kbState.docCatFilter='';
  kbState.docSearch='';
  kbState.tab='docs';
  kbSwitchTab('docs');
  var sf=$('#kbDocSrcFilter');if(sf)sf.value='';
  var df=$('#kbDocDeptFilter');if(df)df.value='';
  var cf=$('#kbDocCatFilter');if(cf)cf.value='';
  var qf=$('#kbDocSearch');if(qf)qf.value='';
  kbState.activeId=id;
  kbLoadDocs().then(function(){kbDocOpen(id)});
}
function kbCheckDeepLink(){
  var q=(TV.state&&TV.state.query)||{};
  var docVal=q.doc;
  if(!docVal)return false;
  var id=Number(docVal);
  delete q.doc;
  try{
    if(typeof history!=='undefined'&&history.replaceState&&String(location.hash||'').indexOf('doc=')>=0){
      history.replaceState(null,'','#/kb');
    }
  }catch(e){}
  if(id>0){kbInspectDoc(id);return true}
  return false;
}
`
