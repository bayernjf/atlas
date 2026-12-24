import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { randomUUID } from 'node:crypto';
import { PgGraphStore } from '../graph/store.js';
import { executeGraph, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import {
  CronExpressionError, formatUtcIso, nextFireUtc, parseCron, resolveTimeZone, validateCron,
} from '../scheduling/cron.js';

const MAX_CRON_PREVIEW_HITS = 3;

const CronPreviewBody = z.object({
  cron: z.string().default(''),
  timeZone: z.string().default('UTC'),
});

export function registerScheduleRoutes(app: FastifyInstance, auth: AuthService, pool?: Pool): void {
  app.post('/api/schedules/cron-preview', async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'read')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    const parsed = CronPreviewBody.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(422, parsed.error.issues);
    const { timeZone } = parsed.data;
    const cron = parsed.data.cron.trim();
    if (!cron) {
      throw new ApiError(422, '请先填写 Cron 表达式（5 个字段：分 时 日 月 周）');
    }
    let cursor = new Date();
    const tz = resolveTimeZone(timeZone);
    let spec;
    try {
      spec = validateCron(cron, cursor, tz);
    } catch (error) {
      if (error instanceof CronExpressionError) {
        return { valid: false, message: error.message, nextFireAt: [], timeZone };
      }
      throw error;
    }
    const hits: string[] = [];
    while (hits.length < MAX_CRON_PREVIEW_HITS) {
      const upcoming = nextFireUtc(spec, cursor, tz);
      if (upcoming === null) break;
      hits.push(formatUtcIso(upcoming));
      cursor = upcoming;
    }
    return { valid: true, message: '', nextFireAt: hits, timeZone };
  });

  const requireRole = async (request: FastifyRequest, role: 'read' | 'operate') => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, role)) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return resolved.principal;
  };
  const toIso = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return formatUtcIso(value);
    const parsed = new Date(String(value));
    return Number.isNaN(parsed.getTime()) ? String(value) : formatUtcIso(parsed);
  };
  const projection = (row: Record<string, unknown>, now: Date): Record<string, unknown> => {
    let nextFireAt: string | null = null;
    try {
      const spec = parseCron(String(row.cron));
      const tz = resolveTimeZone(String(row.timezone ?? 'UTC'));
      const next = nextFireUtc(spec, now, tz);
      nextFireAt = next ? formatUtcIso(next) : null;
    } catch { nextFireAt = null; }
    return {
      graphId: row.graph_id, scheduleId: row.schedule_id, action: row.action, version: Number(row.version),
      cron: row.cron, timeZone: String(row.timezone ?? 'UTC'), catchUpMinutes: Number(row.catch_up_minutes ?? 0),
      overlapPolicy: row.overlap_policy, enabled: Boolean(row.enabled), createdAt: toIso(row.created_at),
      lastFiredAt: toIso(row.last_fired_at), lastSkippedAt: toIso(row.last_skipped_at),
      skipCount: Number(row.skip_count ?? 0), nextFireAt,
    };
  };
  const SELECT_COLS = `tenant_id, graph_id, schedule_id, action, version, cron, timezone,
    catch_up_minutes, overlap_policy, enabled, created_at, last_fired_at, last_skipped_at, skip_count`;

  app.get('/api/schedules', { schema: { operationId: 'schedule_list' } }, async (request) => {
    if (!pool) throw new ApiError(500, 'database pool unavailable');
    const principal = await requireRole(request, 'read');
    const result = await pool.query(
      `SELECT ${SELECT_COLS} FROM schedules WHERE tenant_id = $1 ORDER BY graph_id, schedule_id`, [principal.tenantId],
    );
    const now = new Date();
    const items: Array<Record<string, unknown>> = [];
    for (const row of result.rows as Array<Record<string, unknown>>) {
      const projected = projection(row, now);
      if (row.action !== 'reflect') {
        const latest = await pool.query(
          `SELECT id, status, started_at FROM runs WHERE tenant_id = $1 AND graph_id = $2 ORDER BY started_at DESC LIMIT 1`,
          [principal.tenantId, row.graph_id],
        );
        if (latest.rows[0]) {
          projected.lastRunId = latest.rows[0].id;
          projected.lastRunStatus = latest.rows[0].status;
          projected.lastRunStartedAt = toIso(latest.rows[0].started_at);
        }
      }
      items.push(projected);
    }
    return { items };
  });

  app.post('/api/schedules/:graph_id/enabled', { schema: { operationId: 'schedule_set_enabled' } }, async (request) => {
    if (!pool) throw new ApiError(500, 'database pool unavailable');
    const principal = await requireRole(request, 'operate');
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.enabled !== 'boolean') throw new ApiError(422, 'enabled 必须是布尔值');
    if (typeof body.schedule_id !== 'string' || !body.schedule_id.trim()) throw new ApiError(422, 'schedule_id 不能为空');
    const updated = await pool.query(
      `UPDATE schedules SET enabled = $1 WHERE tenant_id = $2 AND graph_id = $3 AND schedule_id = $4
       RETURNING ${SELECT_COLS}`,
      [body.enabled, principal.tenantId, graphId, body.schedule_id.trim()],
    );
    if (!updated.rows[0]) {
      throw new ApiError(404, `调度不存在：graph=${graphId} schedule=${body.schedule_id.trim()}（可能尚未发布或已被删除）`);
    }
    const seqResult = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const seq = Number(seqResult.rows[0]?.seq);
    await pool.query(
      `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
       VALUES ($1, $2, $3, $4, $5, 200, $6, $7, $8)`,
      [principal.tenantId, `aud-${seq}`, seq, principal.username,
        body.enabled ? 'schedule.enable' : 'schedule.disable', request.url, request.ip, formatUtcIso(new Date())],
    );
    return projection(updated.rows[0] as Record<string, unknown>, new Date());
  });
  app.post('/api/schedules/:graph_id/run-now', { schema: { operationId: 'schedule_run_now' } }, async (request) => {
    if (!pool) throw new ApiError(500, 'database pool unavailable');
    const principal = await requireRole(request, 'operate');
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) ? request.body as Record<string, unknown> : {};
    const sid = typeof body.scheduleId === 'string' ? body.scheduleId : null;
    const record = sid !== null
      ? await pool.query('SELECT * FROM schedules WHERE tenant_id=$1 AND graph_id=$2 AND schedule_id=$3', [principal.tenantId, graphId, sid])
      : await pool.query("SELECT * FROM schedules WHERE tenant_id=$1 AND graph_id=$2 AND action='run' ORDER BY schedule_id LIMIT 1", [principal.tenantId, graphId]);
    if (record.rowCount === 0) {
      throw new ApiError(404, sid !== null ? `调度不存在：graph=${graphId} schedule=${sid}` : `该图没有可立即运行的调度：${graphId}`);
    }
    const rec = record.rows[0] as Record<string, unknown>;
    const busy = await pool.query("SELECT 1 FROM runs WHERE tenant_id=$1 AND graph_id=$2 AND status IN ('running','suspended') LIMIT 1", [principal.tenantId, graphId]);
    if (busy.rowCount && busy.rowCount > 0) {
      throw new ApiError(409, `图 ${graphId} 仍有运行在执行中（running/suspended），本次立即运行已跳过`);
    }
    if (rec.action === 'reflect') {
      return { candidateId: null, graphId, baseVersion: Number(rec.version ?? 0), status: 'skipped' };
    }
    const version = Number(rec.version);
    const graphStore = new PgGraphStore(pool);
    const raw = await graphStore.get(graphId, principal.tenantId, version);
    if (raw === null) throw new ApiError(404, `Graph 版本不存在：${graphId}@${version}`);
    const parsed = parseGraphDefinition(raw as never);
    const runId = `run-${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const res = await executeGraph(parsed, { event: { source: 'schedule-run-now', slot: nowIso, cron: String(rec.cron ?? '') }, memoryStore: new PgRuntimeMemoryStore(pool, principal.tenantId) });
    try {
      await pool.query(
        `INSERT INTO runs (id, tenant_id, graph_id, status, started_at, suspended_at, finished_at, error, kind, node_id, deadline_at, resume_token, outputs, trace)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb)`,
        [runId, principal.tenantId, graphId, res.status, nowIso, res.status === 'suspended' ? nowIso : null,
          res.status === 'suspended' ? null : new Date().toISOString(), res.error, res.suspended?.kind ?? null,
          res.suspended?.nodeId ?? null, null, res.suspended?.resumeToken ?? null, JSON.stringify(res.outputs), JSON.stringify(res.trace)],
      );
      await pool.query('UPDATE schedules SET last_fired_at = now() WHERE tenant_id=$1 AND graph_id=$2 AND schedule_id=$3', [principal.tenantId, graphId, String(rec.schedule_id)]);
    } catch { /* 记录失败不影响执行结果 */ }
    return { runId, graphId, version, scheduleId: String(rec.schedule_id), status: res.status };
  });

}
