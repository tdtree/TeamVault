/**
 * 设置视图附：7 页签导航、按需懒加载与路由查询参数（#/settings?tab=...）联动。
 * 由 settings.ts 拼进同一个闭包，复用 $、$$、stState 与各模块加载函数。
 */
export const settingsTabsJs = String.raw`
var ST_TAB_LIST=['users','dept','models','ledger','ops','monitor','account'];
var stTabState={active:'users',loaded:{},settingsPromise:null,createDone:false};
var stTabsHashWired=false;

function stNormalizeTab(raw){
  var t=String(raw||'').trim().toLowerCase();
  if(t==='depts'||t==='dept')return 'dept';
  if(t==='general'||t==='users')return 'users';
  if(ST_TAB_LIST.indexOf(t)>=0)return t;
  return 'users';
}

function stParseHashParams(){
  var q={};
  var h=String((typeof location!=='undefined'&&location.hash)||'');
  var idx=h.indexOf('?');
  if(idx>=0){
    h.slice(idx+1).split('&').forEach(function(pair){
      if(!pair)return;
      var eq=pair.indexOf('=');
      var k=eq>=0?pair.slice(0,eq):pair;
      var v=eq>=0?pair.slice(eq+1):'';
      try{q[decodeURIComponent(k)]=decodeURIComponent(v)}catch(e){q[k]=v}
    });
  }else if(TV.state&&TV.state.query){
    q=TV.state.query;
  }
  return q;
}

function stResetTabLoads(){
  stTabState.loaded={};
  stTabState.settingsPromise=null;
}

function stEnsureSettingsLoaded(){
  if(stTabState.loaded._settings)return Promise.resolve(stState.settings);
  if(stTabState.settingsPromise)return stTabState.settingsPromise;
  stTabState.settingsPromise=Promise.resolve(stLoadSettings()).then(function(r){
    stTabState.loaded._settings=true;
    stTabState.settingsPromise=null;
    return r;
  },function(err){
    stTabState.settingsPromise=null;
    throw err;
  });
  return stTabState.settingsPromise;
}

function stLoadTab(tab){
  if(!isAdmin())return Promise.resolve();
  if(stTabState.loaded[tab])return Promise.resolve();
  stTabState.loaded[tab]=true;
  if(tab==='users'){
    stLoadUsers();
    if(typeof stLoadRegPolicy==='function')stLoadRegPolicy();
    return Promise.resolve();
  }
  if(tab==='dept'){
    return typeof sdLoad==='function'?sdLoad():Promise.resolve();
  }
  if(tab==='models'){
    return stEnsureSettingsLoaded();
  }
  if(tab==='ledger'){
    if(typeof stLoadAiLedger==='function')stLoadAiLedger();
    if(typeof stLoadLedgerTagPolicy==='function')stLoadLedgerTagPolicy();
    return Promise.resolve();
  }
  if(tab==='ops'){
    stLoadBackups();
    return stEnsureSettingsLoaded();
  }
  if(tab==='monitor'){
    stLoadFeedback();
    stLoadAudit();
    return Promise.resolve();
  }
  return Promise.resolve();
}

function stShowTab(name,opts){
  if(!isAdmin())return Promise.resolve();
  opts=opts||{};
  var tab=stNormalizeTab(name);
  stTabState.active=tab;
  $$('[data-sttab-panel]').forEach(function(el){
    var match=el.getAttribute('data-sttab-panel')===tab;
    if(match)el.removeAttribute('hidden');
    else el.setAttribute('hidden','hidden');
  });
  $$('#stTabs [data-sttab]').forEach(function(b){
    b.classList.toggle('active',b.getAttribute('data-sttab')===tab);
  });
  if(!opts.silentUrl){
    try{
      if(typeof history!=='undefined'&&history.replaceState){
        history.replaceState(null,'','#/settings?tab='+encodeURIComponent(tab));
      }
    }catch(e){}
  }
  return stLoadTab(tab);
}

function stApplyHashIntent(opts){
  if(!isAdmin())return;
  opts=opts||{};
  var q=stParseHashParams();
  var tab=stNormalizeTab(q.tab);
  var wantCreate=tab==='dept'&&String(q.action||'')==='create'&&!stTabState.createDone;
  if(wantCreate){
    stTabState.createDone=true;
    try{
      if(typeof history!=='undefined'&&history.replaceState){
        history.replaceState(null,'','#/settings?tab=dept');
      }
    }catch(e){}
  }
  var p=stShowTab(tab,{silentUrl:Boolean(opts.silentUrl||wantCreate)});
  if(wantCreate&&p&&typeof p.then==='function'){
    p.then(function(){if(typeof sdDeptModal==='function')sdDeptModal(null)});
  }
}

function stWireTabs(root){
  var tabs=$('#stTabs',root);
  if(tabs)tabs.onclick=function(ev){
    var b=ev.target&&ev.target.closest?ev.target.closest('[data-sttab]'):null;
    if(b)stShowTab(b.getAttribute('data-sttab'));
  };
  stApplyHashIntent({silentUrl:true});
  if(!stTabsHashWired){
    stTabsHashWired=true;
    window.addEventListener('hashchange',function(){
      if(TV.state&&TV.state.route==='settings')stApplyHashIntent({silentUrl:true});
    });
  }
}
`
