import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';

describe('auth routes', () => {
  const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

  afterEach(() => {
    if (originalEnv.ATLAS_ENV === undefined) delete process.env.ATLAS_ENV;
    else process.env.ATLAS_ENV = originalEnv.ATLAS_ENV;
    if (originalEnv.ATLAS_ENABLE_DEMO_MOCK === undefined) delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    else process.env.ATLAS_ENABLE_DEMO_MOCK = originalEnv.ATLAS_ENABLE_DEMO_MOCK;
  });

  it('logs in, reads me via bearer and cookie, and revokes on logout', async () => {
    const { app, db } = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const bad = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'admin-a', password: 'wrong' },
      });
      expect(bad.statusCode).toBe(401);
      expect(bad.json()).toEqual({ detail: { code: 'AUTH_INVALID_CREDENTIALS', message: '用户名或密码错误' } });

      const login = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'admin-a', password: 'admin123' },
      });
      expect(login.statusCode).toBe(200);
      const body = login.json();
      expect(body.token).toMatch(/^sess-[0-9a-f]{32}$/);
      expect(body.principal).toEqual({
        tenantId: 't1', tenantName: '演示企业 A', username: 'admin-a',
        displayName: 'A 企业管理员', role: 'admin',
      });
      expect(body.mustChangePassword).toBe(false);
      const cookie = String(login.headers['set-cookie']);
      expect(cookie).toContain(`atlas_session=${body.token}`);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).not.toContain('Secure');

      const meBearer = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${body.token}` },
      });
      expect(meBearer.statusCode).toBe(200);
      expect(meBearer.json()).toEqual(body);

      const meCookie = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { cookie: `atlas_session=${body.token}` },
      });
      expect(meCookie.statusCode).toBe(200);
      expect(meCookie.json()).toEqual(body);

      const logout = await app.inject({
        method: 'POST', url: '/api/auth/logout', headers: { cookie: `atlas_session=${body.token}` },
      });
      expect(logout.statusCode).toBe(200);
      expect(logout.json()).toEqual({ logged_out: true });
      expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');

      const meAfter = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${body.token}` },
      });
      expect(meAfter.statusCode).toBe(401);
      expect(meAfter.json()).toEqual({ detail: { code: 'AUTH_UNAUTHENTICATED', message: '缺少或无效的登录凭证' } });

      const logoutAgain = await app.inject({
        method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${body.token}` },
      });
      expect(logoutAgain.statusCode).toBe(401);
    } finally {
      await app.close();
      await db.destroy();
    }
  });

  it('locks login after five failures and resets on success', async () => {
    const { app, db } = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      for (let i = 0; i < 4; i += 1) {
        const res = await app.inject({
          method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password: 'wrong' },
        });
        expect(res.statusCode).toBe(401);
      }
      const success = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password: 'operator123' },
      });
      expect(success.statusCode).toBe(200);

      for (let i = 0; i < 4; i += 1) {
        const res = await app.inject({
          method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password: 'wrong' },
        });
        expect(res.statusCode).toBe(401);
      }
      const fifth = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password: 'wrong' },
      });
      expect(fifth.statusCode).toBe(401);
      const locked = await app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password: 'operator123' },
      });
      expect(locked.statusCode).toBe(429);
      expect(locked.json()).toEqual({ detail: '登录尝试过于频繁，请稍后再试' });
    } finally {
      await app.close();
      await db.destroy();
    }
  });

  it('marks session cookie Secure only in real production profile', async () => {
    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const prod = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const res = await prod.app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'admin-b', password: 'admin123' },
      });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['set-cookie'])).toContain('; Secure');
    } finally {
      await prod.app.close();
      await prod.db.destroy();
    }

    process.env.ATLAS_ENABLE_DEMO_MOCK = '1';
    const rehearsal = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const res = await rehearsal.app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'admin-b', password: 'admin123' },
      });
      expect(res.statusCode).toBe(200);
      expect(String(res.headers['set-cookie'])).not.toContain('Secure');
    } finally {
      await rehearsal.app.close();
      await rehearsal.db.destroy();
    }
  });
});
