import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Experiment routes (real PG16)', () => {
  let admin: Pool; let pool: Pool; let built: ReturnType<typeof buildApp>;
  const dbName = `atlas_experiments_${Date.now()}`;
  const headers = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't1' };

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminDsn });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn); url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
      VALUES ('g-exp', 't1', '{"version":1,"nodes":[]}'::jsonb, 0, now())`);
    for (const version of [1, 2, 3]) {
      await pool.query(`INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
        VALUES ('g-exp', $1, 't1', '{}'::jsonb, now())`, [version]);
    }
    built = buildApp({ config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' }, pool });
  }, 120000);

  afterAll(async () => {
    if (built) { await built.app.close(); await built.db.destroy(); }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('creates experiment with explicit versions, computes arm stats, concludes and restores prior config', async () => {
    const bad = await built.app.inject({ method: 'POST', url: '/api/experiments', headers, payload: { graphId: 'g-exp' } });
    expect(bad.statusCode).toBe(422);
    const same = await built.app.inject({ method: 'POST', url: '/api/experiments', headers,
      payload: { graphId: 'g-exp', versionA: 1, versionB: 1, primaryMetric: 'run_error_rate' } });
    expect(same.statusCode).toBe(422);
    const created = await built.app.inject({ method: 'POST', url: '/api/experiments', headers,
      payload: { graphId: 'g-exp', versionA: 1, versionB: 2, trafficPercent: 20, primaryMetric: 'run_error_rate', minSamples: 2 } });
    expect(created.statusCode).toBe(200);
    const exp = created.json();
    expect(exp.id).toMatch(/^exp-\d+$/);
    expect(exp.status).toBe('running');
    expect(exp.priorConfig).toBeNull();

    const rollout = await built.app.inject({ method: 'GET', url: '/api/graphs/g-exp/rollout', headers });
    expect(rollout.json().stable).toBe(1);
    expect(rollout.json().candidate).toBe(2);
    expect(rollout.json().status).toBe('canary');
    const dup = await built.app.inject({ method: 'POST', url: '/api/experiments', headers,
      payload: { graphId: 'g-exp', versionA: 1, versionB: 2, primaryMetric: 'run_error_rate' } });
    expect(dup.statusCode).toBe(409);

    for (let i = 0; i < 8; i += 1) {
      await pool.query(`INSERT INTO monitoring_runs (id, tenant_id, graph_id, mode, status, started_at, finished_at, duration_ms, nodes, resolved_version, business)
        VALUES ($1, 't1', 'g-exp', 'live', 'completed', now(), now(), 10, '[]'::jsonb, 2, NULL)`, [`run-a-${i}`]);
    }
    for (let i = 0; i < 2; i += 1) {
      await pool.query(`INSERT INTO monitoring_runs (id, tenant_id, graph_id, mode, status, started_at, finished_at, duration_ms, nodes, resolved_version, business)
        VALUES ($1, 't1', 'g-exp', 'live', 'failed', now(), now(), 10, '[]'::jsonb, 1, NULL)`, [`run-b-${i}`]);
    }
    const detail = await built.app.inject({ method: 'GET', url: `/api/experiments/${exp.id}?mde=0.05`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().armStats.A.samples).toBe(2);
    expect(detail.json().armStats.B.samples).toBe(8);
    expect(detail.json().armStats.A.errorRate).toBe(1);
    expect(detail.json().splitActive).toBe(true);
    expect(detail.json().verdict.status).toBe('significant');
    expect(detail.json().verdict.winner).toBe('B');
    expect(detail.json().requiredSamples).toBeNull();

    const concluded = await built.app.inject({ method: 'POST', url: `/api/experiments/${exp.id}/conclude`, headers,
      payload: { action: 'adopt_b', reason: 'B wins' } });
    expect(concluded.statusCode).toBe(200);
    expect(concluded.json().status).toBe('concluded');
    expect(concluded.json().verdict.status).toBe('significant');
    const after = await built.app.inject({ method: 'GET', url: '/api/graphs/g-exp/rollout', headers });
    expect(after.json().status).toBe('full');
    const again = await built.app.inject({ method: 'POST', url: `/api/experiments/${exp.id}/conclude`, headers,
      payload: { action: 'adopt_a' } });
    expect(again.statusCode).toBe(409);
    const list = await built.app.inject({ method: 'GET', url: '/api/experiments?graphId=g-exp', headers });
    expect(list.json().experiments).toHaveLength(1);
  });
});