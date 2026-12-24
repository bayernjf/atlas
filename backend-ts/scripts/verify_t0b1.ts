/**
 * T0-B1 local verification: Atlas backend-ts cutover + refund-auto auto-refund branch.
 *
 * Requires a reachable PostgreSQL 16 admin DSN (default local OrbStack PG on 8701).
 * Creates an isolated temporary database, applies Atlas migrations, starts the real
 * Fastify app over HTTP on port 3021 (T0B1_PORT), then drives:
 *   login -> catalog template refund-auto -> create graph -> save full definition
 *   -> compile -> publish -> run (order 12345, 破损, 299) -> verify auto refund output/runs
 * Plus: health/metrics/ready, models hub status, model-hub SSO status, unauth 401.
 *
 * Usage:
 *   npm run verify:t0b1
 *   T0B1_ADMIN_DSN=postgresql://loom:loom@localhost:8701/postgres npm run verify:t0b1
 */
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

process.env.ATLAS_DEMO_SURFACE = '1';
process.env.ATLAS_ENV = process.env.ATLAS_ENV ?? 'dev';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.T0B1_ADMIN_DSN
  ?? process.env.ATLAS_TEST_ADMIN_DSN
  ?? 'postgresql://loom:loom@localhost:8701/postgres';
const port = Number(process.env.T0B1_PORT ?? '3021');
const keepDb = process.env.T0B1_KEEP_DB === '1';

type Json = Record<string, unknown>;

interface HttpResult {
  status: number;
  body: Json | string;
}

function asJson(value: Json | string): Json {
  if (typeof value === 'string') throw new Error(`expected JSON, got text: ${value.slice(0, 200)}`);
  return value;
}

async function main(): Promise<void> {
  const admin = new Pool({ connectionString: adminDsn });
  const suffix = randomBytes(4).toString('hex');
  const dbName = `atlas_t0b1_${Date.now()}_${suffix}`;
  const targetUrl = new URL(adminDsn.replace(/^postgresql\+asyncpg:/, 'postgresql:'));
  targetUrl.pathname = `/${dbName}`;
  const pool = new Pool({ connectionString: targetUrl.toString() });
  let built: ReturnType<typeof buildApp> | undefined;
  let created = false;

  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    created = true;
    await applyPending(pool, migrationsDir);

    built = buildApp({
      config: { databaseUrl: targetUrl.toString(), apiToken: 't0b1-local-token', metricsToken: '' },
      pool,
      auditAuth: true,
    });
    const app = built.app;
    await app.listen({ host: '127.0.0.1', port });
    const base = `http://127.0.0.1:${port}`;

    async function http(
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<HttpResult> {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: Json | string = text;
      try {
        parsed = text ? JSON.parse(text) as Json : {};
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    }

    const checks: Record<string, unknown> = {};
    const health = await http('GET', '/api/health');
    if (health.status !== 200) throw new Error(`health -> ${health.status}`);
    const healthJson = asJson(health.body);
    if (healthJson.status !== 'ok' || healthJson.demo_surface !== true) {
      throw new Error(`unexpected health: ${JSON.stringify(healthJson)}`);
    }
    const ready = await http('GET', '/api/ready');
    if (ready.status !== 200) throw new Error(`ready -> ${ready.status}`);
    const metrics = await http('GET', '/metrics');
    if (metrics.status !== 200 || typeof metrics.body !== 'string' || !metrics.body.includes('atlas_up 1')) {
      throw new Error(`metrics -> ${metrics.status}`);
    }
    checks.health = healthJson;
    checks.ready = ready.body;
    checks.metrics_has_atlas_up = true;

    const unauth = await http('GET', '/api/graphs');
    if (unauth.status !== 401) throw new Error(`unauth graphs -> ${unauth.status}`);
    checks.unauth_graphs_status = unauth.status;

    const login = await http('POST', '/api/auth/login', { username: 'admin-a', password: 'admin123' });
    if (login.status !== 200) throw new Error(`login -> ${login.status}: ${JSON.stringify(login.body)}`);
    const loginJson = asJson(login.body);
    const token = typeof loginJson.token === 'string' ? loginJson.token : '';
    if (!token) throw new Error(`login returned no token: ${JSON.stringify(loginJson)}`);
    const authHeaders = { authorization: `Bearer ${token}` };
    checks.login_ok = true;

    const hubStatus = await http('GET', '/api/auth/model-hub/status');
    if (hubStatus.status !== 200) throw new Error(`model-hub status -> ${hubStatus.status}`);
    checks.model_hub_sso_status = hubStatus.body;

    const models = await http('GET', '/api/models', undefined, authHeaders);
    if (models.status !== 200) throw new Error(`models -> ${models.status}: ${JSON.stringify(models.body)}`);
    checks.models = models.body;

    const template = await http('GET', '/api/templates/refund-auto', undefined, authHeaders);
    if (template.status !== 200) throw new Error(`template -> ${template.status}: ${JSON.stringify(template.body)}`);
    const templateJson = asJson(template.body);
    if (templateJson.source !== 'catalog') throw new Error(`template source != catalog: ${JSON.stringify(templateJson)}`);
    const graph = templateJson.graph as Json | undefined;
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
      throw new Error(`template graph missing nodes/edges: ${JSON.stringify(templateJson).slice(0, 200)}`);
    }
    checks.template_id = templateJson.id;
    checks.template_source = templateJson.source;

    const createdGraph = await http(
      'POST', '/api/graphs',
      { version: 1, nodes: graph.nodes, edges: graph.edges },
      authHeaders,
    );
    if (createdGraph.status !== 200) {
      throw new Error(`create graph -> ${createdGraph.status}: ${JSON.stringify(createdGraph.body)}`);
    }
    const createdJson = asJson(createdGraph.body);
    const graphId = typeof createdJson.id === 'string' ? createdJson.id : '';
    if (!graphId) throw new Error(`create graph returned no id: ${JSON.stringify(createdJson)}`);
    checks.graph_id = graphId;

    // CreateGraphBody strips unknown keys; persist the full catalog definition
    // including its `variables` (approval_limit) before compiling/publishing.
    const saved = await http('PUT', `/api/graphs/${graphId}`, graph, authHeaders);
    if (saved.status !== 200) throw new Error(`save graph -> ${saved.status}: ${JSON.stringify(saved.body)}`);

    const compiled = await http('POST', `/api/graphs/${graphId}/compile`, {}, authHeaders);
    if (compiled.status !== 200) throw new Error(`compile -> ${compiled.status}: ${JSON.stringify(compiled.body)}`);
    checks.compile = compiled.body;

    const published = await http('POST', `/api/graphs/${graphId}/publish`, {}, authHeaders);
    if (published.status !== 200) throw new Error(`publish -> ${published.status}: ${JSON.stringify(published.body)}`);
    const publishedJson = asJson(published.body);
    checks.publish = publishedJson;

    const ran = await http(
      'POST', `/api/graphs/${graphId}/run`,
      { event: { payload: { order_id: '12345', reason: '破损', amount: 299 } } },
      authHeaders,
    );
    if (ran.status !== 200) throw new Error(`run -> ${ran.status}: ${JSON.stringify(ran.body)}`);
    const runJson = asJson(ran.body);
    if (runJson.status !== 'completed') {
      throw new Error(`run not completed: ${JSON.stringify(runJson)}`);
    }
    const outputs = (runJson.outputs ?? {}) as Record<string, unknown>;
    const aiOut = outputs['ai_decision-1'] as { decision?: Record<string, unknown> } | undefined;
    const toolOut = outputs['tool_call-1'] as { action_status?: string; result?: Record<string, unknown> } | undefined;
    if (aiOut?.decision?.action !== 'approve_refund') {
      throw new Error(`ai decision action != approve_refund: ${JSON.stringify(aiOut)}`);
    }
    if (aiOut.decision.source !== 'rule') {
      throw new Error(`expected demo rule decision source=rule: ${JSON.stringify(aiOut)}`);
    }
    if (toolOut?.action_status !== 'SUCCESS' || toolOut.result?.status !== 'refunded'
      || toolOut.result?.order_id !== '12345') {
      throw new Error(`refund tool output unexpected: ${JSON.stringify(toolOut)}`);
    }
    if (outputs['human_approval-1'] !== undefined) {
      throw new Error('auto branch unexpectedly suspended at human approval');
    }
    const runId = typeof runJson.run_id === 'string' ? runJson.run_id : '';
    if (!runId) throw new Error(`run missing run_id: ${JSON.stringify(runJson)}`);
    checks.run_id = runId;
    checks.run_status = runJson.status;
    checks.ai_decision = aiOut.decision;
    checks.tool_output = toolOut;

    const runDetail = await http('GET', `/api/runs/${runId}`, undefined, authHeaders);
    if (runDetail.status !== 200) throw new Error(`run detail -> ${runDetail.status}: ${JSON.stringify(runDetail.body)}`);
    checks.run_detail_status = runDetail.status;

    const runList = await http('GET', '/api/runs', undefined, authHeaders);
    if (runList.status !== 200) throw new Error(`run list -> ${runList.status}`);
    const runListJson = asJson(runList.body);
    checks.run_list_contains_run = Array.isArray(runListJson.items)
      && runListJson.items.some((item) => (item as { runId?: string }).runId === runId);
    if (checks.run_list_contains_run !== true) throw new Error('run list does not contain the completed run');

    const runRows = await pool.query<{ status: string; outputs: Record<string, unknown> }>(
      'SELECT status, outputs FROM runs WHERE graph_id = $1', [graphId],
    );
    if (runRows.rowCount !== 1 || runRows.rows[0]?.status !== 'completed') {
      throw new Error(`runs table rows unexpected: ${JSON.stringify(runRows.rows)}`);
    }
    checks.runs_table_count = runRows.rowCount;

    const auditRows = await pool.query<{ tenant_id: string; count: string }>(
      'SELECT tenant_id, count(*)::text AS count FROM audit_events GROUP BY tenant_id ORDER BY tenant_id',
    );
    const auditCount = auditRows.rows.reduce((sum, row) => sum + Number(row.count), 0);
    if (auditCount < 1) throw new Error('missing audit events');
    checks.audit_events_count = auditCount;
    checks.audit_events_by_tenant = Object.fromEntries(
      auditRows.rows.map((row) => [row.tenant_id, Number(row.count)]),
    );

    console.log(JSON.stringify({
      ok: true,
      task: 'T0-B1',
      port,
      checks,
    }, null, 2));
  } finally {
    if (built) {
      await built.app.close().catch(() => undefined);
      await built.db.destroy().catch(() => undefined);
    }
    await pool.end().catch(() => undefined);
    if (created && !keepDb) {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch((error) => {
        console.error(`cleanup: failed to drop ${dbName}:`, error instanceof Error ? error.message : error);
      });
    }
    await admin.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(`T0-B1 verification failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});