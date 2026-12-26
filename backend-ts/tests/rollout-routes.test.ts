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

describe('Rollout routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_rollout_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;

  const t1 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't1' };
  const t2 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't2' };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);

    for (const [id, tenant] of [['g-two', 't1'], ['g-one', 't1'], ['g-draft', 't1'], ['g-t2', 't2']]) {
      await pool.query(
        `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
         VALUES ($1, $2, '{"version":1,"nodes":[]}'::jsonb, 0, '2026-10-01T00:00:00+00:00')`,
        [id, tenant],
      );
    }
    for (const [graphId, version, tenant] of [
      ['g-two', 1, 't1'], ['g-two', 2, 't1'], ['g-one', 1, 't1'], ['g-t2', 1, 't2'],
    ] as const) {
      await pool.query(
        `INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
         VALUES ($1, $2, $3, '{"version":1,"nodes":[]}'::jsonb, '2026-10-01T00:00:00+00:00')`,
        [graphId, version, tenant],
      );
    }
    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
    });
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

  async function login(username: string, password: string): Promise<{ authorization: string }> {
    const response = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username, password },
    });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().token as string}` };
  }

  const config = { strategy: 'progressive', rules: [{ to: 'canary', percent: 100 }] };

  it('returns idle projection, validates config, enforces graph existence and auth', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/g-draft/rollout' })).statusCode).toBe(401);
    const resp = await built.app.inject({ method: 'GET', url: '/api/graphs/g-draft/rollout', headers: t1 });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual({
      graphId: 'g-draft', status: 'idle', config: null, stable: null, candidate: null,
      startedAt: null, rolledBackAt: null, rollbackReason: null, rollbackActor: null,
      traffic: { stable: 0, candidate: 0, segments: { internal: 0, lowValueBucket: 0, canary: 0, full: 0, fallback: 0 } },
    });
    const missing = await built.app.inject({ method: 'GET', url: '/api/graphs/g-404/rollout', headers: t1 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ detail: 'Graph 不存在：g-404' });
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/g-t2/rollout', headers: t1 })).statusCode).toBe(404);

    const notObject = await built.app.inject({ method: 'PUT', url: '/api/graphs/g-draft/rollout', headers: t1 });
    expect(notObject.statusCode).toBe(422);
    expect(notObject.json()).toEqual({ detail: 'rollout 配置必须是 JSON 对象' });
    const bad = await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-draft/rollout', headers: t1,
      payload: { strategy: 'canary', rules: [{ to: 'canary', percent: 101 }] },
    });
    expect(bad.statusCode).toBe(422);
    expect(String(bad.json().detail)).toContain('灰度配置非法');
    for (const payload of [
      { rules: [{ to: 'canary', percent: 10 }, { to: 'canary', percent: 20 }] },
      { rules: [{ to: 'canary', percent: 10 }, { to: 'internal', tenants: ['t1'] }] },
      { rules: [{ to: 'lowValueBucket', field: 'order.amount', value: 10 }] },
      { gate: { metrics: [{ id: 'run_error_rate', threshold: 0.1 }, { id: 'run_error_rate', threshold: 0.2 }] } },
    ]) {
      expect((await built.app.inject({ method: 'PUT', url: '/api/graphs/g-draft/rollout', headers: t1, payload })).statusCode).toBe(422);
    }

    const valid = await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-draft/rollout', headers: t1, payload: config,
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toMatchObject({
      graphId: 'g-draft', status: 'idle',
      config: {
        strategy: 'progressive',
        rules: [{ to: 'canary', percent: 100 }],
        gate: { observeMinutes: 60, autoRollback: true, minSamples: 3, metrics: [] },
        inFlightPolicy: 'pin-to-version',
      },
    });
    const fullConfig = await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-draft/rollout', headers: t1,
      payload: {
        rules: [
          { to: 'internal', tenants: ['t1'] },
          { to: 'lowValueBucket', field: 'payload.amount', op: '<=', value: 100, percent: 50 },
          { to: 'canary', percent: 10 },
          { to: 'full' },
        ],
        gate: {
          observeMinutes: 30, autoRollback: false, minSamples: 5,
          metrics: [{ id: 'run_error_rate', threshold: 0.02, compareWith: 1, minSamples: 4 }],
        },
      },
    });
    expect(fullConfig.statusCode).toBe(200);
    expect(fullConfig.json().config.rules[1]).toEqual({
      to: 'lowValueBucket', field: 'payload.amount', op: '<=', value: 100, percent: 50,
    });
    expect(fullConfig.json().config.gate.metrics[0]).toEqual({
      id: 'run_error_rate', threshold: 0.02, compareWith: 1, minSamples: 4,
    });
  });

  it('runs the full rollout state machine with 409 transitions and idempotent rollback/reset', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/graphs/g-one/rollout/start', headers: t1 })).statusCode).toBe(409);
    const configured = await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-one/rollout', headers: t1, payload: config,
    });
    expect(configured.statusCode).toBe(200);
    const tooFew = await built.app.inject({ method: 'POST', url: '/api/graphs/g-one/rollout/start', headers: t1 });
    expect(tooFew.statusCode).toBe(409);
    expect(tooFew.json()).toEqual({ detail: '发布版本不足 2 个：canary 需要 stable 与 candidate 两个发布版' });

    expect((await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-two/rollout', headers: t1, payload: config,
    })).statusCode).toBe(200);
    const started = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/start', headers: t1 });
    expect(started.statusCode).toBe(200);
    const body = started.json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'canary', stable: 1, candidate: 2 });
    expect(typeof body.startedAt).toBe('string');
    expect((await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/start', headers: t1 })).statusCode).toBe(409);

    const promoted = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/promote', headers: t1 });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().status).toBe('full');
    expect((await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/promote', headers: t1 })).statusCode).toBe(409);

    const first = await built.app.inject({
      method: 'POST', url: '/api/graphs/g-two/rollout/rollback', headers: t1, payload: { reason: 'first' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      status: 'rolled_back', rollbackReason: 'first', rollbackActor: 'manual',
    });
    expect(typeof first.json().rolledBackAt).toBe('string');
    const second = await built.app.inject({
      method: 'POST', url: '/api/graphs/g-two/rollout/rollback', headers: t1, payload: { reason: 'second' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().rollbackReason).toBe('first');

    const afterReset = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/reset', headers: t1 });
    expect(afterReset.statusCode).toBe(200);
    expect(afterReset.json()).toMatchObject({
      status: 'idle', stable: null, candidate: null, startedAt: null,
      rolledBackAt: null, rollbackReason: null, rollbackActor: null,
      traffic: { stable: 0, candidate: 0 },
    });
    expect(afterReset.json().config.rules[0].to).toBe('canary');
    const restarted = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/start', headers: t1 });
    expect(restarted.statusCode).toBe(200);
    expect(restarted.json()).toMatchObject({ status: 'canary', stable: 1, candidate: 2 });
    const promotedAgain = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/promote', headers: t1 });
    expect(promotedAgain.json().status).toBe('full');
    const fullReset = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/reset', headers: t1 });
    expect(fullReset.json().status).toBe('idle');
    const idempotent = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/reset', headers: t1 });
    expect(idempotent.statusCode).toBe(200);
    expect(idempotent.json().status).toBe('idle');
    expect((await built.app.inject({ method: 'POST', url: '/api/graphs/g-404/rollout/reset', headers: t1 })).statusCode).toBe(404);
    expect((await built.app.inject({
      method: 'POST', url: '/api/graphs/g-404/rollout/rollback', headers: t1, payload: {},
    })).statusCode).toBe(409);
  });

  it('enforces viewer read-only vs operator/admin writes and cross-tenant isolation', async () => {
    const viewer = await login('viewer-a', 'viewer123');
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/g-two/rollout', headers: viewer })).statusCode).toBe(200);
    for (const [method, path] of [
      ['PUT', '/api/graphs/g-two/rollout'],
      ['POST', '/api/graphs/g-two/rollout/start'],
      ['POST', '/api/graphs/g-two/rollout/promote'],
      ['POST', '/api/graphs/g-two/rollout/rollback'],
      ['POST', '/api/graphs/g-two/rollout/reset'],
    ] as const) {
      const response = await built.app.inject({
        method, url: path, headers: viewer, ...(method === 'PUT' ? { payload: config } : {}),
      });
      expect(response.statusCode, `${method} ${path}`).toBe(403);
    }

    const operator = await login('operator-a', 'operator123');
    expect((await built.app.inject({
      method: 'PUT', url: '/api/graphs/g-two/rollout', headers: operator, payload: config,
    })).statusCode).toBe(200);
    expect((await built.app.inject({
      method: 'POST', url: '/api/graphs/g-two/rollout/start', headers: operator,
    })).statusCode).toBe(200);
    const rolled = await built.app.inject({
      method: 'POST', url: '/api/graphs/g-two/rollout/rollback', headers: operator,
      payload: { reason: 'operator rollback' },
    });
    expect(rolled.statusCode).toBe(200);
    expect(rolled.json().rollbackReason).toBe('operator rollback');

    const adminB = await login('admin-b', 'admin123');
    const foreign = await built.app.inject({ method: 'GET', url: '/api/graphs/g-two/rollout', headers: adminB });
    expect(foreign.statusCode).toBe(404);
    const foreignStart = await built.app.inject({ method: 'POST', url: '/api/graphs/g-two/rollout/start', headers: adminB });
    expect(foreignStart.statusCode).toBe(409);
    // t2 自己同 id 的图状态为 idle，不受 t1 影响
    const own = await built.app.inject({ method: 'GET', url: '/api/graphs/g-t2/rollout', headers: adminB });
    expect(own.json()).toMatchObject({ graphId: 'g-t2', status: 'idle', config: null });
    const t1View = await built.app.inject({ method: 'GET', url: '/api/graphs/g-two/rollout', headers: t1 });
    expect(t1View.json().status).toBe('rolled_back');
  });
});
