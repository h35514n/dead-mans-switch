export const SECRET_SPECS = [
  {
    key: 'TELEGRAM_BOT_TOKEN',
    description: 'Token from BotFather',
    optional: false,
    validate: noWhitespace,
  },
  {
    key: 'TELEGRAM_WEBHOOK_SECRET',
    description: 'Random string of letters, digits, _, and -',
    optional: false,
    validate: value => /^[A-Za-z0-9_-]+$/.test(value)
      ? null
      : 'must contain only letters, digits, underscores, and hyphens',
  },
  {
    key: 'RESEND_API_KEY',
    description: 'Resend API key',
    optional: false,
    validate: noWhitespace,
  },
  {
    key: 'RESEND_WEBHOOK_SECRET',
    description: 'Resend webhook signing secret (starts with whsec_)',
    optional: false,
    validate: value => value.startsWith('whsec_') && !/\s/.test(value) && value.length > 6
      ? null
      : 'must start with whsec_ and contain no whitespace',
  },
  {
    key: 'RECOVERY_TOKEN_SHA256',
    description: 'Lowercase 64-char SHA-256 hex digest of the recovery token',
    optional: false,
    validate: value => /^[a-f0-9]{64}$/i.test(value)
      ? null
      : 'must be a 64-character SHA-256 hex digest (not the raw recovery token)',
  },
  {
    key: 'HEALTHCHECK_PING_URL',
    description: 'Healthchecks.io HTTPS ping URL',
    optional: false,
    validate: validateHttpsUrl,
  },
  {
    key: 'LOCATION_INGEST_TOKEN',
    description: 'Overland upload bearer token (at least 32 chars)',
    optional: true,
    validate: minLength32,
  },
  {
    key: 'LOCATION_SHARE_SECRET',
    description: 'HMAC secret for whereabouts links (at least 32 chars)',
    optional: true,
    validate: minLength32,
  },
];

const SPEC_BY_KEY = new Map(SECRET_SPECS.map(spec => [spec.key, spec]));

function noWhitespace(value) {
  return /\s/.test(value) ? 'must not contain whitespace' : null;
}

function minLength32(value) {
  if (/\s/.test(value)) return 'must not contain whitespace';
  return value.length >= 32 ? null : 'must contain at least 32 characters';
}

function validateHttpsUrl(value) {
  if (/\s/.test(value) || !value.startsWith('https://')) return 'must be an HTTPS URL';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname) return 'must be an HTTPS URL';
  } catch {
    return 'must be an HTTPS URL';
  }
  return null;
}

function unquote(raw) {
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function looksLikePlaceholder(value) {
  return /^(REPLACE_WITH_|YOUR_|<.+>$)/i.test(value);
}

export function validateSecretValue(key, rawValue) {
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) return `Unknown secret key: ${key}`;
  const value = String(rawValue ?? '').trim();
  if (!value) return null;
  if (/[\r\n\x00-\x1f\x7f]/.test(value)) return `${key} contains invalid control characters`;
  if (looksLikePlaceholder(value)) return `${key} still contains a placeholder value`;
  const reason = spec.validate(value);
  return reason ? `${key} ${reason}` : null;
}

export function parseEnvFile(contents) {
  const entries = new Map();
  const lines = contents.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trimStart() : line;
    const separator = withoutExport.indexOf('=');
    if (separator <= 0) {
      throw new Error(`Invalid line ${index + 1}: expected KEY=VALUE`);
    }
    const key = withoutExport.slice(0, separator).trim();
    if (!SPEC_BY_KEY.has(key)) {
      throw new Error(`Unknown secret key on line ${index + 1}: ${key}`);
    }
    const rawValue = withoutExport.slice(separator + 1).trim();
    entries.set(key, unquote(rawValue));
  }
  return Object.fromEntries(entries);
}

export function selectSecretKeys(onlyKeys) {
  if (!onlyKeys || onlyKeys.length === 0) return SECRET_SPECS.map(spec => spec.key);
  for (const key of onlyKeys) {
    if (!SPEC_BY_KEY.has(key)) throw new Error(`Unknown secret key: ${key}`);
  }
  return SECRET_SPECS.map(spec => spec.key).filter(key => onlyKeys.includes(key));
}

export function planSecrets(entries, { strict = false, onlyKeys } = {}) {
  for (const key of Object.keys(entries)) {
    if (!SPEC_BY_KEY.has(key)) throw new Error(`Unknown secret key: ${key}`);
  }
  const targetKeys = selectSecretKeys(onlyKeys);
  const upload = {};
  const skipped = [];
  const errors = [];

  for (const key of targetKeys) {
    const raw = entries[key];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) {
      if (strict) errors.push(`${key} is empty`);
      else skipped.push(key);
      continue;
    }
    const error = validateSecretValue(key, value);
    if (error) errors.push(error);
    else upload[key] = value;
  }

  return { upload, skipped, errors };
}

export function populateEnvFile(contents, generators) {
  const lines = contents.split(/\r?\n/);
  const updated = [];
  const preserved = [];
  const values = {};
  const seen = new Set();

  const nextLines = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trimStart() : trimmed;
    const separator = withoutExport.indexOf('=');
    if (separator <= 0) return line;
    const key = withoutExport.slice(0, separator).trim();
    if (!Object.hasOwn(generators, key)) return line;
    seen.add(key);
    const current = unquote(withoutExport.slice(separator + 1).trim());
    if (current) {
      preserved.push(key);
      return line;
    }
    const generated = generators[key]();
    updated.push(key);
    values[key] = generated;
    return `${key}=${generated}`;
  });

  const missingKeys = Object.keys(generators).filter(key => !seen.has(key));
  if (missingKeys.length > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') nextLines.push('');
    for (const key of missingKeys) {
      const generated = generators[key]();
      updated.push(key);
      values[key] = generated;
      nextLines.push(`${key}=${generated}`);
    }
  }

  return {
    contents: `${nextLines.join('\n').replace(/\n*$/, '')}\n`,
    updated,
    preserved,
    values,
  };
}
