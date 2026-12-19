export interface AppConfig {
  port: number;
  store: 'memory' | 'postgres';
  databaseUrl: string | null;
  quiet: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim() || null;
  const store = (env.STORE as AppConfig['store']) || (databaseUrl ? 'postgres' : 'memory');
  return {
    port: Number(env.PORT ?? 3000),
    store,
    databaseUrl,
    quiet: env.QUIET_LOGS === '1',
  };
}
