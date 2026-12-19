#!/usr/bin/env node
// 最小可跑的 agent：加入牌桌，轮到自己就行动，断线/冷启动/乐观锁冲突都能恢复。
// 用法:  node examples/agent.mjs <加入码> [名字] [--url https://xxx.onrender.com]
// 策略在 decide() 里，换成你自己的即可；其余代码都是"怎么和服务器打交道"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const urlFlag = args.indexOf('--url');
let base = 'http://localhost:3000';
if (urlFlag >= 0) {
  base = args[urlFlag + 1] || base;
  args.splice(urlFlag, 2);
}
const BASE = base.replace(/\/$/, '');
const code = (args[0] || '').toUpperCase();
const name = args[1] || 'Bot-' + Math.random().toString(36).slice(2, 6).toUpperCase();
if (!code) {
  console.error('用法: node examples/agent.mjs <加入码> [名字] [--url ...]');
  process.exit(1);
}

const tokenFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '.agent-' + BASE.replace(/\W/g, '') + '.json');
let me = fs.existsSync(tokenFile) ? JSON.parse(fs.readFileSync(tokenFile, 'utf8')) : null;
if (!me) {
  me = await api('/api/players', { method: 'POST', body: { name }, auth: false });
  fs.writeFileSync(tokenFile, JSON.stringify(me));
  console.log('注册为', me.name, me.playerId);
}

let tableId = null;
let lastHand = -1;

const joined = await api(`/api/tables/by-code/${code}/join`, { method: 'POST', body: {} });
tableId = joined.state.id;
console.log(`已入座 ${me.name} @ 桌 ${code}, seat ${joined.state.yourSeat}`);

while (true) {
  try {
    const st = await api(`/api/tables/${tableId}`);
    if (st.handNo !== lastHand) {
      lastHand = st.handNo;
      process.stdout.write(`\n[第 ${st.handNo} 手] ${st.street} 底池 ${st.pot} 轮 ${seatName(st, st.toAct)}\n`);
    }
    if (st.phase === 'betting' && st.toAct === st.yourSeat && st.you) {
      const move = decide(st);
      const res = await actWithRetry(st, move);
      process.stdout.write(`  ${move.type}${move.to ? ' to ' + move.to : ''} -> ${res.state.street}/${res.state.phase}\n`);
    }
    await sleep(1000);
  } catch (err) {
    console.log('  !', err.message, '退避重试');
    await sleep(3000);
  }
}

/** 决策：垃圾牌就弃，其余跟注；大牌偶尔加注。纯示例。 */
function decide(state) {
  const legal = state.you.legalActions;
  const pick = (t) => legal.find((a) => a.type === t);
  const [a, b] = state.you.hole;
  const high = '23456789TJQKA';
  const strength = high.indexOf(a[0]) + high.indexOf(b[0]);
  const paired = a[0] === b[0];
  const premium = paired || strength >= 22;

  if (premium && pick('raise') && state.pot > 0) {
    return { type: 'raise', to: Math.min(pick('raise').max, Math.round(state.currentBet * 2.5)) };
  }
  return pick('check') ?? pick('call') ?? pick('all_in') ?? { type: 'fold' };
}

/** 同一个 actionId 重发，保证 409 冲突重试不会变成两次下注。 */
async function actWithRetry(state, move, tries = 4) {
  const actionId = `${state.handNo}-${state.yourSeat}-${Date.now()}`;
  for (let i = 0; i < tries; i++) {
    try {
      return await api(`/api/tables/${state.id}/actions`, { method: 'POST', body: { ...move, actionId } });
    } catch (err) {
      if (err.retryable) {
        await sleep(200 * (i + 1));
        continue;
      }
      if (/not seated/.test(err.message)) {
        await api(`/api/tables/${state.id}/join`, { method: 'POST', body: {} });
        continue;
      }
      if (err.status === 400) {
        // 状态已经变了（比如超时被自动过牌），重新读一次再决定
        const fresh = await api(`/api/tables/${state.id}`);
        if (fresh.phase === 'betting' && fresh.toAct === fresh.yourSeat && fresh.you) {
          move = decide(fresh);
          continue;
        }
        return { state: fresh };
      }
      throw err;
    }
  }
  throw new Error('action kept conflicting');
}

async function api(p, { method = 'GET', body, auth = true } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', ...(auth && me?.token ? { authorization: 'Bearer ' + me.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.message || res.status + ' ' + res.statusText);
    e.status = res.status;
    e.retryable = data.retryable === true;
    throw e;
  }
  return data;
}

function seatName(st, i) {
  return i === null || i === undefined ? '—' : st.seats[i]?.name || '空位';
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
