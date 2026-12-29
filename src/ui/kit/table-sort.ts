/**
 * 共享高密度报表排序辅助器：默认最新优先，支持点击表头按数字/金额/百分比/日期/文本排序。
 * 空值在升降序下均沉底；无任何外网依赖与工程黑话。
 */
export const tableSortJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var esc = TV.esc || function(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];
  });
};
var state = {};
function get(k){ return state[k] || null; }
function reset(k){ delete state[k]; }
function toggle(k, col, defDir){
  var cur = state[k];
  if(!cur){
    if(defDir === 'desc') state[k] = { col: col, dir: 'asc' };
    else if(defDir === 'asc') state[k] = { col: col, dir: 'desc' };
    else state[k] = { col: col, dir: 'desc' };
  }else if(cur.col !== col){
    state[k] = { col: col, dir: 'desc' };
  }else if(cur.dir === 'desc'){
    state[k] = { col: col, dir: 'asc' };
  }else{
    delete state[k];
  }
  return state[k] || null;
}
function isEmpty(v){
  if(v === null || v === undefined) return true;
  var s = String(v).trim();
  return s === '' || s === '-';
}
function parseNum(v){
  if(typeof v === 'number') return isFinite(v) ? v : null;
  var s = String(v).trim().replace(/[,，\s¥￥元$%]/g, '');
  if(!/^-?\d+(\.\d+)?$/.test(s)) return null;
  var n = Number(s);
  return isFinite(n) ? n : null;
}
function parseDateMs(v){
  if(typeof v === 'number' && v > 1e11) return v;
  var s = String(v || '').trim();
  var m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(s);
  if(!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
}
function cmp(a, b, mode){
  var ae = isEmpty(a), be = isEmpty(b);
  if(ae && be) return 0;
  if(ae) return 1;
  if(be) return -1;
  if(mode === 'num'){
    var na = parseNum(a), nb = parseNum(b);
    if(na !== null && nb !== null) return na === nb ? 0 : (na < nb ? -1 : 1);
  }else if(mode === 'date'){
    var da = parseDateMs(a), db = parseDateMs(b);
    if(da !== null && db !== null) return da === db ? 0 : (da < db ? -1 : 1);
  }else if(mode !== 'text'){
    var d1 = parseDateMs(a), d2 = parseDateMs(b);
    if(d1 !== null && d2 !== null) return d1 === d2 ? 0 : (d1 < d2 ? -1 : 1);
    var n1 = parseNum(a), n2 = parseNum(b);
    if(n1 !== null && n2 !== null) return n1 === n2 ? 0 : (n1 < n2 ? -1 : 1);
  }
  return String(a).localeCompare(String(b), 'zh-CN');
}
function th(tableKey, colKey, label, cls, defDir){
  var cur = state[tableKey];
  var activeDir = (cur && cur.col === colKey) ? cur.dir : (!cur && defDir ? defDir : '');
  var isActive = Boolean(activeDir);
  var ind = activeDir === 'asc' ? '▲' : (activeDir === 'desc' ? '▼' : '↕');
  var fullCls = (cls ? cls + ' ' : '') + 'tv-th-sort' + (isActive ? ' active' : '');
  var tip = !isActive ? '点击按此列排序'
    : (activeDir === 'desc' ? '当前降序，点击切为升序' : '当前升序，点击恢复默认排序');
  var defAttr = defDir ? (' data-tsort-def="' + esc(defDir) + '"') : '';
  return '<th class="' + esc(fullCls.trim()) + '" data-tsort-table="' + esc(tableKey)
    + '" data-tsort-col="' + esc(colKey) + '"' + defAttr + ' title="' + esc(tip) + '">'
    + esc(label) + '<span class="tv-sort-ind" aria-hidden="true">' + ind + '</span></th>';
}
function sort(rows, tableKey, spec, defaultCol, defaultDir){
  var list = Array.isArray(rows) ? rows.slice() : [];
  if(list.length < 2) return list;
  var cur = state[tableKey];
  var hasCur = cur && spec && spec[cur.col];
  var col = hasCur ? cur.col : defaultCol;
  var dir = hasCur ? cur.dir : (defaultDir || 'desc');
  var cfg = (spec && col) ? spec[col] : null;
  var getter = typeof cfg === 'function' ? cfg : (cfg && cfg.get);
  var mode = (cfg && cfg.type) ? cfg.type : 'auto';
  if(!getter) return list;
  var sign = dir === 'asc' ? 1 : -1;
  var dec = list.map(function(r, i){
    return { r: r, i: i, v: getter(r), id: Number((r && r.id) || 0) };
  });
  dec.sort(function(x, y){
    var xe = isEmpty(x.v), ye = isEmpty(y.v);
    if(xe !== ye) return xe ? 1 : -1;
    var c = xe ? 0 : cmp(x.v, y.v, mode);
    if(c !== 0) return c * sign;
    if(x.id !== y.id) return y.id - x.id;
    return x.i - y.i;
  });
  return dec.map(function(d){ return d.r; });
}
function handleClick(ev, onChange){
  var t = ev && ev.target;
  var thEl = t && t.closest ? t.closest('[data-tsort-table]') : null;
  if(!thEl) return false;
  var tk = thEl.getAttribute('data-tsort-table') || '';
  var ck = thEl.getAttribute('data-tsort-col') || '';
  var dd = thEl.getAttribute('data-tsort-def') || '';
  if(!tk || !ck) return false;
  toggle(tk, ck, dd);
  if(typeof onChange === 'function') onChange(tk, ck);
  return true;
}
TV.tableSort = { state: state, get: get, toggle: toggle, reset: reset, th: th, sort: sort, handleClick: handleClick };
})();
`
