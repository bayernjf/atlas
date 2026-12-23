import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import { STATE_COOKIE } from '../src/iam/model_hub_sso.js';

const ENV_KEYS = ['ATLAS_MODEL_HUB_PROJECT_TOKEN', 'MODEL_HUB_TOKEN', 'ATLAS_MODEL_HUB_URL', 'ATLAS_PUBLIC_URL'];
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function makeApp() {
  return buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
}

function stateCookieHeader(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [raw];
  const found = list.find((item) => typeof item === 'string' && item.startsWith(`${STATE_COOKIE}=`));
  if (typeof found !== 'string') throw new Error('missing state cookie');
  return found.split(';')[0]!;
}

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : [raw];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const match = /^atlas_session=([^;]+)/.exec(item);
    if (match) return match[1]!;
  }
  throw new Error('missing session cookie');
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
});

describe('model-hub SSO routes', () => {
  it('reports disabled status and rejects login without project token', async () => {
    delete process.env.ATLAS_MODEL_HUB_PROJECT_TOKEN;
    delete process.env.MODEL_HUB_TOKEN;
    const built = makeApp();
    try {
      expect((await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/status' })).json())
        .toEqual({ enabled: false });
      const login = await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/login' });
      expect(login.statusCode).toBe(404);
      const callback = await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/callback' });
      expect(callback.statusCode).toBe(404);
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('redirects to hub authorize with PKCE and state cookie', async () => {
    process.env.ATLAS_MODEL_HUB_PROJECT_TOKEN = 'ptok';
    process.env.ATLAS_MODEL_HUB_URL = 'http://hub.internal:8791';
    process.env.ATLAS_PUBLIC_URL = 'http://localhost:5174';
    const built = makeApp();
    try {
      expect((await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/status' })).json())
        .toEqual({ enabled: true });
      const login = await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/login' });
      expect(login.statusCode).toBe(302);
      const location = new URL(String(login.headers.location));
      expect(`${location.origin}${location.pathname}`).toBe('http://hub.internal:8791/auth/authorize');
      expect(location.searchParams.get('client_id')).toBe('atlas');
      expect(location.searchParams.get('redirect_uri')).toBe('http://localhost:5174/api/auth/model-hub/callback');
      expect(location.searchParams.get('code_challenge_method')).toBe('S256');
      expect(location.searchParams.get('code_challenge')).toBeTruthy();
      expect(stateCookieHeader(login)).toContain(`${STATE_COOKIE}=`);
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('exchanges code with PKCE verifier and issues an atlas admin session', async () => {
    process.env.ATLAS_MODEL_HUB_PROJECT_TOKEN = 'ptok';
    process.env.ATLAS_MODEL_HUB_URL = 'http://hub.internal:8791';
    process.env.ATLAS_PUBLIC_URL = 'http://localhost:5174';
    const seen: { url?: string; auth?: string; body?: Record<string, unknown> } = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seen.url = String(url);
      seen.auth = new Headers(init?.headers).get('authorization') ?? '';
      seen.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600,
        user: { id: 'usr_1', email: 'michael@local.test', display_name: 'Michael' },
        org: { id: 'org_1', slug: 'personal', display_name: 'Personal' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const built = makeApp();
    try {
      const login = await built.app.inject({ method: 'GET', url: '/api/auth/model-hub/login' });
      const state = new URL(String(login.headers.location)).searchParams.get('state')!;
      const cookie = stateCookieHeader(login);
      const callback = await built.app.inject({
        method: 'GET', url: `/api/auth/model-hub/callback?code=code-2&state=${state}`,
        headers: { cookie },
      });
      expect(callback.statusCode).toBe(302);
      expect(callback.headers.location).toBe('/');
      expect(seen.url).toBe('http://hub.internal:8791/pub/v1/auth/token');
      expect(seen.auth).toBe('Bearer ptok');
      expect(seen.body).toMatchObject({
        code: 'code-2', redirect_uri: 'http://localhost:5174/api/auth/model-hub/callback',
      });
      expect(typeof seen.body?.code_verifier).toBe('string');
      const token = sessionCookie(callback);
      expect(token).toMatch(/^sess-/);
      const me = await built.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `atlas_session=${token}` } });
      expect(me.statusCode).toBe(200);
      expect(me.json().principal).toMatchObject({
        username: 'michael@local.test', displayName: 'Michael', tenantId: 'org_1', tenantName: 'Personal', role: 'admin',
      });
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('rejects forged or expired state and maps upstream failures to 502', async () => {
    process.env.ATLAS_MODEL_HUB_PROJECT_TOKEN = 'ptok';
    process.env.ATLAS_PUBLIC_URL = 'http://localhost:5174';
    const built = makeApp();
    try {
      expect((await built.app.inject({
        method: 'GET', url: '/api/auth/model-hub/callback?code=c1&state=forged',
      })).statusCode).toBe(400);
      const expired = Buffer.from(JSON.stringify({ state: 's1', verifier: 'v1', exp: 1 })).toString('base64url');
      expect((await built.app.inject({
        method: 'GET', url: '/api/auth/model-hub/callback?code=c1&state=s1',
        headers: { cookie: `${STATE_COOKIE}=${expired}` },
      })).statusCode).toBe(400);
      const valid = Buffer.from(JSON.stringify({ state: 's2', verifier: 'v2', exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        error: { code: 'invalid_grant' },
      }), { status: 400, headers: { 'content-type': 'application/json' } })));
      const upstream = await built.app.inject({
        method: 'GET', url: '/api/auth/model-hub/callback?code=c1&state=s2',
        headers: { cookie: `${STATE_COOKIE}=${valid}` },
      });
      expect(upstream.statusCode).toBe(502);
      expect(upstream.json().detail).toBe('model-hub sign-in failed (invalid_grant)');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: {}, org: {},
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const noIdentity = await built.app.inject({
        method: 'GET', url: '/api/auth/model-hub/callback?code=c1&state=s2',
        headers: { cookie: `${STATE_COOKIE}=${valid}` },
      });
      expect(noIdentity.statusCode).toBe(502);
      expect(noIdentity.json().detail).toBe('model-hub returned no identity');
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });
});
