const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function invested(o) {
  return o.stage === '投入' && o.history.findLast(e => e.type === '决策')?.solutions?.length > 0;
}

export function solutionSummary(solutions = []) {
  return solutions.map(s => s.title + ' · ' + s.changes.join('、')).join('\n');
}

export function solutionList(o, picking = false) {
  const last = o.history.findLast(e => e.type === '决策');
  const selected = new Set(last?.selected);
  if (!o.solutions?.length) return '<p>可先补充方案或请 AI 评估。确认投入时需选择具体改动。</p>';
  return '<div class="solution-list">' + o.solutions.map(s =>
    '<section class="solution"><strong>' + escape(s.title) + '</strong> <small>' + escape(s.origin) + '</small>'
    + '<p>预期收益 · ' + escape(s.benefit) + '</p><p>成本与风险 · ' + escape(s.costRisk) + '</p>'
    + s.changes.map((change, i) => {
      const key = s.id + ':' + i;
      const checked = selected.has(key);
      return picking ? '<label><input type="checkbox" name="selected" value="' + escape(key) + '"'
        + (checked ? ' checked' : '') + '> ' + escape(change) + '</label>'
        : '<div>' + (checked ? '已选 · ' : '· ') + escape(change) + '</div>';
    }).join('') + '</section>').join('') + '</div>';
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
  if (op === 'decide') return { selected: fields.get('stage') === '投入' ? fields.getAll('selected') : [] };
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
