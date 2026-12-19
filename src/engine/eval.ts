import { Card, rank, suit } from './cards';

export const CATEGORY_NAMES = [
  'High Card',
  'One Pair',
  'Two Pair',
  'Three of a Kind',
  'Straight',
  'Flush',
  'Full House',
  'Four of a Kind',
  'Straight Flush',
];

const CATEGORY_MULT = 15 ** 5;

export interface Score5 {
  value: number;
  category: number;
  name: string;
}

function straightHigh(ranks: number[]): number {
  // ranks: 5 unique values, sorted desc
  if (ranks[0] - ranks[4] === 4) return ranks[0];
  if (ranks[0] === 14 && ranks[1] === 5) return 5; // wheel: A-5-4-3-2
  return 0;
}

function encode(category: number, tiebreak: number[]): Score5 {
  const padded = tiebreak.slice(0, 5);
  while (padded.length < 5) padded.push(0);
  let digits = 0;
  for (const t of padded) digits = digits * 15 + t;
  return { value: category * CATEGORY_MULT + digits, category, name: CATEGORY_NAMES[category] };
}

/** Score exactly 5 cards. Returns a comparable integer plus its category name. */
export function score5(cards: Card[]): Score5 {
  if (cards.length !== 5) throw new Error(`score5 expects 5 cards, got ${cards.length}`);
  const isFlush = cards.every((c) => suit(c) === suit(cards[0]));
  const sorted = cards.map(rank).sort((a, b) => b - a);
  const unique = [...new Set(sorted)];

  const counts = new Map<number, number>();
  for (const r of sorted) counts.set(r, (counts.get(r) ?? 0) + 1);
  // rank values ordered by count desc, then rank desc
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  const high = unique.length === 5 ? straightHigh(unique) : 0;

  if (isFlush && high) return encode(8, [high]);
  if (groups[0][1] === 4) {
    const quad = groups[0][0];
    const kicker = sorted.find((r) => r !== quad) ?? 0;
    return encode(7, [quad, quad, quad, quad, kicker]);
  }
  if (groups[0][1] === 3 && groups[1]?.[1] === 2) {
    return encode(6, [groups[0][0], groups[0][0], groups[0][0], groups[1][0], groups[1][0]]);
  }
  if (isFlush) return encode(5, sorted);
  if (high) return encode(4, [high]);
  if (groups[0][1] === 3) {
    const trips = groups[0][0];
    const kickers = sorted.filter((r) => r !== trips);
    return encode(3, [trips, trips, trips, kickers[0], kickers[1]]);
  }
  if (groups[0][1] === 2 && groups[1]?.[1] === 2) {
    const [hi, lo] = [groups[0][0], groups[1][0]].sort((a, b) => b - a);
    const kicker = sorted.find((r) => r !== hi && r !== lo) ?? 0;
    return encode(2, [hi, hi, lo, lo, kicker]);
  }
  if (groups[0][1] === 2) {
    const pair = groups[0][0];
    const kickers = sorted.filter((r) => r !== pair);
    return encode(1, [pair, pair, kickers[0], kickers[1], kickers[2]]);
  }
  return encode(0, sorted);
}

export interface HandScore extends Score5 {
  best: Card[];
}

const COMBOS_7: number[][] = combinationsOf(7, 5);

function combinationsOf(n: number, k: number): number[][] {
  const out: number[][] = [];
  const pick: number[] = [];
  const walk = (from: number) => {
    if (pick.length === k) {
      out.push(pick.slice());
      return;
    }
    for (let i = from; i < n; i++) {
      pick.push(i);
      walk(i + 1);
      pick.pop();
    }
  };
  walk(0);
  return out;
}

/** Best 5-card hand from 5..7 cards. */
export function evaluate(cards: Card[]): HandScore {
  if (cards.length < 5) throw new Error(`need at least 5 cards, got ${cards.length}`);
  if (cards.length === 5) return { ...score5(cards), best: cards.slice() };

  const index = cards.length === 7 ? COMBOS_7 : combinationsOf(cards.length, 5);
  let best: HandScore | null = null;
  for (const combo of index) {
    const hand = combo.map((i) => cards[i]);
    const score = score5(hand);
    if (!best || score.value > best.value) best = { ...score, best: hand };
  }
  return best as HandScore;
}

/** > 0 if a beats b, < 0 if b beats a, 0 when splitting. */
export function compareScores(a: HandScore, b: HandScore): number {
  return a.value - b.value;
}
