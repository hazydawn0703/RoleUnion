import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const studioAccountId = /^studio-[a-f0-9]{64}$/;
const idFor = (provider, subject) => 'studio-' + createHash('sha256').update(provider + '\0' + subject).digest('hex');

export function createStudioAccounts(dataDir) {
  const dir = join(dataDir, 'studio-accounts');
  const pathFor = id => join(dir, id + '.json');
  async function find(id) {
    if (!studioAccountId.test(id)) return null;
    try { return JSON.parse(await readFile(pathFor(id), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  return {
    find,
    id: idFor,
    async establish(provider, identity) {
      const id = idFor(provider, identity.id);
      const stored = await find(id);
      if (stored) return stored;
      const account = { id, login: identity.login };
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = join(dir, randomUUID() + '.tmp');
      await writeFile(temporary, JSON.stringify(account), { flag: 'wx', mode: 0o600 });
      try {
        await link(temporary, pathFor(id));
        return account;
      } catch (error) {
        if (error.code === 'EEXIST') return await find(id);
        throw error;
      } finally {
        await unlink(temporary);
      }
    },
  };
}
