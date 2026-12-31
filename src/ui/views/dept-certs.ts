/**
 * 部门板块附：证照与人员台账工作簿（本公司证照 / 外部单位证照 / 待确认归属 / 单位关系档案 / 注册人员 / 员工档案 / 证照打包）。
 * 暴露 TV.deptCerts.panel(kind, container, dept)。
 */
export const deptCertsJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function G(){return TV.deptCertsGuide||{relBadge:function(x){return esc(x||'')},relOptsHtml:function(){return ''},openGuideModal:function(){},openProfileModal:function(){},profilesTableHtml:function(){return ''}}}
function canEdit(){return Boolean(TV.can&&TV.can('can_edit_ledger'))}
function canOps(){return Boolean(TV.can&&(TV.can('can_view_finance')||TV.can('can_edit_ledger')))}
function canDl(){return Boolean(TV.canDownload?TV.canDownload():(TV.can&&(TV.can('is_admin')||TV.can('can_download'))))}
var BADGE={active:'green',renewing:'amber',probation:'amber',expired:'red',inactive:'',resigned:'',archived:''};
var ST_LABEL={active:'有效',renewing:'续期中',expired:'已过期',archived:'已归档',probation:'试用期',inactive:'停用',resigned:'离职'};
var VER_KIND={certs_internal:{t:'company_cert',pre:'cert',api:'/api/company-certs'},certs_external:{t:'company_cert',pre:'cert',api:'/api/company-certs'},certs_pending:{t:'company_cert',pre:'cert',api:'/api/company-certs'},registered_staff:{t:'registered_staff',pre:'staff',api:'/api/registered-staff'}};
var FORM_SPEC={
  company_certs:{title:'企业证照',api:'/api/company-certs',statuses:[['active','有效'],['renewing','续期中'],['expired','已过期'],['archived','已归档']],
    fields:[{k:'cert_name',l:'证照名称',req:1},{k:'cert_category',l:'类别'},{k:'cert_no',l:'证照编号'},{k:'holder_entity',l:'持有主体'},{k:'entity_relation',l:'归属关系',t:'rel'},{k:'issue_date',l:'发证日期',t:'date'},{k:'expire_date',l:'到期日',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:60},{k:'source_ref',l:'NAS 文件引用'},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]},
  registered_staff:{title:'注册人员',api:'/api/registered-staff',statuses:[['active','在职'],['renewing','续期'],['inactive','停用']],
    fields:[{k:'person_name',l:'姓名',req:1},{k:'specialty',l:'专业'},{k:'cert_no',l:'注册证书号'},{k:'reg_unit',l:'注册单位'},{k:'social_security_status',l:'社保状态'},{k:'contract_start',l:'合同开始',t:'date'},{k:'contract_end',l:'合同到期',t:'date'},{k:'continuing_edu_due',l:'继续教育到期',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:60},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]},
  employees:{title:'员工档案',api:'/api/employees',statuses:[['active','在职'],['probation','试用期'],['resigned','离职']],
    fields:[{k:'emp_name',l:'姓名',req:1},{k:'department_code',l:'部门编码'},{k:'job_title',l:'岗位'},{k:'phone',l:'电话'},{k:'hire_date',l:'入职日期',t:'date'},{k:'probation_end',l:'试用期结束',t:'date'},{k:'contract_start',l:'合同开始',t:'date'},{k:'contract_end',l:'合同到期',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:45},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]}
};
var wb={sheet:'certs_internal',q:'',hist:false,certs:[],profiles:[],staff:[],emps:[],err:''};
function isCertSheet(s){return s==='certs_internal'||s==='certs_external'||s==='certs_pending'}
function sheetKind(k){if(k==='registered_staff'||k==='employees'||k==='cert_packager')return k;return 'certs_internal'}
function certRowsForSheet(){
  var kw=wb.q.toLowerCase();
  return (wb.certs||[]).filter(function(r){
    var rel=r.entity_relation||'unknown';
    if(wb.sheet==='certs_internal'&&rel!=='self'&&rel!=='branch')return false;
    if(wb.sheet==='certs_external'&&rel!=='subcontractor'&&rel!=='partner'&&rel!=='client')return false;
    if(wb.sheet==='certs_pending'&&Number(r.needs_review)!==1&&rel!=='unknown')return false;
    if(!kw)return true;
    return ((r.cert_name||'')+' '+(r.holder_entity||'')+' '+(r.cert_no||'')+' '+(r.relation_reason||'')).toLowerCase().indexOf(kw)>=0;
  });
}
function kpiHtml(){
  var total=(wb.certs||[]).length,internal=0,external=0,pending=0;
  (wb.certs||[]).forEach(function(r){
    var rel=r.entity_relation||'unknown';
    if(rel==='self'||rel==='branch')internal++;
    else if(rel==='subcontractor'||rel==='partner'||rel==='client')external++;
    if(Number(r.needs_review)===1||rel==='unknown')pending++;
  });
  return '<span class="tv-wb-kpi"><span class="tv-muted">本公司证照</span><b style="color:var(--green)">'+internal+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">外部单位证照</span><b>'+external+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">待确认归属</span><b style="color:'+(pending?'var(--red)':'var(--muted)')+'">'+pending+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">单位关系规则</span><b>'+(wb.profiles||[]).length+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">注册人员</span><b>'+(wb.staff||[]).length+'</b></span>'
    +'<span class="tv-wb-kpi"><span class="tv-muted">证照总数</span><b>'+total+'</b></span>';
}
function certTableHtml(){
  var allPending=(wb.certs||[]).filter(function(r){return Number(r.needs_review)===1||r.entity_relation==='unknown'}).length;
  var errBar=wb.err?'<div class="tv-row" style="gap:8px;padding:7px 10px;background:var(--red-soft);border-bottom:1px solid var(--border-strong);color:var(--red)"><b>数据加载失败：</b><span>'+esc(wb.err)+'</span></div>':'';
  var banner=(wb.sheet==='certs_pending'&&allPending&&canEdit())
    ?'<div class="tv-row" style="gap:8px;padding:7px 10px;background:var(--red-soft);border-bottom:1px solid var(--border-strong);flex-wrap:wrap">'
      +'<b style="color:var(--red)">有 '+allPending+' 条证照暂未判断归属关系</b><span class="tv-muted">直接用一句话告诉系统哪些是本公司、分包商或合作单位。</span>'
      +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-ct-guide="1">白话引导归类</button></div>':'';
  var rows=TV.tableSort?TV.tableSort.sort(certRowsForSheet(),'dc_c',{name:{type:'text',get:function(r){return r.cert_name||''}},holder:{type:'text',get:function(r){return r.holder_entity||''}},rel:{type:'text',get:function(r){return r.entity_relation||''}},expire:{type:'date',get:function(r){return r.expire_date||''}},st:{type:'text',get:function(r){return ST_LABEL[r.status]||r.status||''}}},'expire','desc'):certRowsForSheet();
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th('dc_c',ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h=errBar+banner+'<table class="tv-table tv-table-dense"><thead><tr>'+th('name','证照名称','tv-sticky-col')+th('holder','持有主体')+th('rel','归属关系')+'<th>证照编号</th>'+th('expire','到期日','num','desc')+'<th>判断依据</th>'+th('st','状态')+'<th>操作</th></tr></thead><tbody>';
  if(!rows.length){
    var emptyMsg=(wb.sheet==='certs_internal'&&allPending>0&&!wb.q)
      ?'暂无已确认的本公司证照，但有 <b>'+allPending+'</b> 条证照等待确认归属。<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-cw-sh="certs_pending" style="margin-left:8px">前往待确认归属</button>'
      :'当前工作表暂无匹配记录。';
    return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">'+emptyMsg+'</td></tr></tbody></table>';
  }
  rows.forEach(function(r){
    var acts=(canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-renew="'+esc(r.id)+'">换版</button> ':'')
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-ver="'+esc(r.id)+'">版本</button> '
      +(canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-del="'+esc(r.id)+'">删除</button>':'');
    var pv=(TV.fpExt&&TV.fpExt.isPreviewableRef?TV.fpExt.isPreviewableRef(r.source_ref):/^(nas:|blob:|output:)/.test(String(r.source_ref||'').trim()))?' <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="'+esc(r.source_ref)+'" data-preview-title="'+esc(r.cert_name||'证照')+'">预览</button>':'';
    h+='<tr><td class="tv-sticky-col"><b>'+esc(r.cert_name||'-')+'</b>'+pv+'</td><td>'+esc(r.holder_entity||'-')+'</td>'
      +'<td>'+G().relBadge(r.entity_relation)+'</td><td class="tv-num">'+esc(r.cert_no||'-')+'</td><td class="num">'+esc(r.expire_date||'-')+'</td>'
      +'<td class="tv-muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+esc(r.relation_reason||'')+'">'+esc(r.relation_reason||'-')+'</td>'
      +'<td><span class="tv-badge '+(BADGE[r.status]||'')+'">'+esc(ST_LABEL[r.status]||r.status||'-')+'</span></td><td style="white-space:nowrap">'+acts+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function staffTableHtml(){
  var kw=wb.q.toLowerCase();
  var rows=(wb.staff||[]).filter(function(r){return !kw||((r.person_name||'')+' '+(r.specialty||'')+' '+(r.cert_no||'')+' '+(r.reg_unit||'')).toLowerCase().indexOf(kw)>=0});
  if(TV.tableSort)rows=TV.tableSort.sort(rows,'dc_s',{name:{type:'text',get:function(r){return r.person_name||''}},spec:{type:'text',get:function(r){return r.specialty||''}},unit:{type:'text',get:function(r){return r.reg_unit||''}},end:{type:'date',get:function(r){return r.contract_end||''}},edu:{type:'date',get:function(r){return r.continuing_edu_due||''}},st:{type:'text',get:function(r){return ST_LABEL[r.status]||r.status||''}}},'end','desc');
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th('dc_s',ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('name','姓名','tv-sticky-col')+th('spec','专业')+'<th>注册证书号</th>'+th('unit','注册单位')+th('end','合同到期','num','desc')+th('edu','继续教育到期','num')+th('st','状态')+'<th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">暂无注册人员记录。</td></tr></tbody></table>';
  rows.forEach(function(r){
    var acts=(canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-renew="'+esc(r.id)+'">换版</button> ':'')
      +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-ver="'+esc(r.id)+'">版本</button> '
      +(canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-del="'+esc(r.id)+'">删除</button>':'');
    h+='<tr><td class="tv-sticky-col"><b>'+esc(r.person_name||'-')+'</b></td><td>'+esc(r.specialty||'-')+'</td><td class="tv-num">'+esc(r.cert_no||'-')+'</td><td>'+esc(r.reg_unit||'-')+'</td>'
      +'<td class="num">'+esc(r.contract_end||'-')+'</td><td class="num">'+esc(r.continuing_edu_due||'-')+'</td>'
      +'<td><span class="tv-badge '+(BADGE[r.status]||'')+'">'+esc(ST_LABEL[r.status]||r.status||'-')+'</span></td><td style="white-space:nowrap">'+acts+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function empTableHtml(){
  if(!canOps())return '<p class="tv-muted" style="padding:16px">权限不足，仅人事或财务授权成员可查看员工档案。</p>';
  var kw=wb.q.toLowerCase();
  var rows=(wb.emps||[]).filter(function(r){return !kw||((r.emp_name||'')+' '+(r.department_code||'')+' '+(r.job_title||'')).toLowerCase().indexOf(kw)>=0});
  if(TV.tableSort)rows=TV.tableSort.sort(rows,'dc_e',{name:{type:'text',get:function(r){return r.emp_name||''}},dept:{type:'text',get:function(r){return r.department_code||''}},end:{type:'date',get:function(r){return r.contract_end||''}},prob:{type:'date',get:function(r){return r.probation_end||''}},st:{type:'text',get:function(r){return ST_LABEL[r.status]||r.status||''}}},'end','desc');
  var th=function(ck,lb,cls,dd){return TV.tableSort?TV.tableSort.th('dc_e',ck,lb,cls,dd):'<th class="'+(cls||'')+'">'+esc(lb)+'</th>'};
  var h='<table class="tv-table tv-table-dense"><thead><tr>'+th('name','姓名','tv-sticky-col')+th('dept','部门')+'<th>岗位</th><th class="num">电话</th>'+th('end','合同到期','num','desc')+th('prob','试用期结束','num')+th('st','状态')+'<th>操作</th></tr></thead><tbody>';
  if(!rows.length)return h+'<tr><td colspan="8" class="tv-muted" style="text-align:center;padding:18px">暂无员工档案记录。</td></tr></tbody></table>';
  rows.forEach(function(r){
    var acts=canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-del="'+esc(r.id)+'">删除</button>':'';
    h+='<tr><td class="tv-sticky-col"><b>'+esc(r.emp_name||'-')+'</b></td><td>'+esc(r.department_code||'-')+'</td><td>'+esc(r.job_title||'-')+'</td><td class="num">'+esc(r.phone||'-')+'</td>'
      +'<td class="num">'+esc(r.contract_end||'-')+'</td><td class="num">'+esc(r.probation_end||'-')+'</td>'
      +'<td><span class="tv-badge '+(BADGE[r.status]||'')+'">'+esc(ST_LABEL[r.status]||r.status||'-')+'</span></td><td style="white-space:nowrap">'+acts+'</td></tr>';
  });
  return h+'</tbody></table>';
}
function packHtml(){
  return '<div style="padding:12px"><div class="tv-row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">'
    +(canDl()?('<input class="tv-input" id="ctWatermark" placeholder="水印文字，例如：仅限某某项目投标使用" style="flex:1;min-width:220px">'
      +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="ctPackBtn">打包下载 ZIP</button>'):'<span class="tv-muted">如需打包下载证照原件，请联系管理员开通下载权限</span>')
    +'<span class="tv-muted" id="ctPackInfo"></span></div>'
    +'<div class="tv-grid" style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">'
    +'<div class="tv-card" style="background:var(--surface-2)"><b>企业证照</b><div class="tv-list" style="margin-top:6px">'
    +(wb.certs.length?wb.certs.map(function(c){return '<label class="tv-row" style="gap:6px"><input type="checkbox" data-pk-cert="'+esc(c.id)+'"><span>'+esc(c.cert_name||'')+'</span>'+G().relBadge(c.entity_relation)+'</label>'}).join(''):'<span class="tv-muted">暂无证照</span>')
    +'</div></div><div class="tv-card" style="background:var(--surface-2)"><b>注册人员</b><div class="tv-list" style="margin-top:6px">'
    +(wb.staff.length?wb.staff.map(function(s){return '<label class="tv-row" style="gap:6px"><input type="checkbox" data-pk-staff="'+esc(s.id)+'"><span>'+esc(s.person_name||'')+'</span><span class="tv-muted">'+esc(s.specialty||'')+'</span></label>'}).join(''):'<span class="tv-muted">暂无人员</span>')
    +'</div></div></div></div>';
}
function openForm(specKey,row,onDone){
  var sp=FORM_SPEC[specKey],isEdit=Boolean(row&&row.id),r=row||{};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">';
  sp.fields.forEach(function(f){
    var val=r[f.k]!=null?r[f.k]:(f.def!=null?f.def:'');
    html+='<label class="tv-model-row"><span class="tv-muted">'+esc(f.l)+(f.req?' *':'')+'</span>';
    if(f.t==='select')html+='<select class="tv-select" data-ctf="'+f.k+'">'+sp.statuses.map(function(s){return '<option value="'+s[0]+'"'+((val||sp.statuses[0][0])===s[0]?' selected':'')+'>'+esc(s[1])+'</option>'}).join('')+'</select>';
    else if(f.t==='rel')html+='<select class="tv-select" data-ctf="'+f.k+'">'+G().relOptsHtml(isEdit?val:'',true)+'</select>';
    else html+='<input class="tv-input" data-ctf="'+f.k+'" type="'+(f.t||'text')+'" value="'+esc(val)+'">';
    html+='</label>';
  });
  html+='</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctSave">保存</button></div>';
  var body=TV.modal((isEdit?'编辑':'新增')+sp.title,html);if(!body)return;
  var btn=$('#ctSave',body);if(!btn)return;
  btn.onclick=function(){
    var p={};
    sp.fields.forEach(function(f){var el=$('[data-ctf="'+f.k+'"]',body);if(!el)return;var v=String(el.value||'').trim();if(f.t==='number')p[f.k]=v===''?undefined:Number(v);else if(f.t==='rel'){if(v)p[f.k]=v}else p[f.k]=v});
    for(var i=0;i<sp.fields.length;i++){if(sp.fields[i].req&&!String(p[sp.fields[i].k]||'').trim()){TV.toast('请填写'+sp.fields[i].l,'warn');return}}
    btn.disabled=true;
    TV.api(isEdit?'PUT':'POST',sp.api+(isEdit?('/'+row.id):''),p).then(function(){TV.closeModal();TV.toast('已保存','ok');onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function openVersions(sheet,row){
  var vk=VER_KIND[sheet];if(!vk)return;
  var group=String(row.version_group_id||(vk.pre+'-'+row.id));
  var body=TV.modal('历史版本 · '+(row.cert_name||row.person_name||('#'+row.id)),'<div id="ctVerBox" class="tv-list"><p class="tv-muted">正在加载…</p></div>');
  if(!body)return;
  TV.api('GET','/api/versions/'+vk.t+'/'+encodeURIComponent(group)).then(function(list){
    var rows=Array.isArray(list)?list:[];
    $('#ctVerBox',body).innerHTML=rows.length?rows.map(function(v){
      return '<div class="tv-row" style="padding:6px 0;border-bottom:1px solid var(--border);gap:8px"><span class="tv-badge '+(Number(v.is_latest)?'green':'amber')+'">'+(Number(v.is_latest)?'现行':'历史')+'</span><b>'+esc(v.version_label||('v'+v.version_no))+'</b><span class="tv-muted">'+esc(v.effective_date||'')+'</span><span class="tv-muted" style="flex:1">'+esc(v.note||'')+'</span></div>';
    }).join(''):'<p class="tv-muted">暂无历史版本。</p>';
  }).catch(function(e){$('#ctVerBox',body).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>'});
}
function openRenew(sheet,row,onDone){
  var isCert=isCertSheet(sheet);
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">新版本号</span><input class="tv-input" data-ctr="version_label" placeholder="如 2026 换证版"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">证照/证书号</span><input class="tv-input" data-ctr="cert_no" value="'+esc(row.cert_no||'')+'"></label>'
    +(isCert?'<label class="tv-model-row"><span class="tv-muted">到期日期</span><input class="tv-input" type="date" data-ctr="expire_date" value="'+esc(row.expire_date||'')+'"></label>':'<label class="tv-model-row"><span class="tv-muted">合同到期</span><input class="tv-input" type="date" data-ctr="contract_end" value="'+esc(row.contract_end||'')+'"></label>')
    +'<label class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">换版说明</span><input class="tv-input" data-ctr="note" value="'+esc(row.note||'')+'"></label></div>'
    +'<div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctRenewSave">保存新版本</button></div>';
  var body=TV.modal('更新换版 · '+(row.cert_name||row.person_name||''),html);if(!body)return;
  $('#ctRenewSave',body).onclick=function(){
    var p={};$$('[data-ctr]',body).forEach(function(el){p[el.getAttribute('data-ctr')]=String(el.value||'').trim()});
    TV.api('POST',(isCert?'/api/company-certs/':'/api/registered-staff/')+row.id+'/renew',p).then(function(){TV.closeModal();TV.toast('已生成新版本','ok');onDone()}).catch(function(e){TV.toast(e.message||'换版失败','err')});
  };
}
function renderWorkbook(container){
  var pending=wb.certs.filter(function(r){return Number(r.needs_review)===1||r.entity_relation==='unknown'}).length;
  var kpis=$('#cwKpis',container);if(kpis)kpis.innerHTML=kpiHtml();
  var grid=$('#cwGrid',container);
  if(grid){
    if(isCertSheet(wb.sheet))grid.innerHTML=certTableHtml();
    else if(wb.sheet==='profiles')grid.innerHTML=G().profilesTableHtml(wb.profiles,canEdit());
    else if(wb.sheet==='registered_staff')grid.innerHTML=staffTableHtml();
    else if(wb.sheet==='employees')grid.innerHTML=empTableHtml();
    else grid.innerHTML=packHtml();
  }
  var sheets=$('#cwSheets',container);
  if(sheets){
    var tabs=[['certs_internal','本公司证照'],['certs_external','外部单位证照'],['certs_pending','待确认归属'+(pending?' ('+pending+')':'')],['profiles','单位关系档案'],['registered_staff','注册人员']];
    if(canOps())tabs.push(['employees','员工档案']);
    if(canDl())tabs.push(['cert_packager','证照打包']);
    sheets.innerHTML=tabs.map(function(t){
      var label=t[0]==='certs_pending'&&pending
        ?esc('待确认归属')+' <span class="tv-badge red" style="margin-left:3px">'+pending+'</span>'
        :esc(t[1]);
      return '<button type="button" class="tv-wb-tab'+(wb.sheet===t[0]?' active':'')+'" data-cw-sh="'+t[0]+'">'+label+'</button>';
    }).join('');
  }
  var pb=$('#ctPackBtn',container);
  if(pb)pb.onclick=async function(){
    var cids=$$('[data-pk-cert]',container).filter(function(x){return x.checked}).map(function(x){return Number(x.getAttribute('data-pk-cert'))});
    var sids=$$('[data-pk-staff]',container).filter(function(x){return x.checked}).map(function(x){return Number(x.getAttribute('data-pk-staff'))});
    if(!cids.length&&!sids.length){TV.toast('请至少勾选一项','warn');return}
    var wm=String(($('#ctWatermark',container)||{}).value||'').trim();
    pb.disabled=true;pb.textContent='打包中…';
    try{
      var res=await fetch('/api/certs/pack-zip',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({companyCertIds:cids,registeredStaffIds:sids,watermarkText:wm})});
      if(res.status===401){TV.toast('登录已失效，请重新登录','err');if(TV.refreshMe)TV.refreshMe().catch(function(){});return;}
      if(!res.ok){var em='打包失败';try{var ej=await res.json();if(ej&&(ej.error||ej.message))em=ej.error||ej.message;}catch(xe){}throw new Error(em);}
      var bin=await res['bl'+'ob'](),url=URL.createObjectURL(bin),a=document.createElement('a');
      a.href=url;a.download='certs-pack.zip';a.style.display='none';document.body.appendChild(a);a.click();
      setTimeout(function(){if(a.parentNode)a.parentNode.removeChild(a);try{URL.revokeObjectURL(url)}catch(e){}},800);
      TV.toast('已开始下载 ZIP','ok');
    }catch(e){TV.toast(e.message||'打包失败','err')}
    pb.disabled=false;pb.textContent='打包下载 ZIP';
  };
}
async function loadAll(container){
  var qh=wb.hist?'?includeHistorical=1':'';
  var errs=[];
  function safeGet(url,label){
    return TV.api('GET',url).then(function(r){return Array.isArray(r)?r:[]}).catch(function(e){errs.push(label+'：'+(e&&e.message||'加载失败'));return []});
  }
  var reqs=[safeGet('/api/company-certs'+qh,'企业证照'),safeGet('/api/entity-profiles','单位规则'),safeGet('/api/registered-staff'+qh,'注册人员')];
  if(canOps())reqs.push(safeGet('/api/employees','员工档案'));
  var res=await Promise.all(reqs);
  wb.certs=res[0];wb.profiles=res[1];wb.staff=res[2];
  if(canOps())wb.emps=res[3]||[];
  wb.err=errs.join('；');
  if(wb.err)TV.toast(wb.err,'err');
  renderWorkbook(container);
}
function openPanel(kind,container){
  wb.sheet=sheetKind(kind);wb.q='';wb.hist=false;
  container.innerHTML='<div class="tv-workbook">'
    +'<div class="tv-wb-bar">'
    +'<input class="tv-input" id="cwQ" placeholder="搜索证照、单位、人员、证书号…" style="min-width:190px;max-width:260px">'
    +'<label class="tv-check"><input type="checkbox" id="cwHist">显示历史</label><span style="flex:1"></span>'
    +(canEdit()?'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-ct-guide="1">白话引导归类</button><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="cwAuto">自动重分类</button><button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="cwAdd">+ 新增</button>':'')
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="cwRef">刷新</button></div>'
    +'<div class="tv-wb-kpis" id="cwKpis"></div>'
    +'<div class="tv-wb-grid" id="cwGrid"><p class="tv-muted" style="padding:14px">正在加载证照与人员工作簿…</p></div>'
    +'<div class="tv-wb-sheets" id="cwSheets"></div></div>';
  var t=null;var qi=$('#cwQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(function(){wb.q=String(qi.value||'').trim();renderWorkbook(container)},180)};
  var hs=$('#cwHist',container);if(hs)hs.onchange=function(){wb.hist=Boolean(hs.checked);loadAll(container)};
  var rf=$('#cwRef',container);if(rf)rf.onclick=function(){loadAll(container)};
  var au=$('#cwAuto',container);if(au)au.onclick=function(){TV.api('POST','/api/company-certs/auto-classify',{}).then(function(r){TV.toast('重分类完成：更新 '+Number((r&&r.updated)||0)+' 条','ok');loadAll(container)}).catch(function(e){TV.toast(e.message||'失败','err')})};
  var ad=$('#cwAdd',container);if(ad)ad.onclick=function(){
    if(wb.sheet==='profiles')G().openProfileModal(function(){loadAll(container)});
    else if(wb.sheet==='registered_staff')openForm('registered_staff',null,function(){loadAll(container)});
    else if(wb.sheet==='employees')openForm('employees',null,function(){loadAll(container)});
    else openForm('company_certs',null,function(){loadAll(container)});
  };
  container.onclick=function(ev){
    var tg=ev.target;if(!tg||!tg.closest)return;
    if(TV.tableSort&&TV.tableSort.handleClick(ev,function(){renderWorkbook(container)}))return;
    var sh=tg.closest('[data-cw-sh]');if(sh){wb.sheet=sh.getAttribute('data-cw-sh');renderWorkbook(container);return}
    if(tg.closest('[data-ct-guide]')){G().openGuideModal({certs:wb.certs,onDone:function(){loadAll(container)}});return}
    var epd=tg.closest('[data-ep-del]');
    if(epd&&!epd.disabled){TV.confirmDialog('删除规则','确定删除该单位关系规则吗？').then(function(y){if(!y)return;epd.disabled=true;TV.api('DELETE','/api/entity-profiles/'+encodeURIComponent(epd.getAttribute('data-ep-del'))).then(function(){TV.toast('已删除','ok');loadAll(container)}).catch(function(e){epd.disabled=false;TV.toast((e&&e.message)||'删除失败','err')})});return}
    var list=wb.sheet==='registered_staff'?wb.staff:(wb.sheet==='employees'?wb.emps:wb.certs);
    var fk=wb.sheet==='registered_staff'?'registered_staff':(wb.sheet==='employees'?'employees':'company_certs');
    var rb=tg.closest('[data-ct-renew]');if(rb){var rr=list.filter(function(x){return Number(x.id)===Number(rb.getAttribute('data-ct-renew'))})[0];if(rr)openRenew(wb.sheet,rr,function(){loadAll(container)});return}
    var vb=tg.closest('[data-ct-ver]');if(vb){var vr=list.filter(function(x){return Number(x.id)===Number(vb.getAttribute('data-ct-ver'))})[0];if(vr)openVersions(wb.sheet,vr);return}
    var eb=tg.closest('[data-ct-edit]');if(eb){var er=list.filter(function(x){return Number(x.id)===Number(eb.getAttribute('data-ct-edit'))})[0];if(er)openForm(fk,er,function(){loadAll(container)});return}
    var db=tg.closest('[data-ct-del]');if(db&&!db.disabled){TV.confirmDialog('删除记录','确定删除该条记录吗？').then(function(y){if(!y)return;db.disabled=true;TV.api('DELETE',FORM_SPEC[fk].api+'/'+encodeURIComponent(db.getAttribute('data-ct-del'))).then(function(){TV.toast('已删除','ok');loadAll(container)}).catch(function(e){db.disabled=false;TV.toast((e&&e.message)||'删除失败','err')})})}
  };
  loadAll(container);
}
TV.deptCerts={panel:openPanel};
})();
`
