import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Adapter, evaluation and cycle routes (real PG16)', () => {
  let admin: Pool; let pool: Pool; let built: ReturnType<typeof buildApp>;
  const dbName = `atlas_adapters_${Date.now()}`;
  let headers: { authorization: string };

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminDsn });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn); url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    const def = { name: 'demo', description: 'demo api', base_url: '', auth_type: 'header', permission: 'read',
      capabilities: [{ name: 'get', description: 'get', method: 'GET', path: '/', permission: 'read', is_idempotent: true, input_schema: {}, output_schema: {} }] };
    await pool.query(`INSERT INTO adapter_drafts (tenant_id, draft_id, name, definition, created_at, updated_at)
      VALUES ('t1','ad-1','demo',$1::jsonb,now()::text,now()::text)`, [JSON.stringify(def)]);
    built = buildApp({ config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' }, pool });
    const login = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin-a', password: 'admin123' } });
    headers = { authorization: `Bearer ${login.json().token as string}` };
  }, 120000);
  afterAll(async () => {
    if (built) { await built.app.close(); await built.db.destroy(); }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.end();
  }, 60000);

  it('handles adapter drafts, dry-run, decision and discovery', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/adapter-drafts', headers });
    expect(list.json().items).toHaveLength(1);
    const dry = await built.app.inject({ method: 'POST', url: '/api/adapter-drafts/ad-1/dry-run', headers });
    expect(dry.statusCode).toBe(200);
    expect(dry.json().reachability.ok).toBe(false);
    expect(dry.json().reachability.reason).toBe('base_url 为空');
    const denied = await built.app.inject({ method: 'PUT', url: '/api/adapter-drafts/ad-1/decision', headers, payload: { decision: 'adopted' } });
    expect(denied.statusCode).toBe(422);
    const adopted = await built.app.inject({ method: 'PUT', url: '/api/adapter-drafts/ad-1/decision', headers,
      payload: { decision: 'adopted', authConfirmed: true } });
    expect(adopted.json().decision_status).toBe('adopted');
    const adapters = await built.app.inject({ method: 'GET', url: '/api/adapters', headers });
    expect(adapters.statusCode).toBe(200);
    expect(adapters.json().some((a: { id: string }) => a.id === 'generated:ad-1')).toBe(true);
  });

  it('validates evaluation task, lists evaluations and fails closed on un-migrated cycle sessions', async () => {
    const bad = await built.app.inject({ method: 'POST', url: '/api/evaluations', headers, payload: {} });
    expect(bad.statusCode).toBe(422);
    const valid = await built.app.inject({ method: 'POST', url: '/api/evaluations', headers,
      payload: { graph_id: 'missing', task: { task_id: 't', test_cases: [{ expected: { action: 'refund' } }] } } });
    expect(valid.statusCode).toBe(404);
    const list = await built.app.inject({ method: 'GET', url: '/api/evaluations?limit=10', headers });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ items: [] });
    const cycle = await built.app.inject({ method: 'GET', url: '/api/runs/nope/cycle', headers });
    expect(cycle.statusCode).toBe(404);
    expect(cycle.json().detail).toBe('该运行不属于任何圈会话：nope');
  });
});
