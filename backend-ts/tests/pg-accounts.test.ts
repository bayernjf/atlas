import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { PgUserStore } from '../src/iam/pg_accounts.js';
import { PgSessionStore } from '../src/iam/pg_sessions.js';
import { applyPending } from '../src/storage/migrations.js';
import type { Principal } from '../src/iam/principals.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('PG-backed IAM user store (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_pg_iam_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let app: ReturnType<typeof buildApp>['app'];
  let closeApp: () => Promise<void>;
  const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    const seeded = await new PgUserStore(pool).ensureSeeded();
    expect(seeded).toBe(4);
    expect(await new PgUserStore(pool).ensureSeeded()).toBe(0);
    const built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: '', metricsToken: '' },
      pool,
      iamStorage: 'pg',
    });
    app = built.app;
    closeApp = async () => {
      await app.close();
      await built.db.destroy();
    };
  }, 120000);

  afterAll(async () => {
    delete process.env.ATLAS_ENV;
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    void originalEnv;
    if (closeApp) await closeApp();
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  const login = (username: string, password: string) => app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username, password },
  });

  it('persists created users, updates, passwords and rotation flags through routes', async () => {
    const adminLogin = await login('admin-a', 'admin123');
    expect(adminLogin.statusCode).toBe(200);
    const adminHeader = { authorization: `Bearer ${adminLogin.json().token as string}` };
    const created = await app.inject({
      method: 'POST', url: '/api/users', headers: adminHeader,
      payload: { username: 'pg-user', password: 'StrongPass!2026', displayName: 'PG 用户', role: 'operator' },
    });
    expect(created.statusCode).toBe(201);
    const dup = await app.inject({
      method: 'POST', url: '/api/users', headers: adminHeader,
      payload: { username: 'pg-user', password: 'StrongPass!2026', displayName: '重复', role: 'viewer' },
    });
    expect(dup.statusCode).toBe(409);

    const otherTenantAdmin = await login('admin-b', 'admin123');
    const cross = await app.inject({
      method: 'POST', url: '/api/users',
      headers: { authorization: `Bearer ${otherTenantAdmin.json().token as string}` },
      payload: { username: 'pg-user', password: 'StrongPass!2026', displayName: '跨租户', role: 'viewer' },
    });
    expect(cross.statusCode).toBe(409);

    const userLogin = await login('pg-user', 'StrongPass!2026');
    expect(userLogin.statusCode).toBe(200);
    const userToken = userLogin.json().token as string;
    const sessionStore = new PgSessionStore(pool);
    expect((await sessionStore.principalForToken(userToken))?.username).toBe('pg-user');
    const issued = (await sessionStore.principalForToken(userToken))!;
    const expired = await sessionStore.issue(issued as Principal, { now: Date.now() / 1000 - 20, ttlSeconds: 10 });
    expect(await sessionStore.principalForToken(expired)).toBeNull();
    expect((await pool.query('SELECT 1 FROM iam_sessions WHERE token = $1', [expired])).rowCount).toBe(0);
    const changed = await app.inject({
      method: 'POST', url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { oldPassword: 'StrongPass!2026', newPassword: 'Changedpass-3' },
    });
    expect(changed.statusCode).toBe(200);
    expect(await sessionStore.principalForToken(userToken)).not.toBeNull();
    expect((await login('pg-user', 'StrongPass!2026')).statusCode).toBe(401);
    expect((await login('pg-user', 'Changedpass-3')).statusCode).toBe(200);

    const fresh = new PgUserStore(pool);
    const row = await fresh.get('t1', 'pg-user');
    expect(row?.passwordRotatedAt).not.toBeNull();
    expect(await fresh.verifyCurrentPassword('t1', 'pg-user', 'Changedpass-3')).toBe(true);

    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const prodLogin = await login('pg-user', 'Changedpass-3');
    expect(prodLogin.statusCode).toBe(200);
    expect(prodLogin.json().mustChangePassword).toBe(false);
    delete process.env.ATLAS_ENV;
    const patched = await app.inject({
      method: 'PATCH', url: '/api/users/pg-user', headers: adminHeader,
      payload: { displayName: 'PG 改名', status: 'disabled' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ displayName: 'PG 改名', status: 'disabled' });
    const disabledLogin = await login('pg-user', 'Changedpass-3');
    expect(disabledLogin.statusCode).toBe(403);
    expect(disabledLogin.json().detail.code).toBe('AUTH_ACCOUNT_DISABLED');
    expect(await sessionStore.principalForToken(prodLogin.json().token as string)).toBeNull();
  });
});
