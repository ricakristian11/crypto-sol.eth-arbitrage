import {
  DEX_LP_FEE_BPS,
  SOL,
  TOKENS,
  USDC_SOLANA,
  getVenue,
  networkFeeUsdFor,
  pairForChain,
  parseUnits,
  quoteFromDexAmounts,
  usdToUnits,
  type DexAmounts,
  type FeedHealth,
  type FeedStatus,
} from '@arb/core';
import { z } from 'zod';
import {
  FeedAbortError,
  FeedConfigError,
  FeedHttpError,
  FeedParseError,
  errorMessage,
} from '../../errors.js';
import {
  noopLogger,
  systemClock,
  type Clock,
  type FeedAdapter,
  type FeedSink,
  type HealthThresholds,
  type Logger,
  type RandomFn,
} from '../../types.js';
import { fetchJson, type FetchLike } from '../../util/fetchJson.js';
import { RateLimiter } from '../../util/rateLimiter.js';
import { sleep, withRetry } from '../../util/retry.js';
import type { SolanaOnchainVenue } from './onchain.js';
import type { SolanaDexShared } from './shared.js';

/**
 * Jupiter quote poller (ARCHITECTURE §3.2): `GET /swap/v2/order` for the aggregator venue and, per
 * DEX, `GET /swap/v1/quote?onlyDirectRoutes=true&dexes=<label>` for impact-inclusive amounts that
 * override the constant-product estimate while fresh. Keyless budget 0.5 req/s, 1 req/s with a key
 * (`x-api-key`, sent only to api.jup.ag: SECURITY §3.1). `lite-api.jup.ag` and `quote-api.jup.ag/v6`
 * are deprecated and never used.
 */
export const JUPITER_API_HOST = 'api.jup.ag';
export const JUPITER_BASE_URL = `https://${JUPITER_API_HOST}`;
export const JUPITER_ADAPTER_ID = 'jupiter';
export const DEFAULT_JUPITER_POLL_MS = 4_000;
export const DEFAULT_JUPITER_SLIPPAGE_BPS = 50;
export const JUPITER_KEYLESS_RATE_PER_SEC = 0.5;
export const JUPITER_KEYED_RATE_PER_SEC = 1;
export const DEFAULT_JUPITER_MID_MAX_AGE_MS = 30_000;
/** Health is judged on the adapter's own cycle: `stale` after this many missed cycles, then `down`. */
export const JUPITER_STALE_CYCLES = 2;
export const JUPITER_DOWN_CYCLES = 4;
/**
 * A per-DEX override is refreshed once per request cycle and stays usable for this many cycles, so
 * it never expires just before its refresh and one failed refresh does not drop it.
 */
export const JUPITER_OVERRIDE_MAX_AGE_CYCLES = 2;
export const DEFAULT_JUPITER_TIMEOUT_MS = 8_000;

/** Program of each on-chain venue; `GET /swap/v1/program-id-to-label` maps it to its `dexes=` label. */
export const JUPITER_DEX_PROGRAM_IDS: Readonly<Record<SolanaOnchainVenue, string>> = {
  raydium: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
  orca: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  meteora: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
};

/**
 * Labels as Jupiter served them on 2026-12-05 (the Whirlpool program is `Whirlpool`, not
 * `Orca Whirlpool`: an unknown label answers 400 `NO_ROUTES_FOUND`). They are only the fallback:
 * at boot the adapter takes each label from the program-id map, so a rename upstream is followed.
 */
export const JUPITER_DEX_LABELS: Readonly<Record<SolanaOnchainVenue, string>> = {
  raydium: 'Raydium',
  orca: 'Whirlpool',
  meteora: 'Meteora DLMM',
};

const amountString = z.string().regex(/^\d+$/, 'expected an integer amount string');

const RoutePlanSchema = z.array(
  z.object({
    swapInfo: z.object({ label: z.string().optional(), ammKey: z.string().optional() }),
    percent: z.number().optional(),
  }),
);

export const JupiterQuoteV1Schema = z.object({
  inAmount: amountString,
  outAmount: amountString,
  /** Percentage points as a string ("0.01" = 1 bp). */
  priceImpactPct: z.union([z.string(), z.number()]).optional(),
  routePlan: RoutePlanSchema,
});

export const JupiterOrderV2Schema = z.object({
  inAmount: amountString,
  outAmount: amountString,
  /** Percentage points (`priceImpactPct` is deprecated in v2). */
  priceImpact: z.union([z.number(), z.string()]).optional(),
  routePlan: RoutePlanSchema,
});

export const JupiterProgramLabelsSchema = z.record(z.string(), z.string());

export type JupiterQuoteV1 = z.infer<typeof JupiterQuoteV1Schema>;
export type JupiterOrderV2 = z.infer<typeof JupiterOrderV2Schema>;

export interface JupiterAdapterOptions {
  notionalUsd: number;
  shared: SolanaDexShared;
  apiKey?: string;
  /** Per-DEX override targets (default all three). */
  venues?: readonly SolanaOnchainVenue[];
  /** Minimum cycle period; the rate limiter usually dominates. */
  pollMs?: number;
  slippageBps?: number;
  baseUrl?: string;
  midMaxAgeMs?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
  limiter?: RateLimiter;
}

interface Leg {
  inAmount: bigint;
  outAmount: bigint;
  latencyMs: number;
}

export function jupiterQuoteV1Url(
  baseUrl: string,
  inputMint: string,
  outputMint: string,
  amount: bigint,
  slippageBps: number,
  label: string,
): string {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amount.toString(),
    slippageBps: String(slippageBps),
    onlyDirectRoutes: 'true',
    dexes: label,
  });
  return `${baseUrl}/swap/v1/quote?${params.toString()}`;
}

export function jupiterOrderV2Url(
  baseUrl: string,
  inputMint: string,
  outputMint: string,
  amount: bigint,
  slippageBps: number,
): string {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amount.toString(),
    slippageBps: String(slippageBps),
  });
  return `${baseUrl}/swap/v2/order?${params.toString()}`;
}

/** Amounts of both legs → core DexAmounts (quote units spent/received, base units received/spent). */
export function legsToAmounts(buy: Leg, sell: Leg): DexAmounts {
  return {
    amountInBuy: buy.inAmount,
    amountOutBuy: buy.outAmount,
    amountInSell: sell.inAmount,
    amountOutSell: sell.outAmount,
  };
}

/**
 * Length of one request cycle: 2 aggregator requests + 2 per DEX venue, paced by the request
 * budget (0.5 req/s keyless, 1 req/s with a key) and never shorter than the poll period. With the
 * three DEX venues that is 16 s keyless and 8 s with a key, whatever `pollMs` (4 s) says.
 */
export function jupiterCycleMs(
  dexVenueCount: number,
  keyed: boolean,
  pollMs: number = DEFAULT_JUPITER_POLL_MS,
): number {
  const rate = keyed ? JUPITER_KEYED_RATE_PER_SEC : JUPITER_KEYLESS_RATE_PER_SEC;
  return Math.max(pollMs, ((2 + 2 * dexVenueCount) / rate) * 1_000);
}

export class JupiterAdapter implements FeedAdapter {
  readonly id = JUPITER_ADAPTER_ID;
  readonly chain = 'solana' as const;
  readonly kind = 'dex' as const;
  readonly venues: readonly string[] = ['jupiter'];
  readonly stats = { requests: 0, failures: 0, quotes: 0, overrides: 0, labelMismatches: 0 };
  private readonly dexVenues: readonly SolanaOnchainVenue[];
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly limiter: RateLimiter;
  private readonly baseUrl: string;
  private readonly pollMs: number;
  /** Effective refresh period of the aggregator quote and of each per-DEX override. */
  readonly cycleMs: number;
  private readonly slippageBps: number;
  private readonly headers: Record<string, string>;
  private sink: FeedSink | null = null;
  private abort = new AbortController();
  private running = false;
  private loop: Promise<void> | null = null;
  private health: FeedHealth = 'down';
  private lastTs: number | null = null;
  private warnedNoFee = false;
  private labels: Record<SolanaOnchainVenue, string> = { ...JUPITER_DEX_LABELS };

  constructor(private readonly options: JupiterAdapterOptions) {
    if (!Number.isFinite(options.notionalUsd) || options.notionalUsd <= 0) {
      throw new FeedConfigError('notionalUsd must be a positive number');
    }
    this.dexVenues = options.venues ?? ['raydium', 'orca', 'meteora'];
    this.logger = options.logger ?? noopLogger;
    this.clock = options.clock ?? systemClock;
    this.baseUrl = options.baseUrl ?? JUPITER_BASE_URL;
    new URL(this.baseUrl); // throws on garbage before any request is built
    const rate =
      options.apiKey === undefined ? JUPITER_KEYLESS_RATE_PER_SEC : JUPITER_KEYED_RATE_PER_SEC;
    this.limiter = options.limiter ?? new RateLimiter(rate, 1, this.clock);
    this.pollMs = options.pollMs ?? DEFAULT_JUPITER_POLL_MS;
    // Keyless a cycle is 8 requests at 0.5 req/s = 16 s, far above the manager's 5 s default, so
    // without its own thresholds a healthy keyless poller would be reported `stale` most of the time.
    this.cycleMs = jupiterCycleMs(this.dexVenues.length, options.apiKey !== undefined, this.pollMs);
    this.slippageBps = options.slippageBps ?? DEFAULT_JUPITER_SLIPPAGE_BPS;
    this.headers = options.apiKey === undefined ? {} : { 'x-api-key': options.apiKey };
  }

  /**
   * The aggregator quote is refreshed once per cycle. This only drives the health badge: the
   * arbitrage scan still drops any quote older than its own limit (5 s on Solana).
   */
  healthThresholds(): HealthThresholds {
    return {
      staleAfterMs: JUPITER_STALE_CYCLES * this.cycleMs,
      downAfterMs: JUPITER_DOWN_CYCLES * this.cycleMs,
    };
  }

  /**
   * How long the on-chain adapter may keep using a per-DEX override published by this poller
   * (`SolanaOnchainAdapter` `overrideMaxAgeMs`; the registry passes it on).
   */
  get overrideMaxAgeMs(): number {
    return JUPITER_OVERRIDE_MAX_AGE_CYCLES * this.cycleMs;
  }

  start(sink: FeedSink): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    this.sink = sink;
    this.abort = new AbortController();
    this.emitStatus('down', 'starting');
    this.loop = this.run().catch((error: unknown) => {
      this.logger.error({ adapter: this.id, err: errorMessage(error) }, 'jupiter loop crashed');
    });
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    if (this.loop !== null) await this.loop;
    this.loop = null;
    this.emitStatus('down', 'stopped');
    this.sink = null;
  }

  private async run(): Promise<void> {
    await this.loadLabels();
    const signal = this.abort.signal;
    while (this.running) {
      const cycleStart = this.clock.now();
      await this.pollAggregator();
      for (const venue of this.dexVenues) {
        if (!this.running) break;
        await this.pollDex(venue);
      }
      const elapsed = this.clock.now() - cycleStart;
      if (!this.running) break;
      if (elapsed < this.pollMs) {
        try {
          await sleep(this.clock, this.pollMs - elapsed, signal);
        } catch {
          break;
        }
      }
    }
  }

  /** The `dexes=` label currently used for `venue` (the served one once the label map loaded). */
  labelFor(venue: SolanaOnchainVenue): string {
    return this.labels[venue];
  }

  /**
   * Best effort: takes the `dexes=` label of each venue from Jupiter's program-id map. A venue whose
   * program is not listed (or a failed request) keeps the built-in label.
   */
  private async loadLabels(): Promise<void> {
    try {
      const served = await this.get(
        `${this.baseUrl}/swap/v1/program-id-to-label`,
        JupiterProgramLabelsSchema,
      );
      for (const venue of this.dexVenues) {
        const programId = JUPITER_DEX_PROGRAM_IDS[venue];
        const label = served[programId];
        if (label === undefined || label.length === 0) {
          this.logger.warn(
            { venue, programId, label: this.labels[venue] },
            'jupiter does not list this DEX program; keeping the built-in label',
          );
        } else if (label !== this.labels[venue]) {
          this.logger.info({ venue, from: this.labels[venue], to: label }, 'jupiter DEX label');
          this.labels[venue] = label;
        }
      }
    } catch (error) {
      if (error instanceof FeedAbortError) return;
      this.logger.warn({ err: errorMessage(error) }, 'jupiter program-id-to-label unavailable');
    }
  }

  private async get<T>(url: string, schema: z.ZodType<T>): Promise<T> {
    const signal = this.abort.signal;
    return withRetry(
      async () => {
        await this.limiter.acquire(signal);
        this.stats.requests += 1;
        const host = new URL(this.baseUrl).hostname;
        return fetchJson(url, schema, {
          allowedHosts: [JUPITER_API_HOST, host],
          fetch: this.options.fetch,
          clock: this.clock,
          timeoutMs: this.options.timeoutMs ?? DEFAULT_JUPITER_TIMEOUT_MS,
          // SECURITY §3.1: the key is sent to api.jup.ag only, never to an overridden host.
          headers: host === JUPITER_API_HOST ? this.headers : {},
          signal,
        });
      },
      {
        attempts: 2,
        baseMs: 500,
        capMs: 2_000,
        clock: this.clock,
        random: this.options.random,
        signal,
        shouldRetry: (error) =>
          !(error instanceof FeedHttpError) || error.status === 429 || error.status >= 500,
      },
    );
  }

  private buyAmount(): bigint {
    return parseUnits(this.options.notionalUsd, USDC_SOLANA.decimals);
  }

  private sellAmount(mid: number): bigint {
    return usdToUnits(this.options.notionalUsd, SOL.decimals, mid);
  }

  private referenceMid(): number | null {
    return this.options.shared.referenceMid(
      this.clock.now(),
      this.options.midMaxAgeMs ?? DEFAULT_JUPITER_MID_MAX_AGE_MS,
    );
  }

  private static midFromBuy(leg: Leg): number {
    const base = Number(leg.outAmount) / 10 ** SOL.decimals;
    const quote = Number(leg.inAmount) / 10 ** USDC_SOLANA.decimals;
    if (base <= 0 || quote <= 0) throw new FeedParseError('jupiter buy leg has zero amounts');
    return quote / base;
  }

  private async pollAggregator(): Promise<void> {
    try {
      const buy = await this.order(USDC_SOLANA.address, SOL.address, this.buyAmount());
      const mid = this.referenceMid() ?? JupiterAdapter.midFromBuy(buy);
      const sell = await this.order(SOL.address, USDC_SOLANA.address, this.sellAmount(mid));
      this.emitAggregatorQuote(buy, sell);
    } catch (error) {
      this.handleTaskError('jupiter', error);
    }
  }

  private async pollDex(venue: SolanaOnchainVenue): Promise<void> {
    const label = this.labels[venue];
    try {
      const buy = await this.quoteV1(USDC_SOLANA.address, SOL.address, this.buyAmount(), label);
      const mid =
        this.options.shared.getMid(venue) ?? this.referenceMid() ?? JupiterAdapter.midFromBuy(buy);
      const sell = await this.quoteV1(
        SOL.address,
        USDC_SOLANA.address,
        this.sellAmount(mid),
        label,
      );
      this.options.shared.setOverride(venue, {
        amounts: legsToAmounts(buy, sell),
        mid,
        ts: this.clock.now(),
        latencyMs: Math.round((buy.latencyMs + sell.latencyMs) / 2),
      });
      this.stats.overrides += 1;
    } catch (error) {
      this.handleTaskError(venue, error);
    }
  }

  private async order(inputMint: string, outputMint: string, amount: bigint): Promise<Leg> {
    const started = this.clock.now();
    const url = jupiterOrderV2Url(this.baseUrl, inputMint, outputMint, amount, this.slippageBps);
    const body = await this.get(url, JupiterOrderV2Schema);
    return {
      inAmount: BigInt(body.inAmount),
      outAmount: BigInt(body.outAmount),
      latencyMs: this.clock.now() - started,
    };
  }

  private async quoteV1(
    inputMint: string,
    outputMint: string,
    amount: bigint,
    label: string,
  ): Promise<Leg> {
    const started = this.clock.now();
    const url = jupiterQuoteV1Url(
      this.baseUrl,
      inputMint,
      outputMint,
      amount,
      this.slippageBps,
      label,
    );
    const body = await this.get(url, JupiterQuoteV1Schema);
    const foreign = body.routePlan.find((step) => step.swapInfo.label !== label);
    if (body.routePlan.length === 0 || foreign !== undefined) {
      this.stats.labelMismatches += 1;
      throw new FeedParseError(
        `jupiter routed '${label}' through '${foreign?.swapInfo.label ?? 'nothing'}'`,
      );
    }
    return {
      inAmount: BigInt(body.inAmount),
      outAmount: BigInt(body.outAmount),
      latencyMs: this.clock.now() - started,
    };
  }

  private emitAggregatorQuote(buy: Leg, sell: Leg): void {
    const now = this.clock.now();
    const amounts = legsToAmounts(buy, sell);
    const decimals = { base: TOKENS.solana.base.decimals, quote: TOKENS.solana.quote.decimals };
    const feeState = this.options.shared.feeState;
    const provisional = quoteFromDexAmounts(amounts, decimals, 0, DEX_LP_FEE_BPS.jupiter, {
      venue: 'jupiter',
      chain: 'solana',
      pair: pairForChain('solana'),
      ts: now,
      source: 'live',
    });
    let networkFeeUsd = 0;
    if (feeState === null) {
      if (!this.warnedNoFee) {
        this.warnedNoFee = true;
        this.logger.warn(
          { adapter: this.id },
          'no Solana fee state yet; jupiter network fee reported as 0',
        );
      }
    } else {
      networkFeeUsd = networkFeeUsdFor(getVenue('solana', 'jupiter'), feeState, provisional.mid);
    }
    const quote = quoteFromDexAmounts(amounts, decimals, networkFeeUsd, DEX_LP_FEE_BPS.jupiter, {
      venue: 'jupiter',
      chain: 'solana',
      pair: pairForChain('solana'),
      ts: now,
      source: 'live',
      latencyMs: Math.round((buy.latencyMs + sell.latencyMs) / 2),
    });
    this.lastTs = now;
    this.stats.quotes += 1;
    this.sink?.onQuote(quote);
    this.emitStatus('live', 'ok');
  }

  private handleTaskError(task: string, error: unknown): void {
    if (error instanceof FeedAbortError || !this.running) return;
    this.stats.failures += 1;
    this.logger.warn(
      { adapter: this.id, task, err: errorMessage(error) },
      'jupiter request failed',
    );
    if (task === 'jupiter') this.emitStatus('down', errorMessage(error));
  }

  private emitStatus(health: FeedHealth, message: string): void {
    if (health === this.health && health === 'live') return;
    this.health = health;
    const status: FeedStatus = {
      id: this.id,
      chain: 'solana',
      kind: 'dex',
      health,
      source: 'live',
      lastTs: this.lastTs,
      message,
    };
    this.sink?.onStatus(status);
  }
}
