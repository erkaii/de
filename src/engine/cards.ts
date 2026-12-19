export type Card = string; // "As" "Td" "9h" — rank then suit

export const RANK_CHARS = '23456789TJQKA';
export const SUIT_CHARS = 'shdc';

export class CardError extends Error {}

export function parseCard(input: string): Card {
  const raw = input.trim().toUpperCase();
  if (raw.length !== 2) throw new CardError(`invalid card: "${input}"`);
  const rankIndex = RANK_CHARS.indexOf(raw[0] === '1' ? 'A' : raw[0]);
  const suitIndex = SUIT_CHARS.indexOf(raw[1].toLowerCase());
  if (rankIndex < 0 || suitIndex < 0) throw new CardError(`invalid card: "${input}"`);
  return RANK_CHARS[rankIndex] + SUIT_CHARS[suitIndex];
}

/** 2..14 */
export function rank(card: Card): number {
  return RANK_CHARS.indexOf(card[0]) + 2;
}

/** 0..3 */
export function suit(card: Card): number {
  return SUIT_CHARS.indexOf(card[1]);
}

export function makeDeck(): Card[] {
  const deck: Card[] = [];
  for (const s of SUIT_CHARS) for (const r of RANK_CHARS) deck.push(r + s);
  return deck;
}

export function shuffle<T>(items: T[], rng: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/** Deterministic rng from a seed string, so a hand can be replayed from its seed. */
export function seededRng(seed: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return () => {
    h ^= h << 13;
    h >>>= 0;
    h ^= h >>> 17;
    h ^= h << 5;
    h >>>= 0;
    return h / 4294967296;
  };
}

export function randomSeed(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
