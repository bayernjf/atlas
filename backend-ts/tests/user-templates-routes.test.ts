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
const graph = { nodes: [{ id: 'n1', type: 'message', name: 'notify' }], edges: [] };

describe('User template routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_templates_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let operatorA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };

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
    viewerA = await login('viewer-a', 'viewer123');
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

  it('lists localized catalog and filters with q', async () => {
    const list = await built.app.inject({ method: 'GET', url: '/api/templates', headers: viewerA });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(5);
    expect(list.json().items[0]).toMatchObject({ id: 'refund-auto', source: 'catalog', deletable: false, version: 1 });
    const english = await built.app.inject({
      method: 'GET', url: '/api/templates?q=refund', headers: { ...viewerA, 'accept-language': 'en-US' },
    });
    expect(english.json().items[0].name).toBe('Auto Refund Approval');
    const none = await built.app.inject({ method: 'GET', url: '/api/templates?q=zzzznomatch', headers: viewerA });
    expect(none.json().items).toEqual([]);
    const builtin = await built.app.inject({ method: 'GET', url: '/api/templates/refund-auto', headers: viewerA });
    expect(builtin.json().source).toBe('catalog');
    expect((await built.app.inject({ method: 'GET', url: '/api/templates/nope', headers: viewerA })).statusCode).toBe(404);
  });

  it('creates, filters, updates with CAS, touches, instantiates, exports and imports user templates', async () => {
    const created = await built.app.inject({
      method: 'POST', url: '/api/templates', headers: operatorA,
      payload: {
        name: 'My Flow', description: 'demo', tags: ['x'], category: 'ops', graph,
        params: { count: { type: 'number', required: true }, mode: { type: 'select', options: ['a', 'b'] } },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: 'utpl-1', version: 1, usage_count: 0, source: 'user', deletable: true });
    expect((await built.app.inject({ method: 'POST', url: '/api/templates', headers: operatorA, payload: { name: 'Bad', graph: {}, params: { p: { type: 'wat' } } } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/templates', headers: operatorA, payload: { name: 'Bad', graph: { nodes: 'no' } } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/templates', headers: viewerA, payload: { name: 'X', graph } })).statusCode).toBe(403);
    const list = await built.app.inject({ method: 'GET', url: '/api/templates?q=my', headers: operatorA });
    expect(list.json().items.map((t: { id: string }) => t.id)).toEqual(['utpl-1']);
    const put = await built.app.inject({
      method: 'PUT', url: '/api/templates/utpl-1', headers: operatorA,
      payload: { name: 'My Flow 2', graph, if_match_version: 1 },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ name: 'My Flow 2', version: 2, tags: ['x'], category: 'ops' });
    const stale = await built.app.inject({
      method: 'PUT', url: '/api/templates/utpl-1', headers: operatorA,
      payload: { name: 'Stale', graph, if_match_version: 1 },
    });
    expect(stale.statusCode).toBe(409);
    expect((await built.app.inject({ method: 'PUT', url: '/api/templates/refund-auto', headers: operatorA, payload: { name: 'X', graph } })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/templates/utpl-1', headers: adminB })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/templates/utpl-1/usage', headers: operatorA })).json()).toEqual({ usage_count: 1 });

    const badValues = await built.app.inject({ method: 'POST', url: '/api/templates/utpl-1/instantiate', headers: operatorA, payload: { values: { mode: 'c' } } });
    expect(badValues.statusCode).toBe(422);
    const inst = await built.app.inject({
      method: 'POST', url: '/api/templates/utpl-1/instantiate', headers: operatorA,
      payload: { values: { count: 3, mode: 'a' } },
    });
    expect(inst.statusCode).toBe(200);
    expect(inst.json().graph.variables).toEqual([
      { name: 'mode', type: 'select', value: 'a', scope: 'global' },
      { name: 'count', type: 'number', value: 3, scope: 'global' },
    ]);
    expect(inst.json().template).toEqual({ id: 'utpl-1', name: 'My Flow 2', version: 2 });
    const untouched = await built.app.inject({ method: 'GET', url: '/api/templates/utpl-1', headers: operatorA });
    expect(untouched.json().graph.variables).toBeUndefined();

    const exported = await built.app.inject({ method: 'GET', url: '/api/templates/utpl-1/export', headers: operatorA });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-disposition']).toContain('utpl-1.atlas-template.json');
    const pkg = exported.json();
    expect(pkg).toMatchObject({ format: 'atlas-template-v1', meta: { name: 'My Flow 2', tags: ['x'], category: 'ops' }, graph });
    expect((await built.app.inject({ method: 'POST', url: '/api/templates/import', headers: operatorA, payload: {} })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/templates/import', headers: operatorA, payload: { url: 'http://x' } })).statusCode).toBe(422);
    const imported = await built.app.inject({ method: 'POST', url: '/api/templates/import', headers: operatorA, payload: { package: pkg } });
    expect(imported.statusCode).toBe(201);
    expect(imported.json()).toMatchObject({ id: 'utpl-2', name: 'My Flow 2', source: 'user' });
    expect((await built.app.inject({ method: 'DELETE', url: '/api/templates/utpl-2', headers: operatorA })).json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'DELETE', url: '/api/templates/utpl-2', headers: operatorA })).statusCode).toBe(404);
  });
});
