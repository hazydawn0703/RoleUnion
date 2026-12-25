import { attachmentAccept, documentFormat, supportsAttachment } from './attachmentTypes.js';
import { createWhaleStage } from './whaleStage.js';
import { api as request, badge, block, button, clearNotice, currentPath, el, heading, icon, iconLabel, identity, muted, render, row, show, submit, textarea } from './ui.js';

const statuses = {
  reported: '缺陷已登记', queued: '等待判断', review: '等待产品经理确认', accepted: '已接纳', rejected: '未接纳',
};

const supportedFormats = '支持 PNG、JPG/JPEG、WebP 图片和 Markdown（.md、.markdown）、HTML（.html、.htm）文件。';
const attachmentHelp = supportedFormats + '每段对话最多 5 个附件，每个最多 2 MiB。文档须为 UTF-8，每条消息的文档正文合计最多 6 万字符。';

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('附件读取失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
}

function attachmentNote({ imageCount, documentCount, observations }) {
  const counts = [imageCount && imageCount + ' 张截图', documentCount && documentCount + ' 份文档'].filter(Boolean);
  if (counts.length) return muted([counts.join('、'), observations].filter(Boolean).join(' · '));
}

// Some mobile browsers resize only the visual viewport for the on-screen keyboard.
function fitKeyboard() {
  const viewport = window.visualViewport;
  const style = document.body.style;
  if (viewport?.scale === 1 && viewport.height < document.documentElement.clientHeight) {
    style.setProperty('--feedback-height', viewport.height + 'px');
  } else {
    style.removeProperty('--feedback-height');
  }
}
window.visualViewport?.addEventListener('resize', fitKeyboard);
fitKeyboard();

async function api(...args) {
  try {
    return await request(...args);
  } catch (error) {
    if (error.status === 401) {
      document.querySelector('#session').replaceChildren(el('a', { href: location.pathname }, iconLabel('log-in', '重新登录以继续对话')));
    }
    throw error;
  }
}

async function openSubmission() {
  const path = currentPath;
  const info = await api(path);
  document.querySelector('#session').replaceChildren(row(el('span', { title: info.login }, info.login), button(iconLabel('log-out', '退出登录'), async () => {
    await api('/feedback/logout', {});
    location.reload();
  })));
  const stage = createWhaleStage(info.name, file => {
    files = files.filter(item => item !== file);
    clearNotice();
    attempt = null;
    view();
  });
  window.addEventListener('pagehide', event => { if (!event.persisted) stage.dispose(); });
  let id = info.latest;
  let files = [];
  let sentFiles = [];
  let conversation;
  let attempt;
  let sending = false;
  let draft = '';

  const transcript = el('section', { className: 'transcript', tabIndex: 0, 'aria-label': '对话记录与反馈条目' });
  const desk = el('div', { className: 'conversation-desk' }, stage.node, transcript);
  let followLatest = true;
  transcript.addEventListener('scroll', () => {
    followLatest = transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 24;
  });
  new ResizeObserver(() => {
    if (followLatest) transcript.scrollTop = transcript.scrollHeight;
  }).observe(transcript);

  async function update() {
    if (id) {
      conversation = await api(path + '/conversations/' + id);
      if (conversation.submitted) info.followups = (await api(path)).followups;
    }
    view();
  }

  function view() {
    const messages = conversation?.messages || [];
    const active = messages.length > 0 || Boolean(attempt) || info.followups.length > 0;
    const position = transcript.scrollTop;
    const wasFollowing = followLatest;
    stage.update({ files, sentFiles, sending, failed: Boolean(attempt && !sending), submitted: conversation?.submitted,
      ready: conversation?.proposed.length, reply: messages.findLast(message => message.role === 'assistant')?.text });
    let history;
    const content = [];
    let composer;
    if (active) {
      const visible = [...messages];
      if (attempt) {
        const documentCount = attempt.files.filter(documentFormat).length;
        visible.push({ role: 'user', text: attempt.text, imageCount: attempt.files.length - documentCount, documentCount });
      }
      history = el('ol', { className: 'messages', 'aria-label': '对话记录' },
        visible.map(message => el('li', { className: message.role },
          el('strong', { className: 'message-author' }, message.role === 'user' ? '你' : '小鲸'),
          el('div', {}, message.text && el('p', {}, message.text), attachmentNote(message)))),
        attempt && el('li', { className: 'reply-status', role: 'status' },
          sending ? '正在梳理你的反馈…' : '发送未完成，请重试。'));
    }
    if (conversation?.submitted) {
      content.push(block(el('h2', {}, '反馈已提交'),
        conversation.outcomes.map(outcome => el('div', { className: 'outcome' }, outcome.problem,
          badge(outcome.status === 'reported' ? statuses.reported : outcome.status))),
        row(button(iconLabel('refresh-cw', '刷新结果'), update), button(iconLabel('message-square-plus', '开始新对话'), () => {
          id = null;
          sentFiles = [];
          followLatest = true;
          conversation = null;
          attempt = null;
          draft = '';
          view();
        }))));
    } else {
      if (conversation?.proposed.length && !attempt) {
        content.push(block(el('h2', {}, '确认反馈和交付标准'),
          conversation.proposed.map(need => el('div', { className: 'need-summary' },
            el('h3', {}, need.kind === 'bug' ? '缺陷' : '需求'), identity('遇到的问题', need.problem), identity('使用场景', need.context), identity('期望结果', need.outcome),
            identity('使用的影响范围', need.assessment?.impact?.description || '请继续补充影响范围'),
            identity('使用场景的发生频率', need.assessment?.frequency?.description || '请继续补充发生频率'),
            identity('交付标准', el('ol', {}, need.acceptanceCriteria.map(({ scenario, expectedResult }) =>
              el('li', {}, el('div', {}, '场景：' + scenario), el('div', {}, '预期结果：' + expectedResult))))))),
          row(button(iconLabel('check', '确认并提交'), async () => {
            if (conversation.proposed.some(need => !need.assessment?.impact?.quote?.trim() || !need.assessment?.frequency?.quote?.trim())) {
              throw new Error('请先继续对话，补齐影响范围和发生频率。');
            }
            await api(path + '/conversations/' + id + '/confirm', { proposalId: conversation.proposalId });
            await update();
            show('反馈已提交。');
          }, 'primary')), muted('如有出入，请在下方继续说明。')));
      }
      const used = messages.reduce((sum, item) => sum + (item.imageCount || 0) + (item.documentCount || 0), 0);
      const remaining = 5 - used - files.length;
      const picker = el('input', { type: 'file', hidden: true, multiple: true, accept: attachmentAccept,
        disabled: sending || remaining <= 0, onchange: event => {
          const selected = [...event.target.files];
          const unsupported = selected.find(file => !supportsAttachment(file));
          if (unsupported) {
            show('不支持“' + unsupported.name + '”的文件格式。' + supportedFormats, true);
          } else if (selected.length > remaining) {
            show('本段对话还可以添加 ' + remaining + ' 个附件，请重新选择。', true);
          } else if (selected.some(file => file.size > 2 * 1024 * 1024)) {
            show('每个附件最多 2 MiB，请压缩或拆分后再上传。', true);
          } else if (selected.some(file => !file.size)) {
            show('附件为空，请重新选择。', true);
          } else {
            clearNotice();
            files = [...files, ...selected];
            attempt = null;
          }
          view();
        } });
      const attachments = el('div', { className: 'attachments' },
        picker,
        el('button', { type: 'button', className: 'attach-button', disabled: picker.disabled,
          'aria-label': '添加附件', 'aria-describedby': 'attachment-help',
          title: attachmentHelp, onclick: () => picker.click() }, icon('plus')),
        el('small', { id: 'attachment-help' }, '已添加 ' + (used + files.length) + ' 个附件。' + attachmentHelp));
      const messageInput = textarea('message', draft, {
        id: 'message', required: !files.length, rows: 1, maxLength: 4000, readOnly: sending,
        oninput: event => {
          draft = event.target.value;
          form.querySelector('button[type=submit]').disabled = sending || (!draft.trim() && !files.length);
        },
        onkeydown: event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229
            && !matchMedia('(pointer: coarse)').matches) {
            event.preventDefault();
            if (!sending && (draft.trim() || files.length)) form.requestSubmit();
          }
        },
        placeholder: (active ? '继续补充' : '描述问题') + (remaining > 0 ? '，可上传截图、MD 或 HTML 文件' : '…'),
        'aria-label': active ? '继续输入消息' : '反馈内容',
      });
      const action = icon(sending ? 'loader-circle' : 'arrow-up');
      const form = submit(action, async data => {
        const text = data.get('message').trim();
        if (sending || (!text && !files.length)) return;
        if (attempt?.text !== text || attempt?.files !== files) attempt = { text, files, key: crypto.randomUUID() };
        clearNotice();
        sending = true;
        followLatest = true;
        draft = '';
        view();
        try {
          if (!id) {
            const result = await api(path + '/conversations', { userId: info.userId });
            id = result.id;
          }
          const images = [];
          const documents = [];
          const urls = await Promise.all(files.map(readFile));
          files.forEach((file, index) => {
            const url = urls[index];
            if (documentFormat(file)) documents.push({ name: file.name, base64: url.slice(url.indexOf(',') + 1) });
            else images.push(url);
          });
          await api(path + '/conversations/' + id + '/message', { message: text, images, documents }, attempt.key);
          conversation = await api(path + '/conversations/' + id);
          sentFiles = [...sentFiles, ...files];
          files = [];
          attempt = null;
        } catch (error) {
          draft = text;
          throw error;
        } finally {
          sending = false;
          view();
          if (followLatest && document.activeElement === document.body && !matchMedia('(pointer: coarse)').matches) {
            document.querySelector('#message')?.focus({ preventScroll: true });
          }
        }
      }, messageInput, attachments);
      const sendButton = form.querySelector('button[type=submit]');
      sendButton.disabled = sending || (!draft.trim() && !files.length);
      sendButton.setAttribute('aria-label', sending ? '正在发送' : active ? '发送' : '开始对话');
      sendButton.title = sending ? '正在发送' : '发送消息 · Enter 发送，Shift+Enter 换行';
      form.className = 'composer';
      composer = form;
    }
    for (const f of info.followups) {
      content.push(block(el('h2', {}, '小鲸回访'), el('strong', {}, f.problem),
        muted('这项改动已经上线。现在能完成你当时想做的事了吗？'),
        f.criteria.map(c => identity(c.scenario, c.expectedResult)),
        submit('提交回访', async data => {
          await api(path + '/conversations/' + f.conversationId + '/respond', { followupId: f.id, ...Object.fromEntries(data) });
          info.followups = info.followups.filter(item => item.id !== f.id);
          view();
          show('谢谢，回答已提交给项目团队。');
        }, el('select', { name: 'result', required: true, 'aria-label': '使用结果' },
          el('option', { value: '' }, '请选择实际使用结果'),
          ['已解决', '部分解决', '仍未解决', '尚未试用'].map(result => el('option', { value: result }, result))),
        textarea('note', '', { rows: 2, required: false, maxLength: 2000, placeholder: '补充实际情况（选填）' }))));
    }
    desk.classList.toggle('ongoing', active);
    transcript.hidden = !active;
    transcript.replaceChildren(...[history, ...content].filter(Boolean));
    desk.querySelector('.composer')?.remove();
    if (composer) desk.append(composer);
    if (!desk.isConnected) render(desk);
    transcript.scrollTop = wasFollowing ? transcript.scrollHeight : position;
  }

  await update();
}

openSubmission().catch(error => {
  render(heading('暂时无法打开', error.message), el('a', { href: location.pathname }, iconLabel('rotate-cw', '重新加载')));
});
