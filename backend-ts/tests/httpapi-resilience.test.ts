import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetHttpResilience } from '../src/httpapi/resilience.js';
import { executeHttpRequest } from '../src/httpapi/service.js';

const ENV_KEYS = [
  'ATLAS_HTTP_MAX_ATTEMPTS', 'ATLAS_HTTP_RETRY_BASE_DELAY',
  'ATLAS_HTTP_CIRCUIT_FAIL_THRESHOLD', 'ATLAS_HTTP_CIRCUIT_COOLDOWN',
] as const;

describe('http/request retry and circuit breaker', () => {
  const saved = new Map<string, string | undefined>();

  function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
    for (const key of ENV_KEYS) if (!saved.has(key)) saved.set(key, process.env[key]);
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    resetHttpResilience();
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    resetHttpResilience();
  });

  it('retries idempotent GET on transient 503 and returns final success', async () => {
    setEnv({ ATLAS_HTTP_MAX_ATTEMPTS: '3', ATLAS_HTTP_RETRY_BASE_DELAY: '0.001' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await executeHttpRequest(JSON.stringify({ method: 'GET', url: 'http://93.184.216.36/orders' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 200, body: { ok: true } });
  });

  it('does not retry non-idempotent POST on transient status', async () => {
    setEnv({ ATLAS_HTTP_MAX_ATTEMPTS: '3', ATLAS_HTTP_RETRY_BASE_DELAY: '0.001',
      ATLAS_HTTP_CIRCUIT_FAIL_THRESHOLD: '5' });
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await executeHttpRequest(JSON.stringify({ method: 'POST', url: 'http://93.184.216.37/orders', body: { id: 1 } }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 503 });
  });

  it('opens the circuit after threshold failures and fails fast without fetch', async () => {
    setEnv({ ATLAS_HTTP_MAX_ATTEMPTS: '1', ATLAS_HTTP_CIRCUIT_FAIL_THRESHOLD: '1',
      ATLAS_HTTP_CIRCUIT_COOLDOWN: '60' });
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const first = await executeHttpRequest(JSON.stringify({ method: 'GET', url: 'http://93.184.216.38/orders' }));
    expect(first).toMatchObject({ status: 503 });
    await expect(executeHttpRequest(JSON.stringify({ method: 'GET', url: 'http://93.184.216.38/orders' })))
      .rejects.toMatchObject({ code: 'HTTP_CIRCUIT_OPEN' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
