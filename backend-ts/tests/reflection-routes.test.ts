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

describe('Reflection report, candidate and autoapply routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_reflection_${suffix}`;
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
      `INSERT INTO reflection_candidates (tenant_id, id, seq, graph_id, base_version, changes,
         prompt_suggestions, evidence_digest, generated_at, decision_status, decided_at) VALUES
       ('t1', 'refl-1', 1, 'g1', 2, '[{"param_key":"temperature","before":0.2,"after":0.3}]'::jsonb,
        '["加一句提示"]'::jsonb, 'digest-1', '2026-01-01T00:00:00Z', NULL, NULL),
       ('t1', 'refl-2', 2, 'g2', 1, '[]'::jsonb, '[]'::jsonb, 'digest-2', '2026-01-02T00:00:00Z', 'adopted', '2026-01-03T00:00:00Z')`,
    );
    await pool.query(
      `INSERT INTO reflection_reports (tenant_id, seq, candidate_id, graph_id, base_version, status, reasons, generated_at) VALUES
       ('t1', 1, 'refl-1', 'g1', 2, 'candidate', '["样本量足够"]'::jsonb, '2026-01-01T00:00:00Z'),
       ('t1', 2, NULL, 'g2', 1, 'skipped', '["样本不足"]'::jsonb, '2026-01-02T00:00:00Z')`,
    );
    await pool.query(
      `INSERT INTO autoapply_runs (tenant_id, run_id, candidate_id, graph_id, base_version,
         enabled_scopes, status, reason, stages, created_at, updated_at) VALUES
       ('t1', 'aa-2', 'refl-1', 'g1', 2, '["graph_variable"]'::jsonb, 'pending', NULL, '[]'::jsonb, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
       ('t1', 'aa-1', 'refl-2', 'g2', 1, '[]'::jsonb, 'failed', 'bad', '[{"stage":"patch","ok":false}]'::jsonb, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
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

  it('lists reports/candidates with filters and updates candidate decisions', async () => {
    const reports = await built.app.inject({ method: 'GET', url: '/api/reflection/reports', headers: viewerA });
    expect(reports.statusCode).toBe(200);
    expect(reports.json().items.map((r: { status: string }) => r.status)).toEqual(['skipped', 'candidate']);
    expect(reports.json().items[1]).toMatchObject({ candidate_id: 'refl-1', decision_status: null, reasons: ['样本量足够'] });
    const filtered = await built.app.inject({ method: 'GET', url: '/api/reflection/reports?graph_id=g1&limit=1', headers: viewerA });
    expect(filtered.json().items).toHaveLength(1);
    expect(filtered.json().items[0].decision_status).toBeNull();

    const candidate = await built.app.inject({ method: 'GET', url: '/api/reflection/candidates/refl-1', headers: viewerA });
    expect(candidate.statusCode).toBe(200);
    expect(candidate.json()).toMatchObject({ candidate_id: 'refl-1', graph_id: 'g1', base_version: 2, decision_status: null, decided_at: null });
    expect((await built.app.inject({ method: 'GET', url: '/api/reflection/candidates/refl-1', headers: adminB })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'PUT', url: '/api/reflection/candidates/refl-1/decision', headers: viewerA, payload: { status: 'adopted' } })).statusCode).toBe(403);
    expect((await built.app.inject({ method: 'PUT', url: '/api/reflection/candidates/refl-1/decision', headers: operatorA, payload: { status: 'maybe' } })).statusCode).toBe(422);
    const adopted = await built.app.inject({ method: 'PUT', url: '/api/reflection/candidates/refl-1/decision', headers: operatorA, payload: { status: 'adopted' } });
    expect(adopted.statusCode).toBe(200);
    expect(adopted.json().decision_status).toBe('adopted');
    expect(adopted.json().decided_at).toEqual(expect.any(String));
    const reportsAfter = await built.app.inject({ method: 'GET', url: '/api/reflection/reports?graph_id=g1', headers: viewerA });
    expect(reportsAfter.json().items[0].decision_status).toBe('adopted');
    const audit = await pool.query(`SELECT action FROM audit_events ORDER BY seq DESC LIMIT 1`);
    expect(audit.rows[0].action).toBe('reflection.decide.adopted');
    expect((await built.app.inject({ method: 'PUT', url: '/api/reflection/candidates/nope/decision', headers: operatorA, payload: { status: 'adopted' } })).statusCode).toBe(404);
  });

  it('serves autoapply config/list/get and aborts pending runs', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/reflection/autoapply/config', headers: viewerA })).json()).toEqual({
      enabledScopes: [], availableScopes: ['graph_variable', 'node_config'], structureAuto: false,
    });
    const list = await built.app.inject({ method: 'GET', url: '/api/reflection/autoapply', headers: viewerA });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((r: { run_id: string }) => r.run_id)).toEqual(['aa-2', 'aa-1']);
    expect(list.json().items[0]).toMatchObject({ candidate_id: 'refl-1', enabled_scopes: ['graph_variable'], status: 'pending', patch: null });
    expect((await built.app.inject({ method: 'GET', url: '/api/reflection/autoapply/aa-1', headers: viewerA })).json()).toMatchObject({ status: 'failed', reason: 'bad', stages: [{ stage: 'patch', ok: false }] });
    expect((await built.app.inject({ method: 'GET', url: '/api/reflection/autoapply/aa-1', headers: adminB })).statusCode).toBe(404);
    const abortPending = await built.app.inject({ method: 'POST', url: '/api/reflection/autoapply/aa-2/abort', headers: operatorA });
    expect(abortPending.statusCode).toBe(200);
    expect(abortPending.json()).toMatchObject({ status: 'aborted', reason: '用户中止' });
    expect(abortPending.json().stages[0]).toMatchObject({ stage: 'abort', ok: true });
    const abortFailed = await built.app.inject({ method: 'POST', url: '/api/reflection/autoapply/aa-1/abort', headers: operatorA });
    expect(abortFailed.json().status).toBe('failed');
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/autoapply/nope/abort', headers: operatorA })).statusCode).toBe(404);
  });

  it('guards candidate autoapply with validation, idempotency and fail-closed runtime', async () => {
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/nope/autoapply', headers: operatorA, payload: { enabledScopes: ['bad'] } })).statusCode).toBe(422);
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/nope/autoapply', headers: operatorA, payload: {} })).statusCode).toBe(404);
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/refl-2/autoapply', headers: operatorA, payload: {} })).statusCode).toBe(409);
    expect((await built.app.inject({ method: 'POST', url: '/api/reflection/candidates/refl-1/autoapply', headers: operatorA, payload: {} })).statusCode).toBe(409);
  });
});
