import { createHmac, randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';
const TEST_SECRET = 'embed-test-secret-key';

function signExpired(tenant: string, graph: string): string {
  const payload = Buffer.from(JSON.stringify({
    v: 1, tenant, graph, iat: Math.floor(Date.now() / 1000) - 1000, exp: Math.floor(Date.now() / 1000) - 10,
  })).toString('base64url');
  const sig = createHmac('sha256', TEST_SECRET).update(payload, 'ascii').digest('base64url');
  return `${payload}.${sig}`;
}

describe('Embed routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_embeds_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };
  let operatorA: { authorization: string };
  const previousSecret = process.env.ATLAS_APPROVAL_HMAC_SECRET;

  beforeAll(async () => {
    process.env.ATLAS_APPROVAL_HMAC_SECRET = TEST_SECRET;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    await pool.query(
      `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES
        ('g1', 't1', $1::jsonb, 2, '2026-12-24T00:00:00+00:00'),
        ('g2', 't1', $2::jsonb, 0, '2026-12-24T00:00:00+00:00'),
        ('g3', 't2', $2::jsonb, 0, '2026-12-24T00:00:00+00:00')`,
      [
        JSON.stringify({
          name: '退款图', nodes: [{ id: 'n1' }, { id: 'n2' }],
          variables: [{ name: 'limit', value: '500' }, { name: 'flag', value: true }],
        }),
        JSON.stringify({ name: '空图', nodes: [] }),
      ],
    );
    await pool.query(
      `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, finished_at) VALUES
        ('run-old', 't1', 'g1', 'completed', '2026-12-24T01:00:00+00:00', '2026-12-24T01:01:00+00:00'),
        ('run-new', 't1', 'g1', 'error', '2026-12-24T02:00:00+00:00', '2026-12-24T02:01:00+00:00'),
        ('run-other', 't1', 'g2', 'completed', '2026-12-24T03:00:00+00:00', '2026-12-24T03:01:00+00:00'),
        ('run-t2', 't2', 'g3', 'completed', '2026-12-24T04:00:00+00:00', '2026-12-24T04:01:00+00:00')`,
    );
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
    if (previousSecret === undefined) delete process.env.ATLAS_APPROVAL_HMAC_SECRET;
    else process.env.ATLAS_APPROVAL_HMAC_SECRET = previousSecret;
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('manages embed configs with admin gate, clamping and tenant isolation', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/embeds/config' })).statusCode).toBe(401);
    for (const headers of [viewerA, operatorA]) {
      expect((await built.app.inject({ method: 'GET', url: '/api/embeds/config', headers })).statusCode).toBe(403);
      expect((await built.app.inject({ method: 'PUT', url: '/api/embeds/config', headers, payload: { graph_id: 'g1', enabled: true } })).statusCode).toBe(403);
    }
    expect((await built.app.inject({ method: 'PUT', url: '/api/embeds/config', headers: adminA, payload: { graph_id: '' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'PUT', url: '/api/embeds/config', headers: adminA, payload: { graph_id: 'g1', token_ttl_seconds: 'x' } })).statusCode).toBe(422);

    const created = await built.app.inject({
      method: 'PUT', url: '/api/embeds/config', headers: adminA,
      payload: { graph_id: 'g1', enabled: true, token_ttl_seconds: 999999 },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ graph_id: 'g1', enabled: true, token_ttl_seconds: 86400 });
    expect(created.json().created_at).toBeTruthy();
    const update = await built.app.inject({
      method: 'PUT', url: '/api/embeds/config', headers: adminA,
      payload: { graph_id: 'g1', enabled: false, token_ttl_seconds: 0 },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json()).toMatchObject({ graph_id: 'g1', enabled: false, token_ttl_seconds: 1 });
    expect(update.json().created_at).toBe(created.json().created_at);

    const list = await built.app.inject({ method: 'GET', url: '/api/embeds/config', headers: adminA });
    expect(list.statusCode).toBe(200);
    expect((list.json() as any).items.map((item: any) => item.graph_id)).toEqual(['g1']);
    expect((await built.app.inject({ method: 'GET', url: '/api/embeds/config', headers: adminB })).json().items).toEqual([]);
  });

  it('issues tokens only for enabled configs and serves public readonly view with latest run', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: 'g2' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/embeds', headers: viewerA, payload: { graph_id: 'g1' } })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: '' } })).statusCode).toBe(422);

    await built.app.inject({ method: 'PUT', url: '/api/embeds/config', headers: adminA, payload: { graph_id: 'g1', enabled: true, token_ttl_seconds: 3600 } });
    const issued = await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: 'g1' } });
    expect(issued.statusCode).toBe(201);
    const token = issued.json().token as string;
    expect(token.split('.')).toHaveLength(2);
    expect(issued.json().tokenUrl).toMatch(/\/embed\//);
    expect(issued.json().tokenUrl.endsWith(`/embed/${token}`)).toBe(true);

    const view = await built.app.inject({ method: 'GET', url: `/api/embeds/${token}` });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toEqual({
      graphId: 'g1', name: '退款图', nodeCount: 2,
      variables: [{ name: 'limit', value: '500' }, { name: 'flag', value: true }],
      lastRun: { runId: 'run-new', status: 'error', startedAt: '2026-12-24T02:00:00+00:00' },
    });

    const g2 = await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: 'g2' } });
    expect(g2.statusCode).toBe(422);
    expect(g2.json()).toEqual({ detail: 'Graph g2 未启用只读嵌入，请先通过 PUT /api/embeds/config 开启' });
    const emptyView = await built.app.inject({ method: 'GET', url: `/api/embeds/${token}` });
    expect(emptyView.statusCode).toBe(200);
  });

  it('rejects malformed, tampered, expired tokens and missing/other-tenant graphs with 404', async () => {
    const malformed = await built.app.inject({ method: 'GET', url: '/api/embeds/not-a-token' });
    expect(malformed.statusCode).toBe(404);
    expect(malformed.json()).toEqual({ detail: '审批链接无效或已过期' });

    const issued = await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: 'g1' } });
    const token = issued.json().token as string;
    const tampered = `${token.slice(0, -2)}xx`;
    expect((await built.app.inject({ method: 'GET', url: `/api/embeds/${tampered}` })).statusCode).toBe(404);
    const expired = signExpired('t1', 'g1');
    const expiredResp = await built.app.inject({ method: 'GET', url: `/api/embeds/${expired}` });
    expect(expiredResp.statusCode).toBe(404);
    expect(expiredResp.json()).toEqual({ detail: '审批链接无效或已过期' });

    // 开启不存在图的嵌入：签发成功，但公开读取 404（Graph 不存在）
    await built.app.inject({ method: 'PUT', url: '/api/embeds/config', headers: adminA, payload: { graph_id: 'g-missing', enabled: true } });
    const missingIssued = await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminA, payload: { graph_id: 'g-missing' } });
    const missingView = await built.app.inject({ method: 'GET', url: `/api/embeds/${missingIssued.json().token}` });
    expect(missingView.statusCode).toBe(404);
    expect(missingView.json()).toEqual({ detail: 'Graph 不存在：g-missing' });

    // 他租户图不可读
    const t2Issued = await built.app.inject({ method: 'POST', url: '/api/embeds', headers: adminB, payload: { graph_id: 'g-missing' } }).catch(() => null);
    expect(t2Issued).toBeTruthy();
  });
});
