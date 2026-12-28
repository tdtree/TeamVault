/**
 * 设置视图附五：企业自助注册策略与待审核成员一键通过。
 * 导出的 JS 片段被 settings.ts 拼进同一个闭包，复用 esc/$/$$/TV 与 stLoadUsers / sdLoadMatrix。
 */
export const settingsRegisterJs = String.raw`
function stRegDeptOpts(depts, selectedId){
  var cur = selectedId ? String(selectedId) : '';
  var html = '<option value=""' + (cur === '' ? ' selected' : '') + '>无（仅公共知识库）</option>';
  (depts || []).forEach(function(d){
    if (!d || d.enabled === false || d.enabled === 0) return;
    var id = String(d.id || '');
    if (!id) return;
    html += '<option value="' + esc(id) + '"' + (cur === id ? ' selected' : '') + '>'
      + esc(d.name || d.code || ('部门 #' + id)) + '</option>';
  });
  return html;
}
function stRenderRegPolicy(cfg, depts){
  var box = $('#stRegPolicyBox');
  if (!box) return;
  cfg = cfg || {};
  var allow = Boolean(cfg.allow_self_register);
  var reqApp = cfg.register_require_approval !== undefined ? Boolean(cfg.register_require_approval) : true;
  var defDept = cfg.register_default_dept_id || '';
  var code = cfg.register_invite_code || '';
  var codeHint = cfg.invite_code_set ? '已设置，留空不修改' : '留空不限';
  box.innerHTML = '<div style="background:var(--surface-2);padding:8px 10px;border-radius:6px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">'
    + '<b style="font-size:12.5px">自助注册策略</b>'
    + '<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;cursor:pointer;font-size:12.5px">'
    + '<input type="checkbox" id="stRegAllow"' + (allow ? ' checked' : '') + '><span>开放成员自助注册</span></label>'
    + '<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;cursor:pointer;font-size:12.5px">'
    + '<input type="checkbox" id="stRegApproval"' + (reqApp ? ' checked' : '') + '><span>新注册需管理员审核</span></label>'
    + '<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;font-size:12.5px"><span class="tv-muted">默认加入部门（只读）</span>'
    + '<select class="tv-select" id="stRegDept" style="min-width:130px">' + stRegDeptOpts(depts, defDept) + '</select></label>'
    + '<label class="tv-row" style="display:inline-flex;gap:4px;align-items:center;font-size:12.5px"><span class="tv-muted">注册邀请码</span>'
    + '<input class="tv-input" id="stRegCode" value="' + esc(code) + '" placeholder="' + esc(codeHint) + '" style="width:140px"></label>'
    + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="stRegSave">保存注册设置</button>'
    + '</div>';
  var btn = $('#stRegSave', box);
  if (btn) btn.onclick = function(){ stSaveRegPolicy(btn); };
}
async function stLoadRegPolicy(){
  var box = $('#stRegPolicyBox');
  if (!box) return;
  try {
    var [cfg, deptRes] = await Promise.all([
      TV.api('GET', '/api/settings/register'),
      TV.api('GET', '/api/departments').catch(function(){ return (TV.state && TV.state.departments) || []; })
    ]);
    var depts = Array.isArray(deptRes) ? deptRes : ((deptRes && deptRes.departments) || []);
    stRenderRegPolicy(cfg || {}, depts);
  } catch (e) {
    box.innerHTML = '<div style="background:var(--surface-2);padding:8px 10px;border-radius:6px" class="tv-muted">自助注册策略暂不可用：' + esc((e && e.message) || '请稍后重试') + '</div>';
  }
}
async function stSaveRegPolicy(btn){
  var box = $('#stRegPolicyBox');
  if (!box) return;
  var allowEl = $('#stRegAllow', box);
  var appEl = $('#stRegApproval', box);
  var deptEl = $('#stRegDept', box);
  var codeEl = $('#stRegCode', box);
  var dv = deptEl ? String(deptEl.value || '').trim() : '';
  var payload = {
    allow_self_register: Boolean(allowEl && allowEl.checked),
    register_require_approval: Boolean(appEl && appEl.checked),
    register_default_dept_id: dv ? Number(dv) : null,
    register_invite_code: codeEl ? String(codeEl.value || '').trim() : ''
  };
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    var res = await TV.api('PUT', '/api/settings/register', payload);
    TV.toast('自助注册设置已保存', 'ok');
    var depts = (TV.state && Array.isArray(TV.state.departments)) ? TV.state.departments : [];
    stRenderRegPolicy(res || payload, depts);
  } catch (e) {
    btn.disabled = false; btn.textContent = '保存注册设置';
    TV.toast((e && e.message) || '保存注册设置失败', 'err');
  }
}
function stApproveUser(uid, btn){
  if (!uid) return;
  if (btn) { btn.disabled = true; btn.textContent = '审核中…'; }
  TV.api('POST', '/api/users/' + uid + '/approve', {}).then(function(){
    TV.toast('已审核通过并启用该成员账号', 'ok');
    stLoadUsers();
    if (typeof sdLoadMatrix === 'function') { try { sdLoadMatrix(); } catch (e) {} }
  }).catch(function(e){
    if (btn) { btn.disabled = false; btn.textContent = '通过审核'; }
    TV.toast((e && e.message) || '审核失败', 'err');
  });
}
`
