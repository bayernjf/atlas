import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  AesGcmSecretProvider, PlaintextSecretProvider, SecretDecryptError, SecretUnavailable,
  buildSecretProviderFromEnv, readSecret, redactHeaders, resolveReferences,
} from '../src/security/secrets.js';

describe('security secrets env assembly, references and redaction', () => {
  it('reads _FILE secrets without falling back to env and strips exactly one trailing newline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-secret-'));
    const write = (name: string, content: string) => {
      const path = join(dir, name);
      writeFileSync(path, Buffer.from(content, 'utf8'));
      return path;
    };
    expect(readSecret('ATLAS_MASTER_KEY', {
      ATLAS_MASTER_KEY: 'e'.repeat(32),
      ATLAS_MASTER_KEY_FILE: write('k1', 'f'.repeat(32) + '\n'),
    })).toBe('f'.repeat(32));
    expect(readSecret('ATLAS_MASTER_KEY', {
      ATLAS_MASTER_KEY_FILE: write('k2', 'g'.repeat(32) + '\r\n'),
    })).toBe('g'.repeat(32));
    expect(readSecret('ATLAS_MASTER_KEY', {
      ATLAS_MASTER_KEY_FILE: write('k3', 'h'.repeat(32) + '\n\n'),
    })).toHaveLength(33);
    expect(readSecret('ATLAS_MASTER_KEY', {
      ATLAS_MASTER_KEY_FILE: write('k4', 'i'.repeat(32) + '\r\n\r\n'),
    })).toHaveLength(34);
    expect(readSecret('ATLAS_MASTER_KEY', {
      ATLAS_MASTER_KEY: 'y'.repeat(32),
      ATLAS_MASTER_KEY_FILE: join(dir, 'missing'),
    })).toBe('');
    expect(readSecret('ATLAS_MASTER_KEY', { ATLAS_MASTER_KEY: 'z'.repeat(32) })).toBe('z'.repeat(32));
  });

  it('resolves secret references and envelopes fail-closed and redacts headers', () => {
    const provider = new PlaintextSecretProvider({ t: 'tok-123' });
    expect(resolveReferences('Bearer secret://t', provider)).toBe('Bearer tok-123');
    expect(resolveReferences(provider.encrypt('pw'), provider)).toBe('pw');
    expect(() => resolveReferences('Bearer secret://t', null)).toThrow(SecretUnavailable);
    expect(() => resolveReferences(provider.encrypt('x'), null)).toThrow(SecretUnavailable);
    expect(resolveReferences('ordinary', null)).toBe('ordinary');
    expect(resolveReferences(123, null)).toBe(123);
    const redacted = redactHeaders({
      Authorization: 'Bearer tok',
      'proxy-authorization': 'Basic x',
      Cookie: 'sid=1',
      'Set-Cookie': 'sid=2',
      'X-Token': 'secret://t',
      'X-Env': provider.encrypt('y'),
      'Content-Type': 'application/json',
    });
    expect(redacted).toEqual({
      Authorization: '***',
      'proxy-authorization': '***',
      Cookie: '***',
      'Set-Cookie': '***',
      'X-Token': '***',
      'X-Env': '***',
      'Content-Type': 'application/json',
    });
  });

  it('builds provider from env: plaintext default, AES-GCM with key, fail-closed on invalid secrets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const plain = buildSecretProviderFromEnv({});
      expect(plain).toBeInstanceOf(PlaintextSecretProvider);
      expect(warn).toHaveBeenCalled();
      const key = Buffer.alloc(32, 48).toString('base64url');
      const aes = buildSecretProviderFromEnv({
        ATLAS_MASTER_KEY: key,
        ATLAS_MASTER_KEY_ID: 'k9',
        ATLAS_SECRETS: JSON.stringify({ token: 'tok' }),
      });
      expect(aes).toBeInstanceOf(AesGcmSecretProvider);
      const envelope = aes.encrypt('secret');
      expect(envelope.startsWith('enc$v1$k9$')).toBe(true);
      expect(aes.decrypt(envelope)).toBe('secret');
      expect(aes.getSecret('token')).toBe('tok');
      expect(() => buildSecretProviderFromEnv({ ATLAS_MASTER_KEY: 'short' })).toThrow(
        '配置了 ATLAS_MASTER_KEY 但 AES-GCM 后端不可用或密钥非法，启动中止',
      );
      expect(() => buildSecretProviderFromEnv({ ATLAS_SECRETS: 'not-json' })).toThrow('ATLAS_SECRETS 不是合法 JSON 对象');
      expect(() => buildSecretProviderFromEnv({ ATLAS_SECRETS: '[1]' })).toThrow('ATLAS_SECRETS 必须是 {name: str} 的 JSON 对象');
      const aesProvider = new AesGcmSecretProvider(Buffer.alloc(32, 48), 'k1');
      expect(() => new PlaintextSecretProvider().decrypt(aesProvider.encrypt('x'))).toThrow(SecretDecryptError);
    } finally {
      warn.mockRestore();
    }
  });
});
