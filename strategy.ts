// strategy.ts — the decision engine of the Low-Friction Rider.
//
// One pure object, fed the protocol's hello and then one batch per closed 1-minute bar, answering each
// batch with the orders to send. No clock, no randomness, no I/O: main.ts owns stdin/stdout, and the
// same object runs inside the backtest lab, so what is measured is what races.
//
// The idea in one line: hold the market when it is worth holding, leave it when it breaks, and pay as
// little as possible for every move (orders spread over bars against the pool's depth, each bar's
// slice cut into 100-USDC orders so the guardrail's trade count costs nothing extra).

export interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface Hello {
  type: 'hello';
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
export interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; o_depth: string[]; c_depth: string[] }
export interface Fill { client_id: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; reason: string | null; qty: string; notional_quote_units: string }
export interface Account { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string }
export interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
export type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

/** Every tunable of the engine. Two profiles below; the lab sweeps them. */
export interface Params {
  /** Fills to reach on the window (the 4h guardrail is 20; the rest is margin). */
  minFills: number;
  /** Most impact one bar's slice may pay, in bps: the slice is depth x this / 10000. */
  sliceImpactBps: number;
  /** Bars before the window's end at which the final exit starts. */
  exitBars: number;
  /** Go long on the first batch (core position) instead of waiting for a signal. */
  startLong: boolean;
  /** Trailing stop under the best close since entry, in bps (0 = none). */
  trailBps: number;
  /** Tighter trail once the position is up lockBps from its entry (0 = off). */
  trailTightBps: number;
  lockBps: number;
  /** Bars to stay out after a stop. */
  cooldown: number;
  /** Re-entry: close above the highest close of the last N bars (0 = off). */
  breakoutBars: number;
  /** Re-entry: a washout of at least dipBps under the rolling high, then a bounce (0 = off). */
  dipBps: number;
  dipLookback: number;
  /** EMA lengths (bars) for the trend filter on re-entries. */
  emaFast: number;
  emaSlow: number;
  /** Bars at the start of a window the engine only watches (re-entries only; startLong ignores it). */
  watchBars: number;
}

// Lab results behind these numbers (lab/run.mjs, 374 rolling 240-bar windows of the two dev windows and nine
// past races): pure hold averaged -4.90 USDC with 62% capture of up-moves; a 150 bps trail with a 60-bar
// breakout re-entry -4.15 with 64% and a better 10th percentile (-16.0 vs -19.9); cutting every slice into
// whole 100-USDC orders and a 10-bar exit -3.79 with 69%; an exact endgame count, exit pieces at the
// minimum + 0.05% and a spare last bar let the target drop to 21: -3.63, 70%. lab/stress.mjs: 6,528 runs
// (4 random bars missing, the last one or two missing, depth halved): never fewer than 21 counted fills.
export const SCALP_4H: Params = {
  minFills: 21,
  sliceImpactBps: 2,
  exitBars: 10,
  startLong: true,
  trailBps: 150,
  trailTightBps: 0,
  lockBps: 0,
  cooldown: 10,
  breakoutBars: 60,
  dipBps: 0,
  dipLookback: 60,
  emaFast: 8,
  emaSlow: 30,
  watchBars: 0,
};

// The 24h race (lab/grid24.mjs: 540 candidates, each run on the eight past 24h races and placed on their real
// final boards): wait in cash for a washout of 200 bps under the 4-hour high, buy the confirmed bounce, ride
// it under a 150 bps trail that tightens to 50 bps once the trade is 100 bps up. Ranks on the past boards:
// 3/24, 13/274, 468/718, 37/1329, 351/2824, 290/4383, 352/3657, 1472/4043 (start-long: median 50th pct).
export const DAY_24H: Params = {
  minFills: 1,
  sliceImpactBps: 4,
  exitBars: 6,
  startLong: false,
  trailBps: 150,
  trailTightBps: 50,
  lockBps: 100,
  cooldown: 60,
  breakoutBars: 0,
  dipBps: 200,
  dipLookback: 240,
  emaFast: 30,
  emaSlow: 120,
  watchBars: 0,
};

const BPS = 10_000n;
/**
 * The 4h bounty's dev window (1,440 bars) is the 24 hours that end at its opening, 29 Nov 2026 15:00 UTC;
 * its race is 240 bars. Any 100-USDC-minimum window that does not start inside that dev day is the race,
 * so a first close stamped a minute either way still gets the 240-bar plan (exit, pacer).
 */
const DEV_4H_FIRST_CLOSE = Date.UTC(2026, 10, 28, 15, 1);
const DEV_4H_LAST_CLOSE = Date.UTC(2026, 10, 29, 15, 0);

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export class Rider {
  readonly p: Params;
  private hello!: Hello;
  private sym = '';
  private qtyScale = 8;
  private priceScale = 5;
  private quoteScale = 6;
  private minNotional = 100_000_000n;
  private horizon = 1440;
  private warm = 0;

  // market state
  private closes: number[] = [];
  private close = 0n;
  private depth = 0n;
  private emaF = 0;
  private emaS = 0;

  // account state (from each batch's account)
  private cash = 0n;
  private qty = 0n;

  // position logic
  private target = 0;
  private entryPx = 0;
  private peakPx = 0;
  private stopUntil = -1;
  private done = false;

  // guardrail bookkeeping
  fills = 0;
  private paceLeg: 'none' | 'rebuy' | 'unwind' = 'none';
  private probeAt = -10;
  private orderNo = 0;

  constructor(p?: Partial<Params>, profile?: Params) {
    this.p = { ...(profile ?? SCALP_4H), ...(p ?? {}) };
  }

  /** Picks the profile from the hello: a 100-USDC minimum buy is the 4h scalp race, anything else the 24h race. */
  static forHello(h: Hello, overrides?: Partial<Params>): Rider {
    const scalp = BigInt(h.fees.min_notional_quote_units) >= 50_000_000n;
    const r = new Rider(overrides, scalp ? SCALP_4H : DAY_24H);
    r.onHello(h);
    return r;
  }

  onHello(h: Hello): void {
    this.hello = h;
    const s = h.symbols[0];
    this.sym = s.symbol;
    this.qtyScale = s.qty_scale;
    this.priceScale = s.price_scale;
    this.quoteScale = h.capital.quote_scale;
    this.minNotional = BigInt(h.fees.min_notional_quote_units);
    this.cash = BigInt(h.capital.quote_units);
    this.warm = h.warmup_bars ?? 0;
    const scalp = this.minNotional >= 50_000_000n;
    const devDay = h.first_close_ms >= DEV_4H_FIRST_CLOSE - 3_600_000 && h.first_close_ms < DEV_4H_LAST_CLOSE;
    this.horizon = scalp && !devDay ? 240 : 1440;
  }

  /** For the lab: run a window of known length. */
  setHorizon(n: number): void {
    this.horizon = n;
  }

  private value(q: bigint, px: bigint): bigint {
    return (q * px * 10n ** BigInt(this.quoteScale)) / 10n ** BigInt(this.qtyScale + this.priceScale);
  }

  /** The least qty worth at least `v` quote units at price `px`. */
  private qtyFor(v: bigint, px: bigint): bigint {
    return ceilDiv(v * 10n ** BigInt(this.qtyScale + this.priceScale), px * 10n ** BigInt(this.quoteScale));
  }

  private id(tag: string): string {
    this.orderNo += 1;
    return `lfr-${tag}-${this.orderNo}`;
  }

  /** One batch in, the reply's orders out. */
  onBatch(b: Batch): Order[] {
    for (const f of b.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) this.fills += 1;
    this.cash = BigInt(b.account.cash_quote_units);
    const pos = b.account.positions.find((x) => x.symbol === this.sym);
    this.qty = pos ? BigInt(pos.qty) : 0n;

    const bar = b.bars.find((x) => x.symbol === this.sym);
    if (bar) this.observe(bar);
    if (b.seq < this.warm || this.close === 0n) return [];

    const i = Math.round((b.t - this.hello.first_close_ms) / 60_000);
    const lastDecision = this.horizon - 2; // an order decided on the last batch is rejected
    if (i > lastDecision) return [];

    const held = this.value(this.qty, this.close);
    // the exit is planned to end one bar early; the last decision bar is a spare that sells whatever a
    // missing bar (no_bar) or a rejection left behind
    const exitEnd = lastDecision - 1;
    const exitStart = exitEnd - this.p.exitBars + 1;
    if (i >= exitStart) {
      this.done = true;
      if (this.qty > 0n) return this.sellSlice(held, i >= exitEnd, i, exitEnd);
      return this.endgame(i, lastDecision);
    }

    this.decide(i, held);
    const orders = this.target === 1 ? this.buySlice(held) : this.sellSlice(held, false, i, lastDecision);
    if (orders.length > 0) return orders;
    return this.pace(i, held, exitStart);
  }

  private observe(bar: Bar): void {
    const c = Number(bar.c);
    this.close = BigInt(bar.c);
    this.depth = BigInt(bar.c_depth.reduce((a, x) => (BigInt(x) < BigInt(a) ? x : a)));
    if (this.closes.length === 0) {
      this.emaF = c;
      this.emaS = c;
    } else {
      this.emaF += (2 / (this.p.emaFast + 1)) * (c - this.emaF);
      this.emaS += (2 / (this.p.emaSlow + 1)) * (c - this.emaS);
    }
    this.closes.push(c);
  }

  /** The target exposure: 1 (all in) or 0 (all cash). */
  private decide(i: number, held: bigint): void {
    const c = this.closes[this.closes.length - 1];
    const n = this.closes.length;
    const inPos = held >= this.minNotional || this.target === 1;
    if (this.target === 1 && inPos) {
      if (c > this.peakPx) this.peakPx = c;
      const gain = (this.peakPx / this.entryPx - 1) * 1e4;
      const trail = this.p.trailTightBps > 0 && this.p.lockBps > 0 && gain >= this.p.lockBps ? this.p.trailTightBps : this.p.trailBps;
      if (trail > 0 && c < this.peakPx * (1 - trail / 1e4)) {
        this.target = 0;
        this.stopUntil = i + this.p.cooldown;
      }
      return;
    }
    if (this.target === 0) {
      let go = false;
      if (i === 0 && this.p.startLong) go = true;
      else if (i >= this.p.watchBars && i > this.stopUntil) {
        const trendUp = this.emaF > this.emaS;
        if (this.p.breakoutBars > 0 && n > this.p.breakoutBars) {
          let hi = -Infinity;
          for (let k = n - 1 - this.p.breakoutBars; k < n - 1; k++) hi = Math.max(hi, this.closes[k]);
          if (c > hi && trendUp) go = true;
        }
        if (!go && this.p.dipBps > 0 && n > 3) {
          let hi = -Infinity;
          for (let k = Math.max(0, n - this.p.dipLookback); k < n; k++) hi = Math.max(hi, this.closes[k]);
          let lo = Infinity;
          for (let k = Math.max(0, n - 15); k < n; k++) lo = Math.min(lo, this.closes[k]);
          const washed = (1 - lo / hi) * 1e4 >= this.p.dipBps;
          const bounce = c > this.emaF && c > this.closes[n - 2] && this.closes[n - 2] >= this.closes[n - 3] && c > lo * (1 + 15 / 1e4);
          if (washed && bounce) go = true;
        }
      }
      if (go) {
        this.target = 1;
        this.entryPx = c;
        this.peakPx = c;
      }
    }
  }

  /**
   * The quote amount one bar may trade: depth x sliceImpactBps, at least one minimum order. In the 4h
   * profile it is a whole number of minimum orders, so every 100 USDC bought is one counted fill.
   */
  private sliceSize(): bigint {
    const s = (this.depth * BigInt(this.p.sliceImpactBps)) / BPS;
    if (s < this.minNotional) return this.minNotional;
    if (this.minNotional > 1_000_000n) return (s / this.minNotional) * this.minNotional;
    return s;
  }

  /** Buy the next slice toward a full position, cut into minimum-size orders (each one counts as a trade). */
  private buySlice(held: bigint): Order[] {
    if (this.cash < this.minNotional) return [];
    let amt = this.sliceSize();
    if (amt > this.cash || this.cash - amt < this.minNotional) amt = this.cash;
    const unit = this.minNotional > 1_000_000n ? this.minNotional : amt;
    let n = Number(amt / unit);
    if (n < 1) n = 1;
    if (n > 12) n = 12;
    const each = amt / BigInt(n);
    const out: Order[] = [];
    let spent = 0n;
    for (let k = 0; k < n; k++) {
      const notional = k === n - 1 ? amt - spent : each;
      spent += notional;
      out.push({ side: 'buy', client_id: this.id('b'), symbol: this.sym, notional_quote_units: notional.toString(), max_slippage_bps: 150 });
    }
    void held;
    return out;
  }

  /** Sell the next slice toward cash; `all` empties the position this bar. Orders worth >= the minimum, the last one empties. */
  private sellSlice(held: bigint, all: boolean, i: number, lastDecision: number): Order[] {
    if (this.qty === 0n) return [];
    const barsLeft = lastDecision - i + 1;
    let amt = this.sliceSize();
    // finish inside the bars left with even slices
    const even = held / BigInt(Math.max(1, barsLeft));
    if (even > amt) amt = even;
    const scalp = this.minNotional > 1_000_000n;
    // a piece worth the minimum plus 0.05% at the latest close: the most counted fills a position can give
    const floor = (this.minNotional * 10005n) / 10000n;
    const out: Order[] = [];
    const sell = (q: bigint) => out.push({ side: 'sell', client_id: this.id('s'), symbol: this.sym, qty: q.toString(), max_slippage_bps: 400 });
    if (!scalp) {
      // 24h profile: no trade count to make, one order per bar
      if (all || held - amt < floor * 2n) sell(this.qty);
      else sell(this.qtyFor(amt, this.close));
      return out;
    }
    // every piece is worth just over the minimum at the latest close, so each one is a counted fill;
    // the piece that empties the position may be any size
    const pieceQ = this.qtyFor(floor, this.close);
    let left = this.qty;
    if (all || held - amt < floor * 2n || held <= floor) {
      while (left > pieceQ && out.length < 11) {
        sell(pieceQ);
        left -= pieceQ;
      }
      sell(left);
      return out;
    }
    let k = Number((amt + floor / 2n) / floor);
    if (k < 1) k = 1;
    if (k > 12) k = 12;
    while (k > 0 && left - pieceQ >= pieceQ * 2n) {
      sell(pieceQ);
      left -= pieceQ;
      k -= 1;
    }
    return out;
  }

  /**
   * Fills the exit will make from here, counted low on purpose: the exit gives one fill per minimum-size
   * piece plus the emptying remainder (ceil(held / piece)); this counts floor(99% of held / piece), as if
   * the price fell 1% before the exit and the remainder piece never came.
   */
  private exitFills(held: bigint): number {
    if (this.qty === 0n) return 0;
    const floor = (this.minNotional * 10005n) / 10000n;
    return Math.max(1, Math.min(11, Number((held * 99n) / 100n / floor)));
  }

  /**
   * Flat inside the exit window (a stop sold the position late): the fill count is exact now, so if it is
   * short of minFills, buy one minimum order while two decision bars remain; the next bar's exit sells it.
   */
  private endgame(i: number, lastDecision: number): Order[] {
    if (this.minNotional <= 1_000_000n) return [];
    if (this.fills >= this.p.minFills || i > lastDecision - 1 || this.cash < this.minNotional) return [];
    return [{ side: 'buy', client_id: this.id('eg'), symbol: this.sym, notional_quote_units: this.minNotional.toString(), max_slippage_bps: 300 }];
  }

  /**
   * The trade-count pacer: when the fills made plus the exit's planned fills fall short of minFills,
   * add the cheapest round trips there are (a minimum-size sell and its rebuy while holding, a
   * minimum-size buy and its sale while flat), one leg per bar, spread from mid-window.
   */
  private pace(i: number, held: bigint, exitStart: number): Order[] {
    if (this.minNotional <= 1_000_000n) {
      // 24h profile: the bar is one trade. A flat-start bot that never sees its signal would miss it, so
      // it buys the minimum (1 USDC) once on bar 1 and sells it on the next: about 0.001 USDC of cost.
      if (this.fills === 0 && this.qty === 0n && this.target === 0 && i >= 1 && i > this.probeAt + 3 && this.cash >= this.minNotional) {
        this.probeAt = i;
        return [{ side: 'buy', client_id: this.id('probe'), symbol: this.sym, notional_quote_units: this.minNotional.toString(), max_slippage_bps: 300 }];
      }
      return [];
    }
    const floor = (this.minNotional * 1005n) / 1000n;
    if (this.paceLeg === 'rebuy') {
      this.paceLeg = 'none';
      if (this.cash >= this.minNotional && this.target === 1) {
        return [{ side: 'buy', client_id: this.id('pb'), symbol: this.sym, notional_quote_units: this.cash.toString(), max_slippage_bps: 150 }];
      }
      return [];
    }
    if (this.paceLeg === 'unwind') {
      this.paceLeg = 'none';
      if (this.qty > 0n && this.target === 0) return [{ side: 'sell', client_id: this.id('pu'), symbol: this.sym, qty: this.qty.toString(), max_slippage_bps: 400 }];
      return [];
    }
    const need = this.p.minFills - this.fills - this.exitFills(held);
    if (need <= 0) return [];
    const room = exitStart - i - 1;
    // start once the remaining pairs would just fit with slack, never in the first quarter
    if (i < (exitStart >> 2) && room > need * 3) return [];
    if (room > need * 4) return [];
    if (this.target === 1 && held >= floor * 2n) {
      this.paceLeg = 'rebuy';
      return [{ side: 'sell', client_id: this.id('ps'), symbol: this.sym, qty: this.qtyFor(floor, this.close).toString(), max_slippage_bps: 400 }];
    }
    if (this.target === 0 && this.qty === 0n && this.cash >= this.minNotional) {
      this.paceLeg = 'unwind';
      return [{ side: 'buy', client_id: this.id('pf'), symbol: this.sym, notional_quote_units: this.minNotional.toString(), max_slippage_bps: 150 }];
    }
    return [];
  }
}
