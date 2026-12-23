import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';
import { checkSqlite } from '../src/storage/sqlite.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Atlas S0 T0/T1 minimal Fastify service (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_l0_app_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let close: () => Promise<void>;
  let app: ReturnType<typeof buildApp>['app'];
  const dbSelectGraph = async (targetPool: Pool, tenantId: string) =>
    (await targetPool.query('SELECT id, definition FROM graphs WHERE tenant_id = $1', [tenantId])).rows;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    const built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
      auditAuth: true,
    });
    app = built.app;
    close = async () => {
      await app.close();
      await built.db.destroy();
    };
  }, 120000);

  afterAll(async () => {
    if (close) await close();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('reports health, readiness, Prometheus metrics, and SQLite dev connectivity', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok', demo_surface: false });

    const ready = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready', storage: 'pg', database: 'ok' });

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain; version=0.0.4');
    expect(metrics.body).toContain('atlas_up 1');
    expect(metrics.body).toContain('atlas_storage_backend_info{backend="pg"} 1');

    expect(checkSqlite()).toEqual({ ok: true, engine: 'sqlite' });
  });

  it('guards graphs with auth, validates writes, and records audit metadata', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/graphs' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toEqual({
      detail: { code: 'AUTH_UNAUTHENTICATED', message: '缺少或无效的登录凭证' },
    });

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/graphs',
      headers: { authorization: 'Bearer ts-test-token', 'x-atlas-role': 'viewer' },
      payload: { version: 1, nodes: [] },
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({
      detail: { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' },
    });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/graphs',
      headers: { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 'demo' },
      payload: { version: 1, nodes: 'not-an-array' },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().detail.code).toBe('GRAPH_VALIDATION_ERROR');

    const created = await app.inject({
      method: 'POST',
      url: '/api/graphs',
      headers: {
        authorization: 'Bearer ts-test-token',
        'x-atlas-tenant': 'demo',
        'x-atlas-actor': 'test-user',
      },
      payload: { version: 1, nodes: [{ id: 'n1', type: 'trigger' }] },
    });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as { id: string; version: number };
    expect(createdBody.id).toMatch(/^graph-\d+$/);
    expect(createdBody.version).toBe(1);

    const list = await app.inject({
      method: 'GET',
      url: '/api/graphs',
      headers: { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 'demo' },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({
      items: [
        {
          id: createdBody.id,
          node_count: 1,
          updated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        },
      ],
    });

    const otherTenant = await app.inject({
      method: 'GET',
      url: '/api/graphs',
      headers: { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 'other' },
    });
    expect(otherTenant.json()).toEqual({ items: [] });

    const audit = await pool.query(
      'SELECT tenant_id, actor, action, status_code, path FROM audit_events WHERE tenant_id = $1',
      ['demo'],
    );
    expect(audit.rows).toEqual([
      {
        tenant_id: 'demo',
        actor: 'test-user',
        action: 'POST /api/graphs',
        status_code: 201,
        path: '/api/graphs',
      },
    ]);
  });

  it('accepts IAM session principals and enforces role capability on graph writes', async () => {
    const login = async (username: string, password: string) => {
      const res = await app!.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(res.statusCode).toBe(200);
      return res.json() as { token: string };
    };
    const viewer = await login('viewer-a', 'viewer123');
    const viewerList = await app!.inject({
      method: 'GET', url: '/api/graphs', headers: { authorization: `Bearer ${viewer.token}`, 'x-atlas-tenant': 'wrong' },
    });
    expect(viewerList.statusCode).toBe(200);
    expect(viewerList.json()).toEqual({ items: [] });
    const viewerWrite = await app!.inject({
      method: 'POST', url: '/api/graphs', headers: { authorization: `Bearer ${viewer.token}` },
      payload: { version: 1, nodes: [] },
    });
    expect(viewerWrite.statusCode).toBe(403);
    expect(viewerWrite.json()).toEqual({
      detail: { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' },
    });

    const operator = await login('operator-a', 'operator123');
    const write = await app!.inject({
      method: 'POST', url: '/api/graphs',
      headers: { cookie: `atlas_session=${operator.token}` },
      payload: { version: 1, nodes: [] },
    });
    expect(write.statusCode).toBe(200);
    const graph = await dbSelectGraph(pool!, 't1');
    expect(graph).toHaveLength(1);
    const audit = await pool!.query(
      "SELECT tenant_id, actor, action, status_code, path FROM audit_events WHERE tenant_id = 't1' AND action = 'POST /api/graphs'",
    );
    expect(audit.rows).toEqual([{
      tenant_id: 't1', actor: 'operator-a', action: 'POST /api/graphs',
      status_code: 201, path: '/api/graphs',
    }]);
    const loginAudit = await pool!.query(
      "SELECT tenant_id, actor, path, status_code FROM audit_events WHERE tenant_id = 't1' AND action = 'POST /api/auth/login' AND actor = 'operator-a'",
    );
    expect(loginAudit.rows).toEqual([{
      tenant_id: 't1', actor: 'operator-a', path: '/api/auth/login', status_code: 200,
    }]);
  });
});
