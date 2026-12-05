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
          const match = /^ALTER\s+TABLE\s+([a-z_][a-z0-9_]*)\s+ADD\s+COLUMN\s+([a-z_][a-z0-9_]*)\s+(.+)$/is.exec(statement);
          if (!match) throw new Error(`Unsupported migration statement in ${name}: ${statement}`);
          return { table: match[1], column: match[2], sql: `${statement};` };
        }),
      };
    });
}

export function pendingSteps(migrations, columnsByTable) {
  return migrations.flatMap(migration => migration.steps
    .filter(step => !columnsByTable.get(step.table)?.has(step.column))
    .map(step => ({ ...step, migration: migration.name })));
}
