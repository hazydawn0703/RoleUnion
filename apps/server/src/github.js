import { App, Octokit } from 'octokit';
import { HttpError, requireThat } from './http.js';
import { writeGovernance } from './governance.js';

const accessError = () => new HttpError(503, '无法读取 GitHub 仓库。请检查 GitHub App 的仓库授权，然后重试。');
export const usableSource = file => file.type === 'blob' && ['100644', '100755'].includes(file.mode)
  && !file.path.startsWith('RoleUnion/')
  && file.size <= 96_000 && /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|php|go|rs|java|kt|swift|cs|sql|graphql|proto|md|rst|html|css)$/i.test(file.path)
  && !/(^|\/)(?:\.|vendor\/|node_modules\/|dist\/)|(?:lock|min)\.[^.]+$/i.test(file.path);

export function createGitHub({ slug, ...config }) {
  const app = new App(config);
  const grants = new Map();
  function clientFor(accountId) {
    const grant = grants.get(accountId);
    requireThat(grant && grant.expiresAt > Date.now(), 403, '请先连接你的 GitHub 仓库账号。');
    return grant.client;
  }
  async function metadata(repo, accountId) {
    const client = clientFor(accountId);
    const [owner, name] = repo.name.split('/');
    try {
      const { data } = await client.rest.repos.get({ owner, repo: name, request: { signal: AbortSignal.timeout(20_000) } });
      requireThat(data.id === repo.id, 403, 'GitHub 仓库身份已变化。');
      return data;
    } catch (error) {
      if ([401, 403, 404].includes(error.status)) throw new HttpError(403, '当前 GitHub 账号无权访问仓库，请重新授权。');
      throw accessError();
    }
  }
  return {
    async syncGovernance(repo, projectId, files, accountId = repo.accountId) {
      const client = clientFor(accountId);
      try {
        return await writeGovernance(client, repo, projectId, files);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, '文档写入默认分支失败。请确认 GitHub App 具有 Contents 读写权限且默认分支规则允许其直接提交；若分支有并发更新，请重试。');
      }
    },
    installUrl: slug ? 'https://github.com/apps/' + encodeURIComponent(slug) + '/installations/new' : undefined,
    authorizationUrl(state, redirectUri) {
      const url = new URL(app.oauth.getWebFlowAuthorizationUrl({ state, redirectUrl: redirectUri }).url);
      url.searchParams.set('prompt', 'select_account');
      return url.href;
    },
    async identify(code, redirectUri) {
      const { authentication } = await app.oauth.createToken({ code, redirectUrl: redirectUri });
      const client = new Octokit({ auth: authentication.token });
      const { data: user } = await client.rest.users.getAuthenticated();
      return { login: user.login, client, expiresAt: authentication.expiresAt ? Date.parse(authentication.expiresAt) : Infinity };
    },
    connect(accountId, grant) { grants.set(accountId, grant); },
    disconnect(accountId) { grants.delete(accountId); },
    connection(accountId) {
      const grant = grants.get(accountId);
      return grant?.expiresAt > Date.now() ? grant.login : null;
    },
    async assertRead(repo, accountId) {
      await metadata(repo, accountId);
    },
    async assertWrite(repo, accountId) {
      const { permissions } = await metadata(repo, accountId);
      requireThat(permissions?.push || permissions?.admin, 403, '当前 GitHub 账号没有仓库写权限。');
    },
    async repositories(user) {
      const client = clientFor(user.id);
      try {
        const installations = await client.paginate('GET /user/installations');
        const lists = await Promise.all(installations.map(async installation => {
          const repositories = await client.paginate('GET /user/installations/{installation_id}/repositories', {
            installation_id: installation.id,
          });
          return repositories.filter(repo => (repo.permissions?.push === true || repo.permissions?.admin === true)
            && installation.permissions?.contents === 'write').map(repo => ({
            id: repo.id, name: repo.full_name, branch: repo.default_branch, installation: installation.id,
          }));
        }));
        return lists.flat();
      } catch {
        throw new HttpError(502, '无法列出已授权的仓库，请重新登录或重试。');
      }
    },
    async open(repo, branch, pinnedSha, accountId = repo.accountId) {
      const client = clientFor(accountId);
      try {
        const [owner, name] = repo.name.split('/');
        const options = { owner, repo: name };
        const metadata = await client.rest.repos.get({ ...options, request: { signal: AbortSignal.timeout(20_000) } });
        if (metadata.data.id !== repo.id) throw new Error('Repository identity changed');
        const { data: commit } = await client.rest.repos.getCommit({
          ...options, request: { signal: AbortSignal.timeout(20_000) }, ref: pinnedSha || branch,
        });
        const sha = commit.sha;
        return {
          sha,
          async files() {
            try {
              const { data } = await client.rest.git.getTree({
                owner, repo: name, tree_sha: commit.commit.tree.sha, recursive: 'true',
                request: { signal: AbortSignal.timeout(20_000) },
              });
              const source = data.tree.filter(usableSource).map(file => file.path);
              return { paths: source, truncated: Boolean(data.truncated) };
            } catch {
              throw accessError();
            }
          },
          async read(path) {
            let data;
            try {
              ({ data } = await client.rest.repos.getContent({
                owner, repo: name, path, ref: sha, request: { signal: AbortSignal.timeout(20_000) },
              }));
            } catch (error) {
              if (error.status === 404) throw new HttpError(422, '在所选提交中找不到文件：' + path);
              throw accessError();
            }
            requireThat(data.type === 'file' && data.encoding === 'base64' && data.size <= 96_000, 422, '请选择小于 96 KB 的文本文件。');
            const content = Buffer.from(data.content, 'base64').toString('utf8').replace(/\r\n/g, '\n');
            requireThat(!/[\u0000\uFFFD]/.test(content), 422, '仅支持 UTF-8 文本文件。');
            return content;
          },
        };
      } catch {
        throw accessError();
      }
    },
  };
}
