import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Pool } from 'pg';

/**
 * Compatible with Atlas Python `src/atlas/storage/migrations.py`:
 * - ordered `db/migrations/*.sql`, each applied in its own transaction
 * - recorded in `schema_migrations(version text primary key, applied_at text)`
 * - failure rolls back without recording; `markExisting` records only.
 */
export const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
)`;

export async function listMigrationVersions(migrationsDir: string): Promise<string[]> {
  const entries = await readdir(migrationsDir);
  return entries.filter((name) => name.endsWith('.sql')).sort();
}

function pythonIsoNow(): string {
  // Match Python's datetime.now(timezone.utc).isoformat() shape (6 fractional digits).
  return new Date().toISOString().replace('Z', '000+00:00');
}

export async function appliedVersions(pool: Pool): Promise<Set<string>> {
  const result = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  return new Set(result.rows.map((row) => row.version));
}

export async function ensureSchemaMigrations(pool: Pool): Promise<void> {
  await pool.query(SCHEMA_MIGRATIONS_DDL);
}

export async function applyPending(
  pool: Pool,
  migrationsDir: string,
  options: { markExisting?: boolean } = {},
): Promise<string[]> {
  await ensureSchemaMigrations(pool);
  const already = await appliedVersions(pool);
  const all = await listMigrationVersions(migrationsDir);
  const pending = all.filter((version) => !already.has(version));
  const processed: string[] = [];

  for (const version of pending) {
    const sql = await readFile(join(migrationsDir, version), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!options.markExisting) {
        await client.query(sql);
      }
      await client.query(
        'INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)',
        [version, pythonIsoNow()],
      );
      await client.query('COMMIT');
      processed.push(version);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return processed;
}
