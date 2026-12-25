import { documentFormat } from './attachmentTypes.js';
import { el, icon, iconLabel } from './ui.js';

const viewingTime = 1650;

export function createWhaleStage(projectName, removeFile) {
  const actor = el('div', { className: 'whale-actor', 'aria-hidden': 'true' },
    el('div', { className: 'whale-sprite' }));
  const track = el('div', { className: 'gallery-track' });
  const speech = el('p', { className: 'whale-speech', 'aria-live': 'polite' });
  const caption = el('span', { className: 'stage-caption', role: 'status' });
  const count = el('span', { className: 'frame-count' });
  const reel = el('div', { className: 'filmstrip', role: 'group', 'aria-label': '会话附件' });
  const scene = el('div', { className: 'gallery-room' }, track, actor,
    el('div', { className: 'wall-note' }, el('strong', {}, '小鲸'), speech), count);
  const title = el('h1', { title: projectName }, projectName);
  const heading = el('header', { className: 'stage-heading' }, title, caption);
  const node = el('section', { className: 'whale-stage', 'aria-label': '小鲸活动区' }, heading, scene, reel);
  let slides = [];
  let selected;
  let timer;
  let state = {};

  function stopTour() {
    clearTimeout(timer);
    timer = undefined;
  }

  function makeSlide(file) {
    const format = documentFormat(file);
    const url = format ? null : URL.createObjectURL(file);
    const frame = el('figure', { className: 'gallery-frame' },
      url ? el('img', { src: url, alt: '截图：' + file.name })
        : el('figcaption', { className: 'document-card' }, icon('file-text'),
          el('small', {}, format),
          el('strong', { title: file.name }, file.name)));
    const preview = el('button', { type: 'button', title: file.name, 'aria-label': file.name, onclick: () => {
      stopTour();
      selected = selected === file && !state.files.length ? undefined : file;
      paint();
    } }, url ? el('img', { src: url, alt: '' }) : icon('file-text'), el('span', {}, file.name));
    const remove = el('button', { type: 'button', className: 'remove-frame', 'aria-label': '移除 ' + file.name,
      onclick: () => removeFile(file) }, icon('x'));
    const tile = el('div', { className: 'film-tile' }, preview, remove);
    return { file, url, frame, preview, remove, tile };
  }

  function paint() {
    const index = slides.findIndex(item => item.file === selected);
    const gallery = index >= 0;
    const doc = gallery && documentFormat(selected);
    scene.dataset.mode = gallery ? 'gallery' : 'conversation';
    const parent = state.active || gallery ? heading : speech.parentElement;
    if (title.parentNode !== parent) parent.prepend(title);
    const [symbol, label] = state.failed ? ['circle-alert', '等待重试'] : state.submitted ? ['circle-check', '反馈已提交']
      : timer ? ['scan-eye', doc ? '正在读文档' : '正在看图'] : state.sending ? ['ellipsis', '正在思考']
      : doc ? ['file-text', '文档信息']
      : gallery ? ['images', '截图预览'] : state.ready ? ['list-checks', '等待确认'] : [null, ''];
    if (caption.textContent !== label) caption.replaceChildren(...(label ? iconLabel(symbol, label) : []));
    const line = state.failed ? '刚才没有发送成功，可以再试一次。'
      : doc ? (timer ? '我在阅读文档…' : '正在查看文档')
      : gallery ? (timer ? '我在逐张查看截图…' : '正在查看截图')
      : state.sending ? '让我想一想…' : state.submitted ? '收到，你可以在这里查看处理结果。'
      : state.reply || '你在哪个页面遇到了问题？';
    if (speech.textContent !== line) speech.textContent = line;
    track.hidden = count.hidden = !gallery;
    reel.hidden = !slides.length;
    if (gallery) count.textContent = (index + 1) + ' / ' + slides.length;
    slides.forEach((slide, i) => {
      slide.frame.dataset.position = i < index ? 'before' : i > index ? 'after' : 'current';
      slide.frame.setAttribute('aria-hidden', String(i !== index));
      slide.preview.setAttribute('aria-pressed', String(i === index));
      slide.remove.hidden = !state.files.includes(slide.file);
      slide.remove.disabled = state.sending;
    });
  }

  function advance() {
    timer = setTimeout(() => {
      const next = slides[slides.findIndex(item => item.file === selected) + 1];
      if (next) {
        selected = next.file;
        actor.getAnimations({ subtree: true }).forEach(animation => { animation.currentTime = 0; });
        advance();
      } else {
        stopTour();
        if (!state.sending) selected = undefined;
      }
      paint();
    }, viewingTime);
  }

  function update(next) {
    const begin = next.sending && !state.sending;
    const finished = !next.sending && state.sending;
    const files = [...next.sentFiles, ...next.files];
    if (files.length !== slides.length || files.some((file, i) => slides[i].file !== file)) {
      const previous = slides;
      slides = files.map(file => previous.find(slide => slide.file === file) ?? makeSlide(file));
      for (const slide of previous) if (slide.url && !files.includes(slide.file)) URL.revokeObjectURL(slide.url);
      track.replaceChildren(...slides.map(slide => slide.frame));
      reel.replaceChildren(...slides.map(slide => slide.tile));
      if (!files.includes(selected)) selected = next.files[0];
      if (next.files.length && !state.files?.length) selected = next.files[0];
    }
    state = next;
    if (begin || next.failed || next.submitted || !slides.length) stopTour();
    if (begin) {
      selected = next.files[0];
      if (selected) advance();
    } else if ((finished && !timer && !next.failed) || next.submitted) selected = undefined;
    paint();
  }

  function dispose() {
    stopTour();
    for (const slide of slides) if (slide.url) URL.revokeObjectURL(slide.url);
  }
  return { node, update, dispose };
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
