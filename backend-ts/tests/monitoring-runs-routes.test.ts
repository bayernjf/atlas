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

const iso = (ms: number): string => new Date(ms).toISOString().replace('Z', '+00:00');

describe('Monitoring runs, metrics and report routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_monitor_runs_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let viewerA: { authorization: string };
  let adminA: { authorization: string };
  let adminB: { authorization: string };

  const now = Date.now();
  // 锚定在当天 UTC 窗口内，避免测试在 UTC 凌晨运行时跨日拆桶。
  const dayStart = Math.floor(now / 86400000) * 86400000;
  const anchor = Math.max(dayStart + 60 * 1000, now - 60 * 1000);
  const r1Started = iso(anchor - 30 * 1000);
  const r1Finished = iso(anchor - 20 * 1000);
  const r2Finished = iso(anchor - 10 * 1000);
  const r3Finished = iso(anchor);
  const r4Finished = iso(anchor - 10 * 86400 * 1000);
  const rootSpan = { traceId: 'tr-1', spanId: 'sp-root', name: 'run g1', children: [] };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);

    const insert = async (row: Record<string, unknown>) => {
      await pool.query(
        `INSERT INTO monitoring_runs
          (id, tenant_id, graph_id, mode, status, started_at, finished_at, duration_ms, nodes, error,
           trace_id, resolved_version, business, tool_calls, spans, task_id, run_id, agent_id, runtime_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19)`,
        [
          row.id, row.tenant_id ?? 't1', row.graph_id, row.mode ?? 'sync', row.status,
          row.started_at, row.finished_at, row.duration_ms, JSON.stringify(row.nodes ?? []), row.error ?? null,
          row.trace_id ?? '', row.resolved_version ?? null,
          row.business ? JSON.stringify(row.business) : null,
          JSON.stringify(row.tool_calls ?? []), JSON.stringify(row.spans ?? {}),
          row.task_id ?? '', row.run_id ?? '', row.agent_id ?? '', row.runtime_id ?? '',
        ],
      );
    };

    await insert({
      id: 'r1', graph_id: 'g1', status: 'completed', started_at: r1Started, finished_at: r1Finished,
      duration_ms: 100, nodes: [{ node_id: 'n1', node_type: 'tool', status: 'success', error: null }],
      trace_id: 'tr-1', resolved_version: 1,
      business: { auto_refunded: true, manual_escalated: false, refunded_amount: 100, expected_amount: 100, amount_diff: false },
      tool_calls: [
        { node_id: 'n1', tool: 'shop/refund', duration_ms: 10, action_status: 'SUCCESS', error_code: null },
        { node_id: 'n1', tool: 'shop/refund', duration_ms: 30, action_status: 'FAILED', error_code: 'E1' },
        { node_id: 'n1', tool: 'mock', duration_ms: 99, action_status: 'SIMULATED', error_code: null },
      ],
      spans: rootSpan, task_id: 'task-1', run_id: 'r1', agent_id: 'bot-a', runtime_id: 'rt-1',
    });
    await insert({
      id: 'r2', graph_id: 'g1', status: 'error', started_at: iso(anchor - 20 * 1000), finished_at: r2Finished,
      duration_ms: 300, error: 'boom',
      nodes: [
        { node_id: 'n1', node_type: 'tool', status: 'failed', error: 'boom' },
        { node_id: 'n2', node_type: 'ai', status: 'success', error: null },
      ],
      agent_id: 'bot-a',
    });
    await insert({
      id: 'r3', graph_id: 'g2', status: 'cancelled', started_at: iso(anchor - 15 * 1000), finished_at: r3Finished,
      duration_ms: 200, nodes: [], resolved_version: 2,
    });
    await insert({
      id: 'r4', graph_id: 'g1', status: 'completed', started_at: iso(anchor - 10 * 86400 * 1000 - 1000),
      finished_at: r4Finished, duration_ms: 500, nodes: [], resolved_version: 1,
    });
    await insert({
      id: 'r5', tenant_id: 't2', graph_id: 'g9', status: 'error', started_at: iso(anchor - 20 * 1000),
      finished_at: iso(anchor - 5 * 1000), duration_ms: 999, nodes: [], trace_id: 'tr-t2',
    });

    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
    });
    const login = async (username: string, password: string) => {
      const resp = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(resp.statusCode).toBe(200);
      return { authorization: `Bearer ${resp.json().token as string}` };
    };
    viewerA = await login('viewer-a', 'viewer123');
    adminA = await login('admin-a', 'admin123');
    adminB = await login('admin-b', 'admin123');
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

  it('lists runs newest-first without spans, filters and validates limit', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/runs' })).statusCode).toBe(401);
    const all = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs', headers: viewerA });
    expect(all.statusCode).toBe(200);
    const items = (all.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual(['r3', 'r2', 'r1', 'r4']);
    for (const item of items) expect('spans' in item).toBe(false);
    expect(items[0]).toEqual({
      id: 'r3', graph_id: 'g2', mode: 'sync', status: 'cancelled', started_at: iso(anchor - 15 * 1000),
      finished_at: r3Finished, duration_ms: 200, nodes: [], error: null, trace_id: '', resolved_version: 2,
      business: null, tool_calls: [], task_id: '', run_id: '', agent_id: '', runtime_id: '',
    });
    expect(items.find((item) => item.id === 'r1')).toMatchObject({
      graph_id: 'g1', trace_id: 'tr-1', resolved_version: 1, task_id: 'task-1', run_id: 'r1',
      agent_id: 'bot-a', runtime_id: 'rt-1',
    });
    const byGraph = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs?graph_id=g2', headers: viewerA });
    expect((byGraph.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['r3']);
    const byAgent = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs?agent_id=bot-a', headers: viewerA });
    expect((byAgent.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['r2', 'r1']);
    const combined = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs?graph_id=g1&agent_id=bot-a&limit=1', headers: viewerA });
    expect((combined.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['r2']);

    for (const query of ['limit=0', 'limit=201', 'limit=abc']) {
      const bad = await built.app.inject({ method: 'GET', url: `/api/monitoring/runs?${query}`, headers: viewerA });
      expect(bad.statusCode).toBe(422);
      expect(bad.json()).toEqual({ detail: 'limit 必须是 1-200 之间的整数' });
    }
  });

  it('returns single run trace spans lazily with tenant isolation and 404', async () => {
    const trace = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/r1/trace', headers: viewerA });
    expect(trace.statusCode).toBe(200);
    expect(trace.json()).toEqual({ id: 'r1', trace_id: 'tr-1', spans: rootSpan });

    const noSpans = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/r2/trace', headers: viewerA });
    expect(noSpans.statusCode).toBe(200);
    expect(noSpans.json()).toEqual({ id: 'r2', trace_id: '', spans: null });

    const missing = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/run-404/trace', headers: viewerA });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ detail: '运行记录不存在' });
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/r5/trace', headers: viewerA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/r1/trace' })).statusCode).toBe(401);

    const t2Trace = await built.app.inject({ method: 'GET', url: '/api/monitoring/runs/r5/trace', headers: adminB });
    expect(t2Trace.statusCode).toBe(200);
    expect(t2Trace.json()).toEqual({ id: 'r5', trace_id: 'tr-t2', spans: null });
  });

  it('computes global/per-graph/per-bot/tool/business/failed-node metrics', async () => {
    const resp = await built.app.inject({ method: 'GET', url: '/api/monitoring/metrics', headers: viewerA });
    expect(resp.statusCode).toBe(200);
    const body = resp.json() as Record<string, unknown>;
    expect(body).toMatchObject({ total: 4, healthy: 3, unhealthy: 1, success_rate: 0.75, p50: 200, p95: 500 });
    const perGraph = [...(body.per_graph as Array<{ graph_id: string }>)].sort((a, b) => a.graph_id.localeCompare(b.graph_id));
    expect(perGraph).toEqual([
      { graph_id: 'g1', total: 3, healthy: 2, unhealthy: 1, success_rate: 2 / 3, p50: 300, p95: 500 },
      { graph_id: 'g2', total: 1, healthy: 1, unhealthy: 0, success_rate: 1, p50: 200, p95: 200 },
    ]);
    expect(body.per_bot).toEqual([
      {
        bot_id: 'bot-a', agent_id: 'bot-a', total: 2, healthy: 1, unhealthy: 1, success_rate: 0.5, p50: 100, p95: 300,
        tools: [
          { tool: 'shop/refund', calls: 2, failed: 1, simulated: 0, error_codes: { E1: 1 }, p50: 10, p95: 30 },
          { tool: 'mock', calls: 1, failed: 0, simulated: 1, error_codes: {}, p50: null, p95: null },
        ],
      },
    ]);
    expect(body.failed_nodes).toEqual([
      { node_id: 'n1', node_type: 'tool', count: 1, last_error: 'boom', last_seen: r2Finished },
    ]);
    expect(body.business).toEqual({
      auto_refund_rate: 1, manual_escalation_rate: 0, refund_amount_diff_rate: 0,
      per_graph: [{ graph_id: 'g1', samples: 1, auto_refund_rate: 1, manual_escalation_rate: 0, refund_amount_diff_rate: 0 }],
      per_version: [{ graph_id: 'g1', resolved_version: 1, samples: 1, auto_refund_rate: 1, manual_escalation_rate: 0, refund_amount_diff_rate: 0 }],
    });
    expect(body.tools).toEqual([
      { tool: 'shop/refund', calls: 2, failed: 1, simulated: 0, error_codes: { E1: 1 }, p50: 10, p95: 30 },
      { tool: 'mock', calls: 1, failed: 0, simulated: 1, error_codes: {}, p50: null, p95: null },
    ]);

    const empty = await built.app.inject({ method: 'GET', url: '/api/monitoring/metrics', headers: adminB });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      total: 1, healthy: 0, unhealthy: 1, success_rate: 0, p50: 999, p95: 999,
      per_bot: [], failed_nodes: [], tools: [],
      business: { auto_refund_rate: null, manual_escalation_rate: null, refund_amount_diff_rate: null, per_graph: [], per_version: [] },
    });
  });

  it('aggregates reports by day/version over the window and validates params', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/report' })).statusCode).toBe(401);
    for (const query of ['days=0', 'days=91', 'days=abc', 'group_by=bogus']) {
      const bad = await built.app.inject({ method: 'GET', url: `/api/monitoring/report?${query}`, headers: viewerA });
      expect(bad.statusCode).toBe(422);
    }
    const byDay = await built.app.inject({ method: 'GET', url: '/api/monitoring/report?graph_id=g1&days=7&group_by=day', headers: viewerA });
    expect(byDay.statusCode).toBe(200);
    const dayBody = byDay.json() as { since: string; until: string; group_by: string; buckets: Array<Record<string, unknown>> };
    expect(dayBody.since < dayBody.until).toBe(true);
    expect(dayBody.since).toContain('+00:00');
    expect(dayBody.group_by).toBe('day');
    expect(dayBody.buckets).toHaveLength(1);
    expect(dayBody.buckets[0]).toEqual({
      key: r1Started.slice(0, 10), total: 2, completed: 1, error: 1, cancelled: 0,
      success_rate: 0.5, duration_avg_ms: 200, duration_p50_ms: 100, duration_p95_ms: 300,
    });

    const byVersion = await built.app.inject({ method: 'GET', url: '/api/monitoring/report?graph_id=g1&days=7&group_by=version', headers: viewerA });
    expect(byVersion.statusCode).toBe(200);
    expect(byVersion.json().buckets).toEqual([
      { key: 'v1', total: 1, completed: 1, error: 0, cancelled: 0, success_rate: 1, duration_avg_ms: 100, duration_p50_ms: 100, duration_p95_ms: 100 },
      { key: 'manual-draft', total: 1, completed: 0, error: 1, cancelled: 0, success_rate: 0, duration_avg_ms: 300, duration_p50_ms: 300, duration_p95_ms: 300 },
    ]);

    const allGraphs = await built.app.inject({ method: 'GET', url: '/api/monitoring/report?days=7', headers: viewerA });
    expect(allGraphs.statusCode).toBe(200);
    const buckets = (allGraphs.json() as { buckets: Array<{ total: number }> }).buckets;
    expect(buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(3);
    const t2 = await built.app.inject({ method: 'GET', url: '/api/monitoring/report?days=7', headers: adminB });
    expect((t2.json() as { buckets: Array<{ total: number }> }).buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(1);
  });

  it('exports CSV with BOM/header and JSON attachment with correct filenames', async () => {
    const csv = await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export?graph_id=g1&days=7&format=csv', headers: viewerA });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toBe('attachment; filename="run-report-g1.csv"');
    expect(csv.body.startsWith('\ufeff')).toBe(true);
    expect(csv.body).toContain('分组,运行总数,成功,失败,取消,成功率,平均耗时(ms),P50耗时(ms),P95耗时(ms)');
    expect(csv.body).toContain(`${r1Started.slice(0, 10)},2,1,1,0,0.5,200,100,300`);

    const jsonExport = await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export?graph_id=g1&days=7&group_by=version&format=json', headers: viewerA });
    expect(jsonExport.statusCode).toBe(200);
    expect(jsonExport.headers['content-disposition']).toBe('attachment; filename="run-report-g1.json"');
    expect(jsonExport.json()).toMatchObject({
      group_by: 'version',
      buckets: [{ key: 'v1', total: 1 }, { key: 'manual-draft', total: 1 }],
    });

    const allJson = await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export?days=7&format=json', headers: viewerA });
    expect(allJson.statusCode).toBe(200);
    expect(allJson.headers['content-disposition']).toBe('attachment; filename="run-report-all.json"');

    const bad = await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export?format=bogus', headers: viewerA });
    expect(bad.statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export?days=91', headers: viewerA })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/report/export' })).statusCode).toBe(401);
  });
});
