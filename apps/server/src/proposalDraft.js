import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { acceptanceCriteria, draftSections } from './analysis.js';
import { activeLink, goalSnapshot } from './goals.js';
import { requireThat } from './http.js';
import { opportunityBoard, strategyKey } from './opportunities.js';
import { decideOpportunity, invest, paused, recommend } from './portfolio.js';
import { boundaryStatus } from './reviewBoundary.js';
import { unresolved } from './productRules.js';
import { feedbackItems, priorityScore, requireAssessment } from './requirements.js';
import { changeEdits, selection } from './solutions.js';

const scopes = z.array(z.object({
  opportunityId: z.uuid(), revision: z.string(), selected: selection.optional(), edits: changeEdits.optional(),
})).min(1).max(12).refine(rows => new Set(rows.map(row => row.opportunityId)).size === rows.length);

function sameSelection(a, b) {
  return isDeepStrictEqual(a.selected.toSorted(), b.selected.toSorted()) && isDeepStrictEqual(a.edits, b.edits);
}

export function pendingProduct(draft) {
  return !draft.repair && !draft.supersededBy && !draft.decisions.length;
}

export function freshDraft(project, version, board) {
  const { context } = version;
  return Boolean(version.review && context.planId === project.planId && context.sha === project.sha &&
    context.opportunities?.length && context.opportunities.every(scope => {
      const item = board.find(o => o.id === scope.id);
      return item?.canInvest && !paused(item) && item.pending.length && item.revision === scope.revision;
    }));
}

export function requireCurrentEvidence(project, version) {
  const board = opportunityBoard(project);
  requireThat(freshDraft(project, version, board), 409, '目标、方案、代码或反馈已变化，请重新生成。');
  requireThat(!feedbackItems(project).some(n => n.work?.status === 'queued' &&
    version.context.opportunityIds.includes(n.opportunityId)), 409, '正在核对最新反馈，请处理完成后重试。');
  return board;
}

export function withdrawEmptyDrafts(project, opportunityId, by) {
  const board = opportunityBoard(project);
  for (const draft of project.drafts.filter(pendingProduct)) {
    const { id, context } = draft.versions.at(-1);
    if (!context.opportunityIds?.includes(opportunityId) ||
      board.some(o => context.opportunityIds.includes(o.id) && o.pending.length)) continue;
    draft.decisions.push({ versionId: id, by, at: new Date().toISOString(), verdict: 'withdrawn',
      reason: '该草案的反馈已全部移出原机会。' });
  }
}

function contextFor(project, opportunities, board) {
  const items = feedbackItems(project);
  const unresolved = [];
  const parts = opportunities.flatMap(scope => {
    const view = board.find(o => o.id === scope.id);
    const needs = view.pending.map(id => items.find(n => n.id === id));
    const lead = needs[0];
    const analysis = lead.analysis;
    const reports = analysis?.sha === project.sha && analysis.decisionId === lead.decisions.at(-1).id
      ? analysis.parts : [];
    for (const { kind, title, reason, references } of reports) {
      if (kind === 'verify') unresolved.push({ needId: lead.id, title, reason, references });
    }
    const part = {
      id: scope.id, title: scope.title, goal: lead.outcome, reason: scope.reason,
      current: reports.map(p => p.current).join('\n') || '待核实',
      change: [...new Set(scope.solutions.flatMap(s => s.changes))].join('\n'),
      references: reports.flatMap(p => p.references),
    };
    return needs.map(need => {
      requireAssessment(need);
      requireThat(acceptanceCriteria.safeParse(need.acceptanceCriteria).success, 409, '请补齐原始反馈的验收标准。');
      return {
        opportunityId: scope.id, id: scope.id, needId: need.id, part, raw: need.quotes,
        problem: need.problem, context: need.context, outcome: need.outcome,
        acceptanceCriteria: need.acceptanceCriteria, assessment: need.assessment, priorityScore: priorityScore(need.assessment),
        planning: need.decisions.at(-1), link: activeLink(project, need),
      };
    });
  });
  return { parts, opportunities, opportunityIds: opportunities.map(o => o.id), unresolved, planId: project.planId,
    sha: project.sha, goals: goalSnapshot(project, parts) };
}

function reviewInput(context, sections) {
  const needs = context.parts.map(({ problem, context, outcome, acceptanceCriteria }) =>
    ({ problem, context, outcome, acceptanceCriteria }));
  return {
    sections, needs, solutions: context.opportunities.flatMap(o => o.solutions),
    evidence: {
      current: [...new Set(context.parts.map(p => p.part.current))],
      unresolved: context.unresolved.map(({ title, reason }) => ({ title, reason })),
    },
  };
}

function revisedSections(version, input) {
  return draftSections.parse({ ...input, acceptance: version.sections.acceptance });
}

function checkedBoundary(version) {
  const status = boundaryStatus(version.review);
  requireThat(status !== 'invalid', 409, '本版需求边界评审记录异常，请联系管理员核查。');
  return status;
}

export async function suggestDraftRevision(version, suggest, { selection, overrides }) {
  checkedBoundary(version);
  const { blockers, recommendations, scope } = version.review;
  requireThat(blockers.length, 409, '当前版本没有需要修订的 AI 评审问题。');
  const result = await suggest({ ...reviewInput(version.context, version.sections), blockers, recommendations, scope, selection, overrides });
  return { recommendations: result.recommendations, sections: revisedSections(version, result.sections) };
}

export async function reviseDraft(version, input, by, review, { selection, overrides }) {
  const supplemental = checkedBoundary(version) === 'missing' && !selection && !overrides?.length;
  const sections = revisedSections(version, input);
  requireThat(supplemental || Object.keys(sections).some(key => sections[key] !== version.sections[key]), 409, '请先修改 PRD 正文。');
  const result = await review({ ...reviewInput(version.context, sections), selection, overrides,
    previous: { sections: version.sections, review: version.review } });
  return { ...version, by, edited: true, id: randomUUID(), at: new Date().toISOString(), sections, review: result };
}

export async function prepareDraft(project, input, by, { advise, generate, review }) {
  const requests = scopes.parse(input);
  const board = opportunityBoard(project);
  const views = requests.map(({ opportunityId, revision }) => {
    const view = board.find(o => o.id === opportunityId);
    requireThat(view?.revision === revision && view.pending.length && !paused(view), 409, '机会已变化，请刷新后核对。');
    requireThat(view.canInvest, 409, '请先为该机会统一主目标。');
    return view;
  });
  const pending = new Set(views.flatMap(o => o.pending));
  requireThat(!feedbackItems(project).some(n => pending.has(n.id) && n.work?.status === 'queued'),
    409, '正在核对最新反馈，请处理完成后重试。');
  requireThat(views.every(o => o.primary === views[0].primary), 409, '请组合主目标一致的机会。');
  const ids = new Set(views.map(o => o.id));
  const prior = project.drafts.filter(d => pendingProduct(d) &&
    d.versions.at(-1).context.opportunities?.some(o => ids.has(o.id)));
  const same = prior.find(d => {
    const rows = d.versions.at(-1).context.opportunities;
    return rows.length === ids.size && rows.every(o => ids.has(o.id));
  });
  const last = same?.versions.at(-1);
  if (last && checkedBoundary(last) === 'verified' && freshDraft(project, last, board) && !last.review.blockers.length && requests.every(r =>
    !r.selected ? !r.edits : sameSelection(r, last.context.opportunities.find(o => o.id === r.opportunityId)))) {
    return { id: same.id, versionId: last.id, shared: true };
  }
  requireThat(!prior.some(d => d.questions?.some(unresolved)), 409, '请先处理阻塞问题和待确认修订。');
  requireThat(prior.every(d => d.versions.at(-1).context.opportunities.every(o => ids.has(o.id) ||
    !board.some(item => item.id === o.id && item.pending.length))), 409, '请同时选择原组合中的其他机会。');
  const opportunities = [];
  for (const [index, view] of views.entries()) {
    const { selected, edits } = requests[index];
    const proposal = await recommend(project, view, advise, selected, edits);
    opportunities.push({ id: view.id, title: view.title, evidenceKey: view.evidenceKey,
      adjusted: Boolean(selected), ...proposal });
  }
  const updated = opportunityBoard(project);
  for (const o of opportunities) o.revision = updated.find(item => item.id === o.id).revision;
  const context = contextFor(project, opportunities, updated);
  const acceptance = context.parts.map(({ problem, acceptanceCriteria: criteria }) =>
    ['### ' + problem, ...criteria.map(({ scenario, expectedResult }) =>
      '- 场景：' + scenario + '\n  预期结果：' + expectedResult)].join('\n')).join('\n\n');
  const rationale = opportunities.map(o => o.reason).join('\n');
  const generated = await generate({
    opportunities, rationale, goals: context.goals.map(({ title, standards, primary }) => ({ title, standards, primary })),
    prior: last?.sections, decisions: last?.review?.scope?.decisions,
    parts: context.parts.map(({ problem, outcome, context, acceptanceCriteria, planning, part }) =>
      ({ problem, outcome, context, acceptanceCriteria, planning: { reason: planning.reason, evidence: planning.evidence },
        current: part.current, change: part.change })),
    unresolved: context.unresolved.map(({ title, reason }) => ({ title, reason })),
  });
  const sections = draftSections.parse({ ...generated, acceptance });
  const inputForReview = reviewInput(context, sections);
  if (last) {
    inputForReview.previous = { sections: last.sections, review: last.review };
    // History-only updates also change opportunity revisions. Only changes to the
    // evidence or selected work justify widening an incremental review.
    inputForReview.scopeChanged = last.context.planId !== context.planId || last.context.sha !== context.sha ||
      opportunities.some(o => {
        const priorScope = last.context.opportunities.find(s => s.id === o.id);
        return priorScope.evidenceKey !== o.evidenceKey || !sameSelection(priorScope, o);
      });
  }
  const result = await review(inputForReview);
  const version = { id: randomUUID(), at: new Date().toISOString(), by, context, sections, rationale, review: result };
  const draft = same ?? { id: randomUUID(), versions: [], decisions: [] };
  draft.versions.push(version);
  if (!same) project.drafts.push(draft);
  for (const d of prior) if (d !== draft) d.supersededBy = draft.id;
  return { id: draft.id, versionId: version.id };
}

export function decideProduct(project, board, version, body, by) {
  const { verdict, reason } = z.object({
    verdict: z.enum(['accepted', 'deferred', 'rejected']), reason: z.string().trim().max(1500).optional(),
  }).parse(body);
  requireThat(verdict === 'accepted' || reason, 422, '请填写暂缓或不采纳的原因。');
  const rationale = reason || '采纳本版 PRD 及所选方案。';
  if (verdict === 'accepted') {
    requireThat(checkedBoundary(version) === 'verified', 409, '本版尚未完成需求边界评审，请先补评。');
    requireThat(!version.review.blockers.length, 409, '请先解决 AI 评审中的阻塞问题并重新评审。');
  }
  for (const scope of version.context.opportunities) {
    const view = board.find(o => o.id === scope.id);
    if (verdict === 'accepted') {
      invest(project, view, scope.revision, scope.selected, by, strategyKey(project), rationale, scope.edits);
    } else {
      decideOpportunity(project, board, scope, verdict, rationale, by, strategyKey(project));
    }
  }
  return { verdict, reason: rationale };
}
