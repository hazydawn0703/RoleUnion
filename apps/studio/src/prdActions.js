import { escape, jumpToReview, readingText, recommendationText } from './solutionFields.js';

export const productResults = { accepted: '已采纳', deferred: '暂缓观察', rejected: '未采纳 · 已归档', withdrawn: '来源已移除' };
const observation = '新增一位独立反馈人提出同类有效反馈后，Agent 会自动复评，不会自动采纳。';
const archive = '停止自动跟进，后续相似反馈将独立评估。';

export function opportunityStage(o) {
  if (o.stage === '归档') return { label: '已归档', note: archive };
  if (o.stage !== '暂缓') return { label: o.stage };
  if (o.history.findLast(e => e.type === '决策')?.verdict !== 'deferred')
    return { label: '手动暂缓', note: '暂停自动复评。负责人可将状态改为「评估」后继续。' };
  if (!o.revisitDue) return { label: '暂缓观察', note: observation };
  return { label: '待复评', note: o.canInvest
    ? '已有新的反馈人提出同类需求。复评后仍需负责人决定是否采纳。'
    : '已有新的反馈人提出同类需求。请先统一主目标，再由 Agent 复评。' };
}

export function decisionPanel(review, hintId) {
  const id = escape(hintId);
  return '<h4>产品决策</h4><div role="status" id="' + id + '">'
    + (review.ready ? '<p data-edit-warning hidden>改动尚未评审，请先生成新版本或撤销改动。</p>'
      : '<div class="approval-note">' + escape(review.reason) + '</div>') + '</div>'
    + '<div class="actions" data-decisions><button class="primary" data-accept aria-describedby="' + id
    + '" type="submit" value="accepted"' + (review.ready ? '' : ' disabled') + '>采纳并投入</button>'
    + '<button type="button" data-decide value="deferred">暂缓观察</button>'
    + '<button type="button" data-decide value="rejected">不采纳并归档</button></div>'
    + '<small>采纳仅确认本版 PRD 和方案投入。合并代码与发布仍需单独授权。</small>';
}

function explainDecision(button) {
  const choices = button.closest('[data-decisions]');
  const defer = button.value === 'deferred';
  const note = defer ? '关联机会将回到机会池。' + observation
    : '关联机会将归档，' + archive + '如果只是方案不合适，可取消后调整方案与改动范围。';
  const descriptionId = choices.querySelector('[data-accept]').getAttribute('aria-describedby') + '-effect';
  const panel = document.createElement('div');
  panel.className = 'decision-reason';
  panel.innerHTML = '<p id="' + escape(descriptionId) + '">' + note + '</p>'
    + '<label>' + (defer ? '暂缓' : '不采纳') + '原因（必填）<textarea name="reason" rows="4" cols="16" maxlength="1500" required aria-describedby="'
    + escape(descriptionId) + '"></textarea></label>'
    + '<div class="actions"><button type="button">取消</button><button class="primary" type="submit" value="'
    + escape(button.value) + '">' + (defer ? '确认暂缓' : '确认归档') + '</button></div>';
  const field = panel.querySelector('textarea');
  field.oninput = () => field.setCustomValidity(field.value.trim() ? '' : '请填写原因。');
  panel.querySelector('button').onclick = () => {
    panel.remove();
    choices.hidden = false;
    button.focus();
  };
  choices.hidden = true;
  choices.after(panel);
  field.focus();
}

// Keep polling from replacing edits. Approval always refers to the last reviewed version.
export function trackDecisionEdit(control) {
  const card = control.closest('.decision-card');
  if (!card) return;
  const changed = control.matches('[type=checkbox],[type=radio]') ? control.checked !== control.defaultChecked : control.value !== control.defaultValue;
  control.toggleAttribute('data-edited', changed);
  const choice = control.closest('[data-choice]');
  if (choice) {
    const field = choice.querySelector('textarea');
    if (control.type === 'radio') {
      field.hidden = !!control.value;
      if (!field.hidden) field.focus();
    }
    choice.querySelector('[role=alert]').textContent = '';
    const list = choice.closest('.review-check');
    list.querySelector('.agent-preview')?.remove();
    refreshAdvice(list);
    return;
  }
  if (control.closest('[data-review-target="revise"]')) {
    const draft = written.get(card.querySelector('.review-check'));
    if (draft) updateDraftStatus(draft);
  }
  const warning = card.querySelector('[data-edit-warning]');
  if (!warning) return;
  const unsaved = !!card.querySelector('.decision-editor [data-edited]');
  warning.hidden = !unsaved;
  card.querySelector('[data-review-label]').textContent = unsaved ? '改动待评审' : '可采纳';
  card.querySelector('[data-accept]').disabled = unsaved;
}

function adviceItems(list) {
  return [...list.querySelectorAll('.agent-advice')].flatMap((node, index) => {
    const pick = node.querySelector('[data-pick]');
    if (!pick) return [];
    const choice = node.querySelector('[data-choice]');
    const field = choice?.querySelector('textarea');
    const answer = !field ? '' : field.hidden ? choice.querySelector(':checked')?.value ?? '' : field.value.trim();
    const data = { index, recommendation: node.querySelector('[data-recommendation]').textContent,
      decision: choice?.dataset.choice ?? '', answer };
    return [{ node, pick, choice, data, adopted: pick.dataset.adopted === answer }];
  });
}

function requireAnswers(items) {
  const missing = items.find(i => i.choice && !i.data.answer);
  if (!missing) return true;
  const { choice } = missing;
  const field = choice.querySelector('textarea');
  choice.querySelector('[role=alert]').textContent = field.hidden ? '请先选择一种处理方式。' : '请填写你的处理方式。';
  (field.hidden ? choice.querySelector('input') : field).focus({ preventScroll:true });
  choice.scrollIntoView({ block:'center' });
  return false;
}

const written = new WeakMap();
const previews = new WeakMap();

function hasManualEdits(form, draft) {
  const edits = form.closest('.decision-editor').querySelectorAll('[data-edited]');
  return [...edits].some(field => !draft?.changes.some(change => change.field === field))
    || !!draft?.changes.some(({field, value}) => field.value !== value);
}

// A changed answer must not silently submit the previous Agent draft.
function updateDraftStatus(draft) {
  const { form, note, current } = draft;
  const save = form.querySelector('button');
  const manual = !current && [...form.elements].some(field => field.name && field.name !== 'reason' &&
    field.value !== (draft.changes.find(change => change.field === field)?.value ?? field.defaultValue));
  if (!current && !manual) {
    save.disabled = true;
    save.dataset.outdated = '';
  } else if (save.hasAttribute('data-outdated')) {
    save.disabled = false;
    delete save.dataset.outdated;
  }
  note.querySelector('span').textContent = current ? '建议已写入草稿，请核对后保存并重新评审。'
    : manual ? '选择已变更，请核对手动修订的正文是否与新选择一致。'
    : '选择已变更，请重新写入或撤销写入后再保存。';
}

function refreshAdvice(list, current) {
  const items = adviceItems(list);
  const adopted = items.filter(i => i.adopted);
  const count = adopted.length;
  const all = count === items.length && count > 0;
  const offer = list.querySelector('.agent-offer');
  const bulk = offer.querySelector('[data-apply-advice]');
  const next = offer.querySelector('[data-suggest]');
  const draft = written.get(list);
  const same = draft?.selection === JSON.stringify(adopted.map(i => i.data));
  for (const { node, pick, adopted } of items) {
    pick.ariaPressed = String(adopted);
    pick.toggleAttribute('data-edited', adopted);
    pick.disabled = adopted;
    pick.textContent = adopted ? '已采纳' : '采纳建议';
    node.querySelector('[data-unpick]').hidden = !adopted;
  }
  bulk.hidden = !items.length;
  bulk.disabled = all;
  bulk.textContent = all ? '已采纳' : '采纳全部建议';
  bulk.classList.toggle('primary', !count);
  const preview = list.querySelector('.agent-preview');
  if (preview) preview.hidden = true;
  next.hidden = same || (!!draft && !count);
  next.classList.toggle('primary', !!count || !items.length);
  next.textContent = count ? '写入修订稿（' + count + '）' : preview ? '查看修订稿' : '预览修订稿';
  list.querySelector('[data-write]')?.remove();
  if (!same && adopted.some(item => item.node === current)) {
    const write = document.createElement('button');
    write.type = 'button';
    write.className = 'primary';
    write.dataset.write = '';
    write.textContent = next.textContent;
    current.querySelector('.advice-actions').append(write);
  }
  const remaining = items.filter(i => i.choice && !i.data.answer).length;
  const summary = same ? '已将 ' + count + ' 项建议写入草稿，尚未保存。'
    : draft ? '选择已变更，当前草稿仍是上次写入的内容。请重新写入或撤销写入。'
    : count ? '已采纳 ' + count + ' 项，写入后可继续编辑。'
    : remaining ? '还有 ' + remaining + ' 项需要选择或填写处理方式。'
    : '可逐项采纳后一起写入。采纳全部会直接生成草稿，不会保存。';
  offer.querySelector('[role=status]').textContent = summary;
  if (draft) {
    draft.current = same;
    updateDraftStatus(draft);
  }
}

function toggleAdvice(button) {
  const list = button.closest('.review-check');
  const node = button.closest('.agent-advice');
  const item = adviceItems(list).find(i => i.node === node);
  if (button.hasAttribute('data-unpick')) delete item.pick.dataset.adopted;
  else if (requireAnswers([item])) item.pick.dataset.adopted = item.data.answer;
  else return;
  refreshAdvice(list, node);
}

function showPreview(list, changes, sections) {
  const preview = document.createElement('section');
  preview.className = 'agent-preview';
  preview.tabIndex = -1;
  preview.innerHTML = '<h4>修订稿预览</h4><p>以下 ' + changes.length + ' 个字段有改动，尚未写入草稿。</p>'
    + changes.map(({ field, value }, i) => '<details' + (i === 0 ? ' open' : '') + '><summary>'
      + escape(field.labels[0].firstChild.textContent) + '</summary>'
      + '<details class="previous-text"><summary>对照原文</summary>' + readingText(field.value) + '</details>'
      + readingText(value) + '</details>').join('')
    + '<div class="actions"><button type="button" class="primary" data-apply-advice>采纳全部建议</button>'
    + '<button type="button" data-dismiss>收起预览</button></div>';
  list.append(preview);
  // The preview covers every item. Changing any answer discards it.
  previews.set(preview, sections);
  preview.querySelector('[data-dismiss]').onclick = () => {
    preview.hidden = true;
    list.querySelector('[data-suggest]').focus();
  };
  return preview;
}

function applyAdvice(list, form, changes, items) {
  const editor = form.closest('details');
  const selected = items.map(i => i.data);
  const reason = form.elements.namedItem('reason');
  if (reason) {
    const summary = '已将第 ' + selected.map(i => i.index + 1).join('、') + ' 项建议写入草稿。';
    const message = summary + selected.map(i => (i.answer || i.recommendation).replace(/。$/u, '')).join('。');
    changes.push({ field: reason, value: message.length <= 1500 ? message : summary });
  }
  const note = document.createElement('div');
  note.className = 'advice-applied';
  note.innerHTML = '<span role="status"></span><button type="button">撤销写入</button>';
  const last = written.get(list);
  last?.note.remove();
  written.delete(list);
  for (const { field } of last?.changes ?? []) {
    field.value = field.defaultValue;
    trackDecisionEdit(field);
  }
  for (const change of changes) {
    change.field.value = change.value;
    change.value = change.field.value;
    trackDecisionEdit(change.field);
  }
  written.set(list, { form, note, changes, selection: JSON.stringify(selected) });
  for (const item of items) item.pick.dataset.adopted = item.data.answer;
  form.before(note);
  editor.open = true;
  list.querySelector('.agent-preview')?.remove();
  note.querySelector('button').onclick = () => {
    if (changes.some(({ field, value }) => field.value !== value)) {
      note.querySelector('span').textContent = '写入后已手动修改，已保留你的输入。';
      return;
    }
    const draft = written.get(list);
    draft.current = true;
    updateDraftStatus(draft);
    written.delete(list);
    for (const {field} of changes) {
      field.value = field.defaultValue;
      trackDecisionEdit(field);
    }
    note.remove();
    for (const {pick} of adviceItems(list)) delete pick.dataset.adopted;
    refreshAdvice(list);
    list.querySelector('.agent-offer [role=status]').textContent = '已撤销写入，原稿未变。';
    list.focus();
  };
  editor.scrollIntoView({ block: 'start' });
  changes[0].field.focus({ preventScroll: true });
}

async function suggest(button, generate) {
  const list = button.closest('.review-check');
  const card = list.closest('.decision-card');
  const form = card.querySelector('[data-review-target="revise"] form');
  const offer = list.querySelector('.agent-offer');
  const next = offer.querySelector('[data-suggest]');
  const status = offer.querySelector('[role=status]');
  if (!form || next.hasAttribute('aria-busy') || card.matches('[aria-busy=true]')) return;
  const items = adviceItems(list);
  const bulk = button.hasAttribute('data-apply-advice');
  const picked = items.filter(i => i.adopted);
  const selected = bulk || !picked.length ? items : picked;
  const apply = bulk || !!picked.length;
  if (!requireAnswers(selected)) return;
  const draft = written.get(list);
  if (hasManualEdits(form, draft)) {
    status.textContent = '请先保存或撤销手动修改，以免被覆盖。';
    offer.scrollIntoView({block:'center'});
    return;
  }
  const preview = list.querySelector('.agent-preview');
  const selection = selected.length ? selected.map(i => i.data) : undefined;
  const controls = list.querySelectorAll('button:enabled, input:enabled, textarea:enabled');
  controls.forEach(control => { control.disabled = true; });
  next.setAttribute('aria-busy', 'true');
  const label = button.textContent;
  button.textContent = apply ? '正在写入…' : '正在生成…';
  status.textContent = items.length ? '正在按 ' + selected.length + ' 项建议修订正文…' : 'Agent 正在逐项生成建议…';
  let reveal;
  let message;
  try {
    const cached = selected.length === items.length && previews.get(preview);
    const result = cached ? { sections: cached } : await generate(form, selection);
    if (!list.isConnected || card.matches('[aria-busy=true]')) return;
    if (hasManualEdits(form, draft) || draft !== written.get(list)) throw Error('生成期间草稿有改动，已保留你的输入。');
    if (!items.length) {
      const nodes = list.querySelectorAll('.agent-advice');
      if (nodes.length !== result.recommendations.length) throw Error('建议数量与评审问题不一致，请重试。');
      nodes.forEach((node,i) => { node.innerHTML = recommendationText(result.recommendations[i], true); });
      // A tentative draft made before the user chose an option must never be displayed or reused.
      if (result.recommendations.some(i => i.decision)) return;
    }
    const changes = [...form.elements].filter(field => field.type !== 'hidden' && !field.readOnly && field.name &&
      field.name !== 'reason' && Object.hasOwn(result.sections, field.name) && field.defaultValue !== result.sections[field.name])
      .map(field => ({ field, value: result.sections[field.name] }));
    if (!changes.length) throw Error('未生成有效修订，请重试。');
    if (apply) applyAdvice(list, form, changes, selected);
    else reveal = preview ?? showPreview(list, changes, result.sections);
  } catch (error) {
    message = error.message;
    offer.scrollIntoView({block:'center'});
  } finally {
    button.textContent = label;
    next.removeAttribute('aria-busy');
    controls.forEach(control => { control.disabled = false; });
    if (list.querySelector('[data-pick]')) refreshAdvice(list, button.closest('.agent-advice'));
    else next.textContent = '重试生成';
    if (message) status.textContent = message;
    if (reveal) {
      reveal.hidden = false;
      reveal.focus({preventScroll:true});
      reveal.scrollIntoView({block:'start'});
    }
  }
}

export function handleReviewClick(target, generate) {
  const button = target.closest('button');
  if (!button || button.disabled || button.closest('.decision-card[aria-busy=true]')) return false;
  if (button.hasAttribute('data-decide')) explainDecision(button);
  else if (button.matches('[data-pick], [data-unpick]')) toggleAdvice(button);
  else if (button.matches('[data-apply-advice], [data-suggest], [data-write]')) void suggest(button, generate);
  else if (button.dataset.reviewJump) jumpToReview(button);
  else return false;
  return true;
}

// Take the FormData snapshot before locking. Keep text selectable while the review runs.
export async function withPrdReview(control, work, progress = '正在重新评审…') {
  const card = control.closest('.decision-card') ?? control.form;
  if (card.matches('[aria-busy="true"]') || card.querySelector('.review-check [data-suggest][aria-busy]'))
    throw Error('请等待当前生成或评审完成后再提交。');
  const label = control.textContent;
  const status = card.querySelector('.agent-offer [role=status]');
  const hint = status?.textContent;
  const text = card.querySelectorAll('textarea:read-write, input:read-write');
  const actions = card.querySelectorAll('button:enabled, select:enabled, input[type=checkbox]:enabled, input[type=radio]:enabled');
  card.setAttribute('aria-busy', 'true');
  if (status) status.textContent = '正在评审，当前 PRD 暂时只读。';
  control.textContent = progress;
  for (const field of text) field.readOnly = true;
  for (const field of actions) field.disabled = true;
  try {
    return await work();
  } finally {
    for (const field of actions) field.disabled = false;
    for (const field of text) field.readOnly = false;
    control.textContent = label;
    if (status) status.textContent = hint;
    card.removeAttribute('aria-busy');
  }
}
