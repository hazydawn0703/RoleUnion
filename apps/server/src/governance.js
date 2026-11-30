import { requirementView } from './requirements.js';

const json = value => JSON.stringify(value, null, 2) + '\n';
const sections = { problem: '用户问题', userScenarios: '适用场景', currentBehavior: '当前行为',
  desiredBehavior: '目标行为', scope: '改动范围', acceptance: '验收条件', openQuestions: '待核实与取舍' };

export function governanceFiles(project) {
  const needs = project.needs.map(need => requirementView(project, need));
  const files = [{ path: 'README.md', content: [
    '# ' + project.name + ' · 需求治理',
    '此目录由 RoleUnion 管理。需求、评审和实现记录随 Git 提交保留历史。',
    '评分 = 影响范围等级 × 发生频率等级 × 4（各 1–5 档，最高 100 分）。缺少用户依据时不评分。',
    'plans/<规划版本 ID>/plan.md 保存产品规划，sources.json 保存原始内容和来源。',
    'requirements/<需求 ID>/requirement.md 保存产品需求，record.json 保存依据与处理记录。',
    'prds/<PRD ID>/versions/<版本 ID>.md 保存每版 PRD，record.json 保存完整版本、证据与评审。',
    'index.json 标明当前规划版本、文件路径，以及需求、候选改动与 PRD 的对应关系。所有文本为 UTF-8。',
    '参考 https://github.com/Fission-AI/OpenSpec 的仓库内规格与改动记录模式。',
  ].join('\n\n') + '\n' }];
  for (const plan of project.plans) {
    const path = 'plans/' + plan.id + '/';
    files.push({ path: path + 'plan.md', content: [
      '# 产品规划', '规划版本：' + plan.id, '创建时间：' + plan.createdAt,
      ...plan.sources.map(source => ['## ' + (source.title || source.path),
        source.type === 'repository' ? '来源：' + source.path + '\n\n代码提交：' + source.sha : '来源：项目内录入',
        source.text].join('\n\n')),
    ].join('\n\n') + '\n' }, { path: path + 'sources.json', content: json(plan) });
  }
  for (const need of needs) files.push({ path: 'requirements/' + need.id + '/requirement.md', content: [
    '# ' + need.problem, '需求 ID：' + need.id, '实现状态：' + need.implementationStatus,
    '优先级：' + (need.priorityScore === null ? '待补充' : need.priorityScore + '/100'),
    '## 使用场景\n\n' + need.context, '## 期望结果\n\n' + need.outcome,
    '## 影响范围\n\n' + (need.assessment ? need.assessment.impact.description + '\n\n> ' + need.assessment.impact.quote : '待用户补充'),
    '## 发生频率\n\n' + (need.assessment ? need.assessment.frequency.description + '\n\n> ' + need.assessment.frequency.quote : '待用户补充'),
    '## 实现记录\n\n' + JSON.stringify(need.implementationHistory || [], null, 2),
  ].join('\n\n') + '\n' }, { path: 'requirements/' + need.id + '/record.json', content: json(need) });
  for (const draft of project.drafts) {
    const path = 'prds/' + draft.id + '/';
    files.push({ path: path + 'record.json', content: json(draft) });
    for (const version of draft.versions) files.push({ path: path + 'versions/' + version.id + '.md', content: [
      '# ' + version.sections.title, 'PRD ID：' + draft.id, '版本 ID：' + version.id,
      '规划版本：' + version.context.planId, '代码提交：' + version.context.sha,
      '完整证据与评审：[record.json](../record.json)',
      ...Object.entries(sections).map(([key, label]) => '## ' + label + '\n\n' + (version.sections[key] || '无')),
      '## 关联需求\n\n' + [...new Set(version.context.parts.map(part => part.needId))]
        .map(id => '- [' + id + '](../../../requirements/' + id + '/requirement.md)').join('\n'),
    ].join('\n\n') + '\n' });
  }
  files.push({ path: 'index.json', content: JSON.stringify({
    projectId: project.id, repository: project.repo.name, codeSha: project.sha,
    currentPlanId: project.planId,
    plans: project.plans.map(plan => ({ id: plan.id, path: 'plans/' + plan.id + '/plan.md', sources: 'plans/' + plan.id + '/sources.json' })),
    prds: project.drafts.map(draft => ({ id: draft.id, record: 'prds/' + draft.id + '/record.json',
      versions: draft.versions.map(version => ({ id: version.id, path: 'prds/' + draft.id + '/versions/' + version.id + '.md' })) })),
    requirements: needs.map(need => ({ id: need.id, problem: need.problem, assessment: need.assessment,
      path: 'requirements/' + need.id + '/requirement.md', record: 'requirements/' + need.id + '/record.json',
      priorityScore: need.priorityScore, status: need.implementationStatus, implementation: need.implementation,
      candidates: [...new Set((need.analysis?.parts || []).map(part => project.grouping[part.id]).filter(Boolean))],
      drafts: project.drafts.filter(draft => draft.versions.some(v => v.context.parts.some(p => p.needId === need.id))).map(d => d.id),
    })),
  }, null, 2) + '\n' });
  return files.map(file => ({ ...file, content: file.content.replaceAll('\r\n', '\n') }));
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
    tree: [{ path: 'RoleUnion/projects/' + projectId, mode: '040000', type: 'tree', sha: subtree.sha }] })).data;
  if (tree.sha === parent.tree.sha) return head;
  const commit = (await client.rest.git.createCommit({ ...options, message: 'Record RoleUnion requirements and implementation status',
    tree: tree.sha, parents: [head] })).data;
  await client.rest.git.updateRef({ ...options, ref, sha: commit.sha, force: false });
  return commit.sha;
}
