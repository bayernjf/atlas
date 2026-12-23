import { hashPassword, verifyPassword } from './passwords.js';

export type Role = 'viewer' | 'operator' | 'admin';
export type Capability = 'read' | 'operate' | 'administer';

export interface Tenant {
  id: string;
  name: string;
}

export interface TenantUser {
  tenantId: string;
  username: string;
  password: string;
  displayName: string;
  role: Role;
}

export interface Principal {
  tenantId: string;
  tenantName: string;
  username: string;
  displayName: string;
  role: Role;
}

export const SEED_TENANTS: Record<string, Tenant> = {
  t1: { id: 't1', name: '演示企业 A' },
  t2: { id: 't2', name: '演示企业 B' },
};

export const SEED_USERS: TenantUser[] = [
  { tenantId: 't1', username: 'admin-a', password: 'admin123', displayName: 'A 企业管理员', role: 'admin' },
  { tenantId: 't1', username: 'operator-a', password: 'operator123', displayName: 'A 企业运营', role: 'operator' },
  { tenantId: 't1', username: 'viewer-a', password: 'viewer123', displayName: 'A 企业访客', role: 'viewer' },
  { tenantId: 't2', username: 'admin-b', password: 'admin123', displayName: 'B 企业管理员', role: 'admin' },
];

const USERNAME_INDEX = new Map(SEED_USERS.map((user) => [user.username, user]));
const SEED_HASHES = new Map<string, string>();

function seedHash(username: string): string {
  let stored = SEED_HASHES.get(username);
  if (!stored) {
    stored = hashPassword(USERNAME_INDEX.get(username)!.password);
    SEED_HASHES.set(username, stored);
  }
  return stored;
}

export function authenticate(username: string, password: string): Principal | null {
  const user = USERNAME_INDEX.get(username);
  if (!user || !verifyPassword(password, seedHash(username))) return null;
  const tenant = SEED_TENANTS[user.tenantId]!;
  return {
    tenantId: tenant.id,
    tenantName: tenant.name,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
  };
}

export const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };
const CAPABILITY_RANK: Record<Capability, number> = { read: 1, operate: 2, administer: 3 };

export function can(role: Role, capability: Capability): boolean {
  return ROLE_RANK[role] >= CAPABILITY_RANK[capability];
}
