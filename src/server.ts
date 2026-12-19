import path from 'node:path';
import { readFile } from 'node:fs/promises';
import Fastify, { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { loadConfig, AppConfig } from './config';
import { createStore } from './store';
import { Actor, GameService, NotSeatedError } from './service';
import { ConflictError, NotFoundError, StaleError, Store } from './store/types';
import { RuleError } from './engine/poker';

export class UnauthorizedError extends Error {
  statusCode = 401;
}

export interface AppDeps {
  service: GameService;
  store: Store;
  config: AppConfig;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { service, store, config } = deps;
  const app = Fastify({ logger: !config.quiet, disableRequestLogging: config.quiet });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('access-control-allow-origin', '*');
    reply.header('access-control-allow-headers', 'authorization,content-type');
    reply.header('access-control-allow-methods', 'GET,POST,PATCH,OPTIONS');
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });

  const actorOf = async (req: FastifyRequest): Promise<Actor> => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
    if (!token) throw new UnauthorizedError('missing Authorization: Bearer <token>');
    try {
      return await store.resolveToken(token);
    } catch {
      throw new UnauthorizedError('unknown token');
    }
  };

  const maybeActor = async (req: FastifyRequest): Promise<Actor | null> =>
    req.headers.authorization ? actorOf(req) : null;

  app.setErrorHandler((err, req, reply) => {
    const e = err as { code?: string; message: string; statusCode?: number; validation?: unknown };
    const status =
      e instanceof UnauthorizedError || e.statusCode === 401
        ? 401
        : e instanceof NotFoundError || e.code === 'FST_ERR_NOT_FOUND'
          ? 404
          : e instanceof NotSeatedError || e instanceof StaleError || e instanceof ConflictError
            ? 409
            : e instanceof RuleError || e.validation
              ? 400
              : 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({
      error: e instanceof StaleError ? 'conflict' : status >= 500 ? 'internal' : 'rejected',
      message: e.message,
      retryable: e instanceof StaleError,
    });
  });

  app.get('/health', async () => ({ ok: true, store: config.store, uptime: Math.round(process.uptime()) }));

  app.post(
    '/api/players',
    { schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 24 } } } } },
    async (req, reply) => {
      const { name } = req.body as { name: string };
      return reply.code(201).send(await service.registerPlayer(name));
    },
  );

  app.get('/api/players/me', async (req) => ({ ...(await actorOf(req)), tokenNote: 'token is not returned again' }));

  app.get('/api/tables', async () => ({ tables: await service.listTables() }));

  app.post(
    '/api/tables',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 40 },
            maxSeats: { type: 'integer', minimum: 2, maximum: 9 },
            smallBlind: { type: 'integer', minimum: 1 },
            bigBlind: { type: 'integer', minimum: 2 },
            ante: { type: 'integer', minimum: 0 },
            startStack: { type: 'integer', minimum: 1 },
            actionSeconds: { type: 'integer', minimum: 5, maximum: 120 },
            betweenHandSeconds: { type: 'integer', minimum: 0, maximum: 300 },
            autoDealNextHand: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await actorOf(req);
      return reply.code(201).send(await service.createTable(actor, (req.body ?? {}) as never));
    },
  );

  const tableParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 32 } } };
  const codeParams = { type: 'object', required: ['code'], properties: { code: { type: 'string', minLength: 3, maxLength: 8 } } };

  app.get('/api/tables/:id', { schema: { params: tableParams } }, async (req) =>
    service.view((req.params as { id: string }).id, await maybeActor(req)),
  );
  app.get('/api/tables/by-code/:code', { schema: { params: codeParams } }, async (req) =>
    service.viewByCode((req.params as { code: string }).code.toUpperCase(), await maybeActor(req)),
  );

  const joinSchema = {
    params: tableParams,
    body: { type: 'object', properties: { seat: { type: 'integer', minimum: 0, maximum: 8 } } },
  };
  app.post('/api/tables/:id/join', { schema: joinSchema }, async (req) =>
    service.join((req.params as { id: string }).id, await actorOf(req), (req.body as { seat?: number })?.seat),
  );
  app.post(
    '/api/tables/by-code/:code/join',
    { schema: { params: codeParams, body: joinSchema.body } },
    async (req) => {
      const table = await store.findTableByCode((req.params as { code: string }).code.toUpperCase());
      return service.join(table.id, await actorOf(req), (req.body as { seat?: number })?.seat);
    },
  );

  app.post('/api/tables/:id/start', { schema: { params: tableParams } }, async (req) =>
    service.start((req.params as { id: string }).id, await actorOf(req)),
  );
  app.post('/api/tables/:id/leave', { schema: { params: tableParams } }, async (req) =>
    service.leave((req.params as { id: string }).id, await actorOf(req)),
  );
  app.post('/api/tables/:id/reset', { schema: { params: tableParams } }, async (req) =>
    service.reset((req.params as { id: string }).id, await actorOf(req)),
  );

  app.post(
    '/api/tables/:id/sitout',
    { schema: { params: tableParams, body: { type: 'object', properties: { value: { type: 'boolean' } } } } },
    async (req) => service.sitOut((req.params as { id: string }).id, await actorOf(req), (req.body as { value?: boolean })?.value !== false),
  );
  app.post(
    '/api/tables/:id/refill',
    { schema: { params: tableParams, body: { type: 'object', required: ['amount'], properties: { amount: { type: 'integer', minimum: 0, maximum: 10000000 } } } } },
    async (req) => service.refill((req.params as { id: string }).id, await actorOf(req), (req.body as { amount: number }).amount),
  );

  app.post(
    '/api/tables/:id/actions',
    {
      schema: {
        params: tableParams,
        body: {
          type: 'object',
          required: ['type'],
          properties: {
            type: { type: 'string', enum: ['fold', 'check', 'call', 'raise', 'all_in'] },
            to: { type: 'integer', minimum: 0 },
            actionId: { type: 'string', maxLength: 40 },
          },
        },
      },
    },
    async (req) => service.act((req.params as { id: string }).id, await actorOf(req), req.body as never),
  );

  app.get(
    '/api/tables/:id/hands',
    { schema: { params: tableParams, querystring: { type: 'object', properties: { limit: { type: 'integer' }, before: { type: 'integer' } } } } },
    async (req) => {
      const q = req.query as { limit?: string; before?: string };
      return { hands: await service.history((req.params as { id: string }).id, Number(q.limit ?? 20), q.before ? Number(q.before) : null) };
    },
  );
  app.get(
    '/api/tables/:id/hands/:handNo',
    { schema: { params: { ...tableParams, required: ['id', 'handNo'], properties: { ...tableParams.properties, handNo: { type: 'integer' } } } } },
    async (req) => {
      const { id, handNo } = req.params as { id: string; handNo: string };
      return service.hand(id, Number(handNo));
    },
  );

  app.register(fastifyStatic, { root: path.join(__dirname, '..', 'public'), prefix: '/' });

  // 纯文本返回，浏览器里直接能看，不会变成下载
  const doc = path.join(__dirname, '..', 'docs', 'AGENT_API.md');
  app.get('/docs/AGENT_API.md', async (_req, reply) => reply.type('text/plain; charset=utf-8').send(await readFile(doc, 'utf8')));
  app.get('/docs/', async (_req, reply) => reply.redirect('/docs/AGENT_API.md', 302));

  return app;
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const store = createStore(config);
  if (config.store === 'memory') {
    console.warn('[holdem] memory store: 容器一重启牌桌和 token 全没了，只适合本地开发');
  }
  await initStore(store);
  const app = buildApp({ service: new GameService(store), store, config });

  const shutdown = async (signal: string) => {
    if (!config.quiet) console.log(`[holdem] ${signal}, closing`);
    await app.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.port, host: '0.0.0.0' });
}

/** Neon wakes slowly after the free tier suspends it, so the first connection often fails */
async function initStore(store: Store, attempts = 4): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      await store.init();
      return;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** i));
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[holdem] failed to start', err);
    process.exit(1);
  });
}
