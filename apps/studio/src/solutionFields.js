const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function solutionSummary(solutions = []) {
  return solutions.map(s => s.title + ' · ' + s.changes.join('、')).join('\n');
}

export function solutionList(o, selection) {
  const selected = new Set(selection);
  if (!o.solutions?.length) return '<p>暂时没有方案，可补充方案或重新评估。</p>';
  return '<div class="solution-list">' + o.solutions.map(s =>
    '<section class="solution"><strong>' + escape(s.title) + '</strong> <small>' + escape(s.origin) + '</small>'
    + '<p>预期收益 · ' + escape(s.benefit) + '</p><p>成本与风险 · ' + escape(s.costRisk) + '</p>'
    + s.changes.map((change, i) => {
      const key = s.id + ':' + i;
      return selection ? '<label><input type="checkbox" name="change-' + escape(o.id) + '" value="' + escape(key) + '"'
        + (selected.has(key) ? ' checked' : '') + '> ' + escape(change) + '</label>'
        : '<div>· ' + escape(change) + '</div>';
    }).join('') + '</section>').join('') + '</div>';
}

export const canPrepare = o => o?.canInvest && o.pending.length > 0 && !['观察','暂缓','归档','已解决'].includes(o.stage);

export function scopeFields(opportunities, { adjust, combine = false } = {}) {
  return opportunities.map(o => {
    const ref = adjust?.find(item => item.id === o.id);
    const scope = '<input name="scope" type="' + (combine ? 'checkbox' : 'hidden') + '" value="'
      + escape(o.id + '/' + o.revision) + '">';
    if (combine) return '<label class="scope-choice">' + scope + escape(o.title) + ' · ' + o.pending.length + ' 条反馈</label>';
    if (!ref) return scope;
    return '<fieldset><legend>' + escape(o.title) + '</legend>' + scope
      + '<input type="hidden" name="adjust" value="' + escape(o.id) + '">'
      + solutionList(o, ref.selected) + '</fieldset>';
  }).join('');
}

export function draftInput(fields) {
  const adjust = fields.getAll('adjust');
  const opportunities = fields.getAll('scope').map(scope => {
    const [opportunityId, revision] = scope.split('/');
    const input = { opportunityId, revision };
    if (adjust.includes(opportunityId)) {
      input.selected = fields.getAll('change-' + opportunityId);
      if (!input.selected.length) throw Error('请为每个机会至少选择一项改动。');
    }
    return input;
  });
  if (!opportunities.length || opportunities.length > 12) throw Error('请选择 1 至 12 个机会。');
  return { opportunities };
}

// Keep polling from replacing edits. Approval always refers to the last reviewed version.
export function trackDecisionEdit(control) {
  const card = control.closest('.decision-card');
  if (!card) return;
  const changed = control.type === 'checkbox' ? control.checked !== control.defaultChecked : control.value !== control.defaultValue;
  control.toggleAttribute('data-edited', changed);
  const warning = card.querySelector('[data-edit-warning]');
  if (!warning) return;
  const unsaved = !!card.querySelector('.decision-editor [data-edited]');
  warning.hidden = !unsaved;
  card.querySelector('[data-accept]').disabled = unsaved;
}

export function decisionBrief(scopes, review) {
  const proposed = scopes.map(scope => {
    const { reason, solutions } = scope.decision ?? scope;
    return '<section class="proposal-scope"><strong>方案与改动 · ' + escape(scope.title) + '</strong>'
      + (reason ? '<p>选择依据 · ' + escape(reason) + '</p>' : '')
      + solutions.map(s => '<div><strong>' + escape(s.title) + '</strong>'
        + '<ul>' + s.changes.map(change => '<li>' + escape(change) + '</li>').join('') + '</ul>'
        + '<p>预期收益 · ' + escape(s.benefit) + '</p><p>成本与风险 · ' + escape(s.costRisk) + '</p></div>').join('')
      + '</section>';
  }).join('');
  if (!review) return proposed;
  return proposed + '<section class="assessment"><strong>AI 独立评审</strong><p>' + escape(review.summary)
    + '</p><p>' + escape(review.risks) + '</p>' + (review.blockers.length
      ? '<div class="decision-blockers"><strong>采纳前需解决 · ' + review.blockers.length + ' 项</strong><ul>'
        + review.blockers.map(item => '<li>' + escape(item) + '</li>').join('') + '</ul></div>' : '') + '</section>';
}

export function solutionFields() {
  return '<label>方案名称<input name="title" required maxlength="160"></label>'
    + '<label>预期收益<textarea name="benefit" required maxlength="1000" rows="2"></textarea></label>'
    + '<label>成本与风险<textarea name="costRisk" required maxlength="1000" rows="2"></textarea></label>'
    + '<label>具体改动（每行一项，最多 20 项）<textarea name="changes" required rows="3"></textarea></label>';
}

export function reusableSolutions(o, peers) {
  const choices = new Map();
  for (const source of peers) {
    if (!o.primary || source.primary !== o.primary || source.id === o.id) continue;
    for (const s of source.solutions ?? []) {
      if (!o.solutions?.some(item => item.id === s.id)) choices.set(s.id,
        '<option value="' + escape(source.id + '/' + s.id) + '">' + escape(source.title + ' · ' + s.title) + '</option>');
    }
  }
  return choices.size ? '<label>同一主目标下的方案<select name="reuse">' + [...choices.values()].join('') + '</select></label>' : '';
}

export function solutionInput(op, fields) {
  if (op === 'propose') return { changes: fields.get('changes').split(/\r?\n/).map(s => s.trim()).filter(Boolean) };
  if (op === 'reuse') {
    const [source, solutionId] = fields.get('reuse').split('/');
    return { source, solutionId };
  }
  return {};
}

export function compareSolutions(items) {
  const rows = new Map();
  for (const o of items) for (const solution of o.solutions ?? []) {
    if (!rows.has(solution.id)) rows.set(solution.id, { solution, sources: [] });
    rows.get(solution.id).sources.push(o.title);
  }
  return [...rows.values()].map(({solution:s, sources}) =>
    '<section class="solution"><strong>' + escape(s.title) + '</strong><p>' + escape(sources.join('、')) + '</p>'
    + '<p>预期收益 · ' + escape(s.benefit) + '</p><p>成本与风险 · ' + escape(s.costRisk) + '</p>'
    + '<p>' + escape(s.changes.join('、')) + '</p></section>').join('');
}
