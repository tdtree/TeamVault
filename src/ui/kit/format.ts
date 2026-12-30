/**
 * 前端公共格式化工具：补零、时间、金额与行级差异对比。
 * 在 core.ts 之后加载，挂载到 TV.fmt 供各视图复用。
 */
export const formatJs = String.raw`
(function(){
var TV = window.TV = window.TV || {};
function pad2(n){return (n<10?'0':'')+n}
function fmtTime(ms,fallback){
  var fb=fallback===undefined?'-':fallback;
  if(!ms)return fb;
  var d=new Date(Number(ms));
  if(isNaN(d.getTime()))return fb;
  return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())+' '+pad2(d.getHours())+':'+pad2(d.getMinutes());
}
function money(v){
  var n=Number(v||0);
  if(!isFinite(n))n=0;
  var neg=n<0;n=Math.abs(n);
  var p=n.toFixed(2).split('.');
  p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,',');
  return (neg?'-':'')+'¥'+p.join('.');
}
function splitLines(t){
  var s=String(t==null?'':t).replace(/\r\n/g,'\n').replace(/\r/g,'\n');
  if(!s)return [];
  var a=s.split('\n');
  if(a.length&&a[a.length-1]==='')a.pop();
  return a;
}
function lineDiff(oldMd,newMd){
  var a=splitLines(oldMd),b=splitLines(newMd),n=a.length,m=b.length,out=[];
  if(n*m>250000){
    var p=0;while(p<n&&p<m&&a[p]===b[p])p++;
    var s=0;while(s<n-p&&s<m-p&&a[n-1-s]===b[m-1-s])s++;
    for(var i=0;i<p;i++)out.push({k:'same',t:a[i]});
    for(var i2=p;i2<n-s;i2++)out.push({k:'del',t:a[i2]});
    for(var j2=p;j2<m-s;j2++)out.push({k:'add',t:b[j2]});
    for(var k=n-s;k<n;k++)out.push({k:'same',t:a[k]});
    return out;
  }
  var dp=[];for(var r=0;r<=n;r++){dp.push(new Array(m+1).fill(0))}
  for(var ii=n-1;ii>=0;ii--){for(var jj=m-1;jj>=0;jj--){dp[ii][jj]=a[ii]===b[jj]?dp[ii+1][jj+1]+1:Math.max(dp[ii+1][jj],dp[ii][jj+1])}}
  var x=0,y=0;
  while(x<n&&y<m){
    if(a[x]===b[y]){out.push({k:'same',t:a[x]});x++;y++}
    else if(dp[x+1][y]>=dp[x][y+1]){out.push({k:'del',t:a[x]});x++}
    else{out.push({k:'add',t:b[y]});y++}
  }
  while(x<n)out.push({k:'del',t:a[x++]});
  while(y<m)out.push({k:'add',t:b[y++]});
  return out;
}
TV.fmt={pad2:pad2,fmtTime:fmtTime,money:money,lineDiff:lineDiff};
})();
`
