import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { requireThat } from './http.js';

const lifetime = 8 * 3600;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createAuth({ secret, origin, studioPath, github, google, accounts }) {
  const users = new Map();
  const secure = new URL(origin).protocol === 'https:';
  const callback = provider => origin + studioPath + (provider === 'google' ? '/api/auth/google/callback' : '/api/auth/callback');
  const sign = data => createHmac('sha256', secret).update(data).digest('base64url');

  function cookie(name, value, age) {
    return name + '=' + value + '; Path=' + studioPath + '/; HttpOnly; SameSite=Lax; Max-Age=' + age + (secure ? '; Secure' : '');
  }

  function issue(name, data, age) {
    const payload = encode({ ...data, expiresAt: Date.now() + age * 1000 });
    return cookie(name, payload + '.' + sign(payload), age);
  }

  function read(request, name) {
    const value = request.headers.cookie?.split(/;\s*/).find(item => item.startsWith(name + '='))?.slice(name.length + 1);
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

  const sessionId = request => read(request, 'roleunion_session')?.id;
  function establish(request, response, user) {
    const id = randomBytes(32).toString('base64url');
    for (const [key, stored] of users) if (stored.expiresAt <= Date.now()) users.delete(key);
    users.delete(sessionId(request));
    users.set(id, { ...user, expiresAt: Date.now() + lifetime * 1000 });
    response.appendHeader('set-cookie', issue('roleunion_session', { id }, lifetime));
  }
  function requireUser(request) {
    const user = users.get(sessionId(request));
    requireThat(user, 401, '请登录 Studio。');
    return user;
  }
  function redirect(response, destination) {
    response.writeHead(303, { location: destination.pathname + destination.search }).end();
  }
  return {
    establish, requireUser,
    revoke(accountId) {
      for (const [id, stored] of users) if (stored.id === accountId) users.delete(id);
    },
    start(request, response, provider, returnPath) {
      const integration = provider === 'google' ? google : github;
      requireThat(integration, 404, '该授权方式尚未启用。');
      const binding = provider === 'github' ? (requireUser(request), sessionId(request)) : undefined;
      const state = randomBytes(32).toString('base64url');
      const verifier = provider === 'google' ? randomBytes(32).toString('base64url') : undefined;
      response.writeHead(302, {
        location: integration.authorizationUrl(state, callback(provider), verifier),
        'set-cookie': issue('roleunion_oauth_' + provider, { binding, state, returnPath, verifier }, 600),
      }).end();
    },
    async finish(request, response, provider, params) {
      const name = 'roleunion_oauth_' + provider;
      const flow = read(request, name);
      response.appendHeader('set-cookie', cookie(name, '', 0));
      if (!flow || flow.state !== params.get('state')) {
        return redirect(response, new URL(studioPath + '/?loginError=1', origin));
      }
      const destination = new URL(studioPath + flow.returnPath, origin);
      try {
        requireThat(params.get('code') && !params.has('error'), 400, '登录授权已取消。');
        if (provider === 'google') {
          requireThat(google, 404, 'Google 登录未启用。');
          const identity = await google.identify(params.get('code'), callback(provider), flow.verifier);
          establish(request, response, await accounts.establish('google', identity));
        } else {
          const user = requireUser(request);
          requireThat(github && flow.binding === sessionId(request), 403, '仓库授权会话已失效。');
          const grant = await github.identify(params.get('code'), callback(provider));
          requireThat(users.get(flow.binding) === user && sessionId(request) === flow.binding, 403, '仓库授权会话已失效。');
          github.connect(user.id, grant);
        }
      } catch {
        destination.searchParams.set(provider === 'google' ? 'loginError' : 'repositoryAuthError', '1');
      }
      redirect(response, destination);
    },
    logout(request, response) {
      users.delete(sessionId(request));
      response.writeHead(204, { 'set-cookie': cookie('roleunion_session', '', 0) }).end();
    },
  };
}
