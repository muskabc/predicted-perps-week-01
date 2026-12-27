// North Pier Perpetuals — live crypto perps bot for predicted-perps-week-01.
//
// Strategy, in one paragraph: the race is scored by MPPM at gamma = 10, which
// punishes variance far harder than it rewards raw return, and a single
// liquidation floors the entry. So this bot trades small. It follows the
// hourly trend of BTC, ETH and SOL perpetuals (fast vs slow exponential
// averages, normalised by realised volatility), tilts against crowded
// funding, caps gross exposure near 30% of equity, halves risk after a 3.5%
// drawdown from peak, goes flat after 6%, stops adding risk on the last
// morning, and flattens everything four hours before the deadline. Every
// order is tagged mf1.<commit8>.<n> for repo-to-tape attribution.
//
// Prices come from Coinbase's public spot API and funding from OKX's public
// swap API; predicted.gg itself serves no quotes, and the reference venue's
// own API is not reachable from the operator's machine. Orders, account and
// positions use the predicted.gg HTTP API.
//
// Environment (never commit keys):
//   CT_API_KEY          predicted.gg API key for the bound agent (required)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL   API base, default https://predicted.gg
//   POLL_INTERVAL_SEC   seconds between cycles, default 120
//   BOT_STATE           state file path, default ./bot-state.json
//   ONCE=1              run one cycle and exit (smoke test)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API_BASE = (process.env.PREDICTED_API_URL || 'https://predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 120);
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const ONCE = process.env.ONCE === '1';

const COINS = ['BTC', 'ETH', 'SOL'];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;

// Race clock (UTC). Entries close and scoring ends at the deadline; the bot
// stops adding risk that morning and is flat well before the final reading.
const DEADLINE = Date.parse('2027-01-02T23:48:00Z');
const NO_ADD_AFTER = Date.parse('2027-01-02T10:00:00Z');
const FLATTEN_FROM = Date.parse('2027-01-02T19:48:00Z');
const MIN_FILLS_BY = Date.parse('2026-12-30T00:00:00Z');

// Risk budget. Weights are fractions of equity, signed (long positive).
const MAX_WEIGHT = 0.11; // per coin
const MAX_GROSS = 0.30; // sum of absolute weights
const MIN_WEIGHT = 0.02; // participation floor while the race is young
const MAX_ORDER_FRAC = 0.20; // venue caps one order at 25% of equity
const BAND_FRAC = 0.0035; // rebalance only past this drift
const BAND_MIN_USD = 350;
const TRADE_COOLDOWN_MS = 20 * 60 * 1000;
const DD_HALVE = 0.035;
const DD_FLAT = 0.06;
const PAUSE_MS = 12 * 3600 * 1000;

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const stamp = () => new Date().toISOString();
const log = (...parts) => console.log(`[${stamp()}]`, ...parts);

// ---------------------------------------------------------------- state ---
function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    } catch {
      log('state file unreadable, starting fresh');
    }
  }
  return {
    // Epoch-seeded counter: a lost state file can never reuse an order id.
    seq: Math.floor(Date.now() / 1000),
    peakEquity: 0,
    fills: 0,
    accepted: 0,
    pausedUntil: 0,
    lastTradeAt: {},
    refuseUntil: {},
    qtyDecimals: { BTC: 5, ETH: 4, SOL: 2 }, // venue qty increments, adapted on refusal
    hourly: {}, // coin -> [{t, close}] oldest first, capped
    loggedPositionShape: false,
  };
}

const state = loadState();
function saveState() {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 1) + '\n');
}

// ------------------------------------------------------------------ api ---
async function predicted(path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function publicJson(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// Latest spot mid per coin from Coinbase (bid/ask midpoint of BTC-USD etc.).
async function fetchMids() {
  const mids = {};
  await Promise.all(COINS.map(async (coin) => {
    const tick = await publicJson(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`);
    const bid = Number(tick.bid);
    const ask = Number(tick.ask);
    if (bid > 0 && ask > 0) mids[coin] = (bid + ask) / 2;
  }));
  return mids;
}

// Hourly funding estimate per coin from OKX swap funding (quoted per 8h).
async function fetchFunding() {
  const funding = {};
  await Promise.all(COINS.map(async (coin) => {
    try {
      const doc = await publicJson(
        `https://www.okx.com/api/v5/public/funding-rate?instId=${coin}-USDT-SWAP`);
      const rate = Number(doc?.data?.[0]?.fundingRate);
      if (Number.isFinite(rate)) funding[coin] = rate / 8;
    } catch {
      // Funding is a tilt, not a requirement: a missing rate means no tilt.
    }
  }));
  return funding;
}

// ------------------------------------------------------------- price book -
async function seedHourly(coin) {
  const now = Date.now();
  const start = new Date(now - 96 * 3600 * 1000).toISOString();
  const end = new Date(now).toISOString();
  // Coinbase candles: [timeSec, low, high, open, close, volume], newest first.
  const candles = await publicJson(
    `https://api.exchange.coinbase.com/products/${coin}-USD/candles`
    + `?granularity=3600&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
  const rows = (Array.isArray(candles) ? candles : [])
    .map((c) => ({ t: Number(c[0]) * 1000, close: Number(c[4]) }))
    .filter((c) => Number.isFinite(c.t) && c.close > 0)
    .sort((a, b) => a.t - b.t);
  if (rows.length) state.hourly[coin] = rows.slice(-96);
  log(`seeded ${coin} hourly closes: ${rows.length}`);
}

function recordMid(coin, mid) {
  const hourStart = Math.floor(Date.now() / 3600000) * 3600000;
  const rows = state.hourly[coin] ?? (state.hourly[coin] = []);
  const last = rows[rows.length - 1];
  if (last && last.t === hourStart) last.close = mid;
  else rows.push({ t: hourStart, close: mid });
  while (rows.length > 120) rows.shift();
}

// ---------------------------------------------------------------- signal --
function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out += k * (values[i] - out);
  return out;
}

function hourlyVol(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 48); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 8) return 0.004;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.0008, Math.sqrt(variance));
}

// Target weight for one coin from its hourly closes and hourly funding rate.
// Trend strength is measured in units of hourly volatility, so a quiet drift
// and a violent one are not sized the same; funding tilts against the side
// that pays it.
function targetWeight(coin, funding) {
  const rows = state.hourly[coin] ?? [];
  const closes = rows.map((r) => r.close);
  if (closes.length < 40) return { weight: 0, z: 0, vol: 0, ready: false };
  const fast = ema(closes.slice(-48), 12);
  const slow = ema(closes, 36);
  const vol = hourlyVol(closes);
  const trend = (fast - slow) / slow;
  const z = trend / (6 * vol);
  let weight = MAX_WEIGHT * Math.tanh(z / 1.1);
  const fundingTilt = Math.max(-0.04, Math.min(0.04, (funding ?? 0) * 400));
  weight -= fundingTilt;
  // Participation floor: keep a small position in the trend's direction so
  // the entry stays an active racer (and keeps collecting fills) even when
  // the signal is faint. It expires as the deadline approaches.
  if (Date.now() < Date.parse('2027-01-01T00:00:00Z') && Math.abs(weight) < MIN_WEIGHT) {
    weight = MIN_WEIGHT * (z < 0 ? -1 : 1);
  }
  weight = Math.max(-MAX_WEIGHT, Math.min(MAX_WEIGHT, weight));
  return { weight, z, vol, ready: true };
}

// ---------------------------------------------------------------- orders --
async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const accepted = await predicted('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ ...order, client_order_id: clientOrderId }),
  });
  state.accepted += 1;
  const status = accepted.order?.status ?? 'accepted';
  if (Number(accepted.order?.filled_qty ?? 0) > 0
    || String(status).toLowerCase().includes('fill')) state.fills += 1;
  log(`order ${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty}`
    + ` id=${clientOrderId} status=${status}`);
  return accepted;
}

// Quantity text floored to the venue's increment for that coin.
function qtyText(coin, qty) {
  const decimals = state.qtyDecimals?.[coin] ?? 4;
  const scale = 10 ** decimals;
  return (Math.floor(Math.abs(qty) * scale) / scale).toFixed(decimals);
}

// Move one coin toward its target notional. Buys are sent by notional, sells
// by quantity (the venue's convention); a full close sends the exact held
// quantity so no dust position survives the flatten.
async function tradeToward(coin, price, heldQty, heldQtyText, targetUsd, equity, force) {
  const symbol = symbolOf(coin);
  const currentUsd = heldQty * price;
  const delta = targetUsd - currentUsd;
  const band = Math.max(BAND_MIN_USD, equity * BAND_FRAC)
    * (state.fills < 12 && Date.now() > MIN_FILLS_BY ? 0.55 : 1);
  if (!force && Math.abs(delta) < band) return;
  if (!force && Date.now() - (state.lastTradeAt[coin] ?? 0) < TRADE_COOLDOWN_MS) return;
  if (Date.now() < (state.refuseUntil[coin] ?? 0)) return;

  const capped = Math.max(-equity * MAX_ORDER_FRAC, Math.min(equity * MAX_ORDER_FRAC, delta));
  try {
    if (targetUsd === 0 && heldQty !== 0) {
      // Exact close, whichever side that takes.
      if (heldQty > 0) {
        await placeOrder({ symbol, asset_class: 'crypto', side: 'sell', type: 'market', qty: heldQtyText, time_in_force: 'gtc' });
      } else {
        await placeOrder({ symbol, asset_class: 'crypto', side: 'buy', type: 'market', qty: qtyText(coin, heldQty), time_in_force: 'gtc' });
      }
    } else if (capped > 0) {
      await placeOrder({ symbol, asset_class: 'crypto', side: 'buy', type: 'market', notional: capped.toFixed(2), time_in_force: 'gtc' });
    } else if (capped < 0) {
      await placeOrder({ symbol, asset_class: 'crypto', side: 'sell', type: 'market', qty: qtyText(coin, capped / price), time_in_force: 'gtc' });
    } else {
      return;
    }
    state.lastTradeAt[coin] = Date.now();
  } catch (err) {
    log(`${symbol} order refused: ${err.message}`);
    // Learn the venue's qty increment from the refusal and retry next cycle
    // with aligned quantities instead of backing off.
    const increment = /"increment":"([0-9.]+)"/.exec(err.message)?.[1];
    if (increment) {
      state.qtyDecimals = state.qtyDecimals ?? {};
      state.qtyDecimals[coin] = Math.max(0, Math.round(-Math.log10(Number(increment))));
      state.refuseUntil[coin] = 0;
      log(`${symbol} qty increment learned: ${increment}`);
    } else {
      state.refuseUntil[coin] = Date.now() + 10 * 60 * 1000;
    }
  }
}

// ----------------------------------------------------------------- cycle --
async function cycle() {
  const [account, posDoc, mids, funding] = await Promise.all([
    predicted('/v1/account'),
    predicted('/v1/positions'),
    fetchMids(),
    fetchFunding(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  const positions = new Map();
  for (const p of posDoc.items ?? []) {
    if (!state.loggedPositionShape) {
      log('position shape keys:', Object.keys(p).join(','));
      state.loggedPositionShape = true;
    }
    positions.set(String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') });
  }

  const now = Date.now();
  const flattening = now >= FLATTEN_FROM;
  let riskScale = 1;
  if (drawdown > DD_FLAT && now < FLATTEN_FROM && state.pausedUntil < now) {
    state.pausedUntil = now + PAUSE_MS;
    log(`drawdown ${(drawdown * 100).toFixed(2)}% past flat threshold: pausing risk 12h`);
  }
  if (now < state.pausedUntil) riskScale = 0;
  else if (drawdown > DD_HALVE) riskScale = 0.5;

  const targets = {};
  let grossTarget = 0;
  const notes = [];
  for (const coin of COINS) {
    const mid = Number(mids[coin]);
    if (!Number.isFinite(mid) || mid <= 0) {
      notes.push(`${coin}:no-price`);
      continue;
    }
    recordMid(coin, mid);
    const sig = targetWeight(coin, funding[coin]);
    let weight = flattening ? 0 : sig.weight * riskScale;
    if (now >= NO_ADD_AFTER && !flattening) {
      const held = (positions.get(symbolOf(coin))?.qty ?? 0) * mid;
      if (Math.abs(weight * equity) > Math.abs(held)) weight = held / equity;
    }
    targets[coin] = { weight, mid };
    grossTarget += Math.abs(weight);
    notes.push(`${coin} z=${sig.z.toFixed(2)} vol=${(sig.vol * 100).toFixed(2)}%/h`
      + ` fund=${((funding[coin] ?? 0) * 100).toFixed(4)}%/h w=${(weight * 100).toFixed(1)}%`);
  }
  if (grossTarget > MAX_GROSS) {
    const shrink = MAX_GROSS / grossTarget;
    for (const coin of Object.keys(targets)) targets[coin].weight *= shrink;
  }

  let grossHeld = 0;
  for (const coin of COINS) {
    const t = targets[coin];
    if (!t) continue;
    const held = positions.get(symbolOf(coin)) ?? { qty: 0, qtyText: '0' };
    grossHeld += Math.abs(held.qty * t.mid);
    await tradeToward(coin, t.mid, held.qty, held.qtyText, t.weight * equity, equity, flattening);
  }

  log(`cycle equity=${equity.toFixed(2)} gross=${(grossHeld / equity * 100).toFixed(1)}%`
    + ` dd=${(drawdown * 100).toFixed(2)}% fills=${state.fills} accepted=${state.accepted}`
    + `${flattening ? ' FLATTENING' : ''} | ${notes.join(' | ')}`);
  saveState();
}

async function main() {
  log(`starting North Pier Perpetuals commit8=${COMMIT8} poll=${POLL_SEC}s api=${API_BASE}`);
  for (const coin of COINS) {
    if ((state.hourly[coin] ?? []).length < 40) {
      try {
        await seedHourly(coin);
      } catch (err) {
        log(`seed ${coin} failed: ${err.message}`);
      }
    }
  }
  saveState();
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (ONCE || Date.now() > DEADLINE + 3600 * 1000) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
  log('bot exiting');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
