import { openManager } from './pm.js';
import { el, heading, iconLabel, render } from './ui.js';

openManager().catch(error => {
  render(heading('暂时无法打开', error.message), el('a', { href: location.pathname }, iconLabel('rotate-cw', '重新加载')));
});
