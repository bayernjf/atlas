import type { Pool } from 'pg';

import type { ModelConfig, ModelConfigStore } from './model_config.js';
import type { SecretProvider } from '../security/secrets.js';

export const HUB_TENANT_KEY = '__hub__';
export const DEFAULT_MODALITY = 'text';

export interface HubModelRecord {
  assignmentId: string;
  alias: string | null;
  role: string;
  model: string;
  rawModel: string;
  apiKeyEnc: string;
  baseUrl: string;
  modalities: string[];
  isDefault: boolean;
  provider: string;
}

export interface HubProjection {
  revision: number;
  models: HubModelRecord[];
}

export interface HubStatus {
  configured: boolean;
  disabled: boolean;
  revision: number | null;
}

let memoryProjection: HubProjection | null = null;

export function setHubProjection(projection: HubProjection | null): void {
  memoryProjection = projection;
}

export function resetHubProjection(): void {
  memoryProjection = null;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

export function isHubDisabled(): boolean {
  return ['1', 'true', 'yes'].includes(env('MODEL_HUB_DISABLED').toLowerCase());
}

export function hubSettings(): { hubUrl: string; token: string; cachePath: string } | null {
  if (isHubDisabled()) return null;
  const hubUrl = env('MODEL_HUB_URL');
  const token = env('MODEL_HUB_TOKEN');
  if (!hubUrl || !token) return null;
  return {
    hubUrl: hubUrl.replace(/\/+$/, ''),
    token,
    cachePath: env('MODEL_HUB_CACHE_PATH') || './data/model-hub-cache.json',
  };
}

export function isHubConfigured(): boolean {
  return hubSettings() !== null;
}

function parseProjection(raw: unknown): HubProjection {
  const obj = raw as { revision?: unknown; models?: unknown };
  const models = Array.isArray(obj.models) ? obj.models : [];
  return {
    revision: Number(obj.revision ?? 0),
    models: models.map((item) => {
      const m = item as Record<string, unknown>;
      return {
        assignmentId: String(m.assignment_id ?? ''),
        alias: typeof m.alias === 'string' ? m.alias : null,
        role: String(m.role ?? ''),
        model: String(m.model ?? ''),
        rawModel: String(m.raw_model ?? ''),
        apiKeyEnc: String(m.api_key_enc ?? ''),
        baseUrl: String(m.base_url ?? ''),
        modalities: Array.isArray(m.modalities) ? m.modalities.map(String) : [],
        isDefault: Boolean(m.is_default),
        provider: String(m.provider ?? ''),
      };
    }),
  };
}

export async function loadHubProjection(
  pool: Pool | null,
  storageBackend: 'memory' | 'pg',
): Promise<HubProjection | null> {
  if (memoryProjection !== null) return memoryProjection;
  if (storageBackend !== 'pg' || pool === null) return null;
  try {
    const result = await pool.query<{ config: string }>(
      'SELECT config FROM model_config WHERE tenant_id = $1',
      [HUB_TENANT_KEY],
    );
    if (!result.rows[0]) return null;
    return parseProjection(JSON.parse(result.rows[0].config));
  } catch {
    return null;
  }
}

export function hubStatus(projection: HubProjection | null): HubStatus {
  return {
    configured: isHubConfigured(),
    disabled: isHubDisabled(),
    revision: projection ? projection.revision : null,
  };
}

export function hubBuiltinModels(projection: HubProjection | null): Array<Record<string, unknown>> {
  if (!projection) return [];
  return projection.models.map((m) => ({
    assignmentId: m.assignmentId,
    alias: m.alias,
    role: m.role,
    model: m.model,
    rawModel: m.rawModel,
    baseUrl: m.baseUrl,
    provider: m.provider,
    modalities: m.modalities,
    isDefault: m.isDefault,
  }));
}

function resolveHubModel(projection: HubProjection | null, modality = DEFAULT_MODALITY, alias?: string | null): HubModelRecord | null {
  if (!projection) return null;
  const candidates = projection.models.filter((m) => m.modalities.includes(modality));
  let record: HubModelRecord | null = null;
  if (alias) record = candidates.find((m) => m.alias === alias) ?? null;
  if (!record) record = candidates.find((m) => m.isDefault) ?? null;
  if (!record) record = candidates[0] ?? null;
  if (!record || !record.apiKeyEnc) return null;
  return record;
}

export interface EffectiveModelSummary {
  source: 'none' | 'byok' | 'builtin' | 'hub' | 'env';
  model: string;
  apiKey: string;
  baseUrl: string | null;
  enabled: boolean;
  mode: 'builtin' | 'byok';
  updatedBy: string;
  updatedAt: string;
}

export async function effectiveModelSummary(
  store: ModelConfigStore,
  pool: Pool | null,
  storageBackend: 'memory' | 'pg',
  tenantId: string,
  provider: SecretProvider,
): Promise<EffectiveModelSummary> {
  const none: EffectiveModelSummary = {
    source: 'none', model: '', apiKey: '', baseUrl: null, enabled: false,
    mode: 'builtin', updatedBy: '', updatedAt: '',
  };
  const fromConfig = (cfg: ModelConfig, source: 'byok' | 'builtin'): EffectiveModelSummary => ({
    source,
    model: cfg.model,
    apiKey: '',
    baseUrl: cfg.base_url,
    enabled: true,
    mode: source,
    updatedBy: '',
    updatedAt: '',
  });

  const byok = await store.getByok(tenantId);
  if (byok && byok.enabled && byok.model.trim()) return fromConfig(byok, 'byok');
  const builtin = await store.getBuiltin();
  if (builtin && builtin.enabled && builtin.model.trim()) return fromConfig(builtin, 'builtin');

  const projection = await loadHubProjection(pool, storageBackend);
  const hubRecord = resolveHubModel(projection);
  if (hubRecord) {
    try {
      provider.decrypt(hubRecord.apiKeyEnc);
      return {
        source: 'hub',
        model: hubRecord.model,
        apiKey: '',
        baseUrl: hubRecord.baseUrl || null,
        enabled: true,
        mode: 'builtin',
        updatedBy: '',
        updatedAt: '',
      };
    } catch {
      // 解密失败回退 env
    }
  }

  const envModel = env('LITELLM_MODEL');
  if (envModel) {
    return {
      source: 'env', model: envModel, apiKey: '', baseUrl: null, enabled: true,
      mode: 'builtin', updatedBy: '', updatedAt: '',
    };
  }
  return none;
}
