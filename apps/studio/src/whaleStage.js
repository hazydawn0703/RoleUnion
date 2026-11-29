import { el, icon, iconLabel } from './ui.js';

const viewingTime = 1650;

export function createWhaleStage(projectName, removeFile) {
  const actor = el('div', { className: 'whale-actor', 'aria-hidden': 'true' },
    el('div', { className: 'whale-sprite' }));
  const track = el('div', { className: 'gallery-track' });
  const speech = el('p', { className: 'whale-speech', 'aria-live': 'polite' });
  const caption = el('span', { className: 'stage-caption', role: 'status' });
  const count = el('span', { className: 'frame-count' });
  const reel = el('div', { className: 'filmstrip', role: 'group', 'aria-label': '会话截图' });
  const scene = el('div', { className: 'gallery-room' }, track, actor,
    el('div', { className: 'wall-note' }, el('strong', {}, '小鲸'), speech), count);
  const node = el('section', { className: 'whale-stage', 'aria-label': '小鲸活动区' },
    el('header', { className: 'stage-heading' }, el('h1', {}, projectName), caption), scene, reel);
  let pictures = [];
  let selected;
  let timer;
  let state = {};

  function updatePose() {
    let pose = 'listening';
    if (state.failed) pose = 'retry';
    else if (state.submitted) pose = 'celebrating';
    else if (timer) pose = 'touring';
    else if (selected) pose = 'inspecting';
    else if (state.sending) pose = 'thinking';
    else if (state.composing) pose = 'writing';
    else if (state.ready) pose = 'presenting';
    else if (!state.reply) pose = 'welcoming';
    actor.dataset.pose = pose;
  }

  function stopTour() {
    clearTimeout(timer);
    timer = undefined;
  }

  function makePicture(file) {
    const url = URL.createObjectURL(file);
    const frame = el('figure', { className: 'gallery-frame' }, el('img', { src: url, alt: '截图：' + file.name }));
    const preview = el('button', { type: 'button', title: file.name, 'aria-label': file.name, onclick: () => {
      stopTour();
      selected = selected === file && !state.files.length ? undefined : file;
      paint();
    } }, el('img', { src: url, alt: '' }), el('span', {}, file.name));
    const remove = el('button', { type: 'button', className: 'remove-frame', 'aria-label': '移除 ' + file.name,
      onclick: () => removeFile(file) }, icon('x'));
    const tile = el('div', { className: 'film-tile' }, preview, remove);
    return { file, url, frame, preview, remove, tile };
  }

  function paint() {
    const index = pictures.findIndex(item => item.file === selected);
    const gallery = index >= 0;
    scene.dataset.mode = gallery ? 'gallery' : 'conversation';
    updatePose();
    const [symbol, label] = state.failed ? ['circle-alert', '等待重试'] : state.submitted ? ['circle-check', '反馈已提交']
      : timer ? ['scan-eye', '正在看图'] : state.sending ? ['ellipsis', '正在思考']
      : gallery ? ['images', '截图预览'] : state.ready ? ['list-checks', '等待确认'] : ['ear', '正在听'];
    if (caption.textContent !== label) caption.replaceChildren(...iconLabel(symbol, label));
    const line = state.failed ? '刚才没有发送成功，可以再试一次。'
      : gallery ? (timer ? '我在逐张查看截图…' : '正在查看截图')
      : state.sending ? '让我想一想…' : state.submitted ? '收到，你可以在这里查看处理结果。'
      : state.reply || '你在哪个页面遇到了问题？可以告诉我，也可以给我看截图。';
    if (speech.textContent !== line) speech.textContent = line;
    track.hidden = count.hidden = !gallery;
    reel.hidden = !pictures.length;
    if (gallery) count.textContent = (index + 1) + ' / ' + pictures.length;
    pictures.forEach((picture, i) => {
      picture.frame.dataset.position = i < index ? 'before' : i > index ? 'after' : 'current';
      picture.frame.setAttribute('aria-hidden', String(i !== index));
      picture.preview.setAttribute('aria-pressed', String(i === index));
      picture.remove.hidden = !state.files.includes(picture.file);
      picture.remove.disabled = state.sending;
    });
  }

  function advance() {
    timer = setTimeout(() => {
      const next = pictures[pictures.findIndex(item => item.file === selected) + 1];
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
    if (files.length !== pictures.length || files.some((file, i) => pictures[i].file !== file)) {
      const previous = pictures;
      pictures = files.map(file => previous.find(picture => picture.file === file) ?? makePicture(file));
      for (const picture of previous) if (!files.includes(picture.file)) URL.revokeObjectURL(picture.url);
      track.replaceChildren(...pictures.map(picture => picture.frame));
      reel.replaceChildren(...pictures.map(picture => picture.tile));
      if (!files.includes(selected)) selected = next.files[0];
      if (next.files.length && !state.files?.length) selected = next.files[0];
    }
    state = next;
    if (begin || next.failed || next.submitted || !pictures.length) stopTour();
    if (begin) {
      selected = next.files[0];
      if (selected) advance();
    } else if ((finished && !timer && !next.failed) || next.submitted) selected = undefined;
    paint();
  }

  function setComposing(composing) {
    if (state.composing === composing) return;
    state.composing = composing;
    updatePose();
  }

  function dispose() {
    stopTour();
    pictures.forEach(picture => URL.revokeObjectURL(picture.url));
  }
  return { node, update, setComposing, dispose };
}
