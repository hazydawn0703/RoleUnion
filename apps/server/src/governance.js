import { requirementView } from './requirements.js';

export function governanceFiles(project) {
  const needs = project.needs.map(need => requirementView(project, need));
  const files = [{ path: 'README.md', content: [
    '# ' + project.name + ' · 需求治理',
    '此目录由 RoleUnion 管理。需求、评审和实现记录随 Git 提交保留历史。',
    '评分 = 影响范围等级 × 发生频率等级 × 4（各 1–5 档，最高 100 分）。缺少用户依据时不评分。',
    'requirements/ 保存产品需求；changes/ 保存 PRD 及评审；index.json 保存对应关系。',
    '参考 https://github.com/Fission-AI/OpenSpec 的仓库内规格与改动记录模式。',
  ].join('\n\n') + '\n' }];
  for (const need of needs) files.push({ path: 'requirements/' + need.id + '.md', content: [
    '# ' + need.problem, '需求 ID：' + need.id, '实现状态：' + need.implementationStatus,
    '优先级：' + (need.priorityScore === null ? '待补充' : need.priorityScore + '/100'),
    '## 使用场景\n\n' + need.context, '## 期望结果\n\n' + need.outcome,
    '## 影响范围\n\n' + (need.assessment ? need.assessment.impact.description + '\n\n> ' + need.assessment.impact.quote : '待用户补充'),
    '## 发生频率\n\n' + (need.assessment ? need.assessment.frequency.description + '\n\n> ' + need.assessment.frequency.quote : '待用户补充'),
    '## 实现记录\n\n' + JSON.stringify(need.implementationHistory || [], null, 2),
  ].join('\n\n') + '\n' });
  for (const draft of project.drafts) files.push({ path: 'changes/' + draft.id + '.json', content: JSON.stringify(draft, null, 2) + '\n' });
  files.push({ path: 'index.json', content: JSON.stringify({
    projectId: project.id, repository: project.repo.name, codeSha: project.sha,
    requirements: needs.map(need => ({ id: need.id, problem: need.problem, assessment: need.assessment,
      priorityScore: need.priorityScore, status: need.implementationStatus, implementation: need.implementation,
      candidates: [...new Set((need.analysis?.parts || []).map(part => project.grouping[part.id]).filter(Boolean))],
      drafts: project.drafts.filter(draft => draft.versions.some(v => v.context.parts.some(p => p.needId === need.id))).map(d => d.id),
    })),
  }, null, 2) + '\n' });
  return files;
}

export async function writeGovernance(client, repo, branch, projectId, files) {
  const [owner, name] = repo.name.split('/');
  const options = { owner, repo: name, request: { signal: AbortSignal.timeout(30_000) } };
  const ref = 'heads/roleunion/governance/' + projectId;
  let head;
  try {
    head = (await client.rest.git.getRef({ ...options, ref })).data.object.sha;
  } catch (error) {
    if (error.status !== 404) throw error;
    const base = (await client.rest.repos.getCommit({ ...options, ref: branch })).data.sha;
    head = (await client.rest.git.createRef({ ...options, ref: 'refs/' + ref, sha: base })).data.object.sha;
  }
  const parent = (await client.rest.git.getCommit({ ...options, commit_sha: head })).data;
  const subtree = (await client.rest.git.createTree({ ...options, tree: files.map(file => ({ ...file, mode: '100644', type: 'blob' })) })).data;
  const tree = (await client.rest.git.createTree({ ...options, base_tree: parent.tree.sha,
    tree: [{ path: 'governance/roleunion/' + projectId, mode: '040000', type: 'tree', sha: subtree.sha }] })).data;
  if (tree.sha === parent.tree.sha) return head;
  const commit = (await client.rest.git.createCommit({ ...options, message: 'Record RoleUnion requirements and implementation status',
    tree: tree.sha, parents: [head] })).data;
  await client.rest.git.updateRef({ ...options, ref, sha: commit.sha, force: false });
  return commit.sha;
}
