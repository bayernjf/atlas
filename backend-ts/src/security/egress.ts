/**
 * SSRF egress guard compatible with `src/atlas/security/egress.py`.
 * Pure functions; DNS resolution is injectable for offline tests.
 * Node has no synchronous system DNS API, so the synchronous entry points
 * accept a resolver; the default resolver reports the host as unresolvable
 * (fail-closed). `validateEgressUrlAsync` / `EgressGuard.checkAsync` use
 * `dns.promises.lookup` when no resolver is supplied.
 */
import { lookup } from 'node:dns/promises';

export const ALLOWED_SCHEMES = new Set(['http', 'https']);

export type Resolver = (host: string) => string[];

export class EgressDenied extends Error {
  constructor(readonly code: 'EGRESS_DENIED' | 'EGRESS_INVALID_URL', message: string) {
    super(message);
    this.name = 'EgressDenied';
  }
}

export interface ResolvedTarget {
  scheme: string;
  host: string;
  port: number;
  matchedIp: string;
  isLiteral: boolean;
}

type IpFamily = 4 | 6;
interface ParsedIp {
  family: IpFamily;
  value: bigint;
}

interface Cidr {
  family: IpFamily;
  base: bigint;
  prefix: number;
}

type AllowRule =
  | { kind: 'exact'; host: string }
  | { kind: 'suffix'; suffix: string }
  | { kind: 'cidr'; cidr: Cidr };

const V4_DENY: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function parseV4Strict(host: string): bigint | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

const V4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseV4Loose(host: string): bigint | null {
  const match = V4_RE.exec(host);
  if (!match) return null;
  let value = 0n;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(match[i]);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseV6(host: string): bigint | null {
  if (!host || host.includes('%')) return null;
  let text = host;
  const lastColon = text.lastIndexOf(':');
  if (lastColon !== -1 && text.slice(lastColon + 1).includes('.')) {
    const embedded = parseV4Strict(text.slice(lastColon + 1));
    if (embedded === null) return null;
    const high = ((embedded >> 16n) & 0xffffn).toString(16);
    const low = (embedded & 0xffffn).toString(16);
    text = `${text.slice(0, lastColon)}:${high}:${low}`;
  }
  const doubleIndex = text.indexOf('::');
  if (doubleIndex !== -1 && text.indexOf('::', doubleIndex + 2) !== -1) return null;
  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const groups = segment.split(':');
    const out: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  let groups: number[];
  if (doubleIndex !== -1) {
    const left = parseGroups(text.slice(0, doubleIndex));
    const right = parseGroups(text.slice(doubleIndex + 2));
    if (!left || !right) return null;
    if (left.length + right.length >= 8) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    const parsed = parseGroups(text);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

function parseIp(host: string): ParsedIp | null {
  const v4 = parseV4Strict(host);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = parseV6(host);
  if (v6 !== null) return { family: 6, value: v6 };
  return null;
}

function formatV4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn)).join('.');
}

function formatV6(value: bigint): string {
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value >> shift) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let i = 0;
  while (i < 8) {
    if (groups[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLen && j - i >= 2) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

function formatIp(ip: ParsedIp): string {
  return ip.family === 4 ? formatV4(ip.value) : formatV6(ip.value);
}

function cidrBase(ip: ParsedIp): bigint {
  return cidrBaseFor(ip.family, ip.value, ip.family === 4 ? 32 : 128);
}

function cidrBaseFor(family: IpFamily, value: bigint, prefix: number): bigint {
  const bits = family === 4 ? 32 : 128;
  if (prefix === 0) return 0n;
  const shift = BigInt(bits - prefix);
  return (value >> shift) << shift;
}

function parseCidr(text: string): Cidr | null {
  const slash = text.indexOf('/');
  if (slash === -1 || text.indexOf('/', slash + 1) !== -1) return null;
  const host = text.slice(0, slash);
  const prefixText = text.slice(slash + 1);
  if (!/^\d+$/.test(prefixText)) return null;
  const ip = parseIp(host);
  if (!ip) return null;
  const maxBits = ip.family === 4 ? 32 : 128;
  const prefix = Number(prefixText);
  if (prefix < 0 || prefix > maxBits) return null;
  return { family: ip.family, base: cidrBaseFor(ip.family, ip.value, prefix), prefix };
}

function inCidr(ip: ParsedIp, cidr: Cidr): boolean {
  if (ip.family !== cidr.family) return false;
  return cidrBaseFor(ip.family, ip.value, cidr.prefix) === cidr.base;
}

function v4Denied(value: bigint): string | null {
  const ip: ParsedIp = { family: 4, value };
  const text = formatV4(value);
  for (const [addr, prefix] of V4_DENY) {
    const parsed = parseV4Loose(addr)!;
    if (inCidr(ip, { family: 4, base: parsed, prefix })) {
      return `${text} 命中受限/保留网段 ${addr}/${prefix}`;
    }
  }
  return null;
}

function ipDenied(ip: ParsedIp, permit: Cidr[] = []): string | null {
  let denied: string | null = null;
  if (ip.family === 6) {
    if ((ip.value >> 32n) === 0xffffn) {
      const mapped = ip.value & 0xffffffffn;
      denied = v4Denied(mapped);
    } else {
      const text = formatV6(ip.value);
      const checks: Array<[string, number]> = [
        ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
        ['fec0::', 10],
      ];
      for (const [addr, prefix] of checks) {
        const base = parseV6(addr)!;
        if (inCidr(ip, { family: 6, base: cidrBaseFor(6, base, prefix), prefix })) {
          denied = `${text} 命中 IPv6 受限/保留网段 ${addr}/${prefix}`;
          break;
        }
      }
      if (denied === null && (ip.value === 0n)) denied = `${text} 为未指定地址`;
    }
  } else {
    denied = v4Denied(ip.value);
  }
  if (denied !== null && permit.some((cidr) => inCidr(ip, cidr))) return null;
  return denied;
}

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'i');

function isStrictDomain(host: string): boolean {
  if (!host.includes('.') || host.length > 253 || !DOMAIN_RE.test(host)) return false;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  return /[a-z]/i.test(tld);
}

export function parseAllowlist(entries: Iterable<string>): AllowRule[] {
  const rules: AllowRule[] = [];
  for (const raw of entries) {
    const item = raw.trim().toLowerCase();
    if (!item) continue;
    if (item.startsWith('*.')) {
      rules.push({ kind: 'suffix', suffix: item.slice(2).replace(/\.+$/u, '') });
      continue;
    }
    if (item.includes('/')) {
      const cidr = parseCidr(item);
      if (cidr) rules.push({ kind: 'cidr', cidr });
      continue;
    }
    const host = item.replace(/\.+$/u, '');
    const ip = parseIp(host);
    if (isStrictDomain(host) || ip) {
      rules.push({ kind: 'exact', host: ip ? formatIp(ip) : host });
    }
  }
  return rules;
}

function allowlisted(host: string, literalIp: ParsedIp | null, resolved: ParsedIp[], rules: AllowRule[]): boolean {
  for (const rule of rules) {
    if (rule.kind === 'exact') {
      if (host === rule.host || (literalIp !== null && formatIp(literalIp) === rule.host)) return true;
    } else if (rule.kind === 'suffix') {
      if (host === rule.suffix || host.endsWith(`.${rule.suffix}`)) return true;
    } else {
      const candidates = literalIp ? [literalIp] : [];
      candidates.push(...resolved);
      if (candidates.some((ip) => inCidr(ip, rule.cidr))) return true;
    }
  }
  return false;
}

function parsePermit(entries: Iterable<string>): Cidr[] {
  const out: Cidr[] = [];
  for (const entry of entries) {
    const cidr = parseCidr(entry.trim());
    if (cidr) out.push(cidr);
  }
  return out;
}

export function defaultResolver(host: string): string[] {
  throw new EgressDenied('EGRESS_INVALID_URL', `无法解析主机名：${host}`);
}

async function dnsResolver(host: string): Promise<string[]> {
  try {
    const rows = await lookup(host, { all: true, verbatim: true });
    const ips = [...new Set(rows.map((row) => row.address))].sort();
    if (ips.length === 0) throw new EgressDenied('EGRESS_INVALID_URL', `主机名无解析记录：${host}`);
    return ips;
  } catch (error) {
    if (error instanceof EgressDenied) throw error;
    throw new EgressDenied('EGRESS_INVALID_URL', `无法解析主机名：${host}`);
  }
}

function parseUrlParts(url: string): { scheme: string; rawHost: string; port: number } {
  if (typeof url !== 'string' || !url.trim()) {
    throw new EgressDenied('EGRESS_INVALID_URL', '空 URL');
  }
  const text = url.trim();
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text);
  if (!schemeMatch) throw new EgressDenied('EGRESS_INVALID_URL', 'URL 缺少 scheme');
  const scheme = schemeMatch[1]!.toLowerCase();
  if (!ALLOWED_SCHEMES.has(scheme)) {
    throw new EgressDenied('EGRESS_INVALID_URL', `仅允许 http/https，收到：${scheme || '缺失'}`);
  }
  if (!text.startsWith('//', schemeMatch[0].length)) {
    throw new EgressDenied('EGRESS_INVALID_URL', 'URL 缺少主机名');
  }
  const rest = text.slice(schemeMatch[0].length + 2);
  const end = rest.search(/[/?#]/u);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes('@')) {
    throw new EgressDenied('EGRESS_DENIED', '出向 URL 不允许内嵌用户名/密码（userinfo）');
  }
  let rawHost = '';
  let portText = '';
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) throw new EgressDenied('EGRESS_INVALID_URL', 'URL 无法解析：缺少 ]');
    rawHost = authority.slice(1, close);
    const tail = authority.slice(close + 1);
    if (tail.startsWith(':')) portText = tail.slice(1);
    else if (tail) throw new EgressDenied('EGRESS_INVALID_URL', 'URL 无法解析');
  } else {
    const colons = authority.split(':').length - 1;
    if (colons > 1) throw new EgressDenied('EGRESS_INVALID_URL', 'URL 无法解析');
    if (colons === 1) {
      const index = authority.lastIndexOf(':');
      rawHost = authority.slice(0, index);
      portText = authority.slice(index + 1);
    } else {
      rawHost = authority;
    }
  }
  if (!rawHost) throw new EgressDenied('EGRESS_INVALID_URL', 'URL 缺少主机名');
  let port: number;
  if (portText === '') {
    port = scheme === 'https' ? 443 : 80;
  } else {
    if (!/^\d+$/.test(portText)) throw new EgressDenied('EGRESS_INVALID_URL', `非法端口：${portText}`);
    port = Number(portText);
    if (port < 0 || port > 65535) throw new EgressDenied('EGRESS_INVALID_URL', `非法端口：${portText}`);
  }
  return { scheme, rawHost, port };
}

function evaluateUrl(
  url: string,
  scheme: string,
  rawHost: string,
  port: number,
  resolvedAddresses: string[],
  allowlist: Iterable<string>,
  permitCidrs: Iterable<string>,
): ResolvedTarget {
  const permit = parsePermit(permitCidrs);
  const host = rawHost.replace(/\.+$/u, '').toLowerCase();
  const rules = parseAllowlist(allowlist);
  const literal = parseIp(host);
  if (literal !== null) {
    const reason = ipDenied(literal, permit);
    if (reason) throw new EgressDenied('EGRESS_DENIED', reason);
    const canonical = formatIp(literal);
    if (rules.length > 0 && !allowlisted(canonical, literal, [], rules)) {
      throw new EgressDenied('EGRESS_DENIED', `${canonical} 不在出向白名单内`);
    }
    return { scheme, host: canonical, port, matchedIp: canonical, isLiteral: true };
  }
  if (isStrictDomain(host)) {
    const resolved: ParsedIp[] = [];
    for (const addr of resolvedAddresses) {
      const parsed = parseIp(addr);
      if (parsed === null) continue;
      resolved.push(parsed);
      const reason = ipDenied(parsed, permit);
      if (reason) {
        throw new EgressDenied('EGRESS_DENIED', `${host} 解析到受限地址 ${formatIp(parsed)}：${reason}`);
      }
    }
    const publicIps = resolved.filter((ip) => ipDenied(ip, permit) === null);
    if (publicIps.length === 0) throw new EgressDenied('EGRESS_DENIED', `${host} 无可放行的解析地址`);
    if (rules.length > 0 && !allowlisted(host, null, resolved, rules)) {
      throw new EgressDenied('EGRESS_DENIED', `${host} 不在出向白名单内`);
    }
    return { scheme, host, port, matchedIp: formatIp(publicIps[0]!), isLiteral: false };
  }
  throw new EgressDenied('EGRESS_DENIED', `非法或可疑的主机字面量：${rawHost}`);
}

export interface ValidateEgressOptions {
  resolver?: Resolver;
  allowlist?: Iterable<string>;
  permitCidrs?: Iterable<string>;
}

export function validateEgressUrl(url: string, options: ValidateEgressOptions = {}): ResolvedTarget {
  const { scheme, rawHost, port } = parseUrlParts(url);
  const host = rawHost.replace(/\.+$/u, '').toLowerCase();
  let addresses: string[] = [];
  if (parseIp(host) === null && isStrictDomain(host)) {
    const resolver = options.resolver ?? defaultResolver;
    try {
      addresses = resolver(host);
    } catch (error) {
      if (error instanceof EgressDenied) throw error;
      throw new EgressDenied('EGRESS_INVALID_URL', `无法解析主机名：${host}`);
    }
  }
  return evaluateUrl(url, scheme, rawHost, port, addresses, options.allowlist ?? [], options.permitCidrs ?? []);
}

export async function validateEgressUrlAsync(url: string, options: ValidateEgressOptions = {}): Promise<ResolvedTarget> {
  const { scheme, rawHost, port } = parseUrlParts(url);
  const host = rawHost.replace(/\.+$/u, '').toLowerCase();
  let addresses: string[] = [];
  if (parseIp(host) === null && isStrictDomain(host)) {
    addresses = options.resolver ? options.resolver(host) : await dnsResolver(host);
  }
  return evaluateUrl(url, scheme, rawHost, port, addresses, options.allowlist ?? [], options.permitCidrs ?? []);
}

export const WEB_LOCAL_LOOPBACK_ENV = 'ATLAS_WEB_ALLOW_LOOPBACK';
export const MESSAGE_WEBHOOK_LOCAL_LOOPBACK_ENV = 'ATLAS_MESSAGE_WEBHOOK_ALLOW_LOOPBACK';
export const MESSAGE_IM_LOCAL_LOOPBACK_ENV = 'ATLAS_MESSAGE_IM_LOCAL_LOOPBACK';
export const LOCAL_FIXTURES_ENV = 'ATLAS_LOCAL_FIXTURES';

function truthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

export function localFixtureMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthy(env[LOCAL_FIXTURES_ENV]);
}

export function localFixturePermit(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!localFixtureMode(env)) return [];
  return ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
}

function nonProdLoopbackPermit(envName: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if ((env.ATLAS_ENV ?? 'dev').trim().toLowerCase() === 'prod') return [];
  if ((env[envName] ?? '1').trim() === '0') return [];
  return ['127.0.0.0/8', '::1/128'];
}

function localFixtureOrNonProd(envName: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const permit = localFixturePermit(env);
  if (permit.length > 0) return permit;
  return nonProdLoopbackPermit(envName, env);
}

export function webLocalLoopbackPermit(env: NodeJS.ProcessEnv = process.env): string[] {
  return localFixtureOrNonProd(WEB_LOCAL_LOOPBACK_ENV, env);
}

export function messageWebhookLocalLoopbackPermit(env: NodeJS.ProcessEnv = process.env): string[] {
  return localFixtureOrNonProd(MESSAGE_WEBHOOK_LOCAL_LOOPBACK_ENV, env);
}

export function messageImLocalLoopbackPermit(env: NodeJS.ProcessEnv = process.env): string[] {
  return localFixtureOrNonProd(MESSAGE_IM_LOCAL_LOOPBACK_ENV, env);
}

export class EgressGuard {
  private readonly entries: string[];
  private readonly resolverImpl: Resolver;
  private readonly permit: string[];
  readonly mode: 'allowlist' | 'denylist-only';

  constructor(options: { allowlist?: Iterable<string>; resolver?: Resolver; permitCidrs?: Iterable<string> } = {}) {
    this.entries = [...(options.allowlist ?? [])].map((item) => item.trim()).filter(Boolean);
    this.resolverImpl = options.resolver ?? defaultResolver;
    this.permit = [...(options.permitCidrs ?? [])];
    this.mode = this.entries.length > 0 ? 'allowlist' : 'denylist-only';
  }

  static fromEnv(
    options: { resolver?: Resolver; permitCidrs?: Iterable<string>; env?: NodeJS.ProcessEnv } = {},
  ): EgressGuard {
    const env = options.env ?? process.env;
    const entries = (env.ATLAS_HTTP_EGRESS_ALLOWLIST ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    return new EgressGuard({
      allowlist: entries,
      ...(options.resolver ? { resolver: options.resolver } : {}),
      ...(options.permitCidrs ? { permitCidrs: options.permitCidrs } : {}),
    });
  }

  check(url: string): ResolvedTarget {
    return validateEgressUrl(url, {
      resolver: this.resolverImpl,
      allowlist: this.entries,
      permitCidrs: this.permit,
    });
  }

  async checkAsync(url: string): Promise<ResolvedTarget> {
    return await validateEgressUrlAsync(url, {
      ...(this.resolverImpl !== defaultResolver ? { resolver: this.resolverImpl } : {}),
      allowlist: this.entries,
      permitCidrs: this.permit,
    });
  }
}
