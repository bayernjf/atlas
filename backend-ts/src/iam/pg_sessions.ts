import { randomBytes } from 'node:crypto';

import type { Pool } from 'pg';

import { SEED_TENANTS, SEED_USERS, type Principal, type Role } from './principals.js';
import type { AuthSessionStore } from './sessions.js';

interface SessionRow {
  tenant_id: string;
  username: string;
  role: Role;
  expires_at: string | null;
}

function isoNowSeconds(epoch: number): string {
  return new Date(epoch * 1000).toISOString().replace('Z', '000+00:00');
}

export class PgSessionStore implements AuthSessionStore {
  constructor(private readonly pool: Pool) {}

  async issue(principal: Principal, options: { now?: number; ttlSeconds?: number } = {}): Promise<string> {
    const token = `sess-${randomBytes(16).toString('hex')}`;
    const now = options.now ?? Date.now() / 1000;
    const ttl = options.ttlSeconds ?? 12 * 3600;
    await this.pool.query(
      `INSERT INTO iam_sessions (token, tenant_id, username, role, issued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [token, principal.tenantId, principal.username, principal.role, isoNowSeconds(now), isoNowSeconds(now + ttl)],
    );
    return token;
  }

  async principalForToken(token: string | null | undefined, now?: number): Promise<Principal | null> {
    if (!token) return null;
    const result = await this.pool.query<SessionRow>(
      'SELECT tenant_id, username, role, expires_at FROM iam_sessions WHERE token = $1', [token],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.expires_at !== null) {
      const parsed = Date.parse(row.expires_at);
      const currentMs = (now ?? Date.now() / 1000) * 1000;
      if (Number.isFinite(parsed) && parsed <= currentMs) {
        await this.revoke(token);
        return null;
      }
    }
    const user = SEED_USERS.find((candidate) => candidate.username === row.username);
    const tenant = SEED_TENANTS[row.tenant_id];
    return {
      tenantId: row.tenant_id,
      tenantName: tenant?.name ?? row.tenant_id,
      username: row.username,
      displayName: user?.displayName ?? row.username,
      role: row.role,
    };
  }

  async revoke(token: string): Promise<void> {
    await this.pool.query('DELETE FROM iam_sessions WHERE token = $1', [token]);
  }

  async revokeForUser(tenantId: string, username: string, keepToken?: string | null): Promise<void> {
    if (keepToken !== undefined && keepToken !== null) {
      await this.pool.query(
        'DELETE FROM iam_sessions WHERE tenant_id = $1 AND username = $2 AND token != $3',
        [tenantId, username, keepToken],
      );
    } else {
      await this.pool.query('DELETE FROM iam_sessions WHERE tenant_id = $1 AND username = $2', [tenantId, username]);
    }
  }

  async reset(): Promise<void> {
    await this.pool.query('DELETE FROM iam_sessions');
  }
}
