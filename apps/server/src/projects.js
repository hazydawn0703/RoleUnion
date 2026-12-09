import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { collectCode, draftSections, complaint, acceptanceCriteria } from './analysis.js';
import { requirementView, implementationStatuses, removeUnreviewedDrafts, hasAssessment, requireAssessment, assessmentSchema } from './requirements.js';
import { HttpError, requireThat } from './http.js';
import { governanceFiles } from './governance.js';
import { studioAccountId } from './studioAccounts.js';

import { messageInput } from './screenshots.js';

const workspace = 'studio';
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
const authorizedRepositories = project => [...new Map([project.repo, ...(project.repositoryHistory || []).map(entry => entry.repo)]
  .filter(repo => repo?.type === 'gitlab' || repo?.type === 'github').map(repo => [repo.type + ':' + repo.id, repo])).values()];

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
    if (!hasAssessment(need) || decisionFor(project, need)?.verdict !== 'accepted'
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

function draftContext(project, candidateIds) {
  const active = activeCandidates(project);
  const selected = candidateIds.map(id => find(active, id, '改动已变化，请重新选择。'));
  const parts = selected.flatMap(candidate => candidate.parts.map(({ need, part }) => ({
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
    part,
  })));
  const needIds = new Set(parts.map(part => part.needId));
  const unresolved = project.needs.filter(need => needIds.has(need.id))
    .flatMap(need => need.analysis.parts.filter(part => part.kind === 'verify')
      .map(part => ({ needId: need.id, title: part.title, reason: part.reason, references: part.references })));
  return { parts, unresolved, planId: project.planId, sha: project.sha, candidateIds };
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

export function createProjects({ github, gitlab, deployKeys, analysis, storage, accounts }) {
  const all = () => storage.listProjects(workspace);
  const syncing = new Set();
  const disconnecting = new Set();
  const repositoryWrites = new Set();
  const save = (project, actorId) => {
    if (project.governance) {
      const fingerprint = digest(governanceFiles(project));
      if (fingerprint !== project.governance.fingerprint) {
        project.governance.fingerprint = fingerprint;
        project.governance.status = 'queued';
        project.governance.requestId = randomUUID();
        project.governance.actorId = actorId ?? project.repo.accountId;
      }
    }
    storage.saveProject(workspace, project);
    if (project.governance?.status === 'queued') queueMicrotask(() => syncGovernance(project.id));
  };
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

  async function syncGovernance(projectId) {
    if (syncing.has(projectId) || disconnecting.has(projectId)) return;
    syncing.add(projectId);
    try {
      while (true) {
        const project = read(projectId);
        if (!project.repo || !project.governance) return;
        const files = governanceFiles(project);
        let sha;
        let error;
        try {
          const writer = project.repo.type === 'gitlab' ? gitlab : github;
          requireThat(writer, 403, 'GitLab 仓库授权尚未启用。');
          sha = await writer.syncGovernance(project.governance.repo, project.id, files, project.governance.actorId);
        } catch (failure) {
          error = failure instanceof HttpError ? failure.message : '治理仓同步失败，请重试。';
        }
        const latest = read(projectId);
        const changed = latest.governance.requestId !== project.governance.requestId;
        latest.governance = { ...latest.governance, status: changed ? 'queued' : error ? 'failed' : 'synced',
          sha, error, at: now() };
        latest.revision += 1;
        storage.saveProject(workspace, latest);
        if (!changed) return;
      }
    } catch (error) {
      console.error('Governance sync failed:', error.name, error.code || '');
    } finally {
      syncing.delete(projectId);
    }
  }
  function accessible(user, projectId, roles) {
    const project = read(projectId);
    const role = roleOf(project, user);
    requireThat(role, 404, '找不到项目。');
    requireThat(!roles || roles.includes(role), 403, '当前项目角色无权执行此操作。');
    return project;
  }
  async function checkRepositoryAccess(project, user) {
    await Promise.all(authorizedRepositories(project).map(repo => {
      const platform = repo.type === 'gitlab' ? gitlab : github;
      requireThat(platform, 403, '仓库平台未配置。');
      return platform.assertRead(repo, user.id);
    }));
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
    const { id, name, repo, branch, sha, members = [], operations, grouping, groupingHistory, ...rest } = project;
    if (role === 'invited') return { id, name, role, offeredRole: members.find(m => m.id === user.id).role };
    const summary = { id, name, repo, branch, sha, role, pendingKey: project.pendingKey, governance: project.governance };
    if (role === 'connector') return summary;
    return { ...summary, ...rest,
      needs: project.needs.map(need => requirementView(project, need)),
      drafts: project.drafts.map(draft => ({ ...draft, versions: draft.versions.map(version => ({ ...version,
        blocked: version.context.parts.some(item => !hasAssessment(item) || !hasAssessment(find(project.needs, item.needId))),
      })) })),
      conversations: project.conversations.filter(c => c.items || project.needs.some(n => n.conversationId === c.id))
        .map(({ id, messages }) => ({ id, messages })),
      members: role === 'owner' ? members : undefined,
      candidates: activeCandidates(project), canUndoGroup: Boolean(groupingHistory.length) };
  }

  async function mutate(load, key, operation, perform, actorId) {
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
    save(project, actorId);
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
    requireThat(reader, 403, '仓库平台未配置。');
    return reader.open(project.repo, project.branch, pinnedSha, accountId);
  }
  async function refresh(project, sources, accountId) {
    requireThat(project.repo || sources.every(source => source.type === 'inline'), 422, '连接仓库后可选择仓库内的规划文件。');
    const snapshot = project.repo ? await openSnapshot(project, undefined, accountId) : null;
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
    if (project.repo?.type === 'gitlab') project.branch = snapshot.branch;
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
    if (need.analysis?.sha === project.sha && need.analysis.decisionId === decision.id) return need.analysis;
    const { problem, context, outcome, quotes } = need;
    const input = { problem, context, outcome, quotes };
    const snapshot = await openSnapshot(project, project.sha, need.work.accountId);
    let contextFiles;
    try {
      contextFiles = await callModel(() => collectCode(snapshot, input, analysis));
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
      coverage: contextFiles.coverage, files: contextFiles.files.map(file => file.path), parts };
    project.groupingHistory = [];
    return need.analysis;
  }

  const githubRepoInput = z.object({ repoId: z.int().positive(), installation: z.int().positive(), branch: short }).strict();
  const repoInput = z.union([githubRepoInput, z.object({ sshUrl: short, branch: z.string().trim().max(240) }).strict()]);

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
          try {
            if (['gitlab', 'github'].includes(project.repo?.type)) {
              const platform = project.repo.type === 'gitlab' ? gitlab : github;
              requireThat(platform, 403, '仓库平台未配置。');
              await platform.assertRead(project.repo, queued.work.accountId ?? project.repo.accountId);
            }
            if (!decisionFor(project, queued)) {
              await mutate(() => read(projectId), queued.work.id + '/' + project.planId, 'classify/' + queued.id, async current => {
                await classify(current, find(current.needs, queued.id));
                return {};
              }, queued.work.accountId);
            }
            await mutate(() => read(projectId), queued.work.id, 'process/' + queued.id, async current => {
              const need = find(current.needs, queued.id);
              requireAssessment(need);
              const decision = decisionFor(current, need);
              requireThat(decision, 409, '规划已更新。');
              if (decision.verdict === 'accepted' && !current.repo) {
                need.work.status = 'waiting-repository';
              } else {
                if (decision.verdict === 'accepted') await analyze(current, need);
                need.work.status = 'done';
              }
              return {};
            }, queued.work.accountId);
          } catch (error) {
            if (error.status === 409) continue;
            const latest = read(projectId);
            const need = find(latest.needs, queued.id);
            if (need.work.id !== queued.work.id) continue;
            need.work.status = 'failed';
            need.work.error = error instanceof HttpError ? error.message : '处理失败，请重试。';
            latest.revision += 1;
            save(latest, queued.work.accountId);
          }
        }
      } finally {
        workers.delete(projectId);
      }
    }
    processQueue().catch(error => console.error('Queue failed:', error.name, error.code || ''));
  }

  function queue(need, accountId) {
    need.work = hasAssessment(need) ? { id: randomUUID(), status: 'queued', accountId }
      : { id: randomUUID(), status: 'blocked', error: '请先补齐影响范围和发生频率。' };
  }

  async function connectWritable(project, user, input) {
    requireThat(!repositoryWrites.has(project.id) && !syncing.has(project.id) && !disconnecting.has(project.id), 409, '仓库操作正在进行，请稍后重试。');
    repositoryWrites.add(project.id);
    try {
      const ssh = 'sshUrl' in input;
      const platform = ssh ? gitlab : github;
      requireThat(platform, 403, '仓库平台未配置。');
      const selected = ssh ? gitlab.repository(input.sshUrl, user.id)
        : (await github.repositories(user)).find(r => r.id === input.repoId && r.installation === input.installation);
      requireThat(selected, 403, '请选择当前账号有写权限的仓库。');
      const repo = ssh ? selected : { ...selected, type: 'github', accountId: user.id };
      project.repo = repo;
      project.branch = input.branch;
      await refresh(project, project.sources, user.id);
      const files = governanceFiles(project);
      const sha = ssh ? await gitlab.syncGovernance(repo, project.id, files, user.id, true)
        : await github.syncGovernance(repo, project.id, files);
      project.governance = { repo, sha, status: 'synced', at: now(), fingerprint: digest(files), requestId: randomUUID() };
    } finally {
      repositoryWrites.delete(project.id);
    }
  }

  return {
    resume() {
      all().filter(project => project.governance?.status === 'queued').forEach(project => syncGovernance(project.id));
      all().filter(project => project.needs.some(need => need.work?.status === 'queued'))
        .forEach(project => runQueue(project.id));
    },
    async list(user) {
      const visible = await Promise.all(all().filter(p => roleOf(p, user)).map(async project => {
        try {
          await checkRepositoryAccess(project, user);
          return project;
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) return null;
          throw error;
        }
      }));
      return visible.filter(Boolean).map(p => ({
        id: p.id, name: p.name, role: roleOf(p, user),
        repo: roleOf(p, user) === 'invited' ? null : p.repo?.name,
        ...(['owner', 'editor', 'connector'].includes(roleOf(p, user)) && { revision: p.revision, governanceStatus: p.governance?.status,
          needCount: p.needs.length, blockedCount: p.needs.filter(n => !hasAssessment(n)).length }),
        ...(['owner', 'editor'].includes(roleOf(p, user)) && { sources: p.sources, revision: p.revision }),
      }));
    },
    async get(user, id) {
      const project = accessible(user, id);
      await checkRepositoryAccess(project, user);
      return view(project, user);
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
        grouping: {}, groupingHistory: [], drafts: [] };
      project.sources = sources;
      await connectWritable(project, user, repository);
      const latest = storage.getProject(workspace, key);
      requireThat(!latest || latest.owner === user.id, 409, '项目编号已使用。');
      if (!latest) save(project);
      return { id: project.id };
    },
    publicInfo(user, projectId, invite) {
      const project = invited(projectId, invite);
      return { name: project.name, userId: user.id, login: user.login,
        latest: project.conversations.findLast(c => c.userId === user.id)?.id ?? null };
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
        const snapshot = project.repo && project.repo.type !== 'gitlab' ? await openSnapshot(project, project.sha) : null;
        let result;
        try {
          result = await callModel(() => analysis.clarify(history, snapshot, conversation.memory));
        } finally {
          await snapshot?.close?.();
        }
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
      const requested = accessible(user, projectId);
      await checkRepositoryAccess(requested, user);
      if (command === 'delete-project') {
        const project = accessible(user, projectId, ['owner']);
        const input = z.object({ name: short, revision: z.int().nonnegative() }).strict().parse(body);
        requireThat(input.name === project.name, 422, '输入的项目名称不匹配。');
        requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
        requireThat(!syncing.has(projectId) && !repositoryWrites.has(projectId) && !workers.has(projectId)
          && !disconnecting.has(projectId), 409, '项目正在处理任务，请稍后再删除。');
        storage.deleteProject(workspace, projectId);
        return { id: projectId };
      }
      const roles = { 'invite-member': ['owner'], 'remove-member': ['owner'],
        'disconnect-repository': ['owner', 'connector'],
        'enable-governance': ['owner', 'connector'],
        'accept-invite': ['invited', 'editor', 'connector'], 'connect-repository': ['owner', 'connector'] };
      const load = () => {
        const project = accessible(user, projectId, Object.hasOwn(roles, command) ? roles[command] : ['owner', 'editor']);
        requireThat(digest(authorizedRepositories(project)) === digest(authorizedRepositories(requested)), 409, '仓库关联已更新，请重试。');
        return project;
      };
      const current = load();
      const actorId = user.id;
      if (['gitlab', 'github'].includes(current.repo?.type)
        && !['invite-member', 'remove-member', 'accept-invite', 'disconnect-repository'].includes(command)) {
        const platform = current.repo.type === 'gitlab' ? gitlab : github;
        await platform.assertWrite(current.repo, user.id);
      }
      const disconnect = command === 'disconnect-repository';
      if (disconnect) {
        load();
        requireThat(!disconnecting.has(projectId), 409, '正在解除关联，请稍后重试。');
        disconnecting.add(projectId);
      }
      let result;
      try {
        result = await mutate(load, user.id + '/' + key, command, async project => {
          switch (command) {
            case 'complete-assessment': {
              const input = z.object({ needId: id, assessment: assessmentSchema, source: short, confirmed: z.literal(true), revision: z.int().nonnegative() }).parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
              const need = find(project.needs, input.needId);
              need.assessment = input.assessment;
              need.assessmentConfirmation = { source: input.source, by: user.id, at: now() };
              removeUnreviewedDrafts(project, (need.analysis?.parts || []).map(p => project.grouping[p.id]).filter(Boolean));
              queue(need, actorId);
              return {};
            }
            case 'disconnect-repository': {
              const input = z.object({ revision: z.int().nonnegative(), repository: short }).parse(body);
              requireThat(input.revision === project.revision && project.repo?.name === input.repository, 409, '仓库关联已变化，请刷新后重试。');
              requireThat(!syncing.has(projectId) && !repositoryWrites.has(projectId) && !workers.has(projectId), 409, '正在处理此仓库，请稍后再解除关联。');
              const gitLabRepo = project.repo.type === 'gitlab';
              const base = gitLabRepo ? project.repo.webUrl + '/-/blob/' : 'https://github.com/' + project.repo.name + '/blob/';
              const freeze = (sha, ref) => {
                ref.url = base + sha + '/' + ref.path.split('/').map(encodeURIComponent).join('/')
                  + (ref.start ? '#L' + ref.start + (gitLabRepo ? '-' : '-L') + ref.end : '');
              };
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
              (project.repositoryHistory ??= []).push({ repo: project.repo, branch: project.branch, sha: project.sha, governance: project.governance, groupingHistory: project.groupingHistory, by: user.id, at: now() });
              project.sources = project.plans.find(p => p.id === project.planId).sources.map(s => ({ type: 'inline', title: s.type === 'inline' ? s.title : s.path, text: s.text }));
              project.repo = null; project.branch = null; project.sha = null; project.governance = null;
              project.groupingHistory = [];
              delete project.pendingKey;
              return {};
            }
            case 'enable-governance': {
              requireThat(project.repo, 422, '请先连接代码仓库。');
              if (project.repo.type === 'gitlab') {
                const sha = await gitlab.syncGovernance(project.repo, project.id, governanceFiles(project), user.id, true);
                project.repo = { ...project.repo, accountId: user.id };
                project.governance = { ...project.governance, repo: project.repo, sha, status: 'synced', error: undefined,
                  at: now(), requestId: randomUUID(), actorId };
                return {};
              }
              const input = githubRepoInput.parse({ ...body, branch: project.branch });
              const repos = await github.repositories(user);
              const repo = repos.find(r => r.id === input.repoId && r.installation === input.installation && r.name === project.repo.name);
              requireThat(repo, 403, '请选择关联代码仓库的 GitHub App 授权。');
              const authorization = { ...repo, type: 'github', accountId: user.id };
              if (project.repo.type === 'github') project.repo = authorization;
              project.governance = { repo: authorization, status: 'queued', requestId: randomUUID(), actorId };
              return {};
            }
            case 'sync-governance':
              requireThat(project.governance, 422, '请先由仓库管理员启用治理仓。');
              project.governance.actorId = actorId;
              project.governance.status = 'queued';
              project.governance.requestId = randomUUID();
              return {};
            case 'set-implementation': {
              const input = z.object({ needId: id, revision: z.int().nonnegative(), status: z.enum(implementationStatuses),
                reason: short, release: z.string().trim().max(1000) }).parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新后重试。');
              requireThat(input.status !== '已上线' || /^https:\/\/\S+$/.test(input.release), 422, '已上线需求必须填写 HTTPS 发布或部署验证链接。');
              const need = find(project.needs, input.needId);
              requireAssessment(need);
              need.implementation = { status: input.status, reason: input.reason, release: input.release, by: user.id, at: now() };
              (need.implementationHistory ??= []).push(need.implementation);
              return {};
            }
            case 'invite-member': {
              const input = z.object({ accountId: short.regex(studioAccountId), role: z.enum(['editor', 'connector']) }).parse(body);
              const account = await accounts.find(input.accountId);
              requireThat(account, 422, '找不到该 Studio 账号。');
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
              member.pending = false;
              return {};
            }
            case 'connect-repository': {
              requireThat(!project.repo, 409, '请先解除当前仓库关联。');
              await connectWritable(project, user, repoInput.parse(body));
              project.needs.filter(n => n.work?.status === 'waiting-repository').forEach(need => queue(need, actorId));
              return {};
            }
            case 'edit-project': {
              const input = z.object({ name: short, sources: sourcesSchema, revision: z.int().nonnegative() }).strict().parse(body);
              requireThat(input.revision === project.revision, 409, '项目已更新，请刷新页面后重新编辑。');
              project.name = input.name;
              if (digest(input.sources) !== digest(project.sources)) {
                await refresh(project, input.sources, actorId);
                project.needs.filter(n => !decisionFor(project, n)).forEach(need => queue(need, actorId));
              }
              return {};
            }
            case 'refresh':
              await refresh(project, body.sources === undefined ? project.sources : sourcesSchema.parse(body.sources), actorId);
              project.needs.filter(n => !decisionFor(project, n)).forEach(need => queue(need, actorId));
              return { sha: project.sha };
            case 'process': {
              const need = find(project.needs, id.parse(body.needId));
              requireAssessment(need);
              if (need.work?.status !== 'queued') queue(need, actorId);
              return { id: need.id };
            }
            case 'decide-fit': {
              const input = z.object({ needId: id, decisionId: id, verdict: z.enum(['accepted', 'rejected']), reason: multiline }).parse(body);
              const need = find(project.needs, input.needId);
              requireAssessment(need);
              const current = decisionFor(project, need);
              requireThat(current?.verdict === 'review' && current.id === input.decisionId, 409, '规划裁定已变化。');
              const decision = { ...current, id: randomUUID(), verdict: input.verdict, reason: input.reason,
                priorDecisionId: current.id, by: user.id, at: now() };
              need.decisions.push(decision);
              if (decision.verdict === 'accepted') queue(need, actorId);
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
              const input = z.object({ candidates: z.array(id).min(1).max(12), draftId: id.optional() }).parse(body);
              const context = draftContext(project, [...new Set(input.candidates)]);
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
              const generated = await callModel(() => analysis.draft({ ...context,
                prior: last?.sections, decision: draft.decisions.at(-1) }));
              const sections = { ...generated, acceptance };
              const version = { id: randomUUID(), at: now(), sections, context };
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
              if (command === 'edit-draft') {
                const next = { ...version, id: randomUUID(), at: now(), sections: draftSections.parse(body.sections) };
                draft.versions.push(next);
                return { id: draft.id, versionId: next.id };
              }
              const decision = z.object({ verdict: z.enum(['accepted', 'returned', 'rejected']), reason: multiline }).parse(body);
              if (decision.verdict === 'accepted') {
                const candidates = new Set(activeCandidates(project).map(candidate => candidate.id));
                requireThat(version.context.candidateIds.every(id => candidates.has(id)),
                  409, '规划、代码或改动已更新，请重新生成草案再采纳。');
                const current = draftContext(project, version.context.candidateIds);
                requireThat(digest(current) === digest(version.context), 409, '规划、代码或改动已更新，请重新生成草案再采纳。');
              }
              draft.decisions.push({ ...decision, versionId: version.id, by: user.id, at: now() });
              return { id: draft.id };
            }
            default:
              throw new HttpError(404, '找不到此操作。');
          }
        }, actorId);
      } finally {
        if (disconnect) {
          disconnecting.delete(projectId);
          const current = read(projectId);
          if (current.governance?.status === 'queued') queueMicrotask(() => syncGovernance(projectId));
          if (current.needs.some(n => n.work?.status === 'queued')) runQueue(projectId);
        }
      }
      if (['complete-assessment', 'process', 'decide-fit', 'connect-repository', 'refresh', 'edit-project'].includes(command)) runQueue(projectId);
      return result;
    },
  };
}
