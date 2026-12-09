import { createHash } from 'node:crypto';
import { HttpError, requireThat } from './http.js';

export function createGoogle({ clientId, clientSecret }, fetchImpl = fetch) {
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) throw new Error('Configure both Google OAuth client credentials.');
  async function json(url, options) {
    const response = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new HttpError(502, 'Google 身份验证失败。');
    return response.json();
  }
  return {
    authorizationUrl(state, redirectUri, verifier) {
      return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, prompt: 'select_account',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      });
    },
    async identify(code, redirectUri, verifier) {
      const token = await json('https://oauth2.googleapis.com/token', {
        method: 'POST', body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
          grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }),
      });
      requireThat(typeof token.access_token === 'string' && token.access_token, 502, 'Google 未返回访问令牌。');
      const profile = await json('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { authorization: 'Bearer ' + token.access_token },
      });
      requireThat(typeof profile.sub === 'string' && profile.sub && typeof profile.email === 'string'
        && profile.email && profile.email_verified === true, 403, '请使用已验证邮箱的 Google 账号。');
      return { id: profile.sub, login: profile.email };
    },
  };
}
