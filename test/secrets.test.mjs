import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseEnvFile,
  planSecrets,
  populateEnvFile,
  SECRET_SPECS,
  validateSecretValue,
} from '../scripts/secrets-plan.mjs';
import { createFromTemplates } from '../scripts/setup.mjs';

const VALID_SHA256 = 'a'.repeat(64);
const VALID_LONG_TOKEN = 'b'.repeat(32);

test('parseEnvFile parses KEY=VALUE pairs, quotes, exports, and comments', () => {
  const parsed = parseEnvFile(`
# Comment
TELEGRAM_BOT_TOKEN="123:abc"
export TELEGRAM_WEBHOOK_SECRET='hook_secret-1'
RESEND_WEBHOOK_SECRET=whsec_test123
RECOVERY_TOKEN_SHA256=
`);
  assert.deepEqual(parsed, {
    TELEGRAM_BOT_TOKEN: '123:abc',
    TELEGRAM_WEBHOOK_SECRET: 'hook_secret-1',
    RESEND_WEBHOOK_SECRET: 'whsec_test123',
    RECOVERY_TOKEN_SHA256: '',
  });
});

test('parseEnvFile rejects unknown keys and malformed lines', () => {
  assert.throws(() => parseEnvFile('UNKNOWN_KEY=value'), /Unknown secret key/);
  assert.throws(() => parseEnvFile('NOT_A_PAIR'), /Invalid line 1/);
});

test('planSecrets skips blank entries by default and uploads valid secrets', () => {
  const plan = planSecrets({
    TELEGRAM_BOT_TOKEN: 'bot-token',
    TELEGRAM_WEBHOOK_SECRET: 'hook_secret-1',
    RESEND_API_KEY: 'resend-key',
    RESEND_WEBHOOK_SECRET: '',
    RECOVERY_TOKEN_SHA256: VALID_SHA256,
    HEALTHCHECK_PING_URL: 'https://hc-ping.com/example',
    LOCATION_INGEST_TOKEN: VALID_LONG_TOKEN,
    LOCATION_SHARE_SECRET: '',
  });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.skipped, ['RESEND_WEBHOOK_SECRET', 'LOCATION_SHARE_SECRET']);
  assert.deepEqual(Object.keys(plan.upload), [
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_WEBHOOK_SECRET',
    'RESEND_API_KEY',
    'RECOVERY_TOKEN_SHA256',
    'HEALTHCHECK_PING_URL',
    'LOCATION_INGEST_TOKEN',
  ]);
});

test('planSecrets enforces strict mode and --only filtering', () => {
  const strictPlan = planSecrets({ TELEGRAM_BOT_TOKEN: '' }, { strict: true, onlyKeys: ['TELEGRAM_BOT_TOKEN'] });
  assert.deepEqual(strictPlan.errors, ['TELEGRAM_BOT_TOKEN is empty']);

  const filtered = planSecrets({
    TELEGRAM_BOT_TOKEN: 'bot-token',
    RESEND_WEBHOOK_SECRET: 'whsec_abc',
  }, { onlyKeys: ['RESEND_WEBHOOK_SECRET'] });
  assert.deepEqual(filtered.upload, { RESEND_WEBHOOK_SECRET: 'whsec_abc' });
  assert.deepEqual(filtered.skipped, []);
});

test('validateSecretValue enforces per-secret format and placeholder checks', () => {
  assert.equal(SECRET_SPECS.length, 8);
  assert.match(String(validateSecretValue('RECOVERY_TOKEN_SHA256', 'short')), /64-character/);
  assert.match(String(validateSecretValue('HEALTHCHECK_PING_URL', 'http://example.com')), /HTTPS URL/);
  assert.match(String(validateSecretValue('TELEGRAM_WEBHOOK_SECRET', 'bad secret!')), /letters, digits/);
  assert.match(String(validateSecretValue('RESEND_WEBHOOK_SECRET', 'missing-prefix')), /whsec_/);
  assert.match(String(validateSecretValue('LOCATION_INGEST_TOKEN', 'too-short')), /at least 32/);
  assert.match(String(validateSecretValue('TELEGRAM_BOT_TOKEN', 'REPLACE_WITH_TOKEN')), /placeholder/);
  assert.equal(validateSecretValue('RECOVERY_TOKEN_SHA256', VALID_SHA256), null);
  assert.equal(validateSecretValue('HEALTHCHECK_PING_URL', 'https://hc-ping.com/abc'), null);
});

test('populateEnvFile fills only blank or missing keys and preserves comments and existing values', () => {
  const input = `# Header comment
TELEGRAM_BOT_TOKEN=manual-bot-token
TELEGRAM_WEBHOOK_SECRET=existing_hook
RECOVERY_TOKEN_SHA256=
`;
  const result = populateEnvFile(input, {
    RECOVERY_TOKEN_SHA256: () => VALID_SHA256,
    TELEGRAM_WEBHOOK_SECRET: () => 'new_hook',
    LOCATION_INGEST_TOKEN: () => VALID_LONG_TOKEN,
  });
  assert.deepEqual(result.updated, ['RECOVERY_TOKEN_SHA256', 'LOCATION_INGEST_TOKEN']);
  assert.deepEqual(result.preserved, ['TELEGRAM_WEBHOOK_SECRET']);
  assert.match(result.contents, /^# Header comment\nTELEGRAM_BOT_TOKEN=manual-bot-token\nTELEGRAM_WEBHOOK_SECRET=existing_hook\nRECOVERY_TOKEN_SHA256=a{64}\n\nLOCATION_INGEST_TOKEN=b{32}\n$/);
});

test('createFromTemplates creates missing untracked files with 0600 permissions without overwriting existing ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dms-setup-'));
  try {
    mkdirSync(join(dir, 'config'));
    writeFileSync(join(dir, 'config/release.example.yaml'), 'example-yaml\n');
    writeFileSync(join(dir, 'wrangler.example.jsonc'), '{"example":true}\n');
    writeFileSync(join(dir, 'config/secrets.example.env'), 'TELEGRAM_BOT_TOKEN=\n');
    writeFileSync(join(dir, 'config/release.yaml'), 'existing-yaml\n');

    const result = createFromTemplates(dir);
    assert.deepEqual(result.created, ['wrangler.jsonc', '.secrets.env']);
    assert.deepEqual(result.skipped, ['config/release.yaml']);
    assert.equal(readFileSync(join(dir, 'config/release.yaml'), 'utf8'), 'existing-yaml\n');
    assert.equal(readFileSync(join(dir, '.secrets.env'), 'utf8'), 'TELEGRAM_BOT_TOKEN=\n');
    assert.equal(statSync(join(dir, '.secrets.env')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'wrangler.jsonc')).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
