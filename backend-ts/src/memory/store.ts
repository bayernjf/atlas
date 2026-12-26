import type { Pool, PoolClient } from 'pg';

import { embedOne, vectorLiteral } from './embed.js';

export class MemoryValidationError extends Error {}

export const KNOWLEDGE_CATEGORIES = ['faq', 'sop', 'manual', 'rule', 'case'] as const;
const KINDS = ['fact', 'preference', 'knowledge'];

export interface MemoryItem {
  id: string;
  kind: string;
  content: string;
  scope: Record<string, string>;
  confidence: number;
  source: string;
  metadata: Record<string, string>;
  created_at: string;
}

function utcNow(): string {
  return new Date().toISOString().replace('Z', '+00:00');
}

function validateStrDict(value: unknown, field: string): Record<string, string> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new MemoryValidationError(`${field} 必须是字符串键值对象`);
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val !== 'string') throw new MemoryValidationError(`${field} 必须是字符串键值对象`);
    result[key] = val;
  }
  return result;
}

export interface RememberParams {
  kind: string;
  content: string;
  scope: Record<string, string>;
  confidence: number;
  source: string;
  metadata: Record<string, string>;
}

export function validateRememberParams(input: {
  kind: unknown; content: unknown; scope?: unknown; confidence?: unknown;
  source?: unknown; metadata?: unknown;
}): RememberParams {
  if (typeof input.kind !== 'string' || !KINDS.includes(input.kind)) {
    throw new MemoryValidationError('kind 必须是 fact/preference/knowledge 之一');
  }
  if (typeof input.content !== 'string' || !input.content.trim()) {
    throw new MemoryValidationError('content 必须是非空字符串');
  }
  const content = input.content.trim();
  if (Array.from(content).length > 2000) throw new MemoryValidationError('content 最长 2000 字');
  const confidenceRaw = input.confidence === undefined || input.confidence === null ? 1.0 : input.confidence;
  if (typeof confidenceRaw !== 'number' || !Number.isFinite(confidenceRaw) || confidenceRaw < 0 || confidenceRaw > 1) {
    throw new MemoryValidationError('confidence 必须在 0-1 之间');
  }
  const source = input.source === undefined ? 'tool' : input.source;
  if (typeof source !== 'string' || !['tool', 'manual', 'run', 'auto_extract'].includes(source)) {
    throw new MemoryValidationError('source 必须是 tool/manual/run/auto_extract');
  }
  const scope = validateStrDict(input.scope, 'scope');
  const metadata = validateStrDict(input.metadata, 'metadata');
  if (input.kind === 'knowledge') {
    const category = metadata.category;
    if (category !== undefined && !(KNOWLEDGE_CATEGORIES as readonly string[]).includes(category)) {
      throw new MemoryValidationError('category 必须是 faq/sop/manual/rule/case 之一');
    }
  }
  return { kind: input.kind, content, scope, confidence: confidenceRaw, source, metadata };
}

function rowToPublic(row: Record<string, unknown>): MemoryItem {
  const scope = row.scope && typeof row.scope === 'object' ? row.scope as Record<string, string> : {};
  const metadata = row.meta && typeof row.meta === 'object' ? row.meta as Record<string, string> : {};
  return {
    id: String(row.id), kind: String(row.kind), content: String(row.content),
    scope, confidence: Number(row.confidence), source: String(row.source),
    metadata, created_at: String(row.created_at),
  };
}

const PUBLIC_COLS = 'id, kind, content, scope, confidence, source, meta, created_at';

export class PgMemoryStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async remember(input: Record<string, unknown>): Promise<MemoryItem> {
    const params = validateRememberParams({
      kind: input.kind, content: input.content, scope: input.scope,
      confidence: input.confidence, source: 'manual', metadata: input.metadata,
    });
    const vector = embedOne(params.content);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const matched = await client.query(
        `SELECT ${PUBLIC_COLS} FROM memory_items
         WHERE tenant_id = $1 AND kind = $2 AND scope = CAST($3 AS jsonb) AND content = $4
         ORDER BY created_at ASC`,
        [this.tenantId, params.kind, JSON.stringify(params.scope), params.content],
      );
      if (matched.rows.length > 0) {
        const target = rowToPublic(matched.rows[matched.rows.length - 1]!);
        await client.query(
          `UPDATE memory_items SET content = $1, confidence = $2, source = $3, meta = CAST($4 AS jsonb),
             embedding = CAST($5 AS vector(256))
           WHERE id = $6 AND tenant_id = $7`,
          [params.content, params.confidence, params.source, JSON.stringify(params.metadata),
            vectorLiteral(vector), target.id, this.tenantId],
        );
        await client.query('COMMIT');
        return {
          ...target, content: params.content, confidence: params.confidence,
          source: params.source, metadata: params.metadata,
        };
      }
      const seq = await client.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
      const id = `mem-${Number(seq.rows[0]!.seq)}`;
      const createdAt = utcNow();
      await client.query(
        `INSERT INTO memory_items (id, tenant_id, kind, content, scope, embedding, confidence, source, meta, created_at)
         VALUES ($1, $2, $3, $4, CAST($5 AS jsonb), CAST($6 AS vector(256)), $7, $8, CAST($9 AS jsonb), $10)`,
        [id, this.tenantId, params.kind, params.content, JSON.stringify(params.scope),
          vectorLiteral(vector), params.confidence, params.source, JSON.stringify(params.metadata), createdAt],
      );
      await client.query('COMMIT');
      return {
        id, kind: params.kind, content: params.content, scope: params.scope,
        confidence: params.confidence, source: params.source, metadata: params.metadata, created_at: createdAt,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async list(kind: string | null, limit: number): Promise<MemoryItem[]> {
    const params: unknown[] = [this.tenantId, limit];
    let sql = `SELECT ${PUBLIC_COLS} FROM memory_items WHERE tenant_id = $1`;
    if (kind) {
      params.push(kind);
      sql += ` AND kind = $${params.length}`;
    }
    sql += ` ORDER BY created_at DESC LIMIT $2`;
    const result = await this.pool.query(sql, params);
    return result.rows.map(rowToPublic);
  }

  async recall(input: {
    query: string; kind: string | null; category: string | null; topK: number; minScore: number;
  }): Promise<Array<MemoryItem & { score: number }>> {
    const vector = vectorLiteral(embedOne(input.query));
    const params: unknown[] = [this.tenantId, JSON.stringify({}), vector, input.minScore, input.topK];
    const clauses = ['tenant_id = $1', 'scope @> CAST($2 AS jsonb)'];
    if (input.kind) {
      params.push(input.kind);
      clauses.push(`kind = $${params.length}`);
    }
    if (input.category) {
      params.push(input.category);
      clauses.push(`meta ->> 'category' = $${params.length}`);
    }
    const similarity = '(1.0 - (embedding <=> CAST($3 AS vector(256))))';
    const result = await this.pool.query(
      `SELECT ${PUBLIC_COLS}, ${similarity} AS score FROM memory_items
       WHERE ${clauses.join(' AND ')} AND ${similarity} >= $4
       ORDER BY embedding <=> CAST($3 AS vector(256)) LIMIT $5`,
      params,
    );
    return result.rows.map((row) => ({
      ...rowToPublic(row),
      score: Math.round(Number(row.score) * 1e6) / 1e6,
    }));
  }

  async update(memoryId: string, fields: Record<string, unknown>): Promise<MemoryItem | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rowResult = await client.query(
        `SELECT ${PUBLIC_COLS} FROM memory_items WHERE id = $1 AND tenant_id = $2`,
        [memoryId, this.tenantId],
      );
      if (!rowResult.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const old = rowToPublic(rowResult.rows[0]);
      const mergedKind = 'kind' in fields ? fields.kind : old.kind;
      const mergedContent = 'content' in fields ? fields.content : old.content;
      const mergedConfidence = 'confidence' in fields ? fields.confidence : old.confidence;
      const mergedScope = 'scope' in fields ? fields.scope : old.scope;
      const mergedMetadata = 'metadata' in fields ? fields.metadata : old.metadata;
      const params = validateRememberParams({
        kind: mergedKind, content: mergedContent, scope: mergedScope,
        confidence: mergedConfidence, source: 'manual', metadata: mergedMetadata,
      });
      const contentChanged = params.content !== old.content.trim();
      let sql = `UPDATE memory_items SET kind = $1, content = $2, scope = CAST($3 AS jsonb),
        confidence = $4, source = 'manual', meta = CAST($5 AS jsonb)`;
      const args: unknown[] = [
        params.kind, params.content, JSON.stringify(params.scope), params.confidence, JSON.stringify(params.metadata),
      ];
      if (contentChanged) {
        args.push(vectorLiteral(embedOne(params.content)));
        sql += `, embedding = CAST($${args.length} AS vector(256))`;
      }
      args.push(memoryId, this.tenantId);
      sql += ` WHERE id = $${args.length - 1} AND tenant_id = $${args.length}`;
      await client.query(sql, args);
      await client.query('COMMIT');
      return {
        id: old.id, kind: params.kind, content: params.content, scope: params.scope,
        confidence: params.confidence, source: 'manual', metadata: params.metadata, created_at: old.created_at,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(memoryId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM memory_items WHERE id = $1 AND tenant_id = $2`, [memoryId, this.tenantId],
    );
    return (result.rowCount ?? 0) === 1;
  }
}
