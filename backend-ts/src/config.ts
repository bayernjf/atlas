export type EnvProfile = 'dev' | 'test' | 'prod';
export type StorageBackend = 'memory' | 'pg';

export interface AppConfig {
  databaseUrl: string;
  apiToken: string;
  metricsToken: string;
  envProfile?: EnvProfile;
  storageBackend?: StorageBackend;
  maxBodyBytes?: number;
}

export function normalizePgUrl(raw: string): string {
  return raw.replace(/^postgresql\+psycopg:\/\//, 'postgresql://');
}

export function readEnvProfile(env: NodeJS.ProcessEnv = process.env): EnvProfile {
  const raw = (env.ATLAS_ENV ?? 'dev').trim().toLowerCase();
  if (raw !== 'dev' && raw !== 'test' && raw !== 'prod') {
    throw new Error(`ATLAS_ENV 非法值 ${JSON.stringify(raw)}，合法值 ['dev', 'test', 'prod']`);
  }
  return raw;
}

export function readStorageBackend(env: NodeJS.ProcessEnv = process.env): StorageBackend {
  const raw = (env.ATLAS_STORAGE_BACKEND ?? 'memory').trim().toLowerCase();
  if (raw !== 'memory' && raw !== 'pg') {
    throw new Error(`ATLAS_STORAGE_BACKEND 非法值 ${JSON.stringify(raw)}，合法值 ['memory', 'pg']`);
  }
  return raw;
}

export function readPositiveInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw === undefined || !raw.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return fallback;
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    databaseUrl: normalizePgUrl(
      env.ATLAS_TS_DATABASE_URL ?? env.DATABASE_URL ?? 'postgresql://loom:loom@localhost:8701/loom',
    ),
    apiToken: env.ATLAS_TS_API_TOKEN ?? '',
    metricsToken: env.ATLAS_METRICS_TOKEN ?? '',
    envProfile: readEnvProfile(env),
    storageBackend: readStorageBackend(env),
    maxBodyBytes: readPositiveInt('ATLAS_MAX_BODY_BYTES', 2 * 1024 * 1024, env),
  };
}
