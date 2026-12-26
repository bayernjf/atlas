import { randomBytes } from 'node:crypto';

import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import {
  DatabaseAdapterError,
  databaseExecute,
  databaseQuery,
  disposeExternalDatabase,
} from '../src/database/service.js';

const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('database tool external PostgreSQL mode', () => {
  it('runs read-only named-parameter queries and blocks writes on external source', async () => {
    const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
    const dbName = `atlas_db_tool_${suffix}`;
    const admin = new Pool({ connectionString: adminDsn });
    let target: Pool | null = null;
    const previous = process.env.ATLAS_DATABASE_URL;
    try {
      await admin.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminDsn);
      url.pathname = `/${dbName}`;
      const targetDsn = url.toString();
      target = new Pool({ connectionString: targetDsn });
      await target.query('CREATE TABLE orders (order_id TEXT PRIMARY KEY, amount INTEGER, status TEXT)');
      await target.query("INSERT INTO orders VALUES ('12345', 299, 'pending'), ('12346', 5000, 'pending')");
      process.env.ATLAS_DATABASE_URL = targetDsn;

      const queried = await databaseQuery(JSON.stringify({
        sql: 'SELECT order_id, amount FROM orders WHERE amount > :min ORDER BY amount DESC',
        params: { min: 1000 }, limit: 10,
      }));
      expect(queried).toEqual({
        columns: ['order_id', 'amount'],
        rows: [{ order_id: '12346', amount: 5000 }],
        row_count: 1,
        truncated: false,
      });

      await expect(databaseExecute(JSON.stringify({ sql: "UPDATE orders SET status = 'refunded'" })))
        .rejects.toMatchObject({ code: 'DB_WRITE_FORBIDDEN' });
      await expect(databaseQuery(JSON.stringify({ sql: 'DELETE FROM orders' })))
        .rejects.toMatchObject({ code: 'DB_SQL_NOT_READ_ONLY' });
      await expect(databaseQuery(JSON.stringify({ sql: 'SELECT :missing' })))
        .rejects.toBeInstanceOf(DatabaseAdapterError);
    } finally {
      await disposeExternalDatabase();
      if (previous === undefined) delete process.env.ATLAS_DATABASE_URL;
      else process.env.ATLAS_DATABASE_URL = previous;
      if (target) await target.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => undefined);
      await admin.end();
    }
  }, 60_000);
});
