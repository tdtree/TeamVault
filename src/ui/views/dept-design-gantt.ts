/**
 * 设计部附 3：设计任务人员安排（轻量人员 × 时间轴甘特排期表，零三方库）。
 */
export const deptDesignGanttJs = String.raw`
(function(){
var TV=window.TV=window.TV||{};
var esc=TV.esc;
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function canW(dept){if(TV.can&&TV.can('is_admin'))return true;var r=String((dept&&dept.role)||'');return r==='write'||r==='lead'}
function pad(n){return (n<10?'0':'')+n}
function ymd(d){return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())}
function parseD(s){var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s||''));if(!m)return null;return new Date(Number(m[1]),Number(m[2])-1,Number(m[3]))}
var LOAD_LABEL={normal:'正常',busy:'偏满',overload:'超负荷',done:'已完成'};
var DISCS=['综合','建筑','结构','机电','给排水','暖通','消防','幕墙','景观'];

function taskModal(dept,existing,onDone){
  var isEdit=Boolean(existing&&existing.id),now=new Date(),r=existing||{discipline:'建筑',start_date:ymd(now),end_date:ymd(new Date(now.getTime()+6*86400000)),load_status:'normal'};
  var html='<div class="tv-grid" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">'
    +'<label class="tv-model-row"><span class="tv-muted">项目名称</span><input class="tv-input" data-dt="project_name" value="'+esc(r.project_name||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">节点 / 任务名称</span><input class="tv-input" data-dt="task_title" value="'+esc(r.task_title||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">负责人</span><input class="tv-input" data-dt="assignee" value="'+esc(r.assignee||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">专业</span><select class="tv-select" data-dt="discipline">'+DISCS.map(function(d){return '<option value="'+d+'"'+(r.discipline===d?' selected':'')+'>'+d+'</option>'}).join('')+'</select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">开始日期</span><input class="tv-input" type="date" data-dt="start_date" value="'+esc(r.start_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">结束日期</span><input class="tv-input" type="date" data-dt="end_date" value="'+esc(r.end_date||'')+'"></label>'
    +'<label class="tv-model-row"><span class="tv-muted">负荷状态</span><select class="tv-select" data-dt="load_status">'
    +'<option value="normal"'+(r.load_status==='normal'?' selected':'')+'>正常</option>'
    +'<option value="busy"'+(r.load_status==='busy'?' selected':'')+'>偏满</option>'
    +'<option value="overload"'+(r.load_status==='overload'?' selected':'')+'>超负荷</option>'
    +'<option value="done"'+(r.load_status==='done'?' selected':'')+'>已完成</option></select></label>'
    +'<label class="tv-model-row"><span class="tv-muted">备注</span><input class="tv-input" data-dt="note" value="'+esc(r.note||'')+'"></label>'
    +'<div class="tv-model-row" style="grid-column:1/-1"><span class="tv-muted">关联项目 NAS 目录 / 文件</span><div class="tv-row"><input class="tv-input" data-dt="nas_ref" style="flex:1" value="'+esc(r.nas_ref||'')+'"><button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dtPick">选 NAS 文件</button></div></div>'
    +'</div><div class="tv-row" style="margin-top:10px"><button type="button" class="tv-btn tv-btn-primary" id="dtSave">保存排期</button>'
    +(isEdit?'<button type="button" class="tv-btn tv-btn-danger" id="dtDel" style="margin-left:auto">删除</button>':'')+'</div>';
  var c=TV.modal(isEdit?'编辑排期任务':'新增排期任务',html);if(!c)return;
  var pk=c.querySelector('#dtPick');if(pk)pk.onclick=function(){if(TV.designPickNas)TV.designPickNas(dept,function(ref){var el=c.querySelector('[data-dt="nas_ref"]');if(el)el.value=ref})};
  var del=c.querySelector('#dtDel');if(del)del.onclick=function(){
    TV.confirmDialog('删除排期','确定删除该排期任务吗？').then(function(yes){
      if(!yes)return;TV.api('DELETE','/api/departments/'+dept.id+'/design-tasks/'+existing.id).then(function(){TV.toast('已删除','ok');TV.closeModal();onDone()}).catch(function(e){TV.toast(e.message||'删除失败','err')});
    });
  };
  var btn=c.querySelector('#dtSave');if(!btn)return;
  btn.onclick=function(){
    var f={};$$('[data-dt]',c).forEach(function(el){f[el.getAttribute('data-dt')]=String(el.value||'').trim()});
    if(!f.project_name||!f.task_title||!f.assignee||!f.start_date||!f.end_date){TV.toast('请补齐项目、节点、负责人与起止日期','warn');return}
    btn.disabled=true;
    TV.api(isEdit?'PUT':'POST','/api/departments/'+dept.id+'/design-tasks'+(isEdit?('/'+existing.id):''),f)
      .then(function(){TV.toast('已保存','ok');TV.closeModal();onDone()}).catch(function(e){btn.disabled=false;TV.toast(e.message||'保存失败','err')});
  };
}
function schedulePanel(container,dept){
  var writable=canW(dept),rows=[],now=new Date(),ym={y:now.getFullYear(),m:now.getMonth()};
  container.innerHTML='<div class="tv-kb-bar">'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dtPrev">上月</button>'
    +'<b id="dtMonth" style="min-width:92px;text-align:center"></b>'
    +'<button type="button" class="tv-btn tv-btn-ghost tv-btn-sm" id="dtNext">下月</button>'
    +'<select class="tv-select" id="dtLoad"><option value="">全部负荷</option><option value="normal">正常</option><option value="busy">偏满</option><option value="overload">超负荷</option><option value="done">已完成</option></select>'
    +'<input class="tv-input" id="dtQ" placeholder="搜索项目或负责人…" style="min-width:140px">'
    +'<span style="flex:1"></span>'
    +'<span class="tv-badge blue">正常</span><span class="tv-badge amber">偏满</span><span class="tv-badge red">超负荷</span><span class="tv-badge green">已完成</span>'
    +(writable?'<button type="button" class="tv-btn tv-btn-primary tv-btn-sm" id="dtAdd">+ 新增排期</button>':'')
    +'</div><div id="dtBox"></div>';
  function render(){
    var days=new Date(ym.y,ym.m+1,0).getDate();
    var mStart=new Date(ym.y,ym.m,1),mEnd=new Date(ym.y,ym.m,days);
    var ml=$('#dtMonth',container);if(ml)ml.textContent=ym.y+' 年 '+pad(ym.m+1)+' 月';
    var ticks='';for(var d=1;d<=days;d++)ticks+='<span>'+d+'</span>';
    var byPerson={},order=[];
    rows.forEach(function(r){var p=r.assignee||'未指派';if(!byPerson[p]){byPerson[p]=[];order.push(p)}byPerson[p].push(r)});
    var h='<div class="tv-gantt" style="--days:'+days+'"><div class="tv-gantt-head"><div class="tv-gantt-name">负责人</div><div class="tv-gantt-ticks">'+ticks+'</div></div>';
    if(!order.length)h+='<div class="tv-muted" style="padding:18px;text-align:center">暂无排期任务，点右上角「+ 新增排期」。</div>';
    order.forEach(function(p){
      var bars='';
      byPerson[p].forEach(function(r){
        var s=parseD(r.start_date),e=parseD(r.end_date);if(!s||!e)return;
        if(e<mStart||s>mEnd)return;
        var cs=s<mStart?1:s.getDate(),ce=e>mEnd?days:e.getDate();
        var left=((cs-1)/days)*100,width=Math.max(((ce-cs+1)/days)*100,3.2);
        var cls='tv-gantt-bar'+(r.load_status&&r.load_status!=='normal'?(' '+r.load_status):'');
        bars+='<div class="'+cls+'" data-dt-bar="'+esc(r.id)+'" style="margin-left:'+left.toFixed(2)+'%;width:'+width.toFixed(2)+'%" title="'+esc(r.project_name+' · '+r.task_title+'（'+r.start_date+' 至 '+r.end_date+' · '+(LOAD_LABEL[r.load_status]||'')+'）')+'">'+esc(r.project_name+' · '+r.task_title)+'</div>';
      });
      h+='<div class="tv-gantt-row"><div class="tv-gantt-name">'+esc(p)+'</div><div class="tv-gantt-lane">'+(bars||'<span class="tv-muted" style="padding-left:8px;font-size:11.5px">本月无节点</span>')+'</div></div>';
    });
    $('#dtBox',container).innerHTML=h+'</div>';
  }
  async function load(){
    var qs=[];
    var q=$('#dtQ',container)?$('#dtQ',container).value.trim():'';if(q)qs.push('search='+encodeURIComponent(q));
    var l=$('#dtLoad',container)?$('#dtLoad',container).value:'';if(l)qs.push('loadStatus='+encodeURIComponent(l));
    try{var res=await TV.api('GET','/api/departments/'+dept.id+'/design-tasks'+(qs.length?'?'+qs.join('&'):''));rows=(res&&res.items)||[]}
    catch(e){$('#dtBox',container).innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>';return}
    render();
  }
  var prev=$('#dtPrev',container);if(prev)prev.onclick=function(){ym.m--;if(ym.m<0){ym.m=11;ym.y--}render()};
  var next=$('#dtNext',container);if(next)next.onclick=function(){ym.m++;if(ym.m>11){ym.m=0;ym.y++}render()};
  var ld=$('#dtLoad',container);if(ld)ld.onchange=load;
  var t=null;var qi=$('#dtQ',container);if(qi)qi.oninput=function(){clearTimeout(t);t=setTimeout(load,220)};
  var add=$('#dtAdd',container);if(add)add.onclick=function(){taskModal(dept,null,load)};
  container.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-dt-bar]'):null;if(!b)return;
    $$('[data-dt-bar]',container).forEach(function(el){el.style.outline=''});
    b.style.outline='2px solid var(--primary)';
  };
  container.ondblclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-dt-bar]'):null;if(!b)return;
    var r=rows.filter(function(x){return Number(x.id)===Number(b.getAttribute('data-dt-bar'))})[0];
    if(!r)return;
    if(writable)taskModal(dept,r,load);
    else if(r.nas_ref&&TV.previewFile)TV.previewFile(r.nas_ref,r.project_name+' · '+r.task_title);
  };
  load();
}
TV.deptDesignGantt={schedulePanel:schedulePanel};
})();
`
