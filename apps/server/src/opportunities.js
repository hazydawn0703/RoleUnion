import { archivedFeedback, feedbackItems } from './requirements.js';
import { planningItem } from './feedbackFlow.js';
import { collect, opportunityFor, portfolio, paused } from './portfolio.js';

export const strategyKey = project => JSON.stringify([project.planId, activeGoals(project).map(g => current(g).id)]);
export function opportunityBoard(project) {
  const owners = new Map(project.conversations.map(c => [c.id,c.userId]));
  const items = feedbackItems(project);
  const reporterById = new Map(items.map(n => [n.id, owners.get(n.conversationId)]));
  const adopted = new Set(project.drafts.flatMap(d => !d.repair && d.decisions.at(-1)?.verdict === 'accepted'
    ? d.versions.at(-1).context.parts.map(p => p.needId) : []));
  const members = items.filter(n => accepted(project,n) ||
    (archivedFeedback(project,n) && n.decisions.at(-1)?.verdict === 'accepted'));
  return portfolio(project, members.map(n => {
    const reply = project.followups.find(f => f.id === n.implementation?.followupId)?.answer;
    return { id: n.id, title: n.problem, opportunityId: n.opportunityId,
      at: n.submittedAt, link: activeLink(project,n), open: !archivedFeedback(project,n) && !adopted.has(n.id),
      quotes: n.quotes, outcome: n.outcome,
      assessment: n.assessment, criteria: n.acceptanceCriteria, context: n.context,
      decisionId: n.decisions.at(-1).id, analysisId: n.analysis?.id, sha: project.sha,
      impact: ['individual','team','teams','organization','ecosystem'].indexOf(n.assessment?.impact.level)+1,
      frequency: ['rare','monthly','weekly','daily','continuous'].indexOf(n.assessment?.frequency.level)+1,
      result: reply?.result, unresolved: ['仍未解决','部分解决'].includes(reply?.result) ? reply.at : undefined };
  }), strategyKey(project), reporterById);
}

export function sourcesFor(project, need) {
  return feedbackItems(project).filter(n => (n === need || (need.opportunityId && n.opportunityId === need.opportunityId))
    && accepted(project,n));
}

export function gather(project, need) {
  const related = feedbackItems(project).filter(n => n !== need && accepted(project,n) &&
    project.peers[[need.id,n.id].sort().join('/')]?.connected &&
    (activeLink(project,n)?.primary ?? null) === (activeLink(project,need)?.primary ?? null));
  const o = collect(project, need, need.problem, related);
  const anchor = sourcesFor(project, need)[0];
  if (anchor !== need && activeLink(project,anchor)?.by !== 'model' && !need.links.some(l => l.by !== 'model')) {
    const link = activeLink(project,anchor);
    if (link) setLink(project,need,{ mode: link.mode, primary: link.primary, related: link.related, reason: link.reason },link.by);
  }
  return o;
}
export function lead(project, need) {
  return !paused(opportunityFor(project,need)) && sourcesFor(project,need)[0] === need;
}
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeGoals, activeLink, current, setLink } from './goals.js';
import { requireThat } from './http.js';

export function accepted(project, need) {
  if (!planningItem(need) || need.triageLog?.at(-1)?.close || archivedFeedback(project,need)) return false;
  const decision = need.decisions.at(-1);
  return decision?.planId === project.planId && decision.verdict === 'accepted';
}

function summary({ id, problem, context, outcome, quotes }) {
  return { id, problem, context, outcome, quotes };
}

const cited = (need, quote) => need.quotes.some(text => text.includes(quote));

export function changePeer(project, body, by) {
  const { needId, peerId, connected } = z.object({ needId: z.uuid(), peerId: z.uuid(), connected: z.boolean() }).parse(body);
  requireThat(needId !== peerId && [needId, peerId].every(key => feedbackItems(project).some(n => n.id === key && accepted(project, n))),
    409, '请核对两条需求的规划裁定。');
  const key = [needId, peerId].sort().join('/');
  project.peers[key] = { needId, peerId, connected, by, at: new Date().toISOString() };
}

export async function matchNeed(project, need, match, queue) {
  const previous = need.links.at(-1);
  if (previous && previous.by !== 'model' && previous.mode !== 'auto') return;
  const goals = activeGoals(project).map(g => ({ goalId: g.id, ...current(g) }));
  const peers = feedbackItems(project).filter(n => n !== need && accepted(project, n) &&
    project.peers[[need.id, n.id].sort().join('/')]?.connected !== false).slice(-40);
  if (!goals.length && !peers.length) return;
  const result = await match({ need: summary(need), goals, peers: peers.map(summary),
    planning: { planId: project.planId, reason: need.decisions.at(-1).reason, evidence: need.decisions.at(-1).evidence } });
  const matches = result.matches.filter((m, i, all) => cited(need, m.quote) &&
    goals.some(g => g.goalId === m.goalId && g.standards.some(s => s.id === m.standardId)) &&
    all.findIndex(other => other.goalId === m.goalId) === i);
  const invalid = matches.length !== result.matches.length;
  if (invalid) matches.length = 0;
  const next = { primary: matches[0]?.goalId ?? null, related: matches.slice(1).map(m => m.goalId),
    matches, mode: matches.length ? 'assign' : 'pool',
    reason: invalid ? '目标或原话依据未通过核对，请人工确认。' : result.reason,
    suggestGoal: !invalid && !matches.length && goals.some(g => g.goalId === result.suggestGoal) ? result.suggestGoal : null };
  if (previous?.by !== 'model' || !activeLink(project, need) || previous.primary !== next.primary ||
      previous.related.join() !== next.related.join() || previous.suggestGoal !== next.suggestGoal ||
      (next.primary === null && previous.reason !== next.reason) ||
      previous.versions.some(v => !goals.some(g => g.id === v))) {
    setLink(project, need, next, 'model');
  }
  for (const pair of result.peers) {
    const peer = peers.find(n => n.id === pair.needId);
    if (!peer || !cited(need, pair.quote) || !cited(peer, pair.peerQuote)) continue;
    const key = [need.id, peer.id].sort().join('/');
    if (project.peers[key]) continue;
    project.peers[key] = { id: randomUUID(), needId: need.id, peerId: peer.id, connected: true,
      by: 'model', at: new Date().toISOString(), quote: pair.quote, peerQuote: pair.peerQuote };
    if (!paused(opportunityFor(project,peer)) && !activeLink(project, peer)?.primary && peer.links.at(-1)?.by === 'model') queue(peer);
  }
}
