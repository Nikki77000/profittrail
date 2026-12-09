// Encrypts each user's broker and Telegram secrets before they go into the database (AES-256-GCM).
// The key comes from PT_SECRET_KEY (any long random string; Render generates one). Without it, secrets cannot be saved.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const key = () => {
  const k = process.env.PT_SECRET_KEY;
  if (!k || k.length < 16) throw new Error('The server is missing PT_SECRET_KEY, so broker details cannot be stored safely.');
  return createHash('sha256').update(k).digest();
};

export function seal(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export function open(text) {
  if (!text) return {};
  const buf = Buffer.from(text, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
}
