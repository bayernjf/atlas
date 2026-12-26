import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { compareRouteParity, type PythonRouteSnapshot } from '../src/openapi.js';

const here = dirname(fileURLToPath(import.meta.url));
const snapshot = JSON.parse(
  readFileSync(resolve(here, '../../tests/api_surface_snapshot.json'), 'utf8'),
) as PythonRouteSnapshot;
const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

function restoreEnv(): void {
  if (originalEnv.ATLAS_ENV === undefined) delete process.env.ATLAS_ENV;
  else process.env.ATLAS_ENV = originalEnv.ATLAS_ENV;
  if (originalEnv.ATLAS_ENABLE_DEMO_MOCK === undefined) delete process.env.ATLAS_ENABLE_DEMO_MOCK;
  else process.env.ATLAS_ENABLE_DEMO_MOCK = originalEnv.ATLAS_ENABLE_DEMO_MOCK;
}

describe('OpenAPI generation and Python snapshot parity', () => {
  afterEach(restoreEnv);

  it('generates an OpenAPI 3.1 document from registered Fastify routes', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const response = await built.app.inject({ method: 'GET', url: '/openapi.json' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/json');
      const doc = response.json() as { openapi: string; paths: Record<string, Record<string, unknown>> };
      expect(doc.openapi).toBe('3.1.0');
      expect(Object.keys(doc.paths)).toHaveLength(176);
      expect(doc.paths['/api/users/{username}']?.patch).toMatchObject({
        operationId: 'patch_api_users_username',
      });
      for (const path of ['/api/auth/login', '/api/auth/me', '/api/users', '/api/graphs', '/api/health', '/api/ready', '/metrics', '/openapi.json', '/docs', '/redoc']) {
        expect(doc.paths[path], path).toBeTruthy();
      }
      const docs = await built.app.inject({ method: 'GET', url: '/docs' });
      expect(docs.statusCode).toBe(200);
      expect(docs.body).toContain("url: '/openapi.json'");
      const redoc = await built.app.inject({ method: 'GET', url: '/redoc' });
      expect(redoc.statusCode).toBe(200);
      expect(redoc.body).toContain('spec-url="/openapi.json"');
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('applies the Python semantic schema contract to the generated document', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const doc = (await built.app.inject({ method: 'GET', url: '/openapi.json' })).json() as {
        components: { schemas: Record<string, unknown> };
        paths: Record<string, Record<string, Record<string, unknown>>>;
      };
      expect(Object.keys(doc.components.schemas)).toHaveLength(61);
      expect(doc.components.schemas.LoginRequest).toBeTruthy();
      expect(doc.components.schemas.UpdateUserRequest).toBeTruthy();
      expect(doc.paths['/api/auth/login']?.post).toMatchObject({
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginRequest' } } } },
        responses: {
          200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginResponse' } } } },
          422: { content: { 'application/json': { schema: { $ref: '#/components/schemas/HTTPValidationError' } } } },
        },
      });
      expect(doc.paths['/api/users/{username}']?.patch).toMatchObject({
        parameters: [{ in: 'path', name: 'username', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/UpdateUserRequest' } } } },
      });
      expect(doc.paths['/api/channels/{binding_id}/remote-webhooks/{topic:path}']?.delete).toMatchObject({
        parameters: [
          { in: 'path', name: 'binding_id', required: true },
          { in: 'path', name: 'topic', required: true },
        ],
      });
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('reports route parity against the Python api_surface_snapshot with unknown=0', () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const parity = compareRouteParity(built.openapi.routes, snapshot);
      expect(parity.pythonTotal).toBe(219);
      expect(parity.tsTotal).toBe(219);
      expect(parity.implemented).toBe(219);
      expect(parity.unknown).toEqual([]);
      expect(parity.missing).toHaveLength(0);
      expect(parity.tsRoutes).toContain('PATCH /api/users/{username}');
      expect(parity.tsRoutes).toContain('GET /api/audit/events');
      expect(parity.tsRoutes).toContain('GET /api/audit/export');
      expect(parity.tsRoutes).toContain('POST /api/feedback');
      expect(parity.tsRoutes).toContain('GET /api/feedback');
      expect(parity.tsRoutes).toContain('POST /api/channels');
      expect(parity.tsRoutes).toContain('DELETE /api/channels/{binding_id}/remote-webhooks/{topic:path}');
      expect(parity.unknown).toHaveLength(0);
    } finally {
      built.app.close();
      built.db.destroy();
    }
  });

  it('gates the OpenAPI surface by demo surface and metrics by prod fail-closed token', async () => {
    delete process.env.ATLAS_ENV;
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const devHealth = await built.app.inject({ method: 'GET', url: '/api/health' });
      expect(devHealth.json()).toEqual({ status: 'ok', demo_surface: true });
      expect((await built.app.inject({ method: 'GET', url: '/openapi.json' })).statusCode).toBe(200);
      expect((await built.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(200);

      process.env.ATLAS_ENV = 'prod';
      const prodHealth = await built.app.inject({ method: 'GET', url: '/api/health' });
      expect(prodHealth.json()).toEqual({ status: 'ok', demo_surface: false });
      for (const url of ['/openapi.json', '/docs', '/docs/oauth2-redirect', '/redoc']) {
        const response = await built.app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBe(404);
        expect(response.json()).toEqual({ detail: 'Not Found' });
      }
      expect((await built.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);

      process.env.ATLAS_ENABLE_DEMO_MOCK = '1';
      expect((await built.app.inject({ method: 'GET', url: '/openapi.json' })).statusCode).toBe(200);
      expect((await built.app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    } finally {
      await built.app.close();
      await built.db.destroy();
    }

    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    process.env.ATLAS_ENV = 'prod';
    const tokenApp = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: 'secret-metrics-token' } });
    try {
      expect((await tokenApp.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401);
      expect((await tokenApp.app.inject({
        method: 'GET', url: '/metrics', headers: { authorization: 'Bearer wrong' },
      })).statusCode).toBe(401);
      const ok = await tokenApp.app.inject({
        method: 'GET', url: '/metrics', headers: { authorization: 'Bearer secret-metrics-token' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain('atlas_up 1');
    } finally {
      await tokenApp.app.close();
      await tokenApp.db.destroy();
    }
  });

  it('rejects oversized /api write bodies via Content-Length before routing', async () => {
    const built = buildApp({
      config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '', maxBodyBytes: 16 },
    });
    try {
      const payload = JSON.stringify({ username: 'operator-a', password: 'password-123' });
      const response = await built.app.inject({
        method: 'POST', url: '/api/auth/login', payload,
        headers: { 'content-type': 'application/json' },
      });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toEqual({ detail: '请求体超过大小上限' });
      const getResp = await built.app.inject({ method: 'GET', url: '/api/health' });
      expect(getResp.statusCode).toBe(200);
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });
});
