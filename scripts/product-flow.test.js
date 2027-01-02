import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FileStorage } from '../packages/storage/src/fileStorage.js';
import { createRoleUnionServer } from '../apps/server/src/server.js';
import { rolePermissions, roleSettings, workspaceRoles } from '../apps/server/src/workspaceRoles.js';
import { createLoginProviders } from '../apps/server/src/loginProviders.js';
import { createModel } from '../apps/server/src/llmAccess.js';
import { HttpError } from '../apps/server/src/http.js';
import { investigate } from '../apps/server/src/interview.js';
import { createAnalysis } from '../apps/server/src/analysis.js';
import { attachmentAccept, documentFormat, supportsAttachment } from '../apps/studio/src/attachmentTypes.js';
import { sendFailure } from '../apps/studio/src/sendFailure.js';

test('workspace roles restrict configurable grants and keep viewer read-only even with invalid stored grants', () => {
  const roles = workspaceRoles();
  assert.deepEqual(roles.map(r => [r.id, r.label]), [
    ['admin', '管理员'], ['editor', '编辑'], ['operator', '交付成员'], ['viewer', '只读成员'],
  ]);
  assert.deepEqual(roles.map(r => r.configurable.length), [3, 3, 1, 0]);
  const invalid = { admin: [], editor: [], operator: [], viewer: rolePermissions('owner') };
  assert.equal(roleSettings.safeParse({ workspace_id: 'test', roles: invalid }).success, false);
  assert.deepEqual(rolePermissions('viewer', invalid), ['project.read', 'member.read']);
  assert.deepEqual(rolePermissions('admin', invalid), ['project.read', 'member.read', 'member.manage']);
});

const origin = 'http://localhost:8787';
const workspace = '/workspace';
const studio = '/apps/studio';
const repo = { id: 501, name: 'example/store', branch: 'main', installation: 77 };
const repoPolicy = 'We support finance reconciliation. Customer-facing quote export is out of scope.';
const code = 'export function exportOrders() {\n  return ["order_id", "gross_total"];\n}\nconst action = button("Export orders", exportOrders);';

test('Studio distinguishes rejected questions, validation, transport and reply refresh failures', () => {
  const denied = { status: 422, code: 'OUT_OF_SCOPE' };
  assert.deepEqual(sendFailure(denied), { label: '请调整提问', message: '该问题超出小鲸的回答范围，请调整提问内容。' });
  const invalid = { status: 422, message: '每段对话最多上传 5 个附件。' };
  assert.equal(sendFailure(invalid).message, invalid.message);
  assert.equal(sendFailure({ status: 401 }).label, '请重新登录');
  const offline = { code: 'NETWORK_ERROR' };
  assert.deepEqual(sendFailure(offline), { label: '等待重试', message: '消息发送失败，请检查网络后重试。' });
  for (const error of [{ status: 503 }, new SyntaxError('Bad Gateway')]) {
    assert.equal(sendFailure(error).message, '小鲸暂时无法响应，请稍后重试。');
  }
  assert.deepEqual(sendFailure(offline, true), { label: '等待刷新', message: '消息已发送，但未能加载回复。请刷新页面查看。' });
});

test('Studio filters attachments by extension and rejects conflicting file types before upload', () => {
  for (const [name, type, format] of [
    ['screen.png', 'image/png'], ['screen.JPG', 'image/jpeg'], ['screen.jpeg', 'image/jpeg'], ['screen.webp', 'image/webp'],
    ['brief.MD', '', 'Markdown'], ['plan.markdown', 'text/plain', 'Markdown'],
    ['design.html', 'text/html', 'HTML'], ['demo.HTM', 'application/octet-stream', 'HTML'],
  ]) {
    const file = new File(['sample'], name, { type });
    assert(attachmentAccept.split(',').includes(name.slice(name.lastIndexOf('.')).toLowerCase()), name);
    assert(supportsAttachment(file), name);
    assert.equal(documentFormat(file), format);
  }
  for (const [name, type] of [
    ['report.pdf', 'image/png'], ['notes.md.exe', 'text/markdown'], ['photo.gif', 'image/gif'],
    ['notes.txt', 'text/plain'], ['picture.png', 'image/jpeg'], ['notes.md', 'application/pdf'], ['page.html', 'image/webp'],
  ]) assert.equal(supportsAttachment(new File(['sample'], name, { type })), false, name);
});

test('interview grounding accepts the visible Lucide action label', async () => {
  const path = 'src/pm.js';
  const snapshot = {
    files: () => ({ paths: [path] }),
    read: () => "button(iconLabel('copy', '复制需求链接'), copyInvite);",
  };
  const model = (_task, _instructions, { excerpts }) => excerpts.length
    ? { reads: [], labels: ['copy', '复制需求链接', 'copyInvite'], findings: [
      { behavior: 'admin-only', excerpt: 0, quote: 'not in source' },
      { behavior: 'supported', excerpt: 7, quote: 'copyInvite' },
    ] }
    : { reads: [{ path, line: 1 }], labels: [], findings: [] };
  assert.deepEqual(await investigate(model, snapshot, '复制链接'), { labels: ['复制需求链接'], behaviors: [] });
});

test('a lookup is optional, happens once and cannot leak repository failures', async () => {
  const answer = { memory: 'export', reply: 'What happens when you try?', needs: [] };
  let calls = 0;
  const analysis = createAnalysis((task, instructions, data, schema) => {
    assert.equal(task, 'clarify');
    assert(!JSON.stringify(data).includes('private'));
    calls++;
    if (calls === 2) return schema.parse({ lookup: 'export' });
    if (calls === 3) assert.equal(data.evidence, null);
    assert.equal(schema.safeParse({ lookup: 'again' }).success, false);
    return schema.parse(answer);
  });
  assert.deepEqual(await analysis.clarify([], ''), answer);
  assert.deepEqual(await analysis.clarify([], '', async () => { throw Error('private'); }), answer);
  assert.equal(calls, 3);
});
const changedFiles = ['src/orders.js', 'docs/roadmap.md'];
const draftSections = {
  title: 'Refund reconciliation', problem: 'Finance needs net totals.', userScenarios: 'Monthly reconciliation',
  currentBehavior: 'Order export contains gross totals.', desiredBehavior: 'Include refund lines.',
  scope: 'Finance export', acceptance: 'A refunded order includes the refund amount.', openQuestions: '',
};
const refundRequest = 'Finance exports orders monthly and needs refund lines.';
const refundAnswer = 'For a partially refunded order, the CSV must show the exact refund amount.';
const observations = 'Export orders button shows an error.';
const refundCriterion = {
  scenario: 'Export a partially refunded order to CSV.',
  expectedResult: 'The CSV shows the exact refund amount.',
};
const assessment = quote => ({
  impact: { level: 'team', description: 'Finance team', quote },
  frequency: { level: 'monthly', description: 'Every month', quote },
});

function fakeModel(state) {
  const env = {
    ROLEUNION_LLM_FAST_API_KEY: 'quick-key',
    ROLEUNION_QWEN_WORKSPACE_ID: 'test', ROLEUNION_LLM_DEEP_API_KEY: 'reason-key',
  };
  return createModel({ env, fetchImpl: async (url, request) => {
    const { messages, model } = JSON.parse(request.body);
    const { task, data } = JSON.parse(Array.isArray(messages[1].content) ? messages[1].content[0].text : messages[1].content);
    const expected = ['clarify', 'inspect-attachments', 'feedback-triage', 'trace-reminders', 'select-files'].includes(task)
      ? 'quick' : 'reason';
    assert.equal(model, expected === 'quick' ? 'deepseek-flash' : 'qwen4-max', task);
    assert.equal(url.href, expected === 'quick' ? 'https://api.deepseek.com/chat/completions'
      : 'https://test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(request.headers.authorization, 'Bearer ' + expected + '-key');
    state.calls.push(task);
    let output;
    if (task === 'inspect-attachments') {
      const content = messages[1].content;
      state.inspection = { ...data, images: Array.isArray(content) ? content.slice(1).map(part => part.image_url.url) : [] };
      output = { observations };
    } else if (task === 'clarify') {
      const schema = JSON.parse(messages[0].content.split('\n').at(-1));
      const contract = schema.anyOf?.[1] ?? schema;
      assert.deepEqual(contract.required, ['memory', 'reply', 'needs']);
      assert.equal(contract.properties.needs.items.properties.quotes.type, 'array');
      assert(contract.properties.needs.items.required.includes('acceptanceCriteria'));
      const user = data.messages.at(-1).text;
      if (!user) {
        assert.equal(data.messages.at(-1).observations, observations);
        output = { memory: 'Export error', reply: 'What should happen during export?', needs: [] };
        return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
      }
      if (user === refundRequest && schema.anyOf) {
        assert.deepEqual(Object.keys(data).sort(), ['memory', 'messages']);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ lookup: 'export orders' }) } }] });
      }
      if (user === refundRequest) {
        assert.deepEqual(data.evidence, { behaviors: ['supported'], labels: ['Export orders'] });
        assert(!JSON.stringify(data).includes('gross_total'));
        assert.equal(data.action, 'export orders');
      }
      output = user === refundRequest
        ? { reply: 'Export orders is available. What should the CSV show for a partially refunded order?', needs: [] }
        : { reply: 'Please confirm the request and its acceptance criteria.', needs: [{
          kind: 'request', problem: user, context: 'Monthly reporting', outcome: 'Finish reporting',
          acceptanceCriteria: [{ scenario: 'Export orders for monthly reporting.', expectedResult: user }],
          quotes: [user], assessment: assessment(user),
        }] };
      output.memory = data.memory || user;
      assert(data.messages.length <= 5);
      if (user === 'Quote attachment') output.needs[0].quotes = [state.inspection.documents[0].text];
      if (user === refundAnswer) {
        assert.equal(data.memory, refundRequest);
        Object.assign(output.needs[0], {
          problem: refundRequest, outcome: refundAnswer, acceptanceCriteria: [refundCriterion],
          quotes: [refundRequest, refundAnswer], assessment: assessment(refundRequest),
        });
      }
      if (user === 'Export crashes and I need refund lines') {
        assert.equal(data.memory, 'Remember the export page');
        assert(data.messages.at(-1).observations.includes('Export orders'));
        output.needs = ['Export crashes', 'I need refund lines'].map((problem, i) => ({
          problem, kind: i ? 'request' : 'bug', context: 'Export orders', outcome: 'Finish export', quotes: [problem], assessment: assessment(problem),
          acceptanceCriteria: [{ scenario: 'Choose Export orders.', expectedResult: i ? 'The CSV includes refund lines.' : 'The CSV downloads successfully.' }],
        }));
      }
    } else if (task === 'investigate-behavior') {
      if (data.excerpts.length) assert.deepEqual(data.excerpts.map(item => item.path), ['src/orders.js']);
      output = data.excerpts.length ? { reads: [], labels: ['Export orders', 'gross_total', 'Unobserved'],
        findings: [{ behavior: 'supported', excerpt: 0, quote: 'return ["order_id", "gross_total"];' }] }
        : { reads: [{ path: 'src/orders.js', line: 1 }, { path: '.env', line: 1 }], labels: [], findings: [] };
    } else if (task === 'classify') {
      assert(data.plans.length);
      const problem = data.need.problem;
      if (problem.includes('refund') || problem.includes('net totals')) {
        output = { verdict: 'accepted', reason: 'Finance reconciliation is supported.',
          evidence: [{ index: 0, quote: 'We support finance reconciliation.' }] };
      } else if (problem.includes('quote')) {
        output = { verdict: 'rejected', reason: 'Quote export is excluded.',
          evidence: [{ index: 0, quote: 'Customer-facing quote export is out of scope.' }] };
      } else {
        output = { verdict: 'rejected', reason: 'Lacks documented priority.',
          evidence: [{ index: 0, quote: 'The plan explicitly rejects accessibility.' }] };
      }
    } else if (task === 'match-goals') {
      output = { matches: data.goals.map(g => ({ goalId: g.goalId, standardId: g.standards[0].id,
        quote: data.need.quotes[0], reason: 'Reconcile refunds.' })), peers: data.peers.map(peer => ({
        needId: peer.id, quote: data.need.quotes[0], peerQuote: peer.quotes[0],
      })), reason: 'Reconciliation', suggestGoal: null };
    } else if (task === 'assess-goal') {
      output = { text: 'Review the refund workflow.' };
    } else if (task === 'feedback-triage') {
      output = {kind:'bug',severity:'严重',reason:'Previously worked',next:'Reproduce',similar:[],route:'修复'};
    } else if (task === 'trace-reminders') {
      assert(data.alerts.every(a=>Object.keys(a).sort().join(',')==='evidence,index,title'));
      output={suggestions:data.alerts.map(({index})=>({index,priority:'高',next:'Review follow-up'}))};
    } else if (task === 'opportunity-advice') {
      output = { priority:'高', recommendation:'CSV', counterEvidence:'Check use', next:'Interview',
        solutions: ['Export','Report'].map(title=>({title,benefit:'Faster reconciliation',costRisk:'Rounding',changes:['Refunds','Tax']})) };
    } else if (task === 'verify-rejection') {
      output = { confirmed: true, reason: 'Explicit exclusion.' };
    } else if (task === 'select-files') {
      output = { paths: data.knownPaths.length ? [] : ['src/orders.js', '.env'] };
    } else if (task === 'analyze') {
      assert.deepEqual(data.files.map(file => file.path), ['src/orders.js']);
      assert.equal(data.files[0].lines[1].trim(), 'return ["order_id", "gross_total"];');
      output = { summary: 'CSV exists, refund amounts are missing.', parts: [
        { title: 'Include refund lines', goal: 'Reconcile net sales', current: 'CSV has gross totals.',
          change: 'Include refund amounts', reason: 'The export leaves refunds out.', kind: 'change',
          references: [{ path: 'src/orders.js', start: 1, end: 3 }], mergeWith: data.candidates[0]?.id || null },
        { title: 'Keep existing order export', goal: 'Keep reconciliation usable', current: 'Order CSV exists.',
          change: 'Keep order identifiers.', reason: 'Existing behavior is useful.', kind: 'satisfied',
          references: [{ path: 'src/orders.js', start: 2, end: 2 }], mergeWith: null },
        { title: 'Check tax rounding', goal: 'Validate finance calculations', current: 'Tax rounding already works.',
          change: 'No rounding change', reason: 'Rounding is not clear.', kind: 'satisfied',
          references: [{ path: 'src/orders.js', start: 999, end: 999 }], mergeWith: null },
      ] };
    } else if (task === 'prd-review') {
      assert(data.solutions.length && data.needs.length);
      assert(!JSON.stringify(data).includes('gross_total'));
      state.reviewInput = data;
      const blockers = (state.reviewIssues ?? []).map(issue => ({
        id:'', basis:'scope', reason:'Missing acceptance rule', quote:'', ...issue,
      }));
      const resolved = data.boundary.open.filter(i => !blockers.some(item => item.id === i.id))
        .map(({ id }) => ({ id, reason:'The decision is reflected in the draft.' }));
      output = {summary:'Covers the reported scenarios',risks:'Check permissions',blockers,resolved,suggestions:[],followUps:[]};
    } else if (task === 'review-revision') {
      assert.deepEqual(Object.keys(data).sort(), ['blockers','boundary','evidence','needs','recommendations','sections','solutions']);
      assert(data.solutions.length && data.needs.length && data.evidence.current.length);
      assert(!JSON.stringify(data).includes('gross_total'));
      state.revisionInput = data;
      const answer = data.recommendations.map(r=>r.answer).filter(Boolean).join(' ');
      if (answer) assert.match(messages[0].content, /与 Agent 建议冲突时以 answer 为准/);
      output = { recommendations: data.recommendations.map(r=>({recommendation:r.answer || r.recommendation,options:[]})), approved: true,
        sections: { ...data.sections, scope: answer || 'Show fees for finance', acceptance: 'Unconfirmed replacement' } };
    } else if (task === 'draft') {
      state.draftInput = data;
      assert(data.opportunities.every(o=>o.solutions.length));
      assert(data.parts[0].planning.evidence.length);
      assert(data.unresolved.length || data.parts.every(part => part.current === '待核实'));
      assert(data.parts.every(part => part.acceptanceCriteria.length));
      for (const part of data.parts.filter(part => part.problem === refundRequest)) {
        assert.deepEqual(part.acceptanceCriteria, [refundCriterion]);
      }
      const { acceptance, ...sections } = draftSections;
      output = { ...sections, acceptance: 'Unconfirmed replacement from the model' };
    } else {
      throw new Error('Unexpected model task ' + task);
    }
    return Response.json({ usage: { prompt_tokens: 30, completion_tokens: 10 }, choices: [{ message: { content: JSON.stringify(output) } }] });
  } });
}

test('GitHub project, conversation clarification, planning gate, code evidence, grouping and PRD decisions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-test-'));
  const state = { sha: 'a'.repeat(40), calls: [], opens: 0, blocked: false, policy: repoPolicy, pulls: [], pullFiles: new Map() };
  const git = {
    draftPull: async (_repo, input) => {
      const previous = state.pulls.find(pull => pull.branch === input.branch);
      if (previous) return previous;
      const number = state.pulls.length + 1;
      const pull = { number, branch: input.branch, base: 'main', state: 'open', url: 'https://github.com/example/store/pull/' + number };
      state.pulls.push(pull);
      state.pullFiles.set(number, input.files);
      return pull;
    },
    pull: async (_repo, number) => state.pulls[number - 1],
    verifyChangeCheck: async (_repo, headSha) => {
      if (headSha !== state.verifiedHead) throw new HttpError(409, 'Missing roleunion CI check');
    },
    authorizationUrl: token => 'https://github.com/login/oauth/authorize?state=' + token,
    signIn: async login => ({ id: login, login }),
    account: async (_user, login) => ({ id: login, login }),
    repositories: async user => ['tech', 'owner', 'editor'].includes(user.id) ? [repo] : [],
    open: async (_repo, _branch, pinned) => {
      state.opens++;
      if (state.blocked) throw new HttpError(503, 'GitHub access revoked.');
      const merged = state.pulls.find(pull => pull.mergeSha && pull.mergeSha === pinned);
      const files = new Map([[changedFiles[0], code], [changedFiles[1], state.policy]]);
      files.set('docs/robustness-acceptance.md', '# Run repository tests');
      files.set('RoleUnion/projects/previous/README.md', '# Historical project snapshot');
      files.set('openspec/specs/orders/spec.md', '# Order export');
      for (const pull of state.pulls) {
        if (pull.state !== 'merged' || (pinned && pull.number > (merged?.number ?? 0))) continue;
        for (const file of state.pullFiles.get(pull.number)) {
          if (file.content === null) files.delete(file.path);
          else files.set(file.path, file.content);
        }
      }
      return {
        defaultBranch: 'main',
        sha: pinned || state.sha,
        files: async filter => ({ paths: filter ? [...files.keys()] : changedFiles, truncated: false }),
        read: async path => files.get(path),
      };
    },
  };

  let server;
  let address;
  const deployKeys = {
    publicKey: async () => 'ssh-ed25519 project-test',
    open: async (repo, branch) => {
      assert.equal(repo.name, 'external/private');
      assert.equal(branch, 'main');
      if (!state.keyAuthorized) throw new HttpError(422, 'Waiting for repository administrator.');
      return { sha: state.sha, files: async () => ({ paths: ['README.md'] }),
        read: async () => repoPolicy, close: async () => {} };
    },
  };
  async function start() {
    server = createRoleUnionServer({ origin, github: git, deployKeys, model: fakeModel(state), storage: new FileStorage(directory),
      sessionSecret: 'a strong test secret of sufficient length' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    address = 'http://127.0.0.1:' + server.address().port;
  }
  function request(path, options) {
    const feedback = /^\/(login|submit\/|api\/(email|feedback|submit)\/)/.test(path);
    return fetch(address + (feedback ? studio : workspace) + path, { redirect: 'manual', ...options });
  }
  async function login(code, loginPath = '/api/auth/login', returnPath = '/') {
    const response = await request(loginPath);
    const state = new URL(response.headers.get('location')).searchParams.get('state');
    const oauthCookie = response.headers.get('set-cookie').split(';')[0];
    const result = await request('/api/auth/callback?state=' + state + '&code=' + code, { headers: { cookie: oauthCookie } });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('location'), workspace + returnPath);
    return result.headers.getSetCookie()[0].split(';')[0];
  }

  function passwordRequest(email, password, action = 'login') {
    return request('/api/email/' + action, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email, password, confirmPassword: password }) });
  }

  async function emailLogin(email) {
    const lookup = await request('/api/email/lookup', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
    const { registered } = await lookup.json();
    const response = await passwordRequest(email, 'valid-test-password', registered ? 'login' : 'register');
    assert.equal(response.status, 200);
    return response.headers.getSetCookie()[0].split(';')[0];
  }

  async function api(path, { cookie, body, key = randomUUID(), expected = 200 } = {}) {
    const headers = cookie ? { cookie } : {};
    if (body !== undefined) Object.assign(headers, { origin, 'content-type': 'application/json', 'idempotency-key': key });
    const response = await request('/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(data).slice(0, 200));
    return data;
  }

  const tokens = new Map();
  async function mcp(cookie, name, args, expected = 200) {
    if (!tokens.has(cookie)) tokens.set(cookie, (await api('/mcp/token', { cookie, body: {} })).token);
    const client = new Client({ name: 'roleunion-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(address + workspace + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + tokens.get(cookie) } },
    }));
    try {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError ? result.structuredContent?.status : 200, expected, JSON.stringify(result));
      return result.isError ? result.structuredContent : JSON.parse(result.content[0].text);
    } finally {
      await client.close();
    }
  }
  const attach = (cookie, fields, expected) => mcp(cookie, 'connect_repository', {
    ...(fields.projectId ? {} : { workspaceId: 'owner' }),
    repository: repo.name, baseSha: state.sha, confirmed: true, mode: 'requirements', requestId: randomUUID(), ...fields,
  }, expected);

  try {
    await start();
    assert.match(await (await request('/')).text(), /RoleUnion/);
    assert.match(await (await fetch(address + studio + '/')).text(), /提交需求/);
    for (const prefix of [workspace, studio]) {
      const css = await (await fetch(address + prefix + '/styles.css')).text();
      assert.match(css, /@import url\("\.\/controls\.css"\)/);
      const controls = await (await fetch(address + prefix + '/controls.css')).text();
      assert.match(controls, /field-sizing: content/);
      assert.match(controls, /resize: none/);
      assert.match(controls, /::-webkit-scrollbar-thumb/);
    }
    for (const path of ['/attachmentTypes.js', '/whaleStage.js', '/whaleStage.css', '/sendFailure.js', '/transcriptTools.js']) {
      assert.equal((await fetch(address + studio + path)).status, 200, path);
      assert.equal((await fetch(address + workspace + path)).status, 404, path);
    }
    for (const path of ['/workspace.js', '/workspace.css']) {
      assert.equal((await request(path)).status, 200, path);
    }
    for (const path of ['/pm.js', '/app.js', '/workspace.js', '/workspace.css', '/api/projects', '/api/auth/login', '/mcp', '/projects/' + randomUUID()]) {
      assert.equal((await fetch(address + studio + path)).status, 404, path);
    }
    assert.equal((await fetch(address + workspace + '/login')).status, 404);
    assert.equal((await request('/.env')).status, 404);
    assert.equal((await fetch(address + '/api/auth/login')).status, 404);
    await api('/projects', { expected: 401 });
    let cookie = await login('owner');
    const other = await login('other');
    const tech = await login('tech');
    const editor = await login('editor');
    const create = { name: 'Store', repository: { repoId: repo.id, installation: repo.installation, branch: 'main' }, sources: [{ type: 'inline', title: 'Roadmap', text: repoPolicy }] };
    assert.equal((await request('/mcp')).status, 401);
    await api('/projects', { body: create, cookie, expected: 422 });
    await attach(other, { name: create.name, sources: create.sources }, 403);
    const inspection = await mcp(cookie, 'inspect_repository', { repository: repo.name });
    assert(inspection.paths.includes('openspec/specs/orders/spec.md'));
    assert(inspection.paths.includes('docs/robustness-acceptance.md'));
    assert(!inspection.paths.includes('RoleUnion/projects/previous/README.md'));
    assert.equal(inspection.legacyProjectCount, 1);
    const key = randomUUID();
    const creation = { name: create.name, sources: create.sources, requestId: key };
    const { projectId: id, feedbackUrl } = await attach(cookie, creation);
    assert.match(feedbackUrl, new RegExp(id));
    assert.equal((await attach(cookie, creation)).projectId, id);
    const connected = await mcp(cookie, 'inspect_repository', { repository: repo.name });
    assert.deepEqual(connected.existingProjects.map(project => project.projectId), [id]);
    assert.equal(state.pulls.length, 0);
    const path = '/projects/' + id;
    const get = () => api(path, { cookie });
    const act = (command, body, expected) => api(path + '/' + command, { cookie, body, expected });
    const initial = await get();
    assert.equal(initial.repo.name, repo.name);
    assert.equal(initial.sha, state.sha);
    await api(path, { cookie: other, expected: 404 });
    const invite = '/submit/' + id + '/' + initial.invite;
    await api(invite, { expected: 401 });
    const entry = await request(invite);
    assert.equal(entry.status, 302);
    const loginPage = '/login?next=' + encodeURIComponent(invite);
    assert.equal(entry.headers.get('location'), studio + loginPage);
    const loginHtml = await (await request(loginPage)).text();
    assert.match(loginHtml, /type="email"/);
    assert.doesNotMatch(loginHtml, /type="password"/);
    const disabledButtons = loginHtml.match(/<button\b[^>]*\bdisabled\b[^>]*>[\s\S]*?<\/button>/g) || [];
    assert(disabledButtons.some(button => button.includes('飞书')));
    assert(disabledButtons.some(button => button.includes('企业微信')));
    assert.doesNotMatch(loginHtml, /href="[^"]*\/api\/feedback\/(feishu|wecom)\/start/);
    assert((await request('/api/feedback/feishu/start?next=' + encodeURIComponent(invite))).status >= 400);
    assert(loginHtml.includes('data-return-path="' + studio + invite + '"'));
    assert.equal((await request('/login?next=//example.org')).status, 400);
    await api(invite, { cookie, expected: 401 });
    for (const invalid of ['1234567', 'x'.repeat(129)]) {
      const invalidPassword = await passwordRequest('participant@example.org', invalid);
      assert.equal(invalidPassword.status, 422);
      assert.equal(invalidPassword.headers.get('set-cookie'), null);
    }
    const participant = await emailLogin(' Participant@Example.org ');
    const invalidLogin = await passwordRequest('participant@example.org', 'different-password');
    assert.equal(invalidLogin.status, 401);
    assert.equal(invalidLogin.headers.get('set-cookie'), null);
    const newPasswords = ['first-test-password', 'second-test-password'];
    const competing = await Promise.all(newPasswords.map(password => passwordRequest('race@example.org', password, 'register')));
    assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
    for (const [index, response] of competing.entries()) {
      const again = await passwordRequest('RACE@example.org', newPasswords[index]);
      assert.equal(again.status, response.status === 200 ? 200 : 401);
    }
    await api('/projects', { cookie: participant, expected: 401 });
    assert.equal((await request(invite, { headers: { cookie: participant } })).status, 200);
    const feedback = (path, options) => api(path, { cookie: participant, ...options });
    await api(invite + '/conversations', { expected: 401 });
    assert.deepEqual(await feedback(invite + '/conversations'), []);
    assert.deepEqual(await feedback(invite), { name: 'Store', userId: 'password:participant@example.org', login: 'participant@example.org', latest: null, followups: [] });

    async function submit(text, followup = false) {
      const { id } = await feedback(invite + '/conversations', { body: { userId: 'password:participant@example.org' }, expected: 201 });
      const thread = invite + '/conversations/' + id;
      if (followup) {
        const before = state.opens;
        await feedback(thread + '/message', { body: { message: refundRequest } });
        assert.equal(state.opens, before + 1);
        const incomplete = await feedback(thread);
        assert.equal(incomplete.proposed.length, 0);
        assert.match(incomplete.messages.at(-1).text, /What should the CSV show/);
        await feedback(thread + '/confirm', { body: { proposalId: incomplete.proposalId }, expected: 409 });
      }
      const key = randomUUID();
      await feedback(thread + '/message', { body: { message: text }, key });
      await feedback(thread + '/message', { body: { message: text }, key });
      const conversation = await feedback(thread);
      assert.equal(conversation.messages.length, followup ? 4 : 2);
      if (followup) assert.deepEqual(conversation.proposed[0].acceptanceCriteria, [refundCriterion]);
      await feedback(thread + '/confirm', { body: { proposalId: randomUUID() }, expected: 409 });
      const confirmation = { proposalId: conversation.proposalId };
      await feedback(thread + '/confirm', { body: confirmation });
      await feedback(thread + '/confirm', { body: confirmation });
      assert.equal((await feedback(thread)).outcomes[0].problem, followup ? refundRequest : text);
      return id;
    }

    async function when(check, read = get) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const project = await read();
        if (check(project)) return project;
        await delay(20);
      }
      assert.fail('Timed out waiting for pipeline');
    }
    const a = await submit(refundAnswer, true);
    const pool = await when(p => p.needs[0]?.work.status === 'done');
    assert.equal(pool.needs[0].feedbackNumber, 'FB-0001');
    assert.deepEqual(await feedback(invite + '/conversations'), [{
      conversationId: a, submittedAt: pool.needs[0].submittedAt, problem: refundRequest, status: pool.needs[0].implementationStatus,
    }]);
    assert(pool.needs[0].opportunity && pool.needs[0].analysis);
    assert.equal(pool.opportunities[0].stage,'评估');
    assert.equal(pool.drafts.length,1);
    assert.deepEqual(pool.drafts[0].decisions,[]);
    assert.equal(pool.drafts[0].versions[0].review.risks,'Check permissions');
    assert.deepEqual(state.calls.slice(-3),['opportunity-advice','draft','prd-review']);
    assert.deepEqual((await mcp(cookie,'list_engineering_tasks',{project_id:id})).tasks,[]);
    const scopeFor = (o,selected) => ({opportunityId:o.id,revision:o.revision,selected});
    const decisionFor = d => ({draftId:d.id,versionId:d.versions.at(-1).id});
    const goal = { title: 'Faster reconciliation', days: 30, deadline: '2025-12-01',
      standards: [{ type: 'metric', name: 'Time', unit: 'minutes', operator: '<=', target: 10 }] };
    await act('save-goal', { ...goal, revision: pool.revision, standards: [] }, 422);
    await act('save-goal', { ...goal, revision: pool.revision });
    const waiting = await when(p => p.needs[0]?.work.status === 'done');
    assert.equal(waiting.needs[0].link.primary, waiting.goals[0].id);
    const link = async mode => act('link-goal', { mode, needId: waiting.needs[0].id,
      reason: 'Revisit finance', revision: (await get()).revision });
    await link('pool');
    await when(p => p.needs[0].opportunity && p.needs[0].work.status === 'done');
    await act('process', { needId: waiting.needs[0].id });
    const locked = await when(p => p.needs[0].work.status === 'done');
    assert.equal(locked.candidates.length, 0);
    assert.equal(locked.needs[0].link.mode, 'pool');
    await link('extract');
    const extracted = await when(p => p.candidates.length && p.needs[0].work.status === 'done');
    assert(extracted.drafts[0].versions.at(-1).stale);
    await act('prepare-draft',{opportunities:[scopeFor(extracted.opportunities[0])]},409);
    await act('suggest-revision',decisionFor(extracted.drafts[0]),409);
    await act('decide-draft',{...decisionFor(pool.drafts[0]),verdict:'accepted'},409);
    await link('auto');
    await when(p => p.needs[0].link?.primary && p.needs[0].work.status === 'done');
    assert.equal(waiting.needs[0].decisions[0].verdict, 'accepted');
    assert(waiting.needs[0].analysis);
    assert.equal(waiting.drafts.length,1);
    assert.equal(waiting.drafts[0].versions.at(-1).context.goals[0].goalId,waiting.goals[0].id);
    assert(extracted.needs[0].analysis);
    assert(state.calls.includes('select-files'));
    await attach(cookie, { projectId: id }, 409);
    const memberAction = (cookie, command, body, expected) => api(path + '/' + command, { cookie, body, expected });
    const workspaceFor = async cookie => (await api('/workspaces', { cookie })).find(w => w.id === 'owner');
    const manage = async (actor, command, body = {}, expected) => api('/workspace/' + command, {
      cookie: actor, body: { workspace_id: 'owner', revision: (await workspaceFor(cookie)).revision, ...body }, expected,
    });
    let viewer = await login('reader');
    const admin = await login('manager');
    for (const [login, role, actor] of [['tech', 'operator', tech], ['editor', 'editor', editor], ['reader', 'viewer', viewer], ['manager', 'admin', admin]]) {
      await manage(cookie, 'invite-member', { login, role });
      assert.equal((await workspaceFor(actor)).offered.id, role);
      await api(path, { cookie: actor, expected: 404 });
      await manage(actor, 'accept-invite');
    }
    await manage(other, 'accept-invite', {}, 404);
    await manage(cookie, 'invite-member', { login: 'other', role: 'owner' }, 422);
    const noRepo = { name: 'Feedback', goal: 'Collect feedback', workspaceId: 'owner' };
    await api('/projects', { body: noRepo, cookie: viewer, expected: 403 });
    const plain = await api('/projects', { body: noRepo, cookie, expected: 201 });
    const createInput = { workspace_id: 'owner', request_id: plain.id, confirmed: true, name: noRepo.name, goal: noRepo.goal };
    await mcp(viewer, 'create_project', createInput, 403);
    assert.equal((await mcp(cookie, 'read_project', { project_id: plain.id })).name, noRepo.name);
    assert((await mcp(viewer, 'list_projects', {})).projects.some(p => p.id === plain.id));
    await api('/projects/' + plain.id + '/delete-project', { cookie, body: { name: noRepo.name, revision: 0 } });
    await mcp(cookie, 'create_project', createInput, 409);
    const standalone = await mcp(cookie, 'create_project', { ...createInput, request_id: randomUUID() });
    await api('/projects/' + standalone.id + '/delete-project', { cookie, body: { name: noRepo.name, revision: 0 } });
    const readOnly = await api(path, { cookie: viewer });
    assert.equal(readOnly.role, 'viewer');
    assert.deepEqual(readOnly.permissions, ['project.read', 'member.read']);
    assert(!readOnly.invite && !readOnly.members && !readOnly.conversations && !readOnly.repo);
    for (const command of ['edit-project', 'refresh', 'decide-draft', 'delete-project', 'refresh-delivery']) {
      await memberAction(viewer, command, {}, 403);
    }
    await manage(viewer, 'invite-member', { login: 'other', role: 'viewer' }, 403);
    const settings = (actor, roles, expected) => manage(actor, 'set-role-permissions', { roles }, expected);
    const defaults = Object.fromEntries((await workspaceFor(cookie)).roles.filter(r => r.configurable.length).map(r => [r.id, r.configurable]));
    const reduced = { admin: [], editor: [], operator: [] };
    await settings(editor, reduced, 403);
    await settings(admin, reduced, 403);
    await settings(cookie, { ...reduced, viewer: ['project.write'] }, 422);
    await settings(cookie, { ...reduced, operator: ['project.create'] }, 422);
    await manage(admin, 'invite-member', { login: 'other', role: 'editor' });
    await settings(cookie, { ...defaults, admin: [] });
    await manage(other, 'accept-invite', {}, 410);
    await manage(admin, 'set-member-role', { id: 'reader', role: 'editor' }, 403);
    await manage(cookie, 'remove-member', { id: 'other' });
    await settings(cookie, reduced);
    await memberAction(editor, 'refresh', {}, 403);
    await memberAction(editor, 'decide-draft', {}, 403);
    await memberAction(tech, 'refresh-delivery', {}, 403);
    await attach(editor, { name: 'Blocked', sources: create.sources }, 403);
    await attach(editor, { projectId: id }, 403);
    await settings(cookie, defaults);
    assert.deepEqual((await api(path, { cookie: viewer })).permissions, readOnly.permissions);
    await memberAction(tech, 'refresh', {}, 403);
    const secondary = { title: 'Less rework', days: 30, deadline: '2025-12-01', revision: (await get()).revision,
      standards: [{ type: 'observation', name: 'CSV', expected: 'No manual corrections' }] };
    await memberAction(editor, 'save-goal', secondary, 403);
    await act('save-goal', secondary);
    await memberAction(tech, 'edit-project', create, 403);
    const edit = { name: 'Finance', sources: [{ ...create.sources[0], title: 'Finance priorities' }], revision: (await get()).revision };
    await memberAction(editor, 'edit-project', edit);
    await when(p => p.needs[0].work.status === 'done');
    assert.equal((await get()).name, 'Finance');
    assert.equal((await get()).sources[0].title, 'Finance priorities');
    await memberAction(editor, 'edit-project', edit, 409);
    await manage(editor, 'invite-member', { login: 'other', role: 'editor' }, 403);
    await attach(editor, { projectId: id }, 409);
    await attach(tech, { projectId: id }, 403);
    await act('process', { needId: waiting.needs[0].id });
    await when(project => project.candidates.length === 1 && project.needs[0].work.status === 'done');
    const { projectId: secondId } = await attach(editor, { workspaceId: 'editor', name: 'Second', sources: create.sources });
    assert.deepEqual(new Set((await api('/projects', { cookie: editor })).map(p => p.id)), new Set([id, secondId]));
    assert.equal((await api('/projects/' + secondId, { cookie: editor })).name, 'Second');
    await api('/projects/' + secondId, { cookie, expected: 404 });
    const secondAction = (command, body, expected, actor = editor) =>
      api('/projects/' + secondId + '/' + command, { cookie: actor, body, expected });
    await secondAction('disconnect-repository', { revision: 0, repository: repo.name }, 404, other);
    const secondBefore = await api('/projects/' + secondId, { cookie: editor });
    await secondAction('disconnect-repository', { revision: secondBefore.revision, repository: repo.name });
    assert.equal((await api('/projects/' + secondId, { cookie: editor })).repo, null);
    state.blocked = true;
    await attach(editor, { projectId: secondId }, 503);
    assert.equal((await api('/projects/' + secondId, { cookie: editor })).repo, null);
    state.blocked = false;
    await attach(editor, { projectId: secondId });
    const shared = await attach(editor, { name: 'Shared', sources: create.sources });
    const sharedPath = '/projects/' + shared.projectId;
    assert.equal((await api(sharedPath, { cookie: viewer })).role, 'viewer');
    assert.equal((await api(sharedPath, { cookie })).role, 'owner');
    await api(sharedPath + '/delete-project', { cookie: editor, body: { name: 'Shared', revision: 0 }, expected: 403 });
    await settings(cookie, reduced);
    await api(sharedPath + '/refresh', { cookie: editor, body: {}, expected: 403 });
    assert.equal((await api('/projects/' + secondId, { cookie: editor })).role, 'owner');
    await settings(cookie, defaults);
    await api(sharedPath + '/delete-project', { cookie, body: { name: 'Shared', revision: 0 } });
    await manage(cookie, 'remove-member', { id: 'tech' });
    await api(path, { cookie: tech, expected: 404 });
    await submit('Need net totals for reconciliation');
    const rejected = await submit('Need customer quote export');
    const uncertain = await submit('Need accessible controls');

    const project = await when(project => project.needs.length === 4 && project.needs.every(need => need.work.status === 'done'));
    assert.equal(project.needs.find(need => need.conversationId === rejected).decisions[0].verdict, 'rejected');
    const unclear = project.needs.find(need => need.conversationId === uncertain);
    assert.equal(unclear.decisions[0].verdict, 'review');
    await act('decide-fit', { needId: unclear.id, decisionId: unclear.decisions[0].id, verdict: 'rejected', reason: 'Requires discovery.' });
    const first = project.needs.find(need => need.conversationId === a);
    assert.deepEqual(first.acceptanceCriteria, [refundCriterion]);
    assert.equal(first.priorityScore, 16);
    assert.equal(first.implementationStatus, '待评审');
    assert.equal(project.needs.find(need => need.conversationId === rejected).implementationStatus, '已拒绝');
    assert.deepEqual(first.analysis.parts.map(part => part.kind), ['change', 'satisfied', 'verify']);
    assert.deepEqual(first.analysis.metrics.calls.map(c => [c.task, c.tier, c.model, c.effort]), [
      ['select-files', 'fast', 'deepseek-flash', 'off'], ['select-files', 'fast', 'deepseek-flash', 'off'],
      ['analyze', 'deep', 'qwen4-max', 'xhigh'],
    ]);
    assert.equal(first.analysis.metrics.totalTokens, 120);
    assert.equal(first.analysis.metrics.repositories[0].sha, first.analysis.sha);
    assert.equal(first.analysis.coverage.evidence, 2);
    assert.match(first.analysis.parts[0].references[0].excerpt, /gross_total/);

    assert.equal(first.link.related[0], project.goals[1].id);
    assert.equal(Object.values(project.peers).length, 1);
    assert.equal(project.opportunities.length, 1);
    const grouped = project.opportunities[0];
    assert.equal(grouped.members.length, 2);
    assert.equal(project.candidates.length, 1);
    assert.equal(project.drafts.length,1);
    assert.equal(project.drafts[0].versions.at(-1).context.parts.length,2);
    await act('draft',{},404);
    const split = { operation: 'move', id: grouped.id, source: grouped.members[1].id, destination: null,
      revision: grouped.revision, reason:'Separate scopes' };
    await memberAction(editor, 'opportunity', split, 403);
    await act('opportunity',split);
    const divided = await when(p => p.opportunities.length === 2 && p.needs.every(n=>n.work.status === 'done'));
    await act('process', {needId: divided.needs[1].id});
    const separated = await when(p => p.candidates.length === 2 && p.needs.every(n=>n.work.status === 'done'));
    await act('opportunity',split,409);
    const [one, two] = separated.opportunities;
    const propose = { operation:'propose', id:one.id, revision:one.revision, title:'Export refunds', benefit:'Reconcile', costRisk:'CSV changes', changes:['Refunds','Fees'] };
    await memberAction(viewer, 'opportunity', propose, 403);
    await memberAction(editor, 'opportunity', propose);
    await act('opportunity', propose, 409);
    const latest = async id => (await get()).opportunities.find(o=>o.id===id);
    const manual = (await latest(one.id)).solutions.find(s=>s.origin==='人工');
    await act('opportunity', { id:two.id, revision:two.revision, operation:'reuse', source:one.id, solutionId:manual.id });
    await act('opportunity', { id:one.id, revision:(await latest(one.id)).revision, operation:'advice' });
    assert.equal((await latest(one.id)).solutions.length,3);
    for (const {id} of separated.opportunities) {
      const o = await latest(id);
      const invest = {id,revision:o.revision,operation:'decide',stage:'投入',title:o.title,reason:'Finance reconciliation',revisit:'Check next month'};
      await act('opportunity',{...invest,selected:[manual.id+':0']},422);
      await memberAction(editor,'opportunity',invest,403);
      await act('prepare-draft',{opportunities:[scopeFor(o,[manual.id+':3'])]},409);
      assert.equal((await latest(id)).stage,'评估');
    }
    const [left, right] = separated.candidates;
    const part = right.parts[0].part;
    assert.equal(part.suggestedMerge, left.id);
    await act('regroup', { from: right.id, target: left.id, partId: part.id });
    assert.equal((await get()).candidates[0].parts.length, 2);
    assert.equal((await get()).drafts.length,2,'code grouping does not discard reviewed product proposals');
    await act('undo-group', {});
    assert.equal((await get()).candidates.length, 2);
    await act('regroup', { from: right.id, target: left.id, partId: part.id });
    const singleton = await act('regroup', { from: left.id, target: null, partId: part.id });
    assert.notEqual(singleton.id, left.id);
    await act('undo-group', {});

    const selection = async suffix => ({opportunities: await Promise.all([one,two].map(async o =>
      scopeFor(await latest(o.id),[manual.id+':'+suffix])))});
    await memberAction(viewer,'prepare-draft',await selection(1),403);
    state.reviewIssues = [
      { problem:'Missing fee details', recommendation:'List fees separately.\r\nKeep audit records.', options:[] },
      { problem:'Unclear export scope', recommendation:'Limit exports to finance.', options:['Finance only','All teams'] },
    ];
    const draft = await memberAction(editor,'prepare-draft',await selection(1));
    const joined = await get();
    assert.equal(joined.drafts.filter(d=>d.supersededBy===draft.id).length,2);
    await act('decide-draft',{...decisionFor(joined.drafts[0]),verdict:'accepted'},409);
    const proposal = joined.drafts.find(d => d.id === draft.id);
    const original = proposal.versions.at(-1);
    assert.deepEqual(original.review.blockers, state.reviewIssues.map(i => i.problem));
    assert.deepEqual(original.review.recommendations, [
      {recommendation:'List fees separately.\r\nKeep audit records.',decision:''},
      {recommendation:'Limit exports to finance.',decision:'请负责人选择：Finance only，或All teams。'},
    ]);
    assert.equal(original.review.scope.round,1);
    assert.deepEqual(original.review.scope.changes,['Fees']);
    assert.deepEqual(original.review.scope.open.map(i => i.id),['R1','R2']);
    state.reviewIssues = [{...state.reviewIssues[0],id:'R1'}];
    const targetDraft = decisionFor(proposal);
    await memberAction(viewer,'suggest-revision',targetDraft,403);
    await act('suggest-revision',decisionFor(joined.drafts[0]),409);
    const teamIssue = await act('ask-question', { ...targetDraft, question:'Include fees?', section:'general', kind:'blocking' });
    await act('suggest-revision',targetDraft,409);
    assert(!state.calls.includes('review-revision'));
    await act('answer-question',{...targetDraft,question_id:teamIssue.id,answer:'Show them separately.'});
    const beforeSuggestion = await get();
    const fees = {index:0,recommendation:'List fees separately.\nKeep audit records.',decision:'',answer:''};
    const selected = {index:1,...original.review.recommendations[1],answer:'All teams'};
    for (const selection of [undefined, [], [fees], [selected], [selected,selected], [fees,{...selected,index:2}],
      [fees,{...selected,index:'1'}], [fees,{...selected,recommendation:' '}], [fees,{...selected,decision:'x'.repeat(1501)}],
      [fees,{...selected,answer:undefined}], [fees,{...selected,answer:' '}], [fees,{...selected,answer:'x'.repeat(1501)}],
      [fees,{...selected,decision:'',answer:''}], [fees,{...selected,decision:'Other choices'}],
      [{...fees,custom:true,answer:'  '},selected], [fees,{...selected,custom:true}],
      [{...fees,recommendation:'Outdated advice'},selected], [{...fees,answer:'Unrelated instruction'},selected]]) {
      await act('suggest-revision',{...targetDraft,selection},422);
    }
    assert(!state.calls.includes('review-revision'));
    const suggestion = await memberAction(editor,'suggest-revision',{...targetDraft,selection:[selected,fees]});
    assert.equal(state.calls.filter(task=>task==='review-revision').length,1);
    assert.deepEqual(state.revisionInput.blockers,original.review.blockers);
    assert.deepEqual(state.revisionInput.recommendations,[{recommendation:fees.recommendation,decision:'',answer:''},
      {...original.review.recommendations[1],answer:selected.answer}]);
    assert.deepEqual(suggestion, { recommendations:[{recommendation:fees.recommendation,decision:''},{recommendation:selected.answer,decision:''}],
      sections:{...original.sections,scope:selected.answer} });
    const custom = {...fees,custom:true,answer:'Group fees by invoice.'};
    const customBatch = [selected,custom];
    const revised = await memberAction(editor,'suggest-revision',{...targetDraft,selection:customBatch});
    assert.equal(state.revisionInput.recommendations[0].answer,custom.answer);
    assert.equal(revised.sections.scope,custom.answer+' '+selected.answer);
    const afterSuggestion = await get();
    assert.equal(afterSuggestion.revision,beforeSuggestion.revision);
    assert.deepEqual(afterSuggestion.drafts,beforeSuggestion.drafts);
    await act('decide-draft',{...targetDraft,verdict:'accepted'},409);
    const revisionBody = { ...targetDraft, sections: { ...revised.sections, acceptance:'Unconfirmed edit' } };
    await act('edit-draft', { ...revisionBody, selection:[fees] },422);
    const edited = await memberAction(editor,'edit-draft', { ...revisionBody, selection:customBatch });
    assert.equal(state.calls.at(-1),'prd-review');
    assert.deepEqual(state.reviewInput.before,{scope:original.sections.scope});
    assert.deepEqual(state.reviewInput.boundary.decisions,state.revisionInput.boundary.decisions);
    assert.deepEqual(state.reviewInput.boundary.decisions,[
      {id:'R1',problem:'Missing fee details',answer:custom.answer},
      {id:'R2',problem:'Unclear export scope',answer:'All teams'},
    ]);
    assert.deepEqual(state.reviewInput.applied.map(i=>i.id),['R1','R2']);
    const changedDecision = {draftId:draft.id,versionId:edited.versionId,sections:suggestion.sections,
      selection:[{...custom,recommendation:custom.answer,answer:'Hide all fees.'}]};
    for (const command of ['suggest-revision','edit-draft']) await memberAction(editor,command,changedDecision,403);
    await act('suggest-revision',targetDraft,409);
    const repeated = await act('prepare-draft',await selection(1));
    assert.equal(state.reviewInput.boundary.scopeChanged,false);
    assert.deepEqual(state.draftInput.decisions,state.reviewInput.boundary.decisions);
    const current = (await get()).drafts.find(item => item.id === draft.id).versions.at(-1);
    assert.equal(current.review.scope.open[0].escalated,true);
    const arbitration = {draftId:draft.id,versionId:repeated.versionId,
      selection:[{index:0,...current.review.recommendations[0],answer:'Separate fees in each row.'}]};
    const overrides = [{id:'R2',answer:'Only finance'}];
    for (const command of ['suggest-revision','edit-draft']) {
      await memberAction(editor,command,{...arbitration,sections:suggestion.sections},403);
      await memberAction(editor,command,{draftId:draft.id,versionId:repeated.versionId,overrides,sections:suggestion.sections},403);
    }
    const resolvedDraft = await act('suggest-revision',{...arbitration,overrides});
    assert.equal(state.revisionInput.boundary.decisions.find(i=>i.id==='R2').answer,'Only finance');
    const settled = await act('edit-draft',{...arbitration,overrides,sections:resolvedDraft.sections});
    await act('suggest-revision',{draftId:draft.id,versionId:settled.versionId},409);
    delete state.reviewIssues;
    const regenerated = await act('prepare-draft',await selection(0));
    assert.equal(state.reviewInput.boundary.scopeChanged,true);
    assert.deepEqual(state.reviewInput.boundary.changes,['Refunds']);
    assert.deepEqual(state.draftInput.decisions,state.reviewInput.boundary.decisions);
    const versions = (await get()).drafts.find(item => item.id === draft.id).versions;
    assert.equal(versions.length,5);
    assert.equal(versions[1].sections.scope,revised.sections.scope);
    assert.equal(versions[1].review.scope.resolved,1);
    assert.equal(versions[1].review.scope.decisions.find(i=>i.id==='R2').answer,'All teams');
    assert.equal(versions[3].review.scope.decisions.find(i=>i.id==='R2').answer,'Only finance');
    assert.deepEqual(versions[3].review.recommendations,[]);
    for (const version of versions) {
      assert(version.sections.acceptance.includes(refundCriterion.scenario));
      assert(version.sections.acceptance.includes(refundCriterion.expectedResult));
      assert(version.sections.acceptance.includes('Need net totals for reconciliation'));
      assert(!version.sections.acceptance.includes('Unconfirmed'));
    }
    await act('decide-draft',{draftId:draft.id,versionId:edited.versionId,verdict:'accepted'},409);
    const review = { draftId: draft.id, versionId: regenerated.versionId };
    await memberAction(editor,'decide-draft',{...review,verdict:'accepted'},403);
    const question = { ...review, question: 'Include returns?', section: 'acceptance', kind: 'blocking' };
    await memberAction(viewer, 'ask-question', question, 403);
    const issue = await act('ask-question', question);
    await act('decide-draft', { ...review, verdict: 'accepted', reason: 'Ready.' }, 409);
    await act('answer-question', { ...review, question_id: issue.id, answer: 'Yes.' });
    await memberAction(editor, 'number-prd', review, 403);
    await memberAction(viewer, 'number-prd', review, 403);
    await act('number-prd', review, 409);
    const { requirement_number: number } = await act('decide-draft', { ...review, verdict: 'accepted', reason: 'Ready.' });
    assert.match(number, /^R-\d{4}-001$/);
    await act('number-prd', review, 409);
    await act('suggest-revision',review,409);
    const invested = await get();
    assert.equal(invested.drafts.find(d=>d.id===draft.id).allocation.code, number);
    assert.equal((await api(path,{cookie:viewer})).approved.find(d=>d.draftId===draft.id).requirement_number,number);
    for (const o of invested.opportunities) {
      assert.equal(o.stage,'投入');
      assert.deepEqual(o.history.at(-1).solutions[0].changes,['Refunds']);
      assert.equal(o.pending.length,0);
    }
    const tasks = (await mcp(cookie,'list_engineering_tasks',{project_id:id})).tasks;
    assert(tasks.some(t => t.kind==='implement' && t.prd_id===draft.id && t.version===regenerated.versionId && t.requirement_number===number));
    await mcp(other,'list_engineering_tasks',{project_id:id},404);
    assert.equal((await get()).needs.find(n => n.id === first.id).implementationStatus, '待开发');
    const statusUpdate = { needId: first.id, revision: (await get()).revision, status: '已上线', reason: 'Verified production', release: '' };
    await act('set-implementation', statusUpdate, 422);
    await memberAction(tech, 'set-implementation', statusUpdate, 404);
    await act('set-implementation', { ...statusUpdate, revision: 0, release: 'https://example.com/releases/1' }, 409);
    await act('set-implementation', { ...statusUpdate, release: 'https://example.com/releases/1' });
    assert.equal((await get()).needs.find(n => n.id === first.id).implementationStatus, '已上线');
    await act('set-implementation', { ...statusUpdate, revision: (await get()).revision, release: 'https://example.com/releases/1' });
    const combinedVersion = versions.at(-1);
    assert.equal(combinedVersion.context.opportunities.length,2);
    const history = (await get()).trace.items;
    const prdKey = 'prd:'+draft.id+':'+combinedVersion.id;
    for (const part of combinedVersion.context.parts)
      assert(history.find(row=>row.key==='need:'+part.needId).links.includes(prdKey));
    const lookup = (cookie,query) => api('/trace-search',{cookie,body:{workspace:'owner',query}});
    assert((await lookup(cookie, 'Finance FB-0001')).hits.some(hit => hit.key === 'need:' + pool.needs[0].id));
    assert((await lookup(cookie,combinedVersion.id)).hits.some(hit=>hit.key===prdKey));
    assert((await lookup(cookie,number)).hits.some(hit=>hit.key===prdKey));
    assert(combinedVersion.context.parts.every(p=>p.part.change==='Refunds'));
    await act('decide-draft',{...review,verdict:'accepted',reason:'Duplicate'},409);
    const pending = (await feedback(invite)).followups;
    assert.equal(pending.length, 1);
    assert.deepEqual(Object.keys(pending[0]).sort(), ['conversationId','criteria','id','problem']);
    assert.equal((await get()).followups.length, 1);
    assert.equal((await get()).followups[0].versions.length, 2);
    assert.equal((await get()).needs[1].implementationStatus, '待开发');
    await manage(cookie, 'invite-member', { login: 'tech', role: 'operator' });
    await manage(tech, 'accept-invite');
    const spec = { path: 'RoleUnion/specs/orders.md', content: '# Orders\n\n## 行为\n\nFinance can export.\n\n## 验收场景\n\nExports contain net totals.' };
    const takeover = await mcp(cookie, 'propose_takeover', { projectId: id, requestId: randomUUID(),
      confirmed: true, baseSha: state.sha, specifications: [spec], agents: '# Rules', transition: 'Adopt order specs', retireOpenSpec: true });
    assert.equal(takeover.state, 'open');
    assert(state.pullFiles.get(takeover.number).some(file => file.content === null && file.path === 'openspec/specs/orders/spec.md'));
    assert.equal((await mcp(tech, 'refresh_delivery', { projectId: id, requestId: randomUUID() })).mode, 'requirements');
    Object.assign(state.pulls[takeover.number - 1], { state: 'merged', mergeSha: 'c'.repeat(40) });
    assert.equal((await mcp(cookie, 'refresh_delivery', { projectId: id, requestId: randomUUID() })).mode, 'full');
    const version = await mcp(cookie, 'read_approved_prd', { project_id: id, prd_id: draft.id });
    assert.equal(version.requirement_number, number);
    assert.equal(version.versionId, regenerated.versionId);
    assert.deepEqual(version.goals.map(g => g.primary), [true, false]);
    assert.equal(version.rationale, versions.at(-1).rationale);
    const changeInput = { projectId: id, confirmed: true, baseSha: state.sha, draftId: draft.id,
      versionId: version.versionId, specifications: [spec], design: 'Use the net total at export.', tasks: ['Test order export'] };
    const change = await mcp(cookie, 'start_engineering_change', { ...changeInput, requestId: randomUUID() });
    assert.equal((await mcp(cookie, 'start_engineering_change', { ...changeInput, requestId: randomUUID() })).number, change.number);
    Object.assign(state.pulls[change.number - 1], { state: 'merged', mergeSha: 'd'.repeat(40), headSha: 'e'.repeat(40) });
    await mcp(cookie, 'refresh_delivery', { projectId: id, requestId: randomUUID() }, 422);
    const changeFile = state.pullFiles.get(change.number).find(file => file.path.endsWith('change.json'));
    const record = JSON.parse(changeFile.content);
    assert.equal(record.requirement_number, number);
    record.tasks[0].done = true;
    record.approvedAcceptanceEvidence = 'Order export regression suite';
    record.acceptance.forEach(item => { item.evidence = 'Order export regression test'; });
    changeFile.content = JSON.stringify(record);
    await mcp(cookie, 'refresh_delivery', { projectId: id, requestId: randomUUID() }, 409);
    state.verifiedHead = 'e'.repeat(40);
    changeFile.content = JSON.stringify({ ...record, requirement_number:'R-2501-999' });
    await mcp(cookie, 'refresh_delivery', { projectId: id, requestId: randomUUID() }, 409);
    changeFile.content = JSON.stringify(record);
    const delivery = await mcp(cookie, 'refresh_delivery', { projectId: id, requestId: randomUUID() });
    assert.equal(delivery.changes[0].pull.state, 'merged');
    assert(delivery.releases.some(release => release.needId === first.id));

    await act('prepare-draft',await selection(0),409);
    await link('pool');
    await when(p => p.needs[0].work.status === 'done');
    await link('auto');
    await when(p => p.needs[0].work.status === 'done');
    state.sha = 'b'.repeat(40);
    await act('refresh', {});
    await when(p => p.needs.every(n=>n.work.status === 'done'));
    assert.equal((await get()).planId, project.planId);
    assert.equal((await get()).drafts.length,3,'existing approvals cannot trigger another draft for the same feedback');
    await new Promise(resolve => server.close(resolve));
    await start();
    cookie = await login('owner');
    const restored = await get();
    const savedDraft = restored.drafts.find(d => d.id===draft.id);
    assert.equal(savedDraft.versions.length,5);
    assert.equal(savedDraft.decisions.at(-1).verdict, 'accepted');
    assert.equal(savedDraft.versions.at(-1).context.sha, 'a'.repeat(40));
    assert.deepEqual(savedDraft.versions.at(-1).review.scope.decisions,combinedVersion.review.scope.decisions);
    state.policy = repoPolicy + '\nNew roadmap.';
    state.blocked = true;
    await act('process', { needId: first.id });
    const failed = await when(project => project.needs.find(need => need.id === first.id).work.status === 'failed');
    assert.equal(failed.needs.find(need => need.id === first.id).decisions.at(-1).verdict, 'accepted');
    assert.match(failed.needs.find(need => need.id === first.id).work.error, /access revoked/);
    state.blocked = false;
    await act('process', { needId: first.id });
    await when(project => project.needs.find(need => need.id === first.id).analysis.sha === state.sha);
    await memberAction(await login('editor'), 'refresh', { sources: [{ type: 'repository', path: 'docs/roadmap.md' }] });
    assert.notEqual((await get()).planId, initial.planId);
    await when(p => p.needs.every(n => n.work.status === 'done'));
    assert(state.calls.includes('verify-rejection'));

    assert.equal((await passwordRequest('participant@example.org', 'different-password')).status, 401);
    let author = await emailLogin('participant@example.org');
    const visitor = await emailLogin('visitor@example.org');
    assert.deepEqual(await api(invite + '/conversations', { cookie: visitor }), []);
    const submissions = await api(invite + '/conversations', { cookie: author });
    assert(submissions.length > 1);
    assert.equal(submissions.at(-1).conversationId, a);
    assert.deepEqual(submissions.map(item => item.submittedAt), submissions.map(item => item.submittedAt).sort().reverse());
    const respond = invite + '/conversations/' + a + '/respond';
    const reply = { followupId: pending[0].id, result: '仍未解决', note: 'Manual corrections required' };
    assert.equal((await api(invite, { cookie: visitor })).followups.length, 0);
    await api(respond, { cookie: visitor, body: reply, expected: 404 });
    const responseKey = randomUUID();
    await api(respond, { cookie: author, body: reply, key: responseKey });
    await api(respond, { cookie: author, body: reply, key: responseKey });
    await api(respond, { cookie: author, body: reply, expected: 409 });
    assert.equal((await api(invite, { cookie: author })).followups.length, 0);
    viewer = await login('reader');
    const concern = (await get()).trace.alerts.find(a=>a.key==='visit:'+reply.followupId);
    assert(concern);
    assert((await lookup(cookie,reply.note)).total>0);
    assert.equal((await lookup(viewer,reply.note)).total,0);
    await memberAction(viewer,'trace-assess',{},403);
    const resolution = {id:concern.id,reason:'Contact support'};
    await memberAction(viewer,'trace-resolve',resolution,403);
    assert((await act('trace-assess',{})).suggestions.some(a=>a.id===concern.id));
    await act('trace-resolve',resolution);
    await act('trace-resolve',resolution,409);
    assert(!(await get()).trace.alerts.some(a=>a.id===concern.id));
    const target = (await get()).goals[0];
    const ref = { goalId: target.id, versionId: target.review.version.id };
    const metric = { ...ref, standardId: target.review.version.standards[0].id, value: 8, source: 'Team report',
      start: '2025-11-01', end: '2025-11-30', revision: (await get()).revision };
    await act('record-evidence', metric);
    await act('record-evidence', metric, 409);
    const overview = await get();
    assert(overview.goals[0].review.evidence[0].met);
    assert(overview.goals[0].review.events.includes('观察期结束'));
    assert(overview.goals[0].review.events.includes('指标与回访需交叉核对'));
    assert.equal(overview.goals[1].review.responses.length, 1);
    await act('assess-goal', { ...ref, revision: overview.revision });
    await act('review-goal', { ...ref, revision: (await get()).revision, decision: '继续投入', reason: 'Missing lines', next: 'Fix tax' });
    const reviewed = await get();
    assert.deepEqual(reviewed.goals[0].review.events, []);
    assert.match(reviewed.goals[0].reviews[0].analysis, /refund/);
    assert(reviewed.goals[1].review.events.length);
    const createKey = randomUUID();
    const conversations = invite + '/conversations';
    await api(conversations, { cookie: visitor, body: { userId: 'password:participant@example.org' }, expected: 409 });
    const startConversation = cookie => api(conversations, { cookie, body: {
      userId: cookie === author ? 'password:participant@example.org' : 'password:visitor@example.org',
    }, key: createKey, expected: 201 });
    const thread = conversations + '/' + (await startConversation(author)).id;
    assert.notEqual((await startConversation(visitor)).id, thread.split('/').at(-1));
    await api(thread, { cookie: visitor, expected: 404 });
    await api(thread + '/message', { cookie: visitor, body: { message: 'Hello' }, expected: 404 });
    await api(thread + '/confirm', { cookie: visitor, body: {}, expected: 404 });
    const send = (message, images = [], expected = 200) =>
      api(thread + '/message', { cookie: author, body: { message, images }, expected });
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WsAAAAASUVORK5CYII=';
    await send('Wrong format', ['data:image/png;base64,dGVzdA=='], 422);
    await send('Too many', Array(6).fill(png), 422);
    const opens = state.opens;
    await send('Remember the export page');
    for (let i = 0; i < 15; i++) await send('Follow-up ' + i);
    assert.equal(state.opens, opens);
    await new Promise(resolve => server.close(resolve));
    await start();
    author = await emailLogin('participant@example.org');
    cookie = await login('owner');
    assert.equal((await api(invite, { cookie: author })).latest, thread.split('/').at(-1));
    for (let i = 15; i < 32; i++) await send('Follow-up ' + i);
    await send('Export crashes and I need refund lines', Array(5).fill(png));
    assert.deepEqual(state.inspection.images, Array(5).fill(png));
    await send('One more', [png], 422);
    const mixed = await api(thread, { cookie: author });
    assert.deepEqual(mixed.proposed.map(item => item.kind), ['bug', 'request']);
    await api(thread + '/confirm', { cookie: author, body: { proposalId: mixed.proposalId } });
    const saved = await when(p => p.needs.some(n => n.problem === 'I need refund lines' && n.work.status === 'done'));
    const bug=saved.needs.find(n=>n.kind==='bug');
    assert.equal(bug.problem,'Export crashes');
    assert.equal(bug.flow.stage,'待确认');
    assert(!bug.opportunityId && !saved.bugs);
    const investigations = (await mcp(cookie,'list_engineering_tasks',{project_id:id})).tasks;
    assert(investigations.some(t=>t.kind==='reproduce' && t.feedback_id===bug.id));
    assert(!(await mcp(await login('reader'),'list_engineering_tasks',{project_id:id})).tasks.some(t=>t.kind==='reproduce'));
    assert.equal((await api(thread, { cookie: author })).outcomes[0].status, 'reported');
    const reader=await login('reader');
    const repairInput={feedback_ids:[bug.id],scope:'Restore export',basis:'Reproduced on export',restore:true,acceptance:'CSV downloads'};
    await memberAction(reader,'repair',repairInput,403);
    await act('repair',{...repairInput,restore:false},422);
    await act('repair',{...repairInput,feedback_ids:[bug.id,saved.needs.find(n=>n.kind==='request').id]},409);
    await act('feedback-assess',{item:bug.id});
    await act('feedback-classify',{item:bug.id,kind:'bug',severity:'严重',reason:'Production broken'});
    assert((await get()).trace.alerts.some(a=>a.key==='need:'+bug.id && a.title.includes('紧急')));
    const repair = await act('repair',repairInput);
    const refRepair = {draftId:repair.id,versionId:repair.versionId};
    await act('suggest-revision',refRepair,409);
    await act('repair',repairInput,409);
    await act('record-release',{...refRepair,url:'https://example.org/fix'},409);
    await act('decide-draft',{...refRepair,verdict:'accepted',reason:'Reproduced'});
    const readyRepair = await get();
    assert.equal(readyRepair.drafts.find(d=>d.id===refRepair.draftId).allocation,undefined);
    await act('number-prd',refRepair,409);
    assert.equal(readyRepair.needs.find(n=>n.id===bug.id).flow.stage,'修复中');
    assert(readyRepair.trace.items.some(i=>i.type==='修复单'&&i.links.includes('need:'+bug.id)));
    await act('record-release',{...refRepair,url:'https://example.org/fix'});
    await act('record-release',{...refRepair,url:'https://example.org/fix'},409);
    const survey=(await api(invite,{cookie:author})).followups.find(f=>f.release==='https://example.org/fix');
    assert.equal((await api(thread,{cookie:author})).outcomes[0].status,'待验证');
    await api(thread+'/respond',{cookie:author,body:{followupId:survey.id,result:'部分解决',note:'still slow'}});
    assert.equal((await api(thread,{cookie:author})).outcomes[0].status,'需重修');
    await act('record-release',{...refRepair,url:'https://example.org/fix2'});
    const retry=(await api(invite,{cookie:author})).followups.find(f=>f.release==='https://example.org/fix2');
    await api(thread+'/respond',{cookie:author,body:{followupId:retry.id,result:'已解决',note:'OK'}});
    assert.equal((await api(thread,{cookie:author})).outcomes[0].status,'已解决');
    await t.test('Studio reads Markdown and HTML alongside screenshots and persists only attachment observations and counts', async () => {
      const created = await api(conversations, { cookie: author, body: { userId: 'password:participant@example.org' }, expected: 201 });
      const chat = conversations + '/' + created.id;
      const upload = (documents, images = [], message = '', expected = 200) =>
        api(chat + '/message', { cookie: author, body: { message, images, documents }, expected });
      const file = (name, content) => ({ name, base64: Buffer.from(content).toString('base64') });
      const md = file('notes.MD', '# 退款对账');
      const html = file('page.html', '<body><style>body{color:red}</style><script>alert(1)</script>'
        + '<p><a href="https://example.org/private">导出 &amp; 检查</a></p><img src="private.png">'
        + '<table><tr><td>USD</td><td>15</td></tr></table><button>保存</button><button>取消</button></body>');
      const before = state.calls.length;
      for (const invalid of [
        file('file.txt', 'Text'), file('bad.md', [0xff]), file('binary.md', [0, 65]),
        file('empty.markdown', ' \n\t'), file('empty.htm', '<script>alert(1)</script>'),
        file('large.html', ' '.repeat(2 * 1024 * 1024) + '<p>Export</p>'), { name: 'file.md', base64: 'invalid!' },
      ]) await upload([invalid], [], '', 422);
      await upload([file('one.md', 'a'.repeat(30_000)), file('two.md', 'b'.repeat(30_001))], [], '', 422);
      await upload([md], Array(5).fill(png), '', 422);
      assert.equal(state.calls.length, before);

      await upload([md]);
      const note = { name: md.name, text: '# 退款对账' };
      assert.deepEqual(state.inspection, { message: '', documents: [note], images: [] });
      assert.deepEqual((await api(chat, { cookie: author })).proposed, []);
      assert.match((await upload([md], [], 'Quote attachment', 502)).error, /原话/);
      await upload([md, html], [png, png], 'Check export');
      assert.deepEqual(state.inspection, { message: 'Check export', images: [png, png],
        documents: [note, { name: html.name, text: '导出 & 检查\n\nUSD\n15\n\n保存\n取消' }] });
      await upload([md], [], '', 422);
      await upload([], [png], '', 422);

      const stored = new FileStorage(directory).getProject('discovery', id).conversations.find(c => c.id === created.id);
      assert.deepEqual(stored.messages.filter(m => m.role === 'user'), [
        { role: 'user', text: '', documentCount: 1, observations },
        { role: 'user', text: 'Check export', documentCount: 2, imageCount: 2, observations },
      ]);
      const serialized = JSON.stringify(stored);
      for (const raw of [md.name, html.name, md.base64, html.base64, note.text, '导出 & 检查', png]) assert(!serialized.includes(raw));
    });
    const release = { ...review, url: 'https://example.com/releases/2' };
    await memberAction(await login('reader'), 'record-release', release, 403);
    const released = await act('record-release', release);
    assert(!(await mcp(cookie,'list_engineering_tasks',{project_id:id})).tasks.some(t=>t.prd_id===draft.id));
    assert(released.count > 0);
    const releasedTrace = (await get()).trace.items;
    const publication = releasedTrace.find(r=>r.type==='发布' && r.detail===release.url);
    assert(publication.links.includes('prd:'+review.draftId+':'+review.versionId));
    assert.equal(publication.links.filter(key=>key.startsWith('visit:')).length,released.count);
    assert(releasedTrace.find(r=>r.key==='prd:'+review.draftId+':'+review.versionId).events.some(e=>e.title==='评审问答'));
    await act('record-release', release, 409);
    assert((await api(invite, { cookie: author })).followups.some(item => item.release === release.url));
    const deleting = await get();
    const confirmation = { name: deleting.name, revision: deleting.revision };
    await api(path + '/delete-project', { cookie: await login('editor'), body: confirmation, expected: 403 });
    await api(path + '/delete-project', { cookie: await login('tech'), body: confirmation, expected: 403 });
    await api(path + '/delete-project', { cookie: await login('other'), body: confirmation, expected: 404 });
    await act('delete-project', { ...confirmation, name: 'Wrong name' }, 422);
    await act('delete-project', { ...confirmation, revision: 0 }, 409);
    await act('delete-project', confirmation);
    await api(path, { cookie, expected: 404 });
    await api(invite, { cookie: author, expected: 404 });
    await api(thread, { cookie: author, expected: 404 });
    assert(!(await api('/projects', { cookie })).some(project => project.id === id));
    await new Promise(resolve => server.close(resolve));
    await start();
    cookie = await login('owner');
    await api(path, { cookie, expected: 404 });
    await t.test('without goals, only a new reporter reopens a deferred PRD and a rejection ends tracking', async () => {
      const author = await emailLogin('participant@example.org');
      const { id } = await api('/projects', { cookie, body:{ workspaceId:'owner', name:'Review refunds', goal:repoPolicy }, expected:201 });
      const path = '/projects/' + id;
      const read = () => api(path, { cookie });
      const invite = '/submit/' + id + '/' + (await read()).invite;
      const decide = (draft, verdict) => api(path + '/decide-draft', { cookie, body:{
        ...decisionFor(draft), verdict, reason:'Review scope',
      } });
      const submit = async (actor, message) => {
        const { userId } = await api(invite, {cookie:actor});
        const { id } = await api(invite + '/conversations', {cookie:actor,body:{userId},expected:201});
        const chat = invite + '/conversations/' + id;
        await api(chat + '/message', {cookie:actor,body:{message}});
        const { proposalId } = await api(chat, {cookie:actor});
        await api(chat + '/confirm', {cookie:actor,body:{proposalId}});
        return when(p => p.needs.every(n => n.work.status === 'done'), read);
      };
      const initial = await submit(author, 'Export refund lines for finance');
      assert.deepEqual(initial.goals, []);
      const first = initial.drafts[0];
      const opportunity = initial.opportunities[0].id;
      await decide(first, 'deferred');
      const beforeRepeat = state.calls.length;
      const repeat = await submit(author, 'I still need refund lines');
      assert.equal(repeat.opportunities.length, 1);
      assert.equal(repeat.opportunities[0].stage, '暂缓');
      assert.equal(repeat.drafts.length, 1);
      assert(!state.calls.slice(beforeRepeat).some(task => ['opportunity-advice','draft','prd-review'].includes(task)));
      const renewed = await submit(await emailLogin('visitor@example.org'), 'Please add refund lines');
      assert.deepEqual(state.calls.slice(-3), ['opportunity-advice','draft','prd-review']);
      assert.equal(renewed.opportunities.length, 1);
      assert.equal(renewed.opportunities[0].stage, '评估');
      assert.equal(renewed.drafts.length, 2);
      assert.deepEqual(renewed.drafts[0], repeat.drafts[0]);
      assert.equal(renewed.drafts[0].decisions[0].verdict, 'deferred');
      const next = renewed.drafts[1];
      assert.deepEqual(next.decisions, []);
      assert.equal(next.versions.length, 1);
      assert.equal(next.versions[0].context.parts.length, 3);
      assert.deepEqual(next.versions[0].context.opportunityIds, [opportunity]);
      assert.equal(next.versions[0].stale, false);
      assert.deepEqual((await mcp(cookie, 'list_engineering_tasks', {project_id:id})).tasks, []);
      await decide(next, 'rejected');
      const archived = await read();
      assert.equal(archived.opportunities[0].stage, '归档');
      assert.deepEqual(archived.opportunities[0].alerts, []);
      assert(archived.needs.every(n => n.implementationStatus === '已拒绝'));
      const beforeRefresh = state.calls.length;
      await api(path + '/refresh', {cookie,body:{sources:[{type:'inline',title:'Revised plan',text:repoPolicy + ' Retain export formats.'}]}});
      const refreshed = await read();
      assert.notEqual(refreshed.planId, archived.planId);
      assert.deepEqual(refreshed.needs, archived.needs);
      assert.equal(state.calls.length, beforeRefresh);
      const independent = await submit(author, 'We need another refund export');
      assert(!state.calls.slice(beforeRefresh).includes('match-goals'));
      assert.equal(independent.opportunities.length, 2);
      const original = independent.opportunities.find(o => o.id === opportunity);
      assert.deepEqual(original.history, archived.opportunities[0].history);
      assert.deepEqual(original.alerts, []);
      assert(!independent.trace.alerts.some(a => a.key === 'op:' + opportunity));
      assert.equal(independent.drafts.length, 3);
      assert.equal(independent.drafts[1].decisions.at(-1).verdict, 'rejected');
      const newVersion = independent.drafts[2].versions[0];
      assert.deepEqual(newVersion.context.parts.map(p => p.needId), [independent.needs.at(-1).id]);
      assert.notEqual(newVersion.context.opportunityIds[0], opportunity);
    });
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Feishu and WeCom sign in to the original feedback project with isolated identities', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-feedback-login-'));
  const storage = new FileStorage(directory);
  const id = randomUUID();
  const inviteId = randomUUID();
  const project = '/submit/' + id + '/' + inviteId;
  storage.saveProject('discovery', { id, workspace_id: 'discovery', name: 'Store', invite: inviteId,
    followups: [], conversations: [], needs: [], operations: {}, revision: 0 });

  const config = { feishu: { appId: 'cli-test', appSecret: 'feishu-secret' },
    wecom: { corpId: 'ww-test', agentId: '1000002', secret: 'wecom-secret' } };
  let challenge;
  const callbackPath = provider => '/api/feedback/' + provider + '/callback';
  const providers = createLoginProviders(config, async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin + url.pathname === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
      assert.equal(req.method, 'POST');
      const data = await req.json();
      assert.equal(data.grant_type, 'authorization_code');
      assert.equal(data.client_id, config.feishu.appId);
      assert.equal(data.client_secret, config.feishu.appSecret);
      assert.equal(data.redirect_uri, origin + studio + callbackPath('feishu'));
      assert.equal(data.code, 'verified-code');
      assert.equal(createHash('sha256').update(data.code_verifier).digest('base64url'), challenge);
      return Response.json({ code: 0, access_token: 'test-user-token', expires_in: 7200 });
    }
    if (url.origin + url.pathname === 'https://open.feishu.cn/open-apis/authen/v1/user_info') {
      assert.equal(req.headers.get('authorization'), 'Bearer test-user-token');
      return Response.json({ code: 0, data: { open_id: 'same-subject', name: 'same-subject', tenant_key: 'tenant' } });
    }
    if (url.origin + url.pathname === 'https://qyapi.weixin.qq.com/cgi-bin/gettoken') {
      assert.equal(url.searchParams.get('corpid'), config.wecom.corpId);
      assert.equal(url.searchParams.get('corpsecret'), config.wecom.secret);
      return Response.json({ errcode: 0, access_token: 'test-corp-token', expires_in: 7200 });
    }
    assert.equal(url.origin + url.pathname, 'https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo');
    assert.equal(url.searchParams.get('access_token'), 'test-corp-token');
    assert.equal(url.searchParams.get('code'), 'verified-code');
    return Response.json({ errcode: 0, userid: 'same-subject' });
  });
  const server = createRoleUnionServer({ origin, github: {}, storage, providers, sessionSecret: 'test session signing secret' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port + studio;
  const get = (path, cookie = '') => fetch(base + path, { redirect: 'manual', headers: { cookie } });
  const next = '?next=' + encodeURIComponent(project);
  const html = await (await get('/login' + next)).text();

  async function begin(provider) {
    const startPath = '/api/feedback/' + provider + '/start';
    assert(html.includes(startPath));
    const start = await get(startPath + next);
    assert.equal(start.status, 302);
    const url = new URL(start.headers.get('location'));
    assert.equal(url.searchParams.get('redirect_uri'), origin + studio + callbackPath(provider));
    if (provider === 'feishu') {
      assert.equal(url.origin + url.pathname, 'https://accounts.feishu.cn/open-apis/authen/v1/authorize');
      assert.equal(url.searchParams.get('client_id'), config.feishu.appId);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      challenge = url.searchParams.get('code_challenge');
    } else {
      assert.equal(url.origin + url.pathname, 'https://login.work.weixin.qq.com/wwlogin/sso/login');
      assert.equal(url.searchParams.get('appid'), config.wecom.corpId);
      assert.equal(url.searchParams.get('agentid'), config.wecom.agentId);
      assert.equal(url.searchParams.get('login_type'), 'CorpApp');
    }
    const state = url.searchParams.get('state');
    assert(state);
    return { callback: callbackPath(provider) + '?code=verified-code&state=' + encodeURIComponent(state),
      cookie: start.headers.getSetCookie()[0].split(';')[0] };
  }

  async function signIn(provider) {
    const { callback, cookie } = await begin(provider);
    const success = await get(callback, cookie);
    assert.equal(success.status, 303);
    assert.equal(success.headers.get('location'), studio + project);
    assert.equal((await get(callback, cookie)).status, 400);
    const session = success.headers.getSetCookie().find(value => value.startsWith('roleunion_feedback='));
    assert(session);
    return session.split(';')[0];
  }

  const invalid = await begin('feishu');
  assert.equal((await get(invalid.callback)).status, 400);
  assert.equal((await get(invalid.callback + 'invalid', invalid.cookie)).status, 400);
  const cancelled = await begin('wecom');
  const denied = await get(cancelled.callback.replace('code=verified-code', 'error=access_denied'), cancelled.cookie);
  assert.equal(denied.status, 303);
  const retry = new URL(denied.headers.get('location'), origin);
  assert.equal(retry.pathname, studio + '/login');
  assert.equal(retry.searchParams.get('next'), project);
  assert(!denied.headers.getSetCookie().some(value => value.startsWith('roleunion_feedback=')));
  assert.equal((await get(cancelled.callback, cancelled.cookie)).status, 400);

  const feishu = await signIn('feishu');
  const wecom = await signIn('wecom');
  const info = async cookie => {
    const response = await get('/api' + project, cookie);
    assert.equal(response.status, 200);
    return response.json();
  };
  const author = await info(feishu);
  assert.notEqual(author.userId, (await info(wecom)).userId);
  const conversations = '/api' + project + '/conversations';
  const create = await fetch(base + conversations, { method: 'POST',
    headers: { origin, cookie: feishu, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ userId: author.userId }) });
  assert.equal(create.status, 201);
  const thread = await create.json();
  assert.equal((await get(conversations + '/' + thread.id, wecom)).status, 404);
  assert.equal((await get('/api/projects', feishu)).status, 404);
  assert.equal((await fetch(base + '/api/feedback/logout', { method: 'POST', headers: { cookie: feishu, origin } })).status, 204);
  assert.equal((await get('/api' + project, feishu)).status, 401);
  assert.equal((await info(await signIn('feishu'))).latest, thread.id);
  assert.equal((await info(wecom)).latest, null);
});
