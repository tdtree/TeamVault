/**
 * 部门板块附：企业证照归属关系档案与白话文引导分类弹窗。
 * 与 dept-certs.ts 协同，暴露 TV.deptCertsGuide。
 */
export const deptCertsGuideJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
var REL_OPTS=[['self','本公司'],['branch','分公司'],['subcontractor','分包商'],['partner','合作单位'],['client','客户'],['unknown','待确认']];
var REL_LABEL={self:'本公司',branch:'分公司',subcontractor:'分包商',partner:'合作单位',client:'客户',unknown:'待确认'};
var REL_BADGE={self:'green',branch:'blue',subcontractor:'amber',partner:'blue',client:'',unknown:'red'};
var SRC_LABEL={auto:'自动',manual:'手动',guidance:'白话引导'};

function relBadge(rel){
  var k=String(rel||'unknown');
  return '<span class="tv-badge '+(REL_BADGE[k]||'')+'">'+esc(REL_LABEL[k]||'待确认')+'</span>';
}
function relOptsHtml(cur,includeAuto){
  var h=includeAuto?'<option value="">自动判断</option>':'';
  return h+REL_OPTS.map(function(o){return '<option value="'+o[0]+'"'+(String(cur||'')===o[0]?' selected':'')+'>'+esc(o[1])+'</option>'}).join('');
}
function collectUncertainHints(certs){
  var seen={},out=[];
  (certs||[]).forEach(function(c){
    if(Number(c.needs_review)!==1&&c.entity_relation!=='unknown')return;
    var h=String(c.holder_entity||'').trim();
    if(h&&!seen[h]){seen[h]=1;out.push(h)}
  });
  return out;
}
function openGuideModal(opts){
  var o=opts||{};
  var hints=collectUncertainHints(o.certs||[]);
  var hintHtml=hints.length
    ?('<div class="tv-card" style="background:var(--surface-2);padding:8px 10px">'
      +'<div class="tv-muted" style="margin-bottom:4px">以下单位尚未确定与本公司的关系，可直接用一句话说明：</div>'
      +'<div class="tv-row" style="gap:5px;flex-wrap:wrap">'+hints.map(function(n){return '<span class="tv-badge red">'+esc(n)+'</span>'}).join('')+'</div></div>')
    :'';
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
    +hintHtml
    +'<label class="tv-model-row"><span class="tv-muted">用白话文告诉系统这些单位是什么关系（保存后永久记住并自动批量归类）</span>'
    +'<textarea class="tv-input" id="cgText" rows="3" placeholder="例如：正邦建业是我们总公司，中凡和兴发是合作投标单位，中欧是分包商"></textarea></label>'
    +'<div class="tv-row" style="gap:8px;flex-wrap:wrap">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="cgPreviewBtn">先预览理解结果</button>'
    +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="cgApplyBtn">确认并批量归类</button>'
    +'<span class="tv-muted" id="cgModeHint"></span></div>'
    +'<div id="cgPreviewBox"></div></div>';
  var body=TV.modal('白话引导归类（公司 / 分包 / 合作单位）',html);
  if(!body)return;
  var parsedRules=[];
  function renderPreview(rules,mode){
    parsedRules=Array.isArray(rules)?rules:[];
    var hint=$('#cgModeHint',body);
    if(hint)hint.textContent=mode==='llm'?'已由智能模型理解':(mode==='offline'?'已由本地中文规则解析':'');
    var box=$('#cgPreviewBox',body);if(!box)return;
    if(!parsedRules.length){box.innerHTML='<p class="tv-muted">暂未识别出明确的单位与关系，请写成「XX是本公司，YY是分包商，ZZ是合作单位」。</p>';return}
    var rows=parsedRules.map(function(r,idx){
      return '<tr><td><b>'+esc(r.entity_name||'')+'</b></td>'
        +'<td><select class="tv-select" data-cg-rel="'+idx+'">'+relOptsHtml(r.relation,false)+'</select></td>'
        +'<td class="tv-muted">'+esc(r.reason||'-')+'</td></tr>';
    }).join('');
    box.innerHTML='<table class="tv-table tv-table-dense"><thead><tr><th>单位名称</th><th>归属关系（可微调）</th><th>判断依据</th></tr></thead><tbody>'+rows+'</tbody></table>';
  }
  function currentRules(){
    if(!parsedRules.length)return [];
    return parsedRules.map(function(r,idx){
      var sel=body.querySelector('[data-cg-rel="'+idx+'"]');
      return {entity_name:r.entity_name,relation:sel?sel.value:r.relation,reason:r.reason||''};
    });
  }
  var pv=$('#cgPreviewBtn',body);
  if(pv)pv.onclick=async function(){
    var txt=String(($('#cgText',body)||{}).value||'').trim();
    if(!txt){TV.toast('请先输入一句白话说明','warn');return}
    pv.disabled=true;
    try{
      var res=await TV.api('POST','/api/company-certs/guide',{text:txt,apply:false});
      renderPreview(res&&res.rules,res&&res.mode);
    }catch(e){TV.toast(e.message||'解析失败','err')}
    pv.disabled=false;
  };
  var ap=$('#cgApplyBtn',body);
  if(ap)ap.onclick=async function(){
    var txt=String(($('#cgText',body)||{}).value||'').trim();
    var rules=currentRules();
    if(!txt&&!rules.length){TV.toast('请先输入一句白话说明','warn');return}
    ap.disabled=true;
    try{
      var payload=rules.length?{text:txt,rules:rules,apply:true}:{text:txt,apply:true};
      var res=await TV.api('POST','/api/company-certs/guide',payload);
      if(!res||!res.rules||!res.rules.length){
        TV.toast((res&&res.message)||'未能识别出单位关系，请换个说法再试','warn');
        ap.disabled=false;return;
      }
      TV.closeModal();
      TV.toast('已记住 '+Number((res.savedProfiles||[]).length)+' 条规则，批量更新 '+Number(res.updatedCerts||0)+' 条证照','ok');
      if(typeof o.onDone==='function')o.onDone();
    }catch(e){ap.disabled=false;TV.toast(e.message||'保存失败','err')}
  };
}
function openProfileModal(onDone){
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
    +'<label class="tv-model-row"><span class="tv-muted">单位名称（支持简称或全称）</span><input class="tv-input" id="epName" placeholder="如 中凡 / 正邦建业"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">归属关系</span><select class="tv-select" id="epRel">'+relOptsHtml('partner',false)+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注 / 引导说明</span><input class="tv-input" id="epNote" placeholder="可选"></label>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="epSave">保存并重分类证照</button></div>';
  var body=TV.modal('新增单位关系规则',html);if(!body)return;
  var btn=$('#epSave',body);if(!btn)return;
  btn.onclick=function(){
    var name=String(($('#epName',body)||{}).value||'').trim();
    var rel=String(($('#epRel',body)||{}).value||'unknown');
    var note=String(($('#epNote',body)||{}).value||'').trim();
    if(!name){TV.toast('请填写单位名称','warn');return}
    btn.disabled=true;
    TV.api('POST','/api/entity-profiles',{entity_name:name,relation:rel,guidance_text:note,source:'manual',reclassify:true}).then(function(res){
      var u=res&&res.reclassify?Number(res.reclassify.updated||0):0;
      TV.closeModal();TV.toast('规则已保存，更新 '+u+' 条证照','ok');
      if(typeof onDone==='function')onDone();
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function profilesTableHtml(rows,canEdit){
  var h='<table class="tv-table tv-table-dense"><thead><tr><th class="tv-sticky-col">单位名称</th><th>关系分类</th><th>来源</th><th>说明 / 引导原文</th><th>更新人</th>'+(canEdit?'<th>操作</th>':'')+'</tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="'+(canEdit?6:5)+'" class="tv-muted" style="text-align:center;padding:18px">暂无单位关系档案。点「白话引导归类」即可让系统永久记住哪些是本公司、分包商或合作单位。</td></tr></tbody></table>';
  rows.forEach(function(r){
    h+='<tr><td class="tv-sticky-col"><b>'+esc(r.entity_name||'')+'</b></td>'
      +'<td>'+relBadge(r.relation)+'</td>'
      +'<td><span class="tv-badge">'+esc(SRC_LABEL[r.source]||'手动')+'</span></td>'
      +'<td class="tv-muted" style="max-width:340px">'+esc(r.guidance_text||'-')+'</td>'
      +'<td class="tv-muted">'+esc(r.updated_by||'-')+'</td>'
      +(canEdit?'<td><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ep-del="'+esc(r.id)+'">删除</button></td>':'')+'</tr>';
  });
  return h+'</tbody></table>';
}
TV.deptCertsGuide={
  REL_OPTS:REL_OPTS,
  REL_LABEL:REL_LABEL,
  relBadge:relBadge,
  relOptsHtml:relOptsHtml,
  openGuideModal:openGuideModal,
  openProfileModal:openProfileModal,
  profilesTableHtml:profilesTableHtml
};
})();
`
