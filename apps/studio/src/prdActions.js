import { adviceProgress, escape, jumpToReview, recommendationText } from './solutionFields.js';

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

export function decisionPanel(review, hintId, syncPrd = false, externalNotice = '') {
  const id = escape(hintId);
  const notice = externalNotice || '采纳后由 RoleUnion 自动分配需求编号'
    + (syncPrd ? '，并将本版正式 PRD 提交到仓库默认分支。' : '。');
  return '<h4>产品决策</h4><div role="status" id="' + id + '">'
    + (review.ready ? '<p data-edit-warning hidden>改动尚未评审，请先生成新版本或撤销改动。</p>'
      : '<div class="approval-note">' + escape(review.reason) + '</div>') + '</div>'
    + '<div class="actions" data-decisions><button class="primary" data-accept aria-describedby="' + id
    + '" aria-live="polite"' + (syncPrd ? ' data-check-repository' : '')
    + ' type="submit" value="accepted"' + (review.ready ? '' : ' disabled') + '>采纳并投入</button>'
    + '<button type="button" data-decide value="deferred">暂缓观察</button>'
    + '<button type="button" data-decide value="rejected">不采纳并归档</button></div>'
    + '<small>' + escape(notice)
    + '合并代码与发布仍需单独授权。</small>';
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

function toggleRevision(button) {
  const section = button.closest('[data-review-target="revise"]');
  const reading = section.querySelector('[data-prd-reading]');
  const form = section.querySelector('form');
  const editing = button.hasAttribute('data-edit-prd');
  reading.hidden = editing;
  form.hidden = !editing;
  if (editing) {
    form.elements.namedItem('title').focus();
  } else {
    form.reset();
    for (const field of form.querySelectorAll('[data-edited]')) field.removeAttribute('data-edited');
    updateApproval(section.closest('.decision-card'));
    reading.querySelector('button').focus();
  }
}

function toggleRewrite(button) {
  const row = button.closest('.scope-change');
  const field = row.querySelector('textarea');
  const preview = row.querySelector('label span');
  const editor = row.querySelector('.scope-rewrite');
  const edit = row.querySelector('[data-edit-change]');
  if (button === edit) {
    field.dataset.before = field.value;
    preview.textContent = field.defaultValue;
    editor.hidden = false;
    field.focus();
    return;
  }
  if (button.hasAttribute('data-finish-change') && !field.reportValidity()) return;
  if (button.hasAttribute('data-undo-change')) field.value = field.dataset.before;
  if (button.hasAttribute('data-restore-change')) field.value = field.defaultValue;
  delete field.dataset.before;
  preview.textContent = field.value;
  editor.hidden = true;
  row.querySelector('[data-restore-change]').hidden = field.value === field.defaultValue;
  trackDecisionEdit(field);
  edit.focus();
}

function trackScopeChange(row, control) {
  const checkbox = row.querySelector('input');
  const field = row.querySelector('textarea');
  const changed = field.value !== field.defaultValue;
  row.querySelector('small').textContent = field.value.length + ' / ' + field.maxLength;
  if (field.dataset.editName) field.name = changed ? field.dataset.editName : '';
  field.toggleAttribute('data-edited', checkbox.checked && changed);
  field.setCustomValidity(checkbox.checked && !field.value.trim() ? '请写明改动内容，或取消勾选该项。' : '');
  if (control !== checkbox) return;
  const plan = row.closest('.scope-plan');
  const total = plan.querySelectorAll('input').length;
  plan.querySelector('[data-selected-count]').textContent = '已选 ' + plan.querySelectorAll('input:checked').length + '/' + total;
  const form = field.form;
  form.querySelector('button[type=submit]').disabled = !!form.querySelector('.scope-editor:not(:has(:checked))');
}

// Keep polling from replacing edits. Approval always refers to the last reviewed version.
export function trackDecisionEdit(control) {
  const card = control.closest('.decision-card');
  if (!card) return;
  const changed = control.matches('[type=checkbox],[type=radio]') ? control.checked !== control.defaultChecked : control.value !== control.defaultValue;
  control.toggleAttribute('data-edited', changed);
  const row = control.closest('.scope-change');
  if (row) trackScopeChange(row, control);
  const decision = control.closest('[data-decision-id]');
  if (decision) {
    const field = decision.querySelector('[data-decision-answer]');
    if (control.hasAttribute('data-change-decision')) {
      field.readOnly = !control.checked;
      if (control.checked) field.focus();
      else {
        field.value = field.defaultValue;
        field.removeAttribute('data-edited');
      }
    }
    const list = card.querySelector('.review-check');
    if (list && pending.delete(list)) refreshAdvice(list);
  }
  const choice = control.closest('[data-choice]');
  if (choice) {
    const field = choice.querySelector('textarea');
    if (control.type === 'radio') {
      field.hidden = !!control.value;
      field.required = !field.hidden;
      if (!field.hidden) field.focus();
    }
    choice.querySelector('[role=alert]').textContent = control === field && !field.value.trim() ? '请填写具体做法。' : '';
    const list = choice.closest('.review-check');
    pending.delete(list);
    refreshAdvice(list);
    return;
  }
  updateApproval(card);
}

function updateApproval(card) {
  const warning = card.querySelector('[data-edit-warning]');
  if (!warning) return;
  const unsaved = !!card.querySelector('.decision-editor [data-edited], [data-change-decision]:checked');
  warning.hidden = !unsaved;
  card.querySelector('[data-review-label]').textContent = unsaved ? '改动待评审' : '可采纳';
  card.querySelector('[data-accept]').disabled = unsaved;
}

export function decisionChanges(control) {
  const card = control.closest('.decision-card');
  const overrides = [...card.querySelectorAll('[data-change-decision]:checked')].map(check => {
    const row = check.closest('[data-decision-id]');
    const field = row.querySelector('[data-decision-answer]');
    const answer = field.value.trim();
    if (!answer || answer === field.defaultValue.trim()) {
      row.closest('details').open = true;
      field.focus();
      throw Error('请填写新的决定，或取消勾选「修改此决定」。');
    }
    return {id:row.dataset.decisionId, answer};
  });
  return overrides.length ? {overrides} : {};
}

function adviceSelection(list) {
  const items = list.querySelectorAll('.agent-advice');
  const selection = [];
  items.forEach((node, index) => {
    const choice = node.querySelector('[data-choice]');
    const selected = choice?.querySelector('input:checked');
    if (!selected) return;
    const decision = choice.dataset.choice;
    const recommendation = node.querySelector('[data-recommendation]').textContent;
    const custom = selected.value === '';
    const answer = custom ? choice.querySelector('textarea').value.trim()
      : choice.hasAttribute('data-single') ? recommendation : selected.value;
    if (!answer) return;
    // Applying a routine recommendation is not a new business decision.
    const data = { index, recommendation, decision, answer: decision || custom ? answer : '' };
    if (custom && !decision) data.custom = true;
    selection.push(data);
  });
  return { selection, total: items.length };
}

// A failed save can reuse the revision until any answer or confirmed decision changes.
const pending = new WeakMap();

function refreshAdvice(list) {
  const {selection, total} = adviceSelection(list);
  const write = list.querySelector('[data-write]');
  write.disabled = !total || selection.length !== total;
  write.textContent = pending.has(list) ? '重试保存并复评' : '开始复评';
  list.querySelector('.agent-offer [role=status]').textContent = adviceProgress(selection.length, total);
}

async function suggest(button, generate, save) {
  const list = button.closest('.review-check');
  const card = list.closest('.decision-card');
  const form = card.querySelector('[data-review-target="revise"] form');
  const status = list.querySelector('.agent-offer [role=status]');
  const write = button.hasAttribute('data-write');
  const {selection, total} = adviceSelection(list);
  if (!form || (write && (!total || selection.length !== total))) return;
  if (write && card.querySelector('.decision-editor [data-edited]')) {
    status.textContent = '请先保存或撤销手动修改，以免被覆盖。';
    return;
  }
  const fields = [...form.elements].filter(f => f.name && f.type !== 'hidden' && f.name !== 'reason');
  const original = fields.map(f => ({ name:f.name, value:f.value, readOnly:f.readOnly }));
  const progress = write ? '正在写入修订稿…' : '正在生成建议…';
  status.textContent = write ? 'Agent 正在按你的选择修订 PRD，完成后自动保存并复评。' : 'Agent 正在逐项生成建议。';
  try {
    const changes = write ? decisionChanges(form) : {};
    await withPrdLock(button, progress, async showReview => {
      if (!write) {
        const result = await generate(form);
        if (!list.isConnected) return;
        const nodes = list.querySelectorAll('.agent-advice');
        if (nodes.length !== result.recommendations.length) throw Error('建议数量与评审问题不一致，请重试。');
        nodes.forEach((node,i) => { node.innerHTML = recommendationText(result.recommendations[i], true); });
        list.dataset.edited = '';
        return;
      }
      changes.selection = selection;
      if (!pending.has(list)) {
        const result = await generate(form, changes);
        if (!list.isConnected) return;
        const sections = Object.fromEntries(original.map(({name, value, readOnly}) =>
          [name, readOnly ? value : result.sections[name]]));
        if (original.some(({name}) => typeof sections[name] !== 'string') ||
            !original.some(({name, value}) => sections[name] !== value)) throw Error('未生成有效修订，请重试。');
        pending.set(list, sections);
      }
      const summary = '按所选的 ' + selection.length + ' 项处理方式统一修订。';
      const details = selection.map(i => i.answer || i.recommendation).join('；');
      showReview();
      await save(form, pending.get(list), (summary + details).length <= 1500 ? summary + details : summary, changes);
      pending.delete(list);
    });
    if (!write && list.isConnected) {
      button.removeAttribute('data-suggest');
      button.setAttribute('data-write', '');
      refreshAdvice(list);
      list.querySelector('[data-choice] input')?.focus({preventScroll:true});
      list.scrollIntoView({block:'start'});
    }
  } catch (error) {
    if (write) refreshAdvice(list);
    else button.textContent = '重试生成';
    status.textContent = error.message;
    if (!card.querySelector('[data-review-error]:not([hidden])')) status.scrollIntoView({block:'nearest'});
  }
}

function reportFailure(card, message) {
  const alert = card.querySelector('[data-review-error]');
  if (!alert) return;
  alert.textContent = message;
  alert.hidden = false;
  alert.scrollIntoView({block:'nearest'});
}

async function checkBoundary(button, save) {
  const card = button.closest('.decision-card');
  const form = card.querySelector('[data-review-target="revise"] form');
  if (!form) return;
  if (card.querySelector('[data-edited]')) {
    reportFailure(card, '本页有未提交的改动，请先完成修订或撤销改动，再对原文补评。');
    return;
  }
  const sections = Object.fromEntries([...form.elements]
    .filter(f => f.name && f.type !== 'hidden' && f.name !== 'reason')
    .map(f => [f.name, f.value]));
  try {
    await withPrdReview(button, () => save(form, sections, '保留原文，补做需求边界评审。'), '正在补评…');
  } catch {
    // The card retains the error and the original version for a retry.
    button.textContent = '重试边界评审';
  }
}

export function handleReviewClick(target, generate, save) {
  const button = target.closest('button');
  if (!button || button.disabled || button.closest('.decision-card[aria-busy=true]')) return false;
  if (button.hasAttribute('data-decide')) explainDecision(button);
  else if (button.matches('[data-edit-prd], [data-cancel-prd]')) toggleRevision(button);
  else if (button.closest('.scope-change')) toggleRewrite(button);
  else if (button.hasAttribute('data-check-boundary')) void checkBoundary(button, save);
  else if (button.matches('[data-suggest], [data-write]')) void suggest(button, generate, save);
  else if (button.dataset.reviewJump) jumpToReview(button);
  else return false;
  return true;
}

export function withPrdAcceptance(control, work) {
  const progress = control.hasAttribute('data-check-repository') ? '正在核对仓库与需求变化…' : '正在核对需求并采纳…';
  return withPrdLock(control, progress, async () => {
    control.setAttribute('aria-busy', 'true');
    try {
      return await work(label => { control.textContent = label; });
    } finally {
      control.removeAttribute('aria-busy');
    }
  });
}

export function withPrdReview(control, work, progress = '正在重新评审…') {
  return withPrdLock(control, progress, showReview => {
    const editor = control.form?.closest('.decision-editor');
    if (editor) {
      const adjusting = control.form.querySelector('.scope-editor');
      if (adjusting && (editor.querySelector('[data-review-target="revise"] [data-edited]') ||
          editor.closest('.decision-card').querySelector('[data-change-decision]:checked'))) {
        throw Error('正文或业务决定有未保存的改动，请先保存或撤销，再调整方案。');
      }
      if (!adjusting && editor.querySelector('.scope-editor [data-edited]')) {
        throw Error('方案有未保存的改动，请先保存或撤销，再修订正文。');
      }
    }
    showReview();
    return work();
  });
}

// A batch keeps the same lock from generation through saving and review.
async function withPrdLock(control, progress, work) {
  const card = control.closest('.decision-card') ?? control.form;
  if (card.matches('[aria-busy="true"]')) throw Error('请等待当前生成或评审完成后再提交。');
  const label = control.textContent;
  const alert = card.querySelector('[data-review-error]');
  if (alert) alert.hidden = true;
  const text = card.querySelectorAll('textarea:read-write, input:read-write');
  const actions = card.querySelectorAll('button:enabled, select:enabled, input[type=checkbox]:enabled, input[type=radio]:enabled');
  card.setAttribute('aria-busy', 'true');
  control.textContent = progress;
  for (const field of text) field.readOnly = true;
  for (const field of actions) field.disabled = true;
  const list = card.querySelector('.review-check');
  const badge = card.querySelector('[data-review-label]');
  const priorLabel = badge?.textContent;
  let previous;
  let notice;
  function showReview() {
    if (!list && !card.querySelector('.decision-editor')) return;
    if (badge) badge.textContent = '正在重新评审';
    notice = document.createElement('div');
    notice.className = 'review-progress';
    notice.setAttribute('role', 'status');
    notice.innerHTML = '<span aria-hidden="true"></span><strong>正在重新评审…</strong><small>正在核对需求边界与阻塞问题，完成后显示最新结果。</small>';
    if (list) {
      previous = [...list.childNodes];
      list.replaceChildren(notice);
    } else card.querySelector('.decision-editor').before(notice);
    notice.scrollIntoView({block:'nearest'});
  }
  try {
    return await work(showReview);
  } catch (error) {
    if (notice) {
      const uncertain = error instanceof TypeError || error instanceof SyntaxError;
      const message = uncertain ? '无法确认需求边界评审结果。请检查连接，刷新核对最新版本后再试。'
        : error.message.includes('边界评审') ? error.message : '本次评审未完成。' + error.message;
      reportFailure(card, message);
    }
    throw error;
  } finally {
    if (badge) badge.textContent = priorLabel;
    if (previous) list.replaceChildren(...previous);
    else notice?.remove();
    for (const field of actions) field.disabled = false;
    for (const field of text) field.readOnly = false;
    control.textContent = label;
    card.removeAttribute('aria-busy');
  }
}
