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

describe('Demo routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_demo_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };
  let operatorA: { authorization: string };
  const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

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
    adminB = await login('admin-b', 'admin123');
    viewerA = await login('viewer-a', 'viewer123');
    operatorA = await login('operator-a', 'operator123');
  }, 120000);

  afterEach(() => {
    for (const key of Object.keys(originalEnv) as Array<keyof typeof originalEnv>) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  afterAll(async () => {
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('serves demo shop console, login and mock endpoints with 404 in prod', async () => {
    const login = await built.app.inject({
      method: 'POST', url: '/api/demo/shop/login', payload: { username: 'demo', password: 'demo' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toEqual({ logged_in: true });
    const orders = await built.app.inject({ method: 'GET', url: '/api/demo/shop/orders' });
    expect(orders.statusCode).toBe(200);
    expect(orders.json().orders).toHaveLength(5);
    expect(orders.json().processed).toEqual([]);
    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/shop/login', payload: { username: 'demo', password: 'bad' },
    })).statusCode).toBe(401);
    expect((await built.app.inject({ method: 'GET', url: '/api/demo/mock/orders' })).statusCode).toBe(401);
    const mock = await built.app.inject({
      method: 'GET', url: '/api/demo/mock/orders', headers: { 'x-demo-token': 'demo-token' },
    });
    expect(mock.json().orders).toHaveLength(2);
    const receipt = await built.app.inject({
      method: 'POST', url: '/api/demo/mock/orders/12345/receipt', payload: { note: 'ok' },
    });
    expect(receipt.json()).toEqual({ order_id: '12345', body: { note: 'ok' }, received: true });
    const page = await built.app.inject({ method: 'GET', url: '/demo/shop' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');

    const created = await built.app.inject({
      method: 'POST', url: '/api/demo/mock/shopify-admin/webhooks.json',
      payload: { webhook: { topic: 'orders/create', address: 'https://example.test/hook', format: 'json' } },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().webhook).toEqual({
      id: 1, topic: 'orders/create', address: 'https://example.test/hook', format: 'json',
    });
    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/mock/shopify-admin/webhooks.json',
      payload: { webhook: { topic: 'orders/create', address: 'https://example.test/hook', format: 'json' } },
    })).statusCode).toBe(422);
    expect((await built.app.inject({
      method: 'GET', url: '/api/demo/mock/shopify-admin/webhooks.json',
    })).json().webhooks).toHaveLength(1);
    expect((await built.app.inject({
      method: 'DELETE', url: '/api/demo/mock/shopify-admin/webhooks/1.json',
    })).statusCode).toBe(200);
    expect((await built.app.inject({
      method: 'DELETE', url: '/api/demo/mock/shopify-admin/webhooks/1.json',
    })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/demo/mock/shopify-admin/webhooks/abc.json' })).statusCode).toBe(404);

    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/shop/login', payload: { username: 'demo', password: 'demo' },
    })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/demo/shop' })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/demo/mock/orders' })).statusCode).toBe(404);
  });

  it('lists deliveries, replays failed deliveries and resets tenant data', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/demo/messages', headers: viewerA })).json())
      .toEqual({ items: [] });
    expect((await built.app.inject({ method: 'GET', url: '/api/demo/deliveries' })).statusCode).toBe(401);
    expect((await built.app.inject({
      method: 'GET', url: '/api/demo/deliveries?status=bad', headers: viewerA,
    })).statusCode).toBe(422);

    const seq1 = Number((await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`)).rows[0]!.seq);
    const seq2 = Number((await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`)).rows[0]!.seq);
    await pool.query(
      `INSERT INTO message_deliveries (tenant_id, id, seq, channel, to_targets, subject, status, attempts, elapsed_ms, error_code, error_message, sent_at, body)
       VALUES ('t1', 'm1', $1, 'webhook', '["https://x.test"]'::jsonb, '告警', 'failed', 3, 12, 'WEBHOOK_SEND_FAILED', 'boom', now(), '正文'),
              ('t1', 'm2', $2, 'email', '["a@b.test"]'::jsonb, '通知', 'delivered:smtp', 1, 5, NULL, NULL, now(), 'body')`,
      [seq1, seq2],
    );
    await pool.query(
      `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at) VALUES ('g-demo', 't1', '{}'::jsonb, 0, now())`,
    );
    const listed = await built.app.inject({ method: 'GET', url: '/api/demo/deliveries?status=failed&limit=500', headers: viewerA });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toHaveLength(1);
    expect(listed.json().items[0]).toMatchObject({ seq: seq1, status: 'failed', to: ['https://x.test'], body: '正文' });

    expect((await built.app.inject({
      method: 'POST', url: `/api/demo/deliveries/${seq1}/replay`, headers: viewerA,
    })).statusCode).toBe(403);
    expect((await built.app.inject({
      method: 'POST', url: `/api/demo/deliveries/${seq2}/replay`, headers: operatorA,
    })).statusCode).toBe(409);
    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/deliveries/999999/replay', headers: operatorA,
    })).statusCode).toBe(404);
    const replayed = await built.app.inject({
      method: 'POST', url: `/api/demo/deliveries/${seq1}/replay`, headers: operatorA,
    });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json().replayOf).toBe(seq1);
    expect(replayed.json().deliveries[0]).toMatchObject({ status: 'in_process', channel: 'webhook', body: '正文' });

    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/reset', headers: operatorA,
    })).statusCode).toBe(403);
    expect((await built.app.inject({
      method: 'POST', url: '/api/demo/reset', headers: adminB,
    })).statusCode).toBe(200);
    expect((await pool.query(`SELECT count(*)::int AS c FROM message_deliveries WHERE tenant_id = 't1'`)).rows[0]!.c).toBe(3);
    const reset = await built.app.inject({ method: 'POST', url: '/api/demo/reset', headers: adminA });
    expect(reset.json()).toEqual({ reset: true });
    expect((await pool.query(`SELECT count(*)::int AS c FROM message_deliveries WHERE tenant_id = 't1'`)).rows[0]!.c).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS c FROM graphs WHERE tenant_id = 't1'`)).rows[0]!.c).toBe(0);
  });
});
