import type { Pool } from 'pg';

export interface NodeResult {
  node_id: string;
  node_type: string;
  status: 'success' | 'failed';
  error: string | null;
}

export interface ToolCallMetric {
  node_id: string;
  tool: string;
  duration_ms: number;
  action_status: 'SUCCESS' | 'FAILED' | 'SIMULATED';
  error_code: string | null;
}

export interface BusinessOutcome {
  auto_refunded: boolean;
  manual_escalated: boolean;
  refunded_amount: number | null;
  expected_amount: number | null;
  amount_diff: boolean;
}

export interface RunRecord {
  id: string;
  graph_id: string;
  mode: 'sync' | 'stream' | 'a2a';
  status: 'completed' | 'error' | 'cancelled';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  nodes: NodeResult[];
  error: string | null;
  trace_id: string;
  resolved_version: number | null;
  business: BusinessOutcome | null;
  tool_calls: ToolCallMetric[];
  spans: Record<string, unknown> | null;
  task_id: string;
  run_id: string;
  agent_id: string;
  runtime_id: string;
}

const RUN_LIST_COLS = `id, graph_id, mode, status, started_at, finished_at,
  duration_ms, nodes, error, trace_id, resolved_version, business, tool_calls,
  task_id, run_id, agent_id, runtime_id`;
const RUN_COLS = `id, graph_id, mode, status, started_at, finished_at,
  duration_ms, nodes, error, trace_id, resolved_version, business, tool_calls, spans,
  task_id, run_id, agent_id, runtime_id`;

function parseJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

function runFromRow(row: Record<string, unknown>, includeSpans: boolean): RunRecord {
  const nodes = parseJsonValue(row.nodes);
  const business = parseJsonValue(row.business);
  const toolCalls = parseJsonValue(row.tool_calls);
  let spans: Record<string, unknown> | null = null;
  if (includeSpans) {
    const parsed = parseJsonValue(row.spans);
    spans = parsed && typeof parsed === 'object' && Object.keys(parsed as object).length > 0
      ? parsed as Record<string, unknown> : null;
  }
  return {
    id: String(row.id),
    graph_id: String(row.graph_id),
    mode: row.mode === 'stream' || row.mode === 'a2a' ? row.mode : 'sync',
    status: row.status === 'error' || row.status === 'cancelled' ? row.status : 'completed',
    started_at: String(row.started_at),
    finished_at: String(row.finished_at),
    duration_ms: Number(row.duration_ms),
    nodes: Array.isArray(nodes) ? nodes.map((node) => {
      const item = node as Record<string, unknown>;
      return {
        node_id: String(item.node_id), node_type: String(item.node_type),
        status: item.status === 'failed' ? 'failed' : 'success',
        error: item.error === null || item.error === undefined ? null : String(item.error),
      };
    }) : [],
    error: row.error === null || row.error === undefined ? null : String(row.error),
    trace_id: row.trace_id ? String(row.trace_id) : '',
    resolved_version: row.resolved_version === null || row.resolved_version === undefined ? null : Number(row.resolved_version),
    business: business && typeof business === 'object' && !Array.isArray(business) ? business as BusinessOutcome : null,
    tool_calls: Array.isArray(toolCalls) ? toolCalls as ToolCallMetric[] : [],
    spans,
    task_id: row.task_id ? String(row.task_id) : '',
    run_id: row.run_id ? String(row.run_id) : '',
    agent_id: row.agent_id ? String(row.agent_id) : '',
    runtime_id: row.runtime_id ? String(row.runtime_id) : '',
  };
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * ordered.length);
  return ordered[Math.max(1, rank) - 1] ?? null;
}

export function isHealthy(run: Pick<RunRecord, 'status' | 'nodes'>): boolean {
  return (run.status === 'completed' || run.status === 'cancelled')
    && run.nodes.every((node) => node.status !== 'failed');
}

function stats(runs: RunRecord[]): Record<string, unknown> {
  const durations = runs.map((run) => run.duration_ms);
  const total = runs.length;
  const healthy = runs.filter((run) => isHealthy(run)).length;
  return {
    total, healthy, unhealthy: total - healthy,
    success_rate: total ? healthy / total : null,
    p50: percentile(durations, 50),
    p95: percentile(durations, 95),
  };
}

function summarizeTools(runs: RunRecord[]): Array<Record<string, unknown>> {
  const buckets = new Map<string, {
    calls: number; failed: number; simulated: number; error_codes: Record<string, number>; durations: number[];
  }>();
  for (const run of runs) {
    for (const call of run.tool_calls ?? []) {
      let bucket = buckets.get(call.tool);
      if (!bucket) {
        bucket = { calls: 0, failed: 0, simulated: 0, error_codes: {}, durations: [] };
        buckets.set(call.tool, bucket);
      }
      bucket.calls += 1;
      if (call.action_status === 'SIMULATED') {
        bucket.simulated += 1;
        continue;
      }
      bucket.durations.push(call.duration_ms);
      if (call.action_status === 'FAILED') {
        bucket.failed += 1;
        if (call.error_code) bucket.error_codes[call.error_code] = (bucket.error_codes[call.error_code] ?? 0) + 1;
      }
    }
  }
  return [...buckets.entries()].map(([tool, bucket]) => ({
    tool,
    calls: bucket.calls,
    failed: bucket.failed,
    simulated: bucket.simulated,
    error_codes: { ...bucket.error_codes },
    p50: percentile(bucket.durations, 50),
    p95: percentile(bucket.durations, 95),
  }));
}

function summarizeBots(runs: RunRecord[]): Array<Record<string, unknown>> {
  const buckets = new Map<string, RunRecord[]>();
  for (const run of runs) {
    if (!run.agent_id) continue;
    const list = buckets.get(run.agent_id);
    if (list) list.push(run); else buckets.set(run.agent_id, [run]);
  }
  return [...buckets.entries()].map(([agentId, agentRuns]) => ({
    bot_id: agentId,
    agent_id: agentId,
    ...stats(agentRuns),
    tools: summarizeTools(agentRuns),
  }));
}

function businessRates(runs: RunRecord[]): Record<string, unknown> {
  const businessRuns = runs.filter((run) => run.business !== null);
  const samples = businessRuns.length;
  if (samples === 0) {
    return { samples: 0, auto_refund_rate: null, manual_escalation_rate: null, refund_amount_diff_rate: null };
  }
  const auto = businessRuns.filter((run) => run.business!.auto_refunded).length;
  const manual = businessRuns.filter((run) => run.business!.manual_escalated).length;
  const diff = businessRuns.filter((run) => run.business!.amount_diff).length;
  return {
    samples,
    auto_refund_rate: auto / samples,
    manual_escalation_rate: manual / samples,
    refund_amount_diff_rate: diff / samples,
  };
}

export function summarizeBusiness(runs: RunRecord[]): Record<string, unknown> {
  const globalRates = businessRates(runs);
  const byGraph = new Map<string, RunRecord[]>();
  const byVersion = new Map<string, { graph_id: string; resolved_version: number | null; runs: RunRecord[] }>();
  for (const run of runs) {
    if (!run.business) continue;
    const graphRuns = byGraph.get(run.graph_id);
    if (graphRuns) graphRuns.push(run); else byGraph.set(run.graph_id, [run]);
    const versionKey = `${run.graph_id}\u0000${run.resolved_version === null ? 'null' : String(run.resolved_version)}`;
    const versionBucket = byVersion.get(versionKey);
    if (versionBucket) versionBucket.runs.push(run);
    else byVersion.set(versionKey, { graph_id: run.graph_id, resolved_version: run.resolved_version, runs: [run] });
  }
  return {
    auto_refund_rate: globalRates.auto_refund_rate,
    manual_escalation_rate: globalRates.manual_escalation_rate,
    refund_amount_diff_rate: globalRates.refund_amount_diff_rate,
    per_graph: [...byGraph.entries()].map(([graphId, graphRuns]) => ({ graph_id: graphId, ...businessRates(graphRuns) })),
    per_version: [...byVersion.values()].map((bucket) => ({
      graph_id: bucket.graph_id, resolved_version: bucket.resolved_version, ...businessRates(bucket.runs),
    })),
  };
}

export function summarizeRuns(runs: RunRecord[]): Record<string, unknown> {
  const byGraph = new Map<string, RunRecord[]>();
  for (const run of runs) {
    const list = byGraph.get(run.graph_id);
    if (list) list.push(run); else byGraph.set(run.graph_id, [run]);
  }
  const perGraph = [...byGraph.entries()].map(([graphId, graphRuns]) => ({ graph_id: graphId, ...stats(graphRuns) }));

  const failedNodes = new Map<string, { node_id: string; node_type: string; count: number; last_error: string | null; last_seen: string }>();
  for (const run of runs) {
    for (const node of run.nodes) {
      if (node.status !== 'failed') continue;
      const entry = failedNodes.get(node.node_id);
      if (!entry) {
        failedNodes.set(node.node_id, {
          node_id: node.node_id, node_type: node.node_type, count: 1,
          last_error: node.error, last_seen: run.finished_at,
        });
      } else {
        entry.count += 1;
        entry.last_error = node.error;
        entry.last_seen = run.finished_at;
      }
    }
  }
  const failedTop = [...failedNodes.values()].sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    return a.last_seen < b.last_seen ? 1 : a.last_seen > b.last_seen ? -1 : 0;
  });
  return {
    ...stats(runs),
    per_graph: perGraph,
    per_bot: summarizeBots(runs),
    failed_nodes: failedTop,
    business: summarizeBusiness(runs),
    tools: summarizeTools(runs),
  };
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export type GroupBy = 'day' | 'version';

function bucketKey(record: RunRecord, groupBy: GroupBy): string {
  if (groupBy === 'version') {
    return record.resolved_version !== null ? `v${record.resolved_version}` : 'manual-draft';
  }
  return record.started_at.slice(0, 10);
}

function summarizeBucket(key: string, group: RunRecord[]): Record<string, unknown> {
  const total = group.length;
  const completed = group.filter((run) => run.status === 'completed').length;
  const errored = group.filter((run) => run.status === 'error').length;
  const cancelled = group.filter((run) => run.status === 'cancelled').length;
  const durations = group.map((run) => run.duration_ms);
  const p50 = percentile(durations, 50);
  const p95 = percentile(durations, 95);
  return {
    key,
    total, completed, error: errored, cancelled,
    success_rate: total ? roundTo(completed / total, 4) : 0,
    duration_avg_ms: total ? roundTo(durations.reduce((sum, value) => sum + value, 0) / total, 2) : 0,
    duration_p50_ms: p50 !== null ? roundTo(p50, 2) : 0,
    duration_p95_ms: p95 !== null ? roundTo(p95, 2) : 0,
  };
}

export function aggregateRuns(runs: RunRecord[], groupBy: GroupBy = 'day'): Array<Record<string, unknown>> {
  const buckets = new Map<string, RunRecord[]>();
  const sorted = [...runs].sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0));
  for (const record of sorted) {
    const key = bucketKey(record, groupBy);
    const list = buckets.get(key);
    if (list) list.push(record); else buckets.set(key, [record]);
  }
  return [...buckets.entries()].map(([key, group]) => summarizeBucket(key, group));
}

export function reportCsv(buckets: Array<Record<string, unknown>>): string {
  const header = ['分组', '运行总数', '成功', '失败', '取消', '成功率', '平均耗时(ms)', 'P50耗时(ms)', 'P95耗时(ms)'];
  const lines = [header.join(',')];
  for (const bucket of buckets) {
    lines.push([
      bucket.key, bucket.total, bucket.completed, bucket.error, bucket.cancelled,
      bucket.success_rate, bucket.duration_avg_ms, bucket.duration_p50_ms, bucket.duration_p95_ms,
    ].map((value) => String(value)).join(','));
  }
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

export function reportWindow(days: number, now: Date = new Date()): { since: string; until: string } {
  const since = new Date(now.getTime() - days * 86400000).toISOString().replace('Z', '+00:00');
  const until = now.toISOString().replace('Z', '+00:00');
  return { since, until };
}

export class PgRunStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async listRuns(options: { graphId?: string | undefined; agentId?: string | undefined; limit?: number | undefined } = {}): Promise<RunRecord[]> {
    const clauses = ['tenant_id = $1'];
    const params: unknown[] = [this.tenantId];
    if (options.graphId) {
      params.push(options.graphId);
      clauses.push(`graph_id = $${params.length}`);
    }
    if (options.agentId) {
      params.push(options.agentId);
      clauses.push(`agent_id = $${params.length}`);
    }
    params.push(options.limit ?? 50);
    const result = await this.pool.query(
      `SELECT ${RUN_LIST_COLS} FROM monitoring_runs
       WHERE ${clauses.join(' AND ')}
       ORDER BY finished_at DESC LIMIT $${params.length}`,
      params,
    );
    return result.rows.map((row) => runFromRow(row, false));
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const result = await this.pool.query(
      `SELECT ${RUN_COLS} FROM monitoring_runs WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, runId],
    );
    return result.rows[0] ? runFromRow(result.rows[0], true) : null;
  }

  async listRunsForReport(graphId: string | undefined, sinceIso: string, untilIso: string): Promise<RunRecord[]> {
    const params: unknown[] = [this.tenantId, sinceIso, untilIso];
    let sql = `SELECT ${RUN_LIST_COLS} FROM monitoring_runs
      WHERE tenant_id = $1 AND started_at >= $2 AND started_at < $3`;
    if (graphId) {
      params.push(graphId);
      sql += ` AND graph_id = $${params.length}`;
    }
    sql += ' ORDER BY started_at ASC';
    const result = await this.pool.query(sql, params);
    return result.rows.map((row) => runFromRow(row, false));
  }

  async snapshotMetrics(): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT ${RUN_COLS} FROM monitoring_runs WHERE tenant_id = $1`,
      [this.tenantId],
    );
    return summarizeRuns(result.rows.map((row) => runFromRow(row, true)));
  }
}
