import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const projectFields = z.object({
  name: z.string().trim().min(1).max(48),
  goal: z.string().trim().min(1).max(2000),
}).strict();

export const activeProject = project => Boolean(project && !project.deleted_at);
export const deletionMatches = (project, name) => activeProject(project) && project.name === name;
export const deletionRecord = () => ({ deleted_at: new Date().toISOString() });

const note = z.string().trim().min(1).max(1500);
export const metric = z.object({ name: note, unit: note, operator: z.enum(['>=', '<=']),
  target: z.number(), baseline: z.number().optional() });
export const reviewDays = z.int().min(1).max(365);
export const nextReview = (at, days) => new Date(Date.parse(at) + days * 86400000).toISOString();

export const questionFields = {
  question: note, section: z.enum(['target_behavior', 'acceptance', 'general']),
  kind: z.enum(['blocking', 'suggestion']),
};
export const answerFields = { question_id: z.uuid(), answer: note };
export const unresolved = q => (!q.answer && q.kind === 'blocking') || Boolean(q.suggestion?.changes && !q.decision);

export function addQuestion(prd, data, by, at) {
  const entry = { id: randomUUID(), revision: data.revision, text: data.question,
    section: data.section, kind: data.kind, by, at };
  (prd.questions ??= []).push(entry);
  return entry;
}

export const releaseUrl = z.url({ protocol: /^https$/ }).max(1500);
export const surveyResult = z.enum(['已解决', '部分解决', '仍未解决', '尚未试用']);

export function registerRelease(prd, items, url, by, at) {
  if (prd.releases?.some(r => r.url === url)) return null;
  const requests = [...new Set(items)].map(item => ({ item, id: randomUUID() }));
  const release = { at, by, url, requests };
  (prd.releases ??= []).push(release);
  return release;
}
