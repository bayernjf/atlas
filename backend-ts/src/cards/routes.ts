import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import { can } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import { listCards } from './catalog.js';

export function registerCardRoutes(app: FastifyInstance, auth: AuthService): void {
  app.get('/api/cards', async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, 'read')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return { items: listCards() };
  });
}
