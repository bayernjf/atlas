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

const CASES = [
  { case_id: 'c1', name: '退款成功', matches: true, replay_status: 'matched', note: null },
  { case_id: 'c2', name: '退款失败,含逗号', matches: false, replay_status: 'mismatch', note: '金额不符' },
];

describe('Release report routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_reports_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;

  const t1 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't1' };
  const t2 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't2' };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);

    for (const [id, tenant] of [['graph-a', 't1'], ['graph-b', 't1'], ['graph-other', 't2']]) {
      await pool.query(
        `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
         VALUES ($1, $2, '{"version":1,"nodes":[]}'::jsonb, 0, '2026-10-01T00:00:00+00:00')`,
        [id, tenant],
      );
    }
    await pool.query(
      `INSERT INTO release_reports
        (id, tenant_id, seq, graph_id, target, trigger, total, passed, failed, skipped, blocked, pass_rate, cases, created_at)
       VALUES
        ('rr-1', 't1', 1, 'graph-a', 'draft', 'manual', 2, 1, 1, false, true, 0.5, $1::jsonb, '2026-10-01T01:00:00+00:00'),
        ('rr-2', 't1', 2, 'graph-a', 'draft', 'publish-gate', 0, 0, 0, true, false, NULL, '[]'::jsonb, '2026-10-01T02:00:00+00:00'),
        ('rr-3', 't1', 3, 'graph-b', 'draft', 'manual', 1, 1, 0, false, false, 1.0, '[]'::jsonb, '2026-10-01T03:00:00+00:00'),
        ('rr-4', 't2', 4, 'graph-other', 'draft', 'manual', 1, 0, 1, false, false, 0.0, '[]'::jsonb, '2026-10-01T04:00:00+00:00')`,
      [JSON.stringify(CASES)],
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

  it('lists per-graph report summaries newest first without cases', async () => {
    const resp = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports', headers: t1 });
    expect(resp.statusCode).toBe(200);
    const items = (resp.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual(['rr-2', 'rr-1']);
    expect(items[0]).toEqual({
      id: 'rr-2', graph_id: 'graph-a', target: 'draft', trigger: 'publish-gate',
      total: 0, passed: 0, failed: 0, skipped: true, blocked: false,
      pass_rate: null, created_at: '2026-10-01T02:00:00+00:00',
    });
    expect(items[1]).toEqual({
      id: 'rr-1', graph_id: 'graph-a', target: 'draft', trigger: 'manual',
      total: 2, passed: 1, failed: 1, skipped: false, blocked: true,
      pass_rate: 0.5, created_at: '2026-10-01T01:00:00+00:00',
    });
    expect('cases' in items[0]!).toBe(false);

    const missingGraph = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-ghost/release-reports', headers: t1 });
    expect(missingGraph.statusCode).toBe(404);
    expect(missingGraph.json()).toEqual({ detail: 'Graph 不存在：graph-ghost' });
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-other/release-reports', headers: t1 })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports' })).statusCode).toBe(401);
  });

  it('lists cross-graph reports with limit clamp and tenant isolation', async () => {
    const resp = await built.app.inject({ method: 'GET', url: '/api/release-reports', headers: t1 });
    expect(resp.statusCode).toBe(200);
    const items = (resp.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual(['rr-3', 'rr-2', 'rr-1']);
    expect(items.every((item) => !('cases' in item))).toBe(true);

    const one = await built.app.inject({ method: 'GET', url: '/api/release-reports?limit=1', headers: t1 });
    expect((one.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['rr-3']);
    const zero = await built.app.inject({ method: 'GET', url: '/api/release-reports?limit=0', headers: t1 });
    expect((zero.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['rr-3']);
    const high = await built.app.inject({ method: 'GET', url: '/api/release-reports?limit=9999', headers: t1 });
    expect((high.json() as { items: unknown[] }).items).toHaveLength(3);
    const bad = await built.app.inject({ method: 'GET', url: '/api/release-reports?limit=abc', headers: t1 });
    expect(bad.statusCode).toBe(422);

    const t2Resp = await built.app.inject({ method: 'GET', url: '/api/release-reports', headers: t2 });
    expect((t2Resp.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['rr-4']);
    expect((await built.app.inject({ method: 'GET', url: '/api/release-reports' })).statusCode).toBe(401);
  });

  it('returns report detail with cases and enforces graph/tenant scoping', async () => {
    const resp = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1', headers: t1 });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual({
      id: 'rr-1', graph_id: 'graph-a', target: 'draft', trigger: 'manual',
      total: 2, passed: 1, failed: 1, skipped: false, blocked: true,
      pass_rate: 0.5, created_at: '2026-10-01T01:00:00+00:00',
      cases: CASES,
    });

    const wrongGraph = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-b/release-reports/rr-1', headers: t1 });
    expect(wrongGraph.statusCode).toBe(404);
    expect(wrongGraph.json()).toEqual({ detail: '发布报告不存在：graph-b/rr-1' });
    const missingReport = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-999', headers: t1 });
    expect(missingReport.statusCode).toBe(404);
    expect(missingReport.json()).toEqual({ detail: '发布报告不存在：graph-a/rr-999' });
    const missingGraph = await built.app.inject({ method: 'GET', url: '/api/graphs/graph-ghost/release-reports/rr-1', headers: t1 });
    expect(missingGraph.statusCode).toBe(404);
    expect(missingGraph.json()).toEqual({ detail: 'Graph 不存在：graph-ghost' });
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-other/release-reports/rr-4', headers: t1 })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1' })).statusCode).toBe(401);
  });

  it('exports CSV with BOM and JSON attachments, validating format and 404 scope', async () => {
    const csv = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1/export', headers: t1,
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toBe('attachment; filename="rr-1.csv"');
    expect(csv.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = csv.body.replace(/^\uFEFF/, '');
    expect(text).toContain('报告ID,rr-1\r\n');
    expect(text).toContain('触发方式,手动门禁\r\n');
    expect(text).toContain('通过率,50.00%\r\n');
    expect(text).toContain('阻塞发布,是\r\n');
    expect(text).toContain('用例ID,用例名,是否匹配,回放状态,备注\r\n');
    expect(text).toContain('c1,退款成功,是,matched,\r\n');
    expect(text).toContain('c2,"退款失败,含逗号",否,mismatch,金额不符\r\n');

    const uncovered = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-2/export', headers: t1,
    });
    expect(uncovered.statusCode).toBe(200);
    expect(uncovered.body).toContain('触发方式,发布门禁');
    expect(uncovered.body).toContain('通过率,未覆盖');
    expect(uncovered.body).toContain('无用例跳过,是');

    const json = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1/export?format=json', headers: t1,
    });
    expect(json.statusCode).toBe(200);
    expect(json.headers['content-type']).toContain('application/json');
    expect(json.headers['content-disposition']).toBe('attachment; filename="rr-1.json"');
    expect(json.json()).toMatchObject({ id: 'rr-1', cases: CASES });

    const badFormat = await built.app.inject({
      method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1/export?format=xlsx', headers: t1,
    });
    expect(badFormat.statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-999/export', headers: t1 })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-ghost/release-reports/rr-1/export', headers: t1 })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/graph-a/release-reports/rr-1/export' })).statusCode).toBe(401);
  });
});
