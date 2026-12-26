import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import { listRecentUsage, summarizeUsage } from './pg_usage_store.js';

const GROUP_BY = new Set(['caller', 'model', 'day']);

function queryValue(request: FastifyRequest, name: string): unknown {
  const query = request.query as Record<string, unknown> | undefined;
  return query ? query[name] : undefined;
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 50;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new ApiError(422, [{ message: 'limit 必须为整数', received: raw }]);
  }
  return Number.parseInt(text, 10);
}

export function registerUsageRoutes(app: FastifyInstance, auth: AuthService, pool: Pool): void {
  const requireRead = async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'read')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return resolved.principal;
  };

  app.get('/api/usage/summary', async (request) => {
    const principal = await requireRead(request);
    const groupByRaw = queryValue(request, 'group_by') ?? 'caller';
    const groupBy = typeof groupByRaw === 'string' ? groupByRaw : String(groupByRaw);
    if (!GROUP_BY.has(groupBy)) {
      throw new ApiError(422, [`group_by 必须是 caller/model/day 之一，收到：${groupBy}`]);
    }
    const since = optionalString(queryValue(request, 'since'));
    const until = optionalString(queryValue(request, 'until'));
    return {
      groupBy,
      since,
      until,
      items: await summarizeUsage(pool, principal.tenantId, { since, until, groupBy }),
    };
  });

  app.get('/api/usage/recent', async (request) => {
    const principal = await requireRead(request);
    const limit = parseLimit(queryValue(request, 'limit'));
    return { items: await listRecentUsage(pool, principal.tenantId, limit) };
  });
}
