import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import Fastify, { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { loadConfig, AppConfig } from './config';
import { createStore } from './store';
import { Actor, GameService, NotSeatedError } from './service';
import { ConflictError, NotFoundError, StaleError, Store } from './store/types';
import { CLOCK_OPTIONS, RuleError } from './engine/poker';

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
  // QUIET_LOGS 只降级别、不关 logger：关了就等于把 500 的错误也一起丢掉，
  // 而 serverless 上 stderr 是唯一的日志出口。
  const app = Fastify({ logger: config.quiet ? { level: 'error' } : true });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('access-control-allow-origin', '*');
    reply.header('access-control-allow-headers', 'authorization,content-type');
    reply.header('access-control-allow-methods', 'GET,POST,PATCH,OPTIONS');
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });

  // 空 body 也要能用：`curl -X POST .../api/tables/x/join` 是最自然的调法。
  // 完全不带 content-type 的请求根本不走 parser，body 停在 undefined，所以还要补一个 hook。
  // requests / httpx 这类客户端传 data={} 时会顺手带上 x-www-form-urlencoded，
  // 对一套开放给别人的 agent 接口来说 415 太难懂，所以未知类型一律按文本读。
  for (const type of ['application/json', 'text/plain', '*'] as const) {
    app.addContentTypeParser(type, { parseAs: 'string' }, (_req, body, done) => {
      const text = (body ?? '').toString().trim();
      if (!text) return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch {
        done(Object.assign(new Error('body is not valid json'), { statusCode: 400 }));
      }
    });
  }
  app.addHook('preValidation', async (req) => {
    if (req.body === undefined) req.body = {};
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
    const declared = typeof e.statusCode === 'number' ? e.statusCode : undefined;
    const status =
      e instanceof UnauthorizedError || declared === 401
        ? 401
        : e instanceof NotFoundError || e.code === 'FST_ERR_NOT_FOUND'
          ? 404
          : e instanceof NotSeatedError || e instanceof StaleError || e instanceof ConflictError
            ? 409
            : e instanceof RuleError || e.validation || (declared !== undefined && declared < 500)
              ? (declared ?? 400)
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
            maxSeats: { type: 'integer', minimum: 2, maximum: 12 },
            smallBlind: { type: 'integer', minimum: 1 },
            bigBlind: { type: 'integer', minimum: 2 },
            ante: { type: 'integer', minimum: 0 },
            startStack: { type: 'integer', minimum: 1 },
            actionSeconds: { type: 'integer', enum: CLOCK_OPTIONS },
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
    body: { type: 'object', properties: { seat: { type: 'integer', minimum: 0, maximum: 11 } } },
  };
  app.post('/api/tables/:id/join', { schema: joinSchema }, async (req) =>
    service.join((req.params as { id: string }).id, await actorOf(req), (req.body as { seat?: number })?.seat),
  );
  // 快速入座：座位由服务器随机分配，桌型由服务器按人数挑最小的空桌，全满才新开一桌
  app.post('/api/tables/auto-join', async (req, reply) => {
    const result = await service.autoJoin(await actorOf(req));
    return reply.code(result.created ? 201 : 200).send(result);
  });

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
    '/api/tables/:id/pause',
    { schema: { params: tableParams, body: { type: 'object', properties: { value: { type: 'boolean' } } } } },
    async (req) => service.pause((req.params as { id: string }).id, await actorOf(req), (req.body as { value?: boolean })?.value !== false),
  );
  app.post(
    '/api/tables/:id/clock',
    {
      schema: {
        params: tableParams,
        body: { type: 'object', required: ['seconds'], properties: { seconds: { type: 'integer', enum: CLOCK_OPTIONS } } },
      },
    },
    async (req) => service.clock((req.params as { id: string }).id, await actorOf(req), (req.body as { seconds: number }).seconds),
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

  // Vercel 的函数包只带被 import 的代码，public/ 和 docs/ 不在里面，
  // 静态文件交给平台发（vercel.json）。缺目录还硬注册会让整个 app 起不来。
  const publicRoot = path.join(__dirname, '..', 'public');
  if (existsSync(publicRoot)) {
    app.register(fastifyStatic, { root: publicRoot, prefix: '/' });
    // 纯文本返回，浏览器里直接能看，不会变成下载
    const doc = path.join(__dirname, '..', 'docs', 'AGENT_API.md');
    app.get('/docs/AGENT_API.md', async (_req, reply) => reply.type('text/plain; charset=utf-8').send(await readFile(doc, 'utf8')));
    app.get('/docs/', async (_req, reply) => reply.redirect('/docs/AGENT_API.md', 302));
  }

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
export async function initStore(store: Store, attempts = 4): Promise<void> {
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
