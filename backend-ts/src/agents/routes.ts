import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface AgentRecord {
  id: string;
  name: string;
  enabled: boolean;
  skills: string[];
  adapter_ids: string[];
  coordinator: unknown;
  createdAt: string;
  updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value === null || value === undefined ? fallback : value;
}

function rowToAgent(row: Record<string, unknown>): AgentRecord {
  const skills = parseJson(row.skills, []);
  const adapters = parseJson(row.adapter_ids, []);
  const coordinator = parseJson(row.coordinator, null);
  return {
    id: String(row.id),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    skills: Array.isArray(skills) ? skills.map(String) : [],
    adapter_ids: Array.isArray(adapters) ? adapters.map(String) : [],
    coordinator: coordinator && typeof coordinator === 'object' && Object.keys(coordinator as object).length > 0
      ? coordinator : (coordinator === null ? null : coordinator),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function nowIso(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

async function getAgent(pool: Pool, tenant: string, agentId: string): Promise<AgentRecord | null> {
  const result = await pool.query(
    `SELECT id, tenant_id, name, enabled, skills, adapter_ids, coordinator, created_at, updated_at
     FROM agents WHERE tenant_id = $1 AND id = $2`,
    [tenant, agentId],
  );
  return result.rows[0] ? rowToAgent(result.rows[0]) : null;
}

async function putAgent(
  pool: Pool,
  tenant: string,
  agent: { id: string; name: string; enabled: boolean; skills: string[]; adapter_ids: string[]; coordinator: unknown },
): Promise<AgentRecord> {
  const now = nowIso();
  const existing = await pool.query(
    `SELECT created_at FROM agents WHERE tenant_id = $1 AND id = $2`, [tenant, agent.id],
  );
  const created = existing.rows[0]?.created_at ? String(existing.rows[0].created_at) : now;
  const coordinator = agent.coordinator ?? {};
  await pool.query(
    `INSERT INTO agents (id, tenant_id, name, enabled, skills, adapter_ids, coordinator, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9)
     ON CONFLICT (tenant_id, id) DO UPDATE SET name = EXCLUDED.name, enabled = EXCLUDED.enabled,
       skills = EXCLUDED.skills, adapter_ids = EXCLUDED.adapter_ids, coordinator = EXCLUDED.coordinator,
       updated_at = EXCLUDED.updated_at`,
    [
      agent.id, tenant, agent.name, agent.enabled, JSON.stringify(agent.skills),
      JSON.stringify(agent.adapter_ids), JSON.stringify(coordinator), created, now,
    ],
  );
  return (await getAgent(pool, tenant, agent.id))!;
}

export function registerAgentRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/agents', { schema: { operationId: 'list_agents' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query(
      `SELECT id, tenant_id, name, enabled, skills, adapter_ids, coordinator, created_at, updated_at
       FROM agents WHERE tenant_id = $1 ORDER BY created_at`,
      [tenant],
    );
    return { items: result.rows.map(rowToAgent) };
  });

  app.post('/api/agents', { schema: { operationId: 'create_agent' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    if (!isRecord(request.body)) throw new ApiError(422, 'agent name 必填');
    const body = request.body;
    const name = body.name;
    if (typeof name !== 'string' || !name.trim()) throw new ApiError(422, 'agent name 必填');
    const id = typeof body.id === 'string' && body.id ? body.id : randomUUID().replace(/-/g, '');
    const skills = Array.isArray(body.skills) ? body.skills.map(String) : [];
    const adapterIds = Array.isArray(body.adapter_ids) ? body.adapter_ids.map(String) : [];
    return putAgent(pool, tenant, {
      id, name: name.trim(), enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      skills, adapter_ids: adapterIds, coordinator: body.coordinator ?? null,
    });
  });

  app.put('/api/agents/:agent_id', { schema: { operationId: 'update_agent' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { agent_id: agentId } = request.params as { agent_id: string };
    const current = await getAgent(pool, tenant, agentId);
    if (!current) throw new ApiError(404, 'agent 不存在');
    const body = isRecord(request.body) ? request.body : {};
    const updated = {
      id: current.id,
      name: 'name' in body && typeof body.name === 'string' ? body.name.trim() : current.name,
      enabled: 'enabled' in body ? Boolean(body.enabled) : current.enabled,
      skills: 'skills' in body ? (Array.isArray(body.skills) ? body.skills.map(String) : []) : current.skills,
      adapter_ids: 'adapter_ids' in body
        ? (Array.isArray(body.adapter_ids) ? body.adapter_ids.map(String) : []) : current.adapter_ids,
      coordinator: 'coordinator' in body ? body.coordinator : current.coordinator,
    };
    return putAgent(pool, tenant, updated);
  });

  app.delete('/api/agents/:agent_id', { schema: { operationId: 'delete_agent' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { agent_id: agentId } = request.params as { agent_id: string };
    const result = await pool.query(
      `DELETE FROM agents WHERE tenant_id = $1 AND id = $2`, [tenant, agentId],
    );
    return { deleted: (result.rowCount ?? 0) > 0 };
  });

  app.get('/api/agents/:agent_id/runs', { schema: { operationId: 'get_agent_runs' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { agent_id: agentId } = request.params as { agent_id: string };
    const agent = await getAgent(pool, tenant, agentId);
    if (!agent) throw new ApiError(404, 'agent 不存在');
    const runsResult = await pool.query(
      `SELECT id, graph_id, status, started_at, suspended_at, kind, node_id, deadline_at, resume_token,
              cycle_seq, cycle_group_id, agent_id, resolved_version
       FROM runs WHERE tenant_id = $1 AND agent_id = $2 ORDER BY started_at DESC LIMIT 1000`,
      [tenant, agentId],
    );
    const runs = runsResult.rows.map((row) => ({
      runId: String(row.id), graphId: String(row.graph_id), status: String(row.status),
      startedAt: row.started_at ?? null, suspendedAt: row.suspended_at ?? null,
      kind: row.kind ?? null, nodeId: row.node_id ?? null,
      deadlineAt: row.deadline_at ?? null, resumeToken: row.resume_token ?? null,
      cycleSeq: Number(row.cycle_seq ?? 0), cycleGroupId: String(row.cycle_group_id ?? ''),
      agentId: String(row.agent_id ?? ''), resolvedVersion: row.resolved_version === null || row.resolved_version === undefined ? null : Number(row.resolved_version),
    }));
    const runIds = new Set(runs.map((run) => run.runId));
    const usageResult = await pool.query(
      `SELECT run_id, prompt_tokens, completion_tokens, total_tokens
       FROM llm_usage WHERE tenant_id = $1 ORDER BY ts DESC LIMIT 200`,
      [tenant],
    );
    const usage = usageResult.rows.filter((row) => runIds.has(String(row.run_id)));
    const tokenSummary = {
      calls: usage.length,
      promptTokens: usage.reduce((sum, row) => sum + Number(row.prompt_tokens ?? 0), 0),
      completionTokens: usage.reduce((sum, row) => sum + Number(row.completion_tokens ?? 0), 0),
      totalTokens: usage.reduce((sum, row) => sum + Number(row.total_tokens ?? 0), 0),
    };
    return { agent, items: runs, tokenSummary };
  });
}
