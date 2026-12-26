import type { Pool, PoolClient } from 'pg';

import { validateRules } from './rules.js';

export class RuleUpdateError extends Error {}

export class OnCallEmptyError extends Error {
  constructor() {
    super('值班表为空，无法轮换');
  }
}

export interface AlertChannel {
  enabled: boolean;
  channel: string;
  to: string;
  secret: string;
  minSeverity: string;
  updatedAt: string;
}

export interface AlertChannelDelivery {
  lastNotifiedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface Alert {
  id: string;
  rule_id: string;
  graph_id: string;
  severity: 'critical' | 'warning';
  message: string;
  first_seen: string;
  last_seen: string;
  count: number;
  status: 'open' | 'acknowledged' | 'resolved';
  last_run_id: string | null;
  action: Record<string, unknown> | null;
  rule_name: string | null;
  escalated_at: string | null;
  assignee: string | null;
}

export interface Silence {
  id: string;
  rule_id: string | null;
  graph_id: string | null;
  reason: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  suppressed_count: number;
}

export interface OnCallSchedule {
  members: string[];
  index: number;
  updated_at: string | null;
  updated_by: string | null;
  rotation_interval_days: number | null;
  last_rotated_at: string | null;
}

const ALERT_CHANNELS = ['dingtalk', 'wecom', 'feishu', 'webhook', 'email'];
const ALERT_SECRET_CHANNELS = ['dingtalk', 'feishu'];
const URL_CHANNELS = ['dingtalk', 'wecom', 'feishu', 'webhook'];

export function nowIso(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

export function maskAlertSecret(secret: string): string {
  return secret ? `***${secret.slice(-4)}` : '';
}

function isHttpUrl(value: string): boolean {
  const parts = value.split('://');
  if (parts.length < 2) return false;
  const [scheme, ...rest] = parts;
  if (!['http', 'https'].includes(scheme!)) return false;
  return rest.join('://').length > 0;
}

export function validateAlertChannel(raw: unknown): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['通知配置必须是对象'];
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled;
  if (typeof enabled !== 'boolean') errors.push('启用状态必须为布尔值');
  const channel = typeof obj.channel === 'string' ? obj.channel : '';
  if (!ALERT_CHANNELS.includes(channel)) errors.push('通知渠道必须是 dingtalk/wecom/feishu/webhook/email 之一');
  const to = obj.to;
  if (typeof to !== 'string') errors.push('通知目标必须为字符串');
  const secret = obj.secret;
  if (typeof secret !== 'string') errors.push('加签密钥必须为字符串');
  const minSeverity = obj.minSeverity;
  if (minSeverity !== 'critical' && minSeverity !== 'warning') errors.push('最低告警级别必须是 critical 或 warning');
  if (typeof secret === 'string' && secret.length > 200) errors.push('加签密钥长度不能超过 200');
  if (typeof channel === 'string' && typeof secret === 'string' && secret) {
    if (!ALERT_SECRET_CHANNELS.includes(channel)) errors.push('仅钉钉和飞书渠道支持加签密钥');
  }
  if (enabled === true) {
    if (typeof to === 'string' && !to.trim()) {
      errors.push('启用通知时必须填写通知目标');
    } else if (typeof to === 'string' && to.trim()) {
      const target = to.trim();
      if (URL_CHANNELS.includes(channel)) {
        if (!isHttpUrl(target)) errors.push('通知目标必须是 http(s) 开头的完整 URL');
      } else if (channel === 'email' && !target.includes('@')) {
        errors.push('通知目标必须是有效的邮箱地址');
      }
    }
  }
  return errors;
}

function defaultRuleConfig(): Record<string, unknown> {
  return {
    run_error: { enabled: true },
    node_failed: { enabled: true },
    consecutive_failures: { enabled: true, threshold: 3 },
    failure_rate: { enabled: true, window: 20, min_samples: 5, rate: 0.5 },
    custom: [],
    escalation_ack_minutes: null,
    recovery_healthy_streak: 1,
    recovery_cooldown_minutes: null,
  };
}

function normalizeRuleConfig(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultRuleConfig();
  const obj = raw as Record<string, unknown>;
  const defaults = defaultRuleConfig();
  const runError = obj.run_error && typeof obj.run_error === 'object' ? obj.run_error as Record<string, unknown> : {};
  const nodeFailed = obj.node_failed && typeof obj.node_failed === 'object' ? obj.node_failed as Record<string, unknown> : {};
  const consecutive = obj.consecutive_failures && typeof obj.consecutive_failures === 'object'
    ? obj.consecutive_failures as Record<string, unknown> : {};
  const rate = obj.failure_rate && typeof obj.failure_rate === 'object'
    ? obj.failure_rate as Record<string, unknown> : {};
  const custom = Array.isArray(obj.custom) ? obj.custom : [];
  return {
    run_error: { enabled: runError.enabled === undefined ? true : Boolean(runError.enabled) },
    node_failed: { enabled: nodeFailed.enabled === undefined ? true : Boolean(nodeFailed.enabled) },
    consecutive_failures: {
      enabled: consecutive.enabled === undefined ? true : Boolean(consecutive.enabled),
      threshold: consecutive.threshold === undefined ? 3 : Number(consecutive.threshold),
    },
    failure_rate: {
      enabled: rate.enabled === undefined ? true : Boolean(rate.enabled),
      window: rate.window === undefined ? 20 : Number(rate.window),
      min_samples: rate.min_samples === undefined ? 5 : Number(rate.min_samples),
      rate: rate.rate === undefined ? 0.5 : Number(rate.rate),
    },
    custom: custom.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((item) => {
      const rule = item as Record<string, unknown>;
      return {
        cid: String(rule.cid ?? '').trim(),
        name: String(rule.name ?? '').trim(),
        enabled: rule.enabled === undefined ? true : Boolean(rule.enabled),
        expression: String(rule.expression ?? ''),
        severity: rule.severity === 'critical' ? 'critical' : 'warning',
      };
    }),
    escalation_ack_minutes: obj.escalation_ack_minutes === undefined ? null : obj.escalation_ack_minutes,
    recovery_healthy_streak: typeof obj.recovery_healthy_streak === 'number' && obj.recovery_healthy_streak >= 1 && obj.recovery_healthy_streak <= 20
      ? obj.recovery_healthy_streak : defaults.recovery_healthy_streak,
    recovery_cooldown_minutes: obj.recovery_cooldown_minutes === undefined ? null : obj.recovery_cooldown_minutes,
  };
}

function rulesFromRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const runError = raw.run_error as Record<string, unknown>;
  const nodeFailed = raw.node_failed as Record<string, unknown>;
  const consecutive = raw.consecutive_failures as Record<string, unknown>;
  const rate = raw.failure_rate as Record<string, unknown>;
  const customRaw = Array.isArray(raw.custom) ? raw.custom : [];
  return {
    run_error: { enabled: Boolean(runError.enabled) },
    node_failed: { enabled: Boolean(nodeFailed.enabled) },
    consecutive_failures: { enabled: consecutive.enabled === undefined ? true : Boolean(consecutive.enabled), threshold: Number(consecutive.threshold) },
    failure_rate: {
      enabled: rate.enabled === undefined ? true : Boolean(rate.enabled),
      window: Number(rate.window), min_samples: Number(rate.min_samples), rate: Number(rate.rate),
    },
    custom: customRaw.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).map((item) => {
      const rule = item as Record<string, unknown>;
      return {
        cid: String(rule.cid ?? '').trim(),
        name: String(rule.name ?? '').trim(),
        enabled: rule.enabled === undefined ? true : Boolean(rule.enabled),
        expression: String(rule.expression ?? ''),
        severity: rule.severity === undefined ? 'warning' : (rule.severity === 'critical' ? 'critical' : 'warning'),
      };
    }),
    escalation_ack_minutes: raw.escalation_ack_minutes === undefined ? null : raw.escalation_ack_minutes,
    recovery_healthy_streak: typeof raw.recovery_healthy_streak === 'number' && raw.recovery_healthy_streak >= 1 && raw.recovery_healthy_streak <= 20
      ? raw.recovery_healthy_streak : 1,
    recovery_cooldown_minutes: raw.recovery_cooldown_minutes === undefined ? null : raw.recovery_cooldown_minutes,
  };
}

const ALERT_COLS = `id, rule_id, graph_id, severity, message, status, first_seen, last_seen,
  last_run_id, count, action, rule_name, escalated_at, assignee`;

function alertFromRow(row: Record<string, unknown>): Alert {
  let action = row.action;
  if (typeof action === 'string') action = JSON.parse(action);
  return {
    id: String(row.id), rule_id: String(row.rule_id), graph_id: String(row.graph_id),
    severity: row.severity === 'warning' ? 'warning' : 'critical',
    message: String(row.message),
    first_seen: String(row.first_seen), last_seen: String(row.last_seen),
    count: Number(row.count),
    status: row.status === 'acknowledged' || row.status === 'resolved' ? row.status : 'open',
    last_run_id: row.last_run_id === null || row.last_run_id === undefined ? null : String(row.last_run_id),
    action: action && typeof action === 'object' && !Array.isArray(action) ? action as Record<string, unknown> : null,
    rule_name: row.rule_name === null || row.rule_name === undefined ? null : String(row.rule_name),
    escalated_at: row.escalated_at === null || row.escalated_at === undefined ? null : String(row.escalated_at),
    assignee: row.assignee === null || row.assignee === undefined ? null : String(row.assignee),
  };
}

const SILENCE_COLS = 'id, rule_id, graph_id, reason, created_by, created_at, expires_at, suppressed_count';

function silenceFromRow(row: Record<string, unknown>): Silence {
  return {
    id: String(row.id),
    rule_id: row.rule_id === null || row.rule_id === undefined ? null : String(row.rule_id),
    graph_id: row.graph_id === null || row.graph_id === undefined ? null : String(row.graph_id),
    reason: String(row.reason),
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    suppressed_count: Number(row.suppressed_count ?? 0),
  };
}

export function isSilenceActive(silence: Silence, now: string = nowIso()): boolean {
  const moment = Date.parse(now);
  const expires = Date.parse(silence.expires_at);
  if (Number.isNaN(moment) || Number.isNaN(expires)) return false;
  return moment < expires;
}

function dateOnlyUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function maybeAutoRotate(schedule: OnCallSchedule, now: Date): OnCallSchedule | null {
  const interval = schedule.rotation_interval_days;
  if (interval === null || interval < 1 || interval > 365) return null;
  if (schedule.members.length < 2 || !schedule.last_rotated_at) return null;
  const lastText = schedule.last_rotated_at.slice(0, 10);
  const lastDate = Date.parse(`${lastText}T00:00:00Z`);
  if (Number.isNaN(lastDate)) return null;
  const today = Date.parse(`${dateOnlyUtc(now)}T00:00:00Z`);
  const elapsedDays = Math.round((today - lastDate) / 86400000);
  if (elapsedDays < 0) return null;
  const steps = Math.floor(elapsedDays / interval);
  if (steps < 1) return null;
  const total = schedule.members.length;
  const boundary = new Date(lastDate + steps * interval * 86400000).toISOString().slice(0, 10);
  return {
    ...schedule,
    index: (schedule.index + steps) % total,
    last_rotated_at: boundary,
  };
}

function currentAssignee(schedule: OnCallSchedule): string | null {
  if (schedule.members.length === 0) return null;
  return schedule.members[schedule.index % schedule.members.length] ?? null;
}

export function onCallProjection(schedule: OnCallSchedule): Record<string, unknown> {
  return {
    members: [...schedule.members],
    index: schedule.index,
    updated_at: schedule.updated_at,
    updated_by: schedule.updated_by,
    rotation_interval_days: schedule.rotation_interval_days,
    last_rotated_at: schedule.last_rotated_at,
    current: currentAssignee(schedule),
  };
}

export class PgMonitoringStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async getAlertChannel(): Promise<AlertChannel> {
    const result = await this.pool.query(
      `SELECT enabled, channel, to_addr, secret, min_severity, updated_at
       FROM alert_notify_settings WHERE tenant_id = $1`,
      [this.tenantId],
    );
    const row = result.rows[0];
    if (!row) {
      return { enabled: false, channel: 'dingtalk', to: '', secret: '', minSeverity: 'critical', updatedAt: '' };
    }
    return {
      enabled: Boolean(row.enabled), channel: String(row.channel), to: String(row.to_addr),
      secret: String(row.secret), minSeverity: String(row.min_severity), updatedAt: String(row.updated_at ?? ''),
    };
  }

  async getAlertChannelDelivery(): Promise<AlertChannelDelivery> {
    const result = await this.pool.query(
      `SELECT last_notified_at, last_error_code, last_error_message
       FROM alert_notify_settings WHERE tenant_id = $1`,
      [this.tenantId],
    );
    const row = result.rows[0];
    if (!row) return { lastNotifiedAt: null, errorCode: null, errorMessage: null };
    return {
      lastNotifiedAt: row.last_notified_at ?? null,
      errorCode: row.last_error_code ?? null,
      errorMessage: row.last_error_message ?? null,
    };
  }

  async updateAlertChannel(raw: Record<string, unknown>): Promise<AlertChannel> {
    const errors = validateAlertChannel(raw);
    if (errors.length > 0) throw new RuleUpdateError(errors.join('；'));
    const channel: AlertChannel = {
      enabled: Boolean(raw.enabled),
      channel: String(raw.channel),
      to: String(raw.to).trim(),
      secret: String(raw.secret),
      minSeverity: String(raw.minSeverity),
      updatedAt: nowIso(),
    };
    await this.pool.query(
      `INSERT INTO alert_notify_settings
        (tenant_id, enabled, channel, to_addr, secret, min_severity, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, channel = EXCLUDED.channel,
         to_addr = EXCLUDED.to_addr, secret = EXCLUDED.secret, min_severity = EXCLUDED.min_severity,
         updated_at = EXCLUDED.updated_at`,
      [this.tenantId, channel.enabled, channel.channel, channel.to, channel.secret, channel.minSeverity, channel.updatedAt],
    );
    return channel;
  }

  async getRules(): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `SELECT config FROM monitoring_rules WHERE tenant_id = $1`, [this.tenantId],
    );
    return normalizeRuleConfig(result.rows[0]?.config);
  }

  async updateRules(raw: unknown): Promise<Record<string, unknown>> {
    const errors = validateRules(raw);
    if (errors.length > 0) throw new RuleUpdateError(errors.join('；'));
    const rules = rulesFromRaw(raw as Record<string, unknown>);
    await this.pool.query(
      `INSERT INTO monitoring_rules (tenant_id, config) VALUES ($1, $2::jsonb)
       ON CONFLICT (tenant_id) DO UPDATE SET config = EXCLUDED.config`,
      [this.tenantId, JSON.stringify(rules)],
    );
    return rules;
  }

  private async decorateAlert(client: PoolClient, alert: Alert, rules: Record<string, unknown>, now: string): Promise<Alert> {
    const minutes = rules.escalation_ack_minutes;
    if (alert.status !== 'open' || alert.severity !== 'warning' || !minutes || alert.escalated_at !== null) return alert;
    const base = alert.first_seen || alert.last_seen;
    const elapsed = (Date.parse(now) - Date.parse(base)) / 1000;
    if (Number.isNaN(elapsed) || elapsed < Number(minutes) * 60) return alert;
    await client.query(
      `UPDATE monitoring_alerts SET severity = 'critical', escalated_at = $1
       WHERE id = $2 AND tenant_id = $3`,
      [now, alert.id, this.tenantId],
    );
    return { ...alert, severity: 'critical', escalated_at: now };
  }

  async listAlerts(status?: string | null): Promise<Alert[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = status
        ? await client.query(
          `SELECT ${ALERT_COLS} FROM monitoring_alerts WHERE tenant_id = $1 AND status = $2 ORDER BY first_seen DESC`,
          [this.tenantId, status],
        )
        : await client.query(
          `SELECT ${ALERT_COLS} FROM monitoring_alerts WHERE tenant_id = $1 ORDER BY first_seen DESC`,
          [this.tenantId],
        );
      const rules = await this.getRules();
      const now = nowIso();
      const alerts: Alert[] = [];
      for (const row of result.rows) {
        alerts.push(await this.decorateAlert(client, alertFromRow(row), rules, now));
      }
      await client.query('COMMIT');
      return alerts;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getAlert(alertId: string): Promise<Alert | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `SELECT ${ALERT_COLS} FROM monitoring_alerts WHERE id = $1 AND tenant_id = $2`,
        [alertId, this.tenantId],
      );
      if (!result.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const rules = await this.getRules();
      const alert = await this.decorateAlert(client, alertFromRow(result.rows[0]), rules, nowIso());
      await client.query('COMMIT');
      return alert;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async acknowledgeAlert(alertId: string): Promise<Alert | false | null> {
    const result = await this.pool.query(
      `SELECT status FROM monitoring_alerts WHERE id = $1 AND tenant_id = $2`,
      [alertId, this.tenantId],
    );
    if (!result.rows[0]) return null;
    if (result.rows[0].status !== 'open') return false;
    await this.pool.query(
      `UPDATE monitoring_alerts SET status = 'acknowledged' WHERE id = $1 AND tenant_id = $2`,
      [alertId, this.tenantId],
    );
    return this.getAlert(alertId);
  }

  async resolveAlert(alertId: string): Promise<Alert | false | null> {
    const result = await this.pool.query(
      `SELECT status FROM monitoring_alerts WHERE id = $1 AND tenant_id = $2`,
      [alertId, this.tenantId],
    );
    if (!result.rows[0]) return null;
    if (result.rows[0].status === 'resolved') return false;
    await this.pool.query(
      `UPDATE monitoring_alerts SET status = 'resolved' WHERE id = $1 AND tenant_id = $2`,
      [alertId, this.tenantId],
    );
    return this.getAlert(alertId);
  }

  async createSilence(input: { rule_id: string | null; graph_id: string | null; duration_minutes: number; reason: string; created_by: string }): Promise<Silence> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const createdBase = new Date();
      const now = `${createdBase.toISOString().replace('Z', '')}+00:00`;
      await client.query(
        `DELETE FROM monitoring_silences WHERE tenant_id = $1 AND expires_at <= $2`,
        [this.tenantId, now],
      );
      const seqResult = await client.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
      const id = `sil-${Number(seqResult.rows[0]!.seq)}`;
      const expires = new Date(createdBase.getTime() + input.duration_minutes * 60000)
        .toISOString().replace('Z', '000+00:00');
      await client.query(
        `INSERT INTO monitoring_silences
          (id, tenant_id, rule_id, graph_id, reason, created_by, created_at, expires_at, suppressed_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0)`,
        [id, this.tenantId, input.rule_id, input.graph_id, input.reason, input.created_by, now, expires],
      );
      await client.query(
        `DELETE FROM monitoring_silences WHERE tenant_id = $1 AND id IN
          (SELECT id FROM monitoring_silences WHERE tenant_id = $1
           ORDER BY created_at ASC, id ASC LIMIT GREATEST(
             (SELECT COUNT(*) FROM monitoring_silences WHERE tenant_id = $1) - 100, 0))`,
        [this.tenantId],
      );
      const row = await client.query(
        `SELECT ${SILENCE_COLS} FROM monitoring_silences WHERE tenant_id = $1 AND id = $2`,
        [this.tenantId, id],
      );
      await client.query('COMMIT');
      return silenceFromRow(row.rows[0]!);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listSilences(active?: boolean | null): Promise<Silence[]> {
    const result = await this.pool.query(
      `SELECT ${SILENCE_COLS} FROM monitoring_silences WHERE tenant_id = $1 ORDER BY created_at ASC, id ASC`,
      [this.tenantId],
    );
    const items = result.rows.map(silenceFromRow);
    if (active === undefined || active === null) return items;
    const now = nowIso();
    return items.filter((item) => isSilenceActive(item, now) === active);
  }

  async deleteSilence(silenceId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM monitoring_silences WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, silenceId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async updateSilence(
    silenceId: string,
    updates: { reason?: string; rule_id?: string | null; graph_id?: string | null; expires_at?: string },
  ): Promise<Silence | null> {
    const keys = Object.keys(updates);
    const now = nowIso();
    if (keys.length > 0) {
      const assignments = keys.map((key, index) => `${key} = $${index + 1}`).join(', ');
      const values = keys.map((key) => (updates as Record<string, unknown>)[key]);
      const result = await this.pool.query(
        `UPDATE monitoring_silences SET ${assignments}
         WHERE tenant_id = $${keys.length + 1} AND id = $${keys.length + 2} AND expires_at > $${keys.length + 3}`,
        [...values, this.tenantId, silenceId, now],
      );
      if ((result.rowCount ?? 0) === 0) return null;
    }
    const row = await this.pool.query(
      `SELECT ${SILENCE_COLS} FROM monitoring_silences
       WHERE tenant_id = $1 AND id = $2 AND expires_at > $3`,
      [this.tenantId, silenceId, now],
    );
    return row.rows[0] ? silenceFromRow(row.rows[0]) : null;
  }

  private onCallFromRow(row: Record<string, unknown> | undefined): OnCallSchedule {
    if (!row) {
      return { members: [], index: 0, updated_at: null, updated_by: null, rotation_interval_days: null, last_rotated_at: null };
    }
    let members = row.members;
    if (typeof members === 'string') members = JSON.parse(members);
    return {
      members: Array.isArray(members) ? members.map(String) : [],
      index: Number(row.rot_index ?? 0),
      updated_at: row.updated_at === null || row.updated_at === undefined ? null : String(row.updated_at),
      updated_by: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
      rotation_interval_days: row.rotation_interval_days === null || row.rotation_interval_days === undefined ? null : Number(row.rotation_interval_days),
      last_rotated_at: row.last_rotated_at === null || row.last_rotated_at === undefined ? null : String(row.last_rotated_at),
    };
  }

  private async onCallRow(client: Pool | PoolClient): Promise<Record<string, unknown> | undefined> {
    const result = await client.query(
      `SELECT tenant_id, members, rot_index, updated_at, updated_by, rotation_interval_days, last_rotated_at
       FROM monitoring_oncall WHERE tenant_id = $1`,
      [this.tenantId],
    );
    return result.rows[0];
  }

  async getOnCall(): Promise<OnCallSchedule> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const schedule = this.onCallFromRow(await this.onCallRow(client));
      const rotated = maybeAutoRotate(schedule, new Date());
      if (rotated) {
        await client.query(
          `UPDATE monitoring_oncall SET rot_index = $1, last_rotated_at = $2 WHERE tenant_id = $3`,
          [rotated.index, rotated.last_rotated_at, this.tenantId],
        );
      }
      const row = await this.onCallRow(client);
      await client.query('COMMIT');
      return this.onCallFromRow(row);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async setOnCall(members: string[], updatedBy: string, rotationIntervalDays: number | null): Promise<OnCallSchedule> {
    const deduped = [...new Set(members.map((member) => member.trim()).filter((member) => member.length > 0))];
    const nowDate = new Date();
    const now = nowIso();
    const lastRotated = rotationIntervalDays !== null ? dateOnlyUtc(nowDate) : null;
    await this.pool.query(
      `INSERT INTO monitoring_oncall
        (tenant_id, members, rot_index, updated_at, updated_by, rotation_interval_days, last_rotated_at)
       VALUES ($1, $2::jsonb, 0, $3, $4, $5, $6)
       ON CONFLICT (tenant_id) DO UPDATE SET members = EXCLUDED.members, rot_index = 0,
         updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by,
         rotation_interval_days = EXCLUDED.rotation_interval_days, last_rotated_at = EXCLUDED.last_rotated_at`,
      [this.tenantId, JSON.stringify(deduped), now, updatedBy, rotationIntervalDays, lastRotated],
    );
    return this.onCallFromRow(await this.onCallRow(this.pool));
  }

  async rotateOnCall(updatedBy: string): Promise<OnCallSchedule> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = this.onCallFromRow(await this.onCallRow(client));
      const total = current.members.length;
      if (total === 0) throw new OnCallEmptyError();
      const nowDate = new Date();
      const newIndex = (current.index + 1) % total;
      const lastRotated = current.rotation_interval_days !== null ? dateOnlyUtc(nowDate) : current.last_rotated_at;
      await client.query(
        `UPDATE monitoring_oncall SET rot_index = $1, updated_at = $2, updated_by = $3, last_rotated_at = $4
         WHERE tenant_id = $5`,
        [newIndex, nowIso(), updatedBy, lastRotated, this.tenantId],
      );
      const row = await this.onCallRow(client);
      await client.query('COMMIT');
      return this.onCallFromRow(row);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
