import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Compatible with `src/atlas/iam/passwords.py`:
 * `scrypt$<n>$<r>$<p>$<salt b64>$<hash b64>`.
 */
export const SCRYPT_N = 2 ** 14;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const DKLEN = 32;
export const SALT_BYTES = 16;

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function strictBase64Decode(value: string): Buffer {
  if (!BASE64_RE.test(value) || value.length % 4 !== 0) throw new Error('invalid base64');
  return Buffer.from(value, 'base64');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES);
  const digest = scryptSync(password, salt, DKLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    'scrypt',
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString('base64'),
    digest.toString('base64'),
  ].join('$');
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    const salt = strictBase64Decode(parts[4] ?? '');
    const expected = strictBase64Decode(parts[5] ?? '');
    if (expected.length === 0) return false;
    const maxmem = Math.max(64 * 1024 * 1024, 128 * n * r * 2 + 1024 * 1024);
    const candidate = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem });
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}
