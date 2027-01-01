import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireThat } from './http.js';

const text = z.string().trim().min(1).max(1000);
const changes = z.array(text).min(1).max(20).refine(rows => new Set(rows).size === rows.length);
export const solution = z.object({
  title: text.max(160), benefit: text, costRisk: text, changes,
});
export const proposals = z.array(solution).min(2).max(4)
  .refine(list => new Set(list.map(s => s.title)).size === list.length);
const changeKey = z.string().regex(/^[a-f0-9-]{36}:\d{1,2}$/);
export const selection = z.array(changeKey).max(60);
export const changeEdits = z.record(changeKey, text);

export function propose(opportunity, inputs, origin) {
  const solutions = opportunity.solutions ??= [];
  return inputs.map(input => {
    const existing = solutions.find(s => s.title === input.title && s.benefit === input.benefit &&
      s.costRisk === input.costRisk && JSON.stringify(s.changes) === JSON.stringify(input.changes));
    if (existing) return existing;
    const record = { ...input, id: randomUUID(), origin };
    solutions.push(record);
    return record;
  });
}

// A decision is an immutable snapshot of exactly the selected changes.
export function choose(view, keys, edits = {}) {
  const pending = new Set(keys);
  requireThat(Object.keys(edits).every(key => pending.has(key)), 422, '只能修订本次选中的改动。');
  const selected = [];
  for (const item of view.solutions ?? []) {
    const picked = item.changes.flatMap((change, i) => {
      const key = item.id + ':' + i;
      return pending.delete(key) ? [edits[key] ?? change] : [];
    });
    if (!picked.length) continue;
    requireThat(new Set(picked).size === picked.length, 422, '同一方案内的改动不能重复。');
    selected.push({ ...item, changes: picked });
  }
  requireThat(selected.length && !pending.size && keys.length === new Set(keys).size,
    409, '请在当前机会中选择要投入的方案和具体改动。');
  return selected;
}

export function reuse(view, board, sourceId, solutionId) {
  const source = board.find(o => o.id === sourceId);
  const item = source?.solutions?.find(s => s.id === solutionId);
  requireThat(item && view.primary && source.primary === view.primary && source !== view &&
    !view.solutions?.some(s => s.id === item.id), 409, '请核对复用方案及两项机会的主目标。');
  return item;
}
