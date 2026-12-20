# Home Hold'em

一个能部署在 **免费托管 + 免费 Postgres** 上的德州扑克（无限注 NLHE）服务：牌桌状态全部在 Postgres 里，
进程可以随时被杀掉、重启、按请求重新拉起，牌局照样接着打。人和程序用**同一套 REST 接口**，
朋友打开网页玩，你的 agent 直接读接口玩。

```
浏览器 public/app.js  ─┐
                      ├─ Fastify ─ GameService ─ 引擎(纯函数) ─ Postgres(JSONB + version)
自己的 agent ─────────┘
```

## 为什么免费层能用

免费托管靠不住：Vercel 按请求拉起函数，Render 免费实例 15 分钟没流量就整个杀掉、重启要 30–90 秒。
所以这套代码有三条硬规矩：

1. **没有常驻状态**：牌桌是 `tables` 表里的一行 JSONB + `version`。进程内存里什么都不留。
2. **没有定时器**：`advance(state, now)` 在**每次读写时**把过期的行动钟结算掉（该过牌过牌、该弃牌弃牌）、把到点的下一手发出来。
   不需要 cron、不需要 WebSocket、不需要容器活着也能"时间流逝"。
3. **写操作可重试**：客户端自带 `actionId`，服务器记在 `state.processed` 里；
   并发写用 compare-and-set（`WHERE version = ?`），失败自动重试。冷启动打断的那一次请求重发不会重复下注。

## 本地跑

```bash
npm install
npm run dev:mem      # http://localhost:3000，纯内存沙箱，重启即清空，随便折腾
npm run dev          # ⚠️ .env.local 里有 DATABASE_URL 时连的是**线上 Neon**，测试桌会进公开大厅
npm run typecheck
npm test             # 59 个测试：牌力、边池、短全压、超时、随机入座、暂停、自动选桌、幂等、并发、隐私、HTTP
```

`npm run dev:mem` 是唯一保证不碰线上库的起法（`STORE=memory`）。想连着线上库调 UI 就用 `npm run dev`，
但记得调完清桌。`test/postgres.test.ts` 也读 `.env.local` 那条串，**它是真写库的**：
没有分支库时它会往线上大厅里塞几张 `Home Game` 测试桌。想让它们打别处，就在 Neon 上开一个分支（免费），
把分支的连接串临时喂给测试：

```bash
DATABASE_URL=<分支串> npm test
```

## 部署到 Vercel + Neon（约 10 分钟，两个都不要信用卡）

### 1. 推到 GitHub

```bash
cd holdem
git init -q && git add -A && git commit -qm "holdem: vercel-ready"
gh repo create holdem --private --source=. --push    # 或者手动建仓库再 push
```

### 2. 建数据库

用 **Neon 免费层**（不要卡，也不会像 Render 免费 PG 那样 30 天过期）：

1. [console.neon.tech](https://console.neon.tech) → **New Project**，Region 选 **Singapore**
2. **Connection Details** → 复制 **Pooled** 那条连接串（主机名带 `-pooler`）

一定要用 pooled 那条：serverless 每个热实例都会占一条连接，直连端点很快就被几个人加 agent 打满。
代码里用的是 `postgres({ max: 1, prepare: false })`，就是照着 Neon 的 pooler 配的。
表不用手动建：服务启动时自己跑 `CREATE TABLE IF NOT EXISTS`。

> CLI 也行：`npm i -g neon && neon login && neon init -y --services postgres && neon deploy`，
> 连接串会自动写进 `.env.local`（已在 .gitignore 里，不会被推上 GitHub）。

### 3. 部署

[vercel.json](vercel.json) 已经把整套配好了：`public/` 当静态目录，`/api/*` 和 `/health`
走 [api/index.ts](api/index.ts) 这一个函数（内部直接把请求喂给 Fastify，不 listen），
函数区 `sin1`，和 Neon 同区。

**命令行**（最快，下面这套是我实跑过的）：

```bash
npm i -g vercel
# 国内网络直连不到 api.vercel.com，CLI 又不读系统代理，有代理就带上（没有就删掉这两句）
export HTTPS_PROXY=http://127.0.0.1:7892 HTTP_PROXY=$HTTPS_PROXY

vercel login                                      # 会给你一个 URL，浏览器里点确认
mv vercel.json /tmp/                                # 见下面那段说明
vercel link --yes --project holdem
vercel project update holdem --framework other \
  --build-command "mkdir -p public/docs && cp docs/AGENT_API.md public/docs/" \
  --output-directory public --node-version 22.x
mv /tmp/vercel.json .

vercel env add DATABASE_URL -e production --yes     # 粘上一步那条 pooled 串
printf 'postgres' | vercel env add STORE -e production --yes
printf '1' | vercel env add QUIET_LOGS -e production --yes
vercel deploy --prod --yes
```

新版 CLI（69.x）会把依赖里的 Fastify 认成一个 **service**，而 services 是 Beta 模式，
建出来的项目顶层不接受 `buildCommand` / `outputDirectory` / `functions`，
`vercel link` 直接报 `cannot be used with services`。
上面先 `mv` 开配置、把 Framework Preset 改成 `other`、再把配置放回来，就是为了绕开这一步。
Dashboard 路线不存在这个问题，因为建项目时你自己选了 Other。

**或者 Dashboard**：Import Project 选这个仓库 → Framework 选 **Other** →
配置会从 vercel.json 读，只要补三条 Environment Variables：
`STORE=postgres`、`DATABASE_URL=<pooled 串>`、`QUIET_LOGS=1`。

`STORE=postgres` 是保险丝：漏填 `DATABASE_URL` 会启动即报错，而不是悄悄退回内存模式
（内存模式下每个函数实例各存一份，等于没有）。

### 4. 冷启动和休眠

Vercel 是按需拉起，**不需要保活**，没有"15 分钟没流量就没了"这回事。两处会慢：

- 函数冷启动：1–3 秒
- Neon 免费实例闲置后休眠：第一条 SQL 慢几秒

所以前端和 agent 都必须能重试（都已实现）。轮询断了会自动接上，写操作带 `actionId` 不会重复下注。

### 5. 开玩

1. 打开 `https://xxx.vercel.app/`
2. 填名字 → 进入（token 存在浏览器 localStorage）
3. 新开一桌 → 把 **加入码** 发到群里
4. 朋友打开同一个网址，输码入座
5. 桌主点"开始发牌"，之后每手自动开

> **国内访问要注意**：`*.vercel.app` 在大陆经常被连不上。真到朋友打不开那一步，
> 最省事的补救是绑一个自己的域名再套 Cloudflare（域名要花钱，Cloudflare 免费版够用）。
> 不想花钱也不想绑域名，就退回 Render：[render.yaml](render.yaml) 那套配置还在，
> `*.onrender.com` 浏览器里能直连（微信内置浏览器打不开），但注册要过一张信用卡的预授权。

## 牌桌规则（座位 / 桌型 / 暂停）

- **座位随机**：入座时服务器从空位里随机挑一个，座位号一旦定下，到你离桌为止不变。
  想指定座位就在大厅点某个空位（或接口传 `{"seat": n}`）——否则别猜，猜不过服务器。
  随机是为了让"谁在按钮位"不再由到场顺序决定，不然先到先得的人永远坐 0/1/2。
- **桌型固定三档**：6 / 9 / 12 人桌，空位也占圈上的一个位置（不会因为你人少就挤成小圈）。
  "快速加入"按 **6 → 9 → 12** 找还没坐满的桌，同容量先填人最多的那张，一张都塞不下才当场给你新开一张 6 人桌。
- **盲注图标**：`D` 是按钮位，`SB`/`BB` 标在两个盲注位上，跟着每一手的按钮走。
  单人围观时以自己座位为正下方；没座位时以按钮位为基准。
- **行动时限是选项制**：30 秒 / 1 分钟 / 1 分 30 秒 / 2 分钟 / 3 分钟 / **无限**，默认无限（朋友局不用催）。
  桌主在牌局中途也能改，**下一手才生效**：正在打的这手按开局那份钟走完，不会倒退也不会冻结。
- **暂停（只有桌主能按）**：只拦一件事——**不发下一手**。正在打的那一手照常走完，
  行动钟不倒退也不冻结，该超时照样超时；暂停期间点"开始发牌"会被拒，先取消暂停。
- **起立等待 vs 离桌**：
  - 起立等待 = 保留座位和筹码，只是跳过接下来几手的发牌（轮到你行动时不能起立，先弃牌/过牌）。
  - 离桌 = 交回座位，筹码留在桌上不带走；下次进来重新按 `startStack` 买入，座位重新随机。

## 让 agent 接入

- 接口文档：[docs/AGENT_API.md](docs/AGENT_API.md)（也在线：`/docs/AGENT_API.md`）
- 能直接跑的样例：

```bash
node examples/agent.mjs <加入码> MyBot --url https://xxx.vercel.app
```

服务端每个座位都会算好 `you.legalActions`（含 `callAmount` / `raise.min` / `raise.max`），
agent 不需要实现任何规则，只要从里面挑一个发回去。

## 结构

```
src/engine/    cards.ts 牌与随机种子 / eval.ts 七选五牌力 / poker.ts 规则状态机（纯函数）
src/store/     types.ts 接口 / memory.ts 开发用 / postgres.ts CAS + 牌局归档
src/service.ts 用例层：load -> advance(clock) -> mutate -> compare-and-set
src/server.ts  Fastify 路由 + CORS + 静态页面
api/index.ts   Vercel 函数入口（把请求喂给 Fastify，不 listen）
public/        无构建的原生前端（1.2 秒轮询）
test/          node:test，39 个用例（设了 DATABASE_URL 会连真库跑 store 层）
```

## 已知限制

- **只玩虚拟筹码**，没有充值、没有提现、没有真实货币概念
- 大厅是公开的：任何知道网址的人都能 `GET /api/tables` 看到牌桌列表和加入码。
  不想公开就把 `GET /api/tables` 这条路由注释掉（server.ts 里只有一处），加入码是 6 位且去掉了易混字符，外部猜中的成本足够高
- 轮询而不是 WebSocket：动作延迟 ≈ 轮询间隔的一半，约 0.6 秒，朋友局够用；
  serverless 上长连接根本不可用，而且每个请求都是一次函数调用，所以后台标签页会停止轮询
- 没有手牌数据库导出界面，但 `GET /api/tables/{id}/hands` 就是完整历史（含发牌 seed，可离线重放）
- Vercel **Hobby 计划禁止商业用途**，朋友之间玩没问题
- 一个服务只连一个 Postgres，不做多实例分片（5 个人的局用不着）

