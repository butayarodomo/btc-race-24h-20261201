/**
 * Entrypoint for the 24-hour cbBTC/USDC trading race (`agent-fun/bars-replay/v1`).
 * Initializes TriadRegimeStrategy24h on hello and emits deterministic orders per batch.
 */
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { TriadRegimeStrategy24h } from './src/strategy.ts';

let symbol = 'CBBTC';
let strategy = new TriadRegimeStrategy24h(symbol);

await runBars({
  onHello(state: BarsState): void {
    symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    strategy = new TriadRegimeStrategy24h(symbol);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return strategy.onBatch(state, batch);
  },
});
