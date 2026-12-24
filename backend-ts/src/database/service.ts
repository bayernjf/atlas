import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Pool, type PoolClient } from 'pg';

import { assertReadOnlySql } from '../security/sql_guard.js';

export class DatabaseAdapterError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'DatabaseAdapterError';
  }
}

export class ReadOnlyViolation extends Error {
  readonly code = 'DB_SQL_NOT_READ_ONLY';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

function validateSql(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new DatabaseAdapterError('MISSING_PARAMETER', '缺少 sql');
  return raw;
}

function validateParams(raw: unknown): Record<string, unknown> | Array<Record<string, unknown>> {
  if (raw === undefined || raw === null) return {};
  if (isRecord(raw)) return raw;
  if (Array.isArray(raw) && raw.every(isRecord)) return raw as Array<Record<string, unknown>>;
  throw new DatabaseAdapterError('DATABASE_PARAMS_INVALID', 'params 必须是对象或对象数组（绑定参数）');
}

function validateLimit(raw: unknown): number {
  const value = raw === undefined ? DEFAULT_LIMIT : raw;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new DatabaseAdapterError('DATABASE_LIMIT_TYPE_INVALID', 'limit 必须是 1-1000 的整数');
  }
  if (value < 1 || value > MAX_LIMIT) {
    throw new DatabaseAdapterError('DATABASE_LIMIT_RANGE_INVALID', 'limit 必须在 1-1000 之间');
  }
  return value;
}

function parseToolParams(raw: unknown): Record<string, unknown> {
  let obj: unknown;
  try {
    obj = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : {}) : raw;
  } catch {
    throw new DatabaseAdapterError('TOOL_PARAMS_NOT_JSON', 'params 不是合法 JSON');
  }
  if (!isRecord(obj)) throw new DatabaseAdapterError('TOOL_PARAMS_NOT_OBJECT', 'params 必须是 JSON 对象');
  return obj;
}

function checkReadOnly(sql: string): void {
  try {
    assertReadOnlySql(sql);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DatabaseAdapterError('DB_SQL_NOT_READ_ONLY', `query 通道仅允许只读 SELECT：${message}`);
  }
}

function pgNamedToPositional(sql: string, params: Record<string, unknown>): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const names = new Map<string, number>();
  let out = '';
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (ch === "'") { out += ch; if (inSingle && sql[i + 1] === "'") { out += "'"; i += 1; } else inSingle = !inSingle; continue; }
    if (!inSingle && ch === ':' && sql[i + 1] !== ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j += 1;
      const name = sql.slice(i + 1, j);
      if (!(name in params)) throw new DatabaseAdapterError('DB_SQL_ERROR', `缺少绑定参数：${name}`);
      let index = names.get(name);
      if (index === undefined) { values.push(params[name]); index = values.length; names.set(name, index); }
      out += `$${index}`;
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return { text: out, values };
}

let demoDb: DatabaseSync | null = null;
let demoDir: string | null = null;

function getDemoDb(): DatabaseSync {
  if (demoDb) return demoDb;
  demoDir = mkdtempSync(join(tmpdir(), 'atlas-demo-db-'));
  demoDb = new DatabaseSync(join(demoDir, 'demo.db'));
  demoDb.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
  demoDb.exec('CREATE TABLE IF NOT EXISTS orders (order_id TEXT PRIMARY KEY, reason TEXT, amount INTEGER, status TEXT)');
  demoDb.exec('DELETE FROM orders');
  const insert = demoDb.prepare('INSERT INTO orders (order_id, reason, amount, status) VALUES (:order_id, :reason, :amount, :status)');
  insert.run({ order_id: '12345', reason: '商品破损', amount: 299, status: 'pending_refund' });
  insert.run({ order_id: '12346', reason: '不想要了', amount: 5000, status: 'pending_refund' });
  return demoDb;
}

export function disposeDemoDatabase(): void {
  try { demoDb?.close(); } catch { /* ignore */ }
  demoDb = null;
  if (demoDir) { try { rmSync(demoDir, { recursive: true, force: true }); } catch { /* ignore */ } demoDir = null; }
}

let externalPool: { url: string; pool: Pool } | null = null;

export async function disposeExternalDatabase(): Promise<void> {
  const current = externalPool;
  externalPool = null;
  if (current) await current.pool.end().catch(() => undefined);
}

function getExternalPool(url: string): Pool {
  if (externalPool?.url === url) return externalPool.pool;
  if (!/^postgres(ql)?:\/\//.test(url)) {
    throw new DatabaseAdapterError('DB_NOT_CONFIGURED', `ATLAS_DATABASE_URL 不支持的 scheme：${url.split(':')[0]}`);
  }
  const pool = new Pool({ connectionString: url, allowExitOnIdle: true });
  externalPool = { url, pool };
  return pool;
}

export async function databaseQuery(paramsRaw: unknown): Promise<Record<string, unknown>> {
  const obj = parseToolParams(paramsRaw);
  const sql = validateSql(obj.sql);
  const params = validateParams(obj.params);
  const limit = validateLimit(obj.limit);
  if (Array.isArray(params)) throw new DatabaseAdapterError('DATABASE_PARAMS_INVALID', 'query 的 params 必须是对象');
  checkReadOnly(sql);
  const externalUrl = (process.env.ATLAS_DATABASE_URL ?? '').trim();
  if (!externalUrl) {
    try {
      const db = getDemoDb();
      const stmt = db.prepare(sql);
      const columns = stmt.columns().map((column) => column.name);
      const all = stmt.all(params as never) as unknown as Array<Record<string, unknown>>;
      const truncated = all.length > limit;
      const rows = all.slice(0, limit);
      return { columns, rows, row_count: rows.length, truncated };
    } catch (error) {
      if (error instanceof DatabaseAdapterError) throw error;
      throw new DatabaseAdapterError('DB_SQL_ERROR', `SQL 执行失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const pool = getExternalPool(externalUrl);
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN READ ONLY');
    const translated = pgNamedToPositional(sql, params);
    const result = await client.query(translated.text, translated.values);
    await client.query('ROLLBACK');
    const columns = result.fields.map((field) => field.name);
    const all = result.rows as Array<Record<string, unknown>>;
    const truncated = result.rows.length > limit;
    const rows = all.slice(0, limit);
    return { columns, rows, row_count: rows.length, truncated };
  } catch (error) {
    if (client) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
    if (error instanceof DatabaseAdapterError) throw error;
    throw new DatabaseAdapterError('DB_SQL_ERROR', `SQL 执行失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    client?.release();
  }
}

export async function databaseExecute(paramsRaw: unknown): Promise<Record<string, unknown>> {
  const obj = parseToolParams(paramsRaw);
  const sql = validateSql(obj.sql);
  const params = validateParams(obj.params);
  const externalUrl = (process.env.ATLAS_DATABASE_URL ?? '').trim();
  if (externalUrl) {
    throw new DatabaseAdapterError('DB_WRITE_FORBIDDEN', '外部数据源连接为只读，禁止 execute 写/DDL 操作');
  }
  try {
    const db = getDemoDb();
    const stmt = db.prepare(sql);
    let rowcount = 0;
    if (Array.isArray(params)) {
      for (const row of params) rowcount += Number(stmt.run(row as never).changes);
    } else {
      rowcount = Number(stmt.run(params as never).changes);
    }
    return { rowcount };
  } catch (error) {
    if (error instanceof DatabaseAdapterError) throw error;
    throw new DatabaseAdapterError('DB_SQL_ERROR', `SQL 执行失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
