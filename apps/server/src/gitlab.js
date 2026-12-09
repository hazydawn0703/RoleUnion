import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensurePublicKey } from './deployKeys.js';
import { usableSource } from './github.js';
import { HttpError, requireThat } from './http.js';
import { studioAccountId } from './studioAccounts.js';

const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const namespace = /^[a-z\d_][a-z\d_.-]*(?:\/[a-z\d_][a-z\d_.-]*)+$/i;

export function createGitLabSsh({ dataDir, sshHost, webOrigin, knownHosts }, execute = execFile) {
  if (!sshHost && !webOrigin && !knownHosts) return null;
  const ssh = new URL('ssh://git@' + sshHost);
  const web = new URL(webOrigin);
  if (!sshHost || !knownHosts || !/^[a-z\d.-]+(?::\d+)?$/i.test(sshHost)
    || web.protocol !== 'https:' || web.href !== web.origin + '/') {
    throw new Error('Configure the enterprise GitLab SSH host, HTTPS origin, and known_hosts file.');
  }
  const keyDir = accountId => {
    requireThat(studioAccountId.test(accountId), 403, '请先登录 Studio。');
    return resolve(dataDir, 'gitlab-user-keys', accountId);
  };

  function repository(address, accountId) {
    let url;
    try {
      const scp = /^git@([a-z\d.-]+):(.+)$/i.exec(address);
      url = new URL(scp ? 'ssh://git@' + scp[1] + '/' + scp[2] : address);
    } catch {
      throw new HttpError(422, '请输入 GitLab 仓库的 SSH 地址。');
    }
    const name = url.pathname.slice(1).replace(/\.git$/, '');
    requireThat(url.protocol === 'ssh:' && url.username === 'git' && !url.password && !url.search && !url.hash
      && url.host.toLowerCase() === ssh.host.toLowerCase() && namespace.test(name)
      && !name.split('/').some(segment => segment === '.' || segment === '..'),
    422, '请输入已配置企业 GitLab 主机上的仓库 SSH 地址。');
    const remote = 'ssh://git@' + ssh.host + '/' + name + '.git';
    return { type: 'gitlab', id: remote, remote, name, webUrl: web.origin + '/' + name, accountId };
  }

  function gitFor(repo, accountId) {
    requireThat(repository(repo.remote, accountId).remote === repo.remote, 403, '企业 GitLab SSH 地址已变更。');
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'ssh',
      GIT_SSH_VARIANT: 'ssh', ROLEUNION_KEY: join(keyDir(accountId), 'identity'),
      ROLEUNION_HOSTS: 'UserKnownHostsFile="' + resolve(knownHosts) + '"',
      GIT_SSH_COMMAND: 'ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=none -o ConnectTimeout=12 -i "$ROLEUNION_KEY" -o "$ROLEUNION_HOSTS"' };
    return (args, cwd, input) => new Promise((done, fail) => {
      const child = execute('git', args, { cwd: cwd ?? tmpdir(), env, timeout: 90_000, maxBuffer: 8_000_000, encoding: 'utf8' }, (error, stdout) => {
        if (!error) return done(stdout);
        const writing = args[0] === 'push';
        fail(new HttpError(403, writing
          ? 'GitLab 拒绝推送。请检查个人账号权限、默认分支保护规则及远端提交变化。'
          : '无法通过个人 SSH 密钥访问企业 GitLab。请检查公钥、仓库权限和企业网络。'));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  async function defaultBranch(git, repo) {
    const info = await git(['ls-remote', '--symref', '--exit-code', repo.remote, 'HEAD']);
    const ref = /^ref: (refs\/heads\/.+)\tHEAD$/m.exec(info)?.[1];
    requireThat(ref, 422, '企业 GitLab 仓库尚未初始化默认分支。');
    return ref;
  }

  async function workspace(git, ref, remote) {
    const directory = await mkdtemp(join(tmpdir(), 'roleunion-gitlab-'));
    try {
      await git(['init', '--bare', '--quiet', '--template='], directory);
      await git(['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', remote, ref], directory);
      return directory;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async function commit(repo, projectId, files, accountId, probe = false, initialize = false) {
    const git = gitFor(repo, accountId);
    const branch = await defaultBranch(git, repo);
    const dir = await workspace(git, branch, repo.remote);
    try {
      const run = (args, input) => git(args, dir, input);
      const head = (await run(['rev-parse', 'FETCH_HEAD'])).trim();
      const previous = (await run(['rev-parse', head + '^{tree}'])).trim();
      await run(['read-tree', head]);
      if (!probe) {
        const prefix = 'RoleUnion/projects/' + projectId + '/';
        const paths = (await run(['ls-files', '-z', '--', prefix])).split('\0').filter(Boolean);
        const edits = paths.map(path => '0 ' + '0'.repeat(head.length) + '\t' + path + '\0');
        for (const file of files) {
          const blob = (await run(['hash-object', '-w', '--stdin'], file.content)).trim();
          edits.push('100644 ' + blob + '\t' + prefix + file.path + '\0');
        }
        await run(['update-index', '-z', '--index-info'], edits.join(''));
      }
      const tree = (await run(['write-tree'])).trim();
      if (tree === previous && !probe && !initialize) return head;
      const sha = (await run(['-c', 'user.name=RoleUnion', '-c', 'user.email=roleunion@roleunion.com', 'commit-tree',
        tree, '-p', head, '-m', 'Record RoleUnion requirements and implementation status'])).trim();
      await run(['push', ...(probe ? ['--dry-run'] : []), repo.remote, sha + ':' + branch]);
      return sha;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    publicKey: accountId => ensurePublicKey(keyDir(accountId), 'RoleUnion Studio'),
    repository,
    async assertRead(repo, accountId) {
      await defaultBranch(gitFor(repo, accountId), repo);
    },
    assertWrite: (repo, accountId) => commit(repo, null, null, accountId, true),
    async open(repo, branch, pinnedSha, accountId = repo.accountId) {
      const git = gitFor(repo, accountId);
      const ref = branch ? 'refs/heads/' + branch : await defaultBranch(git, repo);
      await git(['check-ref-format', ref]);
      if (pinnedSha) requireThat(objectId.test(pinnedSha), 422, '代码提交编号无效。');
      const dir = await workspace(git, pinnedSha || ref, repo.remote);
      try {
        const sha = (await git(['rev-parse', 'FETCH_HEAD'], dir)).trim();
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
          sha,
          branch: ref.slice('refs/heads/'.length),
          async files() {
            return { paths: [...(await list()).values()].filter(usableSource).map(file => file.path), truncated: false };
          },
          async read(path) {
            const file = (await list()).get(path);
            requireThat(file, 422, '请选择固定版本中小于 96 KB 的普通文件。');
            const content = await git(['cat-file', 'blob', file.oid], dir);
            requireThat(!/[\u0000\uFFFD]/.test(content), 422, '仅支持 UTF-8 文本文件。');
            return content.replace(/\r\n/g, '\n');
          },
          close: () => rm(dir, { recursive: true, force: true }),
        };
      } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    },
    syncGovernance: (repo, projectId, files, accountId = repo.accountId, initialize = false) =>
      commit(repo, projectId, files, accountId, false, initialize),
  };
}
