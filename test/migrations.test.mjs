import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMigrations, pendingSteps } from '../scripts/migration-plan.mjs';

const migrations = loadMigrations(fileURLToPath(new URL('../migrations/', import.meta.url)));
const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

function migrate(db) {
  const tables = new Map();
  for (const table of new Set(migrations.flatMap(migration => migration.steps.map(step => step.table)))) {
    tables.set(table, new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`)
      .all().map(row => row.name)));
  }
  const pending = pendingSteps(migrations, tables);
  for (const step of pending) db.exec(step.sql);
  return pending.map(step => step.kind === 'table' ? step.table : `${step.table}.${step.column}`);
}

test('migration plan repairs a partially migrated live schema', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema.replace('  sender TEXT,\n', ''));
    db.exec(`UPDATE switch_state SET status = 'released';
      INSERT INTO outbox (cycle_id, recipient, payload, idempotency_key, status, next_attempt_at)
      VALUES ('cycle', 'one@example.com', 'content', 'key', 'pending', 0)`);
    assert.deepEqual(migrate(db), ['outbox.sender']);
    assert.deepEqual(migrate(db), []);
    assert.deepEqual({ ...db.prepare('SELECT sender, payload FROM outbox').get() },
      { sender: null, payload: 'content' });
    assert.equal(db.prepare('SELECT status FROM switch_state').get().status, 'released');
  } finally { db.close(); }
});

test('migration plan applies all columns to an older schema', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema.replace('  sender TEXT,\n', '')
      .replace('  to_name TEXT,\n', '')
      .replace('  subject TEXT,\n', '')
      .replace('  policy_json TEXT,\n', '')
      .replace(/  location_[^\n]+\n/g, '')
      .replace('  release_recipients_json TEXT,\n', '  release_recipients_json TEXT\n'));
    assert.deepEqual(migrate(db), [
      'outbox.sender', 'switch_state.policy_json', 'outbox.to_name', 'outbox.subject',
      'switch_state.location_lat', 'switch_state.location_lon', 'switch_state.location_accuracy',
      'switch_state.location_fix_at_ms', 'switch_state.location_received_at_ms',
      'switch_state.location_revoked_at',
    ]);
    assert.deepEqual(migrate(db), []);
  } finally { db.close(); }
});

test('migration plan creates location history on an existing database', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema.replace(/CREATE TABLE IF NOT EXISTS location_fixes \([\s\S]*?\);\n/, ''));
    assert.deepEqual(migrate(db), ['location_fixes']);
    assert.deepEqual(migrate(db), []);
    db.prepare('INSERT INTO location_fixes (fix_at_ms, lat, lon, received_at_ms) VALUES (1, 1, 2, 3)').run();
  } finally { db.close(); }
});
