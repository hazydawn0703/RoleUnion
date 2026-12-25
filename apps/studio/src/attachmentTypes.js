const types = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.htm': 'text/html',
};

export const attachmentAccept = Object.keys(types).join(',');

function expectedType(file) {
  return types[file.name.slice(file.name.lastIndexOf('.')).toLowerCase()];
}

export function documentFormat(file) {
  const type = expectedType(file);
  if (type === 'text/markdown') return 'Markdown';
  if (type === 'text/html') return 'HTML';
}

export function supportsAttachment(file) {
  const type = expectedType(file);
  if (!type) return false;
  if (file.type === type) return true;
  // Browsers may report a generic type for text documents, especially .md files.
  if (!type.startsWith('text/')) return false;
  return ['', 'text/plain', 'application/octet-stream'].includes(file.type)
    || (type === 'text/markdown' && file.type === 'text/x-markdown');
}
