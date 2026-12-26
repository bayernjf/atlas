import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const atlasRoot = resolve(here, '../..');
const migrationsDir = resolve(atlasRoot, 'db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

function dbDsn(dbName: string): string {
  const url = new URL(adminDsn);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function pyDsn(dbName: string): string {
  const url = new URL(adminDsn);
  return `postgresql+psycopg://${url.username}:${url.password}@${url.host}/${dbName}`;
}

function dumpSchema(dbName: string): string {
  let out: string;
  const container = process.env.ATLAS_TEST_DOCKER_CONTAINER;
  if (container) {
    out = execFileSync(
      'docker',
      ['exec', container, 'pg_dump', '-U', 'loom', '-d', dbName, '--schema-only', '--no-owner', '--no-privileges'],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
    );
  } else {
    try {
      out = execFileSync(
        'pg_dump',
        ['--schema-only', '--no-owner', '--no-privileges', dbDsn(dbName)],
        { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      out = execFileSync(
        'docker',
        ['exec', 'infra-postgres-1', 'pg_dump', '-U', 'loom', '-d', dbName, '--schema-only', '--no-owner', '--no-privileges'],
        { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      );
    }
  }
  return out
    .split('\n')
    .filter((line) => !line.startsWith('\\restrict') && !line.startsWith('\\unrestrict'))
    .join('\n');
}

describe('Atlas S0 T3 Python vs TS migration runner (real PG16)', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const tsDb = `atlas_l0_ts_${suffix}`;
  const pyDb = `atlas_l0_py_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let tsPool: Pool;
  let pyPool: Pool;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${tsDb}`);
    await admin.query(`CREATE DATABASE ${pyDb}`);
    tsPool = new Pool({ connectionString: dbDsn(tsDb) });
    pyPool = new Pool({ connectionString: dbDsn(pyDb) });
  }, 60000);

  afterAll(async () => {
    if (tsPool) await tsPool.end();
    if (pyPool) await pyPool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${tsDb}`);
    await admin.query(`DROP DATABASE IF EXISTS ${pyDb}`);
    await admin.end();
  }, 60000);

  it('applies 001→061 on both runners with identical schema and idempotent rerun', async () => {
    const processed = await applyPending(tsPool, migrationsDir);
    expect(processed.length).toBe(61);
    expect(processed.at(-1)).toBe('061_a2a_tasks.sql');
    expect(await applyPending(tsPool, migrationsDir)).toEqual([]);

    const python = process.env.ATLAS_TEST_PYTHON ?? resolve(atlasRoot, '.venv/bin/python');
    expect(existsSync(python)).toBe(true);
    const script = [
      'import sys\nfrom pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(resolve(atlasRoot, 'src'))})`,
      'from sqlalchemy import create_engine',
      'from atlas.storage.migrations import apply_pending',
      'engine = create_engine(sys.argv[1])',
      'processed = apply_pending(engine, Path(sys.argv[2]))',
      'print(len(processed))',
      'print(processed[-1] if processed else "")',
      'print(len(apply_pending(engine, Path(sys.argv[2]))))',
    ].join('\n');
    const pyOut = execFileSync(
      python,
      ['-c', script, pyDsn(pyDb), migrationsDir],
      { encoding: 'utf8', cwd: atlasRoot },
    ).trim().split('\n');
    expect(pyOut).toEqual(['61', '061_a2a_tasks.sql', '0']);

    const tsDump = dumpSchema(tsDb);
    const pyDump = dumpSchema(pyDb);
    expect(tsDump).toBe(pyDump);

    const tsRows = await tsPool.query<{ version: string; applied_at: string }>(
      'SELECT version, applied_at FROM schema_migrations ORDER BY version',
    );
    const pyRows = await pyPool.query<{ version: string; applied_at: string }>(
      'SELECT version, applied_at FROM schema_migrations ORDER BY version',
    );
    expect(tsRows.rows.map((row) => row.version)).toEqual(pyRows.rows.map((row) => row.version));
    expect(tsRows.rows).toHaveLength(61);
    expect(tsRows.rows.every((row) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/.test(row.applied_at))).toBe(true);
  }, 120000);

  it('supports markExisting without executing SQL', async () => {
    const existingDb = `atlas_l0_mark_${suffix}`;
    await admin.query(`CREATE DATABASE ${existingDb}`);
    const pool = new Pool({ connectionString: dbDsn(existingDb) });
    try {
      const processed = await applyPending(pool, migrationsDir, { markExisting: true });
      expect(processed.length).toBe(61);
      const tables = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'",
      );
      expect(tables.rows[0]?.count).toBe('1'); // schema_migrations only
    } finally {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${existingDb}`);
    }
  }, 60000);
});
