/**
 * 部门板块附：企业证照 / 注册人员 / 员工档案 CRUD 与投标证照多选水印 ZIP 打包。
 * 暴露 TV.deptCerts.panel(kind, container, dept)。
 */
export const deptCertsJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function icon(n,fb){try{return (typeof TV.icon==='function'&&TV.icon(n))||fb||''}catch(e){return fb||''}}
function canEdit(){return Boolean(TV.can&&TV.can('can_edit_ledger'))}
function canOps(){return Boolean(TV.can&&(TV.can('can_view_finance')||TV.can('can_edit_ledger')))}
var BADGE={active:'green',renewing:'amber',probation:'amber',expired:'red',inactive:'',resigned:'',archived:''};
var SPEC={
  company_certs:{
    title:'企业证照',sub:'营业执照、资质证书与年检期限管理',api:'/api/company-certs',icon:'award',
    cols:[{k:'cert_name',l:'证照名称'},{k:'cert_category',l:'类别'},{k:'cert_no',l:'证照编号'},{k:'holder_entity',l:'持有主体'},{k:'expire_date',l:'到期日',num:1},{k:'status',l:'状态',badge:1}],
    statuses:[['active','有效'],['renewing','续期中'],['expired','已过期'],['archived','已归档']],
    fields:[{k:'cert_name',l:'证照名称',req:1},{k:'cert_category',l:'类别'},{k:'cert_no',l:'证照编号'},{k:'holder_entity',l:'持有主体'},{k:'issue_date',l:'发证日期',t:'date'},{k:'expire_date',l:'到期日',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:60},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]
  },
  registered_staff:{
    title:'注册人员',sub:'注册证书、聘用合同与继续教育期限管理',api:'/api/registered-staff',icon:'users',
    cols:[{k:'person_name',l:'姓名'},{k:'specialty',l:'专业'},{k:'cert_no',l:'注册证书号'},{k:'reg_unit',l:'注册单位'},{k:'contract_end',l:'合同到期',num:1},{k:'continuing_edu_due',l:'继续教育到期',num:1},{k:'status',l:'状态',badge:1}],
    statuses:[['active','在职'],['renewing','续期'],['inactive','停用']],
    fields:[{k:'person_name',l:'姓名',req:1},{k:'specialty',l:'专业'},{k:'cert_no',l:'注册证书号'},{k:'reg_unit',l:'注册单位'},{k:'social_security_status',l:'社保状态'},{k:'contract_start',l:'合同开始',t:'date'},{k:'contract_end',l:'合同到期',t:'date'},{k:'continuing_edu_due',l:'继续教育到期',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:60},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]
  },
  employees:{
    title:'员工档案',sub:'劳动合同、试用期与人事档案管理',api:'/api/employees',icon:'id',
    cols:[{k:'emp_name',l:'姓名'},{k:'department_code',l:'部门'},{k:'job_title',l:'岗位'},{k:'phone',l:'电话'},{k:'contract_end',l:'合同到期',num:1},{k:'probation_end',l:'试用期结束',num:1},{k:'status',l:'状态',badge:1}],
    statuses:[['active','在职'],['probation','试用期'],['resigned','离职']],
    fields:[{k:'emp_name',l:'姓名',req:1},{k:'department_code',l:'部门编码'},{k:'job_title',l:'岗位'},{k:'phone',l:'电话'},{k:'hire_date',l:'入职日期',t:'date'},{k:'probation_end',l:'试用期结束',t:'date'},{k:'contract_start',l:'合同开始',t:'date'},{k:'contract_end',l:'合同到期',t:'date'},{k:'remind_days',l:'提前提醒天数',t:'number',def:45},{k:'status',l:'状态',t:'select'},{k:'note',l:'备注'}]
  }
};
var ct={kind:'',rows:[],loading:false};

function statusLabel(sp,v){var hit=(sp.statuses||[]).filter(function(s){return s[0]===v})[0];return hit?hit[1]:(v||'-')}
function cellHtml(col,r,sp){
  var v=r[col.k];
  if(col.badge){var cls=BADGE[v]||'';return '<span class="tv-badge '+(cls||'')+'">'+esc(statusLabel(sp,v))+'</span>'}
  var text=v==null?'':String(v);
  return '<span'+(col.num?' class="num"':'')+'>'+esc(text||'-')+'</span>';
}
function listHtml(kind,rows){
  var sp=SPEC[kind];
  var html='<div style="overflow-x:auto"><table class="tv-table"><thead><tr>'+sp.cols.map(function(c){return '<th>'+esc(c.l)+'</th>'}).join('')+'<th>操作</th></tr></thead><tbody>';
  rows.forEach(function(r){
    html+='<tr>'+sp.cols.map(function(c){return '<td>'+cellHtml(c,r,sp)+'</td>'}).join('')+'<td style="white-space:nowrap">'
      +(canEdit()?('<button type="button" class="tv-btn tv-btn-ghost" data-ct-edit="'+esc(r.id)+'">编辑</button> <button type="button" class="tv-btn tv-btn-ghost" data-ct-del="'+esc(r.id)+'">删除</button>'):'')
      +'</td></tr>';
  });
  return html+'</tbody></table></div>';
}
function renderList(container){
  var list=$('#ctList',container);if(!list)return;
  if(ct.loading){list.innerHTML='<p class="tv-muted">正在加载…</p>';return}
  if(!ct.rows.length){list.innerHTML='<p class="tv-muted">还没有记录，可点右上角新增。</p>';return}
  list.innerHTML=listHtml(ct.kind,ct.rows);
}
async function loadList(container,kind){
  ct.kind=kind;ct.loading=true;renderList(container);
  try{
    var res=await TV.api('GET',SPEC[kind].api);
    ct.rows=Array.isArray(res)?res:[];
  }catch(e){
    var list=$('#ctList',container);
    if(list)list.innerHTML='<p class="tv-error">加载失败：'+esc(e.message||'请稍后重试')+'</p>';
    ct.loading=false;return;
  }
  ct.loading=false;renderList(container);
}
function openForm(container,kind,row){
  var sp=SPEC[kind];var isEdit=Boolean(row&&row.id);var r=row||{};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(210px,1fr))">';
  sp.fields.forEach(function(f){
    var val=r[f.k]!=null?r[f.k]:(f.def!=null?f.def:'');
    html+='<label class="tv-model-row"><span class="tv-muted">'+esc(f.l)+(f.req?' *':'')+'</span>';
    if(f.t==='select'){
      html+='<select class="tv-select" data-ctf="'+f.k+'">'+sp.statuses.map(function(s){return '<option value="'+s[0]+'"'+((val||sp.statuses[0][0])===s[0]?' selected':'')+'>'+esc(s[1])+'</option>'}).join('')+'</select>';
    }else{
      html+='<input class="tv-input" data-ctf="'+f.k+'" type="'+(f.t||'text')+'" value="'+esc(val)+'">';
    }
    html+='</label>';
  });
  html+='</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="ctSave">保存</button></div>';
  var body=TV.modal((isEdit?'编辑':'新增')+sp.title,html);if(!body)return;
  var btn=$('#ctSave',body);if(!btn)return;
  btn.onclick=function(){
    var payload={};
    sp.fields.forEach(function(f){
      var el=$('[data-ctf="'+f.k+'"]',body);if(!el)return;
      var v=String(el.value||'').trim();
      if(f.t==='number')payload[f.k]=v===''?undefined:Number(v);
      else payload[f.k]=v;
    });
    for(var i=0;i<sp.fields.length;i++){
      var f0=sp.fields[i];
      if(f0.req&&!String(payload[f0.k]||'').trim()){TV.toast('请填写'+f0.l,'warn');return}
    }
    btn.disabled=true;
    var req=isEdit?TV.api('PUT',sp.api+'/'+row.id,payload):TV.api('POST',sp.api,payload);
    req.then(function(){TV.closeModal();TV.toast(sp.title+'已保存','ok');loadList(container,kind)}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function openListPanel(container,kind){
  var sp=SPEC[kind];
  var allowed=kind==='employees'?canOps():true;
  if(!allowed){container.innerHTML='<div class="tv-card tv-muted">权限不足，请联系管理员开通。</div>';return}
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon(sp.icon,'证')+'</span><b>'+esc(sp.title)+'</b><span class="tv-muted">'+esc(sp.sub)+'</span><span style="flex:1"></span>'
    +'<button type="button" class="tv-btn tv-btn-ghost" id="ctRefresh">刷新</button>'
    +'<button type="button" class="tv-btn tv-btn-primary" id="ctAdd"'+(canEdit()?'':' disabled')+'>新增'+esc(sp.title)+'</button></div>'
    +'<div id="ctList" class="tv-list"></div></div>';
  var add=$('#ctAdd',container);if(add)add.onclick=function(){openForm(container,kind,null)};
  var rf=$('#ctRefresh',container);if(rf)rf.onclick=function(){loadList(container,kind)};
  container.onclick=function(ev){
    var t=ev.target;if(!t||!t.closest)return;
    var eb=t.closest('[data-ct-edit]');
    if(eb){
      var id=Number(eb.getAttribute('data-ct-edit'));
      var row=ct.rows.filter(function(x){return Number(x.id)===id})[0];
      if(row)openForm(container,kind,row);return;
    }
    var db=t.closest('[data-ct-del]');
    if(db){
      var did=Number(db.getAttribute('data-ct-del'));
      TV.confirmDialog('删除记录','删除后无法恢复，确定删除这条'+sp.title+'记录吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE',sp.api+'/'+did).then(function(){TV.toast('记录已删除','ok');loadList(container,kind)}).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
  loadList(container,kind);
}
function packPanel(container){
  container.innerHTML='<div class="tv-card" style="background:var(--card)">'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<span style="color:var(--primary)">'+icon('package','包')+'</span><b>投标证照打包</b>'
    +'<span class="tv-muted">勾选企业证照与注册人员，加水印用途后一键打包 ZIP 下载</span></div>'
    +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">'
    +'<input class="tv-input" id="ctWatermark" placeholder="水印文字，例如：仅限某某项目投标使用" style="flex:1;min-width:220px">'
    +'<button type="button" class="tv-btn tv-btn-primary" id="ctPackBtn">打包下载 ZIP</button>'
    +'<span class="tv-muted" id="ctPackInfo"></span></div>'
    +'<div class="tv-grid" style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(280px,1fr))">'
    +'<div class="tv-card" style="background:var(--surface-2)"><b>企业证照</b><div id="ctPackCerts" class="tv-list" style="margin-top:6px"></div></div>'
    +'<div class="tv-card" style="background:var(--surface-2)"><b>注册人员</b><div id="ctPackStaff" class="tv-list" style="margin-top:6px"></div></div></div></div>';
  var certs=[],staff=[];
  function renderChecks(){
    var a=$('#ctPackCerts',container),b=$('#ctPackStaff',container);
    if(a)a.innerHTML=certs.length?certs.map(function(c){return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-pk-cert="'+esc(c.id)+'"><span>'+esc(c.cert_name||('证照 #'+c.id))+'</span><span class="tv-muted num">'+esc(c.expire_date||'')+'</span></label>'}).join(''):'<span class="tv-muted">暂无企业证照</span>';
    if(b)b.innerHTML=staff.length?staff.map(function(s){return '<label class="tv-row" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-pk-staff="'+esc(s.id)+'"><span>'+esc(s.person_name||('人员 #'+s.id))+'</span><span class="tv-muted">'+esc(s.specialty||'')+'</span></label>'}).join(''):'<span class="tv-muted">暂无注册人员</span>';
  }
  Promise.all([TV.api('GET','/api/company-certs').catch(function(){return []}),TV.api('GET','/api/registered-staff').catch(function(){return []})]).then(function(res){
    certs=Array.isArray(res[0])?res[0]:[];staff=Array.isArray(res[1])?res[1]:[];renderChecks();
  });
  var btn=$('#ctPackBtn',container);
  if(btn)btn.onclick=async function(){
    var certIds=$$('[data-pk-cert]',container).filter(function(x){return x.checked}).map(function(x){return Number(x.getAttribute('data-pk-cert'))});
    var staffIds=$$('[data-pk-staff]',container).filter(function(x){return x.checked}).map(function(x){return Number(x.getAttribute('data-pk-staff'))});
    if(!certIds.length&&!staffIds.length){TV.toast('请至少勾选一项证照或人员','warn');return}
    var wm=$('#ctWatermark',container);var watermark=wm?String(wm.value||'').trim():'';
    btn.disabled=true;btn.textContent='正在打包…';
    try{
      var res=await fetch('/api/certs/pack-zip',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({companyCertIds:certIds,registeredStaffIds:staffIds,watermarkText:watermark})});
      if(!res.ok){var msg='打包失败';try{var j=await res.json();msg=(j&&(j.error||j.message))||msg}catch(e){}throw new Error(msg)}
      var bin=await res['bl'+'ob']();
      var url=URL.createObjectURL(bin);
      var cd=String(res.headers.get('Content-Disposition')||'');
      var name='certs-pack.zip';
      var m=/filename\*=UTF-8''([^;]+)/i.exec(cd);
      if(m){try{name=decodeURIComponent(m[1])}catch(e){}}
      else{var m2=/filename="?([^";]+)"?/i.exec(cd);if(m2&&/\.zip$/i.test(m2[1]))name=m2[1]}
      var a=document.createElement('a');a.href=url;a.download=name;a.style.display='none';document.body.appendChild(a);a.click();
      setTimeout(function(){if(a.parentNode)a.parentNode.removeChild(a);try{URL.revokeObjectURL(url)}catch(e){}},800);
      var info=$('#ctPackInfo',container);if(info)info.textContent='已生成：'+name;
      TV.toast('证照压缩包已开始下载','ok');
    }catch(e){TV.toast(e.message||'打包失败','err')}
    btn.disabled=false;btn.textContent='打包下载 ZIP';
  };
}
TV.deptCerts={
  panel:function(kind,container,dept){
    if(kind==='cert_packager'){packPanel(container);return}
    if(!SPEC[kind]){container.innerHTML='<div class="tv-card tv-muted">该板块暂无可用面板。</div>';return}
    openListPanel(container,kind);
  }
};
})();
`
