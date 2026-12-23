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

describe('Graph detail and versions routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_graph_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;

  const tenantOne = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't1' };
  const tenantTwo = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't2' };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    await pool.query(
      `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES
       ('graph-1', 't1', $1::jsonb, 2, '2026-09-01T10:00:00+00:00'),
       ('graph-2', 't2', $2::jsonb, 1, '2026-09-01T10:00:00+00:00'),
       ('graph-3', 't1', $3::jsonb, 0, '2026-09-03T10:00:00+00:00')`,
      [
        JSON.stringify({ version: 1, nodes: [{ id: 'n1', type: 'trigger' }, { id: 'n2', type: 'condition' }] }),
        JSON.stringify({ version: 1, nodes: [{ id: 'n1', type: 'trigger' }] }),
        JSON.stringify({ version: 1, nodes: [] }),
      ],
    );
    await pool.query(
      `INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at) VALUES
       ('graph-1', 2, 't1', $1::jsonb, '2026-09-02T10:00:00+00:00'),
       ('graph-1', 1, 't1', $2::jsonb, '2026-09-01T09:00:00+00:00'),
       ('graph-2', 1, 't2', $3::jsonb, '2026-09-01T09:00:00+00:00')`,
      [
        JSON.stringify({ version: 1, releaseVersion: 2, nodes: [{ id: 'n1', type: 'trigger' }, { id: 'n2', type: 'loop' }] }),
        JSON.stringify({ version: 1, releaseVersion: 1, nodes: [{ id: 'n1', type: 'trigger' }] }),
        JSON.stringify({ version: 1, releaseVersion: 1, nodes: [{ id: 'n1', type: 'trigger' }] }),
      ],
    );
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

  it('returns the latest draft definition for an existing graph', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1', headers: tenantOne });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      version: 1,
      nodes: [{ id: 'n1', type: 'trigger' }, { id: 'n2', type: 'condition' }],
    });
  });

  it('404s on missing graph and cross-tenant access without leaking existence', async () => {
    const missing = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-999', headers: tenantOne });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ detail: 'Graph 不存在：graph-999' });

    const cross = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-2', headers: tenantOne });
    expect(cross.statusCode).toBe(404);
    expect(cross.json()).toEqual({ detail: 'Graph 不存在：graph-2' });

    const reverse = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1', headers: tenantTwo });
    expect(reverse.statusCode).toBe(404);
    expect(reverse.json()).toEqual({ detail: 'Graph 不存在：graph-1' });
  });

  it('reads published version snapshots via releaseVersion query', async () => {
    const v2 = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1?releaseVersion=2', headers: tenantOne });
    expect(v2.statusCode).toBe(200);
    expect(v2.json()).toEqual({
      version: 1,
      releaseVersion: 2,
      nodes: [{ id: 'n1', type: 'trigger' }, { id: 'n2', type: 'loop' }],
    });

    const v1 = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1?releaseVersion=1', headers: tenantOne });
    expect(v1.statusCode).toBe(200);
    expect(v1.json().releaseVersion).toBe(1);

    const gone = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1?releaseVersion=3', headers: tenantOne });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ detail: 'Graph 不存在：graph-1' });
  });

  it('rejects non-integer releaseVersion with 422 like FastAPI', async () => {
    const bad = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1?releaseVersion=abc', headers: tenantOne });
    expect(bad.statusCode).toBe(422);
    const detail = bad.json().detail as Array<Record<string, unknown>>;
    expect(detail[0]?.message).toBe('releaseVersion 必须为整数');
    expect(detail[0]?.received).toBe('abc');
  });

  it('lists published versions ascending; empty for never-published or foreign graphs', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1/versions', headers: tenantOne });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [1, 2] });

    const draftOnly = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-3/versions', headers: tenantOne });
    expect(draftOnly.json()).toEqual({ items: [] });

    const foreign = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-2/versions', headers: tenantOne });
    expect(foreign.json()).toEqual({ items: [] });
  });

  it('serves read-capable sessions regardless of tenant headers (viewer included)', async () => {
    const login = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    expect(login.statusCode).toBe(200);
    const token = (login.json() as { token: string }).token;
    const res = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-1',
      headers: { authorization: `Bearer ${token}`, 'x-atlas-tenant': 't2' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { nodes: unknown[] }).nodes).toHaveLength(2);

    const versions = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-1/versions',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(versions.json()).toEqual({ items: [1, 2] });
  });

  it('requires authentication on both new routes', async () => {
    const detail = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1' });
    expect(detail.statusCode).toBe(401);
    expect(detail.json()).toEqual({
      detail: { code: 'AUTH_UNAUTHENTICATED', message: '缺少或无效的登录凭证' },
    });
    const versions = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-1/versions' });
    expect(versions.statusCode).toBe(401);
  });
});
