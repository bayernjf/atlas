import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import type { Capability } from '../templates/routes.js';
import {
  OnCallEmptyError, PgMonitoringStore, RuleUpdateError, isSilenceActive, maskAlertSecret,
  onCallProjection, type Silence,
} from './pg_store.js';
import {
  PgRunStore, aggregateRuns, reportCsv, reportWindow, type GroupBy,
} from './runs.js';

export interface MonitoringRouteDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function queryValue(request: FastifyRequest, name: string): string | undefined {
  const value = (request.query as Record<string, unknown> | undefined)?.[name];
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? String(value[0]) : String(value);
}

function alertChannelPayload(
  channel: { enabled: boolean; channel: string; to: string; secret: string; minSeverity: string; updatedAt: string },
  delivery: { lastNotifiedAt: string | null; errorCode: string | null; errorMessage: string | null },
): Record<string, unknown> {
  return {
    enabled: channel.enabled,
    channel: channel.channel,
    to: channel.to,
    secret: maskAlertSecret(channel.secret),
    minSeverity: channel.minSeverity,
    updatedAt: channel.updatedAt,
    lastDelivery: delivery.lastNotifiedAt ? delivery : null,
  };
}

function normalizeOptionalId(value: unknown, field: string, errors: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.push(`${field} 必须是字符串或 null`);
    return null;
  }
  const text = value.trim();
  return text || null;
}

function parseFutureExpiresAt(value: unknown, errors: string[]): string | null {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push('expires_at 必须是 ISO 8601 时间字符串');
    return null;
  }
  const text = value.trim();
  const parsed = Date.parse(text.replace('Z', '+00:00'));
  if (Number.isNaN(parsed)) {
    errors.push('expires_at 必须是合法的 ISO 8601 时间');
    return null;
  }
  if (parsed <= Date.now()) errors.push('expires_at 必须是未来时刻');
  return text;
}

function parseStrictInt(raw: string | undefined): number | null {
  if (raw === undefined || !/^-?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parseReportParams(
  request: FastifyRequest,
  withFormat: boolean,
): { graphId: string | undefined; days: number; groupBy: GroupBy; format: 'csv' | 'json' } {
  const graphRaw = queryValue(request, 'graph_id');
  const graphId = graphRaw ? graphRaw : undefined;
  const daysRaw = queryValue(request, 'days');
  const days = daysRaw === undefined ? 7 : parseStrictInt(daysRaw);
  if (days === null || days < 1 || days > 90) throw new ApiError(422, 'days 必须是 1-90 之间的整数');
  const groupRaw = queryValue(request, 'group_by') ?? 'day';
  if (groupRaw !== 'day' && groupRaw !== 'version') throw new ApiError(422, 'group_by 只允许 day 或 version');
  let format: 'csv' | 'json' = 'csv';
  if (withFormat) {
    const formatRaw = queryValue(request, 'format') ?? 'csv';
    if (formatRaw !== 'csv' && formatRaw !== 'json') throw new ApiError(422, 'format 只允许 csv 或 json');
    format = formatRaw;
  }
  return { graphId, days, groupBy: groupRaw, format };
}

function withActive(silence: Silence): Record<string, unknown> {
  return { ...silence, active: isSilenceActive(silence) };
}

export function registerMonitoringRoutes(app: FastifyInstance, pool: Pool, deps: MonitoringRouteDeps): void {
  app.get('/api/monitoring/rules', { schema: { operationId: 'monitoring_get_rules' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    return new PgMonitoringStore(pool, tenant).getRules();
  });

  app.put('/api/monitoring/rules', { schema: { operationId: 'monitoring_update_rules' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    try {
      return await new PgMonitoringStore(pool, tenant).updateRules(request.body);
    } catch (error) {
      if (error instanceof RuleUpdateError) throw new ApiError(422, error.message);
      throw error;
    }
  });

  app.get('/api/monitoring/alert-channel', { schema: { operationId: 'monitoring_get_alert_channel' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const store = new PgMonitoringStore(pool, tenant);
    const channel = await store.getAlertChannel();
    const delivery = await store.getAlertChannelDelivery();
    return alertChannelPayload(channel, delivery);
  });

  app.put('/api/monitoring/alert-channel', { schema: { operationId: 'monitoring_update_alert_channel' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const store = new PgMonitoringStore(pool, tenant);
    if (!isRecord(request.body)) throw new ApiError(422, '通知配置必须是对象');
    let raw: Record<string, unknown> = { ...request.body };
    if (typeof raw.secret === 'string') {
      const current = await store.getAlertChannel();
      if (raw.secret === maskAlertSecret(current.secret)) raw = { ...raw, secret: current.secret };
    }
    try {
      await store.updateAlertChannel(raw);
    } catch (error) {
      if (error instanceof RuleUpdateError) throw new ApiError(422, error.message);
      throw error;
    }
    const channel = await store.getAlertChannel();
    const delivery = await store.getAlertChannelDelivery();
    return alertChannelPayload(channel, delivery);
  });

  app.get('/api/alerts', { schema: { operationId: 'list_alerts' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const status = queryValue(request, 'status');
    if (status !== undefined && !['open', 'acknowledged', 'resolved'].includes(status)) {
      throw new ApiError(422, 'status 只允许 open、acknowledged、resolved');
    }
    const items = await new PgMonitoringStore(pool, tenant).listAlerts(status);
    return { items };
  });

  app.post('/api/alerts/:alert_id/acknowledge', { schema: { operationId: 'acknowledge_alert' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { alert_id: alertId } = request.params as { alert_id: string };
    const result = await new PgMonitoringStore(pool, tenant).acknowledgeAlert(alertId);
    if (result === null) throw new ApiError(404, `告警不存在：${alertId}`);
    if (result === false) throw new ApiError(409, '该告警已确认或已关闭，不能重复确认');
    return result;
  });

  app.post('/api/alerts/:alert_id/resolve', { schema: { operationId: 'resolve_alert' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { alert_id: alertId } = request.params as { alert_id: string };
    const result = await new PgMonitoringStore(pool, tenant).resolveAlert(alertId);
    if (result === null) throw new ApiError(404, `告警不存在：${alertId}`);
    if (result === false) throw new ApiError(409, '该告警已关闭，重复提交不生效');
    return result;
  });

  app.post('/api/monitoring/silences', { schema: { operationId: 'create_silence' } }, async (request, reply) => {
    const { tenant, actor } = await deps.resolveActor(request, 'administer');
    if (!isRecord(request.body)) throw new ApiError(422, '请求体必须为对象');
    const body = request.body;
    const errors: string[] = [];
    const ruleId = normalizeOptionalId(body.rule_id, 'rule_id', errors);
    const graphId = normalizeOptionalId(body.graph_id, 'graph_id', errors);
    const duration = body.duration_minutes;
    if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 10080) {
      errors.push('duration_minutes 必须是 1-10080 的整数');
    }
    const reason = body.reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 200) {
      errors.push('reason 必须是非空且不超过 200 字的字符串');
    }
    if (errors.length > 0) throw new ApiError(422, errors.join('；'));
    const silence = await new PgMonitoringStore(pool, tenant).createSilence({
      rule_id: ruleId, graph_id: graphId, duration_minutes: duration as number,
      reason: (reason as string).trim(), created_by: actor,
    });
    return reply.code(201).send({ ...silence, active: true });
  });

  app.get('/api/monitoring/silences', { schema: { operationId: 'list_silences' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const activeRaw = queryValue(request, 'active');
    let active: boolean | null = null;
    if (activeRaw !== undefined) {
      if (activeRaw !== 'true' && activeRaw !== 'false') {
        throw new ApiError(422, 'active 只允许 true 或 false');
      }
      active = activeRaw === 'true';
    }
    const items = await new PgMonitoringStore(pool, tenant).listSilences(active);
    return { items: items.map(withActive) };
  });

  app.delete('/api/monitoring/silences/:silence_id', { schema: { operationId: 'delete_silence' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { silence_id: silenceId } = request.params as { silence_id: string };
    if (!(await new PgMonitoringStore(pool, tenant).deleteSilence(silenceId))) {
      throw new ApiError(404, `静默规则不存在：${silenceId}`);
    }
    return { id: silenceId, deleted: true };
  });

  app.put('/api/monitoring/silences/:silence_id', { schema: { operationId: 'update_silence' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { silence_id: silenceId } = request.params as { silence_id: string };
    if (!isRecord(request.body)) throw new ApiError(422, '请求体必须为对象');
    const body = request.body;
    const errors: string[] = [];
    const updates: { reason?: string; rule_id?: string | null; graph_id?: string | null; expires_at?: string } = {};
    if ('reason' in body) {
      const reason = body.reason;
      if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 200) {
        errors.push('reason 必须是非空且不超过 200 字的字符串');
      } else {
        updates.reason = reason.trim();
      }
    }
    if ('rule_id' in body) updates.rule_id = normalizeOptionalId(body.rule_id, 'rule_id', errors);
    if ('graph_id' in body) updates.graph_id = normalizeOptionalId(body.graph_id, 'graph_id', errors);
    if ('expires_at' in body) {
      const expires = parseFutureExpiresAt(body.expires_at, errors);
      if (expires !== null) updates.expires_at = expires;
    }
    if ((updates.rule_id ?? null) !== null && (updates.graph_id ?? null) !== null) {
      errors.push('rule_id 与 graph_id 不得同时指定');
    }
    if (Object.keys(updates).length === 0 && errors.length === 0) {
      errors.push('至少提供一个可更新字段：reason / rule_id / graph_id / expires_at');
    }
    if (errors.length > 0) throw new ApiError(422, errors.join('；'));
    const updated = await new PgMonitoringStore(pool, tenant).updateSilence(silenceId, updates);
    if (updated === null) throw new ApiError(404, `静默规则不存在或已过期：${silenceId}`);
    return withActive(updated);
  });

  app.get('/api/monitoring/on-call', { schema: { operationId: 'get_on_call' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    return onCallProjection(await new PgMonitoringStore(pool, tenant).getOnCall());
  });

  app.put('/api/monitoring/on-call', { schema: { operationId: 'update_on_call' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'administer');
    if (!isRecord(request.body)) throw new ApiError(422, '请求体必须为对象');
    const body = request.body;
    const members = body.members;
    if (!Array.isArray(members) || members.length < 1 || members.length > 20) {
      throw new ApiError(422, 'members 必须是 1-20 个用户名字符串组成的数组');
    }
    if (members.some((member) => typeof member !== 'string' || !member.trim())) {
      throw new ApiError(422, 'members 每项必须是非空字符串');
    }
    let interval: number | null = null;
    if ('rotationIntervalDays' in body) {
      const raw = body.rotationIntervalDays;
      if (raw === null) {
        interval = null;
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 365) {
        interval = raw;
      } else {
        throw new ApiError(422, 'rotationIntervalDays 必须是 1-365 的整数或 null');
      }
    }
    const schedule = await new PgMonitoringStore(pool, tenant).setOnCall(members as string[], actor, interval);
    return onCallProjection(schedule);
  });

  app.post('/api/monitoring/on-call/rotate', { schema: { operationId: 'rotate_on_call' } }, async (request) => {
    const { tenant, actor } = await deps.resolveActor(request, 'administer');
    try {
      return onCallProjection(await new PgMonitoringStore(pool, tenant).rotateOnCall(actor));
    } catch (error) {
      if (error instanceof OnCallEmptyError) throw new ApiError(409, error.message);
      throw error;
    }
  });
  app.get('/api/monitoring/metrics', { schema: { operationId: 'monitoring_metrics' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    return new PgRunStore(pool, tenant).snapshotMetrics();
  });

  app.get('/api/monitoring/runs', { schema: { operationId: 'monitoring_runs' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const limitRaw = queryValue(request, 'limit');
    const limit = limitRaw === undefined ? 50 : parseStrictInt(limitRaw);
    if (limit === null || limit < 1 || limit > 200) {
      throw new ApiError(422, 'limit 必须是 1-200 之间的整数');
    }
    const graphRaw = queryValue(request, 'graph_id');
    const agentRaw = queryValue(request, 'agent_id');
    const runs = await new PgRunStore(pool, tenant).listRuns({
      graphId: graphRaw || undefined, agentId: agentRaw || undefined, limit,
    });
    return { items: runs.map(({ spans: _spans, ...rest }) => rest) };
  });

  app.get('/api/monitoring/runs/:run_id/trace', { schema: { operationId: 'monitoring_run_trace' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { run_id: runId } = request.params as { run_id: string };
    const run = await new PgRunStore(pool, tenant).getRun(runId);
    if (!run) throw new ApiError(404, '运行记录不存在');
    return { id: run.id, trace_id: run.trace_id, spans: run.spans };
  });

  app.get('/api/monitoring/report', { schema: { operationId: 'monitoring_report' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { graphId, days, groupBy } = parseReportParams(request, false);
    const { since, until } = reportWindow(days);
    const runs = await new PgRunStore(pool, tenant).listRunsForReport(graphId, since, until);
    return { since, until, group_by: groupBy, buckets: aggregateRuns(runs, groupBy) };
  });

  app.get('/api/monitoring/report/export', { schema: { operationId: 'monitoring_report_export' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { graphId, days, groupBy, format } = parseReportParams(request, true);
    const { since, until } = reportWindow(days);
    const runs = await new PgRunStore(pool, tenant).listRunsForReport(graphId, since, until);
    const buckets = aggregateRuns(runs, groupBy);
    const scope = graphId ?? 'all';
    if (format === 'json') {
      reply.header('content-disposition', `attachment; filename="run-report-${scope}.json"`);
      reply.type('application/json');
      return reply.send(JSON.stringify({ since, until, group_by: groupBy, buckets }));
    }
    reply.header('content-disposition', `attachment; filename="run-report-${scope}.csv"`);
    reply.type('text/csv; charset=utf-8');
    return reply.send(reportCsv(buckets));
  });
}
