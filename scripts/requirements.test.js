import assert from 'node:assert/strict';
import test from 'node:test';
import { priorityScore, assessmentSchema, implementationStatus, removeUnreviewedDrafts } from '../apps/server/src/requirements.js';
import { writeGovernance, governanceFiles } from '../apps/server/src/governance.js';
import { createGitHub, usableSource } from '../apps/server/src/github.js';
import { createGitLabSsh } from '../apps/server/src/gitlab.js';
import { createGoogle } from '../apps/server/src/google.js';
import { createProjects } from '../apps/server/src/projects.js';
import { FileStorage } from '../packages/storage/src/fileStorage.js';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

test('priority is deterministic, bounded and rejects ungrounded or invalid dimensions', () => {
  assert.equal(priorityScore(undefined), null);
  const value = (impact, frequency) => ({ impact: { level: impact, description: '范围', quote: '整个组织' }, frequency: { level: frequency, description: '频率', quote: '每天多次' } });
  assert.equal(priorityScore(value('individual', 'rare')), 4);
  assert.equal(priorityScore(value('ecosystem', 'continuous')), 100);
  assert.equal(priorityScore(value('teams', 'weekly')), 36);
  assert.throws(() => assessmentSchema.parse(value('unknown', 'daily')));
  assert.throws(() => assessmentSchema.parse({ ...value('team', 'daily'), frequency: {} }));
});

test('cleanup removes affected unreviewed versions and preserves reviewed and unrelated history', () => {
  const version = (id, candidate) => ({ id, context: { candidateIds: [candidate] } });
  const project = { drafts: [
    { id: 'mixed', versions: [version('reviewed', 'a'), version('unreviewed', 'a')], decisions: [{ versionId: 'reviewed' }] },
    { id: 'remove', versions: [version('pending', 'b')], decisions: [] },
    { id: 'keep', versions: [version('other', 'c')], decisions: [] },
  ] };
  removeUnreviewedDrafts(project, ['a', 'b']);
  assert.deepEqual(project.drafts.map(d => d.id), ['mixed', 'keep']);
  assert.deepEqual(project.drafts[0].versions.map(v => v.id), ['reviewed']);
});

test('implementation requires current reviewed scope and a release stays distinct from acceptance', () => {
  const need = { assessment: { impact: { level: 'team', description: 'Team', quote: 'Team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } }, decisions: [{ id: 'fit', planId: 'plan', verdict: 'accepted' }],
    analysis: { sha: 'code', decisionId: 'fit', parts: [{ id: 'part', kind: 'change' }] } };
  const project = { sha: 'code', planId: 'plan', grouping: { part: 'candidate' }, drafts: [{
    versions: [{ id: 'v', context: { sha: 'code', planId: 'plan', parts: [{ id: 'part', candidateId: 'candidate' }] } }],
    decisions: [{ versionId: 'v', verdict: 'accepted', at: '2026-11-29' }],
  }] };
  assert.equal(implementationStatus(project, need), '待开发');
  project.grouping.part = 'merged';
  assert.equal(implementationStatus(project, need), '待评审');
  need.implementation = { status: '已上线' };
  assert.equal(implementationStatus(project, need), '已上线');
});

test('governance resolves the current default branch and only replaces the project subtree', async () => {
  let trees = [];
  let update;
  let defaultBranch = 'trunk';
  const refs = [];
  const repo = { id: 1, name: 'team/repo', branch: 'stale-default' };
  const client = { rest: { repos: {
    get: async () => ({ data: { id: 1, default_branch: defaultBranch } }),
  }, git: {
    getRef: async input => { refs.push(input.ref); return { data: { object: { sha: 'head' } } }; },
    getCommit: async () => ({ data: { tree: { sha: 'base' } } }),
    createTree: async input => { trees.push(input); return { data: { sha: 'tree' + trees.length } }; },
    createCommit: async input => { assert.deepEqual(input.parents, ['head']); return { data: { sha: 'commit' } }; },
    updateRef: async input => { update = input; },
  } } };
  assert.equal(await writeGovernance(client, repo, 'project', [{ path: 'index.json', content: '{}' }]), 'commit');
  assert.equal(trees[0].base_tree, undefined);
  assert.equal(trees[1].base_tree, 'base');
  assert.deepEqual(trees[1].tree, [{ path: 'RoleUnion/projects/project', mode: '040000', type: 'tree', sha: 'tree1' }]);
  assert.equal(update.ref, 'heads/trunk');
  assert.equal(update.force, false);
  defaultBranch = 'release/stable';
  await writeGovernance(client, repo, 'project', [{ path: 'index.json', content: '{}' }]);
  assert.deepEqual(refs, ['heads/trunk', 'heads/release/stable']);
  assert.equal(update.ref, 'heads/release/stable');
});

test('default-branch conflicts and protection failures propagate without creating another branch', async () => {
  const repo = { id: 1, name: 'team/repo' };
  for (const status of [403, 409, 422]) {
    let updates = 0;
    const failure = Object.assign(new Error('Default branch rejected update'), { status });
    const client = { rest: { repos: { get: async () => ({ data: { id: 1, default_branch: 'main' } }) }, git: {
      getRef: async input => { assert.equal(input.ref, 'heads/main'); return { data: { object: { sha: 'head' } } }; },
      getCommit: async () => ({ data: { tree: { sha: 'base' } } }),
      createTree: async () => ({ data: { sha: 'changed' } }),
      createCommit: async () => ({ data: { sha: 'commit' } }),
      updateRef: async input => { updates++; assert.equal(input.force, false); throw failure; },
    } } };
    await assert.rejects(writeGovernance(client, repo, 'project', []), error => error === failure);
    assert.equal(updates, 1);
  }
  for (const data of [{ id: 2, default_branch: 'main' }, { id: 1, default_branch: '' }]) {
    const client = { rest: { repos: { get: async () => ({ data }) } } };
    await assert.rejects(writeGovernance(client, repo, 'project', []), error => [409, 422].includes(error.status));
  }
});

test('unchanged default-branch documents do not create a commit', async () => {
  const client = { rest: { repos: { get: async () => ({ data: { id: 1, default_branch: 'main' } }) }, git: {
    getRef: async () => ({ data: { object: { sha: 'head' } } }),
    getCommit: async () => ({ data: { tree: { sha: 'same-tree' } } }),
    createTree: async () => ({ data: { sha: 'same-tree' } }),
  } } };
  assert.equal(await writeGovernance(client, { id: 1, name: 'team/repo' }, 'project', []), 'head');
});

test('generated product documents cannot become code-analysis evidence', () => {
  const file = path => ({ path, type: 'blob', mode: '100644', size: 100 });
  assert.equal(usableSource(file('RoleUnion/projects/project/prds/draft/versions/v1.md')), false);
  assert.equal(usableSource(file('RoleUnion/projects/project/plans/plan/plan.md')), false);
  assert.equal(usableSource(file('src/app.js')), true);
  assert.equal(usableSource(file('docs/architecture.md')), true);
});

test('reauthorization during an in-flight failed sync uses the new installation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-governance-'));
  const storage = new FileStorage(directory);
  const projectId = randomUUID();
  const repo = { id: 123, name: 'team/product', installation: 1 };
  const calls = [];
  let rejectFirst;
  const first = new Promise((_, reject) => { rejectFirst = reject; });
  const github = {
    repositories: async () => [{ ...repo, installation: 2 }],
    syncGovernance: async target => {
      calls.push(target.installation);
      if (calls.length === 1) return first;
      assert.equal(storage.getProject('studio', projectId).governance.status, 'queued');
      return 'new-commit';
    },
  };
  storage.saveProject('studio', { id: projectId, workspace_id: 'studio', owner: 'owner', name: 'Project',
    repo, branch: 'main', sha: 'code', revision: 0, operations: {}, plans: [], needs: [], drafts: [], grouping: {},
    governance: { repo, status: 'failed' } });
  const projects = createProjects({ github, storage });
  try {
    await projects.action({ id: 'owner' }, projectId, 'sync-governance', {}, randomUUID());
    assert.deepEqual(calls, [1]);
    await projects.action({ id: 'owner' }, projectId, 'enable-governance', { repoId: 123, installation: 2 }, randomUUID());
    rejectFirst(new Error('Old installation revoked'));
    for (let i = 0; i < 100 && storage.getProject('studio', projectId).governance.status !== 'synced'; i++) await delay(10);
    assert.deepEqual(calls, [1, 2]);
    assert.equal(storage.getProject('studio', projectId).governance.sha, 'new-commit');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('incomplete requirements are blocked throughout the pipeline; disconnect preserves evidence and stops writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-gates-'));
  const storage = new FileStorage(directory);
  const owner = { id: 'owner' };
  const repo = { id: 11, name: 'team/original', installation: 1 };
  const next = { id: 12, name: 'team/next', installation: 1 };
  let writes = 0;
  const github = { assertRead: async () => {}, assertWrite: async () => {}, repositories: async () => [repo, next], syncGovernance: async () => { writes++; return 'commit'; },
    open: async () => ({ sha: 'code', read: async () => 'Plan', files: async () => ({ paths: [] }) }) };
  const projects = createProjects({ storage, github, analysis: {} });
  const projectId = randomUUID(), needId = randomUUID(), partId = randomUUID(), candidateId = randomUUID();
  const get = () => projects.get(owner, projectId);
  const act = (command, body) => projects.action(owner, projectId, command, body, randomUUID());
  const valid = { impact: { level: 'team', description: 'Finance team', quote: 'Finance team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } };
  try {
    await projects.create(owner, { name: 'Project', repository: { repoId: 11, installation: 1, branch: 'main' }, sources: [{ type: 'repository', path: 'plan.md' }] }, projectId);
    const project = storage.getProject('studio', projectId);
    const decision = { id: randomUUID(), planId: project.planId, verdict: 'accepted' };
    const part = { id: partId, kind: 'change', title: 'Change', references: [{ path: 'src/code.js', start: 1, end: 2, excerpt: 'code' }] };
    project.needs.push({ id: needId, problem: 'Need', context: 'Context', outcome: 'Outcome', quotes: [], decisions: [decision],
      analysis: { sha: 'code', decisionId: decision.id, parts: [part] }, work: { status: 'done' } });
    project.grouping[partId] = candidateId;
    project.groupingHistory.push({ partId, from: candidateId, to: candidateId });
    const draftId = randomUUID(), versionId = randomUUID();
    project.drafts.push({ id: draftId, decisions: [{ versionId, verdict: 'accepted' }], versions: [{ id: versionId, sections: { title: 'Old PRD' },
      context: { sha: 'code', planId: project.planId, candidateIds: [candidateId], unresolved: [], parts: [{ id: partId, candidateId, needId, part }] } }] });
    const conversationId = randomUUID();
    project.conversations.push({ id: conversationId, userId: 'submitter', proposalId: randomUUID(), proposed: [{ kind: 'request', problem: 'Need', context: 'Context', outcome: 'Outcome', quotes: ['Need'] }] });
    storage.saveProject('studio', project);
    assert.equal((await get()).needs[0].blocked, true);
    assert.equal((await get()).candidates.length, 0);
    assert.equal((await get()).drafts[0].versions[0].blocked, true);
    for (const [command, body] of [
      ['process', { needId }], ['decide-fit', { needId, decisionId: decision.id, verdict: 'accepted', reason: 'Yes' }],
      ['set-implementation', { needId, revision: (await get()).revision, status: '待开发', reason: 'Yes', release: '' }],
      ['decide-draft', { draftId, versionId, verdict: 'accepted', reason: 'Yes' }],
      ['edit-draft', { draftId, versionId, sections: {} }],
    ]) await assert.rejects(act(command, body), error => error.status === 422);
    await assert.rejects(act('draft', { candidates: [candidateId] }), error => error.status === 404);
    await assert.rejects(projects.submit('submitter', projectId, project.invite, conversationId,
      { proposalId: project.conversations[0].proposalId }, randomUUID()));
    await assert.rejects(act('complete-assessment', { needId, assessment: valid, source: 'Interview', confirmed: false, revision: (await get()).revision }));
    await act('complete-assessment', { needId, assessment: valid, source: 'Interview with finance', confirmed: true, revision: (await get()).revision });
    for (let i = 0; i < 100 && ((await get()).needs[0].work.status === 'queued' || (await get()).governance.status === 'queued'); i++) await delay(10);
    assert.equal((await get()).needs[0].blocked, false);
    assert.equal((await get()).needs[0].priorityScore, 32);
    assert.equal((await get()).drafts[0].versions[0].blocked, true, 'historical snapshot must not be rewritten with later evidence');
    await act('disconnect-repository', { repository: repo.name, revision: (await get()).revision });
    const detached = (await get());
    assert.equal(detached.repo, null);
    assert.equal(detached.candidates.length, 0);
    assert.equal(detached.needs.length, 1);
    assert.equal(detached.drafts.length, 1);
    assert.equal(detached.repositoryHistory[0].groupingHistory.length, 1);
    assert.match(detached.drafts[0].versions[0].context.parts[0].part.references[0].url, /team\/original\/blob\/code/);
    const stopped = writes;
    await delay(20);
    assert.equal(writes, stopped);
    await act('connect-repository', { repoId: 12, installation: 1, branch: 'main' });
    assert.equal((await get()).repo.name, next.name);
    assert.match((await get()).drafts[0].versions[0].context.parts[0].part.references[0].url, /team\/original\//);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('GitHub authorization asks the user to select an account', () => {
  const github = createGitHub({ appId: 1, privateKey: 'not-used', oauth: { clientId: 'test', clientSecret: 'test' } });
  const callback = 'http://localhost:8787/apps/studio/api/auth/callback';
  const url = new URL(github.authorizationUrl('oauth-state', callback));
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('prompt'), 'select_account');
  assert.equal(url.searchParams.get('redirect_uri'), callback);
  assert.equal(url.searchParams.get('state'), 'oauth-state');
});

test('Google identity uses an authorization code and a verified Google subject', async () => {
  const callback = 'https://example.test/apps/studio/api/auth/google/callback';
  let verified = true;
  const google = createGoogle({ clientId: 'client', clientSecret: 'secret' }, async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(options.body.get('code'), 'authorization-code');
      assert.equal(options.body.get('redirect_uri'), callback);
      assert.equal(options.body.get('code_verifier'), 'verifier');
      return Response.json({ access_token: 'google-user-token' });
    }
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
    assert.equal(options.headers.authorization, 'Bearer google-user-token');
    return Response.json({ sub: 'stable-google-subject', email: 'member@example.test', email_verified: verified });
  });
  const authorize = new URL(google.authorizationUrl('state', callback, 'verifier'));
  assert.equal(authorize.searchParams.get('scope'), 'openid email');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.deepEqual(await google.identify('authorization-code', callback, 'verifier'),
    { id: 'stable-google-subject', login: 'member@example.test' });
  verified = false;
  await assert.rejects(google.identify('authorization-code', callback, 'verifier'), { status: 403 });
});

test('enterprise GitLab uses personal SSH identities and pushes only the project documents to the default branch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-gitlab-test-'));
  try {
    const run = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    run('init', '--quiet', '--initial-branch=main');
    await writeFile(join(directory, 'README.md'), '# Product\n');
    run('add', 'README.md');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'Initial');
    run('branch', 'planning');
    run('checkout', '--quiet', 'planning');
    const origin = join(directory, '.git');
    run('symbolic-ref', 'HEAD', 'refs/heads/main');
    run('config', 'receive.denyCurrentBranch', 'ignore');
    const url = 'ssh://git@gitlab.example.com:2222/team/sub/project.git';
    const reader = 'studio-' + '4'.repeat(64);
    const writer = 'studio-' + '7'.repeat(64);
    const writes = [];
    const adapter = createGitLabSsh({ dataDir: directory, sshHost: 'gitlab.example.com:2222',
      webOrigin: 'https://gitlab.example.com', knownHosts: join(directory, 'known_hosts') },
    (program, args, options, callback) => {
      if (args.includes(url)) {
        assert.match(options.env.GIT_SSH_COMMAND, /StrictHostKeyChecking=yes/);
        if (args[0] === 'push') writes.push(options.env.ROLEUNION_KEY);
      }
      return execFile(program, args.map(arg => arg === url
        ? pathToFileURL(origin).href : arg),
      { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }, (error, stdout, stderr) => {
        if (error) console.error('Local Git fixture:', args[0], stderr);
        callback(error, stdout, stderr);
      });
    });
    assert.throws(() => adapter.repository('git@other.example.com:team/project.git', reader), { status: 422 });
    const repository = adapter.repository(url, reader);
    assert.equal(repository.webUrl, 'https://gitlab.example.com/team/sub/project');
    const snapshot = await adapter.open(repository, '', undefined, reader);
    try {
      assert.equal(snapshot.branch, 'main');
      assert.deepEqual(await snapshot.files(), { paths: ['README.md'], truncated: false });
      assert.equal(await snapshot.read('README.md'), '# Product\n');
    } finally {
      await snapshot.close();
    }
    const id = randomUUID();
    const sha = await adapter.syncGovernance(repository, id, [{ path: 'index.json', content: '{}\n' }], writer, true);
    assert.equal(run('rev-parse', 'main'), sha);
    assert.notEqual(run('rev-parse', 'planning'), sha);
    assert.equal(run('show', 'main:README.md'), '# Product');
    assert.equal(run('show', 'main:RoleUnion/projects/' + id + '/index.json'), '{}');
    assert.equal(await adapter.syncGovernance(repository, id, [{ path: 'index.json', content: '{}\n' }], writer), sha);
    assert.deepEqual(writes, [join(directory, 'gitlab-user-keys', writer, 'identity')]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('repository selection requires both user write access and App contents write permission', async () => {
  const github = createGitHub({ appId: 1, privateKey: 'not-used', oauth: { clientId: 'test', clientSecret: 'test' } });
  const installations = [
    { id: 1, permissions: { contents: 'read' } },
    { id: 2, permissions: { contents: 'write' } },
    { id: 3, permissions: {} },
  ];
  const repositories = [
    { id: 1, full_name: 'team/read', permissions: { pull: true } },
    { id: 2, full_name: 'team/write', default_branch: 'main', permissions: { push: true } },
    { id: 3, full_name: 'team/admin', default_branch: 'main', permissions: { admin: true } },
    { id: 4, full_name: 'team/unknown' },
  ];
  const user = { id: 'user' };
  github.connect(user.id, { expiresAt: Infinity, client: { paginate: async route => route === 'GET /user/installations' ? installations : repositories } });
  assert.deepEqual(await github.repositories(user), [
    { id: 2, name: 'team/write', branch: 'main', installation: 2 },
    { id: 3, name: 'team/admin', branch: 'main', installation: 2 },
  ]);
});

test('governance includes historical planning sources and readable versioned PRDs with resolvable paths', () => {
  const project = { id: 'project', name: 'Product', repo: { name: 'team/repo' }, sha: 'code', planId: 'new-plan', grouping: {}, needs: [],
    plans: [
      { id: 'old-plan', createdAt: 'yesterday', sources: [{ type: 'repository', path: 'docs/plan.txt', sha: 'original-code', text: 'Original plan' }] },
      { id: 'new-plan', createdAt: 'today', sources: [{ type: 'inline', title: 'Roadmap', text: 'New plan' }] },
    ], drafts: [{ id: 'draft', decisions: [{ versionId: 'v1', verdict: 'returned' }], versions: [
      { id: 'v1', sections: { title: 'First draft', acceptance: 'Export totals' }, context: { planId: 'old-plan', sha: 'code', parts: [] } },
      { id: 'v2', sections: { title: 'Second draft', acceptance: 'Export net totals' }, context: { planId: 'new-plan', sha: 'code', parts: [] } },
    ] }] };
  const files = new Map(governanceFiles(project).map(file => [file.path, file.content]));
  assert.match(files.get('plans/old-plan/plan.md'), /Original plan/);
  assert.match(files.get('plans/new-plan/plan.md'), /New plan/);
  assert.equal(JSON.parse(files.get('plans/old-plan/sources.json')).sources[0].sha, 'original-code');
  assert.match(files.get('prds/draft/versions/v2.md'), /## 验收条件\n\nExport net totals/);
  assert.equal(JSON.parse(files.get('prds/draft/record.json')).decisions[0].verdict, 'returned');
  const index = JSON.parse(files.get('index.json'));
  assert.equal(index.currentPlanId, 'new-plan');
  for (const plan of index.plans) assert(files.has(plan.path) && files.has(plan.sources));
  for (const prd of index.prds) for (const version of prd.versions) assert(files.has(version.path));
  assert.equal(files.size, governanceFiles(project).length);
});

test('deletion rejects active sync and a pending edit cannot resurrect the deleted project', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-delete-'));
  const storage = new FileStorage(directory);
  const owner = { id: 'owner' }, projectId = randomUUID();
  let finishSync, finishOpen;
  const github = { assertRead: async () => {}, assertWrite: async () => {}, repositories: async () => [{ id: 1, installation: 1, name: 'team/repo' }],
    syncGovernance: async () => 'commit', open: async () => ({ sha: 'code' }) };
  const projects = createProjects({ storage, github });
  const action = (command, body) => projects.action(owner, projectId, command, body, randomUUID());
  try {
    await projects.create(owner, { name: 'Project', sources: [{ type: 'inline', title: 'Plan', text: 'Plan' }],
      repository: { repoId: 1, installation: 1, branch: 'main' } }, projectId);
    github.syncGovernance = () => new Promise(resolve => { finishSync = resolve; });
    await action('sync-governance', {});
    const confirmation = () => ({ name: 'Project', revision: storage.getProject('studio', projectId).revision });
    await assert.rejects(action('delete-project', confirmation()), error => error.status === 409);
    finishSync('commit');
    for (let i = 0; i < 100 && storage.getProject('studio', projectId).governance.status !== 'synced'; i++) await delay(10);
    let openStarted;
    const opening = new Promise(resolve => { openStarted = resolve; });
    github.open = () => new Promise(resolve => { finishOpen = resolve; openStarted(); });
    const editing = action('refresh', {});
    await opening;
    await action('delete-project', confirmation());
    const rejectedEdit = assert.rejects(editing, error => error.status === 404);
    finishOpen({ sha: 'next-code' });
    await rejectedEdit;
    projects.resume();
    assert.equal(storage.getProject('studio', projectId), null);
    assert.deepEqual(await projects.list(owner), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
