import type { Pool } from 'pg';

import type { SecretProvider } from '../security/secrets.js';

export const BUILTIN_TENANT_KEY = '__builtin__';
export const HUB_TENANT_KEY = '__hub__';

export interface ModelConfig {
  mode: 'builtin' | 'byok';
  model: string;
  api_key_enc: string;
  base_url: string | null;
  enabled: boolean;
  updated_by: string;
  updated_at: string;
}

export interface ModelConfigStore {
  getBuiltin(): Promise<ModelConfig | null>;
  setBuiltin(cfg: ModelConfig): Promise<ModelConfig>;
  getByok(tenantId: string): Promise<ModelConfig | null>;
  setByok(tenantId: string, cfg: ModelConfig): Promise<ModelConfig>;
  deleteByok(tenantId: string): Promise<void>;
}

function clone(cfg: ModelConfig): ModelConfig {
  return { ...cfg };
}

export class InMemoryModelConfigStore implements ModelConfigStore {
  private readonly data = new Map<string, ModelConfig>();

  async getBuiltin(): Promise<ModelConfig | null> {
    const row = this.data.get(BUILTIN_TENANT_KEY);
    return row ? clone(row) : null;
  }

  async setBuiltin(cfg: ModelConfig): Promise<ModelConfig> {
    this.data.set(BUILTIN_TENANT_KEY, clone(cfg));
    return clone(cfg);
  }

  async getByok(tenantId: string): Promise<ModelConfig | null> {
    const row = this.data.get(tenantId);
    return row ? clone(row) : null;
  }

  async setByok(tenantId: string, cfg: ModelConfig): Promise<ModelConfig> {
    this.data.set(tenantId, clone(cfg));
    return clone(cfg);
  }

  async deleteByok(tenantId: string): Promise<void> {
    this.data.delete(tenantId);
  }
}

function parseConfig(raw: unknown): ModelConfig {
  const obj = raw as Record<string, unknown>;
  return {
    mode: obj.mode === 'byok' ? 'byok' : 'builtin',
    model: typeof obj.model === 'string' ? obj.model : '',
    api_key_enc: typeof obj.api_key_enc === 'string' ? obj.api_key_enc : '',
    base_url: typeof obj.base_url === 'string' ? obj.base_url : null,
    enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
    updated_by: typeof obj.updated_by === 'string' ? obj.updated_by : '',
    updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : '',
  };
}

export class PgModelConfigStore implements ModelConfigStore {
  constructor(private readonly pool: Pool) {}

  private async getRow(tenantId: string): Promise<ModelConfig | null> {
    const result = await this.pool.query<{ config: string }>(
      'SELECT config FROM model_config WHERE tenant_id = $1',
      [tenantId],
    );
    if (!result.rows[0]) return null;
    return parseConfig(JSON.parse(result.rows[0].config));
  }

  private async upsert(tenantId: string, cfg: ModelConfig): Promise<ModelConfig> {
    await this.pool.query(
      `INSERT INTO model_config (tenant_id, config, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET config = EXCLUDED.config, updated_at = EXCLUDED.updated_at`,
      [tenantId, JSON.stringify(cfg), cfg.updated_at],
    );
    return clone(cfg);
  }

  async getBuiltin(): Promise<ModelConfig | null> {
    return this.getRow(BUILTIN_TENANT_KEY);
  }

  async setBuiltin(cfg: ModelConfig): Promise<ModelConfig> {
    return this.upsert(BUILTIN_TENANT_KEY, cfg);
  }

  async getByok(tenantId: string): Promise<ModelConfig | null> {
    return this.getRow(tenantId);
  }

  async setByok(tenantId: string, cfg: ModelConfig): Promise<ModelConfig> {
    return this.upsert(tenantId, cfg);
  }

  async deleteByok(tenantId: string): Promise<void> {
    await this.pool.query('DELETE FROM model_config WHERE tenant_id = $1', [tenantId]);
  }
}

export function publicModelView(cfg: ModelConfig): Record<string, unknown> {
  const tail = cfg.api_key_enc ? cfg.api_key_enc.slice(-4) : '';
  return {
    mode: cfg.mode,
    model: cfg.model,
    apiKey: tail ? `***${tail}` : '',
    baseUrl: cfg.base_url,
    enabled: cfg.enabled,
    updatedBy: cfg.updated_by,
    updatedAt: cfg.updated_at,
  };
}

export function maskedModelView(cfg: ModelConfig, provider: SecretProvider): Record<string, unknown> {
  const view = publicModelView(cfg);
  if (cfg.api_key_enc) {
    try {
      const plain = provider.decrypt(cfg.api_key_enc);
      view.apiKey = plain ? `***${plain.slice(-4)}` : '';
    } catch {
      view.apiKey = '***';
    }
  }
  return view;
}

export function modelIsoNow(): string {
  const iso = new Date().toISOString();
  return `${iso.slice(0, -1)}000+00:00`;
}

export function buildModelConfig(
  mode: 'builtin' | 'byok',
  raw: {
    model?: string | null | undefined;
    apiKey?: string | null | undefined;
    baseUrl?: string | null | undefined;
    enabled?: boolean | null | undefined;
  },
  existing: ModelConfig | null,
  updatedBy: string,
  provider: SecretProvider,
): ModelConfig {
  const model = (raw.model ?? '').trim() || (existing?.model ?? '');
  if (!model) throw new Error('MODEL_REQUIRED');
  let apiKeyEnc = existing?.api_key_enc ?? '';
  if (raw.apiKey !== undefined && raw.apiKey !== null && raw.apiKey.trim()) {
    apiKeyEnc = provider.encrypt(raw.apiKey.trim());
  }
  return {
    mode,
    model,
    api_key_enc: apiKeyEnc,
    base_url: (raw.baseUrl ?? '').trim() || (existing?.base_url ?? null),
    enabled: raw.enabled ?? (existing ? existing.enabled : true),
    updated_by: updatedBy,
    updated_at: modelIsoNow(),
  };
}
