import { describe, expect, it } from 'vitest';

import { ReadOnlyViolation, assertReadOnlySql } from '../src/security/sql_guard.js';

describe('read-only SQL guard parity', () => {
  it('allows single SELECT and WITH queries', () => {
    const allowed = [
      'SELECT 1',
      '  SELECT * FROM orders ORDER BY order_id  ',
      'SELECT COUNT(*) AS n FROM orders',
      'WITH recent AS (SELECT order_id FROM orders) SELECT * FROM recent',
      'WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT * FROM b',
      'SELECT 1;',
      'SELECT 1 -- 行注释\n',
      '/* 块注释 */ SELECT 1',
      "SELECT 'INSERT INTO t VALUES (1)' AS label",
      "SELECT 'a;b;c' AS s",
      "SELECT replace(name, 'a', 'b') FROM orders",
      'SELECT "update", "delete" FROM orders',
    ];
    for (const sql of allowed) expect(assertReadOnlySql(sql)).toBe(sql);
  });

  it('rejects writes, DDL, multi-statement, writable CTE and SELECT INTO', () => {
    const denied = [
      'INSERT INTO orders (order_id) VALUES (\'x\')',
      'UPDATE orders SET status = \'x\'',
      'DELETE FROM orders',
      'MERGE INTO orders t USING src ON 1=0 WHEN NOT MATCHED THEN INSERT VALUES (1)',
      'CREATE TABLE t (id int)',
      'DROP TABLE orders',
      'TRUNCATE orders',
      'PRAGMA table_info(orders)',
      'COPY orders FROM PROGRAM \'x\'',
      'EXPLAIN ANALYZE UPDATE orders SET status=\'x\'',
      'BEGIN',
      'COMMIT',
      'SELECT 1; INSERT INTO orders (order_id) VALUES (\'x\')',
      'SELECT 1; /* ok */ DROP TABLE orders',
      'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d',
      'WITH ins AS (INSERT INTO orders (order_id) VALUES (\'x\') RETURNING *) SELECT * FROM ins',
      'SELECT * INTO backup_orders FROM orders',
      '',
      '   ',
      '-- only comment',
      '/* x */',
    ];
    for (const sql of denied) {
      expect(() => assertReadOnlySql(sql), sql).toThrow(ReadOnlyViolation);
    }
    try {
      assertReadOnlySql('DROP TABLE x');
    } catch (error) {
      expect((error as ReadOnlyViolation).code).toBe('DB_SQL_NOT_READ_ONLY');
    }
  });
});
