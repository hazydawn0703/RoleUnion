import { supportedFormats, attachmentHelp, readFile, attachmentNote } from './attachmentView.js';
import { attachmentAccept, documentFormat, supportsAttachment } from './attachmentTypes.js';
import { createWhaleStage } from './whaleStage.js';
import { sendFailure } from './sendFailure.js';
import { createTranscriptTools } from './transcriptTools.js';
import { api as request, badge, block, button, clearNotice, currentPath, date, el, heading, icon, iconLabel, identity, muted, render, row, show, submit, textarea } from './ui.js';

const statuses = {
  reported: '缺陷已登记', queued: '待处理', review: '评审中', accepted: '已接纳', rejected: '未接纳',
};

const outcome = item => el('div', { className: 'outcome' }, el('span', {}, item.problem), badge(statuses[item.status] ?? item.status));

function requestHistory(path, name, onRefresh) {
  const list = el('ol', { 'aria-label': '已提交的需求', tabIndex: 0 });
  const status = el('p', { role: 'status', className: 'muted' });
  const refresh = el('button', { type: 'button', 'aria-label': '刷新进度', onclick: load }, icon('refresh-cw'));
  const close = button(icon('x'), () => open(false));
  close.setAttribute('aria-label', '关闭我的需求');
  const panel = el('aside', { className: 'request-history', id: 'my-requests', 'aria-label': '我的需求', hidden: true,
    onkeydown: event => { if (event.key === 'Escape') open(false); } },
    el('header', {}, el('div', {}, el('h2', {}, iconLabel('list-checks', '我的需求')), status), refresh, close), list);
  const toggle = el('button', { type: 'button', className: 'history-toggle', 'aria-expanded': 'false',
    'aria-controls': panel.id, onclick: () => open(panel.hidden) }, iconLabel('list-checks', '我的需求'));
  function open(visible) {
    panel.hidden = !visible;
    toggle.setAttribute('aria-expanded', String(visible));
    toggle.replaceChildren(...iconLabel('list-checks', visible ? '收起我的需求' : '我的需求'));
    if (visible) {
      close.focus();
      load();
    } else toggle.focus();
  }
  let requestId = 0;
  async function load() {
    if (panel.hidden) return;
    const current = ++requestId;
    refresh.disabled = true;
    status.textContent = '正在加载…';
    try {
      const items = await api(path + '/conversations');
      if (current !== requestId) return;
      status.textContent = name + ' · 共 ' + items.length + ' 条';
      list.replaceChildren(...items.map(item => el('li', {}, el('time', { dateTime: item.submittedAt }, date(item.submittedAt)), outcome(item))));
      if (!items.length) list.append(el('li', {}, muted('你还没有在这个项目提交过需求。')));
      onRefresh(items);
    } catch (error) {
      if (current !== requestId) return;
      list.replaceChildren();
      status.textContent = error.message;
    } finally {
      if (current === requestId) refresh.disabled = false;
    }
  }
  return { toggle, panel, load };
}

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
  const transcript = el('section', { className: 'transcript', tabIndex: 0, 'aria-label': '对话记录与反馈条目' });
  const tools = createTranscriptTools(transcript);
  const stage = createWhaleStage(info.name, tools.node, file => {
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

  const desk = el('div', { className: 'conversation-desk' }, stage.node, transcript);
  const requests = requestHistory(path, info.name, items => {
    if (!conversation?.submitted) return;
    conversation.outcomes = items.filter(item => item.conversationId === id);
    desk.querySelector('.submitted-items').replaceChildren(...conversation.outcomes.map(outcome));
  });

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
    tools.reset(messages.length > 0);
    stage.update({ active, messageCount: messages.length, files, sentFiles, sending, failure: attempt?.failure,
      submitted: conversation?.submitted, ready: conversation?.proposed.length,
      activity: !messages.length && info.followups.length ? '小鲸回访' : '' });
    let history;
    const content = [];
    let footer;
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
          sending ? '正在梳理你的反馈…' : attempt.failure.message));
    }
    if (conversation?.submitted) {
      footer = el('section', { className: 'panel submitted' }, el('h2', {}, iconLabel('circle-check', '反馈已提交')),
        el('div', { className: 'submitted-items' }, conversation.outcomes.map(outcome)),
        row(requests.toggle, button(iconLabel('message-square-plus', '开始新对话'), () => {
          id = null;
          sentFiles = [];
          tools.follow();
          conversation = null;
          attempt = null;
          draft = '';
          view();
        })));
    } else {
      stage.node.querySelector('.stage-heading').append(requests.toggle);
      if (conversation?.proposed.length && !attempt) {
        content.push(block(el('h2', {}, '确认反馈和交付标准'),
          conversation.proposed.map(need => el('div', { className: 'need-summary' },
            el('h3', {}, ({bug:'缺陷',request:'功能需求',experience:'体验优化',guidance:'使用困惑',uncertain:'待判断'})[need.kind]), identity('遇到的问题', need.problem), identity('使用场景', need.context), identity('期望结果', need.outcome),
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
            requests.load();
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
        attempt.failure = null;
        clearNotice();
        sending = true;
        tools.follow();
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
          attempt.sent = true;
          sentFiles = [...sentFiles, ...files];
          files = [];
          conversation = await api(path + '/conversations/' + id);
          attempt = null;
        } catch (error) {
          if (!attempt.sent) draft = text;
          attempt.failure = sendFailure(error, attempt.sent);
        } finally {
          sending = false;
          view();
          if (tools.following && document.activeElement === document.body && !matchMedia('(pointer: coarse)').matches) {
            document.querySelector('#message')?.focus({ preventScroll: true });
          }
        }
      }, messageInput, attachments);
      const sendButton = form.querySelector('button[type=submit]');
      sendButton.disabled = sending || (!draft.trim() && !files.length);
      sendButton.setAttribute('aria-label', sending ? '正在发送' : active ? '发送' : '开始对话');
      sendButton.title = sending ? '正在发送' : '发送消息 · Enter 发送，Shift+Enter 换行';
      form.className = 'composer';
      footer = form;
    }
    for (const f of info.followups) {
      content.push(block(el('h2', {}, '小鲸回访'), el('strong', {}, f.problem),
        muted('这项改动已经上线。现在能完成你当时想做的事了吗？'),
        f.release && el('a', { href: f.release, target: '_blank', rel: 'noreferrer' }, '查看本次发布'),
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
    desk.querySelector('.composer, .submitted')?.remove();
    desk.append(footer);
    if (!desk.isConnected) render(desk, requests.panel);
    transcript.scrollTop = tools.following ? transcript.scrollHeight : position;
  }

  await update();
}

openSubmission().catch(error => {
  render(heading('暂时无法打开', error.message), el('a', { href: location.pathname }, iconLabel('rotate-cw', '重新加载')));
});
