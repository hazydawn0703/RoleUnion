import { api, block, button, el, field, heading, input, muted, render, row, show, submit } from './ui.js';

const abilities = [
  ['project.read', '查看项目', '查看反馈、规划、PRD 和交付记录'],
  ['project.create', '创建项目', '通过 Agent 在此工作区内新建项目'],
  ['project.write', '编辑项目', '维护规划、关联仓库、处理反馈和评审 PRD。管理员还可管理产品目标'],
  ['project.deliver', '参与交付', '发起工程变更和刷新交付进度'],
  ['member.manage', '管理成员', '邀请和管理权限不超过自己的成员'],
];

function summary(role) {
  const actions = abilities.filter(([key]) => role.permissions.includes(key)).map(([, title]) => title);
  return actions.length === 1 ? '仅可查看项目、反馈、规划、PRD 和交付记录。' : '可' + actions.join('、') + '。';
}

export function workspaceAction(space, command, body = {}) {
  return api('/workspace/' + command, { workspace_id: space.id, revision: space.revision, ...body });
}

export function invitation(space, reload) {
  return block(heading(space.name + ' 邀请你加入工作区', space.offered.label + ' · ' + summary(space.offered)),
    button('接受邀请', async () => {
      await workspaceAction(space, 'accept-invite');
      await reload(space.id);
    }, 'primary'));
}

function rolePanel(space, save) {
  const owner = space.role === 'owner';
  const cell = (role, key, title) => {
    const checked = role.permissions.includes(key);
    if (!owner || !role.configurable.includes(key)) return el('span', { 'aria-label': checked ? '允许' : '不允许' }, checked ? '✓' : '—');
    return el('input', { type: 'checkbox', name: role.id, value: key, checked, 'aria-label': role.label + ' · ' + title });
  };
  const matrix = el('div', { className: 'role-matrix' }, el('table', { 'aria-label': '角色权限对照' },
    el('thead', {}, el('tr', {}, ['权限范围', ...space.roles.map(r => r.label)].map(title => el('th', { scope: 'col' }, title)))),
    el('tbody', {}, abilities.map(([key, title, description]) => el('tr', {},
      el('th', { scope: 'row' }, title, muted(description)),
      space.roles.map(role => el('td', {}, cell(role, key, title))))))));
  return block(el('h2', {}, '角色权限'), muted('只读成员始终只读。仅工作区所有者可删除项目和更改角色权限。'),
    owner ? submit('保存权限', data => save('set-role-permissions', {
      roles: Object.fromEntries(space.roles.filter(r => r.configurable.length).map(r => [r.id, data.getAll(r.id)])),
    }), matrix, row(button('恢复默认', () => {
      for (const control of matrix.querySelectorAll('input')) control.checked = true;
    }), muted('保存后对工作区内所有项目、现有成员和待接受邀请生效。'))) : matrix);
}

function memberPanel(space, save, compare) {
  const roles = space.roles.filter(role => space.assignable.includes(role.id));
  const hint = el('p', { className: 'muted', 'aria-live': 'polite' }, summary(roles.find(r => r.id === 'viewer')));
  const choose = (selected, onchange) => field('角色', el('select', { name: 'role', onchange },
    roles.map(r => el('option', { value: r.id, selected: r.id === selected }, r.label))));
  return block(el('h2', {}, '成员与权限'), muted('邀请绑定到指定的 GitHub 账号。接受后可访问本工作区的所有项目。'),
    submit('邀请成员', data => save('invite-member', Object.fromEntries(data)),
      field('GitHub 用户名', input('login')), choose('viewer', event => {
        hint.textContent = summary(roles.find(r => r.id === event.target.value));
      }), row(hint, button('对比角色权限', compare))),
    space.members.map(m => block(row(el('strong', {}, m.login),
      space.roles.find(r => r.id === m.role).label, m.pending && '待接受'),
      m.id !== space.userId && space.assignable.includes(m.role) && row(
        !m.pending && submit('保存角色', data => save('set-member-role', { id: m.id, role: data.get('role') }), choose(m.role)),
        button(m.pending ? '撤销邀请' : '移除成员', () => save('remove-member', { id: m.id }))))));
}

export function settings(space, back, page) {
  async function save(command, body) {
    await workspaceAction(space, command, body);
    const fresh = (await api('/workspaces')).find(w => w.id === space.id);
    if (!fresh?.permissions || (page === 'members' && !fresh.members)) return back();
    settings(fresh, back, page);
    show('已保存工作区设置。');
  }
  render(heading(space.name + ' · 工作区设置', space.label, button('返回项目列表', back)),
    row(space.members && button('成员与权限', () => settings(space, back, 'members')),
      button('角色权限', () => settings(space, back, 'roles'))),
    page === 'roles' ? rolePanel(space, save) : memberPanel(space, save, () => settings(space, back, 'roles')));
}
