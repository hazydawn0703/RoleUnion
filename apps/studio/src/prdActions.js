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

// Compare only editable text fields. The original form owns version IDs and submission.
function showPreview(checklist, form, { recommendations, sections }) {
  const advice = [...checklist.querySelectorAll('.agent-advice')];
  const changes = [...form.elements].filter(field => field.type !== 'hidden' && !field.readOnly && field.name &&
    Object.hasOwn(sections, field.name) && field.value !== sections[field.name]);
  if (!changes.length || advice.length !== recommendations.length) throw Error('未生成有效修订，请重试。');
  const preview = document.createElement('section');
  preview.className = 'agent-preview';
  preview.tabIndex = -1;
  preview.innerHTML = '<h4>修订稿预览</h4><p>以下 ' + changes.length + ' 个字段有改动。保存后将生成新版本并重新评审。</p>'
    + changes.map((field,i) => '<details' + (i === 0 ? ' open' : '') + '><summary>'
      + escape(field.labels[0].firstChild.textContent) + '</summary>'
      + '<details class="previous-text"><summary>对照原文</summary>' + readingText(field.value) + '</details>'
      + readingText(sections[field.name]) + '</details>').join('')
    + '<div class="actions"><button type="button" class="primary" data-save>保存新版本并重新评审</button>'
    + '<button type="button" data-edit>先编辑</button><button type="button" data-dismiss>收起预览</button></div>'
    + '<p role="status"></p>';
  advice.forEach((node,i) => { node.innerHTML = recommendationText(recommendations[i]); });
  checklist.append(preview);
  const editor = form.closest('details');
  const apply = save => {
    if (form.closest('.decision-editor').querySelector('[data-edited]')) {
      preview.querySelector('[role=status]').textContent = '有未保存的手动修改。请先保存或撤销修改，以免被覆盖。';
      return;
    }
    for (const field of changes) {
      field.value = sections[field.name];
      trackDecisionEdit(field);
    }
    const reason = form.elements.namedItem('reason');
    if (reason) {
      reason.value = '根据 Agent 建议修订。' + recommendations.map(r => r.recommendation).join('。').slice(0,1450);
      trackDecisionEdit(reason);
    }
    editor.open = true;
    preview.remove();
    checklist.querySelector('[data-suggest]').textContent = '生成修订稿';
    checklist.querySelector('.agent-offer [role=status]').textContent = '建议已填入编辑区。保存后以新版本的评审为准。';
    editor.scrollIntoView({block:'start'});
    if (save) form.querySelector('button.primary').click();
    else changes[0].focus({preventScroll:true});
  };
  preview.querySelector('[data-save]').onclick = () => apply(true);
  preview.querySelector('[data-edit]').onclick = () => apply(false);
  preview.querySelector('[data-dismiss]').onclick = () => {
    preview.hidden = true;
    checklist.querySelector('[data-suggest]').focus();
  };
}

async function suggest(button, generate) {
  const checklist = button.closest('.review-check');
  const form = button.closest('.decision-card').querySelector('[data-review-target="revise"] form');
  const preview = checklist.querySelector('.agent-preview');
  const status = button.nextElementSibling;
  if (preview) {
    preview.hidden = false;
    preview.focus({preventScroll:true});
    preview.scrollIntoView({block:'start'});
    return;
  }
  if (form.closest('.decision-editor').querySelector('[data-edited]')) {
    status.textContent = '请先保存或撤销手动修改。Agent 将基于当前已评审版本生成修订。';
    return;
  }
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  status.textContent = 'Agent 正在核对反馈和验收标准，生成修订稿…';
  try {
    const result = await generate(form);
    if (!button.isConnected) return;
    if (form.closest('.decision-editor').querySelector('[data-edited]')) {
      status.textContent = '生成期间正文有改动，已保留你的输入。';
      return;
    }
    showPreview(checklist, form, result);
    status.textContent = '已生成逐项建议。请核对取舍和下方修订稿。';
    button.textContent = '查看修订稿';
    if (button.getBoundingClientRect().top < 0) checklist.scrollIntoView({block:'start'});
  } catch (error) {
    status.textContent = error.message;
    button.textContent = '重试生成';
  } finally {
    button.removeAttribute('aria-busy');
    button.disabled = false;
  }
}

export function handleReviewClick(target, generate) {
  const button = target.closest('button');
  if (!button) return false;
  if (button.hasAttribute('data-decide')) explainDecision(button);
  else if (button.hasAttribute('data-suggest')) void suggest(button, generate);
  else if (button.dataset.reviewJump) jumpToReview(button);
  else return false;
  return true;
}
