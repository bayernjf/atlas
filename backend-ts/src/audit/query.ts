/** Audit log query parameter helpers aligned with Python `services/audit_query.py`. */
export class AuditQueryError extends Error {
  constructor(readonly statusCode: number, readonly detail: unknown) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
    this.name = 'AuditQueryError';
  }
}

const ISO_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

export function parseAuditBound(value: string): Date {
  const raw = value.trim();
  const match = ISO_RE.exec(raw);
  if (!match) throw new Error(`invalid ISO-8601 datetime: ${raw}`);
  let normalized = raw.replace(' ', 'T');
  if (match[2] === undefined) {
    normalized = `${match[1]}T00:00:00Z`;
  } else if (match[6] === undefined) {
    normalized = `${normalized}Z`;
  } else if (/^[+-]\d{4}$/.test(match[6])) {
    normalized = `${normalized.slice(0, -5)}${match[6].slice(0, 3)}:${match[6].slice(3)}`;
  }
  const parsed = Date.parse(normalized);
  if (Number.isNaN(parsed)) throw new Error(`invalid ISO-8601 datetime: ${raw}`);
  // Reject calendar rollovers such as 2026-02-30 that JS Date.parse accepts.
  if (match[2] !== undefined) {
    const [year, month, day] = match[1]!.split('-').map(Number) as [number, number, number];
    const hour = Number(match[2]);
    const minute = Number(match[3]);
    const second = match[4] === undefined ? 0 : Number(match[4]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      throw new Error(`invalid ISO-8601 datetime: ${raw}`);
    }
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > daysInMonth) throw new Error(`invalid ISO-8601 datetime: ${raw}`);
  }
  return new Date(parsed);
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export interface AuditBoundInput {
  since: string | null;
  until: string | null;
  sinceIso: string | null;
  untilIso: string | null;
}

export function auditBounds(rawSince: unknown, rawUntil: unknown): AuditBoundInput {
  const lo = clean(rawSince);
  const hi = clean(rawUntil);
  const errors: string[] = [];
  const parsed: { since?: Date; until?: Date } = {};
  for (const [name, label, raw] of [
    ['since', 'since（起始时间）', lo],
    ['until', 'until（截止时间）', hi],
  ] as const) {
    if (raw === null) continue;
    try {
      parsed[name] = parseAuditBound(raw);
    } catch {
      errors.push(`${label}不是合法的 ISO-8601 时间：${raw}`);
    }
  }
  if (errors.length === 0 && lo && hi && parsed.since! > parsed.until!) {
    errors.push(`since 不能晚于 until（${lo} > ${hi}）`);
  }
  if (errors.length > 0) throw new AuditQueryError(422, errors);
  return {
    since: lo,
    until: hi,
    sinceIso: parsed.since ? parsed.since.toISOString() : null,
    untilIso: parsed.until ? parsed.until.toISOString() : null,
  };
}

export function auditCursor(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new AuditQueryError(422, [`cursor 必须为正整数游标，收到：${String(raw)}`]);
  }
  const value = Number.parseInt(text, 10);
  if (value < 1) {
    throw new AuditQueryError(422, [`cursor 必须为正整数游标，收到：${raw}`]);
  }
  return value;
}

export function auditLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 100;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new AuditQueryError(422, [`limit 必须为整数，收到：${String(raw)}`]);
  }
  return Math.max(1, Math.min(Number.parseInt(text, 10), 500));
}
