import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  parseEnvFile,
  planSecrets,
  SECRET_SPECS,
  selectSecretKeys,
  validateSecretValue,
} from './secrets-plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const wrangler = join(root, 'node_modules/.bin/wrangler');
const wranglerConfig = join(root, 'wrangler.jsonc');

function parseArgs(argv) {
  const options = {
    plan: false,
    prompt: false,
    all: false,
    strict: false,
    yes: false,
    file: null,
    onlyKeys: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--plan' || arg === '--dry-run') options.plan = true;
    else if (arg === '--prompt') options.prompt = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--file') {
      const value = argv[++i];
      if (!value) throw new Error('--file requires a path');
      options.file = value;
    } else if (arg === '--only') {
      const value = argv[++i];
      if (!value) throw new Error('--only requires comma-separated secret names');
      options.onlyKeys = value.split(',').map(item => item.trim()).filter(Boolean);
    } else {
      throw new Error(
        'Usage: node scripts/push-secrets.mjs [--plan] [--prompt] [--all] [--strict] [--yes] [--file PATH] [--only KEY1,KEY2]',
      );
    }
  }
  return options;
}

function wranglerEnv() {
  return {
    ...process.env,
    WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH ?? join(tmpdir(), 'dead-mans-switch-wrangler.log'),
    WRANGLER_SEND_METRICS: 'false',
  };
}

function runWrangler(args, input) {
  const result = spawnSync(wrangler, args, {
    cwd: root,
    encoding: 'utf8',
    env: wranglerEnv(),
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw result.error;
  return result;
}

function listRemoteSecretNames() {
  const result = runWrangler(['secret', 'list', '--config', wranglerConfig, '--format', 'json']);
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.map(item => item?.name).filter(name => typeof name === 'string'));
  } catch {
    return null;
  }
}

async function promptForSecrets(targetKeys, remoteSet, includeAll) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('No .secrets.env file found and stdin/stdout is not a TTY; create .secrets.env (`npm run setup`) or pass --file PATH.');
  }
  const keysToAsk = remoteSet && !includeAll
    ? targetKeys.filter(key => !remoteSet.has(key))
    : targetKeys;

  if (keysToAsk.length === 0) {
    console.log('All selected secrets are already set in Cloudflare. Pass --all or --only KEY to update existing secrets.');
    return {};
  }

  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  const specs = new Map(SECRET_SPECS.map(spec => [spec.key, spec]));
  const collected = {};

  try {
    console.log('Enter values for each secret (input is hidden; press Enter to skip):');
    for (const key of keysToAsk) {
      const spec = specs.get(key);
      const status = remoteSet ? (remoteSet.has(key) ? 'already set' : 'missing') : 'unknown';
      while (true) {
        muted = false;
        process.stdout.write(`${key} [${status}${spec?.optional ? ', optional' : ''}] (${spec?.description ?? ''}): `);
        muted = true;
        const answer = await rl.question('');
        muted = false;
        process.stdout.write('\n');
        const trimmed = answer.trim();
        if (!trimmed) break;
        const error = validateSecretValue(key, trimmed);
        if (error) {
          console.error(`  Invalid: ${error}`);
          continue;
        }
        collected[key] = trimmed;
        break;
      }
    }
  } finally {
    muted = false;
    rl.close();
  }
  return collected;
}

async function confirmUpload(keys) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`Upload ${keys.length} secret(s) (${keys.join(', ')}) to Cloudflare? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(wranglerConfig)) {
    throw new Error('wrangler.jsonc is missing; copy wrangler.example.jsonc and fill in your D1 database ID.');
  }

  const defaultSecretsFile = join(root, '.secrets.env');
  const filePath = options.file ? resolve(root, options.file) : defaultSecretsFile;
  let entries;

  if (!options.prompt && (options.file || existsSync(defaultSecretsFile))) {
    if (!existsSync(filePath)) {
      throw new Error(`Secret file not found: ${filePath}`);
    }
    const mode = statSync(filePath).mode & 0o077;
    if (mode !== 0) {
      console.warn(`Warning: ${filePath} is readable by group/others; consider running \`chmod 600 ${filePath}\`.`);
    }
    entries = parseEnvFile(readFileSync(filePath, 'utf8'));
  } else {
    const targetKeys = selectSecretKeys(options.onlyKeys);
    const remoteSet = options.plan ? null : listRemoteSecretNames();
    if (!options.plan && remoteSet === null) {
      console.warn('Could not read existing secrets from Cloudflare; prompting for all selected keys.');
    }
    if (options.plan) {
      console.log(`Interactive fallback would prompt for: ${targetKeys.join(', ')}`);
      return;
    }
    entries = await promptForSecrets(targetKeys, remoteSet, options.all || Boolean(options.onlyKeys));
  }

  const plan = planSecrets(entries, { strict: options.strict, onlyKeys: options.onlyKeys });
  if (plan.errors.length > 0) {
    throw new Error(`Invalid secret configuration:\n- ${plan.errors.join('\n- ')}`);
  }

  const uploadKeys = Object.keys(plan.upload);
  if (plan.skipped.length > 0) {
    console.log(`Skipped blank secret(s): ${plan.skipped.join(', ')}`);
  }
  if (uploadKeys.length === 0) {
    console.log('No non-empty secrets to upload.');
    return;
  }

  console.log(`Ready to upload ${uploadKeys.length} secret(s): ${uploadKeys.join(', ')}`);
  if (options.plan) return;

  if (!options.yes && !await confirmUpload(uploadKeys)) {
    console.log('Aborted without uploading secrets.');
    return;
  }

  const result = runWrangler(
    ['secret', 'bulk', '--config', wranglerConfig],
    JSON.stringify(plan.upload),
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    throw new Error(`wrangler secret bulk exited with status ${result.status}`);
  }
}

await main();
