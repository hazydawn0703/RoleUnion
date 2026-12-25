import { createHash, createHmac, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HttpError, requireThat } from './http.js';

const emailInput = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()) });
const credentials = emailInput.extend({ password: z.string().min(8).max(128) });
const matchingPasswords = input => input.password === input.confirmPassword;
const mismatch = { message: '两次密码不一致。', path: ['confirmPassword'] };
const verifyInput = emailInput.extend({ code: z.string().regex(/^\d{6}$/) });
const resetInput = credentials.extend({ confirmPassword: z.string(), token: z.string().regex(/^[a-f0-9]{64}$/) })
  .refine(matchingPasswords, mismatch);
const derive = promisify(scrypt);
const hashPassword = (password, salt) => derive(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const userFor = (email, account) => ({ id: 'password:' + email, login: email,
  ...(account.profileId && { profileId: account.profileId }) });

export function createEmailAuth({ dataDir, secret, sendResetCode, now = Date.now, profile }) {
  const registration = credentials.extend({ confirmPassword: z.string(), ...profile?.schema.shape })
    .refine(matchingPasswords, mismatch);
  const dir = join(dataDir, 'feedback-accounts');
  const pending = new Map();
  const pathFor = email => join(dir, createHash('sha256').update(email).digest('hex') + '.json');
  const digest = (email, value) => createHmac('sha256', secret).update(email + '\n' + value).digest('hex');

  async function read(email) {
    try { return JSON.parse(await readFile(pathFor(email), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async function save(email, account, creating = false) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, randomUUID() + '.tmp');
    await writeFile(temp, JSON.stringify(account), { flag: 'wx', mode: 0o600 });
    try {
      if (creating) await link(temp, pathFor(email));
      else await rename(temp, pathFor(email));
    } catch (error) {
      if (error.code === 'EEXIST') throw new HttpError(409, '邮箱已注册，请返回登录。');
      throw error;
    } finally {
      await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async function locked(email, action) {
    const previous = pending.get(email) || Promise.resolve();
    const result = previous.then(action);
    const settled = result.catch(() => {});
    pending.set(email, settled);
    try { return await result; }
    finally { if (pending.get(email) === settled) pending.delete(email); }
  }

  async function passwordRecord(password) {
    const salt = randomBytes(16).toString('hex');
    return { salt, hash: (await hashPassword(password, salt)).toString('hex') };
  }

  return {
    async lookup(input) {
      const { email } = emailInput.parse(input);
      const registered = Boolean(await read(email));
      return !registered && profile ? { registered, identities: profile.schema.shape.identity.options } : { registered };
    },
    async register(input) {
      const { email, password, confirmPassword, ...details } = registration.parse(input);
      return locked(email, async () => {
        requireThat(!await read(email), 409, '邮箱已注册，请返回登录。');
        const account = await passwordRecord(password);
        if (profile) {
          account.profileId = randomUUID();
          await profile.save(account.profileId, details);
        }
        await save(email, account, true);
        return userFor(email, account);
      });
    },
    async login(input) {
      const { email, password } = credentials.parse(input);
      return locked(email, async () => {
        const account = await read(email);
        requireThat(account, 401, '邮箱或密码不正确。');
        const failures = account.loginFailures?.until > now() ? account.loginFailures : { count: 0, until: now() + 15 * 60_000 };
        requireThat(failures.count < 10, 429, '密码尝试次数过多，请 15 分钟后重试，或重置密码。');
        const actual = await hashPassword(password, account.salt);
        if (!timingSafeEqual(actual, Buffer.from(account.hash, 'hex'))) {
          account.loginFailures = { ...failures, count: failures.count + 1 };
          await save(email, account);
          throw new HttpError(401, '邮箱或密码不正确。');
        }
        if (account.loginFailures) { delete account.loginFailures; await save(email, account); }
        return userFor(email, account);
      });
    },
    async requestReset(input) {
      const { email } = emailInput.parse(input);
      requireThat(sendResetCode, 503, '邮件服务尚未配置，请联系管理员。');
      return locked(email, async () => {
        const account = await read(email);
        requireThat(account, 404, '该邮箱尚未注册，请返回创建账号。');
        const time = now();
        const previous = account.recovery;
        requireThat(!previous || time - previous.sentAt >= 60_000, 429, '请等待 60 秒后再发送验证码。');
        const sends = previous && time - previous.windowStart < 3600_000 ? previous.sends : 0;
        requireThat(sends < 5, 429, '验证码发送次数过多，请一小时后再试。');
        const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
        try { await sendResetCode(email, code); }
        catch { throw new HttpError(502, '验证码邮件发送失败，请稍后重试。'); }
        account.recovery = { sentAt: time, windowStart: sends ? previous.windowStart : time, sends: sends + 1,
          codeHash: digest(email, code), expires: time + 10 * 60_000, attempts: 0 };
        await save(email, account);
        return { retryAfter: 60 };
      });
    },
    async verifyReset(input) {
      const { email, code } = verifyInput.parse(input);
      return locked(email, async () => {
        const account = await read(email);
        const recovery = account?.recovery;
        requireThat(recovery?.codeHash && recovery.expires > now() && recovery.attempts < 5,
          400, '验证码已失效，请重新获取。');
        if (!timingSafeEqual(Buffer.from(digest(email, code), 'hex'), Buffer.from(recovery.codeHash, 'hex'))) {
          recovery.attempts += 1;
          await save(email, account);
          throw new HttpError(400, recovery.attempts >= 5 ? '验证码已失效，请重新获取。' : '验证码不正确，请重新输入。');
        }
        const token = randomBytes(32).toString('hex');
        delete recovery.codeHash;
        recovery.tokenHash = digest(email, token);
        recovery.expires = now() + 5 * 60_000;
        await save(email, account);
        return { token };
      });
    },
    async resetPassword(input) {
      const { email, password, token } = resetInput.parse(input);
      return locked(email, async () => {
        const account = await read(email);
        const recovery = account?.recovery;
        requireThat(recovery?.tokenHash && recovery.expires > now()
          && timingSafeEqual(Buffer.from(digest(email, token), 'hex'), Buffer.from(recovery.tokenHash, 'hex')),
        400, '重置凭证已失效，请重新获取验证码。');
        Object.assign(account, await passwordRecord(password));
        delete account.loginFailures;
        delete recovery.tokenHash;
        await save(email, account);
        return userFor(email, account);
      });
    },
  };
}
