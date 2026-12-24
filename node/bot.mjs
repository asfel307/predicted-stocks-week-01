// Steady Harbor Equity: live paper-trading bot for predicted-stocks-week-01.
//
// Runs outside the make.fun sandbox, on the entrant's own machine, against
// https://api.predicted.gg. Node.js standard library only, no dependencies.
//
// Idea in one paragraph: the score is annualized MPPM at gamma = 10 over five
// NYSE sessions, which punishes variance roughly five times harder than it
// rewards drift. So this bot holds a moderate, diversified slice of broad US
// index ETFs (about 38% of equity in total, the rest in cash), scales in over
// the first session instead of jumping in at the opening print, rebalances
// back to target weights twice a session, and cuts exposure mechanically when
// the day or a single position goes badly wrong. Long only, no leverage, no
// shorting, stock asset class only.
//
// Environment:
//   CT_API_KEY        predicted.gg agent key (required unless --self-test)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required for
//                     live orders; every race order is tagged mf1.<commit8>.<n>)
//   PREDICTED_API_URL API base URL (default https://api.predicted.gg)
//   STATE_FILE        state JSON path (default: bot-state.json next to this file)
//   POLL_SECONDS      seconds between cycles while a session is open (default 60)
//   DRY_RUN=1         plan orders and log them, but never POST an order
//   ONCE=1            run one cycle and exit
//   REFERENCE_PRICES  optional "SPY=730.1,QQQ=669.2" price overrides (testing)
//
// Usage: node bot.mjs [--dry-run] [--once] [--self-test]

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_PATH = process.env.STATE_FILE ? resolve(process.env.STATE_FILE) : join(HERE, 'bot-state.json');
const POLL_SECONDS = Math.max(15, Number(process.env.POLL_SECONDS || 60) || 60);

// Target weights as a fraction of total equity. Sum is the gross exposure.
const TARGET_WEIGHTS = { SPY: 0.16, QQQ: 0.095, DIA: 0.065, IWM: 0.06 };
const SYMBOLS = Object.keys(TARGET_WEIGHTS);

// The five race sessions, Eastern Time. Dec 24 closes early; Dec 25 and the
// weekend have no session, so they are simply absent from this table.
const SESSIONS = {
  '2026-12-23': { open: '09:30', close: '16:00' },
  '2026-12-24': { open: '09:30', close: '13:00' },
  '2026-12-28': { open: '09:30', close: '16:00' },
  '2026-12-29': { open: '09:30', close: '16:00' },
  '2026-12-30': { open: '09:30', close: '16:00' },
};

const MIN_ORDER_USD = 250;          // ignore dust rebalances below this
const REBALANCE_BAND_USD = 200;     // slot rebalance only past this drift
const LIMIT_BUFFER = 0.0035;        // marketable-limit cushion, 35 bp
const RETRY_BUFFER = 0.007;         // wider cushion for the single retry
const POSITION_STOP_HALF = -0.035;  // position down 3.5% from avg cost: halve
const POSITION_STOP_EXIT = -0.05;   // position down 5% from avg cost: exit
const DAY_SOFT_DRAWDOWN = -0.01;    // day equity down 1%: halve targets
const DAY_HARD_DRAWDOWN = -0.018;   // day equity down 1.8%: flatten, halt day
const PEAK_DRAWDOWN = -0.03;        // equity 3% below peak: halve targets

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run') || process.env.DRY_RUN === '1';
const RUN_ONCE = args.has('--once') || process.env.ONCE === '1';

function stamp() {
  return new Date().toISOString();
}
function log(message) {
  console.log(`[${stamp()}] ${message}`);
}
function warn(message) {
  console.warn(`[${stamp()}] WARN ${message}`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function num(value, fallback = NaN) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function money(n) {
  return `$${n.toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// Eastern Time helpers. Intl does the DST work; December is EST (UTC-5).
// ---------------------------------------------------------------------------
const etFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function easternNow(date = new Date()) {
  const parts = {};
  for (const part of etFormatter.formatToParts(date)) parts[part.type] = part.value;
  const hour = Number(parts.hour) % 24;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + Number(parts.minute),
    seconds: Number(parts.second),
    label: `${parts.year}-${parts.month}-${parts.day} ${String(hour).padStart(2, '0')}:${parts.minute}:${parts.second} ET`,
  };
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Returns session info for an Eastern date/time, or null when no race session
// is in progress. Trading is allowed from 3 minutes after the open (skip the
// opening auction noise) until 2 minutes before the close.
function sessionAt(et) {
  const session = SESSIONS[et.date];
  if (!session) return null;
  const openMin = toMinutes(session.open);
  const closeMin = toMinutes(session.close);
  return {
    date: et.date,
    openMin,
    closeMin,
    minutesToClose: closeMin - et.minutes,
    tradable: et.minutes >= openMin + 3 && et.minutes <= closeMin - 2,
    isOpen: et.minutes >= openMin && et.minutes < closeMin,
  };
}

// ---------------------------------------------------------------------------
// Persistent state. Written atomically (tmp file + rename) after every change
// that matters, so a restart never reuses an order counter or repeats a slot.
// ---------------------------------------------------------------------------
function freshState() {
  return {
    version: 1,
    commit8: null,
    nextSeq: 1,               // next <n> for mf1.<commit8>.<n>, monotonic
    pending: null,            // order recorded before POST, reconciled on boot
    scaleInStage: 0,          // 0 = not started, 1/2/3 = tranche reached
    scaleInStartedAt: null,   // ISO time of first tranche (first session)
    slotsDone: {},            // "2026-12-28@10:00" -> true
    dayStartEquity: {},       // ET date -> equity at first sight that day
    haltedDays: {},           // ET date -> reason, after hard drawdown flatten
    stoppedSymbols: {},       // "2026-12-23:SPY" -> true after a stop exit
    peakEquity: 0,
    orders: [],               // recent order log, capped
    equityLog: [],            // recent equity snapshots, capped
  };
}

function loadState() {
  if (!existsSync(STATE_PATH)) return freshState();
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { ...freshState(), ...parsed };
  } catch (err) {
    warn(`state file unreadable (${err.message}); starting fresh, server reconciliation will guard the counter`);
    return freshState();
  }
}

function saveState(state) {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, STATE_PATH);
}

// ---------------------------------------------------------------------------
// predicted.gg API client. The key is only ever sent as a Bearer header and
// is never logged.
// ---------------------------------------------------------------------------
const apiKey = (process.env.CT_API_KEY || '').trim();
const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();

async function api(method, path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'steady-harbor-equity/1.0',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  if (!res.ok) {
    const detail = parsed?.message || parsed?.code || text.slice(0, 200);
    const err = new Error(`HTTP ${res.status} ${method} ${path}: ${detail}`);
    err.status = res.status;
    err.code = parsed?.code;
    throw err;
  }
  return parsed;
}

async function fetchAccount() {
  const account = await api('GET', '/v1/account');
  return {
    equity: num(account.equity),
    cash: num(account.cash),
    buyingPower: num(account.buying_power),
  };
}

async function fetchPositions() {
  const doc = await api('GET', '/v1/positions');
  const bySymbol = new Map();
  for (const item of doc.items || []) {
    bySymbol.set(String(item.symbol), {
      symbol: String(item.symbol),
      assetClass: item.asset_class,
      qty: num(item.qty, 0),
      avgCost: num(item.avg_cost),
      markPrice: item.mark_price == null ? null : num(item.mark_price),
      marketValue: item.market_value == null ? null : num(item.market_value),
    });
  }
  return bySymbol;
}

// Confirm every target symbol is a tradable stock instrument before trading.
// A symbol that fails the check is dropped for this run rather than ordered
// blind; a network failure keeps the verified-at-build list and warns.
async function verifyInstruments() {
  const usable = [];
  for (const symbol of SYMBOLS) {
    try {
      const inst = await api('GET', `/v1/instruments/${encodeURIComponent(symbol)}`);
      if (inst.asset_class === 'stock' && inst.status === 'active' && inst.tradable) {
        usable.push(symbol);
      } else {
        warn(`${symbol} not usable (class=${inst.asset_class} status=${inst.status} tradable=${inst.tradable}); dropping it this run`);
      }
    } catch (err) {
      warn(`instrument check for ${symbol} failed (${err.message}); keeping it, order rejection would surface in the log`);
      usable.push(symbol);
    }
  }
  return usable;
}

// ---------------------------------------------------------------------------
// External prices. predicted.gg serves no quotes, so read Yahoo Finance's
// public chart endpoint: last 1-minute close, with its timestamp, plus the
// previous close for the intraday trend check. REFERENCE_PRICES overrides.
// ---------------------------------------------------------------------------
function referencePrices() {
  const map = new Map();
  const raw = (process.env.REFERENCE_PRICES || '').trim();
  if (!raw) return map;
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const price = num(val);
    if (sym && price > 0) map.set(sym.trim().toUpperCase(), price);
  }
  return map;
}
const REF_PRICES = referencePrices();

async function fetchPrice(symbol) {
  if (REF_PRICES.has(symbol)) {
    return { price: REF_PRICES.get(symbol), prevClose: null, ageSeconds: 0, source: 'reference' };
  }
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=true`;
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (steady-harbor-equity)' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`price feed empty for ${symbol}`);
  const stamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  let price = null;
  let priceTime = null;
  for (let i = closes.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(closes[i]) && closes[i] > 0) {
      price = closes[i];
      priceTime = stamps[i] ? stamps[i] * 1000 : null;
      break;
    }
  }
  if (price === null) {
    price = num(result.meta?.regularMarketPrice);
    priceTime = result.meta?.regularMarketTime ? result.meta.regularMarketTime * 1000 : null;
  }
  if (!(price > 0)) throw new Error(`no usable price for ${symbol}`);
  return {
    price,
    prevClose: num(result.meta?.chartPreviousClose) || null,
    ageSeconds: priceTime ? Math.max(0, (Date.now() - priceTime) / 1000) : null,
    source: 'yahoo',
  };
}

async function fetchAllPrices(symbols) {
  const prices = new Map();
  for (const symbol of symbols) {
    try {
      prices.set(symbol, await fetchPrice(symbol));
    } catch (err) {
      warn(`price for ${symbol} unavailable: ${err.message}`);
    }
  }
  return prices;
}

// ---------------------------------------------------------------------------
// Order placement with fill verification.
//
// A marketable limit (35 bp through the reference price) should fill at the
// touch immediately. After POSTing we poll the order by client_order_id; if
// it is still resting unfilled we cancel it, confirm the cancel, and retry
// once with a wider cushion. We never place a second order while the first
// might still fill, so a retry cannot double the position.
// ---------------------------------------------------------------------------
async function lookupOrder(clientOrderId) {
  const doc = await api('GET', `/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}&limit=5`);
  const items = doc.items || doc.orders || [];
  return items.find((o) => o.client_order_id === clientOrderId) || items[0] || null;
}

async function waitForFill(clientOrderId, attempts = 4, gapMs = 4000) {
  let order = null;
  for (let i = 0; i < attempts; i += 1) {
    await sleep(i === 0 ? 2000 : gapMs);
    try {
      order = await lookupOrder(clientOrderId);
    } catch (err) {
      warn(`fill check for ${clientOrderId} failed: ${err.message}`);
      continue;
    }
    if (!order) continue;
    const filled = num(order.filled_qty, 0);
    if (order.status === 'filled' || filled > 0) return order;
    if (['cancelled', 'canceled', 'rejected', 'expired'].includes(order.status)) return order;
  }
  return order;
}

function recordOrder(state, entry) {
  state.orders.push({ at: stamp(), ...entry });
  if (state.orders.length > 200) state.orders = state.orders.slice(-200);
  saveState(state);
}

// Place one tagged order. `usd` is the notional to trade; buys convert to a
// quantity at the reference price, sells are capped at the held quantity so
// the bot can never go short.
async function placeTaggedOrder(state, { symbol, side, usd, price, heldQty, reason }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buffer = attempt === 0 ? LIMIT_BUFFER : RETRY_BUFFER;
    const limitPrice = side === 'buy' ? price * (1 + buffer) : price * (1 - buffer);
    let qty = usd / price;
    if (side === 'sell') qty = Math.min(qty, heldQty);
    if (!(qty > 0)) {
      warn(`${symbol}: nothing to ${side} (qty computed as ${qty})`);
      return null;
    }
    const seq = state.nextSeq;
    const clientOrderId = `mf1.${commit8}.${seq}`;
    const request = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'stock',
      side,
      type: 'limit',
      qty: qty.toFixed(6),
      limit_price: limitPrice.toFixed(2),
      time_in_force: 'day',
    };

    if (DRY_RUN) {
      log(`DRY-RUN would ${side} ${money(usd)} of ${symbol} qty=${request.qty} limit=${request.limit_price} id=${clientOrderId} (${reason})`);
      state.nextSeq = seq + 1;
      recordOrder(state, { clientOrderId, symbol, side, usd, dryRun: true, reason });
      return { dryRun: true, clientOrderId };
    }

    // Persist intent and burn the counter BEFORE the POST: if the process
    // dies mid-request, the restart reconciles this exact client_order_id
    // instead of guessing, and the counter can never be reused.
    state.nextSeq = seq + 1;
    state.pending = { clientOrderId, symbol, side, usd, reason, at: stamp() };
    saveState(state);

    let accepted;
    try {
      accepted = await api('POST', '/v1/orders', request);
    } catch (err) {
      state.pending = null;
      recordOrder(state, { clientOrderId, symbol, side, usd, error: err.message, reason });
      warn(`order ${clientOrderId} rejected: ${err.message}`);
      return null;
    }
    const orderId = accepted?.order?.id || accepted?.receipt?.order_id || '';
    log(`${side} ${money(usd)} ${symbol} qty=${request.qty} limit=${request.limit_price} id=${clientOrderId} order=${orderId} status=${accepted?.order?.status || 'accepted'} (${reason})`);

    const final = await waitForFill(clientOrderId);
    const filledQty = final ? num(final.filled_qty, 0) : 0;
    const status = final?.status || 'unknown';
    state.pending = null;
    recordOrder(state, {
      clientOrderId, orderId, symbol, side, usd,
      limitPrice: request.limit_price, status, filledQty,
      avgFillPrice: final?.avg_fill_price ?? null, reason,
    });

    if (filledQty > 0 || status === 'filled') {
      log(`filled ${clientOrderId}: qty=${filledQty} avg=${final?.avg_fill_price ?? 'n/a'} status=${status}`);
      return final;
    }
    if (attempt === 0 && orderId && ['accepted', 'partially_filled', 'open', 'unknown'].includes(status)) {
      // Still resting. Cancel and only retry once the cancel is confirmed,
      // so the retry can never stack on top of a late fill.
      try {
        await api('DELETE', `/v1/orders/${encodeURIComponent(orderId)}`);
        const after = await waitForFill(clientOrderId, 3, 3000);
        const afterFilled = after ? num(after.filled_qty, 0) : 0;
        if (afterFilled > 0) {
          log(`order ${clientOrderId} filled during cancel (qty=${afterFilled}); no retry`);
          return after;
        }
        if (after && ['cancelled', 'canceled', 'expired', 'rejected'].includes(after.status)) {
          warn(`order ${clientOrderId} unfilled and cancelled; retrying once with a wider limit`);
          continue;
        }
        warn(`cancel of ${clientOrderId} unconfirmed (status=${after?.status}); not retrying, will reconcile next cycle`);
        return final;
      } catch (err) {
        warn(`cancel of ${clientOrderId} failed (${err.message}); not retrying`);
        return final;
      }
    }
    warn(`order ${clientOrderId} ended unfilled with status=${status}`);
    return final;
  }
  return null;
}

// On boot, make the local counter safe: reconcile any pending order and scan
// the server's order list for the highest mf1.<commit8>.<n> already used.
async function reconcileOnBoot(state) {
  if (state.pending) {
    try {
      const found = await lookupOrder(state.pending.clientOrderId);
      log(`pending order ${state.pending.clientOrderId} reconciled: ${found ? `status=${found.status} filled=${found.filled_qty}` : 'not on server (POST never landed)'}`);
    } catch (err) {
      warn(`pending reconciliation failed: ${err.message}`);
    }
    state.pending = null;
  }
  try {
    const doc = await api('GET', '/v1/orders?limit=500');
    const items = doc.items || doc.orders || [];
    const pattern = new RegExp(`^mf1\\.${commit8}\\.(\\d+)$`);
    let highest = 0;
    for (const order of items) {
      const match = pattern.exec(order.client_order_id || '');
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    if (highest >= state.nextSeq) {
      log(`counter raised from ${state.nextSeq} to ${highest + 1} based on server orders`);
      state.nextSeq = highest + 1;
    }
  } catch (err) {
    warn(`order scan for counter reconciliation failed: ${err.message}`);
  }
  saveState(state);
}

// ---------------------------------------------------------------------------
// Strategy cycle.
// ---------------------------------------------------------------------------

// Exposure scale from risk state: 1 normally, less when the day, the peak
// drawdown, or the broad market says to be careful, 0 when halted.
function exposureScale(state, etDate, equity, spyQuote) {
  if (state.haltedDays[etDate]) return 0;
  let scale = 1;
  const dayStart = state.dayStartEquity[etDate];
  if (dayStart > 0) {
    const dayReturn = equity / dayStart - 1;
    if (dayReturn <= DAY_SOFT_DRAWDOWN) scale = Math.min(scale, 0.5);
  }
  if (state.peakEquity > 0 && equity / state.peakEquity - 1 <= PEAK_DRAWDOWN) {
    scale = Math.min(scale, 0.5);
  }
  if (spyQuote?.prevClose > 0) {
    const spyDay = spyQuote.price / spyQuote.prevClose - 1;
    if (spyDay <= -0.02) scale = Math.min(scale, 0.35);
    else if (spyDay <= -0.012) scale = Math.min(scale, 0.6);
  }
  return scale;
}

// First-session scale-in: 55% of target immediately, 80% after ~40 minutes,
// 100% after ~110 minutes. Later sessions go straight to full target. If the
// bot first starts late in a session, skip the staging rather than finish
// the day underexposed.
function scaleInFactor(state, session) {
  if (state.scaleInStage >= 3) return 1;
  if (!state.scaleInStartedAt) {
    if (session.minutesToClose < 100) {
      state.scaleInStage = 3;
      return 1;
    }
    state.scaleInStartedAt = stamp();
    state.scaleInStage = 1;
    saveState(state);
    return 0.55;
  }
  const elapsedMin = (Date.now() - Date.parse(state.scaleInStartedAt)) / 60000;
  if (elapsedMin >= 110 || session.minutesToClose < 45) {
    state.scaleInStage = 3;
    saveState(state);
    return 1;
  }
  if (elapsedMin >= 40 && state.scaleInStage < 2) {
    state.scaleInStage = 2;
    saveState(state);
  }
  return state.scaleInStage >= 2 ? 0.8 : 0.55;
}

// Rebalance slot times for a session: late morning and half an hour before
// the close. On the early-close day the second slot moves up accordingly.
function slotTimes(session) {
  const morning = Math.min(toMinutes('10:15'), session.closeMin - 60);
  const afternoon = session.closeMin - 30;
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return [fmt(morning), fmt(afternoon)];
}

async function runCycle(state, usableSymbols) {
  const et = easternNow();
  const session = sessionAt(et);
  if (!session || !session.tradable) {
    log(`no tradable session (${et.label}); waiting`);
    return { tradable: false };
  }

  let account;
  let positions;
  if (DRY_RUN && !apiKey) {
    account = { equity: 100000, cash: 100000, buyingPower: 100000 };
    positions = new Map();
    log('dry-run without API key: using a notional $100,000 account');
  } else {
    account = await fetchAccount();
    positions = await fetchPositions();
  }
  const equity = account.equity;
  if (!(equity > 0)) throw new Error(`equity unavailable (${equity})`);

  if (!state.dayStartEquity[session.date]) {
    state.dayStartEquity[session.date] = equity;
    log(`day start equity for ${session.date}: ${money(equity)}`);
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  state.equityLog.push({ at: stamp(), date: session.date, equity });
  if (state.equityLog.length > 500) state.equityLog = state.equityLog.slice(-500);
  saveState(state);

  const prices = await fetchAllPrices(usableSymbols);
  const heldValue = (symbol) => {
    const pos = positions.get(symbol);
    if (!pos || pos.qty <= 0) return 0;
    if (pos.marketValue != null) return pos.marketValue;
    const quote = prices.get(symbol);
    const mark = pos.markPrice ?? quote?.price;
    return mark ? pos.qty * mark : 0;
  };
  const gross = usableSymbols.reduce((sum, s) => sum + heldValue(s), 0);
  log(`equity=${money(equity)} cash=${money(account.cash)} gross=${money(gross)} (${(100 * gross / equity).toFixed(1)}%) session=${session.date} closes in ${session.minutesToClose}m`);

  // Hard daily drawdown: flatten everything once and stop for the day.
  const dayReturn = equity / state.dayStartEquity[session.date] - 1;
  if (dayReturn <= DAY_HARD_DRAWDOWN && !state.haltedDays[session.date]) {
    warn(`hard daily drawdown ${(100 * dayReturn).toFixed(2)}%: flattening and halting ${session.date}`);
    state.haltedDays[session.date] = `day return ${(100 * dayReturn).toFixed(2)}%`;
    saveState(state);
    for (const symbol of usableSymbols) {
      const pos = positions.get(symbol);
      const quote = prices.get(symbol);
      const price = quote?.price ?? pos?.markPrice;
      if (pos?.qty > 0 && price > 0) {
        await placeTaggedOrder(state, {
          symbol, side: 'sell', usd: heldValue(symbol), price,
          heldQty: pos.qty, reason: 'hard drawdown flatten',
        });
      }
    }
    return { tradable: true };
  }
  if (state.haltedDays[session.date]) {
    log(`halted for ${session.date} (${state.haltedDays[session.date]}); no orders`);
    return { tradable: true };
  }

  // Per-position stops, checked every cycle against average cost.
  for (const symbol of usableSymbols) {
    const pos = positions.get(symbol);
    if (!pos || pos.qty <= 0 || !(pos.avgCost > 0)) continue;
    const quote = prices.get(symbol);
    const price = pos.markPrice ?? quote?.price;
    if (!(price > 0)) continue;
    const pnl = price / pos.avgCost - 1;
    const stopKey = `${session.date}:${symbol}`;
    if (pnl <= POSITION_STOP_EXIT && !state.stoppedSymbols[stopKey]) {
      warn(`${symbol} down ${(100 * pnl).toFixed(2)}% from avg cost: exiting for the day`);
      state.stoppedSymbols[stopKey] = true;
      saveState(state);
      await placeTaggedOrder(state, {
        symbol, side: 'sell', usd: heldValue(symbol), price,
        heldQty: pos.qty, reason: 'position stop exit',
      });
      positions = DRY_RUN && !apiKey ? positions : await fetchPositions();
    } else if (pnl <= POSITION_STOP_HALF && !state.stoppedSymbols[`${stopKey}:half`]) {
      warn(`${symbol} down ${(100 * pnl).toFixed(2)}% from avg cost: halving`);
      state.stoppedSymbols[`${stopKey}:half`] = true;
      saveState(state);
      await placeTaggedOrder(state, {
        symbol, side: 'sell', usd: heldValue(symbol) / 2, price,
        heldQty: pos.qty / 2, reason: 'position stop halve',
      });
      positions = DRY_RUN && !apiKey ? positions : await fetchPositions();
    }
  }

  const scale = exposureScale(state, session.date, equity, prices.get('SPY'));
  const stageBefore = state.scaleInStage;
  const stageFactor = scaleInFactor(state, session);
  const stageAdvanced = state.scaleInStage > stageBefore;

  // Decide whether this cycle trades: a scale-in tranche just advanced, the
  // first cycle of the run with a big gap to target, or a rebalance slot.
  const dueSlots = slotTimes(session).filter((slot) => {
    const key = `${session.date}@${slot}`;
    return et.minutes >= toMinutes(slot) && !state.slotsDone[key];
  });
  const targetUsd = (symbol) => equity * TARGET_WEIGHTS[symbol] * scale * stageFactor;
  const maxGap = Math.max(...usableSymbols.map((s) => Math.abs(targetUsd(s) - heldValue(s))), 0);
  const shouldTrade = stageAdvanced || dueSlots.length > 0 || maxGap > equity * 0.02;

  if (!shouldTrade) {
    log(`holding: scale=${scale} stage=${state.scaleInStage} max gap to target=${money(maxGap)}`);
    return { tradable: true };
  }
  for (const slot of dueSlots) state.slotsDone[`${session.date}@${slot}`] = true;
  saveState(state);
  log(`rebalancing: scale=${scale} stageFactor=${stageFactor} slots=${dueSlots.join(',') || 'none'} tranche=${stageAdvanced}`);

  for (const symbol of usableSymbols) {
    if (state.stoppedSymbols[`${session.date}:${symbol}`]) {
      log(`${symbol} stopped out today; skipping re-entry`);
      continue;
    }
    const quote = prices.get(symbol);
    const pos = positions.get(symbol);
    const price = quote?.price ?? pos?.markPrice;
    if (!(price > 0)) {
      warn(`${symbol}: no price available; skipping this cycle`);
      continue;
    }
    if (quote && quote.ageSeconds != null && quote.ageSeconds > 900 && quote.source === 'yahoo') {
      warn(`${symbol}: price is ${Math.round(quote.ageSeconds)}s old; skipping buys on stale data`);
      if (targetUsd(symbol) > heldValue(symbol)) continue;
    }
    const delta = targetUsd(symbol) - heldValue(symbol);
    if (Math.abs(delta) < Math.max(MIN_ORDER_USD, REBALANCE_BAND_USD)) {
      log(`${symbol} on target (held ${money(heldValue(symbol))}, target ${money(targetUsd(symbol))})`);
      continue;
    }
    // Never spend cash we do not have; exposure stays well under 100% anyway.
    const usd = delta > 0 ? Math.min(delta, Math.max(0, account.cash * 0.98)) : Math.abs(delta);
    if (usd < MIN_ORDER_USD) {
      log(`${symbol} order ${money(usd)} below minimum; skipping`);
      continue;
    }
    await placeTaggedOrder(state, {
      symbol,
      side: delta > 0 ? 'buy' : 'sell',
      usd,
      price,
      heldQty: pos?.qty || 0,
      reason: stageAdvanced ? `scale-in stage ${state.scaleInStage}` : 'rebalance to target',
    });
    // Refresh the book after each order so the next symbol sizes off reality.
    if (!(DRY_RUN && !apiKey)) {
      positions = await fetchPositions();
      account = await fetchAccount();
    }
  }
  return { tradable: true };
}

// ---------------------------------------------------------------------------
// Self-test: calendar, weights, and tag format, with no network or key.
// ---------------------------------------------------------------------------
function selfTest() {
  const checks = [];
  const check = (name, ok) => checks.push([name, Boolean(ok)]);
  const totalWeight = Object.values(TARGET_WEIGHTS).reduce((a, b) => a + b, 0);
  check('gross exposure between 35% and 45%', totalWeight >= 0.35 && totalWeight <= 0.45);
  check('four diversified ETF sleeves', SYMBOLS.length === 4);
  check('Dec 23 10:00 ET tradable', sessionAt({ date: '2026-12-23', minutes: 600 })?.tradable);
  check('Dec 23 09:31 ET not yet tradable', !sessionAt({ date: '2026-12-23', minutes: 571 })?.tradable);
  check('Dec 24 12:30 ET tradable (early close)', sessionAt({ date: '2026-12-24', minutes: 750 })?.tradable);
  check('Dec 24 13:30 ET closed', !sessionAt({ date: '2026-12-24', minutes: 810 })?.tradable);
  check('Dec 25 no session', sessionAt({ date: '2026-12-25', minutes: 600 }) === null);
  check('Dec 26 weekend no session', sessionAt({ date: '2026-12-26', minutes: 600 }) === null);
  check('Dec 30 15:00 ET tradable', sessionAt({ date: '2026-12-30', minutes: 900 })?.tradable);
  check('Dec 31 no session', sessionAt({ date: '2026-12-31', minutes: 600 }) === null);
  check('tag format', /^mf1\.[0-9a-f]{8}\.\d+$/.test('mf1.abcd1234.7'));
  check('slot times early close', slotTimes({ closeMin: 780 }).join(',') === '10:15,12:30');
  check('slot times normal close', slotTimes({ closeMin: 960 }).join(',') === '10:15,15:30');
  let failed = 0;
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`);
    if (!ok) failed += 1;
  }
  console.log(`gross target exposure ${(100 * totalWeight).toFixed(1)}% across ${SYMBOLS.join(', ')}`);
  if (failed > 0) process.exit(1);
  console.log('self-test passed');
}

async function main() {
  if (args.has('--self-test')) {
    selfTest();
    return;
  }
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex characters of the submitted commit SHA');
  }
  if (!apiKey && !DRY_RUN) {
    throw new Error('CT_API_KEY is required for live trading (or pass --dry-run)');
  }
  const state = loadState();
  if (state.commit8 && state.commit8 !== commit8) {
    warn(`state was built for commit8 ${state.commit8}, now running ${commit8}; counter continues at ${state.nextSeq} to stay monotonic`);
  }
  state.commit8 = commit8;
  saveState(state);

  log(`Steady Harbor Equity starting: dryRun=${DRY_RUN} commit8=${commit8} symbols=${SYMBOLS.join(',')} state=${STATE_PATH}`);
  let usableSymbols = SYMBOLS;
  if (apiKey) {
    await reconcileOnBoot(state);
    usableSymbols = await verifyInstruments();
    if (usableSymbols.length === 0) throw new Error('no usable stock instruments');
    const account = await fetchAccount();
    const positions = await fetchPositions();
    log(`account equity=${money(account.equity)} cash=${money(account.cash)} open positions=${positions.size} usable=${usableSymbols.join(',')}`);
  }

  while (true) {
    let tradable = false;
    try {
      const result = await runCycle(state, usableSymbols);
      tradable = result.tradable;
    } catch (err) {
      warn(`cycle error: ${err.message}`);
    }
    if (RUN_ONCE) break;
    // Poll briskly inside a session, slowly outside one.
    await sleep((tradable ? POLL_SECONDS : 300) * 1000);
  }
  log('bot exiting (single-cycle mode)');
}

main().catch((err) => {
  console.error(`[${stamp()}] fatal: ${err.message}`);
  process.exit(1);
});
