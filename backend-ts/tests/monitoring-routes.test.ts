import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

const RULES_VALID = {
  run_error: { enabled: true },
  node_failed: { enabled: true },
  consecutive_failures: { enabled: true, threshold: 5 },
  failure_rate: { enabled: true, window: 15, min_samples: 4, rate: 0.4 },
  custom: [],
  escalation_ack_minutes: 1,
  recovery_healthy_streak: 1,
  recovery_cooldown_minutes: null,
};

const CHANNEL_VALID = {
  enabled: true, channel: 'dingtalk', to: 'https://oapi.dingtalk.com/robot/send?access_token=x',
  secret: 'SEC1234abcd', minSeverity: 'critical',
};

describe('Monitoring routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_monitoring_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };
  let operatorA: { authorization: string };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);

    const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace('Z', '+00:00');
    const older = new Date(Date.now() - 4 * 3600 * 1000).toISOString().replace('Z', '+00:00');
    const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString().replace('Z', '+00:00');
    await pool.query(
      `INSERT INTO monitoring_alerts
        (id, tenant_id, rule_id, graph_id, severity, message, status, first_seen, last_seen, last_run_id, count, action, rule_name, escalated_at, assignee)
       VALUES
        ('alt-1', 't1', 'run_error', 'g1', 'warning', '运行异常', 'open', $1, $1, 'run-1', 2, NULL, NULL, NULL, 'alice'),
        ('alt-2', 't1', 'node_failed', 'g1', 'critical', '节点失败', 'open', $2, $2, 'run-2', 1, NULL, '节点失败告警', NULL, 'bob'),
        ('alt-3', 't1', 'run_error', 'g2', 'critical', '已确认告警', 'acknowledged', $3, $3, 'run-3', 1, NULL, NULL, NULL, NULL),
        ('alt-4', 't2', 'run_error', 'g9', 'warning', '他租户告警', 'open', $1, $1, 'run-9', 1, NULL, NULL, NULL, NULL)`,
      [old, older, recent],
    );

    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
    });
    const login = async (username: string, password: string) => {
      const resp = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(resp.statusCode).toBe(200);
      return { authorization: `Bearer ${resp.json().token as string}` };
    };
    adminA = await login('admin-a', 'admin123');
    adminB = await login('admin-b', 'admin123');
    viewerA = await login('viewer-a', 'viewer123');
    operatorA = await login('operator-a', 'operator123');
  }, 120000);

  afterAll(async () => {
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('gets default/updated monitoring rules and lazily escalates old warning alerts', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/rules' })).statusCode).toBe(401);
    const initial = await built.app.inject({ method: 'GET', url: '/api/monitoring/rules', headers: viewerA });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      run_error: { enabled: true }, node_failed: { enabled: true },
      consecutive_failures: { enabled: true, threshold: 3 },
      failure_rate: { enabled: true, window: 20, min_samples: 5, rate: 0.5 },
      custom: [], escalation_ack_minutes: null, recovery_healthy_streak: 1, recovery_cooldown_minutes: null,
    });

    expect((await built.app.inject({ method: 'PUT', url: '/api/monitoring/rules', headers: viewerA, payload: RULES_VALID })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'PUT', url: '/api/monitoring/rules', headers: operatorA, payload: RULES_VALID })).statusCode).toBe(403);
    const bad = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/rules', headers: adminA, payload: { run_error: { enabled: true } },
    });
    expect(bad.statusCode).toBe(422);
    expect(String(bad.json().detail)).toContain('缺少规则段');
    const updated = await built.app.inject({ method: 'PUT', url: '/api/monitoring/rules', headers: adminA, payload: RULES_VALID });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual(RULES_VALID);
    const fetched = await built.app.inject({ method: 'GET', url: '/api/monitoring/rules', headers: adminA });
    expect(fetched.json()).toEqual(RULES_VALID);

    const alerts = await built.app.inject({ method: 'GET', url: '/api/alerts?status=open', headers: viewerA });
    expect(alerts.statusCode).toBe(200);
    const items = (alerts.json() as { items: Array<Record<string, unknown>> }).items;
    const escalated = items.find((item) => item.id === 'alt-1')!;
    expect(escalated.severity).toBe('critical');
    expect(escalated.escalated_at).toBeTruthy();
    const other = items.find((item) => item.id === 'alt-2')!;
    expect(other.escalated_at).toBeNull();
    const row = await pool.query(`SELECT severity, escalated_at FROM monitoring_alerts WHERE id = 'alt-1'`);
    expect(row.rows[0].severity).toBe('critical');
    expect(row.rows[0].escalated_at).toBeTruthy();
    const t2 = await built.app.inject({ method: 'GET', url: '/api/monitoring/rules', headers: adminB });
    expect(t2.json().escalation_ack_minutes).toBeNull();
  });

  it('handles alert channel defaults, validation, secret masking and delivery status', async () => {
    const initial = await built.app.inject({ method: 'GET', url: '/api/monitoring/alert-channel', headers: viewerA });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      enabled: false, channel: 'dingtalk', to: '', secret: '', minSeverity: 'critical', updatedAt: '', lastDelivery: null,
    });

    for (const headers of [viewerA, operatorA]) {
      expect((await built.app.inject({ method: 'PUT', url: '/api/monitoring/alert-channel', headers, payload: CHANNEL_VALID })).statusCode).toBe(403);
    }
    const invalid = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA, payload: { ...CHANNEL_VALID, to: 'not-a-url' },
    });
    expect(invalid.statusCode).toBe(422);
    expect(String(invalid.json().detail)).toContain('URL');
    const onlySecretChannels = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA,
      payload: { ...CHANNEL_VALID, channel: 'webhook', secret: 'abc' },
    });
    expect(onlySecretChannels.statusCode).toBe(422);
    expect(String(onlySecretChannels.json().detail)).toContain('仅钉钉和飞书');

    const saved = await built.app.inject({ method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA, payload: CHANNEL_VALID });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      enabled: true, channel: 'dingtalk', to: CHANNEL_VALID.to, secret: '***abcd',
      minSeverity: 'critical', lastDelivery: null,
    });
    expect(saved.json().updatedAt).toBeTruthy();
    expect(JSON.stringify(saved.json())).not.toContain('SEC1234abcd');
    const stored = await pool.query(`SELECT secret, to_addr FROM alert_notify_settings WHERE tenant_id = 't1'`);
    expect(stored.rows[0]).toEqual({ secret: 'SEC1234abcd', to_addr: CHANNEL_VALID.to });

    const keep = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA,
      payload: { ...CHANNEL_VALID, to: 'https://oapi.dingtalk.com/robot/send?access_token=y', secret: '***abcd' },
    });
    expect(keep.statusCode).toBe(200);
    expect(keep.json().secret).toBe('***abcd');
    expect((await pool.query(`SELECT secret FROM alert_notify_settings WHERE tenant_id = 't1'`)).rows[0].secret).toBe('SEC1234abcd');

    await pool.query(
      `UPDATE alert_notify_settings SET last_notified_at = '2026-12-24T01:00:00+00:00',
         last_error_code = 'E_CURL', last_error_message = 'network down' WHERE tenant_id = 't1'`,
    );
    const withDelivery = await built.app.inject({ method: 'GET', url: '/api/monitoring/alert-channel', headers: viewerA });
    expect(withDelivery.json().lastDelivery).toEqual({
      lastNotifiedAt: '2026-12-24T01:00:00+00:00', errorCode: 'E_CURL', errorMessage: 'network down',
    });

    const cleared = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA,
      payload: { ...CHANNEL_VALID, secret: '' },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().secret).toBe('');
    expect((await pool.query(`SELECT secret FROM alert_notify_settings WHERE tenant_id = 't1'`)).rows[0].secret).toBe('');

    const draft = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/alert-channel', headers: adminA,
      payload: { enabled: false, channel: 'webhook', to: '', secret: '', minSeverity: 'warning' },
    });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().enabled).toBe(false);
  });

  it('creates, lists, updates and deletes silences with expiry filtering', async () => {
    const invalid = await built.app.inject({
      method: 'POST', url: '/api/monitoring/silences', headers: adminA,
      payload: { duration_minutes: 0, reason: '  ', rule_id: 5 },
    });
    expect(invalid.statusCode).toBe(422);
    expect(String(invalid.json().detail)).toContain('duration_minutes');
    expect((await built.app.inject({ method: 'POST', url: '/api/monitoring/silences', headers: viewerA, payload: { duration_minutes: 10, reason: 'x' } })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/monitoring/silences', headers: operatorA, payload: { duration_minutes: 10, reason: 'x' } })).statusCode).toBe(403);

    const created = await built.app.inject({
      method: 'POST', url: '/api/monitoring/silences', headers: adminA,
      payload: { rule_id: ' node_failed ', duration_minutes: 60, reason: '  maintenance  ' },
    });
    expect(created.statusCode).toBe(201);
    const silence = created.json() as Record<string, unknown>;
    expect(String(silence.id)).toMatch(/^sil-\d+$/);
    expect(silence).toMatchObject({
      rule_id: 'node_failed', graph_id: null, reason: 'maintenance', created_by: 'admin-a', suppressed_count: 0, active: true,
    });

    const expiredAt = new Date(Date.now() - 3600 * 1000).toISOString().replace('Z', '+00:00');
    await pool.query(
      `INSERT INTO monitoring_silences (id, tenant_id, rule_id, graph_id, reason, created_by, created_at, expires_at, suppressed_count)
       VALUES ('sil-expired', 't1', NULL, NULL, '旧静默', 'admin-a', $1, $2, 0)`,
      [expiredAt, expiredAt],
    );

    const all = await built.app.inject({ method: 'GET', url: '/api/monitoring/silences', headers: viewerA });
    expect(all.statusCode).toBe(200);
    const allItems = (all.json() as { items: Array<Record<string, unknown>> }).items;
    expect(allItems.map((item) => item.id)).toContain('sil-expired');
    expect(allItems.find((item) => item.id === 'sil-expired')!.active).toBe(false);
    expect(allItems.find((item) => item.id === silence.id)!.active).toBe(true);
    const activeOnly = await built.app.inject({ method: 'GET', url: '/api/monitoring/silences?active=true', headers: viewerA });
    expect((activeOnly.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([silence.id]);
    const inactiveOnly = await built.app.inject({ method: 'GET', url: '/api/monitoring/silences?active=false', headers: viewerA });
    expect((inactiveOnly.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['sil-expired']);
    const badActive = await built.app.inject({ method: 'GET', url: '/api/monitoring/silences?active=maybe', headers: viewerA });
    expect(badActive.statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/monitoring/silences' })).statusCode).toBe(401);

    const emptyUpdate = await built.app.inject({
      method: 'PUT', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA, payload: {},
    });
    expect(emptyUpdate.statusCode).toBe(422);
    expect(String(emptyUpdate.json().detail)).toContain('至少提供一个可更新字段');
    const both = await built.app.inject({
      method: 'PUT', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA,
      payload: { rule_id: 'a', graph_id: 'b' },
    });
    expect(both.statusCode).toBe(422);
    expect(String(both.json().detail)).toContain('不得同时指定');
    const past = await built.app.inject({
      method: 'PUT', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA,
      payload: { expires_at: '2020-01-01T00:00:00+00:00' },
    });
    expect(past.statusCode).toBe(422);
    expect(String(past.json().detail)).toContain('必须是未来时刻');
    const future = new Date(Date.now() + 3600 * 1000).toISOString();
    const updated = await built.app.inject({
      method: 'PUT', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA,
      payload: { reason: '  updated  ', graph_id: 'g1', rule_id: null, expires_at: future },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ reason: 'updated', rule_id: null, graph_id: 'g1', active: true });
    expect((await built.app.inject({
      method: 'PUT', url: '/api/monitoring/silences/sil-expired', headers: adminA, payload: { reason: 'x' },
    })).statusCode).toBe(404);
    expect((await built.app.inject({
      method: 'PUT', url: `/api/monitoring/silences/${String(silence.id)}`, headers: viewerA, payload: { reason: 'x' },
    })).statusCode).toBe(403);

    expect((await built.app.inject({ method: 'DELETE', url: `/api/monitoring/silences/${String(silence.id)}`, headers: viewerA })).statusCode).toBe(403);
    const deleted = await built.app.inject({ method: 'DELETE', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ id: silence.id, deleted: true });
    const again = await built.app.inject({ method: 'DELETE', url: `/api/monitoring/silences/${String(silence.id)}`, headers: adminA });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toEqual({ detail: `静默规则不存在：${String(silence.id)}` });
  });

  it('manages on-call schedule, manual rotation, lazy auto-rotation and empty rotate 409', async () => {
    const empty = await built.app.inject({ method: 'GET', url: '/api/monitoring/on-call', headers: viewerA });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      members: [], index: 0, updated_at: null, updated_by: null,
      rotation_interval_days: null, last_rotated_at: null, current: null,
    });
    expect((await built.app.inject({ method: 'POST', url: '/api/monitoring/on-call/rotate', headers: adminA })).statusCode).toBe(409);
    expect((await built.app.inject({ method: 'POST', url: '/api/monitoring/on-call/rotate', headers: adminB })).statusCode).toBe(409);

    for (const payload of [{ members: [] }, { members: ['alice', ' '] }, { members: ['alice'], rotationIntervalDays: 0 }]) {
      expect((await built.app.inject({ method: 'PUT', url: '/api/monitoring/on-call', headers: adminA, payload })).statusCode).toBe(422);
    }
    for (const headers of [viewerA, operatorA]) {
      expect((await built.app.inject({ method: 'PUT', url: '/api/monitoring/on-call', headers, payload: { members: ['a'] } })).statusCode).toBe(403);
    }
    const set = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/on-call', headers: adminA,
      payload: { members: [' alice ', 'bob', 'alice'], rotationIntervalDays: 2 },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({
      members: ['alice', 'bob'], index: 0, updated_by: 'admin-a', rotation_interval_days: 2, current: 'alice',
    });
    expect(set.json().last_rotated_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const rotated = await built.app.inject({ method: 'POST', url: '/api/monitoring/on-call/rotate', headers: adminA });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json()).toMatchObject({ index: 1, current: 'bob', updated_by: 'admin-a' });
    const rotated2 = await built.app.inject({ method: 'POST', url: '/api/monitoring/on-call/rotate', headers: adminA });
    expect(rotated2.json()).toMatchObject({ index: 0, current: 'alice' });

    // 惰性按日轮换：3 人 2 天间隔、基准 10 天前 => steps=5 => index=(0+5)%3=2
    await pool.query(
      `UPDATE monitoring_oncall SET members = '["a","b","c"]'::jsonb, rot_index = 0, rotation_interval_days = 2,
         last_rotated_at = to_char((now() AT TIME ZONE 'UTC') - interval '10 days', 'YYYY-MM-DD')
       WHERE tenant_id = 't1'`,
    );
    const auto = await built.app.inject({ method: 'GET', url: '/api/monitoring/on-call', headers: viewerA });
    expect(auto.statusCode).toBe(200);
    expect(auto.json().index).toBe(2);
    expect(auto.json().current).toBe('c');
    const autoAgain = await built.app.inject({ method: 'GET', url: '/api/monitoring/on-call', headers: viewerA });
    expect(autoAgain.json().index).toBe(2);
    expect(autoAgain.json().current).toBe('c');
    const clearedInterval = await built.app.inject({
      method: 'PUT', url: '/api/monitoring/on-call', headers: adminA, payload: { members: ['x', 'y'] },
    });
    expect(clearedInterval.json()).toMatchObject({
      members: ['x', 'y'], index: 0, rotation_interval_days: null, last_rotated_at: null, current: 'x',
    });
  });

  it('lists alerts with filters and handles acknowledge/resolve transitions and permissions', async () => {
    const badStatus = await built.app.inject({ method: 'GET', url: '/api/alerts?status=bad', headers: viewerA });
    expect(badStatus.statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/alerts' })).statusCode).toBe(401);
    const all = await built.app.inject({ method: 'GET', url: '/api/alerts', headers: viewerA });
    expect(all.statusCode).toBe(200);
    const items = (all.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual(['alt-3', 'alt-1', 'alt-2']);
    expect(items[2]).toMatchObject({
      id: 'alt-2', rule_id: 'node_failed', graph_id: 'g1', severity: 'critical', message: '节点失败',
      status: 'open', last_run_id: 'run-2', count: 1, action: null, rule_name: '节点失败告警',
      escalated_at: null, assignee: 'bob',
    });

    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-404/acknowledge', headers: operatorA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-1/acknowledge', headers: viewerA })).statusCode).toBe(403);
    const acked = await built.app.inject({ method: 'POST', url: '/api/alerts/alt-1/acknowledge', headers: operatorA });
    expect(acked.statusCode).toBe(200);
    expect(acked.json().status).toBe('acknowledged');
    const ackAgain = await built.app.inject({ method: 'POST', url: '/api/alerts/alt-1/acknowledge', headers: operatorA });
    expect(ackAgain.statusCode).toBe(409);
    expect(ackAgain.json()).toEqual({ detail: '该告警已确认或已关闭，不能重复确认' });
    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-3/acknowledge', headers: operatorA })).statusCode).toBe(409);

    const resolved = await built.app.inject({ method: 'POST', url: '/api/alerts/alt-2/resolve', headers: operatorA });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().status).toBe('resolved');
    const resolveAgain = await built.app.inject({ method: 'POST', url: '/api/alerts/alt-2/resolve', headers: operatorA });
    expect(resolveAgain.statusCode).toBe(409);
    expect(resolveAgain.json()).toEqual({ detail: '该告警已关闭，重复提交不生效' });
    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-404/resolve', headers: operatorA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-2/resolve', headers: viewerA })).statusCode).toBe(403);

    const filtered = await built.app.inject({ method: 'GET', url: '/api/alerts?status=resolved', headers: viewerA });
    const resolvedItems = (filtered.json() as { items: Array<{ id: string }> }).items;
    expect(resolvedItems.map((item) => item.id)).toEqual(['alt-2']);

    const t2List = await built.app.inject({ method: 'GET', url: '/api/alerts', headers: adminB });
    expect((t2List.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['alt-4']);
    expect((await built.app.inject({ method: 'POST', url: '/api/alerts/alt-4/acknowledge', headers: operatorA })).statusCode).toBe(404);
  });
});
