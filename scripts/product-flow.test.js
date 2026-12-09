import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FileStorage } from '../packages/storage/src/fileStorage.js';
import { createStudioAccounts } from '../apps/server/src/studioAccounts.js';
import { createRoleUnionServer } from '../apps/server/src/server.js';
import { createLoginProviders } from '../apps/server/src/loginProviders.js';
import { createModel } from '../apps/server/src/llmAccess.js';
import { HttpError } from '../apps/server/src/http.js';
import { investigate } from '../apps/server/src/interview.js';

const origin = 'http://localhost:8787';
const studio = '/apps/studio';
const repo = { id: 501, name: 'example/store', branch: 'main', installation: 77 };
const repoPolicy = 'We support finance reconciliation. Customer-facing quote export is out of scope.';
const code = 'export function exportOrders() {\n  return ["order_id", "gross_total"];\n}\nconst action = button("Export orders", exportOrders);';

test('interview grounding accepts the visible Lucide action label', async () => {
  const path = 'src/pm.js';
  const snapshot = {
    files: () => ({ paths: [path] }),
    read: () => "button(iconLabel('copy', '复制需求链接'), copyInvite);",
  };
  const model = (_task, _instructions, { excerpts }) => excerpts.length
    ? { reads: [], labels: ['copy', '复制需求链接', 'copyInvite'] }
    : { reads: [{ path, line: 1 }], labels: [] };
  assert.deepEqual(await investigate(model, snapshot, {}), ['复制需求链接']);
});
const changedFiles = ['src/orders.js', 'docs/roadmap.md'];
const draftSections = {
  title: 'Refund reconciliation', problem: 'Finance needs net totals.', userScenarios: 'Monthly reconciliation',
  currentBehavior: 'Order export contains gross totals.', desiredBehavior: 'Include refund lines.',
  scope: 'Finance export', acceptance: 'A refunded order includes the refund amount.', openQuestions: '',
};
const refundRequest = 'Finance exports orders monthly and needs refund lines.';
const refundAnswer = 'For a partially refunded order, the CSV must show the exact refund amount.';
const refundCriterion = {
  scenario: 'Export a partially refunded order to CSV.',
  expectedResult: 'The CSV shows the exact refund amount.',
};
const assessment = quote => ({
  impact: { level: 'team', description: 'Finance team', quote },
  frequency: { level: 'monthly', description: 'Every month', quote },
});

function fakeModel(state) {
  return createModel({ name: 'integration-model', apiKey: 'integration-only', fetchImpl: async (_url, request) => {
    const { messages } = JSON.parse(request.body);
    const { task, data } = JSON.parse(Array.isArray(messages[1].content) ? messages[1].content[0].text : messages[1].content);
    state.calls.push(task);
    let output;
    if (task === 'inspect-images') {
      assert(messages[1].content.slice(1).every(part => part.image_url.url.startsWith('data:image/png;base64,')));
      output = { observations: 'Export orders button shows an error.' };
    } else if (task === 'clarify') {
      const contract = JSON.parse(messages[0].content.split('\n').at(-1));
      assert.deepEqual(contract.required, ['memory', 'reply', 'needs']);
      assert.equal(contract.properties.needs.items.properties.quotes.type, 'array');
      assert(contract.properties.needs.items.required.includes('acceptanceCriteria'));
      assert.deepEqual(Object.keys(data).sort(), ['interfaceLabels', 'memory', 'messages']);
      if (state.calls.includes('investigate-interface')) assert.deepEqual(data.interfaceLabels, ['Export orders']);
      const user = data.messages.at(-1).text;
      output = user === refundRequest
        ? { reply: 'What should the CSV show for a partially refunded order?', needs: [] }
        : { reply: 'Please confirm the request and its acceptance criteria.', needs: [{
          kind: 'request', problem: user, context: 'Monthly reporting', outcome: 'Finish reporting',
          acceptanceCriteria: [{ scenario: 'Export orders for monthly reporting.', expectedResult: user }],
          quotes: [user], assessment: assessment(user),
        }] };
      output.memory = data.memory || user;
      assert(data.messages.length <= 5);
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
    } else if (task === 'investigate-interface') {
      if (data.excerpts.length) assert.deepEqual(data.excerpts.map(item => item.path), ['src/orders.js']);
      output = data.excerpts.length ? { reads: [], labels: ['Export orders', 'gross_total', 'Unobserved'] }
        : { reads: [{ path: 'src/orders.js', line: 1 }, { path: '.env', line: 1 }], labels: [] };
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
    } else if (task === 'draft') {
      assert(data.parts[0].planning.evidence.length);
      assert(data.unresolved.length);
      assert(data.parts.every(part => part.acceptanceCriteria.length));
      for (const part of data.parts.filter(part => part.problem === refundRequest)) {
        assert.deepEqual(part.acceptanceCriteria, [refundCriterion]);
      }
      const { acceptance, ...sections } = draftSections;
      output = { ...sections, acceptance: 'Unconfirmed replacement from the model' };
    } else {
      throw new Error('Unexpected model task ' + task);
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  } });
}

test('GitHub project, conversation clarification, planning gate, code evidence, grouping and PRD decisions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-test-'));
  const state = { sha: 'a'.repeat(40), calls: [], blocked: false, policy: repoPolicy };
  const accountId = name => createStudioAccounts(directory).id('google', name);
  const grants = new Map();
  const google = { authorizationUrl: state => 'https://accounts.google.com/?state=' + state,
    identify: async id => ({ id, login: id + '@example.test' }) };
  const git = {
    assertRead: async () => {}, assertWrite: async () => {},
    connect: (id, grant) => grants.set(id, grant), disconnect: id => grants.delete(id),
    connection: id => grants.get(id)?.login,
    syncGovernance: async (_repo, _projectId, files) => {
      if (state.governanceBlocked) throw new HttpError(503, 'Governance write access missing.');
      state.governanceFiles = files;
      return 'c'.repeat(40);
    },
    authorizationUrl: token => 'https://github.com/login/oauth/authorize?state=' + token,
    identify: async login => ({ login }),
    repositories: async user => ['tech', 'owner', 'editor'].includes(grants.get(user.id)?.login) ? [repo] : [],
    open: async (_repo, _branch, pinned) => {
      if (state.blocked) throw new HttpError(503, 'GitHub access revoked.');
      return {
        sha: pinned || state.sha,
        files: async () => ({ paths: changedFiles, truncated: false }),
        read: async path => ({ [changedFiles[0]]: code, [changedFiles[1]]: state.policy })[path],
      };
    },
  };
  const gitlabSha = 'f'.repeat(40);
  const gitlabAddress = 'git@gitlab.example.com:team/group/project.git';
  const gitlabWrites = [];
  const readable = new Set(['owner', 'editor'].map(accountId));
  const writable = new Set();
  const gitlab = {
    publicKey: async account => 'ssh-ed25519 public-key-for-' + account,
    repository(address, accountId) {
      assert.equal(address, gitlabAddress);
      return { type: 'gitlab', id: address, remote: address, name: 'team/group/project',
        webUrl: 'https://gitlab.example.com/team/group/project', accountId };
    },
    async assertRead(_repo, account) {
      if (!readable.has(account)) throw new HttpError(403, 'No SSH read access');
    },
    async assertWrite(_repo, account) {
      if (!writable.has(account)) throw new HttpError(403, 'No SSH write access');
    },
    async open(repository, _branch, _sha, account) {
      await this.assertRead(repository, account);
      return { sha: gitlabSha, branch: 'main', read: async () => repoPolicy };
    },
    async syncGovernance(repository, id, files, account, initialize) {
      await this.assertWrite(repository, account);
      gitlabWrites.push({ id, files, account, initialize });
      return 'e'.repeat(40);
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
    server = createRoleUnionServer({ origin, github: git, gitlab, google, deployKeys, model: fakeModel(state), storage: new FileStorage(directory),
      sessionSecret: 'a strong test secret of sufficient length' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    address = 'http://127.0.0.1:' + server.address().port;
  }
  function request(path, options) {
    return fetch(address + studio + path, { redirect: 'manual', ...options });
  }
  async function authorize(code, route, callback, returnPath, session = '') {
    const response = await request(route, { headers: { cookie: session } });
    assert.equal(response.status, 302);
    const state = new URL(response.headers.get('location')).searchParams.get('state');
    const oauthCookie = response.headers.get('set-cookie').split(';')[0];
    const result = await request(callback + '?state=' + state + '&code=' + code,
      { headers: { cookie: [session, oauthCookie].filter(Boolean).join('; ') } });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('location'), studio + returnPath);
    return result.headers.getSetCookie().find(item => item.startsWith('roleunion_session='))?.split(';')[0];
  }

  async function login(code) {
    const cookie = await authorize(code, '/api/auth/google/login', '/api/auth/google/callback', '/');
    await authorize(code, '/api/repositories/github/connect', '/api/auth/callback', '/', cookie);
    return cookie;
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

  try {
    await start();
    assert.match(await (await request('/')).text(), /RoleUnion/);
    assert.equal((await request('/.env')).status, 404);
    assert.equal((await fetch(address + '/api/auth/login')).status, 404);
    await api('/projects', { expected: 401 });
    const passwordStart = await request('/api/auth/email/register', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.test',
        password: 'a-valid-password', confirmPassword: 'a-valid-password' }) });
    assert.equal(passwordStart.status, 200);
    const passwordCookie = passwordStart.headers.getSetCookie()[0].split(';')[0];
    await api('/repositories/github/connect', { expected: 401 });
    const googleOnly = await authorize('owner', '/api/auth/google/login', '/api/auth/google/callback', '/');
    assert.deepEqual(await api('/session', { cookie: googleOnly }),
      { id: accountId('owner'), login: 'owner@example.test', githubEnabled: true, githubLogin: null });
    const passwordAccount = await api('/session', { cookie: passwordCookie });
    assert.equal(passwordAccount.login, 'owner@example.test');
    assert.notEqual(passwordAccount.id, accountId('owner'));
    await authorize('github-only', '/api/repositories/github/connect', '/api/auth/callback', '/', passwordCookie);
    const linked = await api('/session', { cookie: passwordCookie });
    assert.equal(linked.id, passwordAccount.id);
    assert.equal(linked.githubLogin, 'github-only');
    assert.deepEqual(await api('/repositories', { cookie: googleOnly }), []);
    let cookie = await login('owner');
    assert.equal((await api('/session', { cookie })).id, accountId('owner'));
    assert.equal((await api('/session', { cookie })).githubLogin, 'owner');
    const other = await login('other');
    const tech = await login('tech');
    const editor = await login('editor');
    const create = { name: 'Store', repository: { repoId: repo.id, installation: repo.installation, branch: 'main' }, sources: [{ type: 'inline', title: 'Roadmap', text: repoPolicy }] };
    await api('/projects', { body: create, cookie: other, expected: 403 });
    await api('/projects', { body: { name: 'Missing repository', sources: create.sources }, cookie, expected: 422 });
    const failedKey = randomUUID();
    state.governanceBlocked = true;
    await api('/projects', { body: create, cookie, key: failedKey, expected: 503 });
    assert.equal((await api('/projects', { cookie })).length, 0);
    state.governanceBlocked = false;
    const key = randomUUID();
    const { id } = await api('/projects', { body: create, cookie, key });
    assert.equal((await api('/projects', { body: create, cookie, key })).id, id);
    const path = '/projects/' + id;
    const get = () => api(path, { cookie });
    const act = (command, body, expected) => api(path + '/' + command, { cookie, body, expected });
    const initial = await get();
    assert.equal(initial.repo.name, repo.name);
    assert.equal(initial.sha, state.sha);
    assert.equal(initial.governance.status, 'synced');
    assert.match(state.governanceFiles.find(file => file.path === 'plans/' + initial.planId + '/plan.md').content, /finance reconciliation/);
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
    assert.deepEqual(await feedback(invite), { name: 'Store', userId: 'password:participant@example.org', login: 'participant@example.org', latest: null });

    async function submit(text, followup = false) {
      const { id } = await feedback(invite + '/conversations', { body: { userId: 'password:participant@example.org' }, expected: 201 });
      const thread = invite + '/conversations/' + id;
      if (followup) {
        await feedback(thread + '/message', { body: { message: refundRequest } });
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

    async function when(check) {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const project = await get();
        if (check(project)) return project;
        await delay(20);
      }
      assert.fail('Timed out waiting for pipeline');
    }
    const a = await submit(refundAnswer, true);
    const waiting = await when(p => p.needs[0]?.work.status === 'done');
    assert.equal(waiting.needs[0].decisions[0].verdict, 'accepted');
    assert(waiting.needs[0].analysis);
    assert(state.calls.includes('select-files'));
    const connect = { repoId: repo.id, installation: repo.installation, branch: 'main' };
    await act('connect-repository', connect, 409);
    await act('invite-member', { accountId: accountId('tech'), role: 'connector' });
    await act('invite-member', { accountId: accountId('editor'), role: 'editor' });
    assert.match(await (await request('/')).text(), /data-gitlab-ssh-enabled="true"/);
    assert.doesNotMatch(await (await request('/login')).text(), /GitLab|GitHub/);
    await api('/gitlab/ssh-key', { body: {}, expected: 401 });
    assert.notEqual((await api('/gitlab/ssh-key', { cookie, body: {} })).publicKey,
      (await api('/gitlab/ssh-key', { cookie: editor, body: {} })).publicKey);
    const gitlabCreate = { name: 'GitLab project', repository: { sshUrl: gitlabAddress, branch: 'main' },
      sources: [{ type: 'repository', path: 'README.md' }] };
    await api('/projects', { cookie, body: gitlabCreate, expected: 403 });
    assert.deepEqual(gitlabWrites, []);
    writable.add(accountId('owner'));
    const { id: gitlabId } = await api('/projects', { cookie, body: gitlabCreate });
    const gitlabPath = '/projects/' + gitlabId;
    await authorize('owner', '/api/auth/google/login?project=' + gitlabId, '/api/auth/google/callback', gitlabPath);
    assert.equal(gitlabWrites[0].account, accountId('owner'));
    assert.equal(gitlabWrites[0].initialize, true);
    const gitlabView = await api(gitlabPath, { cookie });
    assert.equal(gitlabView.repo.webUrl, 'https://gitlab.example.com/team/group/project');
    assert.equal(gitlabView.sha, gitlabSha);
    assert.equal(gitlabView.plans[0].sources[0].text, repoPolicy);
    await api(gitlabPath + '/invite-member', { cookie, body: { accountId: accountId('editor'), role: 'editor' } });
    await api(gitlabPath + '/accept-invite', { cookie: editor, body: {} });
    assert.equal((await api(gitlabPath, { cookie: editor })).role, 'editor');
    await api(gitlabPath + '/sync-governance', { cookie: editor, body: {}, expected: 403 });
    writable.add(accountId('editor'));
    await api(gitlabPath + '/sync-governance', { cookie: editor, body: {} });
    assert.equal(gitlabWrites.at(-1).account, accountId('editor'));
    readable.delete(accountId('editor'));
    await api(gitlabPath, { cookie: editor, expected: 403 });
    assert(!(await api('/projects', { cookie: editor })).some(project => project.id === gitlabId));
    const memberAction = (cookie, command, body, expected) => api(path + '/' + command, { cookie, body, expected });
    assert.equal((await api(path, { cookie: tech })).offeredRole, 'connector');
    await memberAction(tech, 'connect-repository', connect, 403);
    await memberAction(other, 'accept-invite', {}, 404);
    await memberAction(tech, 'accept-invite', {});
    await memberAction(editor, 'accept-invite', {});
    assert.deepEqual(Object.keys(await api(path, { cookie: tech })).sort(), ['id','name','repo','branch','sha','role','governance'].sort());
    await memberAction(tech, 'refresh', {}, 403);
    await memberAction(tech, 'edit-project', create, 403);
    const edit = { name: 'Finance', sources: [{ ...create.sources[0], title: 'Finance priorities' }], revision: (await get()).revision };
    await memberAction(editor, 'edit-project', edit);
    await when(p => p.needs[0].work.status === 'done');
    assert.equal((await get()).name, 'Finance');
    assert.equal((await get()).sources[0].title, 'Finance priorities');
    await memberAction(editor, 'edit-project', edit, 409);
    await memberAction(editor, 'invite-member', { accountId: accountId('other'), role: 'editor' }, 403);
    await memberAction(editor, 'connect-repository', connect, 403);
    await memberAction(tech, 'connect-repository', { ...connect, repoId: 999 }, 409);
    await memberAction(tech, 'connect-repository', connect, 409);
    await when(project => project.candidates.length === 1);
    const second = await api('/projects', { body: { ...create, name: 'Second' }, cookie: editor });
    assert.deepEqual(new Set((await api('/projects', { cookie: editor })).map(p => p.id)), new Set([id, second.id]));
    assert.equal((await api('/projects/' + second.id, { cookie: editor })).name, 'Second');
    await api('/projects/' + second.id, { cookie, expected: 404 });
    const secondAction = (command, body, expected, actor = editor) =>
      api('/projects/' + second.id + '/' + command, { cookie: actor, body, expected });
    await secondAction('disconnect-repository', { revision: 0, repository: repo.name }, 404, other);
    const secondBefore = await api('/projects/' + second.id, { cookie: editor });
    await secondAction('disconnect-repository', { revision: secondBefore.revision, repository: repo.name });
    assert.equal((await api('/projects/' + second.id, { cookie: editor })).repo, null);
    state.governanceBlocked = true;
    await secondAction('connect-repository', connect, 503);
    assert.equal((await api('/projects/' + second.id, { cookie: editor })).repo, null);
    state.governanceBlocked = false;
    await secondAction('connect-repository', connect);
    await act('remove-member', { id: accountId('tech') });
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
    assert.match(first.analysis.parts[0].references[0].excerpt, /gross_total/);

    const [left, right] = project.candidates;
    const part = right.parts[0].part;
    assert.equal(part.suggestedMerge, left.id);
    const discarded = await act('draft', { candidates: [right.id] });
    await act('regroup', { from: right.id, target: left.id, partId: part.id });
    assert.equal((await get()).candidates[0].parts.length, 2);
    assert(!(await get()).drafts.some(d => d.id === discarded.id));
    await act('undo-group', {});
    assert.equal((await get()).candidates.length, 2);
    await act('regroup', { from: right.id, target: left.id, partId: part.id });
    const singleton = await act('regroup', { from: left.id, target: null, partId: part.id });
    assert.notEqual(singleton.id, left.id);
    await act('undo-group', {});

    const draft = await memberAction(editor, 'draft', { candidates: [left.id] });
    const edited = await act('edit-draft', { draftId: draft.id, versionId: draft.versionId,
      sections: { ...draftSections, scope: 'Refund lines only' } });
    await act('decide-draft', { draftId: draft.id, versionId: edited.versionId, verdict: 'returned', reason: 'Clarify scope.' });
    const regenerated = await act('draft', { draftId: draft.id, candidates: [left.id] });
    const versions = (await get()).drafts.find(item => item.id === draft.id).versions;
    for (const version of [versions[0], versions.at(-1)]) {
      assert.equal(version.sections.acceptance,
        '### ' + refundRequest + '\n- 场景：' + refundCriterion.scenario + '\n  预期结果：' + refundCriterion.expectedResult +
        '\n\n### Need net totals for reconciliation\n- 场景：Export orders for monthly reporting.\n  预期结果：Need net totals for reconciliation');
    }
    await act('decide-draft', { draftId: draft.id, versionId: regenerated.versionId, verdict: 'accepted', reason: 'Ready.' });
    assert.equal((await get()).needs.find(n => n.id === first.id).implementationStatus, '待开发');
    const statusUpdate = { needId: first.id, revision: (await get()).revision, status: '已上线', reason: 'Verified production', release: '' };
    await act('set-implementation', statusUpdate, 422);
    await memberAction(tech, 'set-implementation', statusUpdate, 404);
    await act('set-implementation', { ...statusUpdate, revision: 0, release: 'https://example.com/releases/1' }, 409);
    await act('set-implementation', { ...statusUpdate, release: 'https://example.com/releases/1' });
    assert.equal((await get()).needs.find(n => n.id === first.id).implementationStatus, '已上线');
    await when(p => p.governance.status === 'synced');
    await act('invite-member', { accountId: accountId('tech'), role: 'connector' });
    await memberAction(tech, 'accept-invite', {});
    state.governanceBlocked = true;
    await memberAction(tech, 'enable-governance', connect);
    await when(p => p.governance.status === 'failed');
    state.governanceBlocked = false;
    await act('sync-governance', {});
    await when(p => p.governance.status === 'synced');
    const governanceIndex = JSON.parse(state.governanceFiles.find(f => f.path === 'index.json').content);
    assert.equal(governanceIndex.requirements.find(n => n.id === first.id).status, '已上线');
    assert(state.governanceFiles.some(f => f.path === 'prds/' + draft.id + '/record.json'));
    assert(state.governanceFiles.some(f => f.path === 'prds/' + draft.id + '/versions/' + regenerated.versionId + '.md'));
    const outdated = await act('draft', { candidates: [left.id] });
    state.sha = 'b'.repeat(40);
    await act('refresh', {});
    assert.equal((await get()).planId, project.planId);
    await act('decide-draft', { draftId: outdated.id, versionId: outdated.versionId, verdict: 'accepted', reason: 'Wrong commit.' }, 409);

    await new Promise(resolve => server.close(resolve));
    await start();
    cookie = await login('owner');
    const restored = await get();
    assert.equal(restored.drafts[0].versions.length, 3);
    assert.equal(restored.drafts[0].decisions.at(-1).verdict, 'accepted');
    assert.equal(restored.drafts[0].versions[2].context.sha, 'a'.repeat(40));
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
    await send('Remember the export page');
    for (let i = 0; i < 15; i++) await send('Follow-up ' + i);
    await new Promise(resolve => server.close(resolve));
    await start();
    author = await emailLogin('participant@example.org');
    cookie = await login('owner');
    assert.equal((await api(invite, { cookie: author })).latest, thread.split('/').at(-1));
    for (let i = 15; i < 32; i++) await send('Follow-up ' + i);
    await send('Export crashes and I need refund lines', Array(5).fill(png));
    await send('One more', [png], 422);
    const mixed = await api(thread, { cookie: author });
    assert.deepEqual(mixed.proposed.map(item => item.kind), ['bug', 'request']);
    await api(thread + '/confirm', { cookie: author, body: { proposalId: mixed.proposalId } });
    const saved = await when(p => p.needs.some(n => n.problem === 'I need refund lines' && n.work.status === 'done'));
    assert.equal(saved.bugs[0].problem, 'Export crashes');
    assert(!saved.needs.some(n => n.kind === 'bug'));
    assert.equal((await api(thread, { cookie: author })).outcomes[0].status, 'reported');
    const deleting = await when(p => p.governance.status === 'synced');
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
  storage.saveProject('studio', { id, workspace_id: 'studio', name: 'Store', invite: inviteId,
    conversations: [], needs: [], operations: {}, revision: 0 });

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
  assert.equal((await get('/api/projects', feishu)).status, 401);
  assert.equal((await fetch(base + '/api/feedback/logout', { method: 'POST', headers: { cookie: feishu, origin } })).status, 204);
  assert.equal((await get('/api' + project, feishu)).status, 401);
  assert.equal((await info(await signIn('feishu'))).latest, thread.id);
  assert.equal((await info(wecom)).latest, null);
});
