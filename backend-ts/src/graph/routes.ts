import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import { PgGraphStore } from './store.js';
import { diffGraph, diffSummary } from './diff.js';
import { subgraphUpgradePlan } from './upgrades.js';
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
