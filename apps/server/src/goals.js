import { feedbackItems } from './requirements.js';
import { metric, reviewDays, nextReview, surveyResult } from './productRules.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireThat } from './http.js';

const label = z.string().trim().min(1).max(240);
const reason = z.string().trim().min(1).max(2000);
const id = z.uuid();
const standard = z.discriminatedUnion('type', [
  metric.extend({ type: z.literal('metric') }),
  z.object({ type: z.literal('observation'), name: label, expected: reason }),
]);
const goalInput = z.object({ goalId: id.optional(), title: label, deadline: z.iso.date(), days: reviewDays,
  standards: z.array(standard).min(1).max(12) });
const linkInput = z.object({ needId: id, mode: z.enum(['assign', 'pool', 'extract', 'auto']),
  primary: id.optional(), related: z.array(id).default([]), reason });
const stamp = by => ({ id: randomUUID(), at: new Date().toISOString(), by });
export const current = goal => goal.versions.at(-1);
export const goalIds = link => link?.primary ? [link.primary, ...link.related] : [];
export const activeGoals = project => project.goals.filter(g => g.status === 'active');

export function activeLink(project, need) {
  const link = need.links?.at(-1);
  if (!link || link.mode === 'auto') return null;
  if (link.by === 'model' && link.decisionId !== need.decisions.at(-1)?.id) return null;
  if (!link.primary) return link;
  const valid = key => activeGoals(project).some(g => g.id === key && link.versions.includes(current(g).id));
  if (!valid(link.primary)) return null;
  const related = link.related.filter(valid);
  return related.length === link.related.length ? link : { ...link, related };
}

export function canAnalyze(project, need) {
  if (!project.goals.length && project.opportunities.some(o => o.id === need.opportunityId && o.stage === '投入')) return true;
  const link = activeLink(project, need);
  return Boolean(link?.primary || link?.mode === 'extract');
}

export function setLink(project, need, input, by) {
  const goals = activeGoals(project);
  const ids = goalIds(input);
  requireThat(ids.length === new Set(ids).size && ids.every(key => goals.some(g => g.id === key)), 409, '目标已变化或重复。');
  const link = { ...input, ...stamp(by), decisionId: need.decisions.at(-1).id,
    versions: ids.map(key => current(goals.find(g => g.id === key)).id) };
  need.links.push(link);
  return link;
}

export function manualLink(project, body, by) {
  const input = linkInput.parse(body);
  const need = feedbackItems(project).find(n => n.id === input.needId);
  const decision = need?.decisions.at(-1);
  requireThat(decision?.planId === project.planId && decision.verdict === 'accepted', 409, '请先确认需求符合规划。');
  requireThat(input.mode === 'assign' ? input.primary : !input.primary && !input.related.length, 422, '请核对主目标和关联目标。');
  setLink(project, need, input, by);
  return need;
}

export function saveGoal(project, body, by) {
  const { goalId, title, deadline, days, standards } = goalInput.parse(body);
  const goal = goalId ? activeGoals(project).find(g => g.id === goalId)
    : { id: randomUUID(), status: 'active', versions: [], reviews: [], evidence: [] };
  requireThat(goal, 409, '目标已关闭。');
  goal.versions.push({ ...stamp(by), title, deadline, days, planId: project.planId,
    standards: standards.map(s => ({ ...s, id: randomUUID() })) });
  if (!goalId) project.goals.push(goal);
  return goal;
}

export function goalSnapshot(project, parts, primary) {
  if (!project.goals.length) {
    requireThat(!primary, 409, '当前项目尚未设置产品目标。');
    return [];
  }
  const links = parts.map(part => part.link);
  requireThat(links.every(link => link?.primary), 409, '请先为每条需求确定主目标。');
  const choices = [...new Set(links.map(link => link.primary))];
  const selected = primary ?? (choices.length === 1 ? choices[0] : null);
  requireThat(choices.includes(selected), 409, '请从来源需求中选择一个统一的主目标。');
  const ids = new Set(links.flatMap(goalIds));
  const goals = activeGoals(project).filter(g => ids.has(g.id)).map(g => ({
    goalId: g.id, ...current(g), primary: selected === g.id,
  }));
  return goals.sort((a, b) => Number(b.primary) - Number(a.primary));
}

export function goalFor(project, body) {
  const goal = activeGoals(project).find(g => g.id === body.goalId);
  requireThat(goal && current(goal).id === body.versionId, 409, '目标已变化，请刷新。');
  return goal;
}

export function recordEvidence(goal, body, by) {
  const item = current(goal).standards.find(s => s.id === body.standardId);
  requireThat(item, 422, '请选择当前目标的标准。');
  const common = { ...stamp(by), versionId: current(goal).id, standardId: item.id, source: reason.parse(body.source) };
  if (item.type === 'metric') {
    const { value, start, end } = z.object({ value: z.number(), start: z.iso.date(), end: z.iso.date() }).parse(body);
    requireThat(start <= end, 422, '请检查统计区间。');
    goal.evidence.push({ ...common, value, start, end, met: item.operator === '>=' ? value >= item.target : value <= item.target });
  } else {
    goal.evidence.push({ ...common, observation: reason.parse(body.observation), met: z.boolean().parse(body.met) });
  }
}

export function reviewData(project, goal, today = new Date().toISOString().slice(0, 10)) {
  const version = current(goal);
  const reviews = goal.reviews.filter(r => r.versionId === version.id);
  const seen = new Set(reviews.at(-1)?.seen);
  const evidence = goal.evidence.filter(e => e.versionId === version.id);
  const surveys = project.followups.filter(f => f.versions.includes(version.id));
  const responses = surveys.filter(f => f.answer).map(f => ({ id: f.id, problem: f.problem, ...f.answer }));
  const pending = surveys.filter(f => !f.answer && (f.release || feedbackItems(project).some(n => n.implementation?.followupId === f.id))).length;
  const events = new Set();
  const due = today >= version.deadline;
  const scheduled = nextReview(reviews.at(-1)?.at ?? version.at, version.days);
  if (!due && today >= scheduled.slice(0, 10)) events.add('定期复盘');
  if (due && !reviews.some(r => r.final)) events.add('观察期结束');
  for (const e of evidence.filter(e => !seen.has(e.id))) events.add(e.met ? '标准有达标记录' : '标准尚未满足');
  for (const f of responses.filter(f => !seen.has(f.id))) {
    if (['部分解决', '仍未解决'].includes(f.result)) events.add('用户仍有困难');
    if (f.result === '已解决') events.add('用户确认解决');
  }
  const opportunities = feedbackItems(project).filter(n => activeLink(project, n)?.suggestGoal === goal.id &&
    n.decisions.at(-1)?.planId === project.planId && n.decisions.at(-1).verdict === 'accepted')
    .map(n => ({ id: n.links.at(-1).id, problem: n.problem, reason: n.links.at(-1).reason }));
  if (opportunities.some(o => !seen.has(o.id))) events.add('机会池有新依据');
  if (events.size && evidence.some(e => e.met) && responses.some(r => ['部分解决', '仍未解决'].includes(r.result))) events.add('指标与回访需交叉核对');
  const answered = responses.filter(r => r.result !== '尚未试用');
  if (events.size && answered.some(r => r.result === '已解决') && answered.some(r => r.result !== '已解决')) events.add('回访结果不一致');
  return { version, nextReview: scheduled, evidence, responses, pending, opportunities, due, events: goal.status === 'active' ? [...events] : [] };
}

export function recordReview(project, goal, body, by) {
  const data = reviewData(project, goal);
  const input = z.object({ decision: z.enum(['继续投入', '调整方向', '确认完成', '终止目标']), reason, next: reason }).parse(body);
  const seen = [...data.evidence, ...data.responses, ...data.opportunities].map(e => e.id);
  goal.reviews.push({ ...input, ...stamp(by), versionId: data.version.id, final: data.due, seen,
    analysis: goal.analysis?.revision === project.revision ? goal.analysis.text : null });
  if (input.decision === '确认完成') goal.status = 'completed';
  if (input.decision === '终止目标') goal.status = 'stopped';
}

export function registerFollowup(project, need, release, request) {
  const previous = need.implementation;
  if (!request && previous?.status === '已上线' && previous.release === release) return previous.followupId;
  const versions = new Set();
  for (const draft of project.drafts) {
    const last = draft.versions.at(-1);
    if (draft.decisions.at(-1)?.verdict === 'accepted' && last.context.parts.some(p => p.needId === need.id)) {
      for (const g of last.context.goals) {
        const goal = project.goals.find(item => item.id === g.goalId);
        if (goal.status === 'active' && current(goal).id === g.id) versions.add(g.id);
      }
    }
  }
  if (!versions.size) for (const g of activeGoals(project)) {
    if (goalIds(activeLink(project, need)).includes(g.id)) versions.add(current(g).id);
  }
  const entry = { id: request ? request.id : randomUUID(), ...(request && { release }), needId: need.id, conversationId: need.conversationId, at: new Date().toISOString(),
    problem: need.problem, criteria: need.acceptanceCriteria, versions: [...versions] };
  project.followups.push(entry);
  return entry.id;
}

export function pendingFollowups(project, userId) {
  const own = new Set(project.conversations.filter(c => c.userId === userId).map(c => c.id));
  return project.followups.filter(f => own.has(f.conversationId) && !f.answer &&
    (f.release || feedbackItems(project).some(n => n.id === f.needId && n.implementation?.followupId === f.id)))
    .map(({ id, conversationId, problem, criteria, release }) => ({ id, conversationId, problem, criteria, release }));
}

export function answerFollowup(project, userId, conversationId, body) {
  const { followupId, result, note } = z.object({ followupId: id,
    result: surveyResult, note: z.string().trim().max(2000) }).parse(body);
  requireThat(pendingFollowups(project, userId).some(f => f.id === followupId && f.conversationId === conversationId),
    409, '回访已结束，请刷新。');
  project.followups.find(f => f.id === followupId).answer = { result, note, at: new Date().toISOString() };
  return {};
}
