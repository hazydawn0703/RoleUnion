import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeGoals, activeLink, current, setLink } from './goals.js';
import { requireThat } from './http.js';

export function accepted(project, need) {
  const decision = need.decisions.at(-1);
  return decision?.planId === project.planId && decision.verdict === 'accepted';
}

function summary({ id, problem, context, outcome, quotes }) {
  return { id, problem, context, outcome, quotes };
}

const cited = (need, quote) => need.quotes.some(text => text.includes(quote));

export function changePeer(project, body, by) {
  const { needId, peerId, connected } = z.object({ needId: z.uuid(), peerId: z.uuid(), connected: z.boolean() }).parse(body);
  requireThat(needId !== peerId && [needId, peerId].every(key => project.needs.some(n => n.id === key && accepted(project, n))),
    409, '请核对两条需求的规划裁定。');
  const key = [needId, peerId].sort().join('/');
  project.peers[key] = { needId, peerId, connected, by, at: new Date().toISOString() };
}

export async function matchNeed(project, need, match, queue) {
  const previous = need.links.at(-1);
  if (previous && previous.by !== 'model' && previous.mode !== 'auto') return;
  const goals = activeGoals(project).map(g => ({ goalId: g.id, ...current(g) }));
  const peers = project.needs.filter(n => n !== need && accepted(project, n) &&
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
    if (!activeLink(project, peer)?.primary && peer.links.at(-1)?.by === 'model') queue(peer);
  }
}
