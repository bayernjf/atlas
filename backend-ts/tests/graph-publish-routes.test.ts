import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Graph draft/publish/compile routes (real PG16)', () => {
  let admin: Pool; let pool: Pool; let built: ReturnType<typeof buildApp>;
  const dbName = `atlas_graphpub_${Date.now()}`;
  let headers: { authorization: string };

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminDsn });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn); url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    built = buildApp({ config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' }, pool });
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin-a', password: 'admin123' } });
    headers = { authorization: `Bearer ${login.json().token as string}` };
  }, 120000);
  afterAll(async () => {
    if (built) { await built.app.close(); await built.db.destroy(); }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.end();
  }, 60000);

  it('updates draft, compiles, publishes with recursive subgraph pinning and applies upgrades', async () => {
    const child = { version: 1, nodes: [{ id: 'start', type: 'start', name: '开始' }], edges: [] };
    const parent = { version: 1, nodes: [
      { id: 'start', type: 'start', name: '开始' },
      { id: 'sub', type: 'subgraph', name: '子图', config: { graphId: 'g-child' } },
    ], edges: [{ id: 'e1', source: 'start', target: 'sub' }] };
    expect((await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
      VALUES ('g-child','t1',$1::jsonb,1,now()::text),('g-parent','t1',$2::jsonb,2,now()::text)`,
    [JSON.stringify(child), JSON.stringify(parent)])).rowCount).toBe(2);

    const compiled = await built.app.inject({ method: 'POST', url: '/api/graphs/g-parent/compile', headers });
    expect(compiled.statusCode).toBe(200);
    expect(compiled.json().entrypoints).toEqual(['start']);
    expect(compiled.json().terminals).toEqual(['sub']);

    const published = await built.app.inject({ method: 'POST', url: '/api/graphs/g-parent/publish', headers, payload: {} });
    expect(published.json()).toEqual({ id: 'g-parent', releaseVersion: 1 });
    const parentV1 = await built.app.inject({ method: 'GET', url: '/api/graphs/g-parent?releaseVersion=1', headers });
    expect(parentV1.json().nodes[1].config.graphId).toBe('g-child@1');
    const childV1 = await built.app.inject({ method: 'GET', url: '/api/graphs/g-child?releaseVersion=1', headers });
    expect(childV1.json().releaseVersion).toBe(1);

    const updated = await built.app.inject({ method: 'PUT', url: '/api/graphs/g-parent', headers,
      payload: { version: 1, nodes: [{ id: 'start', type: 'start' }, { id: 'sub', type: 'subgraph', config: { graphId: 'g-child@1' } }], edges: [{ id: 'e', source: 'start', target: 'sub' }] } });
    expect(updated.json()).toEqual({ id: 'g-parent', version: 1 });

    await built.app.inject({ method: 'POST', url: '/api/graphs/g-child/publish', headers, payload: {} });
    await built.app.inject({ method: 'PUT', url: '/api/graphs/g-parent', headers,
      payload: { version: 1, nodes: [{ id: 'start', type: 'start' }, { id: 'sub', type: 'subgraph', config: { graphId: 'g-child' } }], edges: [] } });
    const plan = await built.app.inject({ method: 'GET', url: '/api/graphs/g-parent/subgraph-upgrades', headers });
    expect(plan.json().items[0]).toMatchObject({ node_id: 'sub', sub_id: 'g-child', from_version: 1, to_version: 2 });
    const applied = await built.app.inject({ method: 'POST', url: '/api/graphs/g-parent/subgraph-upgrades', headers, payload: { node_ids: ['sub'] } });
    expect(applied.statusCode).toBe(200);
    expect(applied.json().applied).toHaveLength(1);
    const after = await built.app.inject({ method: 'GET', url: '/api/graphs/g-parent', headers });
    expect(after.json().nodes[1].config.graphId).toBe('g-child@2');

    const run = await built.app.inject({ method: 'POST', url: '/api/graphs/g-parent/run', headers, payload: {} });
    expect(run.statusCode).toBe(200);
    expect(run.json().status).toBe('failed');
  });

  it('executes a refund graph end-to-end through POST /run', async () => {
    const flow = { version: 1, variables: [{ name: 'approval_limit', value: '500' }], nodes: [
      { id: 'trigger-1', type: 'trigger', name: '触发', config: {} },
      { id: 'ai-1', type: 'ai_decision', name: '决策', config: { promptTemplate: '{{trigger-1.context.payload.reason}}' } },
      { id: 'cond-1', type: 'condition', name: '分支', config: { branches: [{ label: 'auto', expression: '{{ai-1.decision.action}} == "approve_refund"', target: 'tool-1' }], defaultTarget: 'human-1' } },
      { id: 'tool-1', type: 'tool_call', name: '退款', config: { tool: 'shop/process_refund', params: '{"order_id":"{{trigger-1.context.payload.order_id}}"}' } },
      { id: 'human-1', type: 'human_approval', name: '人工', config: {} },
    ], edges: [
      { id: 'e1', source: 'trigger-1', target: 'ai-1' },
      { id: 'e2', source: 'ai-1', target: 'cond-1' },
      { id: 'e3', source: 'cond-1', target: 'human-1' },
    ] };
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-flow','t1',$1::jsonb,5,now()::text)`, [JSON.stringify(flow)]);
    const run = await built.app.inject({ method: 'POST', url: '/api/graphs/g-flow/run', headers,
      payload: { event: { payload: { order_id: '12345', reason: '破损', amount: 199 } } } });
    expect(run.statusCode).toBe(200);
    expect(run.json().status).toBe('completed');
    expect(run.json().outputs['tool-1']).toMatchObject({ action_status: 'SUCCESS', result: { order_id: '12345', status: 'refunded' } });
    const listed = await built.app.inject({ method: 'GET', url: '/api/runs', headers });
    expect(listed.json().items.some((item: { graphId: string }) => item.graphId === 'g-flow')).toBe(true);
  });
});
