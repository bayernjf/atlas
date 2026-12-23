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

describe('Recording CRUD routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_recordings_${suffix}`;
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
      `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES
        ('g-sub', 't1', '{"nodes":[{"id":"s1","type":"message","name":"leaf"}]}'::jsonb, 1, '2026-01-01T00:00:00Z'),
        ('g-main', 't1', '{"nodes":[{"id":"n1","type":"subgraph","name":"call","config":{"graphId":"g-sub"}}]}'::jsonb, 1, '2026-01-01T00:00:00Z')`,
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

  it('creates a recording with graph snapshot and freezes referenced subgraphs', async () => {
    const payload = {
      name: 'Demo case', graph_id: 'g-main', inputs: { q: 1 }, status: 'recorded', rng_seed: 7,
      steps: [{ node_id: 'n1', node_type: 'subgraph', output: { ok: true } }],
    };
    const created = await built.app.inject({ method: 'POST', url: '/api/recordings', headers: operatorA, payload });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body).toMatchObject({ id: 'rec-1', name: 'Demo case', graph_id: 'g-main', rng_seed: 7 });
    expect(body.subgraphs['g-sub'].nodes[0].id).toBe('s1');
    expect((await built.app.inject({ method: 'POST', url: '/api/recordings', headers: operatorA, payload: { ...payload, graph_id: 'missing' } })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/recordings', headers: operatorA, payload: { ...payload, steps: [] } })).statusCode).toBe(422);
  });

  it('lists projected cases, gets/updates/deletes with tenant isolation', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/recordings', headers: operatorA });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual([{
      id: 'rec-1', name: 'Demo case', graph_id: 'g-main', node_count: 1, step_count: 1,
      status: 'recorded', created_at: expect.any(String),
    }]);
    const got = await built.app.inject({ method: 'GET', url: '/api/recordings/rec-1', headers: operatorA });
    expect(got.json().graph.nodes).toHaveLength(1);
    expect((await built.app.inject({ method: 'GET', url: '/api/recordings/rec-1', headers: adminB })).statusCode).toBe(404);
    const updated = await built.app.inject({
      method: 'PUT', url: '/api/recordings/rec-1', headers: operatorA, payload: { name: 'Renamed', inputs: { q: 2 } },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ name: 'Renamed', inputs: { q: 2 }, graph_id: 'g-main', rng_seed: 7 });
    expect((await built.app.inject({ method: 'PUT', url: '/api/recordings/rec-1', headers: operatorA, payload: { name: '' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/recordings/rec-1', headers: operatorA })).json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'DELETE', url: '/api/recordings/rec-1', headers: operatorA })).statusCode).toBe(404);
  });

  it('renders a bilingual operation guide from graph branches and recorded outputs', async () => {
    await pool.query(
      `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES
       ('g-guide', 't1', '{"nodes":[
          {"id":"t0","type":"trigger","name":"收到退款申请"},
          {"id":"d1","type":"condition","name":"金额是否超过 100","config":{"branches":[{"label":"大额","expression":"amount > 100","target":"h1"}],"defaultTarget":"m1"}},
          {"id":"h1","type":"human_approval","name":"人工复核"},
          {"id":"m1","type":"message","name":"自动通过"}
        ],"edges":[{"id":"e1","source":"t0","target":"d1"}]}'::jsonb, 4, '2026-01-01T00:00:00Z')`,
    );
    const created = await built.app.inject({
      method: 'POST', url: '/api/recordings', headers: operatorA,
      payload: {
        name: '退款指引', graph_id: 'g-guide', inputs: { amount: 150, urgent: true }, status: 'recorded',
        steps: [{ node_id: 't0', node_type: 'trigger', output: { received: true } }],
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const guide = await built.app.inject({ method: 'GET', url: `/api/recordings/${id}/guide?lang=en`, headers: operatorA });
    expect(guide.statusCode).toBe(200);
    expect(guide.json()).toMatchObject({
      lang: 'en', caseId: id, fromRecordedPath: true,
      inputs: [{ key: 'amount', type: 'integer' }, { key: 'urgent', type: 'boolean' }],
    });
    expect(guide.json().markdown).toContain('# Operation guide — 退款指引');
    expect(guide.json().markdown).toContain('If `amount > 100` → go to step 3');
    expect(guide.json().markdown).toContain('Otherwise → go to step 4');
    expect(guide.json().outline[1].branches[0]).toMatchObject({ when: 'amount > 100', next: 'h1', nextOrder: 3 });
    expect(guide.json().outline[0].output).toBe('{"received":true}');
    expect((await built.app.inject({ method: 'GET', url: '/api/recordings/nope/guide', headers: operatorA })).statusCode).toBe(404);
  });
});
