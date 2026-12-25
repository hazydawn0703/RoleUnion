import { randomBytes } from 'node:crypto';
import { requireThat } from './http.js';

const nonce = () => randomBytes(32).toString('base64url');
const sessionName = 'roleunion_feedback';

function readCookie(request, name) {
  return request.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function prune(map) {
  for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key);
}

export function createFeedbackAuth({ origin, studioPath, providers, oauthPath, onSignIn }) {
  const sessions = new Map();
  const pending = new Map();
  function cookie(name, id, seconds) {
    return name + '=' + id + '; Path=' + studioPath + '/; HttpOnly; SameSite=Lax; Max-Age='
      + seconds + (new URL(origin).protocol === 'https:' ? '; Secure' : '');
  }
  async function establish(request, response, user) {
    if (onSignIn) await onSignIn(user);
    prune(sessions);
    sessions.delete(readCookie(request, sessionName));
    const id = nonce();
    sessions.set(id, { user, expires: Date.now() + 8 * 3600_000 });
    response.appendHeader('set-cookie', cookie(sessionName, id, 8 * 3600));
  }
  function current(request) {
    const session = sessions.get(readCookie(request, sessionName));
    return session && session.expires > Date.now() ? session.user : null;
  }
  const callback = provider => origin + studioPath + oauthPath + '/' + provider + '/callback';
  return {
    establish, current,
    revoke(userId) {
      for (const [id, session] of sessions) if (session.user.id === userId) sessions.delete(id);
    },
    requireUser(request) {
      const user = current(request);
      requireThat(user, 401, '请登录后继续反馈。');
      return user;
    },
    start(request, response, provider, next) {
      const browserCookie = 'roleunion_login_' + provider;
      prune(pending);
      pending.delete(readCookie(request, browserCookie));
      const state = nonce();
      const browserId = nonce();
      const verifier = nonce();
      pending.set(browserId, { provider, state, verifier, next, expires: Date.now() + 10 * 60_000 });
      const location = providers[provider].authorize({ state, redirectUri: callback(provider), verifier });
      response.writeHead(302, { location: location.href, 'set-cookie': cookie(browserCookie, browserId, 600) }).end();
    },
    async finish(request, response, provider, params) {
      const browserCookie = 'roleunion_login_' + provider;
      const browserId = readCookie(request, browserCookie);
      const flow = pending.get(browserId);
      requireThat(flow && flow.provider === provider && flow.expires > Date.now() && flow.state === params.get('state'),
        400, '授权请求已失效，请从反馈登录页重新开始。');
      pending.delete(browserId);
      response.appendHeader('set-cookie', cookie(browserCookie, '', 0));
      const code = params.get('code');
      try {
        requireThat(code && !params.has('error'), 400, '登录授权已取消。');
        const user = await providers[provider].identify({ code, verifier: flow.verifier, redirectUri: callback(provider) });
        await establish(request, response, user);
      } catch {
        const query = new URLSearchParams({ error: provider, next: flow.next });
        response.writeHead(303, { location: studioPath + '/login?' + query }).end();
        return;
      }
      response.writeHead(303, { location: studioPath + (flow.next || '/login') }).end();
    },
    logout(request, response) {
      sessions.delete(readCookie(request, sessionName));
      response.writeHead(204, { 'set-cookie': cookie(sessionName, '', 0) }).end();
    },
  };
}
