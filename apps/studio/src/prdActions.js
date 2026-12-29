import { escape, jumpToReview, readingText, recommendationText, trackDecisionEdit } from './solutionFields.js';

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

// A full preview belongs to its rendered revision. A subset must never reuse all of its changes.
const previews = new WeakMap();

function chosenAdvice(checklist) {
  return [...checklist.querySelectorAll('.agent-advice')].flatMap((node, index) => {
    const pick = node.querySelector('[data-pick]');
    return pick ? [{ index, recommendation: node.querySelector('[data-recommendation]').textContent,
      decision: node.querySelector('[data-choice]')?.textContent ?? '', picked: pick.ariaPressed === 'true' }] : [];
  });
}

function toggleAdvice(button) {
  const list = button.closest('.review-check');
  const on = button.ariaPressed !== 'true';
  button.ariaPressed = String(on);
  button.toggleAttribute('data-edited', on);
  button.textContent = on ? '已选 · 撤销' : '采纳建议';
  const items = chosenAdvice(list);
  const count = items.filter(i => i.picked).length;
  const offer = list.querySelector('.agent-offer');
  const apply = offer.querySelector('[data-apply-advice]');
  apply.textContent = count ? '写入修订稿（' + count + '）' : '采纳全部建议';
  // Keep the next step beside the last choice even on a long checklist.
  list.querySelector('.agent-advice [data-apply-advice]')?.remove();
  if (count) {
    const lastPick = on ? button : list.querySelector('[data-pick][aria-pressed=true]');
    lastPick.after(apply.cloneNode(true));
  }
  offer.querySelector('[data-suggest]').hidden = !!count;
  const preview = list.querySelector('.agent-preview');
  if (preview) preview.hidden = !!count;
  offer.querySelector('[role=status]').textContent = count
    ? '已选 ' + count + ' 项。' + (count === items.length && preview ? '将使用现有预览。' : '写入时将调用 Agent，只修订所选项。')
    : '可逐项选择。写入草稿后仍可编辑，保存后重新评审。';
}

function showPreview(list, changes, result) {
  const advice = [...list.querySelectorAll('.agent-advice')];
  if (advice.length !== result.recommendations.length) throw Error('建议数量与评审问题不一致，请重试。');
  const preview = document.createElement('section');
  preview.className = 'agent-preview';
  preview.tabIndex = -1;
  preview.innerHTML = '<h4>修订稿预览</h4><p>以下 ' + changes.length + ' 个字段有改动。可逐条选择建议，也可采纳全部建议后继续编辑。</p>'
    + changes.map(({field, value}, i) => '<details' + (i === 0 ? ' open' : '') + '><summary>'
      + escape(field.labels[0].firstChild.textContent) + '</summary>'
      + '<details class="previous-text"><summary>对照原文</summary>' + readingText(field.value) + '</details>'
      + readingText(value) + '</details>').join('')
    + '<div class="actions"><button type="button" class="primary" data-apply-advice>采纳全部建议</button>'
    + '<button type="button" data-dismiss>收起预览</button></div>';
  advice.forEach((node,i) => { node.innerHTML = recommendationText(result.recommendations[i], true); });
  list.append(preview);
  previews.set(list, result);
  list.querySelector('[data-apply-advice]').hidden = false;
  const suggest = list.querySelector('[data-suggest]');
  suggest.classList.remove('primary');
  suggest.textContent = '查看修订稿';
  preview.querySelector('[data-dismiss]').onclick = () => {
    preview.hidden = true;
    suggest.focus();
  };
}

function applyAdvice(list, form, changes, items) {
  const editor = form.closest('details');
  editor.querySelector('.review-context')?.remove();
  editor.querySelector('.advice-applied')?.remove();
  const summary = '已将第 ' + items.map(i => i.index + 1).join('、') + ' 项建议写入草稿';
  const reason = form.elements.namedItem('reason');
  if (reason) {
    const message = summary + '。' + items.map(i => i.recommendation).join('。');
    changes.push({ field: reason, value: message.length <= 1500 ? message : summary + '。' });
  }
  const status = list.querySelector('.agent-offer [role=status]');
  const note = document.createElement('div');
  note.className = 'advice-applied';
  note.innerHTML = '<span role="status">' + summary + '，请核对后保存并重新评审。</span><button type="button">撤销写入</button>';
  for (const change of changes) {
    change.original = change.field.value;
    change.field.value = change.value;
    trackDecisionEdit(change.field);
  }
  form.before(note);
  editor.open = true;
  const preview = list.querySelector('.agent-preview');
  if (preview) preview.hidden = true;
  status.textContent = summary + '，尚未保存。';
  const undo = note.querySelector('button');
  undo.onclick = () => {
    if (changes.some(({ field, value }) => field.value !== value)) {
      note.querySelector('span').textContent = '写入后已手动修改，已保留你的输入。';
      return;
    }
    for (const {field, original} of changes) {
      field.value = original;
      trackDecisionEdit(field);
    }
    note.remove();
    status.textContent = '已撤销写入，原稿未变。';
    list.focus();
  };
  editor.scrollIntoView({ block: 'start' });
  changes[0].field.focus({ preventScroll: true });
}

async function suggest(button, generate, apply) {
  const list = button.closest('.review-check');
  const card = list.closest('.decision-card');
  const form = card.querySelector('[data-review-target="revise"] form');
  const offer = list.querySelector('.agent-offer');
  const suggestButton = offer.querySelector('[data-suggest]');
  const status = offer.querySelector('[role=status]');
  if (!form || suggestButton.hasAttribute('aria-busy') || card.matches('[aria-busy=true]')) return;
  const preview = list.querySelector('.agent-preview');
  if (!apply && preview) {
    preview.hidden = false;
    preview.focus({preventScroll:true});
    preview.scrollIntoView({block:'start'});
    return;
  }
  const dirty = () => !!form.closest('.decision-editor').querySelector('[data-edited]');
  if (dirty()) {
    status.textContent = '请先保存或撤销手动修改，以免被覆盖。';
    offer.scrollIntoView({block:'center'});
    return;
  }
  const items = chosenAdvice(list);
  const selected = items.some(i => i.picked) ? items.filter(i => i.picked) : items;
  if (apply && !selected.length) return;
  const cached = selected.length === items.length && previews.get(list);
  const selection = selected.length ? selected.map(({index, recommendation, decision}) => ({ index, recommendation, decision })) : undefined;
  const buttons = list.querySelectorAll('button:enabled');
  buttons.forEach(b => { b.disabled = true; });
  suggestButton.setAttribute('aria-busy', 'true');
  const label = button.textContent;
  if (apply) button.textContent = '正在写入…';
  status.textContent = apply ? '正在按 ' + selected.length + ' 项建议修订正文…' : 'Agent 正在核对反馈和验收标准，生成修订稿…';
  try {
    const result = cached || await generate(form, selection);
    if (!list.isConnected || card.matches('[aria-busy=true]')) return;
    if (dirty()) {
      status.textContent = '生成期间正文有改动，已保留你的输入。';
      return;
    }
    const changes = [...form.elements].filter(field => field.type !== 'hidden' && !field.readOnly && field.name &&
      field.name !== 'reason' && Object.hasOwn(result.sections, field.name) && field.value !== result.sections[field.name])
      .map(field => ({ field, value: result.sections[field.name] }));
    if (!changes.length) throw Error('未生成有效修订，请重试。');
    if (apply) {
      applyAdvice(list, form, changes, selected);
    } else {
      showPreview(list, changes, result);
      status.textContent = '已生成逐项建议。采纳全部将直接使用此预览，保存后才会重新评审。';
      if (suggestButton.getBoundingClientRect().top < 0) list.scrollIntoView({block:'start'});
    }
  } catch (error) {
    status.textContent = error.message;
    offer.scrollIntoView({block:'center'});
    if (!apply) suggestButton.textContent = '重试生成';
  } finally {
    if (apply) button.textContent = label;
    suggestButton.removeAttribute('aria-busy');
    buttons.forEach(b => { b.disabled = false; });
  }
}

export function handleReviewClick(target, generate) {
  const button = target.closest('button');
  if (!button || button.disabled || button.closest('.decision-card[aria-busy=true]')) return false;
  if (button.hasAttribute('data-decide')) explainDecision(button);
  else if (button.hasAttribute('data-pick')) toggleAdvice(button);
  else if (button.hasAttribute('data-apply-advice')) void suggest(button, generate, true);
  else if (button.hasAttribute('data-suggest')) void suggest(button, generate, false);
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
