import { readEnvProfile } from '../config.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { SEED_TENANTS, SEED_USERS, type Principal, type Role, type TenantUser } from './principals.js';

interface Account {
  tenantId: string;
  username: string;
  displayName: string;
  role: Role;
  status: 'active' | 'disabled';
  passwordHash: string | null;
  password: string;
  passwordRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AccountRecord {
  tenantId: string;
  username: string;
  displayName: string;
  role: Role;
  status: 'active' | 'disabled';
  passwordRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  principal(): Principal;
}

export type AuthLoginResult = { principal: Principal | null; disabled: boolean };

export interface AuthUserStore {
  get(tenantId: string, username: string): AccountRecord | null | Promise<AccountRecord | null>;
  list(tenantId: string): UserResponse[] | Promise<UserResponse[]>;
  authenticateLogin(username: string, password: string): AuthLoginResult | Promise<AuthLoginResult>;
  create(tenantId: string, username: string, password: string, displayName: string, role: Role): UserResponse | Promise<UserResponse>;
  update(
    tenantId: string,
    username: string,
    patch: { displayName?: string | null | undefined; role?: Role | null | undefined; status?: 'active' | 'disabled' | null | undefined },
  ): UserResponse | null | Promise<UserResponse | null>;
  setPassword(tenantId: string, username: string, newPassword: string, byOwner?: boolean): boolean | Promise<boolean>;
  verifyCurrentPassword(tenantId: string, username: string, password: string): boolean | Promise<boolean>;
  mustChangePassword(tenantId: string, username: string, env?: NodeJS.ProcessEnv): boolean | Promise<boolean>;
}

export interface UserResponse {
  username: string;
  displayName: string;
  role: Role;
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
}

export function validateUsername(username: string): void {
  if (username.length < 3 || username.length > 64) {
    throw new Error('用户名长度须为 3-64 位');
  }
  if (!/^[a-z0-9_.-]+$/.test(username)) {
    throw new Error('用户名仅允许小写字母、数字及 _ . -');
  }
}

export const CODE_PASSWORD_CHANGE_REQUIRED = 'AUTH_PASSWORD_CHANGE_REQUIRED';
export const PASSWORD_CHANGE_REQUIRED_MESSAGE = '该账号仍在使用部署时下发的引导口令，请先修改密码后再使用平台';

export function demoSurfaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readEnvProfile(env) !== 'prod' || env.ATLAS_ENABLE_DEMO_MOCK === '1';
}

export class DuplicateUserError extends Error {
  constructor() {
    super('用户名已存在');
    this.name = 'DuplicateUserError';
  }
}

export class UserStore implements AuthUserStore {
  private readonly accounts = new Map<string, Account>();

  constructor(users: TenantUser[] = SEED_USERS) {
    const now = new Date().toISOString();
    for (const user of users) {
      this.accounts.set(user.username, {
        tenantId: user.tenantId,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        status: 'active',
        passwordHash: null,
        password: user.password,
        passwordRotatedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private hash(account: Account): string {
    if (account.passwordHash === null) account.passwordHash = hashPassword(account.password);
    return account.passwordHash;
  }

  private response(account: Account): UserResponse {
    return {
      username: account.username,
      displayName: account.displayName,
      role: account.role,
      status: account.status,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  }

  get(tenantId: string, username: string): AccountRecord | null {
    const account = this.accounts.get(username);
    if (!account || account.tenantId !== tenantId) return null;
    return this.record(account);
  }

  list(tenantId: string): UserResponse[] {
    return [...this.accounts.values()]
      .filter((account) => account.tenantId === tenantId)
      .sort((a, b) => a.username.localeCompare(b.username))
      .map((account) => this.response(account));
  }

  authenticateLogin(username: string, password: string): AuthLoginResult {
    const account = this.accounts.get(username);
    if (!account || !verifyPassword(password, this.hash(account))) {
      return { principal: null, disabled: false };
    }
    if (account.status === 'disabled') return { principal: null, disabled: true };
    return { principal: this.record(account).principal(), disabled: false };
  }

  authenticate(username: string, password: string): Principal | null {
    return this.authenticateLogin(username, password).principal;
  }

  create(tenantId: string, username: string, password: string, displayName: string, role: Role): UserResponse {
    if (this.accounts.has(username)) throw new DuplicateUserError();
    const now = new Date().toISOString();
    const account: Account = {
      tenantId, username, displayName, role, status: 'active',
      passwordHash: hashPassword(password), password, passwordRotatedAt: null,
      createdAt: now, updatedAt: now,
    };
    this.accounts.set(username, account);
    return this.response(account);
  }

  update(
    tenantId: string,
    username: string,
    patch: { displayName?: string | null | undefined; role?: Role | null | undefined; status?: 'active' | 'disabled' | null | undefined },
  ): UserResponse | null {
    const account = this.accounts.get(username);
    if (!account || account.tenantId !== tenantId) return null;
    if (patch.displayName !== undefined && patch.displayName !== null) account.displayName = patch.displayName;
    if (patch.role !== undefined && patch.role !== null) account.role = patch.role;
    if (patch.status !== undefined && patch.status !== null) account.status = patch.status;
    account.updatedAt = new Date().toISOString();
    return this.response(account);
  }

  setPassword(tenantId: string, username: string, newPassword: string, byOwner = false): boolean {
    const account = this.accounts.get(username);
    if (!account || account.tenantId !== tenantId) return false;
    account.password = newPassword;
    account.passwordHash = hashPassword(newPassword);
    account.passwordRotatedAt = byOwner ? new Date().toISOString() : null;
    account.updatedAt = new Date().toISOString();
    return true;
  }

  verifyCurrentPassword(tenantId: string, username: string, password: string): boolean {
    const account = this.accounts.get(username);
    return Boolean(account && account.tenantId === tenantId && verifyPassword(password, this.hash(account)));
  }

  mustChangePassword(tenantId: string, username: string, env: NodeJS.ProcessEnv = process.env): boolean {
    if (demoSurfaceEnabled(env)) return false;
    const account = this.accounts.get(username);
    return Boolean(account && account.tenantId === tenantId && account.passwordRotatedAt === null);
  }

  private record(account: Account): AccountRecord {
    const tenant = SEED_TENANTS[account.tenantId];
    return {
      tenantId: account.tenantId,
      username: account.username,
      displayName: account.displayName,
      role: account.role,
      status: account.status,
      passwordRotatedAt: account.passwordRotatedAt,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      principal: () => ({
        tenantId: account.tenantId,
        tenantName: tenant?.name ?? account.tenantId,
        username: account.username,
        displayName: account.displayName,
        role: account.role,
      }),
    };
  }
}
