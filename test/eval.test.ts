import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluate, score5 } from '../src/engine/eval';
import { parseCard } from '../src/engine/cards';

const hand = (...list: string[]) => list.flatMap((x) => x.split(/\s+/)).map(parseCard);

describe('5-card scoring', () => {
  it('orders the categories correctly', () => {
    const royal = evaluate(hand('As Ks Qs Js Ts')).value;
    const steel = evaluate(hand('9s 8s 7s 6s 5s')).value;
    const quads = evaluate(hand('7s 7h 7d 7c 2s')).value;
    const boat = evaluate(hand('7s 7h 7d 2c 2s')).value;
    const flush = evaluate(hand('As 9s 7s 5s 2s')).value;
    const straight = evaluate(hand('9s 8h 7d 6c 5s')).value;
    const trips = evaluate(hand('7s 7h 7d 9c 2s')).value;
    const twoPair = evaluate(hand('7s 7h 2d 2c As')).value;
    const pair = evaluate(hand('7s 7h 9d 8c 2s')).value;
    const high = evaluate(hand('As 9h 7d 6c 2s')).value;

    assert.ok(royal > steel && steel > quads && quads > boat && boat > flush);
    assert.ok(flush > straight && straight > trips && trips > twoPair && twoPair > pair && pair > high);
    assert.equal(evaluate(hand('As Ks Qs Js Ts')).name, 'Straight Flush');
  });

  it('breaks ties by kicker, not by the pair that is not there', () => {
    assert.ok(score5(hand('7s 7h Kd 9c 2s')).value > score5(hand('7s 7h Qd 9c 2s')).value);
    assert.equal(score5(hand('7s 7h Kd 9c 2s')).value % 1, score5(hand('7s 7d Kc 9d 2h')).value % 1);
  });

  it('treats an ace as low only in the wheel', () => {
    const wheel = score5(hand('As 2h 3d 4c 5s'));
    const sixHigh = score5(hand('2s 3h 4d 5c 6s'));
    assert.equal(wheel.category, 4);
    assert.ok(sixHigh.value > wheel.value);
    assert.ok(wheel.value > score5(hand('As Kh Qd Jc 9s')).value);
  });

  it('does not call a gapped ace-five a straight', () => {
    assert.notEqual(score5(hand('As 2h 3d 5c 6s')).category, 4);
  });
});

describe('7-card evaluation', () => {
  it('finds the flush hiding among a pair', () => {
    const result = evaluate(hand('As 5s 9s Ks 2s Kh Ac'));
    assert.equal(result.name, 'Flush');
    assert.equal(result.best.length, 5);
    assert.deepEqual(result.best.map(String).sort(), ['2s', '5s', '9s', 'Ks', 'As'].sort());
  });

  it('prefers the higher of two full houses', () => {
    const result = evaluate(hand('Ks Kh Kd Qc Qs 3s 2d'));
    assert.equal(result.name, 'Full House');
    assert.deepEqual([...result.best.map((c) => c[0])].sort(), ['K', 'K', 'K', 'Q', 'Q']);
  });

  it('splits when the board plays', () => {
    const board = hand('As Ks Qs Js Ts');
    const a = evaluate(board.concat(hand('2h 3d')));
    const b = evaluate(board.concat(hand('4h 5d')));
    assert.equal(a.value, b.value);
  });

  it('uses the board straight over a paired hole card', () => {
    const result = evaluate(hand('9h 2d 3s 4h 5s 6d 7c'));
    assert.equal(result.name, 'Straight');
    assert.equal(result.best.length, 5);
  });
});
