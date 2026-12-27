/**
 * 设置视图附：知识盲区看板（点「没帮助」的提问）与操作审计日志。
 * 导出的 JS 片段被 settings.ts 拼进同一个闭包。
 */
export const settingsMonitorJs = String.raw`
var ST_ACTION_LABEL={
  confirm_draft:'确认入账',
  discard_draft:'丢弃草稿',
  undo_confirm:'撤销确认',
  create_draft:'生成待确认草稿',
  draft_created:'生成待确认草稿',
  nas_draft_created:'资料夹识别建草稿',
  nas_draft_skipped:'资料夹重复跳过',
  nas_draft_error:'资料夹识别失败',
  create_contract:'新建合同',
  update_contract:'修改合同',
  add_milestone:'新增收款节点',
  update_milestone:'更新收款节点',
  create_invoice:'新建发票',
  update_invoice:'更新发票',
  create_payment:'新建实收款',
  update_payment:'更新实收款',
  create_quote:'新建报价',
  update_quote:'修改报价',
  create_expiration:'新增到期提醒',
  update_expiration:'更新到期提醒',
  renew_expiration:'到期续期',
  delete_alias:'删除客户别名',
  create_kb_doc:'新建知识文档',
  update_kb_doc:'更新知识文档',
  delete_kb_doc:'删除知识文档',
  load_kb_templates:'载入示例模板',
  role_change:'成员权限调整',
  space_config:'挂载空间配置',
  update_settings:'修改系统设置',
  backup:'下载数据热备',
  resolve_feedback:'标记反馈已解决',
  change_password:'修改密码'
};
function stActionLabel(a){
  var key=String(a||'');
  return ST_ACTION_LABEL[key]||key||'其他操作';
}

function stFeedbackRowHtml(f){
  var html='<div class="tv-row" data-fb-id="'+esc(f.id)+'" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--border)">';
  html+='<b>'+esc(f.question||'（未记录提问内容）')+'</b>';
  if(f.note)html+='<span class="tv-muted">补充：'+esc(f.note)+'</span>';
  html+='<span class="tv-muted">'+esc(f.username||'')+' · '+esc(fmtTime(f.created_at))+'</span>';
  html+='<span style="flex:1"></span>';
  if(Number(f.resolved))html+='<span class="tv-badge green">已解决</span>';
  else html+='<button type="button" class="tv-btn tv-btn-primary" data-fb-resolve="'+esc(f.id)+'">已解决</button>';
  return html+'</div>';
}
async function stLoadFeedback(){
  var box=$('#stFeedbackList');if(!box)return;
  try{
    var rows=(await TV.api('GET','/api/system/feedback'))||[];
    stState.feedback=rows;
    if(!rows.length){box.innerHTML='<p class="tv-muted">暂时没有同事点「没帮助」的提问。</p>';return}
    box.innerHTML=rows.map(stFeedbackRowHtml).join('');
    box.onclick=function(ev){
      var btn=ev.target&&ev.target.closest?ev.target.closest('[data-fb-resolve]'):null;
      if(!btn)return;
      var id=Number(btn.getAttribute('data-fb-resolve'));
      btn.disabled=true;
      TV.api('POST','/api/system/feedback/'+id+'/resolve',{}).then(function(){
        TV.toast('已标记为已解决','ok');stLoadFeedback();
      }).catch(function(e){btn.disabled=false;TV.toast(e.message||'操作失败','err')});
    };
  }catch(e){box.innerHTML='<p class="tv-error">'+esc(e.message||'加载失败')+'</p>'}
}

function stAuditRowHtml(a){
  var html='<tr><td style="white-space:nowrap">'+esc(fmtTime(a.created_at))+'</td>';
  html+='<td>'+esc(a.username||'-')+'</td>';
  html+='<td><span class="tv-badge blue">'+esc(stActionLabel(a.action))+'</span></td>';
  html+='<td>'+esc(a.summary||'')+'</td></tr>';
  return html;
}
async function stLoadAudit(){
  var body=$('#stAuditBody');if(!body)return;
  try{
    var rows=(await TV.api('GET','/api/system/audit?limit=200'))||[];
    stState.audit=rows;
    if(!rows.length){body.innerHTML='<tr><td colspan="4" class="tv-muted">暂无操作记录</td></tr>';return}
    body.innerHTML=rows.map(stAuditRowHtml).join('');
  }catch(e){body.innerHTML='<tr><td colspan="4" class="tv-error">'+esc(e.message||'加载失败')+'</td></tr>'}
}
`
