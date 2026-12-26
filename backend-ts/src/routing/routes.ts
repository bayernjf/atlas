import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { PgGraphStore } from '../graph/store.js';
import { RolloutConfigError, validateRolloutConfig } from './config.js';
import { PgRoutingStore, RolloutError, rolloutProjection } from './pg_store.js';

export interface RolloutRouteDeps {
  resolveActor(request: FastifyRequest, needOperate: boolean): Promise<{ tenant: string; actor: string }>;
}

export function registerRolloutRoutes(app: FastifyInstance, pool: Pool, deps: RolloutRouteDeps): void {
  const routing = new PgRoutingStore(pool);
  const graphs = new PgGraphStore(pool);

  const requireGraph = async (graphId: string, tenant: string): Promise<void> => {
    const draft = await graphs.get(graphId, tenant);
    if (draft !== null) return;
    const versions = await graphs.listVersions(graphId, tenant);
    if (versions.length === 0) throw new ApiError(404, `Graph 不存在：${graphId}`);
  };

  const handleRolloutError = (error: unknown): never => {
    if (error instanceof RolloutError) throw new ApiError(409, error.message);
    throw error;
  };

  app.get('/api/graphs/:graph_id/rollout', { schema: { operationId: 'get_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, false);
    const { graph_id: graphId } = request.params as { graph_id: string };
    await requireGraph(graphId, tenant);
    const state = await routing.snapshot(graphId, tenant);
    return rolloutProjection(state);
  });

  app.put('/api/graphs/:graph_id/rollout', { schema: { operationId: 'put_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    let config;
    try {
      config = validateRolloutConfig(request.body);
    } catch (error) {
      if (error instanceof RolloutConfigError) throw new ApiError(422, error.message);
      throw error;
    }
    const state = await routing.configure(graphId, tenant, config);
    return rolloutProjection(state);
  });

  app.post('/api/graphs/:graph_id/rollout/start', { schema: { operationId: 'start_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const versions = await graphs.listVersions(graphId, tenant);
    try {
      const state = await routing.start(graphId, tenant, versions);
      return rolloutProjection(state);
    } catch (error) {
      return handleRolloutError(error);
    }
  });

  app.post('/api/graphs/:graph_id/rollout/promote', { schema: { operationId: 'promote_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    try {
      const state = await routing.promote(graphId, tenant);
      return rolloutProjection(state);
    } catch (error) {
      return handleRolloutError(error);
    }
  });

  app.post('/api/graphs/:graph_id/rollout/rollback', { schema: { operationId: 'rollback_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    const body = request.body;
    if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new ApiError(422, [{ message: '请求体必须为对象', received: body }]);
    }
    const obj = (body ?? {}) as Record<string, unknown>;
    const reason = obj.reason ? String(obj.reason) : 'manual rollback';
    try {
      const state = await routing.rollback(graphId, tenant, 'manual', reason);
      return rolloutProjection(state);
    } catch (error) {
      return handleRolloutError(error);
    }
  });

  app.post('/api/graphs/:graph_id/rollout/reset', { schema: { operationId: 'reset_rollout' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, true);
    const { graph_id: graphId } = request.params as { graph_id: string };
    await requireGraph(graphId, tenant);
    const state = await routing.resetGraph(graphId, tenant);
    return rolloutProjection(state);
  });
}
