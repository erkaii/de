import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/server';
import { GameService } from '../src/service';
import { MemoryStore } from '../src/store/memory';

function makeApp() {
  const store = new MemoryStore();
  return buildApp({
    service: new GameService(store),
    store,
    config: { port: 0, store: 'memory', databaseUrl: null, quiet: true },
  });
}

describe('http layer', () => {
  it('takes a POST with no body and no content-type', async () => {
    const app = makeApp();
    const ada = (await app.inject({ method: 'POST', url: '/api/players', payload: { name: 'Ada' } }).then((r) => r.json())) as {
      token: string;
    };
    const bob = (await app.inject({ method: 'POST', url: '/api/players', payload: { name: 'Bob' } }).then((r) => r.json())) as {
      token: string;
    };
    const table = await app.inject({
      method: 'POST',
      url: '/api/tables',
      headers: { authorization: `Bearer ${ada.token}` },
      payload: { maxSeats: 2 },
    });
    const { tableId, joinCode } = table.json() as { tableId: string; joinCode: string };

    const asJson = await app.inject({
      method: 'POST',
      url: `/api/tables/${tableId}/join`,
      headers: { authorization: `Bearer ${bob.token}`, 'content-type': 'application/json' },
    });
    assert.equal(asJson.statusCode, 200);

    const byCode = await app.inject({
      method: 'POST',
      url: `/api/tables/by-code/${joinCode}/join`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert.equal(byCode.statusCode, 200);

    const bad = await app.inject({
      method: 'POST',
      url: `/api/tables/${tableId}/join`,
      headers: { authorization: `Bearer ${bob.token}`, 'content-type': 'application/json' },
      payload: 'not json',
    });
    assert.equal(bad.statusCode, 400);
    await app.close();
  });

  it('still validates a body when the endpoint needs one', async () => {
    const app = makeApp();
    const ada = (await app.inject({ method: 'POST', url: '/api/players', payload: { name: 'Ada' } }).then((r) => r.json())) as {
      token: string;
    };
    const table = await app.inject({ method: 'POST', url: '/api/tables', headers: { authorization: `Bearer ${ada.token}` } });
    const { tableId } = table.json() as { tableId: string };
    const started = await app.inject({ method: 'POST', url: `/api/tables/${tableId}/start`, headers: { authorization: `Bearer ${ada.token}` } });
    assert.equal(started.statusCode, 400);

    const acted = await app.inject({
      method: 'POST',
      url: `/api/tables/${tableId}/actions`,
      headers: { authorization: `Bearer ${ada.token}`, 'content-type': 'application/json' },
    });
    assert.equal(acted.statusCode, 400);
    await app.close();
  });

  // inject 会绕过 Fastify 的 content-type 查找，415 这类错误只有在真 socket 上才暴露，
  // 而 415 恰好是 agent 用 requests/httpx 最容易踩到的一条。
  it('accepts any content-type over a real socket', async () => {
    const app = makeApp();
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const post = (path: string, init?: RequestInit) => fetch(base + path, init);

    const token = async (name: string) =>
      (
        await post('/api/players', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        }).then((r) => r.json())
      ).token as string;
    const ada = await token('Ada');
    const bob = await token('Bob');
    const created = await post('/api/tables', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ada}` },
      body: JSON.stringify({ maxSeats: 2 }),
    }).then((r) => r.json());
    const tableId = created.tableId as string;
    const auth = { authorization: `Bearer ${bob}` };

    const cases: [string, Record<string, string> | undefined][] = [
      [undefined, undefined],
      ['application/x-www-form-urlencoded', { 'content-type': 'application/x-www-form-urlencoded' }],
      ['text/plain', { 'content-type': 'text/plain' }],
    ];
    for (const [label, headers] of cases) {
      const res = await post(`/api/tables/${tableId}/join`, { method: 'POST', headers: { ...auth, ...headers }, body: '' });
      assert.equal(res.status, 200, `content-type ${label} should join`);
    }
    assert.equal(
      (await post(`/api/tables/${tableId}/join`, { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: 'nope' })).status,
      400,
    );
    await app.close();
  });
});
