import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEnvFile, planSecrets, SECRET_SPECS, validateSecretValue } from '../scripts/secrets-plan.mjs';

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
