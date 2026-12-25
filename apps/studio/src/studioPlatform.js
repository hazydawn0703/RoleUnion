export const studioPath = '/apps/studio';
export const workspacePath = '/workspace';
export const basePath = location.pathname.startsWith(workspacePath + '/') ? workspacePath : studioPath;
export const apiBase = basePath + '/api';
export function icon(name) {
  const node = document.createElement('i');
  node.className = 'ui-icon icon-' + name;
  node.setAttribute('aria-hidden', 'true');
  return node;
}
