import { AppConfig } from '../config';
import { MemoryStore } from './memory';
import { PostgresStore } from './postgres';
import { Store } from './types';

export function createStore(config: AppConfig): Store {
  if (config.store === 'postgres') {
    if (!config.databaseUrl) throw new Error('STORE=postgres needs DATABASE_URL');
    return new PostgresStore(config.databaseUrl);
  }
  return new MemoryStore();
}

export * from './types';
