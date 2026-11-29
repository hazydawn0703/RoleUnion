import assert from 'node:assert/strict';
import test from 'node:test';
import { priorityScore, assessmentSchema, implementationStatus, removeUnreviewedDrafts } from '../apps/server/src/requirements.js';
import { writeGovernance } from '../apps/server/src/governance.js';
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
  const need = { decisions: [{ id: 'fit', planId: 'plan', verdict: 'accepted' }],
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
  assert.equal(trees[1].tree[0].path, 'governance/roleunion/project');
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
    repo, branch: 'main', sha: 'code', revision: 0, operations: {}, needs: [], drafts: [], grouping: {},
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
