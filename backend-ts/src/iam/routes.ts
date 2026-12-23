import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { UserStore } from './accounts.js';
import { validatePassword } from '../security/password_policy.js';
import { SESSION_COOKIE, SessionStore, sessionTtlSeconds } from './sessions.js';
import { LoginThrottle } from './throttle.js';

const LoginBody = z.object({ username: z.string(), password: z.string() });
const ChangePasswordBody = z.object({ oldPassword: z.string(), newPassword: z.string() });

export function presentedToken(request: FastifyRequest): string | null {
  if ('authorization' in request.headers) {
    const header = request.headers.authorization;
    if (typeof header !== 'string') return null;
    return header.slice(0, 7).toLowerCase() === 'bearer ' ? header.slice(7).trim() : null;
  }
  const cookieHeader = request.headers.cookie;
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return null;
}

function cookieSecure(env: NodeJS.ProcessEnv): boolean {
  return env.ATLAS_ENV === 'prod' && env.ATLAS_ENABLE_DEMO_MOCK !== '1';
}

function sessionCookie(token: string, env: NodeJS.ProcessEnv): string {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (cookieSecure(env)) parts.push('Secure');
  return parts.join('; ');
}

function clearedCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`;
}

function authError(statusCode: number, code: string, message: string): ApiError {
  return new ApiError(statusCode, { code, message });
}

export interface AuthRouteDeps {
  users?: UserStore;
  sessions?: SessionStore;
  throttle?: LoginThrottle;
  now?: () => number;
}

export interface AuthService {
  users: UserStore;
  sessions: SessionStore;
  throttle: LoginThrottle;
  principalForRequest(request: FastifyRequest): ReturnType<SessionStore['principalForToken']>;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps = {}): AuthService {
  const users = deps.users ?? new UserStore();
  const sessions = deps.sessions ?? new SessionStore();
  const throttle = deps.throttle ?? new LoginThrottle();
  const now = deps.now ?? (() => Date.now() / 1000);
  const env = process.env;
  const principalForRequest = (request: FastifyRequest) => sessions.principalForToken(presentedToken(request), now());

  const requirePrincipal = (request: FastifyRequest) => {
    const token = presentedToken(request);
    const principal = sessions.principalForToken(token, now());
    if (!principal) {
      throw authError(401, 'AUTH_UNAUTHENTICATED', '缺少或无效的登录凭证');
    }
    return { principal, token: token! };
  };

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = LoginBody.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    }
    const { username, password } = parsed.data;
    const ip = request.ip ?? '';
    const throttleKey = `${username}|${ip}`;
    const current = now();
    if (throttle.isLocked(throttleKey, current)) {
      throw new ApiError(429, '登录尝试过于频繁，请稍后再试');
    }
    const principal = users.authenticate(username, password);
    if (!principal) {
      throttle.recordFailure(throttleKey, current);
      throw authError(401, 'AUTH_INVALID_CREDENTIALS', '用户名或密码错误');
    }
    throttle.reset(throttleKey);
    const token = sessions.issue(principal, { now: current, ttlSeconds: sessionTtlSeconds(env) });
    reply.header('set-cookie', sessionCookie(token, env));
    return { token, principal, mustChangePassword: false };
  });

  app.get('/api/auth/me', async (request, reply) => {
    const { principal, token } = requirePrincipal(request);
    return { token, principal, mustChangePassword: false };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const { token } = requirePrincipal(request);
    sessions.revoke(token);
    reply.header('set-cookie', clearedCookie());
    return { logged_out: true };
  });

  app.post('/api/auth/change-password', async (request) => {
    const parsed = ChangePasswordBody.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    }
    const { principal, token } = requirePrincipal(request);
    const { oldPassword, newPassword } = parsed.data;
    if (!users.verifyCurrentPassword(principal.tenantId, principal.username, oldPassword)) {
      throw new ApiError(400, { code: 'AUTH_OLD_PASSWORD_INVALID', message: '原密码错误' });
    }
    try {
      validatePassword(newPassword);
    } catch (error) {
      throw new ApiError(422, (error as Error).message);
    }
    if (newPassword === oldPassword) {
      throw new ApiError(422, '新密码不能与原密码相同');
    }
    users.setPassword(principal.tenantId, principal.username, newPassword);
    sessions.revokeForUser(principal.tenantId, principal.username, token);
    return { changed: true };
  });

  return { users, sessions, throttle, principalForRequest };
}
