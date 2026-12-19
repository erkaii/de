# Home Hold'em

一个能部署在 **Render 免费层** 的德州扑克（无限注 NLHE）服务：牌桌状态全部在 Postgres 里，
容器可以随时被杀掉、重启、换机器，牌局照样接着打。人和程序用**同一套 REST 接口**，
朋友打开网页玩，你的 agent 直接读接口玩。

```
浏览器 public/app.js  ─┐
                      ├─ Fastify ─ GameService ─ 引擎(纯函数) ─ Postgres(JSONB + version)
自己的 agent ─────────┘
```

## 为什么免费层能用

Render 免费实例 15 分钟没流量就整个杀掉，重启要 30–90 秒。所以这套代码有三条硬规矩：

1. **没有常驻状态**：牌桌是 `tables` 表里的一行 JSONB + `version`。进程内存里什么都不留。
2. **没有定时器**：`advance(state, now)` 在**每次读写时**把过期的行动钟结算掉（该过牌过牌、该弃牌弃牌）、把到点的下一手发出来。
   不需要 cron、不需要 WebSocket、不需要容器活着也能"时间流逝"。
3. **写操作可重试**：客户端自带 `actionId`，服务器记在 `state.processed` 里；
   并发写用 compare-and-set（`WHERE version = ?`），失败自动重试。冷启动打断的那一次请求重发不会重复下注。

## 本地跑

```bash
npm install
npm run dev          # http://localhost:3000，内存模式
npm test             # 34 个测试：牌力、边池、短全压、超时、幂等、并发、隐私
npm run typecheck
```

## 部署到 Render（约 10 分钟）

### 1. 推到 GitHub

```bash
cd holdem
git init -q && git add -A && git commit -qm "holdem: render-ready"
gh repo create holdem --private --source=. --push    # 或者手动建仓库再 push
```

### 2. 建数据库（先建库，再建服务）

用 **Neon 免费层**：不要信用卡，也不会像 Render 免费 PG 那样 30 天过期。

1. [console.neon.tech](https://console.neon.tech) 注册 → **New Project**（Region 选 Singapore，跟服务同区）
2. 在 project 的 **Connection Details** 里复制 **pooled** 连接串 —— 主机名带 `-pooler` 的那一条
3. 粘贴到别处备用，里面有密码，别发到群里

代码里用的是 `postgres({ max: 1, prepare: false })`，就是照着 Neon 的 pooler 配的。
表不用手动建：服务启动时自己跑 `CREATE TABLE IF NOT EXISTS`。
Neon 免费实例闲置后会休眠，第一次请求慢几秒，[src/server.ts](src/server.ts) 里已经内置 4 次指数退避重连。

### 3. 建 Web Service

Render 控制台 → **New → Web Service** → 选这个仓库，然后：

| 项 | 值 |
| --- | --- |
| Build command | `npm install && npm run build` |
| Start command | `npm start` |
| Instance Type | **Free**（0.1 CPU / 512MB） |
| Region | Singapore |
| Health Check Path | `/health` |

Environment 里加三条：

```
STORE=postgres
DATABASE_URL=<上一步那条 pooled 连接串>
QUIET_LOGS=1
```

`STORE=postgres` 是保险丝：漏填 `DATABASE_URL` 会启动即报错，而不是悄悄退回内存模式（那样一重启牌桌就没了）。

> [render.yaml](render.yaml) 里写的是同一套配置，想一键建就 **New → Blueprint** 选这个仓库，
> 建完再把 `DATABASE_URL` 粘进环境变量。**别选 Render 自带的免费 Postgres**：每个 workspace 只让有 1 个、
> 30 天到期后再等 14 天就直接删，牌桌和 token 会一起没。

### 4. 保活（不然每 15 分钟就要等冷启动）

任选一个：

- **Cloudflare Worker + Cron**（推荐，免费且不会被自动关）：把
  [deploy/keepalive-worker.js](deploy/keepalive-worker.js) 贴进 Workers，改 URL，
  Triggers 里加 Cron `*/10 * * * *`。
- **GitHub Actions**：把 [.github/workflows/keepalive.yml](.github/workflows/keepalive.yml) 留在仓库里，
  在仓库 Settings → Secrets and variables → Actions → Variables 加 `HOLDEM_URL = https://xxx.onrender.com`。
  注意：私有仓库 60 天无 push 时 GitHub 会暂停定时任务。

保活只保证容器不被回收；**部署、以及保活断掉的时刻仍会冷启动**，
所以前端和 agent 都必须能重试（都已实现）。

### 5. 开玩

1. 打开 `https://xxx.onrender.com/`，第一次会等 30–90 秒冷启动
2. 填名字 → 进入（token 存在浏览器 localStorage）
3. 新开一桌 → 把 **加入码** 发到群里
4. 朋友打开同一个网址，输码入座
5. 桌主点"开始发牌"，之后每手自动开

> 中国大陆访问 `*.onrender.com` 一般可以直连，但速度看运营商脸色。真不行就套一层 Cloudflare
> （Workers 免费反代，或给 Render 挂自定义域名 + Cloudflare CDN）。

## 让 agent 接入

- 接口文档：[docs/AGENT_API.md](docs/AGENT_API.md)（也在线：`/docs/AGENT_API.md`）
- 能直接跑的样例：

```bash
node examples/agent.mjs <加入码> MyBot --url https://xxx.onrender.com
```

服务端每个座位都会算好 `you.legalActions`（含 `callAmount` / `raise.min` / `raise.max`），
agent 不需要实现任何规则，只要从里面挑一个发回去。

## 结构

```
src/engine/    cards.ts 牌与随机种子 / eval.ts 七选五牌力 / poker.ts 规则状态机（纯函数）
src/store/     types.ts 接口 / memory.ts 开发用 / postgres.ts CAS + 牌局归档
src/service.ts 用例层：load -> advance(clock) -> mutate -> compare-and-set
src/server.ts  Fastify 路由 + CORS + 静态页面
public/        无构建的原生前端（1.2 秒轮询）
test/          node:test，34 个用例
```

## 已知限制

- **只玩虚拟筹码**，没有充值、没有提现、没有真实货币概念
- 大厅是公开的：任何知道网址的人都能 `GET /api/tables` 看到牌桌列表和加入码。
  不想公开就把 `GET /api/tables` 这条路由注释掉（server.ts 里只有一处），加入码是 6 位且去掉了易混字符，外部猜中的成本足够高
- 轮询而不是 WebSocket：动作延迟 ≈ 轮询间隔的一半，约 0.6 秒，朋友局够用；
  Render 免费层撑不住长连接
- 没有手牌数据库导出界面，但 `GET /api/tables/{id}/hands` 就是完整历史（含发牌 seed，可离线重放）
- 一个容器只服务一张 Postgres，不做多实例分片（5 个人的局用不着）
