import { randomUUID } from 'node:crypto';
import { requireThat } from './http.js';
import { feedbackFlow, repairScope } from './feedbackFlow.js';
import { feedbackItems, requireAssessment, priorityScore } from './requirements.js';

export function flowFor(project,item) {
  const draft = project.drafts.findLast(d=>d.repair && d.versions.at(-1).context.parts.some(p=>p.needId===item.id)
    && !['returned','rejected'].includes(d.decisions.at(-1)?.verdict));
  const repair = draft && {id:draft.id,accepted:draft.decisions.at(-1)?.verdict==='accepted',releases:draft.releases};
  return feedbackFlow(item,repair,q=>project.followups.find(f=>f.id===q?.id)?.answer?.result);
}

export function openRepair(project, input, by) {
  const {reports,title,scope,basis,acceptance} = repairScope(feedbackItems(project),input);
  const at = new Date().toISOString();
  const parts = reports.map(n=>{
    requireAssessment(n);
    requireThat(!flowFor(project,n).repairId,409,'已有关联修复单，请核对当前进度。');
    return {id:randomUUID(),needId:n.id,raw:n.quotes,problem:n.problem,context:n.context,outcome:n.outcome,
      acceptanceCriteria:n.acceptanceCriteria,assessment:n.assessment,priorityScore:priorityScore(n.assessment),
      planning:{reason:basis,planId:project.planId,evidence:[]},
      part:{title:n.problem,change:scope,references:[]}};
  });
  const sections = {title,scope,problem:reports[0].problem,userScenarios:reports[0].context,
    currentBehavior:reports[0].problem,desiredBehavior:reports[0].outcome,openQuestions:'',
    acceptance:[acceptance,...reports.flatMap(n=>n.acceptanceCriteria.map(c=>c.scenario+' → '+c.expectedResult))].join('\n')};
  const context = {sha:project.sha,planId:project.planId,parts,candidateIds:[],unresolved:[],goals:[],opportunities:[]};
  const version = {id:randomUUID(),by,at,sections,context,rationale:basis};
  const draft = {id:randomUUID(),repair:true,versions:[version],decisions:[]};
  project.drafts.push(draft);
  return {id:draft.id,versionId:version.id};
}
