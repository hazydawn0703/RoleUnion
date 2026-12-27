import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { readDocuments } from '../apps/server/src/attachments.js';
import { rolePermissions } from '../apps/server/src/workspaceRoles.js';
import { HttpError, readBytes } from '../apps/server/src/http.js';
import { interview } from '../apps/server/src/interview.js';
import { createModel } from '../apps/server/src/llmAccess.js';
import { measureAnalysis, measureRepository } from '../apps/server/src/analysisMetrics.js';
import { registerProjectTools } from '../apps/server/src/projectTools.js';
import { projectFields, activeProject, deletionRecord, deletionMatches, reviewDays, nextReview,
  addQuestion, unresolved, registerRelease, releaseUrl } from '../apps/server/src/productRules.js';

test('both tiers are required and a failed or unknown task never switches endpoint', async () => {
  const env = {
    ROLEUNION_LLM_FAST_API_KEY: 'key1',
    ROLEUNION_QWEN_WORKSPACE_ID: 'test', ROLEUNION_LLM_DEEP_API_KEY: 'key2',
  };
  for (const key of Object.keys(env)) {
    assert.throws(() => createModel({ env: { ...env, [key]: ' ' } }), new RegExp(key));
  }
  for (const invalid of ['a.b', 'user@host', 'host/path']) {
    assert.throws(() => createModel({ env: { ...env, ROLEUNION_QWEN_WORKSPACE_ID: invalid } }),
      { message: 'Invalid ROLEUNION_QWEN_WORKSPACE_ID' });
  }
  const requests = [];
  const model = createModel({ env, fetchImpl: async (url, request) => {
    assert.equal(request.redirect, 'error');
    const { model, reasoning_effort, thinking, enable_thinking } = JSON.parse(request.body);
    requests.push([url.hostname, request.headers.authorization, model, reasoning_effort, thinking?.type, enable_thinking]);
    return new Response(null, { status: 503 });
  } });
  const run = task => model(task, '', {}, z.object({}));
  await assert.rejects(run('unassigned'), /Unrouted/);
  await assert.rejects(run('analyze'), /503/);
  await assert.rejects(run('clarify'), /503/);
  assert.deepEqual(requests, [
    ['test.cn-beijing.maas.aliyuncs.com', 'Bearer key2', 'qwen4-max', 'xhigh', undefined, true],
    ['api.deepseek.com', 'Bearer key1', 'deepseek-flash', 'low', 'enabled', undefined],
  ]);
});

test('Studio extracts visible HTML labels and cells without changing Markdown', () => {
  const file = (name, text) => ({ name, base64: Buffer.from(text).toString('base64') });
  const html = '<head><title>标题</title></head><body><h2>订单 &amp; 退款</h2>'
    + '<p hidden>隐藏</p><template>模板</template><button>保存</button>'
    + '<a href="https://example.org/">入口</a><table><tr><td>金额</td><td>15</td></tr></table></body>';
  assert.deepEqual(readDocuments([file('page.HTM', html), file('notes.md', '# A &amp; B')]), [
    { name: 'page.HTM', text: '订单 & 退款\n保存\n入口\n金额\n15' },
    { name: 'notes.md', text: '# A &amp; B' },
  ]);
  assert.throws(() => readDocuments([file('empty.html', '<style>p{}</style><p hidden>隐藏</p>')]),
    error => error instanceof HttpError && error.status === 422);
});

test('project tools and role settings agree on read, create, delivery and owner access', () => {
  const tools = {};
  registerProjectTools((name, _, shape, permission) => {
    tools[name] = { permission, schema: z.object(shape) };
  }, { projectId: z.string() });
  assert.equal(tools.create_project.permission, 'project.create');
  for (const [role, create, deliver, manage] of [
    ['owner', true, true, true], ['admin', true, true, false], ['editor', true, true, false],
    ['operator', false, true, false], ['viewer', false, false, false],
  ]) {
    const permissions = rolePermissions(role);
    for (const name of ['list_projects', 'read_project', 'read_approved_prd']) {
      assert(permissions.includes(tools[name].permission));
    }
    assert.equal(permissions.includes(tools.create_project.permission), create);
    assert.equal(permissions.includes('workspace.manage'), manage);
    assert.equal(permissions.includes('project.deliver'), deliver);
  }
  assert.deepEqual(rolePermissions('viewer', { viewer: rolePermissions('owner') }), ['project.read', 'member.read']);
  const p = projectFields.parse({ name: ' Feedback ', goal: 'Understand users' });
  assert(!tools.create_project.schema.safeParse(p).success);
  assert(!projectFields.safeParse({ ...p, name: 'A'.repeat(49) }).success);
  assert(deletionMatches(p, 'Feedback'));
  assert(!deletionMatches(p, 'feedback'));
  assert(!activeProject({ ...p, ...deletionRecord() }));
});

test('cycles, unresolved review questions and per-release requests follow product policy', () => {
  const at = '2024-02-28T00:00:00.000Z';
  assert.equal(nextReview(at, reviewDays.parse(1)), '2024-02-29T00:00:00.000Z');
  assert(!reviewDays.safeParse(0).success);
  const prd = {};
  const issue = addQuestion(prd, { revision: 1, question: 'Where?', section: 'general', kind: 'blocking' }, 'operator', at);
  assert(prd.questions.some(unresolved));
  issue.answer = { text: 'Here' };
  assert(!unresolved(issue));
  issue.suggestion = { changes: true };
  assert(unresolved(issue));
  issue.decision = 'apply';
  assert(!unresolved(issue));
  assert(!releaseUrl.safeParse('http://example.com').success);
  const url = 'https://example.com/release';
  const release = registerRelease(prd, ['a', 'a', 'b'], url, 'editor', at);
  assert.equal(release.requests.length, 2);
  assert.equal(registerRelease(prd, ['a'], url, 'editor', at), null);
  assert.notEqual(registerRelease(prd, ['a'], url + '/2', 'editor', at).requests[0].id, release.requests[0].id);
});

test('request size and interview quota errors preserve the shared HTTP error type', async () => {
  await assert.rejects(readBytes([Buffer.from('a'), Buffer.from('b')], 1), e => e instanceof HttpError && e.status === 413);
  const quota = new HttpError(402, 'quota');
  await assert.rejects(interview(async () => ({ lookup: 'export' }), '', z.object({}), [], {}, async () => { throw quota; }), e => e === quota);
});

test('overlapping analyses keep repository measurements isolated', async () => {
  const metrics = [{}, {}];
  await Promise.all(metrics.map((item, i) => measureAnalysis(item, () =>
    measureRepository('repo-' + i, async () => ({ sha: String(i) })))));
  assert.deepEqual(metrics.map(m => m.repositories.map(r => r.sha)), [['0'], ['1']]);
});
