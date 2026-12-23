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

describe('Audit query routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_audit_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;

  async function insertAudit(
    tenantId: string, actor: string, action: string, at: string, statusCode = 201, path = '/api/seed/x', ip = '127.0.0.1',
  ): Promise<number> {
    const seqResult = await pool.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
    const seq = Number(seqResult.rows[0]!.seq);
    await pool.query(
      `INSERT INTO audit_events (id, tenant_id, seq, actor, action, status_code, path, ip, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [`aud-${seq}`, tenantId, seq, actor, action, statusCode, path, ip, at],
    );
    return seq;
  }

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    await insertAudit('t1', 'admin-a', 'POST /api/seed/alpha', '2026-09-01T10:00:00+00:00');
    await insertAudit('t1', 'operator-a', 'POST /api/seed/beta', '2026-09-02T10:00:00+00:00');
    await insertAudit('t1', 'operator-a', 'POST /api/seed/gamma', '2026-09-02T12:00:00+00:00');
    await insertAudit('t1', 'admin-a', 'DELETE /api/memory/{memory_id}', '2026-09-03T10:00:00+00:00', 200, '/api/memory/m-1');
    await insertAudit('t1', 'admin-a', 'POST /api/seed/100%', '2026-09-04T10:00:00+00:00');
    await insertAudit('t1', 'admin-a', 'POST /api/seed/a_b', '2026-09-05T10:00:00+00:00');
    await insertAudit('t2', 'admin-b', 'POST /api/seed/alpha', '2026-09-01T10:00:00+00:00');
    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: '', metricsToken: '' },
      pool,
    });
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

  async function login(username: string, password: string): Promise<{ authorization: string }> {
    const response = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username, password },
    });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().token as string}` };
  }

  it('requires admin and isolates audit events per tenant', async () => {
    const anon = await built.app.inject({ method: 'GET', url: '/api/audit/events' });
    expect(anon.statusCode).toBe(401);
    expect((await built.app.inject({
      method: 'GET', url: '/api/audit/events', headers: await login('viewer-a', 'viewer123'),
    })).statusCode).toBe(403);
    expect((await built.app.inject({
      method: 'GET', url: '/api/audit/events', headers: await login('operator-a', 'operator123'),
    })).statusCode).toBe(403);

    const adminA = await login('admin-a', 'admin123');
    const a = await built.app.inject({ method: 'GET', url: '/api/audit/events?limit=500', headers: adminA });
    expect(a.statusCode).toBe(200);
    const bodyA = a.json() as { items: Array<Record<string, unknown>>; limit: number; nextCursor: number | null };
    expect(bodyA.limit).toBe(500);
    expect(bodyA.items).toHaveLength(6);
    expect(new Set(bodyA.items.map((item) => item.tenantId))).toEqual(new Set(['t1']));
    expect(bodyA.items[0]).toMatchObject({
      actor: 'admin-a', action: 'POST /api/seed/a_b', statusCode: 201, path: '/api/seed/x', ip: '127.0.0.1',
    });
    expect(bodyA.nextCursor).toBeNull();

    const adminB = await login('admin-b', 'admin123');
    const b = await built.app.inject({ method: 'GET', url: '/api/audit/events', headers: adminB });
    expect(b.statusCode).toBe(200);
    const bodyB = b.json() as { items: Array<Record<string, unknown>> };
    expect(bodyB.items).toHaveLength(1);
    expect(bodyB.items[0]!.actor).toBe('admin-b');
  });

  it('filters, clamps limits and walks pages with cursor without overlap', async () => {
    const adminA = await login('admin-a', 'admin123');
    const all = await built.app.inject({ method: 'GET', url: '/api/audit/events?limit=500', headers: adminA });
    const allSeqs = (all.json() as { items: Array<{ seq: number }> }).items.map((item) => item.seq);

    const walked: number[] = [];
    let cursor: number | null = null;
    for (let pages = 0; pages < 10; pages += 1) {
      const query = new URLSearchParams({ limit: '2' });
      if (cursor !== null) query.set('cursor', String(cursor));
      const page = await built.app.inject({ method: 'GET', url: `/api/audit/events?${query}`, headers: adminA });
      const body = page.json() as { items: Array<{ seq: number }>; nextCursor: number | null };
      const seqs = body.items.map((item) => item.seq);
      expect(seqs.length).toBeLessThanOrEqual(2);
      expect(seqs).toEqual([...seqs].sort((x, y) => y - x));
      if (cursor !== null) expect(Math.max(...seqs)).toBeLessThan(cursor);
      walked.push(...seqs);
      expect(body.nextCursor !== null).toBe(seqs.length === 2);
      cursor = body.nextCursor;
      if (cursor === null) break;
    }
    expect(walked).toEqual(allSeqs);

    const actor = await built.app.inject({ method: 'GET', url: '/api/audit/events?actor=operator-a', headers: adminA });
    const actorItems = (actor.json() as { items: Array<{ actor: string }> }).items;
    expect(actorItems).toHaveLength(2);
    expect(actorItems.every((item) => item.actor === 'operator-a')).toBe(true);

    const prefix = await built.app.inject({
      method: 'GET', url: `/api/audit/events?action=${encodeURIComponent('POST /api/seed/100%')}`, headers: adminA,
    });
    const prefixItems = (prefix.json() as { items: Array<{ action: string }> }).items;
    expect(prefixItems.map((item) => item.action)).toEqual(['POST /api/seed/100%']);
    const underscore = await built.app.inject({
      method: 'GET', url: `/api/audit/events?action=${encodeURIComponent('POST /api/seed/a_')}`, headers: adminA,
    });
    expect((underscore.json() as { items: Array<{ action: string }> }).items.map((item) => item.action)).toEqual(['POST /api/seed/a_b']);

    const bounds = await built.app.inject({
      method: 'GET',
      url: `/api/audit/events?since=${encodeURIComponent('2026-09-02T00:00:00Z')}&until=${encodeURIComponent('2026-09-03T10:00:00+00:00')}`,
      headers: adminA,
    });
    const boundItems = (bounds.json() as { items: Array<{ at: string }> }).items;
    expect(boundItems).toHaveLength(3);

    const clamped = await built.app.inject({ method: 'GET', url: '/api/audit/events?limit=9999', headers: adminA });
    expect((clamped.json() as { limit: number }).limit).toBe(500);
  });

  it('returns Chinese 422 details and JSONL attachment export', async () => {
    const adminA = await login('admin-a', 'admin123');
    for (const [query, fragment] of [
      ['since=not-a-date', 'since'],
      ['until=2026-13-45T00%3A00%3A00%2B00%3A00', 'until'],
      [`since=${encodeURIComponent('2026-09-05T00:00:00+00:00')}&until=${encodeURIComponent('2026-09-01T00:00:00+00:00')}`, 'since 不能晚于 until'],
      ['cursor=0', 'cursor'],
    ] as const) {
      const response = await built.app.inject({ method: 'GET', url: `/api/audit/events?${query}`, headers: adminA });
      expect(response.statusCode, query).toBe(422);
      const detail = response.json().detail as string[];
      expect(detail.some((item) => item.includes(fragment)), query).toBe(true);
    }

    const badFormat = await built.app.inject({ method: 'GET', url: '/api/audit/export?format=csv', headers: adminA });
    expect(badFormat.statusCode).toBe(422);
    expect(badFormat.json()).toEqual({ detail: '仅支持 format=jsonl' });

    const exported = await built.app.inject({
      method: 'GET',
      url: `/api/audit/export?actor=admin-a&action=${encodeURIComponent('POST /api/seed/')}`,
      headers: adminA,
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-disposition']).toContain('attachment');
    expect(exported.headers['content-disposition']).toContain('atlas-audit.jsonl');
    expect(exported.headers['content-type']).toContain('application/x-ndjson');
    const rows = exported.body.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { actor: string; action: string; seq: number });
    expect(rows.map((row) => row.action)).toEqual(['POST /api/seed/alpha', 'POST /api/seed/100%', 'POST /api/seed/a_b']);
    expect(rows.every((row) => row.actor === 'admin-a')).toBe(true);
    expect(rows.map((row) => row.seq)).toEqual([...rows.map((row) => row.seq)].sort((x, y) => x - y));
    expect(exported.body.endsWith('\n')).toBe(false);
  });
});
