import { hashPassword, verifyPassword } from './passwords.js';
import { SEED_TENANTS, SEED_USERS, type Principal, type Role, type TenantUser } from './principals.js';

interface Account {
  tenantId: string;
  username: string;
  displayName: string;
  role: Role;
  passwordHash: string | null;
  password: string;
  passwordRotatedAt: string | null;
}

export interface AccountRecord {
  tenantId: string;
  username: string;
  displayName: string;
  role: Role;
  passwordRotatedAt: string | null;
  principal(): Principal;
}

export class UserStore {
  private readonly accounts = new Map<string, Account>();

  constructor(users: TenantUser[] = SEED_USERS) {
    for (const user of users) {
      this.accounts.set(user.username, {
        tenantId: user.tenantId,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        passwordHash: null,
        password: user.password,
        passwordRotatedAt: null,
      });
    }
  }

  private hash(account: Account): string {
    if (account.passwordHash === null) account.passwordHash = hashPassword(account.password);
    return account.passwordHash;
  }

  get(tenantId: string, username: string): AccountRecord | null {
    const account = this.accounts.get(username);
    if (!account || account.tenantId !== tenantId) return null;
    return this.record(account);
  }

  authenticate(username: string, password: string): Principal | null {
    const account = this.accounts.get(username);
    if (!account || !verifyPassword(password, this.hash(account))) return null;
    return this.record(account).principal();
  }

  setPassword(tenantId: string, username: string, newPassword: string): boolean {
    const account = this.accounts.get(username);
    if (!account || account.tenantId !== tenantId) return false;
    account.password = newPassword;
    account.passwordHash = hashPassword(newPassword);
    account.passwordRotatedAt = new Date().toISOString();
    return true;
  }

  verifyCurrentPassword(tenantId: string, username: string, password: string): boolean {
    const account = this.accounts.get(username);
    return Boolean(account && account.tenantId === tenantId && verifyPassword(password, this.hash(account)));
  }

  private record(account: Account): AccountRecord {
    const tenant = SEED_TENANTS[account.tenantId];
    return {
      tenantId: account.tenantId,
      username: account.username,
      displayName: account.displayName,
      role: account.role,
      passwordRotatedAt: account.passwordRotatedAt,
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
