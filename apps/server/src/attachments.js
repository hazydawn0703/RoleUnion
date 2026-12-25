import { isUtf8 } from 'node:buffer';
import { compile } from 'html-to-text';
import { z } from 'zod';
import { requireThat } from './http.js';

const maxBytes = 2 * 1024 * 1024;
const maxEncoded = 4 * Math.ceil(maxBytes / 3);
const signatures = {
  png: Buffer.from('89504e470d0a1a0a', 'hex'),
  jpeg: Buffer.from('ffd8ff', 'hex'),
  webp: Buffer.from('RIFF'),
};

function decode(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length <= maxBytes && bytes.toString('base64') === encoded ? bytes : null;
}

const image = z.string().max(maxEncoded + 32).refine(value => {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const [, type, encoded] = match;
  const bytes = decode(encoded);
  const signature = signatures[type];
  return bytes && bytes.subarray(0, signature.length).equals(signature)
    && (type !== 'webp' || bytes.toString('ascii', 8, 12) === 'WEBP');
});

const document = z.object({
  name: z.string().max(255).regex(/^[^/\\\p{Cc}]*\.(?:md|markdown|html?)$/iu),
  base64: z.string().min(1).max(maxEncoded),
});

export const messageInput = z.object({
  message: z.string().trim().max(4000),
  images: z.array(image).max(5).default([]),
  documents: z.array(document).max(5).default([]),
}).refine(input => input.message || input.images.length || input.documents.length);

const htmlText = compile({
  wordwrap: false,
  limits: { maxDepth: 128 },
  selectors: [
    ...['head', 'script', 'style', 'template', 'noscript', 'iframe', 'img', '[hidden]'].map(selector => ({ selector, format: 'skip' })),
    ...['button', 'th', 'td', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(selector => ({
      selector, format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 },
    })),
    { selector: 'a', format: 'inline' },
  ],
});

export function readDocuments(documents) {
  let length = 0;
  return documents.map(({ name, base64 }) => {
    const bytes = decode(base64);
    requireThat(bytes, 422, '文档格式有误或超过 2 MiB。');
    requireThat(isUtf8(bytes), 422, '请将“' + name + '”保存为 UTF-8 编码后再上传。');
    let text = bytes.toString('utf8');
    requireThat(!/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text), 422, '请上传纯文本的 Markdown 或 HTML 文档。');
    if (/\.html?$/i.test(name)) text = htmlText(text);
    text = text.trim();
    requireThat(text, 422, '“' + name + '”中没有可读取的正文。');
    length += text.length;
    requireThat(length <= 60_000, 422, '每条消息的文档正文合计最多 6 万字符，请拆分后发送。');
    return { name, text };
  });
}
