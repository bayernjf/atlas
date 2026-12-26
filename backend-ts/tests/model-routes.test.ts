import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { PgModelConfigStore } from '../src/llm/model_config.js';
import { PgUserStore } from '../src/iam/pg_accounts.js';
import { buildSecretProviderFromEnv } from '../src/security/secrets.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

const ENV_KEYS = [
  'ATLAS_ENV', 'ATLAS_ENABLE_DEMO_MOCK', 'ATLAS_STORAGE_BACKEND', 'ATLAS_MASTER_KEY',
  'ATLAS_MASTER_KEY_ID', 'MODEL_HUB_URL', 'MODEL_HUB_TOKEN', 'MODEL_HUB_DISABLED', 'LITELLM_MODEL',
] as const;

describe('model config routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_models_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  const originalEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    process.env.ATLAS_STORAGE_BACKEND = 'pg';
    process.env.ATLAS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64url');
    delete process.env.MODEL_HUB_URL;
    delete process.env.MODEL_HUB_TOKEN;
    delete process.env.MODEL_HUB_DISABLED;
    delete process.env.LITELLM_MODEL;
    delete process.env.ATLAS_ENV;
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    await new PgUserStore(pool).ensureSeeded();
    built = buildApp({ config: { databaseUrl: url.toString(), apiToken: '', metricsToken: '' }, pool });
  }, 120000);

  afterEach(() => {
    for (const key of ['ATLAS_ENV', 'ATLAS_ENABLE_DEMO_MOCK', 'MODEL_HUB_URL', 'MODEL_HUB_TOKEN', 'MODEL_HUB_DISABLED', 'LITELLM_MODEL']) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    if (built) await built.app.close();
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }, 60000);

  async function login(username: string, password: string): Promise<{ authorization: string }> {
    const response = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username, password },
    });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().token as string}` };
  }

  it('returns masked hub/builtin/byok overview and effective model with tenant isolation', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/models' })).statusCode).toBe(401);
    const viewer = await login('viewer-a', 'viewer123');
    const resp = await built.app.inject({ method: 'GET', url: '/api/models', headers: viewer });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual({
      hub: { configured: false, disabled: false, revision: null },
      builtin: null,
      builtinModels: [],
      byok: null,
      effective: {
        source: 'none', model: '', apiKey: '', baseUrl: null, enabled: false,
        mode: 'builtin', updatedBy: '', updatedAt: '',
      },
    });

    expect((await built.app.inject({ method: 'PUT', url: '/api/models/byok', headers: viewer, payload: { model: 'm' } })).statusCode).toBe(403);
    const operator = await login('operator-a', 'operator123');
    const put = await built.app.inject({
      method: 'PUT', url: '/api/models/byok', headers: operator,
      payload: { model: 'openai/byok-m', apiKey: 'sk-byok-1234', enabled: true },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      mode: 'byok', model: 'openai/byok-m', apiKey: '***1234', baseUrl: null,
      enabled: true, updatedBy: 'operator-a',
    });

    const row = await pool.query<{ config: string }>("SELECT config FROM model_config WHERE tenant_id = 't1'");
    const stored = JSON.parse(row.rows[0]!.config) as Record<string, unknown>;
    expect(String(stored.api_key_enc).startsWith('enc$v1$')).toBe(true);
    expect(row.rows[0]!.config).not.toContain('sk-byok-1234');

    const byok = await built.app.inject({ method: 'GET', url: '/api/models/byok', headers: viewer });
    expect(byok.json()).toMatchObject({ apiKey: '***1234', model: 'openai/byok-m' });

    const overview = await built.app.inject({ method: 'GET', url: '/api/models', headers: operator });
    expect(overview.json()).toMatchObject({
      builtin: null,
      builtinModels: [],
      byok: { apiKey: '***1234', model: 'openai/byok-m' },
      effective: { source: 'byok', model: 'openai/byok-m', apiKey: '', enabled: true, mode: 'byok' },
    });

    const adminB = await login('admin-b', 'admin123');
    expect((await built.app.inject({ method: 'GET', url: '/api/models/byok', headers: adminB })).json()).toEqual({ configured: false });

    // 空 apiKey 保留原信封；显式 enabled=false 后失效；空 model 且无现状 422
    const keep = await built.app.inject({
      method: 'PUT', url: '/api/models/byok', headers: operator,
      payload: { apiKey: '', enabled: false },
    });
    expect(keep.statusCode).toBe(200);
    expect(keep.json()).toMatchObject({ model: 'openai/byok-m', apiKey: '***1234', enabled: false });
    const disabledOverview = await built.app.inject({ method: 'GET', url: '/api/models', headers: operator });
    expect((disabledOverview.json() as { effective: { source: string } }).effective.source).toBe('none');

    const empty = await built.app.inject({
      method: 'PUT', url: '/api/models/byok', headers: adminB, payload: {},
    });
    expect(empty.statusCode).toBe(422);
    expect(empty.json()).toEqual({ detail: '模型名不能为空' });
  });

  it('reads hub projection from model_config and exposes only sanitized fields', async () => {
    const provider = buildSecretProviderFromEnv();
    const projection = {
      revision: 42,
      models: [
        {
          assignment_id: 'asn_1', alias: 'noul', role: 'primary', model: 'ark-code-latest',
          raw_model: 'ark-code-latest', api_key_enc: provider.encrypt('sk-plan'),
          base_url: 'http://hub-1', modalities: ['text'], is_default: true, provider: 'ark',
        },
        {
          assignment_id: 'asn_2', alias: 'score', role: 'secondary', model: 'openai/doubao',
          raw_model: 'doubao-raw', api_key_enc: provider.encrypt('sk-payg'),
          base_url: 'http://hub-2', modalities: ['text'], is_default: false, provider: 'openai',
        },
      ],
    };
    await pool.query(
      "INSERT INTO model_config (tenant_id, config, updated_at) VALUES ('__hub__', $1, $2) ON CONFLICT (tenant_id) DO UPDATE SET config = EXCLUDED.config",
      [JSON.stringify(projection), '2026-10-14T00:00:00+00:00'],
    );
    process.env.MODEL_HUB_URL = 'http://hub:8791';
    process.env.MODEL_HUB_TOKEN = 'tok_x';
    delete process.env.MODEL_HUB_DISABLED;
    const operator = await login('operator-a', 'operator123');
    const reenabled = await built.app.inject({
      method: 'PUT', url: '/api/models/byok', headers: operator, payload: { enabled: true },
    });
    expect(reenabled.json()).toMatchObject({ enabled: true, apiKey: '***1234' });
    const admin = await login('admin-a', 'admin123');

    const resp = await built.app.inject({ method: 'GET', url: '/api/models', headers: admin });
    expect(resp.statusCode).toBe(200);
    const body = resp.json() as {
      hub: { configured: boolean; disabled: boolean; revision: number };
      builtin: unknown; builtinModels: Array<Record<string, unknown>>;
      effective: Record<string, unknown>;
    };
    expect(body.hub).toEqual({ configured: true, disabled: false, revision: 42 });
    expect(body.builtin).toBeNull();
    expect(body.builtinModels.map((m) => m.assignmentId).sort()).toEqual(['asn_1', 'asn_2']);
    expect(body.builtinModels[0]).toEqual({
      assignmentId: 'asn_1', alias: 'noul', role: 'primary', model: 'ark-code-latest',
      rawModel: 'ark-code-latest', baseUrl: 'http://hub-1', provider: 'ark',
      modalities: ['text'], isDefault: true,
    });
    expect(JSON.stringify(body)).not.toContain('sk-plan');
    expect(JSON.stringify(body)).not.toContain('sk-payg');
    expect(JSON.stringify(body)).not.toContain('api_key_enc');
    // t1 的 BYOK 仍优先于 hub
    expect(body.effective).toMatchObject({ source: 'byok', model: 'openai/byok-m' });

    // t2 无 BYOK，走 hub default
    const adminB = await login('admin-b', 'admin123');
    const respB = await built.app.inject({ method: 'GET', url: '/api/models', headers: adminB });
    expect((respB.json() as { effective: Record<string, unknown> }).effective).toMatchObject({
      source: 'hub', model: 'ark-code-latest', apiKey: '', baseUrl: 'http://hub-1',
      enabled: true, mode: 'builtin',
    });

    process.env.MODEL_HUB_DISABLED = '1';
    const disabled = await built.app.inject({ method: 'GET', url: '/api/models', headers: adminB });
    expect((disabled.json() as { hub: unknown }).hub).toEqual({ configured: false, disabled: true, revision: 42 });
  });

  it('returns 410 for builtin writes and keeps env fallback for effective model', async () => {
    const admin = await login('admin-a', 'admin123');
    const resp = await built.app.inject({
      method: 'PUT', url: '/api/models/builtin', headers: admin,
      payload: { model: 'openai/m', enabled: true },
    });
    expect(resp.statusCode).toBe(410);
    expect(resp.json()).toEqual({
      detail: '内置模型已改由 model-hub 投影同步，不再支持手工写入；请在 hub 管理。',
    });
    const viewer = await login('viewer-a', 'viewer123');
    expect((await built.app.inject({
      method: 'PUT', url: '/api/models/builtin', headers: viewer, payload: { model: 'm' },
    })).statusCode).toBe(403);

    // 直接写入 builtin 与 env，验证优先级：builtin > env
    const store = new PgModelConfigStore(pool);
    await store.setBuiltin({
      mode: 'builtin', model: 'openai/builtin', api_key_enc: '', base_url: 'http://builtin',
      enabled: true, updated_by: 'seed', updated_at: '2026-10-14T00:00:00+00:00',
    });
    process.env.LITELLM_MODEL = 'openai/env';
    process.env.MODEL_HUB_DISABLED = '1';
    // t2 无 BYOK：builtin 生效
    const adminB = await login('admin-b', 'admin123');
    const withBuiltin = await built.app.inject({ method: 'GET', url: '/api/models', headers: adminB });
    expect((withBuiltin.json() as { builtin: unknown }).builtin).toMatchObject({
      mode: 'builtin', model: 'openai/builtin', apiKey: '',
    });
    expect((withBuiltin.json() as { effective: unknown }).effective).toMatchObject({
      source: 'builtin', model: 'openai/builtin', mode: 'builtin',
    });
    await store.deleteByok('t1');
    await pool.query("DELETE FROM model_config WHERE tenant_id = '__hub__'");
    await pool.query("DELETE FROM model_config WHERE tenant_id = '__builtin__'");
    const envOnly = await built.app.inject({ method: 'GET', url: '/api/models', headers: adminB });
    expect((envOnly.json() as { effective: unknown }).effective).toEqual({
      source: 'env', model: 'openai/env', apiKey: '', baseUrl: null, enabled: true,
      mode: 'builtin', updatedBy: '', updatedAt: '',
    });
  });

  it('enforces prod forced password rotation gate on model routes', async () => {
    process.env.ATLAS_ENV = 'prod';
    delete process.env.ATLAS_ENABLE_DEMO_MOCK;
    const prodLogin = await built.app.inject({
      method: 'POST', url: '/api/auth/login', payload: { username: 'viewer-a', password: 'viewer123' },
    });
    expect(prodLogin.json().mustChangePassword).toBe(true);
    const gated = await built.app.inject({
      method: 'GET', url: '/api/models',
      headers: { authorization: `Bearer ${prodLogin.json().token as string}` },
    });
    expect(gated.statusCode).toBe(403);
    expect(gated.json().detail.code).toBe('AUTH_PASSWORD_CHANGE_REQUIRED');
  });
});
