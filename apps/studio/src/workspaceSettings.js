import { api, block, button, el, field, heading, input, muted, row, show, submit } from './ui.js';

import { abilities, roleSummary as summary } from './roleDetails.js';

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
      space.roles.map(role => el('td', { 'data-role': role.label }, cell(role, key, title))))))));
  return block(el('h2', {}, '角色权限'), muted('只读成员始终只读。仅工作区所有者可删除项目和更改角色权限。'),
    owner ? submit('保存权限', data => save('set-role-permissions', {
      roles: Object.fromEntries(space.roles.filter(r => r.configurable.length).map(r => [r.id, data.getAll(r.id)])),
    }), matrix, row(button('恢复默认', () => {
      for (const control of matrix.querySelectorAll('input')) control.checked = true;
    }), muted('保存后对工作区内所有项目、现有成员和待接受邀请生效。'))) : matrix);
}

function memberPanel(space, save) {
  const roles = space.roles.filter(role => space.assignable.includes(role.id));
  const hint = el('p', { className: 'muted', 'aria-live': 'polite' }, summary(roles.find(r => r.id === 'viewer')));
  const choose = (selected, onchange) => field('角色', el('select', { name: 'role', onchange },
    roles.map(r => el('option', { value: r.id, selected: r.id === selected }, r.label))));
  return block(el('h2', {}, '成员与权限'), muted('邀请绑定到指定的 GitHub 账号。接受后可访问本工作区的所有项目。'),
    submit('邀请成员', data => save('invite-member', Object.fromEntries(data)),
      field('GitHub 用户名', input('login')), choose('viewer', event => {
        hint.textContent = summary(roles.find(r => r.id === event.target.value));
      }), row(hint, el('a', { href: '#settings/roles' }, '对比角色权限'))),
    space.members.map(m => block(row(el('strong', {}, m.login),
      space.roles.find(r => r.id === m.role).label, m.pending && '待接受'),
      m.id !== space.userId && space.assignable.includes(m.role) && row(
        !m.pending && submit('保存角色', data => save('set-member-role', { id: m.id, role: data.get('role') }), choose(m.role)),
        button(m.pending ? '撤销邀请' : '移除成员', () => save('remove-member', { id: m.id }))))));
}

export function settings(space, page, reload) {
  async function save(command, body) {
    await workspaceAction(space, command, body);
    await reload();
    show('已保存工作区设置。');
  }
  return [heading('工作区设置', space.name + ' · ' + space.label),
    space.members && el('nav', { className: 'tabs', 'aria-label': '工作区设置' },
      ['members', 'roles'].map(id => el('a', { href: '#settings/' + id, 'aria-current': page === id ? 'page' : null },
        id === 'members' ? '成员与权限' : '角色权限'))),
    page === 'roles' ? rolePanel(space, save) : memberPanel(space, save)];
}
