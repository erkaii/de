import { HandRecord, TableState } from '../engine/poker';

export class NotFoundError extends Error {}
export class ConflictError extends Error {}
/** the row moved underneath us: another request committed first, caller should retry */
export class StaleError extends Error {}

export interface Identity {
  playerId: string;
  name: string;
}

export interface TableSummary {
  id: string;
  joinCode: string;
  name: string;
  phase: string;
  handNo: number;
  players: number;
  seats: number;
  paused: boolean;
  updatedAt: number;
}

export interface Store {
  init(): Promise<void>;
  close(): Promise<void>;

  createTable(state: TableState): Promise<void>;
  loadTable(id: string): Promise<TableState>;
  /** writes `state` only if the stored version is still `expectedVersion` */
  commitTable(state: TableState, expectedVersion: number): Promise<void>;
  findTableByCode(code: string): Promise<TableState>;
  listTables(): Promise<TableSummary[]>;

  createPlayer(name: string): Promise<{ playerId: string; token: string }>;
  resolveToken(token: string): Promise<Identity>;
  renamePlayer(playerId: string, name: string): Promise<void>;

  saveHand(record: HandRecord): Promise<void>;
  listHands(tableId: string, limit: number, before: number | null): Promise<HandRecord[]>;
  getHand(tableId: string, handNo: number): Promise<HandRecord>;
}
