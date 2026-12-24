import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { PgGraphStore } from '../graph/store.js';
import { renderGuide } from './guide.js';
import { applyPromotion, buildReplayPresets, planPromotion, promoteCompile } from './promote.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface RecordingRow {
  id: string; name: string; graph: unknown; inputs: unknown; steps: unknown;
  status: string; created_at: string; recorded_at: unknown; graph_id: unknown;
  subgraphs: unknown; rng_seed: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return value; } }
  return value;
}

function toCase(row: RecordingRow): Record<string, unknown> {
  return {
    id: row.id, name: row.name, graph_id: row.graph_id ? String(row.graph_id) : '',
    graph: parseJson(row.graph) ?? {}, inputs: parseJson(row.inputs),
    steps: parseJson(row.steps) ?? [], status: row.status, created_at: row.created_at,
    recorded_at: row.recorded_at === null || row.recorded_at === undefined ? null : String(row.recorded_at),
    rng_seed: row.rng_seed === null || row.rng_seed === undefined ? null : Number(row.rng_seed),
    subgraphs: parseJson(row.subgraphs) ?? {},
  };
}

const SELECT_COLS = `id, name, graph, inputs, steps, status, created_at, recorded_at,
  graph_id, subgraphs, rng_seed`;

function validateSteps(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length === 0) throw new ApiError(422, 'steps 至少需要一步');
  return raw.map((step, index) => {
    if (!isRecord(step)) throw new ApiError(422, `steps[${index}] 必须是对象`);
    if (typeof step.node_id !== 'string' || !step.node_id) throw new ApiError(422, `steps[${index}].node_id 必须是非空字符串`);
    if (typeof step.node_type !== 'string' || !step.node_type) throw new ApiError(422, `steps[${index}].node_type 必须是非空字符串`);
    if (!isRecord(step.output)) throw new ApiError(422, `steps[${index}].output 必须是对象`);
    return { node_id: step.node_id, node_type: step.node_type, output: step.output };
  });
}

function collectSubgraphs(rootRaw: Record<string, unknown>, fetchRaw: (ref: string) => Promise<Record<string, unknown> | null>): Promise<Record<string, Record<string, unknown>>> {
  const snapshots: Record<string, Record<string, unknown>> = {};
  const walk = async (raw: Record<string, unknown>, depth: number, chain: string[]): Promise<void> => {
    const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
    for (const node of nodes) {
      if (!isRecord(node) || node.type !== 'subgraph') continue;
      const config = isRecord(node.config) ? node.config : {};
      if (typeof config.graphId !== 'string' || !config.graphId.trim()) continue;
      const ref = config.graphId.trim();
      if (ref in snapshots || chain.includes(ref)) continue;
      if (depth + 1 > 3) continue;
      const child = await fetchRaw(ref);
      if (!isRecord(child)) continue;
      snapshots[ref] = child;
      await walk(child, depth + 1, [...chain, ref]);
    }
  };
  return walk(rootRaw, 0, []).then(() => snapshots);
}

export function registerRecordingRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const graphStore = new PgGraphStore(pool);

  app.post('/api/recordings', { schema: { operationId: 'recording_create' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 100) {
      throw new ApiError(422, 'name 长度须在 1-100 字符之间');
    }
    if (typeof body.graph_id !== 'string') throw new ApiError(422, 'graph_id 必须是字符串');
    if (body.inputs !== undefined && body.inputs !== null && !isRecord(body.inputs)) {
      throw new ApiError(422, 'inputs 必须是对象或 null');
    }
    const steps = validateSteps(body.steps);
    if (typeof body.status !== 'string') throw new ApiError(422, 'status 必须是字符串');
    let rngSeed: number | null = null;
    if (body.rng_seed !== undefined && body.rng_seed !== null) {
      if (typeof body.rng_seed !== 'number' || !Number.isInteger(body.rng_seed)) throw new ApiError(422, 'rng_seed 必须是整数');
      rngSeed = body.rng_seed;
    }
    const raw = await graphStore.get(body.graph_id, tenant);
    if (!raw) throw new ApiError(404, `Graph 不存在：${body.graph_id}`);
    const subgraphs = await collectSubgraphs(raw, async (ref) => {
      const [refId, versionText] = ref.split('@');
      const version = versionText ? Number.parseInt(versionText, 10) : null;
      const found = await graphStore.get(refId!, tenant, Number.isFinite(version) ? version : null);
      return found && isRecord(found) ? found : null;
    });
    const now = new Date().toISOString();
    const inputs = body.inputs === undefined || body.inputs === null ? null : body.inputs;
    const client = await pool.connect();
    let id = '';
    try {
      await client.query('BEGIN');
      const seqResult = await client.query<{ value: string | number }>(`SELECT nextval('storage_id_seq') AS value`);
      id = `rec-${Number(seqResult.rows[0]!.value)}`;
      await client.query(
        `INSERT INTO recordings (id, tenant_id, name, graph_id, graph, inputs, steps, status,
           created_at, recorded_at, subgraphs, rng_seed)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $9, $10::jsonb, $11)`,
        [id, tenant, body.name, body.graph_id, JSON.stringify(raw), inputs === null ? null : JSON.stringify(inputs),
          JSON.stringify(steps), body.status, now, JSON.stringify(subgraphs), rngSeed],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    reply.code(201);
    return {
      id, name: body.name, graph_id: body.graph_id, graph: raw, inputs, steps, status: body.status,
      created_at: now, recorded_at: now, rng_seed: rngSeed, subgraphs,
    };
  });

  app.get('/api/recordings', { schema: { operationId: 'recording_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query<RecordingRow>(
      `SELECT ${SELECT_COLS} FROM recordings WHERE tenant_id = $1 ORDER BY created_at`, [tenant],
    );
    return {
      items: result.rows.map((row) => {
        const item = toCase(row);
        const graph = item.graph as Record<string, unknown>;
        const steps = Array.isArray(item.steps) ? item.steps : [];
        return {
          id: item.id, name: item.name, graph_id: item.graph_id,
          node_count: Array.isArray(graph.nodes) ? graph.nodes.length : 0,
          step_count: steps.length, status: item.status, created_at: item.created_at,
        };
      }),
    };
  });

  const findCaseRow = async (tenant: string, caseId: string): Promise<RecordingRow | null> => {
    const result = await pool.query<RecordingRow>(`SELECT ${SELECT_COLS} FROM recordings WHERE tenant_id=$1 AND id=$2`, [tenant, caseId]);
    return result.rows[0] ?? null;
  };
  app.post('/api/recordings/:case_id/promote/plan', { schema: { operationId: 'recording_promote_plan' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { case_id: caseId } = request.params as { case_id: string };
    const row = await findCaseRow(tenant, caseId);
    if (!row) throw new ApiError(404, `录制用例不存在：${caseId}`);
    return planPromotion(toCase(row));
  });
  app.post('/api/recordings/:case_id/promote', { schema: { operationId: 'recording_promote' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { case_id: caseId } = request.params as { case_id: string };
    const row = await findCaseRow(tenant, caseId);
    if (!row) throw new ApiError(404, `录制用例不存在：${caseId}`);
    const body = isRecord(request.body) ? request.body : {};
    if (body.accept !== undefined && !Array.isArray(body.accept)) throw new ApiError(422, 'accept 必须是字符串数组');
    const accept = (Array.isArray(body.accept) ? body.accept : []).map(String);
    const caseData = toCase(row);
    const result = applyPromotion(caseData, accept, body.pruneToPath === true);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name : `${String(caseData.name)}（来自用例 ${String(caseData.id)}）`;
    const compile = promoteCompile(result.graph);
    return { graph: compile.ok ? result.graph : null, name, applied: result.applied, compile };
  });
  app.post('/api/recordings/:case_id/replay', { schema: { operationId: 'recording_replay' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { case_id: caseId } = request.params as { case_id: string };
    const row = await findCaseRow(tenant, caseId);
    if (!row) throw new ApiError(404, `录制用例不存在：${caseId}`);
    const caseData = toCase(row);
    const body = isRecord(request.body) ? request.body : {};
    const baselineSteps = (Array.isArray(caseData.steps) ? caseData.steps : []) as Array<Record<string, unknown>>;
    try {
      const graphRaw = isRecord(caseData.graph) ? caseData.graph : {};
      const parsed = parseGraphDefinition(graphRaw as never);
      const baseInputs = isRecord(caseData.inputs) ? caseData.inputs : {};
      const override = isRecord(body.inputs_override) ? body.inputs_override : {};
      const inputs: Record<string, unknown> = { ...baseInputs, ...override };
      const presets = buildReplayPresets(parsed, baselineSteps);
      inputs.approvals = { ...presets.approvals, ...(isRecord(inputs.approvals) ? inputs.approvals : {}) };
      inputs.waitEvents = { ...presets.waitEvents, ...(isRecord(inputs.waitEvents) ? inputs.waitEvents : {}) };
      const subgraphs = isRecord(caseData.subgraphs) ? caseData.subgraphs : {};
      const resolveGraph = async (ref: string) => {
        const raw = subgraphs[ref] ?? subgraphs[ref.split('@')[0] ?? ''];
        if (isRecord(raw)) return parseGraphDefinition(raw as never);
        const [id, ver] = ref.split('@');
        if (!id) return null;
        const found = await graphStore.get(id, tenant, ver ? Number.parseInt(ver, 10) : null);
        return found ? parseGraphDefinition(found as never) : null;
      };
      const res = await executeGraph(parsed, { inputs, event: isRecord(inputs.event) ? inputs.event as Record<string, unknown> : {}, resolveGraph, memoryStore: new PgRuntimeMemoryStore(pool, tenant) });
      const steps = baselineSteps.map((step) => {
        const nodeId = String(step.node_id ?? '');
        const actual = (res.outputs as Record<string, unknown>)[nodeId];
        const match = JSON.stringify(actual) === JSON.stringify(step.output);
        return { node_id: nodeId, match, note: match ? '与录制产出逐字段一致' : (actual === undefined ? '回放未执行到该节点' : '节点产出与录制不一致') };
      });
      const baselineStatus = String(caseData.status ?? '');
      return {
        matches: steps.length > 0 && steps.every((s) => s.match) && res.status === 'completed' && (baselineStatus === 'completed' || baselineStatus === ''),
        baseline_status: baselineStatus, replay_status: res.status, steps,
        mocked_tools: [], mocked_conditions: [],
      };
    } catch {
      return {
        matches: false, baseline_status: String(caseData.status ?? ''), replay_status: 'failed', mocked_tools: [], mocked_conditions: [],
        steps: baselineSteps.map((step) => ({ node_id: String(step.node_id ?? ''), match: false, note: '回放执行异常，未取得该节点产出' })),
      };
    }
  });

  app.get('/api/recordings/:case_id/guide', { schema: { operationId: 'recording_guide' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { case_id: caseId } = request.params as { case_id: string };
    const query = request.query as Record<string, unknown>;
    const lang = typeof query.lang === 'string' ? query.lang : 'zh';
    const result = await pool.query<RecordingRow>(
      `SELECT ${SELECT_COLS} FROM recordings WHERE id = $1 AND tenant_id = $2`, [caseId, tenant],
    );
    if (!result.rows[0]) throw new ApiError(404, `录制用例不存在：${caseId}`);
    return renderGuide(toCase(result.rows[0]) as { id: string; name: string; graph: unknown; inputs: unknown; steps: unknown }, lang);
  });

  app.get('/api/recordings/:case_id', { schema: { operationId: 'recording_get' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { case_id: caseId } = request.params as { case_id: string };
    const result = await pool.query<RecordingRow>(
      `SELECT ${SELECT_COLS} FROM recordings WHERE id = $1 AND tenant_id = $2`, [caseId, tenant],
    );
    const row = result.rows[0];
    if (!row) throw new ApiError(404, `录制用例不存在：${caseId}`);
    return toCase(row);
  });

  app.put('/api/recordings/:case_id', { schema: { operationId: 'recording_update' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { case_id: caseId } = request.params as { case_id: string };
    const body = isRecord(request.body) ? request.body : {};
    const sets: string[] = [];
    const params: unknown[] = [];
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 100) {
        throw new ApiError(422, 'name 长度须在 1-100 字符之间');
      }
      params.push(body.name);
      sets.push(`name = $${params.length}`);
    }
    if (body.inputs !== undefined && body.inputs !== null) {
      if (!isRecord(body.inputs)) throw new ApiError(422, 'inputs 必须是对象或 null');
      params.push(JSON.stringify(body.inputs));
      sets.push(`inputs = $${params.length}::jsonb`);
    }
    if (sets.length) {
      params.push(caseId, tenant);
      const updated = await pool.query(
        `UPDATE recordings SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND tenant_id = $${params.length}`,
        params,
      );
      if (!updated.rowCount) throw new ApiError(404, `录制用例不存在：${caseId}`);
    }
    const result = await pool.query<RecordingRow>(
      `SELECT ${SELECT_COLS} FROM recordings WHERE id = $1 AND tenant_id = $2`, [caseId, tenant],
    );
    if (!result.rows[0]) throw new ApiError(404, `录制用例不存在：${caseId}`);
    return toCase(result.rows[0]);
  });

  app.delete('/api/recordings/:case_id', { schema: { operationId: 'recording_delete' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { case_id: caseId } = request.params as { case_id: string };
    const result = await pool.query(`DELETE FROM recordings WHERE id = $1 AND tenant_id = $2`, [caseId, tenant]);
    if (!result.rowCount) throw new ApiError(404, `录制用例不存在：${caseId}`);
    return { deleted: true };
  });
}
