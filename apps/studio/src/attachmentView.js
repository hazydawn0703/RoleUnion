import { muted } from './ui.js';

export const supportedFormats = '支持 PNG、JPG/JPEG、WebP 图片和 Markdown（.md、.markdown）、HTML（.html、.htm）文件。';
export const attachmentHelp = supportedFormats + '每段对话最多 5 个附件，每个最多 2 MiB。文档须为 UTF-8，每条消息的文档正文合计最多 6 万字符。';

export function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('附件读取失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
}

export function attachmentNote({ imageCount, documentCount, observations }) {
  const counts = [imageCount && imageCount + ' 张截图', documentCount && documentCount + ' 份文档'].filter(Boolean);
  if (counts.length) return muted([counts.join('、'), observations].filter(Boolean).join(' · '));
}
