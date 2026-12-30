import { api, block, button, currentPath, date, el, field, heading, icon, iconLabel, input, muted, render, row, show, submit, textarea, workspacePath } from './ui.js';
import { invitation, settings } from './workspaceSettings.js';
import { mountTrace } from './tracePanel.js';

const homePath = id => workspacePath + '/?workspace=' + encodeURIComponent(id);
const projectPath = id => workspacePath + '/projects/' + encodeURIComponent(id);
const brand = href => el('a', { className: 'brand', href },
  el('img', { src: workspacePath + '/brand-mark.png', width: 36, height: 36, alt: '' }), 'RoleUnion');

export function signIn() {
  const project = currentPath.startsWith('/projects/') ? '?project=' + encodeURIComponent(currentPath.split('/')[2]) : '';
  const objects = ['messages-square', 'folder-kanban', 'chart-no-axes-combined', 'file-check-2', 'git-pull-request', 'target'];
  render(el('main', { className: 'sign-in' },
    el('header', {}, brand(workspacePath + '/'), el('span', {}, 'Workspace')),
    el('div', { className: 'collage', 'aria-hidden': 'true' }, objects.map(name => el('span', {}, icon(name)))),
    el('section', { className: 'panel' }, el('h1', {}, '登录工作台'),
      muted('在同一个项目里跟进用户反馈、PRD 和工程交付。'),
      el('a', { className: 'button primary', href: workspacePath + '/api/auth/login' + project }, iconLabel('log-in', '使用 GitHub 登录')))));
}

export async function copy(text, message) {
  await navigator.clipboard.writeText(text);
  show(message);
}

function projectPrompt(space) {
  if (!space.permissions.includes('project.create')) {
    return '使用 RoleUnion Workspace MCP，先调用 list_projects，列出工作区「' + space.name + '」中我能查看的项目。';
  }
  return '使用 RoleUnion Workspace MCP，先调用 list_projects，核对工作区「' + space.name + '」。和我确认项目名称和目标后，'
    + '调用 create_project，workspace_id 为 ' + space.id + '，confirmed 为 true，重试时沿用 request_id。最后用 read_project 核对项目。';
}

export function mcpConnection(installUrl, project, space) {
  const prompt = project ? '通过 RoleUnion MCP 关联项目 ' + project.id + '。先勘察当前仓库，再确认治理方式。' : projectPrompt(space);
  const tokenField = el('input', { type: 'password', readOnly: true, autocomplete: 'off', 'aria-label': 'RoleUnion MCP 令牌' });
  const tokenDetails = row(tokenField, button('复制令牌', () => copy(tokenField.value, '已复制令牌。')));
  tokenDetails.hidden = true;
  return block(el('h2', {}, project ? '通过 Agent 接入仓库' : '配置 Workspace MCP'),
    muted('在 Codex 或 WorkBuddy 添加远程 Streamable HTTP MCP。将个人令牌配置为 Bearer 凭证，再在仓库会话中发起接入。'),
    row(el('code', {}, location.origin + workspacePath + '/mcp'), button('复制地址', () => copy(location.origin + workspacePath + '/mcp', '已复制 MCP 地址。'))),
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
    }), button('复制接入指令', () => copy(prompt, '已复制接入指令。')),
    installUrl && (project || space.permissions.includes('project.write')) &&
      el('a', { href: installUrl, target: '_blank', rel: 'noreferrer' }, '授权 GitHub App')),
    tokenDetails);
}


export function workspaceView({ session, spaces, space, page, project }, content, trace) {
  const home = homePath(space.id);
  const nav = (id, symbol, label, selected = page === id) => el('a', {
    href: home + '#' + id, 'aria-current': selected ? 'page' : null,
  }, iconLabel(symbol, label));
  const tools = el('div', { className: 'rail-tools' });
  const account = el('div', { className: 'account' },
    el('span', { className: 'tile-icon' }, icon('user-round')),
    el('div', {}, el('strong', { title: session.login }, session.login), el('small', {}, space.label)),
    button(icon('log-out'), async () => {
      await api('/auth/logout', {});
      location.assign(workspacePath + '/');
    }, 'quiet'),
    el('details', { className: 'space-switch' }, el('summary', {}, iconLabel('globe', space.name)),
      spaces.filter(w => w.permissions).map(w => el('a', { href: homePath(w.id) + '#projects' }, w.name, w.id === space.id && icon('check'))),
      space.members && el('a', { href: home + '#settings/members' }, '工作区设置与邀请')));
  const logout = account.querySelector('button');
  logout.setAttribute('aria-label', '退出登录');
  logout.title = '退出登录';
  const rail = el('aside', { className: 'rail' }, brand(home + '#projects'),
    el('nav', { 'aria-label': '工作台导航' }, tools,
      nav('projects', 'folder-kanban', '切换项目', page === 'projects' || Boolean(project)),
      project && el('strong', { className: 'current-project' }, project.name),
      el('div', { className: 'settings-links' }, nav('settings/agent', 'arrow-up-right', 'Agent 接入'),
        space.members ? nav('settings/members', 'user-round', '成员与权限', ['settings/members', 'settings/roles'].includes(page))
          : nav('settings/roles', 'settings', '角色权限'))), account);
  const main = el('main', {}, content);
  document.title = (project?.name || main.querySelector('h1')?.textContent || space.name) + ' · RoleUnion Workspace';
  render(el('div', { className: 'workspace-layout' }, rail, main));
  mountTrace(tools, { root: main, search: query => api('/trace-search', { workspace: space.id, query }),
    switchProject: (id, key) => location.assign(projectPath(id) + (key ? '?record=' + encodeURIComponent(key) : '')), ...trace });
  for (const b of tools.querySelectorAll('button')) b.prepend(icon(b.matches('.trace-search') ? 'search' : 'inbox'));
}

export function projectDialog(title, submitLabel, save, ...fields) {
  const error = el('p', { role: 'alert' });
  const form = submit(submitLabel, async data => {
    error.textContent = '';
    try {
      await save(data);
      dialog.close();
    } catch (e) {
      error.textContent = e.message;
    }
  }, fields, error);
  const confirm = form.querySelector(':scope > button[type=submit]');
  const dialog = el('dialog', { className: 'project-dialog', 'aria-labelledby': 'dialog-title', onclose: () => dialog.remove() },
    el('h2', { id: 'dialog-title' }, title), form);
  form.append(row(button('取消', () => dialog.close()), confirm));
  document.body.append(dialog);
  dialog.showModal();
  return confirm;
}

function deleteProject(project, reload) {
  const expected = project.name.replace(/\r\n?/g, '\n');
  const name = textarea('name', '', { rows: 1, autocomplete: 'off', autofocus: true });
  const confirm = projectDialog('删除项目', '确认删除', async () => {
    if (name.value !== expected) throw new Error('输入的项目名称不匹配。');
    await api('/projects/' + project.id + '/delete-project', { name: project.name, revision: project.revision });
    await reload();
    show('已删除项目。');
  }, muted('工作区成员将无法再访问该项目，Studio 反馈链接立即失效。远端仓库不受影响。此操作无法撤销。'),
  field('输入项目名称「' + project.name + '」以确认删除', name));
  confirm.className = 'danger';
  confirm.disabled = true;
  name.oninput = () => { confirm.disabled = name.value !== expected; };
}

function projectList(space, projects, reload) {
  const create = space.permissions.includes('project.create');
  const newLink = label => el('a', { className: 'button primary', href: '#new-project' }, label);
  const header = heading('项目', '在同一个项目里跟进用户反馈、PRD 和工程交付。', create && row(newLink('新建项目'),
    button(iconLabel('plus', '复制 Agent 建项目指令'), () => copy(projectPrompt(space), '已复制建项目指令。'))));
  if (!projects.length) return [header, block(el('h2', {}, '还没有项目'),
    muted(create ? '填写项目名称和目标就能开始收集反馈，稍后可以关联代码仓库。' : '请联系工作区管理员创建项目。'),
    row(create && newLink('创建第一个项目'), space.members && el('a', { className: 'button', href: '#settings/members' }, '邀请成员')))];
  const cards = projects.map(p => {
    const remove = p.role === 'owner' && button(iconLabel('trash-2', '删除'), () => deleteProject(p, reload), 'quiet');
    if (remove) {
      remove.setAttribute('aria-label', '删除项目「' + p.name + '」');
      remove.setAttribute('aria-haspopup', 'dialog');
    }
    const goal = p.sources?.find(s => s.type === 'inline')?.text;
    return el('article', { className: 'project-card panel' },
      el('div', { className: 'card-heading' }, el('span', { className: 'tile-icon' }, icon('folder-kanban')),
        el('span', { className: 'project-arrow' }, icon('arrow-up-right'))),
      el('div', {}, el('h2', {}, el('a', { href: projectPath(p.id) }, p.name)),
        goal && muted(goal.slice(0, 200))),
      el('footer', {}, el('span', {}, p.sources ? p.repo || '仓库未关联' : p.label,
        ' · ' + p.needCount + ' 条反馈', p.blockedCount > 0 && ' · ' + p.blockedCount + ' 条待补齐'), remove));
  });
  const empty = block(muted('没有符合条件的项目。'));
  empty.hidden = true;
  const search = input('search', '', { type: 'search', required: false, placeholder: '项目名称或仓库',
    oninput() {
      const query = this.value.trim().toLowerCase();
      cards.forEach((card, i) => { card.hidden = ![projects[i].name, projects[i].repo].join(' ').toLowerCase().includes(query); });
      empty.hidden = cards.some(card => !card.hidden);
    } });
  return [header, field('搜索项目', el('span', { className: 'search-box' }, icon('search'), search)),
    el('div', { className: 'project-grid' }, cards), empty];
}

function newProject(space) {
  const form = submit('创建项目', async data => {
    const { id } = await api('/projects', { workspaceId: space.id, ...Object.fromEntries(data) });
    location.assign(projectPath(id));
  }, field('项目名称', input('name', '', { maxLength: 48, placeholder: '例如，客户反馈中心' })),
  field('项目目标', textarea('goal', '', { maxLength: 2000, rows: 5, placeholder: '希望为谁解决什么问题？' })));
  form.append(row(form.querySelector('button'), el('a', { className: 'button', href: '#projects' }, '取消')));
  return [heading('新建项目', '创建后即可分享 Studio 反馈链接，代码仓库可稍后关联。'), block(form)];
}

export async function home(session) {
  let spaces, projects;
  async function reload() {
    [spaces, projects] = await Promise.all([api('/workspaces'), api('/projects')]);
    view();
  }
  function view() {
    const id = new URLSearchParams(location.search).get('workspace');
    const space = spaces.find(w => w.id === id && w.permissions) ?? spaces.find(w => w.role === 'owner');
    const page = location.hash.slice(1) || 'projects';
    let content;
    if (page === 'new-project' && space.permissions.includes('project.create')) content = newProject(space);
    else if (page === 'settings/agent') content = [heading('Agent 接入', '为个人 Agent 配置工作区连接。'), mcpConnection(session.installUrl, null, space)];
    else if (page === 'settings/roles' || (page === 'settings/members' && space.members)) content = settings(space, page.split('/')[1], reload);
    else content = [spaces.filter(w => w.offered).map(w => invitation(w, id => location.assign(homePath(id)))),
      projectList(space, projects.filter(p => p.workspace_id === space.id), reload)];
    workspaceView({ session, spaces, space, page }, content);
  }
  await reload();
  window.addEventListener('hashchange', () => {
    document.querySelector('dialog[open]')?.close();
    view();
    window.scrollTo(0, 0);
  });
}
