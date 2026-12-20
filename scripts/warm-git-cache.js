import { openCachedGit } from '../apps/server/src/gitCache.js';
import { sshGit } from '../apps/server/src/sshGit.js';

const { CACHE_DIRECTORY: root, ROLEUNION_GITLAB_SSH_HOST: host, ROLEUNION_GITLAB_KNOWN_HOSTS: hosts } = process.env;
const [identity, ...names] = process.argv.slice(2);
if (!root || !hosts || !host || !/^[a-z0-9.-]+(:[0-9]+)?$/i.test(host) || !identity || !names.length) {
  throw new Error('Set CACHE_DIRECTORY, ROLEUNION_GITLAB_SSH_HOST and ROLEUNION_GITLAB_KNOWN_HOSTS. Supply identity path and group/repository names.');
}
const git = sshGit(identity, hosts);
const queue = [...new Set(names)];
async function warm() {
  while (queue.length) {
    const name = queue.shift();
    try {
      const remote = 'ssh://git@' + host + '/' + name + '.git';
      const snapshot = await openCachedGit({ root, remote, git });
      console.log(name, snapshot.cache, snapshot.sha);
      snapshot.close();
    } catch (error) {
      console.error(name, error.status || error.code || 'failed');
      process.exitCode = 1;
    }
  }
}
await Promise.all([warm(), warm(), warm()]);
