import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config';
import { createStore } from '../src/store';
import { GameService } from '../src/service';
import { buildApp, initStore } from '../src/server';

/**
 * Vercel 的 Node 函数不能 listen，请求要直接喂给 Fastify。
 * 一个热实例跨请求复用同一条 Neon 连接，冷启动才重新建连。
 */
let pending: Promise<FastifyInstance> | null = null;

async function create(): Promise<FastifyInstance> {
  const config = loadConfig();
  const store = createStore(config);
  await initStore(store);
  return buildApp({ service: new GameService(store), store, config });
}

export default async function holdem(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!pending) {
    // 建连失败不能把这个实例永久留着，否则热实例会一直 500
    pending = create().catch((err) => {
      pending = null;
      throw err;
    });
  }
  const app = await pending;
  await app.ready();

  // rewrite 之后 Vercel 可能把 req.url 换成目标路径，原始路径在这个头里
  const proxied = req.headers['x-vercel-proxied-url'];
  if (typeof proxied === 'string' && proxied.startsWith('http')) {
    const url = new URL(proxied);
    req.url = url.pathname + url.search;
  }
  // Vercel 的 Node 函数不能 listen，只能把请求直接喂给 Fastify 的 router
  app.routing(req, res);
}
