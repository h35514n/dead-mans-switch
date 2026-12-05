import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMigrations, pendingSteps } from './migration-plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const planOnly = process.argv[2] === '--plan';
if (process.argv.length > 3 || (process.argv[2] && !planOnly)) {
  throw new Error('Usage: node scripts/run-migrations.mjs [--plan]');
}
const migrations = loadMigrations(join(root, 'migrations'));
const wrangler = join(root, 'node_modules/.bin/wrangler');
const baseArgs = ['d1', 'execute', 'dead-mans-switch', '--remote', '--config',
  join(root, 'wrangler.jsonc'), '--yes', '--json'];

function execute(args) {
  const result = spawnSync(wrangler, [...baseArgs, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH ?? join(tmpdir(), 'dead-mans-switch-wrangler.log'),
      WRANGLER_SEND_METRICS: 'false',
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Wrangler D1 command failed: ${(result.stderr || result.stdout).trim()}`);
  }
  const response = JSON.parse(result.stdout);
  if (!Array.isArray(response) || response.some(item => !item.success)) {
    throw new Error(`Wrangler D1 command failed: ${result.stdout.trim()}`);
  }
  return response;
}

function columns(table) {
  const response = execute(['--command', `SELECT name FROM pragma_table_info('${table}')`]);
  return new Set(response[0].results.map(row => row.name));
}

const tables = new Map();
for (const table of new Set(migrations.flatMap(migration => migration.steps.map(step => step.table)))) {
  tables.set(table, columns(table));
}
if (migrations.flatMap(migration => migration.steps).some(step =>
  step.kind === 'column' && !tables.get(step.table)?.size)) {
  throw new Error('D1 schema is missing. Apply schema.sql before deploying.');
}

const pending = pendingSteps(migrations, tables);
for (const step of pending) {
  if (planOnly) {
    console.log(`Pending ${step.migration}: ${step.kind === 'table' ? step.table : `${step.table}.${step.column}`}`);
    continue;
  }
  try {
    execute(['--command', step.sql]);
  } catch (error) {
    // A concurrent deploy can add the column after the schema read.
    if (step.kind === 'table' ? !columns(step.table).size : !columns(step.table).has(step.column)) throw error;
  }
  tables.set(step.table, columns(step.table));
  console.log(`Applied ${step.migration}: ${step.kind === 'table' ? step.table : `${step.table}.${step.column}`}`);
}
if (!planOnly) console.log('D1 migrations are current.');
else if (pending.length === 0) console.log('No pending D1 migrations.');
