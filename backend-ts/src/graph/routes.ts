import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import { PgGraphStore } from './store.js';
import { diffGraph, diffSummary } from './diff.js';
import { subgraphUpgradePlan, splitGraphRef } from './upgrades.js';
import {
  getReleaseReport, listAllReleaseReports, listGraphReleaseReports, reportToCsv,
} from '../reports/release_reports.js';
import type { Pool } from 'pg';

export interface GraphRouteDeps {
  /** 与 app.ts 内联 graphs 路由同一 actor 解析链：principal（含改密门）→ bearer token 回退。 */
  resolveActor(request: FastifyRequest, needOperate: boolean): Promise<{ tenant: string; actor: string }>;
}

function queryValue(request: FastifyRequest, name: string): unknown {
  const query = request.query as Record<string, unknown> | undefined;
  return query ? query[name] : undefined;
}

/** 对齐 Python FastAPI `int | None` query 解析：非法整数 → 422。 */
function parseOptionalInt(raw: unknown, name: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new ApiError(422, [{ message: `${name} 必须为整数`, received: raw }]);
  }
  return Number.parseInt(text, 10);
}

function parseReleaseVersion(raw: unknown): number | null {
  return parseOptionalInt(raw, 'releaseVersion');
}

export function registerGraphRoutes(app: FastifyInstance, pool: Pool, deps: GraphRouteDeps): void {
  const store = new PgGraphStore(pool);

  app.get('/api/graphs/:graph_id', { schema: { operationId: 'get_graph' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const releaseVersion = parseReleaseVersion(queryValue(request, 'releaseVersion'));
    const raw = await store.get(graphId, tenant, releaseVersion);
    if (raw === null) {
      // 跨租户访问同样 404，不泄漏资源存在性（04 §5.14）
      throw new ApiError(404, `Graph 不存在：${graphId}`);
    }
    return raw;
  });

  app.get('/api/graphs/:graph_id/versions', { schema: { operationId: 'list_graph_versions' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    return { items: await store.listVersions(graphId, tenant) };
  });

  app.get('/api/graphs/:graph_id/diff', { schema: { operationId: 'graph_diff' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const fromVersion = parseOptionalInt(queryValue(request, 'fromVersion'), 'fromVersion');
    const toVersion = parseOptionalInt(queryValue(request, 'toVersion'), 'toVersion');
    const toRaw = toVersion === null
      ? await store.get(graphId, tenant)
      : await store.get(graphId, tenant, toVersion);
    if (toRaw === null) {
      throw new ApiError(404, `Graph 或目标版本不存在：${graphId}`);
    }
    let fromRaw: Record<string, unknown>;
    let fromLabel: number | null;
    if (fromVersion === null) {
      const versions = await store.listVersions(graphId, tenant);
      if (versions.length > 0) {
        fromLabel = versions[versions.length - 1]!;
        fromRaw = (await store.get(graphId, tenant, fromLabel)) ?? {};
      } else {
        fromLabel = null;
        fromRaw = {};
      }
    } else {
      fromLabel = fromVersion;
      const loaded = await store.get(graphId, tenant, fromVersion);
      if (loaded === null) throw new ApiError(404, `基线版本不存在：${fromVersion}`);
      fromRaw = loaded;
    }
    const diff = diffGraph(fromRaw, toRaw);
    return {
      graphId,
      fromVersion: fromLabel,
      toVersion,
      summary: diffSummary(diff),
      diff,
    };
  });

  app.get('/api/graphs/:graph_id/subgraph-upgrades', { schema: { operationId: 'subgraph_upgrades' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const plan = await subgraphUpgradePlan(store, graphId, tenant);
    if (plan === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
    return { items: plan };
  });

  async function requireGraph(graphId: string, tenant: string): Promise<void> {
    const draft = await store.get(graphId, tenant);
    if (draft !== null) return;
    const versions = await store.listVersions(graphId, tenant);
    if (versions.length === 0) throw new ApiError(404, `Graph 不存在：${graphId}`);
  }

  app.put('/api/graphs/:graph_id', { schema: { operationId: 'update_graph' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const raw = request.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, { code: 'GRAPH_VALIDATION_ERROR', message: '图定义无效' });
    }
    const body = raw as Record<string, unknown>;
    if ((body.version !== undefined && body.version !== 1) || !Array.isArray(body.nodes)
      || (body.edges !== undefined && !Array.isArray(body.edges))) {
      throw new ApiError(422, { code: 'GRAPH_VALIDATION_ERROR', message: '图定义无效' });
    }
    const result = await pool.query(
      `UPDATE graphs SET definition=$3::jsonb, node_count=$4, updated_at=$5 WHERE id=$1 AND tenant_id=$2`,
      [graphId, tenant, JSON.stringify(body), body.nodes.length, new Date().toISOString()],
    );
    if (result.rowCount === 0) throw new ApiError(404, `Graph 不存在：${graphId}`);
    return { id: graphId, version: 1 };
  });

  app.post('/api/graphs/:graph_id/subgraph-upgrades', { schema: { operationId: 'apply_subgraph_upgrades' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = request.body;
    if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new ApiError(422, [{ loc: ['body'], msg: 'Input should be a valid dictionary' }]);
    }
    const nodeIdsRaw = (body as Record<string, unknown> | null | undefined)?.node_ids;
    if (nodeIdsRaw !== undefined && nodeIdsRaw !== null && (!Array.isArray(nodeIdsRaw) || nodeIdsRaw.some((x) => typeof x !== 'string'))) {
      throw new ApiError(422, [{ loc: ['body', 'node_ids'], msg: 'Input should be a valid list' }]);
    }
    const nodeIds = (nodeIdsRaw as string[] | null | undefined) ?? null;
    const draft = await store.get(graphId, tenant);
    if (draft === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const plan = await subgraphUpgradePlan(store, graphId, tenant);
    if (plan === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const byNode = new Map(plan.map((item) => [item.node_id, item]));
    let targets = plan;
    if (nodeIds !== null) {
      const missing = nodeIds.find((nid) => !byNode.has(nid));
      if (missing !== undefined) {
        throw new ApiError(422, `节点 ${missing} 不在子图升级清单中（非子图节点或无版本变化）`);
      }
      targets = nodeIds.map((nid) => byNode.get(nid)!);
    }
    const nodes = Array.isArray(draft.nodes) ? draft.nodes as Record<string, unknown>[] : [];
    const applied = [];
    for (const item of targets) {
      for (const node of nodes) {
        if (!node || typeof node !== 'object' || node.id !== item.node_id) continue;
        const config = node.config && typeof node.config === 'object' && !Array.isArray(node.config)
          ? node.config as Record<string, unknown> : {};
        config.graphId = `${item.sub_id}@${item.to_version}`;
        node.config = config;
        applied.push({ ...item });
        break;
      }
    }
    if (targets.length > 0) {
      await pool.query(
        `UPDATE graphs SET definition=$3::jsonb, node_count=$4, updated_at=$5 WHERE id=$1 AND tenant_id=$2`,
        [graphId, tenant, JSON.stringify(draft), nodes.length, new Date().toISOString()],
      );
    }
    return { applied };
  });

  app.post('/api/graphs/:graph_id/compile', { schema: { operationId: 'compile_graph' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) ? request.body as Record<string, unknown> : {};
    const releaseVersion = body.releaseVersion === undefined || body.releaseVersion === null ? null : Number(body.releaseVersion);
    if (releaseVersion !== null && !Number.isInteger(releaseVersion)) throw new ApiError(422, 'releaseVersion 必须为整数');
    const graph = await store.get(graphId, tenant, releaseVersion);
    if (graph === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const rawNodes = Array.isArray(graph.nodes) ? graph.nodes as Record<string, unknown>[] : [];
    const rawEdges = Array.isArray(graph.edges) ? graph.edges as Record<string, unknown>[] : [];
    const nodes = rawNodes.map((node) => ({ id: String(node.id ?? ''), type: String(node.type ?? ''), name: String(node.name ?? '') }));
    const edges = rawEdges.map((edge) => ({ id: String(edge.id ?? ''), source: String(edge.source ?? ''), target: String(edge.target ?? '') }));
    const incoming = new Set(edges.map((e) => e.target));
    const outgoing = new Set(edges.map((e) => e.source));
    return { id: graphId, nodes, edges,
      entrypoints: nodes.map((n) => n.id).filter((id) => !incoming.has(id)),
      terminals: nodes.map((n) => n.id).filter((id) => !outgoing.has(id)) };
  });

  app.post('/api/graphs/:graph_id/publish', { schema: { operationId: 'publish_graph' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) ? request.body as Record<string, unknown> : {};
    if (body.gate === true) {
      throw new ApiError(501, '发布前批量回放门禁尚未迁移（依赖图运行时回放用例）');
    }
    const pin = async (id: string, visiting: Set<string>): Promise<number> => {
      const draft = await store.get(id, tenant);
      if (draft === null) throw new ApiError(404, `Graph 不存在：${id}`);
      const graph = JSON.parse(JSON.stringify(draft)) as Record<string, unknown>;
      const nodes = Array.isArray(graph.nodes) ? graph.nodes as Record<string, unknown>[] : [];
      for (const node of nodes) {
        if (!node || typeof node !== 'object' || node.type !== 'subgraph') continue;
        const config = node.config && typeof node.config === 'object' && !Array.isArray(node.config)
          ? node.config as Record<string, unknown> : {};
        const ref = config.graphId;
        if (typeof ref !== 'string' || !ref) continue;
        const [subId] = splitGraphRef(ref);
        if (!subId || visiting.has(subId)) continue;
        const versions = await store.listVersions(subId, tenant);
        let version: number;
        if (versions.length) version = versions[versions.length - 1]!;
        else {
          visiting.add(subId);
          try { version = await pin(subId, visiting); } finally { visiting.delete(subId); }
        }
        config.graphId = `${subId}@${version}`;
        node.config = config;
      }
      return publishOne(id, graph as Record<string, unknown>);
    };
    const publishOne = async (id: string, graph: Record<string, unknown>): Promise<number> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const exists = await client.query('SELECT 1 FROM graphs WHERE id=$1 AND tenant_id=$2', [id, tenant]);
        if (exists.rowCount === 0) throw new ApiError(404, `Graph 不存在：${id}`);
        const seq = await client.query<{ v: string }>(
          'SELECT COALESCE(MAX(release_version),0)+1 AS v FROM graph_versions WHERE graph_id=$1 AND tenant_id=$2', [id, tenant]);
        const version = Number(seq.rows[0]!.v);
        await client.query(
          `INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
           VALUES ($1,$2,$3,$4::jsonb,$5)`,
          [id, version, tenant, JSON.stringify({ ...graph, releaseVersion: version }), new Date().toISOString()]);
        await client.query('COMMIT');
        return version;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    };
    const releaseVersion = await pin(graphId, new Set());
    return { id: graphId, releaseVersion };
  });

  const executionNotMigrated = async (request: FastifyRequest,): Promise<never> => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const draft = await store.get(graphId, tenant);
    const versions = await store.listVersions(graphId, tenant);
    if (draft === null && versions.length === 0) throw new ApiError(404, `Graph 不存在：${graphId}`);
    throw new ApiError(501, '图运行时执行器尚未迁移（run_graph / 回放 / SSE 执行链）');
  };
  app.post('/api/graphs/:graph_id/run', { schema: { operationId: 'run_saved_graph' } }, executionNotMigrated);
  app.post('/api/graphs/:graph_id/run/stream', { schema: { operationId: 'run_saved_graph_stream' } }, executionNotMigrated);
  app.post('/api/graphs/:graph_id/shadow-runs', { schema: { operationId: 'create_shadow_run' } }, executionNotMigrated);
  app.post('/api/graphs/:graph_id/shadow-runs/stream', { schema: { operationId: 'create_shadow_run_stream' } }, executionNotMigrated);
  app.post('/api/graphs/:graph_id/release-gate', { schema: { operationId: 'run_graph_release_gate' } }, executionNotMigrated);

  app.get('/api/graphs/:graph_id/release-reports', { schema: { operationId: 'list_graph_release_reports' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    await requireGraph(graphId, tenant);
    return { items: await listGraphReleaseReports(pool, tenant, graphId) };
  });

  app.get('/api/release-reports', { schema: { operationId: 'list_all_release_reports' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const rawLimit = queryValue(request, 'limit');
    let limit = 100;
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const text = String(rawLimit).trim();
      if (!/^-?\d+$/.test(text)) {
        throw new ApiError(422, [{ message: 'limit 必须为整数', received: rawLimit }]);
      }
      limit = Number.parseInt(text, 10);
    }
    return { items: await listAllReleaseReports(pool, tenant, limit) };
  });

  app.get('/api/graphs/:graph_id/release-reports/:report_id', { schema: { operationId: 'get_graph_release_report' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId, report_id: reportId } = request.params as { graph_id: string; report_id: string };
    await requireGraph(graphId, tenant);
    const report = await getReleaseReport(pool, tenant, graphId, reportId);
    if (report === null) throw new ApiError(404, `发布报告不存在：${graphId}/${reportId}`);
    return report;
  });

  app.get('/api/graphs/:graph_id/release-reports/:report_id/export', { schema: { operationId: 'export_graph_release_report' } }, async (request, reply: FastifyReply) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId, report_id: reportId } = request.params as { graph_id: string; report_id: string };
    const rawFormat = queryValue(request, 'format');
    const format = rawFormat === undefined || rawFormat === null || rawFormat === '' ? 'csv' : String(rawFormat);
    if (format !== 'csv' && format !== 'json') {
      throw new ApiError(422, [{ message: "format 仅支持 'csv' 或 'json'", received: rawFormat }]);
    }
    await requireGraph(graphId, tenant);
    const report = await getReleaseReport(pool, tenant, graphId, reportId);
    if (report === null) throw new ApiError(404, `发布报告不存在：${graphId}/${reportId}`);
    if (format === 'json') {
      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="${reportId}.json"`)
        .send(report);
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${reportId}.csv"`)
      .send(`\ufeff${reportToCsv(report)}`);
  });
}
