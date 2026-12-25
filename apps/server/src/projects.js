import { updateOpportunity, opportunityFor } from './portfolio.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { measureAnalysis, measureRepository } from './analysisMetrics.js';
import { inventoryScope } from './repositoryInventory.js';
import { collectCode, draftSections, complaint, acceptanceCriteria } from './analysis.js';
import { requirementView, implementationStatuses, removeUnreviewedDrafts, hasAssessment, requireAssessment, assessmentSchema } from './requirements.js';
import { HttpError, requireThat } from './http.js';
import { changeInput, proposeChange, proposeTakeover, refreshPull, takeoverInput } from './governance.js';

import { messageInput } from './screenshots.js';
import { activeLink, canAnalyze, saveGoal, goalSnapshot, goalFor, manualLink, recordEvidence,
  recordReview, reviewData, pendingFollowups, registerFollowup, answerFollowup } from './goals.js';
import { accepted, changePeer, matchNeed, gather, sourcesFor, lead, opportunityBoard, strategyKey } from './opportunities.js';

const workspace = 'discovery';
const defaultPermissions = {
  editor: ['planning', 'review', 'delivery'],
  connector: ['repository', 'takeover', 'delivery'],
};
const grants = role => z.array(z.enum(defaultPermissions[role])).refine(keys => new Set(keys).size === keys.length);
const roleSettings = z.strictObject({
  revision: z.int().nonnegative(),
  editor: grants('editor'),
  connector: grants('connector'),
});
const commandPermission = {
  'edit-project': 'planning', refresh: 'planning', 'decide-draft': 'review',
  'start-change': 'delivery', 'refresh-delivery': 'delivery',
  'connect-repository': 'repository', 'disconnect-repository': 'repository', takeover: 'takeover',
};

function permissions(project, role) {
  if (role === 'owner') return [...new Set(Object.values(defaultPermissions).flat())];
  if (role === 'viewer' || role === 'invited') return [];
  return (project.rolePermissions ?? defaultPermissions)[role];
}

function approved(project) {
  return project.drafts.flatMap(draft => {
    const decision = draft.decisions.at(-1);
    if (decision?.verdict !== 'accepted') return [];
    return [{ draftId: draft.id, versionId: decision.versionId, title: find(draft.versions, decision.versionId).sections.title }];
  });
}

const id = z.uuid();
const short = z.string().trim().min(1).max(240);
const multiline = z.string().trim().min(1).max(24_000);
const sourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('inline'), title: short, text: multiline }),
  z.object({ type: z.literal('repository'), path: short.regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+\.(?:md|txt|rst)$/i) }),
]);
const sourcesSchema = z.array(sourceSchema).min(1).max(5);
const now = () => new Date().toISOString();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function find(items, id, message = '找不到这条记录。') {
  const item = items.find(item => item.id === id);
  requireThat(item, 404, message);
  return item;
}

function decisionFor(project, need) {
  const decision = need.decisions.at(-1);
  if (decision?.planId === project.planId) return decision;
  return null;
}

function activeCandidates(project) {
  if (!project.repo) return [];
  const byPart = new Map();
  for (const need of project.needs) {
    if (!hasAssessment(need) || !lead(project, need) || !canAnalyze(project, need) || decisionFor(project, need)?.verdict !== 'accepted'
      || need.analysis?.sha !== project.sha || need.analysis.decisionId !== decisionFor(project, need).id) continue;
    for (const part of need.analysis.parts) {
      if (part.kind === 'change') byPart.set(part.id, { need, part });
    }
  }
  const candidates = [];
  const groups = new Map();
  for (const [partId, groupId] of Object.entries(project.grouping)) {
    if (!byPart.has(partId)) continue;
    if (!groups.has(groupId)) groups.set(groupId, []);
    groups.get(groupId).push(byPart.get(partId));
  }
  for (const [id, parts] of groups) candidates.push({ id, title: parts[0].part.title, parts });
  return candidates;
}

function draftContext(project, candidateIds, primary) {
  const active = activeCandidates(project);
  const selected = candidateIds.map(id => find(active, id, '改动已变化，请重新选择。'));
  const parts = selected.flatMap(candidate => candidate.parts.flatMap(({ need: source, part }) => sourcesFor(project, source).map(need => ({
    opportunityId: need.opportunityId,
    id: part.id,
    candidateId: candidate.id,
    needId: need.id,
    raw: need.quotes,
    problem: need.problem,
    context: need.context,
    outcome: need.outcome,
    acceptanceCriteria: need.acceptanceCriteria,
    assessment: need.assessment,
    priorityScore: requirementView(project, need).priorityScore,
    planning: decisionFor(project, need),
    link: activeLink(project, need),
    part,
  }))));
  const needIds = new Set(parts.map(part => part.needId));
  const unresolved = project.needs.filter(need => needIds.has(need.id))
    .flatMap(need => (need.analysis?.parts ?? []).filter(part => part.kind === 'verify')
      .map(part => ({ needId: need.id, title: part.title, reason: part.reason, references: part.references })));
  const opportunities = [...new Set(parts.map(p => p.opportunityId))].map(key => {
    const o = project.opportunities?.find(o => o.id === key);
    const decision = o?.history.findLast(e=>e.type === '决策');
    requireThat(o?.stage === '投入' && decision?.strategy === strategyKey(project) && decision.primary === parts.find(p=>p.opportunityId === key).link?.primary, 409, '请先由负责人在产品规划中确认机会投入。');
    return { id: o.id, title: o.title, decision };
  });
  return { parts, opportunities, unresolved, planId: project.planId, sha: project.sha, candidateIds,
    goals: goalSnapshot(project, parts, primary) };
}

function publicConversation(conversation, project) {
  return {
    id: conversation.id, messages: conversation.messages,
    proposed: conversation.proposed, proposalId: conversation.proposalId,
    submitted: Boolean(conversation.items),
    outcomes: conversation.items?.map(({ kind, id }) => {
      if (kind === 'bug') return { problem: find(project.bugs, id).problem, status: 'reported' };
      const need = find(project.needs, id);
      return { problem: need.problem, status: requirementView(project, need).implementationStatus };
    }),
  };
}

export function createProjects({ github, gitlab, deployKeys, analysis, storage }) {
  const all = () => storage.listProjects(workspace);
  const disconnecting = new Set();
  const repositoryWrites = new Set();
  const save = project => storage.saveProject(workspace, project);
  function read(id) {
    const project = storage.getProject(workspace, id);
    requireThat(project, 404, '找不到项目。');
    return project;
  }
  function roleOf(project, user) {
    if (project.owner === user.id) return 'owner';
    const member = project.members?.find(item => item.id === user.id);
    return member?.pending ? 'invited' : member?.role;
  }

  function accessible(user, projectId, roles) {
    const project = read(projectId);
    const role = roleOf(project, user);
    requireThat(role, 404, '找不到项目。');
    requireThat(!roles || roles.includes(role), 403, '当前项目角色无权执行此操作。');
    return project;
  }
  function acceptedVersion(project, draftId, versionId) {
    const draft = find(project.drafts, draftId);
    const version = find(draft.versions, versionId);
    requireThat(draft.decisions.at(-1)?.verdict === 'accepted' && draft.decisions.at(-1).versionId === versionId,
      409, '请选择已采纳的 PRD 版本。');
    for (const item of version.context.parts) {
      requireAssessment(item);
      requireAssessment(find(project.needs, item.needId));
    }
    return version;
  }

  async function requireRepositoryWriter(user, project) {
    requireThat(project.repo, 409, '请先关联仓库。');
    const repos = await github.repositories(user);
    requireThat(repos.some(repo => repo.id === project.repo.id && repo.installation === project.repo.installation),
      403, '当前用户或 GitHub App 已失去仓库访问权限。');
  }
  function invited(projectId, invite) {
    const project = read(projectId);
    requireThat(project.invite === invite, 404, '提交链接无效。');
    return project;
  }
  function ownedConversation(project, userId, conversationId) {
    const conversation = find(project.conversations, conversationId);
    requireThat(conversation.userId === userId, 404, '找不到这段对话。');
    return conversation;
  }
  function view(project, user) {
    const role = roleOf(project, user);
    const { id, name, repo, branch, sha, members = [], operations, grouping, groupingHistory, governance, ...rest } = project;
    if (role === 'invited') {
      const offeredRole = members.find(m => m.id === user.id).role;
      return { id, name, role, offeredRole, permissions: permissions(project, offeredRole) };
    }
    if (role === 'viewer') return {
      id, name, role, permissions: [], approved: approved(project),
      needs: project.needs.map(need => ({ problem: need.problem, status: requirementView(project, need).implementationStatus })),
    };
    const summary = { id, name, repo, branch, sha, role, permissions: permissions(project, role),
      revision: project.revision, takeover: project.takeover, changes: project.changes };
    if (role === 'connector') return summary;
    return { ...summary, ...rest, multiRepository: Boolean(inventoryScope(repo)),
      opportunities: opportunityBoard(project),
      goals: project.goals.map(goal => ({ ...goal, review: reviewData(project, goal) })),
      needs: project.needs.map(need => ({ ...requirementView(project, need),
        link: accepted(project, need) ? activeLink(project, need) : null,
        opportunity: accepted(project, need) && !activeLink(project, need)?.primary })),
      drafts: project.drafts.map(draft => ({ ...draft, versions: draft.versions.map(version => ({ ...version,
        blocked: version.context.parts.some(item => !hasAssessment(item) || !hasAssessment(find(project.needs, item.needId))),
      })) })),
      conversations: project.conversations.filter(c => c.items || project.needs.some(n => n.conversationId === c.id))
        .map(({ id, messages }) => ({ id, messages })),
      members: role === 'owner' ? members : undefined,
      rolePermissions: role === 'owner' ? project.rolePermissions ?? defaultPermissions : undefined,
      candidates: activeCandidates(project), canUndoGroup: Boolean(groupingHistory.length) };
  }

  async function mutate(load, key, operation, perform) {
    const project = load();
    const existing = project.operations[key];
    if (existing) {
      requireThat(existing.operation === operation, 409, '此请求编号已被用于其他操作。');
      return existing.result;
    }
    const revision = project.revision;
    const result = await perform(project);
    const latest = load();
    if (latest.operations[key]?.operation === operation) return latest.operations[key].result;
    requireThat(latest.revision === revision, 409, '项目已更新，请重试。');
    project.operations[key] = { operation, result };
    project.revision += 1;
    save(project);
    return result;
  }

  async function callModel(call) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.warn('Model operation failed:', error.name, error.message?.match(/^Model HTTP \d+$/)?.[0] || '');
      throw new HttpError(502, '模型暂时无法完成分析，请重试。');
    }
  }

  function openSnapshot(project, pinnedSha, accountId) {
    if (project.repo.type === 'gitlab') {
      requireThat(gitlab, 403, 'GitLab 仓库授权尚未启用。');
      return gitlab.open(project.repo, project.branch, pinnedSha, accountId);
    }
    const reader = project.repo.type === 'deploy-key' ? deployKeys : github;
    return reader.open(project.repo, project.branch, pinnedSha);
  }
  async function refresh(project, sources) {
    requireThat(project.repo || sources.every(source => source.type === 'inline'), 422, '连接仓库后可选择仓库内的规划文件。');
    const snapshot = project.repo ? await openSnapshot(project) : null;
    const plans = [];
    try {
      for (const source of sources) {
        plans.push(source.type === 'inline' ? { ...source } :
          { ...source, text: await snapshot.read(source.path), sha: snapshot.sha });
      }
    } finally {
      await snapshot?.close?.();
    }
    requireThat(plans.every(plan => plan.text.trim()), 422, '规划文档不能为空。');
    requireThat(plans.reduce((sum, plan) => sum + plan.text.length, 0) <= 48_000, 422, '有效规划合计最多 48,000 个字符。');
    const fingerprint = digest(plans.map(({ sha, ...content }) => content));
    if (project.planFingerprint !== fingerprint) {
      project.planId = randomUUID();
      project.plans.push({ id: project.planId, createdAt: now(), sources: plans });
      project.planFingerprint = fingerprint;
    }
    project.sha = snapshot?.sha ?? null;
    project.sources = sources;
    project.refreshedAt = now();
  }

  async function classify(project, need) {
    requireAssessment(need);
    const current = decisionFor(project, need);
    if (current) return current;
    const plans = project.plans.find(plan => plan.id === project.planId).sources;
    const { problem, context, outcome, quotes } = need;
    const result = await callModel(() => analysis.classify({ problem, context, outcome, quotes }, plans));
    const decision = { ...result, id: randomUUID(), planId: project.planId, by: 'model', at: now() };
    need.decisions.push(decision);
    return decision;
  }

  async function analyze(project, need) {
    requireAssessment(need);
    const decision = decisionFor(project, need);
    requireThat(decision?.verdict === 'accepted', 409, '先确认需求符合当前规划。');
    if (!need.work.refresh && !inventoryScope(project.repo) && need.analysis?.sha === project.sha && need.analysis.decisionId === decision.id) return need.analysis;
    const { problem, context, outcome, quotes } = need;
    const input = { problem, context, outcome, quotes, opportunity: opportunityFor(project,need)?.title,
      evidence: sourcesFor(project,need).slice(-30).map(({ problem, context, outcome, quotes }) => ({ problem, context, outcome, quotes })) };
    const snapshot = await measureRepository(project.repo.name, () => openSnapshot(project, project.sha, need.work.accountId));
    let contextFiles;
    try {
      contextFiles = await callModel(() => collectCode(snapshot, input, analysis, {
        repo: project.repo, gitlab, accountId: need.work.accountId ?? project.repo.accountId,
      }));
    } finally {
      await snapshot.close?.();
    }
    const candidates = activeCandidates(project).map(({ id, title, parts }) => ({
      id, title, parts: parts.map(({ need, part }) => ({ goal: part.goal, change: part.change, scenario: need.context })),
    }));
    const generated = await callModel(() => analysis.analyze(input, contextFiles, candidates));
    const valid = new Set(candidates.map(candidate => candidate.id));
    for (const old of need.analysis?.parts || []) delete project.grouping[old.id];
    const parts = generated.parts.map(({ mergeWith, ...result }) => {
      const part = { ...result, id: randomUUID(), suggestedMerge: null };
      if (part.kind === 'change') {
        project.grouping[part.id] = randomUUID();
        if (valid.has(mergeWith)) part.suggestedMerge = mergeWith;
      }
      return part;
    });
    need.analysis = { id: randomUUID(), sha: snapshot.sha, decisionId: decision.id, at: now(), summary: generated.summary,
      coverage: { ...contextFiles.coverage, evidence: parts.reduce((n, part) => n + part.references.length, 0) }, files: contextFiles.files.map(file => file.path), parts };
    project.groupingHistory = [];
    return need.analysis;
  }

  const repoInput = z.object({
    repoId: z.int().positive(), installation: z.int().positive(), branch: short, baseSha: short.optional(),
  });

  const workers = new Set();

  function runQueue(projectId) {
    if (workers.has(projectId) || disconnecting.has(projectId)) return;
    workers.add(projectId);
    async function processQueue() {
      try {
        while (true) {
          const project = read(projectId);
          const queued = project.needs.find(need => need.work?.status === 'queued');
          if (!queued) return;
          const metrics = {};
          try {
            await mutate(() => read(projectId), queued.work.id + '/planning/' + project.planId, 'planning/' + queued.id, async current => {
              const need = find(current.needs, queued.id);
              requireThat(need.work.id === queued.work.id, 409, '任务已更新。');
              const decision = await classify(current, need);
              if (decision.verdict === 'accepted') {
                await matchNeed(current, need, data => callModel(() => analysis.matchGoals(data)), queue);
                gather(current, need);
              }
              return {};
            });
            await mutate(() => read(projectId), queued.work.id, 'process/' + queued.id, async current => {
              const need = find(current.needs, queued.id);
              requireAssessment(need);
              const decision = decisionFor(current, need);
              requireThat(decision, 409, '规划已更新。');
              requireThat(need.work.id === queued.work.id, 409, '任务已更新。');
              const eligible = decision.verdict === 'accepted' && canAnalyze(current, need) && lead(current, need);
              if (eligible && !current.repo) {
                need.work.status = 'waiting-repository';
              } else {
                if (eligible) {
                  const previous = need.analysis;
                  await measureAnalysis(metrics, () => analyze(current, need));
                  if (need.analysis !== previous) need.analysis.metrics = metrics;
                }
                need.work.status = 'done';
              }
              return {};
            });
          } catch (error) {
            if (error.status === 409) continue;
            const latest = read(projectId);
            const need = find(latest.needs, queued.id);
            if (need.work.id !== queued.work.id) continue;
            need.work.status = 'failed';
            if (metrics.startedAt) need.work.metrics = metrics;
            need.work.error = error instanceof HttpError ? error.message : '处理失败，请重试。';
            latest.revision += 1;
            save(latest);
          }
        }
      } finally {
        workers.delete(projectId);
      }
    }
    processQueue().catch(error => console.error('Queue failed:', error.name, error.code || ''));
  }

  function queue(need) {
    need.work = hasAssessment(need) ? { id: randomUUID(), status: 'queued' }
      : { id: randomUUID(), status: 'blocked', error: '请先补齐影响范围和发生频率。' };
  }

  async function connectRepository(project, user, input) {
    requireThat(!repositoryWrites.has(project.id) && !disconnecting.has(project.id), 409, '仓库操作正在进行，请稍后重试。');
    repositoryWrites.add(project.id);
    try {
      const repos = await github.repositories(user);
      const repo = repos.find(r => r.id === input.repoId && r.installation === input.installation);
      requireThat(repo, 403, '请选择你有写权限且已授予 GitHub App Contents 读取权限的仓库。');
      project.repo = repo;
      project.branch = input.branch;
      await refresh(project, project.sources);
      requireThat(!input.baseSha || project.sha === input.baseSha, 409, '默认分支已更新，请重新勘察。');
    } finally {
      repositoryWrites.delete(project.id);
    }
  }

  return {
    resume() {
      all().filter(project => project.needs.some(need => need.work?.status === 'queued'))
        .forEach(project => runQueue(project.id));
    },
    list(user) {
      return all().flatMap(p => {
        const role = roleOf(p, user);
        if (!role) return [];
        const summary = { id: p.id, name: p.name, role, permissions: permissions(p, role) };
        if (role === 'invited') return [{ ...summary, repo: null }];
        if (role === 'viewer') return [{ ...summary, repo: null, needCount: p.needs.length }];
        return [{ ...summary, repo: p.repo?.name, revision: p.revision, takeover: p.takeover,
          needCount: p.needs.length, blockedCount: p.needs.filter(n => !hasAssessment(n)).length,
          ...(summary.permissions.includes('planning') && { sources: p.sources }) }];
      });
    },
    get(user, id) {
      return view(accessible(user, id), user);
    },
    approvedDraft(user, projectId, draftId, versionId) {
      const project = accessible(user, projectId, ['owner', 'editor', 'viewer']);
      const version = acceptedVersion(project, draftId, versionId);
      return { draftId, versionId, sections: version.sections, baseSha: version.context.sha,
        goals: version.context.goals.map(({ goalId, title, primary }) => ({ goalId, title, primary })),
        rationale: version.rationale,
        needIds: [...new Set(version.context.parts.map(item => item.needId))] };
    },
    approvedDrafts(user, projectId) {
      return approved(accessible(user, projectId, ['owner', 'editor', 'viewer']));
    },
    async create(user, input, key) {
      const existing = storage.getProject(workspace, key);
      if (existing) {
        requireThat(existing.owner === user.id, 409, '项目编号已使用。');
        return { id: existing.id };
      }
      const { name, sources, repository } = z.object({ name: short, sources: sourcesSchema, repository: repoInput }).strict().parse(input);
      const project = { id: key, workspace_id: workspace, owner: user.id, name, repo: null, branch: null, members: [],
        invite: randomUUID(), operations: {}, revision: 0, plans: [], conversations: [], needs: [],
        grouping: {}, groupingHistory: [], drafts: [], opportunities: [], goals: [], peers: {}, followups: [] };
      project.sources = sources;
      await connectRepository(project, user, repository);
      const latest = storage.getProject(workspace, key);
      requireThat(!latest || latest.owner === user.id, 409, '项目编号已使用。');
      if (!latest) save(project);
      return { id: project.id };
    },
    publicInfo(user, projectId, invite) {
      const project = invited(projectId, invite);
      return { name: project.name, userId: user.id, login: user.login, followups: pendingFollowups(project, user.id),
        latest: project.conversations.findLast(c => c.userId === user.id)?.id ?? null };
    },
    respond(userId, projectId, invite, conversationId, body, key) {
      return mutate(() => invited(projectId, invite), 'submitter/' + userId + '/' + key, 'respond/' + conversationId, project => {
        ownedConversation(project, userId, conversationId);
        return answerFollowup(project, userId, conversationId, body);
      });
    },
    conversation(userId, projectId, invite, conversationId) {
      const project = invited(projectId, invite);
      return publicConversation(ownedConversation(project, userId, conversationId), project);
    },
    start(userId, projectId, invite, key) {
      return mutate(() => invited(projectId, invite), `submitter/${userId}/${key}`, 'start', project => {
        const conversation = { id: randomUUID(), userId, memory: '', imageCount: 0, createdAt: now(), messages: [], proposed: [] };
        project.conversations.push(conversation);
        return { id: conversation.id };
      });
    },
    message(userId, projectId, invite, conversationId, body, key) {
      const { message, images } = messageInput.parse(body);
      return mutate(() => invited(projectId, invite), `submitter/${userId}/${key}`, 'message/' + conversationId, async project => {
        const conversation = ownedConversation(project, userId, conversationId);
        requireThat(!conversation.items, 409, '此对话已提交。');
        requireThat(conversation.imageCount + images.length <= 5, 422, '每段对话最多上传 5 张图片。');
        const userMessage = { role: 'user', text: message };
        if (images.length) {
          const { observations } = await callModel(() => analysis.inspectImages(images, message));
          Object.assign(userMessage, { observations, imageCount: images.length });
        }
        const history = [...conversation.messages.slice(-4), userMessage];
        const lookup = project.repo ? async action => {
          const snapshot = await openSnapshot(project, project.sha);
          try {
            return await analysis.investigate(snapshot, action, {
              repo: project.repo, gitlab, accountId: project.repo.accountId,
            });
          } finally {
            await snapshot.close?.();
          }
        } : null;
        const result = await callModel(() => analysis.clarify(history, conversation.memory, lookup));
        const original = [...conversation.messages, userMessage].filter(item => item.role === 'user');
        requireThat(result.needs.every(need => [...need.quotes, need.assessment.impact.quote, need.assessment.frequency.quote]
          .every(quote => original.some(item => item.text.includes(quote)))),
          502, '模型返回的引用无法在原话中找到，请重试。');
        conversation.messages.push(userMessage, { role: 'assistant', text: result.reply });
        conversation.memory = result.memory;
        conversation.imageCount += images.length;
        conversation.proposed = result.needs;
        conversation.proposalId = randomUUID();
        return { id: conversation.id };
      });
    },
    async submit(userId, projectId, invite, conversationId, body, key) {
      const load = () => invited(projectId, invite);
      await mutate(load, `submitter/${userId}/${key}`, 'submit/' + conversationId, project => {
        const conversation = ownedConversation(project, userId, conversationId);
        if (conversation.items) return {};
        requireThat(conversation.proposed.length && body.proposalId === conversation.proposalId, 409, '请先确认最新的需求和交付标准。');
        conversation.items = conversation.proposed.map(proposal => {
          const item = { ...complaint.parse(proposal), id: randomUUID(), conversationId, submittedAt: now() };
          if (item.kind === 'bug') {
            (project.bugs ??= []).push(item);
          } else {
            item.decisions = [];
            item.links = [];
            queue(item);
            project.needs.push(item);
          }
          return { id: item.id, kind: item.kind };
        });
        return {};
      });
      runQueue(projectId);
      return { id: conversationId };
    },
    async action(user, projectId, command, body, key) {
      if (command === 'delete-project') {
        const project = accessible(user, projectId, ['owner']);
        const input = z.object({ name: short, revision: z.int().nonnegative() }).strict().parse(body);
        requireThat(input.name === project.name, 422, '输入的项目名称不匹配。');
        requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
        requireThat(!repositoryWrites.has(projectId) && !workers.has(projectId)
          && !disconnecting.has(projectId), 409, '项目正在处理任务，请稍后再删除。');
        storage.deleteProject(workspace, projectId);
        return { id: projectId };
      }
      const roles = { 'invite-member': ['owner'], 'remove-member': ['owner'], 'set-role-permissions': ['owner'],
        'opportunity': ['owner'], 'link-goal': ['owner'], 'save-goal': ['owner'], 'review-goal': ['owner'],
        'disconnect-repository': ['owner', 'connector'],
        'takeover': ['owner', 'connector'], 'refresh-delivery': ['owner', 'editor', 'connector'],
        'accept-invite': ['invited', 'editor', 'connector', 'viewer'], 'connect-repository': ['owner', 'connector'] };
      const load = () => {
        const project = accessible(user, projectId, Object.hasOwn(roles, command) ? roles[command] : ['owner', 'editor']);
        if (Object.hasOwn(commandPermission, command)) {
          requireThat(permissions(project, roleOf(project, user)).includes(commandPermission[command]), 403, '当前角色没有此权限。');
        }
        return project;
      };
      const disconnect = command === 'disconnect-repository';
      const proposesPull = ['takeover', 'start-change'].includes(command);
      if (proposesPull) {
        load();
        requireThat(!repositoryWrites.has(projectId) && !disconnecting.has(projectId), 409, '仓库操作正在进行，请稍后重试。');
        repositoryWrites.add(projectId);
      }
      if (disconnect) {
        load();
        requireThat(!disconnecting.has(projectId), 409, '正在解除关联，请稍后重试。');
        disconnecting.add(projectId);
      }
      let result;
      try {
        result = await mutate(load, user.id + '/' + key, command, async project => {
          if (['save-goal', 'link-goal', 'record-evidence', 'assess-goal', 'review-goal'].includes(command)) {
            requireThat(body.revision === project.revision, 409, '项目已更新，请刷新后核对证据。');
          }
          switch (command) {
            case 'opportunity': {
              const strategy = strategyKey(project);
              const board = opportunityBoard(project);
              await updateOpportunity(project, project.needs, board, body, user.id, strategy, data => callModel(() =>
                analysis.opportunityAdvice({ ...data, goals: project.goals.filter(g => [data.primary,...data.related].includes(g.id))
                  .map(g => g.versions.at(-1)), strategy: project.plans.find(p => p.id === project.planId).sources,
                  analysis: project.needs.find(n => n.id === data.pending[0])?.analysis?.summary })));
              if (body.operation === 'move') {
                const item = find(project.needs,body.source);
                const old = board.find(o => o.id === body.id);
                const peer = sourcesFor(project,item).find(n => n !== item);
                if (peer) {
                  requireThat(activeLink(project,peer)?.primary === activeLink(project,item)?.primary,409,'请先统一主目标。');
                  changePeer(project,{needId:item.id,peerId:peer.id,connected:true},user.id);
                }
                for (const id of old.pending.filter(k => k !== item.id)) changePeer(project,{needId:item.id,peerId:id,connected:false},user.id);
                for (const n of project.needs.filter(n => old.pending.includes(n.id) || n.opportunityId === item.opportunityId)) {
                  if (lead(project,n)) queue(n);
                }
              } else if (body.operation === 'decide') {
                const item = project.needs.find(n => n.opportunityId === body.id && lead(project,n));
                if (item && canAnalyze(project,item) && !item.analysis) queue(item);
              }
              return {};
            }
            case 'save-goal': {
              const goal = saveGoal(project, body, user.id);
              project.needs.filter(n => {
                const link = n.links.at(-1);
                return accepted(project, n) && (!link || link.by === 'model' || link.mode === 'auto') &&
                  (!activeLink(project, n)?.primary || link.related.includes(goal.id));
              }).forEach(queue);
              return { id: goal.id };
            }
            case 'link-goal': {
              requireThat(body.mode !== 'extract' || project.owner === user.id, 403, '仅项目负责人可提取机会评估。');
              const need = find(project.needs,body.needId);
              for (const member of sourcesFor(project,need)) {
                manualLink(project,{ ...body, needId: member.id },user.id);
                gather(project,member);
                queue(member);
              }
              return {};
            }
            case 'record-evidence':
              recordEvidence(goalFor(project, body), body, user.id);
              return {};
            case 'assess-goal': {
              const goal = goalFor(project, body);
              const text = await callModel(() => analysis.assessGoal(reviewData(project, goal)));
              goal.analysis = { text, revision: project.revision + 1, at: now() };
              return {};
            }
            case 'review-goal': {
              const goal = goalFor(project, body);
              recordReview(project, goal, body, user.id);
              return {};
            }
            case 'takeover': {
              const input = z.object(takeoverInput).strict().parse(body);
              await requireRepositoryWriter(user, project);
              if (project.takeover) {
                project.takeover = await refreshPull(github, project.repo, project.takeover, true);
                if (project.takeover.pull.state !== 'closed') return project.takeover.pull;
              }
              project.takeover = await proposeTakeover(github, project, input, key);
              return project.takeover.pull;
            }
            case 'start-change': {
              const input = z.object(changeInput).strict().parse(body);
              await requireRepositoryWriter(user, project);
              requireThat(project.takeover, 409, '请先提交接管并合并接管 PR。');
              project.takeover = await refreshPull(github, project.repo, project.takeover, true);
              requireThat(project.takeover.pull.state === 'merged', 409, '接管 PR 尚未合并。');
              const version = acceptedVersion(project, input.draftId, input.versionId);
              project.changes ??= [];
              const existing = project.changes.find(change => change.id === input.versionId);
              if (existing) return (await refreshPull(github, project.repo, existing)).pull;
              const change = await proposeChange(github, project, version, input);
              project.changes.push(change);
              return change.pull;
            }
            case 'refresh-delivery': {
              if (project.takeover && project.takeover.pull.state !== 'merged') {
                project.takeover = await refreshPull(github, project.repo, project.takeover, true);
              }
              if (project.changes) project.changes = await Promise.all(project.changes.map(change =>
                change.pull.state === 'merged' ? change : refreshPull(github, project.repo, change)));
              return { takeover: project.takeover?.pull,
                changes: project.changes?.map(({ id, draftId, versionId, specs, pull }) => ({ id, draftId, versionId, specs, pull })) ?? [] };
            }
            case 'complete-assessment': {
              const input = z.object({ needId: id, assessment: assessmentSchema, source: short, confirmed: z.literal(true), revision: z.int().nonnegative() }).parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
              const need = find(project.needs, input.needId);
              need.assessment = input.assessment;
              need.assessmentConfirmation = { source: input.source, by: user.id, at: now() };
              removeUnreviewedDrafts(project, (need.analysis?.parts || []).map(p => project.grouping[p.id]).filter(Boolean));
              queue(need);
              return {};
            }
            case 'disconnect-repository': {
              const input = z.object({ revision: z.int().nonnegative(), repository: short }).parse(body);
              requireThat(input.revision === project.revision && project.repo?.name === input.repository, 409, '仓库关联已变化，请刷新后重试。');
              requireThat(!repositoryWrites.has(projectId) && !workers.has(projectId), 409, '正在处理此仓库，请稍后再解除关联。');
              const freeze = (sha, ref) => { ref.url = 'https://github.com/' + project.repo.name + '/blob/' + sha + '/' + ref.path.split('/').map(encodeURIComponent).join('/') + (ref.start ? '#L' + ref.start + '-L' + ref.end : ''); };
              for (const plan of project.plans) for (const source of plan.sources) if (source.type === 'repository' && !source.url) freeze(source.sha, source);
              for (const need of project.needs) {
                for (const part of need.analysis?.parts || []) for (const ref of part.references) if (!ref.url) freeze(need.analysis.sha, ref);
                if (need.work?.status === 'queued') need.work.status = 'waiting-repository';
              }
              for (const draft of project.drafts) for (const version of draft.versions) {
                for (const item of [...version.context.parts.map(p => p.part), ...version.context.unresolved]) {
                  for (const ref of item.references) if (!ref.url) freeze(version.context.sha, ref);
                }
              }
              (project.repositoryHistory ??= []).push({ repo: project.repo, branch: project.branch, sha: project.sha, takeover: project.takeover, changes: project.changes, groupingHistory: project.groupingHistory, by: user.id, at: now() });
              project.sources = project.plans.find(p => p.id === project.planId).sources.map(s => ({ type: 'inline', title: s.type === 'inline' ? s.title : s.path, text: s.text }));
              project.repo = null; project.branch = null; project.sha = null;
              delete project.takeover;
              delete project.changes;
              project.groupingHistory = [];
              delete project.pendingKey;
              return {};
            }
            case 'set-implementation': {
              const input = z.object({ needId: id, revision: z.int().nonnegative(), status: z.enum(implementationStatuses),
                reason: short, release: z.string().trim().max(1000) }).parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
              requireThat(input.status !== '已上线' || z.url({ protocol: /^https$/ }).safeParse(input.release).success,
                422, '已上线需求必须填写 HTTPS 发布或部署验证链接。');
              const need = find(project.needs, input.needId);
              requireAssessment(need);
              const members = body.opportunityId ? sourcesFor(project,need) : [need];
              if (body.opportunityId) requireThat(body.opportunityId === need.opportunityId && members.length,409,'机会已更新。');
              for (const item of members) {
                const followupId = input.status === '已上线' ? registerFollowup(project, item, input.release) : null;
                item.implementation = { status: input.status, reason: input.reason, release: input.release, followupId, by: user.id, at: now() };
                (item.implementationHistory ??= []).push(item.implementation);
              }
              return {};
            }
            case 'set-role-permissions': {
              const { revision, editor, connector } = roleSettings.parse(body);
              requireThat(project.revision === revision, 409, '项目已更新，请刷新后核对权限。');
              requireThat(!repositoryWrites.has(projectId) && !disconnecting.has(projectId), 409, '仓库操作进行中，请稍后再修改权限。');
              project.rolePermissions = { editor, connector };
              return {};
            }
            case 'invite-member': {
              const input = z.object({ login: short.regex(/^[a-zA-Z0-9_-]{1,100}$/), role: z.enum(['editor', 'connector', 'viewer']) }).parse(body);
              const account = await github.account(user, input.login);
              project.members ??= [];
              requireThat(account.id !== project.owner && !project.members.some(m => m.id === account.id), 409, '该账号已经在成员或邀请列表中。');
              project.members.push({ ...account, role: input.role, pending: true });
              return {};
            }
            case 'remove-member': {
              const member = find(project.members || [], short.parse(body.id));
              project.members = project.members.filter(m => m.id !== member.id);
              return {};
            }
            case 'accept-invite': {
              const member = find(project.members, user.id);
              requireThat(member.pending, 409, '已接受邀请。');
              member.pending = false;
              return {};
            }
            case 'connect-repository': {
              requireThat(!project.repo, 409, '请先解除当前仓库关联。');
              await connectRepository(project, user, repoInput.parse(body));
              project.needs.filter(n => n.work?.status === 'waiting-repository').forEach(queue);
              return {};
            }
            case 'edit-project': {
              const input = z.object({ name: short, sources: sourcesSchema, revision: z.int().nonnegative() }).strict().parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新页面后重新编辑。');
              project.name = input.name;
              if (digest(input.sources) !== digest(project.sources)) {
                await refresh(project, input.sources);
                project.needs.filter(n => !decisionFor(project, n)).forEach(queue);
              }
              return {};
            }
            case 'refresh':
              await refresh(project, body.sources === undefined ? project.sources : sourcesSchema.parse(body.sources));
              project.needs.filter(n => !decisionFor(project, n)).forEach(queue);
              return { sha: project.sha };
            case 'process': {
              const need = find(project.needs, id.parse(body.needId));
              requireAssessment(need);
              if (need.work?.status !== 'queued') {
                queue(need);
                need.work.refresh = true;
              }
              return { id: need.id };
            }
            case 'decide-fit': {
              const input = z.object({ needId: id, decisionId: id, verdict: z.enum(['accepted', 'rejected']), reason: multiline }).parse(body);
              const need = find(project.needs, input.needId);
              requireAssessment(need);
              const current = decisionFor(project, need);
              requireThat(current?.id === input.decisionId, 409, '规划裁定已变化。');
              const decision = { planId: current.planId, evidence: [], id: randomUUID(), verdict: input.verdict, reason: input.reason,
                priorDecisionId: current.id, by: user.id, at: now() };
              need.decisions.push(decision);
              if (decision.verdict === 'accepted') queue(need);
              return { id: decision.id };
            }
            case 'regroup': {
              const input = z.object({ partId: id, target: id.nullable(), from: id }).parse(body);
              const active = activeCandidates(project);
              const source = find(active, input.from);
              find(source.parts.map(item => item.part), input.partId);
              if (input.target) find(active, input.target);
              requireThat(input.target !== input.from && (input.target || source.parts.length > 1), 422, '请选择不同的改动，或拆分已合并的改动。');
              const target = input.target || randomUUID();
              project.groupingHistory.push({ partId: input.partId, from: input.from, to: target });
              project.grouping[input.partId] = target;
              removeUnreviewedDrafts(project, [input.from, target]);
              return { id: target };
            }
            case 'undo-group': {
              const change = project.groupingHistory.pop();
              requireThat(change, 409, '没有可撤销的合并或拆分。');
              project.grouping[change.partId] = change.from;
              removeUnreviewedDrafts(project, [change.from, change.to]);
              return {};
            }
            case 'draft': {
              const input = z.object({ candidates: z.array(id).min(1).max(12), draftId: id.optional(),
                primary: id.optional(), revision: z.int().nonnegative(), rationale: multiline }).parse(body);
              requireThat(input.revision === project.revision, 409, '候选或目标已变化，请刷新并重新选择。');
              const context = draftContext(project, [...new Set(input.candidates)], input.primary);
              const rationale = input.rationale;
              const selected = new Set(context.parts.map(p => p.id));
              const shared = project.drafts.find(draft => {
                if (draft.id === input.draftId) return false;
                const latest = draft.versions.at(-1);
                if (draft.decisions.some(d => d.versionId === latest.id && d.verdict !== 'accepted')) return false;
                return latest.context.parts.length === context.parts.length && latest.context.parts.every(p => selected.has(p.id))
                  && digest(latest.context.goals) === digest(context.goals)
                  && latest.context.parts.every(p => context.parts.some(part => part.id === p.id && part.needId === p.needId && part.link.id === p.link.id));
              });
              if (shared) return { id: shared.id, versionId: shared.versions.at(-1).id, shared: true };
              const needs = new Map(context.parts.map(part => [part.needId, part]));
              const acceptance = [...needs.values()].map(({ problem, acceptanceCriteria: criteria }) => {
                requireThat(acceptanceCriteria.safeParse(criteria).success, 409, '所选改动包含没有已确认交付标准的需求。');
                return ['### ' + problem, ...criteria.map(({ scenario, expectedResult }) =>
                  '- 场景：' + scenario + '\n  预期结果：' + expectedResult)].join('\n');
              }).join('\n\n');
              const draft = input.draftId
                ? find(project.drafts, input.draftId)
                : { id: randomUUID(), versions: [], decisions: [] };
              requireThat(draft.decisions.at(-1)?.verdict !== 'accepted', 409, '已采纳的 PRD 可导出，也可以另建草案。');
              const last = draft.versions.at(-1);
              const generated = await callModel(() => analysis.draft({ ...context, rationale,
                prior: last?.sections, decision: draft.decisions.at(-1) }));
              const sections = { ...generated, acceptance };
              const version = { id: randomUUID(), at: now(), by: user.id, sections, context, rationale };
              draft.versions.push(version);
              if (!input.draftId) project.drafts.push(draft);
              return { id: draft.id, versionId: version.id };
            }
            case 'edit-draft':
            case 'decide-draft': {
              const input = z.object({ draftId: id, versionId: id }).parse(body);
              const draft = find(project.drafts, input.draftId);
              const version = draft.versions.at(-1);
              for (const item of version.context.parts) { requireAssessment(item); requireAssessment(find(project.needs, item.needId)); }
              requireThat(version.id === input.versionId && !draft.decisions.some(item => item.versionId === version.id), 409, '该版本已被编辑或评审。');
              if (command === 'edit-draft' || body.verdict === 'accepted') {
                const available = new Set(activeCandidates(project).map(c => c.id));
                requireThat(version.context.candidateIds.every(id => available.has(id)), 409, '改动已更新，请重新生成。');
                const current = draftContext(project, version.context.candidateIds, version.context.goals[0].goalId);
                requireThat(digest(current) === digest(version.context), 409, '目标、规划、代码或改动已更新，请重新生成。');
              }
              if (command === 'edit-draft') {
                const next = { ...version, id: randomUUID(), at: now(), sections: draftSections.parse(body.sections) };
                draft.versions.push(next);
                return { id: draft.id, versionId: next.id };
              }
              const decision = z.object({ verdict: z.enum(['accepted', 'returned', 'rejected']), reason: multiline }).parse(body);
              if (decision.verdict === 'accepted') {
                const parts = new Set(version.context.parts.map(p => p.id));
                requireThat(!project.drafts.some(other => other.decisions.at(-1)?.verdict === 'accepted' &&
                  other.versions.at(-1).context.parts.some(p => parts.has(p.id))), 409, '所选改动已纳入其他已采纳 PRD。');
              }
              draft.decisions.push({ ...decision, versionId: version.id, by: user.id, at: now() });
              return { id: draft.id };
            }
            default:
              throw new HttpError(404, '找不到此操作。');
          }
        });
      } finally {
        if (proposesPull) repositoryWrites.delete(projectId);
        if (disconnect) {
          disconnecting.delete(projectId);
          const current = read(projectId);
          if (current.governance?.status === 'queued') queueMicrotask(() => syncGovernance(projectId));
          if (current.needs.some(n => n.work?.status === 'queued')) runQueue(projectId);
        }
      }
      if (['opportunity','save-goal', 'link-goal', 'complete-assessment', 'process', 'decide-fit', 'connect-repository', 'refresh', 'edit-project'].includes(command)) runQueue(projectId);
      return result;
    },
  };
}
