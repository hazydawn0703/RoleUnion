import { boundaryStatus } from './boundaryStatus.js';

export const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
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

// An unanswered suggestion is optional. A proposed change to the text still needs a decision.
export function reviewState(review, questions = [], stale = false) {
  const boundary = boundaryStatus(review);
  const ai = Array.isArray(review?.blockers) ? review.blockers : [];
  const blocking = questions.filter(q => (!q.answer && q.kind === 'blocking') || (q.suggestion?.changes && !q.decision));
  const suggestions = questions.filter(q => !q.answer && q.kind === 'suggestion' && !blocking.includes(q));
  const total = ai.length + blocking.length;
  stale = stale || !review;
  const label = stale ? '待更新' : boundary === 'invalid' ? '评审异常' : total ? '待处理 · ' + total + ' 项'
    : boundary === 'missing' ? '待补评' : '可采纳';
  const reason = stale ? '请按最新反馈与规划重新生成并评审。'
    : boundary === 'invalid' ? '本版需求边界评审记录异常，请联系管理员核查。'
    : total ? '还有 ' + total + ' 项未解决，暂时无法采纳。'
    : boundary === 'missing' ? '请先完成本版需求边界评审。' : '';
  return { ai, recommendations: review?.recommendations, boundary, scope: boundary === 'verified' ? review.scope : null,
    blocking, suggestions, total, stale, ready: !stale && !total && boundary === 'verified', label, reason };
}

const sentences = new Intl.Segmenter('zh', { granularity:'sentence' });
const itemPrefix = /^([-*•](?=\s)|[①-⑳]|[（(][0-9一二三四五六七八九十]{1,3}[）)]|[0-9一二三四五六七八九十]{1,3}(?:[、)）]|[.．](?!\d)))/u;

function paragraphs(line) {
  const chunks = [];
  if (line.length < 120) chunks.push(line);
  else {
    let chunk = '';
    for (const { segment } of sentences.segment(line)) {
      for (const part of segment.split(/(?<=；)/u)) {
        if (chunk && chunk.length + part.length > 100) {
          chunks.push(chunk);
          chunk = '';
        }
        chunk += part;
      }
    }
    if (chunk) chunks.push(chunk);
  }
  return chunks.map(text => {
    const label = text.match(/^(?:【[^】]{1,20}】|[^：:，。；！？,;!?/\n]{1,20}(?:：|:(?![/\d])))/u)?.[0];
    return '<p>' + (label ? '<strong>' + escape(label) + '</strong>' + escape(text.slice(label.length)) : escape(text)) + '</p>';
  }).join('');
}

// The saved text and editable fields stay plain text. Only fixed markup enters this view.
export function readingText(text) {
  const lines = String(text ?? '').trim()
    .replace(/([。；！？; \t])(?=(?:\d{1,3}(?:[、)）]|[.．](?!\d))|[（(]\d{1,3}[）)]|[①-⑳]))/gu, '$1\n')
    .replace(/([。；！？;])[ \t]*(?=(?:场景[一二三四五六七八九十\d]*|预期结果)[：:])/gu, '$1\n')
    .split(/\r\n?|\n/);
  const blocks = [];
  let list;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    const heading = line.match(/^#{1,6}\s+(.+)$/u);
    const marker = line.match(itemPrefix)?.[0];
    if (heading || /^(?:【[^】]{1,42}】|[一二三四五六七八九十]{1,3}、[^，。；！？：:]{1,30}|[^。；！？]{2,30}[：:])$/u.test(line)) {
      blocks.push('<h5>' + escape(heading ? heading[1] : line) + '</h5>');
    } else if (marker) {
      const tag = /^[-*•]$/.test(marker) ? 'ul' : 'ol';
      if (list?.tag !== tag) {
        list = {tag, items:[]};
        blocks.push(list);
      }
      list.items.push({ marker, body: paragraphs(line.slice(marker.length).trimStart()) });
      continue;
    } else if (list && (/^\s/.test(raw) || /^预期(?:结果)?[：:]/.test(line))) {
      list.items.at(-1).body += paragraphs(line);
      continue;
    } else blocks.push(paragraphs(line));
    list = null;
  }
  if (!blocks.length) return '';
  return '<div class="reading-text">' + blocks.map(block => typeof block === 'string' ? block :
    '<' + block.tag + '>' + block.items.map(({marker,body}) =>
      '<li><span class="reading-marker">' + escape(marker) + '</span><div>' + body + '</div></li>'
    ).join('') + '</' + block.tag + '>').join('') + '</div>';
}

function issueText(text) {
  const split = text.match(/^([^：:\r\n]{2,42})(?:[：:](?!\/)|\r?\n)\s*(?=\S)/u);
  if (!split && text.length <= 44 && !text.includes('\n')) return '<span>' + escape(text) + '</span>';
  const title = split ? split[1] : [...text].slice(0, 42).join('') + '…';
  return '<details><summary>' + escape(title) + '</summary>'
    + readingText(split ? text.slice(split[0].length) : text) + '</details>';
}

let choiceId = 0;
function decisionFields(decision) {
  // The decision stays readable in records and exports, with one separator between the two alternatives.
  const options = decision.replace(/^请负责人选择[：:]\s*/u, '').replace(/。$/u, '').split(/，\s*或/u).map(s => s.trim());
  const pair = options.length === 2 && options.every(Boolean) && options[0] !== options[1];
  const name = 'choice-' + ++choiceId;
  const radio = (label, value, checked = false) => '<label><input type="radio" name="' + name + '" value="' + escape(value)
    + '"' + (checked ? ' checked' : '') + '><span>' + escape(label) + '</span></label>';
  return '<fieldset class="human-choice" data-choice="' + escape(decision) + '"' + (pair ? '' : ' data-single')
    + (decision ? '><legend>需你决定</legend>' : ' aria-label="处理方式">')
    + (decision && !pair ? '<p>' + escape(decision) + '</p>' : '')
    + (pair ? options.map(option => radio(option, option)).join('') : radio('采用 Agent 建议', 'agent', true))
    + radio('其他处理方式', '')
    + '<textarea aria-label="填写处理方式" rows="2" maxlength="1500" placeholder="写下你希望如何处理，Agent 会按此修订" hidden></textarea>'
    + '<span class="choice-error" role="alert"></span></fieldset>';
}

export function recommendationText(item, editable = false) {
  if (!item) return '';
  const body = '<p><strong>Agent 建议</strong><span data-recommendation>' + escape(item.recommendation) + '</span></p>';
  if (!editable) return body + (item.decision ? '<p><strong>需你决定</strong>' + escape(item.decision) + '</p>' : '');
  return body + decisionFields(item.decision)
    + '<div class="advice-actions"><button type="button" data-pick aria-pressed="false">采纳建议</button>'
    + '<button type="button" data-unpick hidden>撤销采纳</button></div>';
}

export function adviceProgress(count, total) {
  return '已采纳 ' + count + '/' + total + ' 项。' + (count < total ? '请确认全部建议后一次写入。' : '写入后将自动保存新版本并重新评审。');
}

function scopeSummary({ scope, total, ai }, canDecide) {
  if (!scope) return '';
  const { round, changes, decisions, open, closed, suggestions, followUps, added, reopened } = scope;
  const group = (title, rows, render) => rows.length ? '<details><summary>' + title + ' · ' + rows.length
    + '</summary><ul>' + rows.map(row => '<li>' + render(row) + '</li>').join('') + '</ul></details>' : '';
  const finding = ({ problem, reason }) => '<strong>' + escape(problem) + '</strong>' + readingText(reason);
  const decision = ({ id, problem, answer }) => {
    const revise = canDecide && !open.some(item => item.id === id);
    return '<div data-decision-id="' + escape(id) + '"><strong>' + escape(problem) + '</strong>' + readingText(answer)
      + (revise ? '<label><input type="checkbox" data-change-decision>修改此决定</label>'
        + '<textarea data-decision-answer readonly maxlength="1500" rows="3" aria-label="修改决定 ' + escape(problem) + '">'
        + escape(answer) + '</textarea><small>请' + (ai.length ? '随整批建议写入，或' : '')
        + '同步修订正文。保存新版本后生效。</small>' : '') + '</div>';
  };
  return '<section class="review-scope" aria-label="评审进度与范围">'
    + '<div class="review-totals"><strong>第 ' + escape(round) + ' 轮评审</strong><span>本版已完成需求边界评审</span>'
    + '<span>累计解决 ' + closed.length + ' 项</span><b>剩余阻塞 ' + total + ' 项</b>'
    + '<span>本轮新增 ' + escape(added) + ' 项</span><span>重开 ' + escape(reopened) + ' 项</span></div>'
    + group('本轮范围', changes, escape) + group('已确认业务决策', decisions, decision)
    + group('已解决', closed, finding) + group('优化建议', suggestions, finding)
    + group('后续需求', followUps, finding) + '</section>';
}

function blockerReason(item) {
  if (!item) return '';
  return '<div class="blocker-reason"><strong>' + (item.critical ? '重大风险 · ' : '')
    + (item.escalated ? '需负责人裁决' : '阻塞依据') + '</strong>'
    + (item.rounds > 1 ? '<span>已持续 ' + escape(item.rounds) + ' 轮</span>' : '') + escape(item.reason)
    + (item.quote ? '<q>' + escape(item.quote) + '</q>' : '') + '</div>';
}

export function reviewChecklist(state, { editable = false, manager = false } = {}) {
  const { ai, blocking, total, stale, scope } = state;
  if (stale) return '';
  const canCheck = editable && !blocking.length;
  const error = '<div class="boundary-notice" role="alert" data-review-error hidden></div>';
  if (state.boundary === 'invalid') return '<div class="boundary-notice" role="alert">' + escape(state.reason)
    + '核查前暂停修订和采纳，原文与历史仍可查看。</div>';
  const summary = error + (scope ? scopeSummary(state, canCheck && manager)
    : '<div class="boundary-notice" data-missing-boundary><div><strong>本版尚未完成需求边界评审</strong>'
      + '<p>' + (canCheck ? (ai.length ? '可随本轮修订一起评审，也可保留原文单独补评。' : '补评保留原文和历史。')
        + '补评将使用 AI 额度，成功后生成一个新版本。'
        : blocking.length ? '请先处理团队阻塞问题。' : '请联系项目编辑者补评。') + '</p></div>'
      + (canCheck ? '<button type="button" data-check-boundary>补做边界评审</button>' : '') + '</div>');
  if (!total) return summary;
  const waitForOwner = !manager && scope?.open.some(item => item.escalated);
  const counts = [ai.length && 'AI 评审 ' + ai.length, blocking.length && '团队讨论 ' + blocking.length].filter(Boolean);
  const canSuggest = editable && ai.length && !blocking.length && !waitForOwner;
  const hasAdvice = state.recommendations?.length === ai.length;
  const items = ai.map(text => ({ text, source: 'AI 评审' }))
    .concat(blocking.map(q => ({ text:q.text, source: q.answer ? '待确认修订' : '团队提问', id:q.id,
      action: q.answer ? '确认修订' : '答复问题' })));
  return summary + '<section class="review-check" data-review-target="checklist" tabindex="-1">'
    + '<header><h4>采纳前需解决 · ' + total + ' 项</h4><span>' + counts.join('　·　') + '</span></header>'
    + (waitForOwner ? '<p>有问题已连续多轮未解决，整批建议等待负责人裁决。</p>' : '')
    + (canSuggest ? '<div class="agent-offer">'
      + '<button type="button" class="primary" data-apply-advice' + (hasAdvice ? '' : ' hidden') + '>采纳全部建议</button>'
      + '<button type="button" class="primary" data-write disabled' + (hasAdvice ? '' : ' hidden') + '>写入修订稿并复评</button>'
      + (hasAdvice ? '' : '<button type="button" class="primary" data-suggest>生成修订建议</button>')
      + '<span role="status">' + (hasAdvice ? adviceProgress(0, ai.length)
        : 'Agent 将为 ' + ai.length + ' 项评审问题提供建议，原稿不变。') + '</span></div>' : '')
    + '<ol>' + items.map((item, i) =>
      '<li><span class="issue-index" aria-hidden="true">' + (i+1) + '</span><div class="issue-copy">'
      + (counts.length > 1 ? '<small>' + item.source + '</small>' : '') + issueText(item.text)
      + (i < ai.length ? blockerReason(scope?.open[i]) + '<div class="agent-advice">'
        + recommendationText(state.recommendations?.[i], canSuggest) + '</div>' : '') + '</div>'
      + (editable && item.action ? '<button type="button" data-review-jump="discussion" data-question-id="'
        + escape(item.id) + '">' + item.action + '</button>' : '') + '</li>').join('')
    + '</ol>' + (!editable && !waitForOwner ? '<p>请联系项目编辑者处理。</p>'
      : editable && blocking.length ? '<p>请答复团队提问，并确认待处理的修订。</p>' : '')
    + '</section>';
}

export function jumpToReview(button) {
  const section = button.closest('.decision-card').querySelector('[data-review-target="discussion"]');
  if (!section) return;
  if (section.matches('details')) section.open = true;
  const target = [...section.querySelectorAll('[data-review-question]')].find(el => el.dataset.reviewQuestion === button.dataset.questionId) ?? section;
  const field = target.querySelector('textarea:not([readonly]), button[type="submit"], button[value="apply"]');
  const focus = field && field.getClientRects().length ? field : target;
  if (focus === target) target.tabIndex = -1;
  focus.focus({ preventScroll:true });
  target.scrollIntoView({ block:'start' });
}

export function decisionBrief(scopes, review, { history = false } = {}) {
  const note = (label, text) => text ? '<section class="reading-note"><strong>' + label + '</strong>'
    + readingText(text) + '</section>' : '';
  const proposed = scopes.map(scope => {
    const { reason, solutions } = scope.decision ?? scope;
    return '<details class="proposal-scope"><summary>方案与改动 · ' + escape(scope.title) + '</summary>'
      + note('选择依据', reason)
      + solutions.map(s => '<div><strong>' + escape(s.title) + '</strong>'
        + '<ul>' + s.changes.map(change => '<li>' + readingText(change) + '</li>').join('') + '</ul>'
        + note('预期收益', s.benefit) + note('成本与风险', s.costRisk) + '</div>').join('')
      + '</details>';
  }).join('');
  if (!review) return proposed;
  return proposed + '<details class="assessment"><summary>AI 独立评审 · 覆盖度与风险</summary>'
    + note('评审结论', review.summary) + note('风险与限制', review.risks) + (history && Array.isArray(review.blockers) && review.blockers.length
      ? '<section class="reading-note"><strong>该版本的评审问题</strong><ul>'
        + review.blockers.map(item => '<li>' + readingText(item) + '</li>').join('') + '</ul></section>' : '') + '</details>';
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
