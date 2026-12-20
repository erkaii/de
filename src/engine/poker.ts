import { Card, makeDeck, randomSeed, seededRng, shuffle } from './cards';
import { evaluate, HandScore } from './eval';

export type Street = 'preflop' | 'flop' | 'turn' | 'river';
export type Phase = 'waiting' | 'betting' | 'hand_complete';
export type ActionType = 'fold' | 'check' | 'call' | 'raise' | 'all_in';
export type LogType = ActionType | 'ante' | 'blind' | 'uncalled';

export class RuleError extends Error {}

export interface TableConfig {
  name: string;
  maxSeats: number;
  smallBlind: number;
  bigBlind: number;
  ante: number;
  startStack: number;
  actionSeconds: number;
  betweenHandSeconds: number;
  autoDealNextHand: boolean;
  minSeatsToStart: number;
}

export interface Seat {
  index: number;
  playerId: string | null;
  name: string | null;
  stack: number;
  hole: Card[] | null;
  /** chips on the felt for the current betting round, counts toward currentBet */
  wagered: number;
  /** chips put in this hand, antes included — the only source of truth for pots */
  committed: number;
  folded: boolean;
  allIn: boolean;
  sittingOut: boolean;
  isHost: boolean;
}

export interface ActionLog {
  seq: number;
  at: number;
  seat: number;
  type: LogType;
  amount: number;
  to: number;
  street: Street;
  board: Card[];
  allIn?: true;
  timeout?: true;
}

export interface PotResult {
  amount: number;
  winners: number[];
  each: number;
  oddChipTo: number | null;
}

export interface HandResult {
  seat: number;
  name: string | null;
  won: number;
  committed: number;
  hole: Card[] | null;
  showdown: boolean;
  score: HandScore | null;
}

export interface LegalAction {
  type: ActionType;
  callAmount?: number;
  /** raise bounds are the seat's total wagered-this-street */
  min?: number;
  max?: number;
}

export interface TableState {
  id: string;
  joinCode: string;
  hostPlayerId: string;
  config: TableConfig;
  version: number;
  createdAt: number;
  updatedAt: number;

  phase: Phase;
  seats: Seat[];
  button: number;
  handNo: number;
  seed: string | null;
  deck: Card[];
  board: Card[];
  pot: number;
  street: Street;
  currentBet: number;
  minRaise: number;
  toAct: number | null;
  acted: number[];
  lastAggressor: number | null;
  actionDeadline: number | null;
  /** 这一手用的行动时限，开局时从 config 抄一份：房主中途改时限，正在打的这手不受影响 */
  handActionSeconds: number;
  nextHandAt: number | null;
  /** host-held brake: blocks dealing the next hand, never rewinds the current one */
  paused: boolean;
  /** blinds of the hand in progress (or the last one shown), so the UI can put a chip on them */
  sb: number | null;
  bb: number | null;
  revealed: number[];
  actions: ActionLog[];
  results: HandResult[];
  /** snapshot of the most recently finished hand, survives the next shuffle */
  lastHand: HandRecord | null;
  /** which handNo the store already has, so archiving is idempotent */
  lastArchivedHand: number;
  processed: Record<string, true>;
  logSeq: number;
}

const STREETS: Street[] = ['preflop', 'flop', 'turn', 'river'];

/** 时限是选项制，不是随便填秒数：0 = 无限（不给钟，等人自己走） */
export const CLOCK_OPTIONS = [0, 30, 60, 90, 120, 180];

export function defaultConfig(overrides: Partial<TableConfig> = {}): TableConfig {
  return {
    name: 'Home Game',
    maxSeats: 6,
    smallBlind: 10,
    bigBlind: 20,
    ante: 0,
    startStack: 1000,
    actionSeconds: 0,
    betweenHandSeconds: 8,
    autoDealNextHand: true,
    minSeatsToStart: 2,
    ...overrides,
  };
}

function emptySeat(index: number): Seat {
  return {
    index,
    playerId: null,
    name: null,
    stack: 0,
    hole: null,
    wagered: 0,
    committed: 0,
    folded: false,
    allIn: false,
    sittingOut: false,
    isHost: false,
  };
}

export function createTable(
  id: string,
  joinCode: string,
  hostPlayerId: string,
  now: number,
  overrides: Partial<TableConfig> = {},
): TableState {
  const config = defaultConfig(overrides);
  return {
    id,
    joinCode,
    hostPlayerId,
    config,
    version: 0,
    createdAt: now,
    updatedAt: now,
    phase: 'waiting',
    seats: Array.from({ length: config.maxSeats }, (_, index) => emptySeat(index)),
    button: -1,
    handNo: 0,
    seed: null,
    deck: [],
    board: [],
    pot: 0,
    street: 'preflop',
    currentBet: 0,
    minRaise: config.bigBlind,
    toAct: null,
    acted: [],
    lastAggressor: null,
    actionDeadline: null,
    handActionSeconds: config.actionSeconds,
    nextHandAt: null,
    paused: false,
    sb: null,
    bb: null,
    revealed: [],
    actions: [],
    results: [],
    lastHand: null,
    lastArchivedHand: 0,
    processed: {},
    logSeq: 0,
  };
}

export function clone(state: TableState): TableState {
  return structuredClone(state);
}

/** seats that can still be dealt a hand */
function dealt(s: TableState): Seat[] {
  return s.seats.filter((x) => x.playerId && x.stack > 0 && !x.sittingOut);
}

/** still in the hand, chips in play */
function live(s: TableState): Seat[] {
  return s.seats.filter((x) => x.playerId && !x.folded && !x.sittingOut);
}

/** still able to act: in the hand, not all-in, still has chips */
function eligible(s: TableState): Seat[] {
  return live(s).filter((x) => !x.allIn && x.stack > 0);
}

function clockwise(s: TableState, from: number, accept: (seat: Seat) => boolean): number | null {
  const n = s.seats.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step) % n;
    if (accept(s.seats[i])) return i;
  }
  return null;
}

function seatedWithChips(s: TableState): (seat: Seat) => boolean {
  return (seat) => seat.playerId !== null && seat.stack > 0 && !seat.sittingOut;
}

function canActHere(s: TableState): (seat: Seat) => boolean {
  return (seat) => seat.playerId !== null && !seat.folded && !seat.allIn && seat.stack > 0 && !seat.sittingOut;
}

function refreshPot(s: TableState): void {
  // everything committed this hand is in the middle; it returns to a stack only at payout
  s.pot = s.seats.reduce((sum, x) => sum + x.committed, 0);
}

function record(s: TableState, entry: Omit<ActionLog, 'seq' | 'board'> & { board?: Card[] }): void {
  s.logSeq += 1;
  s.actions.push({ seq: s.logSeq, board: s.board.slice(), ...entry });
}

/** move chips from the seat onto the felt (or straight into the pot for antes) */
function pay(s: TableState, seat: Seat, amount: number, toFelt: boolean): number {
  const paid = Math.min(amount, seat.stack);
  seat.stack -= paid;
  seat.committed += paid;
  if (toFelt) seat.wagered += paid;
  if (seat.stack === 0) seat.allIn = true;
  return paid;
}

/**
 * 给下一个人上钟。时限读的是这一手开局时抄下来的那份，所以房主中途改设置
 * 只会影响下一手；0（或旧数据里的 undefined 回退成 0）表示无限，直接不上钟。
 */
function armClock(s: TableState, at: number): void {
  const seconds = s.handActionSeconds ?? s.config.actionSeconds;
  s.actionDeadline = seconds > 0 ? at + seconds * 1000 : null;
}

export function startHand(s: TableState, now: number, seed?: string): TableState {
  s.handActionSeconds = s.config.actionSeconds;
  const players = dealt(s);
  if (players.length < s.config.minSeatsToStart) {
    s.phase = 'waiting';
    s.toAct = null;
    s.actionDeadline = null;
    s.nextHandAt = null;
    refreshPot(s);
    return s;
  }

  s.handNo += 1;
  s.seed = seed ?? randomSeed();
  s.deck = shuffle(makeDeck(), seededRng(s.seed));
  s.board = [];
  s.street = 'preflop';
  s.actions = [];
  s.results = [];
  s.revealed = [];
  s.acted = [];
  s.lastAggressor = null;

  const nextButton = clockwise(s, s.button, seatedWithChips(s));
  s.button = nextButton ?? s.button;

  for (const seat of s.seats) {
    seat.hole = null;
    seat.wagered = 0;
    seat.committed = 0;
    seat.folded = seat.sittingOut || !seat.playerId || seat.stack <= 0;
    seat.allIn = seat.playerId !== null && seat.stack === 0;
  }

  if (s.config.ante > 0) {
    for (const seat of players) {
      const paid = pay(s, seat, s.config.ante, false);
      record(s, { at: now, seat: seat.index, type: 'ante', amount: paid, to: 0, street: 'preflop' });
    }
  }

  // heads-up: the button posts the small blind and acts first preflop
  const twoHanded = players.length === 2;
  const sbIndex = twoHanded ? s.button : clockwise(s, s.button, seatedWithChips(s))!;
  const bbIndex = clockwise(s, sbIndex, seatedWithChips(s))!;
  const sb = s.seats[sbIndex];
  const bb = s.seats[bbIndex];
  s.sb = sb.index;
  s.bb = bb.index;

  const sbPaid = pay(s, sb, s.config.smallBlind, true);
  record(s, { at: now, seat: sb.index, type: 'blind', amount: sbPaid, to: sb.wagered, street: 'preflop' });
  const bbPaid = pay(s, bb, s.config.bigBlind, true);
  record(s, { at: now, seat: bb.index, type: 'blind', amount: bbPaid, to: bb.wagered, street: 'preflop' });

  for (const seat of players) seat.hole = [s.deck.pop()!, s.deck.pop()!];

  s.currentBet = Math.max(...s.seats.map((x) => x.wagered));
  s.minRaise = s.config.bigBlind;
  s.lastAggressor = bb.index;
  s.toAct = clockwise(s, bb.index, canActHere(s));
  s.phase = 'betting';
  armClock(s, now);
  s.nextHandAt = null;
  refreshPot(s);
  return s;
}

export function legalActions(s: TableState, seatIndex: number): LegalAction[] {
  if (s.phase !== 'betting' || s.toAct !== seatIndex) return [];
  const seat = s.seats[seatIndex];
  if (!seat?.playerId) return [];

  const out: LegalAction[] = [{ type: 'fold' }];
  const toCall = Math.min(s.currentBet - seat.wagered, seat.stack);
  if (toCall <= 0) out.push({ type: 'check' });
  else out.push({ type: 'call', callAmount: toCall });

  const maxTo = seat.wagered + seat.stack;
  if (maxTo > s.currentBet) {
    out.push({ type: 'raise', min: Math.min(s.currentBet + s.minRaise, maxTo), max: maxTo });
  }
  if (seat.stack > 0) out.push({ type: 'all_in' });
  return out;
}

function roundComplete(s: TableState): boolean {
  if (live(s).length < 2) return true;
  return eligible(s).every((x) => x.wagered === s.currentBet && s.acted.includes(x.index));
}

/**
 * Move to the next street. Wagers are not "collected" anywhere: pot is derived
 * from what each seat committed, so clearing `wagered` is enough.
 */
function nextStreet(s: TableState, now: number): void {
  refundUncalled(s, now);
  for (const seat of s.seats) seat.wagered = 0;
  s.acted = [];
  s.lastAggressor = null;
  s.currentBet = 0;
  s.minRaise = s.config.bigBlind;

  const next = STREETS[STREETS.indexOf(s.street) + 1];
  if (!next) {
    settleShowdown(s, now);
    return;
  }
  s.street = next;
  s.board = s.board.concat(s.deck.splice(0, next === 'flop' ? 3 : 1));
  refreshPot(s);

  if (live(s).length < 2) {
    awardByFold(s, now);
    return;
  }
  if (eligible(s).length === 0) {
    nextStreet(s, now); // everyone is in already, just run the board out
    return;
  }
  s.toAct = clockwise(s, s.button, canActHere(s));
  armClock(s, now);
}

/** chips no live opponent covered go back to the bettor before the next card */
function refundUncalled(s: TableState, now: number): void {
  const inPlay = live(s);
  if (inPlay.length < 2) return;
  const wagers = inPlay.map((x) => x.wagered).sort((a, b) => b - a);
  const cover = wagers[1];
  for (const seat of inPlay) {
    const excess = seat.wagered - cover;
    if (excess <= 0) continue;
    seat.wagered -= excess;
    seat.stack += excess;
    seat.committed -= excess;
    if (seat.stack > 0) seat.allIn = false;
    record(s, { at: now, seat: seat.index, type: 'uncalled', amount: excess, to: seat.wagered, street: s.street });
  }
  refreshPot(s);
}

function buildPots(s: TableState): { amount: number; contenders: Seat[]; funders: Seat[] }[] {
  const contributors = s.seats.filter((x) => x.committed > 0);
  const levels = [...new Set(contributors.map((x) => x.committed))].sort((a, b) => a - b);
  const pots: { amount: number; contenders: Seat[]; funders: Seat[] }[] = [];
  let prev = 0;
  for (const level of levels) {
    const band = level - prev;
    const amount = contributors.reduce((sum, x) => sum + Math.min(band, Math.max(0, x.committed - prev)), 0);
    const atLevel = contributors.filter((x) => x.committed >= level).sort((a, b) => b.committed - a.committed);
    const contenders = atLevel.filter((x) => !x.folded);
    const funders = contributors
      .filter((x) => Math.max(0, x.committed - prev) > 0)
      .sort((a, b) => b.committed - a.committed);
    if (amount > 0) pots.push({ amount, contenders, funders });
    prev = level;
  }
  return pots;
}

function firstLeftOfButton(s: TableState, candidates: number[]): number {
  const found = clockwise(s, s.button, (seat) => candidates.includes(seat.index));
  return found ?? candidates[0];
}

function split(s: TableState, amount: number, winners: number[]): PotResult {
  const each = Math.floor(amount / winners.length);
  const oddSeat = amount - each * winners.length > 0 ? firstLeftOfButton(s, winners) : null;
  for (const seat of winners) s.seats[seat].stack += each + (seat === oddSeat ? amount - each * winners.length : 0);
  return { amount, winners, each, oddChipTo: oddSeat };
}

function settleShowdown(s: TableState, now: number): void {
  const scores = new Map<number, HandScore>();
  for (const seat of s.seats) {
    if (seat.hole && !seat.folded) scores.set(seat.index, evaluate([...seat.hole, ...s.board]));
  }
  s.revealed = [...scores.keys()];

  const payouts: PotResult[] = [];
  for (const pot of buildPots(s)) {
    let best: HandScore | null = null;
    let winners: number[] = [];
    for (const seat of pot.contenders) {
      const score = scores.get(seat.index);
      if (!score) continue;
      if (!best || score.value > best.value) {
        best = score;
        winners = [seat.index];
      } else if (score.value === best.value) {
        winners.push(seat.index);
      }
    }
    // unreachable once uncalled bets are refunded, but chips must never evaporate
    if (winners.length === 0) winners = pot.funders.length ? [pot.funders[0].index] : [];
    if (winners.length > 0) payouts.push(split(s, pot.amount, winners));
  }
  finishHand(s, now, payouts, true);
}

function awardByFold(s: TableState, now: number): void {
  const winner = live(s)[0];
  if (!winner) return;
  // `wagered` chips are already counted inside `committed`, so the hand total is
  // simply everything committed to the pot
  const total = s.seats.reduce((sum, x) => sum + x.committed, 0);
  finishHand(s, now, [split(s, total, [winner.index])], false);
}

function finishHand(s: TableState, now: number, payouts: PotResult[], showdown: boolean): void {
  const wonBySeat = new Map<number, number>();
  for (const p of payouts) {
    for (const seat of p.winners) {
      wonBySeat.set(seat, (wonBySeat.get(seat) ?? 0) + p.each + (p.oddChipTo === seat ? p.amount - p.each * p.winners.length : 0));
    }
  }

  s.results = s.seats
    .filter((x) => x.playerId && x.committed > 0)
    .map((x) => ({
      seat: x.index,
      name: x.name,
      won: wonBySeat.get(x.index) ?? 0,
      committed: x.committed,
      hole: x.hole,
      showdown,
      score: showdown && !x.folded && x.hole ? evaluate([...x.hole, ...s.board]) : null,
    }));

  s.lastHand = handRecord(s, now);
  for (const seat of s.seats) {
    seat.wagered = 0;
    seat.committed = 0;
  }
  s.pot = 0;
  s.phase = 'hand_complete';
  s.toAct = null;
  s.actionDeadline = null;
  s.nextHandAt = s.config.autoDealNextHand ? now + s.config.betweenHandSeconds * 1000 : null;
  s.updatedAt = now;
}

export interface ActionRequest {
  seat: number;
  type: ActionType;
  /** total this seat wants on the felt, only meaningful for `raise` */
  to?: number;
  at: number;
  timeout?: boolean;
}

export function applyAction(s: TableState, req: ActionRequest): TableState {
  if (s.phase !== 'betting') throw new RuleError(`no betting round in progress (phase: ${s.phase})`);
  if (s.toAct !== req.seat) throw new RuleError(`not seat ${req.seat}'s turn`);
  const seat = s.seats[req.seat];
  if (!seat?.playerId) throw new RuleError('seat is empty');
  if (seat.hole === null) throw new RuleError('you were not dealt into this hand');

  const legal = legalActions(s, req.seat);
  if (!legal.some((a) => a.type === req.type)) throw new RuleError(`${req.type} is not legal right now`);

  let amount = 0;
  let type: LogType = req.type;

  if (req.type === 'fold') {
    seat.folded = true;
  } else if (req.type === 'check') {
    amount = 0;
  } else if (req.type === 'call') {
    amount = Math.min(s.currentBet - seat.wagered, seat.stack);
  } else if (req.type === 'all_in') {
    // shoving is legal whether or not it covers the bet: short of it, it is a call
    amount = seat.stack;
  } else {
    const maxTo = seat.wagered + seat.stack;
    const requested = req.to;
    if (requested === undefined || !Number.isFinite(requested)) throw new RuleError('raise needs a numeric `to`');
    if (requested <= s.currentBet) throw new RuleError(`raise must be above the current bet of ${s.currentBet}`);
    if (requested > maxTo) throw new RuleError(`cannot raise to ${requested}, seat covers ${maxTo}`);
    const minTo = s.currentBet + s.minRaise;
    if (requested < minTo && requested < maxTo) throw new RuleError(`minimum raise is to ${minTo}`);
    amount = requested - seat.wagered;
  }

  seat.stack -= amount;
  seat.wagered += amount;
  seat.committed += amount;
  if (seat.stack === 0) seat.allIn = true;

  if (seat.wagered > s.currentBet) {
    const fullRaise = seat.wagered - s.currentBet >= s.minRaise;
    if (fullRaise) {
      // a real raise: everyone else has to answer it
      s.minRaise = seat.wagered - s.currentBet;
      s.acted = [seat.index];
      s.lastAggressor = seat.index;
    } else if (!s.acted.includes(seat.index)) {
      // short all-in: it is a new bet level but does not reopen the action
      s.acted.push(seat.index);
    }
    s.currentBet = seat.wagered;
  } else if (!s.acted.includes(seat.index)) {
    s.acted.push(seat.index);
  }

  record(s, {
    at: req.at,
    seat: seat.index,
    type,
    amount,
    to: seat.wagered,
    street: s.street,
    allIn: seat.allIn ? true : undefined,
    timeout: req.timeout ? true : undefined,
  });
  refreshPot(s);

  if (live(s).length < 2) {
    awardByFold(s, req.at);
    return s;
  }
  if (roundComplete(s)) {
    nextStreet(s, req.at);
    return s;
  }
  const next = clockwise(s, seat.index, canActHere(s));
  if (next === null) {
    nextStreet(s, req.at);
    return s;
  }
  s.toAct = next;
  armClock(s, req.at);
  s.updatedAt = req.at;
  return s;
}

/**
 * Resolve everything time alone decides: expired action clocks and the scheduled
 * start of the next hand. Called on every read and every write, which is what lets
 * a game survive its host process being killed between requests.
 */
export function advance(s: TableState, now: number): TableState {
  for (let guard = 0; guard < 128; guard++) {
    if (s.phase === 'betting' && s.actionDeadline !== null && s.toAct !== null && now >= s.actionDeadline) {
      const seat = s.seats[s.toAct];
      applyAction(s, { seat: seat.index, type: s.currentBet <= seat.wagered ? 'check' : 'fold', at: now, timeout: true });
      continue;
    }
    if (s.phase === 'hand_complete' && !s.paused && s.config.autoDealNextHand && s.nextHandAt !== null && now >= s.nextHandAt) {
      startHand(s, now);
      continue;
    }
    break;
  }
  s.updatedAt = now;
  return s;
}

export function sit(s: TableState, playerId: string, name: string, seatIndex?: number, rng: () => number = Math.random): TableState {
  const existing = s.seats.find((x) => x.playerId === playerId);
  if (existing) {
    existing.name = name;
    return s;
  }
  const free = s.seats.filter((x) => !x.playerId);
  if (!free.length) throw new RuleError('table is full');
  // 随机入座：顺序占位会让先来的永远坐 0/1/2，一圈人里"谁在按钮位"变得可预测。
  const target = seatIndex === undefined ? free[Math.floor(rng() * free.length)] : s.seats[seatIndex];
  if (!target) throw new RuleError('no such seat');
  if (target.playerId) throw new RuleError('seat is taken');
  target.playerId = playerId;
  target.name = name;
  target.stack = s.config.startStack;
  target.isHost = playerId === s.hostPlayerId;
  // someone who sits down mid-hand waits for the next one instead of acting on cards they never got
  target.folded = s.phase === 'betting';
  if (s.button === -1) s.button = target.index;
  return s;
}

export function stand(s: TableState, playerId: string): TableState {
  const seat = s.seats.find((x) => x.playerId === playerId);
  if (!seat) throw new RuleError('not seated at this table');
  if (s.phase === 'betting' && !seat.folded && !seat.allIn) throw new RuleError('fold or wait for the hand to end first');
  const index = seat.index;
  const wasButton = s.button === index;
  Object.assign(seat, emptySeat(index));
  if (wasButton) s.button = clockwise(s, index, seatedWithChips(s)) ?? s.button;
  return s;
}

/** 房主暂停：只拦"发下一手"，正在打的那手照旧走完，行动钟不倒退也不冻结。 */
export function setPaused(s: TableState, playerId: string, value: boolean): TableState {
  if (playerId !== s.hostPlayerId) throw new RuleError('only the host can pause the table');
  s.paused = value;
  return s;
}

/**
 * 房主改行动时限：只改"下一手起用哪份钟"，正在打的这手按开局时抄下的那份走完。
 * 时限是选项制，随便填秒数会被拒。
 */
export function setClock(s: TableState, playerId: string, seconds: number): TableState {
  if (playerId !== s.hostPlayerId) throw new RuleError('only the host can change the clock');
  if (!CLOCK_OPTIONS.includes(seconds)) {
    throw new RuleError(`clock must be one of ${CLOCK_OPTIONS.map((x) => (x === 0 ? 'unlimited' : `${x}s`)).join('/')}`);
  }
  s.config.actionSeconds = seconds;
  return s;
}

export function setSittingOut(s: TableState, playerId: string, value: boolean): TableState {
  const seat = s.seats.find((x) => x.playerId === playerId);
  if (!seat) throw new RuleError('not seated at this table');
  if (value && s.toAct === seat.index && s.phase === 'betting' && !seat.allIn) {
    throw new RuleError('you are to act, fold or check first');
  }
  seat.sittingOut = value;
  return s;
}

export function topUp(s: TableState, playerId: string, amount: number): TableState {
  const seat = s.seats.find((x) => x.playerId === playerId);
  if (!seat) throw new RuleError('not seated at this table');
  if (s.phase === 'betting' && !seat.folded) throw new RuleError('wait for the hand to end');
  seat.stack += Math.max(0, Math.floor(amount));
  if (seat.stack > 0) seat.allIn = false;
  return s;
}

export interface SeatView {
  seat: number;
  name: string | null;
  stack: number;
  wagered: number;
  committed: number;
  folded: boolean;
  allIn: boolean;
  sittingOut: boolean;
  isHost: boolean;
  isDealer: boolean;
  isSb: boolean;
  isBb: boolean;
  isTurn: boolean;
  hole?: Card[];
}

export interface TableView {
  id: string;
  joinCode: string;
  version: number;
  phase: Phase;
  street: Street;
  board: Card[];
  pot: number;
  currentBet: number;
  minRaise: number;
  toAct: number | null;
  actionDeadline: number | null;
  actionSecondsLeft: number | null;
  /** 本手用的时限，0=无限；和 config.actionSeconds 不一样就说明"下一手才生效" */
  handActionSeconds: number;
  nextHandAt: number | null;
  paused: boolean;
  handNo: number;
  button: number;
  config: TableConfig;
  seats: SeatView[];
  results: { seat: number; name: string | null; won: number; hole: Card[] | null; showdown: boolean; hand: string | null }[];
  /** the hand so far: bets are public information, agents parse this instead of guessing */
  log: ActionLog[];
  yourSeat: number | null;
  you: { seat: number; hole: Card[]; legalActions: LegalAction[] } | null;
}

/**
 * The only way state leaves the process. Anything this viewer is not entitled to
 * see must not exist in the response — an agent reading hole cards through the
 * same endpoint a human uses is the whole ballgame being worthless.
 */
export function project(s: TableState, viewerSeat: number | null, now: number): TableView {
  const revealed = new Set(s.revealed);
  const seats: SeatView[] = s.seats.map((seat) => {
    const view: SeatView = {
      seat: seat.index,
      name: seat.name,
      stack: seat.stack,
      wagered: seat.wagered,
      committed: seat.committed,
      folded: seat.folded,
      allIn: seat.allIn,
      sittingOut: seat.sittingOut,
      isHost: seat.isHost,
      isDealer: seat.index === s.button && seat.playerId !== null,
      isSb: seat.playerId !== null && s.sb === seat.index && s.phase !== 'waiting',
      isBb: seat.playerId !== null && s.bb === seat.index && s.phase !== 'waiting',
      isTurn: s.toAct === seat.index,
    };
    if (seat.hole && (viewerSeat === seat.index || revealed.has(seat.index))) view.hole = seat.hole;
    return view;
  });

  const mine = viewerSeat !== null ? s.seats[viewerSeat] : null;
  const showable = mine?.hole && (viewerSeat === mine.index || revealed.has(mine.index));

  return {
    id: s.id,
    joinCode: s.joinCode,
    version: s.version,
    phase: s.phase,
    street: s.street,
    board: s.board,
    pot: s.pot,
    currentBet: s.currentBet,
    minRaise: s.minRaise,
    toAct: s.toAct,
    actionDeadline: s.actionDeadline,
    actionSecondsLeft: s.actionDeadline === null ? null : Math.max(0, Math.ceil((s.actionDeadline - now) / 1000)),
    handActionSeconds: s.handActionSeconds ?? s.config.actionSeconds,
    nextHandAt: s.nextHandAt,
    paused: s.paused === true,
    handNo: s.handNo,
    button: s.button,
    config: s.config,
    seats,
    results: s.results.map((r) => ({
      seat: r.seat,
      name: r.name,
      won: r.won,
      hole: r.showdown || viewerSeat === r.seat ? r.hole : null,
      showdown: r.showdown,
      hand: r.score ? r.score.name : null,
    })),
    log: s.actions.slice(-30),
    yourSeat: mine ? mine.index : null,
    you: showable && mine ? { seat: mine.index, hole: mine.hole!, legalActions: legalActions(s, mine.index) } : null,
  };
}

export interface HandRecord {
  tableId: string;
  handNo: number;
  seed: string | null;
  blinds: { small: number; big: number; ante: number };
  board: Card[];
  startedAt: number;
  endedAt: number;
  showdown: boolean;
  seats: { seat: number; name: string | null; hole: Card[] | null; committed: number; won: number; folded: boolean }[];
  actions: ActionLog[];
  winners: { seat: number; amount: number }[];
}

export function handRecord(s: TableState, endedAt: number): HandRecord {
  return {
    tableId: s.id,
    handNo: s.handNo,
    seed: s.seed,
    blinds: { small: s.config.smallBlind, big: s.config.bigBlind, ante: s.config.ante },
    board: s.board,
    startedAt: s.actions.length ? s.actions[0].at : endedAt,
    endedAt,
    showdown: s.results.some((r) => r.showdown),
    seats: s.seats
      .filter((x) => x.playerId && x.committed > 0)
      .map((x) => ({
        seat: x.index,
        name: x.name,
        hole: x.hole,
        committed: x.committed,
        won: s.results.find((r) => r.seat === x.index)?.won ?? 0,
        folded: x.folded,
      })),
    actions: s.actions,
    winners: s.results.filter((r) => r.won > 0).map((r) => ({ seat: r.seat, amount: r.won })),
  };
}

export function seatOf(s: TableState, playerId: string): number | null {
  return s.seats.find((x) => x.playerId === playerId)?.index ?? null;
}
