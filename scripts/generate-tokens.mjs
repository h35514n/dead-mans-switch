import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { populateEnvFile } from './secrets-plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const secretsFile = join(root, '.secrets.env');

const args = process.argv.slice(2);
const stdoutOnly = args.includes('--stdout');
if (args.some(arg => arg !== '--stdout')) {
  throw new Error('Usage: node scripts/generate-tokens.mjs [--stdout]');
}

const token = () => randomBytes(32).toString('hex');

if (!stdoutOnly && existsSync(secretsFile)) {
  let recoveryToken = null;
  const result = populateEnvFile(readFileSync(secretsFile, 'utf8'), {
    RECOVERY_TOKEN_SHA256: () => {
      recoveryToken = token();
      return createHash('sha256').update(recoveryToken).digest('hex');
    },
    TELEGRAM_WEBHOOK_SECRET: token,
    LOCATION_INGEST_TOKEN: token,
    LOCATION_SHARE_SECRET: token,
  });

  if (result.updated.length > 0) {
    writeFileSync(secretsFile, result.contents, { mode: 0o600 });
    chmodSync(secretsFile, 0o600);
    console.log(`Populated blank keys in .secrets.env: ${result.updated.join(', ')}`);
  } else {
    console.log('No blank generated keys in .secrets.env to populate.');
  }
  if (result.preserved.length > 0) {
    console.log(`Kept existing values in .secrets.env: ${result.preserved.join(', ')}`);
  }
  if (recoveryToken) {
    console.log('');
    console.log('Save in your password manager (NOT written to .secrets.env, Cloudflare, or Git):');
    console.log(`  RECOVERY_TOKEN=${recoveryToken}`);
  }
} else {
  const recoveryToken = token();
  const recoveryTokenSha256 = createHash('sha256').update(recoveryToken).digest('hex');

  console.log('Save in your password manager (do not store in Cloudflare or Git):');
  console.log(`  RECOVERY_TOKEN=${recoveryToken}`);
  console.log('');
  console.log('Worker secrets (`npx wrangler secret put NAME` or `.secrets.env`):');
  console.log(`  RECOVERY_TOKEN_SHA256=${recoveryTokenSha256}`);
  console.log(`  TELEGRAM_WEBHOOK_SECRET=${token()}`);
  console.log('');
  console.log('Location secrets (required when location_link: true; also put LOCATION_INGEST_TOKEN in Overland):');
  console.log(`  LOCATION_INGEST_TOKEN=${token()}`);
  console.log(`  LOCATION_SHARE_SECRET=${token()}`);
}
