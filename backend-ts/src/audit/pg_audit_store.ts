import type { Pool } from 'pg';

export interface AuditRow {
  id: string;
  tenantId: string;
  actor: string;
  action: string;
  statusCode: number;
  path: string;
  ip: string;
  at: string;
  seq: number;
}

interface RawAuditRow {
  id: string;
  tenant_id: string;
  actor: string;
  action: string;
  status_code: number;
  path: string;
  ip: string | null;
  at: string;
  seq: string | number;
}

export interface AuditFilters {
  actionPrefix?: string | null;
  actor?: string | null;
  sinceIso?: string | null;
  untilIso?: string | null;
  cursor?: number | null;
}

const COLS = 'id, tenant_id, actor, action, status_code, path, ip, at, seq';
const ESCAPE_PREFIX = (prefix: string): string => prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');

function rowToAudit(row: RawAuditRow): AuditRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    actor: row.actor,
    action: row.action,
    statusCode: Number(row.status_code),
    path: row.path,
    ip: row.ip ?? '',
    at: row.at,
    seq: Number(row.seq),
  };
}

function buildWhere(tenantId: string, filters: AuditFilters, includeCursor: boolean): { where: string; values: unknown[] } {
  const clauses = ['tenant_id = $1'];
  const values: unknown[] = [tenantId];
  const add = (clause: (placeholder: string) => string, value: unknown): void => {
    values.push(value);
    clauses.push(clause(`$${values.length}`));
  };
  if (filters.actionPrefix) {
    add((p) => `action LIKE ${p} ESCAPE '\\'`, `${ESCAPE_PREFIX(filters.actionPrefix!)}%`);
  }
  if (filters.actor) add((p) => `actor = ${p}`, filters.actor);
  if (includeCursor && filters.cursor !== undefined && filters.cursor !== null) {
    add((p) => `seq < ${p}`, filters.cursor);
  }
  if (filters.sinceIso) {
    add((p) => `at::timestamptz >= CAST(${p} AS timestamptz)`, filters.sinceIso);
  }
  if (filters.untilIso) {
    add((p) => `at::timestamptz <= CAST(${p} AS timestamptz)`, filters.untilIso);
  }
  return { where: clauses.join(' AND '), values };
}

export async function listAuditEvents(
  pool: Pool,
  tenantId: string,
  filters: AuditFilters & { limit: number },
): Promise<AuditRow[]> {
  const bounded = Math.max(1, Math.min(Number(filters.limit), 500));
  const { where, values } = buildWhere(tenantId, filters, true);
  values.push(bounded);
  const result = await pool.query<RawAuditRow>(
    `SELECT ${COLS} FROM audit_events WHERE ${where} ORDER BY seq DESC LIMIT $${values.length}`,
    values,
  );
  return result.rows.map(rowToAudit);
}

export async function exportAuditJsonl(
  pool: Pool,
  tenantId: string,
  filters: AuditFilters,
): Promise<string> {
  const { where, values } = buildWhere(tenantId, filters, false);
  const result = await pool.query<RawAuditRow>(
    `SELECT ${COLS} FROM audit_events WHERE ${where} ORDER BY seq ASC`,
    values,
  );
  return result.rows.map((row) => JSON.stringify(rowToAudit(row))).join('\n');
}
