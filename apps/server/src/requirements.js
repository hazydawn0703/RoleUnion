import { z } from 'zod';
import { requireThat } from './http.js';
import { archived, opportunityFor } from './portfolio.js';

export const impactLevels = { individual: '个人', team: '单个团队', teams: '多个团队', organization: '整个组织', ecosystem: '跨组织或全部用户' };
export const frequencyLevels = { rare: '偶发或一次性', monthly: '每月', weekly: '每周', daily: '每天', continuous: '每天多次或持续发生' };
const evidence = z.string().trim().min(1).max(500);
export const assessmentSchema = z.object({
  impact: z.object({ level: z.enum(Object.keys(impactLevels)), description: evidence, quote: evidence }),
  frequency: z.object({ level: z.enum(Object.keys(frequencyLevels)), description: evidence, quote: evidence }),
});
export const implementationStatuses = ['待评审', '待开发', '已拒绝', '已上线'];
export const hasAssessment = need => assessmentSchema.safeParse(need.assessment).success;
export function requireAssessment(need) {
  requireThat(hasAssessment(need), 422, '请先补齐并确认用户提供的影响范围和发生频率，再继续处理需求。');
}

export function priorityScore(assessment) {
  if (!assessmentSchema.safeParse(assessment).success) return null;
  const { impact, frequency } = assessmentSchema.parse(assessment);
  return (Object.keys(impactLevels).indexOf(impact.level) + 1)
    * (Object.keys(frequencyLevels).indexOf(frequency.level) + 1) * 4;
}

// Original submissions retain their IDs and storage location. All new reports enter needs.
export const feedbackItems = project => project.bugs?.length ? project.needs.concat(project.bugs) : project.needs;
export const feedbackNumber = index => 'FB-' + String(index + 1).padStart(4, '0');
export const archivedFeedback = (project, need) => archived(opportunityFor(project, need));

export function implementationStatus(project, need) {
  if (!hasAssessment(need)) return '待评审';
  if (need.implementation) return need.implementation.status;
  const planning = need.decisions?.at(-1);
  const historical = archivedFeedback(project, need);
  if (!historical && planning?.planId !== project.planId) return '待评审';
  if (planning?.verdict === 'rejected') return '已拒绝';
  const resolved = project.drafts.findLast(draft => !draft.repair && !draft.supersededBy &&
    draft.versions.at(-1).context.parts.some(item => item.needId === need.id) &&
    (historical || draft.versions.at(-1).context.planId === project.planId));
  const decision = resolved?.decisions.find(d => d.versionId === resolved.versions.at(-1).id);
  if (decision?.verdict === 'accepted') return '待开发';
  if (decision?.verdict === 'rejected') return '已拒绝';
  return '待评审';
}

export function requirementView(project, need) {
  return { ...need, assessment: hasAssessment(need) ? need.assessment : null, blocked: !hasAssessment(need), priorityScore: priorityScore(need.assessment), implementationStatus: implementationStatus(project, need) };
}
