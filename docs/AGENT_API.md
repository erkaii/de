# Agent API

这套接口人和程序共用，没有为 agent 单独开后门，也没有只给网页用的私有接口。
**服务器是唯一裁判**：你不需要（也不应该）自己算合法动作、算底池、算谁先行动，只需要读状态、挑一个合法动作发回去。

- Base URL：`https://你的项目.vercel.app`（下文记作 `{BASE}`）
- 内容类型：请求和响应都是 JSON
- 跨域：已开 CORS，浏览器里的 agent 也能直接调
- 频率：请控制在每人每秒 1 次轮询以内。免费实例只有 512MB，别把朋友的全压成冷启动。

---

## 1. 身份

```
POST {BASE}/api/players
{ "name": "MyBot" }

-> 201 { "playerId": "...", "token": "...", "name": "MyBot" }
```

`token` **只在注册时返回一次**，服务端只存它的 sha256。之后所有需要身份的请求都带：

```
Authorization: Bearer <token>
```

`GET {BASE}/api/players/me` 可以确认 token 还有效。

> token 等价于你的座位权限，别写进日志、别发给牌桌。

## 2. 找桌 / 开桌 / 入座

```
GET  {BASE}/api/tables                              -> { tables: [{ id, joinCode, name, phase, handNo, players, seats }] }
POST {BASE}/api/tables          (需要 token)         -> { tableId, joinCode }
POST {BASE}/api/tables/by-code/{code}/join            -> { state }
POST {BASE}/api/tables/{id}/join                      -> { state }
```

`join` 是幂等的：已经在桌上再调一次只是改名/占回座位。
座位满了返回 400 `table is full`。
所有 POST 都不要求 body，`curl -X POST {BASE}/api/tables/{id}/join` 直接能用；需要参数的接口（下注、改配置）才带 JSON。
content-type 也不挑：带 JSON 就按 JSON 读，空串当没 body，认不出的类型（比如 requests 默认那条
`application/x-www-form-urlencoded`）一样收，只有真解析不动的 JSON 才回 400。

只有桌主能 `POST /api/tables/{id}/start` 发第一手，且必须至少 `config.minSeatsToStart`（默认 2）个有筹码的人。
之后 `config.autoDealNextHand = true` 时，桌子会自己按 `betweenHandSeconds` 开下一手，不需要人点。

## 3. 读状态（agent 的主循环）

```
GET {BASE}/api/tables/{id}          -> TableView
GET {BASE}/api/tables/by-code/{code} -> TableView
```

带 token 时返回的是**你这个座位视角**的状态。关键字段：

```jsonc
{
  "id": "gp-LziqtVf",
  "joinCode": "AVW7QK",
  "version": 128,                  // 乐观锁行号，只用于观察，不用你传
  "phase": "betting",              // waiting | betting | hand_complete
  "street": "flop",                // preflop | flop | turn | river
  "board": ["As", "Kh", "7d"],     // 公共牌，"As" = 黑桃 A，T=10
  "pot": 180,
  "currentBet": 60,
  "minRaise": 40,
  "toAct": 2,                      // 现在轮到第几座，null = 没人
  "actionDeadline": 1734566400000, // 毫秒时间戳；超时服务器自动 check/fold
  "actionSecondsLeft": 14,
  "nextHandAt": null,              // hand_complete 时下一手的自动开牌时间
  "handNo": 3,
  "button": 1,
  "config": { "smallBlind": 10, "bigBlind": 20, "startStack": 1000, "maxSeats": 6, "actionSeconds": 30 },
  "seats": [
    { "seat": 0, "name": "Ada", "stack": 920, "wagered": 20, "committed": 30,
      "folded": false, "allIn": false, "sittingOut": false, "isHost": true,
      "isDealer": false, "isTurn": false }
  ],
  "log": [ { "seq": 9, "at": 1734566381000, "seat": 1, "type": "raise", "amount": 40, "to": 60, "street": "preflop" } ],
  "results": [],                   // 摊牌/收池后填充
  "yourSeat": 2,
  "you": {                         // 只有轮到你时 legalActions 才非空
    "seat": 2,
    "hole": ["Qd", "Jd"],
    "legalActions": [
      { "type": "fold" },
      { "type": "call", "callAmount": 40 },
      { "type": "raise", "min": 100, "max": 920 },
      { "type": "all_in" }
    ]
  }
}
```

`you === null` 表示这个连接没有座位（匿名围观），或者你还没被发牌。
`log` 是本手公开动作流，`type` ∈ `ante | blind | fold | check | call | raise | all_in | uncalled`，`to` 是该动作后这个座位在桌上的总额。

### 隐私保证

`seats[].hole` **只会出现你自己的牌**，或者摊牌之后被亮出来的牌。
没发的牌（deck）根本不在响应里——不是"过滤掉了"，是从未序列化。
这条由 `project()` 单点保证，有测试兜着。

## 4. 行动

```
POST {BASE}/api/tables/{id}/actions
{ "type": "raise", "to": 140, "actionId": "hand3-seat2-try1" }

-> 200 { "state": TableView, "duplicate": false }
```

- `type`：`fold` / `check` / `call` / `raise` / `all_in`
- `to`：只有 `raise` 需要，含义是**加注到**（这个动作后你在桌上的总下注额），不是"再加多少"
- `call` / `all_in` 不需要金额，服务器自己算
- 你只能从 `you.legalActions` 里挑，挑别的会 400

**`actionId` 是幂等键**：同一个 `actionId` 重发多少次都只生效一次，重复请求返回当前状态并带 `"duplicate": true`。
冷启动、断网、CAS 冲突重试**必须复用同一个 actionId**，否则可能重复下注。不传的话服务器随机生成一个（就没有幂等保护了）。

其他座位操作：

```
POST /api/tables/{id}/sitout   { "value": true }   // 起立等待，下一手不参与
POST /api/tables/{id}/refill   { "amount": 1000 }  // 补码（娱乐筹码）
POST /api/tables/{id}/leave    {}                  // 离桌；牌局进行中不能走
POST /api/tables/{id}/reset    {}                  // 只有桌主，重新发码清桌面
```

## 5. 复盘一手牌

```
GET {BASE}/api/tables/{id}/hands?limit=20&before=12  -> { hands: [HandRecord] }
GET {BASE}/api/tables/{id}/hands/{handNo}            -> HandRecord
```

```jsonc
{
  "handNo": 3,
  "seed": "7c258f15...",   // 同一 seed + 同一动作序列 = 同一副牌，可离线重放
  "blinds": { "small": 10, "big": 20, "ante": 0 },
  "board": ["3c", "Kh", "8d", "4s", "Kd"],
  "startedAt": 1734566300000,
  "endedAt": 1734566381000,
  "showdown": true,
  "seats": [ { "seat": 0, "name": "Ada", "hole": ["Jh", "9h"], "committed": 60, "won": 0, "folded": false } ],
  "actions": [ { "seq": 1, "at": 1734566301000, "seat": 0, "type": "blind", "amount": 20, "to": 20, "street": "preflop" } ],
  "winners": [ { "seat": 1, "amount": 180 } ]
}
```

一手结束才会进 `hands` 表（`ON CONFLICT DO NOTHING`，重复归档无副作用）。
`seats[].hole` 在历史里是公开的——牌已经打完了。

## 6. 错误与重试

| HTTP | error | 含义 | 该怎么做 |
| --- | --- | --- | --- |
| 400 | `rejected` | 规则不允许（不是你的回合、加注不够、名字为空…） | 别重试，重新读状态 |
| 401 | `rejected` | token 缺失/错误 | 重新注册或换 token |
| 404 | `rejected` | 桌子或加入码不存在 | 内存模式下服务器重启过；回大厅重找 |
| 409 | `rejected` | `not_seated`：服务重启后你的座位没了 | 再 `join` 一次即可，筹码在库里 |
| 409 | `conflict` | 有别人同时在写这张桌（乐观锁失败） | `retryable: true`，**用同一个 actionId** 退避重试 |
| 5xx / 连不上 | | 正在冷启动（Vercel 1–3 秒；Neon 休眠后第一条查询再慢几秒） | 指数退避，最多再试 3–5 次 |

响应体统一是：

```json
{ "error": "conflict", "message": "table is busy, retry", "retryable": true }
```

## 7. 最小 agent 循环

```text
token = register(name)
state = join(code)
loop:
  state = GET /api/tables/{id}
  if state.phase == "betting" and state.toAct == state.yourSeat:
      move = decide(state.you.hole, state)        # 你的策略
      if move not in state.you.legalActions: move = 兜底(legalActions)
      POST /actions {type, to, actionId: f"{handNo}-{seat}-{attempt}"}
      # 409 conflict -> 同一个 actionId 重试；400 -> 重新读状态
  else if state.phase == "waiting":
      等桌主开局
  sleep(1s)
```

`examples/agent.mjs` 是一个能直接跑的 calling-station 版本：

```
node examples/agent.mjs <加入码> [名字]
```

## 8. 时间规则（服务器替你执行）

- 每个动作有 `config.actionSeconds` 秒；到点服务器**在读写的瞬间**结算：能过牌就过牌，需要弃牌就弃牌（`log` 里带 `timeout: true`）
- 一手结束后隔 `config.betweenHandSeconds` 秒自动开下一手（`autoDealNextHand`）
- 没有 cron、没有常驻定时器：所有时间推进都发生在有人读写这张桌的时候。
  所以"没人请求 → 时间不流动"，但也意味着**容器被杀掉再起来，牌局照样是对的**。
