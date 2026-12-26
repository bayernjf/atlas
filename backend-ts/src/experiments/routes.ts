import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { PgGraphStore } from '../graph/store.js';
import { defaultRolloutConfig, type GateConfig, type RolloutConfig } from '../routing/config.js';
import { PgRoutingStore, RolloutError } from '../routing/pg_store.js';
interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: 'read' | 'operate' | 'administer'): Promise<{ tenant: string; actor: string }>;
}

type GateMetricId = 'run_error_rate' | 'manual_escalation_rate' | 'refund_amount_diff_rate';
const METRICS = new Set<GateMetricId>(['run_error_rate', 'manual_escalation_rate', 'refund_amount_diff_rate']);
const Z_ALPHA = 1.96;
const Z_BETA = 0.8416;

interface ExperimentRow {
  id: string; graph_id: string; version_a: number; version_b: number; traffic_percent: number;
  primary_metric: GateMetricId; min_samples: number; status: string; prior_config: unknown;
  verdict: unknown; conclusion_action: string | null; conclusion_reason: string | null;
  created_by: string; created_at: string; concluded_at: string | null;
}

interface Experiment {
  id: string; graphId: string; versionA: number; versionB: number; trafficPercent: number;
  primaryMetric: GateMetricId; minSamples: number; status: string; priorConfig: RolloutConfig | null;
  verdict: Verdict | null; conclusionAction: string | null; conclusionReason: string | null;
  createdBy: string; createdAt: string; concludedAt: string | null;
}

interface Verdict {
  status: 'collecting' | 'inconclusive' | 'significant';
  winner: 'A' | 'B' | null; metric: GateMetricId;
  rateA: number | null; rateB: number | null; z: number | null; pValue: number | null; reason: string;
}

interface ArmStats {
  samples: number; businessSamples: number; errorCount: number; manualCount: number; diffCount: number;
  errorRate: number | null; manualRate: number | null; diffRate: number | null;
}

interface MonitoringRunRow {
  status: string; nodes: unknown; resolved_version: number | null; business: unknown; finished_at: string;
}

const COLS = `id, graph_id, version_a, version_b, traffic_percent, primary_metric, min_samples, status,
  prior_config, verdict, conclusion_action, conclusion_reason, created_by, created_at, concluded_at`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jsonValue<T>(raw: unknown, fallback: T): T {
  if (typeof raw === 'string') { try { return JSON.parse(raw) as T; } catch { return fallback; } }
  return (raw ?? fallback) as T;
}

function nowIso(): string { return new Date().toISOString(); }

function rowToExperiment(row: ExperimentRow): Experiment {
  const prior = jsonValue<RolloutConfig | null>(row.prior_config, null);
  const verdict = jsonValue<Verdict | null>(row.verdict, null);
  return {
    id: row.id, graphId: row.graph_id, versionA: Number(row.version_a), versionB: Number(row.version_b),
    trafficPercent: Number(row.traffic_percent), primaryMetric: row.primary_metric,
    minSamples: Number(row.min_samples), status: row.status, priorConfig: prior,
    verdict, conclusionAction: row.conclusion_action, conclusionReason: row.conclusion_reason,
    createdBy: row.created_by, createdAt: row.created_at, concludedAt: row.concluded_at,
  };
}

export function verdictStatusValue(verdict: Verdict): Verdict {
  return verdict;
}

export function twoProportionZ(xa: number, na: number, xb: number, nb: number): [number | null, number | null] {
  if (na <= 0 || nb <= 0) return [null, null];
  const pPool = (xa + xb) / (na + nb);
  const se = Math.sqrt(pPool * (1 - pPool) * (1 / na + 1 / nb));
  if (se === 0) return [null, null];
  const z = (xb / nb - xa / na) / se;
  const phi = (x: number) => (1 + erf(x / Math.sqrt(2))) / 2;
  const pValue = 2 * (1 - phi(Math.abs(z)));
  return [z, pValue];
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function primaryCounts(stats: ArmStats, metric: GateMetricId): [number, number] {
  if (metric === 'run_error_rate') return [stats.errorCount, stats.samples];
  if (metric === 'manual_escalation_rate') return [stats.manualCount, stats.businessSamples];
  return [stats.diffCount, stats.businessSamples];
}

export function judge(exp: Pick<Experiment, 'primaryMetric' | 'minSamples'>, statsA: ArmStats, statsB: ArmStats): Verdict {
  const metric = exp.primaryMetric;
  const [xa, na] = primaryCounts(statsA, metric);
  const [xb, nb] = primaryCounts(statsB, metric);
  const rateA = na ? xa / na : null; const rateB = nb ? xb / nb : null;
  if (na < exp.minSamples || nb < exp.minSamples) {
    return {
      status: 'collecting', winner: null, metric, rateA, rateB, z: null, pValue: null,
      reason: `样本采集中：主指标 ${metric} 每臂需 ≥${exp.minSamples}，当前 A=${na}、B=${nb}；达线前不指胜臂（固定地平线纪律：勿在样本不足时凭波动提前 conclude）`,
    };
  }
  const [z, pValue] = twoProportionZ(xa, na, xb, nb);
  if (z === null || pValue === null) {
    return { status: 'inconclusive', winner: null, metric, rateA, rateB, z: null, pValue: null, reason: '两臂主指标比例相同，检验统计量退化（se=0），无法判定显著性' };
  }
  if (Math.abs(z) <= Z_ALPHA) {
    return {
      status: 'inconclusive', winner: null, metric, rateA, rateB, z, pValue,
      reason: `差异未达显著：|z|=${Math.abs(z).toFixed(2)} ≤ ${Z_ALPHA}（α=0.05 双侧，p=${pValue.toFixed(3)}），不指胜臂`,
    };
  }
  const winner: 'A' | 'B' = (rateA ?? 0) < (rateB ?? 0) ? 'A' : 'B';
  const formatRate = (rate: number | null) => rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
  return {
    status: 'significant', winner, metric, rateA, rateB, z, pValue,
    reason: `差异显著：|z|=${Math.abs(z).toFixed(2)} > ${Z_ALPHA}（α=0.05 双侧，p=${pValue.toFixed(3)}）；${winner} 臂主指标率 ${formatRate(winner === 'A' ? rateA : rateB)} 低于另一臂（低率为优）`,
  };
}

export function requiredSamples(baselineRate: number, mde: number): number | null {
  if (baselineRate <= 0 || baselineRate >= 1 || mde <= 0) return null;
  const pBar = baselineRate + mde / 2;
  if (pBar <= 0 || pBar >= 1) return null;
  const n = 2 * (Z_ALPHA + Z_BETA) ** 2 * pBar * (1 - pBar) / (mde ** 2);
  return Math.ceil(n);
}

function armStats(runs: MonitoringRunRow[], version: number): ArmStats {
  const arm = runs.filter((run) => run.resolved_version === version);
  const samples = arm.length;
  let errorCount = 0;
  for (const run of arm) {
    const nodes = jsonValue<unknown[]>(run.nodes, []);
    const healthy = (run.status === 'completed' || run.status === 'cancelled')
      && nodes.every((node) => !(isRecord(node) && node.status === 'failed'));
    if (!healthy) errorCount += 1;
  }
  const business = arm.filter((run) => run.business !== null && run.business !== undefined)
    .map((run) => jsonValue<Record<string, unknown>>(run.business, {}));
  const businessSamples = business.length;
  const manualCount = business.filter((b) => b.manual_escalated === true).length;
  const diffCount = business.filter((b) => b.amount_diff === true).length;
  return {
    samples, businessSamples, errorCount, manualCount, diffCount,
    errorRate: samples ? errorCount / samples : null,
    manualRate: businessSamples ? manualCount / businessSamples : null,
    diffRate: businessSamples ? diffCount / businessSamples : null,
  };
}

function validateCreateBody(body: unknown): {
  graphId: string; versionA: number; versionB: number; trafficPercent: number;
  primaryMetric: GateMetricId; minSamples: number;
} {
  if (!isRecord(body)) throw new ApiError(422, '实验创建请求必须是 JSON 对象');
  const errors: string[] = [];
  const graphId = body.graphId;
  if (typeof graphId !== 'string' || !graphId) errors.push('graphId：Input should be a valid string');
  const readInt = (key: string, opts: { ge?: number; le?: number } = {}): number => {
    const raw = body[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      errors.push(`${key}：Input should be a valid integer`);
      return 0;
    }
    if (opts.ge !== undefined && raw < opts.ge) errors.push(`${key}：Input should be greater than or equal to ${opts.ge}`);
    if (opts.le !== undefined && raw > opts.le) errors.push(`${key}：Input should be less than or equal to ${opts.le}`);
    return raw;
  };
  const versionA = readInt('versionA');
  const versionB = readInt('versionB');
  const trafficPercent = body.trafficPercent === undefined ? 50 : readInt('trafficPercent', { ge: 1, le: 99 });
  const minSamples = body.minSamples === undefined ? 30 : readInt('minSamples', { ge: 1 });
  const metric = body.primaryMetric;
  if (typeof metric !== 'string' || !METRICS.has(metric as GateMetricId)) {
    errors.push('primaryMetric：Input should be \'run_error_rate\', \'manual_escalation_rate\' or \'refund_amount_diff_rate\'');
  }
  if (errors.length) throw new ApiError(422, `实验创建请求非法：${errors.join('；')}`);
  return { graphId: graphId as string, versionA, versionB, trafficPercent, primaryMetric: metric as GateMetricId, minSamples };
}

export function registerExperimentRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const routing = new PgRoutingStore(pool);
  const graphs = new PgGraphStore(pool);

  const load = async (tenant: string, expId: string): Promise<Experiment | null> => {
    const result = await pool.query<ExperimentRow>(`SELECT ${COLS} FROM experiments WHERE tenant_id=$1 AND id=$2`, [tenant, expId]);
    return result.rows[0] ? rowToExperiment(result.rows[0]) : null;
  };

  const windowFor = async (tenant: string, exp: Experiment): Promise<MonitoringRunRow[]> => {
    const result = await pool.query<MonitoringRunRow>(
      `SELECT status, nodes, resolved_version, business, finished_at FROM monitoring_runs
       WHERE tenant_id=$1 AND graph_id=$2 AND finished_at::timestamptz >= $3::timestamptz ORDER BY finished_at DESC LIMIT 200`,
      [tenant, exp.graphId, exp.createdAt],
    );
    return result.rows;
  };

  app.post('/api/experiments', async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'operate');
    const body = validateCreateBody(request.body);
    const draft = await graphs.get(body.graphId, tenant);
    const versions = await graphs.listVersions(body.graphId, tenant);
    if (draft === null && versions.length === 0) throw new ApiError(404, `Graph 不存在：${body.graphId}`);
    if (body.versionA === body.versionB) throw new ApiError(422, `versionA 与 versionB 不可为同一版本（v${body.versionA}）`);
    if (!versions.includes(body.versionA)) throw new ApiError(422, `versionA 版本 v${body.versionA} 不在该图发布版本列表内`);
    if (!versions.includes(body.versionB)) throw new ApiError(422, `versionB 版本 v${body.versionB} 不在该图发布版本列表内`);
    const snapshot = await routing.snapshot(body.graphId, tenant);
    if (snapshot.status !== 'idle') throw new ApiError(409, `rollout 当前为 ${snapshot.status} 态：实验须从 idle 开启（BR-D6）`);
    const running = await pool.query<{ id: string }>(
      "SELECT id FROM experiments WHERE tenant_id=$1 AND graph_id=$2 AND status='running' ORDER BY created_at DESC, id DESC LIMIT 1",
      [tenant, body.graphId],
    );
    if (running.rows[0]) throw new ApiError(409, `该图已有进行中的实验 ${running.rows[0].id}：同图同一时刻至多一个 running 实验（BR-D6）`);
    const prior = snapshot.config;
    const gate: GateConfig = prior ? prior.gate : { observeMinutes: 60, autoRollback: false, minSamples: 3, metrics: [] };
    const config: RolloutConfig = { ...defaultRolloutConfig(), rules: [{ to: 'canary', percent: body.trafficPercent }], gate };
    await routing.configure(body.graphId, tenant, config);
    try {
      await routing.start(body.graphId, tenant, versions, body.versionA, body.versionB);
    } catch (error) {
      if (error instanceof RolloutError) throw new ApiError(409, error.message);
      throw error;
    }
    const seqResult = await pool.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
    const seq = Number(seqResult.rows[0]?.seq);
    const expId = `exp-${seq}`;
    const now = nowIso();
    const inserted = await pool.query<ExperimentRow>(
      `INSERT INTO experiments (id, tenant_id, graph_id, version_a, version_b, traffic_percent,
         primary_metric, min_samples, status, prior_config, verdict, conclusion_action,
         conclusion_reason, created_by, created_at, concluded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'running',$9::jsonb,NULL,NULL,NULL,$10,$11,NULL) RETURNING ${COLS}`,
      [expId, tenant, body.graphId, body.versionA, body.versionB, body.trafficPercent,
        body.primaryMetric, body.minSamples, prior ? JSON.stringify(prior) : null, actor, now],
    );
    return reply.code(200).send(rowToExperiment(inserted.rows[0]!));
  });

  app.get('/api/experiments', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const graphId = (request.query as { graphId?: string }).graphId;
    const clauses = ['tenant_id=$1']; const params: unknown[] = [tenant];
    if (graphId !== undefined) { params.push(graphId); clauses.push(`graph_id=$${params.length}`); }
    const result = await pool.query<ExperimentRow>(
      `SELECT ${COLS} FROM experiments WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC`, params);
    return { experiments: result.rows.map(rowToExperiment) };
  });

  app.get('/api/experiments/:exp_id', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { exp_id: expId } = request.params as { exp_id: string };
    const exp = await load(tenant, expId);
    if (!exp) throw new ApiError(404, `实验不存在：${expId}`);
    const mdeRaw = (request.query as { mde?: string }).mde;
    const mde = mdeRaw === undefined ? 0.05 : Number(mdeRaw);
    if (!Number.isFinite(mde)) throw new ApiError(422, 'mde 必须为数字');
    const runs = await windowFor(tenant, exp);
    const statsA = armStats(runs, exp.versionA);
    const statsB = armStats(runs, exp.versionB);
    const verdict = exp.status === 'concluded' && exp.verdict ? exp.verdict : judge(exp, statsA, statsB);
    const snapshot = await routing.snapshot(exp.graphId, tenant);
    const [xa, na] = primaryCounts(statsA, exp.primaryMetric);
    const baseline = na ? xa / na : null;
    return {
      ...exp,
      armStats: { A: statsA, B: statsB },
      verdict,
      splitActive: snapshot.status === 'canary' && snapshot.candidate === exp.versionB,
      requiredSamples: baseline === null ? null : requiredSamples(baseline, mde),
    };
  });

  app.post('/api/experiments/:exp_id/conclude', async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { exp_id: expId } = request.params as { exp_id: string };
    const body = request.body;
    if (!isRecord(body)) throw new ApiError(422, '实验 conclude 请求必须是 JSON 对象');
    const errors: string[] = [];
    if (body.action !== 'adopt_a' && body.action !== 'adopt_b') {
      errors.push("action：Input should be 'adopt_a' or 'adopt_b'");
    }
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
      errors.push('reason：Input should be a valid string');
    }
    if (errors.length) throw new ApiError(422, `实验 conclude 请求非法：${errors.join('；')}`);
    const action = body.action as 'adopt_a' | 'adopt_b';
    const reason = typeof body.reason === 'string' ? body.reason : null;
    const exp = await load(tenant, expId);
    if (!exp) throw new ApiError(404, `实验不存在：${expId}`);
    if (exp.status === 'concluded') throw new ApiError(409, `实验 ${expId} 已终态，不可重复 conclude`);
    const runs = await windowFor(tenant, exp);
    const verdict = judge(exp, armStats(runs, exp.versionA), armStats(runs, exp.versionB));
    const snapshot = await routing.snapshot(exp.graphId, tenant);
    try {
      if (action === 'adopt_b') {
        if (!(snapshot.status === 'full' && snapshot.candidate === exp.versionB)) {
          await routing.promote(exp.graphId, tenant);
        }
      } else {
        await routing.rollback(exp.graphId, tenant, 'manual', `实验 conclude：${action}（verdict=${verdict.status}）`);
      }
    } catch (error) {
      if (error instanceof RolloutError) throw new ApiError(409, error.message);
      throw error;
    }
    if (exp.priorConfig) await routing.configure(exp.graphId, tenant, exp.priorConfig);
    const result = await pool.query<ExperimentRow>(
      `UPDATE experiments SET status='concluded', verdict=$3::jsonb, conclusion_action=$4,
         conclusion_reason=$5, concluded_at=$6 WHERE tenant_id=$1 AND id=$2 AND status='running' RETURNING ${COLS}`,
      [tenant, expId, JSON.stringify(verdict), action, reason, nowIso()],
    );
    if (!result.rows[0]) throw new ApiError(409, `实验 ${expId} 已终态，不可重复 conclude`);
    return rowToExperiment(result.rows[0]);
  });
}

export type { Experiment, Verdict, ArmStats };
export type { GateMetricId };