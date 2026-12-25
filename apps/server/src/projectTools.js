import { z } from 'zod';
import { projectFields } from './productRules.js';

export function registerProjectTools(register, { projectId, workspaceId, list, read, create, approved }) {
  register('list_projects', 'List accessible projects before selecting a project.', {}, 'project.read', list);
  register('read_project', 'Read the selected project and its recorded repository.',
    { project_id: projectId }, 'project.read', read);
  register('create_project', 'Create a project after confirming the name and goal. Reuse request_id on retries.',
    { ...projectFields.shape, request_id: z.uuid(), confirmed: z.literal(true),
      ...(workspaceId && { workspace_id: workspaceId }) }, 'project.create', create);
  register('read_approved_prd', 'Read the accepted PRD and acceptance criteria. If archive_path is provided, commit validated change.json there in the delivery PR and remove its active directory.',
    { project_id: projectId, prd_id: z.uuid() }, 'project.read', approved);
}
