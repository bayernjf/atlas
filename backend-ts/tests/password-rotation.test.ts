import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';

describe('forced password rotation gate', () => {
  const originalEnv = { ATLAS_ENV: process.env.ATLAS_ENV, ATLAS_ENABLE_DEMO_MOCK: process.env.ATLAS_ENABLE_DEMO_MOCK };

  afterEach(() => {
    if (originalEnv.ATLAS_ENV === undefined) delete process.env.ATLAS_ENV;
    else process.env.ATLAS_ENV = originalEnv.ATLAS_ENV;
    if (originalEnv.ATLAS_ENABLE_DEMO_MOCK === undefined) delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    else process.env.ATLAS_ENABLE_DEMO_MOCK = originalEnv.ATLAS_ENABLE_DEMO_MOCK;
  });

  const login = (app: Awaited<ReturnType<typeof buildApp>>['app'], username: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });

  it('blocks unrotated accounts in prod with actionable 403 before role checks, and unlocks after change-password', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    const { app, db } = built;
    try {
      const adminLogin = await login(app, 'admin-a', 'admin123');
      const adminHeader = { authorization: `Bearer ${adminLogin.json().token as string}` };
      const username = `rot-${randomUUID().slice(0, 8)}`;
      const created = await app.inject({
        method: 'POST', url: '/api/users', headers: adminHeader,
        payload: { username, password: 'StrongPass!2026', displayName: '轮换测试', role: 'admin' },
      });
      expect(created.statusCode).toBe(201);

      process.env.ATLAS_ENV = 'prod';
      delete process.env.ATLAS_ENABLE_DEMO_MOCK;
      const fresh = await login(app, username, 'StrongPass!2026');
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json().mustChangePassword).toBe(true);
      const blockedHeader = { authorization: `Bearer ${fresh.json().token as string}` };

      const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: blockedHeader });
      expect(me.statusCode).toBe(200);
      expect(me.json().mustChangePassword).toBe(true);
      const users = await app.inject({ method: 'GET', url: '/api/users', headers: blockedHeader });
      expect(users.statusCode).toBe(403);
      expect(users.json()).toEqual({
        detail: {
          code: 'AUTH_PASSWORD_CHANGE_REQUIRED',
          message: '该账号仍在使用部署时下发的引导口令，请先修改密码后再使用平台',
        },
      });
      const graphs = await app.inject({ method: 'GET', url: '/api/graphs', headers: blockedHeader });
      expect(graphs.statusCode).toBe(403);
      expect(graphs.json().detail.code).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');

      const changed = await app.inject({
        method: 'POST', url: '/api/auth/change-password', headers: blockedHeader,
        payload: { oldPassword: 'StrongPass!2026', newPassword: 'Changedpass-3' },
      });
      expect(changed.statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: blockedHeader })).json().mustChangePassword).toBe(false);
      expect((await app.inject({ method: 'GET', url: '/api/users', headers: blockedHeader })).statusCode).toBe(200);
      const relogin = await login(app, username, 'Changedpass-3');
      expect(relogin.json().mustChangePassword).toBe(false);
    } finally {
      await app.close();
      await db.destroy();
    }
  });

  it('admin reset re-arms the gate and demo mock prod stays exempt', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    const { app, db } = built;
    try {
      const adminLogin = await login(app, 'admin-a', 'admin123');
      const adminHeader = { authorization: `Bearer ${adminLogin.json().token as string}` };
      const operator = `rotop-${randomUUID().slice(0, 8)}`;
      const target = `rottg-${randomUUID().slice(0, 8)}`;
      expect((await app.inject({
        method: 'POST', url: '/api/users', headers: adminHeader,
        payload: { username: operator, password: 'StrongPass!2026', displayName: '操作员', role: 'admin' },
      })).statusCode).toBe(201);
      expect((await app.inject({
        method: 'POST', url: '/api/users', headers: adminHeader,
        payload: { username: target, password: 'StrongPass!2026', displayName: '目标', role: 'viewer' },
      })).statusCode).toBe(201);

      const opLogin = await login(app, operator, 'StrongPass!2026');
      expect((await app.inject({
        method: 'POST', url: '/api/auth/change-password',
        headers: { authorization: `Bearer ${opLogin.json().token as string}` },
        payload: { oldPassword: 'StrongPass!2026', newPassword: 'Changedpass-3' },
      })).statusCode).toBe(200);

      process.env.ATLAS_ENV = 'prod';
      delete process.env.ATLAS_ENABLE_DEMO_MOCK;
      const opProd = await login(app, operator, 'Changedpass-3');
      expect(opProd.json().mustChangePassword).toBe(false);
      const targetProd = await login(app, target, 'StrongPass!2026');
      expect(targetProd.json().mustChangePassword).toBe(true);

      const reset = await app.inject({
        method: 'POST', url: `/api/users/${target}/reset-password`,
        headers: { authorization: `Bearer ${opProd.json().token as string}` },
        payload: { newPassword: 'Resetpass-2' },
      });
      expect(reset.statusCode).toBe(200);
      expect((await login(app, target, 'Resetpass-2')).json().mustChangePassword).toBe(true);

      process.env.ATLAS_ENABLE_DEMO_MOCK = '1';
      expect((await login(app, target, 'Resetpass-2')).json().mustChangePassword).toBe(false);
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});
