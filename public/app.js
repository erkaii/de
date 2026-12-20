/* 静态轮询前端：没有 WebSocket，也没有构建步骤。
   服务器是唯一裁判，页面每 1.2s 读一次桌况，动作全部带 actionId 以便重试。 */
'use strict';

const API = '';
const POLL_MS = 1200;
const LS = 'holdem.me';

const $ = (id) => document.getElementById(id);
const S = {
  me: JSON.parse(localStorage.getItem(LS) || 'null'), // {playerId, token, name}
  tableId: null,
  joinCode: null,
  view: null,
  timer: null,
  lobbyTimer: null,
  pending: null, // {actionId, body, tries}
  raiseKey: null, // 当前这一拍加注框属于哪个决策点，用来判断能不能重置输入
  lastError: '',
};

/* ---------- HTTP ---------- */

async function api(path, { method = 'GET', body, auth = true, quiet = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (auth && S.me?.token) headers['authorization'] = 'Bearer ' + S.me.token;

  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (err) {
    // 容器被回收时的典型症状：连不上 / 502。状态在数据库里，等一下再试就回来了。
    throw new Error('offline');
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const e = new Error(data.message || res.status + ' ' + res.statusText);
    e.status = res.status;
    e.code = data.error;
    e.retryable = data.retryable === true;
    throw e;
  }
  return data;
}

function toast(msg, kind = 'error') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 3200);
}

/* ---------- 身份 ---------- */

function renderIdentity() {
  const el = $('identity');
  if (!S.me) {
    el.innerHTML = '<span class="dim">未登录</span>';
    return;
  }
  el.innerHTML = `<span class="avatar">${esc(S.me.name.slice(0, 1))}</span>${esc(S.me.name)}
    <button class="ghost" id="signout">换人</button>`;
  $('signout').onclick = () => {
    localStorage.removeItem(LS);
    S.me = null;
    leaveTable();
    renderIdentity();
  };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function register() {
  const name = $('name').value.trim() || 'Player' + Math.floor(Math.random() * 900 + 100);
  const data = await api('/api/players', { method: 'POST', body: { name }, auth: false });
  S.me = { playerId: data.playerId, token: data.token, name: data.name };
  localStorage.setItem(LS, JSON.stringify(S.me));
  $('me').innerHTML = `已登录：<b>${esc(S.me.name)}</b><span class="dim"> token 已存本地，别发给别人</span>`;
  renderIdentity();
  loadLobby();
  toast('欢迎，' + S.me.name, 'ok');
}

/* ---------- 大厅 ---------- */

async function loadLobby() {
  if ($('lobby').hidden || document.hidden) return;
  try {
    const { tables } = await api('/api/tables', { quiet: true });
    $('tables').innerHTML = tables.length
      ? tables
          .map(
            (t) => `<div class="tbl">
          <b>${esc(t.name)}</b>
          <span class="tag">${esc(t.joinCode)}</span>
          <span class="dim">${t.players}/${t.seats} · ${phaseZh(t.phase)}${t.paused ? ' · 暂停中' : ''} · 第 ${t.handNo} 手</span>
          <button data-code="${esc(t.joinCode)}" ${t.players >= t.seats ? 'disabled' : ''}>${t.players >= t.seats ? '已满' : '加入'}</button>
        </div>`,
          )
          .join('')
      : '<p class="dim">还没有牌桌，自己开一桌然后把加入码发到群里。</p>';
    document.querySelectorAll('#tables button').forEach((b) => (b.onclick = () => joinByCode(b.dataset.code)));
  } catch (err) {
    $('tables').innerHTML = `<p class="dim">牌桌列表暂时拿不到（${esc(err.message)}），稍后自动重试。</p>`;
  }
}

function phaseZh(p) {
  return p === 'waiting' ? '等人' : p === 'betting' ? '发牌中' : '结算';
}

async function joinByCode(code) {
  if (!requireMe()) return;
  const c = String(code || $('code').value).trim().toUpperCase();
  if (!c) return toast('请输入加入码');
  try {
    const res = await api(`/api/tables/by-code/${encodeURIComponent(c)}/join`, { method: 'POST', body: {} });
    openTable(res.state);
  } catch (err) {
    if (/table is full/.test(err.message)) return toast('这桌坐满了，点"快速加入"另开一桌');
    toast('加入失败：' + err.message);
  }
}

async function quickJoin() {
  if (!requireMe()) return;
  try {
    const res = await api('/api/tables/auto-join', { method: 'POST', body: {} });
    openTable(res.state);
    $('code').value = res.state.joinCode || '';
    toast(res.created ? `没有空位，为你新开了一张 ${res.state.config.maxSeats} 人桌：${res.state.joinCode}` : '已入座，座位随机安排', 'ok');
  } catch (err) {
    toast('快速加入失败：' + err.message);
  }
}

function requireMe() {
  if (S.me) return true;
  toast('先填名字进入');
  $('name').focus();
  return false;
}

async function createTable() {
  if (!requireMe()) return;
  const body = {
    name: $('t_name').value.trim() || '朋友局',
    // 桌型固定 6/9/12 三档，API 本身允许 2-12，agent 可以自己填
    maxSeats: num($('t_seats'), 6),
    smallBlind: num($('t_sb'), 10),
    bigBlind: num($('t_bb'), 20),
    ante: num($('t_ante'), 0),
    startStack: num($('t_stack'), 1000),
    // 时限是选项制，0 = 无限（num() 对 0 取 fallback，正好就是 0）
    actionSeconds: num($('t_clock'), 0),
    betweenHandSeconds: num($('t_gap'), 8),
    autoDealNextHand: $('t_auto').checked,
  };
  try {
    const { tableId, joinCode } = await api('/api/tables', { method: 'POST', body });
    const res = await api(`/api/tables/${tableId}`, { quiet: true }).catch(() => null);
    openTable(res || { id: tableId });
    $('code').value = joinCode;
    toast('桌已开好，加入码 ' + joinCode, 'ok');
  } catch (err) {
    toast('开桌失败：' + err.message);
  }
}

function num(el, fallback) {
  const v = Math.trunc(Number(el.value));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/* ---------- 牌桌 ---------- */

function openTable(view) {
  S.tableId = view.id || view.tableId || S.tableId;
  S.joinCode = view.joinCode || S.joinCode;
  if (!S.tableId) return toast('没找到这张桌子的 id');
  localStorage.setItem(LS + '.table', JSON.stringify({ tableId: S.tableId, joinCode: S.joinCode }));
  $('lobby').hidden = true;
  $('table').hidden = false;
  clearInterval(S.lobbyTimer);
  clearInterval(S.timer);
  S.timer = setInterval(refresh, POLL_MS);
  refresh();
}

function leaveTable() {
  clearInterval(S.timer);
  S.timer = null;
  S.tableId = null;
  S.view = null;
  localStorage.removeItem(LS + '.table');
  $('table').hidden = true;
  $('lobby').hidden = false;
  clearInterval(S.lobbyTimer);
  S.lobbyTimer = setInterval(loadLobby, 5000);
  loadLobby();
}

async function refresh() {
  // 后台标签页不轮询：serverless 上每个请求都是一次函数调用，别让挂着的页烧额度
  if (!S.tableId || document.hidden) return;
  try {
    const view = await api(`/api/tables/${S.tableId}`, { quiet: true });
    S.view = view;
    render();
    if (S.lastError) {
      S.lastError = '';
      $('t_status').classList.remove('bad');
    }
  } catch (err) {
    if (err.message === 'offline') {
      S.lastError = '连接断开，正在重连';
      $('t_status').textContent = S.lastError;
      $('t_status').classList.add('bad');
    } else if (err.status === 401) {
      // 本地 token 在服务器上已经不存在（重建数据库、换环境）：
      // 继续留在牌桌页只会永远空白，直接把身份清掉退回大厅重新进入。
      localStorage.removeItem(LS);
      S.me = null;
      leaveTable();
      renderIdentity();
      toast('本地 token 已失效，请重新填名字进入', 'ok');
    } else if (err.status === 404) {
      toast('这张桌子不在服务器上了（内存模式重启会丢桌），请重新加入', 'ok');
      leaveTable();
    } else if (/not seated/.test(err.message)) {
      await joinByCode(S.joinCode);
    } else {
      S.lastError = err.message;
    }
  }
}

function render() {
  const v = S.view;
  if (!v || !v.config) return;
  if (v.joinCode) S.joinCode = v.joinCode;

  $('t_title').textContent = v.config.name;
  $('t_code').textContent = '加入码 ' + (S.joinCode || '—');
  $('handNo').textContent = v.handNo;
  $('pot').textContent = v.pot;
  $('currentBet').textContent = v.currentBet;
  $('street').textContent = streetZh(v.street, v.phase);
  $('reset').hidden = !isHost(v);
  const me = v.yourSeat !== null ? v.seats[v.yourSeat] : null;
  $('sitout').textContent = me?.sittingOut ? '回到座位' : '起立等待';
  $('pause').hidden = !isHost(v);
  $('pause').textContent = v.paused ? '继续发牌' : '暂停';
  $('clockwrap').hidden = !isHost(v);
  // 别在桌主正开着下拉的时候把值盖回去
  if (document.activeElement !== $('t_hclock')) $('t_hclock').value = String(v.config.actionSeconds);

  $('cards-board').innerHTML = cardHtml(v.board);
  renderSeats(v);
  renderResult(v);
  renderActions(v);
  renderLog(v);

  const status = $('t_status');
  if (!S.lastError) {
    status.classList.remove('bad');
    status.classList.toggle('paused', !!v.paused);
    const head =
      v.phase === 'betting'
        ? `轮到 ${esc(nameOf(v, v.toAct))} · <b class="clock">${v.actionSecondsLeft === null ? '不限时' : `${v.actionSecondsLeft}s`}</b>`
        : v.phase === 'hand_complete'
          ? '本手结束'
          : '等待玩家';
    // 暂停不冻结行动钟，所以正在打的那手仍然要看到倒计时
    status.innerHTML =
      (v.paused
        ? v.phase === 'betting'
          ? `已暂停 · ${head}`
          : '已暂停 · 本手打完不再开下一手'
        : head) +
      // 桌主中途改了时限：本手还是老钟，得说清楚什么时候生效
      (v.phase === 'betting' && v.handActionSeconds !== v.config.actionSeconds
        ? ` <span class="pending">时限已改 ${clockZh(v.config.actionSeconds)}，下一手生效</span>`
        : '');
  }
}

function clockZh(seconds) {
  if (!seconds) return '无限';
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function streetZh(street, phase) {
  if (phase === 'waiting') return '等待开桌';
  return { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' }[street] || '';
}

function isHost(v) {
  return v.yourSeat !== null && v.seats[v.yourSeat] && v.seats[v.yourSeat].isHost;
}

function nameOf(v, seat) {
  if (seat === null || seat === undefined) return '—';
  return v.seats[seat]?.name || '空位';
}

/* 座位落在椭圆周上（半径是 .felt 宽/高的百分比），自己的座位转到正下方 */
const SEAT_RX = 43;
const SEAT_RY = 39;
const DENSE_RX = 45;
const DENSE_RY = 44;

function seatRing(total) {
  return total > 9 ? [DENSE_RX, DENSE_RY] : [SEAT_RX, SEAT_RY];
}

/* Ramanujan 近似：座位框能有多宽，取决于这一段弧到底有多长 */
function ringPerimeter(w, h, rx, ry) {
  const a = (rx / 100) * w;
  const b = (ry / 100) * h;
  const k = ((a - b) / (a + b)) ** 2;
  return (Math.PI * (a + b) * (3 - k)) / (4 - 3 * k);
}

function seatXY(index, total, anchor) {
  // 序号大的座位落在你左边，跟行动方向一致；围观时退回按钮位当锚点
  const [rx, ry] = seatRing(total);
  const turn = ((((index - anchor) % total) + total) % total) / total;
  const angle = Math.PI / 2 + turn * Math.PI * 2;
  return [50 + rx * Math.cos(angle), 50 + ry * Math.sin(angle)];
}

/** 一圈就这么长弧，座位框宽度得跟着桌面实测尺寸缩，否则 12 人桌会互相压住 */
function fitSeats(wrap, total) {
  const felt = wrap.closest('.felt');
  const box = felt ? felt.getBoundingClientRect() : null;
  if (!box || !box.width) return;
  const [rx, ry] = seatRing(total);
  const arc = ((ringPerimeter(box.width, box.height, rx, ry) / total) * 0.9) | 0;
  const w = Math.max(66, Math.min(152, arc));
  wrap.style.setProperty('--seat-w', w + 'px');
  wrap.classList.toggle('micro', w < 104);
}

function renderSeats(v) {
  const seats = v.seats.slice().sort((a, b) => a.seat - b.seat);
  const anchor = v.yourSeat === null || v.yourSeat === undefined ? (v.button >= 0 ? v.button : 0) : v.yourSeat;
  const wrap = $('seats');
  const dense = seats.length > 9;
  wrap.classList.toggle('dense', dense);
  document.querySelectorAll('.felt').forEach((f) => f.classList.toggle('dense', dense));
  fitSeats(wrap, seats.length);
  wrap.innerHTML = seats
    .map((s) => {
      const [x, y] = seatXY(s.seat, seats.length, anchor);
      const place = `style="--x:${x.toFixed(2)}%;--y:${y.toFixed(2)}%"`;
      if (!s.name) return `<div class="seat empty" ${place}><div class="who">空位 ${s.seat + 1}</div></div>`;

      const pos = [
        s.isSb ? '<i class="pos sb" title="小盲">SB</i>' : '',
        s.isBb ? '<i class="pos bb" title="大盲">BB</i>' : '',
        s.isDealer ? '<i class="pos d" title="庄家按钮">D</i>' : '',
      ].join('');
      const tags = [
        s.allIn ? '<i class="chip warn">All In</i>' : '',
        s.folded ? `<i class="chip muted">${s.committed === 0 && v.phase === 'betting' ? '等下一手' : '弃牌'}</i>` : '',
        s.sittingOut ? '<i class="chip muted">起立等待</i>' : '',
        s.isHost ? '<i class="chip host">桌主</i>' : '',
      ].join('');
      const bet = s.wagered > 0 ? `<span class="bet">桌面 ${s.wagered}</span>` : '';
      return `<div class="seat ${s.isTurn ? 'turn' : ''} ${v.yourSeat === s.seat ? 'you' : ''} ${s.folded ? 'dim' : ''}" ${place}>${pos}
        <div class="who">${esc(s.name)}${v.yourSeat === s.seat ? ' <span class="you">你</span>' : ''}</div>
        <div class="stack">${s.stack}</div>
        <div class="cards small">${cardHtml(s.hole)}</div>
        <div class="chips">${bet}${tags}</div>
      </div>`;
    })
    .join('');
}

function renderResult(v) {
  const box = $('result');
  if (!v.results || !v.results.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = v.results
    .map(
      (r) => `<span class="win">${esc(r.name || '座位' + r.seat)} <b>+${r.won}</b>${r.hand ? ' <span class="dim">' + esc(r.hand) + '</span>' : ''}${
        r.hole && r.hole.length ? ' ' + cardHtml(r.hole) : ''
      }</span>`,
    )
    .join('');
}

function renderActions(v) {
  const box = $('actions');
  const raise = v.you?.legalActions.find((a) => a.type === 'raise');
  $('cards-hole').innerHTML = cardHtml(v.you?.hole);
  $('myscore').textContent = myHandName(v);

  if (v.phase !== 'betting' || !v.you || v.toAct !== v.you.seat) {
    if (v.yourSeat === null) {
      box.innerHTML = '<button class="primary" id="sit">坐下</button>';
      $('sit').onclick = () => joinByCode(S.joinCode);
      $('raisebox').hidden = true;
      return;
    }
    box.innerHTML =
      v.phase === 'waiting' && isHost(v)
        ? '<button class="primary" id="start">开始发牌</button>'
        : '<span class="dim">' + (v.phase === 'betting' ? '等待其他玩家行动…' : '等待玩家就位，房主点击开始发第一手') + '</span>';
    const start = $('start');
    if (start) start.onclick = () => send(`/api/tables/${v.id}/start`, undefined);
    $('raisebox').hidden = true;
    return;
  }

  const label = { fold: '弃牌', check: '过牌', call: '跟注', raise: '加注', all_in: 'All In' };
  box.innerHTML = v.you.legalActions
    .map((a) => {
      const amt = a.type === 'call' && a.callAmount ? ` ${a.callAmount}` : '';
      return `<button class="${a.type === 'fold' ? 'danger' : a.type === 'all_in' ? 'warnb' : 'primary'}" data-type="${a.type}" ${S.pending ? 'disabled' : ''}>
        ${label[a.type]}${amt}</button>`;
    })
    .join('');
  document.querySelectorAll('#actions button').forEach((b) => (b.onclick = () => act(b.dataset.type)));
  if (raise) {
    $('raisebox').hidden = false;
    const slider = $('raise');
    const input = $('raise_to');
    // 轮询每 1.2 秒就会重画一次按钮，不加判断的话刚填的加注量下一拍被冲回最小值，
    // 点"加注"发出去的一直是 raise.min。只在真正换了一个决策点时才重置。
    const key = `${v.id}:${v.handNo}:${v.street}:${v.toAct}:${raise.min}:${raise.max}`;
    const sameDecision = S.raiseKey === key;
    S.raiseKey = key;

    slider.min = input.min = raise.min;
    slider.max = input.max = raise.max;
    slider.step = Math.max(1, v.config.smallBlind);

    if (!sameDecision && document.activeElement !== input) {
      slider.value = input.value = raise.min;
    }
    slider.oninput = () => (input.value = slider.value);
    input.oninput = () => (slider.value = input.value);
    document.querySelectorAll('#raisebox [data-quick]').forEach((b) => {
      b.onclick = () => {
        const q = b.dataset.quick;
        const to = q === 'max' ? raise.max : Math.min(raise.max, Math.round((v.pot + v.currentBet) * Number(q) + v.currentBet));
        const val = Math.max(raise.min, to);
        slider.value = val;
        input.value = val;
      };
    });
  } else {
    $('raisebox').hidden = true;
    S.raiseKey = null;
  }
}

function myHandName(v) {
  if (v.phase === 'hand_complete' && v.results) {
    const mine = v.results.find((r) => r.seat === v.yourSeat);
    if (mine?.hand) return mine.hand;
  }
  return '';
}

function renderLog(v) {
  const label = { fold: '弃牌', check: '过牌', call: '跟注', raise: '加注到', all_in: '全压到', blind: '盲注', ante: '前注', uncalled: '退回未跟' };
  $('log').innerHTML = (v.log || [])
    .slice()
    .reverse()
    .map((a) => {
      const amount = a.type === 'raise' || a.type === 'all_in' ? a.to : a.amount;
      return `<li class="${a.timeout ? 'timeout' : ''}">${streetZh(a.street, 'betting')} · ${esc(nameOf(v, a.seat))} ${label[a.type] || a.type}${
        amount ? ' ' + amount : ''
      }${a.timeout ? '（超时）' : ''}</li>`;
    })
    .join('');

  api(`/api/tables/${v.id}/hands?limit=5`, { quiet: true })
    .then(({ hands }) => {
      $('history').innerHTML = hands.length
        ? hands
            .map(
              (h) =>
                `<div class="hitem"><b>第 ${h.handNo} 手</b> <span class="dim">${h.seats.filter((s) => !s.folded).length} 人进池${
                  h.showdown ? ' · 摊牌' : ''
                }${h.seed ? ' · seed ' + h.seed.slice(0, 8) : ''}</span> <span>${h.seats
                  .filter((s) => s.won > 0)
                  .map((s) => `${esc(s.name || s.seat)} +${s.won}`)
                  .join(' / ')}</span></div>`,
            )
            .join('')
        : '<p class="dim">还没有完成的牌局。</p>';
    })
    .catch(() => {});
}

/* ---------- 动作 ---------- */

function act(type) {
  const v = S.view;
  const legal = v?.you?.legalActions.find((a) => a.type === type);
  if (!legal) return;
  const body = { type };
  if (type === 'raise') {
    const to = Math.trunc(Number($('raise_to').value));
    if (!Number.isFinite(to) || to < legal.min) return toast(`加注至少要 ${legal.min}`);
    body.to = Math.min(to, legal.max);
  }
  body.actionId = newId();
  S.pending = { body, tries: 0 };
  send(`/api/tables/${v.id}/actions`, body);
}

async function send(path, body) {
  try {
    const res = await api(path, { method: 'POST', body });
    if (res.state) S.view = res.state;
    render();
    if (res.duplicate) toast('这个动作服务器已经收到过了', 'ok');
  } catch (err) {
    if (err.retryable && body?.actionId) {
      // CAS 竞争：拿同一个 actionId 重发，服务器保证只会生效一次
      S.pending = S.pending || { body, tries: 0 };
      S.pending.tries += 1;
      if (S.pending.tries <= 3) {
        setTimeout(() => send(path, body), 220 * S.pending.tries);
        return;
      }
    }
    if (/not seated/.test(err.message)) {
      await joinByCode(S.joinCode);
    } else {
      toast('操作失败：' + err.message);
    }
  } finally {
    S.pending = null;
    if (S.view) renderActions(S.view);
  }
}

function newId() {
  return 'a' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/* ---------- 牌面 ---------- */

const SUITS = { s: ['♠', 'black'], h: ['♥', 'red'], d: ['♦', 'red'], c: ['♣', 'black'] };

function cardHtml(cards) {
  if (!cards || !cards.length) return '';
  return cards
    .map((c) => {
      const rank = c[0] === 'T' ? '10' : c[0];
      const [glyph, color] = SUITS[c[1]] || ['?', 'black'];
      return `<span class="pc ${color}"><i>${rank}</i>${glyph}</span>`;
    })
    .join('');
}

/* ---------- 绑定 ---------- */

$('register').onclick = () => register().catch((e) => toast(e.message));
$('name').addEventListener('keydown', (e) => e.key === 'Enter' && register().catch((err) => toast(err.message)));
$('join').onclick = () => joinByCode();
$('quick').onclick = () => quickJoin();
$('code').addEventListener('keydown', (e) => e.key === 'Enter' && joinByCode());
$('create').onclick = () => createTable();
$('copy').onclick = async () => {
  if (!S.joinCode) return;
  try {
    await navigator.clipboard.writeText(S.joinCode);
    toast('已复制 ' + S.joinCode, 'ok');
  } catch {
    toast('加入码是 ' + S.joinCode, 'ok');
  }
};
$('leave').onclick = async () => {
  if (!S.tableId) return leaveTable();
  await api(`/api/tables/${S.tableId}/leave`, { method: 'POST', body: {}, quiet: true }).catch(() => {});
  leaveTable();
};
$('pause').onclick = async () => {
  const v = S.view;
  await api(`/api/tables/${S.tableId}/pause`, { method: 'POST', body: { value: !v?.paused } }).catch((e) => toast(e.message));
  refresh();
};
$('t_hclock').onchange = async (e) => {
  const seconds = Math.trunc(Number(e.target.value));
  const res = await api(`/api/tables/${S.tableId}/clock`, { method: 'POST', body: { seconds } }).catch((err) => {
    toast('改时限失败：' + err.message);
    return null;
  });
  if (res) toast(`时限 ${clockZh(seconds)}，下一手生效`, 'ok');
  refresh();
};
$('sitout').onclick = async () => {
  const v = S.view;
  const seated = v?.yourSeat !== null && v?.yourSeat !== undefined;
  await api(`/api/tables/${S.tableId}/sitout`, { method: 'POST', body: { value: seated && !v.seats[v.yourSeat]?.sittingOut } }).catch((e) => toast(e.message));
  refresh();
};
$('refill').onclick = async () => {
  const amount = Number(prompt('补多少筹码？', S.view?.config?.startStack ?? 1000));
  if (!Number.isFinite(amount) || amount <= 0) return;
  await api(`/api/tables/${S.tableId}/refill`, { method: 'POST', body: { amount } }).catch((e) => toast(e.message));
  refresh();
};
$('reset').onclick = async () => {
  if (!confirm('把每个人的筹码恢复到起始量并清空桌面？')) return;
  await api(`/api/tables/${S.tableId}/reset`, { method: 'POST', body: {} }).catch((e) => toast(e.message));
  refresh();
};

renderIdentity();
if (S.me) {
  $('name').value = S.me.name;
  $('me').innerHTML = `已登录：<b>${esc(S.me.name)}</b><span class="dim"> token 已存本地，别发给别人</span>`;
}
S.lobbyTimer = setInterval(loadLobby, 5000);
loadLobby();

const params = new URLSearchParams(location.search);
const saved = JSON.parse(localStorage.getItem(LS + '.table') || 'null');
if (params.get('join')) joinByCode(params.get('join'));
else if (S.me && saved?.tableId) openTable(saved);
