import { registerProjectTools } from './projectTools.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { changeInput, inspectRepository, takeoverInput } from './governance.js';
import { HttpError, readJson, requireThat } from './http.js';

const repository = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const projectId = z.uuid();
const requestId = z.uuid();
const sha = z.string().regex(/^[a-f0-9]{40}$/);

export async function handleMcp(request, response, { user, origin, workspacePath, studioPath, projects, github }) {
  const server = new McpServer({ name: 'RoleUnion', version: '1.0.0' }, {
    instructions: '先勘察默认分支和现行规格。如果已有可访问项目，先请用户选择继续使用哪个项目或创建新项目，再确认治理方式。接管与工程变更只创建草稿 PR。请在原仓库完成代码、测试和评审，通过查询交付进度核验合并结果。',
  });
  const tool = (name, description, inputSchema, readOnly, handler) => {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly } }, async input => {
      try {
        const result = await handler(input);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        if (!(error instanceof HttpError || error instanceof z.ZodError)) {
          console.error('MCP operation failed:', error.name, error.status || '');
        }
        const message = error instanceof HttpError ? error.message : error instanceof z.ZodError
          ? '工具参数不符合要求。' : '操作失败，请检查 GitHub App 权限后重试。';
        return { isError: true, content: [{ type: 'text', text: message }],
          structuredContent: { status: error.status ?? (error instanceof z.ZodError ? 422 : 502), message } };
      }
    });
  };
  async function authorizedRepo(name) {
    const repos = await github.repositories(user);
    const repo = repos.find(item => item.name.toLowerCase() === name.toLowerCase());
    requireThat(repo, 403, '请确认账号有仓库写权限，并授权 GitHub App 读取该仓库。');
    return repo;
  }
  tool('inspect_repository', '勘察 GitHub 默认分支，列出规格、规划、Agent 指引及 CI。使用 paths 分批读取相关文件。',
    { repository, paths: z.array(z.string()).max(5).optional(), baseSha: sha.optional() }, true, async input => {
      const repo = await authorizedRepo(input.repository);
      const { snapshot, relevant, truncated, legacyProjectIds } = await inspectRepository(github, repo);
      requireThat(!input.baseSha || snapshot.sha === input.baseSha, 409, '默认分支已更新，请重新勘察。');
      const files = [];
      for (const path of input.paths ?? []) {
        requireThat(relevant.includes(path), 422, '只能读取勘察清单中的文件。');
        files.push({ path, content: await snapshot.read(path) });
      }
      const url = origin + workspacePath;
      const existingProjects = projects.list(user).filter(project => project.repo?.toLowerCase() === repo.name.toLowerCase())
        .map(({ id, name, role }) => ({ projectId: id, name, role, projectUrl: url + '/projects/' + id }));
      return { repository: repo.name, branch: snapshot.defaultBranch, sha: snapshot.sha, paths: relevant, truncated, files,
        existingProjects, legacyProjectCount: legacyProjectIds.length,
        workspaces: projects.workspaces.list(user).filter(w => w.permissions?.includes('project.create'))
          .map(({ id, name }) => ({ workspaceId: id, name })) };
    });
  tool('connect_repository', '新建项目需指定勘察结果中的 workspaceId，重新关联需指定 projectId。完整治理还需提交接管 PR。',
    { repository, baseSha: sha, requestId, projectId: projectId.optional(), workspaceId: z.string().min(1).optional(), name: z.string().optional(),
      sources: z.array(z.union([z.object({ type: z.literal('repository'), path: z.string() }),
        z.object({ type: z.literal('inline'), title: z.string(), text: z.string() })])).optional(),
      mode: z.enum(['requirements', 'full']), confirmed: z.literal(true) }, false, async input => {
      requireThat(Boolean(input.workspaceId) !== Boolean(input.projectId), 422, '请选择一个工作区新建项目，或指定已有项目。');
      const repo = await authorizedRepo(input.repository);
      const snapshot = await github.open(repo, repo.branch);
      requireThat(snapshot.sha === input.baseSha, 409, '默认分支已更新，请重新勘察。');
      const repository = { repoId: repo.id, installation: repo.installation, branch: repo.branch, baseSha: input.baseSha };
      const result = input.projectId
        ? await projects.action(user, input.projectId, 'connect-repository', repository, input.requestId)
        : await projects.create(user, { workspaceId: input.workspaceId, name: input.name, sources: input.sources, repository }, input.requestId);
      const project = projects.get(user, input.projectId ?? result.id);
      const url = origin + workspacePath;
      return { projectId: project.id, mode: 'requirements', pendingTakeover: input.mode === 'full',
        projectUrl: url + '/projects/' + project.id,
        feedbackUrl: project.invite && origin + studioPath + '/submit/' + project.id + '/' + project.invite };
    });
  tool('propose_takeover', '提交接管草稿 PR。提供已确认的迁移说明、保留其他规则的 AGENTS.md 和规格基线。',
    { projectId, requestId, ...takeoverInput }, false, ({ projectId, requestId, ...body }) =>
      projects.action(user, projectId, 'takeover', body, requestId));
  registerProjectTools((name, description, schema, permission, handler) =>
    tool(name, description, schema, permission === 'project.read', input => handler(user, input)), {
    projectId, workspaceId: z.string().min(1),
    list: actor => ({
      workspaces: projects.workspaces.list(actor).filter(w => w.permissions).map(({ id, name, permissions }) => ({ id, name, permissions })),
      projects: projects.list(actor),
    }),
    read: (actor, input) => {
      const project = projects.get(actor, input.project_id);
      return { id: project.id, name: project.name, workspace_id: project.workspace_id,
        repository: project.repo?.name, approved: projects.approvedDrafts(actor, project.id) };
    },
    async create(actor, { workspace_id, request_id, name, goal }) {
      const { id } = await projects.create(actor, { workspaceId: workspace_id, name, goal }, request_id);
      return { id, name, workspace_id, projectUrl: origin + workspacePath + '/projects/' + id };
    },
    approved(actor, { project_id, prd_id }) {
      const version = projects.approvedDrafts(actor, project_id).find(item => item.draftId === prd_id);
      requireThat(version, 404, '找不到已采纳的 PRD。');
      return projects.approvedDraft(actor, project_id, prd_id, version.versionId);
    },
    tasks: (actor, { project_id }) => projects.engineeringTasks(actor, project_id),
  });
  tool('start_engineering_change', '用采纳的 PRD 建立草稿 PR，提供规格、设计和实施任务。之后在返回的分支继续完成代码和测试。',
    { projectId, requestId, ...changeInput }, false, ({ projectId, requestId, ...body }) =>
      projects.action(user, projectId, 'start-change', body, requestId));
  tool('refresh_delivery', '从 GitHub 刷新接管及工程 PR 状态，查询发布证据。',
    { projectId, requestId }, false, async input => {
      const delivery = await projects.action(user, input.projectId, 'refresh-delivery', {}, input.requestId);
      const project = projects.get(user, input.projectId);
      return { ...delivery, mode: delivery.takeover?.state === 'merged' ? 'full' : 'requirements',
        releases: project.needs?.filter(need => need.implementationStatus === '已上线')
          .map(need => ({ needId: need.id, release: need.implementation?.release })) };
    });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.once('close', () => { void server.close(); });
  const body = request.method === 'POST' ? await readJson(request, 2_500_000) : undefined;
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}
