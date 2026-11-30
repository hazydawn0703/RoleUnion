import assert from 'node:assert/strict';
import test from 'node:test';
import { priorityScore, assessmentSchema, implementationStatus, removeUnreviewedDrafts } from '../apps/server/src/requirements.js';
import { writeGovernance, governanceFiles } from '../apps/server/src/governance.js';
import { createGitHub } from '../apps/server/src/github.js';
import { createProjects } from '../apps/server/src/projects.js';
import { FileStorage } from '../packages/storage/src/fileStorage.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('governance writes a replacement subtree and never forces concurrent branch updates', async () => {
  let trees = [];
  let update;
  const client = { rest: { git: {
    getRef: async () => ({ data: { object: { sha: 'head' } } }),
    getCommit: async () => ({ data: { tree: { sha: 'base' } } }),
    createTree: async input => { trees.push(input); return { data: { sha: 'tree' + trees.length } }; },
    createCommit: async input => { assert.deepEqual(input.parents, ['head']); return { data: { sha: 'commit' } }; },
    updateRef: async input => { update = input; },
  } } };
  assert.equal(await writeGovernance(client, { name: 'team/repo' }, 'main', 'project', [{ path: 'index.json', content: '{}' }]), 'commit');
  assert.equal(trees[0].base_tree, undefined);
  assert.equal(trees[1].tree[0].path, 'RoleUnion/projects/project');
  assert.equal(trees[1].tree[0].type, 'tree');
  assert.equal(update.ref, 'heads/roleunion/governance/project');
  assert.equal(update.force, false);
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
      assert.equal(storage.getProject('discovery', projectId).governance.status, 'queued');
      return 'new-commit';
    },
  };
  storage.saveProject('discovery', { id: projectId, workspace_id: 'discovery', owner: 'owner', name: 'Project',
    repo, branch: 'main', sha: 'code', revision: 0, operations: {}, plans: [], needs: [], drafts: [], grouping: {},
    governance: { repo, status: 'failed' } });
  const projects = createProjects({ github, storage });
  try {
    await projects.action({ id: 'owner' }, projectId, 'sync-governance', {}, randomUUID());
    assert.deepEqual(calls, [1]);
    await projects.action({ id: 'owner' }, projectId, 'enable-governance', { repoId: 123, installation: 2 }, randomUUID());
    rejectFirst(new Error('Old installation revoked'));
    for (let i = 0; i < 100 && storage.getProject('discovery', projectId).governance.status !== 'synced'; i++) await delay(10);
    assert.deepEqual(calls, [1, 2]);
    assert.equal(storage.getProject('discovery', projectId).governance.sha, 'new-commit');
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
  const github = { repositories: async () => [repo, next], syncGovernance: async () => { writes++; return 'commit'; },
    open: async () => ({ sha: 'code', read: async () => 'Plan', files: async () => ({ paths: [] }) }) };
  const projects = createProjects({ storage, github, analysis: {} });
  const projectId = randomUUID(), needId = randomUUID(), partId = randomUUID(), candidateId = randomUUID();
  const get = () => projects.get(owner, projectId);
  const act = (command, body) => projects.action(owner, projectId, command, body, randomUUID());
  const valid = { impact: { level: 'team', description: 'Finance team', quote: 'Finance team' }, frequency: { level: 'daily', description: 'Daily', quote: 'Daily' } };
  try {
    await projects.create(owner, { name: 'Project', repository: { repoId: 11, installation: 1, branch: 'main' }, sources: [{ type: 'repository', path: 'plan.md' }] }, projectId);
    const project = storage.getProject('discovery', projectId);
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
    storage.saveProject('discovery', project);
    assert.equal(get().needs[0].blocked, true);
    assert.equal(get().candidates.length, 0);
    assert.equal(get().drafts[0].versions[0].blocked, true);
    for (const [command, body] of [
      ['process', { needId }], ['decide-fit', { needId, decisionId: decision.id, verdict: 'accepted', reason: 'Yes' }],
      ['set-implementation', { needId, revision: get().revision, status: '待开发', reason: 'Yes', release: '' }],
      ['decide-draft', { draftId, versionId, verdict: 'accepted', reason: 'Yes' }],
      ['edit-draft', { draftId, versionId, sections: {} }],
    ]) await assert.rejects(act(command, body), error => error.status === 422);
    await assert.rejects(act('draft', { candidates: [candidateId] }), error => error.status === 404);
    await assert.rejects(projects.submit('submitter', projectId, project.invite, conversationId,
      { proposalId: project.conversations[0].proposalId }, randomUUID()));
    await assert.rejects(act('complete-assessment', { needId, assessment: valid, source: 'Interview', confirmed: false, revision: get().revision }));
    await act('complete-assessment', { needId, assessment: valid, source: 'Interview with finance', confirmed: true, revision: get().revision });
    for (let i = 0; i < 100 && (get().needs[0].work.status === 'queued' || get().governance.status === 'queued'); i++) await delay(10);
    assert.equal(get().needs[0].blocked, false);
    assert.equal(get().needs[0].priorityScore, 32);
    assert.equal(get().drafts[0].versions[0].blocked, true, 'historical snapshot must not be rewritten with later evidence');
    await act('disconnect-repository', { repository: repo.name, revision: get().revision });
    const detached = get();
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
    assert.equal(get().repo.name, next.name);
    assert.match(get().drafts[0].versions[0].context.parts[0].part.references[0].url, /team\/original\//);
  } finally { await rm(directory, { recursive: true, force: true }); }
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
  const user = { client: { paginate: async route => route === 'GET /user/installations' ? installations : repositories } };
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
  const github = { repositories: async () => [{ id: 1, installation: 1, name: 'team/repo' }],
    syncGovernance: async () => 'commit', open: async () => ({ sha: 'code' }) };
  const projects = createProjects({ storage, github });
  const action = (command, body) => projects.action(owner, projectId, command, body, randomUUID());
  try {
    await projects.create(owner, { name: 'Project', sources: [{ type: 'inline', title: 'Plan', text: 'Plan' }],
      repository: { repoId: 1, installation: 1, branch: 'main' } }, projectId);
    github.syncGovernance = () => new Promise(resolve => { finishSync = resolve; });
    await action('sync-governance', {});
    const confirmation = () => ({ name: 'Project', revision: storage.getProject('discovery', projectId).revision });
    await assert.rejects(action('delete-project', confirmation()), error => error.status === 409);
    finishSync('commit');
    for (let i = 0; i < 100 && storage.getProject('discovery', projectId).governance.status !== 'synced'; i++) await delay(10);
    github.open = () => new Promise(resolve => { finishOpen = resolve; });
    const editing = action('refresh', {});
    await action('delete-project', confirmation());
    const rejectedEdit = assert.rejects(editing, error => error.status === 404);
    finishOpen({ sha: 'next-code' });
    await rejectedEdit;
    projects.resume();
    assert.equal(storage.getProject('discovery', projectId), null);
    assert.deepEqual(projects.list(owner), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
