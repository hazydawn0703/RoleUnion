import { archivedFeedback, feedbackItems, feedbackNumber, requirementView } from './requirements.js';
import { flowFor } from './repairs.js';
import { flowEvents } from './feedbackFlow.js';
import { decisionTrace } from './trace.js';
import { activeLink, reviewData } from './goals.js';
import { opportunityBoard } from './opportunities.js';

const decisions = { accepted:'已采纳', returned:'已退回', rejected:'已拒绝', deferred:'已暂缓', withdrawn:'来源已移除' };
const summary = (...parts) => parts.flat().filter(v=>v !== undefined && v !== null && v !== '').join(' · ');

export function projectTrace(project, full) {
  const responses = new Map(project.followups.map(f=>[f.id,f]));
  const published = new Set(project.drafts.flatMap(d=>d.releases?.flatMap(r=>r.requests.map(q=>q.id)) ?? []));
  const goals = project.goals.map(g => {
    const v = g.versions.at(-1);
    if (!full) return { id:g.id, title:v.title };
    const review = reviewData(project,g);
    const latest = new Map(review.evidence.map(e=>[e.standardId,e]));
    const missing = [...latest.values()].filter(e=>!e.met);
    const current = g.status === 'active';
    return { id:g.id, title:v.title, at:v.at, status:current ? '进行中' : '已关闭', closed:!current,
      due:review.events.includes('观察期结束') ? v.deadline : review.events.includes('定期复盘') && review.nextReview,
      gap:missing.length && missing.length + ' 项成功标准的最新记录未达标', observation:missing.map(e=>e.id),
      events:[
        ...g.versions.map((r,i)=>({ at:r.at,title:'目标 v'+(i+1),detail:summary(r.title,r.standards.map(s=>summary(s.name,s.expected ?? (s.operator + s.target + s.unit)))) })),
        ...g.evidence.map(e=>({ at:e.at,title:e.met?'验证达标':'验证未达标',detail:summary(e.value,e.observation,e.source) })),
        ...g.reviews.map(r=>({ at:r.at,title:r.decision,detail:summary(r.reason,r.next) })),
      ] };
  });
  const needs = feedbackItems(project).filter(n=>full || n.kind!=='bug').map((n, index)=>{
    const view = requirementView(project,n);
    const common = { id:n.id,title:n.problem,status:view.implementationStatus };
    if (!full) return common;
    const flow=flowFor(project,n);
    const link = activeLink(project,n);
    return { ...common, flow,bug:flow.kind==='bug',status:flow.stage ?? common.status, detail:summary(feedbackNumber(index),n.context,n.outcome,n.quotes,n.acceptanceCriteria,view.priorityScore!=null ? '优先级 '+view.priorityScore+'/100' : ''), at:n.submittedAt, opportunity:n.opportunityId,
      goals:link && [link.primary,...link.related], score:view.priorityScore,
      open:!archivedFeedback(project,n) && !['已拒绝','已上线'].includes(view.implementationStatus),
      events:[...flowEvents(flow),...(n.decisions ?? []).map(d=>({at:d.at,title:'规划判断',detail:d.reason})),
        ...(n.links ?? []).map(l=>({at:l.at,title:'目标关联',detail:l.reason})),
        ...(n.implementationHistory ?? []).map(i=>({at:i.at,title:i.status,detail:i.reason,url:i.release}))],
      releases:(n.implementationHistory ?? []).filter(i=>i.followupId && !published.has(i.followupId)).map(i=>{
        const f = responses.get(i.followupId);
        return { id:i.followupId, title:n.problem, at:i.at,url:i.release,reason:i.reason,
          goals:project.goals.filter(g=>g.versions.some(v=>f?.versions.includes(v.id))).map(g=>g.id),
          requests:f ? [{id:f.id,need:n.id,answer:f.answer?.result,text:f.answer?.note,at:f.answer?.at}] : [] };
      }),
    };
  });
  const changes = [...(project.changes ?? []), ...(full ? (project.repositoryHistory ?? []).flatMap(h=>h.changes ?? []) : [])];
  const prds = project.drafts.map(d=>{
    const last = d.versions.at(-1);
    const verdict = d.decisions.find(x=>x.versionId===last.id);
    const sources = new Set(last.context.parts.map(p=>p.needId));
    return { id:d.id,repair:d.repair, accepted:full && verdict?.verdict==='accepted' && verdict.at,
      rejected:Boolean(d.supersededBy || ['rejected','deferred','withdrawn'].includes(verdict?.verdict)),
      released:feedbackItems(project).some(n=>sources.has(n.id) && n.implementation?.status==='已上线' && n.implementation.at>=verdict?.at),
      versions:(full ? d.versions : [last]).map(v=>{
        const decision = d.decisions.find(x=>x.versionId===v.id);
        const code = decision?.verdict === 'accepted' && d.allocation?.code;
        return { id:v.id,title:code ? code + ' · ' + v.sections.title : v.sections.title,
          at:full ? v.at : undefined,number:d.versions.indexOf(v)+1,
          status:full ? decisions[decision?.verdict] || (d.supersededBy ? '已合并' : d.repair ? '待评审' : '待决策') : '',
          detail:summary(Object.values(v.sections),full ? [v.rationale,summary(v.context.goals?.map(g=>g.title)),...v.context.parts.map(p=>summary(p.part.title,p.part.change))] : []),
          needs:full ? v.context.parts.map(p=>p.needId) : [],
          opportunities:full ? v.context.opportunities ?? [] : [],
          goals:full ? v.context.goals?.map(g=>g.goalId) : [],
          events:[...(full && decision ? [{at:decision.at,title:decisions[decision.verdict],detail:decision.reason}] : []),
            ...(full && v.review ? [{at:v.at,title:'AI 评审',detail:summary(v.review.summary,v.review.risks,v.review.blockers)}] : []),
            ...(d.questions ?? []).filter(q=>q.revision===v.id).map(q=>({at:q.at,title:'评审问答',detail:summary(q.text,q.answer?.text)}))] };
      }),
      deliveries:changes.filter(c=>c.draftId===d.id && (full || c.versionId===last.id)).map(({id,versionId,pull})=>({
        id, version:versionId, title:'PR #'+pull.number, url:pull.url, merged:pull.state==='merged',closed:pull.state==='closed',
        status:({closed:'已关闭',merged:'已合并',open:'评审中'})[pull.state],at:pull.mergedAt,
      })),
      releases:full ? (d.releases ?? []).map(r=>({
        id:r.requests[0].id, title:last.sections.title,at:r.at,url:r.url,
        requests:r.requests.map(q=>{
          const answer=responses.get(q.id)?.answer;
          return {id:q.id,need:q.item,answer:answer?.result,text:answer?.note,at:answer?.at};
        }),
      })) : [],
    };
  });
  const trace = decisionTrace({ goals, needs, prds, opportunities:full ? opportunityBoard(project) : [],
    actions:full ? project.traceActions : [] });
  if (!full) trace.alerts = [];
  return trace;
}
