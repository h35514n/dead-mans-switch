import { createHash, randomBytes } from 'node:crypto';

if (process.argv.length > 2) {
  throw new Error('Usage: node scripts/generate-tokens.mjs');
}

const token = () => randomBytes(32).toString('hex');
const recoveryToken = token();
const recoveryTokenSha256 = createHash('sha256').update(recoveryToken).digest('hex');

console.log('Save in your password manager (do not store in Cloudflare or Git):');
console.log(`  RECOVERY_TOKEN=${recoveryToken}`);
console.log('');
console.log('Worker secrets (`npx wrangler secret put NAME`):');
console.log(`  RECOVERY_TOKEN_SHA256=${recoveryTokenSha256}`);
console.log(`  TELEGRAM_WEBHOOK_SECRET=${token()}`);
console.log('');
console.log('Location secrets (required when location_link: true; also put LOCATION_INGEST_TOKEN in Overland):');
console.log(`  LOCATION_INGEST_TOKEN=${token()}`);
console.log(`  LOCATION_SHARE_SECRET=${token()}`);
