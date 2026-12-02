import type { Bar } from '../vendor/makefun-bars.ts';

/**
 * Snapshot of causal multi-horizon indicators computed strictly from closed bars.
 */
export interface IndicatorSnapshot24h {
  count: number;
  close: number;
  ema15: number;
  ema45: number;
  ema60: number;
  ema150: number;
  gap45_150Bps: number;
  prevGap45_150Bps: number;
  slope45Bps: number;
  slope150Bps: number;
  atrBps: number;
  sessionGainBps: number;
  dropFromSessionHighBps: number;
  reboundFromTroughBps: number;
  ret15Bps: number;
  ret60Bps: number;
}

/**
 * Streaming causal indicator engine for 1-minute cbBTC bars.
 * Maintains recursive EMAs (15, 45, 60, 150), session high/trough wave
 * structure, Wilder-style ATR in bps, and multi-horizon momentum returns.
 */
export class IndicatorEngine24h {
  readonly closes: number[] = [];
  ema15 = 0;
  ema45 = 0;
  ema60 = 0;
  ema150 = 0;
  prevEma45 = 0;
  prevEma150 = 0;
  atrBps = 0;
  sessionOpen = 0;
  sessionHigh = 0;
  troughSinceHigh = Number.POSITIVE_INFINITY;

  get count(): number {
    return this.closes.length;
  }

  update(bar: Bar): void {
    const close = Number(bar.c);
    const high = Number(bar.h);
    const low = Number(bar.l);
    const prevClose = this.closes.length > 0 ? this.closes[this.closes.length - 1] : close;

    this.closes.push(close);
    const n = this.closes.length;
    const trBps =
      close > 0
        ? (Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)) / close) *
          10_000
        : 0;

    if (n === 1) {
      this.sessionOpen = close;
      this.sessionHigh = close;
      this.troughSinceHigh = close;
      this.ema15 = close;
      this.ema45 = close;
      this.ema60 = close;
      this.ema150 = close;
      this.prevEma45 = close;
      this.prevEma150 = close;
      this.atrBps = trBps;
      return;
    }

    if (close > this.sessionHigh) {
      this.sessionHigh = close;
      this.troughSinceHigh = close;
    } else if (close < this.troughSinceHigh) {
      this.troughSinceHigh = close;
    }

    this.prevEma45 = this.ema45;
    this.prevEma150 = this.ema150;
    this.ema15 += (2 / 16) * (close - this.ema15);
    this.ema45 += (2 / 46) * (close - this.ema45);
    this.ema60 += (2 / 61) * (close - this.ema60);
    this.ema150 += (2 / 151) * (close - this.ema150);
    this.atrBps += (2 / 31) * (trBps - this.atrBps);
  }

  retBps(lookback: number): number {
    const n = this.closes.length;
    if (n <= lookback) return 0;
    const base = this.closes[n - 1 - lookback];
    const curr = this.closes[n - 1];
    return base > 0 ? ((curr - base) / base) * 10_000 : 0;
  }

  snapshot(): IndicatorSnapshot24h {
    const n = this.closes.length;
    const close = n > 0 ? this.closes[n - 1] : 0;
    const gap45_150Bps =
      this.ema150 > 0 ? ((this.ema45 - this.ema150) / this.ema150) * 10_000 : 0;
    const prevGap45_150Bps =
      this.prevEma150 > 0 ? ((this.prevEma45 - this.prevEma150) / this.prevEma150) * 10_000 : 0;
    const slope45Bps =
      this.prevEma45 > 0 ? ((this.ema45 - this.prevEma45) / this.prevEma45) * 10_000 : 0;
    const slope150Bps =
      this.prevEma150 > 0 ? ((this.ema150 - this.prevEma150) / this.prevEma150) * 10_000 : 0;

    return {
      count: n,
      close,
      ema15: this.ema15,
      ema45: this.ema45,
      ema60: this.ema60,
      ema150: this.ema150,
      gap45_150Bps,
      prevGap45_150Bps,
      slope45Bps,
      slope150Bps,
      atrBps: this.atrBps,
      sessionGainBps:
        this.sessionOpen > 0 ? ((close - this.sessionOpen) / this.sessionOpen) * 10_000 : 0,
      dropFromSessionHighBps:
        this.sessionHigh > 0 ? ((close - this.sessionHigh) / this.sessionHigh) * 10_000 : 0,
      reboundFromTroughBps:
        this.troughSinceHigh > 0 && Number.isFinite(this.troughSinceHigh)
          ? ((close - this.troughSinceHigh) / this.troughSinceHigh) * 10_000
          : 0,
      ret15Bps: this.retBps(15),
      ret60Bps: this.retBps(60),
    };
  }
}
