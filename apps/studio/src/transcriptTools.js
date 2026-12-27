import { el, icon } from './ui.js';

export function createTranscriptTools(transcript) {
  const action = (symbol, label, onclick) => el('button', {
    type: 'button', title: label, 'aria-label': label, onclick,
  }, icon(symbol));
  const latest = action('arrow-down', '回到最新消息', () => {
    follow();
    transcript.focus({ preventScroll: true });
  });
  let following = true;
  latest.hidden = following;
  function follow() {
    following = latest.hidden = true;
    transcript.scrollTop = transcript.scrollHeight;
  }
  transcript.addEventListener('scroll', () => {
    following = latest.hidden = transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 24;
  });

  const open = action('search', '查找对话', () => {
    bar.hidden = false;
    input.focus({ preventScroll: true });
  });
  open.append(el('span', {}, '查找对话'));
  const input = el('input', { type: 'search', placeholder: '查找对话', 'aria-label': '查找对话', oninput: find });
  const count = el('span', { role: 'status' });
  const previous = action('chevron-up', '上一个匹配项', () => move(-1));
  const next = action('chevron-down', '下一个匹配项', () => move(1));
  const bar = el('div', { className: 'transcript-search', role: 'search', hidden: true },
    icon('search'), input, count, previous, next, action('x', '关闭查找', close));
  const node = el('div', { className: 'transcript-tools' }, latest, open, bar);
  let matches = [];
  let current = 0;
  new ResizeObserver(() => {
    if (matches.length) reveal();
    else if (following) follow();
  }).observe(transcript);

  bar.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.target === input && event.key === 'Enter') {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }
  });

  function move(step) {
    if (!matches.length) return;
    current = (current + step + matches.length) % matches.length;
    count.textContent = (current + 1) + ' / ' + matches.length;
    CSS.highlights.set('current-match', new Highlight(matches[current]));
    reveal();
  }

  function reveal() {
    const offset = matches[current].getBoundingClientRect().top - transcript.getBoundingClientRect().top;
    transcript.scrollTop += offset - transcript.clientHeight / 2;
  }

  function find() {
    matches = [];
    current = 0;
    CSS.highlights.delete('current-match');
    CSS.highlights.delete('transcript-match');
    previous.disabled = next.disabled = true;
    count.textContent = '';
    const query = input.value.trim();
    if (!query) return;
    const pattern = new RegExp(RegExp.escape(query), 'giu');
    const highlights = new Highlight();
    const walker = document.createTreeWalker(transcript, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (!text.parentElement.closest('.messages p')) continue;
      for (const match of text.data.matchAll(pattern)) {
        const range = new Range();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        matches.push(range);
        highlights.add(range);
      }
    }
    if (!matches.length) {
      count.textContent = '未找到';
      return;
    }
    CSS.highlights.set('transcript-match', highlights);
    previous.disabled = next.disabled = matches.length < 2;
    move(0);
  }

  function close() {
    reset(true);
    open.focus({ preventScroll: true });
  }

  function reset(enabled) {
    node.hidden = !enabled;
    previous.disabled = next.disabled = true;
    if (bar.hidden) return;
    bar.hidden = true;
    input.value = '';
    find();
  }

  return { node, reset, follow, get following() { return following; } };
}
