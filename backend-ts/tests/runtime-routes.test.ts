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

describe('Runtime control-plane routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_runtime_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let operatorA: { authorization: string };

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
    adminA = await login('admin-a', 'admin123');
    operatorA = await login('operator-a', 'operator123');
    await pool.query(
      `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, kind, node_id, resume_token, outputs, trace)
       VALUES ('run-suspended', 't1', 'g1', 'suspended', '2026-01-01T00:00:00+00:00', 'human', 'n1', 'tok-1', '{"a":1}', '[]'),
              ('run-done', 't1', 'g1', 'completed', '2026-01-02T00:00:00+00:00', NULL, NULL, NULL, '{}', '[]')`,
    );
    await pool.query(
      `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at, resumed_at, resumed_by)
       VALUES ('tok-1', 't1', 'run-suspended', 'n1', 'human', '{"resume_state":{"graph_id":"g1"}}', '2026-01-01T00:00:00+00:00', '2026-01-01T00:01:00+00:00', 'worker-1'),
              ('tok-unclaimed', 't1', 'run-suspended', 'n1', 'human', '{}', '2026-01-01T00:00:00+00:00', NULL, NULL)`,
    );
    await pool.query(
      `INSERT INTO task_envelopes (tenant_id, task_id, idempotency_key, state, envelope)
       VALUES ('t1', 'task-1', 'k1', 'pending', '{"taskId":"task-1","assignee":"alice"}'),
              ('t1', 'task-2', 'k2', 'done', '{"taskId":"task-2","assignee":"bob"}')`,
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

  it('lists/fetches runs and tasks with validation and tenant scoping', async () => {
    const runs = await built.app.inject({ method: 'GET', url: '/api/runs?limit=10', headers: operatorA });
    expect(runs.statusCode).toBe(200);
    expect(runs.json().items.map((r: { runId: string }) => r.runId)).toEqual(['run-done', 'run-suspended']);
    const suspended = await built.app.inject({ method: 'GET', url: '/api/runs?status=suspended', headers: operatorA });
    expect(suspended.json().items).toHaveLength(1);
    expect((await built.app.inject({ method: 'GET', url: '/api/runs?status=bogus', headers: operatorA })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/runs?limit=201', headers: operatorA })).statusCode).toBe(422);
    const one = await built.app.inject({ method: 'GET', url: '/api/runs/run-suspended', headers: operatorA });
    expect(one.json().suspension).toEqual({ kind: 'human', nodeId: 'n1', deadlineAt: null, resumeToken: 'tok-1' });
    expect(one.json().outputs).toEqual({ a: 1 });
    expect((await built.app.inject({ method: 'GET', url: '/api/runs/nope', headers: operatorA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/runs/run-done/cancel', headers: operatorA })).statusCode).toBe(409);
    expect((await built.app.inject({ method: 'POST', url: '/api/runs/nope/cancel', headers: operatorA })).statusCode).toBe(404);

    const tasks = await built.app.inject({ method: 'GET', url: '/api/tasks?state=pending&assignee=alice', headers: operatorA });
    expect(tasks.statusCode).toBe(200);
    expect(tasks.json().items).toEqual([{ taskId: 'task-1', assignee: 'alice' }]);
    expect((await built.app.inject({ method: 'GET', url: '/api/tasks?state=bogus', headers: operatorA })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/tasks/task-2', headers: operatorA })).json()).toEqual({ taskId: 'task-2', assignee: 'bob' });
    expect((await built.app.inject({ method: 'GET', url: '/api/tasks/missing', headers: operatorA })).statusCode).toBe(404);
  });

  it('projects interruptions and abandons only a claimed suspended frame', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/interruptions', headers: operatorA });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((i: { state: string }) => i.state)).toEqual(['claimed_suspended', 'awaiting']);
    const bad = await built.app.inject({ method: 'POST', url: '/api/interruptions/tok-1/resolve', headers: adminA, payload: { action: 'resume' } });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().detail.code).toBe('INTERRUPTION_ACTION_UNSUPPORTED');
    const unclaimed = await built.app.inject({ method: 'POST', url: '/api/interruptions/tok-unclaimed/resolve', headers: adminA, payload: { action: 'abandon' } });
    expect(unclaimed.statusCode).toBe(409);
    expect(unclaimed.json().detail.code).toBe('INTERRUPTION_FRAME_NOT_CLAIMED');
    const missing = await built.app.inject({ method: 'POST', url: '/api/interruptions/nope/resolve', headers: adminA, payload: { action: 'abandon' } });
    expect(missing.statusCode).toBe(404);
    const ok = await built.app.inject({ method: 'POST', url: '/api/interruptions/tok-1/resolve', headers: adminA, payload: { action: 'abandon' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ resumeToken: 'tok-1', runId: 'run-suspended', resolved: 'interrupted', frameDeleted: true });
    const run = await built.app.inject({ method: 'GET', url: '/api/runs/run-suspended', headers: operatorA });
    expect(run.json().status).toBe('interrupted');
    const after = await built.app.inject({ method: 'GET', url: '/api/interruptions', headers: operatorA });
    expect(after.json().items.map((i: { resumeToken: string }) => i.resumeToken)).toEqual(['tok-unclaimed']);
  });

  it('validates wait events and reports empty waits/debug sessions', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/waits', headers: operatorA })).json()).toEqual({ items: [] });
    const ok = await built.app.inject({
      method: 'POST', url: '/api/waits/events', headers: operatorA, payload: { eventKey: 'order:paid-1', payload: { id: 1 } },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ released: 0, queued: true });
    const badKey = await built.app.inject({ method: 'POST', url: '/api/waits/events', headers: operatorA, payload: { eventKey: 'bad key!' } });
    expect(badKey.statusCode).toBe(422);
    const badPayload = await built.app.inject({ method: 'POST', url: '/api/waits/events', headers: operatorA, payload: { eventKey: 'ok', payload: [] } });
    expect(badPayload.statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/waits/missing/signal', headers: operatorA, payload: {} })).json().detail.code).toBe('WAIT_TOKEN_NOT_FOUND');
    expect((await built.app.inject({ method: 'GET', url: '/api/debug', headers: operatorA })).json()).toEqual({ items: [] });
    expect((await built.app.inject({ method: 'POST', url: '/api/debug/missing/resume', headers: operatorA, payload: { action: 'step' } })).statusCode).toBe(404);
  });
});
