import { readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'yaml';
import { parseReleaseConfig } from '../src/config.ts';

const example = process.argv[2] === '--example';
if (process.argv.length > 3 || (process.argv[2] && !example)) {
  throw new Error('Usage: node scripts/build-release-config.mjs [--example]');
}
const path = example ? 'config/release.example.yaml' : 'config/release.yaml';
let source;
try { source = readFileSync(path, 'utf8'); }
catch { throw new Error(`${path} is missing; copy the example and fill in its required settings`); }
const config = parseReleaseConfig(parse(source, { uniqueKeys: true }));
writeFileSync('src/release-config.generated.ts', `// Generated from ${path}. Do not edit.\nexport default ${JSON.stringify(config)};\n`, { mode: 0o600 });
