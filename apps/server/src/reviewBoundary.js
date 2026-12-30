import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HttpError, requireThat } from './http.js';
export { boundaryStatus } from '../../studio/src/boundaryStatus.js';

export class BoundaryReviewError extends HttpError {}

const issueId = z.string().regex(/^R[1-9]\d*$/);
const text = z.string().trim().min(1).max(1500);
const finding = z.object({ problem:text, reason:text });
export const revisionOverrides = z.array(z.object({ id:issueId, answer:text }).strict())
  .max(100).refine(items => new Set(items.map(item => item.id)).size === items.length).optional();

export function reviewSchema(resolution) {
  return z.object({
    summary:text, risks:text,
    blockers:z.array(resolution.extend({
      ...finding.shape, id:z.union([issueId, z.literal('')]),
      basis:z.enum(['scope', 'change', 'evidence', 'critical']), quote:z.string().trim().max(500),
    })).max(10),
    resolved:z.array(z.object({ id:issueId, reason:text })).max(10),
    suggestions:z.array(finding).max(10), followUps:z.array(finding).max(10),
  });
}

// IDs and decisions belong to the reviewed version, never to model output.
export function reviewBoundary({ solutions, previous, scopeChanged = false, overrides }, batch) {
  const review = previous?.review;
  const prior = review?.scope;
  const open = prior ? prior.open : (review?.blockers ?? []).map((problem, i) => ({
    id:'R' + (i + 1), problem, rounds:1,
  }));
  const decisions = new Map(prior?.decisions.map(d => [d.id, d]));
  for (const {id, answer} of overrides ?? []) {
    const entry = decisions.get(id);
    requireThat(entry && !open.some(item => item.id === id) && entry.answer !== answer,
      422, '请核对要修改的已确认决定。');
    decisions.set(id, { ...entry, answer });
  }
  for (const { index, answer } of batch ?? []) {
    if (!answer) continue;
    const { id, problem } = open[index];
    decisions.set(id, { id, problem, answer });
  }
  return {
    round:prior ? prior.round + 1 : open.length ? 2 : 1, scopeChanged,
    changes:[...new Set((solutions ?? []).flatMap(s => s.changes))],
    decisions:[...decisions.values()], open, closed:prior?.closed ?? [],
    suggestions:prior?.suggestions ?? [], followUps:prior?.followUps ?? [],
  };
}

export const boundaryRules = [
  '先独立检查，再按 boundary 裁决。首次全面评审，复评只核销旧问题、检查改动影响和新证据。第三轮起集中于剩余阻塞，禁止扩展范围。',
  'boundary.changes 是本轮所选改动。boundary.decisions 是已确认的业务约束，优先于建议和原始反馈中的其他偏好。核对正文是否执行决定，不可反复要求同一取舍。原始诉求中暂未覆盖的范围单列为 followUps。',
  '仅核心目标无法实现、验收互斥、关键验收缺失或重大不可逆风险可阻塞。优化项进 suggestions，范围外的独立需求进 followUps。各自说明 problem 和 reason，可为空数组。',
  '复核 boundary.suggestions 和 boundary.followUps，保留仍适用的内容，去掉已完成或不再适用的内容。无新增依据不得将它们升为阻塞。',
  '对 boundary.open 中每个 id 必须且只能处理一次。达标或由明确取舍解决的放入 resolved，给出核销依据。仍未解决的保留原 id，说明具体缺口。不得换名重复提问。负责人裁决后若有重大风险仍须明确标为 critical。',
  '首次出现的问题 id 填空字符串。重开 boundary.closed 需沿用原 id 和新依据。首评及延续原问题用 basis=scope、quote 为空字符串。严重不可逆风险使用 critical。',
  '复评新增或重开必须在 reason 说明原因并用 quote 逐字引用证据。change 引用与 before 相比新增或删除的原文，evidence 只能引用 boundary.newEvidence 中新增的证据或选定范围，critical 引用可定位此前遗漏的重大风险的正文原文。旧决定不再讨论，除非有新的改动或证据。',
].join('');

const key = text => text.replace(/[\s\p{P}]/gu, '').toLowerCase();
// Keep fingerprints instead of copying raw project evidence into each review.
export function compareEvidence({ boundary, needs, evidence }, prior) {
  if (!boundary.scopeChanged && prior?.evidenceKeys) return { keys:prior.evidenceKeys, added:[] };
  const values = new Map();
  function collect(value) {
    if (typeof value === 'string' && value.trim().length >= 2) {
      values.set(createHash('sha256').update(value.trim()).digest('hex'), value);
    } else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  }
  collect([boundary.changes, needs, evidence]);
  const known = new Set(prior?.evidenceKeys);
  const added = boundary.scopeChanged ? [...values].filter(([id]) => !known.has(id)).map(([,value]) => value) : [];
  return { keys:[...values.keys()], added };
}

function grounded(item, input, known) {
  const { boundary, sections, before } = input;
  const { basis, quote } = item;
  if (quote.length < 2) return false;
  const changed = Object.entries(before).some(([field, original]) =>
    original.includes(quote) !== sections[field].includes(quote));
  if (basis === 'change') return changed;
  const newEvidence = boundary.newEvidence.some(value => value.includes(quote));
  if (basis === 'evidence') return newEvidence;
  return basis === 'critical' && (changed || newEvidence || (!known?.critical && Object.values(sections).some(value => typeof value === 'string' && value.includes(quote))));
}

export function adjudicate(input, report, adviceItem, evidenceKeys) {
  const { boundary } = input;
  const { round, changes, decisions } = boundary;
  const open = [], recommendations = [];
  const prior = new Map(boundary.open.map(item => [item.id, item]));
  const closed = new Map(boundary.closed.map(item => [item.id, item]));
  const known = new Map([...prior, ...closed]);
  const seen = new Set();
  let added = 0, reopened = 0, resolved = 0;
  const suggestions = [...report.suggestions];
  function close(issue, reason) {
    closed.set(issue.id, { id:issue.id, problem:issue.problem, reason, critical:!!issue.critical });
    resolved++;
  }
  for (const item of report.resolved) {
    requireThat(prior.has(item.id) && !seen.has(item.id), 502, '复评核销的问题编号无效，请重新评审。');
    seen.add(item.id);
    close(prior.get(item.id), item.reason);
  }
  for (const item of report.blockers) {
    const {problem, reason, basis, quote} = item;
    const existing = item.id ? known.get(item.id) : [...known.values()].find(i => key(i.problem) === key(problem));
    requireThat(!item.id || existing, 502, '评审引用了未知的问题编号，请重新评审。');
    const id = existing?.id ?? 'R' + (known.size + added + 1);
    requireThat(!seen.has(id) && !open.some(i => key(i.problem) === key(problem)), 502, '评审问题重复，请重新评审。');
    const old = prior.get(id);
    const justified = grounded(item, input, existing);
    if (!old && round > 1 && !justified) {
      // A serious finding must be checked, never silently downgraded on malformed evidence.
      requireThat(basis !== 'critical', 502, '新增重大风险缺少正文依据，请重新评审。');
      suggestions.push({problem, reason:'未提供新增或重开的依据。' + reason});
      continue;
    }
    seen.add(id);
    const decided = decisions.find(d => d.id === id);
    const critical = !!existing?.critical || basis === 'critical';
    if (old?.escalated && decided && !critical && !justified &&
        input.applied?.some(i => i.id === id && i.answer)) {
      close(old, '负责人裁决。' + decided.answer);
      continue;
    }
    if (closed.delete(id)) reopened++;
    else if (!old) added++;
    const rounds = old && !justified ? old.rounds + 1 : 1;
    const escalated = rounds >= 3 || !!(decided && justified && item.options.length);
    open.push({id,problem,reason,rounds,escalated,critical,basis,quote});
    const advice = adviceItem(item);
    if (escalated) {
      advice.decision ||= critical
        ? '重大风险仍未解除。请负责人明确消除风险的处理方案。'
        : '请负责人裁决本轮如何处理这个反复出现的问题。';
    } else if (decided && !justified) {
      advice.decision = '';
      advice.recommendation = decided.answer;
    }
    recommendations.push(advice);
  }
  requireThat(boundary.open.every(i => seen.has(i.id)), 502, '复评未逐项核对上轮问题，原稿未改动。请重试。');
  return {
    summary:report.summary, risks:report.risks, blockers:open.map(i => i.problem), recommendations,
    scope:{ round, changes, decisions, evidenceKeys, open, closed:[...closed.values()], added, reopened, resolved,
      suggestions, followUps:report.followUps },
  };
}
