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

describe('Channel binding, webhook and inbound routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_channels_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let operatorA: { authorization: string };
  let viewerA: { authorization: string };
  let bindingId = '';
  let connectionId = '';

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
    await pool.query(`INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
      VALUES ('g1', 't1', '{"version":1,"nodes":[],"edges":[]}'::jsonb, 0, '2026-01-01T00:00:00Z')`);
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

  const plainEnvelope = (text: string) => `enc$v1$plain$${Buffer.from(text).toString('base64url')}`;

  it('binds, validates subscriptions/mappings, tests missing token and deletes with role gates', async () => {
    const created = await built.app.inject({
      method: 'POST', url: '/api/connections', headers: adminA,
      payload: { provider: 'generic', displayName: 'Shop', authUrl: 'https://example.com/a', tokenUrl: 'https://example.com/t', clientId: 'cid', clientSecret: 'sec', scopes: [], redirectUri: 'https://example.com/cb' },
    });
    expect(created.statusCode).toBe(201);
    connectionId = created.json().id as string;

    expect((await built.app.inject({ method: 'POST', url: '/api/channels', headers: viewerA, payload: { provider: 'shopify', connectionId, config: { shop: 'demo' } } })).statusCode).toBe(403);
    const invalid = await built.app.inject({ method: 'POST', url: '/api/channels', headers: operatorA, payload: { provider: 'nope', connectionId, config: { shop: 'demo' } } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().detail.code).toBe('CHANNEL_INVALID_PARAMETER');

    const bound = await built.app.inject({
      method: 'POST', url: '/api/channels', headers: operatorA,
      payload: { provider: 'shopify', connectionId, config: { shop: 'https://demo.myshopify.com/admin', inbound_secret: 'in-secret' } },
    });
    expect(bound.statusCode).toBe(201);
    bindingId = bound.json().id as string;
    expect(bound.json()).toMatchObject({ provider: 'shopify', connectionId, config: { shop: 'demo', apiVersion: '2025-01' }, status: 'connected' });
    expect(JSON.stringify(bound.json())).not.toContain('in-secret');
    expect(bound.json().id).toMatch(/^ch-[0-9a-f]{32}$/);

    const dup = await built.app.inject({ method: 'POST', url: '/api/channels', headers: operatorA, payload: { provider: 'shopify', connectionId, config: { shop: 'demo' } } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().detail.code).toBe('CHANNEL_ALREADY_BOUND');

    const list = await built.app.inject({ method: 'GET', url: '/api/channels', headers: viewerA });
    expect(list.json().items).toHaveLength(1);
    expect((await built.app.inject({ method: 'GET', url: '/api/channels/nope', headers: viewerA })).statusCode).toBe(404);

    const badSubs = await built.app.inject({
      method: 'PUT', url: `/api/channels/${bindingId}/webhooks`, headers: adminA,
      payload: { subscriptions: [{ topic: 'orders/delete', graphId: 'g1' }, { topic: 'orders/create', graphId: 'missing' }] },
    });
    expect(badSubs.statusCode).toBe(422);
    expect(badSubs.json().detail).toHaveLength(2);
    const subs = await built.app.inject({
      method: 'PUT', url: `/api/channels/${bindingId}/webhooks`, headers: adminA,
      payload: { subscriptions: [{ topic: 'orders/create', graphId: 'g1' }] },
    });
    expect(subs.statusCode).toBe(200);
    expect(subs.json().items).toEqual([{ topic: 'orders/create', graphId: 'g1', enabled: true }]);

    const badMap = await built.app.inject({
      method: 'PUT', url: `/api/channels/${bindingId}/inbound-mappings`, headers: adminA,
      payload: { mappings: [{ conversationId: 'c1', graphId: 'g1', agentId: 'nope' }] },
    });
    expect(badMap.statusCode).toBe(422);
    expect(badMap.json().detail[0]).toContain('agent 不存在');
    const mapped = await built.app.inject({
      method: 'PUT', url: `/api/channels/${bindingId}/inbound-mappings`, headers: adminA,
      payload: { mappings: [{ conversationId: 'c1', graphId: 'g1' }] },
    });
    expect(mapped.statusCode).toBe(200);
    expect(mapped.json().items).toEqual([{ conversationId: 'c1', graphId: 'g1', agentId: null, enabled: true }]);
    expect((await built.app.inject({ method: 'GET', url: `/api/channels/${bindingId}/inbound-mappings`, headers: viewerA })).json().items).toHaveLength(1);

    const missingToken = await built.app.inject({ method: 'POST', url: `/api/channels/${bindingId}/test`, headers: operatorA });
    expect(missingToken.statusCode).toBe(200);
    expect(missingToken.json()).toMatchObject({ ok: false, status: 'error' });
    expect((await built.app.inject({ method: 'GET', url: `/api/channels/${bindingId}`, headers: viewerA })).json().status).toBe('error');

    await pool.query('UPDATE oauth_connections SET access_token_envelope=$1, client_secret_envelope=$2 WHERE id=$3',
      [plainEnvelope('shpat_token'), plainEnvelope('client-secret'), connectionId]);
  });

  it('verifies shopify webhook HMAC, dead-letters, dedupes and exposes metrics', async () => {
    const body = JSON.stringify({ id: 99, total_price: '10.00' });
    const signature = createHmac('sha256', 'client-secret').update(body).digest('base64');
    const baseHeaders = { ...operatorA, 'content-type': 'application/json', 'x-shopify-shop-domain': 'demo.myshopify.com', 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'wh-1', 'x-shopify-hmac-sha256': signature };
    const badSig = await built.app.inject({ method: 'POST', url: `/api/channels/hooks/shopify/${bindingId}`, headers: { ...baseHeaders, 'x-shopify-hmac-sha256': 'bad' }, payload: body });
    expect(badSig.statusCode).toBe(401);

    const ok = await built.app.inject({ method: 'POST', url: `/api/channels/hooks/shopify/${bindingId}`, headers: baseHeaders, payload: body });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ received: true });
    const dup = await built.app.inject({ method: 'POST', url: `/api/channels/hooks/shopify/${bindingId}`, headers: baseHeaders, payload: body });
    expect(dup.json()).toEqual({ duplicate: true });

    const dead = await built.app.inject({ method: 'GET', url: '/api/channels/webhooks/dead-letters?topic=orders%2Fcreate', headers: viewerA });
    expect(dead.json().items).toHaveLength(1);
    expect(dead.json().items[0]).toMatchObject({ webhookId: 'wh-1', bindingId, topic: 'orders/create', shop: 'demo.myshopify.com', reasons: [{ graphId: 'g1', code: 'NO_PUBLISHED_VERSION' }] });
    const replay = await built.app.inject({ method: 'POST', url: '/api/channels/webhooks/dead-letters/wh-1/replay', headers: operatorA });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ webhookId: 'wh-1', status: 'dead', reasons: [{ graphId: 'g1', code: 'NO_PUBLISHED_VERSION' }] });
    const metrics = await built.app.inject({ method: 'GET', url: '/api/channels/webhooks/metrics', headers: viewerA });
    expect(metrics.json()).toMatchObject({ totals: { received: 0, dead: 1, duplicates: 1 } });
    expect((await built.app.inject({ method: 'DELETE', url: '/api/channels/webhooks/dead-letters/wh-1', headers: viewerA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/channels/webhooks/dead-letters/wh-1', headers: adminA })).json()).toEqual({ deleted: true });
  });

  it('verifies inbound HMAC, handles duplicate/dead-letter and unregisters channel', async () => {
    const raw = JSON.stringify({ messageId: 'msg-1', conversationId: 'c1', channel: 'fake', data: { text: 'hi' } });
    const sig = createHmac('sha256', 'in-secret').update(raw).digest('base64');
    const headers = { 'content-type': 'application/json', 'x-inbound-signature': sig };
    expect((await built.app.inject({ method: 'POST', url: `/api/channels/inbound/${bindingId}`, headers: { ...headers, 'x-inbound-signature': 'bad' }, payload: raw })).statusCode).toBe(401);
    const received = await built.app.inject({ method: 'POST', url: `/api/channels/inbound/${bindingId}`, headers, payload: raw });
    expect(received.statusCode).toBe(200);
    expect(received.json()).toEqual({ deadLetter: true, messageId: 'msg-1' });
    const dup = await built.app.inject({ method: 'POST', url: `/api/channels/inbound/${bindingId}`, headers, payload: raw });
    expect(dup.json()).toEqual({ duplicate: true });
    const dead = await built.app.inject({ method: 'GET', url: '/api/channels/inbound/dead-letters', headers: viewerA });
    expect(dead.json().items[0]).toMatchObject({ messageId: 'msg-1', channel: 'fake', conversationId: 'c1', reasons: [{ code: 'NO_PUBLISHED_VERSION' }] });
    const replay = await built.app.inject({ method: 'POST', url: '/api/channels/inbound/dead-letters/msg-1/replay', headers: operatorA });
    expect(replay.json()).toMatchObject({ messageId: 'msg-1', status: 'dead' });
    const metrics = await built.app.inject({ method: 'GET', url: '/api/channels/inbound/metrics', headers: viewerA });
    expect(metrics.json()).toMatchObject({ totals: { received: 0, dead: 1, duplicates: 1 } });
    const session = await built.app.inject({ method: 'GET', url: '/api/channels/inbound/sessions/c1', headers: viewerA });
    expect(session.json()).toEqual({ conversationId: 'c1', items: [] });
    expect((await built.app.inject({ method: 'POST', url: '/api/channels/inbound/dead-letters/msg-1/replay', headers: operatorA })).statusCode).toBe(200);

    expect((await built.app.inject({ method: 'DELETE', url: `/api/channels/${bindingId}`, headers: operatorA })).statusCode).toBe(403);
    const deleted = await built.app.inject({ method: 'DELETE', url: `/api/channels/${bindingId}`, headers: adminA });
    expect(deleted.json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'GET', url: `/api/channels/${bindingId}`, headers: viewerA })).statusCode).toBe(404);
  });

  it('triggers published graph runs for inbound messages and shopify webhooks', async () => {
    const conn = await built.app.inject({
      method: 'POST', url: '/api/connections', headers: adminA,
      payload: { provider: 'generic', displayName: 'Shop2', authUrl: 'https://example.com/a', tokenUrl: 'https://example.com/t', clientId: 'cid2', clientSecret: 'client-secret', scopes: [], redirectUri: 'https://example.com/cb' },
    });
    const connId = conn.json().id as string;
    const bound = await built.app.inject({ method: 'POST', url: '/api/channels', headers: operatorA,
      payload: { provider: 'shopify', connectionId: connId, config: { shop: 'demo', inbound_secret: 'in-secret' } } });
    const bid = bound.json().id as string;
    expect((await built.app.inject({ method: 'PUT', url: `/api/channels/${bid}/inbound-mappings`, headers: adminA,
      payload: { mappings: [{ conversationId: 'c-exec', graphId: 'g1', enabled: true }] } })).statusCode).toBe(200);
    expect((await built.app.inject({ method: 'PUT', url: `/api/channels/${bid}/webhooks`, headers: adminA,
      payload: { subscriptions: [{ topic: 'orders/create', graphId: 'g1', enabled: true }] } })).statusCode).toBe(200);
    const flow = { version: 1, nodes: [{ id: 'trigger-1', type: 'trigger', name: '触发', config: {} }], edges: [] };
    await pool.query(`INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
      VALUES ('g1', 1, 't1', $1::jsonb, now()::text)`, [JSON.stringify(flow)]);

    const raw = JSON.stringify({ messageId: 'msg-exec', conversationId: 'c-exec', channel: 'fake', data: { text: 'hello' } });
    const sig = createHmac('sha256', 'in-secret').update(raw).digest('base64');
    const inbound = await built.app.inject({ method: 'POST', url: `/api/channels/inbound/${bid}`,
      headers: { 'content-type': 'application/json', 'x-inbound-signature': sig }, payload: raw });
    expect(inbound.statusCode).toBe(200);
    expect(inbound.json()).toMatchObject({ received: true, agentId: '' });
    expect(inbound.json().runId).toEqual(expect.any(String));
    const sessions = await built.app.inject({ method: 'GET', url: '/api/channels/inbound/sessions/c-exec', headers: viewerA });
    expect(sessions.json().items[0]).toMatchObject({ messageId: 'msg-exec', channel: 'fake', data: { text: 'hello' } });

    const body = JSON.stringify({ id: 7, total_price: '5.00' });
    const whSig = createHmac('sha256', 'client-secret').update(body).digest('base64');
    const wh = await built.app.inject({ method: 'POST', url: `/api/channels/hooks/shopify/${bid}`,
      headers: { ...operatorA, 'content-type': 'application/json', 'x-shopify-shop-domain': 'demo.myshopify.com', 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'wh-exec', 'x-shopify-hmac-sha256': whSig },
      payload: body });
    expect(wh.statusCode).toBe(200);
    expect(wh.json()).toEqual({ received: true });
    const delivered = await pool.query(`SELECT status FROM webhook_deliveries WHERE tenant_id='t1' AND webhook_id='wh-exec'`);
    expect(delivered.rows[0].status).toBe('received');
    const runs = await pool.query(`SELECT id, status, outputs FROM runs WHERE tenant_id='t1' AND graph_id='g1'`);
    expect(runs.rows.length).toBe(2);
    expect(runs.rows.every((r) => r.status === 'completed')).toBe(true);
    expect(runs.rows.some((r) => r.outputs['trigger-1'].context.payload.messageId === 'msg-exec')).toBe(true);
    expect(runs.rows.some((r) => r.outputs['trigger-1'].context.payload.shop === 'demo.myshopify.com')).toBe(true);
  });
});
