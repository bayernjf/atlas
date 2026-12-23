import { describe, expect, it } from 'vitest';

import { authenticate, can, SEED_TENANTS, SEED_USERS } from '../src/iam/principals.js';
import { SessionStore, sessionTtlSeconds } from '../src/iam/sessions.js';
import { LoginThrottle } from '../src/iam/throttle.js';
import { validatePassword } from '../src/security/password_policy.js';

describe('Atlas S1 IAM core primitives', () => {
  it('validates password policy', () => {
    expect(() => validatePassword('GoodPass123')).not.toThrow();
    expect(() => validatePassword('short')).toThrow('密码长度须为 8-128 位');
    expect(() => validatePassword('a'.repeat(129))).toThrow('密码长度须为 8-128 位');
    expect(() => validatePassword('Admin123')).toThrow('密码过于常见，请更换更强的密码');
  });

  it('locks after five failures within the 600s sliding window', () => {
    const throttle = new LoginThrottle();
    for (let i = 0; i < 5; i += 1) throttle.recordFailure('t1:admin-a', 100 + i);
    expect(throttle.isLocked('t1:admin-a', 105)).toBe(true);
    expect(throttle.isLocked('t1:admin-a', 699)).toBe(true);
    expect(throttle.isLocked('t1:admin-a', 703)).toBe(false);
    throttle.reset('t1:admin-a');
    expect(throttle.isLocked('t1:admin-a', 106)).toBe(false);
  });

  it('authenticates seed principals and evaluates capabilities by role rank', () => {
    const principal = authenticate('admin-a', 'admin123');
    expect(principal).toEqual({
      tenantId: 't1', tenantName: SEED_TENANTS.t1!.name, username: 'admin-a',
      displayName: 'A 企业管理员', role: 'admin',
    });
    expect(authenticate('admin-a', 'wrong')).toBeNull();
    expect(authenticate('missing', 'admin123')).toBeNull();
    expect(SEED_USERS).toHaveLength(4);
    expect(can('viewer', 'read')).toBe(true);
    expect(can('viewer', 'operate')).toBe(false);
    expect(can('operator', 'operate')).toBe(true);
    expect(can('operator', 'administer')).toBe(false);
    expect(can('admin', 'administer')).toBe(true);
  });

  it('issues, expires and revokes absolute-TTL sessions', () => {
    const store = new SessionStore();
    const principal = authenticate('operator-a', 'operator123')!;
    const token = store.issue(principal, { now: 1000, ttlSeconds: 60 });
    expect(token).toMatch(/^sess-[0-9a-f]{32}$/);
    expect(store.principalForToken(token, 1059)).toEqual(principal);
    expect(store.principalForToken(token, 1060)).toBeNull();
    const second = store.issue(principal, { now: 2000, ttlSeconds: 60 });
    store.revoke(second);
    expect(store.principalForToken(second, 2001)).toBeNull();
    const keep = store.issue(principal, { now: 3000, ttlSeconds: 60 });
    const other = store.issue(principal, { now: 3000, ttlSeconds: 60 });
    store.revokeForUser('t1', 'operator-a', keep);
    expect(store.principalForToken(keep, 3001)).not.toBeNull();
    expect(store.principalForToken(other, 3001)).toBeNull();
    store.reset();
    expect(store.principalForToken(keep, 3001)).toBeNull();
  });

  it('parses session TTL env with default fallback', () => {
    expect(sessionTtlSeconds({})).toBe(12 * 3600);
    expect(sessionTtlSeconds({ ATLAS_SESSION_TTL_HOURS: '1' })).toBe(3600);
    expect(sessionTtlSeconds({ ATLAS_SESSION_TTL_HOURS: '168' })).toBe(168 * 3600);
    expect(sessionTtlSeconds({ ATLAS_SESSION_TTL_HOURS: '0' })).toBe(12 * 3600);
    expect(sessionTtlSeconds({ ATLAS_SESSION_TTL_HOURS: 'bad' })).toBe(12 * 3600);
  });
});
