import { randomBytes, createHash } from 'node:crypto';
import { clone, HandRecord, TableState } from '../engine/poker';
import { ConflictError, Identity, NotFoundError, StaleError, Store, TableSummary } from './types';

export function newId(bytes = 9): string {
  return randomBytes(bytes).toString('base64url').slice(0, Math.round(bytes * 1.3));
}

export function newJoinCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Process-local store. Good for `npm run dev` and tests, useless in production:
 * everything is gone when the container is replaced.
 */
export class MemoryStore implements Store {
  private tables = new Map<string, TableState>();
  private codes = new Map<string, string>();
  private players = new Map<string, { playerId: string; name: string }>();
  private tokens = new Map<string, string>();
  private hands = new Map<string, HandRecord[]>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async createTable(state: TableState): Promise<void> {
    if (this.tables.has(state.id)) throw new ConflictError('table already exists');
    this.tables.set(state.id, clone(state));
    this.codes.set(state.joinCode.toUpperCase(), state.id);
  }

  async loadTable(id: string): Promise<TableState> {
    const found = this.tables.get(id);
    if (!found) throw new NotFoundError('no such table');
    return clone(found);
  }

  async commitTable(state: TableState, expectedVersion: number): Promise<void> {
    const current = this.tables.get(state.id);
    if (!current) throw new NotFoundError('no such table');
    if (current.version !== expectedVersion) throw new StaleError(`version moved: ${current.version} != ${expectedVersion}`);
    this.tables.set(state.id, clone(state));
  }

  async findTableByCode(code: string): Promise<TableState> {
    const id = this.codes.get(code.toUpperCase());
    if (!id) throw new NotFoundError('no table with that code');
    return this.loadTable(id);
  }

  async listTables(): Promise<TableSummary[]> {
    return [...this.tables.values()].map(summarize);
  }

  async createPlayer(name: string): Promise<{ playerId: string; token: string }> {
    const playerId = newId(12);
    const token = randomBytes(24).toString('base64url');
    this.players.set(playerId, { playerId, name });
    this.tokens.set(hashToken(token), playerId);
    return { playerId, token };
  }

  async resolveToken(token: string): Promise<Identity> {
    const playerId = this.tokens.get(hashToken(token));
    const identity = playerId ? this.players.get(playerId) : undefined;
    if (!identity) throw new NotFoundError('bad token');
    return { ...identity };
  }

  async renamePlayer(playerId: string, name: string): Promise<void> {
    const player = this.players.get(playerId);
    if (!player) throw new NotFoundError('no such player');
    player.name = name;
  }

  async saveHand(record: HandRecord): Promise<void> {
    const list = this.hands.get(record.tableId) ?? [];
    list.push(record);
    list.sort((a, b) => a.handNo - b.handNo);
    this.hands.set(record.tableId, list.slice(-500));
  }

  async listHands(tableId: string, limit: number, before: number | null): Promise<HandRecord[]> {
    const list = this.hands.get(tableId) ?? [];
    const upto = before === null ? list.length : list.findIndex((h) => h.handNo >= before);
    return list.slice(0, upto === -1 ? list.length : upto).slice(-limit).reverse();
  }

  async getHand(tableId: string, handNo: number): Promise<HandRecord> {
    const found = (this.hands.get(tableId) ?? []).find((h) => h.handNo === handNo);
    if (!found) throw new NotFoundError('no such hand');
    return found;
  }
}

export function summarize(state: TableState): TableSummary {
  return {
    id: state.id,
    joinCode: state.joinCode,
    name: state.config.name,
    phase: state.phase,
    handNo: state.handNo,
    players: state.seats.filter((x) => x.playerId).length,
    seats: state.config.maxSeats,
    paused: state.paused === true,
    updatedAt: state.updatedAt,
  };
}
