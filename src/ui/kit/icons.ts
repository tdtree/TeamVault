/**
 * 内联 SVG 图标库：统一 1.75px 线宽、24 栅格、currentColor 描边，彻底替代系统 Emoji。
 * 注册 TV.icon(name, size)，未命名的图标回退到 layers，保证界面不出现空白占位。
 */
export const iconsJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
var D = {
  home:'M3 11.2 12 3.5l9 7.7V20a1 1 0 0 1-1 1h-4v-6H8v6H4a1 1 0 0 1-1-1z',
  bell:'M18 9a6 6 0 0 0-12 0c0 6-3 8-3 8h18s-3-2-3-8M10.3 21a2 2 0 0 0 3.4 0',
  wallet:'M3 8a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM16 12h5v4h-5a2 2 0 0 1 0-4',
  compass:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM15.6 8.4 13 13l-4.6 2.6L11 11z',
  briefcase:'M4 8h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18',
  building:'M5 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M15 21V9h3a1 1 0 0 1 1 1v11M3 21h18M8 7h3M8 11h3M8 15h3',
  folder:'M3 7a2 2 0 0 1 2-2h3.6l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  book:'M4 19.5V5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2zM8 7h7M8 11h7',
  settings:'M4 7h9M17 7h3M4 17h3M11 17h9M14.5 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM8.5 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  paperclip:'M20.5 11.5 12 20a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10 17a2 2 0 0 1-3-3l8-8',
  send:'M22 2 11 13M22 2l-7 20-4-9-9-4z',
  shield:'M12 3 5 6v5.5c0 4.3 2.9 7.9 7 9.5 4.1-1.6 7-5.2 7-9.5V6zM9 12l2 2 4-4',
  sparkles:'M12 3.5l1.8 4.4 4.4 1.8-4.4 1.8L12 15.9l-1.8-4.4L5.8 9.7l4.4-1.8zM18.5 15l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z',
  plus:'M12 5v14M5 12h14',
  trash:'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9L18 7M10.5 11v6M13.5 11v6',
  edit:'M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17zM14.5 6.5l3 3',
  check:'M4.5 12.5 9.5 17.5 19.5 6.5',
  x:'M6 6l12 12M18 6 6 18',
  menu:'M4 7h16M4 12h16M4 17h16',
  sun:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6',
  moon:'M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z',
  monitor:'M3 5h18v11H3zM9 20h6M12 16v4',
  chevronDown:'M6 9.5l6 6 6-6',
  chevronUp:'M6 14.5l6-6 6 6',
  file:'M6 3h7l5 5v13H6zM13 3v5h5',
  download:'M12 4v10M8 11l4 4 4-4M4.5 19.5h15',
  copy:'M9 9h10v11H9zM15 9V4H5v11h4',
  refresh:'M20.5 12a8.5 8.5 0 1 1-2.5-6M20.5 4.5v4h-4',
  alert:'M12 4 2.5 20h19zM12 10v4M12 17h.01',
  users:'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c0-3.6 2.9-6.5 6.5-6.5s6.5 2.9 6.5 6.5M17 5.2a3.5 3.5 0 0 1 0 6.6M18 13.8c2.1.8 3.5 2.8 3.5 5.2',
  layers:'M12 3l9 5-9 5-9-5zM3 12l9 5 9-5M3 16.5l9 5 9-5',
  clock:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5V12l3.5 2',
  memory:'M6 6h12v12H6zM10 10h4v4h-4zM9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3',
  archive:'M3 5h18v4H3zM5 9v10h14V9M9.5 13h5',
  receipt:'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6',
  bank:'M3 9.5 12 4l9 5.5M5 10v8M10 10v8M14 10v8M19 10v8M3 21h18',
  award:'M12 3a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8.5 13.2 7 21l5-2.6L17 21l-1.5-7.8',
  id:'M3 6h18v12H3zM8 15.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM13 10h5M13 14h5',
  package:'M12 3 3.5 7.5v9L12 21l8.5-4.5v-9zM3.5 7.5 12 12l8.5-4.5M12 12v9',
  search:'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.2 16.2 21 21',
  lock:'M5 11h14v9H5zM8.5 11V8a3.5 3.5 0 0 1 7 0v3M12 14.5v2.5',
  upload:'M12 16V5M8 9l4-4 4 4M4.5 19.5h15',
  calendar:'M4 6h16v15H4zM4 10h16M8.5 3.5V6M15.5 3.5V6',
  tag:'M4 11V4h7l9 9-7 7zM8 7.5h.01',
  info:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 7.5h.01',
  star:'M12 3.5l2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 10l6.1-.9z',
  link:'M10 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1.5 1.5M14 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1.5-1.5',
  eye:'M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  list:'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  arrowRight:'M4 12h15M13 6l6 6-6 6',
  panelLeft:'M4 5h16v14H4zM9 5v14',
  rotateCcw:'M4 10a8 8 0 1 1 2 6M4 5v5h5',
  rotateCw:'M20 10a8 8 0 1 0-2 6M20 5v5h-5',
  zoomIn:'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.2 16.2 21 21M11 8v6M8 11h6',
  zoomOut:'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.2 16.2 21 21M8 11h6',
  maximize:'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'
};
TV.icon = function(name, size){
  var key = String(name === undefined || name === null ? '' : name);
  var d = D[key] || D.layers;
  var s = Number(size) > 0 ? Math.round(Number(size)) : 18;
  var parts = String(d).split('M');
  var out = '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  for(var i=0;i<parts.length;i++){
    if(!parts[i]) continue;
    out += '<path d="M' + parts[i] + '"/>';
  }
  return out + '</svg>';
};
TV.iconHas = function(name){ return Boolean(D[String(name || '')]); };
})();
`
