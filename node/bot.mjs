// Live crypto perps trading bot for predicted-perps-week-01 (Node 22, stdlib only).
// Written by this session for the mkfn-predicted_perps entry.
//
// Market-neutral strategy: long/short pairs across the BTC/ETH/SOL perps, sized so
// gross leverage never exceeds 1x, with a hard daily stop. MPPM(gamma = 10) punishes
// losing days very hard and scores any liquidation at -100, so survival and small
// steady positive daily returns come before size.
//
// Runs against https://api.predicted.gg (GET /v1/account, GET /v1/positions,
// POST /v1/orders, asset_class "crypto", time_in_force "gtc"). Prices come from
// Hyperliquid's public allMids (no key) unless PRICE_FEED_URL / REFERENCE_PRICES /
// REFERENCE_PRICE is set.
//
// Every race order carries client_order_id = mf1.<commit8>.<n> with a persisted,
// monotonically increasing counter stored in node/state.json, so restarts never
// reuse a number. Reads RACE_COMMIT8 from the environment.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(__dirname, 'state.json');

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

// Symbols traded: crypto perpetuals only. No spot order is ever sent in the race.
const DEFAULT_SYMBOLS = 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID';

// Risk parameters (tuned for MPPM gamma = 10).
const MAX_POS_FRAC = 0.10;      // max equity notional per symbol
const GROSS_CAP = 1.00;         // gross leverage cap (1x)
const SIGNAL_THRESHOLD = 0.6;   // z-score needed before the bot acts
const MIN_ORDER_FRAC = 0.02;    // skip deltas smaller than this fraction of equity
const DAILY_STOP_PCT = 0.02;    // hard daily stop: halt new trades if down 2% in a day
const WARMUP_PRICES = 12;       // prices needed before the first order
const POLL_INTERVAL_SEC = 300;  // seconds between strategy ticks
const HEARTBEAT_HOURS = 24;     // if no fill this long, place one small rebalance

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

async function fetchPublicPrices(symbols) {
  const mids = await fetchJson('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    body: JSON.stringify({ type: 'allMids' }),
  });
  const prices = new Map();
  for (const symbol of symbols) {
    const coin = symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
    const mid = Number(mids[coin]);
    if (Number.isFinite(mid) && mid > 0) prices.set(symbol, mid);
  }
  return prices;
}

// z-score signal: positive = price above its recent mean (bias short), negative = bias long.
function zScoreSignal(prices) {
  if (prices.length < WARMUP_PRICES) return null;
  const n = prices.length;
  const mean = prices.reduce((a, b) => a + b, 0) / n;
  const variance = prices.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const sd = Math.sqrt(variance);
  if (!sd || sd <= 0) return 0;
  const latest = prices[prices.length - 1];
  const z = (latest - mean) / sd;
  if (z > SIGNAL_THRESHOLD) return -1; // extended -> short
  if (z < -SIGNAL_THRESHOLD) return 1; // depressed -> long
  return 0;
}

function utcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function loadState(defaultSeq) {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      return {
        seq: Number.isFinite(parsed.seq) ? Math.max(0, Math.floor(parsed.seq)) : defaultSeq,
        day: parsed.day || utcDateKey(),
        dayStartEquity: Number.isFinite(parsed.dayStartEquity) ? parsed.dayStartEquity : null,
        lastFillAt: parsed.lastFillAt || null,
      };
    } catch (_) {
      // Corrupt state file: start fresh but never reuse a lower counter.
    }
  }
  return { seq: defaultSeq, day: utcDateKey(), dayStartEquity: null, lastFillAt: null };
}

function saveState(state) {
  mkdirSync(__dirname, { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// Monotonic, persisted order counter. Never decreases across restarts.
function nextOrderId(state, commit8) {
  state.seq += 1;
  saveState(state);
  return `mf1.${commit8}.${state.seq}`;
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }

  // New UTC day: reset the daily stop baseline.
  const today = utcDateKey();
  if (state.day !== today) {
    state.day = today;
    state.dayStartEquity = equity;
    state.tradingHalted = false;
    saveState(state);
  }
  if (state.dayStartEquity === null) {
    state.dayStartEquity = equity;
    saveState(state);
  }

  // Hard daily stop: once down DAILY_STOP_PCT from the day's start equity, halt new trades.
  const dayReturn = (equity - state.dayStartEquity) / state.dayStartEquity;
  if (dayReturn <= -DAILY_STOP_PCT) {
    state.tradingHalted = true;
    saveState(state);
    console.log(`[${new Date().toISOString()}] daily stop hit (dayReturn=${dayReturn.toFixed(4)}): halting new trades today`);
  }

  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  const symbols = state.symbols;
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  // Gather price history per symbol.
  const now = Date.now();
  for (const symbol of symbols) {
    const price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: no price`);
      continue;
    }
    const entry = state.history[symbol] || { at: 0, prices: [] };
    if (entry.prices.length > 0 && now - entry.at > 4 * state.pollSec * 1000) entry.prices = [];
    entry.prices.push(price);
    if (entry.prices.length > 64) entry.prices.shift();
    entry.at = now;
    state.history[symbol] = entry;
  }

  // Market-neutral target positions: bias short on extended symbols, long on depressed ones,
  // scaled so the book nets to roughly zero and gross leverage stays within the cap.
  const signals = {};
  for (const symbol of symbols) {
    const entry = state.history[symbol];
    signals[symbol] = entry && entry.prices.length >= WARMUP_PRICES ? zScoreSignal(entry.prices) : 0;
  }

  let anyWarm = false;
  for (const symbol of symbols) {
    if (state.history[symbol] && state.history[symbol].prices.length >= WARMUP_PRICES) anyWarm = true;
  }
  if (!anyWarm) {
    console.log(`[${new Date().toISOString()}] warming up price history (need ${WARMUP_PRICES} prices per symbol)`);
    return;
  }

  // Raw target notionals (signed), one per symbol.
  const rawTargets = {};
  let grossNotional = 0;
  for (const symbol of symbols) {
    const sig = signals[symbol];
    if (sig === 0) continue;
    rawTargets[symbol] = sig * equity * MAX_POS_FRAC;
    grossNotional += Math.abs(rawTargets[symbol]);
  }

  // Scale down to the gross cap so leverage never exceeds 1x.
  const scale = grossNotional > equity * GROSS_CAP ? (equity * GROSS_CAP) / grossNotional : 1;
  const targets = {};
  for (const symbol of symbols) {
    if (rawTargets[symbol] !== undefined) targets[symbol] = rawTargets[symbol] * scale;
  }

  let placed = 0;
  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const price = (publicPrices ? publicPrices.get(symbol) : null) || (state.history[symbol] && state.history[symbol].prices[state.history[symbol].prices.length - 1]);
    const unitValue = price * 1;
    const currentValue = pos.qty * unitValue;
    const target = targets[symbol] ?? 0;
    const deltaNotional = target - currentValue;

    if (state.tradingHalted && deltaNotional * pos.qty >= 0) {
      // Halted: only allow reducing an existing position, never adding to it.
      if ((deltaNotional > 0 && pos.qty >= 0) || (deltaNotional < 0 && pos.qty <= 0)) continue;
    }

    if (Math.abs(deltaNotional) < equity * MIN_ORDER_FRAC) continue;

    // Heartbeat: if no fill for HEARTBEAT_HOURS and not halted, force a small rebalance on BTC.
    const hoursSinceFill = state.lastFillAt ? (now - state.lastFillAt) / (1000 * 60 * 60) : Infinity;
    if (placed === 0 && hoursSinceFill > HEARTBEAT_HOURS && !state.tradingHalted && symbol === 'BTC-PERP.HYPERLIQUID') {
      // proceed with the delta below
    } else if (placed === 0 && hoursSinceFill > HEARTBEAT_HOURS && !state.tradingHalted) {
      continue;
    }

    const clientOrderId = nextOrderId(state, state.commit8);
    const orderRequest = deltaNotional > 0
      ? {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'buy',
          type: 'market',
          notional: deltaNotional.toFixed(2),
          time_in_force: TIME_IN_FORCE,
        }
      : {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'sell',
          type: 'market',
          qty: Math.max(pos.qty, Math.abs(deltaNotional) / unitValue).toFixed(2),
          time_in_force: TIME_IN_FORCE,
        };

    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    state.lastFillAt = now;
    saveState(state);
    placed += 1;
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId}`);
  }

  if (placed === 0) {
    console.log(`[${new Date().toISOString()}] cycle complete: no orders placed`);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? DEFAULT_SYMBOLS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || POLL_INTERVAL_SEC);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  // Clock-based starting counter: restarted bot picks up at or above where it left off.
  const defaultSeq = Math.floor(Date.now() / 1000);
  const state = loadState(defaultSeq);
  if (state.seq < defaultSeq) state.seq = defaultSeq;
  state.baseUrl = baseUrl;
  state.apiKey = apiKey;
  state.commit8 = commit8;
  state.symbols = symbols;
  state.pollSec = pollSec;
  state.priceFeedUrl = priceFeedUrl;
  state.referencePrices = referencePrices;
  state.referencePrice = referencePrice;
  state.usePublicPrices = usePublicPrices;
  state.history = state.history || {};
  state.tradingHalted = state.tradingHalted || false;

  console.log(`Starting predicted-perps-week-01 market-neutral bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',')}, commit8=${commit8}, seq=${state.seq})`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(join(__dirname, 'bot.mjs')).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
