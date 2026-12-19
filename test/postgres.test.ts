import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config';
import { GameService } from '../src/service';
import { PostgresStore } from '../src/store/postgres';
import { StaleError } from '../src/store/types';

// 读 .env.local / .env 里那条 pooled 串，没有就整组跳过
const url = loadConfig().databaseUrl;

describe('postgres store', { skip: url ? false : 'DATABASE_URL is not set' }, () => {
  async function withStore(run: (service: GameService, store: PostgresStore) => Promise<void>) {
    const store = new PostgresStore(url as string);
    await store.init();
    try {
      await run(new GameService(store), store);
    } finally {
      await store.close();
    }
  }

  it('reads table state back as an object, not a double-encoded string', async () => {
    await withStore(async (service, store) => {
      const ada = await service.registerPlayer('Ada');
      const bob = await service.registerPlayer('Bob');
      const { tableId } = await service.createTable(ada, { maxSeats: 2, actionSeconds: 60 });
      await service.join(tableId, bob);

      const raw = await store.loadTable(tableId);
      assert.equal(typeof raw, 'object');
      assert.equal(raw.id, tableId);
      assert.equal(raw.seats.length, 2);
      assert.deepEqual(raw.seats.map((s) => s.name), ['Ada', 'Bob']);

      const view = await service.view(tableId, ada);
      assert.equal(view.seats.filter((s) => s.name).length, 2);
    });
  });

  it('archives hands and reads the record back parsed', async () => {
    await withStore(async (service) => {
      const ada = await service.registerPlayer('Ada');
      const bob = await service.registerPlayer('Bob');
      const { tableId } = await service.createTable(ada, {
        maxSeats: 2,
        actionSeconds: 60,
        betweenHandSeconds: 0,
        autoDealNextHand: false,
      });
      await service.join(tableId, bob);
      await service.start(tableId, ada);

      let view = await service.view(tableId, ada);
      let guard = 0;
      while (view.phase === 'betting' && guard++ < 30) {
        const mine = await service.view(tableId, ada);
        const other = await service.view(tableId, bob);
        const pick = (v: typeof mine) =>
          v.you?.legalActions.find((a) => a.type === 'check') ?? v.you?.legalActions.find((a) => a.type === 'call');
        let actor = ada;
        let move = pick(mine);
        if (!move) {
          actor = bob;
          move = pick(other);
        }
        assert.ok(move, `nobody could act on hand ${view.handNo}`);
        await service.act(tableId, actor, { type: move.type, actionId: `pg-${guard}-${actor.playerId}` });
        view = await service.view(tableId, ada);
      }

      const hands = await service.history(tableId, 5, null);
      assert.equal(hands.length, 1);
      assert.equal(hands[0].tableId, tableId);
      assert.ok(hands[0].winners.length >= 1);
      assert.equal(typeof hands[0].winners[0].amount, 'number');
    });
  });

  it('rejects a stale compare-and-set write', async () => {
    await withStore(async (service, store) => {
      const ada = await service.registerPlayer('Ada');
      const { tableId } = await service.createTable(ada, { maxSeats: 2 });
      const current = await store.loadTable(tableId);
      current.updatedAt += 1;
      await assert.rejects(() => store.commitTable(current, current.version - 7), StaleError);
      await store.commitTable(current, current.version);
    });
  });
});
