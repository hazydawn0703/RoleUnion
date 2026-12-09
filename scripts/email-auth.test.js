import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEmailAuth } from '../apps/server/src/emailAuth.js';
import { createResetMailer } from '../apps/server/src/mailer.js';
import { createRoleUnionServer } from '../apps/server/src/server.js';
import { FileStorage } from '../packages/storage/src/fileStorage.js';

const email = 'participant@example.org';
const password = 'original-password';
const credentials = { email, password, confirmPassword: password };
const secret = 'a test signing secret with enough characters';
const rejected = (promise, status) => assert.rejects(promise, error => error.status === status);

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'roleunion-email-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let time = Date.now();
  let failMail = false;
  const mail = [];
  const options = { dataDir, secret, now: () => time, sendResetCode: async (to, code) => {
    if (failMail) throw new Error('Transport failed');
    mail.push({ to, code });
  } };
  return { dataDir, mail, auth: createEmailAuth(options), restart: () => createEmailAuth(options),
    advance: ms => { time += ms; }, failMail: value => { failMail = value; } };
}

test('explicit registration, password confirmation, normalized identity and concurrent registration', async t => {
  const { auth } = await fixture(t);
  assert.deepEqual(await auth.lookup({ email }), { registered: false });
  await rejected(auth.login(credentials), 401);
  assert.deepEqual(await auth.lookup({ email }), { registered: false });
  await assert.rejects(auth.register({ ...credentials, confirmPassword: 'different' }));
  assert.deepEqual(await auth.lookup({ email }), { registered: false });
  const results = await Promise.allSettled([auth.register(credentials), auth.register({ ...credentials, email: ' PARTICIPANT@EXAMPLE.ORG ' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
  assert.deepEqual(await auth.lookup({ email: ' Participant@Example.org ' }), { registered: true });
  assert.deepEqual(await auth.login(credentials), { id: 'password:' + email, login: email });
});

test('reset codes and tokens are single-use, account-bound, persistent, and never stored in plaintext', async t => {
  const f = await fixture(t);
  await f.auth.register(credentials);
  assert.deepEqual(await f.auth.requestReset({ email }), { retryAfter: 60 });
  assert.equal(f.mail[0].to, email);
  assert.match(f.mail[0].code, /^\d{6}$/);
  const file = join(f.dataDir, 'feedback-accounts', createHash('sha256').update(email).digest('hex') + '.json');
  const raw = await readFile(file, 'utf8');
  assert(!raw.includes(password));
  assert(!raw.includes('"' + f.mail[0].code + '"'));
  await rejected(f.auth.requestReset({ email }), 429);
  assert.equal(f.mail.length, 1);
  const auth = f.restart();
  const attempts = await Promise.allSettled([auth.verifyReset({ email, code: f.mail[0].code }), auth.verifyReset({ email, code: f.mail[0].code })]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const { token } = attempts.find(result => result.status === 'fulfilled').value;
  assert(!(await readFile(file, 'utf8')).includes(token));
  const change = { email, token, password: 'replacement-password', confirmPassword: 'replacement-password' };
  await rejected(auth.resetPassword({ ...change, email: 'another@example.org' }), 400);
  await assert.rejects(auth.resetPassword({ ...change, confirmPassword: 'different-password' }));
  const resets = await Promise.allSettled([auth.resetPassword(change), auth.resetPassword(change)]);
  assert.equal(resets.filter(result => result.status === 'fulfilled').length, 1);
  await rejected(auth.login(credentials), 401);
  assert.equal((await auth.login(change)).login, email);
  await rejected(auth.verifyReset({ email, code: f.mail[0].code }), 400);
  assert.equal((await f.restart().login(change)).login, email);
});

test('expired codes, exhausted attempts, resend invalidation, and hourly email limits survive restart', async t => {
  const f = await fixture(t);
  await f.auth.register(credentials);
  await f.auth.requestReset({ email });
  const first = f.mail.at(-1).code;
  const wrong = first === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) await rejected(f.auth.verifyReset({ email, code: wrong }), 400);
  await rejected(f.restart().verifyReset({ email, code: first }), 400);
  f.advance(60_000);
  await f.auth.requestReset({ email });
  const { token } = await f.auth.verifyReset({ email, code: f.mail.at(-1).code });
  f.advance(60_000);
  await f.auth.requestReset({ email });
  await rejected(f.auth.resetPassword({ ...credentials, token }), 400);
  f.advance(10 * 60_000);
  await rejected(f.auth.verifyReset({ email, code: f.mail.at(-1).code }), 400);
  await f.auth.requestReset({ email });
  const verified = await f.auth.verifyReset({ email, code: f.mail.at(-1).code });
  f.advance(5 * 60_000);
  await rejected(f.auth.resetPassword({ ...credentials, token: verified.token }), 400);
  await f.auth.requestReset({ email });
  f.advance(60_000);
  await rejected(f.restart().requestReset({ email }), 429);
  f.advance(3600_000);
  await f.auth.requestReset({ email });
  assert.equal(f.mail.length, 6);
});

test('email failures do not report success or consume cooldown; login guessing is limited per account', async t => {
  const f = await fixture(t);
  await f.auth.register(credentials);
  const unconfigured = createEmailAuth({ dataDir: f.dataDir, secret });
  await rejected(unconfigured.requestReset({ email }), 503);
  f.failMail(true);
  await rejected(f.auth.requestReset({ email }), 502);
  f.failMail(false);
  await f.auth.requestReset({ email });
  assert.equal(f.mail.length, 1);
  for (let i = 0; i < 10; i++) await rejected(f.auth.login({ email, password: 'wrong-password' }), 401);
  await rejected(f.restart().login(credentials), 429);
  const { token } = await f.auth.verifyReset({ email, code: f.mail[0].code });
  await f.auth.resetPassword({ ...credentials, token });
  assert.equal((await f.auth.login(credentials)).login, email);
});

test('SMTP configuration is all-or-nothing', () => {
  assert.equal(createResetMailer({}), undefined);
  assert.throws(() => createResetMailer({ ROLEUNION_SMTP_HOST: 'smtp.gmail.com' }), /Missing mail configuration/);
});

test('HTTP reset requires verification, revokes all owner sessions and preserves other users', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-reset-http-'));
  const origin = 'http://localhost:8787';
  const mail = [];
  const storage = new FileStorage(directory);
  const id = randomUUID(), invite = randomUUID();
  storage.saveProject('studio', { id, invite, name: 'Reset test', workspace_id: 'studio', conversations: [], needs: [], operations: {}, revision: 0 });
  const server = createRoleUnionServer({ origin, github: {}, storage, sessionSecret: secret,
    sendResetCode: async (to, code) => mail.push({ to, code }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port + '/apps/studio';
  const post = (action, data, source = origin) => fetch(base + '/api/email/' + action, {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const cookie = response => response.headers.getSetCookie()[0].split(';')[0];
  const access = session => fetch(base + '/api/submit/' + id + '/' + invite, { headers: { cookie: session } });
  assert.equal((await post('register', credentials, 'https://other.example')).status, 403);
  const first = cookie(await post('register', credentials));
  const second = cookie(await post('login', credentials));
  const other = cookie(await post('register', { ...credentials, email: 'visitor@example.org' }));
  assert.equal((await access(first)).status, 200);
  assert.equal((await post('reset-password', { ...credentials, token: '0'.repeat(64) })).status, 400);
  assert.equal((await post('reset-request', { email })).status, 200);
  const verification = await post('reset-verify', { email, code: mail[0].code });
  assert.equal(verification.headers.get('set-cookie'), null);
  const { token } = await verification.json();
  const changed = { email, password: 'changed-password', confirmPassword: 'changed-password', token };
  const reset = await post('reset-password', changed);
  assert.equal(reset.status, 200);
  assert.equal(reset.headers.get('set-cookie'), null);
  assert.equal((await access(first)).status, 401);
  assert.equal((await access(second)).status, 401);
  assert.equal((await access(other)).status, 200);
  assert.equal((await post('login', credentials)).status, 401);
  assert.equal((await access(cookie(await post('login', changed)))).status, 200);
});

test('Studio and feedback isolate same-email credentials, sessions, reset and login limits', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'roleunion-account-boundary-'));
  const origin = 'http://localhost:8787';
  const mail = [];
  const storage = new FileStorage(directory);
  const id = randomUUID(), invite = randomUUID();
  storage.saveProject('studio', { id, invite, name: 'Account boundary', workspace_id: 'studio', conversations: [], needs: [], operations: {}, revision: 0 });
  const server = createRoleUnionServer({ origin, storage, sessionSecret: secret,
    sendResetCode: async (to, code) => mail.push({ to, code }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port + '/apps/studio/api';
  const post = (root, action, data) => fetch(base + root + '/' + action, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const cookie = response => response.headers.getSetCookie()[0].split(';')[0];
  const access = (path, session) => fetch(base + path, { headers: { cookie: session } });
  const studio = '/auth/email';
  const feedback = '/email';
  const feedbackPath = '/submit/' + id + '/' + invite;
  const studioCredentials = { ...credentials, password: 'studio-password', confirmPassword: 'studio-password' };
  const feedbackCookie = cookie(await post(feedback, 'register', credentials));
  assert.deepEqual(await (await post(studio, 'lookup', { email })).json(), { registered: false });
  const studioCookie = cookie(await post(studio, 'register', studioCredentials));
  assert.match(studioCookie, /^roleunion_session=/);
  assert.match(feedbackCookie, /^roleunion_feedback=/);
  assert.equal((await post(studio, 'login', credentials)).status, 401);
  assert.equal((await post(feedback, 'login', studioCredentials)).status, 401);
  assert.equal((await access('/session', feedbackCookie)).status, 401);
  assert.equal((await access(feedbackPath, studioCookie)).status, 401);
  const bothCookies = studioCookie + '; ' + feedbackCookie;
  assert.equal((await access('/session', bothCookies)).status, 200);
  assert.equal((await access(feedbackPath, bothCookies)).status, 200);

  assert.equal((await post(feedback, 'reset-request', { email })).status, 200);
  assert.equal((await post(studio, 'reset-verify', { email, code: mail[0].code })).status, 400);
  const { token } = await (await post(feedback, 'reset-verify', { email, code: mail[0].code })).json();
  const changed = { email, password: 'feedback-replacement', confirmPassword: 'feedback-replacement', token };
  assert.equal((await post(studio, 'reset-password', changed)).status, 400);
  assert.equal((await post(feedback, 'reset-password', changed)).status, 200);
  assert.equal((await access('/session', bothCookies)).status, 200);
  assert.equal((await access(feedbackPath, bothCookies)).status, 401);

  let status = 200;
  for (let count = 0; count <= 40 && status === 200; count++) {
    status = (await post(feedback, 'lookup', { email })).status;
  }
  assert.equal(status, 429);
  assert.equal((await post(studio, 'lookup', { email })).status, 200);
});
