import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('OAuth connection routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_connections_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let viewerA: { authorization: string };
  let operatorA: { authorization: string };
  let server: Server;
  let baseUrl = '';
  const originalFixture = process.env.ATLAS_LOCAL_FIXTURES;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const params = new URLSearchParams(body);
        if (req.url === '/fail') { res.statusCode = 500; res.end('{"error":"bad"}'); return; }
        if (params.get('grant_type') === 'refresh_token') {
          res.end(JSON.stringify({ access_token: 'refreshed-access', expires_in: 3600, token_type: 'Bearer' }));
          return;
        }
        res.end(JSON.stringify({ access_token: 'first-access', refresh_token: 'refresh-1', expires_in: 3600 }));
      });
    });
    await new Promise<void>((resolveReady) => { server.listen(0, '127.0.0.1', resolveReady); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `http://127.0.0.1:${address.port}`;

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
    viewerA = await login('viewer-a', 'viewer123');
    operatorA = await login('operator-a', 'operator123');
  }, 120000);

  afterEach(() => {
    if (originalFixture === undefined) delete process.env.ATLAS_LOCAL_FIXTURES;
    else process.env.ATLAS_LOCAL_FIXTURES = originalFixture;
  });

  afterAll(async () => {
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await new Promise<void>((done) => { server.close(() => done()); });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('serves the static oauth callback page without auth', async () => {
    const page = await built.app.inject({ method: 'GET', url: '/connections/callback' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('已收到平台授权回调');
  });

  it('runs connection CRUD, authorize, exchange, refresh and test', async () => {
    process.env.ATLAS_LOCAL_FIXTURES = '1';
    const payload = {
      provider: 'generic', displayName: 'Demo OAuth', authUrl: `${baseUrl}/auth`, tokenUrl: `${baseUrl}/token`,
      clientId: 'cid', clientSecret: 'sec', scopes: ['read', 'write'], redirectUri: 'http://127.0.0.1/cb',
    };
    expect((await built.app.inject({ method: 'POST', url: '/api/connections', headers: viewerA, payload })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/connections', headers: adminA, payload: { ...payload, clientId: '' } })).json().detail.code).toBe('MISSING_PARAMETER');
    const created = await built.app.inject({ method: 'POST', url: '/api/connections', headers: adminA, payload });
    expect(created.statusCode).toBe(201);
    const conn = created.json();
    expect(conn).toMatchObject({ id: 'conn-1', displayName: 'Demo OAuth', hasClientSecret: true, status: 'draft', scopes: ['read', 'write'] });
    expect(JSON.stringify(conn)).not.toContain('sec');
    const row = await pool.query(`SELECT client_secret_envelope FROM oauth_connections WHERE id = 'conn-1'`);
    expect(row.rows[0].client_secret_envelope).not.toBe('sec');

    const list = await built.app.inject({ method: 'GET', url: '/api/connections', headers: viewerA });
    expect(list.json().items.map((c: { id: string }) => c.id)).toEqual(['conn-1']);
    expect((await built.app.inject({ method: 'GET', url: '/api/connections/conn-1', headers: viewerA })).statusCode).toBe(200);
    const updated = await built.app.inject({
      method: 'PUT', url: '/api/connections/conn-1', headers: adminA, payload: { displayName: 'Renamed' },
    });
    expect(updated.json()).toMatchObject({ displayName: 'Renamed', hasClientSecret: true, scopes: ['read', 'write'] });
    expect((await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/test', headers: operatorA })).json()).toMatchObject({ ok: false, reason: '连接尚未完成授权' });

    const authz = await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/authorize', headers: operatorA });
    expect(authz.statusCode).toBe(200);
    const { state, authorizeUrl } = authz.json();
    expect(authorizeUrl).toContain('response_type=code');
    expect(authorizeUrl).toContain('scope=read+write');
    expect((await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/exchange', headers: operatorA, payload: { code: 'c1', state: 'bad' } })).json().detail.code).toBe('OAUTH_STATE_INVALID');
    expect((await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/exchange', headers: operatorA, payload: { code: '', state } })).statusCode).toBe(422);
    const exchanged = await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/exchange', headers: operatorA, payload: { code: 'code-1', state } });
    expect(exchanged.statusCode).toBe(200);
    expect(exchanged.json()).toMatchObject({ status: 'connected', lastError: null, tokenType: 'Bearer' });
    expect((await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/test', headers: operatorA })).json()).toMatchObject({ ok: true, status: 'connected' });
    const refreshed = await built.app.inject({ method: 'POST', url: '/api/connections/conn-1/refresh', headers: operatorA });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json()).toMatchObject({ status: 'connected' });
    expect((await built.app.inject({ method: 'DELETE', url: '/api/connections/conn-1', headers: viewerA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/connections/conn-1', headers: adminA })).json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'GET', url: '/api/connections/conn-1', headers: viewerA })).statusCode).toBe(404);
  });
});
