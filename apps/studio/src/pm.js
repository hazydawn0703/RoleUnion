import { api, badge, block, button, currentPath, date, details, el, field, heading, icon, iconLabel, identity, input, muted, render, root, row, show, studioPath, submit, textarea } from './ui.js';

const gitlabSshEnabled = root.dataset.gitlabSshEnabled === 'true';
let repositoryAccount;
const returnQuery = currentPath.startsWith('/projects/') ? '?project=' + encodeURIComponent(currentPath.split('/')[2]) : '';
const githubConnectUrl = studioPath + '/api/repositories/github/connect' + returnQuery;

const fit = { accepted: '符合规划', rejected: '已拒绝', review: '待产品经理裁定' };
const prdStatus = { accepted: '已采纳', rejected: '已拒绝', returned: '已退回' };
const implementationStatuses = ['待评审', '待开发', '已拒绝', '已上线'];
const sections = {
  title: '标题', problem: '用户问题', userScenarios: '适用场景', currentBehavior: '当前行为',
  desiredBehavior: '目标行为', scope: '改动范围', acceptance: '验收条件', openQuestions: '待核实与取舍',
};

const roles = { owner: '项目负责人', editor: '产品协作者', connector: '仓库管理员', invited: '待接受邀请' };

function sourceEditor(sources, connected) {
  const list = el('div', { className: 'source-list' });
  function add(source) {
    const type = el('select', { 'aria-label': '规划来源' }, ...[
      ['repository', '仓库内文件'], ['inline', '项目内录入'],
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

async function showGitLabPublicKey() {
  const { publicKey } = await api('/gitlab/ssh-key', {});
  const value = textarea('ssh-public-key', publicKey, { readOnly: true, required: false, rows: 3 });
  const dialog = el('dialog', { className: 'ssh-key-dialog', 'aria-label': '企业 GitLab SSH 公钥' },
    el('h2', {}, '绑定企业 GitLab 账号'),
    muted('将此公钥添加到你自己的企业 GitLab 账号的 SSH Keys 设置。每位需要访问项目的成员都要绑定自己的公钥。'),
    field('SSH 公钥', value),
    row(button('复制公钥', async () => { await navigator.clipboard.writeText(publicKey); show('已复制公钥。'); }),
      button('关闭', () => dialog.close())));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

function repositoryPicker(installUrl) {
  const select = el('select', { name: 'repository', required: true, disabled: true, 'aria-label': '代码仓库' }, el('option', { value: '' }, '先加载已授权仓库'));
  const branch = input('branch', '', { placeholder: 'main' });
  const key = repo => repo.id + '/' + repo.installation;
  const sshUrl = input('ssh-url', '', { placeholder: 'git@gitlab.example.com:group/project.git', maxLength: 240 });
  const platform = el('select', {}, repositoryAccount.githubEnabled && el('option', { value: 'github' }, 'GitHub'),
    gitlabSshEnabled && el('option', { value: 'gitlab' }, '企业 GitLab SSH'));
  let repos = [];
  const status = muted('创建前会验证默认分支的实际写入权限，并初始化 RoleUnion 文档目录。');
  const load = async () => {
    repos = await api('/repositories');
    select.replaceChildren(el('option', { value: '' }, repos.length ? '请选择代码仓库' : '没有可写仓库'));
    repos.forEach(repo => select.append(el('option', { value: key(repo) }, repo.name)));
    select.disabled = !repos.length;
    status.textContent = repos.length ? '选择仓库后填写产品规划，验证成功才会创建项目。' : '请检查当前账号的仓库写权限，然后重新加载。';
  };
  select.addEventListener('change', () => { branch.value = repos.find(repo => key(repo) === select.value)?.branch || ''; });
  const githubFields = repositoryAccount.githubLogin ? [field('代码仓库', select), status,
    row(button(iconLabel('refresh-cw', '加载已授权仓库'), load), installUrl && el('a', { href: installUrl, target: '_blank', rel: 'noreferrer' }, '授权 GitHub App'))]
    : [el('a', { className: 'button', href: githubConnectUrl }, '连接 GitHub 账号')];
  const sshFields = [field('仓库 SSH 地址', sshUrl), row(button('查看我的 SSH 公钥', showGitLabPublicKey))];
  const fields = el('div');
  function selectPlatform() {
    fields.replaceChildren(...(platform.value === 'gitlab' ? sshFields : platform.value === 'github'
      ? githubFields : [muted('此部署尚未配置仓库授权。')]));
    branch.required = platform.value === 'github' && Boolean(repositoryAccount.githubLogin);
    branch.placeholder = platform.value === 'gitlab' ? '留空使用仓库默认分支' : 'main';
    branch.value = platform.value === 'gitlab' ? '' : repos.find(repo => key(repo) === select.value)?.branch || '';
  }
  platform.addEventListener('change', selectPlatform);
  selectPlatform();
  return { controls: block(el('h2', {}, '01 · 关联可写仓库'), repositoryAccount.githubEnabled && gitlabSshEnabled && field('仓库平台', platform),
    fields, (repositoryAccount.githubLogin || gitlabSshEnabled) && field('基准分支', branch)),
    read() {
      if (platform.value === 'gitlab') return { sshUrl: sshUrl.value.trim(), branch: branch.value };
      const repo = repos.find(repo => key(repo) === select.value);
      if (!repo) throw new Error('请先选择已获得写权限的代码仓库。');
      return { repoId: repo.id, installation: repo.installation, branch: branch.value };
    } };
}

function disconnectControl(project, perform) {
  if (!project.repo) return muted('未关联仓库');
  if (!['owner', 'connector'].includes(project.role)) return muted('请联系项目负责人或仓库管理员解除关联。');
  const name = typeof project.repo === 'string' ? project.repo : project.repo.name;
  return details('解除仓库关联', muted('解除后停止代码分析和文档同步，保留需求、PRD、评审、仓库历史和已提交的文档。'),
    submit('确认解除关联', async data => {
      if (data.get('repository') !== name) throw new Error('输入的仓库名称不匹配。');
      await perform({ repository: name, revision: project.revision });
    }, field('输入 ' + name + ' 以确认', input('repository', '', { autocomplete: 'off' }))));
}

function deleteControl(project, onDeleted) {
  if (project.role !== 'owner') return null;
  return details('删除项目', muted('永久删除本项目的规划、访谈、需求、PRD、评审和成员记录，用户提交链接立即失效。仓库和已提交的治理文档保留。此操作不可撤销。'),
    submit('永久删除项目', async data => {
      if (data.get('name') !== project.name) throw new Error('输入的项目名称不匹配。');
      await api('/projects/' + project.id + '/delete-project', { name: data.get('name'), revision: project.revision });
      await onDeleted();
    }, field('输入 ' + project.name + ' 以确认', input('name', '', { autocomplete: 'off' }))));
}

async function home(installUrl, selectedId) {
  const projects = await api('/projects');
  function view(selected, mode = 'list') {
    const top = heading('项目工作台', '将用户反馈整理成有依据的产品决策。',
      button(iconLabel('plus', '创建项目'), () => view(null, 'create'), 'primary'));
    if (mode === 'create' || mode === 'edit') {
      const editing = mode === 'edit';
      const picker = editing ? null : repositoryPicker(installUrl);
      const plans = sourceEditor(selected?.sources || [{ type: 'inline' }], editing ? Boolean(selected.repo) : true);
      const form = submit(editing ? '保存修改' : '验证写权限并创建项目', async data => {
        const body = { name: data.get('name'), sources: plans.read() };
        if (editing) {
          await api('/projects/' + selected.id + '/edit-project', { ...body, revision: selected.revision });
          return home(installUrl, selected.id);
        }
        const result = await api('/projects', { ...body, repository: picker.read() });
        location.assign(studioPath + '/projects/' + result.id);
      }, picker?.controls, block(el('h2', {}, editing ? '项目资料' : '02 · 定义产品规划'),
        field('项目名称', input('name', selected?.name, { maxLength: 240, placeholder: '例如：客户服务平台' })), plans.controls));
      render(top, el('div', { className: 'creation-layout' }, el('section', { className: 'creation-main' }, row(button('返回项目列表', () => view())), form),
        el('aside', { className: 'creation-guide' }, el('h2', {}, '准备好再开始'), identity('仓库授权', '当前账号需拥有默认分支的写权限。'),
          identity('治理记录', '创建时实际写入仓库默认分支的 RoleUnion 目录，验证失败不会创建项目。'), identity('产品规划', '用于判断需求方向，后续可随产品演进更新。'))));
      return;
    }
    const list = el('div', { className: 'project-list' });
    function paint(query = '') {
      const visible = projects.filter(p => (p.name + ' ' + (p.repo || '')).toLowerCase().includes(query.toLowerCase()));
      list.replaceChildren(...(visible.length ? visible.map(project => block(
        el('div', { className: 'project-row' }, el('div', { className: 'project-title' }, icon('folder'), el('div', {},
          el('a', { className: 'project-name', href: studioPath + '/projects/' + project.id }, project.name), muted(project.repo || '尚未关联代码仓库'))),
        row(badge(roles[project.role]), badge(project.governanceStatus === 'synced' ? '治理已同步' : project.repo ? '治理待处理' : '未关联', project.governanceStatus === 'synced' ? 'accepted' : 'review'))),
        row(muted((project.needCount ?? 0) + ' 条需求'), project.blockedCount > 0 && badge(project.blockedCount + ' 条待补齐', 'rejected'),
          el('a', { className: 'button', href: studioPath + '/projects/' + project.id }, '进入工作区'),
          project.sources && button('编辑资料', () => view(project, 'edit'))),
        project.role !== 'invited' && disconnectControl(project, async body => {
          await api('/projects/' + project.id + '/disconnect-repository', body); await home(installUrl);
        }), deleteControl(project, () => home(installUrl)))) : [projects.length
          ? block(el('h2', {}, '未找到匹配项目'))
          : block(el('h2', {}, '创建你的第一个项目'), muted('先连接可写仓库，让每项产品决策都有可追溯的记录。'))]));
    }
    paint();
    render(top, el('div', { className: 'workspace-summary' }, identity('项目', projects.length), identity('待补齐需求', projects.reduce((n,p)=>n+(p.blockedCount || 0),0)), identity('已关联仓库', projects.filter(p=>p.repo).length)),
      el('div', { className: 'list-toolbar' }, field('搜索项目', input('search', '', { type: 'search', required: false, placeholder: '项目名称或代码仓库', oninput: event => paint(event.target.value) }))), list);
  }
  view(projects.find(p => p.id === selectedId));
}

function repositoryPanel(project, action, installUrl) {
  if (project.repo) return block(el('h2', {}, '代码仓库'), identity(project.repo.name, project.branch + ' · ' + project.sha),
    governancePanel(project, action, installUrl), disconnectControl(project, body => action('disconnect-repository', body)));
  const picker = repositoryPicker(installUrl);
  return block(el('h2', {}, '关联代码仓库'), muted('历史需求和评审已保留。重新关联前必须验证仓库写权限。'),
    submit('验证写权限并关联', () => action('connect-repository', picker.read()), picker.controls));
}

function governancePanel(project, action, installUrl) {
  const governance = project.governance;
  const gitLabRepo = project.repo.type === 'gitlab';
  return block(el('h2', {}, '需求治理仓'),
    muted('产品规划、需求和 PRD 直接写入关联仓库默认分支的 RoleUnion/projects/' + project.id + '/。正文为 Markdown，证据与评审为 JSON。'),
    governance ? row(badge(({ queued: '等待同步', synced: '已同步', failed: '同步失败' })[governance.status]),
      button('重试同步', () => action('sync-governance', {})),
      governance.sha && el('a', { target: '_blank', rel: 'noreferrer', href: repositoryBase(project.repo)
        + '/tree/' + governance.sha + '/RoleUnion/projects/' + project.id }, '查看治理记录'))
      : muted('尚未启用。请仓库管理员为 GitHub App 授予此仓库 Contents 读写权限。只读 Deploy key 仍用于代码分析。'),
    governance?.error && el('p', { className: 'error-text' }, governance.error),
    ['owner', 'connector'].includes(project.role) && row(installUrl && el('a', { href: installUrl, target: '_blank', rel: 'noreferrer' }, '配置 GitHub App 授权'),
      button(gitLabRepo ? '用当前 GitLab 账号授权同步' : '启用治理仓', async () => {
        if (gitLabRepo) return action('enable-governance', {});
        const repos = await api('/repositories');
        const repo = repos.find(repo => repo.name === project.repo.name);
        if (!repo) throw new Error('请先为关联仓库授予 GitHub App Contents 读写权限，并使用具有仓库写权限的账号授权。');
        return action('enable-governance', { repoId: repo.id, installation: repo.installation });
      })));
}

function teamPanel(project, action) {
  const connector = el('option', { value: 'connector' }, '仓库管理员 · 仅连接仓库');
  const role = el('select', { name: 'role' }, connector,
    el('option', { value: 'editor' }, '产品协作者 · 管理规划、查看代码证据与评审 PRD'));
  return block(el('h2', {}, '项目成员'), muted('受邀人可从 Studio 页眉复制账号 ID。连接的仓库仍需成员自己的读取授权。'),
    submit(iconLabel('user-round-plus', '邀请成员'), data => action('invite-member', Object.fromEntries(data)),
      field('Studio 账号 ID', input('accountId')), field('角色', role)),
    ...project.members.map(m => row(el('span', {}, m.login + ' · ' + roles[m.role] + (m.pending ? ' · 待接受' : '')),
      button(m.pending ? iconLabel('undo-2', '撤销邀请') : iconLabel('user-round-minus', '移除成员'), () => action('remove-member', { id: m.id })))),
    button(iconLabel('copy', '复制项目链接'), async () => { await navigator.clipboard.writeText(location.href); show('已复制项目链接。'); }));
}

function repositoryBase(repo) {
  const name = repo.name.split('/').map(encodeURIComponent).join('/');
  return repo.type === 'gitlab' ? repo.webUrl + '/-' : 'https://github.com/' + name;
}

function codeLink(project, sha, ref) {
  if (ref.url) return ref.url;
  return repositoryBase(project.repo)
    + '/blob/' + sha + '/' + ref.path.split('/').map(encodeURIComponent).join('/')
    + '#L' + ref.start + (project.repo.type === 'gitlab' ? '-' : '-L') + ref.end;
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
  const url = URL.createObjectURL(new Blob([markdown + '\n\n## 需求与依据\n\n' + evidence + '\n'], { type: 'text/markdown;charset=utf-8' }));
  const download = el('a', { href: url, download: 'roleunion-prd-' + version.id.slice(0, 8) + '.md' });
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function openProject(path, installUrl) {
  let project;
  let tab = 'needs';
  let activeDraft;
  let versionId;
  let needFilter = 'active';
  const selection = new Set();

  async function update(nextTab = tab) {
    project = await api(path);
    tab = nextTab;
    view();
  }

  async function action(command, body, nextTab = tab) {
    const result = await api(path + '/' + command, body);
    if (command === 'draft') {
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
        message.observations && identity('截图观察', message.observations))));
  }

  function needCard(need) {
    if (need.blocked) return block(row(badge('已拦截 · 使用信息不完整', 'rejected'), muted('暂停分析、评审和开发')), el('h2', {}, need.problem),
      identity('使用场景', need.context), feedbackEvidence(need),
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
    const decision = need.decisions.at(-1);
    const active = decision?.planId === project.planId ? decision : null;
    const analysis = need.analysis;
    const currentAnalysis = analysis && analysis.sha === project.sha && analysis.decisionId === active?.id;
    const running = need.work?.status === 'queued';
    const failed = need.work?.status === 'failed';
    const status = active ? fit[active.verdict] : running ? '正在判断' : decision ? '规划已更新' : '等待判断';
    return block(el('div', { className: 'card-heading' }, el('h2', {}, need.problem), badge(status, active?.verdict || 'review')),
      row(badge(need.implementationStatus), badge(need.priorityScore === null ? '优先级待补充' : need.priorityScore + ' / 100')),
      el('div', { className: 'form-grid' }, identity('使用场景', need.context), identity('期望结果', need.outcome)),
      el('div', { className: 'form-grid' }, identity('使用的影响范围', need.assessment?.impact.description || '待用户补充'),
        identity('使用场景的发生频率', need.assessment?.frequency.description || '待用户补充')),
      need.assessment && details('评分依据', muted('影响范围与频率各 1–5 档，相乘后 × 4，最高 100 分。'),
        el('blockquote', {}, need.assessment.impact.quote), el('blockquote', {}, need.assessment.frequency.quote)),
      details('更新实现状态', submit('保存实现状态', data => action('set-implementation', {
        ...Object.fromEntries(data), needId: need.id, revision: project.revision,
      }), field('实现状态', el('select', { name: 'status' }, implementationStatuses.map(status =>
        el('option', { value: status, selected: status === need.implementationStatus }, status)))),
      field('变更说明', input('reason', '', { maxLength: 240 })),
      field('发布或部署验证链接（已上线必填）', input('release', need.implementation?.release || '', { required: false, type: 'url' })))),
      need.implementationHistory?.length && details('实现状态历史', need.implementationHistory.map(item =>
        identity(item.status + ' · ' + date(item.at), item.reason + (item.release ? '\n' + item.release : '')))),
      feedbackEvidence(need),
      decision && details('规划判断与历史', ...need.decisions.map(item => el('div', { className: 'evidence' },
        row(badge(fit[item.verdict], item.verdict), muted(date(item.at) + ' · ' + (item.by === 'model' ? '系统' : '产品经理'))),
        el('p', {}, item.reason), planEvidence(project, item)))),
      active?.verdict === 'review' && submit(iconLabel('save', '保存裁定'), data => action('decide-fit', {
        needId: need.id, decisionId: active.id, verdict: data.get('verdict'), reason: data.get('reason'),
      }), el('p', {}, active.reason), planEvidence(project, active),
      field('裁定结果', el('select', { name: 'verdict' }, el('option', { value: 'accepted' }, '符合规划'),
        el('option', { value: 'rejected' }, '拒绝'))), field('理由', textarea('reason', '', { rows: 2 }))),
      failed && el('p', { className: 'error-text' }, need.work.error),
      running && muted('正在处理，可刷新查看结果。'),
      need.work?.status === 'waiting-repository' && muted('等待连接仓库，接入后将自动分析此需求。'),
      !running && (failed || !active || (project.repo && active.verdict === 'accepted' && !currentAnalysis))
        && button(failed ? iconLabel('rotate-cw', '重试处理') : active ? iconLabel('refresh-cw', '刷新代码分析') : iconLabel('list-checks', '判断规划符合度'),
          () => action('process', { needId: need.id })),
      currentAnalysis && details('代码分析 · ' + analysis.parts.length + ' 项', muted(analysis.summary),
        muted('读取 ' + analysis.coverage.filesRead + ' 个文件 · ' + analysis.sha.slice(0, 8)),
        ...analysis.parts.map(part => el('div', { className: 'evidence' },
          row(el('strong', {}, part.title), badge(({ change: '待改动', satisfied: '已有能力', verify: '待核实' })[part.kind], part.kind)),
          identity('当前行为', part.current), identity('涉及的变化', part.change), muted(part.reason),
          codeEvidence(project, analysis.sha, part.references)))));
  }

  function candidateCard(candidate) {
    const checkbox = el('input', { type: 'checkbox', checked: selection.has(candidate.id),
      'aria-label': '选入 PRD · ' + candidate.title, onchange: event => {
        if (event.target.checked) selection.add(candidate.id);
        else selection.delete(candidate.id);
      } });
    return block(el('div', { className: 'card-heading' }, el('h2', {}, candidate.title), row(checkbox, badge(candidate.parts.length + ' 项来源'))),
      candidate.parts.map(({ need, part }) => {
        const alternatives = project.candidates.filter(item => item.id !== candidate.id);
        const suggested = alternatives.find(item => item.id === part.suggestedMerge);
        return el('div', { className: 'evidence' },
          identity('目标与场景', part.goal + '\n' + need.context), identity('建议改动', part.change),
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

  function drafts() {
    if (!project.drafts.length) return block(el('h2', {}, '还没有 PRD'), muted('在候选改动中勾选同一产品目标下的改动，生成第一份草案。'));
    const draft = project.drafts.find(item => item.id === activeDraft) || project.drafts.at(-1);
    const latest = draft.versions.at(-1);
    const version = draft.versions.find(item => item.id === versionId) || latest;
    const decision = draft.decisions.find(item => item.versionId === version.id);
    const picker = el('select', { 'aria-label': 'PRD 草案', onchange: event => {
      activeDraft = event.target.value;
      versionId = null;
      view();
    } }, project.drafts.map(item => el('option', {
      value: item.id, selected: item.id === draft.id,
    }, item.versions.at(-1).sections.title)));
    const versions = el('select', { 'aria-label': '草案版本', onchange: event => {
      versionId = event.target.value;
      view();
    } }, draft.versions.map((item, index) => el('option', {
      value: item.id, selected: item.id === version.id,
    }, '版本 ' + (index + 1) + ' · ' + date(item.at))));
    const body = Object.entries(sections).filter(([key]) => key !== 'title').map(([key, label]) =>
      identity(label, version.sections[key] || '无'));
    const provenance = details('规划与代码证据 · ' + version.context.sha.slice(0, 8), version.context.parts.map(item =>
      el('div', { className: 'evidence' }, el('strong', {}, item.part.title), identity('规划判断', item.planning.reason),
        identity('影响范围与发生频率', (item.assessment?.impact.description || '待补充') + ' · ' + (item.assessment?.frequency.description || '待补充')),
        muted('优先级：' + (item.priorityScore == null ? '待补充' : item.priorityScore + '/100')),
        item.raw.map(quote => el('blockquote', {}, quote)), planEvidence(project, item.planning),
        codeEvidence(project, version.context.sha, item.part.references))),
    version.context.unresolved.map(item => el('div', { className: 'evidence' },
      identity('待核实 · ' + item.title, item.reason), codeEvidence(project, version.context.sha, item.references))));
    return [
      block(el('div', { className: 'form-grid' }, field('PRD 草案', picker), field('版本', versions))),
      block(el('div', { className: 'card-heading' }, el('h2', {}, version.sections.title),
        badge(decision ? prdStatus[decision.verdict] : '待评审', decision?.verdict || 'review')),
        decision && identity('评审意见', decision.reason), body, provenance,
        version.blocked && el('div', { className: 'blocking-banner' }, '此版本缺少完整的影响范围或发生频率，已拦截评审与导出。补齐需求后，请重新生成 PRD。'),
        decision?.verdict === 'accepted' && !version.blocked && button(iconLabel('download', '导出 Markdown'), () => exportVersion(project, version), 'primary')),
      version.id === latest.id && !decision && !version.blocked && block(
        details('编辑草案', submit(iconLabel('save', '保存新版本'), data => action('edit-draft', {
          draftId: draft.id, versionId: version.id, sections: Object.fromEntries(data),
        }), Object.entries(sections).map(([key, label]) =>
          field(label, textarea(key, version.sections[key], {
            required: key !== 'openQuestions', maxLength: key === 'acceptance' ? undefined : key === 'title' ? 500 : 5000,
          }))))),
        el('h2', {}, '评审决策'),
        submit(iconLabel('save', '保存评审决策'), data => action('decide-draft', { draftId: draft.id, versionId: version.id,
          verdict: data.get('verdict'), reason: data.get('reason') }),
        field('决定', el('select', { name: 'verdict' }, el('option', { value: 'accepted' }, '采纳'),
          el('option', { value: 'returned' }, '退回修改'), el('option', { value: 'rejected' }, '拒绝'))),
        field('评审意见', textarea('reason', '', { rows: 2 })))),
      version.id === latest.id && draft.decisions.at(-1)?.verdict !== 'accepted' && row(button(iconLabel('refresh-cw', '按当前改动重新生成'), () => {
        const available = new Set(project.candidates.map(item => item.id));
        const ids = [...selection].filter(id => available.has(id));
        const candidates = ids.length ? ids : version.context.candidateIds.filter(id => available.has(id));
        if (!candidates.length) throw new Error('请在候选改动中选取新的改动。');
        return action('draft', { draftId: draft.id, candidates });
      })),
    ];
  }

  function traceability() {
    return [heading('需求追踪', '从用户需求查看候选改动与各版 PRD。合并或拆分后，受影响的未评审草案自动删除，评审记录保留。'),
      ...project.needs.map(need => block(row(el('h2', {}, need.problem), badge(need.implementationStatus),
        badge(need.priorityScore === null ? '待评分' : need.priorityScore + '/100')),
      el('div', { className: 'trace-grid' },
        el('section', {}, el('h3', {}, '用户需求'), muted(need.id), identity('场景', need.context)),
        el('section', {}, el('h3', {}, '候选改动'),
          project.candidates.filter(c => c.parts.some(p => p.need.id === need.id)).map(c =>
            button(c.title, () => { tab = 'candidates'; view(); })),
          !project.candidates.some(c => c.parts.some(p => p.need.id === need.id)) && muted('暂无当前候选改动')),
        el('section', {}, el('h3', {}, 'PRD 草案'),
          project.drafts.flatMap(draft => draft.versions.filter(v => v.context.parts.some(p => p.needId === need.id)).map(v =>
            el('div', {}, muted('关联改动：' + v.context.parts.filter(p => p.needId === need.id).map(p => p.part.title).join('、')),
            button(v.sections.title + ' · 版本 ' + (draft.versions.indexOf(v) + 1) + ' · ' + (prdStatus[draft.decisions.find(d => d.versionId === v.id)?.verdict] || '待评审'), () => {
              activeDraft = draft.id; versionId = v.id; tab = 'drafts'; view();
            })))),
          !project.drafts.some(d => d.versions.some(v => v.context.parts.some(p => p.needId === need.id))) && muted('暂无关联草案')))))];
  }

  function view() {
    const back = el('a', { className: 'back', href: studioPath + '/' }, iconLabel('arrow-left', '切换项目'));
    if (project.role === 'invited') {
      render(back, heading(project.name, '邀请你担任' + roles[project.offeredRole]),
        button(iconLabel('check', '接受项目邀请'), () => action('accept-invite', {}), 'primary'));
      return;
    }
    if (project.role === 'connector') {
      render(back, heading(project.name, roles.connector), repositoryPanel(project, action, installUrl));
      return;
    }
    const invite = new URL(studioPath + '/submit/' + project.id + '/' + project.invite, location.origin).href;
    const currentPlan = project.plans.find(item => item.id === project.planId);
    const tabs = [
      ['needs', 'messages-square', '用户需求', project.needs.length],
      ['bugs', 'bug', '缺陷', project.bugs?.length || 0],
      ['candidates', 'layers', '候选改动', project.candidates.length],
      ['drafts', 'file-text', 'PRD 草案', project.drafts.length],
      ['traceability', 'workflow', '需求追踪'],
      ['settings', 'settings-2', '规划与仓库'],
    ];
    let content;
    if (tab === 'needs') {
      const visible = project.needs.filter(need => needFilter === 'all' || (needFilter === 'blocked' && need.blocked)
        || (needFilter === 'active' ? !['已上线', '已拒绝'].includes(need.implementationStatus) : need.implementationStatus === needFilter));
      content = [field('实现状态筛选', el('select', { 'aria-label': '实现状态筛选', onchange: event => { needFilter = event.target.value; view(); } },
        [['active', '待处理'], ['blocked', '被拦截 · 待补齐'], ['all', '全部'], ...implementationStatuses.map(s => [s, s])]
          .map(([value, label]) => el('option', { value, selected: needFilter === value }, label)))),
      muted('按优先级从高到低排列。缺少影响范围或发生频率的需求会被拦截。'),
      ...(visible.length ? visible.sort((a, b) => (b.priorityScore ?? -1) - (a.priorityScore ?? -1)).map(needCard)
        : [block(el('h2', {}, '暂无符合筛选条件的需求'))])];
    } else if (tab === 'bugs') {
      content = project.bugs?.length ? project.bugs.slice().reverse().map(bug => block(
        el('h2', {}, bug.problem), identity('复现场景', bug.context), identity('预期行为', bug.outcome),
        feedbackEvidence(bug))) : block(el('h2', {}, '暂无缺陷反馈'));
    } else if (tab === 'candidates') {
      content = project.candidates.length ? [
        row(button(iconLabel('file-plus', '生成所选改动的 PRD'), () => {
          const candidates = project.candidates.filter(item => selection.has(item.id)).map(item => item.id);
          if (!candidates.length) throw new Error('请至少选择一项改动。');
          return action('draft', { candidates }, 'drafts');
        }, 'primary'), project.canUndoGroup && button(iconLabel('undo-2', '撤销最近一次拆并'), () => action('undo-group', {}))),
        ...project.candidates.map(candidateCard),
      ] : block(el('h2', {}, '等待候选改动'), muted('符合规划的需求会自动分析。找到有依据的改动后，可在这里拆分、合并并生成 PRD。'));
    } else if (tab === 'drafts') {
      content = drafts();
    } else if (tab === 'traceability') {
      content = traceability();
    } else {
      const plans = sourceEditor(project.sources, Boolean(project.repo));
      content = [block(el('h2', {}, '产品规划'),
        identity('生效规划版本', currentPlan.id.slice(0, 8) + ' · ' + date(currentPlan.createdAt)),
        details('查看生效的规划正文', ...currentPlan.sources.map(source =>
          identity(source.path || source.title, source.text))),
        submit(iconLabel('save', '保存规划'), () => action('refresh', { sources: plans.read() }), plans.controls),
        project.repo && button(iconLabel('refresh-cw', '刷新当前仓库与规划'), () => action('refresh', {}))),
        project.role === 'owner' && teamPanel(project, action),
        project.role === 'owner' && repositoryPanel(project, action, installUrl),
        deleteControl(project, () => location.assign(studioPath + '/'))];
      if (project.role === 'editor' && project.repo) content.push(governancePanel(project, action, installUrl));
    }
    const blocked = project.needs.filter(n => n.blocked).length;
    render(el('div', { className: 'studio-shell' }, el('aside', { className: 'studio-sidebar' }, back,
      el('div', { className: 'sidebar-project' }, icon('folder'), el('strong', {}, project.name)), muted('产品工作区'),
      el('nav', { className: 'tabs', 'aria-label': '项目功能' }, tabs.map(([id, symbol, title, count]) =>
        el('button', { type: 'button', 'aria-current': tab === id ? 'page' : undefined, onclick: () => {
          tab = id;
          view();
        } }, icon(symbol), title, count === undefined ? '' : el('span', {}, count)))),
      el('div', { className: 'sidebar-status' }, badge(project.repo ? '仓库已关联' : '仓库未关联', project.repo ? 'accepted' : 'review'),
        muted(project.governance?.status === 'synced' ? '治理记录已同步' : '请在规划与仓库查看治理状态'))), el('section', { className: 'studio-main' },
      heading(project.name, project.repo ? project.repo.name + ' · ' + project.branch + ' · ' + project.sha.slice(0, 8) : '尚未连接仓库 · 可收集需求并判断规划符合度',
        row(button(iconLabel('refresh-cw', '刷新'), () => update()), button(iconLabel('copy', '复制需求链接'), async () => {
          await navigator.clipboard.writeText(invite);
          show('已复制需求链接。');
        }, 'primary'), el('a', { href: invite, target: '_blank', rel: 'noreferrer' }, iconLabel('external-link', '打开用户入口')))),
      el('div', { className: 'workspace-summary' }, identity('用户需求', project.needs.length), identity('候选改动', project.candidates.length), identity('PRD 草案', project.drafts.length), identity('需补齐信息', blocked)),
      blocked > 0 && el('div', { className: 'blocking-banner' }, iconLabel('circle-alert', blocked + ' 条需求缺少使用信息，已暂停后续处理。'), button('查看待补齐需求', () => { needFilter = 'blocked'; tab = 'needs'; view(); })),
      !project.repo && el('div', { className: 'connection-banner' }, '仓库未关联，代码分析与治理同步已停止。历史记录仍可查看。'),
      el('div', { className: 'panels' }, content))));
  }

  await update();
}

export async function openManager() {
  document.body.classList.add('manager-page');
  const session = await api('/session').catch(error => {
    if (error.status === 401) return null;
    throw error;
  });
  const query = new URLSearchParams(location.search);
  if (!session) {
    const failure = query.has('loginError') ? (returnQuery ? '&' : '?') + 'loginError=1' : '';
    location.replace(studioPath + '/sign-in' + returnQuery + failure);
    return;
  }
  repositoryAccount = session;
  if (query.has('repositoryAuthError')) show('GitHub 仓库授权未完成，请重试。', true);
  if (query.has('loginError')) show('授权请求已失效，请重试。', true);
  document.querySelector('#session').replaceChildren(row(
    el('span', {}, session.login),
    button('复制 Studio 账号 ID', async () => { await navigator.clipboard.writeText(session.id); show('已复制 Studio 账号 ID。'); }),
    session.githubEnabled && el('a', { className: 'button', href: githubConnectUrl },
      session.githubLogin ? '切换 GitHub 仓库账号 · ' + session.githubLogin : '连接 GitHub 仓库账号'),
    session.githubLogin && button('断开 GitHub 授权', async () => {
      await api('/repositories/github/disconnect', {});
      location.reload();
    }),
    gitlabSshEnabled && button('企业 GitLab SSH', showGitLabPublicKey),
    button(iconLabel('log-out', '退出'), async () => {
      await api('/auth/logout', {});
      location.assign(studioPath + '/');
    })));
  if (currentPath.startsWith('/projects/')) await openProject(currentPath, session.installUrl);
  else await home(session.installUrl);
}
