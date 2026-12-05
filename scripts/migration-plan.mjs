import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function loadMigrations(directory) {
  return readdirSync(directory)
    .filter(name => name.endsWith('.sql'))
    .sort()
    .map(name => {
      if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) {
        throw new Error(`Invalid migration filename: ${name}`);
      }
      const source = readFileSync(join(directory, name), 'utf8')
        .replace(/^\s*--.*$/gm, '');
      const statements = source.split(';').map(statement => statement.trim()).filter(Boolean);
      if (statements.length === 0) throw new Error(`Empty migration: ${name}`);
      return {
        name,
        steps: statements.map(statement => {
          const column = /^ALTER\s+TABLE\s+([a-z_][a-z0-9_]*)\s+ADD\s+COLUMN\s+([a-z_][a-z0-9_]*)\s+(.+)$/is.exec(statement);
          if (column) return { kind: 'column', table: column[1], column: column[2], sql: `${statement};` };
          const table = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s*\([\s\S]+\)$/i.exec(statement);
          if (table) return { kind: 'table', table: table[1], sql: `${statement};` };
          throw new Error(`Unsupported migration statement in ${name}: ${statement}`);
        }),
      };
    });
}

export function pendingSteps(migrations, columnsByTable) {
  return migrations.flatMap(migration => migration.steps
    .filter(step => step.kind === 'table'
      ? !columnsByTable.get(step.table)?.size
      : !columnsByTable.get(step.table)?.has(step.column))
    .map(step => ({ ...step, migration: migration.name })));
}
