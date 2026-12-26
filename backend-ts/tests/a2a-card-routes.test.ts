import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { CARD_VERSION } from '../src/a2a/card.js';

const originalBaseUrl = process.env.ATLAS_PUBLIC_BASE_URL;

describe('A2A agent card discovery routes', () => {
  afterEach(() => {
    if (originalBaseUrl === undefined) delete process.env.ATLAS_PUBLIC_BASE_URL;
    else process.env.ATLAS_PUBLIC_BASE_URL = originalBaseUrl;
  });

  it('serves the public agent card at all three discovery paths with cache headers', async () => {
    delete process.env.ATLAS_PUBLIC_BASE_URL;
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      for (const path of ['/api/a2a/agent-card', '/.well-known/agent-card.json', '/.well-known/agent.json']) {
        const resp = await built.app.inject({ method: 'GET', url: path });
        expect(resp.statusCode).toBe(200);
        expect(resp.headers['cache-control']).toBe('public, max-age=300');
        const card = resp.json() as Record<string, unknown>;
        expect(card.name).toBe('atlas');
        expect(card.version).toBe(CARD_VERSION);
        expect(card.url).toBe('/api/a2a/tasks');
        expect(card.preferredTransport).toBe('JSONRPC');
        expect((card.skills as Array<{ id: string }>).map((s) => s.id)).toEqual([
          'plan-approval-flow', 'run-graph', 'diagnose-run',
        ]);
        expect((card['x-zeus-handshake'] as Record<string, unknown>).swornTo).toBe('zeus');
        expect(card.authentication).toEqual({ schemes: ['bearer'] });
      }
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });

  it('uses ATLAS_PUBLIC_BASE_URL trimmed of trailing slashes', async () => {
    process.env.ATLAS_PUBLIC_BASE_URL = ' https://atlas.example.com/ ';
    const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
    try {
      const resp = await built.app.inject({ method: 'GET', url: '/api/a2a/agent-card' });
      expect(resp.statusCode).toBe(200);
      expect((resp.json() as { url: string }).url).toBe('https://atlas.example.com/api/a2a/tasks');
    } finally {
      await built.app.close();
      await built.db.destroy();
    }
  });
});
