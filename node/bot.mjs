// Live crypto perps trading bot for predicted-perps-week-01 (Node 22, stdlib only).
// REWRITTEN after review1: market-neutral, hardened state, fixed sizing.
//
// Market-neutral strategy: long/short pairs across BTC/ETH/SOL perps, gross
// leverage <= 0.6x, each order <= 20% of equity, hard daily stop, z-score
// hysteresis (enter |z|>1.5, exit |z|<0.3), minimum 2-hour hold per position,
// skip rebalances < 5% of equity. Every race order carries
// client_order_id = mf1.<commit8>.<n> with a persisted monotonic counter.
//
// Persisted state (node/state.json) contains ONLY: seq, day, dayStartEquity,
// tradingHalted, lastFillAt, history, positionEntryAt — never CT_API_KEY.
// Writes are atomic
// (tmp + rename) with chmod 600.
//
// Runs against https://api.predicted.gg (GET /v1/account, GET /v1/positions,
// POST /v1/orders, asset_class "crypto", time_in_force "gtc"). Prices come from
// Hyperliquid's public allMids (no key) unless PRICE_FEED_URL /
// REFERENCE_PRICES / REFERENCE_PRICE is set.

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(__dirname, 'state.json');

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const SYMBOL_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;

const INSTRUMENT_STEP = {
  'BTC-PERP.HYPERLIQUID': 0.0001,
  'ETH-PERP.HYPERLIQUID': 0.001,
  'SOL-PERP.HYPERLIQUID': 0.01,
};

// Risk parameters (tuned for MPPM gamma = 10).
const MAX_POS_FRAC = 0.20;      // clamp each order to <= 20% of equity (rule: 25% max)
const GROSS_CAP = 0.60;         // gross leverage cap (0.6x)
const ENTER_Z = 1.5;            // hysteresis: enter when |z| > 1.5
const EXIT_Z = 0.3;             // hysteresis: exit when |z| < 0.3
const MIN_HOLD_MS = 2 * 60 * 60 * 1000; // minimum 2-hour hold per position
const MIN_ORDER_FRAC = 0.05;    // skip deltas smaller than 5% of equity
const DAILY_STOP_PCT = 0.02;    // hard daily stop: flatten if down 2% in a day
const HEARTBEAT_HOURS = 12;     // force a small rebalance if no fill in 12h
const HEARTBEAT_FRAC = 0.02;    // heartbeat trade size: 2% of equity
const WARMUP_PRICES = 48;       // prices needed before first signal (~4h at 5-min poll)
const MAX_HISTORY = 128;        // cap price history per symbol
const POLL_INTERVAL_SEC = 300;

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
  try {
    if (state.priceFeedUrl) {
      const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
      const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
      if (Number.isFinite(candidate) && candidate > 0) return candidate;
    }
    const ref = state.referencePrices.get(symbol) ?? state.referencePrice;
    return Number.isFinite(ref) && ref > 0 ? ref : null;
  } catch (_) {
    return null;
  }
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

function zScore(prices) {
  const n = prices.length;
  if (n < WARMUP_PRICES) return null;
  const mean = prices.reduce((a, b) => a + b, 0) / n;
  const variance = prices.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const sd = Math.sqrt(variance);
  if (!sd || sd <= 0) return 0;
  return (prices[prices.length - 1] - mean) / sd;
}

function utcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function stepDecimals(step) {
  const s = String(step);
  if (s.includes('.')) return s.split('.')[1].length;
  return 0;
}

function floorToStep(qty, step) {
  const decimals = stepDecimals(step);
  const scale = 10 ** decimals;
  return Math.floor(qty * scale + 1e-9) / scale;
}

function formatQty(qty, step) {
  return floorToStep(qty, step).toFixed(stepDecimals(step));
}

// Persisted state: ONLY safe fields — never CT_API_KEY.
function loadState(defaultSeq) {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      return {
        seq: Number.isFinite(parsed.seq) ? Math.max(0, Math.floor(parsed.seq)) : defaultSeq,
        day: typeof parsed.day === 'string' && parsed.day ? parsed.day : utcDateKey(),
        dayStartEquity: Number.isFinite(parsed.dayStartEquity) ? parsed.dayStartEquity : null,
        tradingHalted: !!parsed.tradingHalted,
        lastFillAt: Number.isFinite(parsed.lastFillAt) ? Math.floor(parsed.lastFillAt) : null,
        history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
        positionEntryAt: parsed.positionEntryAt && typeof parsed.positionEntryAt === 'object' ? parsed.positionEntryAt : {},
      };
    } catch (_) {
      // Corrupt or unreadable state file: fall through to fresh state.
    }
  }
  // State unreadable: seed strictly larger than Date.now (never reuse a lower counter).
  return {
    seq: Math.floor(Date.now() * 1000),
    day: utcDateKey(),
    dayStartEquity: null,
    tradingHalted: false,
    lastFillAt: null,
    history: {},
    positionEntryAt: {},
  };
}

function saveState(state) {
  mkdirSync(__dirname, { recursive: true });
  const payload = {
    seq: state.seq,
    day: state.day,
    dayStartEquity: state.dayStartEquity,
    tradingHalted: state.tradingHalted,
    lastFillAt: state.lastFillAt,
    history: state.history,
    positionEntryAt: state.positionEntryAt,
  };
  const tmp = STATE_PATH + '.tmp.' + process.pid;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8', { mode: 0o600 });
  renameSync(tmp, STATE_PATH);
  chmodSync(STATE_PATH, 0o600);
}

function nextOrderId(state, commit8) {
  state.seq += 1;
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

  // Hard daily stop: flatten everything and block new openings.
  const dayReturn = (equity - state.dayStartEquity) / state.dayStartEquity;
  if (dayReturn <= -DAILY_STOP_PCT && !state.tradingHalted) {
    state.tradingHalted = true;
    saveState(state);
    console.log(`[${new Date().toISOString()}] daily stop hit (dayReturn=${dayReturn.toFixed(4)}): flattening and halting`);
  }

  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  // Validate all symbols before trading.
  for (const symbol of state.symbols) {
    if (!SYMBOL_RE.test(symbol)) {
      throw new Error(`Invalid symbol ${symbol}: must match ^[A-Z0-9]+-PERP\\.HYPERLIQUID$`);
    }
  }

  // Fetch prices for each symbol (skip on missing price — no NaN orders, no stale-price trading).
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

  const now = Date.now();
  const prices = new Map();
  for (const symbol of symbols) {
    let price;
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (_) {
      price = null;
    }
    if (!price || !Number.isFinite(price) || price <= 0) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: missing price`);
      continue;
    }
    prices.set(symbol, price);

    const entry = state.history[symbol] || { at: 0, prices: [] };
    entry.prices.push(price);
    if (entry.prices.length > MAX_HISTORY) entry.prices.shift();
    entry.at = now;
    state.history[symbol] = entry;
  }

  if (prices.size === 0) {
    console.log(`[${new Date().toISOString()}] no prices available this cycle`);
    return;
  }

  // --- Market-neutral target computation ---

  // Raw z-scores (null if insufficient history).
  const zs = {};
  for (const symbol of symbols) {
    const entry = state.history[symbol];
    zs[symbol] = (entry && entry.prices.length >= WARMUP_PRICES) ? zScore(entry.prices) : null;
  }

  // Hysteresis: determine direction per symbol (-1 short, 0 flat, 1 long).
  // Minimum hold: never close a position before MIN_HOLD_MS has elapsed since
  // it was opened, unless the daily stop fires (targets forced to 0 below).
  const direction = {};
  for (const symbol of symbols) {
    const z = zs[symbol];
    if (z === null) {
      direction[symbol] = 0;
      continue;
    }
    const pos = positions.get(symbol) ?? { qty: 0 };
    const hasPosition = pos.qty !== 0;
    const heldMs = now - (state.positionEntryAt[symbol] ?? 0);
    if (hasPosition) {
      const holdExpired = heldMs >= MIN_HOLD_MS;
      direction[symbol] = (Math.abs(z) < EXIT_Z && holdExpired) ? 0 : (pos.qty > 0 ? 1 : -1);
    } else {
      direction[symbol] = z > ENTER_Z ? -1 : (z < -ENTER_Z ? 1 : 0);
    }
  }

  // Signed target notionals per symbol, demeaned for net ~0 exposure.
  const targets = {};
  for (const symbol of symbols) {
    targets[symbol] = direction[symbol] * equity * MAX_POS_FRAC;
  }
  const anySignal = Object.values(direction).some((d) => d !== 0);
  if (anySignal) {
    const vals = Object.values(targets);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    for (const symbol of symbols) targets[symbol] -= mean;
  }

  // Scale to gross cap.
  let gross = 0;
  for (const symbol of symbols) gross += Math.abs(targets[symbol]);
  if (gross > equity * GROSS_CAP && gross > 0) {
    const scale = (equity * GROSS_CAP) / gross;
    for (const symbol of symbols) targets[symbol] *= scale;
  }

  // Hard daily stop: flatten all positions (target = 0), block new openings.
  if (state.tradingHalted) {
    for (const symbol of symbols) targets[symbol] = 0;
  }

  // Record entry time per symbol whenever its position goes from 0 to nonzero
  // or changes sign, based on the FINAL target (after demeaning). This catches
  // flips caused by the demeaning step, which runs after direction computation.
  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0 };
    const target = targets[symbol] ?? 0;
    const willOpen = pos.qty === 0 && target !== 0;
    const willFlip = pos.qty !== 0 && target !== 0 && Math.sign(pos.qty) !== Math.sign(target);
    if (willOpen || willFlip) {
      state.positionEntryAt[symbol] = now;
    }
    // Clear entry time when flat.
    if (pos.qty === 0 && target === 0) {
      delete state.positionEntryAt[symbol];
    }
  }

  // Heartbeat: if no fill in HEARTBEAT_HOURS and not halted and no signal,
  // force one small (2% equity) rebalance trade to keep fills >= 10 / week.
  const hoursSinceFill = state.lastFillAt ? (now - state.lastFillAt) / (1000 * 60 * 60) : Infinity;
  if (!state.tradingHalted && hoursSinceFill > HEARTBEAT_HOURS && !anySignal) {
    const btc = 'BTC-PERP.HYPERLIQUID';
    if (symbols.includes(btc) && zs[btc] !== null) {
      const z = zs[btc];
      const dir = z > 0 ? -1 : (z < 0 ? 1 : 0);
      if (dir !== 0) {
        targets[btc] = dir * equity * HEARTBEAT_FRAC;
        for (const s of symbols) { if (s !== btc) targets[s] = 0; }
      }
    }
  }

  // Place orders.
  let placed = 0;
  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const price = prices.get(symbol);
    if (!price) continue;

    const unitValue = price;
    const currentValue = pos.qty * unitValue;
    const target = targets[symbol] ?? 0;
    let deltaNotional = target - currentValue;

    // When halted: only allow reducing existing positions, never adding or flipping.
    if (state.tradingHalted) {
      if (pos.qty > 0) {
        deltaNotional = Math.min(deltaNotional, 0); // only sell to reduce a long
      } else if (pos.qty < 0) {
        deltaNotional = Math.max(deltaNotional, 0); // only buy to reduce a short
      } else {
        continue; // flat: no new opening
      }
    }

    // Minimum hold: skip ANY change to this symbol's position (including
    // demeaned targets) until 2h have passed since entry, unless the daily
    // stop is active (handled above: reduces only). Entry time is recorded
    // when a position goes 0->nonzero or changes sign, based on final target.
    if (!state.tradingHalted && state.positionEntryAt[symbol] && now - state.positionEntryAt[symbol] < MIN_HOLD_MS) {
      continue;
    }

    if (Math.abs(deltaNotional) < equity * MIN_ORDER_FRAC) continue;

    // Clamp every order to <= 20% of equity.
    const maxOrder = equity * MAX_POS_FRAC;
    if (deltaNotional > maxOrder) deltaNotional = maxOrder;
    if (deltaNotional < -maxOrder) deltaNotional = -maxOrder;
    if (Math.abs(deltaNotional) < equity * MIN_ORDER_FRAC) continue;

    const clientOrderId = nextOrderId(state, state.commit8);
    let orderRequest;

    if (deltaNotional > 0) {
      // Buy: open long or close short.
      // Close shorts with exact qty, not notional.
      if (pos.qty < 0 && target >= 0) {
        const step = INSTRUMENT_STEP[symbol] ?? 0.001;
        const qty = floorToStep(Math.abs(pos.qty), step);
        if (!(qty > 0) || !Number.isFinite(qty)) continue;
        orderRequest = {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'buy',
          type: 'market',
          qty: formatQty(qty, step),
          time_in_force: TIME_IN_FORCE,
        };
      } else {
        orderRequest = {
          client_order_id: clientOrderId,
          symbol,
          asset_class: ASSET_CLASS,
          side: 'buy',
          type: 'market',
          notional: deltaNotional.toFixed(2),
          time_in_force: TIME_IN_FORCE,
        };
      }
    } else {
      // Sell: close long or open short.
      const step = INSTRUMENT_STEP[symbol] ?? 0.001;
      let qty = floorToStep(Math.abs(deltaNotional) / unitValue, step);
      // Close longs with exact qty, not notional.
      if (pos.qty > 0 && target <= 0) qty = Math.abs(pos.qty);
      if (!(qty > 0) || !Number.isFinite(qty)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: formatQty(qty, step),
        time_in_force: TIME_IN_FORCE,
      };
    }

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

  if (placed === 0 && !state.tradingHalted) {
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
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Validate symbols before starting: refuse to start otherwise.
  for (const symbol of symbols) {
    if (!SYMBOL_RE.test(symbol)) {
      throw new Error(`Invalid symbol ${symbol}: must match ^[A-Z0-9]+-PERP\\.HYPERLIQUID$`);
    }
  }

  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || POLL_INTERVAL_SEC);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  const defaultSeq = Math.floor(Date.now() * 1000);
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
  state.positionEntryAt = state.positionEntryAt || {};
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
