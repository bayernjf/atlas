import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { EgressDenied, localFixturePermit, validateEgressUrlAsync } from '../security/egress.js';
import { buildSecretProviderFromEnv, readSecret } from '../security/secrets.js';
import type { Capability } from '../templates/routes.js';
import { OAUTH_CALLBACK_HTML } from './callback.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface ConnRow {
  id: string; tenant_id: string; seq: string | number; provider: string; display_name: string;
  auth_url: string; token_url: string; client_id: string; client_secret_envelope: string | null;
  scopes: string; redirect_uri: string; status: string; access_token_envelope: string | null;
  refresh_token_envelope: string | null; token_type: string | null; expires_at: string | null;
  last_error: string | null; created_by: string | null; created_at: string; updated_at: string;
}

interface Connection {
  id: string; tenant_id: string; provider: string; display_name: string; auth_url: string;
  token_url: string; client_id: string; client_secret_envelope: string | null; scopes: string[];
  redirect_uri: string; status: string; access_token_envelope: string | null;
  refresh_token_envelope: string | null; token_type: string | null; expires_at: string | null;
  last_error: string | null; created_by: string | null; created_at: string; updated_at: string;
}

const COLS = `id, tenant_id, seq, provider, display_name, auth_url, token_url, client_id,
  client_secret_envelope, scopes, redirect_uri, status, access_token_envelope,
  refresh_token_envelope, token_type, expires_at, last_error, created_by, created_at, updated_at`;
const DEV_STATE_SECRET = 'atlas-dev-oauth-state-insecure-do-not-use-in-prod';

class ConnError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400, readonly params?: Record<string, unknown>) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stateSecret(): string {
  const master = readSecret('ATLAS_MASTER_KEY').trim();
  if (master) return master;
  if ((process.env.ATLAS_ENV ?? 'dev') === 'prod') {
    throw new Error('ATLAS_ENV=prod 下必须配置 ATLAS_MASTER_KEY（≥32 字节），OAuth state 签名拒绝使用 dev 密钥');
  }
  return DEV_STATE_SECRET;
}

function sign(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64, 'ascii').digest('base64url');
}

function buildState(tenant: string, connId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    tenant, conn: connId, nonce: randomBytes(16).toString('base64url'), iat: now, exp: now + 600,
  })).toString('base64url');
  return `${payload}.${sign(payload, stateSecret())}`;
}

function verifyState(token: string, tenant: string, connId: string): void {
  if (typeof token !== 'string' || token.split('.').length !== 2) throw new ConnError('OAUTH_STATE_INVALID', '授权 state 校验失败：state 格式非法', 400, { detail: 'state 格式非法' });
  const [payload, sig] = token.split('.') as [string, string];
  const expected = sign(payload, stateSecret());
  const left = Buffer.from(sig); const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new ConnError('OAUTH_STATE_INVALID', '授权 state 校验失败：state 签名不匹配', 400, { detail: 'state 签名不匹配' });
  }
  let body: Record<string, unknown>;
  try { body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>; }
  catch { throw new ConnError('OAUTH_STATE_INVALID', '授权 state 校验失败：state 载荷无法解析', 400, { detail: 'state 载荷无法解析' }); }
  if (Number(body.exp ?? 0) < Math.floor(Date.now() / 1000)) {
    throw new ConnError('OAUTH_STATE_INVALID', '授权 state 校验失败：state 已过期', 400, { detail: 'state 已过期' });
  }
  if (body.tenant !== tenant || body.conn !== connId) {
    throw new ConnError('OAUTH_STATE_INVALID', '授权 state 校验失败：state 与租户或连接不匹配', 400, { detail: 'state 与租户或连接不匹配' });
  }
}

function fromRow(row: ConnRow): Connection {
  let scopes: string[] = [];
  try { const parsed = JSON.parse(row.scopes || '[]') as unknown; if (Array.isArray(parsed)) scopes = parsed.map(String); } catch { scopes = []; }
  return {
    id: row.id, tenant_id: row.tenant_id, provider: row.provider, display_name: row.display_name,
    auth_url: row.auth_url, token_url: row.token_url, client_id: row.client_id,
    client_secret_envelope: row.client_secret_envelope, scopes, redirect_uri: row.redirect_uri || '',
    status: row.status, access_token_envelope: row.access_token_envelope,
    refresh_token_envelope: row.refresh_token_envelope, token_type: row.token_type,
    expires_at: row.expires_at, last_error: row.last_error, created_by: row.created_by,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

function publicView(conn: Connection): Record<string, unknown> {
  return {
    id: conn.id, provider: conn.provider, displayName: conn.display_name, authUrl: conn.auth_url,
    tokenUrl: conn.token_url, clientId: conn.client_id, hasClientSecret: Boolean(conn.client_secret_envelope),
    scopes: conn.scopes, redirectUri: conn.redirect_uri, status: conn.status,
    tokenType: conn.token_type, expiresAt: conn.expires_at, lastError: conn.last_error,
    createdBy: conn.created_by, createdAt: conn.created_at, updatedAt: conn.updated_at,
  };
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return false;
  return Date.now() >= parsed.getTime() - 60_000;
}

function computeExpiresAt(expiresIn: number | null): string | null {
  return expiresIn === null ? null : new Date(Date.now() + expiresIn * 1000).toISOString();
}

function defaultRedirectUri(): string {
  return (process.env.ATLAS_OAUTH_REDIRECT_URI ?? '').trim() || 'http://localhost:8000/connections/callback';
}

function requireStr(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim()) throw new ConnError('MISSING_PARAMETER', `缺少 ${field}`, 422);
  return value.trim();
}

export function registerConnectionRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  const provider = buildSecretProviderFromEnv();

  const fail = (error: unknown, reply: FastifyReply) => {
    if (error instanceof ConnError) {
      const detail: Record<string, unknown> = { code: error.code, message: error.message };
      if (error.params) detail.params = error.params;
      reply.code(error.statusCode);
      return { detail };
    }
    throw error;
  };

  const load = async (tenant: string, id: string): Promise<Connection | null> => {
    const result = await pool.query<ConnRow>(`SELECT ${COLS} FROM oauth_connections WHERE tenant_id = $1 AND id = $2`, [tenant, id]);
    return result.rows[0] ? fromRow(result.rows[0]) : null;
  };

  const requireConn = async (tenant: string, id: string): Promise<Connection> => {
    const conn = await load(tenant, id);
    if (!conn) throw new ConnError('CONNECTION_NOT_FOUND', '连接不存在或不属于当前租户', 404);
    return conn;
  };

  const checkUrl = async (url: string, field: string): Promise<void> => {
    if (!url.trim()) throw new ConnError('MISSING_PARAMETER', `缺少 ${field}`, 422);
    try { await validateEgressUrlAsync(url.trim(), { permitCidrs: localFixturePermit() }); }
    catch (error) {
      if (error instanceof EgressDenied) {
        throw new ConnError(error.code, `${field} 出向校验未通过：${error.message}`, 400);
      }
      throw new ConnError('EGRESS_INVALID_URL', `${field} 出向校验未通过：${error instanceof Error ? error.message : String(error)}`, 400);
    }
  };

  const save = async (conn: Connection): Promise<Connection> => {
    conn.updated_at = new Date().toISOString();
    await pool.query(
      `UPDATE oauth_connections SET provider = $1, display_name = $2, auth_url = $3, token_url = $4,
         client_id = $5, client_secret_envelope = $6, scopes = $7, redirect_uri = $8, status = $9,
         access_token_envelope = $10, refresh_token_envelope = $11, token_type = $12,
         expires_at = $13, last_error = $14, updated_at = $15 WHERE tenant_id = $16 AND id = $17`,
      [conn.provider, conn.display_name, conn.auth_url, conn.token_url, conn.client_id,
        conn.client_secret_envelope, JSON.stringify(conn.scopes), conn.redirect_uri, conn.status,
        conn.access_token_envelope, conn.refresh_token_envelope, conn.token_type, conn.expires_at,
        conn.last_error, conn.updated_at, conn.tenant_id, conn.id],
    );
    return conn;
  };

  const decrypt = (envelope: string | null): string => envelope ? provider.decrypt(envelope) : '';

  const postForm = async (url: string, data: Record<string, string>, failurePrefix: string): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(data).toString(),
      });
    } catch (error) {
      throw new Error(`${failurePrefix}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`token 端点返回非 2xx：${response.status} ${text.slice(0, 200)}`);
    }
    let parsed: unknown;
    try { parsed = await response.json(); } catch { throw new Error('token 端点响应不是合法 JSON'); }
    if (!isRecord(parsed) || !parsed.access_token) throw new Error('token 端点响应缺少 access_token');
    return parsed;
  };

  const applyBundle = (conn: Connection, data: Record<string, unknown>, keepRefresh: boolean): void => {
    conn.access_token_envelope = provider.encrypt(String(data.access_token));
    if (data.refresh_token) conn.refresh_token_envelope = provider.encrypt(String(data.refresh_token));
    else if (!keepRefresh) conn.refresh_token_envelope = null;
    conn.token_type = data.token_type ? String(data.token_type) : (conn.token_type || 'Bearer');
    const rawExpires = data.expires_in;
    let expiresIn: number | null = null;
    if (rawExpires !== undefined && rawExpires !== null) {
      const parsed = Number.parseInt(String(rawExpires), 10);
      expiresIn = Number.isFinite(parsed) ? parsed : null;
    }
    conn.expires_at = computeExpiresAt(expiresIn);
    conn.status = 'connected';
    conn.last_error = null;
  };

  app.post('/api/connections', { schema: { operationId: 'connection_create' } }, async (request, reply) => {
    try {
      const { tenant, actor } = await deps.resolveActor(request, 'administer');
      const body = isRecord(request.body) ? request.body : {};
      const providerName = requireStr(body, 'provider');
      const displayName = requireStr(body, 'displayName');
      const authUrl = requireStr(body, 'authUrl');
      const tokenUrl = requireStr(body, 'tokenUrl');
      const clientId = requireStr(body, 'clientId');
      await checkUrl(authUrl, 'authUrl');
      await checkUrl(tokenUrl, 'tokenUrl');
      const scopesRaw = body.scopes ?? [];
      if (!Array.isArray(scopesRaw) || !scopesRaw.every((item) => typeof item === 'string')) {
        throw new ConnError('CONNECTION_SCOPES_INVALID', 'scopes 必须是字符串数组', 422);
      }
      const redirectUri = typeof body.redirectUri === 'string' && body.redirectUri.trim() ? body.redirectUri.trim() : defaultRedirectUri();
      const secret = typeof body.clientSecret === 'string' && body.clientSecret ? body.clientSecret : '';
      const secretEnv = secret ? provider.encrypt(secret) : null;
      const now = new Date().toISOString();
      const client = await pool.connect();
      let seq = 0; let id = '';
      try {
        await client.query('BEGIN');
        const seqResult = await client.query<{ value: string | number }>(`SELECT nextval('storage_id_seq') AS value`);
        seq = Number(seqResult.rows[0]!.value);
        id = `conn-${seq}`;
        await client.query(
          `INSERT INTO oauth_connections (id, tenant_id, seq, provider, display_name, auth_url, token_url,
             client_id, client_secret_envelope, scopes, redirect_uri, status, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', $12, $13, $13)`,
          [id, tenant, seq, providerName, displayName, authUrl, tokenUrl, clientId, secretEnv,
            JSON.stringify(scopesRaw), redirectUri, actor, now],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
      const conn = await requireConn(tenant, id);
      reply.code(201);
      return publicView(conn);
    } catch (error) { return fail(error, reply); }
  });

  app.get('/api/connections', { schema: { operationId: 'connection_list' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const result = await pool.query<ConnRow>(`SELECT ${COLS} FROM oauth_connections WHERE tenant_id = $1 ORDER BY seq`, [tenant]);
    return { items: result.rows.map((row) => publicView(fromRow(row))) };
  });

  app.get('/api/connections/:conn_id', { schema: { operationId: 'connection_get' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'read');
      const { conn_id: id } = request.params as { conn_id: string };
      return publicView(await requireConn(tenant, id));
    } catch (error) { return fail(error, reply); }
  });

  app.put('/api/connections/:conn_id', { schema: { operationId: 'connection_update' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'administer');
      const { conn_id: id } = request.params as { conn_id: string };
      const conn = await requireConn(tenant, id);
      const body = isRecord(request.body) ? request.body : {};
      if (typeof body.provider === 'string' && body.provider.trim()) conn.provider = body.provider.trim();
      if (typeof body.displayName === 'string' && body.displayName.trim()) conn.display_name = body.displayName.trim();
      if (typeof body.clientId === 'string' && body.clientId.trim()) conn.client_id = body.clientId.trim();
      if (typeof body.authUrl === 'string' && body.authUrl.trim()) {
        await checkUrl(body.authUrl, 'authUrl'); conn.auth_url = body.authUrl.trim();
      }
      if (typeof body.tokenUrl === 'string' && body.tokenUrl.trim()) {
        await checkUrl(body.tokenUrl, 'tokenUrl'); conn.token_url = body.tokenUrl.trim();
      }
      if ('scopes' in body) {
        const scopesRaw = body.scopes ?? [];
        if (!Array.isArray(scopesRaw) || !scopesRaw.every((item) => typeof item === 'string')) {
          throw new ConnError('CONNECTION_SCOPES_INVALID', 'scopes 必须是字符串数组', 422);
        }
        conn.scopes = [...scopesRaw];
      }
      if (typeof body.redirectUri === 'string' && body.redirectUri.trim()) conn.redirect_uri = body.redirectUri.trim();
      if (typeof body.clientSecret === 'string' && body.clientSecret) conn.client_secret_envelope = provider.encrypt(body.clientSecret);
      await save(conn);
      return publicView(conn);
    } catch (error) { return fail(error, reply); }
  });

  app.delete('/api/connections/:conn_id', { schema: { operationId: 'connection_delete' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'administer');
      const { conn_id: id } = request.params as { conn_id: string };
      await requireConn(tenant, id);
      await pool.query(`DELETE FROM oauth_connections WHERE tenant_id = $1 AND id = $2`, [tenant, id]);
      return { deleted: true };
    } catch (error) { return fail(error, reply); }
  });

  app.post('/api/connections/:conn_id/authorize', { schema: { operationId: 'connection_authorize' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'operate');
      const { conn_id: id } = request.params as { conn_id: string };
      const conn = await requireConn(tenant, id);
      const state = buildState(tenant, conn.id);
      const params = new URLSearchParams({
        response_type: 'code', client_id: conn.client_id, redirect_uri: conn.redirect_uri, state,
      });
      if (conn.scopes.length) params.set('scope', conn.scopes.join(' '));
      const separator = conn.auth_url.includes('?') ? '&' : '?';
      return { authorizeUrl: `${conn.auth_url}${separator}${params.toString()}`, state, expiresIn: 600 };
    } catch (error) { return fail(error, reply); }
  });

  app.post('/api/connections/:conn_id/exchange', { schema: { operationId: 'connection_exchange' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'operate');
      const { conn_id: id } = request.params as { conn_id: string };
      const conn = await requireConn(tenant, id);
      const body = isRecord(request.body) ? request.body : {};
      verifyState(typeof body.state === 'string' ? body.state : '', tenant, conn.id);
      if (typeof body.code !== 'string' || !body.code.trim()) throw new ConnError('MISSING_PARAMETER', '缺少授权码 code', 422);
      let data: Record<string, unknown>;
      try {
        data = await postForm(conn.token_url, {
          grant_type: 'authorization_code', code: body.code.trim(), redirect_uri: conn.redirect_uri,
          client_id: conn.client_id, client_secret: decrypt(conn.client_secret_envelope),
        }, '请求 token 端点失败');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        conn.status = 'error'; conn.last_error = message; await save(conn);
        throw new ConnError('OAUTH_TOKEN_FAILED', `换取令牌失败：${message}`, 502, { detail: message });
      }
      applyBundle(conn, data, false);
      await save(conn);
      return publicView(conn);
    } catch (error) { return fail(error, reply); }
  });

  app.post('/api/connections/:conn_id/refresh', { schema: { operationId: 'connection_refresh' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'operate');
      const { conn_id: id } = request.params as { conn_id: string };
      const conn = await requireConn(tenant, id);
      if (!conn.refresh_token_envelope) throw new ConnError('OAUTH_NO_REFRESH_TOKEN', '该连接没有 refresh_token，请重新走授权流程', 400);
      let data: Record<string, unknown>;
      try {
        data = await postForm(conn.token_url, {
          grant_type: 'refresh_token', refresh_token: decrypt(conn.refresh_token_envelope),
          client_id: conn.client_id, client_secret: decrypt(conn.client_secret_envelope),
        }, '刷新 token 请求失败');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        conn.status = 'error'; conn.last_error = message; await save(conn);
        throw new ConnError('OAUTH_REFRESH_FAILED', `刷新令牌失败：${message}`, 502, { detail: message });
      }
      applyBundle(conn, data, true);
      await save(conn);
      return publicView(conn);
    } catch (error) { return fail(error, reply); }
  });

  app.post('/api/connections/:conn_id/test', { schema: { operationId: 'connection_test' } }, async (request, reply) => {
    try {
      const { tenant } = await deps.resolveActor(request, 'operate');
      const { conn_id: id } = request.params as { conn_id: string };
      let conn = await requireConn(tenant, id);
      if (conn.status === 'draft' || !conn.access_token_envelope) {
        return { ok: false, status: conn.status, expiresAt: conn.expires_at, reason: '连接尚未完成授权' };
      }
      if (isExpired(conn.expires_at)) {
        if (!conn.refresh_token_envelope) {
          conn.status = 'error'; conn.last_error = '访问令牌已过期且无 refresh_token，需重新授权'; await save(conn);
          return { ok: false, status: 'error', expiresAt: conn.expires_at, reason: conn.last_error };
        }
        try {
          const data = await postForm(conn.token_url, {
            grant_type: 'refresh_token', refresh_token: decrypt(conn.refresh_token_envelope),
            client_id: conn.client_id, client_secret: decrypt(conn.client_secret_envelope),
          }, '刷新 token 请求失败');
          applyBundle(conn, data, true); await save(conn);
          conn = await requireConn(tenant, id);
        } catch (error) {
          return { ok: false, status: 'error', expiresAt: conn.expires_at, reason: `令牌已过期且自动刷新失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (conn.status === 'error') return { ok: false, status: 'error', expiresAt: conn.expires_at, reason: conn.last_error || '连接处于错误状态' };
      return { ok: true, status: conn.status, expiresAt: conn.expires_at };
    } catch (error) { return fail(error, reply); }
  });

  app.get('/connections/callback', { schema: { operationId: 'oauth_callback_page', hide: true } }, async (_request, reply) => {
    reply.type('text/html; charset=utf-8');
    return reply.send(OAUTH_CALLBACK_HTML);
  });
}

export type { Connection };
