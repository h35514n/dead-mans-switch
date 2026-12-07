import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { arm, checkin, createWorker, formatDisplayTime, tick } from '../src/index.ts';
import { renderEmailMarkdown } from '../src/markdown.ts';
import { dueActions, LEGACY_TIMING } from '../src/policy.ts';
import type { Env } from '../src/config.ts';
import { parseReleaseConfig, releaseDeliveries, validateConfiguration } from '../src/config.ts';

const PROMPT_AFTER = 48 * 3600;
const REMIND_AFTER = 60 * 3600;
const RELEASE_AFTER = 72 * 3600;
const exampleYaml = parseYaml(readFileSync(new URL('../config/release.example.yaml', import.meta.url), 'utf8'));

function sentTo(message: { body?: Record<string, unknown> }, address: string): boolean {
  const to = (message.body?.to as string[] | undefined)?.[0];
  return to === address || to?.endsWith(`<${address}>`) === true;
}

class FakeStatement {
  private statement: ReturnType<DatabaseSync['prepare']>;
  private values: unknown[];
  constructor(statement: ReturnType<DatabaseSync['prepare']>, values: unknown[] = []) {
    this.statement = statement;
    this.values = values;
  }
  bind(...values: unknown[]) { return new FakeStatement(this.statement, values); }
  run() { const result = this.statement.run(...this.values as []); return Promise.resolve({ meta: { changes: result.changes } }); }
  first<T>() { return Promise.resolve((this.statement.get(...this.values as []) as T | undefined) ?? null); }
  all<T>() { return Promise.resolve({ results: this.statement.all(...this.values as []) as T[] }); }
}
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const env = {
    DB: {
      prepare: (sql: string) => new FakeStatement(db.prepare(sql)),
      batch: async (statements: FakeStatement[]) => {
        db.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    TELEGRAM_BOT_TOKEN: 'bot-test', TELEGRAM_WEBHOOK_SECRET: 'webhook-test',
    RESEND_API_KEY: 'resend-test', RESEND_WEBHOOK_SECRET: `whsec_${Buffer.from('secret').toString('base64')}`,
    RECOVERY_TOKEN_SHA256: 'a'.repeat(64), HEALTHCHECK_PING_URL: 'https://health.example.com/ping',
    LOCATION_INGEST_TOKEN: 'i'.repeat(64), LOCATION_SHARE_SECRET: 's'.repeat(64),
  } as unknown as Env;
  const config = parseReleaseConfig({ ...structuredClone(exampleYaml), arming_enabled: true });
  config.recipients[0].message = 'Read the first archive.';
  config.recipients[1].message = 'Read the second archive.';
  const worker = createWorker(config);
  const sent: Array<{ url: string; body?: Record<string, unknown>; key?: string }> = [];
  let failRecipient = '';
  let failTelegram = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    const key = new Headers(init?.headers).get('Idempotency-Key') ?? undefined;
    sent.push({ url, body, key });
    if (url.includes('telegram.org') && failTelegram) return Response.json({ ok: false }, { status: 503 });
    if (url.includes('resend.com') && sentTo({ body }, failRecipient)) return Response.json({ error: 'temporary' }, { status: 503 });
    if (url.includes('resend.com')) return Response.json({ id: `email-${sent.length}` });
    if (url.includes('telegram.org')) return Response.json({ ok: true });
    return new Response('ok');
  };
  return {
    db, env, config, worker, sent,
    setFailRecipient: (value: string) => { failRecipient = value; },
    setFailTelegram: (value: boolean) => { failTelegram = value; },
    restore: () => { globalThis.fetch = originalFetch; db.close(); },
  };
}

async function sendCommand(f: ReturnType<typeof fixture>, command: string, updateId: number): Promise<string> {
  const request = new Request('https://switch.example.com/telegram/webhook', {
    method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-test' },
    body: JSON.stringify({ update_id: updateId, message: { from: { id: 123 }, chat: { id: 123 }, text: command } }),
  });
  assert.equal((await f.worker.fetch(request, f.env)).status, 200);
  return String(f.sent.at(-1)?.body?.text);
}

test('timing boundaries are exact', () => {
  const state = { status: 'armed' as const, cycle_id: 'x', last_checkin_at: 100,
    prompt_sent_at: null, reminder_sent_at: null, reminder_email_sent_at: null, release_started_at: null };
  assert.deepEqual(dueActions(state, 100 + PROMPT_AFTER - 1, LEGACY_TIMING), { prompt: false, reminder: false, reminderEmail: false, release: false });
  assert.equal(dueActions(state, 100 + PROMPT_AFTER, LEGACY_TIMING).prompt, true);
  assert.equal(dueActions(state, 100 + REMIND_AFTER, LEGACY_TIMING).reminderEmail, true);
  assert.deepEqual(dueActions(state, 100 + RELEASE_AFTER, LEGACY_TIMING), { prompt: false, reminder: false, reminderEmail: false, release: true });
});

test('timing changes start with the next check-in', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.config.schedule = { promptAfterHours: 2, reminderAfterHours: 3, releaseAfterHours: 4 };
    await tick(f.env, 100 + 4 * 3600, f.config);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'armed');
    assert.equal(f.sent.filter(x => x.url.includes('resend.com')).length, 0);
    assert.equal(await checkin(f.env, 100 + 5 * 3600, f.config), true);
    await tick(f.env, 100 + 7 * 3600, f.config);
    const prompt = f.sent.find(x => x.url.includes('telegram.org') &&
      String(x.body?.text).startsWith('Please check in.'));
    assert.equal(prompt?.body?.text, 'Please check in. Your deadline is 2 hours away.');
    await tick(f.env, 100 + 9 * 3600, f.config);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'released');
  } finally { f.restore(); }
});

test('an armed cycle without a timing snapshot keeps the old deadlines', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.db.exec('UPDATE switch_state SET policy_json = NULL');
    f.config.schedule = { promptAfterHours: 2, reminderAfterHours: 3, releaseAfterHours: 4 };
    await tick(f.env, 100 + 4 * 3600, f.config);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'armed');
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'released');
  } finally { f.restore(); }
});

test('Eastern Time format follows daylight saving changes', () => {
  const config = parseReleaseConfig({ ...structuredClone(exampleYaml), arming_enabled: true });
  assert.equal(formatDisplayTime(Date.parse('2026-12-03T12:44:00Z') / 1000, config), 'Thu 12/03 07:44am ET');
  assert.equal(formatDisplayTime(Date.parse('2026-07-03T11:44:00Z') / 1000, config), 'Fri 07/03 07:44am ET');
});

test('/status reports full check-in and location times in Eastern Time', async () => {
  const f = fixture();
  try {
    await arm(f.env, Date.parse('2026-12-03T12:44:00Z') / 1000, f.config);
    assert.equal(await sendCommand(f, '/status', 99),
      'Status: Armed\nDelivery jobs needing attention: 0\nLast check-in:  Thu 12/03 07:44am ET\nNext check-in: Sat 12/05 07:44am ET');
    f.db.prepare('UPDATE switch_state SET last_checkin_at = ?, location_fix_at_ms = ?')
      .run(Date.parse('2026-07-03T11:44:00Z') / 1000, Date.parse('2026-07-03T11:44:00Z'));
    assert.equal(await sendCommand(f, '/status', 103),
      'Status: Armed\nDelivery jobs needing attention: 0\nLast location:   Fri 07/03 07:44am ET\nLast check-in:  Fri 07/03 07:44am ET\nNext check-in: Sun 07/05 07:44am ET');
  } finally { f.restore(); }
});

test('/status shows unarmed and released states with delivery problems', async () => {
  const f = fixture();
  try {
    assert.equal(await sendCommand(f, '/status', 100), 'Status: Unarmed\nDelivery jobs needing attention: 0');
    f.db.exec("UPDATE switch_state SET status = 'released'");
    f.db.exec("INSERT INTO outbox (cycle_id, recipient, payload, idempotency_key, status, next_attempt_at) VALUES ('cycle', 'one@example.com', 'text', 'key', 'failed', 0)");
    assert.equal(await sendCommand(f, '/status', 101), 'Status: Released\nDelivery jobs needing attention: 1');
  } finally { f.restore(); }
});

test('fallback help lists each command on its own line', async () => {
  const f = fixture();
  try {
    assert.equal(await sendCommand(f, '/unknown', 102),
      'Commands:\n/checkin\n/status\n/arm\n/testrelease\n/revokelocation\n/retry ID [new-email]');
  } finally { f.restore(); }
});

test('/testrelease sends each recipient their own content without releasing', async () => {
  const f = fixture();
  try {
    f.config.recipients[0].message = 'First line.\nSee [new archive](https://example.com/new-archive).';
    assert.equal(await sendCommand(f, '/testrelease', 104),
      'Test emails accepted by Resend. Ask each recipient to confirm receipt.');
    const emails = f.sent.filter(x => x.url.includes('resend.com'));
    assert.equal(emails.length, 2);
    for (const [index, message] of emails.entries()) {
      assert.deepEqual(message.body?.to, [index === 0
        ? 'Recipient One <one@example.com>' : 'Recipient Two <two@example.com>']);
      assert.equal(message.body?.from, index === 0
        ? 'Sender One <switch@example.com>' : 'Sender Two <switch@example.com>');
      assert.equal(message.body?.subject, 'Dead man’s switch delivery test');
      assert.equal(message.body?.text,
        index === 0
          ? '[This is a test. No release has occurred.]\n\nFirst line.\nSee new archive (https://example.com/new-archive).\n\nLast heard from: unknown\n\nPlease confirm you received this email.'
          : '[This is a test. No release has occurred.]\n\nRead the second archive.\n\nLast heard from: unknown\nLast known whereabouts:\nhttps://example.com/whereabouts/preview\n\nPlease confirm you received this email.');
      const html = String(message.body?.html);
      if (index === 0) {
        assert.match(html, /First line\.<br>See <a href="https:\/\/example\.com\/new-archive" rel="noreferrer noopener">new archive<\/a>\./);
        assert.match(html, /<p>Last heard from: unknown<\/p>/);
      } else {
        assert.match(html, /<p>Last heard from: unknown<br>Last known whereabouts:<br><a href="https:\/\/example\.com\/whereabouts\/preview" rel="noreferrer noopener">https:\/\/example\.com\/whereabouts\/preview<\/a><\/p>/);
      }
    }
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'unarmed');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 0);
  } finally { f.restore(); }
});

test('/testrelease includes elapsed check-in age when armed', async () => {
  const f = fixture();
  try {
    const now = Math.floor(Date.now() / 1000);
    await arm(f.env, now - 28 * 3600 - 30, f.config);
    assert.equal(await sendCommand(f, '/testrelease', 109),
      'Test emails accepted by Resend. Ask each recipient to confirm receipt.');
    const locationEmail = f.sent.find(x => x.url.includes('resend.com') && sentTo(x, 'two@example.com'));
    assert.equal(locationEmail?.body?.text,
      '[This is a test. No release has occurred.]\n\nRead the second archive.\n\nLast heard from: 28 hours ago\nLast known whereabouts:\nhttps://example.com/whereabouts/preview\n\nPlease confirm you received this email.');
    assert.match(String(locationEmail?.body?.html),
      /<p>Last heard from: 28 hours ago<br>Last known whereabouts:<br><a href="https:\/\/example\.com\/whereabouts\/preview" rel="noreferrer noopener">https:\/\/example\.com\/whereabouts\/preview<\/a><\/p>/);

    f.db.prepare('UPDATE switch_state SET last_checkin_at = ?').run(Math.floor(Date.now() / 1000) - 65);
    assert.equal(await sendCommand(f, '/testrelease', 110),
      'Test emails accepted by Resend. Ask each recipient to confirm receipt.');
    const oneMinuteEmail = f.sent.filter(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com')).at(-1);
    assert.match(String(oneMinuteEmail?.body?.text), /\n\nLast heard from: 1 minute ago\n\n/);

    f.db.prepare('UPDATE switch_state SET last_checkin_at = ?').run(Math.floor(Date.now() / 1000) - 3605);
    assert.equal(await sendCommand(f, '/testrelease', 111),
      'Test emails accepted by Resend. Ask each recipient to confirm receipt.');
    const oneHourEmail = f.sent.filter(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com')).at(-1);
    assert.match(String(oneHourEmail?.body?.text), /\n\nLast heard from: 1 hour ago\n\n/);
  } finally { f.restore(); }
});

test('/testrelease uses a safe preview when location secrets are not set', async () => {
  const f = fixture();
  try {
    f.env.LOCATION_SHARE_SECRET = undefined;
    f.env.LOCATION_INGEST_TOKEN = undefined;
    assert.equal(await sendCommand(f, '/testrelease', 108),
      'Test emails accepted by Resend. Ask each recipient to confirm receipt.');
    const locationEmail = f.sent.find(x => x.url.includes('resend.com') && sentTo(x, 'two@example.com'));
    assert.match(String(locationEmail?.body?.text), /whereabouts\/preview/);
    assert.equal(f.db.prepare('SELECT status FROM telegram_updates WHERE update_id = 108').get()?.status, 'completed');
  } finally { f.restore(); }
});

test('recovery token opens a short-lived view of the latest location before release', async () => {
  const f = fixture();
  try {
    const token = 'preview-recovery-token';
    f.env.RECOVERY_TOKEN_SHA256 = createHash('sha256').update(token).digest('hex');
    const now = Date.now() - 60000;
    await uploadLocation(f, [overlandPoint(-70, 40, now)]);
    const formUrl = 'https://switch.example.com/whereabouts/preview';
    const landing = await f.worker.fetch(new Request(formUrl), f.env);
    assert.equal(landing.status, 200);
    assert.doesNotMatch(await landing.text(), /40, -70/);
    const invalid = await f.worker.fetch(new Request(formUrl, {
      method: 'POST', body: new URLSearchParams({ token: 'wrong' }),
    }), f.env);
    assert.doesNotMatch(await invalid.text(), /40, -70/);
    const authenticated = await f.worker.fetch(new Request(formUrl, {
      method: 'POST', body: new URLSearchParams({ token }),
    }), f.env);
    assert.equal(authenticated.status, 303);
    const link = new URL(String(authenticated.headers.get('Location')), formUrl).toString();
    const first = await f.worker.fetch(new Request(link), f.env);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    const previewHtml = await first.text();
    assert.match(previewHtml, /p\{margin:0;line-height:1\.5\}/);
    assert.match(previewHtml, /40, -70/);
    assert.match(previewHtml, new RegExp(`Last fix: ${formatDisplayTime(Math.floor(now / 1000), f.config)}`));
    assert.doesNotMatch(previewHtml, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    await uploadLocation(f, [overlandPoint(-71, 41, now + 1000)]);
    assert.match(await (await f.worker.fetch(new Request(link), f.env)).text(), /41, -71/);
    const expired = Math.floor(Date.now() / 1000) - 1;
    const signature = createHmac('sha256', 's'.repeat(64))
      .update(`whereabouts:preview:${expired}`).digest('hex');
    assert.equal((await f.worker.fetch(new Request(`${formUrl}/${expired}/${signature}`), f.env)).status, 404);
  } finally { f.restore(); }
});

test('named email settings appear in the To and From headers', async () => {
  const f = fixture();
  try {
    f.config.fromEmail = 'sender@example.com';
    f.config.owner.toName = 'Owner';
    f.config.owner.toEmail = 'owner@example.com';
    f.config.owner.reminderFromName = 'Sender';
    f.config.recipients = [{ fromName: 'Custom Sender', toName: 'Recipient',
      toEmail: 'recipient@example.com', releaseSubject: 'Recipient instructions',
      message: 'Read the [archive](https://example.com/archive).' }];
    validateConfiguration(f.env, f.config);
    assert.deepEqual(releaseDeliveries(f.config).map(x => x.recipient), ['recipient@example.com']);
    await sendCommand(f, '/testrelease', 105);
    const testEmail = f.sent.find(x => x.url.includes('resend.com'));
    assert.equal(testEmail?.body?.from, 'Custom Sender <sender@example.com>');
    assert.deepEqual(testEmail?.body?.to, ['Recipient <recipient@example.com>']);
    await arm(f.env, 100, f.config);
    await tick(f.env, 100 + REMIND_AFTER, f.config);
    const reminder = f.sent.filter(x => x.url.includes('resend.com')).at(-1);
    assert.deepEqual(reminder?.body?.to, ['Owner <owner@example.com>']);
    assert.equal(reminder?.body?.from, 'Sender <sender@example.com>');
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    const release = f.sent.filter(x => x.url.includes('resend.com')).at(-1);
    assert.deepEqual(release?.body?.to, ['Recipient <recipient@example.com>']);
    assert.equal(f.db.prepare('SELECT recipient FROM outbox').get()?.recipient, 'recipient@example.com');
    assert.equal(f.db.prepare('SELECT to_name FROM outbox').get()?.to_name, 'Recipient');
  } finally { f.restore(); }
});

test('release configuration rejects duplicate and invalid addresses', () => {
  const base = structuredClone(exampleYaml);
  const entry = base.recipient_emails[0];
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [entry, { ...entry, to_email: 'ONE@EXAMPLE.COM' }] }), /unique/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, to_email: 'Recipient <not-an-address>' }] }), /bare email address/);
});

test('YAML release configuration accepts multiline markdown bodies and rejects bad fields', () => {
  const example = parseReleaseConfig(exampleYaml);
  assert.deepEqual(example.recipients.map(x => x.toEmail), ['one@example.com', 'two@example.com']);
  const base = structuredClone(exampleYaml);
  const entry = { ...base.recipient_emails[0], body: 'First line.\nSecond line with [link](https://instructions.com).' };
  assert.equal(parseReleaseConfig({ ...base, recipient_emails: [entry] }).recipients[0].message,
    'First line.\nSecond line with [link](https://instructions.com).');
  assert.equal(parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, body: 'Email [us](mailto:help@example.com).' }] })
    .recipients[0].message, 'Email [us](mailto:help@example.com).');
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, body: '' }] }), /body is required/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, body: 'Bad [link](javascript:alert(1)).' }] }), /unsupported link URL/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, body: 'Relative [link](instructions.com).' }] }), /unsupported link URL/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, body: 'Bad ![img](data:text/plain,hi).' }] }), /unsupported image URL/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, subject: '' }] }), /subject is required/);
  assert.throws(() => parseReleaseConfig({ ...base, copy: { ...base.copy, release_subject: 'Old setting' } }), /unknown field/);
  assert.throws(() => parseReleaseConfig({ ...base, recipients: [entry] }), /unknown field/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, from_name: 'Bad\nName' }] }), /invalid characters/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, to_name: 'Last, First' }] }), /invalid characters/);
  assert.equal(parseReleaseConfig({ ...base, owner: { ...base.owner, telegram_id: 123 } }).owner.telegramId, '123');
  assert.throws(() => parseReleaseConfig({ ...base, owner: { ...base.owner, telegram_id: 0 } }), /positive numeric ID/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, link_url: 'https://example.com' }] }), /unknown field/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, link_label: 'Archive:' }] }), /only allowed when location_link is true/);
  assert.throws(() => parseReleaseConfig({ ...base, copy: { ...base.copy, link_label: 'Shared:' } }), /unknown field/);
  const locationEntry = { ...entry, location_link: true, link_label: 'Last known whereabouts:' };
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, location_link: true }] }), /link_label is required/);
  assert.throws(() => parseReleaseConfig({ ...base, recipient_emails: [{ ...entry, location_link: true, link_label: '' }] }), /link_label is required/);
  assert.throws(() => parseReleaseConfig({ ...base, location_base_url: undefined,
    recipient_emails: [locationEntry] }), /location_base_url is required/);
  assert.throws(() => parseReleaseConfig({ ...base, location_base_url: 'https://switch.example.com/path',
    recipient_emails: [locationEntry] }), /HTTPS origin/);
  assert.equal(parseReleaseConfig({ ...base, location_base_url: 'https://switch.example.com',
    recipient_emails: [locationEntry] }).recipients[0].locationLink, true);
  assert.deepEqual(example.schedule, { promptAfterHours: 48, reminderAfterHours: 60, releaseAfterHours: 72 });
  assert.throws(() => parseReleaseConfig({ ...base, schedule: { ...base.schedule, reminder_delay_hours: 0 } }), /positive whole number/);
  assert.throws(() => parseReleaseConfig({ ...base, schedule: { prompt_after_hours: 48, reminder_after_hours: 60, release_after_hours: 72 } }), /unknown field/);
  assert.throws(() => parseReleaseConfig({ ...base, copy: { ...base.copy, test_notice: 'Normal release' } }), /identify a test/);
  assert.throws(() => parseYaml('recipient_emails: []\nrecipient_emails: []\n', { uniqueKeys: true }), /unique/);
});

test('an omitted location link omits the location URL while still appending last heard from', async () => {
  const base = structuredClone(exampleYaml);
  const recipient = base.recipient_emails[0];
  const config = parseReleaseConfig({ ...base, recipient_emails: [recipient] });
  assert.equal(releaseDeliveries(config)[0].payload, recipient.body);
  assert.equal(releaseDeliveries(config, undefined, '28 hours ago')[0].payload,
    `${recipient.body}\n\nLast heard from: 28 hours ago`);
  const f = fixture();
  try {
    await sendCommand(f, '/testrelease', 107);
    const email = f.sent.find(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com'));
    assert.equal(email?.body?.text,
      '[This is a test. No release has occurred.]\n\nRead the first archive.\n\nLast heard from: unknown\n\nPlease confirm you received this email.');
    assert.match(String(email?.body?.html), /<p>Read the first archive\.<\/p>\n<p>Last heard from: unknown<\/p>/);
  } finally { f.restore(); }
});

test('check-in resets the clock and prevents old-cycle release', async () => {
  const f = fixture();
  try {
    assert.match(await arm(f.env, 100, f.config), /armed/);
    await tick(f.env, 100 + PROMPT_AFTER, f.config);
    assert.equal(f.sent.filter(x => x.url.includes('sendMessage')).length, 1);
    assert.equal(await checkin(f.env, 100 + RELEASE_AFTER - 1, f.config), true);
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'armed');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 0);
  } finally { f.restore(); }
});

test('60-hour reminder uses Telegram and owner email once', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    await tick(f.env, 100 + REMIND_AFTER, f.config);
    await tick(f.env, 100 + REMIND_AFTER + 900, f.config);
    assert.equal(f.sent.filter(x => x.url.includes('sendMessage')).length, 1);
    const reminders = f.sent.filter(x => x.url.includes('resend.com'));
    assert.equal(reminders.length, 1);
    assert.deepEqual(reminders[0].body?.to, ['Owner <owner@example.com>']);
    assert.equal(reminders[0].body?.subject, f.config.copy.ownerReminderSubject);
    assert.equal(reminders[0].body?.text,
      'Please check in through Telegram or your recovery check-in page. Your deadline is 12 hours away.');
  } finally { f.restore(); }
});

test('owner email still sends when Telegram reminder fails', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.setFailTelegram(true);
    await assert.rejects(tick(f.env, 100 + REMIND_AFTER, f.config), /Reminder delivery failed/);
    assert.equal(f.sent.filter(x => x.url.includes('resend.com')).length, 1);
    f.setFailTelegram(false);
    await tick(f.env, 100 + REMIND_AFTER + 900, f.config);
    assert.equal(f.sent.filter(x => x.url.includes('resend.com')).length, 1);
  } finally { f.restore(); }
});

test('late scheduled check releases once to each recipient', async () => {
  const f = fixture();
  try {
    f.config.recipients[0].message = 'Please check the [archive](https://dropbox.com/archive).';
    await arm(f.env, 100, f.config);
    await Promise.all([tick(f.env, 100 + RELEASE_AFTER + 500, f.config), tick(f.env, 100 + RELEASE_AFTER + 500, f.config)]);
    assert.equal(f.db.prepare('SELECT status FROM switch_state').get()?.status, 'released');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 2);
    const sends = f.sent.filter(x => x.url.includes('resend.com'));
    assert.equal(sends.length, 2);
    assert.deepEqual(sends.map(x => [x.body?.to, x.body?.from, x.body?.subject]), [
      [['Recipient One <one@example.com>'], 'Sender One <switch@example.com>', 'Important instructions'],
      [['Recipient Two <two@example.com>'], 'Sender Two <switch@example.com>', 'Instructions for recipient two'],
    ]);
    assert.equal(sends[0].body?.text, 'Please check the archive (https://dropbox.com/archive).\n\nLast heard from: 72 hours ago');
    assert.match(String(sends[0].body?.html),
      /<p>Please check the <a href="https:\/\/dropbox\.com\/archive" rel="noreferrer noopener">archive<\/a>\.<\/p>\n<p>Last heard from: 72 hours ago<\/p>/);
    assert.match(String(sends[1].body?.text),
      /^Read the second archive\.\n\nLast heard from: 72 hours ago\nLast known whereabouts:\nhttps:\/\/example\.com\/whereabouts\/[0-9a-f-]{36}\/[0-9a-f]{64}$/);
    assert.match(String(sends[1].body?.html),
      /<p>Last heard from: 72 hours ago<br>Last known whereabouts:<br><a href="https:\/\/example\.com\/whereabouts\/[0-9a-f-]{36}\/[0-9a-f]{64}" rel="noreferrer noopener">https:\/\/example\.com\/whereabouts\/[0-9a-f-]{36}\/[0-9a-f]{64}<\/a><\/p>/);
    assert.equal(await checkin(f.env, 100 + RELEASE_AFTER + 501, f.config), false);
  } finally { f.restore(); }
});

function overlandPoint(lon: number, lat: number, time: number, accuracy = 25) {
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { timestamp: new Date(time).toISOString(), horizontal_accuracy: accuracy } };
}

async function uploadLocation(f: ReturnType<typeof fixture>, locations: unknown[], current?: unknown, token = 'i'.repeat(64)) {
  return f.worker.fetch(new Request('https://switch.example.com/location/ingest', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locations, ...(current === undefined ? {} : { current }) }),
  }), f.env);
}

test('Overland ingestion accepts the newest valid fix and rejects unauthorized uploads', async () => {
  const f = fixture();
  try {
    const now = Date.now() - 10000;
    assert.equal((await uploadLocation(f, [overlandPoint(-70, 40, now)], undefined, 'bad')).status, 401);
    assert.equal((await uploadLocation(f, [overlandPoint(-70, 40, now - 1000),
      overlandPoint(-71, 41, now - 500)], overlandPoint(-72, 42, now))).status, 200);
    assert.equal((await uploadLocation(f, [overlandPoint(-73, 43, now - 2000)])).status, 200);
    const row = f.db.prepare('SELECT location_lon, location_lat, location_accuracy, location_fix_at_ms, location_received_at_ms FROM switch_state').get();
    assert.equal(row?.location_lon, -72);
    assert.equal(row?.location_lat, 42);
    assert.equal(row?.location_accuracy, 25);
    assert.equal(row?.location_fix_at_ms, now);
    assert.ok(Number(row?.location_received_at_ms) >= now);
    assert.equal((await uploadLocation(f, [overlandPoint(200, 40, now + 1000)])).status, 400);
  } finally { f.restore(); }
});

test('location history keeps offline batches from three hours before the last check-in', async () => {
  const f = fixture();
  try {
    const now = Math.floor(Date.now() / 1000);
    const previousCheckin = now - 5 * 3600;
    await arm(f.env, previousCheckin, f.config);
    const beforeWindow = (previousCheckin - 3 * 3600) * 1000 - 1000;
    const windowStart = (previousCheckin - 3 * 3600) * 1000;
    const recent = (now - 2 * 3600) * 1000;
    const newest = (now - 60) * 1000;
    const batch = [
      overlandPoint(-73, 43, newest),
      overlandPoint(-71, 41, windowStart),
      overlandPoint(-70, 40, beforeWindow),
      overlandPoint(-72, 42, recent),
    ];
    assert.deepEqual(await (await uploadLocation(f, batch)).json(), { result: 'ok' });
    assert.equal((await uploadLocation(f, batch)).status, 200);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms')
      .all().map(row => row.fix_at_ms), [windowStart, recent, newest]);
    assert.equal(f.db.prepare('SELECT location_fix_at_ms FROM switch_state').get()?.location_fix_at_ms, newest);

    assert.equal(await checkin(f.env, now, f.config), true);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms')
      .all().map(row => row.fix_at_ms), [recent, newest]);
    assert.equal((await uploadLocation(f, [overlandPoint(-74, 44, windowStart)])).status, 200);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM location_fixes').get()?.n, 2);
    assert.equal(f.db.prepare('SELECT location_fix_at_ms FROM switch_state').get()?.location_fix_at_ms, newest);
  } finally { f.restore(); }
});

test('stationary identical fixes are throttled on ingest and collapsed on display', async () => {
  const f = fixture();
  try {
    const token = 'preview-recovery-token';
    f.env.RECOVERY_TOKEN_SHA256 = createHash('sha256').update(token).digest('hex');
    const base = Date.now() - 20 * 60 * 1000;
    const t0 = base;
    const t1 = base + 30 * 1000;
    const t2 = base + 60 * 1000;
    const t3 = base + 6 * 60 * 1000;
    const t4 = base + 7 * 60 * 1000;
    const t5 = base + 8 * 60 * 1000;
    assert.equal((await uploadLocation(f, [overlandPoint(-73.8, 40.7, t0, 5), overlandPoint(-73.8, 40.7, t1, 5)],
      overlandPoint(-73.8, 40.7, t2, 5))).status, 200);
    assert.equal(f.db.prepare('SELECT location_fix_at_ms FROM switch_state').get()?.location_fix_at_ms, t2);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms')
      .all().map(row => row.fix_at_ms), [t0]);

    assert.equal((await uploadLocation(f, [overlandPoint(-73.8, 40.7, t2 + 15000, 5)])).status, 200);
    assert.equal(f.db.prepare('SELECT location_fix_at_ms FROM switch_state').get()?.location_fix_at_ms, t2 + 15000);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms')
      .all().map(row => row.fix_at_ms), [t0]);

    assert.equal((await uploadLocation(f, [
      overlandPoint(-73.8, 40.7, t3, 10),
      overlandPoint(-73.9, 40.8, t4, 15),
      overlandPoint(-73.8, 40.7, t5, 8),
    ])).status, 200);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms')
      .all().map(row => row.fix_at_ms), [t0, t3, t4, t5]);

    const auth = await f.worker.fetch(new Request('https://switch.example.com/whereabouts/preview', {
      method: 'POST', body: new URLSearchParams({ token }),
    }), f.env);
    const previewUrl = new URL(String(auth.headers.get('Location')), 'https://switch.example.com/whereabouts/preview').toString();
    const html = await (await f.worker.fetch(new Request(previewUrl), f.env)).text();
    assert.match(html, /4 stored fixes \(3 grouped\)/);
    assert.match(html, /\(2 fixes\)<\/td><td><a[^>]+>40\.7, -73\.8<\/a><\/td><td>10 m<\/td>/);
    const aFirst = html.indexOf('40.7, -73.8</a>');
    const bMid = html.indexOf('40.8, -73.9</a>');
    const aReturn = html.lastIndexOf('40.7, -73.8</a>');
    assert.ok(aFirst < bMid && bMid < aReturn);
  } finally { f.restore(); }
});

test('release location link updates, expires, and can be revoked or replaced by a new cycle', async () => {
  const f = fixture();
  try {
    f.config.recipients[0].locationLink = true;
    f.config.recipients[0].linkLabel = 'Last known whereabouts:';
    f.config.locationBaseUrl = 'https://switch.example.com';
    const now = Math.floor(Date.now() / 1000);
    await uploadLocation(f, [overlandPoint(-70, 40, (now - 60) * 1000)]);
    await arm(f.env, now - RELEASE_AFTER, f.config);
    const cycle = String(f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id);
    const signature = createHmac('sha256', 's'.repeat(64)).update(`whereabouts:${cycle}`).digest('hex');
    const earlyLink = `https://switch.example.com/whereabouts/${cycle}/${signature}`;
    assert.equal((await f.worker.fetch(new Request(earlyLink), f.env)).status, 404);
    await sendCommand(f, '/testrelease', 800);
    const previewEmail = f.sent.find(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com'));
    assert.match(String(previewEmail?.body?.text), /whereabouts\/preview/);
    assert.equal((await f.worker.fetch(new Request('https://switch.example.com/whereabouts/preview'), f.env)).status, 200);
    await tick(f.env, now, f.config);
    const releaseEmail = f.sent.filter(x => x.url.includes('resend.com') && x.body?.subject === 'Important instructions').at(-1);
    const link = String(releaseEmail?.body?.text).match(/https:\/\/switch\.example\.com\/whereabouts\/[^\s]+/)?.[0];
    assert.ok(link);
    const wrongLink = `${link.slice(0, -1)}${link.endsWith('0') ? '1' : '0'}`;
    assert.equal((await f.worker.fetch(new Request(wrongLink), f.env)).status, 404);
    const first = await f.worker.fetch(new Request(link), f.env);
    assert.equal(first.status, 200);
    const firstPage = await first.text();
    assert.match(firstPage, /40, -70/);
    assert.match(firstPage, /1 stored fixes/);
    const expectedFixTime = formatDisplayTime(now - 60, f.config);
    const expectedCutoff = formatDisplayTime(now - RELEASE_AFTER - 3 * 3600, f.config);
    const receivedMs = Number(f.db.prepare('SELECT location_received_at_ms FROM switch_state').get()?.location_received_at_ms);
    const expectedReceived = formatDisplayTime(Math.floor(receivedMs / 1000), f.config);
    assert.match(firstPage, new RegExp(`Last fix: ${expectedFixTime}`));
    assert.match(firstPage, new RegExp(`Received: ${expectedReceived}`));
    assert.match(firstPage, new RegExp(`1 stored fixes since ${expectedCutoff}\\.`));
    assert.match(firstPage, /<th>Fix time<\/th>/);
    assert.match(firstPage, new RegExp(`<td>${expectedFixTime}</td>`));
    assert.doesNotMatch(firstPage, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    await uploadLocation(f, [overlandPoint(-71, 41, (now + 1) * 1000)]);
    const updated = await f.worker.fetch(new Request(link), f.env);
    const updatedPage = await updated.text();
    assert.match(updatedPage, /41, -71/);
    assert.match(updatedPage, /2 stored fixes/);
    assert.ok(updatedPage.indexOf('40, -70</a>') < updatedPage.indexOf('41, -71</a>'));
    assert.equal(updated.headers.get('Cache-Control'), 'no-store');
    f.db.prepare('UPDATE switch_state SET release_started_at = ?').run(now - 7 * 86400);
    assert.equal((await f.worker.fetch(new Request(link), f.env)).status, 404);
    f.db.prepare('UPDATE switch_state SET release_started_at = ?').run(now);
    assert.equal(await sendCommand(f, '/revokelocation', 801), 'Location link revoked.');
    assert.equal((await f.worker.fetch(new Request(link), f.env)).status, 404);
    assert.match(await arm(f.env, now + 1, f.config), /Switch armed/);
    assert.equal((await f.worker.fetch(new Request(link), f.env)).status, 404);
  } finally { f.restore(); }
});

test('release uses the current recipient and content settings', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.config.fromEmail = 'current@example.com';
    f.config.recipients[0] = {
      fromName: 'Current Sender', toName: 'Current Recipient',
      toEmail: 'current-recipient@example.com', releaseSubject: 'Current instructions',
      message: 'Current message with [link](https://example.com/current).',
    };
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    const send = f.sent.find(x => x.url.includes('resend.com') && sentTo(x, 'current-recipient@example.com'));
    assert.deepEqual(send?.body?.to, ['Current Recipient <current-recipient@example.com>']);
    assert.equal(send?.body?.from, 'Current Sender <current@example.com>');
    assert.equal(send?.body?.subject, 'Current instructions');
    assert.equal(send?.body?.text, 'Current message with link (https://example.com/current).\n\nLast heard from: 72 hours ago');
    assert.match(String(send?.body?.html), /<a href="https:\/\/example\.com\/current" rel="noreferrer noopener">link<\/a>/);
    assert.equal(f.db.prepare('SELECT recipient FROM outbox WHERE id = 1').get()?.recipient,
      'current-recipient@example.com');
  } finally { f.restore(); }
});

test('failed send retries with one idempotency key', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.setFailRecipient('one@example.com');
    await assert.rejects(tick(f.env, 100 + RELEASE_AFTER, f.config), /needs attention/);
    f.config.recipients[0].fromName = 'Changed Sender';
    f.config.recipients[0].toName = 'Changed Recipient';
    f.config.recipients[0].toEmail = 'changed-recipient@example.com';
    f.config.recipients[0].message = 'Changed instructions.';
    f.config.fromEmail = 'changed@example.com';
    f.config.recipients[0].releaseSubject = 'Changed subject';
    f.setFailRecipient('');
    await tick(f.env, 100 + RELEASE_AFTER + 901, f.config);
    const sends = f.sent.filter(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com'));
    assert.equal(sends.length, 2);
    assert.equal(sends[0].key, sends[1].key);
    assert.equal(sends[0].body?.from, 'Sender One <switch@example.com>');
    assert.equal(sends[1].body?.from, sends[0].body?.from);
    assert.deepEqual(sends[1].body?.to, sends[0].body?.to);
    assert.equal(sends[1].body?.subject, sends[0].body?.subject);
    assert.equal(sends[1].body?.text, sends[0].body?.text);
    assert.equal(sends[1].body?.html, sends[0].body?.html);
  } finally { f.restore(); }
});

test('manual address correction keeps the release sender and content', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    const job = f.db.prepare('SELECT id, to_name, sender, subject, payload FROM outbox WHERE recipient = ?').get('one@example.com');
    f.db.prepare("UPDATE outbox SET status = 'bounced' WHERE id = ?").run(job?.id as number);
    f.config.recipients[0].message = 'Changed instructions.';
    assert.match(await sendCommand(f, `/retry ${job?.id} corrected@example.com`, 106), /queued/);
    await tick(f.env, Math.floor(Date.now() / 1000), f.config);
    const corrected = f.sent.filter(x => x.url.includes('resend.com') && sentTo(x, 'corrected@example.com'));
    assert.equal(corrected.length, 1);
    assert.deepEqual(corrected[0].body?.to, ['Recipient One <corrected@example.com>']);
    assert.equal(corrected[0].body?.from, job?.sender);
    assert.equal(corrected[0].body?.subject, job?.subject);
    assert.equal(corrected[0].body?.text, job?.payload);
  } finally { f.restore(); }
});

test('legacy release snapshots and outbox jobs still send', async () => {
  const f = fixture();
  try {
    f.db.prepare(`UPDATE switch_state SET status = 'released', cycle_id = 'legacy',
      release_payload = ?, release_recipients_json = ? WHERE id = 1`)
      .run('Legacy instructions.\n\nSee: https://example.com/legacy', '["one@example.com","two@example.com"]');
    f.db.prepare(`INSERT INTO outbox
      (cycle_id, recipient, payload, idempotency_key, status, next_attempt_at)
      VALUES ('legacy', 'one@example.com', 'Legacy instructions.\n\nSee: https://example.com/legacy',
        'release/legacy/0', 'pending', 0)`).run();
    await tick(f.env, 100, f.config);
    const sends = f.sent.filter(x => x.url.includes('resend.com'));
    assert.equal(sends.length, 2);
    assert.equal(sends[0].body?.from, f.config.fromEmail);
    assert.equal(sends[0].body?.text, 'Legacy instructions.\n\nSee: https://example.com/legacy');
    assert.equal(sends[1].body?.from, f.config.fromEmail);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 2);
  } finally { f.restore(); }
});

test('outbox sender migration preserves existing jobs', () => {
  const oldSchema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').replace('  sender TEXT,\n', '');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(oldSchema);
    db.prepare(`INSERT INTO outbox
      (cycle_id, recipient, payload, idempotency_key, status, next_attempt_at)
      VALUES ('legacy', 'one@example.com', 'Legacy text', 'release/legacy/0', 'pending', 0)`).run();
    db.exec(readFileSync(new URL('../migrations/001_outbox_sender.sql', import.meta.url), 'utf8'));
    const row = db.prepare('SELECT sender, payload FROM outbox').get();
    assert.equal(row?.sender, null);
    assert.equal(row?.payload, 'Legacy text');
  } finally { db.close(); }
});

test('named recipient and policy migration preserves older rows', () => {
  const oldSchema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
    .replace(/  policy_json TEXT,\n(?:  location_[^\n]+\n){5}  location_revoked_at INTEGER\n/, '')
    .replace('  release_recipients_json TEXT,\n', '  release_recipients_json TEXT\n')
    .replace('  to_name TEXT,\n', '')
    .replace('  subject TEXT,\n', '');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(oldSchema);
    db.prepare(`INSERT INTO outbox
      (cycle_id, recipient, sender, payload, idempotency_key, status, next_attempt_at)
      VALUES ('legacy', 'one@example.com', 'Sender <switch@example.com>',
        'Legacy text', 'release/legacy/0', 'pending', 0)`).run();
    db.exec(readFileSync(new URL('../migrations/002_named_recipients_and_policy.sql', import.meta.url), 'utf8'));
    const job = db.prepare('SELECT recipient, to_name, subject, payload FROM outbox').get();
    assert.equal(job?.recipient, 'one@example.com');
    assert.equal(job?.to_name, null);
    assert.equal(job?.subject, null);
    assert.equal(job?.payload, 'Legacy text');
    assert.equal(db.prepare('SELECT policy_json FROM switch_state').get()?.policy_json, null);
  } finally { db.close(); }
});

test('uncertain send does not retry after the 24-hour key window', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    f.setFailRecipient('one@example.com');
    await assert.rejects(tick(f.env, 100 + RELEASE_AFTER, f.config));
    f.setFailRecipient('');
    await assert.rejects(tick(f.env, 100 + RELEASE_AFTER + 24 * 3600 + 900, f.config));
    assert.equal(f.sent.filter(x => x.url.includes('resend.com') && sentTo(x, 'one@example.com')).length, 1);
    assert.equal(f.db.prepare("SELECT status FROM outbox WHERE recipient = 'one@example.com'").get()?.status, 'uncertain');
  } finally { f.restore(); }
});

test('duplicate Telegram webhook does not record a second check-in', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    const update = JSON.stringify({ update_id: 42, message: { from: { id: 123 }, chat: { id: 123 }, text: '/checkin' } });
    const request = () => new Request('https://switch.example.com/telegram/webhook', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-test' }, body: update,
    });
    assert.equal((await f.worker.fetch(request(), f.env)).status, 200);
    const first = f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id;
    assert.equal((await f.worker.fetch(request(), f.env)).status, 200);
    assert.equal(f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id, first);
  } finally { f.restore(); }
});

test('Telegram rejects missing secret and ignores another user', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    const before = f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id;
    const body = JSON.stringify({ update_id: 51, message: { from: { id: 999 }, chat: { id: 999 }, text: '/checkin' } });
    const unauthorized = new Request('https://switch.example.com/telegram/webhook', { method: 'POST', body });
    assert.equal((await f.worker.fetch(unauthorized, f.env)).status, 401);
    const otherUser = new Request('https://switch.example.com/telegram/webhook', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'webhook-test' }, body,
    });
    assert.equal((await f.worker.fetch(otherUser, f.env)).status, 200);
    assert.equal(f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id, before);
  } finally { f.restore(); }
});

test('recovery form requires its token and an armed switch', async () => {
  const f = fixture();
  try {
    const token = 'recovery-token';
    f.env.RECOVERY_TOKEN_SHA256 = createHash('sha256').update(token).digest('hex');
    await arm(f.env, 100, f.config);
    const request = (value: string) => new Request('https://switch.example.com/check-in', {
      method: 'POST', body: new URLSearchParams({ token: value }),
    });
    const before = f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id;
    assert.match(await (await f.worker.fetch(request('wrong'), f.env)).text(), /Invalid token/);
    assert.equal(f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id, before);
    assert.match(await (await f.worker.fetch(request(token), f.env)).text(), /Check-in confirmed/);
    assert.notEqual(f.db.prepare('SELECT cycle_id FROM switch_state').get()?.cycle_id, before);
  } finally { f.restore(); }
});

test('signed Resend delivery events update jobs once', async () => {
  const f = fixture();
  try {
    await arm(f.env, 100, f.config);
    await tick(f.env, 100 + RELEASE_AFTER, f.config);
    const emailId = String(f.db.prepare('SELECT email_id FROM outbox ORDER BY id LIMIT 1').get()?.email_id);
    const body = JSON.stringify({ type: 'email.delivered', data: { email_id: emailId, to: ['one@example.com'] } });
    const id = 'event-1';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', 'secret').update(`${id}.${timestamp}.${body}`).digest('base64');
    const request = () => new Request('https://switch.example.com/resend/webhook', {
      method: 'POST', headers: { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` }, body,
    });
    assert.equal((await f.worker.fetch(request(), f.env)).status, 200);
    assert.equal((await f.worker.fetch(request(), f.env)).status, 200);
    assert.equal(f.db.prepare('SELECT status FROM outbox WHERE email_id = ?').get(emailId)?.status, 'delivered');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM email_events').get()?.n, 1);
  } finally { f.restore(); }
});

test('renderEmailMarkdown parses formatting, preserves line breaks, escapes raw HTML, and sanitizes links', () => {
  const rendered = renderEmailMarkdown([
    'Please check in on Recipient Two.',
    'You can see some instructions [here](https://instructions.com) with **bold** and `code`.',
    '',
    '- First item',
    '- Second [item](https://example.com/2)',
    '',
    'Ignored <script>alert(1)</script> and [unsafe](javascript:alert(1)).',
  ].join('\n'));
  assert.match(rendered.html, /^<!doctype html><html lang="en">/);
  assert.match(rendered.html, /<p>Please check in on Recipient Two\.<br>You can see some instructions <a href="https:\/\/instructions\.com" rel="noreferrer noopener">here<\/a> with <strong>bold<\/strong> and <code>code<\/code>\.<\/p>/);
  assert.match(rendered.html, /<ul>\n<li>First item<\/li>\n<li>Second <a href="https:\/\/example\.com\/2" rel="noreferrer noopener">item<\/a><\/li>\n<\/ul>/);
  assert.doesNotMatch(rendered.html, /<script>/);
  assert.match(rendered.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(rendered.html, /javascript:/);
  assert.equal(rendered.text, [
    'Please check in on Recipient Two.',
    'You can see some instructions here (https://instructions.com) with bold and code.',
    '',
    '- First item',
    '- Second item (https://example.com/2)',
    '',
    'Ignored <script>alert(1)</script> and unsafe.',
  ].join('\n'));
});

test('tick prunes expired logs and location history while preserving switch_state and outbox', async () => {
  const f = fixture();
  try {
    const now = 40 * 86400;
    const cutoff = now - 30 * 86400;
    await arm(f.env, cutoff - 86400, f.config);
    await tick(f.env, cutoff - 86400 + RELEASE_AFTER, f.config);

    f.db.prepare("INSERT INTO telegram_updates (update_id, received_at, status, lease_until) VALUES (1, ?, 'completed', ?)").run(cutoff - 1, cutoff);
    f.db.prepare("INSERT INTO telegram_updates (update_id, received_at, status, lease_until) VALUES (2, ?, 'completed', ?)").run(cutoff, cutoff + 60);
    f.db.prepare("INSERT INTO email_events (event_id, email_id, kind, recipient, received_at) VALUES ('old', 'e1', 'email.delivered', 'one@example.com', ?)").run(cutoff - 1);
    f.db.prepare("INSERT INTO email_events (event_id, email_id, kind, recipient, received_at) VALUES ('new', 'e2', 'email.delivered', 'one@example.com', ?)").run(cutoff);
    f.db.prepare('INSERT INTO location_fixes (fix_at_ms, lat, lon, accuracy, received_at_ms) VALUES (?, 40, -70, 10, ?)').run(cutoff * 1000 - 1, cutoff * 1000);
    f.db.prepare('INSERT INTO location_fixes (fix_at_ms, lat, lon, accuracy, received_at_ms) VALUES (?, 41, -71, 10, ?)').run(cutoff * 1000, cutoff * 1000);

    await tick(f.env, now, f.config);

    assert.deepEqual(f.db.prepare('SELECT update_id FROM telegram_updates ORDER BY update_id').all().map(r => r.update_id), [2]);
    assert.deepEqual(f.db.prepare('SELECT event_id FROM email_events ORDER BY event_id').all().map(r => r.event_id), ['new']);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms').all().map(r => r.fix_at_ms), [cutoff * 1000]);
    assert.equal(f.db.prepare('SELECT status FROM switch_state WHERE id = 1').get()?.status, 'released');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 2);
    assert.equal(f.sent.filter(x => x.url.includes('resend.com')).length, 2);
  } finally { f.restore(); }
});

test('location retention extends beyond 30 days for long release schedules and caps stale ingest', async () => {
  const f = fixture();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    f.config.schedule = { promptAfterHours: 600, reminderAfterHours: 700, releaseAfterHours: 720 };
    await arm(f.env, nowSec - 35 * 86400, f.config);
    const keepFixMs = (nowSec - 35 * 86400) * 1000;
    const dropFixMs = (nowSec - 38 * 86400) * 1000;
    f.db.prepare('INSERT INTO location_fixes (fix_at_ms, lat, lon, accuracy, received_at_ms) VALUES (?, 40, -70, 10, ?)').run(dropFixMs, nowSec * 1000);
    f.db.prepare('INSERT INTO location_fixes (fix_at_ms, lat, lon, accuracy, received_at_ms) VALUES (?, 41, -71, 10, ?)').run(keepFixMs, nowSec * 1000);

    await tick(f.env, nowSec, f.config);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms').all().map(r => r.fix_at_ms), [keepFixMs]);

    // Default schedule (72h) caps retention to 30 days even if last_checkin_at is older.
    f.db.prepare('UPDATE switch_state SET policy_json = ?, last_checkin_at = ?').run(JSON.stringify(LEGACY_TIMING), nowSec - 45 * 86400);
    const staleFixMs = (nowSec - 35 * 86400) * 1000;
    const recentFixMs = (nowSec - 5 * 86400) * 1000;
    assert.equal((await uploadLocation(f, [
      overlandPoint(-70, 40, staleFixMs),
      overlandPoint(-71, 41, recentFixMs),
    ])).status, 200);
    assert.deepEqual(f.db.prepare('SELECT fix_at_ms FROM location_fixes ORDER BY fix_at_ms').all().map(r => r.fix_at_ms), [recentFixMs]);
  } finally { f.restore(); }
});
