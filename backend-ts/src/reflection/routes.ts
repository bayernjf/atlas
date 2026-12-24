import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import { runAutoapply } from './autoapply.js';
import { PgRoutingStore } from '../routing/pg_store.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return fallback; } }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseBoundedLimit(raw: unknown, fallback = 50): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) throw new ApiError(422, 'limit 必须是整数');
  return Math.max(1, Math.min(parsed, 200));
}

const CANDIDATE_COLS = `id, graph_id, base_version, changes, prompt_suggestions, evidence_digest,
  generated_at, decision_status, decided_at`;
const AUTOAPPLY_COLS = `run_id, candidate_id, graph_id, base_version, enabled_scopes, patch, shadow,
  gate, publish_version, rollout_status, status, reason, stages, created_at, updated_at`;

function candidateView(row: Record<string, unknown>): Record<string, unknown> {
  return {
    candidate_id: row.id, graph_id: row.graph_id, base_version: Number(row.base_version),
    changes: parseJson(row.changes, []), prompt_suggestions: parseJson(row.prompt_suggestions, []),
    evidence_digest: row.evidence_digest, generated_at: row.generated_at,
    decision_status: row.decision_status ?? null, decided_at: row.decided_at ?? null,
  };
}

function autoapplyView(row: Record<string, unknown>): Record<string, unknown> {
  return {
    run_id: row.run_id, candidate_id: row.candidate_id, graph_id: row.graph_id,
    base_version: Number(row.base_version), enabled_scopes: parseJson(row.enabled_scopes, []),
    patch: parseJson(row.patch, null), shadow: parseJson(row.shadow, null), gate: parseJson(row.gate, null),
    publish_version: row.publish_version === null || row.publish_version === undefined ? null : Number(row.publish_version),
    rollout_status: row.rollout_status ?? null, status: row.status, reason: row.reason ?? null,
    stages: parseJson(row.stages, []), created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function registerReflectionRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/reflection/reports', { schema: { operationId: 'reflection_list_reports' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const graphId = typeof query.graph_id === 'string' ? query.graph_id : null;
    const limit = parseBoundedLimit(query.limit);
    const params: unknown[] = [tenant, limit];
    let clause = 'r.tenant_id = $1';
    if (graphId !== null) { params.push(graphId); clause += ` AND r.graph_id = $${params.length}`; }
    const result = await pool.query(
      `SELECT r.candidate_id, r.graph_id, r.base_version, r.status, r.reasons, r.generated_at,
              c.decision_status
       FROM reflection_reports r
       LEFT JOIN reflection_candidates c ON c.tenant_id = r.tenant_id AND c.id = r.candidate_id
       WHERE ${clause} ORDER BY r.seq DESC LIMIT $2`, params,
    );
    return {
      items: result.rows.map((row: Record<string, unknown>) => ({
        candidate_id: row.candidate_id ?? null, graph_id: row.graph_id, base_version: Number(row.base_version),
        status: row.status, reasons: parseJson(row.reasons, []), generated_at: row.generated_at,
        decision_status: row.decision_status ?? null,
      })),
    };
  });

  app.get('/api/reflection/candidates/:candidate_id', { schema: { operationId: 'reflection_get_candidate' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { candidate_id: id } = request.params as { candidate_id: string };
    const result = await pool.query(
      `SELECT ${CANDIDATE_COLS} FROM reflection_candidates WHERE tenant_id = $1 AND id = $2`, [tenant, id],
    );
    if (!result.rows[0]) throw new ApiError(404, `反思候选不存在：${id}`);
    return candidateView(result.rows[0] as Record<string, unknown>);
  });

  app.put('/api/reflection/candidates/:candidate_id/decision', { schema: { operationId: 'reflection_decide_candidate' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { candidate_id: id } = request.params as { candidate_id: string };
    const body = isRecord(request.body) ? request.body : {};
    if (body.status !== 'adopted' && body.status !== 'dismissed') {
      throw new ApiError(422, 'status 必须是 adopted 或 dismissed');
    }
    const stamp = new Date().toISOString();
    const updated = await pool.query(
      `UPDATE reflection_candidates SET decision_status = $1, decided_at = $2
       WHERE tenant_id = $3 AND id = $4 RETURNING ${CANDIDATE_COLS}`,
      [body.status, stamp, tenant, id],
    );
    if (!updated.rows[0]) throw new ApiError(404, `反思候选不存在：${id}`);
    const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const seq = Number(seqResult.rows[0]?.seq);
    await pool.query(
      `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
       VALUES ($1, $2, $3, $4, $5, 200, $6, $7, $8)`,
      [tenant, `aud-${seq}`, seq, actor, `reflection.decide.${String(body.status)}`, request.url, request.ip, stamp],
    );
    return candidateView(updated.rows[0] as Record<string, unknown>);
  });

  app.post('/api/reflection/candidates/:candidate_id/autoapply', { schema: { operationId: 'reflection_start_autoapply' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { candidate_id: id } = request.params as { candidate_id: string };
    const body = isRecord(request.body) ? request.body : {};
    const scopes = body.enabledScopes;
    if (scopes !== undefined && scopes !== null) {
      if (!Array.isArray(scopes)) throw new ApiError(422, 'enabledScopes 必须是字符串数组');
      const invalid = scopes.filter((scope) => scope !== 'graph_variable' && scope !== 'node_config');
      if (invalid.length) throw new ApiError(422, `不支持的自动生效类别：${JSON.stringify(invalid.sort())}（v1 仅允许 ["graph_variable", "node_config"]）`);
    }
    const existingRun = await pool.query(
      `SELECT run_id FROM autoapply_runs WHERE tenant_id = $1 AND candidate_id = $2 LIMIT 1`, [tenant, id],
    );
    if (existingRun.rows[0]) throw new ApiError(409, `候选 ${id} 已执行过自动生效（幂等）`);
    const candidate = await pool.query(
      `SELECT ${CANDIDATE_COLS} FROM reflection_candidates WHERE tenant_id = $1 AND id = $2`, [tenant, id],
    );
    if (!candidate.rows[0]) throw new ApiError(404, `反思候选不存在：${id}`);
    if (candidate.rows[0].decision_status) throw new ApiError(409, '该候选已有人工处理标记，不能再自动生效');
    const raw = candidate.rows[0] as Record<string, unknown>;
    const candidateData = { id: raw.id, graph_id: raw.graph_id, base_version: raw.base_version, changes: parseJson(raw.changes, []) };
    const enabled = new Set<string>(Array.isArray(scopes) ? scopes.map(String) : []);
    const run = await runAutoapply(pool, tenant, candidateData, enabled);
    return autoapplyView(run);
  });

  app.post('/api/reflection/autoapply/:run_id/abort', { schema: { operationId: 'reflection_abort_autoapply' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const { run_id: runId } = request.params as { run_id: string };
    const result = await pool.query(
      `SELECT ${AUTOAPPLY_COLS} FROM autoapply_runs WHERE tenant_id = $1 AND run_id = $2`, [tenant, runId],
    );
    if (!result.rows[0]) throw new ApiError(404, `自动生效记录不存在：${runId}`);
    let run = autoapplyView(result.rows[0] as Record<string, unknown>);
    if (run.status === 'pending') {
      const stamp = new Date().toISOString();
      const stages = Array.isArray(run.stages) ? run.stages as Array<Record<string, unknown>> : [];
      stages.push({ stage: 'abort', at: stamp, ok: true, note: 'pending 态取消（未进入推进链）' });
      const updated = await pool.query(
        `UPDATE autoapply_runs SET status = 'aborted', reason = '用户中止', stages = $1::jsonb,
           updated_at = $2 WHERE tenant_id = $3 AND run_id = $4 RETURNING ${AUTOAPPLY_COLS}`,
        [JSON.stringify(stages), stamp, tenant, runId],
      );
      run = autoapplyView(updated.rows[0] as Record<string, unknown>);
    } else if (run.status === 'completed' && run.rollout_status === 'canary') {
      let rollbackError: string | null = null; let rolledStatus = 'rolled_back';
      try {
        const routing = new PgRoutingStore(pool);
        const state = await routing.rollback(String(run.graph_id), tenant, 'manual', '进化自动生效被用户中止');
        rolledStatus = state.status;
      } catch (error) { rollbackError = error instanceof Error ? error.message : String(error); }
      const stamp = new Date().toISOString();
      const stages = Array.isArray(run.stages) ? run.stages as Array<Record<string, unknown>> : [];
      if (rollbackError) {
        stages.push({ stage: 'abort', at: stamp, ok: false, note: `手动回滚失败：${rollbackError}` });
        const updated = await pool.query(
          `UPDATE autoapply_runs SET stages = $1::jsonb, updated_at = $2 WHERE tenant_id = $3 AND run_id = $4 RETURNING ${AUTOAPPLY_COLS}`,
          [JSON.stringify(stages), stamp, tenant, runId],
        );
        return autoapplyView(updated.rows[0] as Record<string, unknown>);
      }
      stages.push({ stage: 'abort', at: stamp, ok: true, note: `canary 中止并回滚（${rolledStatus}）` });
      const updated = await pool.query(
        `UPDATE autoapply_runs SET status='aborted', reason='用户中止（canary 已手动回滚）', rollout_status=$5,
           stages=$1::jsonb, updated_at=$2 WHERE tenant_id=$3 AND run_id=$4 RETURNING ${AUTOAPPLY_COLS}`,
        [JSON.stringify(stages), stamp, tenant, runId, rolledStatus],
      );
      run = autoapplyView(updated.rows[0] as Record<string, unknown>);
    }
    const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const seq = Number(seqResult.rows[0]?.seq);
    await pool.query(
      `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
       VALUES ($1, $2, $3, $4, 'reflection.autoapply.abort', 200, $5, $6, $7)`,
      [tenant, `aud-${seq}`, seq, actor, request.url, request.ip, new Date().toISOString()],
    );
    return run;
  });

  app.get('/api/reflection/autoapply', { schema: { operationId: 'reflection_list_autoapply' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const graphId = typeof query.graph_id === 'string' ? query.graph_id : null;
    const limit = parseBoundedLimit(query.limit);
    const params: unknown[] = [tenant, limit];
    let clause = 'tenant_id = $1';
    if (graphId !== null) { params.push(graphId); clause += ` AND graph_id = $${params.length}`; }
    const result = await pool.query(
      `SELECT ${AUTOAPPLY_COLS} FROM autoapply_runs WHERE ${clause}
       ORDER BY created_at DESC, run_id DESC LIMIT $2`, params,
    );
    return { items: result.rows.map((row) => autoapplyView(row as Record<string, unknown>)) };
  });

  app.get('/api/reflection/autoapply/config', { schema: { operationId: 'reflection_get_autoapply_config' } }, async (request) => {
    await deps.resolveActor(request, 'read');
    return { enabledScopes: [], availableScopes: ['graph_variable', 'node_config'], structureAuto: false };
  });

  app.get('/api/reflection/autoapply/:run_id', { schema: { operationId: 'reflection_get_autoapply' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { run_id: runId } = request.params as { run_id: string };
    const result = await pool.query(
      `SELECT ${AUTOAPPLY_COLS} FROM autoapply_runs WHERE tenant_id = $1 AND run_id = $2`, [tenant, runId],
    );
    if (!result.rows[0]) throw new ApiError(404, `自动生效记录不存在：${runId}`);
    return autoapplyView(result.rows[0] as Record<string, unknown>);
  });
}
