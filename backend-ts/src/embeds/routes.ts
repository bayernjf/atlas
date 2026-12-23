import { createHmac, timingSafeEqual } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { readSecret } from '../security/secrets.js';
import type { Capability } from '../templates/routes.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

const DEV_TOKEN_SECRET = 'atlas-dev-approval-email-insecure-do-not-use-in-prod';
const EMAIL_LINK_INVALID = '审批链接无效或已过期';
const DEFAULT_PUBLIC_URL = 'http://localhost:5174';
const MIN_TTL = 1;
const MAX_TTL = 86400;
const GRACE_SECONDS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nowIso(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

function resolveTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = readSecret('ATLAS_APPROVAL_HMAC_SECRET', env).trim();
  if (configured) return configured;
  const master = readSecret('ATLAS_MASTER_KEY', env).trim();
  if (master) return master;
  return DEV_TOKEN_SECRET;
}

function publicUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.ATLAS_PUBLIC_URL ?? '').trim() || DEFAULT_PUBLIC_URL;
  return raw.replace(/\/+$/, '');
}

function b64url(data: Buffer): string {
  return data.toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function sign(payloadB64: string, secret: string): string {
  return b64url(createHmac('sha256', secret).update(payloadB64, 'ascii').digest());
}

function issueToken(tenantId: string, graphId: string, ttlSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.trunc(ttlSeconds), MAX_TTL) + GRACE_SECONDS;
  const payload = JSON.stringify({ v: 1, tenant: tenantId, graph: graphId, iat: now, exp: now + ttl });
  const payloadB64 = b64url(Buffer.from(payload, 'utf8'));
  return `${payloadB64}.${sign(payloadB64, resolveTokenSecret())}`;
}

function verifyToken(token: string): Record<string, unknown> {
  if (typeof token !== 'string' || token.split('.').length !== 2) throw new ApiError(404, EMAIL_LINK_INVALID);
  const [payloadB64, signature] = token.split('.');
  if (!payloadB64 || !signature) throw new ApiError(404, EMAIL_LINK_INVALID);
  const expected = sign(payloadB64, resolveTokenSecret());
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw new ApiError(404, EMAIL_LINK_INVALID);
  }
  let body: unknown;
  try {
    const raw = Buffer.from(payloadB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    body = JSON.parse(raw);
  } catch {
    throw new ApiError(404, EMAIL_LINK_INVALID);
  }
  if (!isRecord(body)) throw new ApiError(404, EMAIL_LINK_INVALID);
  const exp = Number(body.exp ?? 0);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) throw new ApiError(404, EMAIL_LINK_INVALID);
  return body;
}

interface EmbedConfig {
  graph_id: string;
  enabled: boolean;
  token_ttl_seconds: number;
  created_at: string;
  updated_at: string;
}

function rowToConfig(row: Record<string, unknown>): EmbedConfig {
  return {
    graph_id: String(row.graph_id),
    enabled: Boolean(row.enabled),
    token_ttl_seconds: Number(row.token_ttl_seconds),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

async function getConfig(pool: Pool, tenant: string, graphId: string): Promise<EmbedConfig | null> {
  const result = await pool.query(
    `SELECT graph_id, enabled, token_ttl_seconds, created_at, updated_at
     FROM embed_configs WHERE tenant_id = $1 AND graph_id = $2`,
    [tenant, graphId],
  );
  return result.rows[0] ? rowToConfig(result.rows[0]) : null;
}

export function registerEmbedRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  app.get('/api/embeds/config', { schema: { operationId: 'list_embed_configs' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const result = await pool.query(
      `SELECT graph_id, enabled, token_ttl_seconds, created_at, updated_at
       FROM embed_configs WHERE tenant_id = $1 ORDER BY graph_id`,
      [tenant],
    );
    return { items: result.rows.map(rowToConfig) };
  });

  app.put('/api/embeds/config', { schema: { operationId: 'upsert_embed_config' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    if (!isRecord(request.body)) throw new ApiError(422, '请求体必须为对象');
    const body = request.body;
    if (typeof body.graph_id !== 'string' || body.graph_id.length < 1) {
      throw new ApiError(422, 'graph_id 不能为空');
    }
    const graphId = body.graph_id;
    let ttl = 3600;
    if ('token_ttl_seconds' in body) {
      if (typeof body.token_ttl_seconds !== 'number' || !Number.isInteger(body.token_ttl_seconds)) {
        throw new ApiError(422, 'token_ttl_seconds 必须是整数');
      }
      ttl = Math.max(MIN_TTL, Math.min(body.token_ttl_seconds, MAX_TTL));
    }
    const enabled = body.enabled === undefined ? false : Boolean(body.enabled);
    const now = nowIso();
    await pool.query(
      `INSERT INTO embed_configs (tenant_id, graph_id, enabled, token_ttl_seconds, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (tenant_id, graph_id) DO UPDATE SET enabled = EXCLUDED.enabled,
         token_ttl_seconds = EXCLUDED.token_ttl_seconds, updated_at = EXCLUDED.updated_at`,
      [tenant, graphId, enabled, ttl, now],
    );
    return (await getConfig(pool, tenant, graphId))!;
  });

  app.post('/api/embeds', { schema: { operationId: 'create_embed_token' } }, async (request, reply) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    if (!isRecord(request.body)) throw new ApiError(422, '请求体必须为对象');
    const graphId = request.body.graph_id;
    if (typeof graphId !== 'string' || graphId.length < 1) throw new ApiError(422, 'graph_id 不能为空');
    const config = await getConfig(pool, tenant, graphId);
    if (!config || !config.enabled) {
      throw new ApiError(422, `Graph ${graphId} 未启用只读嵌入，请先通过 PUT /api/embeds/config 开启`);
    }
    const token = issueToken(tenant, graphId, config.token_ttl_seconds);
    return reply.code(201).send({ token, tokenUrl: `${publicUrl()}/embed/${token}` });
  });

  app.get('/api/embeds/:token', { schema: { operationId: 'embed_readonly_view' } }, async (request) => {
    const { token } = request.params as { token: string };
    const body = verifyToken(token);
    const tenantId = String(body.tenant ?? '');
    const graphId = String(body.graph ?? '');
    const graphResult = await pool.query(
      `SELECT definition FROM graphs WHERE id = $1 AND tenant_id = $2`, [graphId, tenantId],
    );
    if (!graphResult.rows[0]) throw new ApiError(404, `Graph 不存在：${graphId}`);
    const raw = graphResult.rows[0].definition as Record<string, unknown>;
    const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
    const variables = Array.isArray(raw.variables) ? raw.variables.map((item) => {
      const variable = isRecord(item) ? item : {};
      return { name: variable.name ?? null, value: variable.value ?? null };
    }) : [];
    const runsResult = await pool.query(
      `SELECT id, status, started_at FROM runs WHERE tenant_id = $1 AND graph_id = $2
       ORDER BY started_at DESC LIMIT 20`,
      [tenantId, graphId],
    );
    const last = runsResult.rows[0];
    return {
      graphId,
      name: raw.name ?? '',
      nodeCount: nodes.length,
      variables,
      lastRun: last ? { runId: String(last.id), status: String(last.status), startedAt: last.started_at ?? null } : null,
    };
  });
}
