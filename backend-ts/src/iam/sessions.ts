import { randomBytes } from 'node:crypto';

import type { Principal } from './principals.js';

export const DEFAULT_TTL_HOURS = 12;
export const MIN_TTL_HOURS = 1;
export const MAX_TTL_HOURS = 168;
export const SESSION_COOKIE = 'atlas_session';

interface SessionEntry {
  principal: Principal;
  expiresAt: number;
}

export function sessionTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ATLAS_SESSION_TTL_HOURS;
  if (raw === undefined || !raw.trim()) return DEFAULT_TTL_HOURS * 3600;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < MIN_TTL_HOURS || hours > MAX_TTL_HOURS) {
    return DEFAULT_TTL_HOURS * 3600;
  }
  return hours * 3600;
}

export interface AuthSessionStore {
  issue(principal: Principal, options?: { now?: number; ttlSeconds?: number }): string | Promise<string>;
  principalForToken(token: string | null | undefined, now?: number): Principal | null | Promise<Principal | null>;
  revoke(token: string): void | Promise<void>;
  revokeForUser(tenantId: string, username: string, keepToken?: string | null): void | Promise<void>;
  reset(): void | Promise<void>;
}

export class SessionStore implements AuthSessionStore {
  private readonly tokens = new Map<string, SessionEntry>();

  issue(
    principal: Principal,
    options: { now?: number; ttlSeconds?: number } = {},
  ): string {
    const token = `sess-${randomBytes(16).toString('hex')}`;
    const current = options.now ?? Date.now() / 1000;
    const ttl = options.ttlSeconds ?? sessionTtlSeconds();
    this.tokens.set(token, {
      principal: structuredClone(principal),
      expiresAt: current + ttl,
    });
    return token;
  }

  principalForToken(token: string | null | undefined, now?: number): Principal | null {
    if (!token) return null;
    const current = now ?? Date.now() / 1000;
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= current) {
      this.tokens.delete(token);
      return null;
    }
    return structuredClone(entry.principal);
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  revokeForUser(tenantId: string, username: string, keepToken?: string | null): void {
    for (const [token, entry] of [...this.tokens.entries()]) {
      if (token === keepToken) continue;
      if (entry.principal.tenantId === tenantId && entry.principal.username === username) {
        this.tokens.delete(token);
      }
    }
  }

  reset(): void {
    this.tokens.clear();
  }
}
