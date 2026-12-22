export interface AppConfig {
  databaseUrl: string;
  apiToken: string;
  metricsToken: string;
}

export function normalizePgUrl(raw: string): string {
  return raw.replace(/^postgresql\+psycopg:\/\//, 'postgresql://');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    databaseUrl: normalizePgUrl(
      env.ATLAS_TS_DATABASE_URL ?? env.DATABASE_URL ?? 'postgresql://loom:loom@localhost:8701/loom',
    ),
    apiToken: env.ATLAS_TS_API_TOKEN ?? '',
    metricsToken: env.ATLAS_METRICS_TOKEN ?? '',
  };
}
