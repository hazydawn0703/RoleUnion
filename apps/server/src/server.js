import { projectFields } from './productRules.js';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvFile } from 'node:process';
import { z } from 'zod';
import { FileStorage } from '../../../packages/storage/src/fileStorage.js';
import { createAnalysis } from './analysis.js';
import { createGithubAuth } from './githubAuth.js';
import { createFeedbackAuth } from './feedbackAuth.js';
import { createLoginProviders } from './loginProviders.js';
import { createEmailAuth } from './emailAuth.js';
import { createResetMailer } from './mailer.js';
import { createGitHub } from './github.js';
import { createDeployKeys } from './deployKeys.js';
import { HttpError, json, readJson, requireThat } from './http.js';
import { createModel } from './llmAccess.js';
import { handleMcp } from './mcp.js';
import { createProjects } from './projects.js';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const projectAction = new RegExp('^/api/projects/(' + uuid + ')(?:/([a-z-]+))?$');
const publicAction = new RegExp('^/api/submit/(' + uuid + ')/(' + uuid + ')(?:/conversations(?:/(' + uuid + ')(?:/(message|confirm|respond))?)?)?$');
const page = new RegExp('^/(?:projects/' + uuid + '|submit/' + uuid + '/' + uuid + ')?$');
const workspacePath = '/workspace';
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
  '/whaleStage.css': ['text/css', new URL('whaleStage.css', studio)],
  '/attachmentTypes.js': ['text/javascript', new URL('src/attachmentTypes.js', studio)],
  '/transcriptTools.js': ['text/javascript', new URL('src/transcriptTools.js', studio)],
  '/whaleStage.js': ['text/javascript', new URL('src/whaleStage.js', studio)],
  '/sendFailure.js': ['text/javascript', new URL('src/sendFailure.js', studio)],
  '/submission.js': ['text/javascript', new URL('src/submission.js', studio)],
  '/login.js': ['text/javascript', new URL('src/login.js', studio)],
  '/app.js': ['text/javascript', new URL('src/app.js', studio)],
  '/pm.js': ['text/javascript', new URL('src/pm.js', studio)],
  '/workspace.js': ['text/javascript', new URL('src/workspace.js', studio)],
  '/workspace.css': ['text/css', new URL('workspace.css', studio)],
  '/roleDetails.js': ['text/javascript', new URL('src/roleDetails.js', studio)],
  '/attachmentView.js': ['text/javascript', new URL('src/attachmentView.js', studio)],
  '/workspaceSettings.js': ['text/javascript', new URL('src/workspaceSettings.js', studio)],
  '/feedbackControls.js': ['text/javascript', new URL('src/feedbackControls.js', studio)],
  '/tracePanel.js': ['text/javascript', new URL('src/tracePanel.js', studio)],
  '/solutionFields.js': ['text/javascript', new URL('src/solutionFields.js', studio)],
  '/boundaryStatus.js': ['text/javascript', new URL('src/boundaryStatus.js', studio)],
  '/prdActions.js': ['text/javascript', new URL('src/prdActions.js', studio)],
  '/goals.js': ['text/javascript', new URL('src/goals.js', studio)],
  '/studioPlatform.js': ['text/javascript', new URL('src/studioPlatform.js', studio)],
  '/ui.js': ['text/javascript', new URL('src/ui.js', studio)],
  '/styles.css': ['text/css', new URL('styles.css', studio)],
  '/controls.css': ['text/css', new URL('controls.css', studio)],
  '/review.css': ['text/css', new URL('review.css', studio)],
};

export function createRoleUnionServer({ origin, github, gitlab, model, storage, sessionSecret, sendResetCode, providers = {}, deployKeys = createDeployKeys(storage.baseDir) }) {
  const feedbackAuth = createFeedbackAuth({ origin, studioPath, providers, oauthPath: '/api/feedback' });
  const emailAuth = createEmailAuth({ dataDir: storage.baseDir, secret: sessionSecret, sendResetCode });
  const auth = createGithubAuth({ secret: sessionSecret, origin, workspacePath, github });
  const projects = createProjects({ github, gitlab, deployKeys, analysis: createAnalysis(model), storage });
  projects.resume();
  const publicPosts = new Map();
  const activeConversations = new Set();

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
      if (!conversationId) return json(response, 200, path.endsWith('/conversations')
        ? projects.submittedFeedback(user.id, projectId, invite) : projects.publicInfo(user, projectId, invite));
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
      if (action === 'respond') return json(response, 200, await projects.respond(user.id, projectId, invite, conversationId, body, key));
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
      if (method === 'GET' && ['/', workspacePath, studioPath].includes(url.pathname)) {
        response.writeHead(308, { location: (url.pathname === studioPath ? studioPath : workspacePath) + '/' }).end();
        return;
      }
      const workspace = url.pathname.startsWith(workspacePath + '/');
      requireThat(workspace || url.pathname.startsWith(studioPath + '/'), 404, '找不到此页面。');
      const path = url.pathname.slice((workspace ? workspacePath : studioPath).length);
      if (!workspace && method === 'GET' && path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1"><title>RoleUnion Studio</title>
            <link rel="stylesheet" href="./styles.css"><link rel="stylesheet" href="./submission.css">
            <body class="submission-page"><main class="workspace login-layout">
              <div class="login-stage" aria-hidden="true"><div class="portrait"></div></div>
              <div class="login-controls"><h1>提交需求</h1><p>请打开项目团队提供的反馈链接，与小鲸对话。</p></div>
            </main></body></html>`);
        return;
      }
      const shared = ['/ui.js', '/studioPlatform.js', '/styles.css', '/controls.css', '/lucide.css', '/lucide.woff2', '/brand-mark.png', '/favicon.ico'];
      const feedback = path === '/login' || path.startsWith('/submit/') || path.startsWith('/api/submit/')
        || path.startsWith('/api/email/') || path.startsWith('/api/feedback/')
        || ['/attachmentView.js', '/login.js', '/submission.js', '/submission.css', '/attachmentTypes.js',
          '/whaleStage.js', '/whaleStage.css', '/sendFailure.js', '/transcriptTools.js', '/whale.webp', '/paper-relief.webp'].includes(path);
      requireThat(shared.includes(path) || workspace !== feedback, 404, '找不到此页面。');
      if (path === '/mcp') {
        requireThat(!request.headers.origin || request.headers.origin === origin, 403, '请求来源无效。');
        if (!request.headers.authorization) response.setHeader('www-authenticate', 'Bearer');
        return await handleMcp(request, response, { user: auth.requireMcpUser(request), origin, workspacePath, studioPath, projects, github });
      }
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
            limit(request);
            return feedbackAuth.start(request, response, provider, next);
          }
          return await feedbackAuth.finish(request, response, provider, url.searchParams);
        }
        const providerLinks = Object.entries({ feishu: '飞书', wecom: '企业微信' }).map(([key, label]) => {
          if (!providers[key]) return '<button type="button" disabled><i class="ui-icon icon-lock-keyhole" aria-hidden="true"></i>' + label + '登录（未配置）</button>';
          return '<a class="button" href="' + studioPath + '/api/feedback/' + key + '/start?next='
            + encodeURIComponent(next) + '"><i class="ui-icon icon-log-in" aria-hidden="true"></i>' + label + '登录</a>';
        }).join('');
        const html = readFileSync(new URL('login.html', studio), 'utf8')
          .replace('{{returnPath}}', next ? studioPath + next : '')
          .replace('{{providerLinks}}', providerLinks)
          .replace('{{loginStatus}}', url.searchParams.has('error') ? '授权未完成，请重新登录。'
            : feedbackAuth.current(request) ? '已登录。请打开项目反馈链接，或选择其他账号。' : '');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
        return;
      }
      const emailRoute = /^\/api\/email\/(lookup|login|register|reset-request|reset-verify|reset-password)$/.exec(path);
      if (method === 'POST' && emailRoute) {
        limit(request, 'login');
        const input = await readJson(request, 4096);
        const action = emailRoute[1];
        if (action === 'lookup') return json(response, 200, await emailAuth.lookup(input));
        if (action === 'reset-request') return json(response, 200, await emailAuth.requestReset(input));
        if (action === 'reset-verify') return json(response, 200, await emailAuth.verifyReset(input));
        if (action === 'reset-password') {
          const user = await emailAuth.resetPassword(input);
          feedbackAuth.revoke(user.id);
          return json(response, 200, {});
        }
        const user = await emailAuth[action](input);
        await feedbackAuth.establish(request, response, user);
        return json(response, 200, {});
      }
      if (method === 'POST' && path === '/api/feedback/logout') return feedbackAuth.logout(request, response);
      if (method === 'GET' && path === '/api/auth/login') {
        const projectId = z.uuid().safeParse(url.searchParams.get('project'));
        return auth.start(response, projectId.success ? '/projects/' + projectId.data : '/');
      }
      if (method === 'GET' && path === '/api/auth/callback') return await auth.finish(request, response, url.searchParams);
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
        response.writeHead(200, { 'content-type': type + '; charset=utf-8' }).end(readFileSync(file));
        return;
      }

      if (!path.startsWith('/api/')) throw new HttpError(404, '找不到此页面。');
      const user = auth.requireUser(request);
      if (method === 'POST' && path === '/api/mcp/token') return json(response, 200, auth.issueMcpToken(request));
      if (method === 'POST' && path === '/api/mcp/revoke') {
        auth.revokeMcpToken(request);
        return json(response, 200, {});
      }
      if (method === 'GET' && path === '/api/session') return json(response, 200, { login: user.login, installUrl: github.installUrl });
      if (method === 'POST' && path === '/api/projects') {
        const input = projectFields.extend({ workspaceId: z.string().min(1) }).parse(await readJson(request));
        return json(response, 201, await projects.create(user, input, z.uuid().parse(request.headers['idempotency-key'])));
      }
      if (method === 'POST' && path === '/api/trace-search') {
        const { workspace, query } = z.object({ workspace:z.string().min(1), query:z.string().trim().min(1).max(120) }).parse(await readJson(request));
        return json(response,200,projects.search(user,workspace,query));
      }
      if (method === 'GET' && path === '/api/projects') return json(response, 200, projects.list(user));
      if (method === 'GET' && path === '/api/workspaces') return json(response, 200, projects.workspaces.list(user));
      if (method === 'POST' && path.startsWith('/api/workspace/')) {
        const command = path.slice('/api/workspace/'.length);
        return json(response, 200, await projects.workspaces.action(user, command, await readJson(request)));
      }
      const match = path.match(projectAction);
      if (method === 'GET' && match && !match[2]) return json(response, 200, projects.get(user, match[1]));
      if (method === 'POST' && match?.[2] && !['connect-repository', 'takeover', 'start-change'].includes(match[2])) {
        const key = z.uuid().parse(request.headers['idempotency-key']);
        const body = await readJson(request);
        requireThat(body && typeof body === 'object' && !Array.isArray(body), 400, '请求正文必须为对象。');
        const result = await projects.action(user, match[1], match[2], body, key);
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
    'ROLEUNION_GITHUB_APP_ID', 'ROLEUNION_GITHUB_PRIVATE_KEY', 'ROLEUNION_GITHUB_CLIENT_ID',
    'ROLEUNION_GITHUB_CLIENT_SECRET', 'ROLEUNION_SESSION_SECRET',
  ];
  const missing = needed.filter(key => !env[key]);
  if (missing.length) throw new Error('Missing configuration: ' + missing.join(', '));
  if (env.ROLEUNION_SESSION_SECRET.length < 32) throw new Error('ROLEUNION_SESSION_SECRET must have at least 32 characters.');
  const github = createGitHub({
    slug: env.ROLEUNION_GITHUB_APP_SLUG,
    appId: env.ROLEUNION_GITHUB_APP_ID,
    privateKey: env.ROLEUNION_GITHUB_PRIVATE_KEY.replaceAll('\\n', '\n'),
    oauth: { clientId: env.ROLEUNION_GITHUB_CLIENT_ID, clientSecret: env.ROLEUNION_GITHUB_CLIENT_SECRET },
  });
  const model = createModel({ env });
  const dataDir = env.ROLEUNION_DATA_DIR || fileURLToPath(new URL('../../../data', import.meta.url));
  createRoleUnionServer({ origin, github, model, storage: new FileStorage(dataDir), sessionSecret: env.ROLEUNION_SESSION_SECRET,
    sendResetCode: createResetMailer(env),
    providers: createLoginProviders({
      feishu: { appId: env.ROLEUNION_FEISHU_APP_ID, appSecret: env.ROLEUNION_FEISHU_APP_SECRET },
      wecom: { corpId: env.ROLEUNION_WECOM_CORP_ID, agentId: env.ROLEUNION_WECOM_AGENT_ID, secret: env.ROLEUNION_WECOM_SECRET },
    }) })
    .listen(port, host, () => console.log('RoleUnion: ' + origin));
}
