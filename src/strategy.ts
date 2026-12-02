import type { BarsState, Batch, OrderInput } from '../vendor/makefun-bars.ts';
import { IndicatorEngine24h, type IndicatorSnapshot24h } from './indicators.ts';

export const RACE_SCORED_BARS = 1440;

const DEFAULT_SCALE_RATIO = 10_000_000n;
const FALLBACK_DEPTH = 900_000_000_000n;
const MIN_TRANCHE_NOTIONAL = 280_000_000n;
const MAX_TRANCHE_NOTIONAL = 380_000_000n;
const IMPACT_TARGET_BPS = 5n;
const MAX_POS_PCT = 99n;
const MIN_REMAINING_VALUE = 5_000_000n;
const ENTRY_MAX_SLIP_BPS = 35;

const ENTRY_CUTOFF_SEQ = 1390;
const LATE_UNWIND_SEQ = 1434;
const SCOUT_START_SEQ = 1080;
const SCOUT_FAILSAFE_SEQ = 1420;
const SCOUT_EXIT_SEQ = 1424;
const SCOUT_NOTIONAL = 350_000_000n;
const SCOUT_FAILSAFE_NOTIONAL = 25_000_000n;
const SCOUT_TP_BPS = 45;
const SCOUT_TRAIL_DROP_BPS = 22;
const SCOUT_SL_BPS = 45;

// Sleeve 1: Expanding Macro Uptrend Rider
const TREND_WARMUP = 75;
const TREND_ENTER_GAP_BPS = 22;
const TREND_MAX_GAP_BPS = 65;
const TREND_EXIT_GAP_BPS = 18;
const TREND_MAX_SESS_GAIN_BPS = 180;
const TREND_MIN_DROP_HI_BPS = -35;
const TREND_MIN_RET60_BPS = 35;
const TREND_SL_BPS = 95;
const TREND_TRAIL_ARM1_BPS = 130;
const TREND_TRAIL_DROP1_BPS = 60;
const TREND_TRAIL_ARM2_BPS = 220;
const TREND_TRAIL_DROP2_BPS = 40;
const TREND_TP_BPS = 380;

// Sleeve 2: Deep Capitulation Washout Reclaim
const WASH_WARMUP = 135;
const WASH_DROP_BPS = 200;
const WASH_REB_MIN_BPS = 38;
const WASH_REB_MAX_BPS = 140;
const WASH_MIN_RET15_BPS = 14;

// Sleeve 3: Bullish/Neutral Pullback Reclaim
const DIP_WARMUP = 110;
const DIP_DROP_BPS = 130;
const DIP_MIN_GAP_BPS = -10;
const DIP_MIN_SLOPE150_BPS = -0.05;
const DIP_REB_MIN_BPS = 32;
const DIP_REB_MAX_BPS = 105;
const DIP_MIN_RET15_BPS = 12;

// Shared Washout/Pullback Exit Parameters
const RECLAIM_SL_BPS = 80;
const RECLAIM_TRAIL_ARM1_BPS = 75;
const RECLAIM_TRAIL_DROP1_BPS = 45;
const RECLAIM_STAGE2_BPS = 170;
const RECLAIM_TRAIL_DROP2_BPS = 34;
const RECLAIM_TP_BPS = 360;
const COOLDOWN_BARS = 60;

type SleeveMode = 'none' | 'trend' | 'wash' | 'dip' | 'scout';

/**
 * Causal 3-Regime Adaptive cbBTC/USDC 24-Hour Race Strategy.
 * Combines:
 * 1. Expanding EMA(45/150) Gap-Band Trend Rider (avoids parabolic tops),
 * 2. Deep Capitulation Washout Reclaim (-200 bps off peak + rebound),
 * 3. Bullish/Neutral Pullback Reclaim (-130..-200 bps off peak),
 * 4. Hour-18 Active Momentum Scout (prevents flat $0.00 charts on dead ranges),
 * executed via depth-adaptive TWAP tranches with a latched TWAP exit engine.
 */
export class TriadRegimeStrategy24h {
  readonly symbol: string;
  readonly indicators = new IndicatorEngine24h();

  filledTrades = 0;
  trackedQty = 0n;
  avgEntryPrice = 0;
  peakPrice = 0;
  cooldownUntil = -1;

  mode: SleeveMode = 'none';
  exiting = false;
  trendRides = 0;
  washRides = 0;
  dipRides = 0;

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.#processFills(state, batch);

    const bar = batch.bars.find((b) => b.symbol === this.symbol);
    if (bar !== undefined) {
      this.indicators.update(bar);
      const closeNum = Number(bar.c);
      if (this.trackedQty > 0n && closeNum > this.peakPrice) {
        this.peakPrice = closeNum;
      }
    }

    if (state.warmingUp || bar === undefined) {
      return [];
    }

    const scoredSeq = batch.seq - state.warmupBars;
    if (scoredSeq < 0 || scoredSeq >= RACE_SCORED_BARS - 1) {
      return [];
    }

    const close = BigInt(bar.c);
    const closeNum = Number(bar.c);
    const qty = state.positions.get(this.symbol)?.qty ?? 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minRemVal =
      minNotional + 4_000_000n > MIN_REMAINING_VALUE ? minNotional + 4_000_000n : MIN_REMAINING_VALUE;
    const scaleRatio = this.#scaleRatio(state);
    const dynTranche = this.#computeTranche(bar.c_depth[0]);

    // 1. Finish any latched TWAP exit or late-window unwind cleanly
    if (qty > 0n && (this.exiting || scoredSeq >= LATE_UNWIND_SEQ)) {
      return this.#twapSellSlice(state, qty, dynTranche, close, scaleRatio, minNotional, minRemVal);
    }

    // 2. Hour-18 Active Momentum Scout if zero trades have occurred (returns null unless firing)
    if (this.filledTrades === 0 && scoredSeq >= SCOUT_START_SEQ && this.indicators.count >= 60) {
      const scoutOrders = this.#evaluateScout(state, scoredSeq, minNotional);
      if (scoutOrders !== null) return scoutOrders;
    }
    if (qty > 0n && this.mode === 'scout') {
      const gainBps = this.avgEntryPrice > 0 ? ((closeNum - this.avgEntryPrice) / this.avgEntryPrice) * 10_000 : 0;
      const dropPkBps = this.peakPrice > 0 ? ((this.peakPrice - closeNum) / this.peakPrice) * 10_000 : 0;
      if (
        gainBps <= -SCOUT_SL_BPS ||
        (gainBps >= SCOUT_TP_BPS && dropPkBps >= SCOUT_TRAIL_DROP_BPS) ||
        scoredSeq >= SCOUT_EXIT_SEQ
      ) {
        return this.#sanitizeSell(state, qty, qty, close, minNotional, minRemVal);
      }
      return [];
    }

    if (this.indicators.count < 60) {
      return [];
    }

    const snap = this.indicators.snapshot();

    // 3. Active position exit management
    if (qty > 0n && this.avgEntryPrice > 0) {
      const exitOrders = this.#evaluateExit(
        state,
        snap,
        scoredSeq,
        qty,
        dynTranche,
        close,
        scaleRatio,
        minNotional,
        minRemVal,
      );
      if (exitOrders !== null) return exitOrders;
    }

    // 4. Entry & TWAP scale-in management
    if (scoredSeq >= ENTRY_CUTOFF_SEQ || scoredSeq < this.cooldownUntil) {
      return [];
    }

    return this.#evaluateEntry(state, snap, qty, dynTranche, close, minNotional);
  }

  #evaluateScout(
    state: BarsState,
    scoredSeq: number,
    minNotional: bigint,
  ): OrderInput[] | null {
    const snap = this.indicators.snapshot();
    const microUptrend =
      snap.close > snap.ema15 &&
      snap.ema15 > snap.ema60 &&
      snap.ret15Bps >= 8 &&
      scoredSeq < 1400;

    if (microUptrend || scoredSeq >= SCOUT_FAILSAFE_SEQ) {
      const failsafeAmt =
        minNotional + 100_000n > SCOUT_FAILSAFE_NOTIONAL
          ? minNotional + 100_000n
          : SCOUT_FAILSAFE_NOTIONAL;
      const rawAmt = scoredSeq < SCOUT_FAILSAFE_SEQ ? SCOUT_NOTIONAL : failsafeAmt;
      const slip = scoredSeq < SCOUT_FAILSAFE_SEQ ? 45 : 10_000;
      const orders = this.#sanitizeBuy(state, rawAmt, minNotional, slip);
      if (orders.length > 0) {
        this.mode = 'scout';
        return orders;
      }
    }
    return null;
  }

  #evaluateExit(
    state: BarsState,
    snap: IndicatorSnapshot24h,
    scoredSeq: number,
    qty: bigint,
    dynTranche: bigint,
    close: bigint,
    scaleRatio: bigint,
    minNotional: bigint,
    minRemVal: bigint,
  ): OrderInput[] | null {
    const gainBps = ((snap.close - this.avgEntryPrice) / this.avgEntryPrice) * 10_000;
    const dropPkBps = this.peakPrice > 0 ? ((this.peakPrice - snap.close) / this.peakPrice) * 10_000 : 0;

    if (this.mode === 'trend') {
      if (gainBps <= -TREND_SL_BPS) {
        this.cooldownUntil = scoredSeq + COOLDOWN_BARS;
        return this.#sanitizeSell(state, qty, qty, close, minNotional, minRemVal);
      }
      const trailDrop = gainBps >= TREND_TRAIL_ARM2_BPS ? TREND_TRAIL_DROP2_BPS : TREND_TRAIL_DROP1_BPS;
      const trailHit = gainBps >= TREND_TRAIL_ARM1_BPS && dropPkBps >= trailDrop;
      const bandExit = snap.gap45_150Bps <= -TREND_EXIT_GAP_BPS;
      if (bandExit || gainBps >= TREND_TP_BPS || trailHit) {
        this.exiting = true;
        this.cooldownUntil = scoredSeq + COOLDOWN_BARS;
        return this.#twapSellSlice(state, qty, dynTranche, close, scaleRatio, minNotional, minRemVal);
      }
      return null;
    }

    if (gainBps <= -RECLAIM_SL_BPS) {
      this.cooldownUntil = scoredSeq + COOLDOWN_BARS;
      return this.#sanitizeSell(state, qty, qty, close, minNotional, minRemVal);
    }
    const trailDrop = gainBps >= RECLAIM_STAGE2_BPS ? RECLAIM_TRAIL_DROP2_BPS : RECLAIM_TRAIL_DROP1_BPS;
    const trailHit = gainBps >= RECLAIM_TRAIL_ARM1_BPS && dropPkBps >= trailDrop;
    if (gainBps >= RECLAIM_TP_BPS || trailHit) {
      this.exiting = true;
      this.cooldownUntil = scoredSeq + COOLDOWN_BARS;
      return this.#twapSellSlice(state, qty, dynTranche, close, scaleRatio, minNotional, minRemVal);
    }
    return null;
  }

  #evaluateEntry(
    state: BarsState,
    snap: IndicatorSnapshot24h,
    qty: bigint,
    dynTranche: bigint,
    close: bigint,
    minNotional: bigint,
  ): OrderInput[] {
    const posVal = state.value(this.symbol, qty, close);
    const eq = BigInt(state.account.equity_quote_units);
    const maxPosVal = (eq * MAX_POS_PCT) / 100n;
    if (posVal >= maxPosVal || state.cash < minNotional) {
      return [];
    }

    const room = maxPosVal - posVal;
    const rawAmt = dynTranche < room ? dynTranche : room;

    // Scale into an existing open sleeve while its local confirmation holds
    if (qty > 0n) {
      const trendScaleOk = this.mode === 'trend' && snap.slope45Bps > 0 && snap.close > snap.ema45;
      const reclaimScaleOk =
        (this.mode === 'wash' || this.mode === 'dip') &&
        snap.close > snap.ema15 &&
        snap.ema15 > snap.ema60;
      if (trendScaleOk || reclaimScaleOk) {
        return this.#sanitizeBuy(state, rawAmt, minNotional, ENTRY_MAX_SLIP_BPS);
      }
      return [];
    }

    const inWash =
      this.washRides < 1 &&
      snap.count >= WASH_WARMUP &&
      snap.dropFromSessionHighBps <= -WASH_DROP_BPS &&
      snap.reboundFromTroughBps >= WASH_REB_MIN_BPS &&
      snap.reboundFromTroughBps <= WASH_REB_MAX_BPS &&
      snap.close > snap.ema15 &&
      snap.ema15 > snap.ema60 &&
      snap.ret15Bps >= WASH_MIN_RET15_BPS;

    const inTrend =
      this.trendRides < 1 &&
      snap.count >= TREND_WARMUP &&
      snap.gap45_150Bps >= TREND_ENTER_GAP_BPS &&
      snap.gap45_150Bps <= TREND_MAX_GAP_BPS &&
      snap.gap45_150Bps > snap.prevGap45_150Bps &&
      snap.slope45Bps > 0 &&
      snap.slope150Bps > 0 &&
      snap.close > snap.ema15 &&
      snap.ema15 > snap.ema45 &&
      snap.sessionGainBps <= TREND_MAX_SESS_GAIN_BPS &&
      snap.dropFromSessionHighBps >= TREND_MIN_DROP_HI_BPS &&
      snap.ret60Bps >= TREND_MIN_RET60_BPS;

    const inDip =
      this.dipRides < 1 &&
      this.trendRides < 1 &&
      snap.count >= DIP_WARMUP &&
      snap.gap45_150Bps >= DIP_MIN_GAP_BPS &&
      snap.slope150Bps >= DIP_MIN_SLOPE150_BPS &&
      snap.dropFromSessionHighBps <= -DIP_DROP_BPS &&
      snap.dropFromSessionHighBps > -WASH_DROP_BPS &&
      snap.reboundFromTroughBps >= DIP_REB_MIN_BPS &&
      snap.reboundFromTroughBps <= DIP_REB_MAX_BPS &&
      snap.close > snap.ema15 &&
      snap.ema15 > snap.ema60 &&
      snap.ret15Bps >= DIP_MIN_RET15_BPS;

    if (inWash || inTrend || inDip) {
      const orders = this.#sanitizeBuy(state, rawAmt, minNotional, ENTRY_MAX_SLIP_BPS);
      if (orders.length > 0) {
        this.mode = inWash ? 'wash' : inTrend ? 'trend' : 'dip';
        return orders;
      }
    }
    return [];
  }

  #processFills(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.client_id.startsWith('_')) {
        continue;
      }
      this.filledTrades += 1;
      if (fill.symbol !== this.symbol) {
        continue;
      }

      const fillQty = BigInt(fill.qty);
      const fillPx = Number(fill.price);
      if (fill.side === 'buy') {
        const prevNum = Number(this.trackedQty);
        const addNum = Number(fillQty);
        if (prevNum + addNum > 0) {
          this.avgEntryPrice = (prevNum * this.avgEntryPrice + addNum * fillPx) / (prevNum + addNum);
        }
        this.trackedQty += fillQty;
        if (fillPx > this.peakPrice) {
          this.peakPrice = fillPx;
        }
      } else {
        this.trackedQty = this.trackedQty > fillQty ? this.trackedQty - fillQty : 0n;
        if (this.trackedQty === 0n) {
          this.#completeRoundTrip();
        }
      }
    }

    const pos = state.positions.get(this.symbol);
    const liveQty = pos?.qty ?? 0n;
    if (liveQty === 0n && this.trackedQty > 0n) {
      this.#completeRoundTrip();
    } else if (liveQty > 0n) {
      this.trackedQty = liveQty;
      if (this.avgEntryPrice <= 0 && pos !== undefined) {
        this.avgEntryPrice = Number((pos.cost * this.#scaleRatio(state)) / liveQty);
      }
    }
  }

  #completeRoundTrip(): void {
    if (this.mode === 'trend') this.trendRides += 1;
    else if (this.mode === 'wash') this.washRides += 1;
    else if (this.mode === 'dip') this.dipRides += 1;
    this.trackedQty = 0n;
    this.avgEntryPrice = 0;
    this.peakPrice = 0;
    this.mode = 'none';
    this.exiting = false;
  }

  #computeTranche(rawDepth: string | undefined): bigint {
    const depth = rawDepth !== undefined && BigInt(rawDepth) > 0n ? BigInt(rawDepth) : FALLBACK_DEPTH;
    let tranche = (depth * IMPACT_TARGET_BPS) / 10_000n;
    if (tranche < MIN_TRANCHE_NOTIONAL) tranche = MIN_TRANCHE_NOTIONAL;
    if (tranche > MAX_TRANCHE_NOTIONAL) tranche = MAX_TRANCHE_NOTIONAL;
    return tranche;
  }

  #scaleRatio(state: BarsState): bigint {
    const sym = state.symbols.get(this.symbol);
    if (sym === undefined) return DEFAULT_SCALE_RATIO;
    const exp = sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale;
    return exp >= 0 ? 10n ** BigInt(exp) : DEFAULT_SCALE_RATIO;
  }

  #twapSellSlice(
    state: BarsState,
    heldQty: bigint,
    dynTranche: bigint,
    close: bigint,
    scaleRatio: bigint,
    minNotional: bigint,
    minRemVal: bigint,
  ): OrderInput[] {
    const posVal = state.value(this.symbol, heldQty, close);
    if (posVal > dynTranche * 2n) {
      const sliceQty = (dynTranche * scaleRatio) / close + 1n;
      const targetQty = sliceQty < heldQty ? sliceQty : heldQty;
      return this.#sanitizeSell(state, heldQty, targetQty, close, minNotional, minRemVal);
    }
    return this.#sanitizeSell(state, heldQty, heldQty, close, minNotional, minRemVal);
  }

  #sanitizeBuy(
    state: BarsState,
    rawNotional: bigint,
    minNotional: bigint,
    maxSlippageBps: number,
  ): OrderInput[] {
    const room = state.weightRoom(this.symbol);
    let amt = rawNotional <= state.cash ? rawNotional : state.cash;
    if (amt > room) amt = room;
    if (amt < minNotional) return [];
    return [
      {
        side: 'buy',
        symbol: this.symbol,
        notional_quote_units: amt,
        max_slippage_bps: maxSlippageBps,
      },
    ];
  }

  #sanitizeSell(
    state: BarsState,
    heldQty: bigint,
    requestedQty: bigint,
    close: bigint,
    minNotional: bigint,
    minRemVal: bigint,
  ): OrderInput[] {
    if (heldQty <= 0n || requestedQty <= 0n) return [];
    let sq = requestedQty >= heldQty ? heldQty : requestedQty;
    if (sq < heldQty) {
      const sellVal = state.value(this.symbol, sq, close);
      const remVal = state.value(this.symbol, heldQty - sq, close);
      if (sellVal < minNotional || remVal < minRemVal) {
        sq = heldQty;
      }
    }
    return [
      {
        side: 'sell',
        symbol: this.symbol,
        qty: sq,
        max_slippage_bps: 10_000,
      },
    ];
  }
}
