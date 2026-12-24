import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { debugBroker } from '../debug/broker.js';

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
  const resumeWaitToken = async (tenant: string, token: string, signalPayload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const found = await pool.query(
      `SELECT resume_token, run_id, node_id, payload, created_at, resumed_at FROM interruptions WHERE tenant_id=$1 AND resume_token=$2`,
      [tenant, token],
    );
    const row = found.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, { code: 'WAIT_TOKEN_NOT_FOUND', message: `等待不存在或已清理：${token}` });
    if (row.resumed_at) throw new ApiError(409, { code: 'WAIT_ALREADY_SIGNALED', message: '该等待已有信号，重复提交不生效' });
    const rawPayload = row.payload;
    const data = typeof rawPayload === 'string' ? JSON.parse(rawPayload) as Record<string, unknown> : (isRecord(rawPayload) ? rawPayload : {});
    const graphId = String(data.graphId ?? '');
    const graphVersion = data.graphVersion === null || data.graphVersion === undefined ? null : Number(data.graphVersion);
    const store = new PgGraphStore(pool);
    const graphRaw = await store.get(graphId, tenant, graphVersion);
    if (!graphRaw) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const parsed = parseGraphDefinition(graphRaw as never);
    const inputs: Record<string, unknown> = isRecord(data.inputs) ? { ...data.inputs } : {};
    const waitEvents: Record<string, unknown> = isRecord(inputs.waitEvents) ? { ...inputs.waitEvents } : {};
    waitEvents[String(row.node_id)] = signalPayload;
    inputs.waitEvents = waitEvents;
    const event = isRecord(data.event) ? data.event : {};
    const resolveGraph = async (ref: string) => {
      const [id, ver] = ref.split('@');
      if (!id) return null;
      const sub = await store.get(id, tenant, ver ? Number.parseInt(ver, 10) : null);
      return sub ? parseGraphDefinition(sub as never) : null;
    };
    const res = await executeGraph(parsed, { inputs, event, resolveGraph, memoryStore: new PgRuntimeMemoryStore(pool, tenant) });
    const nowIso = new Date().toISOString();
    await pool.query(
      `UPDATE runs SET status=$3, outputs=$4::jsonb, trace=$5::jsonb, error=$6, suspended_at=NULL, finished_at=$7 WHERE id=$1 AND tenant_id=$2`,
      [String(row.run_id), tenant, res.status, JSON.stringify(res.outputs), JSON.stringify(res.trace), res.error, res.status === 'suspended' ? null : nowIso],
    );
    await pool.query(
      `UPDATE interruptions SET resumed_at = CURRENT_TIMESTAMP, resumed_by = 'wait-signal' WHERE tenant_id=$1 AND resume_token=$2`,
      [tenant, token],
    );
    if (res.status === 'suspended' && res.suspended) {
      try {
        await pool.query(
          `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
          [res.suspended.resumeToken, tenant, String(row.run_id), res.suspended.nodeId, res.suspended.kind,
            JSON.stringify({ graphId, graphVersion, inputs, event, waitType: res.suspended.waitType ?? '', eventKey: res.suspended.eventKey ?? '',
              waitTimeoutSeconds: res.suspended.timeoutSecondsWait ?? null }), nowIso],
        );
      } catch { /* ignore */ }
    }
    return { token, released: true, runId: String(row.run_id), status: res.status };
  };
  app.get('/api/waits', { schema: { operationId: 'wait_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query(
      `SELECT resume_token, node_id, kind, payload, created_at FROM interruptions
       WHERE tenant_id=$1 AND resumed_at IS NULL AND kind LIKE 'wait%' ORDER BY created_at DESC`, [tenant],
    );
    const items = result.rows.map((row: Record<string, unknown>) => {
      const raw = row.payload;
      let data: Record<string, unknown> = {};
      try { data = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : (isRecord(raw) ? raw : {}); } catch { data = {}; }
      const timeout = data.waitTimeoutSeconds === null || data.waitTimeoutSeconds === undefined ? null : Number(data.waitTimeoutSeconds);
      const createdMs = row.created_at ? Date.parse(String(row.created_at)) : NaN;
      const deadlineAt = timeout !== null && Number.isFinite(createdMs) && Number.isFinite(timeout)
        ? new Date(createdMs + timeout * 1000).toISOString() : null;
      return { token: row.resume_token, eventKey: String(data.eventKey ?? ''), nodeId: row.node_id,
        graphId: String(data.graphId ?? ''), timeoutSeconds: timeout, deadlineAt };
    });
    return { items };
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
    const pending = await pool.query(
      `SELECT resume_token, payload FROM interruptions
       WHERE tenant_id=$1 AND resumed_at IS NULL AND kind LIKE 'wait%' ORDER BY created_at`, [tenant],
    );
    const matched: string[] = [];
    for (const row of pending.rows as Array<Record<string, unknown>>) {
      const raw = row.payload;
      let data: Record<string, unknown> = {};
      try { data = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : (isRecord(raw) ? raw : {}); } catch { data = {}; }
      if (data.eventKey === rawKey) matched.push(String(row.resume_token));
    }
    let released = 0;
    for (const token of matched) {
      try { await resumeWaitToken(tenant, token, rawPayload); released += 1; }
      catch { /* 单个等待恢复失败不阻断其余 */ }
    }
    if (released === 0) {
      const key = `${tenant}:${rawKey}`;
      const queue = queuedSignals.get(key) ?? [];
      if (queue.length >= 4) queue.shift();
      queue.push(rawPayload);
      queuedSignals.set(key, queue);
      return { released: 0, queued: true };
    }
    return { released, queued: false };
  });

  app.post('/api/waits/:token/signal', { schema: { operationId: 'wait_signal_token' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    const body = isRecord(request.body) ? request.body : {};
    const rawPayload = body.payload === undefined || body.payload === null ? {} : body.payload;
    if (!isRecord(rawPayload)) throw new ApiError(422, { code: 'WAIT_EVENT_PAYLOAD_NOT_OBJECT', message: 'payload 必须是 JSON 对象' });
    const resumed = await resumeWaitToken(tenant, token, rawPayload);
    return { token: resumed.token, released: true };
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
    const { tenant } = await deps.resolveActor(request, 'read');
    return { items: debugBroker.listPending(tenant) };
  });

  app.post('/api/debug/:token/resume', { schema: { operationId: 'debug_resume' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { token } = request.params as { token: string };
    const body = isRecord(request.body) ? request.body : {};
    const action = body.action;
    if (action !== 'step' && action !== 'continue' && action !== 'stop') {
      throw new ApiError(422, 'action 必须是 step/continue/stop 之一');
    }
    let globals: Record<string, unknown> | undefined;
    if (body.globals !== undefined && body.globals !== null) {
      if (!isRecord(body.globals)) throw new ApiError(422, 'globals 必须为对象（仅支持 global 作用域顶层键）');
      globals = body.globals;
    }
    const result = debugBroker.resume(tenant, token, action, globals);
    if (result.status === 'not_found') throw new ApiError(404, `调试暂停不存在或已恢复：${token}`);
    if (result.status === 'already') throw new ApiError(409, '该调试暂停已恢复，重复提交不生效');
    if (result.status === 'invalid_globals') throw new ApiError(422, result.message ?? 'globals 非法');
    return { token, action };
  });
}
