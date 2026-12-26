import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { diffGraph, diffSummary } from '../src/graph/diff.js';
import { splitGraphRef } from '../src/graph/upgrades.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

const DRAFT = {
  nodes: [
    { id: 'keep', type: 'tool', name: 'Keep', config: { url: 'x', n: 2, extra: true } },
    { id: 'new', type: 'tool', name: 'New', config: {} },
    { id: 'typed', type: 'condition', name: 'New' },
  ],
  edges: [
    { id: 'e2', source: 'b', target: 'c' },
    { id: 'e3', source: 'c', target: 'd' },
  ],
  variables: [
    { name: 'keep', type: 'int', value: 2 },
    { name: 'new', type: 'string', value: 'y' },
  ],
};

const V1 = {
  nodes: [{ id: 'keep', type: 'tool', name: 'Keep', config: { url: 'x', n: 1 } }],
  edges: [],
  variables: [],
};

const V2 = {
  nodes: [
    { id: 'keep', type: 'tool', name: 'Keep', config: { url: 'x', n: 1 } },
    { id: 'gone', type: 'tool', name: 'Gone', config: {} },
    { id: 'typed', type: 'tool', name: 'Old' },
  ],
  edges: [
    { id: 'e1', source: 'a', target: 'b' },
    { id: 'e2', source: 'b', target: 'c' },
  ],
  variables: [
    { name: 'keep', type: 'int', value: 1 },
    { name: 'gone', type: 'string', value: 'x' },
    { name: 'same', type: 'string', value: 's' },
  ],
};

describe('Graph diff and subgraph upgrade routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_graphdiff_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;

  const t1 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't1' };
  const t2 = { authorization: 'Bearer ts-test-token', 'x-atlas-tenant': 't2' };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);

    const graphs: Array<[string, string, unknown]> = [
      ['g-diff', 't1', DRAFT],
      ['g-draft-only', 't1', { nodes: [{ id: 'a', type: 'tool' }, { id: 'b', type: 'tool' }], edges: [{ id: 'e1', source: 'a', target: 'b' }], variables: [{ name: 'v', type: 'int', value: 1 }] }],
      ['g-other', 't2', DRAFT],
      ['subA', 't1', { nodes: [] }],
      ['subB', 't1', { nodes: [] }],
      ['parent1', 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subA' } }, { id: 't1', type: 'tool' }] }],
      ['parent-pinned', 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subA@1' } }] }],
      ['parent-current', 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subA@2' } }] }],
      ['parent-released', 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subA' } }] }],
      ['parent-newsub', 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subB' } }] }],
    ];
    for (const [id, tenant, def] of graphs) {
      await pool.query(
        `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, '2026-09-03T10:00:00+00:00')`,
        [id, tenant, JSON.stringify(def), Array.isArray((def as { nodes?: unknown[] }).nodes) ? (def as { nodes: unknown[] }).nodes.length : 0],
      );
    }

    const versions: Array<[string, number, string, unknown]> = [
      ['g-diff', 1, 't1', V1],
      ['g-diff', 2, 't1', V2],
      ['subA', 1, 't1', { nodes: [] }],
      ['subA', 2, 't1', { nodes: [] }],
      ['parent-released', 1, 't1', { nodes: [{ id: 'n1', type: 'subgraph', config: { graphId: 'subA@1' } }] }],
    ];
    for (const [graphId, releaseVersion, tenant, def] of versions) {
      await pool.query(
        `INSERT INTO graph_versions (graph_id, release_version, tenant_id, definition, created_at)
         VALUES ($1, $2, $3, $4::jsonb, '2026-09-03T10:00:00+00:00')`,
        [graphId, releaseVersion, tenant, JSON.stringify(def)],
      );
    }

    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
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

  it('diffs latest draft against the most recent release by default', async () => {
    const resp = await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff', headers: t1 });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual({
      graphId: 'g-diff',
      fromVersion: 2,
      toVersion: null,
      summary: {
        nodesAdded: 1, nodesRemoved: 1, nodesChanged: 2,
        edgesAdded: 1, edgesRemoved: 1,
        variablesAdded: 1, variablesRemoved: 2, variablesChanged: 1,
      },
      diff: {
        nodes: {
          added: ['new'],
          removed: ['gone'],
          changed: [
            { id: 'keep', changes: [{ field: 'config', configKeys: ['extra', 'n'] }] },
            {
              id: 'typed',
              changes: [
                { field: 'type', from: 'tool', to: 'condition' },
                { field: 'name', from: 'Old', to: 'New' },
              ],
            },
          ],
        },
        edges: { added: ['e3'], removed: ['e1'] },
        variables: { added: ['new'], removed: ['gone', 'same'], changed: ['keep'] },
      },
    });
  });

  it('uses an empty baseline before the first release and supports named versions', async () => {
    const first = await built.app.inject({ method: 'GET', url: '/api/graphs/g-draft-only/diff', headers: t1 });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as Record<string, unknown>;
    expect(firstBody.fromVersion).toBeNull();
    expect(firstBody.toVersion).toBeNull();
    expect(firstBody.summary).toEqual({
      nodesAdded: 2, nodesRemoved: 0, nodesChanged: 0,
      edgesAdded: 1, edgesRemoved: 0,
      variablesAdded: 1, variablesRemoved: 0, variablesChanged: 0,
    });

    const named = await built.app.inject({
      method: 'GET', url: '/api/graphs/g-diff/diff?fromVersion=1&toVersion=2', headers: t1,
    });
    expect(named.statusCode).toBe(200);
    const namedBody = named.json() as { fromVersion: number; toVersion: number; summary: Record<string, number> };
    expect(namedBody.fromVersion).toBe(1);
    expect(namedBody.toVersion).toBe(2);
    expect(namedBody.summary).toMatchObject({ nodesAdded: 2, nodesChanged: 0, edgesAdded: 2, variablesAdded: 3 });
  });

  it('returns 404 for missing graph/versions and 422 for non-integer versions', async () => {
    const missing = await built.app.inject({ method: 'GET', url: '/api/graphs/g-404/diff', headers: t1 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ detail: 'Graph 或目标版本不存在：g-404' });

    const badTo = await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff?toVersion=9', headers: t1 });
    expect(badTo.statusCode).toBe(404);
    expect(badTo.json()).toEqual({ detail: 'Graph 或目标版本不存在：g-diff' });

    const badFrom = await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff?fromVersion=9', headers: t1 });
    expect(badFrom.statusCode).toBe(404);
    expect(badFrom.json()).toEqual({ detail: '基线版本不存在：9' });

    const cross = await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff', headers: t2 });
    expect(cross.statusCode).toBe(404);

    const invalid = await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff?fromVersion=abc', headers: t1 });
    expect(invalid.statusCode).toBe(422);
    expect((invalid.json().detail as Array<Record<string, unknown>>)[0]).toEqual({
      message: 'fromVersion 必须为整数', received: 'abc',
    });
    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/g-diff/diff' })).statusCode).toBe(401);
  });

  it('plans subgraph upgrades for first pin, stale pins, parent releases and unpublished subgraphs', async () => {
    const parent1 = await built.app.inject({ method: 'GET', url: '/api/graphs/parent1/subgraph-upgrades', headers: t1 });
    expect(parent1.statusCode).toBe(200);
    expect(parent1.json()).toEqual({
      items: [{ node_id: 'n1', sub_id: 'subA', from_version: null, to_version: 2, first_pin: true }],
    });

    const pinned = await built.app.inject({ method: 'GET', url: '/api/graphs/parent-pinned/subgraph-upgrades', headers: t1 });
    expect(pinned.json()).toEqual({
      items: [{ node_id: 'n1', sub_id: 'subA', from_version: 1, to_version: 2, first_pin: false }],
    });

    const current = await built.app.inject({ method: 'GET', url: '/api/graphs/parent-current/subgraph-upgrades', headers: t1 });
    expect(current.json()).toEqual({ items: [] });

    const released = await built.app.inject({ method: 'GET', url: '/api/graphs/parent-released/subgraph-upgrades', headers: t1 });
    expect(released.json()).toEqual({
      items: [{ node_id: 'n1', sub_id: 'subA', from_version: 1, to_version: 2, first_pin: false }],
    });

    const newSub = await built.app.inject({ method: 'GET', url: '/api/graphs/parent-newsub/subgraph-upgrades', headers: t1 });
    expect(newSub.json()).toEqual({
      items: [{ node_id: 'n1', sub_id: 'subB', from_version: null, to_version: 1, first_pin: true }],
    });

    const missing = await built.app.inject({ method: 'GET', url: '/api/graphs/parent-404/subgraph-upgrades', headers: t1 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ detail: 'Graph 不存在：parent-404' });

    const cross = await built.app.inject({ method: 'GET', url: '/api/graphs/parent1/subgraph-upgrades', headers: t2 });
    expect(cross.statusCode).toBe(404);

    expect((await built.app.inject({ method: 'GET', url: '/api/graphs/parent1/subgraph-upgrades' })).statusCode).toBe(401);
    const viewerLogin = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    const viewer = await built.app.inject({
      method: 'GET', url: '/api/graphs/parent1/subgraph-upgrades',
      headers: { authorization: `Bearer ${viewerLogin.json().token as string}` },
    });
    expect(viewer.statusCode).toBe(200);
  });

  it('handles pure diff edge cases and graph ref parsing', () => {
    const raw = {
      nodes: [{ id: 'a', type: 'tool', config: { nested: { x: 1, y: 2 } }, position: { x: 0, y: 0 } }],
      edges: [{ id: 'e1', source: 'a', target: 'a' }],
      variables: [{ name: 'v', type: 'string', value: 'x' }],
    };
    const moved = {
      nodes: [{ id: 'a', type: 'tool', config: { nested: { y: 2, x: 1 } }, position: { x: 100, y: 200 } }],
      edges: raw.edges,
      variables: raw.variables,
    };
    const diff = diffGraph(raw, moved);
    expect(diff.nodes.changed).toEqual([]);
    expect(Object.values(diffSummary(diff)).every((value) => value === 0)).toBe(true);
    expect(diffGraph({}, raw)).toEqual({
      nodes: { added: ['a'], removed: [], changed: [] },
      edges: { added: ['e1'], removed: [] },
      variables: { added: ['v'], removed: [], changed: [] },
    });
    expect(splitGraphRef('subA@12')).toEqual(['subA', 12]);
    expect(splitGraphRef('subA@draft')).toEqual(['subA', null]);
    expect(splitGraphRef(' subA ')).toEqual(['subA', null]);
    expect(splitGraphRef('')).toEqual([null, null]);
    expect(splitGraphRef(123)).toEqual([null, null]);
  });
});
