import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { validateRules } from '../src/monitoring/rules.js';
import { RULE_TEMPLATES } from '../src/monitoring/rule_templates.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

const VALID_CONFIG = {
  run_error: { enabled: true },
  node_failed: { enabled: true },
  consecutive_failures: { enabled: true, threshold: 3 },
  failure_rate: { enabled: true, window: 20, min_samples: 5, rate: 0.5 },
  custom: [],
  escalation_ack_minutes: null,
  recovery_healthy_streak: 1,
  recovery_cooldown_minutes: null,
};

const messagePayload = (overrides: Record<string, unknown> = {}) => ({
  name: '审批提醒',
  kind: 'approval',
  subject: '[Atlas] 审批待处理：{{title}}',
  body: '节点 {{node_id}}\n说明 {{summary}}\n指定 {{approver}}',
  variables: ['title', 'node_id', 'summary', 'approver'],
  ...overrides,
});

describe('Message and alert-rule template routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_templates_${suffix}`;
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

  it('builds four valid built-in rule templates with complete configs', () => {
    expect(RULE_TEMPLATES.map((tpl) => tpl.id)).toEqual([
      'default-balanced', 'strict-sre', 'demo-lenient', 'custom-quickstart',
    ]);
    for (const tpl of RULE_TEMPLATES) {
      expect(tpl.name.trim()).toBeTruthy();
      expect(tpl.description.trim()).toBeTruthy();
      expect(tpl.tags.length).toBeGreaterThan(0);
      expect(validateRules(tpl.config)).toEqual([]);
    }
    expect(RULE_TEMPLATES[3]!.config.custom).toHaveLength(2);
  });

  it('supports message template CRUD, validation, kind filter and tenant isolation', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/message-templates' })).statusCode).toBe(401);

    const created = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA, payload: messagePayload(),
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as Record<string, unknown>;
    expect(body.id).toBe('mtpl-1');
    expect(body.variables).toEqual(['title', 'node_id', 'summary', 'approver']);
    expect(body.created_at).toBe(body.updated_at);

    const dup = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA, payload: messagePayload(),
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toEqual({
      detail: {
        code: 'MESSAGE_TEMPLATE_NAME_CONFLICT',
        message: '消息模板名称已存在：审批提醒',
        params: { name: '审批提醒' },
      },
    });

    const bad = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA,
      payload: messagePayload({ name: '坏模板', body: '正文 {{ghost}}', variables: ['title'] }),
    });
    expect(bad.statusCode).toBe(422);
    expect(String(bad.json().detail)).toContain('未声明变量 ghost');
    const badKind = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA, payload: messagePayload({ name: 'x', kind: 'sms' }),
    });
    expect(badKind.statusCode).toBe(422);
    expect(String(badKind.json().detail)).toContain('approval 或 alert');
    const badVars = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA,
      payload: messagePayload({ name: 'y', subject: 's', body: 'b', variables: ['1bad', 'ok', 'ok'] }),
    });
    expect(badVars.statusCode).toBe(422);
    expect(String(badVars.json().detail)).toContain('不合法');
    expect(String(badVars.json().detail)).toContain('重复');

    const second = await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: operatorA,
      payload: messagePayload({
        name: '告警提醒', kind: 'alert', subject: '[Atlas告警] {{title}}',
        body: '图 {{graph_id}} 运行 {{run_id}}', variables: ['title', 'graph_id', 'run_id'],
      }),
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().id).toBe('mtpl-2');

    const list = await built.app.inject({ method: 'GET', url: '/api/message-templates', headers: viewerA });
    expect(list.statusCode).toBe(200);
    const items = (list.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual(['mtpl-2', 'mtpl-1']);
    expect('body' in items[0]!).toBe(false);
    expect(items[1]!.subject).toBe('[Atlas] 审批待处理：{{title}}');
    const alerts = await built.app.inject({ method: 'GET', url: '/api/message-templates?kind=alert', headers: viewerA });
    expect((alerts.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['mtpl-2']);
    const approvals = await built.app.inject({ method: 'GET', url: '/api/message-templates?kind=approval', headers: viewerA });
    expect((approvals.json() as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual(['mtpl-1']);

    const detail = await built.app.inject({ method: 'GET', url: '/api/message-templates/mtpl-1', headers: viewerA });
    expect(detail.statusCode).toBe(200);
    expect(String(detail.json().body)).toContain('{{node_id}}');

    const updated = await built.app.inject({
      method: 'PUT', url: '/api/message-templates/mtpl-1', headers: operatorA,
      payload: messagePayload({ name: '审批提醒改', body: '新正文 {{title}}', variables: ['title'] }),
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().name).toBe('审批提醒改');
    expect(updated.json().id).toBe('mtpl-1');
    expect(updated.json().updated_at).not.toBe(updated.json().created_at);

    const conflict = await built.app.inject({
      method: 'PUT', url: '/api/message-templates/mtpl-1', headers: operatorA,
      payload: messagePayload({ name: '告警提醒', subject: 's', body: 'b', variables: [] }),
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().detail.params).toEqual({ name: '告警提醒' });
    const unknown = await built.app.inject({
      method: 'PUT', url: '/api/message-templates/mtpl-999', headers: operatorA,
      payload: messagePayload({ name: '无主', subject: 's', body: 'b', variables: [] }),
    });
    expect(unknown.statusCode).toBe(404);

    expect((await built.app.inject({
      method: 'POST', url: '/api/message-templates', headers: viewerA, payload: messagePayload({ name: 'viewer' }),
    })).statusCode).toBe(403);
    const other = await built.app.inject({ method: 'GET', url: '/api/message-templates', headers: adminB });
    expect(other.json()).toEqual({ items: [] });
    expect((await built.app.inject({ method: 'GET', url: '/api/message-templates/mtpl-1', headers: adminB })).statusCode).toBe(404);

    const deleted = await built.app.inject({ method: 'DELETE', url: '/api/message-templates/mtpl-1', headers: operatorA });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'GET', url: '/api/message-templates/mtpl-1', headers: operatorA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/message-templates/mtpl-1', headers: operatorA })).statusCode).toBe(404);
  });

  it('merges built-in and user alert-rule templates with admin-only writes', async () => {
    const initial = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates', headers: viewerA });
    expect(initial.statusCode).toBe(200);
    const initialItems = (initial.json() as { items: Array<Record<string, unknown>> }).items;
    expect(initialItems.map((item) => item.id)).toEqual([
      'default-balanced', 'strict-sre', 'demo-lenient', 'custom-quickstart',
    ]);
    expect(initialItems.every((item) => item.source === 'builtin' && !('config' in item))).toBe(true);

    const strict = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/strict-sre', headers: viewerA });
    expect(strict.statusCode).toBe(200);
    expect(strict.json()).toMatchObject({ id: 'strict-sre', source: 'builtin', config: {
      consecutive_failures: { enabled: true, threshold: 2 },
      failure_rate: { enabled: true, window: 10, min_samples: 3, rate: 0.3 },
      escalation_ack_minutes: 15, recovery_healthy_streak: 2, recovery_cooldown_minutes: 30,
    } });
    const quickstart = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/custom-quickstart', headers: viewerA });
    expect((quickstart.json().config.custom as unknown[]).length).toBe(2);
    const missing = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/nope', headers: viewerA });
    expect(missing.statusCode).toBe(404);
    expect(String(missing.json().detail)).toContain('nope');

    const create = (name: string, headers = adminA, overrides: Record<string, unknown> = {}) =>
      built.app.inject({
        method: 'POST', url: '/api/alert-rule-templates', headers,
        payload: { name, description: 'd', tags: ['ops'], config: VALID_CONFIG, ...overrides },
      });
    expect((await create('v', viewerA)).statusCode).toBe(403);
    expect((await create('op', operatorA)).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'POST', url: '/api/alert-rule-templates', payload: { name: 'x' } })).statusCode).toBe(401);

    const bad = await create('bad-rule', adminA, { config: { run_error: { enabled: true } } });
    expect(bad.statusCode).toBe(422);
    expect(String(bad.json().detail)).toContain('缺少规则段');
    const empty = await create('  ');
    expect(empty.statusCode).toBe(422);
    expect(String(empty.json().detail)).toContain('模板名称不能为空');
    const badExpr = await create('bad-expr', adminA, { config: {
      ...VALID_CONFIG,
      custom: [{ cid: 'c1', name: 'n', enabled: true, expression: '{{failedCount}} >', severity: 'warning' }],
    } });
    expect(badExpr.statusCode).toBe(422);
    expect(String(badExpr.json().detail)).toContain('custom[0].expression');

    const created = await create('my-rule');
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ id: 'urt-1', source: 'user', tags: ['ops'], config: VALID_CONFIG });
    expect(created.json().created_at).toBeTruthy();
    const dup = await create('my-rule');
    expect(dup.statusCode).toBe(409);
    expect(String(dup.json().detail)).toContain('my-rule');

    const merged = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates', headers: viewerA });
    const items = (merged.json() as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((item) => item.id)).toEqual([
      'urt-1', 'default-balanced', 'strict-sre', 'demo-lenient', 'custom-quickstart',
    ]);
    expect(items[0]).toMatchObject({ id: 'urt-1', source: 'user' });
    expect('config' in items[0]!).toBe(false);
    const userDetail = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/urt-1', headers: viewerA });
    expect(userDetail.json()).toMatchObject({ id: 'urt-1', source: 'user', config: VALID_CONFIG, created_at: created.json().created_at });

    const original = created.json();
    const newConfig = { ...VALID_CONFIG, consecutive_failures: { enabled: true, threshold: 5 } };
    const updated = await built.app.inject({
      method: 'PUT', url: '/api/alert-rule-templates/urt-1', headers: adminA,
      payload: { name: 'my-rule-2', description: 'e', tags: ['sre'], config: newConfig },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id: 'urt-1', name: 'my-rule-2', source: 'user', created_at: original.created_at });
    expect(updated.json().config.consecutive_failures.threshold).toBe(5);
    expect((await built.app.inject({
      method: 'PUT', url: '/api/alert-rule-templates/strict-sre', headers: adminA,
      payload: { name: 'x', description: '', tags: [], config: VALID_CONFIG },
    })).statusCode).toBe(404);
    expect((await built.app.inject({
      method: 'PUT', url: '/api/alert-rule-templates/urt-99', headers: adminA,
      payload: { name: 'x', description: '', tags: [], config: VALID_CONFIG },
    })).statusCode).toBe(404);
    expect((await create('upd-rival')).statusCode).toBe(200);
    const clash = await built.app.inject({
      method: 'PUT', url: '/api/alert-rule-templates/urt-1', headers: adminA,
      payload: { name: 'upd-rival', description: '', tags: [], config: VALID_CONFIG },
    });
    expect(clash.statusCode).toBe(409);

    expect((await built.app.inject({ method: 'DELETE', url: '/api/alert-rule-templates/urt-1', headers: viewerA })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/alert-rule-templates/urt-1', headers: operatorA })).statusCode).toBe(403);
    const deleted = await built.app.inject({ method: 'DELETE', url: '/api/alert-rule-templates/urt-1', headers: adminA });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });
    expect((await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/urt-1', headers: adminA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/alert-rule-templates/urt-1', headers: adminA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'DELETE', url: '/api/alert-rule-templates/strict-sre', headers: adminA })).statusCode).toBe(404);

    const otherTenant = await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates', headers: adminB });
    const otherItems = (otherTenant.json() as { items: Array<{ id: string; source: string }> }).items;
    expect(otherItems.map((item) => item.id)).toEqual([
      'default-balanced', 'strict-sre', 'demo-lenient', 'custom-quickstart',
    ]);
    expect(otherItems.every((item) => item.source === 'builtin')).toBe(true);
    // t2 自己建出的用户模板仍从 urt-1 开始
    const own = await create('t2-rule', adminB);
    expect(own.statusCode).toBe(200);
    expect(own.json().id).toBe('urt-1');
    expect((await built.app.inject({ method: 'GET', url: '/api/alert-rule-templates/urt-1', headers: adminA })).statusCode).toBe(404);
  });
});
