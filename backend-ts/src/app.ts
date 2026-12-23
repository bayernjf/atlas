import { timingSafeEqual } from 'node:crypto';

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { z } from 'zod';

import { loadConfig, readPositiveInt, readStorageBackend, type AppConfig } from './config.js';
import { ApiError } from './errors.js';
import { registerAuthRoutes } from './iam/routes.js';
import type { AuthUserStore } from './iam/accounts.js';
import type { AuthSessionStore } from './iam/sessions.js';
import { PgUserStore } from './iam/pg_accounts.js';
import { PgSessionStore } from './iam/pg_sessions.js';
import { can } from './iam/principals.js';
import { CODE_PASSWORD_CHANGE_REQUIRED, PASSWORD_CHANGE_REQUIRED_MESSAGE, demoSurfaceEnabled } from './iam/accounts.js';
import { registerOpenApi } from './openapi.js';
import { registerAuditRoutes } from './audit/routes.js';
import { registerFeedbackRoutes } from './feedback/routes.js';
import { registerUsageRoutes } from './usage/routes.js';
import { registerCardRoutes } from './cards/routes.js';
import { registerA2ARoutes } from './a2a/routes.js';
import { registerScheduleRoutes } from './schedules/routes.js';
import { registerModelRoutes } from './models/routes.js';
import { registerGraphRoutes } from './graph/routes.js';
import { registerRolloutRoutes } from './routing/routes.js';
import { registerTemplateRoutes } from './templates/routes.js';
import { registerMonitoringRoutes } from './monitoring/routes.js';
import { registerAgentRoutes } from './agents/routes.js';
import { registerEmbedRoutes } from './embeds/routes.js';
import { registerMemoryRoutes } from './memory/routes.js';
import { registerModelHubSsoRoutes } from './iam/model_hub_sso.js';
import { registerDemoRoutes } from './demo/routes.js';
import { registerRuntimeRoutes } from './runtime/routes.js';
import { registerUserTemplateRoutes } from './templates/user_routes.js';
import { registerRecordingRoutes } from './recordings/routes.js';
import { registerConnectionRoutes } from './connections/routes.js';
import { registerShadowRoutes } from './shadow/routes.js';
import { registerApprovalRoutes } from './approvals/routes.js';
import { registerReflectionRoutes } from './reflection/routes.js';
import { registerChannelRoutes } from './channels/routes.js';
import { registerOpenApiImportRoutes } from './openapi_imports/routes.js';
import { registerExperimentRoutes } from './experiments/routes.js';
import { registerAdapterRoutes } from './adapters/routes.js';
import { InMemoryModelConfigStore, PgModelConfigStore, type ModelConfigStore } from './llm/model_config.js';
import { buildSecretProviderFromEnv, type SecretProvider } from './security/secrets.js';

interface GraphRow {
  id: string;
  tenant_id: string;
  node_count: number;
  updated_at: string;
}

interface Database {
  graphs: GraphRow;
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice(7);
}

function requireToken(request: FastifyRequest, configured: string): void {
  const token = bearer(request);
  if (!configured || !token || !constantTimeEquals(token, configured)) {
    throw new ApiError(401, { code: 'AUTH_UNAUTHENTICATED', message: '缺少或无效的登录凭证' });
  }
}

function pythonIsoNow(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

const CreateGraphBody = z.object({
  version: z.literal(1).default(1),
  nodes: z.array(z.record(z.string(), z.unknown())),
  edges: z.array(z.record(z.string(), z.unknown())).optional(),
});

export interface AppOptions {
  config?: AppConfig;
  pool?: Pool;
  logger?: boolean;
  auditAuth?: boolean;
  iamStorage?: 'memory' | 'pg';
  iamUsers?: AuthUserStore;
  iamSessions?: AuthSessionStore;
  modelConfig?: ModelConfigStore;
  secretProvider?: SecretProvider;
}

export function buildApp(options: AppOptions = {}): { app: FastifyInstance; pool: Pool; db: Kysely<Database>; auth: ReturnType<typeof registerAuthRoutes>; openapi: ReturnType<typeof registerOpenApi> } {
  const config = options.config ?? loadConfig();
  const pool = options.pool ?? new Pool({ connectionString: config.databaseUrl });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });
  const app = Fastify({ logger: options.logger ?? false, routerOptions: { maxParamLength: 4096 } });
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    (request as FastifyRequest & { rawBody?: Buffer }).rawBody = raw;
    if (raw.length === 0) { done(null, {}); return; }
    try { done(null, JSON.parse(raw.toString('utf8'))); }
    catch { const error = new Error('请求体不是合法 JSON') as Error & { statusCode?: number }; error.statusCode = 400; done(error, undefined); }
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({ detail: error.detail });
    }
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ detail: (error as Error).message });
    }
    console.error(`unhandled error on ${request.method} ${request.url}`, error);
    return reply.code(500).send({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      detail: 'internal error',
      instance: request.url,
    });
  });

  const openapi = registerOpenApi(app);

  const maxBodyBytes = config.maxBodyBytes ?? readPositiveInt('ATLAS_MAX_BODY_BYTES', 2 * 1024 * 1024);
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || !['POST', 'PUT', 'PATCH'].includes(request.method)) return undefined;
    const raw = request.headers['content-length'];
    if (typeof raw === 'string' && /^\d+$/.test(raw) && Number(raw) > maxBodyBytes) {
      return reply.code(413).send({ detail: '请求体超过大小上限' });
    }
    return undefined;
  });

  const auditLogin = options.auditAuth
    ? async (entry: { tenantId: string; actor: string; ip: string }) => {
        const seqResult = await pool.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
        const seq = Number(seqResult.rows[0]?.seq);
        await pool.query(
          `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
           VALUES ($1, $2, $3, $4, 'POST /api/auth/login', 200, '/api/auth/login', $5, $6)`,
          [entry.tenantId, `aud-${seq}`, seq, entry.actor, entry.ip, pythonIsoNow()],
        );
      }
    : undefined;
  const storageBackend = config.storageBackend ?? readStorageBackend();
  const iamStorage = options.iamStorage ?? storageBackend;
  const modelConfig = options.modelConfig ?? (storageBackend === 'pg' ? new PgModelConfigStore(pool) : new InMemoryModelConfigStore());
  let secretProvider = options.secretProvider;
  const getSecretProvider = (): SecretProvider => {
    secretProvider ??= buildSecretProviderFromEnv();
    return secretProvider;
  };
  const iamUsers = options.iamUsers ?? (iamStorage === 'pg' ? new PgUserStore(pool) : undefined);
  const iamSessions = options.iamSessions ?? (iamStorage === 'pg' ? new PgSessionStore(pool) : undefined);
  const auth = registerAuthRoutes(app, {
    ...(auditLogin ? { auditLogin } : {}),
    ...(iamUsers ? { users: iamUsers } : {}),
    ...(iamSessions ? { sessions: iamSessions } : {}),
  });

  registerModelHubSsoRoutes(app, auth.sessions);

  app.get('/api/health', async () => ({ status: 'ok', demo_surface: demoSurfaceEnabled() }));

  app.get('/api/ready', async (_request, reply) => {
    try {
      await sql`SELECT 1`.execute(db);
      return reply.code(200).send({ status: 'ready', storage: 'pg', database: 'ok' });
    } catch (error) {
      return reply.code(503).send({
        status: 'not_ready',
        storage: 'pg',
        database: 'unavailable',
        error: (error as Error).name,
      });
    }
  });

  app.get('/metrics', async (request, reply) => {
    const prod = (process.env.ATLAS_ENV ?? 'dev').trim().toLowerCase() === 'prod';
    if (prod) {
      const token = config.metricsToken;
      if (!token) return reply.code(404).send();
      const authorization = request.headers.authorization ?? '';
      if (!constantTimeEquals(authorization, `Bearer ${token}`)) return reply.code(401).send();
    }
    const body = [
      '# HELP atlas_up Atlas 进程存活标记（恒为 1）',
      '# TYPE atlas_up gauge',
      'atlas_up 1',
      '# HELP atlas_storage_backend_info 存储后端信息（按 backend 标签取值恒为 1）',
      '# TYPE atlas_storage_backend_info gauge',
      'atlas_storage_backend_info{backend="pg"} 1',
      '# HELP atlas_tenants_active 进程内已装配租户数',
      '# TYPE atlas_tenants_active gauge',
      'atlas_tenants_active 0',
      '',
    ].join('\n');
    return reply.code(200).header('content-type', 'text/plain; version=0.0.4; charset=utf-8').send(body);
  });

  const resolveGraphActor = async (request: FastifyRequest, needOperate: boolean) => {
    const principal = await auth.principalForRequest(request);
    if (principal) {
      if (await auth.users.mustChangePassword(principal.tenantId, principal.username)) {
        throw new ApiError(403, { code: CODE_PASSWORD_CHANGE_REQUIRED, message: PASSWORD_CHANGE_REQUIRED_MESSAGE });
      }
      if (needOperate && !can(principal.role, 'operate')) {
        throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
      }
      return { tenant: principal.tenantId, actor: principal.username };
    }
    requireToken(request, config.apiToken);
    const role = String(request.headers['x-atlas-role'] ?? 'operate');
    if (needOperate && role !== 'operate' && role !== 'admin') {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return {
      tenant: String(request.headers['x-atlas-tenant'] ?? 'demo'),
      actor: String(request.headers['x-atlas-actor'] ?? 'ts-spike'),
    };
  };

  registerAuditRoutes(app, auth, pool);
  registerFeedbackRoutes(app, auth, pool);
  registerUsageRoutes(app, auth, pool);
  registerCardRoutes(app, auth);
  registerA2ARoutes(app);
  registerScheduleRoutes(app, auth, pool);
  registerModelRoutes(app, auth, { store: modelConfig, getProvider: getSecretProvider, storageBackend, pool });

  registerGraphRoutes(app, pool, { resolveActor: resolveGraphActor });
  registerRolloutRoutes(app, pool, { resolveActor: resolveGraphActor });
  const resolveCapabilityActor = async (request: FastifyRequest, capability: 'read' | 'operate' | 'administer') => {
    const principal = await auth.principalForRequest(request);
    if (principal) {
      if (await auth.users.mustChangePassword(principal.tenantId, principal.username)) {
        throw new ApiError(403, { code: CODE_PASSWORD_CHANGE_REQUIRED, message: PASSWORD_CHANGE_REQUIRED_MESSAGE });
      }
      if (!can(principal.role, capability)) {
        throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
      }
      return { tenant: principal.tenantId, actor: principal.username };
    }
    requireToken(request, config.apiToken);
    const role = String(request.headers['x-atlas-role'] ?? 'operate');
    const allowed = capability === 'administer' ? role === 'admin' : capability === 'operate' ? (role === 'operate' || role === 'admin') : true;
    if (!allowed) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return {
      tenant: String(request.headers['x-atlas-tenant'] ?? 'demo'),
      actor: String(request.headers['x-atlas-actor'] ?? 'ts-spike'),
    };
  };
  registerTemplateRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerMonitoringRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerAgentRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerEmbedRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerMemoryRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerDemoRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerRuntimeRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerUserTemplateRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerRecordingRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerConnectionRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerShadowRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerApprovalRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerReflectionRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerChannelRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerOpenApiImportRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerExperimentRoutes(app, pool, { resolveActor: resolveCapabilityActor });
  registerAdapterRoutes(app, pool, { resolveActor: resolveCapabilityActor });

  app.post('/api/a2a/tasks', { schema: { operationId: 'a2a_tasks' } }, async (request) => {
    await resolveCapabilityActor(request, 'operate');
    throw new ApiError(501, 'A2A 任务执行依赖图运行时 run_graph，尚未迁移');
  });


  app.get('/api/graphs', async (request) => {
    const { tenant } = await resolveGraphActor(request, false);
    const rows = await db
      .selectFrom('graphs')
      .select(['id', 'node_count', 'updated_at'])
      .where('tenant_id', '=', tenant)
      .orderBy('updated_at')
      .execute();
    return { items: rows };
  });

  app.post('/api/graphs', async (request) => {
    const { tenant, actor } = await resolveGraphActor(request, true);
    const parsed = CreateGraphBody.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(422, { code: 'GRAPH_VALIDATION_ERROR', message: '图定义无效', issues: parsed.error.issues });
    }
    const body = parsed.data;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const seqResult = await client.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
      const seq = Number(seqResult.rows[0]?.seq);
      const graphId = `graph-${seq}`;
      const now = pythonIsoNow();
      await client.query(
        `INSERT INTO graphs (id, tenant_id, definition, node_count, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5)`,
        [graphId, tenant, JSON.stringify(body), body.nodes.length, now],
      );
      const auditSeqResult = await client.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
      const auditSeq = Number(auditSeqResult.rows[0]?.seq);
      const ip = request.ip ?? '';
      await client.query(
        `INSERT INTO audit_events (tenant_id, id, seq, actor, action, status_code, path, ip, at)
         VALUES ($1, $2, $3, $4, $5, 201, $6, $7, $8)`,
        [tenant, `aud-${auditSeq}`, auditSeq, actor, 'POST /api/graphs', '/api/graphs', ip, now],
      );
      await client.query('COMMIT');
      return { id: graphId, version: 1 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  return { app, pool, db, auth, openapi };
}
