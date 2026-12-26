import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { CronExpressionError, parseCron, resolveTimeZone, validateCron } from '../src/scheduling/cron.js';

describe('cron preview route', () => {
  const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
  let viewer: { authorization: string };

  beforeAll(async () => {
    const login = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    expect(login.statusCode).toBe(200);
    viewer = { authorization: `Bearer ${login.json().token as string}` };
  });

  afterAll(async () => {
    await built.app.close();
    await built.db.destroy();
  });

  it('returns three increasing UTC slots and supports named timezone', async () => {
    expect((await built.app.inject({
      method: 'POST', url: '/api/schedules/cron-preview', payload: { cron: '* * * * *' },
    })).statusCode).toBe(401);

    const resp = await built.app.inject({
      method: 'POST', url: '/api/schedules/cron-preview',
      headers: viewer, payload: { cron: '*/5 * * * *' },
    });
    expect(resp.statusCode).toBe(200);
    const body = resp.json() as { valid: boolean; timeZone: string; nextFireAt: string[] };
    expect(body.valid).toBe(true);
    expect(body.timeZone).toBe('UTC');
    expect(body.nextFireAt).toHaveLength(3);
    const slots = body.nextFireAt.map((item) => Date.parse(item));
    expect(slots[0]!).toBeLessThan(slots[1]!);
    expect(slots[1]!).toBeLessThan(slots[2]!);
    for (const item of body.nextFireAt) {
      expect(item.endsWith('+00:00')).toBe(true);
      expect(new Date(item).getUTCMinutes() % 5).toBe(0);
    }

    const shanghai = await built.app.inject({
      method: 'POST', url: '/api/schedules/cron-preview', headers: viewer,
      payload: { cron: '0 9 * * *', timeZone: 'Asia/Shanghai' },
    });
    expect(shanghai.statusCode).toBe(200);
    const shBody = shanghai.json() as { valid: boolean; timeZone: string; nextFireAt: string[] };
    expect(shBody.valid).toBe(true);
    expect(shBody.timeZone).toBe('Asia/Shanghai');
    expect(shBody.nextFireAt).toHaveLength(3);
    expect(shBody.nextFireAt[0]).toContain('T01:00:00+00:00');
    expect(shBody.nextFireAt).toEqual([...shBody.nextFireAt].sort());
    for (const item of shBody.nextFireAt) {
      const date = new Date(item);
      expect(date.getUTCHours()).toBe(1);
      expect(date.getUTCMinutes()).toBe(0);
    }

    // 未知时区按 UTC 预演，但仍回显请求值
    const mars = await built.app.inject({
      method: 'POST', url: '/api/schedules/cron-preview', headers: viewer,
      payload: { cron: '0 9 * * *', timeZone: 'Mars/Olympus' },
    });
    expect(mars.statusCode).toBe(200);
    expect((mars.json() as { valid: boolean; timeZone: string; nextFireAt: string[] })).toMatchObject({
      valid: true, timeZone: 'Mars/Olympus',
    });
    expect((mars.json() as { nextFireAt: string[] }).nextFireAt[0]).toContain('T09:00:00+00:00');
  });

  it('answers invalid expressions with valid=false and rejects blank cron with 422', async () => {
    for (const [cron, expectText] of [
      ['5/2 * * * *', '不在支持的语法内'],
      ['0 0 30 2 *', '没有任何触发时刻'],
      ['0 0 * * MON', '不支持该取值'],
    ] as const) {
      const resp = await built.app.inject({
        method: 'POST', url: '/api/schedules/cron-preview', headers: viewer, payload: { cron },
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as { valid: boolean; message: string; nextFireAt: string[] };
      expect(body.valid).toBe(false);
      expect(body.nextFireAt).toEqual([]);
      expect(body.message).toContain(expectText);
    }

    const blank = await built.app.inject({
      method: 'POST', url: '/api/schedules/cron-preview', headers: viewer, payload: { cron: '   ' },
    });
    expect(blank.statusCode).toBe(422);
    expect(blank.json()).toEqual({ detail: '请先填写 Cron 表达式（5 个字段：分 时 日 月 周）' });
  });

  it('parses cron subsets including Sunday 7 normalization, dom/dow union and invalid-step errors', () => {
    const spec = parseCron('0 9 1 * 7');
    expect([...spec.daysOfWeek]).toEqual([0]);
    expect(spec.domRestricted).toBe(true);
    expect(spec.dowRestricted).toBe(true);
    // 每月 1 号或每周日 09:00 UTC 都应命中（union）
    expect(validateCron('0 0 * * 7', new Date('2026-12-23T00:00:00Z'))).toBeTruthy();
    expect(resolveTimeZone('Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(resolveTimeZone('UTC')).toBeNull();
    expect(() => parseCron('1-5/0 * * * *')).toThrow(CronExpressionError);
    expect(() => parseCron('1-2-3 * * * *')).toThrow(CronExpressionError);
    expect(() => parseCron('* * * * * *')).toThrow(/需要 5 个字段/);
  });
});
