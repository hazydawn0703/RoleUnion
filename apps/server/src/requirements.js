import { z } from 'zod';
import { requireThat } from './http.js';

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

export function implementationStatus(project, need) {
  if (!hasAssessment(need)) return '待评审';
  if (need.implementation) return need.implementation.status;
  const planning = need.decisions?.at(-1);
  if (planning?.planId !== project.planId) return '待评审';
  if (planning.verdict === 'rejected') return '已拒绝';
  const source = need.opportunityId ? feedbackItems(project).find(n => n.opportunityId === need.opportunityId &&
    n.decisions?.at(-1)?.planId === project.planId && n.decisions?.at(-1)?.verdict === 'accepted') : need;
  const chosen = project.opportunities?.find(o => o.id === need.opportunityId)?.history.findLast(e => e.type === '决策');
  const approved = project.drafts.some(d => {
    const v = d.versions.at(-1);
    return v.context.opportunityIds?.includes(need.opportunityId) && v.context.planId === project.planId
      && v.context.parts.some(p => p.needId === need.id && p.link?.id === need.links.at(-1)?.id)
      && v.context.opportunities.some(o => o.id === need.opportunityId && o.decision.at === chosen?.at)
      && d.decisions.some(r => r.versionId === v.id && r.verdict === 'accepted');
  });
  if (approved) return '待开发';
  if (source?.analysis?.sha !== project.sha || source?.analysis?.decisionId !== source?.decisions.at(-1)?.id) return '待评审';
  const parts = source.analysis?.parts.filter(part => part.kind === 'change') || [];
  const decisions = new Map();
  for (const draft of project.drafts) {
    const version = draft.versions.at(-1);
    if (version.context.sha !== project.sha || version.context.planId !== project.planId
      || version.context.parts.some(item => project.grouping[item.id] !== item.candidateId)) continue;
    const decision = draft.decisions.find(d => d.versionId === version.id);
    if (!decision) continue;
    for (const item of version.context.parts) {
      if (item.needId !== need.id) continue;
      if (!decisions.has(item.id) || decisions.get(item.id).at < decision.at) decisions.set(item.id, decision);
    }
  }
  if (parts.length && parts.every(part => decisions.get(part.id)?.verdict === 'accepted')) return '待开发';
  if (parts.length && parts.every(part => decisions.get(part.id)?.verdict === 'rejected')) return '已拒绝';
  return '待评审';
}

export function requirementView(project, need) {
  return { ...need, assessment: hasAssessment(need) ? need.assessment : null, blocked: !hasAssessment(need), priorityScore: priorityScore(need.assessment), implementationStatus: implementationStatus(project, need) };
}

export function removeUnreviewedDrafts(project, candidateIds) {
  const affected = new Set(candidateIds);
  project.drafts = project.drafts.filter(draft => {
    const reviewed = new Set(draft.decisions.map(decision => decision.versionId));
    draft.versions = draft.versions.filter(version => reviewed.has(version.id)
      || !version.context.candidateIds.some(id => affected.has(id)));
    return draft.versions.length > 0;
  });
}
