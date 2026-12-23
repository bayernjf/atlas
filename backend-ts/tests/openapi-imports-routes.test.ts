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

const spec = {
  openapi: '3.0.3',
  info: { title: 'Demo Shop API', version: '1.0' },
  servers: [{ url: 'https://api.example.com/' }],
  security: [{ apiKey: [] }],
  components: {
    securitySchemes: {
      apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      bearerAuth: { type: 'http', scheme: 'bearer' },
    },
  },
  paths: {
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get order',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
      post: {
        operationId: 'updateOrder',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] } } } },
      },
    },
  },
};

describe('OpenAPI preview/imports/credentials routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_openapi_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let operatorA: { authorization: string };
  let viewerA: { authorization: string };
  let specId = '';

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

  it('previews document with normalized operations and source validation', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/openapi/preview', headers: viewerA, payload: { content: JSON.stringify(spec) } })).statusCode).toBe(403);
    const exclusive = await built.app.inject({ method: 'POST', url: '/api/openapi/preview', headers: operatorA, payload: { content: '{}', url: 'https://example.com' } });
    expect(exclusive.statusCode).toBe(422);
    expect(exclusive.json().detail.code).toBe('OPENAPI_DOCUMENT_SOURCE_EXCLUSIVE');
    const preview = await built.app.inject({ method: 'POST', url: '/api/openapi/preview', headers: operatorA, payload: { content: JSON.stringify(spec) } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ title: 'Demo Shop API', base_url: 'https://api.example.com', imported_count: 2, skipped_count: 0 });
    expect(preview.json().operations[0]).toMatchObject({ name: 'get_order', method: 'get', path: '/orders/{id}', permission: 'read', idempotent: true, locations: { id: 'path' }, security: [['apiKey']] });
    expect(preview.json().operations[1].input_schema.properties.body.required).toEqual(['note']);
  });

  it('imports, dedupes, updates credentials, soft deletes, restores, purges', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/openapi/imports', headers: viewerA, payload: { content: JSON.stringify(spec) } })).statusCode).toBe(403);
    const imported = await built.app.inject({ method: 'POST', url: '/api/openapi/imports', headers: operatorA, payload: { content: JSON.stringify(spec), credentials: { apiKey: 'k-1' } } });
    expect(imported.statusCode).toBe(201);
    specId = imported.json().spec_id as string;
    expect(specId).toMatch(/^openapi-\d+$/);
    expect(imported.json().operations).toHaveLength(2);
    expect(imported.json().credential_envelopes.apiKey).toContain('enc$v1$');
    expect(imported.json().content_hash).toMatch(/^[0-9a-f]{64}$/);

    const dup = await built.app.inject({ method: 'POST', url: '/api/openapi/imports', headers: operatorA, payload: { content: JSON.stringify(spec) } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().detail).toMatchObject({ code: 'OPENAPI_SPEC_ALREADY_IMPORTED', existingSpecId: specId });
    const unknownCred = await built.app.inject({ method: 'POST', url: '/api/openapi/imports', headers: operatorA, payload: { content: JSON.stringify({ ...spec, info: { title: 'Other', version: '1' } }), credentials: { nope: 'x' } } });
    expect(unknownCred.statusCode).toBe(422);
    expect(unknownCred.json().detail.code).toBe('OPENAPI_CREDENTIAL_SCHEME_UNKNOWN');

    const getOne = await built.app.inject({ method: 'GET', url: `/api/openapi/imports/${specId}`, headers: viewerA });
    expect(getOne.statusCode).toBe(200);
    expect(getOne.json().title).toBe('Demo Shop API');
    expect((await built.app.inject({ method: 'GET', url: '/api/openapi/imports', headers: viewerA })).json().items).toHaveLength(1);

    const cred = await built.app.inject({
      method: 'PUT', url: `/api/openapi/imports/${specId}/credentials`, headers: operatorA,
      payload: { credentials: { bearerAuth: 'token-123', apiKey: null } },
    });
    expect(cred.statusCode).toBe(200);
    expect(cred.json()).toEqual({ configured: ['bearerAuth'] });
    const stored = await pool.query('SELECT credential_envelopes FROM openapi_imports WHERE id=$1', [specId]);
    expect(Object.keys(stored.rows[0].credential_envelopes)).toEqual(['bearerAuth']);

    expect((await built.app.inject({ method: 'DELETE', url: `/api/openapi/imports/${specId}`, headers: operatorA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'DELETE', url: `/api/openapi/imports/${specId}?hard=true`, headers: adminA })).json().detail.code).toBe('OPENAPI_NOT_SOFT_DELETED');
    expect((await built.app.inject({ method: 'DELETE', url: `/api/openapi/imports/${specId}`, headers: adminA })).json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'GET', url: `/api/openapi/imports/${specId}`, headers: viewerA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/openapi/imports', headers: viewerA })).json().items).toHaveLength(0);
    // 软删后允许再次导入同内容，再恢复时命中同指纹冲突 409。
    const reimport = await built.app.inject({ method: 'POST', url: '/api/openapi/imports', headers: operatorA, payload: { content: JSON.stringify(spec) } });
    expect(reimport.statusCode).toBe(201);
    const clash = await built.app.inject({ method: 'POST', url: `/api/openapi/imports/${specId}/restore`, headers: adminA });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().detail).toMatchObject({ code: 'OPENAPI_RESTORE_CLASH', existingSpecId: reimport.json().spec_id });

    const listAll = await built.app.inject({ method: 'GET', url: '/api/openapi/imports?include_deleted=true', headers: adminA });
    expect(listAll.json().items).toHaveLength(2);
    expect((await built.app.inject({ method: 'GET', url: '/api/openapi/imports?include_deleted=true', headers: viewerA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'DELETE', url: `/api/openapi/imports/${specId}?hard=true`, headers: adminA })).statusCode).toBe(204);
    expect((await built.app.inject({ method: 'DELETE', url: `/api/openapi/imports/${specId}?hard=true`, headers: adminA })).statusCode).toBe(404);
  });
});
