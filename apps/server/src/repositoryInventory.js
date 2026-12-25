import { HttpError, requireThat } from './http.js';
import { measureRepository } from './analysisMetrics.js';

// Only the server can name the governance repository and grant cross-group access.
export function inventoryScope(repo, setting = process.env.ROLEUNION_GITLAB_INVENTORY) {
  if (repo?.type !== 'gitlab' || !setting) return;
  const [root, ...external] = setting.split(',').map(value => value.trim());
  if (repo.name !== root) return;
  const group = root.slice(0, root.lastIndexOf('/'));
  const aliases = new Map(external.map(path => [path.split('/').at(-1), path]));
  return name => aliases.get(name) ?? group + '/' + name;
}

export function inventoryRows(markdown, resolveName, includeExcluded = false) {
  const rows = new Map();
  let inTable = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (!inTable) {
      inTable = /^\s*\|\s*仓库\s*\|\s*栈\s*\|/.test(line);
      continue;
    }
    if (!line.trim().startsWith('|')) break;
    const [name, stack, role, ...details] = line.trim().slice(1).split('|').map(s => s.trim().replaceAll('`', ''));
    const excluded = /placeholder|待裁定/i.test(line);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || !role || (excluded && !includeExcluded)) continue;
    const path = resolveName(name);
    rows.set(path, { path, stack, role, ...(includeExcluded && { excluded }), description: details.join('|').slice(0, 300) });
  }
  requireThat(rows.size, 422, 'docs/repo-inventory.md 没有可用的仓库清单。');
  return [...rows.values()];
}

function rankPaths(paths, terms) {
  const words = [...new Set(terms.map(term => term.toLowerCase()))];
  return paths.map(path => {
    const lower = path.toLowerCase();
    const file = lower.slice(lower.lastIndexOf('/') + 1);
    const score = words.reduce((sum, word, i) =>
      sum + (file.includes(word) ? 2 : lower.includes(word) ? 1 : 0) * (i === 0 ? 3 : 1), 0);
    return { path, score };
  }).sort((a, b) => b.score - a.score).map(item => item.path);
}

export async function collectRelated(root, need, analysis, { repo, accountId, gitlab, resolveName, allowedRepositories }, collectFiles) {
  const rows = inventoryRows(await root.read('docs/repo-inventory.md'), resolveName)
    .filter(row => !allowedRepositories || allowedRepositories.has(row.path));
  const { repositories, terms } = await analysis.selectRepositories(need, rows);
  const allowed = new Set(rows.map(row => row.path));
  const selected = [...new Set(repositories)];
  requireThat(selected.length <= 3 && selected.every(name => allowed.has(name)), 422, '选仓结果超出治理清单。');
  const sources = [];
  const coverage = [];
  try {
    // Wait for every open before cleanup, including when one of the other opens failed.
    const results = await Promise.allSettled(selected.map(async name => {
      const url = new URL(repo.remote);
      url.pathname = '/' + name + '.git';
      const child = gitlab.repository(url.href, accountId);
      let snapshot;
      try {
        snapshot = await measureRepository(name, () => gitlab.open(child, undefined, undefined, accountId));
        const inventory = await snapshot.files();
        if (snapshot.entries) inventory.ids = new Map((await snapshot.entries()).map(entry => [entry.path, entry.oid]));
        const record = { name, sha: snapshot.sha, branch: snapshot.branch, filesRead: 0 };
        return { child, snapshot, inventory: { ...inventory, paths: rankPaths(inventory.paths, terms) }, record };
      } catch (error) {
        await snapshot?.close();
        if (!(error instanceof HttpError) || ![403, 422].includes(error.status)) throw error;
        return { record: { name, unavailable: true } };
      }
    }));
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      coverage.push(result.value.record);
      if (result.value.snapshot) sources.push(result.value);
    }
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (selected.length && !sources.length) throw new HttpError(403, '所选仓库均无法读取，请检查 SSH 权限和默认分支。');
    const entries = new Map();
    // Interleave paths so one large repository cannot take the entire prompt budget.
    for (let i = 0; sources.some(s => i < s.inventory.paths.length); i++) {
      for (const source of sources) {
        const path = source.inventory.paths[i];
        if (path) entries.set(source.child.name + '/' + path, { source, path });
      }
    }
    const result = await collectFiles({
      files: () => ({ paths: [...entries.keys()], truncated: sources.some(s => s.inventory.truncated) }),
      read(key) {
        const { source, path } = entries.get(key);
        return source.snapshot.read(path);
      },
    }, need, analysis, true);
    for (const file of result.files) {
      const { source, path } = entries.get(file.path);
      source.record.filesRead++;
      if (source.inventory.ids) {
        file.localPath = path;
        file.oid = source.inventory.ids.get(path);
      }
      file.repository = source.child.name;
      file.sha = source.snapshot.sha;
      file.blob = source.child.webUrl + '/-/blob/' + file.sha + '/' + path.split('/').map(encodeURIComponent).join('/');
    }
    result.coverage.repositories = coverage;
    result.coverage.candidateRepositories = rows.length;
    return result;
  } finally {
    await Promise.all(sources.map(s => s.snapshot.close()));
  }
}
