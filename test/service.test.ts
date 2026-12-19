import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GameService } from '../src/service';
import { MemoryStore } from '../src/store/memory';
import { StaleError } from '../src/store/types';
import { RuleError } from '../src/engine/poker';

async function setup() {
  const store = new MemoryStore();
  const service = new GameService(store);
  const host = await service.registerPlayer('Ada');
  const guest = await service.registerPlayer('Bob');
  const carol = await service.registerPlayer('Cal');
  const { tableId, joinCode } = await service.createTable(host, { maxSeats: 3, actionSeconds: 60, betweenHandSeconds: 1 });
  return { store, service, host, guest, carol, tableId, joinCode };
}

describe('game service', () => {
  it('lets a friend join with only the code and starts a hand', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);

    const view = await service.view(tableId, host);
    assert.deepEqual(view.seats.filter((s) => s.name).map((s) => s.name), ['Ada', 'Bob']);
    assert.equal(view.phase, 'waiting');

    const started = await service.start(tableId, host);
    assert.equal(started.state.phase, 'betting');
    assert.equal(started.state.board.length, 0);
    assert.ok(started.state.you === null || started.state.you.hole.length === 2);
  });

  it('refuses to start a table that is short-handed', async () => {
    const { service, host, tableId } = await setup();
    await assert.rejects(() => service.start(tableId, host), RuleError);
  });

  it('only lets the host start and reset', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);
    await assert.rejects(() => service.start(tableId, guest), /only the host/);
    await assert.rejects(() => service.reset(tableId, guest), /only the host/);
    await service.start(tableId, host);
  });

  it('replays a duplicate actionId instead of acting twice', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);
    await service.start(tableId, host);

    const state = await service.view(tableId, host);
    const actor = state.toAct === 0 ? host : guest;
    const before = await service.view(tableId, host);
    const first = await service.act(tableId, actor, { type: 'fold', actionId: 'same-id' });
    const again = await service.act(tableId, actor, { type: 'fold', actionId: 'same-id' });

    assert.equal(first.duplicate, false);
    assert.equal(again.duplicate, true);
    assert.equal(again.state.handNo, before.handNo, 'no extra hand was dealt');
    assert.equal(again.state.version, first.state.version, 'the replay did not advance the table');
  });

  it('keeps chips intact when agents act at the same moment', async () => {
    const { service, host, guest, carol, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);
    await service.joinByCode(joinCode, carol);
    await service.start(tableId, host);

    // three clients firing at once: the loser of each CAS race retries against the
    // fresh row, so a request is either applied exactly once or rejected as illegal
    const shots = [host, guest, carol].map((actor) =>
      service.act(tableId, actor, { type: 'fold' }).catch((err) => err),
    );
    const results = await Promise.all(shots);
    const rejects = results.filter((r) => r instanceof RuleError || r instanceof StaleError);
    assert.ok(results.length === 3);

    const state = await service.view(tableId, host);
    const stacks = state.seats.reduce((sum, s) => sum + s.stack + s.committed, 0);
    assert.equal(stacks, 3000, `chips drifted, rejects: ${rejects.length}`);
  });

  it('never leaks an opponent hole card through the state endpoint', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);
    await service.start(tableId, host);

    const asHost = JSON.stringify(await service.view(tableId, host));
    const asGuest = JSON.stringify(await service.view(tableId, guest));
    const hostState = await service.view(tableId, host);
    const guestState = await service.view(tableId, guest);

    const hidden = (guestState.you?.hole ?? []).join(',');
    assert.ok(hidden.length > 0, 'guest was dealt');
    assert.ok(!asHost.includes(hidden), "host cannot read the guest's cards");
    assert.ok(!asGuest.includes((hostState.you?.hole ?? []).join(',')), "guest cannot read the host's cards");
    assert.ok(!asHost.includes('"deck"'), 'the stub is not part of the payload');
  });

  it('archives finished hands for replay by an agent', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);
    await service.start(tableId, host);

    // walk it to a showdown: everyone just calls/checks
    for (let step = 0; step < 40; step++) {
      const state = await service.view(tableId, host);
      if (state.phase === 'hand_complete') break;
      if (state.toAct === null) continue;
      const actor = state.toAct === 0 ? host : guest;
      const mine = await service.view(tableId, actor);
      const move = mine.you?.legalActions.find((a) => a.type === 'check') ?? mine.you?.legalActions.find((a) => a.type === 'call');
      assert.ok(move, `actor had no passive option: ${JSON.stringify(mine.you?.legalActions)}`);
      await service.act(tableId, actor, { type: move!.type });
    }

    const history = await service.history(tableId, 10, null);
    assert.equal(history.length, 1, 'one completed hand was stored');
    const hand = history[0];
    assert.equal(hand.seats.length, 2);
    assert.ok(hand.actions.length >= 4);
    assert.ok(hand.seed, 'the seed makes the deal reproducible');
    const single = await service.hand(tableId, hand.handNo);
    assert.deepEqual(single.actions.map((a) => a.seq), hand.actions.map((a) => a.seq));
  });
});
