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

/** 座位是随机分配的，测试按名字找人，别假设谁坐第几座 */
function actorByName(state: { seats: { seat: number; name: string | null }[] }, toAct: number | null, byName: Record<string, { playerId: string; name: string }>) {
  const name = toAct === null ? undefined : state.seats.find((s) => s.seat === toAct)?.name ?? undefined;
  const actor = name ? byName[name] : undefined;
  assert.ok(actor, `no actor seated at ${toAct}`);
  return actor;
}

async function fresh() {
  const store = new MemoryStore();
  return { store, service: new GameService(store) };
}

describe('auto join', () => {
  it('opens the smallest tier when the room is empty', async () => {
    const { service } = await fresh();
    const solo = await service.registerPlayer('Zoe');
    const joined = await service.autoJoin(solo);
    assert.equal(joined.created, true);
    assert.equal(joined.state.config.maxSeats, 6);
    assert.equal(joined.state.seats.filter((s) => s.name).length, 1);
    assert.notEqual(joined.state.yourSeat, null, 'a seat was assigned');
  });

  it('prefers a six-seat table over a nine even when the nine is emptier', async () => {
    const { service } = await fresh();
    const nine = await service.createTable(await service.registerPlayer('Nine'), { maxSeats: 9 });
    const six = await service.createTable(await service.registerPlayer('Six'), { maxSeats: 6 });
    const joined = await service.autoJoin(await service.registerPlayer('Zoe'));
    assert.equal(joined.created, false);
    assert.equal(joined.state.id, six.tableId);
    assert.notEqual(joined.state.id, nine.tableId);
  });

  it('joins the fullest table of that tier', async () => {
    const { service } = await fresh();
    const quiet = await service.createTable(await service.registerPlayer('One'), { maxSeats: 6 });
    const busy = await service.createTable(await service.registerPlayer('Two'), { maxSeats: 6 });
    await service.join(busy.tableId, await service.registerPlayer('Three'));
    await service.join(busy.tableId, await service.registerPlayer('Four'));

    const joined = await service.autoJoin(await service.registerPlayer('Zoe'));
    assert.equal(joined.state.id, busy.tableId);
    assert.notEqual(joined.state.id, quiet.tableId);
    assert.equal(joined.state.seats.filter((s) => s.name).length, 4);
  });

  it('walks the tiers upward: nine seats before twelve', async () => {
    const { service } = await fresh();
    const twelve = await service.createTable(await service.registerPlayer('T12'), { maxSeats: 12 });
    const nine = await service.createTable(await service.registerPlayer('T9'), { maxSeats: 9 });
    const joined = await service.autoJoin(await service.registerPlayer('Zoe'));
    assert.equal(joined.created, false);
    assert.equal(joined.state.id, nine.tableId);
    assert.notEqual(joined.state.id, twelve.tableId);
  });

  it('fills a twelve-seat table before giving up and opening one', async () => {
    const { service } = await fresh();
    const big = await service.createTable(await service.registerPlayer('Host'), { maxSeats: 12 });
    for (let i = 0; i < 11; i++) await service.join(big.tableId, await service.registerPlayer(`P${i}`));
    assert.equal((await service.view(big.tableId, null)).seats.filter((s) => s.name).length, 12);

    const joined = await service.autoJoin(await service.registerPlayer('Late'));
    assert.equal(joined.created, true, '12 人桌坐满了才另开一桌');
    assert.notEqual(joined.state.id, big.tableId);
  });

  it('deals up a fresh table once every seat is taken', async () => {
    const { service } = await fresh();
    const first = await service.createTable(await service.registerPlayer('Host'), { maxSeats: 6 });
    for (let i = 0; i < 5; i++) await service.join(first.tableId, await service.registerPlayer(`P${i}`));

    const joined = await service.autoJoin(await service.registerPlayer('Late'));
    assert.equal(joined.created, true);
    assert.notEqual(joined.state.id, first.tableId);
    assert.equal(joined.state.config.maxSeats, 6);
  });
});

describe('host pause', () => {
  it('is the host’s switch and reaches both the view and the lobby', async () => {
    const { service, store, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);

    await assert.rejects(() => service.pause(tableId, guest, true), /only the host/);
    await service.pause(tableId, host, true);
    assert.equal((await service.view(tableId, host)).paused, true);
    assert.equal((await store.listTables()).find((t) => t.id === tableId)?.paused, true);
    await assert.rejects(() => service.start(tableId, host), /paused/);

    await service.pause(tableId, host, false);
    assert.equal((await service.view(tableId, host)).paused, false);
    await service.start(tableId, host);
  });

  it('holds the next hand at the service level, then resumes', async () => {
    const { service } = await fresh();
    const ada = await service.registerPlayer('Ada');
    const bob = await service.registerPlayer('Bob');
    const { tableId } = await service.createTable(ada, { maxSeats: 2, actionSeconds: 60, betweenHandSeconds: 1 });
    await service.join(tableId, bob);
    await service.start(tableId, ada);

    const running = await service.view(tableId, ada);
    const actor = actorByName(running, running.toAct, { Ada: ada, Bob: bob });
    const folded = await service.act(tableId, actor, { type: 'fold' });
    assert.equal(folded.state.phase, 'hand_complete');

    await service.pause(tableId, ada, true);
    await new Promise((r) => setTimeout(r, 1_150));
    assert.equal((await service.view(tableId, ada)).phase, 'hand_complete', '暂停期间不发下一手');

    await service.pause(tableId, ada, false);
    // 解除暂停本身不发牌，牌是在下一次读表时补上的——服务器上没有定时器
    const resumed = await service.view(tableId, ada);
    assert.equal(resumed.phase, 'betting');
    assert.equal(resumed.handNo, 2);
  });

  it('changes the clock for the next hand only, and only for the host', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);

    await assert.rejects(() => service.clock(tableId, guest, 60), /only the host/);
    await assert.rejects(() => service.clock(tableId, host, 45), /clock must be one of/);

    const changed = await service.clock(tableId, host, 180);
    assert.equal(changed.state.config.actionSeconds, 180);
    assert.equal(changed.state.handActionSeconds, 60, '这张桌开桌时是 60s，没开打前记的还是 60');

    await service.start(tableId, host);
    assert.equal((await service.view(tableId, host)).handActionSeconds, 180, '第一手就用新时限');
  });
});

describe('game service', () => {
  it('lets a friend join with only the code and starts a hand', async () => {
    const { service, host, guest, tableId, joinCode } = await setup();
    await service.joinByCode(joinCode, guest);

    const view = await service.view(tableId, host);
    assert.deepEqual(view.seats.filter((s) => s.name).map((s) => s.name).sort(), ['Ada', 'Bob']);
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
    const actor = actorByName(state, state.toAct, { Ada: host, Bob: guest });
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
      const actor = actorByName(state, state.toAct, { Ada: host, Bob: guest });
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
