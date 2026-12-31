/**
 * 视图 5：团队与设置（#/settings）。
 * 本文件含页面骨架、成员与权限（管理员）、修改密码；AI 与识字预算、到期提醒与热备在 settings-admin.ts，
 * 三组模型独立配置与索引重建在 settings-models.ts，知识盲区看板与操作审计在 settings-monitor.ts，拼进同一个闭包。
 */
import { settingsAdminJs } from './settings-admin.js'
import { settingsModelsJs } from './settings-models.js'
import { settingsMonitorJs } from './settings-monitor.js'
import { settingsDeptsJs } from './settings-depts.js'
import { settingsUserDeptsJs } from './settings-user-depts.js'
import { settingsRegisterJs } from './settings-register.js'
import { settingsTabsJs } from './settings-tabs.js'
import { settingsAiPolicyJs } from './settings-ai-policy.js'

const settingsCoreJs = String.raw`
(function(){
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function pad2(n){return (n<10?'0':'')+n}
function fmtTime(ms){if(!ms)return '-';var d=new Date(Number(ms));return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+' '+pad2(d.getHours())+':'+pad2(d.getMinutes())}
function me(){return (TV.state&&TV.state.me)||{}}
function can(k){var m=me();var p=m.permissions||m;if(p&&p[k]!==undefined)return Boolean(p[k]);if(m[k]!==undefined)return Boolean(m[k]);if(m.user&&m.user[k]!==undefined)return Boolean(m.user[k]);return false}
function isAdmin(){return can('is_admin')}

var stState={users:[],spaces:[],settings:null,feedback:[],audit:[]};
var ST_FLAGS=[['is_admin','管理员'],['can_view_all_quotes','查看全部报价'],['can_view_finance','查看财务台账'],['can_edit_ledger','审核确认台账'],['can_manage_kb','管理知识资料'],['can_download','允许下载/导出']];

var ST_HTML='<div class="tv-card" id="stNotice" hidden style="margin-bottom:10px"><b>仅管理员可查看系统设置</b>'
 +'<p class="tv-muted">成员权限、接口密钥、提醒推送与操作审计仅管理员可见；你可以在下方修改自己的登录密码。</p></div>'
 +'<div class="tv-tabs st-admin" id="stTabs" style="margin-bottom:10px;flex-wrap:wrap">'
 +'<button type="button" class="tv-tab active" data-sttab="users">成员与权限</button>'
 +'<button type="button" class="tv-tab" data-sttab="dept">部门板块</button>'
 +'<button type="button" class="tv-tab" data-sttab="models">模型与识别</button>'
 +'<button type="button" class="tv-tab" data-sttab="ledger">自动台账</button>'
 +'<button type="button" class="tv-tab" data-sttab="ops">提醒与备份</button>'
 +'<button type="button" class="tv-tab" data-sttab="monitor">反馈与审计</button>'
 +'<button type="button" class="tv-tab" data-sttab="account">账号安全</button></div>'
 +'<div class="tv-card st-admin" id="stUsersCard" data-sttab-panel="users" style="margin-bottom:10px">'
 +'<div class="tv-row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>成员与权限</b>'
 +'<span class="tv-muted">一屏勾选每个账号可访问的资料空间与 6 项功能开关，保存后立即生效</span><span style="flex:1"></span>'
 +'<button type="button" class="tv-btn tv-btn-primary" id="stUserAdd">+ 新增成员</button></div>'
 +'<div id="stRegPolicyBox" style="margin-top:8px"></div>'
 +'<div style="overflow-x:auto;margin-top:8px"><table class="tv-table"><thead><tr>'
 +'<th>成员</th><th>用户名</th><th>状态</th><th>功能权限</th><th>可访问空间</th><th>操作</th></tr></thead><tbody id="stUserBody"></tbody></table></div></div>'
 +'<div class="tv-card st-admin" id="stAiCard" data-sttab-panel="models" hidden style="margin-bottom:10px"></div>'
 +'<div class="tv-card st-admin" id="stAiLedgerCard" data-sttab-panel="ledger" hidden style="margin-bottom:10px"><b>AI 自动直写正式台账与专用导出目录</b>'
 +'<p class="tv-muted">开启后，所有来源（对话 / 上传 / NAS 自动扫描）中<b>字段齐全且无重复警告</b>的单据会直接写入正式台账（审计留痕 <code>ai_auto</code>），并自动把 Excel 台账汇总导出到独立专用文件夹 <code>data/ai-ledger/</code>（绝不覆盖任何只读挂载的原文件）。缺项或疑似重复项仍进入待确认。</p>'
 +'<div class="tv-row" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px">'
 +'<label class="tv-row" style="display:inline-flex;gap:6px;align-items:center;cursor:pointer"><input type="checkbox" id="stAiAutoLedger"><span>开启 AI 自动直写正式台账</span></label>'
 +'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="stSaveAiLedger">保存开关</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="stExportAiLedger">立即刷新导出 Excel</button>'
 +'<span class="tv-muted" id="stAiLedgerHint"></span></div>'
 +'<div id="stAiLedgerFiles" class="tv-list" style="margin-top:8px"></div>'
 +'<div id="stAiLedgerAcl" style="margin-top:10px"></div>'
 +'<div id="stLedgerTagPolicy" style="margin-top:10px"></div></div>'
 +'<div class="tv-card st-admin" id="stRemindCard" data-sttab-panel="ops" hidden style="margin-bottom:10px"><b>到期提醒与数据热备</b>'
 +'<p class="tv-muted">每天到点把到期清单推送到群机器人，配置发票账龄预警天数，并保留最近 14 天自动热备；热备文件已剥离明文密钥。</p>'
 +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));margin-top:8px">'
 +'<label class="tv-row"><span class="tv-muted">群机器人类型</span><select class="tv-select" id="stWhType">'
 +'<option value="none">不推送</option><option value="wecom">企业微信</option><option value="feishu">飞书</option><option value="dingtalk">钉钉</option><option value="custom">自定义</option></select></label>'
 +'<label class="tv-row"><span class="tv-muted">群机器人地址（留空表示不修改）</span><input class="tv-input" id="stWhUrl" type="password" autocomplete="off"><span class="tv-muted" id="stWhHint"></span></label>'
 +'<label class="tv-row"><span class="tv-muted">每日推送时间（0-23 点）</span><input class="tv-input" id="stRemindHour" type="number" min="0" max="23"></label>'
 +'<label class="tv-row"><span class="tv-muted">发票账龄预警天数</span><input class="tv-input" id="stAgingDays" type="number" min="0"></label>'
 +'</div><div class="tv-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">'
 +'<button type="button" class="tv-btn tv-btn-primary" id="stSaveRemind">保存提醒配置</button>'
 +'<button type="button" class="tv-btn tv-btn-ghost" id="stTestWebhook">发送测试提醒</button>'
 +'<a class="tv-btn tv-btn-ghost" href="/api/system/backup" download>下载最新热备</a></div>'
 +'<div class="tv-muted" id="stWhTestResult" style="margin-top:6px"></div>'
 +'<div class="tv-muted" style="margin-top:10px"><b>最近备份（保留 14 天）</b></div>'
 +'<div id="stBackupList" class="tv-list" style="margin-top:6px"></div></div>'
 +'<div class="st-admin" data-sttab-panel="monitor" hidden>'
 +'<div class="tv-card" id="stFeedbackCard" style="margin-bottom:10px"><b>知识盲区看板</b>'
 +'<p class="tv-muted">同事点「没帮助」的提问会汇总到这里，方便补资料或加别名，处理后标记已解决。</p>'
 +'<div id="stFeedbackList" class="tv-list" style="margin-top:6px"></div></div>'
 +'<div class="tv-card" id="stAuditCard" style="margin-bottom:10px"><b>操作审计</b>'
 +'<p class="tv-muted">最近 200 条关键操作（确认入账、发票作废、权限修改、热备下载等）。</p>'
 +'<div style="overflow-x:auto;margin-top:6px"><table class="tv-table"><thead><tr>'
 +'<th>时间</th><th>操作人</th><th>动作</th><th>内容</th></tr></thead><tbody id="stAuditBody"></tbody></table></div></div></div>'
 +'<div class="tv-card st-admin" id="stDeptPanel" data-sttab-panel="dept" hidden></div>'
 +'<div class="tv-card" id="stPwdCard" data-sttab-panel="account"><b>修改密码</b>'
 +'<p class="tv-muted">首次登录建议立即修改初始密码；新密码至少 6 位。</p>'
 +'<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));margin-top:8px">'
 +'<label class="tv-row"><span class="tv-muted">原密码</span><input class="tv-input" id="stPwdOld" type="password" autocomplete="current-password"></label>'
 +'<label class="tv-row"><span class="tv-muted">新密码（至少 6 位）</span><input class="tv-input" id="stPwdNew" type="password" autocomplete="new-password"></label>'
 +'<label class="tv-row"><span class="tv-muted">确认新密码</span><input class="tv-input" id="stPwdNew2" type="password" autocomplete="new-password"></label>'
 +'</div><div class="tv-row" style="margin-top:8px"><button type="button" class="tv-btn tv-btn-primary" id="stPwdSave">保存新密码</button></div></div>';

/* ---------- 成员与权限 ---------- */
function stUserRowHtml(u){
  var permNames=ST_FLAGS.filter(function(f){return u[f[0]]&&Number(u[f[0]])!==0}).map(function(f){return f[1]});
  var spaceNames=(u.space_ids||[]).map(function(id){
    var sp=(stState.spaces||[]).filter(function(s){return Number(s.id)===Number(id)})[0];
    return sp?String(sp.name||sp.code||id):('空间 #'+id);
  });
  var isPend=Number(u.pending_approval)===1;
  var html='<tr><td><b>'+esc(u.display_name||u.username||'')+'</b></td><td>'+esc(u.username||'')+'</td>';
  html+='<td>'+(isPend?'<span class="tv-badge amber">待审核</span>':('<span class="tv-badge '+(Number(u.active)?'green':'red')+'">'+(Number(u.active)?'启用':'已停用')+'</span>'))+'</td>';
  html+='<td>'+(permNames.length?esc(permNames.join('、')):'<span class="tv-muted">仅基础权限</span>')+'</td>';
  html+='<td>'+(spaceNames.length?esc(spaceNames.join('、')):'<span class="tv-muted">未授权任何空间</span>')+'</td>';
  html+='<td style="white-space:nowrap">'+(isPend?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-user-approve="'+esc(u.id)+'">通过审核</button> ':'')
    +'<button type="button" class="tv-btn tv-btn-ghost" data-user-edit="'+esc(u.id)+'">编辑</button>'
    +' <button type="button" class="tv-btn tv-btn-ghost" data-user-del="'+esc(u.id)+'">删除</button></td></tr>';
  return html;
}
async function stLoadUsers(){
  var body=$('#stUserBody');if(!body)return;
  try{
    var [usersRes,spacesRes]=await Promise.all([
      TV.api('GET','/api/users'),
      TV.api('GET','/api/spaces').catch(function(){return []})
    ]);
    stState.users=usersRes||[];
    stState.spaces=Array.isArray(spacesRes)?spacesRes:((spacesRes&&(spacesRes.spaces||spacesRes.items))||[]);
    if(!stState.users.length){body.innerHTML='<tr><td colspan="6" class="tv-muted">还没有成员账号</td></tr>';return}
    body.innerHTML=stState.users.map(stUserRowHtml).join('');
  }catch(e){body.innerHTML='<tr><td colspan="6" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>'}
}
async function stUserModal(user){
  var isEdit=Boolean(user&&user.id);
  var u=user||{active:1,can_edit_ledger:1,can_manage_kb:1,space_ids:[]};
  await sudEnsureDepts(user);
  var html='<div class="tv-grid" style="display:grid;gap:8px">'
   +'<label class="tv-row"><span class="tv-muted">用户名</span><input class="tv-input" id="stFUsername" value="'+esc(u.username||'')+'"'+(isEdit?' disabled':'')+'></label>'
   +'<label class="tv-row"><span class="tv-muted">显示姓名</span><input class="tv-input" id="stFDisplay" value="'+esc(u.display_name||'')+'"></label>'
   +'<label class="tv-row"><span class="tv-muted">'+(isEdit?'重置密码（留空表示不修改）':'初始密码（至少 6 位）')+'</span><input class="tv-input" id="stFPassword" type="password" autocomplete="new-password"></label>'
   +'<label class="tv-row"><input type="checkbox" id="stFActive"'+(Number(u.active)?' checked':'')+'> <span>账号启用</span></label>'
   +'<div><div class="tv-muted">功能权限</div>';
  ST_FLAGS.forEach(function(f){
    var on=u[f[0]]&&Number(u[f[0]])!==0;
    html+='<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;margin-right:10px"><input type="checkbox" data-flag="'+f[0]+'"'+(on?' checked':'')+'> '+f[1]+'</label>';
  });
  html+='</div><details class="tv-user-space-borrow"><summary>额外借阅空间（跨部门只读例外）</summary><div class="tv-row" style="margin-top:6px">';
  if(!(stState.spaces||[]).length)html+='<span class="tv-muted">还没有可分配的空间</span>';
  (stState.spaces||[]).forEach(function(s){
    var on=(u.space_ids||[]).map(Number).indexOf(Number(s.id))>=0;
    html+='<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;margin-right:10px"><input type="checkbox" data-space="'+esc(s.id)+'"'+(on?' checked':'')+'> '+esc(s.name||s.code||('空间 #'+s.id))+'</label>';
  });
  html+='</div></details>'+sudUserDeptsHtml(u)+'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="stUserSave">保存成员</button></div>';
  var content=TV.modal(isEdit?'编辑成员':'新增成员',html);
  if(!content)return;
  sudWireDepts(content);
  var btn=content.querySelector('#stUserSave');
  if(!btn)return;
  btn.onclick=function(){
    var usernameEl=content.querySelector('#stFUsername');
    var displayEl=content.querySelector('#stFDisplay');
    var pwdEl=content.querySelector('#stFPassword');
    var activeEl=content.querySelector('#stFActive');
    var username=usernameEl?String(usernameEl.value||'').trim():'';
    var payload={display_name:displayEl?String(displayEl.value||'').trim():'',active:activeEl&&activeEl.checked?1:0,space_ids:[]};
    if(!isEdit){
      if(!username){TV.toast('请填写用户名','warn');return}
      payload.username=username;
    }
    var pwd=pwdEl?String(pwdEl.value||''):'';
    if(pwd){payload.password=pwd}
    else if(!isEdit){TV.toast('请填写初始密码','warn');return}
    $$('[data-flag]',content).forEach(function(inp){payload[inp.getAttribute('data-flag')]=inp.checked?1:0});
    $$('[data-space]',content).forEach(function(inp){if(inp.checked)payload.space_ids.push(Number(inp.getAttribute('data-space')))});
    var deptCfg=sudReadUserDepts(content,u);
    payload.primary_department_id=deptCfg.primary_department_id;
    payload.department_roles=deptCfg.department_roles;
    btn.disabled=true;
    var req=isEdit?TV.api('PUT','/api/users/'+user.id,payload):TV.api('POST','/api/users',payload);
    req.then(function(){
      TV.toast('成员已保存','ok');TV.closeModal();
      if(typeof TV.refreshMe==='function'){try{TV.refreshMe()}catch(e){}}
      stLoadUsers();
      if(typeof sdLoadMatrix==='function'){try{sdLoadMatrix()}catch(e){}}
      if(typeof TV.refreshDepartments==='function'){try{TV.refreshDepartments()}catch(e){}}
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}

/* ---------- 修改密码 ---------- */
function stWirePassword(){
  var btn=$('#stPwdSave');if(!btn)return;
  btn.onclick=function(){
    var oldEl=$('#stPwdOld');var newEl=$('#stPwdNew');var new2El=$('#stPwdNew2');
    var oldPwd=oldEl?oldEl.value:'';var newPwd=newEl?newEl.value:'';var new2=new2El?new2El.value:'';
    if(!oldPwd||!newPwd){TV.toast('请填写原密码与新密码','warn');return}
    if(newPwd!==new2){TV.toast('两次输入的新密码不一致','warn');return}
    if(newPwd.length<6){TV.toast('新密码至少需要 6 位','warn');return}
    btn.disabled=true;
    TV.api('POST','/api/auth/password',{old_password:oldPwd,new_password:newPwd}).then(function(){
      btn.disabled=false;
      if(oldEl)oldEl.value='';if(newEl)newEl.value='';if(new2El)new2El.value='';
      TV.toast('密码已修改','ok');
      if(typeof TV.refreshMe==='function'){try{TV.refreshMe()}catch(e){}}
    }).catch(function(e){btn.disabled=false;TV.toast(e.message||'修改密码失败','err')});
  };
}

async function stRender(root){
  if(!(TV.state&&TV.state.me)){
    try{var fresh=await TV.api('GET','/api/auth/me');if(TV.state&&fresh)TV.state.me=fresh}catch(e){}
  }
  root.innerHTML=ST_HTML;
  stMountAiCard();
  var admin=isAdmin();
  $$('.st-admin',root).forEach(function(el){
    if(admin)el.removeAttribute('hidden');else el.setAttribute('hidden','hidden');
  });
  var notice=$('#stNotice');
  if(notice){if(admin)notice.setAttribute('hidden','hidden');else notice.removeAttribute('hidden')}
  stWirePassword();
  var pwdCard=$('#stPwdCard',root);
  if(!admin){if(pwdCard)pwdCard.removeAttribute('hidden');return}
  if(typeof stResetTabLoads==='function')stResetTabLoads();
  if(typeof stWireAdmin==='function')stWireAdmin();
  if(typeof sdInit==='function')sdInit(root);
  var addBtn=$('#stUserAdd');
  if(addBtn)addBtn.onclick=function(){stUserModal(null)};
  var body=$('#stUserBody');
  if(body)body.onclick=function(ev){
    var t=ev.target;
    var ab=t&&t.closest?t.closest('[data-user-approve]'):null;
    if(ab){stApproveUser(Number(ab.getAttribute('data-user-approve')),ab);return}
    var eb=t&&t.closest?t.closest('[data-user-edit]'):null;
    if(eb){
      var uid=Number(eb.getAttribute('data-user-edit'));
      var row=(stState.users||[]).filter(function(x){return Number(x.id)===uid})[0];
      if(row)stUserModal(row);
      return;
    }
    var db=t&&t.closest?t.closest('[data-user-del]'):null;
    if(db){
      var did=Number(db.getAttribute('data-user-del'));
      TV.confirmDialog('删除成员','删除后该账号将无法登录，且其个人会话会被一并清理，确定删除吗？').then(function(yes){
        if(!yes)return;
        TV.api('DELETE','/api/users/'+did).then(function(){
          TV.toast('成员已删除','ok');stLoadUsers();
        }).catch(function(e){TV.toast(e.message||'删除失败','err')});
      });
    }
  };
  if(typeof stWireTabs==='function')stWireTabs(root);
}

TV.registerView('settings',{render:function(root){return stRender(root)}});
`

export const settingsViewJs = [settingsCoreJs, settingsAdminJs, settingsModelsJs, settingsMonitorJs, settingsDeptsJs, settingsUserDeptsJs, settingsRegisterJs, settingsTabsJs, settingsAiPolicyJs, '\n})();\n'].join('\n')
