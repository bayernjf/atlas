import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { executeGraph, parseGraphDefinition } from '../src/graph/runtime.js';
import { PgRuntimeMemoryStore } from '../src/graph/state-memory.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Graph state_machine persistent memory store (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_graph_sm_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
  }, 120000);

  afterAll(async () => {
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('persists object state across independent runs and updates the same fact row', async () => {
    const graph = parseGraphDefinition({
      version: 1, variables: [],
      nodes: [
        { id: 'trigger-1', type: 'trigger', name: 't', config: { triggerType: 'manual' } },
        { id: 'sm', type: 'state_machine', name: 'sm', config: {
          objectRef: 'order-9', event: 'advance', states: ['pending', 'active', 'closed'],
          initial: 'pending', store: 'memory',
          transitions: [
            { event: 'advance', from: 'pending', to: 'active' },
            { event: 'advance', from: 'active', to: 'closed' },
          ] } },
      ],
      edges: [{ id: 'e1', source: 'trigger-1', target: 'sm' }],
    } as never);
    const first = await executeGraph(graph, { inputs: {}, memoryStore: new PgRuntimeMemoryStore(pool, 't-sm') });
    expect(first.status).toBe('completed');
    expect(first.outputs.sm).toMatchObject({ from: 'pending', to: 'active', state: 'active' });

    const second = await executeGraph(graph, { inputs: {}, memoryStore: new PgRuntimeMemoryStore(pool, 't-sm') });
    expect(second.status).toBe('completed');
    expect(second.outputs.sm).toMatchObject({ from: 'active', to: 'closed', state: 'closed' });

    const rows = await pool.query(
      "SELECT id, content, meta FROM memory_items WHERE tenant_id='t-sm' AND kind='fact' AND scope @> '{\"object_id\":\"order-9\"}'::jsonb",
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]).toMatchObject({
      content: '对象 order-9 当前状态：closed',
      meta: { state: 'closed', object_ref: 'order-9' },
    });
    expect(await new PgRuntimeMemoryStore(pool, 't-sm').readState('order-9')).toBe('closed');
    expect(await new PgRuntimeMemoryStore(pool, 't-other').readState('order-9')).toBeNull();
  }, 60000);
});
