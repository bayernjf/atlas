import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition, type RuntimeGraph } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { publishGraphDraft, runReleaseGate } from '../graph/operations.js';
import { PgRoutingStore } from '../routing/pg_store.js';

export const AUTO_SCOPES = ['graph_variable', 'node_config'] as const;
type AutoScope = typeof AUTO_SCOPES[number];

const WHITELIST: Record<string, { scope: string; min: number; max: number }> = {
  approval_limit: { scope: 'graph_variable', min: 0, max: 1_000_000 },
  'node.confidenceThreshold': { scope: 'node_config', min: 0, max: 1 },
  'monitor.failure_rate.rate': { scope: 'monitor_rule', min: 0, max: 1 },
  'gate.run_error_rate': { scope: 'gate_config', min: 0, max: 1 },
};

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nowIso = (): string => new Date().toISOString();
const normalized = (raw: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'releaseVersion')));

interface Stage { stage: string; at: string; ok: boolean; note: string }

function presetAll(graph: RuntimeGraph): { approvals: Record<string, string>; waitEvents: Record<string, unknown> } {
  const approvals: Record<string, string> = {}; const waitEvents: Record<string, unknown> = {};
  for (const node of graph.nodes) {
    if (node.type === 'human_approval') approvals[node.id] = 'approved';
    if (node.type === 'wait') waitEvents[node.id] = {};
  }
  return { approvals, waitEvents };
}

export async function runAutoapply(pool: Pool, tenant: string, candidate: Record<string, unknown>, enabledScopes: Set<string>): Promise<Record<string, unknown>> {
  const runId = `aa-${randomUUID().slice(0, 12)}`;
  const createdAt = nowIso();
  const graphId = String(candidate.graph_id ?? '');
  const baseVersion = Number(candidate.base_version ?? 0);
  const stages: Stage[] = [{ stage: 'start', at: createdAt, ok: true, note: `候选 ${String(candidate.id)} 自动生效启动` }];
  const run: Record<string, unknown> = {
    run_id: runId, candidate_id: String(candidate.id), graph_id: graphId, base_version: baseVersion,
    enabled_scopes: [...enabledScopes].sort(), patch: null, shadow: null, gate: null,
    publish_version: null, rollout_status: null, status: 'pending', reason: null, stages,
    created_at: createdAt, updated_at: createdAt,
  };
  const persist = async (): Promise<void> => {
    run.updated_at = nowIso(); run.stages = stages;
    await pool.query(
      `INSERT INTO autoapply_runs (tenant_id, run_id, candidate_id, graph_id, base_version, enabled_scopes, patch, shadow, gate,
         publish_version, rollout_status, status, reason, stages, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14::jsonb,$15,$16)
       ON CONFLICT (tenant_id, run_id) DO UPDATE SET patch=$7::jsonb, shadow=$8::jsonb, gate=$9::jsonb,
         publish_version=$10, rollout_status=$11, status=$12, reason=$13, stages=$14::jsonb, updated_at=$16`,
      [tenant, runId, String(candidate.id), graphId, baseVersion, JSON.stringify(run.enabled_scopes),
        JSON.stringify(run.patch), JSON.stringify(run.shadow), JSON.stringify(run.gate),
        run.publish_version, run.rollout_status, run.status, run.reason, JSON.stringify(stages), createdAt, String(run.updated_at)],
    );
  };
  const fail = async (reason: string): Promise<Record<string, unknown>> => {
    run.status = 'failed'; run.reason = reason;
    stages.push({ stage: 'abort', at: nowIso(), ok: false, note: reason });
    await persist();
    return run;
  };
  await persist();

  const changes = Array.isArray(candidate.changes) ? candidate.changes.filter(isRec) : [];
  const autoScopes = new Set<string>();
  for (const change of changes) {
    const spec = WHITELIST[String(change.param_key ?? '')];
    if (spec && (AUTO_SCOPES as readonly string[]).includes(spec.scope)) autoScopes.add(spec.scope);
  }
  if (autoScopes.size === 0) return fail('候选无可自动类别的变更（图内参数类为空，全跳过不自动）');
  const missing = [...autoScopes].filter((scope) => !enabledScopes.has(scope)).sort();
  if (missing.length) return fail(`候选含未开启类别的自动变更（${JSON.stringify(missing)}），类别开关未开（fail-closed）`);

  const store = new PgGraphStore(pool);
  const latest = await store.get(graphId, tenant);
  if (!latest) return fail('无 latest 草稿（图不存在或从未保存）');
  const snapshot = await store.get(graphId, tenant, baseVersion);
  if (!snapshot) return fail(`草稿与候选基线不一致（发布版本 ${baseVersion} 不存在，无法确认基线），需人工处理`);
  if (normalized(snapshot) !== normalized(latest)) {
    return fail(`草稿与候选基线不一致（latest 草稿 ≠ 发布版本 ${baseVersion}，草稿被人工改过），需人工处理`);
  }
  const newDraft = structuredClone(latest) as Record<string, unknown>;
  const diff: Array<Record<string, unknown>> = [];
  for (const change of changes) {
    const paramKey = String(change.param_key ?? '');
    const spec = WHITELIST[paramKey];
    if (!spec) return fail(`参数 ${paramKey} 不在可调白名单内（fail-closed）`);
    const toValue = change.to;
    if (typeof toValue === 'boolean' || typeof toValue !== 'number' || toValue < spec.min || toValue > spec.max) {
      return fail(`参数 ${paramKey} 的建议值越界（允许区间 ${spec.min}–${spec.max}）`);
    }
    if (spec.scope === 'monitor_rule' || spec.scope === 'gate_config' || !(AUTO_SCOPES as readonly string[]).includes(spec.scope)) {
      diff.push({ param_key: paramKey, from: change.from ?? null, to: toValue, node_id: change.node_id ?? null,
        path: `<${spec.scope}>`, skipped: true, reason: 'v1 不自动（BP-D1：monitor_rule/gate_config 本批不自动，落点在草稿外）' });
      continue;
    }
    if (spec.scope === 'graph_variable') {
      const variables = Array.isArray(newDraft.variables) ? newDraft.variables as Array<Record<string, unknown>> : null;
      if (!variables) return fail(`草稿 variables 段缺失或形状异常：${paramKey}`);
      const idx = variables.findIndex((v) => v && v.name === paramKey);
      if (idx < 0) return fail(`图变量未命中：${paramKey}（不在草稿 variables 中）`);
      const fromValue = variables[idx]!.value;
      variables[idx]!.value = toValue;
      diff.push({ param_key: paramKey, from: fromValue ?? null, to: toValue, node_id: null, path: `variables[${idx}].value`, skipped: false });
    } else {
      const nodes = Array.isArray(newDraft.nodes) ? newDraft.nodes as Array<Record<string, unknown>> : null;
      if (!nodes) return fail(`草稿 nodes 段缺失或形状异常：${paramKey}`);
      const nodeId = typeof change.node_id === 'string' ? change.node_id : '';
      if (!nodeId) return fail(`节点级变更缺少 node_id 定位（${paramKey}），不自动猜节点`);
      const idx = nodes.findIndex((n) => n && n.id === nodeId);
      if (idx < 0) return fail(`节点未命中：${nodeId}（不在草稿 nodes 中）`);
      const node = nodes[idx]!;
      if (node.type !== 'ai_decision') return fail(`节点 ${nodeId} 非 ai_decision 类型，拒绝自动改其 config`);
      const config = isRec(node.config) ? node.config : (node.config = {}, node.config as Record<string, unknown>);
      const fromValue = config.confidenceThreshold;
      config.confidenceThreshold = toValue;
      diff.push({ param_key: paramKey, from: fromValue ?? null, to: toValue, node_id: nodeId, path: `nodes[${idx}].config.confidenceThreshold`, skipped: false });
    }
  }
  run.patch = { diff };
  stages.push({ stage: 'patch', at: nowIso(), ok: true, note: `diff ${diff.length} 条` });
  await persist();

  let parsed: RuntimeGraph;
  try { parsed = parseGraphDefinition(newDraft as never); }
  catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    run.shadow = { status: 'error', error: msg, trace_id: `trace-${randomUUID()}`, decisions: [], intent_count: 0 };
    return fail(`影子必跑未通过：${msg}`);
  }
  const presets = presetAll(parsed);
  const inputs: Record<string, unknown> = {};
  if (Object.keys(presets.approvals).length) inputs.approvals = presets.approvals;
  if (Object.keys(presets.waitEvents).length) inputs.waitEvents = presets.waitEvents;
  const decisions: Array<Record<string, unknown>> = []; let shadowError: string | null = null;
  const traceId = `trace-${randomUUID()}`;
  try {
    const res = await executeGraph(parsed, { inputs, shadow: true, event: {}, memoryStore: new PgRuntimeMemoryStore(pool, tenant),
      emit: (evt) => {
        if (evt.type === 'node_end' && evt.node_type === 'ai_decision' && isRec(evt.output) && isRec(evt.output.decision)) {
          decisions.push({ nodeId: String(evt.node_id ?? ''), ...evt.output.decision });
        }
      } });
    if (res.status === 'failed') shadowError = res.error ?? '影子运行失败';
  } catch (error) { shadowError = error instanceof Error ? error.message : String(error); }
  run.shadow = { status: shadowError ? 'error' : 'completed', error: shadowError, trace_id: traceId, decisions, intent_count: 0 };
  if (shadowError) return fail(`影子必跑未通过：${shadowError}`);
  stages.push({ stage: 'shadow', at: nowIso(), ok: true, note: '影子运行完成（无异常）' });
  await persist();

  const gate = await runReleaseGate(pool, tenant, graphId, 'autoapply-gate', newDraft);
  if (!gate) return fail('黄金回放未找到草稿');
  const summary = isRec(gate.summary) ? gate.summary : {};
  const gateBlocked = gate.blocked === true;
  run.gate = { total: Number(summary.total ?? 0), passed: Number(summary.passed ?? 0), failed: Number(summary.failed ?? 0), skipped: Number(summary.skipped ?? 0), blocked: gateBlocked };
  if (gateBlocked) return fail(`黄金回放未通过（${Number(summary.failed ?? 0)}/${Number(summary.total ?? 0)} 例不匹配），已拦截发布`);
  stages.push({ stage: 'gate', at: nowIso(), ok: true,
    note: `黄金回放 ${Number(summary.passed ?? 0)}/${Number(summary.total ?? 0)} 通过` + (Number(summary.skipped ?? 0) ? '（无录制用例，skipped 不阻塞）' : '') });
  await persist();

  try {
    await pool.query(`UPDATE graphs SET definition=$3::jsonb, node_count=$4, updated_at=$5 WHERE id=$1 AND tenant_id=$2`,
      [graphId, tenant, JSON.stringify(newDraft), Array.isArray(newDraft.nodes) ? newDraft.nodes.length : 0, nowIso()]);
  } catch (error) { return fail(`自动写回草稿失败：${error instanceof Error ? error.message : String(error)}`); }
  let version: number;
  try { version = await publishGraphDraft(pool, tenant, graphId); }
  catch (error) { return fail(`自动发布失败：${error instanceof Error ? error.message : String(error)}`); }
  run.publish_version = version;
  stages.push({ stage: 'publish', at: nowIso(), ok: true, note: `发布为版本 ${version}` });
  await persist();

  try {
    const routing = new PgRoutingStore(pool);
    const versions = await store.listVersions(graphId, tenant);
    const state = await routing.start(graphId, tenant, versions);
    run.rollout_status = state.status;
    stages.push({ stage: 'canary', at: nowIso(), ok: true, note: `灰度已启动（${state.status}）` });
  } catch (error) {
    run.rollout_status = 'idle';
    stages.push({ stage: 'canary', at: nowIso(), ok: false, note: `已发布但未进灰度：${error instanceof Error ? error.message : String(error)}（留证，不报错）` });
  }
  run.status = 'completed';
  await persist();
  return run;
}
