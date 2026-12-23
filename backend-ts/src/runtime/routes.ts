import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value ?? null;
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function parseLimit(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^[+-]?\d+$/.test(raw.trim())) throw new ApiError(422, 'limit 必须是整数');
  return Number.parseInt(raw.trim(), 10);
}

function interruptionState(claimed: boolean, runStatus: string | null): string {
  if (!claimed) return 'awaiting';
  if (runStatus === null) return 'claimed_unknown_run';
  if (runStatus === 'running') return 'claimed_executing';
  if (runStatus === 'suspended') return 'claimed_suspended';
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(runStatus)) return 'frame_lingering';
  return 'claimed_other_state';
}

function runSummary(row: Record<string, unknown>): Record<string, unknown> {
  return {
    runId: row.id, graphId: row.graph_id, status: row.status, startedAt: row.started_at,
    suspendedAt: row.suspended_at, kind: row.kind, nodeId: row.node_id,
    deadlineAt: row.deadline_at, resumeToken: row.resume_token,
    cycleSeq: row.cycle_seq, cycleGroupId: row.cycle_group_id || '',
    agentId: row.agent_id || '', resolvedVersion: row.resolved_version,
  };
}

export function registerRuntimeRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/runs', { schema: { operationId: 'run_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const status = typeof query.status === 'string' ? query.status : null;
    if (status !== null && !['running', 'suspended', 'completed', 'failed', 'interrupted', 'cancelled'].includes(status)) {
      throw new ApiError(422, '非法的 status 过滤值');
    }
    const limit = parseLimit(query.limit, 50);
    if (limit < 1 || limit > 200) throw new ApiError(422, 'limit 必须在 1 到 200 之间');
    const cols = `id, graph_id, status, started_at, suspended_at, kind, node_id, deadline_at,
      resume_token, cycle_seq, cycle_group_id, agent_id, resolved_version`;
    const params: unknown[] = [tenant, limit];
    let where = 'tenant_id = $1';
    if (status) { params.push(status); where += ` AND status = $${params.length}`; }
    const result = await pool.query(
      `SELECT ${cols} FROM runs WHERE ${where} ORDER BY started_at DESC LIMIT $2`, params,
    );
    return { items: result.rows.map(runSummary) };
  });

  app.get('/api/runs/:run_id', { schema: { operationId: 'run_get' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { run_id: runId } = request.params as { run_id: string };
    const result = await pool.query(
      `SELECT id, graph_id, status, started_at, suspended_at, finished_at, error, kind, node_id,
              deadline_at, resume_token, outputs, trace, cycle_seq, cycle_group_id, agent_id,
              resolved_version
       FROM runs WHERE id = $1 AND tenant_id = $2`,
      [runId, tenant],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, '运行不存在');
    const suspension = row.kind ? {
      kind: row.kind, nodeId: row.node_id, deadlineAt: row.deadline_at, resumeToken: row.resume_token,
    } : null;
    return {
      runId: row.id, graphId: row.graph_id, status: row.status, startedAt: row.started_at,
      suspendedAt: row.suspended_at, finishedAt: row.finished_at, error: row.error,
      outputs: parseJson(row.outputs), trace: parseJson(row.trace), suspension,
      cycleSeq: row.cycle_seq, cycleGroupId: row.cycle_group_id || '',
      agentId: row.agent_id || '', resolvedVersion: row.resolved_version,
    };
  });

  app.post('/api/runs/:run_id/cancel', { schema: { operationId: 'run_cancel' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { run_id: runId } = request.params as { run_id: string };
    const exists = await pool.query(`SELECT 1 FROM runs WHERE id = $1 AND tenant_id = $2`, [runId, tenant]);
    if (exists.rows.length === 0) throw new ApiError(404, '运行不存在');
    throw new ApiError(409, '运行已结束，无法取消');
  });

  app.get('/api/tasks', { schema: { operationId: 'task_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const state = typeof query.state === 'string' ? query.state : null;
    if (state !== null && !['pending', 'accepted', 'running', 'done', 'failed', 'timeout'].includes(state)) {
      throw new ApiError(422, '非法的 state 过滤值');
    }
    const limit = parseLimit(query.limit, 50);
    if (limit < 1 || limit > 200) throw new ApiError(422, 'limit 必须在 1 到 200 之间');
    const assignee = typeof query.assignee === 'string' && query.assignee ? query.assignee : null;
    const params: unknown[] = [tenant];
    let where = 'tenant_id = $1';
    if (state) { params.push(state); where += ` AND state = $${params.length}`; }
    const result = await pool.query(
      `SELECT envelope FROM task_envelopes WHERE ${where} ORDER BY seq DESC`, params,
    );
    let items = result.rows.map((row) => parseJson((row as Record<string, unknown>).envelope) as Record<string, unknown>);
    if (assignee) items = items.filter((task) => task.assignee === assignee);
    return { items: items.slice(0, limit) };
  });

  app.get('/api/tasks/:task_id', { schema: { operationId: 'task_get' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { task_id: taskId } = request.params as { task_id: string };
    const result = await pool.query(
      `SELECT envelope FROM task_envelopes WHERE tenant_id = $1 AND task_id = $2`, [tenant, taskId],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, '任务不存在');
    return parseJson(row.envelope);
  });

  app.get('/api/interruptions', { schema: { operationId: 'interruption_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const frames = await pool.query(
      `SELECT resume_token, tenant_id, run_id, node_id, kind, payload, resumed_at, resumed_by
       FROM interruptions WHERE tenant_id = $1 ORDER BY created_at`, [tenant],
    );
    const items = [];
    for (const raw of frames.rows as Array<Record<string, unknown>>) {
      const payload = isRecord(parseJson(raw.payload)) ? parseJson(raw.payload) as Record<string, unknown> : {};
      const resumeState = isRecord(payload.resume_state) ? payload.resume_state as Record<string, unknown> : {};
      const runId = String(raw.run_id ?? '');
      const runResult = runId
        ? await pool.query(`SELECT status FROM runs WHERE id = $1 AND tenant_id = $2`, [runId, tenant])
        : { rows: [] as Array<Record<string, unknown>> };
      const runStatus = runResult.rows[0] ? String(runResult.rows[0].status) : null;
      const claimedAt = raw.resumed_at ?? null;
      const claimed = Boolean(claimedAt);
      let claimedSeconds: number | null = null;
      if (claimedAt) {
        const moment = claimedAt instanceof Date ? claimedAt : new Date(String(claimedAt));
        if (!Number.isNaN(moment.getTime())) {
          claimedSeconds = Math.max(0, Math.floor((Date.now() - moment.getTime()) / 1000));
        }
      }
      items.push({
        runId, graphId: resumeState.graph_id ?? '', nodeId: raw.node_id ?? '', kind: raw.kind ?? '',
        claimedAt: claimed ? toIso(claimedAt) : null, claimedBy: raw.resumed_by ?? null,
        claimedSeconds, deadlineAt: payload.deadline_at ?? null, runStatus,
        state: interruptionState(claimed, runStatus), resumeToken: raw.resume_token ?? '',
      });
    }
    return { backend: 'pg', visibility: 'tenant-scoped', items };
  });

  app.post('/api/interruptions/:resume_token/resolve', { schema: { operationId: 'interruption_resolve' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { resume_token: token } = request.params as { resume_token: string };
    const body = isRecord(request.body) ? request.body : {};
    const action = typeof body.action === 'string' ? body.action : '';
    if (action !== 'abandon') {
      throw new ApiError(422, {
        code: 'INTERRUPTION_ACTION_UNSUPPORTED',
        message: `不支持的收敛动作：${action}（v1 仅支持 abandon）`,
        params: { action },
      });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `WITH target AS (
           SELECT run_id FROM interruptions WHERE resume_token = $1 AND tenant_id = $2 AND resumed_at IS NOT NULL FOR UPDATE
         )
         UPDATE runs SET status = 'interrupted', finished_at = $3, kind = NULL, node_id = NULL,
           deadline_at = NULL, resume_token = NULL
         WHERE id = (SELECT run_id FROM target) AND tenant_id = $2 AND status = 'suspended'
         RETURNING id`,
        [token, tenant, new Date().toISOString()],
      );
      if (updated.rows.length === 0) {
        const frame = await client.query(
          `SELECT run_id, resumed_at FROM interruptions WHERE resume_token = $1 AND tenant_id = $2`,
          [token, tenant],
        );
        await client.query('COMMIT');
        if (!frame.rows[0]) {
          throw new ApiError(404, {
            code: 'INTERRUPTION_FRAME_NOT_FOUND',
            message: `挂起帧不存在或不属于当前租户：${token}`,
          });
        }
        if (frame.rows[0].resumed_at === null) {
          throw new ApiError(409, {
            code: 'INTERRUPTION_FRAME_NOT_CLAIMED',
            message: '该帧尚未被认领，重启恢复仍可能驱动它，不能人工了结',
          });
        }
        const current = await client.query(
          `SELECT status FROM runs WHERE id = $1 AND tenant_id = $2`, [frame.rows[0].run_id, tenant],
        );
        throw new ApiError(409, {
          code: 'INTERRUPTION_RUN_NOT_SUSPENDED',
          message: '该帧已认领但其运行不处于 suspended 状态',
          params: { status: current.rows[0]?.status ?? null },
        });
      }
      await client.query(
        `DELETE FROM interruptions WHERE resume_token = $1 AND tenant_id = $2 AND resumed_at IS NOT NULL`,
        [token, tenant],
      );
      await client.query('COMMIT');
      return { resumeToken: token, runId: updated.rows[0]!.id, resolved: 'interrupted', frameDeleted: true };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  const queuedSignals = new Map<string, Array<Record<string, unknown>>>();
  app.get('/api/waits', { schema: { operationId: 'wait_list' } }, async (request) => {
    await deps.resolveActor(request, 'read');
    return { items: [] };
  });

  app.post('/api/waits/events', { schema: { operationId: 'wait_signal_event' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const body = isRecord(request.body) ? request.body : {};
    const rawKey = typeof body.eventKey === 'string' ? body.eventKey.trim() : '';
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(rawKey)) {
      throw new ApiError(422, { code: 'WAIT_EVENT_KEY_INVALID', message: 'eventKey 必须是 1-128 位字母、数字及 :_- 组合' });
    }
    const rawPayload = body.payload === undefined || body.payload === null ? {} : body.payload;
    if (!isRecord(rawPayload)) {
      throw new ApiError(422, { code: 'WAIT_EVENT_PAYLOAD_NOT_OBJECT', message: 'payload 必须是 JSON 对象' });
    }
    if (Object.keys(rawPayload).length > 50) {
      throw new ApiError(422, {
        code: 'WAIT_EVENT_PAYLOAD_TOO_MANY_KEYS', message: 'payload 顶层键不能超过 50 个', params: { max: 50 },
      });
    }
    if (Buffer.byteLength(JSON.stringify(rawPayload), 'utf8') > 4096) {
      throw new ApiError(422, {
        code: 'WAIT_EVENT_PAYLOAD_TOO_LARGE', message: 'payload 序列化后不能超过 4096 字节', params: { max: 4096 },
      });
    }
    const key = `${tenant}:${rawKey}`;
    const queue = queuedSignals.get(key) ?? [];
    if (queue.length >= 4) queue.shift();
    queue.push(rawPayload);
    queuedSignals.set(key, queue);
    return { released: 0, queued: true };
  });

  app.post('/api/waits/:token/signal', { schema: { operationId: 'wait_signal_token' } }, async (request) => {
    await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    throw new ApiError(404, { code: 'WAIT_TOKEN_NOT_FOUND', message: `等待不存在或已清理：${token}` });
  });

  app.get('/api/runs/:run_id/cycle', { schema: { operationId: 'get_run_cycle' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { run_id: runId } = request.params as { run_id: string };
    const result = await pool.query<{ cycle_group_id: string | null }>(
      'SELECT cycle_group_id FROM runs WHERE tenant_id=$1 AND id=$2', [tenant, runId]);
    if (!result.rows[0] || !result.rows[0].cycle_group_id) {
      throw new ApiError(404, `该运行不属于任何圈会话：${runId}`);
    }
    throw new ApiError(404, `圈会话不存在或已过期：${runId}`);
  });

  app.post('/api/runs/:run_id/cycle/stop', { schema: { operationId: 'stop_run_cycle' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { run_id: runId } = request.params as { run_id: string };
    const result = await pool.query<{ cycle_group_id: string | null }>(
      'SELECT cycle_group_id FROM runs WHERE tenant_id=$1 AND id=$2', [tenant, runId]);
    if (!result.rows[0] || !result.rows[0].cycle_group_id) {
      throw new ApiError(404, `该运行不属于任何圈会话：${runId}`);
    }
    throw new ApiError(404, `圈会话不存在或已过期：${runId}`);
  });

  app.get('/api/debug', { schema: { operationId: 'debug_list' } }, async (request) => {
    await deps.resolveActor(request, 'read');
    return { items: [] };
  });

  app.post('/api/debug/:token/resume', { schema: { operationId: 'debug_resume' } }, async (request) => {
    await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    const body = isRecord(request.body) ? request.body : {};
    if (!['step', 'continue', 'stop'].includes(String(body.action ?? ''))) {
      throw new ApiError(422, 'action 必须是 step/continue/stop 之一');
    }
    throw new ApiError(404, `调试暂停不存在或已恢复：${token}`);
  });
}
