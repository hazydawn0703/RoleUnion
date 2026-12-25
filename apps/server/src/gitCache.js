import { execFile } from 'node:child_process';
import { mkdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError, requireThat } from './http.js';
import { usableSource } from './github.js';

// The service has one process. Share only the writer queue, never an authorized
// result or a caller's SSH environment. Different repositories fetch in parallel.
const writers = new Map();
const exec = promisify(execFile);
const budget = 5 * 1024 ** 3;

// Admission threshold on the Linux cache volume. A fetch already in progress
// can exceed the threshold; never delete snapshots to make room for a request.
async function checkSpace(root) {
  const disk = await statfs(root);
  requireThat(disk.bavail * disk.bsize >= 2 * 1024 ** 3, 507, 'Git 缓存所在磁盘剩余空间不足。');
  if (process.platform === 'linux') {
    // systemd's DynamicUser cache path is a symlink. Follow the root only.
    const { stdout } = await exec('du', ['-H', '-s', '-B1', '--', root]);
    requireThat(Number.parseInt(stdout, 10) < budget, 507, 'Git 缓存已达到 5 GiB，请先维护缓存。');
  }
}

async function serialize(dir, update) {
  const previous = writers.get(dir) ?? Promise.resolve();
  const next = previous.then(update, update);
  writers.set(dir, next);
  try {
    return await next;
  } finally {
    if (writers.get(dir) === next) writers.delete(dir);
  }
}

function directory(root, remote) {
  const url = new URL(remote);
  const parts = url.pathname.slice(1, -4).split('/');
  requireThat(url.href === remote && url.protocol === 'ssh:' && url.username === 'git' && !url.password && !url.search && !url.hash
    && /^[a-z0-9][a-z0-9.-]*$/i.test(url.hostname) && url.pathname.endsWith('.git')
    && parts.length >= 2 && parts.every(p => /^[a-z0-9_][a-z0-9._-]*$/i.test(p) && !p.endsWith('.git')),
  422, '无效的 SSH 仓库路径。');
  return join(root, url.hostname, url.port || '22', ...parts) + '.git';
}

const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export async function openCachedGit({ root, remote, branch, pinnedSha, git }) {
  const dir = directory(root, remote);
  if (pinnedSha != null) requireThat(objectId.test(pinnedSha), 422, '代码提交编号无效。');
  const ref = branch ? 'refs/heads/' + branch : 'HEAD';
  if (branch) await git(['check-ref-format', ref]);
  // This check is mandatory even for a previously fetched, pinned commit.
  const refs = await git(['ls-remote', '--symref', '--exit-code', remote, ref]);
  const head = refs.split('\n').map(line => line.split('\t'))
    .find(([oid, name]) => name === ref && objectId.test(oid))?.[0];
  const resolvedBranch = branch || /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1];
  requireThat(head && resolvedBranch, 422, '远端分支不可用。');
  const sha = pinnedSha ?? head;
  const cache = await serialize(dir, async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const initialized = await stat(join(dir, 'HEAD')).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!initialized) await git(['init', '--bare', '--quiet', '--template='], dir);
    const hasCommit = async () => (await git(['cat-file', '--batch-check=%(objecttype)'], dir, sha + '\n')).trim() === 'commit';
    const hit = await hasCommit();
    if (!hit) {
      await checkSpace(root);
      // Fetch the advertised SHA rather than a moving branch.
      const target = sha === head ? '+' + sha + ':refs/heads/cache' : sha;
      await git(['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules',
        '--no-write-fetch-head', remote, target], dir);
      if (!await hasCommit()) throw new HttpError(502, 'Git 未返回指定提交。');
    }
    // Keep recently requested older snapshots reachable during maintenance.
    if (sha !== head) await git(['update-ref', '--create-reflog', 'refs/roleunion/pinned', sha], dir);
    return hit ? 'hit' : initialized ? 'updated' : 'cold';
  });

  let inventory;
  const list = () => inventory ??= git(['ls-tree', '-rlz', sha], dir).then(tree => {
    const files = new Map();
    for (const entry of tree.split('\0')) {
      const match = /^(100644|100755) blob ([a-f\d]+) +(\d+)\t([\s\S]+)$/.exec(entry);
      if (match && Number(match[3]) <= 96_000) {
        files.set(match[4], { type: 'blob', mode: match[1], oid: match[2], size: Number(match[3]), path: match[4] });
      }
    }
    return files;
  });
  return {
    sha, branch: resolvedBranch, cache,
    async entries() { return [...(await list()).values()]; },
    async files() {
      return { paths: [...(await list()).values()].filter(usableSource).map(file => file.path), truncated: false };
    },
    async read(path) {
      const file = (await list()).get(path);
      requireThat(file, 422, '请选择固定版本中不超过 96 KB 的普通文件。');
      const content = await git(['cat-file', 'blob', file.oid], dir);
      requireThat(!/[\u0000\uFFFD]/.test(content), 422, '仅支持 UTF-8 文本文件。');
      return content.replace(/\r\n/g, '\n');
    },
    close() { inventory = undefined; },
  };
}
