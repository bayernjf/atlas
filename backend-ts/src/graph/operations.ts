import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { ApiError } from '../errors.js';
import { PgGraphStore } from './store.js';
import { splitGraphRef } from './upgrades.js';
import { executeGraph, parseGraphDefinition, type RuntimeGraph } from './runtime.js';
import { PgRuntimeMemoryStore } from './state-memory.js';
import { buildReplayPresets } from '../recordings/promote.js';

export async function runReleaseGate(pool: Pool, tenant: string, graphId: string, trigger: string, draftOverride?: Record<string, unknown> | null): Promise<Record<string, unknown> | null> {
  const store = new PgGraphStore(pool);
  const draft = draftOverride ?? await store.get(graphId, tenant);
  if (draft === null) {
    if (trigger === 'publish-gate') return null;
    throw new ApiError(404, `Graph 不存在或无待发布草稿：${graphId}`);
  }
  const cases = await pool.query(
    `SELECT id, graph, inputs, steps, status, subgraphs FROM recordings WHERE tenant_id=$1 AND graph_id=$2 ORDER BY created_at`, [tenant, graphId]);
  const caseResults: Array<Record<string, unknown>> = [];
  let failed = 0; let passed = 0; let skipped = 0;
  for (const row of cases.rows as Array<Record<string, unknown>>) {
    const steps = Array.isArray(row.steps) ? row.steps as Array<Record<string, unknown>> : [];
    if (steps.length === 0) { skipped += 1; continue; }
    let ok = false; let note = '';
    try {
      const rawGraph = typeof row.graph === 'string' ? JSON.parse(row.graph) : row.graph;
      const parsed = parseGraphDefinition((rawGraph && typeof rawGraph === 'object' ? rawGraph : draft) as never);
      const rawInputs = typeof row.inputs === 'string' ? JSON.parse(row.inputs) : row.inputs;
      const inputs: Record<string, unknown> = rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
        ? { ...(rawInputs as Record<string, unknown>) } : {};
      const presets = buildReplayPresets(parsed, steps);
      inputs.approvals = { ...presets.approvals, ...(inputs.approvals && typeof inputs.approvals === 'object' ? inputs.approvals as Record<string, unknown> : {}) };
      inputs.waitEvents = { ...presets.waitEvents, ...(inputs.waitEvents && typeof inputs.waitEvents === 'object' ? inputs.waitEvents as Record<string, unknown> : {}) };
      const rawSubs = typeof row.subgraphs === 'string' ? JSON.parse(row.subgraphs) : row.subgraphs;
      const subs = rawSubs && typeof rawSubs === 'object' ? rawSubs as Record<string, unknown> : {};
      const resolveGraph = async (ref: string): Promise<RuntimeGraph | null> => {
        const sub = subs[ref] ?? subs[ref.split('@')[0] ?? ''];
        if (!sub || typeof sub !== 'object') return null;
        return parseGraphDefinition(sub as never);
      };
      const res = await executeGraph(parsed, { inputs, event: inputs.event && typeof inputs.event === 'object' ? inputs.event as Record<string, unknown> : {}, resolveGraph, memoryStore: new PgRuntimeMemoryStore(pool, tenant) });
      ok = res.status === 'completed' && steps.every((step) => {
        const nodeId = String(step.node_id ?? '');
        return JSON.stringify(res.outputs[nodeId]) === JSON.stringify(step.output);
      });
      if (!ok) note = res.status === 'completed' ? '节点产出与录制不一致' : `回放未完成：${res.error ?? res.status}`;
    } catch (error) { note = `回放异常：${error instanceof Error ? error.message : String(error)}`; ok = false; }
    if (ok) passed += 1; else failed += 1;
    caseResults.push({ caseId: row.id, status: ok ? 'passed' : 'failed', note });
  }
  const report = {
    id: `rr-${randomUUID()}`, graph_id: graphId, trigger, blocked: failed > 0,
    summary: { total: cases.rows.length, passed, failed, skipped }, cases: caseResults,
    created_at: new Date().toISOString(),
  };
  try {
    await pool.query(`INSERT INTO release_reports (id, tenant_id, graph_id, trigger, report, created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [report.id, tenant, graphId, trigger, JSON.stringify(report), report.created_at]);
  } catch { /* 可选持久化 */ }
  return report;
}

export async function publishGraphDraft(pool: Pool, tenant: string, graphId: string): Promise<number> {
  const store = new PgGraphStore(pool);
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
    return publishOne(id, graph);
  };
  return pin(graphId, new Set());
}
