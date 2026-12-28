/**
 * 登录页成员自助注册模块：按 /api/auth/register-config 动态展示注册入口与表单。
 * 暴露 TV.authRegister = { mountLoginFooter(onLoggedIn, onBackToLogin) }。
 */
export const registerAuthJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc;
function $(id){ return document.getElementById(id); }

async function fetchJson(method, path, body){
  var opts = { method: method, credentials: 'same-origin', headers: {} };
  if (body !== undefined && body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  var res = await fetch(path, opts);
  var json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  if (!res.ok || !json || json.ok === false) {
    throw new Error((json && (json.error || json.message)) || '操作失败，请稍后重试');
  }
  return json.data;
}

function renderRegisterForm(cfg, onLoggedIn, onBackToLogin){
  var card = document.querySelector('#tv-login-root .tv-login-card');
  if (!card) return;
  var depts = Array.isArray(cfg.departments) ? cfg.departments : [];
  var defDept = cfg.defaultDeptId ? String(cfg.defaultDeptId) : '';
  var deptOpts = '<option value=""' + (defDept === '' ? ' selected' : '') + '>暂不指定 / 公共</option>';
  for (var i = 0; i < depts.length; i++) {
    var d = depts[i] || {};
    var id = String(d.id || '');
    if (!id) continue;
    deptOpts += '<option value="' + esc(id) + '"' + (defDept === id ? ' selected' : '') + '>' + esc(d.name || d.code || ('部门 #' + id)) + '</option>';
  }
  var reqApproval = Boolean(cfg.requireApproval);
  var reqInvite = Boolean(cfg.requireInviteCode);
  var hintHtml = reqApproval
    ? '<div class="tv-muted" style="font-size:12px;margin-bottom:8px;padding:6px 8px;background:var(--amber-soft);border-radius:6px;color:var(--amber)">提交后需管理员审核通过方可登录</div>'
    : '';
  card.innerHTML = '<div class="tv-login-brand"><img src="/assets/logo-full.png" alt="TeamVault" class="tv-login-logo"></div>'
    + '<p class="tv-login-sub">成员自助注册</p>'
    + hintHtml
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-user">用户名（2-32 位字母/数字/下划线/中文）</label>'
    + '<input class="tv-input" id="tv-reg-user" autocomplete="username"></div>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-name">姓名 / 称呼（选填，默认同用户名）</label>'
    + '<input class="tv-input" id="tv-reg-name"></div>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-dept">申请所属部门</label>'
    + '<select class="tv-select" id="tv-reg-dept" style="width:100%">' + deptOpts + '</select></div>'
    + (reqInvite
      ? '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-code">企业注册邀请码</label>'
        + '<input class="tv-input" id="tv-reg-code" autocomplete="off"></div>'
      : '')
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-pass">设置登录密码（至少 6 位）</label>'
    + '<input class="tv-input" id="tv-reg-pass" type="password" autocomplete="new-password"></div>'
    + '<div class="tv-login-field"><label class="tv-muted" for="tv-reg-pass2">确认登录密码</label>'
    + '<input class="tv-input" id="tv-reg-pass2" type="password" autocomplete="new-password"></div>'
    + '<div class="tv-login-err" id="tv-reg-err"></div>'
    + '<button type="button" class="tv-btn tv-btn-primary" id="tv-reg-submit" style="width:100%">'
    + (reqApproval ? '提交注册申请' : '注册并登录') + '</button>'
    + '<div style="margin-top:12px;text-align:center">'
    + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tv-reg-back">已有账号？返回登录</button></div>';

  var userEl = $('tv-reg-user'), nameEl = $('tv-reg-name'), deptEl = $('tv-reg-dept');
  var codeEl = $('tv-reg-code'), passEl = $('tv-reg-pass'), pass2El = $('tv-reg-pass2');
  var errEl = $('tv-reg-err'), submitBtn = $('tv-reg-submit'), backBtn = $('tv-reg-back');

  if (backBtn) backBtn.onclick = function(){
    if (typeof onBackToLogin === 'function') onBackToLogin({});
  };

  function submit(){
    var username = userEl ? String(userEl.value || '').trim() : '';
    var displayName = nameEl ? String(nameEl.value || '').trim() : '';
    var deptVal = deptEl ? String(deptEl.value || '').trim() : '';
    var inviteCode = codeEl ? String(codeEl.value || '').trim() : '';
    var password = passEl ? String(passEl.value || '') : '';
    var password2 = pass2El ? String(pass2El.value || '') : '';
    if (!username || username.length < 2 || username.length > 32) {
      if (errEl) errEl.textContent = '用户名需为 2-32 位字母、数字、下划线或中文';
      return;
    }
    if (reqInvite && !inviteCode) {
      if (errEl) errEl.textContent = '请输入企业注册邀请码';
      return;
    }
    if (password.length < 6) {
      if (errEl) errEl.textContent = '登录密码至少需要 6 位';
      return;
    }
    if (password !== password2) {
      if (errEl) errEl.textContent = '两次输入的登录密码不一致';
      return;
    }
    if (errEl) errEl.textContent = '';
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '正在提交…'; }
    var payload = {
      username: username,
      displayName: displayName || username,
      password: password,
      departmentId: deptVal ? Number(deptVal) : null
    };
    if (reqInvite) payload.inviteCode = inviteCode;
    fetchJson('POST', '/api/auth/register', payload).then(function(res){
      res = res || {};
      if (res.pendingApproval === true) {
        var msg = res.message || '注册申请已提交，请等待管理员审核通过后登录';
        if (typeof onBackToLogin === 'function') onBackToLogin({ username: username, notice: msg });
        return;
      }
      return fetchJson('GET', '/api/auth/me').then(function(me){
        if (typeof onLoggedIn === 'function') onLoggedIn(me);
        if (TV.toast) TV.toast('注册成功，欢迎加入 TeamVault', 'ok');
      });
    }).catch(function(e){
      if (errEl) errEl.textContent = (e && e.message) || '注册失败，请稍后重试';
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = reqApproval ? '提交注册申请' : '注册并登录';
      }
    });
  }
  if (submitBtn) submitBtn.onclick = submit;
  if (pass2El) pass2El.onkeydown = function(ev){ if (ev.key === 'Enter') submit(); };
  if (userEl && typeof userEl.focus === 'function') userEl.focus();
}

function mountLoginFooter(onLoggedIn, onBackToLogin){
  var slot = $('tv-login-reg-slot');
  if (!slot) return;
  slot.innerHTML = '';
  fetch('/api/auth/register-config', { credentials: 'same-origin' }).then(function(res){
    if (!res.ok) return null;
    return res.json();
  }).then(function(json){
    var data = (json && json.ok !== false && json.data) ? json.data : null;
    if (!data || !data.enabled) return;
    var cur = $('tv-login-reg-slot');
    if (!cur) return;
    cur.innerHTML = '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="tv-login-reg-open">还没有账号？立即注册</button>';
    var btn = $('tv-login-reg-open');
    if (btn) btn.onclick = function(){ renderRegisterForm(data, onLoggedIn, onBackToLogin); };
  }).catch(function(){ /* 注册配置不可用时静默隐藏入口 */ });
}

TV.authRegister = { mountLoginFooter: mountLoginFooter };
})();
`
