import { feedbackControls, feedbackFilters, feedbackInput, filterView, quickViews } from './feedbackControls.js';
import { copy, home, mcpConnection, projectDialog, signIn, workspaceView } from './workspace.js';
import { decisionBrief, prdReading, readingText, reviewChecklist, reviewState, solutionSummary } from './solutionFields.js';
import { decisionChanges, decisionPanel, handleReviewClick, productResults, trackDecisionEdit, withPrdAcceptance, withPrdReview } from './prdActions.js';
import { api, badge, block, button, currentPath, date, details, el, field, icon, iconLabel, identity, input, muted, row, show, studioPath, submit, textarea } from './ui.js';

import { goalBoard, opportunityBoard, describe, prepareDraft } from './goals.js';

const fit = { accepted: '符合规划', rejected: '已拒绝', review: '待产品经理裁定' };
const repairStatus = { accepted: '已采纳', rejected: '未采纳', returned: '已退回' };
const implementationStatuses = ['待评审', '待开发', '已拒绝', '已上线'];
const sections = {
  title: '标题', problem: '用户问题', userScenarios: '适用场景', currentBehavior: '当前行为',
  desiredBehavior: '目标行为', scope: '改动范围', acceptance: '验收条件', openQuestions: '待核实与取舍',
};

function sourceEditor(sources, connected) {
  const list = el('div', { className: 'source-list' });
  function add(source) {
    const type = el('select', { 'aria-label': '规划来源' }, ...[
      ['repository', 'GitHub 文件'], ['inline', '项目内录入'],
    ].filter(([value]) => connected || value === 'inline')
      .map(([value, label]) => el('option', { value, selected: value === source.type }, label)));
    const inputs = el('div');
    function fields() {
      inputs.replaceChildren(...(type.value === 'repository'
        ? [field('仓库内文件路径', input('path', source.path || '', { placeholder: 'docs/roadmap.md' }))]
        : [field('规划名称', textarea('title', source.title || '', { rows: 1 })),
          field('规划正文', textarea('plan', source.text || '', { maxLength: 24_000 }))]));
    }
    type.addEventListener('change', fields);
    const entry = el('div', { className: 'source' }, row(type,
      button(iconLabel('trash-2', '移除'), () => {
        if (list.children.length > 1) entry.remove();
        else show('至少需要一份有效的产品规划。', true);
      })), inputs);
    fields();
    list.append(entry);
  }
  sources.forEach(add);
  return {
    controls: el('fieldset', {}, el('legend', {}, '判断需求方向的依据'), list, button(iconLabel('plus', '添加规划来源'), () => {
      if (list.children.length < 5) add({ type: 'inline' });
      else show('最多添加五份规划。', true);
    })),
    read: () => [...list.children].map(item => item.querySelector('select').value === 'repository'
      ? { type: 'repository', path: item.querySelector('[name=path]').value }
      : { type: 'inline', title: item.querySelector('[name=title]').value, text: item.querySelector('[name=plan]').value }),
  };
}

function disconnectControl(project, perform) {
  const name = project.repo.name;
  return details('解除仓库关联', muted('解除后停止代码分析，保留需求、PRD、评审和仓库历史。GitHub 上已提交的文档保留。'),
    submit('确认解除关联', async data => {
      if (data.get('repository') !== name) throw new Error('输入的仓库名称不匹配。');
      await perform({ repository: name, revision: project.revision });
    }, field('输入 ' + name + ' 以确认', input('repository', '', { autocomplete: 'off' }))));
}

function traceLink(key) {
  return el('button',{type:'button','data-trace':key},'查看完整记录');
}

function governancePanel(project, action, installUrl, editProject) {
  const info = block(el('div', { className: 'card-heading' }, el('h2', {}, '项目基本信息'),
    button(iconLabel('square-pen', '编辑项目信息'), editProject)),
  el('div', { className: 'form-grid' }, identity('项目名称', project.name),
    identity('规划来源', project.sources.map(source => el('div', {}, source.path || source.title)))));
  if (!project.repo) return [info, mcpConnection(installUrl, project)];
  const pull = project.takeover?.pull;
  return [info, el('div', { className: 'governance-grid' },
    block(el('h2', {}, '代码仓库'), identity('GitHub 仓库', project.repo.name),
      identity('分支', project.branch), identity('提交', el('code', {}, project.sha)),
      disconnectControl(project, body => action('disconnect-repository', body))),
    block(el('div', { className: 'card-heading' }, el('h2', {}, '规格治理'),
      badge(pull?.state === 'merged' ? '完整治理' : '需求治理')),
      pull && row(muted('接管 · ' + pullState[pull.state]), pullLink(pull)),
      pull?.state === 'merged' && el('a', {
        href: 'https://github.com/' + project.repo.name + '/tree/' + encodeURIComponent(project.takeover.base) + '/RoleUnion/specs',
        target: '_blank', rel: 'noreferrer',
      }, '查看现行规格'),
      pull && project.permissions.includes('project.deliver') && button('刷新交付进度', () => action('refresh-delivery', {}))))];
}

const pullState = { open: '评审中', merged: '已合并', closed: '已关闭' };
const pullLink = pull => el('a', { href: pull.url, target: '_blank', rel: 'noreferrer' }, 'PR #' + pull.number);
const waiting = draft => !draft.supersededBy && !draft.decisions.some(r => r.versionId === draft.versions.at(-1).id);
const numberedTitle = (title, code) => code ? code + ' · ' + title : title;

function deliveryPanel(project, action, write, navigate) {
  const deliver = project.permissions.includes('project.deliver');
  const changes = project.changes ?? [];
  const approved = write ? project.drafts.flatMap(d => {
    const decision = d.decisions.at(-1);
    if (decision?.verdict !== 'accepted') return [];
    const v = d.versions.find(v => v.id === decision.versionId);
    return [{ draftId: d.id, versionId: v.id, title: v.sections.title, repair: d.repair,
      requirement_number: d.allocation?.code }];
  }) : project.approved;
  return [block(el('h2', {}, 'Agent 交付'),
    muted('让工程 Agent 通过 Workspace MCP 查看已采纳的版本和验收条件。'),
    deliver && row(button('复制交付指令', () => copy('通过 RoleUnion MCP 调用 list_engineering_tasks，查看项目 ' + project.id
      + ' 的待交付任务。先核对采纳范围与验收条件。', '已复制交付指令。'), 'primary'),
    project.takeover && button('刷新交付进度', () => action('refresh-delivery', {})))),
    block(el('h2', {}, '已采纳 · ' + approved.length),
      !approved.length && muted('采纳后的 PRD 和修复单会显示在这里。'),
      approved.map(d => row(el('strong', {}, numberedTitle(d.title, d.requirement_number)), traceLink('prd:' + d.draftId + ':' + d.versionId),
        write && button(d.repair ? '查看修复单' : '查看 PRD', () => navigate(d.repair ? 'defects' : 'prds', d.draftId)),
        deliver && (!write || project.takeover?.pull.state === 'merged') && button('复制工程变更指令', () =>
          copy('通过 RoleUnion MCP 为项目 ' + project.id + ' 的 PRD ' + d.draftId + ' 版本 ' + d.versionId + ' 起草工程变更。', '已复制工程变更指令。'))))),
    block(el('h2', {}, '交付记录'), !changes.length && muted('暂无工程变更。'),
      changes.map(c => row(pullLink(c.pull), badge(pullState[c.pull.state]),
        write && traceLink('delivery:' + c.draftId + ':' + c.id))))];
}

function analysisUsage(metrics) {
  if (!metrics) return null;
  const cache = { hit: '命中缓存', cold: '首次拉取', updated: '增量拉取' };
  const stages = { 'select-repositories': '选择仓库', 'select-files': '选择文件', 'select-related-files': '跨仓选择文件', analyze: '联合分析' };
  const tiers = { fast: '快速', deep: '深度推理' };
  const seconds = ms => (ms / 1000).toFixed(1) + ' 秒';
  const tokens = value => value == null ? '未返回' : value.toLocaleString('zh-CN');
  const usage = entry => '输入 ' + tokens(entry.inputTokens) + '（缓存 ' + tokens(entry.cachedTokens)
    + '） · 输出 ' + tokens(entry.outputTokens) + '（推理 ' + tokens(entry.reasoningTokens) + '）';
  return details('分析耗时 ' + seconds(metrics.durationMs) + ' · ' + tokens(metrics.totalTokens) + ' tokens',
    muted(usage(metrics)),
    muted('模型调用 ' + metrics.calls.length + ' 次 · ' + seconds(metrics.modelMs)
      + ' · 费用' + (metrics.cost ? ' ' + metrics.cost.amount + ' ' + metrics.cost.currency : '未返回')),
    ...metrics.repositories.map(r => muted('打开 ' + r.name + (r.cache ? ' · ' + cache[r.cache] : '') + ' · ' + seconds(r.durationMs))),
    ...metrics.calls.map((c, i) => muted((i + 1) + '. ' + stages[c.task] + (c.failed ? '（失败）' : '')
      + ' · ' + [tiers[c.tier], c.model, c.effort, seconds(c.durationMs), usage(c)].filter(Boolean).join(' · '))));
}

function codeLink(project, sha, ref) {
  if (ref.url) return ref.url;
  return 'https://github.com/' + project.repo.name.split('/').map(encodeURIComponent).join('/')
    + '/blob/' + sha + '/' + ref.path.split('/').map(encodeURIComponent).join('/')
    + '#L' + ref.start + '-L' + ref.end;
}

function codeEvidence(project, sha, refs) {
  return refs.map(ref => details(ref.path + ' · ' + ref.start + '–' + ref.end,
    el('a', { href: codeLink(project, sha, ref), target: '_blank', rel: 'noreferrer' }, iconLabel('external-link', '打开仓库中的固定版本')),
    el('pre', {}, ref.excerpt)));
}

function planEvidence(project, decision) {
  const sources = project.plans.find(plan => plan.id === decision?.planId)?.sources || [];
  return (decision?.evidence || []).map(ref => {
    const source = sources[ref.index];
    if (!source) return null;
    return el('blockquote', {}, ref.quote,
      el('footer', {}, source.type === 'repository'
        ? el('a', { target: '_blank', rel: 'noreferrer',
          href: codeLink(project, source.sha, { ...source, start: 1, end: 1 }).split('#')[0] }, iconLabel('external-link', source.path))
        : source.title));
  });
}

function exportVersion(project, version, code) {
  const markdown = Object.entries(sections).map(([key, label]) =>
    (key === 'title' ? '# ' + numberedTitle(version.sections[key], code) : '## ' + label + '\n\n' + (version.sections[key] || '无'))).join('\n\n');
  const evidence = version.context.parts.map(item => {
    const sources = project.plans.find(plan => plan.id === item.planning.planId).sources;
    const plans = item.planning.evidence.map(ref => {
      const source = sources[ref.index];
      const label = source.path || source.title;
      const location = source.sha
        ? '[' + label + '](' + codeLink(project, source.sha, { ...source, start: 1, end: 1 }).split('#')[0] + ')'
        : label;
      return '- 规划 ' + location + ' · ' + ref.quote.replaceAll('\n', '\n  ');
    });
    return [
      '### ' + item.part.title,
      '- 影响范围：' + (item.assessment?.impact.description || '待补充'),
      '- 发生频率：' + (item.assessment?.frequency.description || '待补充'),
      '- 优先级：' + (item.priorityScore == null ? '待补充' : item.priorityScore + '/100'),
      ...item.raw.map(quote => '> ' + quote.replaceAll('\n', '\n> ')),
      '- 规划裁定 · ' + item.planning.reason.replaceAll('\n', '\n  '),
      ...plans,
      ...item.part.references.map(ref => '- [' + ref.path + ':' + ref.start + '](' + codeLink(project, version.context.sha, ref) + ')'),
    ].join('\n');
  }).join('\n\n');
  const goals = version.context.goals.map(g => '### ' + (g.primary ? '主目标' : '关联目标') + ' · ' + g.title +
    '\n\n' + g.standards.map(s => '- ' + describe(s)).join('\n')).join('\n\n');
  const url = URL.createObjectURL(new Blob([markdown, '\n\n## 投入理由与目标\n\n', version.rationale, '\n\n', goals,
    '\n\n', version.context.opportunities.map(o => solutionSummary(o.solutions)).join('\n'),
    '\n\n## 需求与依据\n\n', evidence, '\n'], { type: 'text/markdown;charset=utf-8' }));
  const download = el('a', { href: url, download: 'roleunion-prd-' + (code || version.id.slice(0, 8)) + '.md' });
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function openProject(path, session) {
  const [spaces, data] = await Promise.all([api('/workspaces'), api(path)]);
  let project = data;
  const space = spaces.find(w => w.id === project.workspace_id);
  const tabs = { planning: '产品规划', feedback: '反馈收件箱', prds: 'PRD', defects: '缺陷管理', delivery: 'Agent 交付', repositories: '项目治理' };
  const available = () => Object.keys(tabs).filter(key => key !== 'repositories' || project.permissions.includes('project.write'));
  const currentTab = () => available().find(key => key === location.hash.slice(1)) || 'planning';
  let tab = currentTab();
  let focusId;
  function navigate(next, id, version) {
    focusId = ['planning', 'feedback'].includes(next) ? id : null;
    activeDraft = id;
    versionId = version;
    if (tab !== next) history.pushState(null, '', '#' + next);
    tab = next;
    view();
    document.querySelector('main').scrollIntoView({ block: 'start' });
  }
  let initial = new URLSearchParams(location.search).get('record');
  let activeDraft;
  let versionId;
  let timer;
  let needFilter = 'active';
  let kindFilter = '', severityFilter = '', query = '';

  const inProgress = () => project.needs.some(n => n.work?.status === 'queued');
  const editing = () => document.querySelector('dialog[open], details[open] form, form :focus, .inbox-filters :focus, textarea:focus, [aria-busy=true], [data-edited], .decision-reason');
  function watch(current) {
    clearTimeout(timer);
    if (!inProgress()) return;
    timer = setTimeout(async () => {
      if (current !== project) return;
      if (editing()) return watch(current);
      const next = await api(path).catch(() => null);
      if (current !== project) return;
      if (!next || editing()) return watch(current);
      project = next;
      watch(next);
      view();
    }, 4000);
  }

  async function update(nextTab = tab) {
    project = await api(path);
    watch(project);
    if (tab !== nextTab) navigate(nextTab, activeDraft);
    else view();
  }

  async function action(command, body, nextTab = tab) {
    const result = await api(path + '/' + command, body);
    if (command === 'repair') { activeDraft=result.id;versionId=null;nextTab='defects'; }
    if (command === 'prepare-draft' || command === 'edit-draft') {
      activeDraft = result.id;
      versionId = null;
    }
    await update(nextTab);
    return result;
  }

  function feedbackEvidence(item) {
    const conversation = project.conversations.find(c => c.id === item.conversationId);
    return details('用户原话和对话', item.quotes.map(quote => el('blockquote', {}, quote)),
      conversation.messages.map(message => el('div', {},
        identity(message.role === 'user' ? '用户' : 'RoleUnion', message.text),
        message.observations && identity('附件摘要', message.observations))));
  }

  function handling(need) {
    const panel=el('div',{innerHTML:feedbackControls(need,project.needs,!need.implementation &&
      (!need.opportunityId || project.permissions.includes('member.manage')))});
    panel.onsubmit=async event=>{
      event.preventDefault();
      const form=event.target;
      const data=feedbackInput(form.dataset.form,new FormData(form));
      const submitter=event.submitter;
      submitter.disabled=true;
      try { await action(data.action,data); }
      catch (error) { show(error.message,true);submitter.disabled=false; }
    };
    return panel;
  }

  function pending(n) {
    if (n.flow.stage) return n.flow.open && (!n.opportunityId || n.flow.repairId);
    return (!project.opportunities.some(o=>o.id===n.opportunityId) || n.work?.status==='failed')
      && !['已上线','已拒绝'].includes(n.implementationStatus);
  }

  function inbox() {
    const list = el('div', { className: 'panels' });
    const empty = block(muted(project.needs.length ? '暂无符合条件的反馈。' : '还没有反馈。复制 Studio 链接，邀请用户提交反馈。'));
    const items = project.needs.slice().sort((a, b) =>
      Number(b.flow.urgent) - Number(a.flow.urgent) || (b.priorityScore ?? -1) - (a.priorityScore ?? -1));
    const cards = items.map(n => needCard(n));
    list.append(...cards, empty);

    const states = [...new Set([...implementationStatuses, '待确认', '修复中', '待验证', '已解决', '需重修', '已关闭'])];
    const urgent = items.filter(n => n.flow.urgent).length;
    const status = el('select', { 'aria-label': '反馈状态', onchange: () => { needFilter = status.value; paint(); } },
      [['active', '待处理'], ['urgent', '紧急 · ' + urgent], ['blocked', '待补齐'], ['all', '全部状态'], ...states.map(s => [s, s])]
        .map(([value, label]) => el('option', { value }, label)));
    const search = input('query', query, { required: false, type: 'search', 'aria-label': '搜索反馈', placeholder: '搜索反馈编号、标题或正文',
      oninput() {
        query = this.value;
        if (/^FB-\d{4,}$/i.test(query.trim())) needFilter = 'all';
        paint();
      } });
    const options = el('div', { id: 'inbox-options', className: 'inbox-filters', innerHTML: feedbackFilters() + quickViews(items),
      hidden: !kindFilter && !severityFilter, onchange: () => { kindFilter = kind.value; severityFilter = severity.value; paint(); } });
    const [kind, severity] = options.querySelectorAll('select');
    const toggle = el('button', { type: 'button', 'aria-controls': options.id, 'aria-expanded': String(!options.hidden), onclick() {
      options.hidden = !options.hidden;
      this.setAttribute('aria-expanded', String(!options.hidden));
    } }, iconLabel('list-filter', '筛选'));
    const reset = button('重置', () => {
      needFilter = 'active';
      kindFilter = severityFilter = query = search.value = '';
      paint();
      search.focus();
    }, 'quiet');
    const count = el('small', { className: 'muted', 'aria-live': 'polite' });
    const shortcuts = [...options.querySelectorAll('button')].map(control => {
      const next = filterView(control.dataset.view, 'active');
      const state = next.status || 'all';
      control.onclick = () => {
        needFilter = state;
        kindFilter = next.kind;
        severityFilter = '';
        paint();
      };
      return () => control.setAttribute('aria-pressed', String(kindFilter === next.kind && needFilter === state && !severityFilter));
    });
    function paint() {
      const term = query.trim().toLowerCase();
      let total = 0;
      items.forEach((n, i) => {
        const matches = needFilter === 'all' || (needFilter === 'active' ? pending(n) : needFilter === 'blocked' ? n.blocked
          : needFilter === 'urgent' ? n.flow.urgent : (n.flow.stage ?? n.implementationStatus) === needFilter);
        cards[i].hidden = !matches || Boolean(kindFilter && n.flow.kind !== kindFilter) || Boolean(severityFilter && n.flow.severity !== severityFilter)
          || ![n.feedbackNumber, n.problem, n.context, n.outcome, ...n.quotes].join(' ').toLowerCase().includes(term);
        if (!cards[i].hidden) total++;
      });
      empty.hidden = total > 0;
      status.value = needFilter;
      kind.value = kindFilter;
      severity.value = severityFilter;
      shortcuts.forEach(sync => sync());
      count.textContent = total + ' / ' + items.length + ' 条';
      reset.hidden = needFilter === 'active' && !kindFilter && !severityFilter && !query;
    }
    paint();
    return [block(el('div', { className: 'inbox-filters', role: 'search', 'aria-label': '筛选反馈' }, status,
      el('span', { className: 'search-box' }, icon('search'), search), toggle, reset, count), options), list];
  }

  function needCard(need, planning = false) {
    const title = el('div', {}, el('h2', {}, need.problem),
      el('small', { className: 'feedback-meta' }, el('strong', {}, need.feedbackNumber), date(need.submittedAt)));
    const criteria = need.acceptanceCriteria;
    const standards = criteria?.length > 0 && el('details', { className: 'criteria', open: criteria.length <= 3 },
      el('summary', {}, iconLabel('chevron-right', '交付标准 · ' + criteria.length + ' 条')),
      criteria.map(c => identity(c.scenario, c.expectedResult)));
    if (need.blocked) return block(row(badge('已拦截 · 使用信息不完整', 'rejected'), muted('暂停分析、评审和开发')), title,
      identity('使用场景', need.context), traceLink('need:'+need.id), feedbackEvidence(need),
      details('记录用户补充信息', muted('请先与用户确认，再如实记录原话。'),
        submit('确认补齐并继续处理', data => action('complete-assessment', {
          needId: need.id, revision: project.revision, source: data.get('source'), confirmed: data.get('confirmed') === 'on',
          assessment: {
            impact: { level: data.get('impactLevel'), description: data.get('impactQuote'), quote: data.get('impactQuote') },
            frequency: { level: data.get('frequencyLevel'), description: data.get('frequencyQuote'), quote: data.get('frequencyQuote') },
          },
        }), el('div', { className: 'form-grid' },
          field('影响范围等级', el('select', { name: 'impactLevel', required: true }, el('option', { value: '' }, '选择用户确认的范围'),
            ...Object.entries({ individual: '个人', team: '单个团队', teams: '多个团队', organization: '整个组织', ecosystem: '跨组织或全部用户' }).map(([value,label]) => el('option', { value }, label)))),
          field('发生频率等级', el('select', { name: 'frequencyLevel', required: true }, el('option', { value: '' }, '选择用户确认的频率'),
            ...Object.entries({ rare: '偶发或一次性', monthly: '每月', weekly: '每周', daily: '每天', continuous: '每天多次或持续发生' }).map(([value,label]) => el('option', { value }, label))))),
        field('影响范围 · 用户原话', textarea('impactQuote', '', { maxLength: 500, rows: 2 })),
        field('发生频率 · 用户原话', textarea('frequencyQuote', '', { maxLength: 500, rows: 2 })),
        field('确认来源（如访谈时间、反馈链接）', textarea('source', '', { rows: 1, maxLength: 240 })),
        field('以上信息已向用户确认', input('confirmed', 'on', { type: 'checkbox' })))));
    if (!planning && (need.flow.stage || ['guidance','uncertain'].includes(need.flow.kind))) {
      const repair=need.flow.repairId;
      return block(title, handling(need),
        identity('使用场景',need.context),identity('预期行为',need.outcome),
        identity('影响范围与频率',need.assessment.impact.description+' · '+need.assessment.frequency.description),
        standards, traceLink('need:'+need.id),feedbackEvidence(need),
        need.flow.kind==='bug' && project.repo && need.flow.open && button('核实代码行为',()=>action('feedback-code',{item:need.id})),
        need.codeCheck && identity('代码核实 · '+need.codeCheck.sha.slice(0,8),need.codeCheck.behaviors.join(' · ')||'暂无充分证据，请人工核实。'),
        repair && button('打开修复单',()=>navigate('defects',repair)),
        !repair && need.flow.open && details('关闭反馈',submit('确认关闭',data=>action('feedback-classify',
          {item:need.id,kind:need.flow.kind,reason:data.get('reason'),close:true}),field('处理结果或关闭原因',textarea('reason','',{rows:1,maxLength:1000})))));
    }
    const decision = need.decisions.at(-1);
    const active = decision?.planId === project.planId ? decision : null;
    const analysis = need.analysis;
    const currentAnalysis = analysis && analysis.sha === project.sha && analysis.decisionId === active?.id;
    const running = need.work?.status === 'queued';
    const failed = need.work?.status === 'failed';
    const approved = project.drafts.some(d => !d.repair && d.decisions.at(-1)?.verdict === 'accepted' &&
      d.versions.at(-1).context.parts.some(p => p.needId === need.id));
    const status = active ? fit[active.verdict] : running ? '正在判断' : decision ? '规划已更新' : '等待判断';
    return block(el('div', { className: 'card-heading' }, title, badge(status, active?.verdict || 'review')),
      !planning && handling(need),
      row(badge(need.implementationStatus), badge(need.priorityScore === null ? '优先级待补充' : need.priorityScore + ' / 100')),
      el('div', { className: 'form-grid' }, identity('使用场景', need.context), identity('期望结果', need.outcome)),
      el('div', { className: 'form-grid' }, identity('使用的影响范围', need.assessment?.impact.description || '待用户补充'),
        identity('使用场景的发生频率', need.assessment?.frequency.description || '待用户补充')),
      standards, need.assessment && details('评分依据', muted('影响范围与频率各 1–5 档，相乘后 × 4，最高 100 分。'),
        el('blockquote', {}, need.assessment.impact.quote), el('blockquote', {}, need.assessment.frequency.quote)),
      planning && details('更新实现状态', submit('保存实现状态', data => action('set-implementation', {
        ...Object.fromEntries(data), needId: need.id, opportunityId: need.opportunityId, revision: project.revision,
      }), field('实现状态', el('select', { name: 'status' }, implementationStatuses.map(status =>
        el('option', { value: status, selected: status === need.implementationStatus }, status)))),
      field('变更说明', textarea('reason', '', { rows: 1, maxLength: 240 })),
      field('发布或部署验证链接（已上线必填）', input('release', need.implementation?.release || '', { required: false, type: 'url' })))),
      need.implementationHistory?.length > 0 && details('实现状态历史', need.implementationHistory.map(item =>
        identity(item.status + ' · ' + date(item.at), item.reason + (item.release ? '\n' + item.release : '')))),
      traceLink('need:'+need.id), feedbackEvidence(need),
      !planning && need.opportunityId && button('查看机会 · ' + (project.opportunities.find(o => o.id === need.opportunityId)?.title || '待重新评估'),
        () => navigate('planning', need.opportunityId)),
      project.followups.filter(f => f.needId === need.id).map(f => identity('回访 · ' + date(f.at),
        f.answer ? f.answer.result + ' · ' + f.answer.note : '未回复')),
      decision && details('规划判断与历史', ...need.decisions.map(item => el('div', { className: 'evidence' },
        row(badge(fit[item.verdict], item.verdict), muted(date(item.at) + ' · ' + (item.by === 'model' ? '系统' : '产品经理'))),
        el('p', {}, item.reason), planEvidence(project, item)))),
      active && !approved && details(active.verdict === 'review' ? '需要人工裁定' : '修正规划裁定', submit(iconLabel('save', '保存裁定'), data => action('decide-fit', {
        needId: need.id, decisionId: active.id, verdict: data.get('verdict'), reason: data.get('reason'),
      }), el('p', {}, active.reason), planEvidence(project, active),
      field('裁定结果', el('select', { name: 'verdict' }, el('option', { value: 'accepted' }, '符合规划'),
        el('option', { value: 'rejected' }, '拒绝'))), field('理由', textarea('reason', '', { rows: 2 })))),
      failed && el('p', { className: 'error-text' }, need.work.error),
      failed && analysisUsage(need.work.metrics),
      running && muted('正在核对反馈，完成后自动更新。'),
      !approved && !running && (failed || !active || (active?.verdict === 'accepted' && !need.opportunityId) || (planning && project.repo && (!project.goals.length || need.link?.primary || need.link?.mode === 'extract')))
        && button(failed ? iconLabel('rotate-cw', '重试处理') : active ? iconLabel('refresh-cw', '刷新代码分析') : iconLabel('list-checks', '判断规划符合度'),
          () => action('process', { needId: need.id })),
      planning && currentAnalysis && details('代码分析 · ' + analysis.parts.length + ' 项', muted(analysis.summary),
        analysisUsage(analysis.metrics),
        analysis.coverage.repositories && muted('候选仓 ' + analysis.coverage.candidateRepositories + ' 个 · 证据 ' + analysis.coverage.evidence + ' 处'),
        muted('读取 ' + analysis.coverage.filesRead + ' 个文件 · ' + analysis.sha.slice(0, 8)),
        analysis.coverage.repositories && muted('已向模型提供 ' + analysis.coverage.pathsOffered + ' / ' + analysis.coverage.sourcePaths + ' 条文件路径'),
        analysis.coverage.repositories?.length === 0 && muted('未匹配到相关业务仓库，需人工核实。'),
        ...(analysis.coverage.repositories ?? []).map(repo => muted(repo.name + ' · ' + (repo.unavailable
          ? '无法读取，未纳入分析' : repo.filesRead + ' 个文件 · ' + repo.branch + ' · ' + repo.sha.slice(0, 8)))),
        ...analysis.parts.map(part => el('div', { className: 'evidence' },
          row(el('strong', {}, part.title), badge(({ change: '待改动', satisfied: '已有能力', verify: '待核实' })[part.kind], part.kind)),
          identity('当前行为', part.current), identity('涉及的变化', part.change), muted(part.reason),
          codeEvidence(project, analysis.sha, part.references)))));
  }

  function implementation(o) {
    const groups = project.candidates.filter(c => c.parts.some(p => p.need.opportunityId === o.id));
    if (!groups.length) return null;
    return details('代码改动与拆并 · ' + groups.length, ...groups.map(candidateCard));
  }

  function candidateCard(candidate) {
    return block(el('div', { className: 'card-heading' }, el('h2', {}, candidate.title), badge(candidate.parts.length + ' 项来源')),
      candidate.parts.map(({ need, part }) => {
        const alternatives = project.candidates.filter(item => item.id !== candidate.id);
        const suggested = alternatives.find(item => item.id === part.suggestedMerge);
        return el('div', { className: 'evidence' },
          identity('目标与场景', part.goal + '\n' + need.context), identity('当前行为', part.current), identity('建议改动', part.change),
          identity('依据与限制', part.reason),
          project.goals.filter(g => g.id === need.links.at(-1)?.primary || need.links.at(-1)?.related.includes(g.id))
            .map(g => identity(g.review.version.title, g.review.version.standards.map(describe).join(' / '))),
          need.analysis.parts.filter(p => p.kind === 'verify').map(p => identity('待核实', p.reason)),
          details('原始反馈及代码依据', need.quotes.map(quote => el('blockquote', {}, quote)),
            codeEvidence(project, project.sha, part.references), planEvidence(project, need.decisions.at(-1))),
          suggested && button(iconLabel('merge', '合并建议 · ' + suggested.title), () => action('regroup', { partId: part.id, from: candidate.id, target: suggested.id })),
          alternatives.length > 0 && details('移到另一项改动', submit(iconLabel('merge', '合并'), data => action('regroup', {
            partId: part.id, from: candidate.id, target: data.get('target'),
          }), field('目标改动', el('select', { name: 'target' },
            alternatives.map(item => el('option', { value: item.id }, item.title)))))),
          candidate.parts.length > 1 && button(iconLabel('split', '拆为独立改动'), () => action('regroup', {
            partId: part.id, from: candidate.id, target: null,
          })));
      }));
  }

  const reading = text => el('div', { innerHTML: readingText(text) });
  function discussion(draftId, versionId, questions = [], pending) {
    const ref = { draftId, versionId };
    const answer = pending && project.permissions.includes('project.write');
    return questions.map(q => el('section', { className: 'panel', 'data-review-question': q.id },
      identity(q.kind === 'blocking' ? '阻塞问题' : '建议', reading(q.text)),
      q.answer ? identity('答复', reading(q.answer.text)) : answer && submit('答复问题', data =>
        action('answer-question', { ...ref, question_id: q.id, answer: data.get('answer') }),
      field('答复', textarea('answer', '', { maxLength: 1500 })))));
  }

  function repairControls(draft, version) {
    const ref = { draftId: draft.id, versionId: version.id };
    return block(el('h2', {}, '修复单评审'),
      submit(iconLabel('save', '保存修复单评审'), data => action('decide-draft', { ...ref, ...Object.fromEntries(data) }),
        field('决定', el('select', { name: 'verdict' }, el('option', { value: 'accepted' }, '采纳'),
          el('option', { value: 'returned' }, '退回修改'), el('option', { value: 'rejected' }, '拒绝'))),
        field('评审意见', textarea('reason', '', { rows: 2 }))));
  }

  function decisionEditor(draft, version, state) {
    const reading = el('div', { innerHTML: prdReading(version.sections, sections, !state.blocking.length) });
    if (state.blocking.length) return [!state.stale && details('查看 PRD 正文', reading),
      muted('请先答复团队的阻塞问题，再修订正文或调整方案。')];
    const scopes = version.context.opportunities;
    const opportunities = scopes.map(scope => project.opportunities.find(o => o.id === scope.id)).filter(o => o?.pending.length);
    const prepare = prepareDraft((...args) => withPrdReview(prepare.querySelector('button[type=submit]'),
      () => action(...args)), opportunities, state.stale ? {} : { adjust: scopes });
    if (state.stale) return prepare || button('查看产品机会', () => navigate('planning'));
    const save = data => withPrdReview(revise.querySelector('button[type=submit]'), () => action('edit-draft', {
      draftId: draft.id, versionId: version.id, sections: Object.fromEntries(data), ...decisionChanges(revise),
    }));
    const form = submit('保存新版本并重新评审', save, Object.entries(sections).map(([key, label]) =>
      field(key === 'acceptance' ? '验收条件（来自原始反馈，只读）' : label, textarea(key, version.sections[key], {
        rows: key === 'title' ? 1 : 4,
        defaultValue: version.sections[key], required: key !== 'openQuestions', readOnly: key === 'acceptance',
        maxLength: key === 'acceptance' ? undefined : key === 'title' ? 500 : 5000,
      }))), el('button', { type: 'button', 'data-cancel-prd': true }, '取消修订'));
    form.hidden = true;
    const revise = details('查看 PRD 正文', reading, form);
    revise.dataset.reviewTarget = 'revise';
    return el('div', { className: 'decision-editor' }, revise, prepare);
  }

  function teamDiscussion(draft, version, state) {
    const answered = draft.questions?.filter(q => q.answer && !state.blocking.includes(q)) ?? [];
    const questions = [...state.blocking, ...state.suggestions, ...answered];
    const entries = discussion(draft.id, version.id, questions, true);
    if (!questions.length) return entries;
    const title = ['团队讨论', state.blocking.length && state.blocking.length + ' 项待答复',
      state.suggestions.length && state.suggestions.length + ' 条建议（不影响采纳）',
      answered.length && answered.length + ' 条已答复'].filter(Boolean).join(' · ');
    const thread = details(title, entries);
    thread.dataset.reviewTarget = 'discussion';
    return thread;
  }

  function decisionControls(draft, version, state) {
    if (!project.permissions.includes('member.manage')) return muted('等待项目负责人或有编辑权限的管理员决策。');
    const ref = { draftId: draft.id, versionId: version.id };
    return el('form', { className: 'decision-actions', innerHTML: decisionPanel(state, 'decision-hint'),
      onsubmit: async event => {
        event.preventDefault();
        const form = event.currentTarget;
        if (form.inert || !event.submitter || event.submitter.disabled) return;
        const verdict = event.submitter.value;
        const reason = form.elements.namedItem('reason')?.value.trim();
        form.inert = true;
        const decide = () => action('decide-draft', { ...ref, verdict, reason });
        try {
          if (verdict === 'accepted') await withPrdAcceptance(event.submitter, decide);
          else await decide();
        }
        catch (error) { show(error.message, true); }
        finally { form.inert = false; }
      },
    });
  }

  const updatingDraft = version => project.needs.some(n =>
    n.work?.status === 'queued' && version.context.opportunityIds.includes(n.opportunityId));

  function draftStatus(draft, version) {
    const decision = draft.decisions.find(item => item.versionId === version.id);
    if (decision) return (draft.repair ? repairStatus : productResults)[decision.verdict];
    if (draft.supersededBy) return '已合并';
    if (version !== draft.versions.at(-1)) return '历史版本';
    if (draft.repair) return '待评审';
    if (version.blocked) return '待补齐';
    if (updatingDraft(version)) return '更新中';
    return reviewState(version.review, draft.questions, version.stale).label;
  }

  function releasePanel(draft, version) {
    const releases = draft.releases || [];
    const link = input('url', '', { type: 'url', pattern: 'https://.+', placeholder: 'https://…', maxLength: 1500 });
    const form = submit('确认已上线并发起回访', async data => {
      link.readOnly = true;
      try {
        await action('record-release', { draftId: draft.id, versionId: version.id, url: data.get('url').trim() });
      } finally {
        link.readOnly = false;
      }
    }, field('发布验证链接（HTTPS）', link));
    form.className = 'release-form';
    const confirm = form.querySelector('button');
    confirm.disabled = true;
    link.addEventListener('input', () => { confirm.disabled = !link.validity.valid; });
    return block(el('h2', {}, '上线与回访 · ' + releases.length + ' 次上线'),
      muted('请先核实生产环境已上线。登记后向原反馈人发起回访，不执行部署。'), form,
      releases.length > 0 && details('上线记录', releases.map(r => el('div', {},
        el('a', { href: r.url, target: '_blank', rel: 'noreferrer' }, date(r.at) + ' · ' + r.requests.length + ' 条回访')))));
  }

  function drafts(items) {
    if (!items.length) return block(el('h2', {}, '暂无 PRD'),
      muted(inProgress() ? '正在核对反馈、生成方案并评审 PRD…' : '符合规划的需求归集后会自动生成方案与 PRD。'),
      button('查看产品机会', () => navigate('planning')));
    const draft = items.find(item => item.id === activeDraft) || items.findLast(waiting) || items.at(-1);
    const label = draft.repair ? '修复单' : 'PRD 草案';
    const latest = draft.versions.at(-1);
    const version = draft.versions.find(item => item.id === versionId) || latest;
    const decision = draft.decisions.find(item => item.versionId === version.id);
    const picker = el('select', { 'aria-label': label, onchange: event => {
      activeDraft = event.target.value;
      versionId = null;
      view();
    } }, items.map(item => el('option', {
      value: item.id, selected: item.id === draft.id,
    }, draftStatus(item, item.versions.at(-1)) + ' · ' + numberedTitle(item.versions.at(-1).sections.title, item.allocation?.code))));
    const versions = el('select', { 'aria-label': '草案版本', onchange: event => {
      versionId = event.target.value;
      view();
    } }, draft.versions.map((item, index) => el('option', {
      value: item.id, selected: item.id === version.id,
    }, '版本 ' + (index + 1) + ' · ' + date(item.at))));
    const body = Object.entries(sections).filter(([key]) => key !== 'title').map(([key, label]) =>
      identity(label, reading(version.sections[key] || '无')));
    const delivery = project.changes?.find(change => change.versionId === version.id)?.pull;
    const goals = version.context.goals.map(g => identity(g.primary ? '主目标' : '关联目标', g.title + ' · ' + g.standards.map(describe).join(' / ')));
    const provenance = details('规划与代码证据 · ' + (version.context.sha?.slice(0, 8) || '未关联仓库'),
      !draft.repair && goals, version.context.parts.map(item =>
      el('div', { className: 'evidence' }, el('strong', {}, item.part.title), identity('规划判断', item.planning.reason),
        !draft.repair && item.part.change && identity('具体改动', reading(item.part.change)),
        identity('影响范围与发生频率', (item.assessment?.impact.description || '待补充') + ' · ' + (item.assessment?.frequency.description || '待补充')),
        muted('优先级：' + (item.priorityScore == null ? '待补充' : item.priorityScore + '/100')),
        item.raw.map(quote => el('blockquote', {}, quote)), planEvidence(project, item.planning),
        codeEvidence(project, version.context.sha, item.part.references))),
    version.context.unresolved.map(item => el('div', { className: 'evidence' },
      identity('待核实 · ' + item.title, item.reason), codeEvidence(project, version.context.sha, item.references))));
    const pending = version === latest && !decision && !version.blocked;
    const product = pending && !draft.repair && !draft.supersededBy;
    const updating = product && updatingDraft(version);
    const state = product && !updating ? reviewState(version.review, draft.questions, version.stale) : null;
    const accepted = decision?.verdict === 'accepted';
    const compact = accepted && !draft.repair;
    const recordKey = 'prd:' + draft.id + ':' + version.id;
    const links = draft.repair ? [] : version.context.opportunities.filter(scope => project.opportunities.some(o => o.id === scope.id))
      .map(scope => button('查看机会 · ' + scope.title, () => navigate('planning', scope.id)));
    const header = [
      el('div', { className: 'card-heading' }, el('h2', {}, version.sections.title),
        badge(state ? el('span', { 'data-review-label': true }, state.label) : draftStatus(draft, version),
          decision?.verdict || (state?.ready ? 'accepted' : 'review'))),
      row(compact && (draft.allocation
        ? el('strong', {}, '需求编号 ' + draft.allocation.code)
        : project.permissions.includes('member.manage') && version === latest
          && button('补领需求编号', () => action('number-prd', { draftId: draft.id, versionId: version.id }))),
      traceLink(recordKey), muted(new Set(version.context.parts.map(p => p.needId)).size + ' 条原始反馈'), !compact && links),
    ];
    const explanation = decision && identity('决策说明', decision.reason);
    let content;
    if (draft.repair) {
      content = [identity('既有行为依据', version.rationale), goals, explanation, body, provenance];
    } else {
      const article = el('article', { className: 'prd-document' }, body);
      const brief = el('div', { className: 'decision-brief', innerHTML: decisionBrief(version.context.opportunities,
        version.review, { history: !state || state.stale }) });
      const record = el('template', { 'data-trace-detail': recordKey });
      record.content.append(el('div', { className: 'prd-record' }, article,
        version.rationale && identity('投入理由', reading(version.rationale)), brief, provenance));
      content = [explanation, (!state || state.stale || state.boundary === 'invalid') && article.cloneNode(true), record];
    }
    const questions = !state && version === latest && discussion(draft.id, version.id, draft.questions, !decision && !draft.supersededBy);
    const handoff = [
      delivery && el('a', { href: delivery.url, target: '_blank', rel: 'noreferrer' }, '工程变更 PR #' + delivery.number),
      !delivery && project.permissions.includes('project.deliver') && accepted && project.takeover?.pull.state === 'merged'
        && button('复制工程变更指令', () => navigator.clipboard.writeText(
          '通过 RoleUnion MCP 为项目 ' + project.id + ' 的 PRD ' + draft.id + ' 版本 ' + version.id + ' 起草工程变更。')),
      accepted && !version.blocked && button(iconLabel('download', '导出 Markdown'),
        () => exportVersion(project, version, draft.allocation?.code), 'primary'),
    ];
    return [
      block(el('div', { className: 'form-grid' }, field(label, picker), field('版本', versions))),
      state ? el('section', {
        className: 'panel decision-card', oninput: event => trackDecisionEdit(event.target),
        onclick: event => handleReviewClick(event.target, (_form, changes) =>
          api(path + '/suggest-revision', { draftId: draft.id, versionId: version.id, ...changes }),
          (_form, sections, _reason, changes) => action('edit-draft', { draftId: draft.id, versionId: version.id, sections, ...changes })),
      }, header,
      state.stale ? el('p', { className: 'review-alert' }, state.reason)
        : (!state.ready || state.scope) && el('div', { innerHTML: reviewChecklist(state, {
          editable: true, manager: project.permissions.includes('member.manage'),
        }) }),
      state.boundary !== 'invalid' && decisionEditor(draft, version, state), teamDiscussion(draft, version, state), content,
      !state.stale && decisionControls(draft, version, state))
      : block(header, updating && el('p', { role: 'status' }, '正在核对最新反馈，完成后会自动更新此页。'),
        compact ? details('PRD 正文与交付', content, questions, row(links, handoff)) : [content, handoff],
        version.blocked && el('div', { className: 'blocking-banner' }, '此版本缺少完整的影响范围或发生频率，已拦截评审与导出。补齐需求后，请重新生成 PRD。')),
      !compact && questions,
      accepted && !version.blocked && releasePanel(draft, version),
      pending && draft.repair && repairControls(draft, version),
      pending && draft.supersededBy && button('查看合并后的 PRD', () => navigate('prds', draft.supersededBy)),
    ];
  }

  function go({ key }) {
    const [kind,id,version] = key.split(':');
    if (kind==='prd' || kind==='delivery') {
      const draft = project.drafts.find(d => d.id === id);
      navigate(draft?.repair ? 'defects' : 'prds', id,
        kind === 'prd' ? version : project.changes?.find(c => c.id === version)?.versionId);
    } else if (kind==='need') navigate('feedback',id);
    else navigate('planning',kind==='op' ? id : undefined);
    const control = [...document.querySelectorAll('[data-trace]')].find(b=>b.dataset.trace===key);
    control?.scrollIntoView({block:'center'});
  }

  function editProject() {
    const sources = sourceEditor(project.sources, Boolean(project.repo));
    projectDialog('编辑项目信息', '保存修改', async data => {
      await action('edit-project', { name: data.get('name'), sources: sources.read(), revision: project.revision });
      show('已更新项目信息。');
    }, field('项目名称', input('name', project.name, { maxLength: 48, autofocus: true })), sources.controls);
  }

  function projectBar(write) {
    const count = project.drafts.filter(d => !d.repair && (write ? waiting(d) : d.pending)).length;
    const links = available().map(id => el('a', {
      href: '#' + id, 'aria-current': tab === id ? 'page' : null,
      onclick: event => {
        if (tab === id && focusId) {
          event.preventDefault();
          navigate(id);
        }
      },
    }, tabs[id], id === 'prds' && count > 0 && el('span', { className: 'count', 'aria-label': count + ' 份待处理' }, count)));
    const refresh = button(icon('refresh-cw'), () => update());
    refresh.setAttribute('aria-label', '刷新项目');
    refresh.title = '刷新项目';
    const invite = write && new URL(studioPath + '/submit/' + project.id + '/' + project.invite, location.origin).href;
    return el('header', { className: 'project-bar' }, el('nav', { className: 'tabs', 'aria-label': '项目栏目' }, links),
      row(write && button('复制 Studio 链接', () => copy(invite, '已复制 Studio 链接。')),
        write && el('a', { className: 'button primary', href: invite, target: '_blank', rel: 'noreferrer' }, '打开 Studio'), refresh));
  }

  function readOnly() {
    if (tab === 'feedback') return block(el('h2', {}, '反馈收件箱'), project.needs.length
      ? project.needs.map(need => row(el('span', {}, need.problem), badge(need.implementationStatus), traceLink('need:' + need.id)))
      : muted('暂无反馈。'));
    if (tab === 'prds' || tab === 'defects') {
      const label = tab === 'defects' ? '修复单' : 'PRD';
      const items = project.drafts.filter(d => d.repair === (tab === 'defects'));
      return block(el('h2', {}, label), items.length
        ? items.map(draft => details(numberedTitle(draft.title, draft.requirement_number), traceLink('prd:' + draft.draftId + ':' + draft.versionId),
        Object.entries(sections).map(([key, label]) => identity(label, draft[key])),
        discussion(draft.draftId, draft.versionId, draft.questions, draft.pending)))
        : muted('暂无' + label + '。'));
    }
    return block(el('h2', {}, '产品规划'), project.goals.map((title, i) =>
      row(el('h3', {}, title), traceLink(project.trace.items.filter(r => r.type === '产品目标')[i].key))),
      project.plans.flatMap(plan => plan.sources.map(source => identity(source.title || source.path, source.text))));
  }

  function defects() {
    const reports = project.needs.filter(n => n.flow.kind === 'bug');
    const repairs = project.drafts.filter(d => d.repair);
    const pending = reports.filter(n => !n.flow.repairId && n.flow.open);
    return [block(el('h2', {}, '缺陷管理'), muted('待确认 ' + pending.length + ' · 修复单 ' + repairs.length),
      !reports.length && muted('暂无缺陷。用户提交的缺陷会在这里等待确认。'),
      reports.length > pending.length && details('已处理报告', reports.filter(n => !pending.includes(n))
        .map(n => row(button(n.problem, () => navigate('feedback', n.id)), badge(n.flow.stage),
          n.flow.repairId && button('查看修复单', () => navigate('defects', n.flow.repairId)))))),
      ...pending.map(n => needCard(n)), repairs.length > 0 && drafts(repairs)];
  }

  function view() {
    const write = project.permissions.includes('project.write');
    const blocked = project.needs.filter(n => n.blocked).length;
    let content;
    if (tab === 'delivery') content = deliveryPanel(project, action, write, navigate);
    else if (!write) content = readOnly();
    else if (tab === 'planning') {
      const currentPlan = project.plans.find(item => item.id === project.planId);
      const plans = sourceEditor(project.sources, Boolean(project.repo));
      const board = opportunityBoard(project, action, navigate, needCard, implementation, focusId);
      content = focusId ? [button('返回产品规划', () => navigate('planning')), ...board] :
        [...goalBoard(project, action, navigate), block(details('产品战略 · 长期方向与边界',
        identity('生效规划版本', currentPlan.id.slice(0, 8) + ' · ' + date(currentPlan.createdAt)),
        details('查看生效的规划正文', ...currentPlan.sources.map(source =>
          identity(source.path || source.title, source.text))),
        submit(iconLabel('save', '保存规划'), () => action('refresh', { sources: plans.read() }), plans.controls),
        project.repo && button(iconLabel('refresh-cw', '刷新当前仓库与规划'), () => action('refresh', {})))),
        ...board];
      if (project.canUndoGroup) content.unshift(button('撤销最近一次改动拆并', () => action('undo-group', {})));
    } else if (tab === 'feedback' && focusId) {
      content = [button('返回反馈收件箱', () => navigate('feedback')), ...project.needs.filter(n => n.id === focusId).map(n => needCard(n))];
    } else if (tab === 'feedback') {
      content = inbox();
    } else if (tab === 'prds') content = drafts(project.drafts.filter(d => !d.repair));
    else if (tab === 'defects') content = defects();
    else content = governancePanel(project, action, session.installUrl, editProject);
    const panel = el('div', { className: 'panels', oninput: event => {
      if (!event.target.closest('.decision-card, .inbox-filters')) event.currentTarget.dataset.edited = '';
    } }, write && blocked > 0 && tab === 'feedback' && !focusId && el('div', { className: 'blocking-banner' },
      iconLabel('circle-alert', blocked + ' 条反馈缺少使用信息，已暂停后续处理。'),
      button('查看待补齐反馈', () => { needFilter = 'blocked'; kindFilter = severityFilter = query = ''; view(); })), content);
    workspaceView({ session, spaces, space, project }, [projectBar(write), panel], {
      trace: { ...project.trace, projectId: project.id }, initial,
      ...(write && { go, assess: () => api(path + '/trace-assess', {}),
        resolve: (id, reason) => action('trace-resolve', { id, reason }) }),
    });
    if (initial) {
      const url = new URL(location.href);
      url.searchParams.delete('record');
      history.replaceState(null, '', url);
      initial = null;
    }
    const selected = document.querySelector('.project-bar [aria-current]');
    const strip = selected.parentElement;
    strip.scrollLeft = selected.offsetLeft - (strip.clientWidth - selected.offsetWidth) / 2;
  }

  watch(project);
  view();
  window.addEventListener('hashchange', () => {
    document.querySelector('dialog[open]')?.close();
    tab = currentTab();
    navigate(tab);
  });
}

export async function openManager() {
  const session = await api('/session').catch(error => {
    if (error.status === 401) return null;
    throw error;
  });
  if (!session) return signIn();
  if (currentPath.startsWith('/projects/')) await openProject(currentPath, session);
  else await home(session);
}
