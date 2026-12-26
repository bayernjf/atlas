import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import {
  CODE_PASSWORD_CHANGE_REQUIRED, DuplicateUserError, PASSWORD_CHANGE_REQUIRED_MESSAGE,
  UserStore, validateUsername, type AuthUserStore,
} from './accounts.js';
import { can, type Principal, type Role } from './principals.js';
import { readEnvProfile } from '../config.js';
import { validatePassword } from '../security/password_policy.js';
import { SESSION_COOKIE, SessionStore, sessionTtlSeconds, type AuthSessionStore } from './sessions.js';
import { LoginThrottle } from './throttle.js';

const LoginBody = z.object({ username: z.string(), password: z.string() });
const ChangePasswordBody = z.object({ oldPassword: z.string(), newPassword: z.string() });
const CreateUserBody = z.object({
  username: z.string(),
  password: z.string(),
  displayName: z.string(),
  role: z.enum(['viewer', 'operator', 'admin']),
});
const UpdateUserBody = z.object({
  displayName: z.string().nullable().optional(),
  role: z.enum(['viewer', 'operator', 'admin']).nullable().optional(),
  status: z.enum(['active', 'disabled']).nullable().optional(),
});
const ResetPasswordBody = z.object({ newPassword: z.string() });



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
  return readEnvProfile(env) === 'prod' && env.ATLAS_ENABLE_DEMO_MOCK !== '1';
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
  auditLogin?: (entry: { tenantId: string; actor: string; ip: string }) => Promise<void>;
  users?: AuthUserStore;
  sessions?: AuthSessionStore;
  throttle?: LoginThrottle;
  now?: () => number;
}

export interface AuthService {
  users: AuthUserStore;
  sessions: AuthSessionStore;
  throttle: LoginThrottle;
  principalForRequest(request: FastifyRequest): Promise<Principal | null>;
  requireBusinessPrincipal(request: FastifyRequest): Promise<{ principal: Principal; token: string }>;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps = {}): AuthService {
  const users: AuthUserStore = deps.users ?? new UserStore();
  const sessions: AuthSessionStore = deps.sessions ?? new SessionStore();
  const throttle = deps.throttle ?? new LoginThrottle();
  const now = deps.now ?? (() => Date.now() / 1000);
  const env = process.env;
  const principalForRequest = async (request: FastifyRequest) => await sessions.principalForToken(presentedToken(request), now());

  const requirePrincipal = async (request: FastifyRequest) => {
    const token = presentedToken(request);
    const principal = await sessions.principalForToken(token, now());
    if (!principal) {
      throw authError(401, 'AUTH_UNAUTHENTICATED', '缺少或无效的登录凭证');
    }
    return { principal, token: token! };
  };

  const requireBusinessPrincipal = async (request: FastifyRequest) => {
    const auth = await requirePrincipal(request);
    if (auth.principal && await users.mustChangePassword(auth.principal.tenantId, auth.principal.username, env)) {
      throw authError(403, CODE_PASSWORD_CHANGE_REQUIRED, PASSWORD_CHANGE_REQUIRED_MESSAGE);
    }
    return auth;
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
    const authResult = await users.authenticateLogin(username, password);
    if (!authResult.principal) {
      if (authResult.disabled) {
        throw authError(403, 'AUTH_ACCOUNT_DISABLED', '账号已停用，请联系管理员');
      }
      throttle.recordFailure(throttleKey, current);
      throw authError(401, 'AUTH_INVALID_CREDENTIALS', '用户名或密码错误');
    }
    const principal = authResult.principal;
    throttle.reset(throttleKey);
    const token = await sessions.issue(principal, { now: current, ttlSeconds: sessionTtlSeconds(env) });
    if (deps.auditLogin) {
      await deps.auditLogin({ tenantId: principal.tenantId, actor: principal.username, ip }).catch(() => undefined);
    }
    reply.header('set-cookie', sessionCookie(token, env));
    return { token, principal, mustChangePassword: await users.mustChangePassword(principal.tenantId, principal.username, env) };
  });

  app.get('/api/auth/me', async (request, reply) => {
    const { principal, token } = await requirePrincipal(request);
    return { token, principal, mustChangePassword: await users.mustChangePassword(principal.tenantId, principal.username, env) };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const { token } = await requirePrincipal(request);
    await sessions.revoke(token);
    reply.header('set-cookie', clearedCookie());
    return { logged_out: true };
  });

  app.post('/api/auth/change-password', async (request) => {
    const parsed = ChangePasswordBody.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    }
    const { principal, token } = await requirePrincipal(request);
    const { oldPassword, newPassword } = parsed.data;
    if (!await users.verifyCurrentPassword(principal.tenantId, principal.username, oldPassword)) {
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
    await users.setPassword(principal.tenantId, principal.username, newPassword, true);
    await sessions.revokeForUser(principal.tenantId, principal.username, token);
    return { changed: true };
  });

  const requireAdmin = async (request: FastifyRequest) => {
    const auth = await requireBusinessPrincipal(request);
    if (auth.principal && !can(auth.principal.role, 'administer')) {
      throw new ApiError(403, { code: 'AUTH_FORBIDDEN', message: '当前角色无权执行此操作' });
    }
    return auth;
  };

  app.get('/api/users', async (request) => {
    const { principal } = await requireAdmin(request);
    return await users.list(principal.tenantId);
  });

  app.post('/api/users', async (request, reply) => {
    const { principal } = await requireAdmin(request);
    const parsed = CreateUserBody.safeParse(request.body);
    if (!parsed.success) throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    const { username, password, displayName, role } = parsed.data;
    try {
      validateUsername(username);
      validatePassword(password);
    } catch (error) {
      throw new ApiError(422, (error as Error).message);
    }
    if (!displayName.trim()) throw new ApiError(422, '显示名不能为空');
    try {
      const created = await users.create(principal.tenantId, username, password, displayName.trim(), role);
      reply.code(201);
      return created;
    } catch (error) {
      if (error instanceof DuplicateUserError) throw new ApiError(409, '用户名已存在');
      throw error;
    }
  });

  app.patch('/api/users/:username', async (request) => {
    const { principal } = await requireAdmin(request);
    const { username } = request.params as { username: string };
    if (!await users.get(principal.tenantId, username)) throw new ApiError(404, '用户不存在');
    const parsed = UpdateUserBody.safeParse(request.body);
    if (!parsed.success) throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    const updated = await users.update(principal.tenantId, username, parsed.data);
    if (updated?.status === 'disabled') await sessions.revokeForUser(principal.tenantId, username);
    return updated!;
  });

  app.post('/api/users/:username/reset-password', async (request) => {
    const { principal } = await requireAdmin(request);
    const { username } = request.params as { username: string };
    if (!await users.get(principal.tenantId, username)) throw new ApiError(404, '用户不存在');
    const parsed = ResetPasswordBody.safeParse(request.body);
    if (!parsed.success) throw new ApiError(422, { code: 'REQUEST_VALIDATION_ERROR', message: '请求参数无效' });
    try {
      validatePassword(parsed.data.newPassword);
    } catch (error) {
      throw new ApiError(422, (error as Error).message);
    }
    await users.setPassword(principal.tenantId, username, parsed.data.newPassword, false);
    await sessions.revokeForUser(principal.tenantId, username);
    return { reset: true };
  });

  return { users, sessions, throttle, principalForRequest, requireBusinessPrincipal };
}
