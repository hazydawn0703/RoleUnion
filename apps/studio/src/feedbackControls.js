const kinds = {bug:'缺陷',request:'功能需求',experience:'体验优化',guidance:'使用困惑',uncertain:'待判断'};
const escape = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const options = (values,current) => Object.entries(values).map(([value,label])=>
  '<option value="'+value+'"'+(current===value?' selected':'')+'>'+label+'</option>').join('');
const levels = {致命:'致命',严重:'严重',一般:'一般',轻微:'轻微'};
const hidden = (name,id) => '<input type="hidden" name="'+name+'" value="'+escape(id)+'">';

export function feedbackFilters() {
  return '<select name="kind" aria-label="反馈类型"><option value="">全部类型</option>'+options(kinds)+'</select>'
    + '<select name="severity" aria-label="严重程度"><option value="">所有严重程度</option>'+options(levels)+'</select>';
}
export function quickViews(items) {
  const count = f => items.filter(i=>f(i.flow)).length;
  return '<div class="feedback-views" role="group" aria-label="反馈快捷视图">'
    + [['pending','待处理'],['urgent','紧急 · '+count(f=>f?.urgent)],['bug','缺陷 · '+count(f=>f?.kind==='bug')],
      ['uncertain','待判断 · '+count(f=>f?.kind==='uncertain')],['all','全部 · '+items.length]]
      .map(([key,label])=>'<button type="button" data-view="'+key+'">'+label+'</button>').join('')+'</div>';
}
export function filterView(view,pending) {
  return {kind:['bug','uncertain'].includes(view)?view:'',severity:'',status:view==='pending'?pending:view==='urgent'?'urgent':''};
}
export function feedbackInput(action,fields) {
  const data={...Object.fromEntries(fields),action};
  if (action==='repair') {
    data.feedback_ids=fields.getAll('feedback_ids');
    data.restore=fields.has('restore');
  }
  return data;
}
export function feedbackControls(item,items,write) {
  const f=item.flow;
  if (!f) return '';
  const bug=f.kind==='bug';
  const ai=f.advice;
  const log=f.history?.at(-1);
  const chosen = hidden('item',item.id);
  const editable=write && f.open && !f.repairId && (!item.status || item.status==='new');
  const form=(action,body,label)=>'<form data-form="'+action+'">'+chosen+body+'<button type="submit">'+label+'</button></form>';
  let html='<section class="feedback-case"><div class="case-meta'+(f.urgent?' urgent':'')+'">'
    +[kinds[f.kind],f.severity,f.stage,f.result].filter(Boolean).map(escape).join(' · ')+'</div>';
  if (log) html+='<p>最近处理 · '+escape(log.reason)+'</p>';
  if (ai) html+='<p class="case-advice">AI 建议 · '+[kinds[ai.kind],ai.route,ai.severity,ai.reason,ai.next].map(escape).join(' · ')+'</p>';
  if (editable) {
    html+=form('feedback-assess','','AI 分流与查重')
      + '<details><summary>调整类型与分流</summary>'
      + form('feedback-classify','<p>改变原有规则或需要新增能力时请选择功能需求或体验优化，进入产品规划判断。</p>'
        +'<label>反馈类型<select name="kind">'+options(kinds,f.kind)+'</select></label>'
        +'<label>严重程度（仅缺陷）<select name="severity">'+options(levels,f.severity ?? '一般')+'</select></label>'
        +'<label>判断依据<textarea name="reason" maxlength="1000" required></textarea></label>','保存分类')
      + '</details>';
  }
  if (bug && editable && !item.opportunityId && !item.blocked) {
    const peers=items.filter(i=>i.id!==item.id && i.flow?.stage==='待确认' && !i.blocked && (!i.status || i.status==='new'));
    const suggested=i=>ai?.similar.includes(i.id);
    const matches=peers.sort((a,b)=>Number(suggested(b))-Number(suggested(a))).map(i=>
      '<label><input type="checkbox" name="feedback_ids" value="'+escape(i.id)+'">'+(suggested(i)?'AI 建议核对 · ':'')+escape(i.title || i.problem)+' · '+escape(i.id.slice(0,8))+'</label>');
    const source=item.triage ?? item;
    const criteria=source.acceptanceCriteria?.map(c=>c.scenario+' → '+c.expectedResult).join('\n') ?? '';
    html+='<details class="repair"><summary>确认缺陷并创建修复单</summary>'
      +form('repair',hidden('feedback_ids',item.id)
        +'<p>复现 · '+escape(source.context)+'<br>实际 · '+escape(source.problem)+'<br>预期 · '+escape(source.outcome)+'</p>'
        +(matches.length?'<details><summary>关联同一故障的报告 · '+matches.length+'</summary>'+matches.join('')+'</details>':'')
        +'<label>既有行为依据<textarea name="basis" required maxlength="1000" placeholder="填写承诺、复现或代码核实结果"></textarea></label>'
        +'<label>修复范围<textarea name="scope" required maxlength="1000"></textarea></label>'
        +'<label>验收步骤与预期<textarea name="acceptance" maxlength="2500" required>'+escape(criteria)+'</textarea></label>'
        +'<label><input type="checkbox" name="restore" required>已核对全部来源，仅恢复已承诺的行为</label>','提交修复范围')+'</details>';
  }
  return html+'</section>';
}
