// Northstar Favorite Harvest — live bot for predicted-predictions-week-01.
//
// Strategy, in one paragraph: the race is scored by MPPM at gamma = 10 over
// eight UTC calendar-day splits, which punishes variance roughly five times
// harder than it rewards mean return, and only a score above the cash par
// floor (mppm_gamma10 > 0) earns a paid place. So this bot does not chase
// longshots. It harvests favorites: it buys small, diversified positions in
// binary contracts already priced as near-certainties (ask roughly
// 0.90-0.995, tight book, real volume), preferring markets that resolve
// inside the race window so the last few cents of convergence are banked as
// cash instead of left as mark-to-market noise. Each market gets about 1% of
// equity, total exposure is capped near 12%, no theme (Cuba, Iran, the Fed,
// a French election...) may hold more than two positions, and a held
// contract whose bid collapses below 0.75 is sold to cut the tail. One
// upset then costs about 1% of equity, not the race.
//
// Why these risk limits, specifically: at gamma = 10 a single -1% day
// split costs far more score than a +1% day earns, so the binding
// constraint is the worst split, not the average return. The 1%
// per-market size keeps any one binary upset (a favorite that flips to
// zero) at roughly a -1% split instead of a race-ending one. The 12%
// total exposure cap bounds the damage if several favorites wobble on
// the same UTC day, and leaves most of the account in cash earning the
// par floor. The two-positions-per-theme cap exists because same-theme
// contracts (say, several Cuba outcomes) are not independent bets: one
// headline can flip them together, which would quietly turn three 1%
// positions into one correlated 3% loss. Finally, selling when the bid
// falls below 0.75 cuts the tail: a favorite trading at 0.75 is no
// longer priced as a near-certainty, the market is telling us the
// thesis is broken, and under gamma = 10 holding on for a possible
// recovery is a bad trade against the variance of a full flip to zero.
//
// predicted.gg serves no market prices, so prices come from Polymarket's
// public gamma + CLOB APIs (no key): the bot lists predicted.gg's open
// prediction instruments, finds each contract among Polymarket's most
// traded markets by the symbol predicted.gg derives from the market slug,
// and reads the best bid/ask from the public order book. Orders go to
// predicted.gg as tagged market orders (client_order_id mf1.<commit8>.<n>,
// asset_class "prediction", time_in_force "gtc", sized in notional dollars).
//
// The bot is run a few times a day by cron. It is safe to re-run: a state
// file outside the repository remembers the order counter and every symbol
// already bought, so a duplicate invocation never doubles a position.
//
// Environment:
//   CT_API_KEY      predicted.gg agent key (required, never committed)
//   RACE_COMMIT8    first 8 hex chars of the submitted commit SHA (required)
//   STATE_FILE      path of the JSON state file (default beside the entry)
//   PREDICTED_API_URL  API base (default https://api.predicted.gg)
//   DRY_RUN=1       scan and print the plan, place no orders
//   ORDERS_PER_RUN  max new buys per run (default 3)
//   MIN_ASK / MAX_ASK / MAX_SPREAD / MIN_VOL24   candidate filters
//   PER_MARKET_FRAC / MAX_EXPOSURE_FRAC          sizing caps (of equity)
//   EXIT_BID        sell a held contract below this bid (default 0.75)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();
const STATE_FILE =
  process.env.STATE_FILE ??
  join(homedir(), 'workspace/make-fun/predicted-predictions-week-01-state.json');
const DRY_RUN = process.env.DRY_RUN === '1';

const ORDERS_PER_RUN = Math.max(1, Number(process.env.ORDERS_PER_RUN) || 3);
const MIN_ASK = Number(process.env.MIN_ASK) || 0.9;
const MAX_ASK = Number(process.env.MAX_ASK) || 0.995;
const MAX_SPREAD = Number(process.env.MAX_SPREAD) || 0.012;
const MIN_VOL24 = Number(process.env.MIN_VOL24) || 20000;
const PER_MARKET_FRAC = Number(process.env.PER_MARKET_FRAC) || 0.01;
const MAX_EXPOSURE_FRAC = Number(process.env.MAX_EXPOSURE_FRAC) || 0.12;
const EXIT_BID = Number(process.env.EXIT_BID) || 0.75;

// Race window: markets ending inside it (plus a day of settlement slack)
// bank their convergence; later markets are only a fallback tier.
const RACE_END = Date.parse('2027-01-02T23:47:00Z');
const RESOLVE_BY = RACE_END + 36 * 3600_000;
const MIN_HOURS_TO_END = 6;
const THEME_CAP = 2;
const THEMES = ['CUBA', 'IRAN', 'CEASEFIRE', 'FRENCH', 'FED_', 'TRUMP', 'UKRAINE', 'BITCOIN', 'AI_MODEL'];

function themeOf(symbol) {
  return THEMES.find((t) => symbol.includes(t)) ?? null;
}

async function apiJson(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (s && typeof s.counter === 'number' && s.bought) return s;
    } catch { /* fall through to a fresh state */ }
  }
  return { counter: 0, bought: {}, sold: {} };
}

function saveState(state) {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** predicted.gg's symbol for one side of a Polymarket market, from its slug. */
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Every open predicted.gg prediction instrument, following the cursor. */
async function listInstruments() {
  const items = [];
  let cursor = '';
  do {
    const page = await apiJson(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    items.push(...(page.items ?? []));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return items;
}

/** Match instruments to Polymarket markets (most traded first) for prices. */
async function matchMarkets(instruments) {
  const wanted = new Map(instruments.map((i) => [i.symbol, i]));
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < 2000 && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!markets.length) break;
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [idx, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[idx]);
        const inst = wanted.get(symbol);
        if (inst && !found.has(symbol)) {
          found.set(symbol, {
            symbol,
            token: tokens[idx],
            eventId: inst.event_id ?? symbol,
            tradable: Boolean(inst.tradable) && !inst.close_only,
            question: m.question ?? inst.name ?? symbol,
            volume24hr: Number(m.volume24hr) || 0,
            endsAt: Date.parse(m.endDate),
          });
        }
      }
    }
  }
  return found;
}

/** Best bid/ask per token from Polymarket's public CLOB, one call. */
async function fetchBooks(contracts) {
  const books = new Map();
  if (!contracts.length) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(contracts.map((c) => ({ token_id: c.token }))),
  });
  const byToken = new Map(contracts.map((c) => [c.token, c.symbol]));
  for (const doc of docs) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (!bids.length || !asks.length) continue;
    const bid = Math.max(...bids);
    const ask = Math.min(...asks);
    if (bid > 0 && ask > bid && ask < 1) {
      books.set(byToken.get(doc.asset_id), { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

async function placeOrder(state, order) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const accepted = await apiJson('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order }),
  });
  const status = accepted.order?.status ?? 'accepted';
  const filled = accepted.order?.filled_qty ?? '?';
  console.log(`${order.side} ${order.notional ? `$${order.notional}` : order.qty} ${order.symbol} id=${clientOrderId} status=${status} filled_qty=${filled}`);
  return accepted;
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const state = loadState();
  const [account, posList, instruments] = await Promise.all([
    apiJson('/v1/account'),
    apiJson('/v1/positions'),
    listInstruments(),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const positions = (posList.items ?? []).filter((p) => Number(p.qty) > 0);
  const heldSymbols = new Set(positions.map((p) => String(p.symbol)));

  const contracts = await matchMarkets(instruments);
  const books = await fetchBooks([...contracts.values()]);
  console.log(`equity $${equity.toFixed(2)} | open instruments ${instruments.length} | priced ${books.size} | held ${positions.length} | counter ${state.counter}${DRY_RUN ? ' | DRY RUN' : ''}`);

  // Current exposure at mid prices (fallback: 0.95 per contract).
  let exposure = 0;
  for (const p of positions) {
    const book = books.get(String(p.symbol));
    exposure += Number(p.qty) * (book ? book.mid : 0.95);
  }
  console.log(`exposure $${exposure.toFixed(2)} (${((exposure / equity) * 100).toFixed(1)}% of equity, cap ${(MAX_EXPOSURE_FRAC * 100).toFixed(0)}%)`);

  // 1) Tail exits: a favorite that stops being one gets sold, not prayed over.
  for (const p of positions) {
    const symbol = String(p.symbol);
    const book = books.get(symbol);
    if (book && book.bid < EXIT_BID) {
      console.log(`exit ${symbol}: bid ${book.bid} < ${EXIT_BID}`);
      if (!DRY_RUN) {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: String(p.qty) });
        state.sold[symbol] = new Date().toISOString();
        saveState(state);
      }
    }
  }

  // 2) Favorite candidates.
  const now = Date.now();
  const heldEvents = new Set(
    [...heldSymbols].map((s) => contracts.get(s)?.eventId).filter(Boolean),
  );
  const themeCount = {};
  for (const s of heldSymbols) {
    const t = themeOf(s);
    if (t) themeCount[t] = (themeCount[t] ?? 0) + 1;
  }
  const candidates = [];
  for (const c of contracts.values()) {
    const book = books.get(c.symbol);
    if (!book || !c.tradable) continue;
    if (heldSymbols.has(c.symbol) || state.bought[c.symbol] || heldEvents.has(c.eventId)) continue;
    if (book.ask < MIN_ASK || book.ask > MAX_ASK) continue;
    if (book.ask - book.bid > MAX_SPREAD) continue;
    if (c.volume24hr < MIN_VOL24) continue;
    if (!Number.isFinite(c.endsAt) || c.endsAt < now + MIN_HOURS_TO_END * 3600_000) continue;
    const resolvesInWindow = c.endsAt <= RESOLVE_BY;
    // Score: convergence left to harvest, minus the spread paid to get it,
    // with a small bonus for liquidity. In-window resolution ranks first.
    const score = (1 - book.ask) - 2 * (book.ask - book.bid) + Math.min(0.01, c.volume24hr / 1e8);
    candidates.push({ ...c, ...book, resolvesInWindow, score });
  }
  candidates.sort((a, b) =>
    (b.resolvesInWindow - a.resolvesInWindow) || (b.score - a.score));

  console.log(`candidates ${candidates.length}:`);
  for (const c of candidates.slice(0, 15)) {
    console.log(`  ${c.symbol} bid ${c.bid} ask ${c.ask} vol24 $${Math.round(c.volume24hr)} ends ${new Date(c.endsAt).toISOString()}${c.resolvesInWindow ? ' [resolves in window]' : ''} | ${c.question}`);
  }

  // 3) Buy up to ORDERS_PER_RUN, respecting theme and exposure caps.
  let placed = 0;
  for (const c of candidates) {
    if (placed >= ORDERS_PER_RUN) break;
    const theme = themeOf(c.symbol);
    if (theme && (themeCount[theme] ?? 0) >= THEME_CAP) continue;
    if (heldEvents.has(c.eventId)) continue;
    const notional = Math.min(
      equity * PER_MARKET_FRAC,
      equity * MAX_EXPOSURE_FRAC - exposure,
    );
    if (notional < equity * 0.003) {
      console.log('exposure cap reached; no more buys this run');
      break;
    }
    console.log(`buy $${notional.toFixed(2)} ${c.symbol} @ ask ${c.ask} (${c.question})`);
    if (!DRY_RUN) {
      try {
        await placeOrder(state, {
          symbol: c.symbol,
          side: 'buy',
          type: 'market',
          notional: notional.toFixed(2),
        });
      } catch (err) {
        console.error(`order refused for ${c.symbol}: ${err.message}`);
        continue;
      }
      state.bought[c.symbol] = new Date().toISOString();
      saveState(state);
    }
    exposure += notional;
    heldEvents.add(c.eventId);
    if (theme) themeCount[theme] = (themeCount[theme] ?? 0) + 1;
    placed += 1;
  }
  console.log(`done: ${placed} buy(s) ${DRY_RUN ? 'planned' : 'placed'}, counter ${state.counter}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
