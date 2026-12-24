import { createHmac, timingSafeEqual } from 'node:crypto';

const DEV_TOKEN_SECRET = 'atlas-dev-approval-email-insecure-do-not-use-in-prod';
const MAX_TTL_SECONDS = 3600;
const EXPIRY_GRACE_SECONDS = 300;

export class EmailTokenError extends Error {}

function profile(): string {
  return (process.env.ATLAS_ENV_PROFILE ?? process.env.NODE_ENV ?? 'dev').toLowerCase();
}

export function resolveTokenSecret(): string {
  const configured = (process.env.ATLAS_APPROVAL_HMAC_SECRET ?? '').trim();
  if (configured) return configured;
  const master = (process.env.ATLAS_MASTER_KEY ?? '').trim();
  if (master) return master;
  if (profile() === 'prod' || profile() === 'production') {
    throw new Error('ATLAS_ENV=prod 下必须配置 ATLAS_APPROVAL_HMAC_SECRET 或 ATLAS_MASTER_KEY（≥32 字节），邮件决策签名拒绝使用 dev 密钥');
  }
  return DEV_TOKEN_SECRET;
}

const b64url = (raw: Buffer): string => raw.toString('base64url');
const sign = (payloadB64: string, secret: string): string => b64url(createHmac('sha256', secret).update(payloadB64, 'ascii').digest());

export interface EmailTokenBody { v?: number; tenant: string; at: string; iat?: number; exp: number; rcpt?: string }

export function issueEmailToken(tenantId: string, approvalToken: string, timeoutSeconds: number, recipient?: string | null, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const ttl = Math.min(Math.trunc(timeoutSeconds), MAX_TTL_SECONDS) + EXPIRY_GRACE_SECONDS;
  const body: Record<string, unknown> = { v: 1, tenant: tenantId, at: approvalToken, iat: now, exp: now + ttl };
  if (recipient && recipient.trim()) body.rcpt = recipient.trim().toLowerCase();
  const payloadB64 = b64url(Buffer.from(JSON.stringify(body), 'utf8'));
  return `${payloadB64}.${sign(payloadB64, resolveTokenSecret())}`;
}

export function verifyEmailToken(token: string, nowMs = Date.now()): EmailTokenBody {
  if (typeof token !== 'string' || token.split('.').length !== 2) throw new EmailTokenError('token 格式非法');
  const [payloadB64, sig] = token.split('.') as [string, string];
  const expected = sign(payloadB64, resolveTokenSecret());
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new EmailTokenError('token 签名不匹配');
  let body: EmailTokenBody;
  try { body = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as EmailTokenBody; }
  catch { throw new EmailTokenError('token 载荷无法解析'); }
  if (!body || typeof body !== 'object' || typeof body.tenant !== 'string' || typeof body.at !== 'string' || typeof body.exp !== 'number') {
    throw new EmailTokenError('token 载荷缺少字段');
  }
  if (body.exp < Math.floor(nowMs / 1000)) throw new EmailTokenError('token 已过期');
  return body;
}
