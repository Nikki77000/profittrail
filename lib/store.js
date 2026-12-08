// Small JSON files in ./data. Written to a temp file first, then renamed, so a crash never leaves half a file.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA_DIR = process.env.PT_DATA_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
mkdirSync(DATA_DIR, { recursive: true });

export function load(name, fallback) {
  try { return JSON.parse(readFileSync(join(DATA_DIR, name), 'utf8')); } catch { return structuredClone(fallback); }
}

export function save(name, value) {
  const file = join(DATA_DIR, name);
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
