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

describe('Agent routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_agents_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };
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
    adminB = await login('admin-b', 'admin123');
    viewerA = await login('viewer-a', 'viewer123');
    operatorA = await login('operator-a', 'operator123');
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

  it('supports agent CRUD with role gates, validation and tenant isolation', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/agents' })).statusCode).toBe(401);
    expect((await built.app.inject({ method: 'POST', url: '/api/agents', headers: viewerA, payload: { name: 'x' } })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/agents', headers: adminA, payload: {} })).statusCode).toBe(422);
    const created = await built.app.inject({
      method: 'POST', url: '/api/agents', headers: adminA,
      payload: {
        id: 'agent-1', name: '  客服分身  ', enabled: true, skills: ['search'],
        adapter_ids: ['adapter-1'], coordinator: { id: 'coord-1' },
      },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      id: 'agent-1', name: '客服分身', enabled: true, skills: ['search'],
      adapter_ids: ['adapter-1'], coordinator: { id: 'coord-1' },
    });
    expect(created.json().createdAt).toBeTruthy();
    expect(created.json().updatedAt).toBeTruthy();
    expect((await built.app.inject({ method: 'GET', url: '/api/agents', headers: viewerA })).json().items)
      .toHaveLength(1);

    const autoId = await built.app.inject({ method: 'POST', url: '/api/agents', headers: adminA, payload: { name: '自动 ID' } });
    expect(autoId.statusCode).toBe(200);
    expect(String(autoId.json().id)).toMatch(/^[0-9a-f]{32}$/);

    expect((await built.app.inject({ method: 'PUT', url: '/api/agents/agent-404', headers: operatorA, payload: { enabled: false } })).statusCode).toBe(404);
    const updated = await built.app.inject({
      method: 'PUT', url: '/api/agents/agent-1', headers: operatorA,
      payload: { name: '新名字', enabled: false, skills: ['s1', 's2'], adapter_ids: [], coordinator: { id: 'c2' } },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      id: 'agent-1', name: '新名字', enabled: false, skills: ['s1', 's2'], adapter_ids: [], coordinator: { id: 'c2' },
    });
    expect(updated.json().createdAt).toBe(created.json().createdAt);

    const partial = await built.app.inject({
      method: 'PUT', url: '/api/agents/agent-1', headers: operatorA, payload: { enabled: true },
    });
    expect(partial.json()).toMatchObject({ name: '新名字', enabled: true, skills: ['s1', 's2'] });

    expect((await built.app.inject({ method: 'DELETE', url: '/api/agents/agent-1', headers: operatorA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'GET', url: '/api/agents', headers: adminB })).json().items).toEqual([]);
    expect((await built.app.inject({ method: 'PUT', url: '/api/agents/agent-1', headers: adminB, payload: { enabled: false } })).statusCode).toBe(404);

    const deleted = await built.app.inject({ method: 'DELETE', url: '/api/agents/agent-1', headers: adminA });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });
    const again = await built.app.inject({ method: 'DELETE', url: '/api/agents/agent-1', headers: adminA });
    expect(again.json()).toEqual({ deleted: false });
  });

  it('returns agent run diary filtered by agent with token usage summary and 404', async () => {
    const created = await built.app.inject({ method: 'POST', url: '/api/agents', headers: adminA, payload: { id: 'agent-runs', name: '跑分 Agent' } });
    expect(created.statusCode).toBe(200);

    await pool.query(
      `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, finished_at, agent_id, cycle_seq, cycle_group_id, resolved_version)
       VALUES
        ('run-a1', 't1', 'g1', 'completed', '2026-12-24T01:00:00+00:00', '2026-12-24T01:01:00+00:00', 'agent-runs', 0, '', 2),
        ('run-a2', 't1', 'g1', 'error', '2026-12-24T02:00:00+00:00', '2026-12-24T02:01:00+00:00', 'agent-runs', 1, 'cg-1', NULL),
        ('run-other', 't1', 'g1', 'completed', '2026-12-24T03:00:00+00:00', '2026-12-24T03:01:00+00:00', 'agent-other', 0, '', NULL),
        ('run-t2', 't2', 'g2', 'completed', '2026-12-24T04:00:00+00:00', '2026-12-24T04:01:00+00:00', 'agent-runs', 0, '', NULL)`,
    );
    await pool.query(
      `INSERT INTO llm_usage (tenant_id, ts, caller, node_id, graph_id, run_id, model, prompt_tokens, completion_tokens, total_tokens, latency_ms, status)
       VALUES
        ('t1', '2026-12-24T01:00:30+00:00', 'agent', 'n1', 'g1', 'run-a1', 'm1', 100, 20, 120, 10, 'ok'),
        ('t1', '2026-12-24T02:00:30+00:00', 'agent', 'n1', 'g1', 'run-a2', 'm1', 200, 30, 230, 10, 'ok'),
        ('t1', '2026-12-24T03:00:30+00:00', 'agent', 'n1', 'g1', 'run-other', 'm1', 999, 1, 1000, 10, 'ok'),
        ('t2', '2026-12-24T04:00:30+00:00', 'agent', 'n1', 'g2', 'run-t2', 'm1', 500, 1, 501, 10, 'ok')`,
    );

    expect((await built.app.inject({ method: 'GET', url: '/api/agents/agent-runs/runs' })).statusCode).toBe(401);
    expect((await built.app.inject({ method: 'GET', url: '/api/agents/agent-404/runs', headers: viewerA })).statusCode).toBe(404);
    const resp = await built.app.inject({ method: 'GET', url: '/api/agents/agent-runs/runs', headers: viewerA });
    expect(resp.statusCode).toBe(200);
    const body = resp.json() as Record<string, any>;
    expect(body.agent).toMatchObject({ id: 'agent-runs', name: '跑分 Agent', enabled: true, skills: [], adapter_ids: [] });
    expect(body.items.map((run: any) => run.runId)).toEqual(['run-a2', 'run-a1']);
    expect(body.items[1]).toMatchObject({
      runId: 'run-a1', graphId: 'g1', status: 'completed', startedAt: '2026-12-24T01:00:00+00:00',
      agentId: 'agent-runs', cycleSeq: 0, cycleGroupId: '', resolvedVersion: 2,
    });
    expect(body.tokenSummary).toEqual({ calls: 2, promptTokens: 300, completionTokens: 50, totalTokens: 350 });

    const t2 = await built.app.inject({ method: 'GET', url: '/api/agents/agent-runs/runs', headers: adminB });
    expect(t2.statusCode).toBe(404);
  });
});
