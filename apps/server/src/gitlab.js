import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensurePublicKey } from './deployKeys.js';
import { sshGit } from './sshGit.js';
import { openCachedGit } from './gitCache.js';
import { HttpError, requireThat } from './http.js';
import { studioAccountId } from './studioAccounts.js';

const namespace = /^[a-z\d_][a-z\d_.-]*(?:\/[a-z\d_][a-z\d_.-]*)+$/i;

export function createGitLabSsh({ dataDir, sshHost, webOrigin, knownHosts, cacheDir = process.env.CACHE_DIRECTORY ?? join(dataDir, 'git-cache') }, execute = execFile) {
  if (!sshHost && !webOrigin && !knownHosts) return null;
  const ssh = new URL('ssh://git@' + sshHost);
  const web = new URL(webOrigin);
  if (!sshHost || !knownHosts || !/^[a-z\d.-]+(?::\d+)?$/i.test(sshHost)
    || web.protocol !== 'https:' || web.href !== web.origin + '/') {
    throw new Error('Configure the enterprise GitLab SSH host, HTTPS origin, and known_hosts file.');
  }
  const keyDir = accountId => {
    requireThat(studioAccountId.test(accountId), 403, '请先登录 Workspace。');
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
    return sshGit(join(keyDir(accountId), 'identity'), knownHosts, execute);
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
    publicKey: accountId => ensurePublicKey(keyDir(accountId), 'RoleUnion Workspace'),
    repository,
    async assertRead(repo, accountId) {
      await defaultBranch(gitFor(repo, accountId), repo);
    },
    assertWrite: (repo, accountId) => commit(repo, null, null, accountId, true),
    async open(repo, branch, pinnedSha, accountId = repo.accountId) {
      const git = gitFor(repo, accountId);
      return openCachedGit({ root: cacheDir, remote: repo.remote, branch, pinnedSha, git });
    },
    syncGovernance: (repo, projectId, files, accountId = repo.accountId, initialize = false) =>
      commit(repo, projectId, files, accountId, false, initialize),
  };
}
