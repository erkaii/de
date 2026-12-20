import {
  ActionType,
  advance,
  applyAction,
  clone,
  createTable,
  HandRecord,
  project,
  RuleError,
  seatOf,
  setClock,
  setPaused,
  setSittingOut,
  sit,
  startHand,
  stand,
  TableView,
  TableConfig,
  TableState,
  topUp,
} from './engine/poker';
import { newId, newJoinCode } from './store/memory';
import { ConflictError, NotFoundError, StaleError, Store, TableSummary } from './store/types';

export interface Actor {
  playerId: string;
  name: string;
}

export interface GameResult {
  state: TableView;
  duplicate?: boolean;
}

export class NotSeatedError extends Error {
  code = 'not_seated';
  constructor() {
    super('you are not seated at this table, join it again first');
  }
}

const PROCESSED_LIMIT = 120;
const TRANSACT_RETRIES = 4;
/** 自动入座只考虑这三种固定桌型，从小到大；房主手动建桌可以到 12 */
const AUTO_JOIN_TIERS = [6, 9, 12];

/**
 * Every mutation is: load row -> advance the clock -> apply -> compare-and-set.
 * Nothing lives in process memory, because on a free tier the process is the one
 * thing you cannot count on surviving between two requests.
 */
export class GameService {
  constructor(private store: Store) {}

  async registerPlayer(name: string): Promise<{ playerId: string; token: string; name: string }> {
    const clean = name.trim().slice(0, 24);
    if (!clean) throw new RuleError('name is required');
    const identity = await this.store.createPlayer(clean);
    return { ...identity, name: clean };
  }

  async createTable(actor: Actor, overrides: Partial<TableConfig> = {}): Promise<{ tableId: string; joinCode: string }> {
    const table = createTable(newId(8), newJoinCode(), actor.playerId, Date.now(), overrides);
    sit(table, actor.playerId, actor.name);
    await this.store.createTable(table);
    return { tableId: table.id, joinCode: table.joinCode };
  }

  async joinByCode(code: string, actor: Actor, seatIndex?: number): Promise<GameResult> {
    const table = await this.store.findTableByCode(code);
    return this.transact(table.id, actor, (next) => sit(next, actor.playerId, actor.name, seatIndex));
  }

  async join(tableId: string, actor: Actor, seatIndex?: number): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => sit(next, actor.playerId, actor.name, seatIndex));
  }

  /**
   * 快速入座：先塞满最小的那种桌（6 人桌优先于 9 人桌），一张都放不下才新开一桌。
   * 逐张试而不是先算好再写，因为读到的座位数是别人的并发写之前的快照；
   * CAS 失败或桌满就换下一张，最坏情况是多试一次。
   */
  async autoJoin(actor: Actor): Promise<GameResult & { created: boolean }> {
    const summaries = await this.store.listTables();
    for (const seats of AUTO_JOIN_TIERS) {
      const candidates = summaries
        .filter((t) => t.seats === seats && t.players < seats)
        .sort((a, b) => b.players - a.players || b.updatedAt - a.updatedAt);
      for (const t of candidates) {
        try {
          return { ...(await this.join(t.id, actor)), created: false };
        } catch (err) {
          if (err instanceof RuleError || err instanceof StaleError || err instanceof NotFoundError || err instanceof ConflictError) continue;
          throw err;
        }
      }
    }
    const table = await this.createTable(actor, { maxSeats: AUTO_JOIN_TIERS[0] });
    return { state: await this.view(table.tableId, actor), created: true };
  }

  async leave(tableId: string, actor: Actor): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => stand(next, actor.playerId));
  }

  async sitOut(tableId: string, actor: Actor, value: boolean): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => setSittingOut(next, actor.playerId, value));
  }

  async refill(tableId: string, actor: Actor, amount: number): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => topUp(next, actor.playerId, amount));
  }

  /** 房主的暂停开关：拦住的只是"发下一手"，正在打的那手照常跑完 */
  async pause(tableId: string, actor: Actor, value: boolean): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => setPaused(next, actor.playerId, value));
  }

  /** 房主改时限：改的是 config，下一手才生效，本手的钟不动 */
  async clock(tableId: string, actor: Actor, seconds: number): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => setClock(next, actor.playerId, seconds));
  }

  /** the host starts the very first hand; autoDealNextHand covers everything after that */
  async start(tableId: string, actor: Actor): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => {
      if (actor.playerId !== next.hostPlayerId) throw new RuleError('only the host can start the table');
      if (next.paused) throw new RuleError('table is paused, resume it first');
      if (next.phase !== 'waiting') throw new RuleError(`table is ${next.phase}, not waiting`);
      const ready = next.seats.filter((x) => x.playerId !== null && x.stack > 0 && !x.sittingOut).length;
      if (ready < next.config.minSeatsToStart) {
        throw new RuleError(`needs ${next.config.minSeatsToStart} players with chips, only ${ready} ready`);
      }
      return startHand(next, Date.now());
    });
  }

  async act(tableId: string, actor: Actor, input: { type: ActionType; to?: number; actionId?: string }): Promise<GameResult> {
    const actionId = input.actionId ?? newId(12);
    let duplicate = false;
    const result = await this.transact(tableId, actor, (next) => {
      const seat = seatOf(next, actor.playerId);
      if (seat === null) throw new NotSeatedError();
      if (next.processed[actionId]) {
        duplicate = true;
        // a retry after a cold start must not act twice, and must not even write a row
        return null;
      }
      applyAction(next, { seat, type: input.type, to: input.to, at: Date.now() });
      remember(next, actionId);
      return next;
    });
    return { ...result, duplicate };
  }

  /**
   * Reads resolve the same clock as writes, but never fail on a race: if the row
   * moved underneath us, the writer already resolved it and we just read again.
   */
  async view(tableId: string, actor: Actor | null): Promise<TableView> {
    const stored = await this.store.loadTable(tableId);
    const resolved = advance(clone(stored), Date.now());
    if (!changed(stored, resolved)) return projectAs(stored, actor);

    resolved.version = stored.version + 1;
    try {
      await this.persist(resolved, stored.version);
    } catch (err) {
      if (!(err instanceof StaleError)) throw err;
      return projectAs(await this.store.loadTable(tableId), actor);
    }
    return projectAs(resolved, actor);
  }

  async viewByCode(code: string, actor: Actor | null): Promise<TableView> {
    const table = await this.store.findTableByCode(code);
    return this.view(table.id, actor);
  }

  async listTables(): Promise<TableSummary[]> {
    return this.store.listTables();
  }

  async history(tableId: string, limit: number, before: number | null): Promise<HandRecord[]> {
    await this.store.loadTable(tableId);
    return this.store.listHands(tableId, Math.min(Math.max(Math.trunc(limit) || 1, 1), 100), before);
  }

  async hand(tableId: string, handNo: number): Promise<HandRecord> {
    await this.store.loadTable(tableId);
    return this.store.getHand(tableId, handNo);
  }

  /** clear the felt and re-buy everyone, keep the seats: a host-side reset button */
  async reset(tableId: string, actor: Actor): Promise<GameResult> {
    return this.transact(tableId, actor, (next) => {
      if (actor.playerId !== next.hostPlayerId) throw new RuleError('only the host can reset the table');
      for (const seat of next.seats) {
        seat.hole = null;
        seat.wagered = 0;
        seat.committed = 0;
        seat.folded = false;
        seat.allIn = false;
        if (seat.playerId) seat.stack = next.config.startStack;
      }
      next.deck = [];
      next.board = [];
      next.pot = 0;
      next.phase = 'waiting';
      next.toAct = null;
      next.actionDeadline = null;
      next.nextHandAt = null;
      next.revealed = [];
      next.actions = [];
      next.results = [];
      return next;
    });
  }

  private async transact(
    tableId: string,
    actor: Actor | null,
    mutate: (table: TableState) => TableState | null,
  ): Promise<GameResult> {
    for (let attempt = 0; attempt < TRANSACT_RETRIES; attempt++) {
      const stored = await this.store.loadTable(tableId);
      const resolved = advance(clone(stored), Date.now());
      const next = mutate(resolved);
      // null means "this request changes nothing", so skip the write and the version bump
      if (!next) return { state: projectAs(resolved, actor) };
      next.version = stored.version + 1;
      try {
        await this.persist(next, stored.version);
      } catch (err) {
        if (err instanceof StaleError) continue;
        throw err;
      }
      return { state: projectAs(next, actor) };
    }
    throw new StaleError('table is busy, retry');
  }

  /** the hand record is inserted before the state row so a lost race duplicates nothing */
  private async persist(next: TableState, expectedVersion: number): Promise<void> {
    if (next.lastHand && next.lastArchivedHand !== next.lastHand.handNo) {
      await this.store.saveHand(next.lastHand);
      next.lastArchivedHand = next.lastHand.handNo;
    }
    await this.store.commitTable(next, expectedVersion);
  }
}

function remember(table: TableState, actionId: string): void {
  const keys = Object.keys(table.processed);
  if (keys.length >= PROCESSED_LIMIT) delete table.processed[keys[0]];
  table.processed[actionId] = true;
}

function projectAs(state: TableState, actor: Actor | null): TableView {
  return project(state, actor ? seatOf(state, actor.playerId) : null, Date.now());
}

function changed(a: TableState, b: TableState): boolean {
  return (
    a.phase !== b.phase ||
    a.toAct !== b.toAct ||
    a.actionDeadline !== b.actionDeadline ||
    a.nextHandAt !== b.nextHandAt ||
    a.handNo !== b.handNo ||
    a.logSeq !== b.logSeq
  );
}

export { RuleError };
