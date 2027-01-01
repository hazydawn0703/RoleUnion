import { solutionSummary, solutionList, solutionFields, reusableSolutions, solutionInput, compareSolutions, canPrepare, draftInput, scopeFields } from './solutionFields.js';
import { opportunityStage, productResults } from './prdActions.js';
import { badge, block, button, date, details, el, field, iconLabel, identity, input, muted, row, submit, textarea } from './ui.js';

const grid = (...children) => el('div', { className: 'form-grid' }, ...children);
const number = (name, value = '', required = true) => input(name, value, { type: 'number', step: 'any', required });
const choice = (name, options, selected) => el('select', { name, required: true },
  options.map(([value, label]) => el('option', { value, selected: value === selected }, label)));
const active = project => project.goals.filter(g => g.status === 'active');
const title = (project, id) => project.goals.find(g => g.id === id)?.review.version.title;
const goalChoices = project => active(project).map(g => [g.id, g.review.version.title]);
const linked = (link, id) => link && (link.primary === id || link.related.includes(id));

export function describe(s) {
  return s.type === 'metric' ? s.name + ' ' + s.operator + ' ' + s.target + ' ' + s.unit : s.name + ' · ' + s.expected;
}

function goalForm(project, action, goal) {
  const version = goal?.review.version;
  const list = el('div', { className: 'panels' });
  function add(s) {
    const metric = s.type === 'metric';
    const item = el('fieldset', { className: 'standard', 'data-type': s.type },
      el('legend', {}, metric ? '量化指标' : '定性验证'),
      field(metric ? '指标与统计口径' : '验证场景', textarea('name', s.name, { rows: 1, maxLength: 240 })),
      metric ? grid(field('基准值（选填）', number('baseline', s.baseline, false)),
        field('达标条件', choice('operator', [['>=', '至少'], ['<=', '至多']], s.operator)),
        field('目标值', number('target', s.target)), field('单位', input('unit', s.unit, { placeholder: '%、分钟、次' })))
        : field('可观察的成功表现', textarea('expected', s.expected, { rows: 2, maxLength: 2000 })),
      button('移除标准', () => item.remove()));
    list.append(item);
  }
  (version?.standards || [{ type: 'metric' }]).forEach(add);
  return submit(goal ? '保存新版本' : '启用目标', data => {
    const standards = [...list.children].map(node => {
      const entry = { type: node.dataset.type };
      for (const control of node.elements) {
        if (control.name && control.value !== '') entry[control.name] = control.type === 'number' ? control.valueAsNumber : control.value;
      }
      return entry;
    });
    if (!standards.length) throw new Error('请至少添加一条成功标准。');
    return action('save-goal', { goalId: goal?.id, title: data.get('title'), deadline: data.get('deadline'), days: Number(data.get('days')),
      standards, revision: project.revision });
  }, grid(field('希望改善的结果', textarea('title', version?.title, { rows: 1, placeholder: '让新客户独立完成首次配置', maxLength: 240 })),
    field('复盘周期（天）', input('days', version?.days ?? 30, { type: 'number', min: 1, max: 365 })),
    field('观察截止日（UTC）', input('deadline', version?.deadline, { type: 'date' }))),
  goal && muted('保存后按新标准重新验证，原版本的证据与复盘保留。'), list,
  row(button('+ 量化指标', () => add({ type: 'metric' })), button('+ 定性验证', () => add({ type: 'observation' }))));
}

function evidenceForm(s, run) {
  const metric = s.type === 'metric';
  return details(metric ? '登记指标' : '记录验证', submit('保存证据', data => {
    const entry = Object.fromEntries(data);
    if (metric) entry.value = Number(entry.value);
    else entry.met = entry.met === 'yes';
    return run('record-evidence', { ...entry, standardId: s.id });
  }, metric ? grid(field('实际值 · ' + s.unit, number('value')), field('统计开始', input('start', '', { type: 'date' })),
    field('统计结束', input('end', '', { type: 'date' })))
    : [field('实际观察', textarea('observation')), field('是否符合', choice('met', [['no', '未满足'], ['yes', '已满足']]))],
  field('证据来源', textarea('source', '', { rows: 1, placeholder: '报表链接、访谈记录或核验说明' }))));
}

function standardRow(s, evidence, run) {
  const records = evidence.filter(e => e.standardId === s.id);
  const last = records.at(-1);
  return el('div', { className: 'standard' },
    el('div', { className: 'card-heading' }, el('strong', {}, describe(s)),
      last ? badge(last.met ? '达标' : '未达标', last.met ? 'accepted' : 'review') : badge('待验证')),
    s.type === 'metric' && row(s.baseline != null && muted('基准 ' + s.baseline + ' ' + s.unit),
      last && el('strong', {}, '最近登记 ' + last.value + ' ' + s.unit)),
    last && s.type === 'observation' && el('p', {}, last.observation),
    last && details('证据记录 · ' + records.length, records.slice().reverse().map(e =>
      identity(date(e.at) + ' · ' + e.by, [e.value != null ? e.start + ' 至 ' + e.end + ' · ' + e.value + ' ' + s.unit : e.observation,
        e.met ? '达标' : '未达标', e.source].join(' · ')))),
    run && evidenceForm(s, run));
}

function goalCard(project, goal, action, navigate) {
  const { version, evidence, responses, events, opportunities } = goal.review;
  const running = goal.status === 'active';
  const run = (cmd, data = {}) => action(cmd, { ...data, goalId: goal.id, versionId: version.id, revision: project.revision });
  const needs = project.needs.filter(n => linked(n.link, goal.id));
  const drafts = project.drafts.filter(d => d.versions.at(-1).context.goals.some(g => g.goalId === goal.id));
  const history = goal.versions.slice(0, -1);
  return block(el('div', { className: 'card-heading' }, el('h2', {}, version.title),
    badge(({ active: '进行中', completed: '已完成', stopped: '已终止' })[goal.status], running ? 'accepted' : '')),
  el('button',{type:'button','data-trace':'goal:'+goal.id},'查看完整记录'),
  muted('下次复盘 ' + goal.review.nextReview.slice(0, 10) + ' · 观察截止 ' + version.deadline + ' UTC · 第 ' + goal.versions.length + ' 版 · ' + needs.length + ' 条当前需求 · ' + drafts.length + ' 份 PRD'),
  events.length > 0 && el('div', { className: 'review-alert' }, el('strong', {}, '待复盘'), events.join(' · ')),
  grid(version.standards.map(s => standardRow(s, evidence, running && run))),
  needs.length > 0 && details('需求与方案', needs.map(n => el('div', { className: 'evidence' },
    row(badge(n.link.primary === goal.id ? '主目标' : '关联目标'), button(n.problem, () => navigate('feedback', n.id)), badge(n.implementationStatus)),
    muted(n.link.reason), n.analysis && n.analysis.sha === project.sha && n.analysis.decisionId === n.decisions.at(-1)?.id &&
      n.analysis.parts.map(p => identity(p.title, p.change)),
    n.implementation?.status === '已上线' && el('a', { href: n.implementation.release, target: '_blank', rel: 'noreferrer' }, '发布依据'))),
  button('比较目标下的方案', () => navigate('planning', goal.id))),
  drafts.length > 0 && details('决策与交付', drafts.map(d => {
    const v = d.versions.at(-1);
    return row(button(v.sections.title, () => navigate('prds', d.id)), muted(v.rationale),
      badge(productResults[d.decisions.find(x => x.versionId === v.id)?.verdict]
        || (d.supersededBy ? '已合并' : v.stale ? '待更新' : '待决策')));
  })),
  opportunities.map(o => identity('机会建议 · ' + o.problem, o.reason)),
  details('小鲸回访 · ' + responses.length + ' 条回答 · ' + goal.review.pending + ' 条待答', muted('未回复和未试用均不计为已解决。'),
    project.followups.filter(f => f.versions.includes(version.id)).map(f => identity(f.problem,
      f.answer ? f.answer.result + ' · ' + f.answer.note : '未回复'))),
  running && details('目标复盘', button('生成 AI 复盘建议', () => run('assess-goal')),
    project.permissions.includes('member.manage') && submit('确认复盘决定', data => run('review-goal', Object.fromEntries(data)),
      field('负责人决定', choice('decision', ['继续投入', '调整方向', '确认完成', '终止目标'].map(v => [v, v]))),
      field('判断依据', textarea('reason', '', { rows: 2 })), field('下一步', textarea('next', '', { rows: 1 })))),
  goal.analysis && identity(goal.analysis.revision === project.revision ? 'AI 复盘建议' : '上次建议 · 项目已有更新', goal.analysis.text),
  goal.reviews.length > 0 && details('复盘历史', goal.reviews.slice().reverse().map(r => {
    const v = goal.versions.find(item => item.id === r.versionId);
    return el('div', { className: 'evidence' }, identity(date(r.at) + ' · ' + r.by, v.title + ' · ' + r.decision),
      identity('理由', r.reason), identity('下一步', r.next), r.analysis && identity('当时的 AI 建议', r.analysis),
      details('本次复盘依据 · ' + r.seen.length, goal.evidence.filter(e => r.seen.includes(e.id)).map(e => {
        const s = v.standards.find(item => item.id === e.standardId);
        return identity(describe(s), (e.observation ?? e.value + ' ' + s.unit) + ' · ' + e.source);
      }), project.followups.filter(f => r.seen.includes(f.id)).map(f => identity(f.problem, f.answer.result + ' · ' + f.answer.note)),
      project.needs.flatMap(n => n.links.filter(l => r.seen.includes(l.id)).map(l => identity(n.problem, l.reason)))));
  })),
  history.length > 0 && details('目标历史版本', history.map(v => details(v.title + ' · ' + date(v.at),
    v.standards.map(s => standardRow(s, goal.evidence.filter(e => e.versionId === v.id))),
    project.followups.filter(f => f.versions.includes(v.id)).map(f => identity(f.problem, f.answer?.result || '未回复'))))),
  running && project.permissions.includes('member.manage') && details('调整目标和成功标准', goalForm(project, action, goal)));
}

export function goalBoard(project, action, navigate) {
  const goals = project.goals.slice().sort((a, b) => Number(Boolean(b.review.events.length)) - Number(Boolean(a.review.events.length)));
  return [block(el('h2', {}, '产品目标'), muted(goals.length
    ? '按目标验证产品改动的效果。' : '尚未设置目标。符合规划的需求仍可自动生成方案和 PRD，等待负责人决策。'),
    project.permissions.includes('member.manage') && details('新建目标', goalForm(project, action))),
  ...goals.map(g => goalCard(project, g, action, navigate))];
}

function proposalControls(o, opportunities, run) {
  if (o.stage === '归档') return o.solutions?.length
    ? details('历史方案 · ' + o.solutions.length, el('div', { innerHTML: solutionList(o) })) : null;
  const reuse = reusableSolutions(o, opportunities);
  const form = (op, label, contents) => submit(label, data =>
    run(op, { ...Object.fromEntries(data), ...solutionInput(op, data) }), el('div', { innerHTML: contents }));
  return [
    details('查看全部方案 · ' + (o.solutions?.length ?? 0),
      el('div', { innerHTML: solutionList(o) }), button('重新评估价值与方案', () => run('advice'))),
    details('补充方案', form('propose', '保存方案', solutionFields())),
    reuse && details('复用其他机会的方案', form('reuse', '复用方案', reuse)),
  ];
}

export function prepareDraft(action, items, options = {}) {
  if (!items.length || !items.every(canPrepare) || (options.combine && items.length < 2)) return null;
  const label = options.adjust ? '按调整后的范围生成并评审' : '生成并评审 PRD';
  const form = submit(label, async data => {
      const submit = form.querySelector('button[type=submit]');
      submit.textContent = '正在核对证据、生成并评审 PRD…';
      try { await action('prepare-draft', draftInput(data), 'prds'); }
      finally { submit.textContent = label; }
    },
    options.combine && muted('按各机会的推荐方案合并，生成后可调整具体改动。原草案保留在历史记录中。'),
    el('div', { innerHTML: scopeFields(items, options) }));
  if (options.combine) return details('组合多个机会', form);
  return options.adjust ? details('调整方案与改动范围', form) : form;
}

export function opportunityBoard(project, action, navigate, needCard, implementation, focusId) {
  const canManage = project.permissions.includes('member.manage');
  const opportunities = project.opportunities;
  const history = opportunities.filter(o => ['归档','已解决'].includes(o.stage));
  const current = opportunities.filter(o => !history.includes(o));
  const queued = new Set(project.needs.filter(n => n.work?.status === 'queued').map(n => n.id));
  const available = o => canPrepare(o) && !o.pending.some(id => queued.has(id));
  const focus = opportunities.find(o => o.id === focusId);
  const card = o => {
    const stage = opportunityStage(o);
    const archived = o.stage === '归档';
    const parked = history.includes(o) || ['观察','暂缓'].includes(o.stage);
    const run = (operation, payload = {}) => action('opportunity', { operation, id:o.id, revision:o.revision, ...payload });
    const members = o.members.map(m => project.needs.find(n => n.id === m.id));
    const targets = current.filter(p => p.id !== o.id && p.primary === o.primary);
    const drafts = project.drafts.filter(d=>d.versions.at(-1).context.opportunities?.some(ref=>ref.id === o.id));
    const pending = !parked && drafts.find(d => !d.supersededBy && !d.decisions.some(x => x.versionId === d.versions.at(-1).id));
    const advice = o.history.findLast(e => e.type === 'AI 建议');
    const processing = !parked || (o.revisitDue && o.canInvest);
    const running = processing && o.pending.some(id => queued.has(id));
    const failed = processing && !running && members.find(n => o.pending.includes(n.id) && n.work?.status === 'failed');
    return block(row(el('h3', {}, o.title), badge(stage.label), badge(o.members.length + ' 条反馈')),
      stage.note && muted(stage.note),
      el('button',{type:'button','data-trace':'op:'+o.id},'查看完整记录'),
      muted('独立用户 ' + o.users + ' · 近 30 天 ' + o.recent + ' 条，前 30 天 ' + o.previous
        + ' 条 · 最高影响 ' + o.severity + '/5 · 最高频率 ' + o.frequency + '/5'),
      !archived && o.alerts.length > 0 && el('p', {className:'review-alert'},o.alerts.join(' · ')),
      running && el('p', { role: 'status' }, '正在核对反馈、生成方案并评审 PRD…'),
      failed && row(el('p', { className: 'error-text' }, failed.work.error),
        o.revisitDue && button('重试复评', () => action('process', { needId: failed.id }))),
      pending && row(button((pending.versions.at(-1).stale ? '查看待更新 PRD' : '查看方案与 PRD') + ' · ' + pending.versions.at(-1).sections.title,
        () => navigate('prds', pending.id), 'primary')),
      !pending && !running && prepareDraft(action, [o]),
      !parked && !o.canInvest && o.pending.length > 0 && muted('请核对主目标，再生成 PRD。'),
      !archived && project.goals.length > 0 && linkControls(project,members[0],action),
      details(archived ? '原始证据' : '原始证据与归集纠正', members.map(n => el('div', {className:'evidence'},
        button(n.problem, () => navigate('feedback',n.id)), muted(n.quotes.join(' / ')), badge(n.implementationStatus),
        !archived && canManage && o.pending.includes(n.id) && (targets.length || members.length > 1) && submit('调整归属', data => run('move',{
          source:n.id,destination:data.get('destination') || null,reason:data.get('reason') }),
          field('归入机会',el('select',{name:'destination'},
            members.length > 1 && el('option',{value:''},'拆为新机会'),
            targets.map(t => el('option',{value:t.id},t.title)))),
          field('原因',textarea('reason','',{rows:1})))))),
      !archived && advice && identity('AI 建议 · ' + advice.priority, [advice.recommendation,advice.counterEvidence,advice.next].join('\n')),
      proposalControls(o, current, run),
      canManage && details('调整机会状态',submit('保存状态', data => run('decide', Object.fromEntries(data)),
        muted(archived ? '选择「评估」可恢复此机会。' : '选择「评估」可重新启动评估。选择「手动暂缓」会暂停自动复评。'),
        field('机会名称',textarea('title',o.title,{rows:1,maxLength:500})),
        field('状态',choice('stage',['评估','观察','暂缓','归档','已解决'].map(s=>[s,s==='暂缓'?'手动暂缓':s]),o.stage)),
        field('决策依据',textarea('reason','',{rows:2})),field('下一步或复评条件',textarea('revisit','',{rows:1})))),
      details('决策记录 · ' + o.history.length,[...o.history].reverse().map(e =>
        identity(date(e.at) + ' · ' + e.type + ' ' + (e.stage || ''),[e.by,e.reason,e.revisit,e.recommendation,solutionSummary(e.solutions),e.source].filter(Boolean).join(' · ')))),
      !archived && details('分析与上线验证',needCard(members[0],true)),
      drafts.filter(d => d !== pending).map(d=>button('PRD · ' + d.versions.at(-1).sections.title,()=>navigate('prds',d.id))),
      !archived && implementation(o));
  };
  if (focus) return [card(focus)];
  const groups = active(project).map(g=>[g.id,g.review.version.title]);
  const waiting = current.filter(o => !o.primary || ['观察','暂缓'].includes(o.stage));
  return [...groups.filter(([id])=>!focusId || id===focusId).flatMap(([id,label]) => {
    const items=current.filter(o=>o.primary===id && !waiting.includes(o));
    const compare = compareSolutions(current.filter(o=>o.primary===id || o.related.includes(id)));
    return [items.length ? el('h2',{}, label + ' · ' + items.length + ' 个机会') : null,
      compare && details('比较方案 · ' + label, el('div',{className:'solution-list',innerHTML:compare})),
      prepareDraft(action, items.filter(available), { combine: true }), ...items.map(card)];
  }), ...(focusId ? [] : [block(el('h2',{},'产品机会池 · ' + waiting.length), muted(project.goals.length
    ? '这里保留尚无主目标、观察中及暂缓的机会。' : '进入评估的机会会自动起草并评审 PRD。')),
    !project.goals.length && prepareDraft(action, waiting.filter(available), { combine: true }),
    ...waiting.map(card),
    history.length > 0 && details('历史机会 · ' + history.length,history.map(card))])];
}

export function linkControls(project, need, action) {
  const link = need.link;
  const options = goalChoices(project);
  const run = (cmd, data) => action(cmd, { ...data, needId: need.id, revision: project.revision });
  return [row(badge(link?.primary ? '主目标 · ' + title(project, link.primary) :
    link?.mode === 'extract' ? '机会池 · 已提取评估' : '机会池'),
  link?.related.map(key => badge('关联 · ' + title(project, key)))),
  link && muted(link.reason), link?.suggestGoal && identity('建议调整目标', title(project, link.suggestGoal)),
  !link && need.links.at(-1)?.primary && muted('原主目标已变更或关闭，请重新核对归属。'),
  details('目标依据与人工调整', need.links.map(l => el('div', { className: 'evidence' },
    identity(date(l.at) + ' · ' + (l.by === 'model' ? 'AI' : l.by), l.reason),
    l.matches?.map(m => {
      const version = project.goals.find(g => g.id === m.goalId).versions.find(v => l.versions.includes(v.id));
      const standard = version.standards.find(s => s.id === m.standardId);
      return el('blockquote', {}, m.quote, identity(version.title, describe(standard)), muted(m.reason));
    }))),
    project.permissions.includes('member.manage') && submit('保存目标决定', data => {
      const mode = data.get('mode');
      const primary = data.get('primary');
      if (mode === 'assign' && primary === 'none') throw new Error('请指定主目标。');
      return run('link-goal', { mode, reason: data.get('reason'), ...(mode === 'assign' && {
        primary, related: data.getAll('related').filter(key => key !== primary),
      }) });
    }, field('操作', choice('mode', [['assign', '指定目标'], ['pool', '移入机会池并暂停自动关联'],
      ...(project.permissions.includes('member.manage') ? [['extract', '提取评估，暂不生成 PRD']] : []), ['auto', '恢复自动匹配']])),
    field('主目标', choice('primary', [['none', '未指定'], ...options], link?.primary)),
    options.length > 0 && row(options.map(([key, label]) => el('label', { className: 'goal-check' },
      el('input', { type: 'checkbox', name: 'related', value: key, checked: link?.related.includes(key) }), '关联 · ' + label))),
    field('理由', textarea('reason', '', { rows: 1 })))),
  ];
}
