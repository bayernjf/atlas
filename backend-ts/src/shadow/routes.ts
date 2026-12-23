import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

const SELECT_COLS = `id, graph_id, inputs, status, error, decisions, tool_intents, trace_id,
  auto_action, human_outcome, comparison, created_at`;
const REFUND_ALIASES = new Set(['refunded', 'refund', 'approve_refund', 'execute_refund']);
const HUMAN_ALIASES = new Set(['human_review', 'request_human_approval', 'human_approval', 'manual_review']);

function parseJson(value: unknown, fallback: unknown): unknown {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return fallback; } }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAction(action: string): string {
  const key = action.trim().toLowerCase();
  if (REFUND_ALIASES.has(key)) return 'refunded';
  if (HUMAN_ALIASES.has(key)) return 'human_review';
  return key;
}

function compare(autoAction: string | null, outcome: { action: string; note: string | null } | null): Record<string, unknown> {
  const humanAction = outcome ? normalizeAction(outcome.action) : null;
  if (humanAction === null) {
    return {
      match: null, auto_action: autoAction, human_action: null,
      diffs: autoAction !== null ? ['尚未补录人工实际处理，无法比对'] : ['系统旁路未产生退款/转人工写意图，且无人工结果'],
    };
  }
  if (autoAction === null) {
    return {
      match: null, auto_action: null, human_action: humanAction,
      diffs: ['系统旁路未产生退款/转人工写意图，无法与人工结果比对'],
    };
  }
  if (humanAction === autoAction) return { match: true, auto_action: autoAction, human_action: humanAction, diffs: [] };
  return {
    match: false, auto_action: autoAction, human_action: humanAction,
    diffs: [`系统本会 ${autoAction}，人工实际 ${humanAction || '未记录'}`],
  };
}

function toRun(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id, graph_id: row.graph_id, inputs: parseJson(row.inputs, null), status: row.status,
    error: row.error ?? null, decisions: parseJson(row.decisions, []),
    tool_intents: parseJson(row.tool_intents, []), trace_id: row.trace_id,
    auto_action: row.auto_action ?? null, human_outcome: parseJson(row.human_outcome, null),
    comparison: parseJson(row.comparison, { match: null, auto_action: null, human_action: null, diffs: [] }),
    created_at: row.created_at,
  };
}

export function registerShadowRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/shadow-runs', { schema: { operationId: 'shadow_run_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const graphId = typeof query.graph_id === 'string' ? query.graph_id : null;
    const rawLimit = query.limit === undefined ? 50 : Number.parseInt(String(query.limit), 10);
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 50, 200));
    const params: unknown[] = [tenant, limit];
    let where = 'tenant_id = $1';
    if (graphId !== null) { params.push(graphId); where += ` AND graph_id = $${params.length}`; }
    const result = await pool.query(
      `SELECT ${SELECT_COLS} FROM shadow_runs WHERE ${where} ORDER BY seq DESC LIMIT $2`, params,
    );
    return { items: result.rows.map(toRun) };
  });

  app.get('/api/shadow-runs/:sid', { schema: { operationId: 'shadow_run_get' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { sid } = request.params as { sid: string };
    const result = await pool.query(
      `SELECT ${SELECT_COLS} FROM shadow_runs WHERE tenant_id = $1 AND id = $2`, [tenant, sid],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, `影子运行不存在：${sid}`);
    return toRun(row);
  });

  app.post('/api/shadow-runs/:sid/compare', { schema: { operationId: 'shadow_run_compare' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { sid } = request.params as { sid: string };
    const body = isRecord(request.body) ? request.body : {};
    const rawOutcome = body.human_outcome;
    if (!isRecord(rawOutcome)) throw new ApiError(422, 'human_outcome 必须是对象');
    const action = String(rawOutcome.action ?? '').trim();
    if (!action) throw new ApiError(422, 'human_outcome.action 不能为空');
    const note = rawOutcome.note ? String(rawOutcome.note) : null;
    const outcome = { action, note };
    const existing = await pool.query(
      `SELECT auto_action FROM shadow_runs WHERE tenant_id = $1 AND id = $2`, [tenant, sid],
    );
    if (!existing.rows[0]) throw new ApiError(404, `影子运行不存在：${sid}`);
    const autoAction = existing.rows[0].auto_action === null || existing.rows[0].auto_action === undefined
      ? null : String(existing.rows[0].auto_action);
    const comparison = compare(autoAction, outcome);
    await pool.query(
      `UPDATE shadow_runs SET human_outcome = $1::jsonb, comparison = $2::jsonb WHERE tenant_id = $3 AND id = $4`,
      [JSON.stringify(outcome), JSON.stringify(comparison), tenant, sid],
    );
    const result = await pool.query(
      `SELECT ${SELECT_COLS} FROM shadow_runs WHERE tenant_id = $1 AND id = $2`, [tenant, sid],
    );
    return toRun(result.rows[0] as Record<string, unknown>);
  });
}
