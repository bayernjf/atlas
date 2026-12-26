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

const ROWS: Array<[string, string, string, number, number, number, string, string, string, string]> = [
  ['2026-10-13T10:00:00+00:00', 'ai_decision', 'm1', 10, 5, 15, 'ok', 'ai-1', 'g1', 'r1'],
  ['2026-10-13T11:00:00+00:00', 'condition_llm', 'm1', 20, 6, 26, 'ok', 'cond-1', 'g1', 'r1'],
  ['2026-10-14T09:00:00+00:00', 'ai_decision', 'm2', 30, 7, 37, 'error', 'ai-1', 'g2', 'r2'],
];

describe('LLM usage routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_usage_${suffix}`;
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
    for (const tenant of ['t1', 't2']) {
      for (const row of ROWS) {
        await pool.query(
          `INSERT INTO llm_usage (tenant_id, ts, caller, node_id, graph_id, run_id, model,
                                  prompt_tokens, completion_tokens, total_tokens, latency_ms, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [tenant, row[0], row[1], row[7], row[8], row[9], row[2], row[3], row[4], row[5], 1.5, row[6]],
        );
      }
    }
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

  it('returns tenant-scoped recent usage in reverse ts order with limit clamp', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/usage/recent' })).statusCode).toBe(401);
    const viewer = await login('viewer-a', 'viewer123');
    const recent = await built.app.inject({ method: 'GET', url: '/api/usage/recent', headers: viewer });
    expect(recent.statusCode).toBe(200);
    const items = (recent.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.ts)).toEqual([
      '2026-10-14T09:00:00+00:00', '2026-10-13T11:00:00+00:00', '2026-10-13T10:00:00+00:00',
    ]);
    expect(items[0]).toEqual({
      tenantId: 't1', ts: '2026-10-14T09:00:00+00:00', caller: 'ai_decision', nodeId: 'ai-1',
      graphId: 'g2', runId: 'r2', model: 'm2', promptTokens: 30, completionTokens: 7,
      totalTokens: 37, latencyMs: 1.5, status: 'error',
    });
    expect(new Set(items.map((item) => item.tenantId))).toEqual(new Set(['t1']));

    const one = await built.app.inject({ method: 'GET', url: '/api/usage/recent?limit=1', headers: viewer });
    expect((one.json() as { items: unknown[] }).items).toHaveLength(1);
    const clampedHigh = await built.app.inject({ method: 'GET', url: '/api/usage/recent?limit=9999', headers: viewer });
    expect((clampedHigh.json() as { items: unknown[] }).items).toHaveLength(3);
    const clampedLow = await built.app.inject({ method: 'GET', url: '/api/usage/recent?limit=0', headers: viewer });
    expect((clampedLow.json() as { items: unknown[] }).items).toHaveLength(1);
    expect((await built.app.inject({ method: 'GET', url: '/api/usage/recent?limit=abc', headers: viewer })).statusCode).toBe(422);

    const adminB = await login('admin-b', 'admin123');
    const other = await built.app.inject({ method: 'GET', url: '/api/usage/recent', headers: adminB });
    const otherItems = (other.json() as { items: Array<{ tenantId: string }> }).items;
    expect(new Set(otherItems.map((item) => item.tenantId))).toEqual(new Set(['t2']));
  });

  it('aggregates summary by caller/model/day consistent with detail and filters time windows', async () => {
    const viewer = await login('viewer-a', 'viewer123');
    const detail = await built.app.inject({ method: 'GET', url: '/api/usage/recent?limit=200', headers: viewer });
    const detailItems = (detail.json() as { items: Array<{ totalTokens: number }> }).items;

    for (const groupBy of ['caller', 'model', 'day']) {
      const resp = await built.app.inject({
        method: 'GET', url: `/api/usage/summary?group_by=${groupBy}`, headers: viewer,
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as {
        groupBy: string; since: null; until: null;
        items: Array<{ key: string; calls: number; totalTokens: number; errors: number }>;
      };
      expect(body.groupBy).toBe(groupBy);
      expect(body.since).toBeNull();
      expect(body.until).toBeNull();
      expect(body.items.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(78);
      expect(body.items.reduce((sum, row) => sum + row.calls, 0)).toBe(detailItems.length);
    }

    const byCaller = await built.app.inject({
      method: 'GET', url: '/api/usage/summary?group_by=caller', headers: viewer,
    });
    const callerItems = (byCaller.json() as { items: Array<Record<string, number | string>> }).items;
    const ai = callerItems.find((item) => item.key === 'ai_decision')!;
    expect(ai).toMatchObject({ calls: 2, promptTokens: 40, completionTokens: 12, totalTokens: 52, errors: 1 });

    const byDay = await built.app.inject({
      method: 'GET', url: '/api/usage/summary?group_by=day', headers: viewer,
    });
    expect((byDay.json() as { items: Array<{ key: string }> }).items.map((row) => row.key).sort()).toEqual([
      '2026-10-13', '2026-10-14',
    ]);

    const since = '2026-10-14T00:00:00+00:00';
    const until = '2026-10-14T23:59:59+00:00';
    const window = await built.app.inject({
      method: 'GET',
      url: `/api/usage/summary?group_by=caller&since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`,
      headers: viewer,
    });
    const windowBody = window.json() as {
      since: string; until: string; items: Array<{ key: string; totalTokens: number }>;
    };
    expect(windowBody.since).toBe(since);
    expect(windowBody.until).toBe(until);
    expect(windowBody.items).toEqual([
      { key: 'ai_decision', calls: 1, promptTokens: 30, completionTokens: 7, totalTokens: 37, errors: 1 },
    ]);

    const otherTenant = await built.app.inject({
      method: 'GET', url: '/api/usage/summary?group_by=caller', headers: await login('admin-b', 'admin123'),
    });
    expect((otherTenant.json() as { items: Array<{ totalTokens: number }> }).items.reduce((s, r) => s + r.totalTokens, 0)).toBe(78);
  });

  it('rejects invalid group_by with Chinese 422 and enforces forced password rotation gate', async () => {
    const viewer = await login('viewer-a', 'viewer123');
    const bad = await built.app.inject({ method: 'GET', url: '/api/usage/summary?group_by=nope', headers: viewer });
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toEqual({ detail: ['group_by 必须是 caller/model/day 之一，收到：nope'] });

    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const prodLogin = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    expect(prodLogin.json().mustChangePassword).toBe(true);
    const gated = await built.app.inject({
      method: 'GET', url: '/api/usage/summary',
      headers: { authorization: `Bearer ${prodLogin.json().token as string}` },
    });
    expect(gated.statusCode).toBe(403);
    expect(gated.json().detail.code).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');
  });
});
