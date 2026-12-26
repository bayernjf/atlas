import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { hashPassword, verifyPassword } from '../src/iam/passwords.js';
import {
  AesGcmSecretProvider,
  decodeMasterKey,
  PlaintextSecretProvider,
  SecretDecryptError,
  SecretUnavailable,
} from '../src/security/secrets.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(here, 'fixtures/crypto-python.json'), 'utf8'),
) as {
  password: string;
  pythonPasswordHash: string;
  masterKeyB64Url: string;
  kid: string;
  plaintext: string;
  pythonEnvelope: string;
};

function runPython(script: string, args: string[]): string {
  const python = resolve(here, '../../.venv/bin/python');
  if (!existsSync(python)) throw new Error(`missing Atlas venv python: ${python}`);
  return execFileSync(python, ['-c', script, ...args], {
    encoding: 'utf8',
    cwd: resolve(here, '../..'),
  }).trim();
}

describe('Atlas L0 T2 crypto compatibility (Python oracle)', () => {
  it('verifies a Python scrypt password hash and rejects the wrong password', () => {
    expect(verifyPassword(fixture.password, fixture.pythonPasswordHash)).toBe(true);
    expect(verifyPassword('wrong-password', fixture.pythonPasswordHash)).toBe(false);
    expect(verifyPassword(fixture.password, 'malformed')).toBe(false);
  });

  it('TS hashPassword is accepted by Python verify_password', () => {
    const stored = hashPassword(fixture.password);
    expect(verifyPassword(fixture.password, stored)).toBe(true);
    const script = [
      'import sys',
      'sys.path.insert(0, "src")',
      'from atlas.iam.passwords import verify_password',
      'print("OK" if verify_password(sys.argv[1], sys.argv[2]) else "NO")',
    ].join('\n');
    expect(runPython(script, [fixture.password, stored])).toBe('OK');
  }, 15_000);

  it('decrypts a Python AES-GCM envelope and rejects tamper/kid/key mismatches', () => {
    const key = decodeMasterKey(fixture.masterKeyB64Url);
    const provider = new AesGcmSecretProvider(key, fixture.kid);
    expect(provider.decrypt(fixture.pythonEnvelope)).toBe(fixture.plaintext);

    const tampered = `${fixture.pythonEnvelope.slice(0, -1)}${fixture.pythonEnvelope.endsWith('A') ? 'B' : 'A'}`;
    expect(() => provider.decrypt(tampered)).toThrow(SecretDecryptError);
    expect(() => new AesGcmSecretProvider(key, 'k2').decrypt(fixture.pythonEnvelope)).toThrow(
      SecretDecryptError,
    );
    expect(() =>
      new AesGcmSecretProvider(Buffer.alloc(32, 7), fixture.kid).decrypt(fixture.pythonEnvelope),
    ).toThrow(SecretDecryptError);
    expect(() => provider.decrypt(new PlaintextSecretProvider().encrypt('x'))).toThrow(
      SecretDecryptError,
    );
  });

  it('TS encrypt -> Python AesGcmSecretProvider decrypt succeeds', () => {
    const key = decodeMasterKey(fixture.masterKeyB64Url);
    const provider = new AesGcmSecretProvider(key, fixture.kid);
    const envelope = provider.encrypt(fixture.plaintext);
    expect(envelope.startsWith(`enc$v1$${fixture.kid}$`)).toBe(true);
    expect(provider.decrypt(envelope)).toBe(fixture.plaintext);

    const script = [
      'import base64, sys',
      'sys.path.insert(0, "src")',
      'from atlas.security.secrets import AesGcmSecretProvider',
      'key = base64.urlsafe_b64decode(sys.argv[1] + "=" * (-len(sys.argv[1]) % 4))',
      'print(AesGcmSecretProvider(key, kid=sys.argv[2]).decrypt(sys.argv[3]))',
    ].join('\n');
    expect(runPython(script, [fixture.masterKeyB64Url, fixture.kid, envelope])).toBe(
      fixture.plaintext,
    );
  });

  it('supports plain envelope and secret references fail-closed without provider', () => {
    const plain = new PlaintextSecretProvider({ token: 'value' });
    expect(plain.decrypt(plain.encrypt('hello'))).toBe('hello');
    expect(plain.getSecret('token')).toBe('value');
    expect(() => plain.getSecret('missing')).toThrow(SecretUnavailable);
  });
});
