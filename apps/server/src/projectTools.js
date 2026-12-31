import { z } from 'zod';
import { projectFields } from './productRules.js';

// Derive the queue from live project records. Polling must not claim a task or grant write access.
export function engineeringTasks(projectId, approved, reports) {
  const tasks = approved.map(({ id, version, title, acceptance, requirement_number }) => ({
    kind: 'implement', dedup_key: [projectId, 'prd', id, version].join('/'),
    prd_id: id, version, title, acceptance, ...(requirement_number && { requirement_number }),
  }));
  for (const report of reports) {
    const { flow, id } = report;
    if (flow?.kind !== 'bug' || !flow.open || flow.stage !== '待确认') continue;
    const { problem, context, outcome, acceptanceCriteria } = report.triage ?? report;
    if (!acceptanceCriteria?.length) continue;
    tasks.push({
      kind: 'reproduce', dedup_key: [projectId, 'feedback', id].join('/'), feedback_id: id,
      title: problem, severity: flow.severity, scenario: context, expected: outcome,
      acceptance: acceptanceCriteria.map(({ scenario, expectedResult }) => scenario + ' → ' + expectedResult).join('\n'),
    });
  }
  return { project_id: projectId, tasks };
}

export function registerProjectTools(register, { projectId, workspaceId, list, read, create, approved, tasks }) {
  register('list_projects', 'List accessible projects before selecting a project.', {}, 'project.read', list);
  register('read_project', 'Read the selected project and its recorded repository.',
    { project_id: projectId }, 'project.read', read);
  register('create_project', 'Create a project after confirming the name and goal. Reuse request_id on retries.',
    { ...projectFields.shape, request_id: z.uuid(), confirmed: z.literal(true),
      ...(workspaceId && { workspace_id: workspaceId }) }, 'project.create', create);
  register('read_approved_prd', 'Read the accepted PRD and acceptance criteria. If archive_path is provided, commit validated change.json there in the delivery PR and remove its active directory.',
    { project_id: projectId, prd_id: z.uuid() }, 'project.read', approved);
  register('list_engineering_tasks', 'Read outstanding accepted PRDs and, for editors, reported defects awaiting reproduction. Deduplicate by dedup_key. Reproduce tasks are investigation only. Recheck the accepted version before implementation. This list never authorizes external writes, merges or releases.',
    { project_id: projectId }, 'project.read', tasks);
}
