import { openRepair, flowFor } from './repairs.js';
import { engineeringTasks } from './projectTools.js';
import { allocatedNumbers, numberFloor, numberMonth, requirementCode } from './requirementNumbers.js';
import { planningItem, kindOf, classifyFeedback, analyzeFeedback } from './feedbackFlow.js';
import { projectFields, activeProject, deletionMatches, deletionRecord, questionFields, answerFields,
  addQuestion, unresolved, registerRelease, releaseUrl } from './productRules.js';
import { projectTrace } from './projectTrace.js';
import { assessReminders, resolveReminder, searchTrace } from './trace.js';
import { archived, updateOpportunity, opportunityFor, paused, reopenDeferred, revisionSelection, revisionOverrides,
  needsDecisionManager } from './portfolio.js';
import { boundaryStatus, BoundaryReviewError } from './reviewBoundary.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { measureAnalysis, measureRepository } from './analysisMetrics.js';
import { inventoryScope } from './repositoryInventory.js';
import { pendingProduct, freshDraft, requireCurrentEvidence, prepareDraft, suggestDraftRevision, reviseDraft,
  decideProduct, withdrawEmptyDrafts } from './proposalDraft.js';
import { collectCode, complaint } from './analysis.js';
import { archivedFeedback, feedbackItems, feedbackNumber, requirementView, implementationStatuses, hasAssessment, requireAssessment, assessmentSchema } from './requirements.js';
import { HttpError, requireThat } from './http.js';
import { changeInput, proposeChange, proposeTakeover, refreshPull, takeoverInput } from './governance.js';

import { messageInput, readDocuments } from './attachments.js';
import { activeLink, canAnalyze, saveGoal, goalFor, manualLink, recordEvidence,
  recordReview, reviewData, pendingFollowups, registerFollowup, answerFollowup } from './goals.js';
import { accepted, changePeer, matchNeed, gather, sourcesFor, lead, opportunityBoard, strategyKey } from './opportunities.js';
import { createWorkspaces } from './workspaces.js';

const workspace = 'discovery';
function approved(project) {
  return project.drafts.flatMap(draft => {
    const decision = draft.decisions.at(-1);
    if (decision?.verdict !== 'accepted') return [];
    return [{ draftId: draft.id, versionId: decision.versionId, title: find(draft.versions, decision.versionId).sections.title,
      requirement_number: draft.allocation?.code }];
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

function currentDraft(project, body) {
  const { draftId, versionId } = z.object({ draftId: id, versionId: id }).parse(body);
  const draft = find(project.drafts, draftId);
  const version = draft.versions.at(-1);
  for (const item of version.context.parts) {
    requireAssessment(item);
    requireAssessment(find(feedbackItems(project), item.needId));
  }
  requireThat(!draft.supersededBy && version.id === versionId && !draft.decisions.some(item => item.versionId === versionId),
    409, '该版本已被编辑或评审。');
  return { draft, version };
}

function editableDraft(project, body) {
  const { draft, version } = currentDraft(project, body);
  requireThat(!draft.repair, 409, '请退回后重新确认修复范围。');
  requireCurrentEvidence(project, version);
  requireThat(!draft.questions?.some(unresolved), 409, '请先处理阻塞问题和待确认修订。');
  const input = { selection: revisionSelection.parse(body.selection), overrides: revisionOverrides.parse(body.overrides) };
  return { draft, version, input };
}

function decisionFor(project, need) {
  const decision = need.decisions?.at(-1);
  if (decision?.planId === project.planId) return decision;
  return null;
}

function activeCandidates(project) {
  if (!project.repo) return [];
  const byPart = new Map();
  for (const need of feedbackItems(project)) {
    if (!accepted(project,need) || !hasAssessment(need) || !lead(project, need) || !canAnalyze(project, need) || decisionFor(project, need)?.verdict !== 'accepted'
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

function feedbackOutcome(project, need) {
  const flow = flowFor(project, need);
  let status;
  if (flow.stage) status = flow.stage === '待确认' ? 'reported' : flow.stage;
  else if (['uncertain', 'guidance'].includes(flow.kind)) status = 'queued';
  else status = requirementView(project, need).implementationStatus;
  return { problem: need.problem, status };
}

function publicConversation(conversation, project) {
  return {
    id: conversation.id, messages: conversation.messages,
    proposed: conversation.proposed, proposalId: conversation.proposalId,
    submitted: Boolean(conversation.items),
    outcomes: conversation.items?.map(({ id }) => feedbackOutcome(project, find(feedbackItems(project), id))),
  };
}

export function createProjects({ github, gitlab, deployKeys, analysis, storage }) {
  const workspaces = createWorkspaces(storage, github);
  const all = () => storage.listProjects(workspace).filter(activeProject);
  const disconnecting = new Set();
  const repositoryWrites = new Set();
  const save = project => storage.saveProject(workspace, project);
  function read(id) {
    const project = storage.getProject(workspace, id);
    requireThat(activeProject(project), 404, '找不到项目。');
    return project;
  }
  function accessible(user, projectId, permission = 'project.read') {
    const project = read(projectId);
    workspaces.authorize(user, project.owner, permission);
    return project;
  }
  function acceptedVersion(project, draftId, versionId) {
    const draft = find(project.drafts, draftId);
    const version = find(draft.versions, versionId);
    requireThat(draft.decisions.at(-1)?.verdict === 'accepted' && draft.decisions.at(-1).versionId === versionId,
      409, '请选择已采纳的 PRD 版本。');
    for (const item of version.context.parts) {
      requireAssessment(item);
      requireAssessment(find(feedbackItems(project), item.needId));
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
    const actor = workspaces.authorize(user, project.owner, 'project.read');
    const { id, name, repo, branch, sha, members, rolePermissions, operations, creation, bugs, grouping, groupingHistory, governance, ...rest } = project;
    const summary = { id, name, ...actor, workspace_id: project.owner, revision: project.revision };
    if (!actor.permissions.includes('project.write')) return {
      ...summary, approved: approved(project), plans: project.plans.filter(plan => plan.id === project.planId),
      takeover: Boolean(project.takeover), changes: project.changes?.map(({ pull }) => ({ pull })),
      goals: project.goals.map(goal => goal.versions.at(-1).title),
      drafts: project.drafts.map(draft => {
        const version = draft.versions.at(-1);
        return { ...version.sections, draftId: draft.id, versionId: version.id, repair: Boolean(draft.repair),
          requirement_number: draft.allocation?.code,
          pending: !draft.supersededBy && !draft.decisions.some(d => d.versionId === version.id), questions: draft.questions };
      }),
      needs: feedbackItems(project).filter(n=>n.kind!=='bug').map(need => ({ id: need.id, problem: need.problem, implementation: need.implementation,
        implementationStatus: requirementView(project, need).implementationStatus })),
    };
    const opportunities = opportunityBoard(project);
    return { ...rest, ...summary, repo, branch, sha, multiRepository: Boolean(inventoryScope(repo)),
      opportunities,
      goals: project.goals.map(goal => ({ ...goal, review: reviewData(project, goal) })),
      needs: feedbackItems(project).map((need, index) => ({ ...requirementView(project, need), feedbackNumber: feedbackNumber(index), flow:flowFor(project,need),
        link: accepted(project, need) ? activeLink(project, need) : null,
        opportunity: accepted(project, need) && !activeLink(project, need)?.primary })),
      drafts: project.drafts.map(draft => ({ ...draft, versions: draft.versions.map(version => ({ ...version,
        stale: Boolean(draft.supersededBy || (pendingProduct(draft) &&
          (draft.versions.at(-1) !== version || !freshDraft(project, version, opportunities)))),
        blocked: version.context.parts.some(item => !hasAssessment(item) || !hasAssessment(find(feedbackItems(project), item.needId))),
      })) })),
      conversations: project.conversations.filter(c => c.items || feedbackItems(project).some(n => n.conversationId === c.id))
        .map(({ id, messages }) => ({ id, messages })),
      candidates: activeCandidates(project), canUndoGroup: Boolean(groupingHistory.length) };
  }

  function numberDraft(project, result, actor) {
    const draft = find(project.drafts, result.id);
    if (draft.repair) return;
    const scope = project.repo ? 'github:' + project.repo.id : 'workspace:' + project.owner;
    const at = now(), month = numberMonth(new Date(at));
    const minimum = numberFloor(project.drafts, month);
    const reservation = storage.reserveRequirementNumber(scope, draft.id, month, minimum);
    const code = requirementCode(reservation.month, reservation.serial);
    requireThat(!project.drafts.some(item => item.allocation?.code === code), 409, '项目已占用该需求编号。');
    draft.allocation = { code, at, by: actor };
    result.requirement_number = code;
  }

  async function mutate(load, key, operation, perform, beforeSave) {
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
    beforeSave?.(project, result);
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

  async function analyze(project, need, refresh) {
    requireAssessment(need);
    const decision = decisionFor(project, need);
    requireThat(decision?.verdict === 'accepted', 409, '先确认需求符合当前规划。');
    const members = sourcesFor(project,need);
    const evidenceKey = digest(members.map(n => [n.id, n.decisions.at(-1).id, n.assessment, n.acceptanceCriteria]));
    if (!refresh && !inventoryScope(project.repo) && need.analysis?.sha === project.sha &&
      need.analysis.decisionId === decision.id && need.analysis.evidenceKey === evidenceKey) return need.analysis;
    const { problem, context, outcome, quotes } = need;
    const input = { problem, context, outcome, quotes, opportunity: opportunityFor(project,need)?.title,
      evidence: members.slice(-30).map(({ problem, context, outcome, quotes }) => ({ problem, context, outcome, quotes })) };
    const snapshot = await measureRepository(project.repo.name, () => openSnapshot(project, project.sha, need.work?.accountId));
    let contextFiles;
    try {
      contextFiles = await callModel(() => collectCode(snapshot, input, analysis, {
        repo: project.repo, gitlab, accountId: need.work?.accountId ?? project.repo.accountId,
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
    need.analysis = { id: randomUUID(), sha: snapshot.sha, evidenceKey, decisionId: decision.id, at: now(), summary: generated.summary,
      coverage: { ...contextFiles.coverage, evidence: parts.reduce((n, part) => n + part.references.length, 0) }, files: contextFiles.files.map(file => file.path), parts };
    project.groupingHistory = [];
    return need.analysis;
  }

  const review = async data => {
    const result = await callModel(() => analysis.reviewDraft(data));
    if (boundaryStatus(result) !== 'verified') throw new BoundaryReviewError(502, '需求边界评审结果不完整，请重试。');
    return result;
  };
  function draftTools(project) {
    return {
      advise: data => callModel(() => analysis.opportunityAdvice({
        ...data, goals: project.goals.filter(g => [data.primary,...data.related].includes(g.id)).map(g => g.versions.at(-1)),
        strategy: project.plans.find(p => p.id === project.planId).sources,
        analysis: feedbackItems(project).find(n => n.id === data.pending[0] && n.analysis?.sha === project.sha &&
          n.analysis?.decisionId === decisionFor(project,n)?.id)?.analysis?.summary,
      })),
      generate: data => callModel(() => analysis.draft(data)),
      review,
    };
  }

  async function prepareOpportunity(project, id) {
    const board = opportunityBoard(project);
    const view = board.find(o => o.id === id);
    if (!view?.canInvest || !view.pending.length || paused(view)) return;
    const prior = project.drafts.find(d => pendingProduct(d) && d.versions.at(-1).context.opportunityIds?.includes(id));
    const last = prior?.versions.at(-1);
    if (last && (last.edited || prior.questions?.some(unresolved) || freshDraft(project, last, board))) return;
    const earlier = last?.context.opportunities;
    const scopes = earlier?.length > 1
      ? earlier.map(o => board.find(v => v.id === o.id && v.pending.length)).filter(Boolean)
      : [view];
    if (scopes.some(o => !o.canInvest || paused(o) || o.primary !== view.primary)) return;
    if (feedbackItems(project).some(n => n.work?.status === 'queued' && scopes.some(o => o.pending.includes(n.id)))) return;
    await prepareDraft(project, scopes.map(o => {
      const adjusted = earlier?.find(s => s.id === o.id && s.adjusted);
      return { opportunityId: o.id, revision: o.revision, selected: adjusted?.selected, edits: adjusted?.edits };
    }), 'AI', draftTools(project));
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
          const queued = feedbackItems(project).find(need => need.work?.status === 'queued');
          if (!queued) return;
          const metrics = {};
          try {
            await mutate(() => read(projectId), queued.work.id + '/planning/' + project.planId, 'planning/' + queued.id, async current => {
              const need = find(feedbackItems(current), queued.id);
              requireThat(need.work.id === queued.work.id, 409, '任务已更新。');
              if (archivedFeedback(current, need)) return {};
              const decision = await classify(current, need);
              if (decision.verdict === 'accepted') {
                await matchNeed(current, need, data => callModel(() => analysis.matchGoals(data)), queue);
                gather(current, need);
              }
              return {};
            });
            await mutate(() => read(projectId), queued.work.id, 'process/' + queued.id, async current => {
              const need = find(feedbackItems(current), queued.id);
              requireThat(need.work.id === queued.work.id, 409, '任务已更新。');
              need.work.status = 'done';
              if (archivedFeedback(current, need)) return {};
              requireAssessment(need);
              const decision = decisionFor(current, need);
              requireThat(decision, 409, '规划已更新。');
              if (decision.verdict !== 'accepted') return {};
              const view = opportunityBoard(current).find(o => o.id === need.opportunityId);
              if (!view) return {};
              if (paused(view)) {
                const waiting = feedbackItems(current).some(n => view.pending.includes(n.id) && n.work?.status === 'queued');
                if (waiting || !view.pending.length || !reopenDeferred(current, view)) return {};
              }
              const first = feedbackItems(current).find(n => n.id === view.pending[0]);
              const source = first ?? need;
              if (current.repo && canAnalyze(current, source) && (first || need.work.refresh)) {
                const previous = source.analysis;
                await measureAnalysis(metrics, () => analyze(current, source, need.work.refresh));
                if (source.analysis !== previous) source.analysis.metrics = metrics;
              }
              if (first) await prepareOpportunity(current, view.id);
              return {};
            });
          } catch (error) {
            const latest = read(projectId);
            if (error.status === 409 && latest.revision !== project.revision) continue;
            const need = find(feedbackItems(latest), queued.id);
            if (need.work?.id !== queued.work.id) continue;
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
    if (!planningItem(need) || need.triageLog?.at(-1)?.close) { delete need.work; return; }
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
      all().filter(project => feedbackItems(project).some(need => need.work?.status === 'queued'))
        .forEach(project => runQueue(project.id));
    },
    workspaces,
    list(user) {
      const spaces = new Map(workspaces.list(user).filter(w => w.permissions).map(w => [w.id, w]));
      return all().flatMap(p => {
        const space = spaces.get(p.owner);
        if (!space) return [];
        const { role, label, permissions } = space;
        return [{ id: p.id, name: p.name, workspace_id: p.owner, role, label, permissions,
          revision: p.revision, needCount: feedbackItems(p).length,
          blockedCount: feedbackItems(p).filter(n => !hasAssessment(n)).length,
          ...(permissions.includes('project.write') && { sources: p.sources, repo: p.repo?.name, takeover: p.takeover }) }];
      });
    },
    search(user, id, query) {
      const actor = workspaces.authorize(user,id,'project.read');
      const full = actor.permissions.includes('project.write');
      return searchTrace(all().filter(p=>p.owner===id).map(p=>({
        id:p.id, name:p.name, trace:projectTrace(p,full),
      })),query);
    },
    get(user, id) {
      const project = read(id);
      const result = view(project,user);
      result.trace = projectTrace(project,result.permissions.includes('project.write'));
      return result;
    },
    approvedDraft(user, projectId, draftId, versionId) {
      const project = accessible(user, projectId);
      const version = acceptedVersion(project, draftId, versionId);
      return { draftId, versionId, sections: version.sections, baseSha: version.context.sha,
        requirement_number: find(project.drafts, draftId).allocation?.code,
        goals: version.context.goals.map(({ goalId, title, primary }) => ({ goalId, title, primary })),
        rationale: version.rationale,
        needIds: [...new Set(version.context.parts.map(item => item.needId))] };
    },
    approvedDrafts(user, projectId) {
      return approved(accessible(user, projectId));
    },
    engineeringTasks(user, projectId) {
      const project = read(projectId);
      const actor = workspaces.authorize(user, project.owner, 'project.read');
      const items = feedbackItems(project);
      const ready = approved(project).flatMap(({ draftId, versionId, title, requirement_number }) => {
        const draft = find(project.drafts, draftId);
        if (draft.releases?.length || project.changes?.some(c => c.draftId === draftId &&
          c.versionId === versionId && c.pull.state !== 'closed')) return [];
        const version = find(draft.versions, versionId);
        if (version.context.parts.some(p => !hasAssessment(p) || !hasAssessment(find(items, p.needId)))) return [];
        if (version.context.parts.every(p => {
          const implementation = find(items,p.needId).implementation;
          return implementation?.status === '已上线' && implementation.at >= draft.decisions.at(-1).at;
        })) return [];
        return [{ id: draftId, version: versionId, title, requirement_number, acceptance: version.sections.acceptance }];
      });
      const reports = actor.permissions.includes('project.write')
        ? items.filter(n => kindOf(n) === 'bug').map(n => ({ ...n, flow: flowFor(project, n) })) : [];
      return engineeringTasks(project.id, ready, reports);
    },
    async create(user, input, key) {
      const owner = z.string().min(1).parse(input.workspaceId);
      workspaces.authorize(user, owner, 'project.create');
      const creation = digest(input);
      const existing = storage.getProject(workspace, key);
      if (existing) {
        requireThat(activeProject(existing) && existing.creation === creation && existing.owner === owner && existing.creator === user.id, 409, '项目编号已使用。');
        return { id: existing.id };
      }
      const data = z.union([
        projectFields.extend({ workspaceId: short }),
        z.object({ workspaceId: short, name: projectFields.shape.name, sources: sourcesSchema, repository: repoInput }).strict(),
      ]).parse(input);
      const { name, repository } = data;
      const sources = repository ? data.sources : [{ type: 'inline', title: '项目目标', text: data.goal }];
      const project = { id: key, creation, workspace_id: workspace, owner, creator: user.id, name, repo: null, branch: null,
        invite: randomUUID(), operations: {}, revision: 0, plans: [], conversations: [], needs: [],
        grouping: {}, groupingHistory: [], drafts: [], opportunities: [], goals: [], peers: {}, followups: [] };
      project.sources = sources;
      if (repository) await connectRepository(project, user, repository);
      else await refresh(project, sources);
      workspaces.authorize(user, owner, 'project.create');
      const latest = storage.getProject(workspace, key);
      requireThat(!latest || (activeProject(latest) && latest.creation === creation && latest.owner === owner && latest.creator === user.id), 409, '项目编号已使用。');
      if (!latest) save(project);
      return { id: project.id };
    },
    publicInfo(user, projectId, invite) {
      const project = invited(projectId, invite);
      return { name: project.name, userId: user.id, login: user.login, followups: pendingFollowups(project, user.id),
        latest: project.conversations.findLast(c => c.userId === user.id)?.id ?? null };
    },
    submittedFeedback(userId, projectId, invite) {
      const project = invited(projectId, invite);
      const owned = new Set(project.conversations.filter(c => c.userId === userId && c.items).map(c => c.id));
      return feedbackItems(project).filter(n => owned.has(n.conversationId)).reverse().map(n => ({
        conversationId: n.conversationId, submittedAt: n.submittedAt, ...feedbackOutcome(project, n),
      }));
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
        const conversation = { id: randomUUID(), userId, memory: '', createdAt: now(), messages: [], proposed: [] };
        project.conversations.push(conversation);
        return { id: conversation.id };
      });
    },
    message(userId, projectId, invite, conversationId, body, key) {
      const { message, images, documents } = messageInput.parse(body);
      return mutate(() => invited(projectId, invite), `submitter/${userId}/${key}`, 'message/' + conversationId, async project => {
        const conversation = ownedConversation(project, userId, conversationId);
        requireThat(!conversation.items, 409, '此对话已提交。');
        const userMessage = { role: 'user', text: message };
        if (images.length || documents.length) {
          const used = conversation.messages.reduce((sum, m) => sum + (m.imageCount || 0) + (m.documentCount || 0), 0);
          requireThat(used + images.length + documents.length <= 5, 422, '每段对话最多上传 5 个附件。');
          const texts = readDocuments(documents);
          const { observations } = await callModel(() => analysis.inspectAttachments(images, texts, message));
          userMessage.observations = observations;
          if (images.length) userMessage.imageCount = images.length;
          if (documents.length) userMessage.documentCount = documents.length;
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
          item.decisions = [];
          item.links = [];
          queue(item);
          project.needs.push(item);
          return { id:item.id, kind:item.kind };
        });
        return {};
      });
      runQueue(projectId);
      return { id: conversationId };
    },
    async action(user, projectId, command, body, key) {
      if (command === 'delete-project') {
        const project = accessible(user, projectId, 'workspace.manage');
        const input = z.object({ name: short, revision: z.int().nonnegative() }).strict().parse(body);
        requireThat(deletionMatches(project, input.name), 422, '输入的项目名称不匹配。');
        requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
        requireThat(!repositoryWrites.has(projectId) && !workers.has(projectId)
          && !disconnecting.has(projectId), 409, '项目正在处理任务，请稍后再删除。');
        save({ ...project, ...deletionRecord() });
        return { id: projectId };
      }
      const delivery = ['start-change', 'refresh-delivery', 'ask-question'].includes(command);
      const revising = command === 'suggest-revision' || command === 'edit-draft';
      const load = () => {
        const project = accessible(user, projectId, delivery ? 'project.deliver' : 'project.write');
        const arbitration = revising && (body.overrides?.length || needsDecisionManager(
          project.drafts.find(d => d.id === body.draftId)?.versions.at(-1)?.review?.scope, body.selection));
        if (['save-goal', 'review-goal', 'link-goal', 'number-prd'].includes(command) ||
            arbitration ||
            (command === 'decide-draft' && !project.drafts.some(d => d.id === body.draftId && d.repair)) ||
            (command === 'opportunity' && ['move','decide'].includes(body.operation))) {
          workspaces.authorize(user, project.owner, 'member.manage');
        }
        return project;
      };
      if (command === 'trace-assess') {
        const project = load();
        const suggestions = await callModel(()=>assessReminders([project.owner,project.id],
          projectTrace(project,true),analysis.reminders));
        requireThat(load().revision === project.revision,409,'项目记录已变化。');
        return { suggestions };
      }
      if (command === 'suggest-revision') {
        const project = load();
        const { version, input } = editableDraft(project, body);
        const suggestion = await callModel(() => suggestDraftRevision(version, analysis.suggestRevision, input));
        requireThat(load().revision === project.revision, 409, '项目已更新，请刷新后重新获取建议。');
        return suggestion;
      }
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
        const operation = ['prepare-draft', 'decide-draft', 'number-prd'].includes(command) ? command + '/' + digest(body) : command;
        const issue = command === 'number-prd' || (command === 'decide-draft' && body.verdict === 'accepted');
        result = await mutate(load, user.id + '/' + key, operation, async project => {
          if (['save-goal', 'link-goal', 'record-evidence', 'assess-goal', 'review-goal'].includes(command)) {
            requireThat(body.revision === project.revision, 409, '项目已更新，请刷新后核对证据。');
          }
          switch (command) {
            case 'feedback-assess': {
              const items = feedbackItems(project);
              const item = find(items,id.parse(body.item));
              item.triageAdvice = await callModel(()=>analyzeFeedback(item,items,analysis.feedback));
              return {};
            }
            case 'feedback-code': {
              const item = find(feedbackItems(project),id.parse(body.item));
              requireThat(kindOf(item)==='bug' && project.repo,409,'请先选择缺陷并关联仓库。');
              const snapshot = await openSnapshot(project,project.sha,user.id);
              try {
                const result = await callModel(()=>analysis.investigate(snapshot,[item.problem,item.context,item.outcome].join(' · '),
                  {repo:project.repo,gitlab,accountId:user.id}));
                item.codeCheck = {sha:project.sha,at:now(),behaviors:result?.behaviors ?? []};
              } finally { await snapshot.close?.(); }
              return {};
            }
            case 'feedback-classify': {
              const item = find(feedbackItems(project),id.parse(body.item));
              const opportunity = opportunityFor(project,item);
              const locked = project.drafts.some(d=>
                (d.repair ? !['rejected','returned'].includes(d.decisions.at(-1)?.verdict) : d.decisions.at(-1)?.verdict==='accepted') &&
                d.versions.at(-1).context.parts.some(p=>p.needId===item.id));
              if (opportunity) workspaces.authorize(user,project.owner,'member.manage');
              const event = classifyFeedback(item,body,user.id,locked || !!item.implementation);
              item.links ??= [];
              item.decisions ??= [];
              if (!planningItem(item) || event.close) {
                delete item.opportunityId;
                item.links.push({id:randomUUID(),mode:'auto',at:event.at,by:user.id,reason:event.reason});
                if (opportunity) {
                  withdrawEmptyDrafts(project,opportunity.id,user.id);
                  const peer = feedbackItems(project).find(n => n.opportunityId === opportunity.id && lead(project,n));
                  if (peer) queue(peer);
                }
              }
              queue(item);
              return {};
            }
            case 'repair':
              return openRepair(project,body,user.id);
            case 'trace-resolve':
              resolveReminder(project,projectTrace(project,true),body,user.id);
              return {};
            case 'opportunity': {
              const strategy = strategyKey(project);
              const board = opportunityBoard(project);
              await updateOpportunity(project, feedbackItems(project), board, body, user.id, strategy, draftTools(project).advise);
              if (body.operation === 'move') {
                const item = find(feedbackItems(project),body.source);
                const old = board.find(o => o.id === body.id);
                const peer = sourcesFor(project,item).find(n => n !== item);
                if (peer) {
                  requireThat((activeLink(project,peer)?.primary ?? null) === (activeLink(project,item)?.primary ?? null),409,'请先统一主目标。');
                  changePeer(project,{needId:item.id,peerId:peer.id,connected:true},user.id);
                }
                for (const id of old.pending.filter(k => k !== item.id)) changePeer(project,{needId:item.id,peerId:id,connected:false},user.id);
                for (const n of feedbackItems(project).filter(n => old.pending.includes(n.id) || n.opportunityId === item.opportunityId)) {
                  if (lead(project,n) || (n === item && opportunityFor(project,item)?.stage === '暂缓')) queue(n);
                }
                withdrawEmptyDrafts(project,old.id,user.id);
              } else if (body.operation === 'decide' && body.stage === '评估' && archived(board.find(o => o.id === body.id))) {
                feedbackItems(project).filter(n => n.opportunityId === body.id).forEach(queue);
              } else if (body.operation === 'decide') {
                const item = feedbackItems(project).find(n => n.opportunityId === body.id && lead(project,n));
                if (item) queue(item);
              }
              return {};
            }
            case 'save-goal': {
              const goal = saveGoal(project, body, user.id);
              feedbackItems(project).filter(n => {
                const link = n.links?.at(-1);
                return accepted(project, n) && (!link || link.by === 'model' || link.mode === 'auto') &&
                  (!activeLink(project, n)?.primary || link.related.includes(goal.id));
              }).forEach(queue);
              return { id: goal.id };
            }
            case 'link-goal': {
              const need = find(feedbackItems(project),body.needId);
              requireThat(accepted(project,need),409,'请先将反馈纳入规划。');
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
              const need = find(feedbackItems(project), input.needId);
              need.assessment = input.assessment;
              need.assessmentConfirmation = { source: input.source, by: user.id, at: now() };
              queue(need);
              return {};
            }
            case 'disconnect-repository': {
              const input = z.object({ revision: z.int().nonnegative(), repository: short }).parse(body);
              requireThat(input.revision === project.revision && project.repo?.name === input.repository, 409, '仓库关联已变化，请刷新后重试。');
              requireThat(!repositoryWrites.has(projectId) && !workers.has(projectId), 409, '正在处理此仓库，请稍后再解除关联。');
              const freeze = (sha, ref) => { ref.url = 'https://github.com/' + project.repo.name + '/blob/' + sha + '/' + ref.path.split('/').map(encodeURIComponent).join('/') + (ref.start ? '#L' + ref.start + '-L' + ref.end : ''); };
              for (const plan of project.plans) for (const source of plan.sources) if (source.type === 'repository' && !source.url) freeze(source.sha, source);
              for (const need of feedbackItems(project)) {
                for (const part of need.analysis?.parts || []) for (const ref of part.references) if (!ref.url) freeze(need.analysis.sha, ref);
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
            case 'record-release': {
              const { draftId, versionId, url } = z.object({ draftId: id, versionId: id, url: releaseUrl }).parse(body);
              const version = acceptedVersion(project, draftId, versionId);
              const release = registerRelease(find(project.drafts, draftId),
                version.context.parts.map(p => p.needId), url, user.id, now());
              requireThat(release, 409, '本次发布已经登记。');
              for (const request of release.requests) {
                const item = find(feedbackItems(project), request.item);
                const followupId = registerFollowup(project, item, url, request);
                item.implementation = { status: '已上线', reason: version.sections.title, release: url, followupId, by: user.id, at: release.at };
                (item.implementationHistory ??= []).push(item.implementation);
              }
              return { count: release.requests.length };
            }
            case 'set-implementation': {
              const input = z.object({ needId: id, revision: z.int().nonnegative(), status: z.enum(implementationStatuses),
                reason: short, release: z.string().trim().max(1000) }).parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
              requireThat(input.status !== '已上线' || z.url({ protocol: /^https$/ }).safeParse(input.release).success,
                422, '已上线需求必须填写 HTTPS 发布或部署验证链接。');
              const need = find(feedbackItems(project), input.needId);
              requireAssessment(need);
              requireThat(planningItem(need),409,'缺陷请通过修复单登记发布。');
              const members = body.opportunityId ? sourcesFor(project,need) : [need];
              if (body.opportunityId) requireThat(body.opportunityId === need.opportunityId && members.length,409,'机会已更新。');
              for (const item of members) {
                const followupId = input.status === '已上线' ? registerFollowup(project, item, input.release) : null;
                item.implementation = { status: input.status, reason: input.reason, release: input.release, followupId, by: user.id, at: now() };
                (item.implementationHistory ??= []).push(item.implementation);
              }
              return {};
            }
            case 'connect-repository': {
              requireThat(!project.repo, 409, '请先解除当前仓库关联。');
              await connectRepository(project, user, repoInput.parse(body));
              feedbackItems(project).filter(n => accepted(project,n)).forEach(queue);
              return {};
            }
            case 'edit-project': {
              const input = z.object({ name: projectFields.shape.name, sources: sourcesSchema, revision: z.int().nonnegative() }).strict().parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新页面后重新编辑。');
              project.name = input.name;
              if (digest(input.sources) !== digest(project.sources)) {
                await refresh(project, input.sources);
                feedbackItems(project).filter(n => !archivedFeedback(project,n) && !decisionFor(project, n)).forEach(queue);
              }
              return {};
            }
            case 'refresh': {
              const sha = project.sha;
              await refresh(project, body.sources === undefined ? project.sources : sourcesSchema.parse(body.sources));
              feedbackItems(project).filter(n => !archivedFeedback(project,n) &&
                (!decisionFor(project,n) || (sha !== project.sha && accepted(project,n)))).forEach(queue);
              return { sha: project.sha };
            }
            case 'process': {
              const need = find(feedbackItems(project), id.parse(body.needId));
              requireAssessment(need);
              requireThat(planningItem(need) && !need.triageLog?.at(-1)?.close,409,'请先核对反馈类型。');
              if (need.work?.status !== 'queued') {
                queue(need);
                need.work.refresh = true;
              }
              return { id: need.id };
            }
            case 'decide-fit': {
              const input = z.object({ needId: id, decisionId: id, verdict: z.enum(['accepted', 'rejected']), reason: multiline }).parse(body);
              const need = find(feedbackItems(project), input.needId);
              requireThat(planningItem(need),409,'请先核对反馈类型。');
              requireAssessment(need);
              const current = decisionFor(project, need);
              requireThat(current?.id === input.decisionId, 409, '规划裁定已变化。');
              requireThat(!project.drafts.some(d => d.decisions.at(-1)?.verdict === 'accepted' &&
                d.versions.at(-1).context.parts.some(p => p.needId === need.id)),409,'已采纳的原始反馈不可重新裁定。');
              const decision = { planId: current.planId, evidence: [], id: randomUUID(), verdict: input.verdict, reason: input.reason,
                priorDecisionId: current.id, by: user.id, at: now() };
              need.decisions.push(decision);
              if (decision.verdict === 'accepted') queue(need);
              else if (need.opportunityId) {
                withdrawEmptyDrafts(project,need.opportunityId,user.id);
                const peer = feedbackItems(project).find(n => n.opportunityId === need.opportunityId && lead(project,n));
                if (peer) queue(peer);
              }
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
              return { id: target };
            }
            case 'undo-group': {
              const change = project.groupingHistory.pop();
              requireThat(change, 409, '没有可撤销的合并或拆分。');
              project.grouping[change.partId] = change.from;
              return {};
            }
            case 'prepare-draft':
              return prepareDraft(project, body.opportunities, user.id, draftTools(project));
            case 'edit-draft': {
              const { draft, version, input } = editableDraft(project, body);
              const next = await reviseDraft(version, body.sections, user.id, review, input);
              draft.versions.push(next);
              return { id: draft.id, versionId: next.id };
            }
            case 'number-prd': {
              const { draftId, versionId } = z.object({ draftId: id, versionId: id }).strict().parse(body);
              const draft = find(project.drafts, draftId);
              const decision = draft.decisions.at(-1);
              requireThat(!draft.repair && !draft.allocation && decision?.verdict === 'accepted'
                && decision.versionId === versionId && draft.versions.at(-1).id === versionId,
              409, '只能为已采纳且尚无编号的当前 PRD 补号。');
              return { id: draftId };
            }
            case 'ask-question':
            case 'answer-question':
            case 'decide-draft': {
              const { draft, version } = currentDraft(project, body);
              if (command === 'ask-question') {
                const question = z.object(questionFields).parse(body);
                return { id: addQuestion(draft, { ...question, revision: version.id }, user.id, now()).id };
              }
              if (command === 'answer-question') {
                const answer = z.object(answerFields).parse(body);
                const question = find(draft.questions ?? [], answer.question_id);
                requireThat(!question.answer, 409, '该问题已答复。');
                question.answer = { text: answer.answer, by: user.id, at: now(), revision: version.id };
                return {};
              }
              let decision;
              if (draft.repair) {
                requireThat(!draft.questions?.some(unresolved),409,'请先处理阻塞问题和待确认修订。');
                if (body.verdict==='accepted') requireThat(version.context.parts.every(p=>{
                  const item=find(feedbackItems(project),p.needId);
                  return kindOf(item)==='bug' && flowFor(project,item).repairId===draft.id;
                }),409,'修复来源已变化。');
                decision = z.object({ verdict: z.enum(['accepted', 'returned', 'rejected']), reason: multiline }).parse(body);
              } else {
                const board = requireCurrentEvidence(project, version);
                if (body.verdict === 'accepted') {
                  requireThat(!draft.questions?.some(unresolved),409,'请先处理阻塞问题和待确认修订。');
                }
                decision = decideProduct(project,board,version,body,user.id);
              }
              draft.decisions.push({ ...decision, versionId: version.id, by: user.id, at: now() });
              return { id: draft.id };
            }
            default:
              throw new HttpError(404, '找不到此操作。');
          }
        }, (project, result) => {
          if (issue) numberDraft(project, result, user.id);
          if (command === 'connect-repository') {
            const entries = allocatedNumbers(project.drafts);
            requireThat(!entries.length || storage.bindRequirementNumbers('github:' + project.repo.id, entries),
              409, '项目已有需求编号与目标仓库冲突，未关联仓库。');
          }
        });
      } finally {
        if (proposesPull) repositoryWrites.delete(projectId);
        if (disconnect) {
          disconnecting.delete(projectId);
          const current = read(projectId);
          if (current.governance?.status === 'queued') queueMicrotask(() => syncGovernance(projectId));
          if (feedbackItems(current).some(n => n.work?.status === 'queued')) runQueue(projectId);
        }
      }
      if (['feedback-classify','opportunity','save-goal', 'link-goal', 'complete-assessment', 'process', 'decide-fit', 'connect-repository', 'refresh', 'edit-project'].includes(command)) runQueue(projectId);
      return result;
    },
  };
}
