import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { openCachedGit } from '../apps/server/src/gitCache.js';
import { createGitLabSsh } from '../apps/server/src/gitlab.js';
import { sshGit } from '../apps/server/src/sshGit.js';
import { measureAnalysis, measureRepository } from '../apps/server/src/analysisMetrics.js';

const remote = 'ssh://git@gitlab.example.com:7999/team/app.git';

function mockGit(...failures) {
  const calls = [];
  const git = sshGit('identity', 'hosts', (program, args, options, callback) => {
    calls.push({ program, args, options });
    const failure = failures.shift();
    queueMicrotask(() => callback(failure, failure ? 'partial output' : 'current head', failure?.stderr));
    return { stdin: { on() {}, end() {} } };
  });
  return { git, calls };
}

test('ls-remote retries a timeout or interrupted SSH connection once with the same identity and ref', async () => {
  const args = ['ls-remote', '--symref', '--exit-code', remote, 'HEAD'];
  for (const failure of [{ killed: true }, { stderr: 'ssh: connect to host example: Connection timed out' },
    { stderr: 'kex_exchange_identification: read: Connection reset by peer' }, { code: 'ECONNRESET' }]) {
    const { git, calls } = mockGit(failure);
    assert.equal(await git(args), 'current head');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.timeout, 20_000);
    assert.deepEqual(calls[1], calls[0]);
  }
});

test('ls-remote fails closed after two attempts, without exposing diagnostics or retrying access denials', async () => {
  const timeout = { killed: true, stderr: remote };
  const dropped = { stderr: 'Connection closed by private-host' };
  const denied = { stderr: 'git@private-host: Permission denied (publickey).' };
  for (const [failures, status, detail] of [
    [[timeout, timeout], 504, /远端.*超时/],
    [[dropped, dropped], 502, /连接中断/],
    [[denied], 403, /权限/],
    [[{ stderr: 'Host key verification failed.\nConnection closed by private-host' }], 403, /权限/],
    [[{ stderr: 'fatal: Could not read from remote repository.' }], 403, /权限/],
    [[timeout, denied], 403, /权限/],
  ]) {
    const { git, calls } = mockGit(...failures);
    await assert.rejects(git(['ls-remote', remote, 'HEAD']), error => {
      assert.equal(error.status, status);
      assert.match(error.message, detail);
      assert.doesNotMatch(error.message, /private-host|gitlab\.example|partial output/);
      return true;
    });
    assert.equal(calls.length, failures.length);
  }
});

test('fetch, push and local Git commands keep their timeouts and never retry', async () => {
  for (const [command, timeout] of [['fetch', 45 * 60_000], ['push', 90_000], ['cat-file', 90_000]]) {
    const { git, calls } = mockGit({ killed: true, stderr: 'Connection reset by peer' });
    await assert.rejects(git([command]), { status: 504 });
    assert.deepEqual(calls.map(call => call.options.timeout), [timeout]);
  }
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'roleunion-cache-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'cache');
  const local = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  local('init', '--quiet', '--initial-branch=main');
  const commit = async text => {
    await writeFile(join(dir, 'index.js'), text);
    local('add', 'index.js');
    local('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'content');
    return local('rev-parse', 'HEAD');
  };
  const first = await commit('first');
  const calls = [];
  function git(args, cwd = dir, input) {
    calls.push(args[0]);
    assert.ok(!args.includes('push'));
    const command = args.map(s => s === remote ? pathToFileURL(join(dir, '.git')).href : s);
    return new Promise((resolve, reject) => {
      const proc = execFile('git', command, { cwd, encoding: 'utf8' },
        (err, stdout) => err ? reject(err) : resolve(stdout));
      proc.stdin.end(input);
    });
  }
  return { dir, first, commit, calls, git, open: options => openCachedGit({ git, root, remote, ...options }) };
}

test('Workspace SSH adapter reuses a persistent cache across instances with fresh caller credentials', async t => {
  const { dir } = await fixture(t);
  const keys = [];
  let fetches = 0;
  const reader = () => createGitLabSsh({ dataDir: dir, cacheDir: join(dir, 'studio-cache'),
    sshHost: 'gitlab.example.com:7999', webOrigin: 'https://gitlab.example.com', knownHosts: join(dir, 'hosts') },
  (program, args, options, callback) => {
    if (args[0] === 'ls-remote') keys.push(options.env.ROLEUNION_KEY);
    if (args[0] === 'fetch') fetches++;
    return execFile(program, args.map(arg => arg === remote ? pathToFileURL(join(dir, '.git')).href : arg),
      { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }, callback);
  });
  const ids = ['a', 'b'].map(c => 'studio-' + c.repeat(64));
  const repo = reader().repository(remote, ids[0]);
  for (const id of ids) {
    const snapshot = await reader().open(repo, undefined, undefined, id);
    assert.equal(await snapshot.read('index.js'), 'first');
    snapshot.close();
  }
  assert.deepEqual(keys, ids.map(id => join(dir, 'gitlab-user-keys', id, 'identity')));
  assert.equal(fetches, 1);
});

test('cold fetch, warm read and changed HEAD keep independent immutable snapshots', async t => {
  const { open, commit, first, calls } = await fixture(t);
  const cold = await open();
  assert.equal(cold.cache, 'cold');
  assert.equal(cold.sha, first);
  assert.equal(cold.branch, 'main');
  assert.deepEqual(await cold.files(), { paths: ['index.js'], truncated: false });
  const metrics = {};
  const warm = await measureAnalysis(metrics, () => measureRepository('team/app', () => open({ branch: 'main' })));
  assert.equal(metrics.repositories[0].cache, 'hit');
  warm.close();
  const second = await commit('second');
  const updated = await open();
  assert.equal(updated.cache, 'updated');
  assert.equal(updated.sha, second);
  assert.equal(await updated.read('index.js'), 'second');
  assert.equal(await cold.read('index.js'), 'first');
  const old = await open({ pinnedSha: first });
  assert.equal(await old.read('index.js'), 'first');
  await assert.rejects(old.read('../config'), { status: 422 });
  assert.equal(calls.filter(c => c === 'ls-remote').length, 4);
  assert.equal(calls.filter(c => c === 'fetch').length, 2);
  for (const snapshot of [cold, updated, old]) snapshot.close();
});

test('simultaneous readers authenticate separately and only one cold fetch runs', async t => {
  const { open, calls, first } = await fixture(t);
  const denied = async args => { assert.equal(args[0], 'ls-remote'); throw Error('access denied'); };
  const snapshots = await Promise.all([open(), open(), open()]);
  assert.equal(calls.filter(c => c === 'fetch').length, 1);
  assert.equal(calls.filter(c => c === 'ls-remote').length, 3);
  await assert.rejects(open({ git: denied, pinnedSha: first }), /access denied/);
  await assert.rejects(open({ pinnedSha: 'HEAD' }), { status: 422 });
  await assert.rejects(open({ remote: 'ssh://git@gitlab.example.com/other/private.git/config.git' }), { status: 422 });
  for (const snapshot of snapshots) snapshot.close();
});

test('failed updates never return stale files or poison retries', async t => {
  const { open, git, commit } = await fixture(t);
  const snapshot = await open();
  const next = await commit('new');
  const broken = (args, ...rest) => {
    if (args[0] === 'fetch') throw Error('VPN lost');
    return git(args, ...rest);
  };
  await assert.rejects(open({ git: broken }), /VPN lost/);
  assert.equal(await snapshot.read('index.js'), 'first');
  snapshot.close();
  const retry = await open();
  assert.equal(retry.sha, next);
  retry.close();
});

test('under disk pressure existing commits remain readable but new downloads stop', async t => {
  const { open, commit, calls } = await fixture(t);
  const first = await open();
  first.close();
  const mock = t.mock.method(fs, 'statfs', async () => ({ bavail: 0, bsize: 4096 }));
  syncBuiltinESMExports();
  try {
    const cached = await open();
    assert.equal(await cached.read('index.js'), 'first');
    cached.close();
    await commit('new');
    await assert.rejects(open(), { status: 507 });
    assert.equal(calls.filter(c => c === 'fetch').length, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
