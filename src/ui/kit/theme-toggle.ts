/**
 * 双主题切换：首屏防闪烁脚本（FOUC 防护）与 TV.theme 控制器。
 * 偏好存 localStorage.tv_theme（light / dark / system），首个 script 在首帧绘制前写入 data-theme。
 */
export const themeNoFoucScript = String.raw`
(function(){
  try{
    var raw = '';
    try{ raw = String(localStorage.getItem('tv_theme') || ''); }catch(e){ raw = ''; }
    var mode = (raw === 'light' || raw === 'dark') ? raw : 'system';
    var dark = mode === 'dark';
    if(mode === 'system'){
      dark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }catch(e){}
})();
`

export const themeToggleJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var KEY = 'tv_theme';
var ORDER = ['light', 'dark', 'system'];
function stored(){
  try{
    var v = String(localStorage.getItem(KEY) || '');
    return (v === 'light' || v === 'dark') ? v : 'system';
  }catch(e){ return 'system'; }
}
function media(){ try{ return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null; }catch(e){ return null; } }
function resolve(mode){
  var m = mode === 'light' || mode === 'dark' ? mode : stored();
  if(m === 'dark') return 'dark';
  if(m === 'light') return 'light';
  var q = media();
  return (q && q.matches) ? 'dark' : 'light';
}
function label(mode){ return mode === 'light' ? '浅色主题' : (mode === 'dark' ? '深色主题' : '跟随系统'); }
function iconOf(mode){ return mode === 'light' ? 'sun' : (mode === 'dark' ? 'moon' : 'monitor'); }
function paint(){
  var mode = stored();
  var btn = document.getElementById('tv-theme-btn');
  if(!btn) return;
  var svg = TV.icon ? TV.icon(iconOf(mode), 18) : '';
  if(svg) btn.innerHTML = svg;
  btn.setAttribute('aria-label', '切换外观（当前：' + label(mode) + '）');
  btn.setAttribute('title', '外观：' + label(mode));
}
function applyToDoc(mode){
  var resolved = resolve(mode);
  try{ document.documentElement.setAttribute('data-theme', resolved); }catch(e){}
  paint();
  return resolved;
}
TV.theme = {
  get: stored,
  resolve: resolve,
  set: function(mode, quiet){
    var next = (mode === 'light' || mode === 'dark') ? mode : 'system';
    try{ localStorage.setItem(KEY, next); }catch(e){}
    applyToDoc(next);
    if(!quiet) TV.toast('外观已切换为' + label(next), 'ok');
    return next;
  },
  cycle: function(){
    var idx = ORDER.indexOf(stored());
    var next = ORDER[(idx + 1) % ORDER.length];
    return TV.theme.set(next, false);
  }
};
document.addEventListener('click', function(ev){
  var btn = ev.target && ev.target.closest ? ev.target.closest('#tv-theme-btn') : null;
  if(!btn) return;
  if(TV.theme) TV.theme.cycle();
});
var q = media();
if(q && typeof q.addEventListener === 'function'){
  q.addEventListener('change', function(){ if(TV.theme && stored() === 'system') applyToDoc('system'); });
}
paint();
})();
`
