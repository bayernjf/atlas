import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import { addFeedback, listFeedback } from './pg_feedback_store.js';

const FeedbackBody = z.object({
  type: z.enum(['bug', 'suggestion']),
  content: z.string().min(1).max(2000),
  contact: z.string().max(200).default(''),
});

function requireAnyPrincipal(auth: AuthService) {
  return async (request: FastifyRequest) => {
    const principal = await auth.principalForRequest(request);
    if (!principal) {
      throw new ApiError(401, { code: 'AUTH_UNAUTHENTICATED', message: '缺少或无效的登录凭证' });
    }
    return principal;
  };
}

export function registerFeedbackRoutes(app: FastifyInstance, auth: AuthService, pool: Pool): void {
  const requirePrincipal = requireAnyPrincipal(auth);

  app.post('/api/feedback', async (request, reply) => {
    const principal = await requirePrincipal(request);
    const parsed = FeedbackBody.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(422, parsed.error.issues);
    }
    const created = await addFeedback(pool, principal.tenantId, parsed.data);
    reply.code(201);
    return created;
  });

  app.get('/api/feedback', async (request) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'administer')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return { items: await listFeedback(pool, resolved.principal.tenantId) };
  });
}
