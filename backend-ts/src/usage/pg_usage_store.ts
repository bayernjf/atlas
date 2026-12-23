import type { Pool } from 'pg';

export type UsageGroupBy = 'caller' | 'model' | 'day';

export interface UsageRow {
  tenantId: string;
  ts: string;
  caller: string;
  nodeId: string;
  graphId: string;
  runId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: string;
}

export interface UsageSummaryRow {
  key: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  errors: number;
}

interface RawUsageRow {
  tenant_id: string;
  ts: string;
  caller: string;
  node_id: string;
  graph_id: string;
  run_id: string;
  model: string;
  prompt_tokens: string | number;
  completion_tokens: string | number;
  total_tokens: string | number;
  latency_ms: string | number;
  status: string;
}

interface RawSummaryRow {
  key: string | null;
  calls: string | number;
  prompt_tokens: string | number;
  completion_tokens: string | number;
  total_tokens: string | number;
  errors: string | number;
}

const GROUP_EXPR: Record<UsageGroupBy, string> = {
  caller: 'caller',
  model: 'model',
  day: 'substr(ts, 1, 10)',
};

function round1(value: number): number {
  const scaled = value * 10;
  const floor = Math.floor(scaled);
  if (Math.abs(scaled - floor - 0.5) < 1e-9) {
    return (floor % 2 === 0 ? floor : floor + 1) / 10;
  }
  return Math.round(scaled) / 10;
}

function rowToUsage(row: RawUsageRow): UsageRow {
  return {
    tenantId: row.tenant_id,
    ts: row.ts,
    caller: row.caller,
    nodeId: row.node_id,
    graphId: row.graph_id,
    runId: row.run_id,
    model: row.model,
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    totalTokens: Number(row.total_tokens),
    latencyMs: round1(Number(row.latency_ms)),
    status: row.status,
  };
}

export async function listRecentUsage(pool: Pool, tenantId: string, limit = 50): Promise<UsageRow[]> {
  const bounded = Math.max(1, Math.min(Math.trunc(Number(limit)), 200));
  const result = await pool.query<RawUsageRow>(
    `SELECT tenant_id, ts, caller, node_id, graph_id, run_id, model,
            prompt_tokens, completion_tokens, total_tokens, latency_ms, status
     FROM llm_usage WHERE tenant_id = $1 ORDER BY ts DESC LIMIT $2`,
    [tenantId, bounded],
  );
  return result.rows.map(rowToUsage);
}

export async function summarizeUsage(
  pool: Pool,
  tenantId: string,
  options: { since?: string | null; until?: string | null; groupBy?: string } = {},
): Promise<UsageSummaryRow[]> {
  const groupBy: UsageGroupBy = options.groupBy === 'model' || options.groupBy === 'day' ? options.groupBy : 'caller';
  const keyExpr = GROUP_EXPR[groupBy];
  const values: unknown[] = [tenantId];
  const clauses = ['tenant_id = $1'];
  if (options.since) {
    values.push(options.since);
    clauses.push(`ts >= $${values.length}`);
  }
  if (options.until) {
    values.push(options.until);
    clauses.push(`ts <= $${values.length}`);
  }
  const result = await pool.query<RawSummaryRow>(
    `SELECT ${keyExpr} AS key,
            count(*) AS calls,
            coalesce(sum(prompt_tokens), 0) AS prompt_tokens,
            coalesce(sum(completion_tokens), 0) AS completion_tokens,
            coalesce(sum(total_tokens), 0) AS total_tokens,
            coalesce(sum(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errors
     FROM llm_usage
     WHERE ${clauses.join(' AND ')}
     GROUP BY ${keyExpr}
     ORDER BY total_tokens DESC`,
    values,
  );
  return result.rows.map((row) => ({
    key: row.key ?? '',
    calls: Number(row.calls),
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    totalTokens: Number(row.total_tokens),
    errors: Number(row.errors),
  }));
}
