import { emailAddress, formatMailbox, releaseDeliveries, renderDeadlineCopy, validateConfiguration } from './config.ts';
import type { Env, ReleaseConfig, ReleaseDelivery } from './config.ts';
import { renderEmailMarkdown } from './markdown.ts';
import { dueActions, LEGACY_TIMING, nextCheckinAt } from './policy.ts';
import type { SwitchState, Timing } from './policy.ts';

interface StateRow extends SwitchState {
  release_payload: string | null;
  release_recipients_json: string | null;
  policy_json: string | null;
  location_lat: number | null;
  location_lon: number | null;
  location_accuracy: number | null;
  location_fix_at_ms: number | null;
  location_received_at_ms: number | null;
  location_revoked_at: number | null;
}
interface Job {
  id: number;
  cycle_id: string;
  recipient: string;
  to_name: string | null;
  sender: string | null;
  subject: string | null;
  payload: string;
  idempotency_key: string;
  first_attempt_at: number | null;
  attempts: number;
}
interface LocationRow {
  fix_at_ms: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  received_at_ms: number;
}
const hour = 3600;
const day = 24 * hour;
const historyRetention = 30 * day;
const legacyReleaseSubject = 'Important instructions';
const locationLifetime = 7 * day;
const locationLeadMs = 3 * hour * 1000;
const stationaryThrottleMs = 5 * 60 * 1000;
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
async function locationSignature(secret: string, cycle: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`whereabouts:${cycle}`)));
}
async function locationUrl(env: Env, config: ReleaseConfig, cycle: string): Promise<string> {
  if (!config.locationBaseUrl || !env.LOCATION_SHARE_SECRET) throw new Error('Location sharing is not configured');
  return `${config.locationBaseUrl}/whereabouts/${cycle}/${await locationSignature(env.LOCATION_SHARE_SECRET, cycle)}`;
}
function displayParts(ms: number, config: ReleaseConfig): Record<string, string> {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: config.displayTimeZone, weekday: 'short', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: true,
  });
  return Object.fromEntries(
    formatter.formatToParts(ms).map(part => [part.type, part.value]),
  );
}

function formatDisplayTimeMs(ms: number, config: ReleaseConfig): string {
  const parts = displayParts(ms, config);
  return `${parts.weekday} ${parts.month}/${parts.day} ${parts.hour}:${parts.minute}${parts.dayPeriod.toLowerCase()} ${config.displayTimeZoneLabel}`;
}

function formatDisplayTime(seconds: number, config: ReleaseConfig): string {
  return formatDisplayTimeMs(seconds * 1000, config);
}

/** Formats a non-negative duration in seconds using minutes below one hour and whole hours thereafter. */
function formatAge(elapsedSeconds: number): string {
  const minutes = Math.max(0, Math.floor(elapsedSeconds / 60));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** Formats how long ago the owner last checked in, or 'unknown' if no check-in is recorded. */
function lastHeardFromText(row: Pick<StateRow, 'last_checkin_at'>, now: number): string {
  return row.last_checkin_at === null ? 'unknown' : `${formatAge(now - row.last_checkin_at)} ago`;
}

const epoch = () => Math.floor(Date.now() / 1000);
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const html = (body: string, status = 200) => new Response(body, {
  status,
  headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  },
});
const page = (message: string) => html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Check in</title><style>body{font:1.1rem system-ui;max-width:32rem;margin:3rem auto;padding:1rem}input,button{font:inherit;padding:.6rem;width:100%;box-sizing:border-box;margin:.5rem 0}</style><h1>Check in</h1><p>${message}</p><form method="post" action="/check-in"><label>Recovery token<input name="token" type="password" required autocomplete="off"></label><button type="submit">Confirm check-in</button></form></html>`);

async function state(env: Env): Promise<StateRow> {
  const row = await env.DB.prepare('SELECT * FROM switch_state WHERE id = 1').first<StateRow>();
  if (!row) throw new Error('Database not initialized; apply schema.sql');
  return row;
}

function timingFor(row: StateRow): Timing {
  if (!row.policy_json) return LEGACY_TIMING;
  const timing = JSON.parse(row.policy_json) as Timing;
  if (!Number.isSafeInteger(timing.promptAfterHours) ||
    !Number.isSafeInteger(timing.reminderAfterHours) ||
    !Number.isSafeInteger(timing.releaseAfterHours) ||
    timing.promptAfterHours <= 0 || timing.promptAfterHours >= timing.reminderAfterHours ||
    timing.reminderAfterHours >= timing.releaseAfterHours) {
    throw new Error('Cycle timing snapshot is invalid');
  }
  return timing;
}

async function telegram(env: Env, config: ReleaseConfig, text: string, button = false): Promise<void> {
  const body: Record<string, unknown> = { chat_id: config.owner.telegramId, text };
  if (button) body.reply_markup = { inline_keyboard: [[{ text: config.copy.checkinButton, callback_data: 'checkin' }]] };
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || !(await response.json() as { ok?: boolean }).ok) throw new Error(`Telegram send failed: ${response.status}`);
}

async function answerCallback(env: Env, id: string, text: string): Promise<void> {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: id, text }), signal: AbortSignal.timeout(10000),
  });
}

async function email(env: Env, from: string, to: string, subject: string, text: string, key: string, htmlBody?: string): Promise<string> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ from, to: [to], subject, text, ...(htmlBody ? { html: htmlBody } : {}) }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const result = await response.json() as { id?: string };
  if (!result.id) throw new Error('Resend returned no email ID');
  return result.id;
}

async function checkin(env: Env, now: number, config: ReleaseConfig): Promise<boolean> {
  const result = await env.DB.prepare(`UPDATE switch_state SET cycle_id = ?, last_checkin_at = ?,
    prompt_sent_at = NULL, reminder_sent_at = NULL, reminder_email_sent_at = NULL,
    policy_json = ? WHERE id = 1 AND status = 'armed'`)
    .bind(crypto.randomUUID(), now, JSON.stringify(config.schedule)).run();
  if (result.meta.changes === 1) {
    await env.DB.prepare('DELETE FROM location_fixes WHERE fix_at_ms < ?')
      .bind(now * 1000 - locationLeadMs).run();
  }
  return result.meta.changes === 1;
}

async function arm(env: Env, now: number, config: ReleaseConfig): Promise<string> {
  if (!config.armingEnabled) return 'Arming is disabled. Complete the setup checks first.';
  validateConfiguration(env, config);
  const outstanding = await env.DB.prepare("SELECT id FROM outbox WHERE status IN ('pending', 'sending', 'retry', 'uncertain', 'failed', 'bounced') LIMIT 1")
    .first<{ id: number }>();
  if (outstanding) return `Resolve release job ${outstanding.id} before rearming.`;
  const result = await env.DB.prepare(`UPDATE switch_state SET status = 'armed', cycle_id = ?,
    last_checkin_at = ?, prompt_sent_at = NULL, reminder_sent_at = NULL,
    reminder_email_sent_at = NULL, release_started_at = NULL,
    release_payload = NULL, release_recipients_json = NULL, policy_json = ?, location_revoked_at = NULL
    WHERE id = 1 AND status IN ('unarmed', 'released')`)
    .bind(crypto.randomUUID(), now, JSON.stringify(config.schedule)).run();
  if (result.meta.changes === 1) {
    await env.DB.prepare('DELETE FROM location_fixes WHERE fix_at_ms < ?')
      .bind(now * 1000 - locationLeadMs).run();
  }
  return result.meta.changes === 1
    ? `Switch armed. First prompt is due in ${config.schedule.promptAfterHours} hours.`
    : 'Switch is already armed.';
}

async function release(env: Env, row: StateRow, now: number, config: ReleaseConfig): Promise<void> {
  const needsLocation = config.recipients.some(entry => entry.locationLink);
  if (needsLocation && !row.cycle_id) throw new Error('Release cycle is missing');
  const link = needsLocation ? await locationUrl(env, config, row.cycle_id!) : undefined;
  const deliveries = releaseDeliveries(config, link, lastHeardFromText(row, now));
  await env.DB.prepare(`UPDATE switch_state SET status = 'released', release_started_at = ?,
    release_payload = ?, release_recipients_json = ?
    WHERE id = 1 AND status = 'armed' AND cycle_id = ? AND last_checkin_at = ?`)
    .bind(now, null, JSON.stringify(deliveries), row.cycle_id, row.last_checkin_at).run();
}

function snapshotDeliveries(row: StateRow, config: ReleaseConfig): ReleaseDelivery[] {
  if (!row.release_recipients_json) throw new Error('Release snapshot is missing');
  const snapshot: unknown = JSON.parse(row.release_recipients_json);
  if (!Array.isArray(snapshot) || snapshot.length === 0) throw new Error('Release snapshot is invalid');
  if (snapshot.every(item => typeof item === 'string')) {
    if (!row.release_payload) throw new Error('Legacy release payload is missing');
    return snapshot.map(recipient => ({ recipient, toName: null, sender: config.fromEmail,
      subject: legacyReleaseSubject, payload: row.release_payload! }));
  }
  if (!snapshot.every(item => item && typeof item === 'object' &&
    typeof item.recipient === 'string' && typeof item.sender === 'string' && typeof item.payload === 'string')) {
    throw new Error('Release snapshot is invalid');
  }
  return snapshot.map(item => ({
    recipient: item.recipient,
    toName: typeof item.toName === 'string' ? item.toName : null,
    sender: item.sender,
    subject: typeof item.subject === 'string' ? item.subject : legacyReleaseSubject,
    payload: item.payload,
  }));
}

async function ensureOutbox(env: Env, row: StateRow, now: number, config: ReleaseConfig): Promise<void> {
  if (!row.cycle_id) throw new Error('Release snapshot is missing');
  const deliveries = snapshotDeliveries(row, config);
  for (let i = 0; i < deliveries.length; i++) {
    const delivery = deliveries[i];
    await env.DB.prepare(`INSERT OR IGNORE INTO outbox
      (cycle_id, recipient, to_name, sender, subject, payload, idempotency_key, status, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
      .bind(row.cycle_id, delivery.recipient, delivery.toName, delivery.sender, delivery.subject,
        delivery.payload, `release/${row.cycle_id}/${i}`, now).run();
  }
}

async function processOutbox(env: Env, now: number, config: ReleaseConfig): Promise<void> {
  const jobs = await env.DB.prepare(`SELECT id, cycle_id, recipient, to_name, sender, subject, payload, idempotency_key,
    first_attempt_at, attempts FROM outbox WHERE
    (status IN ('pending', 'retry') AND next_attempt_at <= ?) OR
    (status = 'sending' AND lease_until <= ?) ORDER BY id LIMIT 20`).bind(now, now).all<Job>();
  for (const job of jobs.results) {
    const claimed = await env.DB.prepare(`UPDATE outbox SET status = 'sending', lease_until = ?,
      first_attempt_at = COALESCE(first_attempt_at, ?), attempts = attempts + 1
      WHERE id = ? AND ((status IN ('pending', 'retry') AND next_attempt_at <= ?) OR
      (status = 'sending' AND lease_until <= ?))`)
      .bind(now + 120, now, job.id, now, now).run();
    if (claimed.meta.changes !== 1) continue;
    if (job.first_attempt_at !== null && now - job.first_attempt_at >= day) {
      await env.DB.prepare("UPDATE outbox SET status = 'uncertain', last_error = 'Idempotency window expired' WHERE id = ?")
        .bind(job.id).run();
      continue;
    }
    try {
      const rendered = renderEmailMarkdown(job.payload);
      const id = await email(env, job.sender ?? config.fromEmail,
        formatMailbox(job.to_name, job.recipient), job.subject ?? legacyReleaseSubject,
        rendered.text, job.idempotency_key, rendered.html);
      await env.DB.prepare("UPDATE outbox SET status = 'accepted', email_id = ?, lease_until = NULL WHERE id = ?")
        .bind(id, job.id).run();
      await reconcileEvents(env, id);
    } catch (error) {
      const message = String(error).slice(0, 300);
      await env.DB.prepare(`UPDATE outbox SET status = 'retry', lease_until = NULL,
        next_attempt_at = ?, last_error = ? WHERE id = ?`).bind(now + 900, message, job.id).run();
      console.error(`Release email failed for job ${job.id}: ${message}`);
    }
  }
  const problem = await env.DB.prepare(`SELECT id, status FROM outbox
    WHERE status IN ('retry', 'failed', 'uncertain', 'bounced') LIMIT 1`).first<{ id: number; status: string }>();
  if (problem) throw new Error(`Release delivery needs attention: job ${problem.id} is ${problem.status}`);
}

async function reconcileEvents(env: Env, emailId: string): Promise<void> {
  const event = await env.DB.prepare(`SELECT kind FROM email_events WHERE email_id = ?
    ORDER BY received_at DESC LIMIT 1`).bind(emailId).first<{ kind: string }>();
  if (event?.kind === 'email.delivered') {
    await env.DB.prepare("UPDATE outbox SET status = 'delivered' WHERE email_id = ? AND status = 'accepted'")
      .bind(emailId).run();
  } else if (event?.kind === 'email.bounced' || event?.kind === 'email.failed' || event?.kind === 'email.suppressed') {
    await env.DB.prepare("UPDATE outbox SET status = 'bounced' WHERE email_id = ?")
      .bind(emailId).run();
  }
}

async function repairJob(env: Env, jobId: number, replacement: string | undefined, now: number): Promise<string> {
  if (!Number.isSafeInteger(jobId) || jobId < 1) return 'Use a valid job ID.';
  let corrected: string | undefined;
  if (replacement) {
    try { corrected = emailAddress(replacement, 'replacement'); }
    catch { return 'Use a valid email address.'; }
  }
  const job = await env.DB.prepare('SELECT id, recipient, status FROM outbox WHERE id = ?')
    .bind(jobId).first<{ id: number; recipient: string; status: string }>();
  if (!job || !['bounced', 'failed', 'uncertain'].includes(job.status)) return 'Job is not eligible for manual retry.';
  const recipient = corrected ?? job.recipient;
  await env.DB.prepare(`UPDATE outbox SET recipient = ?, idempotency_key = ?,
    status = 'retry', email_id = NULL, first_attempt_at = NULL, next_attempt_at = ?,
    lease_until = NULL, attempts = 0, last_error = NULL WHERE id = ?`)
    .bind(recipient, `manual/${crypto.randomUUID()}`, now, jobId).run();
  return `Job ${jobId} queued for ${recipient}. The next scheduled check will send it.`;
}

/** Returns the maximum location history retention in ms, spanning at least the active cycle and 7-day share link. */
function locationRetentionMs(timing: Timing): number {
  return Math.max(historyRetention * 1000, (timing.releaseAfterHours * hour + locationLifetime) * 1000 + locationLeadMs);
}

/** Computes the lower bound (ms) for kept location fixes: 3 hours before check-in, capped by max retention. */
function locationCutoffMs(row: StateRow, nowMs: number): number {
  const checkinCutoff = (row.last_checkin_at === null ? nowMs : row.last_checkin_at * 1000) - locationLeadMs;
  return Math.max(checkinCutoff, nowMs - locationRetentionMs(timingFor(row)));
}

/** Prunes expired log and location history rows without touching switch_state or outbox. */
async function pruneExpiredRecords(env: Env, now: number, timing: Timing): Promise<void> {
  const cutoff = now - historyRetention;
  const locationCutoff = now * 1000 - locationRetentionMs(timing);
  await Promise.all([
    env.DB.prepare('DELETE FROM telegram_updates WHERE received_at < ?').bind(cutoff).run(),
    env.DB.prepare('DELETE FROM email_events WHERE received_at < ?').bind(cutoff).run(),
    env.DB.prepare('DELETE FROM location_fixes WHERE fix_at_ms < ?').bind(locationCutoff).run(),
  ]);
}

async function tick(env: Env, now: number, config: ReleaseConfig): Promise<void> {
  let row = await state(env);
  const timing = timingFor(row);
  await pruneExpiredRecords(env, now, timing);
  const actions = dueActions(row, now, timing);
  if (actions.release) {
    await release(env, row, now, config);
    row = await state(env);
  }
  if (row.status === 'released') {
    await ensureOutbox(env, row, now, config);
    await processOutbox(env, now, config);
  } else if (row.status === 'armed') {
    const failures: unknown[] = [];
    if (actions.prompt) {
      try {
        await telegram(env, config,
          renderDeadlineCopy(config.copy.telegramPrompt,
            timing.releaseAfterHours - timing.promptAfterHours), true);
        await env.DB.prepare('UPDATE switch_state SET prompt_sent_at = ? WHERE id = 1 AND cycle_id = ? AND prompt_sent_at IS NULL')
          .bind(now, row.cycle_id).run();
      } catch (error) { failures.push(error); }
    }
    if (actions.reminderEmail) {
      try {
        await email(env, formatMailbox(config.owner.reminderFromName, config.fromEmail),
          formatMailbox(config.owner.toName, config.owner.toEmail),
          config.copy.ownerReminderSubject,
          renderDeadlineCopy(config.copy.ownerReminderText,
            timing.releaseAfterHours - timing.reminderAfterHours),
          `reminder/${row.cycle_id}`);
        await env.DB.prepare('UPDATE switch_state SET reminder_email_sent_at = ? WHERE id = 1 AND cycle_id = ? AND reminder_email_sent_at IS NULL')
          .bind(now, row.cycle_id).run();
      } catch (error) { failures.push(error); }
    }
    if (actions.reminder) {
      try {
        await telegram(env, config,
          renderDeadlineCopy(config.copy.telegramReminder,
            timing.releaseAfterHours - timing.reminderAfterHours), true);
        await env.DB.prepare('UPDATE switch_state SET reminder_sent_at = ? WHERE id = 1 AND cycle_id = ? AND reminder_sent_at IS NULL')
          .bind(now, row.cycle_id).run();
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new Error(`Reminder delivery failed: ${failures.map(String).join('; ')}`);
  }
  if (env.HEALTHCHECK_PING_URL) {
    const ping = await fetch(env.HEALTHCHECK_PING_URL, { signal: AbortSignal.timeout(10000) });
    if (!ping.ok) throw new Error(`Healthcheck ping failed: ${ping.status}`);
  }
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
}

interface LocationFix { lat: number; lon: number; accuracy: number | null; fixAt: number }
interface StoredLocationAnchor { fix_at_ms: number; lat: number; lon: number }
interface LocationRun {
  firstFixAtMs: number;
  lastFixAtMs: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  count: number;
}

/** Filters redundant consecutive identical-coordinate fixes within the stationary throttle window. */
function selectHistoryFixes(fixes: LocationFix[], latestStored: StoredLocationAnchor | null): LocationFix[] {
  const sorted = [...fixes].sort((a, b) => a.fixAt - b.fixAt);
  const selected: LocationFix[] = [];
  let lastInBatch: LocationFix | null = null;
  for (const fix of sorted) {
    if (lastInBatch && fix.fixAt === lastInBatch.fixAt) continue;
    const anchor = latestStored && fix.fixAt >= latestStored.fix_at_ms &&
      (!lastInBatch || lastInBatch.fixAt < latestStored.fix_at_ms)
      ? { fixAt: latestStored.fix_at_ms, lat: latestStored.lat, lon: latestStored.lon }
      : lastInBatch;
    if (anchor && fix.lat === anchor.lat && fix.lon === anchor.lon &&
      fix.fixAt - anchor.fixAt < stationaryThrottleMs) {
      continue;
    }
    selected.push(fix);
    lastInBatch = fix;
  }
  return selected;
}

/** Groups consecutive stored fixes with identical coordinates into single display runs. */
function collapseLocationRuns(history: LocationRow[]): LocationRun[] {
  const runs: LocationRun[] = [];
  for (const fix of history) {
    const previous = runs.at(-1);
    if (previous && previous.lat === fix.lat && previous.lon === fix.lon) {
      previous.lastFixAtMs = fix.fix_at_ms;
      previous.accuracy = fix.accuracy ?? previous.accuracy;
      previous.count += 1;
      continue;
    }
    runs.push({
      firstFixAtMs: fix.fix_at_ms,
      lastFixAtMs: fix.fix_at_ms,
      lat: fix.lat,
      lon: fix.lon,
      accuracy: fix.accuracy,
      count: 1,
    });
  }
  return runs;
}

function parseLocation(value: unknown, now: number): LocationFix | null {
  if (!value || typeof value !== 'object') return null;
  const feature = value as { type?: unknown; geometry?: { type?: unknown; coordinates?: unknown };
    properties?: { timestamp?: unknown; horizontal_accuracy?: unknown } };
  const coordinates = feature.geometry?.coordinates;
  if (feature.type !== 'Feature' || feature.geometry?.type !== 'Point' ||
    !Array.isArray(coordinates) || coordinates.length < 2) return null;
  const [lon, lat] = coordinates;
  const timestamp = feature.properties?.timestamp;
  const fixAt = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) ||
    !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 ||
    !Number.isFinite(fixAt) || fixAt <= 0 || fixAt > now + 300000) return null;
  const rawAccuracy = feature.properties?.horizontal_accuracy;
  const accuracy = typeof rawAccuracy === 'number' && Number.isFinite(rawAccuracy) && rawAccuracy >= 0
    ? rawAccuracy : null;
  return { lat, lon, accuracy, fixAt };
}

async function ingestLocation(request: Request, env: Env): Promise<Response> {
  if (!env.LOCATION_INGEST_TOKEN ||
    request.headers.get('Authorization') !== `Bearer ${env.LOCATION_INGEST_TOKEN}`) {
    return json({ error: 'Unauthorized' }, 401);
  }
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) {
    return json({ error: 'Expected JSON' }, 415);
  }
  const body = await request.text();
  if (body.length > 1000000) return json({ error: 'Payload too large' }, 413);
  let parsed: unknown;
  try { parsed = JSON.parse(body); }
  catch { return json({ error: 'Invalid JSON' }, 400); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { locations?: unknown }).locations)) {
    return json({ error: 'Invalid locations' }, 400);
  }
  const payload = parsed as { locations: unknown[]; current?: unknown };
  if (payload.locations.length > 2000) return json({ error: 'Too many locations' }, 413);
  const now = Date.now();
  const candidates = [...payload.locations, ...(payload.current === undefined ? [] : [payload.current])];
  const fixes = candidates.map(value => parseLocation(value, now)).filter((fix): fix is LocationFix => fix !== null);
  if (candidates.length && fixes.length === 0) return json({ error: 'No valid location' }, 400);
  const latest = fixes.reduce<LocationFix | null>((best, fix) => !best || fix.fixAt > best.fixAt ? fix : best, null);
  const row = await state(env);
  const cutoff = locationCutoffMs(row, now);
  const inWindow = fixes.filter(fix => fix.fixAt >= cutoff);
  const latestStored = inWindow.length
    ? await env.DB.prepare('SELECT fix_at_ms, lat, lon FROM location_fixes WHERE fix_at_ms >= ? ORDER BY fix_at_ms DESC LIMIT 1')
      .bind(cutoff).first<StoredLocationAnchor>()
    : null;
  const statements = selectHistoryFixes(inWindow, latestStored).map(fix => env.DB.prepare(`INSERT OR IGNORE INTO location_fixes
    (fix_at_ms, lat, lon, accuracy, received_at_ms) VALUES (?, ?, ?, ?, ?)`)
    .bind(fix.fixAt, fix.lat, fix.lon, fix.accuracy, now));
  if (latest) {
    statements.push(env.DB.prepare(`UPDATE switch_state SET location_lat = ?, location_lon = ?,
      location_accuracy = ?, location_fix_at_ms = ?, location_received_at_ms = ?
      WHERE id = 1 AND (location_fix_at_ms IS NULL OR location_fix_at_ms < ?)`)
      .bind(latest.lat, latest.lon, latest.accuracy, latest.fixAt, now, latest.fixAt));
  }
  statements.push(env.DB.prepare('DELETE FROM location_fixes WHERE fix_at_ms < ?').bind(cutoff));
  await env.DB.batch(statements);
  return json({ result: 'ok' });
}

async function locationPage(env: Env, row: StateRow, config: ReleaseConfig, title = 'Last known whereabouts'): Promise<Response> {
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><style>body{font:1.1rem system-ui;max-width:48rem;margin:3rem auto;padding:1rem}p{margin:0;line-height:1.5}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #ccc}</style><title>${title}</title><h1>${title}</h1>`;
  const cutoff = locationCutoffMs(row, Date.now());
  const history = (await env.DB.prepare(`SELECT fix_at_ms, lat, lon, accuracy, received_at_ms
    FROM location_fixes WHERE fix_at_ms >= ? ORDER BY fix_at_ms ASC`).bind(cutoff).all<LocationRow>()).results;
  const runs = collapseLocationRuns(history);
  const historyRows = runs.map(run => {
    const map = `https://www.openstreetmap.org/?mlat=${run.lat}&mlon=${run.lon}#map=15/${run.lat}/${run.lon}`;
    const firstTime = formatDisplayTimeMs(run.firstFixAtMs, config);
    const lastTime = formatDisplayTimeMs(run.lastFixAtMs, config);
    const timeText = run.count === 1
      ? firstTime
      : `${firstTime === lastTime ? firstTime : `${firstTime} – ${lastTime}`} (${run.count} fixes)`;
    return `<tr><td>${timeText}</td><td><a href="${map}" rel="noreferrer noopener">${run.lat}, ${run.lon}</a></td><td>${run.accuracy === null ? 'unknown' : `${run.accuracy} m`}</td></tr>`;
  }).join('');
  const groupedNote = runs.length === history.length ? '' : ` (${runs.length} grouped)`;
  const historySection = `<h2>Location history</h2><p>${history.length} stored fixes${groupedNote} since ${formatDisplayTimeMs(cutoff, config)}.</p>${runs.length
    ? `<div style="overflow-x:auto"><table><thead><tr><th>Fix time</th><th>Coordinates</th><th>Accuracy</th></tr></thead><tbody>${historyRows}</tbody></table></div>`
    : '<p>No fixes are stored in this window. Earlier uploads cannot be recovered.</p>'}`;
  if (row.location_lat === null || row.location_lon === null || row.location_fix_at_ms === null) {
    return html(`<!doctype html><html lang="en">${head}<p>No location has been received yet. Refresh this page later.</p>${historySection}</html>`);
  }
  const ageText = formatAge((Date.now() - row.location_fix_at_ms) / 1000);
  const lat = row.location_lat;
  const lon = row.location_lon;
  const map = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`;
  return html(`<!doctype html><html lang="en">${head}<p>Last fix: ${formatDisplayTimeMs(row.location_fix_at_ms, config)} (${ageText} ago).</p><p>Coordinates: ${lat}, ${lon}</p><p>Accuracy: ${row.location_accuracy === null ? 'unknown' : `within ${row.location_accuracy} meters`}</p><p>Received: ${row.location_received_at_ms === null ? 'unknown' : formatDisplayTimeMs(row.location_received_at_ms, config)}</p><p><a href="${map}" rel="noreferrer noopener">Open in OpenStreetMap</a></p><p>This is the phone's last reported location. It may be out of date.</p>${historySection}</html>`);
}

async function whereabouts(request: Request, env: Env, config: ReleaseConfig): Promise<Response> {
  const match = /^\/whereabouts\/([0-9a-f-]{36})\/([0-9a-f]{64})$/i.exec(new URL(request.url).pathname);
  if (!match || !env.LOCATION_SHARE_SECRET) return json({ error: 'Not found' }, 404);
  const row = await state(env);
  const now = epoch();
  if (row.status !== 'released' || row.cycle_id !== match[1] || !row.release_started_at ||
    row.location_revoked_at !== null || now >= row.release_started_at + locationLifetime) {
    return json({ error: 'Not found' }, 404);
  }
  const expected = await locationSignature(env.LOCATION_SHARE_SECRET, match[1]);
  if (expected !== match[2].toLowerCase()) return json({ error: 'Not found' }, 404);
  return locationPage(env, row, config);
}

function previewForm(message = 'This is a test. No release occurred. Enter your recovery token to view your location history.'): Response {
  return html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Location preview</title><h1>Location preview</h1><p>${message}</p><form method="post" action="/whereabouts/preview"><label>Recovery token<input name="token" type="password" required autocomplete="off"></label><button type="submit">View location</button></form></html>`);
}

async function previewLocation(request: Request, env: Env, config: ReleaseConfig): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === '/whereabouts/preview' && request.method === 'GET') return previewForm();
  if (path === '/whereabouts/preview' && request.method === 'POST') {
    const form = await request.formData();
    const token = form.get('token');
    if (typeof token !== 'string' || await sha256Hex(token) !== env.RECOVERY_TOKEN_SHA256?.toLowerCase()) {
      return previewForm('Invalid recovery token. No location was shown.');
    }
    if (!env.LOCATION_SHARE_SECRET) return previewForm('Location preview is not configured.');
    const expires = epoch() + 900;
    const signature = await locationSignature(env.LOCATION_SHARE_SECRET, `preview:${expires}`);
    return new Response(null, { status: 303, headers: {
      Location: `/whereabouts/preview/${expires}/${signature}`,
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    } });
  }
  const match = /^\/whereabouts\/preview\/([0-9]{10})\/([0-9a-f]{64})$/i.exec(path);
  if (!match || request.method !== 'GET' || !env.LOCATION_SHARE_SECRET) return json({ error: 'Not found' }, 404);
  const expires = Number(match[1]);
  if (expires <= epoch() || expires > epoch() + 900) return json({ error: 'Not found' }, 404);
  const expected = await locationSignature(env.LOCATION_SHARE_SECRET, `preview:${expires}`);
  if (match[2].toLowerCase() !== expected) return json({ error: 'Not found' }, 404);
  return locationPage(env, await state(env), config, 'Location preview');
}

async function verifyResend(request: Request, body: string, secret: string): Promise<boolean> {
  const id = request.headers.get('svix-id');
  const timestamp = request.headers.get('svix-timestamp');
  const signature = request.headers.get('svix-signature');
  if (!id || !timestamp || !signature || Math.abs(epoch() - Number(timestamp)) > 300) return false;
  try {
    const rawKey = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
    for (const candidate of signature.split(' ')) {
      if (!candidate.startsWith('v1,')) continue;
      const bytes = Uint8Array.from(atob(candidate.slice(3)), c => c.charCodeAt(0));
      if (await crypto.subtle.verify('HMAC', key, bytes, signed)) return true;
    }
  } catch { return false; }
  return false;
}

async function telegramWebhook(request: Request, env: Env, config: ReleaseConfig): Promise<Response> {
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TELEGRAM_WEBHOOK_SECRET) return json({ error: 'Unauthorized' }, 401);
  const update = await request.json() as {
    update_id: number;
    message?: { from?: { id: number }; chat?: { id: number }; text?: string };
    callback_query?: { id: string; from: { id: number }; data?: string };
  };
  if (!Number.isSafeInteger(update.update_id)) return json({ error: 'Invalid update' }, 400);
  const owner = String(update.message?.from?.id ?? update.callback_query?.from?.id ?? '') === config.owner.telegramId;
  const privateChat = update.callback_query ? true : String(update.message?.chat?.id ?? '') === config.owner.telegramId;
  if (!owner || !privateChat) return json({ ok: true });
  const now = epoch();
  const inserted = await env.DB.prepare("INSERT OR IGNORE INTO telegram_updates (update_id, received_at, status, lease_until) VALUES (?, ?, 'processing', ?)")
    .bind(update.update_id, now, now + 60).run();
  if (inserted.meta.changes !== 1) {
    const existing = await env.DB.prepare('SELECT status, lease_until FROM telegram_updates WHERE update_id = ?')
      .bind(update.update_id).first<{ status: string; lease_until: number }>();
    if (existing?.status === 'completed') return json({ ok: true });
    if (existing && existing.lease_until > now) return json({ error: 'Still processing' }, 503);
    const claimed = await env.DB.prepare("UPDATE telegram_updates SET lease_until = ? WHERE update_id = ? AND status = 'processing' AND lease_until <= ?")
      .bind(now + 60, update.update_id, now).run();
    if (claimed.meta.changes !== 1) return json({ error: 'Still processing' }, 503);
  }
  const parts = update.message?.text?.trim().split(/\s+/) ?? [];
  const command = update.callback_query?.data === 'checkin' ? '/checkin' : parts[0];
  let reply = 'Commands:\n/checkin\n/status\n/arm\n/testrelease\n/revokelocation\n/retry ID [new-email]';
  if (command === '/checkin') {
    const accepted = await checkin(env, epoch(), config);
    reply = accepted
      ? `Check-in confirmed. Next prompt is due in ${config.schedule.promptAfterHours} hours.`
      : 'Switch is not armed. Check-in was not recorded.';
  } else if (command === '/status') {
    const current = await state(env);
    const problems = await env.DB.prepare("SELECT COUNT(*) AS count FROM outbox WHERE status IN ('retry', 'failed', 'uncertain', 'bounced')")
      .first<{ count: number }>();
    const lines = [`Status: ${current.status[0].toUpperCase()}${current.status.slice(1)}`];
    lines.push(`Delivery jobs needing attention: ${problems?.count ?? 0}`);
    if (current.location_fix_at_ms !== null) {
      lines.push(`Last location:   ${formatDisplayTimeMs(current.location_fix_at_ms, config)}`);
    }
    if (current.status === 'armed' && current.last_checkin_at !== null) {
      lines.push(`Last check-in:  ${formatDisplayTime(current.last_checkin_at, config)}`);
      lines.push(`Next check-in: ${formatDisplayTime(nextCheckinAt(current.last_checkin_at, timingFor(current)), config)}`);
    }
    reply = lines.join('\n');
  } else if (command === '/arm') {
    reply = await arm(env, epoch(), config);
  } else if (command === '/retry') {
    reply = await repairJob(env, Number(parts[1]), parts[2], epoch());
  } else if (command === '/revokelocation') {
    const revoked = await env.DB.prepare(`UPDATE switch_state SET location_revoked_at = ?
      WHERE id = 1 AND status = 'released' AND location_revoked_at IS NULL`)
      .bind(epoch()).run();
    reply = revoked.meta.changes === 1 ? 'Location link revoked.' : 'No active location link to revoke.';
  } else if (command === '/testrelease') {
    // The preview link does not sign or ingest location data.
    validateConfiguration(env, config, false);
    const current = await state(env);
    const preview = config.locationBaseUrl ? `${config.locationBaseUrl}/whereabouts/preview` : undefined;
    for (const [index, delivery] of releaseDeliveries(config, preview, lastHeardFromText(current, epoch())).entries()) {
      const rendered = renderEmailMarkdown(`${config.copy.testNotice}\n\n${delivery.payload}\n\n${config.copy.testConfirmation}`);
      await email(env, delivery.sender, formatMailbox(delivery.toName, delivery.recipient),
        config.copy.testSubject,
        rendered.text,
        `test/${update.update_id}/${index}`,
        rendered.html);
    }
    reply = 'Test emails accepted by Resend. Ask each recipient to confirm receipt.';
  }
  await env.DB.prepare("UPDATE telegram_updates SET status = 'completed' WHERE update_id = ?")
    .bind(update.update_id).run();
  if (update.callback_query) await answerCallback(env, update.callback_query.id, reply);
  else await telegram(env, config, reply);
  return json({ ok: true });
}

async function resendWebhook(request: Request, env: Env, config: ReleaseConfig): Promise<Response> {
  const body = await request.text();
  if (!await verifyResend(request, body, env.RESEND_WEBHOOK_SECRET)) return json({ error: 'Unauthorized' }, 401);
  const event = JSON.parse(body) as { type: string; data?: { email_id?: string; to?: string[] } };
  if (!event.data?.email_id || !event.data.to?.[0]) return json({ ok: true });
  const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO email_events
    (event_id, email_id, kind, recipient, received_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(request.headers.get('svix-id'), event.data.email_id, event.type, event.data.to[0], epoch()).run();
  if (inserted.meta.changes === 1) {
    await reconcileEvents(env, event.data.email_id);
    if (['email.bounced', 'email.failed', 'email.suppressed'].includes(event.type)) {
      await telegram(env, config, `Email delivery failed for ${event.data.to[0]}. Check Resend and the switch outbox.`);
    }
  }
  return json({ ok: true });
}

export function createWorker(config: ReleaseConfig) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const path = new URL(request.url).pathname;
      try {
        if (path === '/location/ingest' && request.method === 'POST') return ingestLocation(request, env);
        if (path.startsWith('/whereabouts/preview')) return previewLocation(request, env, config);
        if (path.startsWith('/whereabouts/') && request.method === 'GET') return whereabouts(request, env, config);
        if (path === '/telegram/webhook' && request.method === 'POST') return telegramWebhook(request, env, config);
        if (path === '/resend/webhook' && request.method === 'POST') return resendWebhook(request, env, config);
        if (path === '/check-in' && request.method === 'GET') return page('Enter your recovery token to confirm a check-in.');
        if (path === '/check-in' && request.method === 'POST') {
          const form = await request.formData();
          const token = form.get('token');
          const valid = typeof token === 'string' && await sha256Hex(token) === env.RECOVERY_TOKEN_SHA256?.toLowerCase();
          if (!valid) return page('Invalid token. Check-in was not recorded.');
          const accepted = await checkin(env, epoch(), config);
          return page(accepted
            ? `Check-in confirmed. Your next prompt is due in ${config.schedule.promptAfterHours} hours.`
            : 'Switch is not armed. Check-in was not recorded.');
        }
        if (path === '/health' && request.method === 'GET') {
          await state(env);
          return json({ ok: true });
        }
        return json({ error: 'Not found' }, 404);
      } catch (error) {
        console.error(error);
        return json({ error: 'Internal error' }, 500);
      }
    },
    async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
      await tick(env, epoch(), config);
    },
  };
}

export { tick, checkin, arm, verifyResend, formatDisplayTime };
