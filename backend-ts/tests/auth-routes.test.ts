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

  it('changes password, keeps current session, revokes others and swaps login credential', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    const { app, db } = built;
    try {
      const login = async (password: string) => app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username: 'operator-a', password },
      });
      const first = await login('operator123');
      const second = await login('operator123');
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      const firstToken = first.json().token as string;
      const secondToken = second.json().token as string;
      const changeUrl = '/api/auth/change-password';

      const unauth = await app.inject({
        method: 'POST', url: changeUrl, payload: { oldPassword: 'operator123', newPassword: 'StrongPass!2026' },
      });
      expect(unauth.statusCode).toBe(401);

      const wrongOld = await app.inject({
        method: 'POST', url: changeUrl, headers: { authorization: `Bearer ${secondToken}` },
        payload: { oldPassword: 'nope', newPassword: 'StrongPass!2026' },
      });
      expect(wrongOld.statusCode).toBe(400);
      expect(wrongOld.json()).toEqual({ detail: { code: 'AUTH_OLD_PASSWORD_INVALID', message: '原密码错误' } });

      const weak = await app.inject({
        method: 'POST', url: changeUrl, headers: { authorization: `Bearer ${secondToken}` },
        payload: { oldPassword: 'operator123', newPassword: '12345678' },
      });
      expect(weak.statusCode).toBe(422);
      expect(weak.json()).toEqual({ detail: '密码过于常见，请更换更强的密码' });

      const same = await app.inject({
        method: 'POST', url: changeUrl, headers: { authorization: `Bearer ${secondToken}` },
        payload: { oldPassword: 'operator123', newPassword: 'operator123' },
      });
      expect(same.statusCode).toBe(422);
      expect(same.json()).toEqual({ detail: '新密码不能与原密码相同' });

      const changed = await app.inject({
        method: 'POST', url: changeUrl, headers: { authorization: `Bearer ${secondToken}` },
        payload: { oldPassword: 'operator123', newPassword: 'StrongPass!2026' },
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toEqual({ changed: true });

      const oldSession = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${firstToken}` },
      });
      expect(oldSession.statusCode).toBe(401);
      const currentSession = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${secondToken}` },
      });
      expect(currentSession.statusCode).toBe(200);

      expect((await login('operator123')).statusCode).toBe(401);
      expect((await login('StrongPass!2026')).statusCode).toBe(200);
    } finally {
      await app.close();
      await db.destroy();
    }
  });

  it('manages tenant users, disables login and resets password with session revocation', async () => {
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    const { app, db } = built;
    try {
      const login = (username: string, password: string) => app.inject({
        method: 'POST', url: '/api/auth/login', payload: { username, password },
      });
      const viewerLogin = await login('viewer-a', 'viewer123');
      const viewer = viewerLogin.json().token as string;
      const noAdmin = await app.inject({ method: 'GET', url: '/api/users', headers: { authorization: `Bearer ${viewer}` } });
      expect(noAdmin.statusCode).toBe(403);

      const adminLogin = await login('admin-a', 'admin123');
      const adminHeader = { authorization: `Bearer ${adminLogin.json().token as string}` };
      const list = await app.inject({ method: 'GET', url: '/api/users', headers: adminHeader });
      expect(list.statusCode).toBe(200);
      expect(list.json().map((u: { username: string }) => u.username)).toEqual(['admin-a', 'operator-a', 'viewer-a']);

      for (const [payload, message] of [
        [{ username: 'BadName', password: 'StrongPass!2026', displayName: 'x', role: 'viewer' }, '用户名仅允许小写字母、数字及 _ . -'],
        [{ username: 'new-user', password: '12345678', displayName: 'x', role: 'viewer' }, '密码过于常见，请更换更强的密码'],
        [{ username: 'new-user', password: 'StrongPass!2026', displayName: '   ', role: 'viewer' }, '显示名不能为空'],
      ] as const) {
        const bad = await app.inject({ method: 'POST', url: '/api/users', headers: adminHeader, payload });
        expect(bad.statusCode).toBe(422);
        expect(bad.json()).toEqual({ detail: message });
      }

      const created = await app.inject({
        method: 'POST', url: '/api/users', headers: adminHeader,
        payload: { username: 'new-user', password: 'StrongPass!2026', displayName: ' 新用户 ', role: 'viewer' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        username: 'new-user', displayName: '新用户', role: 'viewer', status: 'active',
      });
      const dup = await app.inject({
        method: 'POST', url: '/api/users', headers: adminHeader,
        payload: { username: 'new-user', password: 'StrongPass!2026', displayName: 'x', role: 'viewer' },
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json()).toEqual({ detail: '用户名已存在' });

      const patched = await app.inject({
        method: 'PATCH', url: '/api/users/new-user', headers: adminHeader,
        payload: { displayName: '运营新用户', role: 'operator' },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ username: 'new-user', displayName: '运营新用户', role: 'operator', status: 'active' });
      const missing = await app.inject({
        method: 'PATCH', url: '/api/users/ghost', headers: adminHeader, payload: { role: 'viewer' },
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ detail: '用户不存在' });

      const newLogin = await login('new-user', 'StrongPass!2026');
      expect(newLogin.statusCode).toBe(200);
      const newToken = newLogin.json().token as string;
      const weakReset = await app.inject({
        method: 'POST', url: '/api/users/new-user/reset-password', headers: adminHeader,
        payload: { newPassword: 'password' },
      });
      expect(weakReset.statusCode).toBe(422);
      const reset = await app.inject({
        method: 'POST', url: '/api/users/new-user/reset-password', headers: adminHeader,
        payload: { newPassword: 'ResetPass!2026' },
      });
      expect(reset.statusCode).toBe(200);
      expect(reset.json()).toEqual({ reset: true });
      const revoked = await app.inject({
        method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${newToken}` },
      });
      expect(revoked.statusCode).toBe(401);
      expect((await login('new-user', 'StrongPass!2026')).statusCode).toBe(401);
      expect((await login('new-user', 'ResetPass!2026')).statusCode).toBe(200);

      const disabled = await app.inject({
        method: 'PATCH', url: '/api/users/viewer-a', headers: adminHeader, payload: { status: 'disabled' },
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json().status).toBe('disabled');
      const disabledLogin = await login('viewer-a', 'viewer123');
      expect(disabledLogin.statusCode).toBe(403);
      expect(disabledLogin.json()).toEqual({
        detail: { code: 'AUTH_ACCOUNT_DISABLED', message: '账号已停用，请联系管理员' },
      });

      const otherAdmin = await login('admin-b', 'admin123');
      const crossTenant = await app.inject({
        method: 'PATCH', url: '/api/users/admin-a',
        headers: { authorization: `Bearer ${otherAdmin.json().token as string}` }, payload: { role: 'viewer' },
      });
      expect(crossTenant.statusCode).toBe(404);
    } finally {
      await app.close();
      await db.destroy();
    }
  });
});
