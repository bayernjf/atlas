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

describe('Schedule list and enabled routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_schedules_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let operatorA: { authorization: string };
  let viewerA: { authorization: string };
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
    viewerA = await login('viewer-a', 'viewer123');
    adminB = await login('admin-b', 'admin123');
    await pool.query(
      `INSERT INTO schedules (tenant_id, graph_id, schedule_id, action, version, cron, timezone,
         catch_up_minutes, overlap_policy, enabled, created_at) VALUES
       ('t1', 'g1', 'daily', 'run', 2, '0 9 * * *', 'Asia/Shanghai', 5, 'allow', true, '2026-01-01T00:00:00Z'),
       ('t1', 'g1', '__reflect__', 'reflect', 2, '0 10 * * *', 'UTC', 0, 'skip', false, '2026-01-01T00:00:00Z')`,
    );
    await pool.query(
      `INSERT INTO runs (id, tenant_id, graph_id, status, started_at)
       VALUES ('run-old', 't1', 'g1', 'completed', '2026-01-01T00:00:00Z'),
              ('run-new', 't1', 'g1', 'failed', '2026-01-03T00:00:00Z')`,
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

  it('lists tenant schedules with nextFireAt and latest run enrichment', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/schedules', headers: viewerA });
    expect(list.statusCode).toBe(200);
    const items = list.json().items;
    expect(items).toHaveLength(2);
    const daily = items.find((s: { scheduleId: string }) => s.scheduleId === 'daily');
    expect(daily).toMatchObject({
      graphId: 'g1', action: 'run', version: 2, cron: '0 9 * * *', timeZone: 'Asia/Shanghai',
      catchUpMinutes: 5, overlapPolicy: 'allow', enabled: true,
      lastRunId: 'run-new', lastRunStatus: 'failed', lastRunStartedAt: '2026-01-03T00:00:00+00:00',
      lastFiredAt: null, skipCount: 0,
    });
    expect(daily.nextFireAt).toMatch(/\+00:00$/);
    const reflect = items.find((s: { scheduleId: string }) => s.scheduleId === '__reflect__');
    expect(reflect.lastRunId).toBeUndefined();
    expect(reflect.nextFireAt).toMatch(/\+00:00$/);
    const other = await built.app.inject({ method: 'GET', url: '/api/schedules', headers: adminB });
    expect(other.json().items).toEqual([]);
  });

  it('toggles enabled with role gate, 404 and audit trail', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/schedules/g1/enabled', headers: viewerA, payload: { schedule_id: 'daily', enabled: false } })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/schedules/g1/enabled', headers: operatorA, payload: { schedule_id: 'daily', enabled: 'no' } })).statusCode).toBe(422);
    const toggled = await built.app.inject({
      method: 'POST', url: '/api/schedules/g1/enabled', headers: operatorA, payload: { schedule_id: 'daily', enabled: false },
    });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json()).toMatchObject({ scheduleId: 'daily', enabled: false, nextFireAt: expect.stringMatching(/\+00:00$/) });
    const audit = await pool.query(`SELECT action, actor FROM audit_events ORDER BY seq DESC LIMIT 1`);
    expect(audit.rows[0]).toEqual({ action: 'schedule.disable', actor: 'operator-a' });
    const missing = await built.app.inject({
      method: 'POST', url: '/api/schedules/g1/enabled', headers: operatorA, payload: { schedule_id: 'nope', enabled: true },
    });
    expect(missing.statusCode).toBe(404);
  });
});
