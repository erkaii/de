import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface AppConfig {
  port: number;
  store: 'memory' | 'postgres';
  databaseUrl: string | null;
  quiet: boolean;
}

/** 本地开发用：读 .env.local（`neon deploy` 写的就是这个）或 .env，已有的环境变量优先 */
function readEnvFile(cwd: string): Record<string, string> {
  for (const name of ['.env.local', '.env']) {
    const file = path.join(cwd, name);
    if (!existsSync(file)) continue;
    const out: Record<string, string> = {};
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq < 0 || line.trimStart().startsWith('#')) continue;
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    }
    return out;
  }
  return {};
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const merged: Record<string, string | undefined> = { ...readEnvFile(process.cwd()), ...env };
  const databaseUrl = merged.DATABASE_URL?.trim() || null;
  const store = (merged.STORE as AppConfig['store']) || (databaseUrl ? 'postgres' : 'memory');
  return {
    port: Number(merged.PORT ?? 3000),
    store,
    databaseUrl,
    quiet: merged.QUIET_LOGS === '1',
  };
}
