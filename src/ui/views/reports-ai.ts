/**
 * 业务板块决策报表 · AI 自适应规划报表与决策简报渲染模块。
 * 支持任意行业动态列渲染、核验徽标、证据抽屉入口与可折叠高管摘要条。
 */
export const reportsAiJs = String.raw`
function rpAiIsAdmin(){ return Boolean(TV.can && TV.can('is_admin')); }
function rpAiCanEditRow(){ return Boolean(TV.can && (TV.can('is_admin') || TV.can('can_edit_ledger'))); }
function rpAiMoney(v){
  var n = Number(String(v == null ? '' : v).replace(/[,，\s¥￥]/g, ''));
  if(!isFinite(n)) return esc(v == null || v === '' ? '-' : String(v));
  return rpMoney(n);
}
function rpAiAggVal(m){
  if(!m) return '-';
  if(m.type === 'money') return rpCompactMoney(m.value);
  if(m.type === 'percent') return m.value + '%';
  return String(m.value);
}
function rpAiVerBadge(row){
  var locked = Array.isArray(row.human_locked_fields) && row.human_locked_fields.length > 0;
  if(locked) return '<span class="tv-badge blue" title="含人工纠偏锁定字段">已纠偏</span>';
  if(row.verification_status === 'verified') return '<span class="tv-badge green" title="关键数值/日期已在原文核验">已核验</span>';
  if(row.verification_status === 'unverified' || row.status === 'needs_review') return '<span class="tv-badge red" title="存在未在原文匹配到的数值，请人工复核">待复核</span>';
  return '<span class="tv-badge amber" title="部分字段或文本依据待抽检">部分</span>';
}
function rpAiCellHtml(col, val, row){
  if(val === null || val === undefined || val === '') return '<span class="tv-muted">-</span>';
  var t = col.type || 'text';
  if(t === 'money') return rpAiMoney(val);
  if(t === 'date') return '<span class="tv-num">' + esc(String(val).slice(0, 10)) + '</span>';
  if(t === 'count') return '<span class="tv-num">' + esc(String(val)) + '</span>';
  if(t === 'percent'){
    var p = Math.max(0, Math.min(100, Number(String(val).replace(/%/g, '')) || 0));
    return '<div class="tv-row" style="gap:4px;flex-wrap:nowrap;min-width:74px"><div class="tv-wb-bar-mini" style="flex:1;min-width:36px"><span style="width:' + p + '%;background:' + (p >= 100 ? 'var(--green)' : 'var(--primary)') + '"></span></div><span class="tv-num" style="font-size:11px">' + p + '%</span></div>';
  }
  if(t === 'status' || t === 'badge'){
    var s = String(val);
    var cls = /高|红|逾期|风险|异常|终止|驳回|超期|失败|未退/.test(s) ? 'red'
      : (/中|黄|待|部分|进行|施工|跟进|警告/.test(s) ? 'amber'
      : (/完成|已退|已收|已核|闭环|通过|正常|绿|低/.test(s) ? 'green' : 'blue'));
    return '<span class="tv-badge ' + cls + '">' + esc(s) + '</span>';
  }
  if(t === 'list'){
    var arr = Array.isArray(val) ? val : String(val).split(/[,，、;；]/).filter(Boolean);
    return TV.fitTextHtml(arr.join(' · '), { maxW: 190 });
  }
  if(t === 'link_ref'){
    var ref = String(val);
    var isDirect = new RegExp('^(nas:|blo' + 'b:|output:)').test(ref);
    if(isDirect) return '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(ref) + '" data-preview-title="' + esc(col.label) + '">预览</button>';
    return TV.fitTextHtml(ref, { maxW: 160, muted: true });
  }
  if(t === 'long_text') return TV.fitTextHtml(String(val), { maxW: 240, muted: false });
  var isPrimary = Boolean(col.primary);
  var locked = Array.isArray(row.human_locked_fields) && row.human_locked_fields.indexOf(col.key) >= 0;
  return TV.fitTextHtml(String(val), { bold: isPrimary, maxW: isPrimary ? 230 : 190 }) + (locked ? ' <span class="tv-muted" style="font-size:10px">[锁]</span>' : '');
}
function rpAiBriefingKpisHtml(aiHub){
  var isAdmin = rpAiIsAdmin();
  var corpus = (aiHub && aiHub.corpus) || {};
  var boards = (aiHub && Array.isArray(aiHub.boards)) ? aiHub.boards : [];
  var tel = (aiHub && aiHub.telemetry) || {};
  var openFb = Number((aiHub && aiHub.openFeedbackCount) || 0);
  var rowSum = boards.reduce(function(s, b){ return s + Number((b.stats && b.stats.rowCount) || 0); }, 0);
  return '<span class="tv-wb-kpi"><span class="tv-muted">可分析文档</span><b>' + Number(corpus.totalKbDocs || 0) + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">已分类</span><b style="color:var(--green)">' + Number(corpus.classifiedDocs || 0) + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">AI报表</span><b>' + boards.length + '</b></span>'
    + '<span class="tv-wb-kpi"><span class="tv-muted">汇总记录</span><b>' + rowSum + '</b></span>'
    + (isAdmin
      ? ('<span class="tv-wb-kpi"><span class="tv-muted">缓存命中</span><b style="color:var(--primary)">' + Number(tel.cacheHitRate || 0) + '%</b></span>'
        + '<button type="button" class="tv-kpi-pill" data-rp-open-skills="feedback"><span class="tv-muted">待提炼纠偏</span><b style="color:' + (openFb > 0 ? 'var(--amber)' : 'var(--green)') + '">' + openFb + '</b></button>'
        + '<span class="tv-muted" style="margin-left:auto">AI自主规划 · 人工只需纠偏即可迭代技能</span>')
      : '<span class="tv-muted" style="margin-left:auto">只读视图 · 仅展示您有权限的数据</span>');
}
function rpAiBriefingHtml(aiHub){
  var isAdmin = rpAiIsAdmin();
  var boards = (aiHub && Array.isArray(aiHub.boards)) ? aiHub.boards : [];
  var brief = aiHub && aiHub.briefing;
  var run = aiHub && aiHub.latestRun;
  var h = '<div style="padding:8px;display:flex;flex-direction:column;gap:8px">';
  if(brief && brief.briefing_md){
    var risks = Array.isArray(brief.risks) ? brief.risks : [];
    var prios = Array.isArray(brief.priorities) ? brief.priorities : [];
    h += '<div class="tv-card" style="padding:8px 11px;border-left:3px solid var(--primary);background:var(--card)">'
      + '<div class="tv-row" style="gap:6px;margin-bottom:4px">'
      + '<b style="font-size:13px">' + esc(brief.title || '全板块决策简报') + '</b>'
      + (brief.model_used ? ('<span class="tv-badge">' + esc(brief.model_used) + '</span>') : '')
      + '<span style="flex:1"></span>'
      + (isAdmin ? '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-ai-run="summarize">刷新简报</button>' : '')
      + '</div>'
      + '<div style="font-size:12px;line-height:1.5;white-space:pre-wrap">' + esc(brief.briefing_md) + '</div>'
      + (risks.length ? ('<div class="tv-row" style="gap:5px;margin-top:5px;flex-wrap:wrap">' + risks.slice(0, 5).map(function(r){ return '<span class="tv-badge ' + (r.level === 'high' ? 'red' : 'amber') + '">风险: ' + esc(r.text || '') + '</span>'; }).join('') + '</div>') : '')
      + (prios.length ? ('<div class="tv-row" style="gap:6px;margin-top:5px;flex-wrap:wrap;font-size:11.5px">' + prios.slice(0, 4).map(function(p){ return '<span class="tv-badge blue">优先: ' + esc(p.text || '') + (p.board ? (' [' + esc(p.board) + ']') : '') + '</span>'; }).join('') + '</div>') : '')
      + '</div>';
  }
  if(run && (run.status === 'skipped_no_llm' || run.status === 'failed')){
    var errText = isAdmin
      ? (esc(run.error_msg || '在线大模型尚未就绪') + ' · <a href="#/settings?tab=models">前往配置模型</a>')
      : (run.status === 'skipped_no_llm' ? '在线大模型尚未就绪，请联系管理员配置模型' : '最近一次分析更新未完成，请联系管理员排查');
    h += '<div class="tv-card" style="padding:7px 10px;border-color:var(--amber);background:var(--amber-soft);color:var(--amber);font-size:12px">'
      + errText + '</div>';
  }
  if(!boards.length){
    h += '<div class="tv-card" style="padding:18px;text-align:center;background:var(--surface-2)">'
      + '<b style="font-size:13.5px">尚未生成 AI 自主规划报表</b>'
      + '<p class="tv-muted" style="margin:6px 0 10px">'
      + (isAdmin
        ? '在顶部输入你想关注的业务目标（也可留空），点击「AI 规划生成」，大模型会自动扫描已授权知识库目录分布、挂载对应技能、规划专属报表结构并抽取证据汇总。'
        : '请联系管理员运行「AI 规划生成」，生成后即可在此查看您权限范围内的分析报表。')
      + '</p>'
      + '<div class="tv-row" style="justify-content:center;gap:6px">'
      + (isAdmin ? '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-rp-ai-run="full">立即全自动规划生成</button>' : '')
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-open-skills="skills">' + (isAdmin ? '查看/挂载分析技能' : '查看分析技能') + '</button>'
      + '</div></div>';
  }else{
    h += '<div class="tv-dept-ov-grid" style="padding:0">' + boards.map(function(b){
      var st = b.stats || {};
      var sm = b.summary || {};
      var rCnt = Array.isArray(sm.key_risks) ? sm.key_risks.length : 0;
      var mHtml = (st.metrics || []).slice(0, 3).map(function(m){
        return '<span class="tv-badge" style="background:var(--surface-2);color:var(--muted)">' + esc(m.label) + ' <b style="color:var(--text);font-family:var(--font-mono)">' + esc(rpAiAggVal(m)) + '</b></span>';
      }).join('');
      return '<div class="tv-dept-ov-card">'
        + '<div class="tv-row" style="gap:5px;flex-wrap:nowrap">'
        + '<b style="font-size:13px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(b.name) + '</b>'
        + '<span class="tv-badge blue">' + esc(b.sector_group || '综合') + '</span>'
        + (rCnt ? ('<span class="tv-badge red">风险' + rCnt + '</span>') : '')
        + '</div>'
        + '<div class="tv-muted" style="font-size:11.5px;min-height:18px">' + esc(sm.headline || b.description || '点击进入明细表') + '</div>'
        + '<div class="tv-dept-ov-metrics">'
        + '<span class="tv-badge" style="background:var(--surface-2)">记录 <b>' + Number(st.rowCount || 0) + '</b></span>'
        + (Number(st.needsReviewCount || 0) > 0 ? ('<span class="tv-badge red">待复核 ' + st.needsReviewCount + '</span>') : '')
        + (Number(st.humanLockedCount || 0) > 0 ? ('<span class="tv-badge blue">已纠偏 ' + st.humanLockedCount + '</span>') : '')
        + mHtml + '</div>'
        + '<div class="tv-row" style="margin-top:auto;padding-top:4px;border-top:1px solid var(--border);gap:5px">'
        + '<span class="tv-muted" style="font-size:10.5px">v' + Number(b.schema_version || 1) + ' · 技能:' + ((b.mounted_skill_codes || []).length || 1) + '</span>'
        + '<span style="flex:1"></span>'
        + (isAdmin ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-aiboard-edit="' + esc(b.id) + '">调结构</button>') : '')
        + '<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" data-rp-tab="ai:' + esc(b.id) + '">打开报表</button>'
        + '</div></div>';
    }).join('') + '</div>';
  }
  return h + '</div>';
}
function rpAiBoardKpisHtml(board, filter){
  var isAdmin = rpAiIsAdmin();
  var st = board.stats || {};
  function pill(fk, label, val, cls){
    return '<button type="button" class="tv-kpi-pill' + (filter === fk ? ' active' : '') + '" data-rp-filter="' + esc(fk) + '">'
      + '<span class="tv-muted">' + esc(label) + '</span>'
      + '<b' + (cls ? (' style="color:var(--' + cls + ')"') : '') + '>' + esc(val) + '</b></button>';
  }
  var h = '<span class="tv-wb-kpi"><span class="tv-muted">记录</span><b>' + Number(st.rowCount || 0) + '</b></span>'
    + (st.metrics || []).map(function(m){
      return '<span class="tv-wb-kpi"><span class="tv-muted">' + esc(m.label) + '</span><b>' + esc(rpAiAggVal(m)) + '</b></span>';
    }).join('')
    + pill('ai_verified', '已核验', Number(st.verifiedCount || 0) + '条', 'green')
    + pill('ai_review', '待复核', Number(st.needsReviewCount || 0) + '条', Number(st.needsReviewCount || 0) > 0 ? 'red' : '')
    + pill('ai_locked', '已纠偏', Number(st.humanLockedCount || 0) + '条', 'blue')
    + '<span style="flex:1"></span>'
    + (isAdmin
      ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-aiboard-run="' + esc(board.id) + '">重抽本表</button>'
        + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-aiboard-edit="' + esc(board.id) + '">调结构与技能</button>')
      : '');
  return h;
}
function rpAiRowLatestDate(row, dateCols){
  var best = '';
  var rd = (row && row.row_data) || {};
  (dateCols || []).forEach(function(ck){
    var v = String(rd[ck] || '').trim().slice(0, 19);
    if(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(v) && v > best) best = v;
  });
  var tl = (row && Array.isArray(row.timeline) && row.timeline[0]) || null;
  if(tl && tl.date){
    var tv = String(tl.date).trim().slice(0, 19);
    if(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(tv) && tv > best) best = tv;
  }
  return best || (row && row.updated_at ? Number(row.updated_at) : '');
}
function rpAiIsSortable(c){
  var t = (c && c.type) || 'text';
  if(t === 'long_text' || t === 'link_ref' || t === 'list') return false;
  if(t === 'text' && !c.primary) return false;
  return true;
}
function rpAiBoardHtml(board, filter, activeRowId){
  var cols = Array.isArray(board.columns) ? board.columns : [];
  var allRows = Array.isArray(board.rows) ? board.rows : [];
  var rows = allRows.filter(function(r){
    if(filter === 'ai_verified') return r.verification_status === 'verified';
    if(filter === 'ai_review') return r.status === 'needs_review' || r.verification_status === 'unverified';
    if(filter === 'ai_locked') return Array.isArray(r.human_locked_fields) && r.human_locked_fields.length > 0;
    return true;
  });
  var tk = 'rp_ai_' + board.id;
  var dateCols = cols.filter(function(c){ return c.type === 'date'; }).map(function(c){ return c.key; });
  var defCol = '_latest';
  if(dateCols.length && rows.length){
    var hitCnt = rows.filter(function(r){ return String(((r.row_data||{})[dateCols[0]]) || '').trim() !== ''; }).length;
    if(hitCnt * 2 >= rows.length) defCol = dateCols[0];
  }
  var spec = {
    _latest: { type:'date', get:function(r){ return rpAiRowLatestDate(r, dateCols); } },
    _tl: { type:'num', get:function(r){ return Array.isArray(r.timeline) ? r.timeline.length : 0; } },
    _ver: { type:'text', get:function(r){ return r.verification_status || ''; } }
  };
  cols.forEach(function(c){
    if(!rpAiIsSortable(c)) return;
    var t = c.type || 'text';
    var st = (t === 'money' || t === 'count' || t === 'percent') ? 'num' : (t === 'date' ? 'date' : 'text');
    spec[c.key] = { type: st, get: function(r){ return (r.row_data || {})[c.key]; } };
  });
  if(TV.tableSort) rows = TV.tableSort.sort(rows, tk, spec, defCol, 'desc');
  var sm = board.summary || {};
  var sumBar = '';
  if(sm.headline || sm.summary_md){
    var risks = Array.isArray(sm.key_risks) ? sm.key_risks : [];
    sumBar = '<div style="padding:4px 9px;background:var(--primary-soft);border-bottom:1px solid var(--border);font-size:11.5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
      + '<span class="tv-badge blue">AI摘要</span><b>' + esc(sm.headline || '') + '</b>'
      + (sm.summary_md ? ('<span class="tv-muted" style="flex:1;min-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(sm.summary_md) + '">' + esc(sm.summary_md) + '</span>') : '')
      + risks.slice(0, 2).map(function(rk){ return '<span class="tv-badge ' + (rk.level === 'high' ? 'red' : 'amber') + '">' + esc(rk.text || '') + '</span>'; }).join('')
      + '</div>';
  }
  var canEditRow = rpAiCanEditRow();
  var isAdmin = rpAiIsAdmin();
  var h = sumBar + '<table class="tv-table tv-table-dense"><thead><tr>'
    + cols.map(function(c, idx){
      var cls = (idx === 0 ? 'tv-sticky-col' : '') + (c.type === 'money' || c.type === 'count' ? ' num' : '');
      if(TV.tableSort && rpAiIsSortable(c)) return TV.tableSort.th(tk, c.key, c.label, cls, c.key === defCol ? 'desc' : '');
      return '<th class="' + cls.trim() + '">' + esc(c.label) + '</th>';
    }).join('')
    + (TV.tableSort ? TV.tableSort.th(tk, '_tl', '时间线', 'num tv-col-sep', defCol === '_latest' ? '' : '') : '<th class="num tv-col-sep">时间线</th>')
    + (TV.tableSort ? TV.tableSort.th(tk, '_ver', '核验', '', '') : '<th>核验</th>')
    + '<th class="tv-col-sep">' + (canEditRow ? '原件 / 纠偏' : '原件 / 详情') + '</th></tr></thead><tbody>';
  if(!rows.length){
    return h + '<tr><td colspan="' + (cols.length + 3) + '" class="tv-muted" style="text-align:center;padding:18px">' + (isAdmin ? '当前报表暂无匹配记录，可点击上方「重抽本表」或检查知识库分类纠偏。' : '当前报表暂无您有权限的记录。') + '</td></tr></tbody></table>';
  }
  rows.forEach(function(r){
    var sel = Number(activeRowId) === Number(r.id);
    var tlLen = Array.isArray(r.timeline) ? r.timeline.length : 0;
    var ref0 = (Array.isArray(r.source_refs) && r.source_refs[0]) || '';
    var directRef = new RegExp('^(nas:|blo' + 'b:|output:)').test(ref0);
    h += '<tr class="tv-wb-row-click' + (sel ? ' selected' : '') + '" data-rp-airow="' + esc(r.id) + '" data-rp-aibid="' + esc(board.id) + '">'
      + cols.map(function(c, idx){
        var cls = (idx === 0 ? 'tv-sticky-col' : '') + (c.type === 'money' || c.type === 'count' ? ' num' : '');
        return '<td class="' + cls.trim() + '">' + rpAiCellHtml(c, (r.row_data || {})[c.key], r) + '</td>';
      }).join('')
      + '<td class="num tv-col-sep">' + (tlLen > 0 ? ('<span class="tv-badge amber">' + tlLen + '</span>') : '<span class="tv-muted">-</span>') + '</td>'
      + '<td>' + rpAiVerBadge(r) + '</td>'
      + '<td class="tv-col-sep" style="white-space:nowrap">'
      + (directRef ? ('<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-preview-open="' + esc(ref0) + '" data-preview-title="源文档原件">原件</button> ') : '')
      + '<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" data-rp-airow="' + esc(r.id) + '" data-rp-aibid="' + esc(board.id) + '">' + (canEditRow ? '详情/纠偏' : '查看详情') + '</button>'
      + '</td></tr>';
  });
  return h + '</tbody></table>';
}
`
