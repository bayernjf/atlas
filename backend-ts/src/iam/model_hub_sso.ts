import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ApiError } from '../errors.js';
import type { Principal } from './principals.js';
import { SESSION_COOKIE, type AuthSessionStore } from './sessions.js';

export const STATE_COOKIE = 'atlas_hub_state';
const STATE_TTL_SECONDS = 300;

function projectToken(): string {
  return process.env.ATLAS_MODEL_HUB_PROJECT_TOKEN || process.env.MODEL_HUB_TOKEN || '';
}

function hubUrl(): string {
  return (process.env.ATLAS_MODEL_HUB_URL || 'http://127.0.0.1:8791').replace(/\/+$/, '');
}

function hubPublicUrl(): string {
  return (process.env.ATLAS_MODEL_HUB_PUBLIC_URL || hubUrl()).replace(/\/+$/, '');
}

function publicUrl(request: FastifyRequest): string {
  const configured = process.env.ATLAS_PUBLIC_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const host = request.headers.host ?? 'localhost';
  return `${request.protocol}://${host}`;
}

function baseUrl64(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeStateCookie(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const text = Buffer.from(normalized + '='.repeat((4 - (normalized.length % 4)) % 4), 'base64').toString('utf8');
    const claims = JSON.parse(text) as unknown;
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;
    const record = claims as Record<string, unknown>;
    if (typeof record.exp !== 'number' || !Number.isInteger(record.exp) || record.exp <= Math.floor(Date.now() / 1000)) return null;
    return record;
  } catch {
    return null;
  }
}

function cookieValue(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return undefined;
}

function issuePkce(): { verifier: string; challenge: string } {
  const verifier = baseUrl64(randomBytes(32));
  const challenge = baseUrl64(createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge };
}

function authError(statusCode: number, message: string): ApiError {
  return new ApiError(statusCode, message);
}

export function registerModelHubSsoRoutes(app: FastifyInstance, sessions: AuthSessionStore): void {
  app.get('/api/auth/model-hub/status', { schema: { operationId: 'model_hub_sso_status' } }, async () => ({
    enabled: Boolean(projectToken()),
  }));

  app.get('/api/auth/model-hub/login', { schema: { operationId: 'model_hub_sso_login' } }, async (request, reply) => {
    if (!projectToken()) throw authError(404, 'model-hub SSO is not configured');
    const pkce = issuePkce();
    const state = baseUrl64(randomBytes(16));
    const payload = baseUrl64(Buffer.from(JSON.stringify({
      state, verifier: pkce.verifier, exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
    }), 'utf8'));
    const base = publicUrl(request);
    const params = new URLSearchParams({
      client_id: process.env.ATLAS_MODEL_HUB_CLIENT_ID || 'atlas',
      redirect_uri: `${base}/api/auth/model-hub/callback`,
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
    });
    const cookie = [
      `${STATE_COOKIE}=${payload}`, `Max-Age=${STATE_TTL_SECONDS}`, 'HttpOnly', 'SameSite=Lax',
      'Path=/api/auth/model-hub',
    ];
    if (base.startsWith('https://')) cookie.push('Secure');
    reply.header('location', `${hubPublicUrl()}/auth/authorize?${params.toString()}`);
    reply.header('set-cookie', cookie.join('; '));
    return reply.code(302).send();
  });

  app.get('/api/auth/model-hub/callback', { schema: { operationId: 'model_hub_sso_callback' } }, async (request, reply) => {
    const token = projectToken();
    if (!token) throw authError(404, 'model-hub SSO is not configured');
    const query = request.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code : '';
    const state = typeof query.state === 'string' ? query.state : '';
    const stored = decodeStateCookie(cookieValue(request, STATE_COOKIE));
    if (!code || !state || !stored || stored.state !== state) {
      throw authError(400, 'invalid SSO state; start the sign-in again');
    }
    const base = publicUrl(request);
    const redirectUri = `${base}/api/auth/model-hub/callback`;
    let response: Response;
    try {
      response = await fetch(`${hubUrl()}/pub/v1/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ code, redirect_uri: redirectUri, code_verifier: stored.verifier }),
      });
    } catch {
      throw authError(502, 'model-hub sign-in failed (code_exchange_failed)');
    }
    let payload: Record<string, unknown> | null = null;
    try { payload = await response.json() as Record<string, unknown>; } catch { payload = null; }
    if (response.status !== 200 || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      const errorObj = payload && typeof payload.error === 'object' && payload.error !== null
        ? payload.error as Record<string, unknown> : {};
      const codeName = typeof errorObj.code === 'string' ? errorObj.code : 'code_exchange_failed';
      throw authError(502, `model-hub sign-in failed (${codeName})`);
    }
    const user = payload.user && typeof payload.user === 'object' ? payload.user as Record<string, unknown> : {};
    const org = payload.org && typeof payload.org === 'object' ? payload.org as Record<string, unknown> : {};
    const username = String(user.email || user.id || '');
    if (!username) throw authError(502, 'model-hub returned no identity');
    const principal: Principal = {
      tenantId: String(org.id || 'model-hub'),
      tenantName: String(org.display_name || org.slug || 'model-hub'),
      username,
      displayName: String(user.display_name || username),
      role: 'admin',
    };
    const sessionToken = await sessions.issue(principal);
    const secure = base.startsWith('https://') ? '; Secure' : '';
    const cookies = [
      `${STATE_COOKIE}=; Max-Age=0; Path=/api/auth/model-hub; HttpOnly; SameSite=Lax${secure}`,
      `${SESSION_COOKIE}=${sessionToken}; Path=/; HttpOnly; SameSite=Strict${secure}`,
    ];
    reply.header('location', '/');
    reply.header('set-cookie', cookies);
    return reply.code(302).send();
  });
}
