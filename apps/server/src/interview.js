import { z } from 'zod';

const step = z.object({
  reads: z.array(z.object({ path: z.string(), line: z.int().positive() })).max(3),
  labels: z.array(z.string().trim().min(2).max(64)).max(8),
  findings: z.array(z.object({
    behavior: z.enum(['supported', 'partially-supported', 'admin-only', 'permission-required',
      'requires-setup', 'state-dependent', 'single-item-only', 'bulk-supported', 'limited', 'explicitly-blocked']),
    excerpt: z.int().nonnegative(), quote: z.string().trim().min(6).max(500),
  })).max(4),
});

export async function interview(model, instructions, answer, messages, memory, lookup) {
  const context = { messages, memory };
  if (!lookup) return model('clarify', instructions, context, answer);
  const decision = await model('clarify', [
    instructions,
    'Alternatively return ONLY {lookup: string} when checking an existing feature, restriction or workflow would change your next question.',
    'Describe ONE concrete product action to verify, with relevant context, in the user’s language. Never request code, paths, credentials or internal information.',
    'Answer directly for greetings, vague requests, confirmation, impact, frequency, or facts already established. Do not repeat a check without new information.',
  ].join(' '), context, z.union([z.object({ lookup: z.string().trim().min(1).max(500) }).strict(), answer]));
  if (!decision.lookup) return decision;

  let evidence = null;
  try {
    evidence = await lookup(decision.lookup);
  } catch (error) {
    if (error?.status === 402) throw error;
    // An inaccessible repository must not block feedback or reveal authorization details.
    console.warn('Studio implementation check unavailable');
  }
  return model('clarify', [
    instructions,
    'Use evidence only for the requested action. Describe relevant observable behavior tentatively and ask one focused question distinguishing it from what the user needs or sees.',
    'Do not assume their role, configuration, deployment or intent. Labels only identify controls. With missing, conflicting or insufficient evidence ask what happens, never infer absence.',
    'Keep checked behavior separate from user-confirmed facts in memory. Never substitute it for their quotes, impact, frequency or acceptance criteria.',
  ].join(' '), { ...context, action: decision.lookup, evidence }, answer);
}

// Only validated UI literals and fixed behavior categories can cross into the interview.
export async function investigate(model, snapshot, action) {
  const inventory = await snapshot.files();
  const paths = [];
  let size = 0;
  for (const path of inventory.paths) {
    if ((size += path.length + 1) > 80_000) break;
    paths.push(path);
  }
  const allowed = new Set(paths);
  const excerpts = [];
  const seen = new Set();
  for (let turn = 0; paths.length && turn < 3; turn++) {
    const result = await inspect(model, action, excerpts, turn === 2 ? [] : paths);
    if (turn === 2 || !result.reads.length) return verified(result, excerpts);
    const previous = excerpts.length;
    for (const { path, line } of result.reads) {
      const key = path + ':' + line;
      if (!allowed.has(path) || seen.has(key)) continue;
      seen.add(key);
      const source = (await snapshot.read(path)).split('\n').slice(line - 1, line + 79).join('\n').slice(0, 5000);
      excerpts.push({ path, line, source });
    }
    if (excerpts.length === previous) return verified(result, excerpts);
  }
  return null;
}

export async function inspectRelated(model, action, files) {
  if (!files.length) return null;
  const excerpts = files.map(({ path, lines }) => ({ path, line: 1, source: lines.join('\n') }));
  return verified(await inspect(model, action, excerpts, []), excerpts);
}

function inspect(model, action, excerpts, paths) {
  return model('investigate-behavior', [
    'Check the specified action against actual UI and service behavior, including permissions, preconditions and limits.',
    'For each directly proven behavior cite the zero-based excerpt index and an exact contiguous implementation quote. Return no findings if uncertain. Missing code never proves absence.',
    'Only report relevant literal user-visible UI labels. Exclude identifiers, code, docs, configuration, secrets and internal messages.',
    paths.length ? 'Choose exact paths and starting lines for reads. Follow imports or read later lines as needed. Return empty reads when done.'
      : 'No reads remain. Return empty reads.',
  ].join(' '), { action, paths, excerpts }, step);
}

function verified(result, excerpts) {
  const behaviors = new Set();
  for (const { behavior, excerpt, quote } of result.findings) {
    const file = excerpts[excerpt];
    if (file && !/\.(?:md|rst|css)$/i.test(file.path) && file.source.includes(quote)) behaviors.add(behavior);
  }
  const labels = new Set();
  for (const label of result.labels) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ()（）·、，-]*$/u.test(label)) continue;
    const escaped = label.replace(/[()]/g, '\\$&');
    const uiLiteral = new RegExp(`>\\s*${escaped}\\s*<|(?:aria-label|placeholder)\\s*=\\s*["']${escaped}["']|(?:button|field|heading|submit)\\(\\s*["']${escaped}["']`);
    const iconLabel = new RegExp(`\\biconLabel\\(\\s*["'][a-z][a-z0-9-]*["']\\s*,\\s*["']${escaped}["']\\s*\\)`);
    if (excerpts.some(({ path, source }) => /\.(?:[cm]?[jt]sx?|vue|svelte|html)$/i.test(path)
      && (uiLiteral.test(source) || iconLabel.test(source)))) labels.add(label);
  }
  return { behaviors: [...behaviors], labels: [...labels] };
}
