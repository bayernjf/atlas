import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Shadow run routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_shadow_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let operatorA: { authorization: string };
  let adminB: { authorization: string };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
    });
    const login = async (username: string, password: string) => {
      const resp = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(resp.statusCode).toBe(200);
      return { authorization: `Bearer ${resp.json().token as string}` };
    };
    operatorA = await login('operator-a', 'operator123');
    adminB = await login('admin-b', 'admin123');
    await pool.query(
      `INSERT INTO shadow_runs (tenant_id, id, seq, graph_id, inputs, status, decisions, tool_intents,
         trace_id, auto_action, comparison, created_at) VALUES
       ('t1', 'sr-1', 1, 'g1', '{"q":1}'::jsonb, 'completed', '[]'::jsonb, '[]'::jsonb, 'tr-1', 'refunded',
        '{"match":null,"auto_action":"refunded","human_action":null,"diffs":[]}'::jsonb, '2026-01-01T00:00:00Z'),
       ('t1', 'sr-2', 2, 'g2', NULL, 'error', '[]'::jsonb, '[]'::jsonb, 'tr-2', NULL,
        '{"match":null,"auto_action":null,"human_action":null,"diffs":[]}'::jsonb, '2026-01-02T00:00:00Z')`,
    );
  }, 120000);

  afterAll(async () => {
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('lists newest first, filters by graph and clamps limit', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/shadow-runs', headers: operatorA });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((r: { id: string }) => r.id)).toEqual(['sr-2', 'sr-1']);
    const filtered = await built.app.inject({ method: 'GET', url: '/api/shadow-runs?graph_id=g1&limit=1', headers: operatorA });
    expect(filtered.json().items).toHaveLength(1);
    expect(filtered.json().items[0].inputs).toEqual({ q: 1 });
    expect((await built.app.inject({ method: 'GET', url: '/api/shadow-runs/sr-2', headers: operatorA })).json()).toMatchObject({ id: 'sr-2', error: null, auto_action: null });
    expect((await built.app.inject({ method: 'GET', url: '/api/shadow-runs/sr-1', headers: adminB })).statusCode).toBe(404);
  });

  it('attaches a human outcome and recomputes comparison with aliases', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/shadow-runs/sr-1/compare', headers: operatorA, payload: { human_outcome: { action: ' ' } } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/shadow-runs/missing/compare', headers: operatorA, payload: { human_outcome: { action: 'refunded' } } })).statusCode).toBe(404);
    const matched = await built.app.inject({
      method: 'POST', url: '/api/shadow-runs/sr-1/compare', headers: operatorA,
      payload: { human_outcome: { action: 'approve_refund', note: 'ok' } },
    });
    expect(matched.statusCode).toBe(200);
    expect(matched.json().human_outcome).toEqual({ action: 'approve_refund', note: 'ok' });
    expect(matched.json().comparison).toEqual({ match: true, auto_action: 'refunded', human_action: 'refunded', diffs: [] });
    const mismatch = await built.app.inject({
      method: 'POST', url: '/api/shadow-runs/sr-1/compare', headers: operatorA,
      payload: { human_outcome: { action: 'human_review' } },
    });
    expect(mismatch.json().comparison).toEqual({
      match: false, auto_action: 'refunded', human_action: 'human_review',
      diffs: ['系统本会 refunded，人工实际 human_review'],
    });
    const unknownAuto = await built.app.inject({
      method: 'POST', url: '/api/shadow-runs/sr-2/compare', headers: operatorA,
      payload: { human_outcome: { action: 'refunded' } },
    });
    expect(unknownAuto.json().comparison.match).toBeNull();
  });
});
