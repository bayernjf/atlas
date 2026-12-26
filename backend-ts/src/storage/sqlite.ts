import { DatabaseSync } from 'node:sqlite';

/** T0 dev-tier SQLite connectivity probe (no pg features; transition only). */
export function checkSqlite(path = ':memory:'): { ok: boolean; engine: string } {
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
    return { ok: row?.ok === 1, engine: 'sqlite' };
  } catch {
    return { ok: false, engine: 'sqlite' };
  } finally {
    db.close();
  }
}
