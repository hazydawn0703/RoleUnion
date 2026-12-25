import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { requireThat } from './http.js';

const lifetime = 8 * 3600;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createGithubAuth({ secret, origin, workspacePath, github }) {
  const users = new Map();
  const mcpSessions = new Map();
  const secure = new URL(origin).protocol === 'https:';
  const redirectUri = origin + workspacePath + '/api/auth/callback';
  const sign = data => createHmac('sha256', secret).update(data).digest('base64url');

  function cookie(name, value, age) {
    return name + '=' + value + '; Path=' + workspacePath + '/; HttpOnly; SameSite=Lax; Max-Age=' + age + (secure ? '; Secure' : '');
  }

  function issue(name, data, age) {
    const payload = encode({ ...data, expiresAt: Date.now() + age * 1000 });
    return cookie(name, payload + '.' + sign(payload), age);
  }

  function read(request, name) {
    const value = request.headers.cookie?.split('; ').find(item => item.startsWith(name + '='))?.slice(name.length + 1);
    const [payload, mac] = value?.split('.') || [];
    if (!payload || !mac || !/^[\w-]{43}$/.test(mac)) return null;
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(sign(payload)))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return data.expiresAt > Date.now() ? data : null;
    } catch {
      return null;
    }
  }

  return {
    requireUser(request) {
      const session = read(request, 'roleunion_session');
      const user = session && users.get(session.id);
      requireThat(user && session.expiresAt > Date.now(), 401, '请登录 GitHub。');
      return user;
    },
    issueMcpToken(request) {
      const user = this.requireUser(request);
      const { id } = read(request, 'roleunion_session');
      this.revokeMcpToken(request);
      const token = randomBytes(32).toString('base64url');
      user.mcpToken = sign(token);
      mcpSessions.set(user.mcpToken, id);
      return { token, expiresAt: user.expiresAt };
    },
    revokeMcpToken(request) {
      const user = this.requireUser(request);
      mcpSessions.delete(user.mcpToken);
      delete user.mcpToken;
    },
    requireMcpUser(request) {
      const match = /^Bearer ([\w-]{43})$/i.exec(request.headers.authorization || '');
      const user = match && users.get(mcpSessions.get(sign(match[1])));
      requireThat(user && user.expiresAt > Date.now(), 401, '请使用有效的 RoleUnion MCP 令牌。');
      return user;
    },
    start(response, returnPath) {
      const state = randomBytes(32).toString('base64url');
      response.writeHead(302, {
        location: github.authorizationUrl(state, redirectUri),
        'set-cookie': issue('roleunion_oauth', { state, returnPath }, 600),
      }).end();
    },
    async finish(request, response, params) {
      const { state, returnPath } = read(request, 'roleunion_oauth') || {};
      requireThat(state && state === params.get('state') && params.get('code'), 400, 'GitHub 登录已失效，请重新开始。');
      const user = await github.signIn(params.get('code'), redirectUri);
      const id = randomBytes(32).toString('base64url');
      for (const [key, stored] of users) {
        if (stored.expiresAt > Date.now()) continue;
        mcpSessions.delete(stored.mcpToken);
        users.delete(key);
      }
      users.set(id, { ...user, expiresAt: Date.now() + lifetime * 1000 });
      response.writeHead(303, {
        location: workspacePath + returnPath,
        'set-cookie': [issue('roleunion_session', { id }, lifetime), cookie('roleunion_oauth', '', 0)],
      }).end();
    },
    logout(request, response) {
      const id = read(request, 'roleunion_session')?.id;
      mcpSessions.delete(users.get(id)?.mcpToken);
      users.delete(id);
      response.writeHead(204, { 'set-cookie': cookie('roleunion_session', '', 0) }).end();
    },
  };
}
