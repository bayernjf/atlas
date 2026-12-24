import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition, type RuntimeGraph } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';

interface Caller { callerId: string; tenantId: string | null; source: string }

const INTERACTIVE = new Set(['human_approval', 'wait']);

function authenticate(request: FastifyRequest): Caller | null {
  const header = String(request.headers.authorization ?? '');
  const tokensRaw = (process.env.ATLAS_A2A_TASK_TOKENS ?? '').trim();
  if (tokensRaw) {
    for (const item of tokensRaw.split(',')) {
      const parts = item.trim().split(':');
      if (parts.length < 3) continue;
      const caller = parts[0]!; const tenant = parts[1]!; const token = parts.slice(2).join(':');
      if (caller && tenant && token && header === `Bearer ${token}`) return { callerId: caller, tenantId: tenant, source: 'token-map' };
    }
    return null;
  }
  const legacy = (process.env.ATLAS_A2A_TASK_TOKEN ?? '').trim();
  if (legacy) return header === `Bearer ${legacy}` ? { callerId: 'legacy', tenantId: null, source: 'legacy-token' } : null;
  const profile = (process.env.ATLAS_ENV_PROFILE ?? process.env.NODE_ENV ?? '').toLowerCase();
  if (profile === 'prod' || profile === 'production') return null;
  return { callerId: 'local-dev', tenantId: null, source: 'insecure-dev' };
}

const errorResp = (id: unknown, code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) },
});

function parseSkillAndParams(message: Record<string, unknown>): { skill: string; params: Record<string, unknown> } {
  const parts = Array.isArray(message.parts) ? message.parts as Array<Record<string, unknown>> : [];
  let data: Record<string, unknown> | null = null;
  for (const part of parts) {
    if (part && part.kind === 'data' && part.data && typeof part.data === 'object' && !Array.isArray(part.data)) {
      data = part.data as Record<string, unknown>; break;
    }
  }
  if (data) {
    const skill = data.skill;
    if (typeof skill === 'string' && skill) {
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(data)) if (k !== 'skill') params[k] = v;
      return { skill, params };
    }
  }
  for (const part of parts) {
    if (part && part.kind === 'text' && typeof part.text === 'string' && part.text.trim()) {
      return { skill: part.text.trim().split(/\s+/)[0]!, params: {} };
    }
  }
  throw new Error('no skill found in message; include a data part with a skill field or a text part');
}

function snapshot(task: Record<string, unknown>): Record<string, unknown> {
  const { _internal, ...rest } = task;
  void _internal;
  return rest;
}

async function loadTask(pool: Pool, id: string): Promise<Record<string, unknown> | null> {
  const res = await pool.query('SELECT task FROM a2a_tasks WHERE task_id=$1', [id]);
  if (!res.rows[0]) return null;
  const raw = res.rows[0].task;
  return typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : raw as Record<string, unknown>;
}

async function persistTask(pool: Pool, task: Record<string, unknown>, tenantId: string): Promise<void> {
  const state = (task.status as Record<string, unknown> | undefined)?.state ?? 'submitted';
  const expiresAt = Number(task._expiresAt ?? Date.now() / 1000 + 3600);
  await pool.query(
    `INSERT INTO a2a_tasks (task_id, tenant_id, state, expires_at, task, updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,CURRENT_TIMESTAMP)
     ON CONFLICT (task_id) DO UPDATE SET state=$3, task=$5::jsonb, updated_at=CURRENT_TIMESTAMP`,
    [String(task.id), tenantId, String(state), expiresAt, JSON.stringify(snapshot(task))],
  ).catch(() => undefined);
}

function assertNonInteractive(graph: RuntimeGraph, depth = 0): void {
  if (depth > 3) throw new Error('subgraph nesting exceeds A2A v1 limit');
  for (const node of graph.nodes) {
    if (INTERACTIVE.has(node.type)) {
      const err = new Error(`A2A v1 runs non-interactive graphs only; node '${node.id}' is '${node.type}'`) as Error & { code?: string };
      err.code = 'INTERACTIVE_GRAPH_UNSUPPORTED'; throw err;
    }
  }
}

export function registerA2ATasksRoute(app: FastifyInstance, pool: Pool): void {
  app.post('/api/a2a/tasks', { schema: { operationId: 'a2a_tasks' } }, async (request) => {
    const caller = authenticate(request);
    if (!caller) {
      return { statusCode: 401, body: errorResp(null, -32000, 'unauthorized') };
    }
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return errorResp(null, -32600, 'Invalid Request');
    const payload = body as Record<string, unknown>;
    const id = payload.id ?? null;
    const method = payload.method;
    if (!['tasks/send', 'tasks/sendSubscribe', 'tasks/get', 'tasks/cancel'].includes(String(method))) {
      return errorResp(id, -32601, 'Method not found');
    }
    const params = payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
      ? payload.params as Record<string, unknown> : {};
    if (method === 'tasks/get') {
      const taskId = params.id;
      const task = typeof taskId === 'string' ? await loadTask(pool, taskId) : null;
      if (!task) return errorResp(id, -32001, 'Task not found');
      return { jsonrpc: '2.0', id, result: snapshot(task) };
    }
    if (method === 'tasks/cancel') {
      const taskId = params.id;
      const task = typeof taskId === 'string' ? await loadTask(pool, taskId) : null;
      if (!task) return errorResp(id, -32001, 'Task not found');
      const state = String((task.status as Record<string, unknown> | undefined)?.state ?? '');
      if (['completed', 'failed', 'canceled'].includes(state)) return errorResp(id, -32002, 'Task not cancelable');
      task.status = { state: 'canceled', timestamp: new Date().toISOString() };
      await persistTask(pool, task, String(task._tenantId ?? caller.tenantId ?? ''));
      return { jsonrpc: '2.0', id, result: snapshot(task) };
    }
    const message = params.message;
    if (!message || typeof message !== 'object' || Array.isArray(message) || (message as Record<string, unknown>).role !== 'user' || !Array.isArray((message as Record<string, unknown>).parts)) {
      return errorResp(id, -32602, 'params.message must be a user message with parts');
    }
    let skill = ''; let skillParams: Record<string, unknown> = {};
    try { ({ skill, params: skillParams } = parseSkillAndParams(message as Record<string, unknown>)); }
    catch (error) { return errorResp(id, -32602, error instanceof Error ? error.message : String(error)); }

    const now = Date.now() / 1000;
    const taskId = randomUUID();
    const tenantId = String(skillParams.tenant_id ?? caller.tenantId ?? '');
    const task: Record<string, unknown> = {
      kind: 'task', id: taskId, status: { state: 'submitted', timestamp: new Date().toISOString() },
      artifacts: [], metadata: null, _tenantId: tenantId, _expiresAt: now + 3600,
    };
    await persistTask(pool, task, tenantId);
    const finalize = async (ok: boolean, artifact: Record<string, unknown>, errorText?: string) => {
      task.artifacts = [artifact];
      task.status = { state: ok ? 'completed' : 'failed', timestamp: new Date().toISOString() };
      if (errorText) task.errorNote = errorText;
      await persistTask(pool, task, tenantId);
      return { jsonrpc: '2.0', id, result: snapshot(task) };
    };
    if (skill !== 'run-graph') {
      return finalize(true, {
        artifactId: randomUUID(), name: `${skill}-plan`,
        parts: [
          { kind: 'data', data: { mode: 'plan', skill, params: skillParams, tenantId } },
          { kind: 'text', text: `A2A plan for skill ${skill}` },
        ],
      });
    }
    if (!caller.tenantId || !tenantId) {
      return finalize(false, {
        artifactId: randomUUID(), name: 'run-graph-failed',
        parts: [{ kind: 'data', data: { mode: 'run', skill, params: skillParams, tenantId, status: 'failed', errorCode: 'TENANT_REQUIRED', error: 'run-graph requires a tenant-bound token' } }],
      });
    }
    const graphId = typeof skillParams.graph_id === 'string' ? skillParams.graph_id : '';
    if (!graphId) return finalize(false, { artifactId: randomUUID(), name: 'run-graph-failed', parts: [{ kind: 'data', data: { mode: 'run', skill, status: 'failed', errorCode: 'INVALID_PARAMS', error: 'graph_id is required' } }] });
    const releaseRaw = skillParams.release_version;
    const releaseVersion = releaseRaw === undefined || releaseRaw === null ? null : Number(releaseRaw);
    const store = new PgGraphStore(pool);
    const raw = await store.get(graphId, tenantId, releaseVersion);
    if (!raw) {
      return finalize(false, { artifactId: randomUUID(), name: 'run-graph-failed', parts: [{ kind: 'data', data: { mode: 'run', skill, tenantId, graphId, status: 'failed', errorCode: 'GRAPH_NOT_FOUND', error: `graph not found in tenant=${tenantId}: ${graphId}` } }] });
    }
    let parsed: RuntimeGraph;
    try {
      parsed = parseGraphDefinition(raw as never);
      assertNonInteractive(parsed);
    } catch (error) {
      const code = (error as Error & { code?: string }).code ?? 'GRAPH_INVALID';
      return finalize(false, { artifactId: randomUUID(), name: 'run-graph-failed', parts: [{ kind: 'data', data: { mode: 'run', skill, tenantId, graphId, status: 'failed', errorCode: code, error: error instanceof Error ? error.message : String(error) } }] });
    }
    const inputs = skillParams.inputs && typeof skillParams.inputs === 'object' && !Array.isArray(skillParams.inputs)
      ? skillParams.inputs as Record<string, unknown> : {};
    const runId = `a2a-${randomUUID().replace(/-/g, '')}`;
    const startedAt = new Date().toISOString();
    const resolveGraph = async (ref: string): Promise<RuntimeGraph | null> => {
      const [refId, ver] = ref.split('@');
      if (!refId) return null;
      const sub = await store.get(refId, tenantId, ver ? Number.parseInt(ver, 10) : null);
      return sub ? parseGraphDefinition(sub as never) : null;
    };
    const res = await executeGraph(parsed, { inputs, event: inputs.event && typeof inputs.event === 'object' ? inputs.event as Record<string, unknown> : {}, resolveGraph, memoryStore: new PgRuntimeMemoryStore(pool, tenantId) });
    const traceId = `trace-${randomUUID()}`;
    try {
      await pool.query(
        `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, suspended_at, finished_at, error, kind, node_id, deadline_at, resume_token, outputs, trace)
         VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,NULL,NULL,NULL,NULL,$8::jsonb,$9::jsonb)`,
        [runId, tenantId, graphId, res.status === 'failed' ? 'failed' : res.status, startedAt, new Date().toISOString(), res.error,
          JSON.stringify(res.outputs), JSON.stringify(res.trace)],
      );
    } catch { /* 运行台账写入失败不影响结果 */ }
    const ok = res.status === 'completed';
    return finalize(ok, {
      artifactId: randomUUID(), name: 'run-graph-run',
      parts: [
        { kind: 'data', data: { mode: 'run', skill, params: skillParams, tenantId, graphId, runId, taskId, traceId,
          agentId: String(skillParams.agent_id ?? ''), status: res.status, outputs: res.outputs, trace: res.trace, error: res.error } },
        { kind: 'text', text: `A2A real run ${runId} on graph ${graphId}: status=${res.status}, nodes=${res.trace.length}.` },
      ],
    }, res.error ?? undefined);
  });
}
