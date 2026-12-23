import { describe, expect, it } from 'vitest';

import {
  EgressDenied, EgressGuard, localFixturePermit, messageImLocalLoopbackPermit,
  messageWebhookLocalLoopbackPermit, validateEgressUrl, webLocalLoopbackPermit,
} from '../src/security/egress.js';

const PUBLIC_IP = '93.184.216.34';
const publicResolver = () => [PUBLIC_IP];
const resolverFor = (mapping: Record<string, string[]>) => (host: string) => mapping[host] ?? [];

function denyCode(url: string, options: Record<string, unknown> = {}): string {
  try {
    validateEgressUrl(url, { resolver: publicResolver, ...options });
    throw new Error(`expected denial for ${url}`);
  } catch (error) {
    expect(error).toBeInstanceOf(EgressDenied);
    return (error as EgressDenied).code;
  }
}

describe('SSRF egress guard parity', () => {
  it('allows public domains and IPv4/IPv6 literals with ports', () => {
    expect(validateEgressUrl('https://example.com/orders', { resolver: publicResolver })).toEqual({
      scheme: 'https', host: 'example.com', port: 443, matchedIp: PUBLIC_IP, isLiteral: false,
    });
    expect(validateEgressUrl('http://93.184.216.34:8080/x', { resolver: publicResolver })).toMatchObject({
      isLiteral: true, port: 8080, host: '93.184.216.34',
    });
    expect(validateEgressUrl('http://172.15.0.1/', { resolver: publicResolver }).isLiteral).toBe(true);
    expect(validateEgressUrl('http://172.32.0.1/', { resolver: publicResolver }).isLiteral).toBe(true);
    const v6 = validateEgressUrl('http://[2606:2800:220:1:248:1893:25c8:1946]/', { resolver: publicResolver });
    expect(v6.isLiteral).toBe(true);
  });

  it('blocks private, loopback, metadata, mapped IPv6 and obfuscated hosts', () => {
    for (const ip of [
      '127.0.0.1', '127.1.2.3', '0.0.0.0', '10.0.0.5', '10.255.255.255', '172.16.0.1',
      '172.31.255.255', '192.168.1.1', '169.254.0.1', '169.254.169.254', '100.64.0.1',
      '224.0.0.1', '255.255.255.255',
    ]) expect(denyCode(`http://${ip}/latest/meta-data`), ip).toBe('EGRESS_DENIED');
    for (const ip of ['[::1]', '[fc00::1]', '[fd00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[::]']) {
      expect(denyCode(`http://${ip}/`), ip).toBe('EGRESS_DENIED');
    }
    for (const host of ['2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '017700000001', '127.0.0.1.', '127.1', '0']) {
      expect(denyCode(`http://${host}/`), host).toBe('EGRESS_DENIED');
    }
  });

  it('blocks userinfo, invalid schemes and invalid ports', () => {
    for (const url of [
      'http://example.com@127.0.0.1/', 'http://expected.com%2f@127.0.0.1/', 'http://user:pass@169.254.169.254/',
    ]) expect(denyCode(url)).toBe('EGRESS_DENIED');
    for (const [url, code] of [
      ['file:///etc/passwd', 'EGRESS_INVALID_URL'],
      ['ftp://example.com/x', 'EGRESS_INVALID_URL'],
      ['gopher://127.0.0.1/', 'EGRESS_INVALID_URL'],
      ['dict://127.0.0.1:2628/', 'EGRESS_INVALID_URL'],
      ['ldap://127.0.0.1/', 'EGRESS_INVALID_URL'],
      ['', 'EGRESS_INVALID_URL'],
      ['   ', 'EGRESS_INVALID_URL'],
      ['127.0.0.1:8080/x', 'EGRESS_INVALID_URL'],
      ['http://example.com:99999/', 'EGRESS_INVALID_URL'],
    ] as const) expect(denyCode(url), url).toBe(code);
  });

  it('classifies DNS results with mixed/private/metadata fail-closed', () => {
    expect(denyCode('http://evil.example/x', { resolver: resolverFor({ 'evil.example': ['10.0.0.9'] }) })).toBe('EGRESS_DENIED');
    expect(denyCode('http://rebind.example/x', { resolver: resolverFor({ 'rebind.example': ['169.254.169.254'] }) })).toBe('EGRESS_DENIED');
    expect(denyCode('http://split.example/x', { resolver: resolverFor({ 'split.example': [PUBLIC_IP, '192.168.0.1'] }) })).toBe('EGRESS_DENIED');
    expect(denyCode('http://nx.example/', { resolver: () => [] })).toBe('EGRESS_DENIED');
  });

  it('enforces allowlist after denylist (exact, suffix, CIDR) and cannot permit private/metadata', () => {
    const mapping = { 'api.example.com': [PUBLIC_IP], 'a.example.com': [PUBLIC_IP], 'example.com': [PUBLIC_IP], 'evil.com': [PUBLIC_IP], 'other.example': [PUBLIC_IP] };
    const resolver = resolverFor(mapping);
    expect(validateEgressUrl('https://api.example.com/v1', { resolver, allowlist: ['api.example.com'] }).host).toBe('api.example.com');
    expect(denyCode('http://other.example/', { resolver, allowlist: ['api.example.com'] })).toBe('EGRESS_DENIED');
    expect(validateEgressUrl('http://a.example.com/', { resolver, allowlist: ['*.example.com'] }).host).toBe('a.example.com');
    expect(validateEgressUrl('http://example.com/', { resolver, allowlist: ['*.example.com'] }).host).toBe('example.com');
    expect(denyCode('http://evil.com/', { resolver, allowlist: ['*.example.com'] })).toBe('EGRESS_DENIED');
    expect(validateEgressUrl('http://in.example/', { resolver: resolverFor({ 'in.example': ['93.184.216.10'] }), allowlist: ['93.184.216.0/24'] }).isLiteral).toBe(false);
    expect(denyCode('http://out.example/', { resolver: resolverFor({ 'out.example': ['8.8.8.8'] }), allowlist: ['93.184.216.0/24'] })).toBe('EGRESS_DENIED');
    expect(denyCode('http://169.254.169.254/', { allowlist: ['169.254.169.254'] })).toBe('EGRESS_DENIED');
    expect(denyCode('http://inside.example/', { resolver: resolverFor({ 'inside.example': ['10.0.0.5'] }), allowlist: ['10.0.0.0/8'] })).toBe('EGRESS_DENIED');
    expect(denyCode('http://93.184.216.34/', { allowlist: ['api.example.com'] })).toBe('EGRESS_DENIED');
  });

  it('supports guard mode, env loading, permit_cidrs test seam and local permits', () => {
    expect(new EgressGuard().mode).toBe('denylist-only');
    const guarded = new EgressGuard({ allowlist: ['api.example.com'], resolver: publicResolver });
    expect(guarded.mode).toBe('allowlist');
    expect(guarded.check('https://api.example.com/x').host).toBe('api.example.com');
    const envGuard = EgressGuard.fromEnv({ resolver: publicResolver, env: { ATLAS_HTTP_EGRESS_ALLOWLIST: 'api.example.com, *.cdn.example' } });
    expect(envGuard.mode).toBe('allowlist');
    expect(denyCode('http://127.0.0.1:8000/x')).toBe('EGRESS_DENIED');
    expect(validateEgressUrl('http://127.0.0.1:8000/x', { permitCidrs: ['127.0.0.0/8'] }).matchedIp).toBe('127.0.0.1');
    expect(denyCode('http://169.254.169.254/', { permitCidrs: ['127.0.0.0/8'] })).toBe('EGRESS_DENIED');
    expect(denyCode('http://10.0.0.5/', { permitCidrs: ['127.0.0.0/8'] })).toBe('EGRESS_DENIED');
    expect(denyCode('http://127.0.0.1/', { allowlist: ['127.0.0.1'], resolver: publicResolver })).toBe('EGRESS_DENIED');
    expect(localFixturePermit({})).toEqual([]);
    expect(localFixturePermit({ ATLAS_LOCAL_FIXTURES: '1' })).toContain('192.168.0.0/16');
    expect(validateEgressUrl('http://192.168.65.254:9099/state', { permitCidrs: localFixturePermit({ ATLAS_LOCAL_FIXTURES: '1' }) }).matchedIp).toBe('192.168.65.254');
    expect(webLocalLoopbackPermit({ ATLAS_ENV: 'prod' })).toEqual([]);
    expect(webLocalLoopbackPermit({})).toEqual(['127.0.0.0/8', '::1/128']);
    expect(webLocalLoopbackPermit({ ATLAS_WEB_ALLOW_LOOPBACK: '0' })).toEqual([]);
    expect(messageWebhookLocalLoopbackPermit({ ATLAS_ENV: 'dev' })).toEqual(['127.0.0.0/8', '::1/128']);
    expect(messageImLocalLoopbackPermit({ ATLAS_ENV: 'dev' })).toEqual(['127.0.0.0/8', '::1/128']);
  });
});
