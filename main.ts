// Dual-lane trend bot for make.fun's "Race a tokenized stock trading bot live for 24 hours"
// (stocks-race-24h-20261202-0400, bars-replay/v1, NVDAX / QQQX / SPYX / TSLAX vs USDC).
//
// Idea: tokenized stocks move in multi-hour trends punctuated by long flat stretches, and a
// full round trip costs ~42 bps in fees, slippage and impact. So the bot only trades when the
// move on offer is clearly bigger than the cost, and it trades two complementary lanes:
//
//   CORE (slow trend): an EMA(12) cross above EMA(48) on 1-minute closes, confirmed by a
//   trailing 48-bar return of at least +0.15%. One position of 25% of equity per symbol, with
//   pyramid adds of 12.5% at +0.6% and 6.25% at +1.2% from the entry fill, and an exit on
//   the cross back down or a 1.5% trailing stop from the peak. The exact-cross entry
//   fast EMA sits above slow EMA churns in flat markets and gives the edge back in fees.
//   After a core exit the symbol rests 15 bars before it may enter again.
//
//   DIP (pullback): while the slow trend is up (EMA(12) above a rising EMA(48)) and the
//   symbol is active (60-bar range at least 0.4%), buy a 0.3%-0.8% pullback below EMA(12)
//   with 10% of equity, and exit at +1.2%, at -0.8%, or after 60 bars. This lane exists
//   because the race rewards only entries with 20+ trades, and the core lane alone makes
//   ~6-8 round trips a day; the dip lane adds a handful of small, positively-selected
//   trades on the volatile symbols (NVDAX, TSLAX) without touching the core's edge.
//
// Risk: long only, never more than 50% of equity in one symbol (the bot's own cap is
// 25% + 12.5% + 6.25% = 43.75%), at most one position per symbol, every order capped at
// 300 bps of slippage from the latest close so a gap open cannot fill far away from the
// price the signal was taken on.
//
// Deterministic: every decision is a pure function of the bars received (plus hello's
// caps and capital). No wall clock, no randomness, no network, no environment reads.
// Indicators are floats, but the same inputs always produce the same floats, so two runs
// on the same data produce the same action log.
//
// Sizing is in quote units (micro-USDC, bigint) through the SDK's BarsState; indicator
// math is in USDC per token (floats converted from the bar's scaled integers).

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// --- core lane ---------------------------------------------------------------
const CORE_FAST = 12; // EMA periods, 1-minute bars
const CORE_SLOW = 48;
const TREND_MIN = 0.0015; // trailing 48-bar return required for a core entry
const CORE_SIZE_BPS = 2500; // 25% of equity per core entry
const TRAIL_PCT = 0.015; // trailing stop: 1.5% below the peak since entry
const COOL_CORE_BARS = 15; // rest after a core exit before re-entering
// --- pyramid -----------------------------------------------------------------
const ADD_AT = 0.006; // add once the core trade is +0.6% from its entry fill
const ADD_SIZE_BPS = 1250; // 12.5% of equity
const ADD2_AT = 0.012; // and once more at +1.2%: 6.25% of equity, so a core
const ADD2_SIZE_BPS = 625; // position tops out at 43.75% of equity (cap 50%)
// --- dip lane ------------------------------------------------------------------
const DIP_SIZE_BPS = 1000; // 10% of equity per dip entry
const DIP_LO = 0.003; // pullback below EMA(12): 0.3% to 0.8%
const DIP_HI = 0.008;
const DIP_TP = 0.012; // take profit +1.2%
const DIP_STOP = 0.008; // stop loss -0.8%
const DIP_MAXHOLD = 60; // bars, then exit whatever the price
const RANGE_GATE = 0.004; // 60-bar high-low range must be >= 0.4% to dip-trade
const COOL_DIP_BARS = 5; // rest after a dip exit before dipping again
// --- shared --------------------------------------------------------------------
const MIN_BARS = 50; // bars of history before any entry
const MAX_SLIPPAGE_BPS = 300;
const SCALE = 10_000_000; // price_scale 7: raw price units per USDC

type Lane = 'core' | 'dip';

interface PositionRecord {
  kind: Lane;
  entry: number; // USDC per token, from the entry fill's price
  peak: number; // highest close (or fill) seen while holding
  added: boolean; // first pyramid add already taken
  added2: boolean; // second pyramid add already taken
  age: number; // bars held
}

interface SymbolState {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaSlow: number | null;
  prevFast: number | null;
  prevSlow: number | null;
  emaSlowHist: number[]; // last 13 EMA(48) values, oldest first
  record: PositionRecord | null;
  coolCore: number;
  coolDip: number;
  lastBuyKind: Lane | 'add' | null; // kind of the latest buy order issued, tags its fill
}

const symbols = new Map<string, SymbolState>();

function freshState(): SymbolState {
  return {
    closes: [],
    highs: [],
    lows: [],
    emaFast: null,
    emaSlow: null,
    prevFast: null,
    prevSlow: null,
    emaSlowHist: [],
    record: null,
    coolCore: 0,
    coolDip: 0,
    lastBuyKind: null,
  };
}

function toPrice(raw: string | bigint): number {
  return Number(raw) / SCALE;
}

/** 60-bar high-low range as a fraction of the latest close, or 0 without the history. */
function range60(st: SymbolState): number {
  const n = st.highs.length;
  if (n < 60) return 0;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = n - 60; i < n; i++) {
    if (st.highs[i]! > hi) hi = st.highs[i]!;
    if (st.lows[i]! < lo) lo = st.lows[i]!;
  }
  const c = st.closes[n - 1]!;
  return c > 0 ? (hi - lo) / c : 0;
}

/**
 * Fold this batch's fills into the bookkeeping. runBars has already applied the batch
 * (state.positions reflects the fills), so a buy fill opens or adds to a record and a
 * sell fill that empties the position closes it and arms the lane's cooldown.
 * A record is also self-healing: a position the account holds with no record gets one
 * (entry = latest close), and a record with no position is closed.
 */
function applyFills(state: BarsState, batch: { fills: { client_id: string; symbol: string; side: string; status: string; price: string }[] }): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const st = symbols.get(fill.symbol);
    if (st === undefined) continue;
    const price = toPrice(fill.price);
    if (fill.side === 'buy') {
      if (st.record === null) {
        const kind: Lane = st.lastBuyKind === 'dip' ? 'dip' : 'core';
        st.record = { kind, entry: price, peak: price, added: false, added2: false, age: 0 };
      } else {
        if (st.lastBuyKind === 'add') {
          if (!st.record.added) st.record.added = true;
          else st.record.added2 = true;
        }
        if (price > st.record.peak) st.record.peak = price;
      }
    } else {
      // A sell filled. If the account no longer holds the symbol, the trade is over.
      if (!state.positions.has(fill.symbol) && st.record !== null) {
        if (st.record.kind === 'core') st.coolCore = COOL_CORE_BARS;
        else st.coolDip = COOL_DIP_BARS;
        st.record = null;
      }
    }
  }
  // Self-heal against any fill the loop above did not account for.
  for (const [symbol, st] of symbols) {
    const held = state.positions.has(symbol);
    if (held && st.record === null) {
      const close = state.close(symbol);
      st.record = { kind: 'core', entry: close === null ? 0 : toPrice(close), peak: close === null ? 0 : toPrice(close), added: false, added2: false, age: 0 };
    } else if (!held && st.record !== null) {
      if (st.record.kind === 'core') st.coolCore = COOL_CORE_BARS;
      else st.coolDip = COOL_DIP_BARS;
      st.record = null;
    }
  }
}

/** A buy of `sizeBps` of equity, capped by the position-weight room and the cash on hand. */
function sizedBuy(state: BarsState, symbol: string, sizeBps: number, cashLeft: bigint): BuyInput | null {
  const { caps, fees } = state.hello;
  let spend = (state.equity * BigInt(sizeBps)) / BPS;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  if (spend > cashLeft) spend = cashLeft;
  if (spend < BigInt(fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function decide(state: BarsState, cashLeft: { value: bigint }): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;
  for (const { symbol } of state.hello.symbols) {
    const st = symbols.get(symbol)!;
    const close = state.close(symbol);
    if (close === null) continue;
    const c = toPrice(close);
    if (st.coolCore > 0) st.coolCore -= 1;
    if (st.coolDip > 0) st.coolDip -= 1;

    const held = state.positions.get(symbol);
    if (held !== undefined && st.record !== null) {
      const rec = st.record;
      rec.age += 1;
      if (c > rec.peak) rec.peak = c;
      if (rec.kind === 'core') {
        // Pyramid: once at +0.6% from the entry fill, once more at +1.2%.
        if (!rec.added && rec.entry > 0 && (c - rec.entry) / rec.entry >= ADD_AT) {
          const buy = sizedBuy(state, symbol, ADD_SIZE_BPS, cashLeft.value);
          if (buy !== null) {
            orders.push(buy);
            cashLeft.value -= BigInt(buy.notional_quote_units);
            st.lastBuyKind = 'add';
          }
          continue;
        }
        if (rec.added && !rec.added2 && rec.entry > 0 && (c - rec.entry) / rec.entry >= ADD2_AT) {
          const buy = sizedBuy(state, symbol, ADD2_SIZE_BPS, cashLeft.value);
          if (buy !== null) {
            orders.push(buy);
            cashLeft.value -= BigInt(buy.notional_quote_units);
            st.lastBuyKind = 'add';
          }
          continue;
        }
        // Exit on the cross back down, or the trailing stop.
        const crossDown = st.emaFast !== null && st.emaSlow !== null && st.emaFast < st.emaSlow;
        const trailed = rec.peak > 0 && (rec.peak - c) / rec.peak >= TRAIL_PCT;
        if (crossDown || trailed) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        // Dip exit: take profit, stop loss, or max hold.
        const ret = rec.entry > 0 ? (c - rec.entry) / rec.entry : 0;
        if (ret >= DIP_TP || ret <= -DIP_STOP || rec.age >= DIP_MAXHOLD) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      continue;
    }

    // Flat: look for an entry. Need enough history first.
    if (st.closes.length < MIN_BARS) continue;
    const n = st.closes.length;
    const crossedUp =
      st.prevFast !== null && st.prevSlow !== null && st.emaFast !== null && st.emaSlow !== null &&
      st.prevFast <= st.prevSlow && st.emaFast > st.emaSlow;
    if (crossedUp && st.coolCore === 0 && st.emaFast !== null && st.emaSlow !== null) {
      const ret48 = n > 48 ? (c - st.closes[n - 49]!) / st.closes[n - 49]! : 0;
      if (ret48 >= TREND_MIN) {
        const buy = sizedBuy(state, symbol, CORE_SIZE_BPS, cashLeft.value);
        if (buy !== null) {
          orders.push(buy);
          cashLeft.value -= BigInt(buy.notional_quote_units);
          st.lastBuyKind = 'core';
        }
        continue;
      }
    }
    // Dip entry: uptrend, rising slow EMA, active symbol, price pulled back to EMA(12).
    if (st.coolDip === 0 && st.emaFast !== null && st.emaSlow !== null && st.emaSlowHist.length >= 13) {
      const slowRising = st.emaSlow > st.emaSlowHist[0]!;
      const active = range60(st) >= RANGE_GATE;
      if (st.emaFast > st.emaSlow && slowRising && active) {
        const dip = (st.emaFast - c) / st.emaFast;
        if (dip >= DIP_LO && dip <= DIP_HI) {
          const buy = sizedBuy(state, symbol, DIP_SIZE_BPS, cashLeft.value);
          if (buy !== null) {
            orders.push(buy);
            cashLeft.value -= BigInt(buy.notional_quote_units);
            st.lastBuyKind = 'dip';
          }
        }
      }
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) symbols.set(symbol, freshState());
  },
  onBatch(state, batch) {
    // Update indicators from this batch's bars before deciding.
    for (const bar of batch.bars) {
      const st = symbols.get(bar.symbol);
      if (st === undefined) continue;
      const c = toPrice(bar.c);
      st.prevFast = st.emaFast;
      st.prevSlow = st.emaSlow;
      const kFast = 2 / (CORE_FAST + 1);
      const kSlow = 2 / (CORE_SLOW + 1);
      st.emaFast = st.emaFast === null ? c : c * kFast + st.emaFast * (1 - kFast);
      st.emaSlow = st.emaSlow === null ? c : c * kSlow + st.emaSlow * (1 - kSlow);
      st.emaSlowHist.push(st.emaSlow);
      if (st.emaSlowHist.length > 13) st.emaSlowHist.shift();
      st.closes.push(c);
      st.highs.push(toPrice(bar.h));
      st.lows.push(toPrice(bar.l));
    }
    applyFills(state, batch);
    // Buys of one reply may spend at most the cash held when deciding; sells of the
    // same reply never fund its buys, so track the budget explicitly.
    return decide(state, { value: state.cash });
  },
});
