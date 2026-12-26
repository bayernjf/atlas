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

describe('Approval inbox and decision routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_approvals_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let operatorA: { authorization: string };
  let viewerA: { authorization: string };
  let adminB: { authorization: string };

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
    operatorA = await login('operator-a', 'operator123');
    viewerA = await login('viewer-a', 'viewer123');
    adminB = await login('admin-b', 'admin123');
    await pool.query(
      `INSERT INTO approval_history (tenant_id, token, seq, node_id, graph_id, summary, approver,
         decision, resolved_by, comment, card_template_id, created_at, resolved_at) VALUES
       ('t1', 'tok-old', 1, 'n1', 'g1', '旧单', '', 'approved', 'human', 'ok', NULL, '100', '200'),
       ('t1', 'tok-new', 2, 'n2', 'g1', '新单', 'user:alice', 'rejected', 'email-link', '', 'approval', '300', '400')`,
    );
    await pool.query(
      `INSERT INTO interruptions (resume_token, tenant_id, run_id, node_id, kind, payload, created_at)
       VALUES ('tok-pending', 't1', 'run-x', 'n1', 'human', '{}', now())`,
    );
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

  it('lists pending empty and decided history newest first', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals', headers: viewerA })).json()).toEqual({ items: [] });
    const decided = await built.app.inject({ method: 'GET', url: '/api/approvals/decided?limit=1', headers: viewerA });
    expect(decided.statusCode).toBe(200);
    expect(decided.json()).toEqual({
      items: [{
        token: 'tok-new', node_id: 'n2', graph_id: 'g1', summary: '新单', approver: 'user:alice',
        createdAt: '300', resolvedAt: '400', decision: 'rejected', resolvedBy: 'email-link',
        comment: '', cardTemplateId: 'approval',
      }], limit: 1,
    });
    const all = await built.app.inject({ method: 'GET', url: '/api/approvals/decided', headers: viewerA });
    expect(all.json().items.map((i: { token: string }) => i.token)).toEqual(['tok-new', 'tok-old']);
    expect(all.json().items[1]).not.toHaveProperty('cardTemplateId');
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/decided', headers: adminB })).json().items).toEqual([]);
  });

  it('validates card/decision and fails closed for pending runtime and email links', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/nope/card', headers: viewerA })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/tok-pending/card?channel=bad', headers: viewerA })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/tok-pending/card', headers: viewerA })).json().detail).toBe('该审批请求未配置交互卡片');
    expect((await built.app.inject({ method: 'POST', url: '/api/approvals/nope/decision', headers: operatorA, payload: { decision: 'maybe' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/approvals/nope/decision', headers: operatorA, payload: { decision: 'approved' } })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/email-view', headers: viewerA })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'GET', url: '/api/approvals/email-view?token=bad', headers: viewerA })).json().detail).toBe('审批链接无效或已过期');
    expect((await built.app.inject({ method: 'POST', url: '/api/approvals/email-decision', payload: { token: '' } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/approvals/email-decision', payload: { token: 'bad', decision: 'approved' } })).statusCode).toBe(404);
  });
});
