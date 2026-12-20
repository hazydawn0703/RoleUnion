import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const root = process.env.CACHE_DIRECTORY;
if (!root || !isAbsolute(root) || root === '/') throw Error('Missing dedicated CACHE_DIRECTORY');
const exec = promisify(execFile);
let count = 0;
async function maintain(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cwd = join(directory, entry.name);
    if (!entry.name.endsWith('.git')) {
      await maintain(cwd);
      continue;
    }
    try {
      const git = args => exec('git', args, { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' } });
      if ((await git(['rev-parse', '--is-bare-repository'])).stdout.trim() !== 'true') continue;
      await git(['-c', 'pack.threads=1', 'gc', '--quiet', '--prune=14.days.ago']);
      count++;
    } catch (error) {
      console.error('Git cache maintenance failed', entry.name, error.code);
      process.exitCode = 1;
    }
  }
}
await maintain(root);
const { stdout } = await exec('du', ['-H', '-s', '-B1', '--', root]);
console.log('Git cache maintenance', { repositories: count, bytes: Number.parseInt(stdout, 10) });
