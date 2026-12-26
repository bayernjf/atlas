import type { Pool } from 'pg';

import { embedOne, vectorLiteral } from '../memory/embed.js';

/** state_machine store=memory 的对象状态存储（对齐 Python MemoryStore fact 条目的 state 读取/覆盖写）。 */
export interface RuntimeMemoryStore {
  readState(objectRef: string): Promise<string | null>;
  writeState(objectRef: string, state: string): Promise<void>;
}

/** 进程内记忆存储：用于测试/单进程回放，与 Python atlas.memory.items.MemoryStore 的 fact scope 语义等价。 */
export class InMemoryRuntimeMemoryStore implements RuntimeMemoryStore {
  private readonly states = new Map<string, string>();

  async readState(objectRef: string): Promise<string | null> {
    return this.states.get(objectRef) ?? null;
  }

  async writeState(objectRef: string, state: string): Promise<void> {
    this.states.set(objectRef, state);
  }
}

/** PG 记忆仓库：按 tenant_id + kind=fact + scope.object_id 读取/覆盖写入对象当前状态（跨 run 持久）。 */
export class PgRuntimeMemoryStore implements RuntimeMemoryStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async readState(objectRef: string): Promise<string | null> {
    const result = await this.pool.query(
      `SELECT meta ->> 'state' AS state FROM memory_items
       WHERE tenant_id = $1 AND kind = 'fact' AND scope @> CAST($2 AS jsonb)
       ORDER BY created_at DESC LIMIT 1`,
      [this.tenantId, JSON.stringify({ object_id: objectRef })],
    );
    const state = result.rows[0]?.state;
    return typeof state === 'string' && state ? state : null;
  }

  async writeState(objectRef: string, state: string): Promise<void> {
    const content = `对象 ${objectRef} 当前状态：${state}`;
    const metadata = { state, object_ref: objectRef };
    const embedding = vectorLiteral(embedOne(content));
    const scopeJson = JSON.stringify({ object_id: objectRef });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        `SELECT id FROM memory_items
         WHERE tenant_id = $1 AND kind = 'fact' AND scope @> CAST($2 AS jsonb)
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [this.tenantId, scopeJson],
      );
      if (existing.rows[0]) {
        await client.query(
          `UPDATE memory_items SET content = $1, confidence = 1.0, source = 'run',
             meta = CAST($2 AS jsonb), embedding = CAST($3 AS vector(256))
           WHERE id = $4 AND tenant_id = $5`,
          [content, JSON.stringify(metadata), embedding, String(existing.rows[0].id), this.tenantId],
        );
      } else {
        const seq = await client.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
        const id = `mem-${Number(seq.rows[0]!.seq)}`;
        const createdAt = new Date().toISOString().replace('Z', '+00:00');
        await client.query(
          `INSERT INTO memory_items (id, tenant_id, kind, content, scope, embedding, confidence, source, meta, created_at)
           VALUES ($1, $2, 'fact', $3, CAST($4 AS jsonb), CAST($5 AS vector(256)), 1.0, 'run', CAST($6 AS jsonb), $7)`,
          [id, this.tenantId, content, scopeJson, embedding, JSON.stringify(metadata), createdAt],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
