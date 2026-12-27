import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCode, createAnalysis } from '../apps/server/src/analysis.js';
import { HttpError } from '../apps/server/src/http.js';
import { z } from 'zod';
import { createModel } from '../apps/server/src/llmAccess.js';
import { measureAnalysis, measureRepository } from '../apps/server/src/analysisMetrics.js';

const env = {
  ROLEUNION_LLM_FAST_API_KEY: 'sensitive',
  ROLEUNION_QWEN_WORKSPACE_ID: 'test', ROLEUNION_LLM_DEEP_API_KEY: 'sensitive',
};

test('model usage is isolated per run, includes cached/reasoning subsets, and excludes content', async () => {
  const run = async n => {
    const metrics = {};
    const model = createModel({ env, fetchImpl: async () => Response.json({
      model: 'served', choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: n, completion_tokens: 5, prompt_cache_hit_tokens: 2,
        completion_tokens_details: { reasoning_tokens: 3 }, cost: 0.01, currency: 'CNY' },
    }) });
    await measureAnalysis(metrics, async () => {
      await measureRepository('team/web', async () => ({ sha: 'abcd' }));
      for (let i = 0; i < 2; i++) await model('select-files', 'sensitive', {}, z.object({ ok: z.boolean() }));
    });
    assert.equal(metrics.totalTokens, 2 * (n + 5));
    assert.equal(metrics.cachedTokens, 4);
    assert.equal(metrics.reasoningTokens, 6);
    assert.equal(metrics.calls[0].model, 'served');
    assert.equal(metrics.repositories[0].sha, 'abcd');
    assert.ok(metrics.durationMs >= 0 && metrics.repositories[0].durationMs >= 0);
    assert.deepEqual(metrics.cost, { amount: 0.02, currency: 'CNY' });
    assert.doesNotMatch(JSON.stringify(metrics), /sensitive/);
  };
  await Promise.all([run(10), run(90)]);
});

test('missing usage is unknown and a failed validation retains reported tokens', async () => {
  const metrics = {};
  const model = createModel({ env, fetchImpl: async () => Response.json({
    choices: [{ message: { content: 'invalid' } }], usage: { total_tokens: 12 },
  }) });
  await assert.rejects(measureAnalysis(metrics, () => model('analyze', '', {}, z.object({}))));
  assert.equal(metrics.totalTokens, 12);
  assert.equal(metrics.calls[0].failed, true);
  assert.equal(metrics.calls[0].tier, 'deep');
  assert.equal(metrics.inputTokens, null);
  assert.equal(metrics.cost, null);
});

const repo = { type: 'gitlab', name: 'team/governance', remote: 'ssh://git@example.test:7999/team/governance.git' };
const table = [
  '| 仓库 | 栈 | 层级 | 职责 |', '|---|---|---|---|',
  '| web | js | front | 页面 |', '| api | js | service | 接口 |',
  '| assets | js | leaf | 资源 |', '| empty | 无 | placeholder | 空 |',
  '| old | js | leaf | 待裁定 |', '| ../secret | js | front | 不允许 |',
].join('\n');
const root = { read(path) { assert.equal(path, 'docs/repo-inventory.md'); return table; } };
const names = ['team/web', 'team/api', 'other/assets'];

function setup(t) {
  t.mock.method(root, 'read');
  const before = process.env.ROLEUNION_GITLAB_INVENTORY;
  process.env.ROLEUNION_GITLAB_INVENTORY = 'team/governance,other/assets';
  t.after(() => {
    if (before === undefined) delete process.env.ROLEUNION_GITLAB_INVENTORY;
    else process.env.ROLEUNION_GITLAB_INVENTORY = before;
  });
  const closed = [];
  const gitlab = {
    repository(url, account) {
      assert.equal(account, 'actor');
      const name = names.find(path => url === 'ssh://git@example.test:7999/' + path + '.git');
      assert.ok(name);
      return { name, webUrl: 'https://example.test/' + name };
    },
    async open({ name }, branch, sha, actor) {
      assert.equal(actor, 'actor');
      if (name === 'other/assets') throw new HttpError(403, 'denied');
      return {
        branch: 'main', sha: (name === 'team/web' ? 'a' : 'b').repeat(40),
        files: () => ({ paths: ['src/a b.js'], truncated: false }),
        read(path) { assert.equal(path, 'src/a b.js'); return name + '\nline two'; },
        close() { closed.push(name); },
      };
    },
  };
  return { scope: { repo, gitlab, accountId: 'actor' }, closed };
}

test('cross-repo analysis preserves distinct evidence for identical paths and reports missing access', async t => {
  const { scope, closed } = setup(t);
  const analysis = createAnalysis((task, instructions, input, schema) => {
    if (task === 'select-repositories') {
      assert.deepEqual(input.repositories.map(r => r.path), names);
      return schema.parse({ repositories: names, terms: ['search'] });
    }
    if (task === 'select-related-files') {
      assert.deepEqual(input.directories['team/web/src'], [[0, 'a b.js']]);
      assert.deepEqual(input.directories['team/api/src'], [[1, 'a b.js']]);
      return schema.parse({ ids: [0, 1, 1, 999] });
    }
    assert.equal(task, 'analyze');
    return schema.parse({ summary: 'test', parts: [{ title: 'x', goal: 'x', current: 'x', change: 'x',
      reason: 'x', kind: 'change', mergeWith: null,
      references: input.files.map(({ path }) => ({ path, start: 1, end: 2 })) }] });
  });
  const context = await collectCode(root, {}, analysis, scope);
  assert.deepEqual(closed, names.slice(0, 2));
  assert.equal(context.coverage.filesRead, 2);
  assert.equal(context.coverage.repositories[2].unavailable, true);
  const result = await analysis.analyze({}, context, []);
  const refs = result.parts[0].references;
  assert.deepEqual(refs.map(r => r.repository), names.slice(0, 2));
  assert.notEqual(refs[0].sha, refs[1].sha);
  for (const ref of refs) {
    assert.equal(ref.excerpt, ref.repository + '\nline two');
    assert.equal(ref.url, 'https://example.test/' + ref.repository + '/-/blob/' + ref.sha + '/src/a%20b.js#L1-2');
  }
});

test('out-of-scope selections fail before SSH, inaccessible repos fail explicitly, snapshots close on model failure', async t => {
  const { scope, closed } = setup(t);
  const run = repositories => collectCode(root, {}, {
    selectRepositories: () => ({ repositories, terms: [] }),
    selectRelatedFiles() { throw Error('model failed'); },
  }, scope);
  await assert.rejects(run(['team/web', 'other/private']), { status: 422 });
  await assert.rejects(run(['other/assets']), { status: 403 });
  await assert.rejects(run(['team/web']), /model failed/);
  assert.deepEqual(closed, ['team/web']);
  assert.equal((await run([])).coverage.filesRead, 0);
});

test('other repositories keep single-repo analysis even with an inventory configured', async t => {
  const { scope } = setup(t);
  const single = { files: () => ({ paths: ['index.js'] }), read: () => 'ok' };
  const data = await collectCode(single, {}, { selectFiles: () => ({ paths: ['index.js'] }) },
    { ...scope, repo: { ...repo, name: 'team/other' } });
  assert.deepEqual(data.files, [{ path: 'index.js', lines: ['ok'] }]);
});

test('rank an entity beyond the original prompt limit before slicing the inventory', async t => {
  const { scope } = setup(t);
  const paths = Array.from({ length: 6000 }, (_, i) => 'lib/other/' + i + '.js');
  paths.push('src/ArticleList.js');
  scope.gitlab.open = async () => ({
    sha: 'ab', files: () => ({ paths }), read: path => path, close() {},
  });
  const result = await collectCode(root, {}, {
    selectRepositories: () => ({ repositories: ['team/web'], terms: ['article', 'list'] }),
    selectRelatedFiles(_, visible) { return { paths: visible.slice(0, 1) }; },
  }, scope);
  assert.equal(result.files[0].path, 'team/web/src/ArticleList.js');
  assert.equal(result.coverage.inventoryTruncated, true);
});

test('unexpected open errors wait for slower siblings and clean their snapshots', async t => {
  const { scope, closed } = setup(t);
  const open = scope.gitlab.open;
  scope.gitlab.open = async (...args) => {
    if (args[0].name === 'team/web') throw new Error('bad inventory');
    await new Promise(resolve => setImmediate(resolve));
    return open(...args);
  };
  await assert.rejects(collectCode(root, {}, {
    selectRepositories: () => ({ repositories: names.slice(0, 2), terms: [] }),
  }, scope), /bad inventory/);
  assert.deepEqual(closed, ['team/api']);
});
