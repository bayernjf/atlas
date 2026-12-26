import type { Pool } from 'pg';

import {
  DuplicateUserError, demoSurfaceEnabled,
  type AccountRecord, type AuthLoginResult, type AuthUserStore, type UserResponse,
} from './accounts.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { SEED_TENANTS, SEED_USERS, type Principal, type Role, type TenantUser } from './principals.js';

interface UserRow {
  tenant_id: string;
  username: string;
  password_hash: string;
  display_name: string;
  role: Role;
  status: 'active' | 'disabled';
  created_at: string;
  updated_at: string;
  password_rotated_at: string | null;
}

const COLUMNS = 'tenant_id, username, password_hash, display_name, role, status, created_at, updated_at, password_rotated_at';

function isoNow(): string {
  return new Date().toISOString();
}

function toResponse(row: UserRow): UserResponse {
  return {
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRecord(row: UserRow): AccountRecord {
  const tenant = SEED_TENANTS[row.tenant_id];
  const principal: Principal = {
    tenantId: row.tenant_id,
    tenantName: tenant?.name ?? row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
  };
  return {
    tenantId: row.tenant_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    passwordRotatedAt: row.password_rotated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    principal: () => ({ ...principal }),
  };
}

export class PgUserStore implements AuthUserStore {
  constructor(private readonly pool: Pool) {}

  async ensureSeeded(users: TenantUser[] = SEED_USERS): Promise<number> {
    let inserted = 0;
    for (const user of users) {
      const clash = await this.pool.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM iam_users WHERE username = $1 ORDER BY tenant_id LIMIT 1', [user.username],
      );
      if (clash.rows[0] && clash.rows[0].tenant_id !== user.tenantId) {
        throw new Error(`用户名 ${JSON.stringify(user.username)} 已被租户 ${clash.rows[0].tenant_id} 占用，用户名全局唯一`);
      }
      const now = isoNow();
      const result = await this.pool.query(
        `INSERT INTO iam_users
           (tenant_id, username, password_hash, display_name, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)
         ON CONFLICT DO NOTHING`,
        [user.tenantId, user.username, hashPassword(user.password), user.displayName, user.role, now, now],
      );
      inserted += result.rowCount ?? 0;
    }
    return inserted;
  }

  async get(tenantId: string, username: string): Promise<AccountRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE tenant_id = $1 AND username = $2`,
      [tenantId, username],
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async getByUsername(username: string): Promise<AccountRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE username = $1 ORDER BY tenant_id, username LIMIT 1`,
      [username],
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async list(tenantId: string): Promise<UserResponse[]> {
    const result = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE tenant_id = $1 ORDER BY username`,
      [tenantId],
    );
    return result.rows.map(toResponse);
  }

  async authenticateLogin(username: string, password: string): Promise<AuthLoginResult> {
    const result = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE username = $1 ORDER BY tenant_id, username LIMIT 1`,
      [username],
    );
    const row = result.rows[0];
    if (!row || !verifyPassword(password, row.password_hash)) {
      return { principal: null, disabled: false };
    }
    if (row.status === 'disabled') return { principal: null, disabled: true };
    return { principal: toRecord(row).principal(), disabled: false };
  }

  async create(tenantId: string, username: string, password: string, displayName: string, role: Role): Promise<UserResponse> {
    const clash = await this.pool.query(
      'SELECT tenant_id FROM iam_users WHERE username = $1 ORDER BY tenant_id LIMIT 1', [username],
    );
    if (clash.rows[0]) throw new DuplicateUserError();
    const now = isoNow();
    try {
      await this.pool.query(
        `INSERT INTO iam_users
           (tenant_id, username, password_hash, display_name, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)`,
        [tenantId, username, hashPassword(password), displayName, role, now, now],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new DuplicateUserError();
      throw error;
    }
    const row = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE tenant_id = $1 AND username = $2`, [tenantId, username],
    );
    return toResponse(row.rows[0]!);
  }

  async update(
    tenantId: string,
    username: string,
    patch: { displayName?: string | null | undefined; role?: Role | null | undefined; status?: 'active' | 'disabled' | null | undefined },
  ): Promise<UserResponse | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT ${COLUMNS} FROM iam_users WHERE tenant_id = $1 AND username = $2`, [tenantId, username],
    );
    const row = result.rows[0];
    if (!row) return null;
    const displayName = patch.displayName ?? row.display_name;
    const role = patch.role ?? row.role;
    const status = patch.status ?? row.status;
    const updated = await this.pool.query<UserRow>(
      `UPDATE iam_users SET display_name = $3, role = $4, status = $5, updated_at = $6
        WHERE tenant_id = $1 AND username = $2
        RETURNING ${COLUMNS}`,
      [tenantId, username, displayName, role, status, isoNow()],
    );
    return updated.rows[0] ? toResponse(updated.rows[0]) : null;
  }

  async setPassword(tenantId: string, username: string, newPassword: string, byOwner = false): Promise<boolean> {
    const now = isoNow();
    const result = await this.pool.query(
      `UPDATE iam_users SET password_hash = $3, password_rotated_at = $4, updated_at = $5
        WHERE tenant_id = $1 AND username = $2`,
      [tenantId, username, hashPassword(newPassword), byOwner ? now : null, now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async verifyCurrentPassword(tenantId: string, username: string, password: string): Promise<boolean> {
    const result = await this.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM iam_users WHERE tenant_id = $1 AND username = $2', [tenantId, username],
    );
    const row = result.rows[0];
    return Boolean(row && verifyPassword(password, row.password_hash));
  }

  async mustChangePassword(tenantId: string, username: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (demoSurfaceEnabled(env)) return false;
    const result = await this.pool.query<{ password_rotated_at: string | null }>(
      'SELECT password_rotated_at FROM iam_users WHERE tenant_id = $1 AND username = $2', [tenantId, username],
    );
    const row = result.rows[0];
    return Boolean(row && row.password_rotated_at === null);
  }
}
