import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import type { Pool } from 'pg';
import { exportAuditJsonl, listAuditEvents } from './pg_audit_store.js';
import { auditBounds, auditCursor, auditLimit, AuditQueryError } from './query.js';

function queryValue(request: FastifyRequest, name: string): unknown {
  const query = request.query as Record<string, unknown> | undefined;
  return query ? query[name] : undefined;
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requireAdmin(auth: AuthService) {
  return async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'administer')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return resolved.principal;
  };
}

function handleQueryError(error: unknown): never {
  if (error instanceof AuditQueryError) {
    throw new ApiError(error.statusCode, error.detail);
  }
  throw error;
}

export function registerAuditRoutes(app: FastifyInstance, auth: AuthService, pool: Pool): void {
  const resolveAdmin = requireAdmin(auth);

  app.get('/api/audit/events', async (request) => {
    const principal = await resolveAdmin(request);
    try {
      const bounds = auditBounds(queryValue(request, 'since'), queryValue(request, 'until'));
      const cursor = auditCursor(queryValue(request, 'cursor'));
      const limit = auditLimit(queryValue(request, 'limit'));
      const items = await listAuditEvents(pool, principal.tenantId, {
        actionPrefix: clean(queryValue(request, 'action')),
        actor: clean(queryValue(request, 'actor')),
        sinceIso: bounds.sinceIso,
        untilIso: bounds.untilIso,
        cursor,
        limit,
      });
      const nextCursor = items.length === limit && items.length > 0 ? items[items.length - 1]!.seq : null;
      return { items, limit, nextCursor };
    } catch (error) {
      return handleQueryError(error);
    }
  });

  app.get('/api/audit/export', async (request, reply) => {
    const principal = await resolveAdmin(request);
    try {
      const format = queryValue(request, 'format') ?? 'jsonl';
      if (format !== 'jsonl') {
        throw new ApiError(422, '仅支持 format=jsonl');
      }
      const bounds = auditBounds(queryValue(request, 'since'), queryValue(request, 'until'));
      const body = await exportAuditJsonl(pool, principal.tenantId, {
        actionPrefix: clean(queryValue(request, 'action')),
        actor: clean(queryValue(request, 'actor')),
        sinceIso: bounds.sinceIso,
        untilIso: bounds.untilIso,
      });
      return reply
        .code(200)
        .header('content-type', 'application/x-ndjson; charset=utf-8')
        .header('content-disposition', 'attachment; filename="atlas-audit.jsonl"')
        .send(body);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return handleQueryError(error);
    }
  });
}
