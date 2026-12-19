import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCard } from '../src/engine/cards';
import {
  advance,
  applyAction,
  createTable,
  legalActions,
  project,
  RuleError,
  sit,
  startHand,
  TableState,
} from '../src/engine/poker';

const T0 = 1_700_000_000_000;
const cards = (...list: string[]) => list.flatMap((x) => x.split(/\s+/)).map(parseCard);

function table(overrides = {}): TableState {
  return createTable('t1', 'CODE1', 'p1', T0, { maxSeats: 3, actionSeconds: 30, ...overrides });
}

/** three-handed: button lands on seat 1, so SB=2, BB=0, first to act preflop=1 */
function threeHanded(stacks: [number, number, number], overrides = {}): TableState {
  const s = table(overrides);
  sit(s, 'p1', 'Ada', 0);
  sit(s, 'p2', 'Bob', 1);
  sit(s, 'p3', 'Cal', 2);
  stacks.forEach((stack, i) => (s.seats[i].stack = stack));
  return startHand(s, T0);
}

function totalChips(s: TableState): number {
  return s.seats.reduce((sum, x) => sum + x.stack + x.committed, 0);
}

describe('hand setup', () => {
  it('posts blinds and puts the first action on the player left of the button', () => {
    const s = threeHanded([1000, 1000, 1000]);
    assert.equal(s.button, 1);
    assert.equal(s.seats[2].wagered, 10, 'seat 2 is the small blind');
    assert.equal(s.seats[0].wagered, 20, 'seat 0 is the big blind');
    assert.equal(s.currentBet, 20);
    assert.equal(s.toAct, 1);
    assert.equal(s.pot, 30);
    assert.equal(totalChips(s), 3000);
  });

  it('lets the button post the small blind heads-up', () => {
    const s = table();
    s.config.maxSeats = 2;
    s.seats = s.seats.slice(0, 2);
    sit(s, 'p1', 'Ada', 0);
    sit(s, 'p2', 'Bob', 1);
    s.button = 0;
    startHand(s, T0);
    assert.equal(s.button, 1, 'button rotates to seat 1');
    assert.equal(s.seats[1].wagered, 10, 'heads-up button posts the small blind');
    assert.equal(s.seats[0].wagered, 20);
    assert.equal(s.toAct, 1, 'heads-up button acts first preflop');
  });

  it('awards the big blind uncontested without anyone showing up', () => {
    const s = threeHanded([1000, 1000, 1000]);
    applyAction(s, { seat: 1, type: 'fold', at: T0 + 1000 });
    applyAction(s, { seat: 2, type: 'fold', at: T0 + 2000 });
    assert.equal(s.phase, 'hand_complete');
    assert.equal(s.seats[0].stack, 1010);
    assert.equal(s.results.find((r) => r.seat === 0)?.won, 30);
    assert.equal(totalChips(s), 3000);
  });
});

describe('betting rounds', () => {
  it('gives the big blind an option when everyone just calls', () => {
    const s = threeHanded([1000, 1000, 1000]);
    applyAction(s, { seat: 1, type: 'call', at: T0 });
    applyAction(s, { seat: 2, type: 'call', at: T0 });
    assert.equal(s.street, 'preflop', 'big blind still has to act');
    assert.equal(s.toAct, 0);
    applyAction(s, { seat: 0, type: 'check', at: T0 });
    assert.equal(s.street, 'flop');
    assert.equal(s.board.length, 3);
    assert.equal(s.toAct, 2, 'first to act postflop is left of the button');
  });

  it('rejects illegal actions', () => {
    const s = threeHanded([1000, 1000, 1000]);
    assert.throws(() => applyAction(s, { seat: 0, type: 'check', at: T0 }), RuleError);
    assert.throws(() => applyAction(s, { seat: 1, type: 'raise', to: 15, at: T0 }), RuleError);
    assert.throws(() => applyAction(s, { seat: 1, type: 'raise', to: 25, at: T0 }), /minimum raise/);
    assert.throws(() => applyAction(s, { seat: 1, type: 'raise', to: 5000, at: T0 }), /covers/);
    assert.throws(() => applyAction(s, { seat: 1, type: 'check', at: T0 }), /not legal/);
  });

  it('keeps the minimum raise measured from the last full raise, not a short all-in', () => {
    const s = threeHanded([1000, 1000, 75]);
    applyAction(s, { seat: 1, type: 'raise', to: 60, at: T0 });
    assert.equal(s.minRaise, 40);
    applyAction(s, { seat: 2, type: 'all_in', at: T0 });
    assert.equal(s.seats[2].wagered, 75);
    assert.equal(s.currentBet, 75);
    assert.equal(s.minRaise, 40, 'a short all-in must not shrink the raise increment');
    const forBB = legalActions(s, 0);
    assert.equal(forBB.find((a) => a.type === 'raise')?.min, 115);
    assert.equal(s.toAct, 0);
  });

  it('ends the street when the short all-in is covered and nobody can raise further', () => {
    const s = threeHanded([1000, 1000, 75]);
    applyAction(s, { seat: 1, type: 'raise', to: 60, at: T0 });
    applyAction(s, { seat: 2, type: 'all_in', at: T0 });
    applyAction(s, { seat: 0, type: 'call', at: T0 });
    assert.equal(s.toAct, 1, 'seat 1 is behind again and gets the option');
    applyAction(s, { seat: 1, type: 'call', at: T0 });
    assert.equal(s.street, 'flop');
    assert.equal(s.toAct, 0, 'the small blind is all-in, so seat 2 is skipped');
  });

  it('runs the board out when the whole table is in for the same amount', () => {
    const s = threeHanded([100, 100, 100]);
    applyAction(s, { seat: 1, type: 'all_in', at: T0 });
    applyAction(s, { seat: 2, type: 'all_in', at: T0 });
    applyAction(s, { seat: 0, type: 'all_in', at: T0 });
    assert.equal(s.street, 'river', 'nobody can act, so the board completes on its own');
    assert.equal(s.board.length, 5);
    assert.equal(s.phase, 'hand_complete');
    assert.equal(totalChips(s), 300);
  });
});

describe('side pots', () => {
  it('returns uncalled chips and still lets that seat keep betting them', () => {
    const s = threeHanded([100, 300, 500]);
    s.seats[0].hole = cards('As', 'Ah');
    s.seats[1].hole = cards('Kd', 'Kh');
    s.seats[2].hole = cards('7c', '2c');
    s.deck = cards('3h', '4s', '9d', 'Jc', 'Td', '5c', '6h', '8d');

    applyAction(s, { seat: 1, type: 'all_in', at: T0 });
    applyAction(s, { seat: 2, type: 'all_in', at: T0 });
    applyAction(s, { seat: 0, type: 'all_in', at: T0 });
    assert.equal(s.seats[2].stack, 200, 'the uncalled 200 comes back before the next card');
    assert.equal(s.street, 'flop');

    for (let i = 0; i < 3; i++) {
      assert.equal(s.toAct, 2, 'seat 2 is the only one left with chips');
      applyAction(s, { seat: 2, type: 'check', at: T0 });
    }

    assert.equal(s.phase, 'hand_complete');
    assert.equal(s.seats[0].stack, 300, 'wins the main pot of 300');
    assert.equal(s.seats[1].stack, 400, 'wins the first side pot of 400');
    assert.equal(s.seats[2].stack, 200, 'keeps the uncalled 200 it never had to risk');
    assert.equal(totalChips(s), 900);
    assert.deepEqual(s.revealed.sort(), [0, 1, 2]);
  });

  it('splits a tie and sends the odd chip to the first seat left of the button', () => {
    const s = threeHanded([101, 101, 101], { ante: 1 });
    s.seats[0].hole = cards('Ah', '3d');
    s.seats[1].hole = cards('Kh', '8d');
    s.seats[2].hole = cards('7c', '6c');
    s.deck = cards('2s', '5s', '9s', 'Ks', 'Qs', '3h', '4d', '6h');

    applyAction(s, { seat: 1, type: 'all_in', at: T0 });
    applyAction(s, { seat: 2, type: 'fold', at: T0 });
    applyAction(s, { seat: 0, type: 'all_in', at: T0 });

    assert.equal(s.phase, 'hand_complete');
    assert.equal(s.seats[0].stack, 107, '213 in the live pot splits 106/107, odd chip to seat 0');
    assert.equal(s.seats[1].stack, 106);
    assert.equal(s.seats[2].stack, 90, 'the folded ante and small blind still paid in');
    assert.equal(totalChips(s), 303);
  });
});

describe('the clock', () => {
  it('folds a player who never answers a bet', () => {
    const s = threeHanded([1000, 1000, 1000]);
    const after = advance(s, T0 + 31_000);
    assert.equal(after.seats[1].folded, true, 'seat 1 timed out facing the big blind');
    assert.equal(after.toAct, 2);
    assert.equal(after.actions.at(-1)?.timeout, true);
  });

  it('checks for a player whose timeout lands on a free turn', () => {
    const s = threeHanded([1000, 1000, 1000]);
    applyAction(s, { seat: 1, type: 'call', at: T0 });
    applyAction(s, { seat: 2, type: 'call', at: T0 });
    const after = advance(s, T0 + 40_000);
    assert.equal(after.street, 'flop', 'the big blind timed out on a check');
    assert.equal(after.seats[0].folded, false);
    assert.equal(after.actions.at(-1)?.timeout, true);
  });

  it('deals the next hand on schedule and keeps chips intact', () => {
    const s = threeHanded([1000, 1000, 1000], { betweenHandSeconds: 5 });
    applyAction(s, { seat: 1, type: 'fold', at: T0 });
    applyAction(s, { seat: 2, type: 'fold', at: T0 });
    assert.equal(s.nextHandAt, T0 + 5000);
    const after = advance(s, T0 + 5001);
    assert.equal(after.handNo, 2);
    assert.equal(after.button, 2, 'button moved on');
    assert.equal(totalChips(after), 3000);
  });

  it('stops dealing once the table cannot field a hand', () => {
    const s = threeHanded([1000, 1000, 1000], { betweenHandSeconds: 5 });
    applyAction(s, { seat: 1, type: 'fold', at: T0 });
    applyAction(s, { seat: 2, type: 'fold', at: T0 });
    s.seats[1].stack = 0;
    s.seats[2].stack = 0;
    const after = advance(s, T0 + 6000);
    assert.equal(after.phase, 'waiting');
    assert.equal(after.handNo, 1);
  });
});

describe('visibility', () => {
  it('never ships another seat hole cards, even in raw JSON', () => {
    const s = threeHanded([1000, 1000, 1000]);
    s.seats[0].hole = cards('As', 'Ah');
    s.seats[1].hole = cards('Ks', 'Kh');
    s.seats[2].hole = cards('Qs', 'Qh');

    const view = project(s, 0, T0);
    const wire = JSON.stringify(view);
    assert.deepEqual(view.you?.hole, ['As', 'Ah']);
    assert.ok(!wire.includes('Ks'), "Bob's cards are absent");
    assert.ok(!wire.includes('Qs'), "Cal's cards are absent");
    assert.ok(!('deck' in view), 'the undealt deck is not part of the view');

    const spectator = project(s, null, T0);
    assert.equal(spectator.you, null);
    assert.ok(!JSON.stringify(spectator).includes('As'));
  });

  it('reveals only after a showdown', () => {
    const s = threeHanded([500, 500, 500]);
    s.seats[0].hole = cards('As', 'Ad');
    s.seats[1].hole = cards('Ks', 'Kd');
    s.seats[2].hole = cards('Qs', 'Qd');
    s.deck = cards('9h', '8s', '5d', '3c', '2h', '4s', '6d', '7h');
    applyAction(s, { seat: 1, type: 'all_in', at: T0 });
    applyAction(s, { seat: 2, type: 'all_in', at: T0 });
    applyAction(s, { seat: 0, type: 'all_in', at: T0 });
    assert.equal(s.phase, 'hand_complete', 'three all-ins means the board runs out on its own');

    const view = project(s, 2, T0);
    assert.equal(view.seats[0].hole?.join(' '), 'As Ad', 'winner is tabled');
    assert.equal(view.seats[1].hole?.join(' '), 'Ks Kd');
  });

  it('keeps a fold-to-win hand private', () => {
    const s = threeHanded([1000, 1000, 1000]);
    s.seats[0].hole = cards('As', 'Ah');
    applyAction(s, { seat: 1, type: 'fold', at: T0 });
    applyAction(s, { seat: 2, type: 'fold', at: T0 });
    const view = project(s, 1, T0);
    assert.equal(view.seats[0].hole, undefined, 'a winner who did not show keeps it hidden');
    assert.equal(view.results.find((r) => r.seat === 0)?.hole, null);
  });
});

describe('chip conservation', () => {
  it('survives 400 random hands with no chips created or destroyed', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const s = threeHanded([1000, 1000, 1000], { betweenHandSeconds: 1, actionSeconds: 10 });
    let bank = 3000;
    let showdowns = 0;
    let folded = 0;

    for (let hand = 0; hand < 400; hand++) {
      let guard = 0;
      while (s.phase !== 'hand_complete' && guard++ < 80) {
        const now = s.updatedAt + Math.floor(rnd() * 4000);
        const advanced = advance(s, now);
        if (advanced.phase !== 'betting') break;
        const seat = advanced.toAct!;
        const legal = legalActions(advanced, seat);
        const pick = legal[Math.floor(rnd() * legal.length)];
        if (pick.type === 'raise') {
          const min = pick.min!;
          const max = pick.max!;
          applyAction(advanced, { seat, type: 'raise', to: min + Math.floor(rnd() * (max - min + 1)), at: now });
        } else {
          applyAction(advanced, { seat, type: pick.type, at: now });
        }
      }
      assert.equal(totalChips(s), bank, `chips drifted on hand ${s.handNo}, seed ${s.seed}`);
      for (const seat of s.seats) assert.ok(seat.stack >= 0, 'no negative stacks');
      assert.equal(s.pot, 0, 'the pot must be empty once the hand is over');
      if (s.results.some((r) => r.showdown)) showdowns++;
      else folded++;

      for (const seat of s.seats) {
        if (seat.playerId && seat.stack < 20) {
          bank += 1000 - seat.stack;
          seat.stack = 1000;
        }
      }
      advance(s, (s.nextHandAt ?? s.updatedAt) + 1000);
    }
    assert.ok(showdowns > 10, `expected real showdowns, got ${showdowns}`);
    assert.ok(folded > 10, `expected fold-win hands, got ${folded}`);
  });
});

describe('late seats', () => {
  it('waits for the next hand instead of acting on cards they never got', () => {
    const s = table({ maxSeats: 4 });
    sit(s, 'p1', 'Ada', 0);
    sit(s, 'p2', 'Bob', 1);
    startHand(s, T0);
    sit(s, 'p3', 'Cal', 2); // walks in mid-hand

    assert.equal(s.seats[2].folded, true, 'a late seat is folded for the hand in progress');
    assert.deepEqual(legalActions(s, 2), []);
    assert.throws(() => applyAction(s, { seat: 2, type: 'fold', at: T0 }), RuleError);
    assert.notEqual(s.toAct, 2, 'the clock never stops on a seat that was not dealt');

    applyAction(s, { seat: s.toAct!, type: 'fold', at: T0 + 1000 });
    assert.equal(s.phase, 'hand_complete');
    assert.equal(s.seats[2].stack, 1000, 'the late seat never put chips in');
    assert.equal(totalChips(s), 3000);

    startHand(s, T0 + 5000);
    assert.equal(s.seats[2].folded, false);
    assert.equal(s.seats[2].hole?.length, 2, 'Cal is dealt into the next hand');
  });
});
