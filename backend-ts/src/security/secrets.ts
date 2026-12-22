import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Compatible with `src/atlas/security/secrets.py`:
 * - AES-GCM: `enc$v1$<kid>$<b64url iv>$<b64url ciphertext||tag>` (no padding)
 * - plain: `enc$v1$plain$<b64url plaintext>`
 * AAD is the UTF-8 `kid` string, matching Python AESGCM.encrypt(iv, pt, kid).
 */
export const ENVELOPE_PREFIX = 'enc$';
export const ENVELOPE_VERSION = 'v1';
export const PLAIN_KID = 'plain';
export const DEFAULT_KEY_ID = 'k1';
export const KEY_LEN = 32;
export const NONCE_LEN = 12;

export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class SecretUnavailable extends SecretError {}
export class SecretDecryptError extends SecretError {}

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function encodeBase64Url(data: Buffer): string {
  return data.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function decodeBase64Url(text: string): Buffer {
  if (!B64URL_RE.test(text) || text.length % 4 === 1) {
    throw new SecretDecryptError('envelope field is not valid base64url');
  }
  const padded = text + '='.repeat((4 - (text.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64url');
  if (encodeBase64Url(decoded) !== text) {
    throw new SecretDecryptError('envelope field is not canonical base64url');
  }
  return decoded;
}

export function decodeMasterKey(raw: string): Buffer {
  const key = decodeBase64Url(raw.trim());
  if (key.length !== KEY_LEN) {
    throw new SecretDecryptError(`ATLAS_MASTER_KEY must decode to ${KEY_LEN} bytes`);
  }
  return key;
}

export interface ParsedEnvelope {
  kid: string;
  iv: Buffer | null;
  payload: Buffer;
}

export function parseEnvelope(envelope: string): ParsedEnvelope {
  const parts = envelope.split('$');
  if (parts.length < 4 || parts[0] !== 'enc' || parts[1] !== ENVELOPE_VERSION) {
    throw new SecretDecryptError('invalid envelope prefix or version');
  }
  const kid = parts[2] ?? '';
  if (kid === PLAIN_KID) {
    if (parts.length !== 4) throw new SecretDecryptError('invalid plain envelope field count');
    return { kid, iv: null, payload: decodeBase64Url(parts[3] ?? '') };
  }
  if (parts.length !== 5) throw new SecretDecryptError('invalid AES-GCM envelope field count');
  return {
    kid,
    iv: decodeBase64Url(parts[3] ?? ''),
    payload: decodeBase64Url(parts[4] ?? ''),
  };
}

export interface SecretProvider {
  getSecret(name: string): string;
  encrypt(plaintext: string): string;
  decrypt(envelope: string): string;
}

export class PlaintextSecretProvider implements SecretProvider {
  readonly alg = 'plain';
  private readonly secrets: Record<string, string>;

  constructor(secrets: Record<string, string> = {}) {
    this.secrets = { ...secrets };
  }

  getSecret(name: string): string {
    if (!(name in this.secrets)) throw new SecretUnavailable(`runtime secret not injected: ${name}`);
    const raw = this.secrets[name]!;
    return raw.startsWith(ENVELOPE_PREFIX) ? this.decrypt(raw) : raw;
  }

  encrypt(plaintext: string): string {
    return `${ENVELOPE_PREFIX}${ENVELOPE_VERSION}$${PLAIN_KID}$${encodeBase64Url(
      Buffer.from(plaintext, 'utf8'),
    )}`;
  }

  decrypt(envelope: string): string {
    const parsed = parseEnvelope(envelope);
    if (parsed.kid !== PLAIN_KID) {
      throw new SecretDecryptError('plaintext provider cannot decrypt AES-GCM envelope');
    }
    return parsed.payload.toString('utf8');
  }
}

export class AesGcmSecretProvider implements SecretProvider {
  readonly alg = 'AES-GCM';
  private readonly key: Buffer;
  private readonly kid: string;
  private readonly secrets: Record<string, string>;

  constructor(key: Buffer, kid = DEFAULT_KEY_ID, secrets: Record<string, string> = {}) {
    if (key.length !== KEY_LEN) throw new SecretDecryptError(`AES-GCM key must be ${KEY_LEN} bytes`);
    this.key = key;
    this.kid = kid;
    this.secrets = { ...secrets };
  }

  getSecret(name: string): string {
    if (!(name in this.secrets)) throw new SecretUnavailable(`runtime secret not injected: ${name}`);
    const raw = this.secrets[name]!;
    return raw.startsWith(ENVELOPE_PREFIX) ? this.decrypt(raw) : raw;
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(NONCE_LEN);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(this.kid, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = Buffer.concat([ciphertext, tag]);
    return `${ENVELOPE_PREFIX}${ENVELOPE_VERSION}$${this.kid}$${encodeBase64Url(
      iv,
    )}$${encodeBase64Url(payload)}`;
  }

  decrypt(envelope: string): string {
    const parsed = parseEnvelope(envelope);
    if (parsed.kid === PLAIN_KID) {
      throw new SecretDecryptError('production provider refuses plain envelopes');
    }
    if (!parsed.iv) throw new SecretDecryptError('AES-GCM envelope missing iv');
    if (parsed.kid !== this.kid) {
      throw new SecretDecryptError(`envelope kid=${parsed.kid} does not match current kid=${this.kid}`);
    }
    if (parsed.payload.length < 16) throw new SecretDecryptError('AES-GCM payload too short');
    const ciphertext = parsed.payload.subarray(0, parsed.payload.length - 16);
    const tag = parsed.payload.subarray(parsed.payload.length - 16);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, parsed.iv);
      decipher.setAAD(Buffer.from(this.kid, 'utf8'));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    } catch (error) {
      throw new SecretDecryptError(`AES-GCM decrypt failed: ${(error as Error).name}`);
    }
  }
}
