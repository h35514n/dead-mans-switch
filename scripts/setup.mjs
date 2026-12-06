import { chmodSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SETUP_TEMPLATES = [
  ['config/release.example.yaml', 'config/release.yaml'],
  ['wrangler.example.jsonc', 'wrangler.jsonc'],
  ['config/secrets.example.env', '.secrets.env'],
];

export function createFromTemplates(rootDir, templates = SETUP_TEMPLATES) {
  const created = [];
  const skipped = [];
  for (const [srcRel, destRel] of templates) {
    const src = join(rootDir, srcRel);
    const dest = join(rootDir, destRel);
    if (existsSync(dest)) {
      skipped.push(destRel);
      continue;
    }
    copyFileSync(src, dest);
    chmodSync(dest, 0o600);
    created.push(destRel);
  }
  return { created, skipped };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.length > 2) {
    throw new Error('Usage: node scripts/setup.mjs');
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { created, skipped } = createFromTemplates(root);
  if (created.length > 0) console.log(`Created (mode 600): ${created.join(', ')}`);
  if (skipped.length > 0) console.log(`Already exists (skipped): ${skipped.join(', ')}`);
}
