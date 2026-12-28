import { feedbackControls, feedbackFilters, feedbackInput, filterView, quickViews } from './feedbackControls.js';
import { mountTrace } from './tracePanel.js';
import { decisionBrief, jumpToReview, reviewChecklist, reviewState, solutionSummary, trackDecisionEdit } from './solutionFields.js';
import { api, badge, block, button, currentPath, date, details, el, field, heading, icon, iconLabel, identity, input, muted, render, row, show, studioPath, workspacePath, submit, textarea } from './ui.js';

import { invitation, settings } from './workspaceSettings.js';
import { goalBoard, opportunityBoard, describe, prepareDraft } from './goals.js';

const fit = { accepted: '符合规划', rejected: '已拒绝', review: '待产品经理裁定' };
const prdStatus = { accepted: '已采纳', rejected: '未采纳', returned: '已退回', deferred: '已暂缓', withdrawn: '来源已移除' };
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
        : [field('规划名称', input('title', source.title || '')),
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

function mcpConnection(installUrl, project, space) {
  const prompt = project ? '通过 RoleUnion MCP 重新关联项目 ' + project.id + '。先勘察当前仓库。'
    : space ? '通过 RoleUnion MCP 接入当前仓库，创建到工作区 ' + space.name + '（workspaceId 为 ' + space.id + '）。先勘察，再确认治理方式。'
    : '通过 RoleUnion MCP 检查当前仓库的交付进度。';
  const tokenField = el('input', { type: 'password', readOnly: true, autocomplete: 'off', 'aria-label': 'RoleUnion MCP 令牌' });
  const tokenDetails = row(tokenField, button('复制令牌', () => navigator.clipboard.writeText(tokenField.value)));
  tokenDetails.hidden = true;
  return block(el('h2', {}, '通过 Agent 接入仓库'),
    muted('在 Codex 或 WorkBuddy 添加远程 Streamable HTTP MCP。将个人令牌配置为 Bearer 凭证，再在仓库会话中发起接入。'),
    el('code', {}, location.origin + workspacePath + '/mcp'),
    row(button('签发 MCP 令牌', async () => {
      const { token, expiresAt } = await api('/mcp/token', {});
      tokenField.value = token;
      tokenDetails.hidden = false;
      show('令牌有效至 ' + date(expiresAt));
    }), button('撤销令牌', async () => {
      await api('/mcp/revoke', {});
      tokenField.value = '';
      tokenDetails.hidden = true;
      show('已撤销令牌');
    }), button('复制接入指令', () => navigator.clipboard.writeText(prompt)),
    installUrl && el('a', { href: installUrl, target: '_blank', rel: 'noreferrer' }, '授权 GitHub App')),
    tokenDetails);
}

function disconnectControl(project, perform) {
  if (!project.repo) return muted('未关联仓库');
  if (!project.permissions.includes('project.write')) return muted('请联系工作区所有者解除关联。');
  const name = typeof project.repo === 'string' ? project.repo : project.repo.name;
  return details('解除仓库关联', muted('解除后停止代码分析，保留需求、PRD、评审和仓库历史。GitHub 上已提交的文档保留。'),
    submit('确认解除关联', async data => {
      if (data.get('repository') !== name) throw new Error('输入的仓库名称不匹配。');
      await perform({ repository: name, revision: project.revision });
    }, field('输入 ' + name + ' 以确认', input('repository', '', { autocomplete: 'off' }))));
}

function deleteControl(project, onDeleted) {
  if (project.role !== 'owner') return null;
  return details('删除项目', muted('删除后项目从工作区移除，提交链接立即失效。历史数据保留，仓库不受影响。工作台无法撤销。'),
    submit('确认删除项目', async data => {
      if (data.get('name') !== project.name.replace(/\r\n?/g, '\n')) throw new Error('输入的项目名称不匹配。');
      await api('/projects/' + project.id + '/delete-project', { name: project.name, revision: project.revision });
      await onDeleted();
    }, field('输入 ' + project.name + ' 以确认', textarea('name', '', { rows: 1, autocomplete: 'off' }))));
}

function switchProject(id,key) {
  location.assign(workspacePath + '/projects/' + encodeURIComponent(id) + (key ? '?record=' + encodeURIComponent(key) : ''));
}

function traceLink(key) {
  return el('button',{type:'button','data-trace':key},'查看完整记录');
}

async function home(installUrl, selectedId, workspaceId = new URLSearchParams(location.search).get('workspace')) {
  const [spaces, all] = await Promise.all([api('/workspaces'), api('/projects')]);
  const active = spaces.filter(w => w.permissions);
  const space = active.find(w => w.id === workspaceId) ?? active.find(w => w.role === 'owner');
  const projects = all.filter(p => p.workspace_id === space.id);
  const reload = (id = space.id) => home(installUrl, null, id);
  const openSettings = page => settings(space, () => reload(), page);
  const canCreate = space.permissions.includes('project.create');
  function view(selected, mode = 'list') {
    const top = heading('项目工作台', space.name + ' · ' + space.label, row(
      space.members && button('成员与权限', () => openSettings('members')),
      button('角色权限', () => openSettings('roles')),
      canCreate && button(iconLabel('plus', '创建项目'), () => view(null, 'create'), 'primary')));
    if (mode === 'create') {
      render(top, button('返回项目列表', () => view()),
        block(el('h2', {}, '从项目目标开始'), muted('无需关联仓库，创建后可以继续接入代码。'),
          submit('创建项目', async data => {
            const { id } = await api('/projects', { workspaceId: space.id, name: data.get('name'), goal: data.get('goal') });
            await home(installUrl, id, space.id);
          }, field('项目名称', input('name', '', { maxLength: 48 })),
          field('项目目标', textarea('goal', '', { maxLength: 2000 })))),
        mcpConnection(installUrl, null, space));
      return;
    }
    if (mode === 'edit') {
      const plans = sourceEditor(selected.sources, Boolean(selected.repo));
      const form = submit('保存修改', async data => {
        await api('/projects/' + selected.id + '/edit-project', {
          name: data.get('name'), sources: plans.read(), revision: selected.revision,
        });
        await home(installUrl, selected.id, space.id);
      }, field('项目名称', input('name', selected.name, { maxLength: 48 })), plans.controls);
      render(top, button('返回项目列表', () => view()), form);
      return;
    }
    const list = el('div', { className: 'project-list' });
    function paint(query = '') {
      const visible = projects.filter(p => (p.name + ' ' + (p.repo || '')).toLowerCase().includes(query.toLowerCase()));
      list.replaceChildren(...(visible.length ? visible.map(project => block(
        el('div', { className: 'project-row' }, el('div', { className: 'project-title' }, icon('folder'), el('div', {},
          el('a', { className: 'project-name', href: workspacePath + '/projects/' + project.id }, project.name), project.sources && muted(project.repo || '尚未关联代码仓库'))),
        row(badge(project.label), project.sources && badge(project.takeover?.pull.state === 'merged' ? '完整治理' : project.repo ? '需求治理' : '未关联', project.takeover?.pull.state === 'merged' ? 'accepted' : 'review'))),
        row(muted((project.needCount ?? 0) + ' 条需求'), project.blockedCount > 0 && badge(project.blockedCount + ' 条待补齐', 'rejected'),
          el('a', { className: 'button', href: workspacePath + '/projects/' + project.id }, '进入工作区'),
          project.sources && button('编辑资料', () => view(project, 'edit'))),
        project.permissions.includes('project.write') && disconnectControl(project, async body => {
          await api('/projects/' + project.id + '/disconnect-repository', body); await reload();
        }), deleteControl(project, () => reload()))) : [block(el('h2', {}, projects.length ? '未找到匹配项目' : '暂无项目'), canCreate && muted('通过 Codex 或 WorkBuddy 接入 GitHub 仓库。'))]));
    }
    paint();
    const tools = el('div');
    mountTrace(tools,{search:query=>api('/trace-search',{workspace:space.id,query}),switchProject});
    render(top, tools, spaces.filter(w => w.offered).map(w => invitation(w, reload)),
      active.length > 1 && field('工作区', el('select', { onchange: event => location.assign(workspacePath + '/?workspace=' + encodeURIComponent(event.target.value)) },
        active.map(w => el('option', { value: w.id, selected: w.id === space.id }, w.name + ' · ' + w.label)))) || null,
      el('div', { className: 'workspace-summary' }, identity('项目', projects.length), identity('待补齐需求', projects.reduce((n,p)=>n+(p.blockedCount || 0),0)), space.permissions.includes('project.write') && identity('已关联仓库', projects.filter(p=>p.repo).length)),
      el('div', { className: 'list-toolbar' }, field('搜索项目', input('search', '', { type: 'search', required: false, placeholder: '项目名称或代码仓库', oninput: event => paint(event.target.value) }))), list);
  }
  view(projects.find(p => p.id === selectedId));
}

function repositoryPanel(project, action, installUrl) {
  if (project.repo) return block(el('h2', {}, '代码仓库'), identity(project.repo.name, project.branch + ' · ' + project.sha),
    governancePanel(project, action, installUrl), disconnectControl(project, body => action('disconnect-repository', body)));
  return project.permissions.includes('project.write') ? mcpConnection(installUrl, project) : muted('未关联仓库，请联系工作区所有者。');
}

function governancePanel(project, action, installUrl) {
  const takeover = project.takeover?.pull;
  const pullLink = pull => el('a', { href: pull.url, target: '_blank', rel: 'noreferrer' }, 'PR #' + pull.number);
  const states = { open: '评审中', merged: '已合并', closed: '已关闭' };
  return block(el('h2', {}, '规格治理'),
    badge(takeover?.state === 'merged' ? '完整治理' : '需求治理'),
    takeover && row(muted('接管 · ' + states[takeover.state]), pullLink(takeover)),
    takeover?.state === 'merged' && el('a', { href: 'https://github.com/' + project.repo.name + '/tree/' + encodeURIComponent(takeover.base) + '/RoleUnion/specs', target: '_blank', rel: 'noreferrer' }, '查看现行规格'),
    ...(project.changes ?? []).map(change => row(muted('工程变更 · ' + states[change.pull.state]), pullLink(change.pull),traceLink('delivery:'+change.draftId+':'+change.id))),
    takeover && project.permissions.includes('project.deliver') && button('刷新交付进度', () => action('refresh-delivery', {})),
    project.permissions.includes('project.write') && mcpConnection(installUrl));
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

function exportVersion(project, version) {
  const markdown = Object.entries(sections).map(([key, label]) =>
    (key === 'title' ? '# ' + version.sections[key] : '## ' + label + '\n\n' + (version.sections[key] || '无'))).join('\n\n');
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
  const download = el('a', { href: url, download: 'roleunion-prd-' + version.id.slice(0, 8) + '.md' });
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function openProject(path, installUrl) {
  let project;
  let tab = 'planning';
  let focusId;
  function navigate(next, id) {
    focusId = id;
    if (next === 'drafts') { activeDraft = id; versionId = null; }
    tab = next;
    view();
  }
  let initial = new URLSearchParams(location.search).get('record');
  let activeDraft;
  let versionId;
  let timer;
  let needFilter = 'active';
  let kindFilter='',severityFilter='';

  const inProgress = () => project.needs.some(n => n.work?.status === 'queued');
  const editing = () => document.querySelector('dialog[open], details[open] form, form :focus, textarea:focus, [aria-busy=true], [data-edited]');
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
      if (tab !== 'settings') view();
    }, 4000);
  }

  async function update(nextTab = tab) {
    project = await api(path);
    watch(project);
    tab = nextTab;
    view();
  }

  async function action(command, body, nextTab = tab) {
    const result = await api(path + '/' + command, body);
    if (command === 'repair') { activeDraft=result.id;versionId=null;nextTab='drafts'; }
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
    const visible = project.needs.filter(n=>
      (!kindFilter || n.flow.kind===kindFilter) && (!severityFilter || n.flow.severity===severityFilter)
      && (needFilter==='all' || (needFilter==='active' ? pending(n) : needFilter==='blocked' ? n.blocked :
        needFilter==='urgent' ? n.flow.urgent : (n.flow.stage ?? n.implementationStatus)===needFilter)));
    const quick=el('div',{innerHTML:quickViews(project.needs)});
    const filters=el('div',{className:'form-grid',innerHTML:feedbackFilters()});
    const [kind,severity]=filters.querySelectorAll('select');
    kind.value=kindFilter;
    severity.value=severityFilter;
    filters.onchange=()=>{kindFilter=kind.value;severityFilter=severity.value;view();};
    for (const b of quick.querySelectorAll('button')) {
      const next=filterView(b.dataset.view,'active');
      b.setAttribute('aria-pressed',String(kindFilter===next.kind && needFilter===(next.status||'all') && !severityFilter));
      b.onclick=()=>{needFilter=next.status||'all';kindFilter=next.kind;severityFilter='';view();};
    }
    const states = [...new Set([...implementationStatuses,'待确认','修复中','待验证','已解决','需重修','已关闭'])];
    return [quick,filters,field('处理状态',el('select',{'aria-label':'实现状态筛选',onchange:e=>{needFilter=e.target.value;view();}},
      [['active','待处理'],['urgent','紧急'],['blocked','待补齐'],['all','全部状态'],...states.map(s=>[s,s])]
        .map(([value,label])=>el('option',{value,selected:needFilter===value},label)))),
      ...(visible.length ? visible.sort((a,b)=>Number(b.flow.urgent)-Number(a.flow.urgent) ||
        (b.priorityScore??-1)-(a.priorityScore??-1)).map(n=>needCard(n)) : [block(muted('暂无符合条件的反馈。'))])];
  }

  function needCard(need, planning = false) {
    if (need.blocked) return block(row(badge('已拦截 · 使用信息不完整', 'rejected'), muted('暂停分析、评审和开发')), el('h2', {}, need.problem),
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
        field('确认来源（如访谈时间、反馈链接）', input('source', '', { maxLength: 240 })),
        field('以上信息已向用户确认', input('confirmed', 'on', { type: 'checkbox' })))));
    if (!planning && (need.flow.stage || ['guidance','uncertain'].includes(need.flow.kind))) {
      const repair=need.flow.repairId;
      return block(el('h2',{},need.problem),handling(need),
        identity('使用场景',need.context),identity('预期行为',need.outcome),
        identity('影响范围与频率',need.assessment.impact.description+' · '+need.assessment.frequency.description),
        traceLink('need:'+need.id),feedbackEvidence(need),
        need.flow.kind==='bug' && project.repo && need.flow.open && button('核实代码行为',()=>action('feedback-code',{item:need.id})),
        need.codeCheck && identity('代码核实 · '+need.codeCheck.sha.slice(0,8),need.codeCheck.behaviors.join(' · ')||'暂无充分证据，请人工核实。'),
        repair && button('打开修复单',()=>navigate('drafts',repair)),
        !repair && need.flow.open && details('关闭反馈',submit('确认关闭',data=>action('feedback-classify',
          {item:need.id,kind:need.flow.kind,reason:data.get('reason'),close:true}),field('处理结果或关闭原因',input('reason','',{maxLength:1000})))));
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
    return block(el('div', { className: 'card-heading' }, el('h2', {}, need.problem), badge(status, active?.verdict || 'review')),
      !planning && handling(need),
      row(badge(need.implementationStatus), badge(need.priorityScore === null ? '优先级待补充' : need.priorityScore + ' / 100')),
      el('div', { className: 'form-grid' }, identity('使用场景', need.context), identity('期望结果', need.outcome)),
      el('div', { className: 'form-grid' }, identity('使用的影响范围', need.assessment?.impact.description || '待用户补充'),
        identity('使用场景的发生频率', need.assessment?.frequency.description || '待用户补充')),
      need.assessment && details('评分依据', muted('影响范围与频率各 1–5 档，相乘后 × 4，最高 100 分。'),
        el('blockquote', {}, need.assessment.impact.quote), el('blockquote', {}, need.assessment.frequency.quote)),
      planning && details('更新实现状态', submit('保存实现状态', data => action('set-implementation', {
        ...Object.fromEntries(data), needId: need.id, opportunityId: need.opportunityId, revision: project.revision,
      }), field('实现状态', el('select', { name: 'status' }, implementationStatuses.map(status =>
        el('option', { value: status, selected: status === need.implementationStatus }, status)))),
      field('变更说明', input('reason', '', { maxLength: 240 })),
      field('发布或部署验证链接（已上线必填）', input('release', need.implementation?.release || '', { required: false, type: 'url' })))),
      need.implementationHistory?.length && details('实现状态历史', need.implementationHistory.map(item =>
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

  function discussion(draftId, versionId, questions = [], pending) {
    const ref = { draftId, versionId };
    const ask = pending && project.permissions.includes('project.deliver');
    const answer = pending && project.permissions.includes('project.write');
    return [
      ...questions.map(q => el('section', { className: 'panel', 'data-review-question': q.id },
        identity(q.kind === 'blocking' ? '阻塞问题' : '建议', q.text),
        q.answer ? identity('答复', q.answer.text) : answer && submit('答复问题', data =>
          action('answer-question', { ...ref, question_id: q.id, answer: data.get('answer') }),
        field('答复', textarea('answer', '', { maxLength: 1500 }))))),
      ask && details('提出评审问题', submit('提交问题', data =>
        action('ask-question', { ...ref, ...Object.fromEntries(data) }),
      field('类型', el('select', { name: 'kind' }, el('option', { value: 'blocking' }, '阻塞评审'), el('option', { value: 'suggestion' }, '建议'))),
      field('对应章节', el('select', { name: 'section' }, el('option', { value: 'general' }, '整体'),
        el('option', { value: 'target_behavior' }, '目标行为'), el('option', { value: 'acceptance' }, '验收条件'))),
      field('问题', textarea('question', '', { maxLength: 1500 })))),
    ];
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
    if (state.blocking.length) return muted('请先答复团队的阻塞问题，再修订正文或调整方案。');
    const scopes = version.context.opportunities;
    const opportunities = scopes.map(scope => project.opportunities.find(o => o.id === scope.id)).filter(o => o?.pending.length);
    const prepare = prepareDraft(action, opportunities, state.stale ? {} : { adjust: scopes });
    if (state.stale) return prepare || button('查看产品机会', () => navigate('planning'));
    const revise = details('修订 PRD 正文', submit('保存新版本并重新评审', data => action('edit-draft', {
      draftId: draft.id, versionId: version.id, sections: Object.fromEntries(data),
    }), Object.entries(sections).map(([key, label]) =>
      field(key === 'acceptance' ? '验收条件（来自原始反馈，只读）' : label, textarea(key, version.sections[key], {
        rows: key === 'title' ? 1 : 4,
        defaultValue: version.sections[key], required: key !== 'openQuestions', readOnly: key === 'acceptance',
        maxLength: key === 'acceptance' ? undefined : key === 'title' ? 500 : 5000,
      })))));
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
    const reason = textarea('reason', '', { rows: 2, required: false, maxLength: 1500 });
    const decide = verdict => async () => {
      if (verdict !== 'accepted' && !reason.value.trim()) {
        reason.focus();
        throw Error('请填写暂缓或不采纳的原因。');
      }
      actions.inert = true;
      try { await action('decide-draft', { ...ref, verdict, reason: reason.value.trim() || undefined }); }
      finally { actions.inert = false; }
    };
    const accept = button('采纳并投入', decide('accepted'), 'primary');
    accept.dataset.accept = '';
    accept.disabled = !state.ready;
    accept.setAttribute('aria-describedby', 'decision-hint');
    const actions = row(accept, button('暂缓', decide('deferred')), button('不采纳', decide('rejected')));
    return el('footer', { className: 'decision-actions' },
      field('决策说明（暂缓或不采纳时必填）', reason),
      el('div', { id: 'decision-hint', role: 'status' },
        state.ready ? [
          muted('采纳后记录本版 PRD 和方案投入。代码合并与生产发布仍需单独授权。'),
          el('p', { 'data-edit-warning': true, hidden: true }, '改动尚未评审，请先生成新版本或撤销改动。'),
        ] : row(el('span', {}, state.reason),
          el('button', { type: 'button', 'data-review-jump': 'checklist' }, '查看待处理项'))),
      actions);
  }

  const updatingDraft = version => project.needs.some(n =>
    n.work?.status === 'queued' && version.context.opportunityIds.includes(n.opportunityId));

  function draftStatus(draft, version) {
    const decision = draft.decisions.find(item => item.versionId === version.id);
    if (decision) return prdStatus[decision.verdict];
    if (draft.supersededBy) return '已合并';
    if (version !== draft.versions.at(-1)) return '历史版本';
    if (draft.repair) return '待评审';
    if (version.blocked) return '待补齐';
    if (updatingDraft(version)) return '更新中';
    return reviewState(version.review, draft.questions, version.stale).label;
  }

  function drafts() {
    if (!project.drafts.length) return block(el('h2', {}, '暂无 PRD 与修复单'),
      muted(inProgress() ? '正在核对反馈、生成方案并评审 PRD…' : '符合规划的需求归集后会自动生成方案与 PRD。'),
      button('查看产品机会', () => navigate('planning')));
    const draft = project.drafts.find(item => item.id === activeDraft)
      || project.drafts.findLast(d => !d.supersededBy && !d.decisions.some(r => r.versionId === d.versions.at(-1).id))
      || project.drafts.at(-1);
    const latest = draft.versions.at(-1);
    const version = draft.versions.find(item => item.id === versionId) || latest;
    const decision = draft.decisions.find(item => item.versionId === version.id);
    const picker = el('select', { 'aria-label': 'PRD 草案', onchange: event => {
      activeDraft = event.target.value;
      versionId = null;
      view();
    } }, project.drafts.map(item => el('option', {
      value: item.id, selected: item.id === draft.id,
    }, draftStatus(item, item.versions.at(-1)) + ' · ' + item.versions.at(-1).sections.title)));
    const versions = el('select', { 'aria-label': '草案版本', onchange: event => {
      versionId = event.target.value;
      view();
    } }, draft.versions.map((item, index) => el('option', {
      value: item.id, selected: item.id === version.id,
    }, '版本 ' + (index + 1) + ' · ' + date(item.at))));
    const body = Object.entries(sections).filter(([key]) => key !== 'title').map(([key, label]) =>
      identity(label, version.sections[key] || '无'));
    const delivery = project.changes?.find(change => change.versionId === version.id)?.pull;
    const goals = version.context.goals.map(g => identity(g.primary ? '主目标' : '关联目标', g.title + ' · ' + g.standards.map(describe).join(' / ')));
    const provenance = details('规划与代码证据 · ' + (version.context.sha?.slice(0, 8) || '未关联仓库'),
      !draft.repair && goals, version.context.parts.map(item =>
      el('div', { className: 'evidence' }, el('strong', {}, item.part.title), identity('规划判断', item.planning.reason),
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
    const header = [
      el('div', { className: 'card-heading' }, el('h2', {}, version.sections.title),
        badge(state?.ready ? el('span', { 'data-review-label': true }, state.label) : draftStatus(draft, version),
          decision?.verdict || (state?.ready ? 'accepted' : 'review'))),
      row(traceLink('prd:'+draft.id+':'+version.id), muted(new Set(version.context.parts.map(p => p.needId)).size + ' 条原始反馈')),
    ];
    const explanation = decision && identity('决策说明', decision.reason);
    let content;
    if (draft.repair) {
      content = [identity('既有行为依据', version.rationale), goals, explanation, body, provenance];
    } else {
      const article = details('PRD 正文', el('article', { className: 'prd-document' }, body));
      article.open = !product || state?.ready;
      const brief = el('div', { className: 'decision-brief', innerHTML: decisionBrief(version.context.opportunities,
        version.review, { history: !state || state.stale }) });
      const links = version.context.opportunities.filter(scope => project.opportunities.some(o => o.id === scope.id))
        .map(scope => button('查看机会 · ' + scope.title, () => navigate('planning', scope.id)));
      if (links.length) provenance.append(row(links));
      content = [explanation, el('div', { className: 'prd-reading' }, article, brief, provenance)];
    }
    return [
      block(el('div', { className: 'form-grid' }, field('PRD 草案', picker), field('版本', versions))),
      state ? el('section', {
        className: 'panel decision-card', oninput: event => trackDecisionEdit(event.target),
        onclick: event => jumpToReview(event.target),
      }, header,
      state.stale ? el('p', { className: 'review-alert' }, state.reason)
        : !state.ready && el('div', { innerHTML: reviewChecklist(state, { editable: true, requireDiscussion: true }) }),
      decisionEditor(draft, version, state), teamDiscussion(draft, version, state), content,
      !state.stale && decisionControls(draft, version, state))
      : block(header, updating && el('p', { role: 'status' }, '正在核对最新反馈，完成后会自动更新此页。'), content,
        delivery && el('a', { href: delivery.url, target: '_blank', rel: 'noreferrer' }, '工程变更 PR #' + delivery.number),
        !delivery && project.permissions.includes('project.deliver') && decision?.verdict === 'accepted' && project.takeover?.pull.state === 'merged'
          && button('复制工程变更指令', () => navigator.clipboard.writeText(
            '通过 RoleUnion MCP 为项目 ' + project.id + ' 的 PRD ' + draft.id + ' 版本 ' + version.id + ' 起草工程变更。')),
        version.blocked && el('div', { className: 'blocking-banner' }, '此版本缺少完整的影响范围或发生频率，已拦截评审与导出。补齐需求后，请重新生成 PRD。'),
        decision?.verdict === 'accepted' && !version.blocked && button(iconLabel('download', '导出 Markdown'), () => exportVersion(project, version), 'primary')),
      !state && version === latest && discussion(draft.id, version.id, draft.questions, !decision && !draft.supersededBy),
      decision?.verdict === 'accepted' && !version.blocked && block(el('h2', {}, '上线与回访'),
        draft.releases?.map(r => el('a', { href: r.url, target: '_blank', rel: 'noreferrer' }, date(r.at) + ' · ' + r.requests.length + ' 条回访')),
        submit('登记发布并发起回访', data => action('record-release', { draftId: draft.id, versionId: version.id, url: data.get('url') }),
          field('发布验证链接', input('url', '', { type: 'url', placeholder: 'https://…', maxLength: 1500 })))),
      pending && draft.repair && repairControls(draft, version),
      pending && draft.supersededBy && button('查看合并后的 PRD', () => navigate('drafts', draft.supersededBy)),
    ];
  }

  function go({ key,type }) {
    const [kind,id,version] = key.split(':');
    if (kind==='prd' || kind==='delivery') {
      activeDraft=id;
      versionId=kind==='prd' ? version : project.changes?.find(c=>c.id===version)?.versionId;
      tab='drafts';
      view();
    } else if (kind==='need') navigate('needs',id);
    else navigate('planning',kind==='op' ? id : undefined);
    const control = [...document.querySelectorAll('[data-trace]')].find(b=>b.dataset.trace===key);
    control?.scrollIntoView({block:'center'});
  }

  function view() {
    const tools = el('div');
    const write = project.permissions.includes('project.write');
    function bind() {
      mountTrace(tools,{
        root:document,trace:{...project.trace,projectId:project.id},switchProject,initial,
        search:query=>api('/trace-search',{workspace:project.workspace_id,query}),
        ...(write && { go, assess:()=>api(path+'/trace-assess',{}),resolve:(id,reason)=>action('trace-resolve',{id,reason}) }),
      });
      initial=null;
    }
    const homeUrl = workspacePath + '/?workspace=' + encodeURIComponent(project.workspace_id);
    const back = el('a', { className: 'back', href: homeUrl }, iconLabel('arrow-left', '切换项目'));
    const openSettings = async page => {
      const space = (await api('/workspaces')).find(w => w.id === project.workspace_id);
      if (!space?.permissions || (page === 'members' && !space.members)) return update();
      settings(space, () => update(), page);
    };
    if (!project.permissions.includes('project.write')) {
      const deliver = project.permissions.includes('project.deliver');
      render(back, tools, heading(project.name, project.label, button('角色权限', () => openSettings('roles'))),
        project.permissions.includes('member.manage') ? button('成员与权限', () => openSettings('members')) : null,
        block(el('h2', {}, '产品规划'), project.goals.map((title,i) => row(el('h3', {}, title),traceLink(project.trace.items.filter(r=>r.type==='产品目标')[i].key))),
          project.plans.flatMap(plan => plan.sources.map(source => identity(source.title || source.path, source.text)))),
        block(el('h2', {}, '用户需求'), project.needs.length
          ? project.needs.map(need => row(el('span', {}, need.problem), badge(need.implementationStatus),traceLink('need:'+need.id))) : muted('暂无需求')),
        block(el('h2', {}, 'PRD'), project.drafts.length
          ? project.drafts.map(draft => details(draft.title, traceLink('prd:'+draft.draftId+':'+draft.versionId), Object.entries(sections).map(([key, label]) => identity(label, draft[key])),
            discussion(draft.draftId, draft.versionId, draft.questions, draft.pending)))
          : muted('暂无 PRD')),
        block(el('h2', {}, '交付记录'), (project.changes || []).map(change =>
          el('a', { href: change.pull.url, target: '_blank', rel: 'noreferrer' }, '工程变更 #' + change.pull.number + ' · ' + change.pull.state)),
          deliver && project.takeover && button('刷新交付进度', () => action('refresh-delivery', {})),
          deliver && project.approved.map(draft => button('复制工程变更指令 · ' + draft.title, () => navigator.clipboard.writeText(
            '通过 RoleUnion MCP 为项目 ' + project.id + ' 的 PRD ' + draft.draftId + ' 版本 ' + draft.versionId + ' 起草工程变更。')))),
        deliver ? mcpConnection(installUrl) : null);
      bind();
      return;
    }
    const invite = new URL(studioPath + '/submit/' + project.id + '/' + project.invite, location.origin).href;
    const currentPlan = project.plans.find(item => item.id === project.planId);
    const waiting = project.drafts.filter(d => !d.supersededBy && !d.decisions.some(r => r.versionId === d.versions.at(-1).id));
    const tabs = [
      ['planning', 'target', '产品规划', project.goals.filter(g => g.status === 'active').length],
      ['needs', 'messages-square', '反馈收件箱', project.needs.filter(pending).length],
      ['drafts', 'file-text', 'PRD 与修复单', waiting.length],
      ['settings', 'settings-2', '项目设置'],
    ];
    let content;
    if (tab === 'planning') {
      const plans = sourceEditor(project.sources, Boolean(project.repo));
      const board = opportunityBoard(project, action, navigate, needCard, implementation, focusId);
      content = focusId ? [button('返回产品规划', () => navigate('planning')), ...board] :
        [...goalBoard(project, action, navigate), block(details('产品战略 · 长期方向与边界',
        identity('生效规划版本', currentPlan.id.slice(0, 8) + ' · ' + date(currentPlan.createdAt)),
        details('查看生效的规划正文', ...currentPlan.sources.map(source =>
          identity(source.path || source.title, source.text))),
        project.permissions.includes('project.write') && submit(iconLabel('save', '保存规划'), () => action('refresh', { sources: plans.read() }), plans.controls),
        project.repo && project.permissions.includes('project.write') && button(iconLabel('refresh-cw', '刷新当前仓库与规划'), () => action('refresh', {})))),
        ...board];
      if (project.canUndoGroup) content.unshift(button('撤销最近一次改动拆并', () => action('undo-group', {})));
    } else if (tab === 'needs' && focusId) {
      content = [button('返回反馈收件箱', () => navigate('needs')), ...project.needs.filter(n => n.id === focusId).map(n => needCard(n))];
    } else if (tab === 'needs') {
      content = inbox();
    } else if (tab === 'drafts') {
      content = drafts();
    } else {
      content = [row(project.permissions.includes('member.manage') && button('成员与权限', () => openSettings('members')),
        button('角色权限', () => openSettings('roles'))),
        repositoryPanel(project, action, installUrl), deleteControl(project, () => location.assign(homeUrl))];
    }
    const blocked = project.needs.filter(n => n.blocked).length;
    render(el('div', { className: 'studio-shell' }, el('aside', { className: 'studio-sidebar' }, back,
      el('div', { className: 'sidebar-project' }, icon('folder'), el('strong', {}, project.name)), muted('产品工作区'),
      el('nav', { className: 'tabs', 'aria-label': '项目功能' }, tabs.map(([id, symbol, title, count]) =>
        el('button', { type: 'button', 'aria-current': tab === id ? 'page' : undefined, onclick: () => {
          navigate(id);
        } }, icon(symbol), title, count === undefined ? '' : el('span', {}, count)))),
      el('div', { className: 'sidebar-status' }, badge(project.repo ? '仓库已关联' : '仓库未关联', project.repo ? 'accepted' : 'review'),
        muted(project.takeover?.pull.state === 'merged' ? '完整治理' : '需求治理'))), el('section', { className: 'studio-main' },
      heading(project.name, project.repo ? project.repo.name + ' · ' + project.branch + ' · ' + project.sha.slice(0, 8) : '尚未连接仓库 · 可收集需求并判断规划符合度',
        row(button(iconLabel('refresh-cw', '刷新'), () => update()), button(iconLabel('copy', '复制需求链接'), async () => {
          await navigator.clipboard.writeText(invite);
          show('已复制需求链接。');
        }, 'primary'), el('a', { href: invite, target: '_blank', rel: 'noreferrer' }, iconLabel('external-link', '打开用户入口')))),
      tools, el('div', { className: 'workspace-summary' }, identity('待复盘目标', project.goals.filter(g => g.review.events.length).length),
        identity('待处理 PRD', waiting.filter(d => !d.repair).length), identity('已投入机会', project.opportunities.filter(o => o.stage === '投入').length),
        identity('已采纳 PRD', project.drafts.filter(d => !d.repair && d.decisions.at(-1)?.verdict === 'accepted').length)),
      blocked > 0 && el('div', { className: 'blocking-banner' }, iconLabel('circle-alert', blocked + ' 条需求缺少使用信息，已暂停后续处理。'), button('查看待补齐需求', () => { needFilter = 'blocked'; tab = 'needs'; view(); })),
      !project.repo && el('div', { className: 'connection-banner' }, '仓库未关联，代码分析与治理同步已停止。历史记录仍可查看。'),
      el('div', { className: 'panels', oninput: event => {
        if (!event.target.closest('.decision-card')) event.currentTarget.dataset.edited = '';
      } }, content))));
    bind();
  }

  await update();
}

export async function openManager() {
  document.body.classList.add('manager-page');
  const session = await api('/session').catch(error => {
    if (error.status === 401) return null;
    throw error;
  });
  if (!session) {
    render(el('section', { className: 'welcome panel' }, el('h1', {}, '围绕产品目标，决定下一步投入'),
      muted('对照用户反馈、产品规划和现有代码选择方案，交付后验证目标进展。'),
      el('a', { className: 'primary button', href: workspacePath + '/api/auth/login' +
        (currentPath.startsWith('/projects/') ? '?project=' + encodeURIComponent(currentPath.split('/')[2]) : '') }, iconLabel('log-in', '使用 GitHub 登录'))));
    return;
  }
  document.querySelector('#session').replaceChildren(row(el('span', {}, session.login), button(iconLabel('log-out', '退出'), async () => {
    await api('/auth/logout', {});
    location.assign(workspacePath + '/');
  })));
  if (currentPath.startsWith('/projects/')) await openProject(currentPath, session.installUrl);
  else await home(session.installUrl);
}
