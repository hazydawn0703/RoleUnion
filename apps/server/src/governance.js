import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { requireThat } from './http.js';
import { specificationPath, validateSpecification, validateChange } from './spec-validation.mjs';

const text = z.string().trim().min(1).max(48_000);
export const pullInput = {
  baseSha: z.string().regex(/^[a-f0-9]{40}$/),
  confirmed: z.literal(true),
};
export const takeoverInput = {
  ...pullInput,
  specifications: z.array(z.object({ path: z.string().regex(specificationPath), content: text })).max(40),
  agents: z.string().max(48_000),
  transition: z.string().trim().min(1).max(6000),
  retireOpenSpec: z.boolean(),
};
export const changeInput = {
  ...pullInput,
  draftId: z.uuid(),
  versionId: z.uuid(),
  specifications: takeoverInput.specifications.min(1),
  design: text,
  tasks: z.array(z.string().trim().min(1).max(1000)).min(1).max(30),
};
const marker = 'RoleUnion/governance.json';
const validator = 'RoleUnion/validate.mjs';
export const changePath = id => 'RoleUnion/changes/' + id + '/change.json';
const json = data => JSON.stringify(data, null, 2) + '\n';
const activeOpenSpec = path => (path.startsWith('openspec/') && !path.startsWith('openspec/changes/archive/'))
  || /^\.(?:agents|claude|codex|cursor|workbuddy)\/(?:skills|commands)\/(?:openspec[-/]|opsx\/)/.test(path);
const governanceFile = file => file.type === 'blob' && ['100644', '100755'].includes(file.mode);

export async function inspectRepository(github, repo) {
  const snapshot = await github.open(repo);
  const { paths, truncated } = await snapshot.files(governanceFile);
  const legacyProjectIds = [...new Set(paths.map(path => /^RoleUnion\/projects\/([^/]+)\//.exec(path)?.[1]).filter(Boolean))];
  const relevant = paths.filter(path => !path.startsWith('RoleUnion/projects/') && (
    /(^|\/)(AGENTS\.md|README\.md|[^/]*roadmap[^/]*\.md)$/i.test(path)
    || /^docs\/.+\.(?:md|rst|txt)$/i.test(path)
    || activeOpenSpec(path) || /^(RoleUnion\/(?:specs|changes)|docs\/specs|\.github\/workflows)\//.test(path) || path === marker));
  return { snapshot, paths, relevant, truncated, legacyProjectIds };
}

function checkSpec(content) {
  try { validateSpecification(content); }
  catch (error) { requireThat(false, 422, error.message); }
}

function checkSpecifications(specifications) {
  requireThat(new Set(specifications.map(file => file.path)).size === specifications.length, 422, '规格路径重复。');
  specifications.forEach(file => checkSpec(file.content));
}

export async function proposeTakeover(github, project, input, key) {
  const { snapshot, paths, truncated } = await inspectRepository(github, project.repo);
  requireThat(!truncated && snapshot.sha === input.baseSha, 409, '规格清单不完整或基准已变化，请重新勘察仓库。');
  requireThat(!paths.includes(marker), 409, '仓库已有 RoleUnion 规格治理配置。');
  const openSpec = paths.filter(activeOpenSpec);
  requireThat(!openSpec.length || input.retireOpenSpec, 409, '请确认如何处理现有 OpenSpec。');
  requireThat(!openSpec.some(path => /^openspec\/changes\/[^/]+\//.test(path)), 409, '请先完成并归档在途 OpenSpec 变更，再提交接管 PR。');
  requireThat(!openSpec.some(path => path.startsWith('openspec/specs/')) || input.specifications.length > 0,
    422, '请在接管 PR 中提供原有规格的目标基线。');
  checkSpecifications(input.specifications);
  const record = { projectId: project.id, repositoryId: project.repo.id, transition: input.transition,
    specs: input.specifications.map(file => file.path), retiredOpenSpec: input.retireOpenSpec };
  const files = [...input.specifications, ...openSpec.map(path => ({ path, content: null })),
    { path: marker, content: json(record) },
    { path: validator, content: readFileSync(new URL('./spec-validation.mjs', import.meta.url), 'utf8') },
    { path: 'AGENTS.md', content: input.agents.trimEnd() + '\n\n## RoleUnion 规格治理\n\n'
      + '默认分支的 RoleUnion/specs 是现行规格。先通过 RoleUnion MCP 读取已采纳的 PRD，再发起工程变更。'
      + '在同一个 PR 中更新规格、设计、任务、实现和测试，填写逐项验收证据。'
      + '在名为 roleunion 的 PR 检查中运行 node RoleUnion/validate.mjs RoleUnion/changes/<变更 ID>/change.json 和相关项目测试。'
      + '合并使规格生效，发布证据在 RoleUnion 另行登记。\n' },
  ];
  const pull = await github.draftPull(project.repo, { branch: 'roleunion/takeover-' + project.id + '-' + key,
    baseSha: input.baseSha, title: '接入 RoleUnion 规格治理', body: input.transition, files });
  return { ...record, baseSha: input.baseSha, pull };
}

export async function proposeChange(github, project, version, input) {
  checkSpecifications(input.specifications);
  const base = await github.open(project.repo);
  requireThat(base.sha === input.baseSha, 409, '默认分支已前进，请重新勘察后提交。');
  const manifest = await readJson(base, marker);
  requireThat(manifest?.projectId === project.id && manifest.repositoryId === project.repo.id, 409, '当前默认分支缺少项目的接管记录。');
  const changeId = input.versionId;
  const scenarios = [...new Map(version.context.parts.flatMap(part => part.acceptanceCriteria)
    .map(item => [JSON.stringify(item), item])).values()];
  requireThat(scenarios.length > 0, 422, 'PRD 版本缺少验收场景。');
  const approvedAcceptance = version.sections.acceptance;
  const code = project.drafts.find(draft => draft.id === input.draftId)?.allocation?.code;
  const record = { id: changeId, projectId: project.id, draftId: input.draftId, versionId: input.versionId,
    ...(code && { requirement_number: code }),
    specs: input.specifications.map(file => file.path), scenarios, approvedAcceptance };
  const files = [...input.specifications, { path: changePath(changeId), content: json({
    ...record, design: input.design, tasks: input.tasks.map(description => ({ description, done: false })),
    acceptance: scenarios.map(item => ({ ...item, evidence: '' })), approvedAcceptanceEvidence: '',
  }) }];
  const pull = await github.draftPull(project.repo, { branch: 'roleunion/change-' + project.id + '-' + changeId,
    baseSha: input.baseSha, title: 'RoleUnion 变更 · ' + (code ? code + ' · ' : '') + version.sections.title,
    body: '已采纳 PRD 版本 ' + input.versionId + '\n\n' + version.sections.acceptance, files });
  return { ...record, pull };
}

async function readJson(snapshot, path) {
  const raw = await snapshot.read(path);
  try { return JSON.parse(raw); }
  catch { requireThat(false, 422, '仓库记录不是有效的 JSON。'); }
}

export async function refreshPull(github, repo, record, takeover = false) {
  const pull = await github.pull(repo, record.pull.number);
  requireThat(pull.branch === record.pull.branch, 409, 'PR 的工作分支已变化。');
  if (pull.state !== 'merged') return { ...record, pull };
  const snapshot = await github.open(repo, repo.branch, pull.mergeSha);
  requireThat(snapshot.sha === pull.mergeSha && snapshot.defaultBranch === pull.base, 409, '无法验证合并提交。');
  if (takeover) {
    const manifest = await readJson(snapshot, marker);
    requireThat(manifest?.projectId === record.projectId && manifest.repositoryId === repo.id, 409, '合并提交缺少匹配的接管记录。');
    if (record.retiredOpenSpec) {
      const { paths, truncated } = await snapshot.files(governanceFile);
      requireThat(!truncated && !paths.some(activeOpenSpec), 409, '合并提交仍存在活跃 OpenSpec 文件。');
    }
    await snapshot.read(validator);
  } else {
    const change = await readJson(snapshot, changePath(record.id));
    requireThat(change?.id === record.id && change.projectId === record.projectId && change.draftId === record.draftId
      && change.versionId === record.versionId && change.requirement_number === record.requirement_number
      && change.approvedAcceptance === record.approvedAcceptance
      && JSON.stringify(change.scenarios) === JSON.stringify(record.scenarios)
      && JSON.stringify(change.specs) === JSON.stringify(record.specs), 409, '合并提交中的变更与采纳版本不一致。');
    try { validateChange(change); } catch (error) { requireThat(false, 422, error.message); }
    await github.verifyChangeCheck(repo, pull.headSha);
  }
  for (const path of record.specs) checkSpec(await snapshot.read(path));
  return { ...record, pull };
}
