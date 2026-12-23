import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Feedback routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_feedback_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

  afterEach(() => {
    if (originalEnv.ATLAS_ENV === undefined) delete process.env.ATLAS_ENV;
    else process.env.ATLAS_ENV = originalEnv.ATLAS_ENV;
    if (originalEnv.ATLAS_ENABLE_DEMO_MOCK === undefined) delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    else process.env.ATLAS_ENABLE_DEMO_MOCK = originalEnv.ATLAS_ENABLE_DEMO_MOCK;
  });

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: '', metricsToken: '' },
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

  async function login(username: string, password: string): Promise<{ authorization: string }> {
    const response = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username, password },
    });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().token as string}` };
  }

  it('lets any authenticated role submit feedback while only admin lists per tenant', async () => {
    expect((await built.app.inject({
      method: 'POST', url: '/api/feedback', payload: { type: 'bug', content: '匿名' },
    })).statusCode).toBe(401);

    const viewer = await login('viewer-a', 'viewer123');
    const created = await built.app.inject({
      method: 'POST', url: '/api/feedback', headers: viewer,
      payload: { type: 'suggestion', content: 'viewer 反馈', contact: 'wechat: test' },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as Record<string, string>;
    expect(body.id).toMatch(/^feedback-\d+$/);
    expect(body).toMatchObject({
      type: 'suggestion', content: 'viewer 反馈', contact: 'wechat: test',
    });
    expect(body.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/);

    for (const headers of [viewer, await login('operator-a', 'operator123')]) {
      expect((await built.app.inject({ method: 'GET', url: '/api/feedback', headers })).statusCode).toBe(403);
    }
    const adminA = await login('admin-a', 'admin123');
    const listed = await built.app.inject({ method: 'GET', url: '/api/feedback', headers: adminA });
    expect(listed.statusCode).toBe(200);
    const items = (listed.json() as { items: Array<Record<string, string>> }).items;
    expect(items.map((item) => item.content)).toEqual(['viewer 反馈']);

    const adminB = await login('admin-b', 'admin123');
    const other = await built.app.inject({ method: 'GET', url: '/api/feedback', headers: adminB });
    expect(other.json()).toEqual({ items: [] });

    const defaultContact = await built.app.inject({
      method: 'POST', url: '/api/feedback', headers: viewer,
      payload: { type: 'bug', content: '无联系方式' },
    });
    expect(defaultContact.statusCode).toBe(201);
    expect((defaultContact.json() as { contact: string }).contact).toBe('');
  });

  it('rejects invalid feedback payloads with 422', async () => {
    const viewer = await login('viewer-a', 'viewer123');
    for (const payload of [
      { type: 'other', content: 'x' },
      { type: 'bug', content: '' },
      { type: 'bug', content: 'x'.repeat(2001) },
      { type: 'bug', content: 'ok', contact: 'c'.repeat(201) },
    ]) {
      const response = await built.app.inject({ method: 'POST', url: '/api/feedback', headers: viewer, payload });
      expect(response.statusCode).toBe(422);
    }
  });

  it('exempts feedback submission from the forced password rotation gate while listing stays gated', async () => {
    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const viewer = await login('viewer-a', 'viewer123');
    const created = await built.app.inject({
      method: 'POST', url: '/api/feedback', headers: viewer,
      payload: { type: 'bug', content: '首登改密前报障' },
    });
    expect(created.statusCode).toBe(201);
    const adminA = await login('admin-a', 'admin123');
    const listed = await built.app.inject({ method: 'GET', url: '/api/feedback', headers: adminA });
    expect(listed.statusCode).toBe(403);
    expect(listed.json().detail.code).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');
  });
});
