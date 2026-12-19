import postgres from 'postgres';
import { HandRecord, TableState } from '../engine/poker';
import { hashToken, newId, summarize } from './memory';
import { ConflictError, Identity, NotFoundError, StaleError, Store, TableSummary } from './types';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tables (
  id          TEXT PRIMARY KEY,
  version     BIGINT NOT NULL,
  state       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS codes (
  code     TEXT PRIMARY KEY,
  table_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS players (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash      TEXT PRIMARY KEY,
  player_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hands (
  table_id TEXT NOT NULL,
  hand_no  INT  NOT NULL,
  record   JSONB NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (table_id, hand_no)
);
`;

/**
 * This is what makes a free tier that kills containers survivable: the table is a
 * versioned row, and every write is compare-and-set. If two requests race, one
 * gets StaleError and replays against the fresh row instead of corrupting the hand.
 */
export class PostgresStore implements Store {
  private sql: postgres.Sql;

  constructor(url: string) {
    this.sql = postgres(url, {
      max: 1,
      idle_timeout: 20,
      connect_timeout: 10,
      // Neon's pooled endpoint rejects named prepared statements
      prepare: false,
    });
  }

  async init(): Promise<void> {
    await this.sql.unsafe(SCHEMA);
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 2 });
  }

  async createTable(state: TableState): Promise<void> {
    try {
      await this.sql`INSERT INTO tables (id, version, state) VALUES (${state.id}, ${state.version}, ${sqlJson(this.sql, state)})`;
      await this.sql`INSERT INTO codes (code, table_id) VALUES (${state.joinCode.toUpperCase()}, ${state.id})`;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ConflictError('table already exists');
      throw err;
    }
  }

  async loadTable(id: string): Promise<TableState> {
    const rows = await this.sql`SELECT state FROM tables WHERE id = ${id}`;
    if (!rows.length) throw new NotFoundError('no such table');
    return rows[0].state as TableState;
  }

  async commitTable(state: TableState, expectedVersion: number): Promise<void> {
    const rows = await this.sql`
      UPDATE tables
         SET version = ${state.version}, state = ${sqlJson(this.sql, state)}, updated_at = now()
       WHERE id = ${state.id} AND version = ${expectedVersion}
       RETURNING id`;
    if (!rows.length) throw new StaleError(`version moved: expected ${expectedVersion}`);
  }

  async findTableByCode(code: string): Promise<TableState> {
    const rows = await this.sql`
      SELECT t.state FROM codes c JOIN tables t ON t.id = c.table_id WHERE c.code = ${code.toUpperCase()}`;
    if (!rows.length) throw new NotFoundError('no table with that code');
    return rows[0].state as TableState;
  }

  async listTables(): Promise<TableSummary[]> {
    const rows = await this.sql`SELECT state FROM tables ORDER BY updated_at DESC LIMIT 50`;
    return rows.map((row) => summarize(row.state as TableState));
  }

  async createPlayer(name: string): Promise<{ playerId: string; token: string }> {
    const playerId = newId(12);
    const token = newId(24);
    await this.sql`INSERT INTO players (id, name) VALUES (${playerId}, ${name})`;
    await this.sql`INSERT INTO tokens (hash, player_id) VALUES (${hashToken(token)}, ${playerId})`;
    return { playerId, token };
  }

  async resolveToken(token: string): Promise<Identity> {
    const rows = await this.sql`
      SELECT p.id, p.name FROM tokens t JOIN players p ON p.id = t.player_id WHERE t.hash = ${hashToken(token)}`;
    if (!rows.length) throw new NotFoundError('bad token');
    return { playerId: rows[0].id, name: rows[0].name };
  }

  async renamePlayer(playerId: string, name: string): Promise<void> {
    const rows = await this.sql`UPDATE players SET name = ${name} WHERE id = ${playerId} RETURNING id`;
    if (!rows.length) throw new NotFoundError('no such player');
  }

  async saveHand(record: HandRecord): Promise<void> {
    await this.sql`
      INSERT INTO hands (table_id, hand_no, record)
      VALUES (${record.tableId}, ${record.handNo}, ${sqlJson(this.sql, record)})
      ON CONFLICT (table_id, hand_no) DO NOTHING`;
  }

  async listHands(tableId: string, limit: number, before: number | null): Promise<HandRecord[]> {
    const rows =
      before === null
        ? await this.sql`SELECT record FROM hands WHERE table_id = ${tableId} ORDER BY hand_no DESC LIMIT ${limit}`
        : await this.sql`SELECT record FROM hands WHERE table_id = ${tableId} AND hand_no < ${before} ORDER BY hand_no DESC LIMIT ${limit}`;
    return rows.map((row) => row.record as HandRecord);
  }

  async getHand(tableId: string, handNo: number): Promise<HandRecord> {
    const rows = await this.sql`SELECT record FROM hands WHERE table_id = ${tableId} AND hand_no = ${handNo}`;
    if (!rows.length) throw new NotFoundError('no such hand');
    return rows[0].record as HandRecord;
  }
}

function sqlJson(sql: postgres.Sql, value: unknown) {
  // prepare:false means postgres.js cannot infer the jsonb type, so cast inline
  return sql`${JSON.stringify(value)}::jsonb`;
}
