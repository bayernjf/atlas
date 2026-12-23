import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { can, type Capability } from '../iam/principals.js';
import type { AuthService } from '../iam/routes.js';
import {
  buildModelConfig, maskedModelView, type ModelConfigStore,
} from '../llm/model_config.js';
import {
  effectiveModelSummary, hubBuiltinModels, hubStatus, isHubConfigured, loadHubProjection,
} from '../llm/hub.js';
import type { SecretProvider } from '../security/secrets.js';

const ModelConfigBody = z.object({
  model: z.string().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  baseUrl: z.string().nullable().optional(),
  enabled: z.boolean().nullable().optional(),
}).passthrough();

export interface ModelRouteOptions {
  store: ModelConfigStore;
  getProvider: () => SecretProvider;
  storageBackend: 'memory' | 'pg';
  pool: Pool | null;
}

function parseBody(body: unknown): z.infer<typeof ModelConfigBody> {
  const parsed = ModelConfigBody.safeParse(body ?? {});
  if (!parsed.success) throw new ApiError(422, parsed.error.issues);
  return parsed.data;
}

export function registerModelRoutes(app: FastifyInstance, auth: AuthService, options: ModelRouteOptions): void {
  const require = (capability: Capability) => async (request: FastifyRequest) => {
    const resolved = await auth.requireBusinessPrincipal(request);
    if (!can(resolved.principal.role, capability)) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return resolved.principal;
  };

  app.get('/api/models', async (request) => {
    const principal = await require('read')(request);
    const store = options.store;
    const byok = await store.getByok(principal.tenantId);
    const projection = await loadHubProjection(options.pool, options.storageBackend);
    const viaHub = isHubConfigured();
    const builtin = await store.getBuiltin();
    return {
      hub: hubStatus(projection),
      builtin: viaHub ? null : builtin ? maskedModelView(builtin, options.getProvider()) : null,
      builtinModels: viaHub ? hubBuiltinModels(projection) : [],
      byok: byok ? maskedModelView(byok, options.getProvider()) : null,
      effective: await effectiveModelSummary(
        store, options.pool, options.storageBackend, principal.tenantId, options.getProvider(),
      ),
    };
  });

  app.put('/api/models/builtin', async (request) => {
    await require('administer')(request);
    parseBody(request.body);
    throw new ApiError(
      410,
      '内置模型已改由 model-hub 投影同步，不再支持手工写入；请在 hub 管理。',
    );
  });

  app.get('/api/models/byok', async (request) => {
    const principal = await require('read')(request);
    const cfg = await options.store.getByok(principal.tenantId);
    return cfg ? maskedModelView(cfg, options.getProvider()) : { configured: false };
  });

  app.put('/api/models/byok', async (request) => {
    const principal = await require('operate')(request);
    const body = parseBody(request.body);
    const existing = await options.store.getByok(principal.tenantId);
    let cfg;
    try {
      cfg = buildModelConfig('byok', body, existing, principal.username, options.getProvider());
    } catch (error) {
      if ((error as Error).message === 'MODEL_REQUIRED') {
        throw new ApiError(422, '模型名不能为空');
      }
      throw error;
    }
    const saved = await options.store.setByok(principal.tenantId, cfg);
    return maskedModelView(saved, options.getProvider());
  });
}
