import { validateEmailMarkdown } from './markdown.ts';
import type { Timing } from './policy.ts';

export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  RESEND_API_KEY: string;
  RESEND_WEBHOOK_SECRET: string;
  RECOVERY_TOKEN_SHA256: string;
  HEALTHCHECK_PING_URL: string;
  LOCATION_INGEST_TOKEN?: string;
  LOCATION_SHARE_SECRET?: string;
}

export interface ReleaseRecipient {
  fromName: string;
  toName: string;
  toEmail: string;
  releaseSubject: string;
  message: string;
  locationLink?: boolean;
  linkLabel?: string;
}

export interface Copy {
  checkinButton: string;
  telegramPrompt: string;
  telegramReminder: string;
  ownerReminderSubject: string;
  ownerReminderText: string;
  testSubject: string;
  testNotice: string;
  testConfirmation: string;
}

export interface ReleaseConfig {
  fromEmail: string;
  owner: {
    telegramId: string;
    toName: string;
    toEmail: string;
    reminderFromName: string;
  };
  armingEnabled: boolean;
  displayTimeZone: string;
  displayTimeZoneLabel: string;
  schedule: Timing;
  copy: Copy;
  recipients: ReleaseRecipient[];
  locationBaseUrl?: string;
}

export interface ReleaseDelivery {
  recipient: string;
  toName: string | null;
  sender: string;
  subject: string;
  payload: string;
}

function object(value: unknown, setting: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${setting} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[], setting: string): void {
  const unexpected = Object.keys(value).filter(key => !keys.includes(key));
  if (unexpected.length) throw new Error(`${setting} has unknown field: ${unexpected[0]}`);
}

function requiredString(value: unknown, setting: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${setting} is required`);
  return value.trim();
}

function headerName(value: unknown, setting: string): string {
  const name = requiredString(value, setting);
  if (/[<>,"\\;:\x00-\x1f\x7f]/.test(name)) throw new Error(`${setting} has invalid characters`);
  return name;
}

export function emailAddress(value: unknown, setting: string): string {
  const address = requiredString(value, setting);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
    throw new Error(`${setting} must contain a bare email address`);
  }
  return address.toLowerCase();
}

export function formatMailbox(name: string | null, address: string): string {
  return name ? `${name} <${address}>` : address;
}

function hours(value: unknown, setting: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error(`${setting} must be a positive whole number`);
  }
  return value as number;
}

function telegramId(value: unknown): string {
  const id = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value) : requiredString(value, 'owner.telegram_id');
  if (!/^[1-9]\d*$/.test(id)) throw new Error('owner.telegram_id must be a positive numeric ID');
  return id;
}

function copyField(value: unknown, setting: string, allowHours = false): string {
  const text = requiredString(value, setting);
  for (const match of text.matchAll(/{{([^{}]+)}}/g)) {
    if (!allowHours || match[1] !== 'hours_until_release') {
      throw new Error(`${setting} has an unsupported placeholder`);
    }
  }
  return text;
}

export function renderDeadlineCopy(template: string, hoursUntilRelease: number): string {
  return template.replaceAll('{{hours_until_release}}', String(hoursUntilRelease));
}

function httpsUrl(value: unknown, setting: string): string {
  const input = requiredString(value, setting);
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error(`${setting} must be an HTTPS URL`); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || /\s/.test(input)) {
    throw new Error(`${setting} must be an HTTPS URL`);
  }
  return input;
}

export function parseReleaseConfig(value: unknown): ReleaseConfig {
  const root = object(value, 'Configuration');
  exactKeys(root, ['from_email', 'owner', 'arming_enabled', 'display_time_zone',
    'display_time_zone_label', 'schedule', 'copy', 'recipient_emails', 'location_base_url'], 'Configuration');
  const fromEmail = emailAddress(root.from_email, 'from_email');
  const ownerValue = object(root.owner, 'owner');
  exactKeys(ownerValue, ['telegram_id', 'to_name', 'to_email', 'reminder_from_name'], 'owner');
  const owner = {
    telegramId: telegramId(ownerValue.telegram_id),
    toName: headerName(ownerValue.to_name, 'owner.to_name'),
    toEmail: emailAddress(ownerValue.to_email, 'owner.to_email'),
    reminderFromName: headerName(ownerValue.reminder_from_name, 'owner.reminder_from_name'),
  };
  if (typeof root.arming_enabled !== 'boolean') throw new Error('arming_enabled must be true or false');
  const displayTimeZone = requiredString(root.display_time_zone, 'display_time_zone');
  try { new Intl.DateTimeFormat('en-US', { timeZone: displayTimeZone }); }
  catch { throw new Error('display_time_zone must be a valid IANA time zone'); }
  const displayTimeZoneLabel = headerName(root.display_time_zone_label, 'display_time_zone_label');
  const scheduleValue = object(root.schedule, 'schedule');
  exactKeys(scheduleValue, ['check_in_every_hours', 'reminder_delay_hours', 'release_delay_after_reminder_hours'], 'schedule');
  const checkInEveryHours = hours(scheduleValue.check_in_every_hours, 'schedule.check_in_every_hours');
  const reminderDelayHours = hours(scheduleValue.reminder_delay_hours, 'schedule.reminder_delay_hours');
  const releaseDelayAfterReminderHours = hours(scheduleValue.release_delay_after_reminder_hours, 'schedule.release_delay_after_reminder_hours');
  const schedule = {
    promptAfterHours: checkInEveryHours,
    reminderAfterHours: checkInEveryHours + reminderDelayHours,
    releaseAfterHours: checkInEveryHours + reminderDelayHours + releaseDelayAfterReminderHours,
  };
  if (!Number.isSafeInteger(schedule.releaseAfterHours)) {
    throw new Error('Schedule total hours exceed safe integer limits');
  }
  const copyValue = object(root.copy, 'copy');
  exactKeys(copyValue, ['checkin_button', 'telegram_prompt', 'telegram_reminder',
    'owner_reminder_subject', 'owner_reminder_text', 'test_subject',
    'test_notice', 'test_confirmation'], 'copy');
  const copy = {
    checkinButton: copyField(copyValue.checkin_button, 'copy.checkin_button'),
    telegramPrompt: copyField(copyValue.telegram_prompt, 'copy.telegram_prompt', true),
    telegramReminder: copyField(copyValue.telegram_reminder, 'copy.telegram_reminder', true),
    ownerReminderSubject: copyField(copyValue.owner_reminder_subject, 'copy.owner_reminder_subject'),
    ownerReminderText: copyField(copyValue.owner_reminder_text, 'copy.owner_reminder_text', true),
    testSubject: copyField(copyValue.test_subject, 'copy.test_subject'),
    testNotice: copyField(copyValue.test_notice, 'copy.test_notice'),
    testConfirmation: copyField(copyValue.test_confirmation, 'copy.test_confirmation'),
  };
  if (!/test/i.test(copy.testNotice) || !/no release/i.test(copy.testNotice)) {
    throw new Error('copy.test_notice must identify a test and state that no release occurred');
  }
  if (!Array.isArray(root.recipient_emails) || root.recipient_emails.length === 0) {
    throw new Error('Configuration needs at least one recipient');
  }
  const recipients = root.recipient_emails.map((entry, index): ReleaseRecipient => {
    const setting = `recipient_emails[${index}]`;
    const item = object(entry, setting);
    exactKeys(item, ['from_name', 'to_name', 'to_email', 'subject', 'body', 'location_link', 'link_label'], setting);
    if (item.location_link !== undefined && typeof item.location_link !== 'boolean') {
      throw new Error(`${setting}.location_link must be true or false`);
    }
    if (item.location_link === true && item.link_label === undefined) {
      throw new Error(`${setting}.link_label is required when location_link is true`);
    }
    if (item.location_link !== true && item.link_label !== undefined) {
      throw new Error(`${setting}.link_label is only allowed when location_link is true`);
    }
    const message = requiredString(item.body, `${setting}.body`);
    validateEmailMarkdown(message, `${setting}.body`);
    return {
      fromName: headerName(item.from_name, `${setting}.from_name`),
      toName: headerName(item.to_name, `${setting}.to_name`),
      toEmail: emailAddress(item.to_email, `${setting}.to_email`),
      releaseSubject: copyField(item.subject, `${setting}.subject`),
      message,
      locationLink: item.location_link === true,
      linkLabel: item.link_label === undefined ? undefined : copyField(item.link_label, `${setting}.link_label`),
    };
  });
  if (new Set(recipients.map(entry => entry.toEmail)).size !== recipients.length) {
    throw new Error('Recipient addresses must be unique');
  }
  const locationBaseUrl = root.location_base_url === undefined ? undefined
    : httpsUrl(root.location_base_url, 'location_base_url').replace(/\/$/, '');
  if (locationBaseUrl) {
    const url = new URL(locationBaseUrl);
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error('location_base_url must be an HTTPS origin without a path, query, or fragment');
    }
  }
  if (recipients.some(entry => entry.locationLink) && !locationBaseUrl) {
    throw new Error('location_base_url is required when location_link is true');
  }
  return { fromEmail, owner, armingEnabled: root.arming_enabled, displayTimeZone,
    displayTimeZoneLabel, schedule, copy, recipients, locationBaseUrl };
}

export function releaseDeliveries(
  config: ReleaseConfig,
  locationUrl?: string,
  lastHeardFrom?: string,
): ReleaseDelivery[] {
  return config.recipients.map(entry => {
    if (entry.locationLink && !locationUrl) throw new Error('Location URL is missing');
    if (entry.locationLink && !entry.linkLabel) throw new Error('Link label is missing');
    const footer = [
      ...(lastHeardFrom ? [`Last heard from: ${lastHeardFrom}`] : []),
      ...(entry.locationLink && locationUrl ? [`${entry.linkLabel}\n${locationUrl}`] : []),
    ];
    return {
      recipient: entry.toEmail,
      toName: entry.toName,
      sender: formatMailbox(entry.fromName, config.fromEmail),
      subject: entry.releaseSubject,
      payload: footer.length ? `${entry.message}\n\n${footer.join('\n')}` : entry.message,
    };
  });
}

export function validateConfiguration(env: Env, config: ReleaseConfig, requireLocationSecrets = true): void {
  if (!config.recipients.length) throw new Error('Configuration needs at least one recipient');
  for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET',
    'RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET', 'RECOVERY_TOKEN_SHA256',
    'HEALTHCHECK_PING_URL'] as const) {
    if (!env[key]) throw new Error(`${key} is required`);
  }
  if (!/^https:\/\//.test(env.HEALTHCHECK_PING_URL)) throw new Error('Heartbeat URL must use HTTPS');
  if (!/^[a-f0-9]{64}$/i.test(env.RECOVERY_TOKEN_SHA256)) throw new Error('Recovery token hash must be SHA-256 hex');
  if (requireLocationSecrets && config.recipients.some(entry => entry.locationLink)) {
    if (!env.LOCATION_INGEST_TOKEN || env.LOCATION_INGEST_TOKEN.length < 32) {
      throw new Error('LOCATION_INGEST_TOKEN must contain at least 32 characters');
    }
    if (!env.LOCATION_SHARE_SECRET || env.LOCATION_SHARE_SECRET.length < 32) {
      throw new Error('LOCATION_SHARE_SECRET must contain at least 32 characters');
    }
  }
}
