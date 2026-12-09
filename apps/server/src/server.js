import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvFile } from 'node:process';
import { z } from 'zod';
import { FileStorage } from '../../../packages/storage/src/fileStorage.js';
import { createAnalysis } from './analysis.js';
import { createAuth } from './auth.js';
import { createFeedbackAuth } from './feedbackAuth.js';
import { createLoginProviders } from './loginProviders.js';
import { createEmailAuth } from './emailAuth.js';
import { createResetMailer } from './mailer.js';
import { createGitHub } from './github.js';
import { createGoogle } from './google.js';
import { createStudioAccounts } from './studioAccounts.js';
import { createGitLabSsh } from './gitlab.js';
import { createDeployKeys } from './deployKeys.js';
import { HttpError, json, readJson, requireThat } from './http.js';
import { createModel } from './llmAccess.js';
import { createProjects } from './projects.js';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const projectAction = new RegExp('^/api/projects/(' + uuid + ')(?:/([a-z-]+))?$');
const publicAction = new RegExp('^/api/submit/(' + uuid + ')/(' + uuid + ')(?:/conversations(?:/(' + uuid + ')(?:/(message|confirm))?)?)?$');
const page = new RegExp('^/(?:projects/' + uuid + '|submit/' + uuid + '/' + uuid + ')?$');
const studioPath = '/apps/studio';
const studio = new URL('../../studio/', import.meta.url);
const studioRequire = createRequire(new URL('package.json', studio));
const assets = {
  '/lucide.css': ['text/css', studioRequire.resolve('lucide-static/font/lucide.css')],
  '/lucide.woff2': ['font/woff2', studioRequire.resolve('lucide-static/font/lucide.woff2')],
  '/brand-mark.png': ['image/png', new URL('brand-mark.png', studio)],
  '/favicon.ico': ['image/x-icon', new URL('favicon.ico', studio)],
  '/whale.webp': ['image/webp', new URL('whale.webp', studio)],
  '/paper-relief.webp': ['image/webp', new URL('paper-relief.webp', studio)],
  '/submission.css': ['text/css', new URL('submission.css', studio)],
  '/whaleStage.js': ['text/javascript', new URL('src/whaleStage.js', studio)],
  '/submission.js': ['text/javascript', new URL('src/submission.js', studio)],
  '/login.js': ['text/javascript', new URL('src/login.js', studio)],
  '/app.js': ['text/javascript', new URL('src/app.js', studio)],
  '/pm.js': ['text/javascript', new URL('src/pm.js', studio)],
  '/ui.js': ['text/javascript', new URL('src/ui.js', studio)],
  '/styles.css': ['text/css', new URL('styles.css', studio)],
};

export function createRoleUnionServer({ origin, github, gitlab, google, model, storage, sessionSecret, sendResetCode, providers = {}, deployKeys = createDeployKeys(storage.baseDir) }) {
  const feedbackAuth = createFeedbackAuth({ origin, studioPath, providers });
  const emailAuth = createEmailAuth({ dataDir: storage.baseDir, secret: sessionSecret, sendResetCode });
  const studioEmailAuth = createEmailAuth({ dataDir: storage.baseDir, studio: true, secret: sessionSecret, sendResetCode });
  const accounts = createStudioAccounts(storage.baseDir);
  const auth = createAuth({ secret: sessionSecret, origin, studioPath, github, google, accounts });
  const projects = createProjects({ github, gitlab, deployKeys, analysis: createAnalysis(model), storage, accounts });
  projects.resume();
  const publicPosts = new Map();
  const activeConversations = new Set();
  function studioReturn(params) {
    const projectId = z.uuid().safeParse(params.get('project'));
    return projectId.success ? '/projects/' + projectId.data : '/';
  }

  function loginPage(response, { next, providerLinks, loginStatus, studioLogin = false }) {
    const html = readFileSync(new URL('login.html', studio), 'utf8')
      .replaceAll('{{loginTitle}}', studioLogin ? '登录 Studio' : '登录反馈入口')
      .replace('{{returnPath}}', next ? studioPath + next : '')
      .replace('{{loginMode}}', studioLogin ? 'studio' : 'feedback')
      .replace('{{loginSubtitle}}', studioLogin ? '输入邮箱地址，登录或创建 Studio 账号。' : '输入邮箱地址，登录或创建反馈账号。')
      .replace('{{policyLinks}}', origin === 'https://roleunion.com'
        ? '<nav aria-label="政策"><a href="/site/privacy.html">隐私政策</a> · <a href="/site/terms.html">服务条款</a></nav>' : '')
      .replace('{{providerLinks}}', providerLinks)
      .replace('{{loginStatus}}', loginStatus);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  }

  function limit(request, operation = 'submit') {
    const time = Date.now();
    for (const [ip, window] of publicPosts) if (window.until <= time) publicPosts.delete(ip);
    const ip = operation + '/' + request.socket.remoteAddress;
    const window = publicPosts.get(ip) || { count: 0, until: time + 60_000 };
    requireThat(window.count < 40, 429, '提交过于频繁，请稍后再试。');
    window.count += 1;
    publicPosts.set(ip, window);
  }

  async function handlePublic(request, response, path, match) {
    const user = feedbackAuth.requireUser(request);
    const [, projectId, invite, conversationId, action] = match;
    if (request.method === 'GET') {
      if (conversationId && !action) return json(response, 200, projects.conversation(user.id, projectId, invite, conversationId));
      if (!conversationId && !path.endsWith('/conversations')) return json(response, 200, projects.publicInfo(user, projectId, invite));
    }
    requireThat(request.method === 'POST', 404, '找不到此操作。');
    limit(request);
    const key = z.uuid().parse(request.headers['idempotency-key']);
    const body = await readJson(request, action === 'message' ? 14_100_000 : undefined);
    requireThat(body && typeof body === 'object' && !Array.isArray(body), 400, '请求正文必须为对象。');
    if (path.endsWith('/conversations') && !conversationId) {
      requireThat(body.userId === user.id, 409, '登录账号已变化，请刷新页面后开始对话。');
      return json(response, 201, await projects.start(user.id, projectId, invite, key));
    }
    requireThat(conversationId && action, 404, '找不到此操作。');
    requireThat(!activeConversations.has(conversationId), 409, '正在处理这段对话，请稍后再试。');
    activeConversations.add(conversationId);
    try {
      const result = action === 'message'
        ? await projects.message(user.id, projectId, invite, conversationId, body, key)
        : await projects.submit(user.id, projectId, invite, conversationId, body, key);
      return json(response, 200, result);
    } finally {
      activeConversations.delete(conversationId);
    }
  }

  return createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('content-security-policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(request.url, origin);
      const method = request.method;
      if (method === 'GET' && ['/', studioPath].includes(url.pathname)) {
        response.writeHead(308, { location: studioPath + '/' }).end();
        return;
      }
      requireThat(url.pathname.startsWith(studioPath + '/'), 404, '找不到此页面。');
      const path = url.pathname.slice(studioPath.length);
      if (method === 'POST') requireThat(request.headers.origin === origin, 403, '请求来源无效。');
      if (method === 'GET' && path === '/api/health') return json(response, 200, { status: 'ok' });
      const providerRoute = /^\/api\/feedback\/(feishu|wecom)\/(start|callback)$/.exec(path);
      if (method === 'GET' && (path === '/login' || providerRoute)) {
        const next = url.searchParams.get('next') ?? '';
        requireThat(!next || (next.startsWith('/submit/') && page.test(next)), 400, '登录返回地址无效。');
        if (providerRoute) {
          const [, provider, action] = providerRoute;
          requireThat(providers[provider], 404, '该登录方式尚未启用。');
          if (action === 'start') {
            limit(request, 'feedback-login');
            return feedbackAuth.start(request, response, provider, next);
          }
          return await feedbackAuth.finish(request, response, provider, url.searchParams);
        }
        const providerLinks = Object.entries({ feishu: '飞书', wecom: '企业微信' }).map(([key, label]) => {
          if (!providers[key]) return '<button type="button" disabled><i class="ui-icon icon-lock-keyhole" aria-hidden="true"></i>' + label + '登录（未配置）</button>';
          return '<a class="button" href="' + studioPath + '/api/feedback/' + key + '/start?next='
            + encodeURIComponent(next) + '"><i class="ui-icon icon-log-in" aria-hidden="true"></i>' + label + '登录</a>';
        }).join('');
        return loginPage(response, { next, providerLinks,
          loginStatus: url.searchParams.has('error') ? '授权未完成，请重新登录。'
            : feedbackAuth.current(request) ? '已登录。请打开项目反馈链接，或选择其他账号。' : '' });
      }
      if (method === 'GET' && path === '/sign-in') {
        const next = studioReturn(url.searchParams);
        const query = next === '/' ? '' : '?project=' + next.split('/')[2];
        const providerLinks = google
          ? '<a class="button" href="' + studioPath + '/api/auth/google/login' + query + '">使用 Google 登录</a>'
          : '<button type="button" disabled>Google 登录（未启用）</button>';
        return loginPage(response, { next, providerLinks, studioLogin: true,
          loginStatus: url.searchParams.has('loginError') ? '登录授权未完成，请重试。' : '' });
      }
      const emailRoute = /^\/api\/(email|auth\/email)\/(lookup|login|register|reset-request|reset-verify|reset-password)$/.exec(path);
      if (method === 'POST' && emailRoute) {
        const studioLogin = emailRoute[1] === 'auth/email';
        limit(request, studioLogin ? 'studio-login' : 'feedback-login');
        const input = await readJson(request, 4096);
        const passwords = studioLogin ? studioEmailAuth : emailAuth;
        const action = emailRoute[2];
        if (action === 'lookup') return json(response, 200, await passwords.lookup(input));
        if (action === 'reset-request') return json(response, 200, await passwords.requestReset(input));
        if (action === 'reset-verify') return json(response, 200, await passwords.verifyReset(input));
        if (action === 'reset-password') {
          const user = await passwords.resetPassword(input);
          if (studioLogin) {
            const id = accounts.id('email', user.id);
            auth.revoke(id);
            github?.disconnect(id);
          } else feedbackAuth.revoke(user.id);
          return json(response, 200, {});
        }
        const user = await passwords[action](input);
        if (studioLogin) auth.establish(request, response, await accounts.establish('email', user));
        else feedbackAuth.establish(request, response, user);
        return json(response, 200, {});
      }
      if (method === 'POST' && path === '/api/feedback/logout') return feedbackAuth.logout(request, response);
      if (method === 'GET' && path === '/api/auth/google/login') {
        return auth.start(request, response, 'google', studioReturn(url.searchParams));
      }
      if (method === 'GET' && path === '/api/auth/google/callback') return await auth.finish(request, response, 'google', url.searchParams);
      if (method === 'GET' && path === '/api/repositories/github/connect') {
        return auth.start(request, response, 'github', studioReturn(url.searchParams));
      }
      if (method === 'GET' && path === '/api/auth/callback') return await auth.finish(request, response, 'github', url.searchParams);
      if (method === 'POST' && path === '/api/auth/logout') return auth.logout(request, response);
      const publicMatch = path.match(publicAction);
      if (publicMatch) return await handlePublic(request, response, path, publicMatch);
      const asset = Object.hasOwn(assets, path) && assets[path];
      if (method === 'GET' && (asset || page.test(path))) {
        if (!asset && path.startsWith('/submit/')) {
          try {
            feedbackAuth.requireUser(request);
          } catch (error) {
            if (error.status === 401) {
              response.writeHead(302, { location: studioPath + '/login?next=' + encodeURIComponent(path) }).end();
              return;
            }
            throw error;
          }
        }
        const [type, file] = asset || ['text/html', new URL(path.startsWith('/submit/') ? 'submission.html' : 'index.html', studio)];
        if (!asset && path.startsWith('/submit/')) {
          response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        }
        const content = readFileSync(file);
        const body = !asset && !path.startsWith('/submit/')
          ? content.toString('utf8').replace('{{gitlabSshEnabled}}', String(Boolean(gitlab))) : content;
        response.writeHead(200, { 'content-type': type + '; charset=utf-8' }).end(body);
        return;
      }

      if (!path.startsWith('/api/')) throw new HttpError(404, '找不到此页面。');
      const user = auth.requireUser(request);
      if (method === 'GET' && path === '/api/session') {
        return json(response, 200, { id: user.id, login: user.login, githubEnabled: Boolean(github),
          githubLogin: github?.connection(user.id) ?? null, installUrl: github?.installUrl });
      }
      if (method === 'GET' && path === '/api/repositories') {
        requireThat(github, 404, 'GitHub 仓库授权未配置。');
        return json(response, 200, await github.repositories(user));
      }
      if (method === 'POST' && path === '/api/repositories/github/disconnect') {
        requireThat(github, 404, 'GitHub 仓库授权未配置。');
        github.disconnect(user.id);
        return json(response, 200, {});
      }
      if (method === 'POST' && path === '/api/gitlab/ssh-key') {
        requireThat(gitlab, 404, '企业 GitLab SSH 未配置。');
        return json(response, 200, { publicKey: await gitlab.publicKey(user.id) });
      }
      if (method === 'GET' && path === '/api/projects') return json(response, 200, await projects.list(user));
      const match = path.match(projectAction);
      if (method === 'GET' && match && !match[2]) return json(response, 200, await projects.get(user, match[1]));
      if (method === 'POST' && (path === '/api/projects' || match?.[2])) {
        const key = z.uuid().parse(request.headers['idempotency-key']);
        const body = await readJson(request);
        requireThat(body && typeof body === 'object' && !Array.isArray(body), 400, '请求正文必须为对象。');
        const result = match
          ? await projects.action(user, match[1], match[2], body, key)
          : await projects.create(user, body, key);
        return json(response, 200, result);
      }
      throw new HttpError(404, '找不到此操作。');
    } catch (error) {
      if (response.headersSent) return response.end();
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      if (error instanceof z.ZodError) {
        const fields = [...new Set(error.issues.map(issue => issue.path.join('.')).filter(Boolean))];
        return json(response, 422, { error: '提交的数据不完整或格式有误。' + fields.join('、') });
      }
      console.error('Request failed:', error.name, error.code || '');
      json(response, 500, { error: '服务暂时无法处理请求，请重试。' });
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const env = process.env;
  const port = Number(env.ROLEUNION_PORT || 8787);
  const host = env.ROLEUNION_HOST || '127.0.0.1';
  const origin = new URL(env.ROLEUNION_ORIGIN || 'http://localhost:' + port).origin;
  const needed = [
    'ROLEUNION_SESSION_SECRET', 'ROLEUNION_LLM_API_KEY', 'ROLEUNION_LLM_DEFAULT_MODEL',
  ];
  const githubKeys = ['ROLEUNION_GITHUB_APP_ID', 'ROLEUNION_GITHUB_PRIVATE_KEY', 'ROLEUNION_GITHUB_CLIENT_ID', 'ROLEUNION_GITHUB_CLIENT_SECRET'];
  const githubEnabled = githubKeys.some(key => env[key]);
  if (githubEnabled) needed.push(...githubKeys);
  const missing = needed.filter(key => !env[key]);
  if (missing.length) throw new Error('Missing configuration: ' + missing.join(', '));
  if (env.ROLEUNION_SESSION_SECRET.length < 32) throw new Error('ROLEUNION_SESSION_SECRET must have at least 32 characters.');
  const github = githubEnabled ? createGitHub({
    slug: env.ROLEUNION_GITHUB_APP_SLUG,
    appId: env.ROLEUNION_GITHUB_APP_ID,
    privateKey: env.ROLEUNION_GITHUB_PRIVATE_KEY.replaceAll('\\n', '\n'),
    oauth: { clientId: env.ROLEUNION_GITHUB_CLIENT_ID, clientSecret: env.ROLEUNION_GITHUB_CLIENT_SECRET },
  }) : null;
  const model = createModel({
    baseUrl: env.ROLEUNION_LLM_BASE_URL,
    name: env.ROLEUNION_LLM_DEFAULT_MODEL,
    apiKey: env.ROLEUNION_LLM_API_KEY,
  });
  const dataDir = env.ROLEUNION_DATA_DIR || fileURLToPath(new URL('../../../data', import.meta.url));
  const gitlab = createGitLabSsh({ dataDir, sshHost: env.ROLEUNION_GITLAB_SSH_HOST,
    webOrigin: env.ROLEUNION_GITLAB_WEB_ORIGIN, knownHosts: env.ROLEUNION_GITLAB_KNOWN_HOSTS });
  const google = createGoogle({ clientId: env.ROLEUNION_GOOGLE_CLIENT_ID, clientSecret: env.ROLEUNION_GOOGLE_CLIENT_SECRET });
  createRoleUnionServer({ origin, github, gitlab, google, model, storage: new FileStorage(dataDir), sessionSecret: env.ROLEUNION_SESSION_SECRET,
    sendResetCode: createResetMailer(env),
    providers: createLoginProviders({
      feishu: { appId: env.ROLEUNION_FEISHU_APP_ID, appSecret: env.ROLEUNION_FEISHU_APP_SECRET },
      wecom: { corpId: env.ROLEUNION_WECOM_CORP_ID, agentId: env.ROLEUNION_WECOM_AGENT_ID, secret: env.ROLEUNION_WECOM_SECRET },
    }) })
    .listen(port, host, () => console.log('RoleUnion: ' + origin));
}
