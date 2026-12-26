import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { notifyApprovalPending } from '../approvals/notifications.js';

import { ApiError } from '../errors.js';
import { PgGraphStore } from './store.js';
import { diffGraph, diffSummary } from './diff.js';
import { subgraphUpgradePlan, splitGraphRef } from './upgrades.js';
import { executeGraph, parseGraphDefinition, type RuntimeGraph } from './runtime.js';
import { PgRuntimeMemoryStore } from './state-memory.js';
import { publishGraphDraft, runReleaseGate as runReleaseGateShared } from './operations.js';
import { debugBroker, type BreakpointSpec } from '../debug/broker.js';
import { randomInt, randomUUID } from 'node:crypto';
import {
  getReleaseReport, listAllReleaseReports, listGraphReleaseReports, reportToCsv,
} from '../reports/release_reports.js';
import type { Pool } from 'pg';

export interface GraphRouteDeps {
  /** 与 app.ts 内联 graphs 路由同一 actor 解析链：principal（含改密门）→ bearer token 回退。 */
  resolveActor(request: FastifyRequest, needOperate: boolean): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
      const report = await runReleaseGateShared(pool, tenant, graphId, 'publish-gate');
      if (report === null) throw new ApiError(404, `Graph 不存在：${graphId}`);
      if (report.blocked === true) {
        throw new ApiError(409, { message: '发布门禁未通过，已拦截发布（存在不匹配用例）', report });
      }
    }
    const releaseVersion = await publishGraphDraft(pool, tenant, graphId);
    return { id: graphId, releaseVersion };
  });

  const loadGraphForRun = async (graphId: string, tenant: string, version: number | null) => {
    const raw = await store.get(graphId, tenant, version);
    if (raw !== null) return raw;
    // 指定版本不存在时回退到已发布版本；未指定版本时先草稿再最新发布版
    if (version === null) {
      const versions = await store.listVersions(graphId, tenant);
      if (versions.length > 0) {
        const latest = versions[versions.length - 1]!;
        const published = await store.get(graphId, tenant, latest);
        if (published !== null) return published;
      }
    }
    const versions = await store.listVersions(graphId, tenant);
    if (raw === null && versions.length === 0) throw new ApiError(404, `Graph 不存在：${graphId}`);
    throw new ApiError(404, `Graph 版本不存在：${graphId}@${version}`);
  };

  const validateDebugRequest = (rawGraph: RuntimeGraph, debugRaw: unknown): BreakpointSpec[] => {
    if (!isRecord(debugRaw)) throw new ApiError(422, 'debug 必须为对象：{breakpoints: [...]}');
    const rawPoints = debugRaw.breakpoints ?? [];
    if (!Array.isArray(rawPoints)) throw new ApiError(422, 'debug.breakpoints 必须为数组');
    if (rawGraph.nodes.some((n) => n.type === 'wait' && String(n.config.waitType ?? '') === 'event')) {
      throw new ApiError(422, '事件等待不支持单步调试');
    }
    const nodeIds = new Set(rawGraph.nodes.map((n) => n.id));
    const errors: string[] = []; const normalized: BreakpointSpec[] = [];
    rawPoints.forEach((point, index) => {
      if (!isRecord(point) || typeof point.node_id !== 'string') { errors.push(`第 ${index + 1} 个断点缺少 node_id 字符串`); return; }
      const nodeId = point.node_id;
      if (!nodeIds.has(nodeId)) errors.push(`断点节点不存在：${nodeId}`);
      const expression = point.expression;
      if (expression !== undefined && expression !== null) {
        if (typeof expression !== 'string') { errors.push(`断点 ${nodeId} 的 expression 必须为字符串`); return; }
        if (expression.trim()) {
          let depth = 0; let inSingle = false; let inDouble = false;
          for (const ch of expression) {
            if (ch === "'" && !inDouble) inSingle = !inSingle;
            else if (ch === '"' && !inSingle) inDouble = !inDouble;
            else if (!inSingle && !inDouble && ch === '(') depth += 1;
            else if (!inSingle && !inDouble && ch === ')') depth -= 1;
            if (depth < 0) break;
          }
          if (depth !== 0 || inSingle || inDouble) errors.push(`断点 ${nodeId} 表达式：括号或引号不匹配`);
        }
      }
      const hitCount = point.hitCount;
      if (hitCount !== undefined && hitCount !== null && (typeof hitCount !== 'number' || !Number.isInteger(hitCount) || hitCount < 1)) {
        errors.push(`断点 ${nodeId} 的 hitCount 必须为正整数`);
      }
      const logMessage = point.logMessage;
      if (logMessage !== undefined && logMessage !== null && typeof logMessage !== 'string') errors.push(`断点 ${nodeId} 的 logMessage 必须为字符串`);
      const onException = point.onException ?? false;
      if (typeof onException !== 'boolean') errors.push(`断点 ${nodeId} 的 onException 必须为布尔值`);
      normalized.push({ nodeId,
        expression: typeof expression === 'string' && expression.trim() ? expression : null,
        hitCount: typeof hitCount === 'number' && Number.isInteger(hitCount) && hitCount > 0 ? hitCount : null,
        logMessage: typeof logMessage === 'string' && logMessage.trim() ? logMessage : null,
        onException: onException === true });
    });
    if (errors.length) throw new ApiError(422, errors.join('；'));
    return normalized;
  };

  const runner = async (request: FastifyRequest, reply: FastifyReply, options: { shadow: boolean; stream: boolean }) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
    if (body.debug !== undefined && body.debug !== null && !options.stream) {
      throw new ApiError(422, '单步调试仅支持流式运行 /run/stream');
    }
    const versionRaw = body.releaseVersion ?? (body.event as Record<string, unknown> | undefined)?.releaseVersion;
    let version: number | null = null;
    if (versionRaw !== undefined && versionRaw !== null) {
      const n = Number(versionRaw);
      if (!Number.isInteger(n) || n < 1) throw new ApiError(422, 'releaseVersion 必须为正整数');
      version = n;
    }
    const rawGraph = await loadGraphForRun(graphId, tenant, version);
    let parsed: RuntimeGraph;
    try {
      parsed = parseGraphDefinition(rawGraph as never);
    } catch (error) {
      throw new ApiError(422, `图定义无效：${error instanceof Error ? error.message : String(error)}`);
    }
    const inputs = body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
      ? body.inputs as Record<string, unknown> : {};
    const event = body.event && typeof body.event === 'object' && !Array.isArray(body.event)
      ? body.event as Record<string, unknown> : {};
    const runId = `run-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    let debugSession: ReturnType<typeof debugBroker.create> | null = null;
    if (options.stream && body.debug !== undefined && body.debug !== null) {
      const breakpoints = validateDebugRequest(parsed, body.debug);
      const stream = reply.raw as unknown as NodeJS.WritableStream;
      debugSession = debugBroker.create(tenant, graphId, breakpoints, (evt) => {
        stream.write(`event: ${String(evt.type ?? 'message')}\ndata: ${JSON.stringify(evt)}\n\n`);
      });
    }
    const resolveGraph = async (ref: string): Promise<RuntimeGraph | null> => {
      const [refId, refVersion] = splitGraphRef(ref);
      if (refId === null) return null;
      const v = refVersion !== null && refVersion !== undefined ? Number(refVersion) : null;
      const subRaw = await store.get(refId, tenant, v);
      if (subRaw === null) return null;
      return parseGraphDefinition(subRaw as never);
    };
    if (options.stream) {
      const raw = reply.raw as unknown as { writeHead: (code: number, headers: Record<string, string>) => void } & NodeJS.WritableStream;
      raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      raw.write(': stream-open\n\n');
    }
    const emit = async (evt: Record<string, unknown>) => {
      if (!options.stream) return;
      const stream = reply.raw as unknown as NodeJS.WritableStream;
      stream.write(`data: ${JSON.stringify(evt)}\n\n`);
    };
    const result = await executeGraph(parsed, {
      inputs, event, shadow: options.shadow, resolveGraph,
      memoryStore: new PgRuntimeMemoryStore(pool, tenant),
      ...(debugSession ? { debug: {
        beforeNode: (node, context, outputs) => debugSession!.beforeNode(node, context, outputs),
        afterException: (node, context, outputs, error) => debugSession!.afterException(node, context, outputs, error),
      } } : {}),
      emit: (evt) => { void emit(evt); },
    });
    const rngSeed = randomInt(1, 2147483647);
    if (!options.shadow && !debugSession) {
      try {
        await pool.query(
          `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, suspended_at, finished_at, error, kind, node_id, deadline_at, resume_token, outputs, trace)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb)`,
          [runId, tenant, graphId, result.status, startedAt, result.status === 'suspended' ? new Date().toISOString() : null,
            result.status === 'suspended' ? null : new Date().toISOString(), result.error,
            result.suspended?.kind ?? null, result.suspended?.nodeId ?? null, null, result.suspended?.resumeToken ?? null,
            JSON.stringify(result.outputs), JSON.stringify(result.trace)],
        );
      } catch { /* runs 表缺失时仍返回执行结果 */ }
      if (result.status === 'completed') {
        try {
          await pool.query(
            `INSERT INTO monitoring_runs (tenant_id, id, graph_id, status, created_at) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT DO NOTHING`,
            [tenant, runId, graphId, result.status, startedAt],
          );
        } catch { /* 可选观测表 */ }
      }
    }
    if (!options.shadow && result.status === 'suspended' && result.suspended) {
      try {
        await pool.query(
          `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
          [result.suspended.resumeToken, tenant, runId, result.suspended.nodeId, result.suspended.kind,
            JSON.stringify({
              graphId, graphVersion: version, inputs, event, shadow: false,
              summary: result.suspended.summary ?? '', approver: result.suspended.approver ?? '',
              cardTemplateId: result.suspended.cardTemplateId ?? '', timeoutSeconds: result.suspended.timeoutSeconds ?? null,
              notifyRecipients: result.suspended.notifyRecipients ?? [],
              waitType: result.suspended.waitType ?? '', eventKey: result.suspended.eventKey ?? '',
              waitTimeoutSeconds: result.suspended.timeoutSecondsWait ?? null,
              cardContext: result.suspended.cardContext ?? {},
            }), new Date().toISOString()],
        );
      } catch { /* 中断帧写入失败不吞掉挂起结果 */ }
      if (result.suspended.kind.startsWith('approval')) {
        await notifyApprovalPending({
          tenant, graphId, nodeId: result.suspended.nodeId, token: result.suspended.resumeToken,
          summary: result.suspended.summary ?? '', approver: result.suspended.approver ?? '',
          timeoutSeconds: result.suspended.timeoutSeconds ?? 0,
          recipients: result.suspended.notifyRecipients ?? [],
        });
      }
    }
    const response = {
      id: options.shadow ? runId : graphId, run_id: runId, status: result.status,
      outputs: result.outputs, trace: result.trace, rng_seed: result.status === 'completed' ? rngSeed : null,
      error: result.error,
    };
    if (options.stream) {
      const stream = reply.raw as unknown as NodeJS.WritableStream;
      if (result.status !== 'stopped') stream.write(`data: ${JSON.stringify({ type: 'run_end', ...response })}\n\n`);
      stream.end();
      return { streamed: true };
    }
    return response;
  };
  app.post('/api/graphs/:graph_id/run', { schema: { operationId: 'run_saved_graph' } }, async (request, reply) => runner(request, reply, { shadow: false, stream: false }) as never);
  app.post('/api/graphs/:graph_id/run/stream', { schema: { operationId: 'run_saved_graph_stream' } }, async (request, reply) => {
    try {
      await runner(request, reply, { shadow: false, stream: true });
    } catch (error) {
      if (error instanceof ApiError && !reply.raw.headersSent) {
        return reply.code(error.statusCode).send({ detail: error.detail });
      }
      if (error instanceof ApiError) reply.raw.write(`data: ${JSON.stringify({ type: 'error', status: error.statusCode, detail: error.detail ?? error.message })}\n\n`);
      reply.raw.end();
    }
    return reply;
  });
  app.post('/api/graphs/:graph_id/shadow-runs', { schema: { operationId: 'create_shadow_run' }, statusCode: 201 } as never, async (request, reply) => {
    const result = await runner(request, reply, { shadow: true, stream: false }) as Record<string, unknown>;
    // 影子运行沉淀到 shadow_runs（不写 runs / 告警 / 灰度）
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const runId = String(result.run_id);
    try {
      const seqRow = await pool.query('SELECT COALESCE(MAX(seq),0)+1 AS s FROM shadow_runs WHERE tenant_id=$1', [tenant]);
      const outputs = (result.outputs ?? {}) as Record<string, unknown>;
      const decisions: Array<Record<string, unknown>> = Object.entries(outputs).flatMap(([nodeId, o]) => {
        const dec = (o as Record<string, unknown> | null)?.decision;
        return dec ? [{ nodeId, ...(dec as Record<string, unknown>) }] : [];
      });
      const auto = decisions.map((d) => d.action as string | undefined).find((a) => a === 'approve_refund' || a === 'request_human_approval') ?? null;
      const autoAction = auto === 'approve_refund' ? 'refunded' : auto === 'request_human_approval' ? 'human_review' : null;
      await pool.query(
        `INSERT INTO shadow_runs (tenant_id, id, seq, graph_id, inputs, status, error, decisions, tool_intents, trace_id, auto_action, comparison, created_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,'[]'::jsonb,$9,$10,'{}'::jsonb,$11)`,
        [tenant, runId, Number(seqRow.rows[0]!.s), graphId, JSON.stringify((request.body as Record<string, unknown> | undefined)?.inputs ?? {}),
          result.status === 'failed' ? 'error' : result.status, result.error, JSON.stringify(decisions), `trace-${runId}`, autoAction, new Date().toISOString()],
      );
    } catch { /* 观测表缺失不影响结果 */ }
    return result;
  });
  app.post('/api/graphs/:graph_id/shadow-runs/stream', { schema: { operationId: 'create_shadow_run_stream' } }, async (request, reply) => {
    try { await runner(request, reply, { shadow: true, stream: true }); } catch (error) {
      if (error instanceof ApiError && !reply.raw.headersSent) {
        return reply.code(error.statusCode).send({ detail: error.detail });
      }
      if (error instanceof ApiError) reply.raw.write(`data: ${JSON.stringify({ type: 'error', status: error.statusCode, detail: error.detail ?? error.message })}\n\n`);
      reply.raw.end();
    }
    return reply;
  });
  app.post('/api/graphs/:graph_id/release-gate', { schema: { operationId: 'run_graph_release_gate' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const report = await runReleaseGateShared(pool, tenant, graphId, 'manual');
    if (report === null) throw new ApiError(404, `Graph 不存在或无待发布草稿：${graphId}`);
    return report;
  });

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
