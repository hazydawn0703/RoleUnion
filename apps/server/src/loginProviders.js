import { createHash } from 'node:crypto';
import { HttpError, requireThat } from './http.js';

function url(base, params) {
  const endpoint = new URL(base);
  endpoint.search = new URLSearchParams(params);
  return endpoint;
}

function requiredString(value) {
  requireThat(typeof value === 'string' && value.length > 0, 502, '登录平台未返回所需的身份信息。');
  return value;
}

export function createLoginProviders({ feishu, wecom }, fetchImpl = fetch) {
  const providers = {};
  async function getJson(endpoint, options) {
    try {
      const response = await fetchImpl(endpoint, { ...options, signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (response.ok) {
        const body = await response.json();
        if (body && !body.error && !body.code && !body.errcode) return body;
      }
    } catch {
      // Upstream URLs and payloads may contain credentials.
    }
    throw new HttpError(502, '登录平台未能完成身份验证，请重试。');
  }
  if (feishu?.appId && feishu.appSecret) {
    providers.feishu = {
      label: '飞书',
      authorize({ state, redirectUri, verifier }) {
        return url('https://accounts.feishu.cn/open-apis/authen/v1/authorize', {
          client_id: feishu.appId, scope: 'contact:user.base:readonly', response_type: 'code', redirect_uri: redirectUri, state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        });
      },
      async identify({ code, redirectUri, verifier }) {
        const token = await getJson('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ grant_type: 'authorization_code', client_id: feishu.appId,
            client_secret: feishu.appSecret, code, redirect_uri: redirectUri, code_verifier: verifier }),
        });
        const { data } = await getJson('https://open.feishu.cn/open-apis/authen/v1/user_info', {
          headers: { authorization: 'Bearer ' + requiredString(token.access_token) },
        });
        const openId = requiredString(data?.open_id);
        return { id: 'feishu:' + feishu.appId + ':' + openId, login: '飞书 · ' + (data.name || openId) };
      },
    };
  }
  if (wecom?.corpId && wecom.agentId && wecom.secret) {
    let token;
    let expires = 0;
    let loading;
    async function appToken() {
      if (Date.now() < expires) return token;
      loading ??= getJson(url('https://qyapi.weixin.qq.com/cgi-bin/gettoken', {
        corpid: wecom.corpId, corpsecret: wecom.secret,
      })).then(result => {
        token = requiredString(result.access_token);
        expires = Date.now() + Math.max(0, Number(result.expires_in) - 60) * 1000;
        return token;
      }).finally(() => { loading = null; });
      return loading;
    }
    providers.wecom = {
      label: '企业微信',
      authorize({ state, redirectUri }) {
        return url('https://login.work.weixin.qq.com/wwlogin/sso/login', {
          login_type: 'CorpApp', appid: wecom.corpId, agentid: wecom.agentId, redirect_uri: redirectUri, state,
        });
      },
      async identify({ code }) {
        const accessToken = await appToken();
        const member = await getJson(url('https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo', {
          access_token: accessToken, code,
        })).catch(error => {
          if (token === accessToken) expires = 0;
          throw error;
        });
        requireThat(member.userid, 403, '请使用此企业的成员账号登录。');
        const userId = requiredString(member.userid);
        return { id: 'wecom:' + wecom.corpId + ':' + userId, login: '企业微信 · ' + userId };
      },
    };
  }
  return providers;
}
