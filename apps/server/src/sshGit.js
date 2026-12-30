import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { HttpError } from './http.js';

// Each command uses the caller's identity and pinned host keys, never ssh-agent.
export function sshGit(identity, knownHosts, execute = execFile) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'ssh',
    GIT_SSH_VARIANT: 'ssh', ROLEUNION_KEY: resolve(identity),
    ROLEUNION_HOSTS: 'UserKnownHostsFile="' + resolve(knownHosts) + '"',
    GIT_SSH_COMMAND: 'ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=none -o ConnectTimeout=12 -i "$ROLEUNION_KEY" -o "$ROLEUNION_HOSTS"' };
  return (args, cwd = tmpdir(), input) => new Promise((done, fail) => {
    const lookup = args[0] === 'ls-remote';
    const timeout = lookup ? 20_000 : args[0] === 'fetch' ? 45 * 60_000 : 90_000;
    const options = { cwd, env, timeout, maxBuffer: 8_000_000, encoding: 'utf8' };
    function run(canRetry) {
      const child = execute('git', args, options, (error, stdout, stderr) => {
        if (!error) return done(stdout);
        if (lookup) {
          // SSH can time out before execFile kills Git. Its diagnostics stay local.
          const denied = /permission denied|access denied|host key verification failed|not allowed/i.test(stderr);
          const timedOut = error.killed || error.code === 'ETIMEDOUT' || /(?:connection|operation) timed out/i.test(stderr);
          const interrupted = ['ECONNRESET', 'ECONNABORTED', 'EPIPE'].includes(error.code)
            || /connection (?:reset|closed|aborted)|closed by remote host|broken pipe|remote end hung up unexpectedly/i.test(stderr);
          if (denied || (!timedOut && !interrupted)) {
            return fail(new HttpError(403, '无法通过个人 SSH 密钥访问企业 GitLab。请检查公钥、仓库权限和企业网络。'));
          }
          if (canRetry) return run(false);
          if (timedOut) return fail(new HttpError(504, '核对远端仓库版本超时，请检查网络后重试。'));
          return fail(new HttpError(502, '核对远端仓库版本时连接中断，请检查网络后重试。'));
        }
        if (error.killed) return fail(new HttpError(504, 'Git 操作超时，请检查仓库大小及网络。'));
        if (args[0] === 'push') return fail(new HttpError(403, 'GitLab 拒绝推送。请检查个人账号权限、默认分支保护规则及远端提交变化。'));
        fail(new HttpError(502, 'Git 操作失败，请检查仓库、网络及本地缓存空间。'));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    run(true);
  });
}
