import {
  ETHEREUM_BLOCK_TIME_MS,
  TOKENS,
  ethereumNetworkFeeWei,
  getVenue,
  pairForChain,
  quoteFromDexAmounts,
  weiToUsd,
  type DexAmounts,
  type EthereumFeeState,
  type FeedHealth,
  type FeedStatus,
  type VenueQuote,
} from '@arb/core';
import { FeedConfigError, errorMessage } from '../../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type HealthThresholds,
  type Logger,
  type RandomFn,
  type TimerHandle,
} from '../../types.js';
import { medianNumber } from '../../util/numbers.js';
import { RateLimiter } from '../../util/rateLimiter.js';
import { withRetry } from '../../util/retry.js';
import {
  ETHEREUM_DEX_VENUES,
  UNISWAP_FEE_BY_VENUE,
  runEthereumBootChecks,
  type EthereumDexVenue,
} from './boot.js';
import type { EthereumClient } from './client.js';
import { quoteCurve } from './curve.js';
import { fetchEthereumFeeState } from './gas.js';
import { quoteUniswapV3 } from './quoter.js';
import { quoteSushi } from './sushi.js';

export const ETHEREUM_DEX_ADAPTER_ID = 'ethereum-dex';
export const DEFAULT_ETH_POLL_MS = ETHEREUM_BLOCK_TIME_MS;
export const DEFAULT_ETH_RPC_RATE_PER_SEC = 5;
/** Quotes arrive once per poll (block): stale after two missed polls, down after four (ARCHITECTURE §4). */
export const ETH_STALE_POLLS = 2;
export const ETH_DOWN_POLLS = 4;
/**
 * Gas a swap transaction spends outside `pool.swap`, which is all QuoterV2's `gasEstimate` covers
 * (its callback reverts before tokenIn is pulled): the 21 000 intrinsic cost plus router entry,
 * allowance check and `transferFrom`. The venue's `txUnits` stays a floor.
 */
export const ETHEREUM_TX_OVERHEAD_GAS = 21_000 + 30_000;

export interface EthereumDexAdapterOptions {
  client: EthereumClient;
  notionalUsd: number;
  venues?: readonly EthereumDexVenue[];
  pollMs?: number;
  limiter?: RateLimiter;
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
}

interface VenueResult {
  venue: EthereumDexVenue;
  amounts: DexAmounts;
  gasUnits: number | null;
}

/**
 * Ethereum DEX adapter: one poll per block (12 s). Each poll fetches `eth_feeHistory`, then quotes
 * every venue in both directions through QuoterV2 / Router02 / Curve `get_dy`, which viem batches
 * through Multicall3 (ARCHITECTURE §3.2). Boot invariants (pool exists, fee tier enabled, Curve coin
 * order) run once before the first quotes and are re-tried on failure.
 */
export class EthereumDexAdapter implements FeedAdapter {
  readonly id = ETHEREUM_DEX_ADAPTER_ID;
  readonly chain = 'ethereum' as const;
  readonly kind = 'dex' as const;
  readonly venues: readonly EthereumDexVenue[];
  readonly stats = { ticks: 0, failures: 0, quotes: 0 };
  private readonly thresholds: HealthThresholds;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly limiter: RateLimiter;
  private readonly pollMs: number;
  private sink: FeedSink | null = null;
  private running = false;
  private booted = false;
  private timer: TimerHandle | null = null;
  private inFlight: Promise<void> | null = null;
  private abort = new AbortController();
  private health: FeedHealth = 'down';
  private lastTs: number | null = null;
  private statusMessage = '';
  private referenceMid: number | null = null;

  constructor(private readonly options: EthereumDexAdapterOptions) {
    if (!Number.isFinite(options.notionalUsd) || options.notionalUsd <= 0) {
      throw new FeedConfigError('notionalUsd must be a positive number');
    }
    this.venues = options.venues ?? ETHEREUM_DEX_VENUES;
    if (this.venues.length === 0)
      throw new FeedConfigError('at least one Ethereum venue is required');
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    this.limiter = options.limiter ?? new RateLimiter(DEFAULT_ETH_RPC_RATE_PER_SEC, 5, this.clock);
    this.pollMs = options.pollMs ?? DEFAULT_ETH_POLL_MS;
    this.thresholds = {
      staleAfterMs: ETH_STALE_POLLS * this.pollMs,
      downAfterMs: ETH_DOWN_POLLS * this.pollMs,
    };
  }

  /** Every venue of this adapter is re-quoted once per poll (block). */
  healthThresholds(): HealthThresholds {
    return { ...this.thresholds };
  }

  start(sink: FeedSink): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    this.sink = sink;
    this.abort = new AbortController();
    this.emitStatus('down', 'starting');
    this.runTick();
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) await this.inFlight;
    this.emitStatus('down', 'stopped');
    this.sink = null;
  }

  private runTick(): void {
    if (!this.running) return;
    this.inFlight = this.tick()
      .then(() => {
        this.stats.ticks += 1;
      })
      .catch((error: unknown) => {
        this.stats.failures += 1;
        if (!this.running) return;
        this.logger.warn({ adapter: this.id, err: errorMessage(error) }, 'ethereum tick failed');
        this.emitStatus('down', errorMessage(error));
      })
      .finally(() => {
        this.inFlight = null;
        if (!this.running) return;
        this.timer = this.clock.setTimeout(() => {
          this.timer = null;
          this.runTick();
        }, this.pollMs);
      });
  }

  private rpc<T>(fn: () => Promise<T>): Promise<T> {
    const signal = this.abort.signal;
    return withRetry(
      async () => {
        await this.limiter.acquire(signal);
        return fn();
      },
      {
        attempts: 3,
        baseMs: 500,
        capMs: 4_000,
        clock: this.clock,
        random: this.options.random,
        signal,
      },
    );
  }

  private async tick(): Promise<void> {
    const client = this.options.client;
    if (!this.booted) {
      await this.rpc(() => runEthereumBootChecks(client, this.venues));
      this.booted = true;
      this.logger.info(
        { adapter: this.id, venues: [...this.venues] },
        'ethereum boot checks passed',
      );
    }
    const feeState = await this.rpc(() => fetchEthereumFeeState(client, this.clock.now()));
    this.sink?.onNetworkFee(feeState);
    const mid = this.referenceMid ?? (await this.bootstrapMid());
    const { results, failed } = await this.rpc(() => this.quoteVenues(mid));
    const now = this.clock.now();
    const mids: number[] = [];
    for (const result of results) {
      const quote = this.buildQuote(result, feeState, now);
      mids.push(quote.mid);
      this.stats.quotes += 1;
      this.sink?.onQuote(quote);
    }
    this.referenceMid = medianNumber(mids) ?? this.referenceMid;
    this.lastTs = now;
    this.emitStatus('live', failed.length === 0 ? 'ok' : `no quote from ${failed.join(', ')}`);
  }

  /**
   * Quotes every venue in one rate-limited round. Multicall3 reports failures per call, so a revert
   * in one venue (Sushi `getAmountsOut`, Curve `get_dy`) must not discard the others: the venues
   * that answered are returned, each failure is logged, and the round only rejects (and is retried
   * by `rpc`) when no venue answered at all.
   */
  private async quoteVenues(
    mid: number,
  ): Promise<{ results: VenueResult[]; failed: EthereumDexVenue[] }> {
    const settled = await Promise.allSettled(
      this.venues.map((venue) => this.quoteVenue(venue, mid)),
    );
    const results: VenueResult[] = [];
    const failed: EthereumDexVenue[] = [];
    let firstError: unknown;
    settled.forEach((outcome, i) => {
      const venue = this.venues[i];
      if (venue === undefined) return;
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value);
        return;
      }
      failed.push(venue);
      firstError ??= outcome.reason;
    });
    if (results.length === 0) throw firstError;
    settled.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        this.logger.warn(
          { adapter: this.id, venue: this.venues[i], err: errorMessage(outcome.reason) },
          'ethereum venue quote failed',
        );
      }
    });
    return { results, failed };
  }

  /** First tick only: size the sell legs from a USDC→WETH quote on the deepest venue. */
  private async bootstrapMid(): Promise<number> {
    const first = this.venues[0];
    if (first === undefined) throw new FeedConfigError('no venues');
    const probe = await this.rpc(() => this.quoteVenue(first, 1));
    const baseOut = Number(probe.amounts.amountOutBuy) / 10 ** TOKENS.ethereum.base.decimals;
    const quoteIn = Number(probe.amounts.amountInBuy) / 10 ** TOKENS.ethereum.quote.decimals;
    const mid = quoteIn / baseOut;
    if (!Number.isFinite(mid) || mid <= 0) throw new FeedConfigError('could not bootstrap ETH mid');
    this.referenceMid = mid;
    return mid;
  }

  private async quoteVenue(venue: EthereumDexVenue, mid: number): Promise<VenueResult> {
    const client = this.options.client;
    const notional = this.options.notionalUsd;
    const fee = UNISWAP_FEE_BY_VENUE[venue];
    if (fee !== undefined) {
      const q = await quoteUniswapV3(client, fee, notional, mid);
      return { venue, amounts: q, gasUnits: q.gasEstimate > 0 ? q.gasEstimate : null };
    }
    switch (venue) {
      case 'sushiswap-v2':
        return { venue, amounts: await quoteSushi(client, notional, mid), gasUnits: null };
      case 'curve-tricrypto':
        return { venue, amounts: await quoteCurve(client, notional, mid), gasUnits: null };
      case 'uniswap-v3-500':
      case 'uniswap-v3-3000':
        throw new FeedConfigError(`unreachable: ${venue} has a fee tier`);
    }
  }

  private buildQuote(result: VenueResult, feeState: EthereumFeeState, now: number): VenueQuote {
    const venue = getVenue('ethereum', result.venue);
    const decimals = { base: TOKENS.ethereum.base.decimals, quote: TOKENS.ethereum.quote.decimals };
    const provisional = quoteFromDexAmounts(result.amounts, decimals, 0, venue.feeBps, {
      venue: venue.id,
      chain: 'ethereum',
      pair: pairForChain('ethereum'),
      ts: now,
      source: 'live',
    });
    const gasUnits =
      result.gasUnits === null
        ? venue.txUnits
        : Math.max(venue.txUnits, result.gasUnits + ETHEREUM_TX_OVERHEAD_GAS);
    const feeWei = ethereumNetworkFeeWei({
      gasUnits,
      baseFeePerGas: feeState.baseFeePerGasWei,
      priorityFeePerGas: feeState.priorityFeePerGasWei,
    });
    const networkFeeUsd = weiToUsd(feeWei, provisional.mid);
    return quoteFromDexAmounts(result.amounts, decimals, networkFeeUsd, venue.feeBps, {
      venue: venue.id,
      chain: 'ethereum',
      pair: pairForChain('ethereum'),
      ts: now,
      source: 'live',
    });
  }

  private emitStatus(health: FeedHealth, message: string): void {
    if (health === this.health && health === 'live' && message === this.statusMessage) return;
    this.health = health;
    this.statusMessage = message;
    const status: FeedStatus = {
      id: this.id,
      chain: 'ethereum',
      kind: 'dex',
      health,
      source: 'live',
      lastTs: this.lastTs,
      message,
    };
    this.sink?.onStatus(status);
  }
}
