/**
 * Read-only SQL static review compatible with `src/atlas/database/guard.py`.
 * Application-side first gate only; does not replace DB least-privilege or
 * PG `postgresql_readonly` connections.
 */
export const READ_ONLY_START = new Set(['SELECT', 'WITH']);

export const WRITE_VERBS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE',
  'RENAME', 'PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'CLUSTER', 'COPY', 'GRANT',
  'REVOKE', 'CALL', 'DO', 'SET', 'RESET', 'SHOW', 'EXEC', 'EXECUTE', 'INTO', 'BEGIN', 'START',
  'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'PREPARE', 'CHECKPOINT', 'ANALYZE', 'LOCK',
]);

const TOKEN_RE = /[A-Za-z_][A-Za-z_0-9$]*/g;

export class ReadOnlyViolation extends Error {
  readonly code = 'DB_SQL_NOT_READ_ONLY';
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyViolation';
  }
}

export function maskNonSqlText(sql: string): string {
  const out: string[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const nxt = i + 1 < n ? sql[i + 1]! : '';
    if (ch === '-' && nxt === '-') {
      const index = sql.indexOf('\n', i);
      const end = index === -1 ? n : index;
      out.push(' '.repeat(end - i));
      i = end;
      continue;
    }
    if (ch === '/' && nxt === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      out.push(' '.repeat(end - i));
      i = end;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'") {
          if (j + 1 < n && sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out.push(' '.repeat(j - i));
      i = j;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const close = sql.indexOf(ch, i + 1);
      const end = close === -1 ? n : close + 1;
      out.push(' '.repeat(end - i));
      i = end;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

export function assertReadOnlySql(sql: string): string {
  if (typeof sql !== 'string' || !sql.trim()) throw new ReadOnlyViolation('SQL 为空');
  const bare = maskNonSqlText(sql);
  const segments = bare.split(';').filter((segment) => segment.trim().length > 0);
  if (segments.length > 1) throw new ReadOnlyViolation('只读通道仅允许单条语句，检测到多语句堆叠');
  TOKEN_RE.lastIndex = 0;
  const tokens = [...bare.matchAll(TOKEN_RE)].map((match) => match[0]);
  if (tokens.length === 0) throw new ReadOnlyViolation('SQL 无有效关键字');
  const start = tokens[0]!.toUpperCase();
  if (!READ_ONLY_START.has(start)) {
    throw new ReadOnlyViolation(`只读通道仅允许 SELECT/WITH 起始，检测到：${start}`);
  }
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(bare)) !== null) {
    const word = match[0].toUpperCase();
    if (!WRITE_VERBS.has(word)) continue;
    const tail = bare.slice(match.index + match[0].length);
    if (tail.startsWith('(') || tail.trimStart().startsWith('(')) continue;
    throw new ReadOnlyViolation(`只读通道不允许写/DDL 关键字：${word}`);
  }
  return sql;
}
