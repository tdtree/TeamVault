/**
 * 业务板块决策报表 · 可挂载 Skills 管理、人工纠偏提炼迭代与文档分类纠偏弹窗。
 */
export const reportsSkillsJs = String.raw`
function rpOpenSkillsCenter(initialTab, onChanged){
  var isAdmin = Boolean(TV.can && TV.can('is_admin'));
  var initTab = (!isAdmin && initialTab === 'feedback') ? 'skills' : (initialTab || 'skills');
  var st = { tab: initTab, skills: [], feedback: [], clsDocs: [], boards: [] };
  var c = TV.modal(isAdmin ? '分析技能挂载与自适应纠偏中心' : '分析技能与文档归类（只读）', '<p class="tv-muted">正在加载…</p>');
  if(!c) return;
  var modalEl = c.closest('.tv-modal');
  if(modalEl) modalEl.style.width = 'min(920px,95vw)';

  async function load(){
    try{
      var reqs = [
        TV.api('GET', '/api/ai-reports/skills'),
        TV.api('GET', '/api/ai-reports/docs/classifications?limit=80'),
        TV.api('GET', '/api/ai-reports/hub')
      ];
      if(isAdmin) reqs.push(TV.api('GET', '/api/ai-reports/feedback?status=open&limit=60'));
      var res = await Promise.all(reqs);
      st.skills = Array.isArray(res[0]) ? res[0] : [];
      st.clsDocs = Array.isArray(res[1]) ? res[1] : [];
      st.boards = (res[2] && Array.isArray(res[2].boards)) ? res[2].boards : [];
      st.feedback = (isAdmin && Array.isArray(res[3])) ? res[3] : [];
      render();
    }catch(e){ c.innerHTML = '<p class="tv-error">加载失败：' + esc((e && e.message) || '请重试') + '</p>'; }
  }

  function readonlyBanner(){
    if(isAdmin) return '';
    return '<div class="tv-card" style="padding:7px 10px;margin-bottom:8px;background:var(--surface-2);font-size:12px;color:var(--muted)">'
      + '当前为只读查看模式：仅展示您权限范围内的已启用分析技能与文档归类结果；新增、编辑、启停挂载、版本回滚、纠偏审核与分类改判仅系统管理员可操作。</div>';
  }

  function boardLabel(code){
    var hit = st.boards.filter(function(b){ return b.code === code; })[0];
    return hit ? hit.name : code;
  }

  function skillsHtml(){
    var h = '<div class="tv-row" style="margin-bottom:8px;gap:6px">'
      + '<span class="tv-muted" style="flex:1">每个技能是一份可版本化、可回滚的规则包，规划与抽取时按触发线索自动挂载。</span>'
      + (isAdmin ? '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="skNewBtn">+ 新建挂载技能</button>' : '')
      + '</div>'
      + '<table class="tv-table tv-table-dense"><thead><tr><th>技能名称</th><th>版本 / 来源</th><th>挂载</th><th class="num">命中 / 纠偏</th><th>触发线索</th><th>操作</th></tr></thead><tbody>';
    if(!st.skills.length){
      return h + '<tr><td colspan="6" class="tv-muted" style="text-align:center;padding:18px">当前暂无您权限范围内已启用的分析技能。</td></tr></tbody></table>';
    }
    st.skills.forEach(function(s){
      var ori = s.origin === 'ai_evolved' ? '<span class="tv-badge amber">AI迭代</span>' : (s.origin === 'builtin' ? '<span class="tv-badge">预置</span>' : '<span class="tv-badge blue">自建</span>');
      var swHtml = isAdmin
        ? '<button type="button" class="tv-switch' + (s.enabled ? ' on' : '') + '" data-sk-toggle="' + esc(s.id) + '" data-sk-en="' + (s.enabled ? '1' : '0') + '"></button>'
        : ('<span class="tv-badge ' + (s.enabled ? 'green' : '') + '">' + (s.enabled ? '已启用' : '已停用') + '</span>');
      var actHtml = isAdmin
        ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sk-edit="' + esc(s.id) + '">编辑规则</button> '
          + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sk-ver="' + esc(s.id) + '">版本回滚</button>'
        : '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-sk-view="' + esc(s.id) + '">查看规则</button>';
      h += '<tr><td>' + TV.fitTextHtml(s.name, { bold:true, maxW:180 }) + '</td>'
        + '<td><span class="tv-badge blue">v' + s.version + '</span> ' + ori + '</td>'
        + '<td>' + swHtml + '</td>'
        + '<td class="num">' + Number(s.hit_count || 0) + ' / ' + Number(s.correction_count || 0) + '</td>'
        + '<td>' + TV.fitTextHtml(s.trigger_hints, { maxW:210, muted:true }) + '</td>'
        + '<td style="white-space:nowrap">' + actHtml + '</td></tr>';
    });
    return h + '</tbody></table>';
  }

  function feedbackHtml(){
    if(!isAdmin) return '';
    var skOpts = '<option value="0">自动铸造为新技能</option>' + st.skills.map(function(s){
      return '<option value="' + esc(s.id) + '">迭代至：' + esc(s.name) + '（v' + s.version + '）</option>';
    }).join('');
    var h = '<div class="tv-card" style="padding:8px;background:var(--surface-2);margin-bottom:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">'
      + '<select class="tv-select" id="fbTargetSk" style="height:26px;max-width:220px">' + skOpts + '</select>'
      + '<input class="tv-input" id="fbGuide" placeholder="可选补充指导，例如：以后统一保留含税总价" style="flex:1;min-width:180px;height:26px">'
      + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="fbEvolveBtn">AI 提炼纠偏迭代技能</button></div>';
    if(!st.feedback.length) return h + '<p class="tv-muted" style="text-align:center;padding:18px">当前暂无待提炼的人工纠偏记录。在报表行纠偏或文档改判后会自动进入这里。</p>';
    h += '<table class="tv-table tv-table-dense"><thead><tr><th>类型</th><th>人工纠偏说明</th><th>修正前</th><th>修正后</th><th>操作</th></tr></thead><tbody>';
    st.feedback.forEach(function(f){
      h += '<tr><td><span class="tv-badge">' + esc(f.target_type) + '</span></td>'
        + '<td>' + TV.fitTextHtml(f.note, { maxW:220 }) + '</td>'
        + '<td>' + TV.fitTextHtml(JSON.stringify(f.before || {}), { maxW:160, muted:true }) + '</td>'
        + '<td>' + TV.fitTextHtml(JSON.stringify(f.after || {}), { maxW:160 }) + '</td>'
        + '<td><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-fb-dis="' + esc(f.id) + '">忽略</button></td></tr>';
    });
    return h + '</tbody></table>';
  }

  function docsHtml(){
    if(!st.clsDocs.length) return '<p class="tv-muted" style="text-align:center;padding:18px">' + (isAdmin ? '暂无已分类文档，请先在报表中心运行「AI 规划生成」或「增量更新」。' : '当前暂无您权限范围内的已归类文档。') + '</p>';
    var h = '<table class="tv-table tv-table-dense"><thead><tr><th>文档标题</th><th>类型</th><th>当前归属报表</th><th>来源</th>'
      + (isAdmin ? '<th>调整归属</th>' : '') + '</tr></thead><tbody>';
    st.clsDocs.forEach(function(d){
      var names = (d.matched_board_codes || []).map(boardLabel).join('、') || '未纳入';
      h += '<tr><td>' + TV.fitTextHtml(d.title, { bold:true, maxW:180 }) + '</td>'
        + '<td>' + esc(d.doc_type || '-') + '</td>'
        + '<td>' + TV.fitTextHtml(names, { maxW:180, muted:true }) + '</td>'
        + '<td><span class="tv-badge ' + (d.source === 'manual' ? 'blue' : '') + '">' + (d.source === 'manual' ? '人工' : 'AI') + '</span></td>';
      if(isAdmin){
        var bOpts = st.boards.map(function(b){
          var checked = (d.matched_board_codes || []).indexOf(b.code) >= 0;
          return '<label style="margin-right:6px;font-size:11px;cursor:pointer"><input type="checkbox" data-dc-b="' + esc(d.doc_id) + ':' + esc(b.code) + '"' + (checked ? ' checked' : '') + '>' + esc(b.name) + '</label>';
        }).join('');
        h += '<td style="white-space:normal">' + bOpts + ' <button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-dc-save="' + esc(d.doc_id) + '">改判</button></td>';
      }
      h += '</tr>';
    });
    return h + '</tbody></table>';
  }

  function openSkillViewer(s){
    TV.modal('查看分析技能：' + s.name,
      '<div style="display:grid;gap:7px">'
      + '<div class="tv-row" style="gap:6px"><span class="tv-badge blue">v' + Number(s.version || 1) + '</span>'
      + '<span class="tv-badge ' + (s.enabled ? 'green' : '') + '">' + (s.enabled ? '已启用' : '已停用') + '</span>'
      + '<span class="tv-muted" style="font-size:12px">只读查看，仅系统管理员可编辑或回滚版本</span></div>'
      + '<div><span class="tv-muted" style="font-size:11.5px">用途简述：</span>' + esc(s.description || '-') + '</div>'
      + '<div><span class="tv-muted" style="font-size:11.5px">触发线索：</span>' + esc(s.trigger_hints || '-') + '</div>'
      + '<label class="tv-model-row"><span class="tv-muted">技能规则正文</span><textarea class="tv-textarea" rows="12" readonly style="font-family:var(--font-mono);font-size:12px;background:var(--surface-2)">' + esc(s.skill_md || '') + '</textarea></label></div>');
  }

  function openSkillEditor(existing){
    if(!isAdmin) return;
    var s = existing || { name:'', trigger_hints:'', description:'', skill_md:'# 技能名称\n\n## 抽取要点\n- \n' };
    var box = TV.modal(existing ? ('编辑技能：' + s.name) : '新建挂载分析技能',
      '<div style="display:grid;gap:7px">'
      + '<label class="tv-model-row"><span class="tv-muted">技能名称</span><input class="tv-input" id="skeName" value="' + esc(s.name) + '"></label>'
      + '<label class="tv-model-row"><span class="tv-muted">用途简述</span><input class="tv-input" id="skeDesc" value="' + esc(s.description || '') + '"></label>'
      + '<label class="tv-model-row"><span class="tv-muted">触发线索（关键词/文档类型）</span><input class="tv-input" id="skeHints" value="' + esc(s.trigger_hints || '') + '"></label>'
      + '<label class="tv-model-row"><span class="tv-muted">技能规则正文</span><textarea class="tv-textarea" rows="10" style="font-family:var(--font-mono);font-size:12px" id="skeMd">' + esc(s.skill_md || '') + '</textarea></label>'
      + '<div class="tv-row" style="justify-content:flex-end"><button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="skeSave">保存并生成新版本</button></div></div>');
    if(!box) return;
    box.querySelector('#skeSave').onclick = function(){
      var payload = {
        name: box.querySelector('#skeName').value.trim(),
        description: box.querySelector('#skeDesc').value.trim(),
        trigger_hints: box.querySelector('#skeHints').value.trim(),
        skill_md: box.querySelector('#skeMd').value
      };
      var p = existing ? TV.api('PUT', '/api/ai-reports/skills/' + existing.id, payload) : TV.api('POST', '/api/ai-reports/skills', payload);
      p.then(function(){
        TV.toast('技能已保存', 'ok'); rpOpenSkillsCenter('skills', onChanged);
      }).catch(function(e){ TV.toast((e && e.message) || '保存失败', 'err'); });
    };
  }

  function render(){
    var seg = '<div class="tv-sub-seg" style="margin-bottom:8px">'
      + '<button type="button" class="' + (st.tab === 'skills' ? 'active' : '') + '" data-skt="skills">已挂载技能（' + st.skills.length + '）</button>'
      + (isAdmin ? ('<button type="button" class="' + (st.tab === 'feedback' ? 'active' : '') + '" data-skt="feedback">人工纠偏队列（' + st.feedback.length + '）</button>') : '')
      + '<button type="button" class="' + (st.tab === 'docs' ? 'active' : '') + '" data-skt="docs">' + (isAdmin ? '文档分类纠偏' : '文档归类结果') + '（' + st.clsDocs.length + '）</button></div>';
    var body = (st.tab === 'feedback' && isAdmin) ? feedbackHtml() : (st.tab === 'docs' ? docsHtml() : skillsHtml());
    c.innerHTML = readonlyBanner() + seg + body;
    c.onclick = function(ev){
      var t = ev.target; if(!t || !t.closest) return;
      var tb = t.closest('[data-skt]');
      if(tb){
        var nextTab = tb.getAttribute('data-skt');
        if(nextTab === 'feedback' && !isAdmin) return;
        st.tab = nextTab; render(); return;
      }
      var vw = t.closest('[data-sk-view]');
      if(vw){ var vsk = st.skills.filter(function(x){ return Number(x.id) === Number(vw.getAttribute('data-sk-view')); })[0]; if(vsk) openSkillViewer(vsk); return; }
      if(!isAdmin) return;
      if(t.closest('#skNewBtn')){ openSkillEditor(null); return; }
      var tg = t.closest('[data-sk-toggle]');
      if(tg){
        var id = Number(tg.getAttribute('data-sk-toggle')), en = tg.getAttribute('data-sk-en') !== '1';
        TV.api('PUT', '/api/ai-reports/skills/' + id, { enabled: en }).then(function(){ load(); if(onChanged) onChanged(); }).catch(function(e){ TV.toast((e && e.message) || '操作失败', 'err'); }); return;
      }
      var ed = t.closest('[data-sk-edit]');
      if(ed){ var sk = st.skills.filter(function(x){ return Number(x.id) === Number(ed.getAttribute('data-sk-edit')); })[0]; if(sk) openSkillEditor(sk); return; }
      var vr = t.closest('[data-sk-ver]');
      if(vr){
        var sid = Number(vr.getAttribute('data-sk-ver'));
        TV.api('GET', '/api/ai-reports/skills/' + sid + '/versions').then(function(vers){
          var vb = TV.modal('技能版本历史与回滚', '<table class="tv-table tv-table-dense"><thead><tr><th>版本</th><th>变更摘要</th><th>来源</th><th>操作</th></tr></thead><tbody>'
            + (vers || []).map(function(v){ return '<tr><td><b>v' + v.version + '</b></td><td>' + esc(v.change_summary || '-') + '</td><td>' + esc(v.source || '-') + '</td><td><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rbv="' + v.version + '">回滚至此</button></td></tr>'; }).join('')
            + '</tbody></table>');
          if(vb) vb.onclick = function(e2){
            var rb = e2.target && e2.target.closest ? e2.target.closest('[data-rbv]') : null; if(!rb) return;
            TV.api('POST', '/api/ai-reports/skills/' + sid + '/rollback', { version: Number(rb.getAttribute('data-rbv')) }).then(function(){
              TV.toast('已回滚至 v' + rb.getAttribute('data-rbv'), 'ok'); rpOpenSkillsCenter('skills', onChanged);
            }).catch(function(e){ TV.toast((e && e.message) || '回滚失败', 'err'); });
          };
        }).catch(function(e){ TV.toast((e && e.message) || '读取版本失败', 'err'); }); return;
      }
      var dis = t.closest('[data-fb-dis]');
      if(dis){ TV.api('POST', '/api/ai-reports/feedback/' + dis.getAttribute('data-fb-dis') + '/dismiss', {}).then(function(){ load(); if(onChanged) onChanged(); }).catch(function(e){ TV.toast((e && e.message) || '操作失败', 'err'); }); return; }
      if(t.closest('#fbEvolveBtn')){
        var btn = t.closest('#fbEvolveBtn'); btn.disabled = true; btn.textContent = '提炼中…';
        var tid = Number((c.querySelector('#fbTargetSk') || {}).value || 0);
        var guide = String((c.querySelector('#fbGuide') || {}).value || '').trim();
        TV.api('POST', '/api/ai-reports/skills/evolve', { skillId: tid || undefined, instruction: guide || undefined }).then(function(r){
          TV.toast('技能已自适应迭代：' + ((r && r.changeSummary) || '新版本已生效'), 'ok');
          load(); if(onChanged) onChanged();
        }).catch(function(e){ btn.disabled = false; btn.textContent = 'AI 提炼纠偏迭代技能'; TV.toast((e && e.message) || '迭代失败', 'err'); });
        return;
      }
      var ds = t.closest('[data-dc-save]');
      if(ds){
        var did = Number(ds.getAttribute('data-dc-save')), picked = [];
        $$('[data-dc-b^="' + did + ':"]', c).forEach(function(cb){ if(cb.checked) picked.push(String(cb.getAttribute('data-dc-b')).split(':')[1]); });
        TV.api('POST', '/api/ai-reports/docs/' + did + '/reclassify', { boards: picked }).then(function(){
          TV.toast('分类已人工改判并记入纠偏队列', 'ok'); load(); if(onChanged) onChanged();
        }).catch(function(e){ TV.toast((e && e.message) || '改判失败', 'err'); });
      }
    };
  }
  load();
}
`
