import { describe, expect, it } from 'vitest';

import { loadConfig, readEnvProfile, readPositiveInt, readStorageBackend } from '../src/config.js';
import { demoSurfaceEnabled } from '../src/iam/accounts.js';

describe('Atlas S1 config and env profiles', () => {
  it('loads documented ATLAS_* variables with validation and defaults', () => {
    const cfg = loadConfig({
      ATLAS_ENV: ' PROD ',
      ATLAS_STORAGE_BACKEND: 'PG',
      ATLAS_TS_DATABASE_URL: 'postgresql+psycopg://u:p@db:5432/atlas',
      ATLAS_TS_API_TOKEN: 'api-token',
      ATLAS_METRICS_TOKEN: 'metrics-token',
      ATLAS_MAX_BODY_BYTES: '1024',
    });
    expect(cfg).toEqual({
      databaseUrl: 'postgresql://u:p@db:5432/atlas',
      apiToken: 'api-token',
      metricsToken: 'metrics-token',
      envProfile: 'prod',
      storageBackend: 'pg',
      maxBodyBytes: 1024,
    });
    const defaults = loadConfig({});
    expect(defaults.envProfile).toBe('dev');
    expect(defaults.storageBackend).toBe('memory');
    expect(defaults.maxBodyBytes).toBe(2 * 1024 * 1024);
  });

  it('rejects invalid env profiles/storage backends and falls back on invalid positive ints', () => {
    expect(() => readEnvProfile({ ATLAS_ENV: 'production' })).toThrow(/ATLAS_ENV 非法值/);
    expect(() => readStorageBackend({ ATLAS_STORAGE_BACKEND: 'sqlite' })).toThrow(/ATLAS_STORAGE_BACKEND 非法值/);
    expect(readPositiveInt('X', 99, { X: '10' })).toBe(10);
    expect(readPositiveInt('X', 99, { X: 'abc' })).toBe(99);
    expect(readPositiveInt('X', 99, { X: '0' })).toBe(99);
    expect(readPositiveInt('X', 99, {})).toBe(99);
  });

  it('treats demo surface as non-prod on, prod off unless demo mock explicitly enabled', () => {
    expect(demoSurfaceEnabled({})).toBe(true);
    expect(demoSurfaceEnabled({ ATLAS_ENV: 'test' })).toBe(true);
    expect(demoSurfaceEnabled({ ATLAS_ENV: 'prod' })).toBe(false);
    expect(demoSurfaceEnabled({ ATLAS_ENV: 'PROD' })).toBe(false);
    expect(demoSurfaceEnabled({ ATLAS_ENV: 'prod', ATLAS_ENABLE_DEMO_MOCK: '1' })).toBe(true);
  });
});
