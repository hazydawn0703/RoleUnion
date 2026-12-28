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
  card.querySelector('[data-review-label]').textContent = unsaved ? '改动待评审' : '可采纳';
  card.querySelector('[data-accept]').disabled = unsaved;
}

// An unanswered suggestion is optional. A proposed change to the text still needs a decision.
export function reviewState(review, questions = [], stale = false) {
  const ai = review?.blockers ?? [];
  const blocking = questions.filter(q => (!q.answer && q.kind === 'blocking') || (q.suggestion?.changes && !q.decision));
  const suggestions = questions.filter(q => !q.answer && q.kind === 'suggestion' && !blocking.includes(q));
  const total = ai.length + blocking.length;
  stale = stale || !review;
  const label = stale ? '待更新' : total ? '待处理 · ' + total + ' 项' : '可采纳';
  const reason = stale ? '请按最新反馈与规划重新生成并评审。'
    : total ? '还有 ' + total + ' 项未解决，暂时无法采纳。' : '';
  return { ai, blocking, suggestions, total, stale, ready: !stale && !total, label, reason };
}

function issueText(text) {
  const split = text.match(/^(.{3,42}?)[：:]\s*(?=\S)/u);
  const title = split ? split[1] : text.length > 44 ? text.slice(0, 42) + '…' : text;
  if (title === text) return '<span>' + escape(text) + '</span>';
  return '<details><summary>' + escape(title) + '</summary><p>' + escape(split ? text.slice(split[0].length) : text) + '</p></details>';
}

export function reviewChecklist(state, { editable = false, requireDiscussion = false } = {}) {
  const { ai, blocking, total, stale } = state;
  if (stale || !total) return '';
  const counts = [ai.length && 'AI 评审 ' + ai.length, blocking.length && '团队讨论 ' + blocking.length].filter(Boolean);
  const first = requireDiscussion && blocking.length > 0;
  const items = ai.map(text => ({ text, source: 'AI 评审', action: first ? '先处理讨论' : '修订正文', jump: first ? 'discussion' : 'revise' }))
    .concat(blocking.map(q => ({ text:q.text, source: q.answer ? '待确认修订' : '团队提问', id:q.id,
      action: q.answer ? '确认修订' : '答复问题', jump:'discussion' })));
  return '<section class="review-check" data-review-target="checklist" tabindex="-1">'
    + '<header><h4>采纳前需解决 · ' + total + ' 项</h4><span>' + counts.join('　·　') + '</span></header>'
    + '<ol>' + items.map((item, i) =>
      '<li><span class="issue-index" aria-hidden="true">' + (i+1) + '</span><div class="issue-copy">'
      + (counts.length > 1 ? '<small>' + item.source + '</small>' : '') + issueText(item.text) + '</div>'
      + (editable ? '<button type="button" data-review-jump="' + item.jump + '"'
        + (item.id ? ' data-question-id="' + escape(item.id) + '"' : '') + '>' + item.action + '</button>' : '') + '</li>').join('')
    + '</ol><p>' + (editable ? '' : '请联系项目编辑者处理。')
    + [ai.length && '修订 PRD 或调整方案后重新评审，可一次处理多项。', blocking.length && '团队提问需答复，待确认的修订需作出选择。'].filter(Boolean).join('')
    + '</p></section>';
}

// Keep the affected issue visible next to the editor. Never write into the user's draft.
export function jumpToReview(control) {
  const button = control.closest('[data-review-jump]');
  if (!button) return;
  const card = button.closest('.decision-card');
  const { reviewJump, questionId } = button.dataset;
  const section = card.querySelector('[data-review-target="' + reviewJump + '"]');
  if (!section) return;
  if (section.matches('details')) section.open = true;
  const target = (questionId && [...section.querySelectorAll('[data-review-question]')].find(el => el.dataset.reviewQuestion === questionId)) || section;
  if (reviewJump === 'revise') {
    const issue = button.closest('li');
    const context = document.createElement('div');
    context.className = 'review-context';
    const title = document.createElement('strong');
    title.textContent = '正在处理第 ' + issue.querySelector('.issue-index').textContent + ' 项';
    const copy = issue.querySelector('.issue-copy').cloneNode(true);
    copy.querySelector('small')?.remove();
    const detail = copy.querySelector('details');
    if (detail) detail.open = true;
    const back = document.createElement('button');
    back.type = 'button';
    back.dataset.reviewJump = 'checklist';
    back.textContent = '查看全部问题';
    context.append(title, back, copy);
    section.querySelector('.review-context')?.remove();
    section.querySelector('form').before(context);
  }
  const field = reviewJump !== 'checklist' && target.querySelector('textarea:not([readonly]):not([name="title"]), button[type="submit"], button[value="apply"]');
  const focus = field && field.getClientRects().length ? field : target;
  if (focus === target) target.tabIndex = -1;
  focus.focus({ preventScroll:true });
  target.scrollIntoView({ block:'start' });
}

export function decisionBrief(scopes, review, { history = false } = {}) {
  const proposed = scopes.map(scope => {
    const { reason, solutions } = scope.decision ?? scope;
    return '<details class="proposal-scope"><summary>方案与改动 · ' + escape(scope.title) + '</summary>'
      + (reason ? '<p>选择依据 · ' + escape(reason) + '</p>' : '')
      + solutions.map(s => '<div><strong>' + escape(s.title) + '</strong>'
        + '<ul>' + s.changes.map(change => '<li>' + escape(change) + '</li>').join('') + '</ul>'
        + '<p>预期收益 · ' + escape(s.benefit) + '</p><p>成本与风险 · ' + escape(s.costRisk) + '</p></div>').join('')
      + '</details>';
  }).join('');
  if (!review) return proposed;
  return proposed + '<details class="assessment"><summary>AI 独立评审 · 覆盖度与风险</summary><p>' + escape(review.summary)
    + '</p><p>' + escape(review.risks) + '</p>' + (history && review.blockers.length
      ? '<strong>该版本的评审问题</strong><ul>' + review.blockers.map(item => '<li>' + escape(item) + '</li>').join('') + '</ul>' : '') + '</details>';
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
