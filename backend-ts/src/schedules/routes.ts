import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import {
  CronExpressionError, formatUtcIso, nextFireUtc, resolveTimeZone, validateCron,
} from '../scheduling/cron.js';

const MAX_CRON_PREVIEW_HITS = 3;

const CronPreviewBody = z.object({
  cron: z.string().default(''),
  timeZone: z.string().default('UTC'),
});

export function registerScheduleRoutes(app: FastifyInstance, auth: AuthService): void {
  app.post('/api/schedules/cron-preview', async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'read')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    const parsed = CronPreviewBody.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(422, parsed.error.issues);
    const { timeZone } = parsed.data;
    const cron = parsed.data.cron.trim();
    if (!cron) {
      throw new ApiError(422, '请先填写 Cron 表达式（5 个字段：分 时 日 月 周）');
    }
    let cursor = new Date();
    const tz = resolveTimeZone(timeZone);
    let spec;
    try {
      spec = validateCron(cron, cursor, tz);
    } catch (error) {
      if (error instanceof CronExpressionError) {
        return { valid: false, message: error.message, nextFireAt: [], timeZone };
      }
      throw error;
    }
    const hits: string[] = [];
    while (hits.length < MAX_CRON_PREVIEW_HITS) {
      const upcoming = nextFireUtc(spec, cursor, tz);
      if (upcoming === null) break;
      hits.push(formatUtcIso(upcoming));
      cursor = upcoming;
    }
    return { valid: true, message: '', nextFireAt: hits, timeZone };
  });
}
