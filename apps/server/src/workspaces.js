import { z } from 'zod';
import { requireThat } from './http.js';
import { ROLE_DEFINITIONS, memberRole, roleSettings, rolePermissions, workspaceRoles, canAssignRole } from './workspaceRoles.js';

function access(space, id) {
  const role = id === space.id ? 'owner' : space.members.find(m => m.id === id && !m.pending)?.role;
  if (!role) return null;
  return { role, label: ROLE_DEFINITIONS[role].label, permissions: rolePermissions(role, space.roles) };
}

function personal(user) {
  return { id: user.id, name: user.login, members: [], revision: 0 };
}

export function createWorkspaces(storage, github) {
  function read(user, id) {
    const space = storage.workspaces().find(w => w.id === id);
    if (space) return space;
    requireThat(id === user.id, 404, '找不到工作区。');
    return personal(user);
  }

  function list(user) {
    const spaces = storage.workspaces();
    if (!spaces.some(w => w.id === user.id)) spaces.unshift(personal(user));
    return spaces.flatMap(space => {
      const { id, name, revision } = space;
      const actor = access(space, user.id);
      if (!actor) {
        const invite = space.members.find(m => m.id === user.id && m.pending);
        if (!invite) return [];
        const offered = workspaceRoles(space.roles).find(role => role.id === invite.role);
        return [{ id, name, revision, offered }];
      }
      const roles = workspaceRoles(space.roles);
      const assignable = roles.filter(r => canAssignRole(actor.permissions, r.id, space.roles)).map(r => r.id);
      return [{ id, name, revision, ...actor, userId: user.id, roles, assignable,
        members: actor.permissions.includes('member.manage') ? space.members : undefined }];
    });
  }

  function authorize(user, id, permission) {
    const actor = access(read(user, id), user.id);
    requireThat(actor, 404, '找不到工作区。');
    requireThat(actor.permissions.includes(permission), 403, '当前工作区角色没有此权限。');
    return actor;
  }

  async function action(user, command, input) {
    const { workspace_id, revision, ...body } = z.object({
      workspace_id: z.string().min(1), revision: z.int().nonnegative(),
    }).loose().parse(input);
    const space = read(user, workspace_id);
    const actor = access(space, user.id);
    const canAssign = role => canAssignRole(actor.permissions, role, space.roles);
    if (command === 'accept-invite') {
      const invite = space.members.find(m => m.id === user.id && m.pending);
      requireThat(invite, 404, '找不到邀请。');
      const issuer = access(space, invite.issuer);
      requireThat(issuer && canAssignRole(issuer.permissions, invite.role, space.roles), 410, '邀请已失效。');
      invite.pending = false;
    } else if (command === 'set-role-permissions') {
      requireThat(actor?.role === 'owner', 403, '只有工作区所有者可配置权限。');
      space.roles = roleSettings.parse({ workspace_id, ...body }).roles;
    } else {
      requireThat(actor?.permissions.includes('member.manage'), 403, '没有成员管理权限。');
      if (command === 'invite-member') {
        const { login, role } = z.strictObject({ login: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,100}$/), role: memberRole }).parse(body);
        requireThat(canAssign(role), 403, '不能邀请权限超过自己的角色。');
        const account = await github.account(user, login);
        requireThat(account.id !== space.id && !space.members.some(m => m.id === account.id), 409, '该账号已在工作区或邀请列表中。');
        space.members.push({ id: account.id, login: account.login, role, pending: true, issuer: user.id });
      } else {
        const target = space.members.find(m => m.id === body.id);
        requireThat(target && target.id !== user.id && canAssign(target.role), 403, '无权管理该成员。');
        if (command === 'remove-member') space.members = space.members.filter(m => m !== target);
        else {
          requireThat(command === 'set-member-role' && !target.pending, 400, '不支持此操作。');
          const role = memberRole.parse(body.role);
          requireThat(canAssign(role), 403, '不能分配权限超过自己的角色。');
          target.role = role;
        }
      }
    }
    requireThat(revision === space.revision && read(user, workspace_id).revision === revision, 409, '工作区已更新，请刷新后重试。');
    space.revision++;
    storage.saveWorkspace(space);
    return {};
  }

  return { list, authorize, action };
}
