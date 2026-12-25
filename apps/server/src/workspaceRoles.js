import { z } from 'zod';

const read = ['project.read', 'member.read'];
const manage = ['member.manage'];
const editing = ['project.create', 'project.write', 'project.deliver'];

export const ROLE_DEFINITIONS = {
  owner: { label: '所有者', fixed: [...read, ...manage, 'workspace.manage', ...editing], configurable: [] },
  admin: { label: '管理员', fixed: [...read, ...manage], configurable: editing },
  editor: { label: '编辑', fixed: read, configurable: editing },
  operator: { label: '交付成员', fixed: read, configurable: ['project.deliver'] },
  viewer: { label: '只读成员', fixed: read, configurable: [] },
};

const members = Object.keys(ROLE_DEFINITIONS).filter(id => id !== 'owner');
export const memberRole = z.enum(members);

export const roleSettings = z.strictObject({
  workspace_id: z.string().min(1),
  roles: z.strictObject(Object.fromEntries(members.flatMap(id => {
    const keys = ROLE_DEFINITIONS[id].configurable;
    if (!keys.length) return [];
    const grants = z.array(z.enum(keys)).max(keys.length).refine(items => new Set(items).size === items.length);
    return [[id, grants]];
  }))),
});

export function rolePermissions(id, settings) {
  const role = ROLE_DEFINITIONS[id];
  const enabled = !settings ? role.configurable
    : role.configurable.filter(key => settings[id].includes(key));
  return [...role.fixed, ...enabled];
}

export function workspaceRoles(settings) {
  return members.map(id => ({
    id, label: ROLE_DEFINITIONS[id].label, configurable: ROLE_DEFINITIONS[id].configurable,
    permissions: rolePermissions(id, settings),
  }));
}

export function canAssignRole(permissions, id, settings) {
  return members.includes(id) && permissions.includes('member.manage')
    && rolePermissions(id, settings).every(key => permissions.includes(key));
}
