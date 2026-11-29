import { z } from 'zod';

const maxBytes = 2 * 1024 * 1024;
const signatures = {
  png: Buffer.from('89504e470d0a1a0a', 'hex'),
  jpeg: Buffer.from('ffd8ff', 'hex'),
  webp: Buffer.from('RIFF'),
};

const image = z.string().max(4 * Math.ceil(maxBytes / 3) + 32).refine(value => {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const [, type, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  const signature = signatures[type];
  return bytes.length <= maxBytes && bytes.toString('base64') === encoded
    && bytes.subarray(0, signature.length).equals(signature)
    && (type !== 'webp' || bytes.toString('ascii', 8, 12) === 'WEBP');
});

export const messageInput = z.object({
  message: z.string().trim().max(4000),
  images: z.array(image).max(5).default([]),
}).refine(input => input.message || input.images.length);
