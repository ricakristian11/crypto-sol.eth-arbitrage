import { CEX_VENUE_IDS, seedFromString, type CexVenueId, type Chain } from '@arb/core';
import { z } from 'zod';
import type { CexFeed, CexFeedOptions } from './cex/common.js';
import { createBinanceFeed } from './cex/binance.js';
import { createCoinbaseFeed } from './cex/coinbase.js';
import { createKrakenFeed } from './cex/kraken.js';
import { EthereumDexAdapter } from './dex/ethereum/adapter.js';
import { ETHEREUM_DEX_VENUES, type EthereumDexVenue } from './dex/ethereum/boot.js';
import { createEthereumClient, type EthereumClient } from './dex/ethereum/client.js';
import { PoolDiscovery } from './dex/solana/discovery.js';
import { JupiterAdapter } from './dex/solana/jupiter.js';
import {
  SOLANA_ONCHAIN_VENUES,
  SolanaOnchainAdapter,
  type SolanaOnchainVenue,
} from './dex/solana/onchain.js';
import { createSolanaRpcClient, type SolanaRpcLike } from './dex/solana/rpc.js';
import { SolanaDexShared } from './dex/solana/shared.js';
import { FeedConfigError } from './errors.js';
import { FeedManager, type FeedManagerOptions } from './manager.js';
import { ReplayAdapter } from './replay/replayAdapter.js';
import { SimulatedAdapter } from './sim/simulatedAdapter.js';
import {
  APP_ENVS,
  type AppEnv,
  FEED_FALLBACKS,
  FEED_MODES,
  type Clock,
  type FeedAdapter,
  type Logger,
  type RandomFn,
} from './types.js';
import type { FetchLike } from './util/fetchJson.js';
import type { SocketFactory } from './util/reconnectingWebSocket.js';

/**
 * Venue → endpoint mapping lives here and is not writable at runtime (SECURITY §3.1). The config is
 * built by the API from env (`apps/api/src/config.ts`); this package never reads process.env.
 */
export const SOLANA_DEX_VENUE_IDS = [...SOLANA_ONCHAIN_VENUES, 'jupiter'] as const;
export type SolanaDexVenueId = (typeof SOLANA_DEX_VENUE_IDS)[number];

const urlField = z.string().min(1).max(2048);

/**
 * Hosts that are only reachable inside a private network: loopback, RFC 1918 IPv4 literals, IPv6
 * unique-local literals and names under `.internal`. A self-hosted node (AWS Node Runners) serves
 * plain HTTP on such an address; TLS there would need a terminating proxy in front of every node.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.internal')) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // fc00::/7
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 === null) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if ([a, b, Number(v4[3]), Number(v4[4])].some((octet) => octet > 255)) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** `https:` always; `http:` in dev, and elsewhere only towards a private host. */
function checkUrl(url: string, env: AppEnv, ctx: z.RefinementCtx, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    ctx.addIssue({ code: 'custom', message: `${label}: invalid URL` });
    return;
  }
  const plainHttpOk = env === 'dev' || isPrivateHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && plainHttpOk)) {
    ctx.addIssue({
      code: 'custom',
      message:
        env === 'dev'
          ? `${label}: protocol must be https: or http:`
          : `${label}: protocol must be https: (http: is accepted only for a private host: RFC 1918, loopback or *.internal)`,
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    ctx.addIssue({ code: 'custom', message: `${label}: credentials in URLs are not allowed` });
  }
}

export const CexDepthSchema = z.strictObject({
  topOfBookUsd: z.number().nonnegative().max(1e9),
  slippageBpsPer10k: z.number().nonnegative().max(1e4),
});

export const FeedsConfigSchema = z
  .strictObject({
    env: z.enum(APP_ENVS),
    mode: z.enum(FEED_MODES),
    fallback: z.enum(FEED_FALLBACKS),
    allowSimulatedInProd: z.boolean().default(false),
    notionalUsd: z.number().positive().max(1e6).default(1_000),
    /** Deterministic simulation when set (per chain the seed is mixed with the chain name). */
    simSeed: z
      .number()
      .int()
      .nonnegative()
      .max(2 ** 32 - 1)
      .optional(),
    simTickMs: z.number().int().positive().max(60_000).default(1_000),
    staleAfterMs: z.number().int().positive().max(600_000).default(5_000),
    replay: z
      .strictObject({
        file: z.string().min(1).max(4096),
        root: z.string().min(1).max(4096).optional(),
        speed: z.number().positive().max(1e4).default(1),
        loop: z.boolean().default(false),
      })
      .optional(),
    cex: z
      .strictObject({
        venues: z.array(z.enum(CEX_VENUE_IDS)).default([...CEX_VENUE_IDS]),
        depth: CexDepthSchema.default({ topOfBookUsd: 50_000, slippageBpsPer10k: 3 }),
        takerFeeBps: z
          .strictObject({
            binance: z.number().nonnegative().max(1e4).optional(),
            coinbase: z.number().nonnegative().max(1e4).optional(),
            kraken: z.number().nonnegative().max(1e4).optional(),
          })
          .default({}),
        /** USDT/USD basis in bps applied to USDT-quoted venues (ADR-0003). */
        usdtBasisBps: z.number().min(-1e4).max(1e4).default(0),
      })
      .prefault({}),
    solana: z
      .strictObject({
        rpcUrl: urlField.default('https://api.mainnet-beta.solana.com'),
        venues: z.array(z.enum(SOLANA_DEX_VENUE_IDS)).default([...SOLANA_DEX_VENUE_IDS]),
        jupiterApiKey: z.string().min(1).max(256).optional(),
        jupiterPollMs: z.number().int().positive().max(600_000).default(4_000),
        pollMs: z.number().int().positive().max(60_000).default(1_000),
        feeRefreshMs: z.number().int().positive().max(600_000).default(10_000),
        discoveryRefreshMs: z.number().int().positive().max(86_400_000).default(300_000),
        /**
         * Jito tip costed on every Solana DEX leg (lamports). A landed arbitrage bundle pays a tip
         * on top of the base and priority fees; the default is a floor, not a competitive bid.
         */
        jitoTipLamports: z.number().int().nonnegative().max(1_000_000_000).default(100_000),
      })
      .prefault({}),
    ethereum: z
      .strictObject({
        rpcUrls: z.array(urlField).min(1).default(['https://ethereum-rpc.publicnode.com']),
        venues: z.array(z.enum(ETHEREUM_DEX_VENUES)).default([...ETHEREUM_DEX_VENUES]),
        pollMs: z.number().int().positive().max(600_000).default(12_000),
      })
      .prefault({}),
  })
  .superRefine((config, ctx) => {
    checkUrl(config.solana.rpcUrl, config.env, ctx, 'solana.rpcUrl');
    config.ethereum.rpcUrls.forEach((url, i) => {
      checkUrl(url, config.env, ctx, `ethereum.rpcUrls[${String(i)}]`);
    });
    if (config.env === 'prod' && config.fallback !== 'none') {
      ctx.addIssue({
        code: 'custom',
        message: 'prod never substitutes data: fallback must be none',
      });
    }
    if (config.env === 'prod' && config.mode === 'simulated' && !config.allowSimulatedInProd) {
      ctx.addIssue({
        code: 'custom',
        message: 'mode simulated in prod requires allowSimulatedInProd',
      });
    }
    if (config.env === 'prod' && config.mode === 'replay' && !config.allowSimulatedInProd) {
      // A recorded file re-stamped to the current time is not live data either.
      ctx.addIssue({
        code: 'custom',
        message: 'mode replay in prod requires allowSimulatedInProd',
      });
    }
    if (config.mode === 'replay' && config.replay === undefined) {
      ctx.addIssue({ code: 'custom', message: 'mode replay requires replay.file' });
    }
  });

export type FeedsConfigInput = z.input<typeof FeedsConfigSchema>;
export type FeedsConfig = z.output<typeof FeedsConfigSchema>;

/** Parses and validates; wraps zod issues in a FeedConfigError with a readable list. */
export function parseFeedsConfig(input: unknown): FeedsConfig {
  const parsed = FeedsConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.map(String).join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new FeedConfigError(`invalid feeds config: ${issues}`);
  }
  return parsed.data;
}

export interface RegistryDeps {
  logger?: Logger;
  clock?: Clock;
  random?: RandomFn;
  fetch?: FetchLike;
  createSocket?: SocketFactory;
  /** Shared CEX connections (one per exchange for both chains); built by createSharedCexFeeds. */
  cex?: SharedCexFeeds;
  solanaRpc?: SolanaRpcLike;
  ethereumClient?: EthereumClient;
}

export type SharedCexFeeds = Partial<Record<CexVenueId, CexFeed>>;

/** One connection per configured exchange, serving adapter views for both chains. */
export function createSharedCexFeeds(config: FeedsConfig, deps: RegistryDeps = {}): SharedCexFeeds {
  const feeds: SharedCexFeeds = {};
  const common = (venue: CexVenueId): CexFeedOptions => ({
    notionalUsd: config.notionalUsd,
    depth: config.cex.depth,
    takerFeeBps: config.cex.takerFeeBps[venue],
    quoteBasisBps: venue === 'binance' ? config.cex.usdtBasisBps : 0,
    logger: deps.logger,
    clock: deps.clock,
    random: deps.random,
    createSocket: deps.createSocket,
    fetch: deps.fetch,
  });
  for (const venue of config.cex.venues) {
    switch (venue) {
      case 'binance':
        feeds.binance = createBinanceFeed(common(venue));
        break;
      case 'coinbase':
        feeds.coinbase = createCoinbaseFeed(common(venue));
        break;
      case 'kraken':
        feeds.kraken = createKrakenFeed(common(venue));
        break;
    }
  }
  return feeds;
}

function simSeedFor(chain: Chain, config: FeedsConfig, random: RandomFn): number {
  const base = config.simSeed ?? Math.floor(random() * 2 ** 32);
  return seedFromString(`${chain}#${String(base)}`);
}

function solanaAdapters(config: FeedsConfig, deps: RegistryDeps): FeedAdapter[] {
  const onchain = config.solana.venues.filter((v): v is SolanaOnchainVenue => v !== 'jupiter');
  const jupiter = config.solana.venues.includes('jupiter');
  if (onchain.length === 0 && !jupiter) return [];
  const shared = new SolanaDexShared();
  const out: FeedAdapter[] = [];
  const jupiterAdapter = jupiter
    ? new JupiterAdapter({
        notionalUsd: config.notionalUsd,
        shared,
        apiKey: config.solana.jupiterApiKey,
        venues: onchain,
        pollMs: config.solana.jupiterPollMs,
        fetch: deps.fetch,
        logger: deps.logger,
        clock: deps.clock,
        random: deps.random,
      })
    : null;
  if (onchain.length > 0) {
    const rpc =
      deps.solanaRpc ??
      createSolanaRpcClient({ url: config.solana.rpcUrl, allowHttp: config.env === 'dev' });
    out.push(
      new SolanaOnchainAdapter({
        rpc,
        discovery: new PoolDiscovery({
          fetch: deps.fetch,
          clock: deps.clock,
          logger: deps.logger,
          random: deps.random,
          cacheTtlMs: config.solana.discoveryRefreshMs,
        }),
        notionalUsd: config.notionalUsd,
        venues: onchain,
        pollMs: config.solana.pollMs,
        feeRefreshMs: config.solana.feeRefreshMs,
        // An override lives as long as the poller's real request cycle says (16 s keyless), not
        // the fixed 15 s default that would drop it one second before every keyless refresh.
        overrideMaxAgeMs: jupiterAdapter?.overrideMaxAgeMs,
        jitoTipLamports: BigInt(config.solana.jitoTipLamports),
        shared,
        logger: deps.logger,
        clock: deps.clock,
        random: deps.random,
      }),
    );
  }
  if (jupiterAdapter !== null) out.push(jupiterAdapter);
  return out;
}

function ethereumAdapters(config: FeedsConfig, deps: RegistryDeps): FeedAdapter[] {
  const venues: readonly EthereumDexVenue[] = config.ethereum.venues;
  if (venues.length === 0) return [];
  const client =
    deps.ethereumClient ??
    createEthereumClient({ urls: config.ethereum.rpcUrls, allowHttp: config.env === 'dev' });
  return [
    new EthereumDexAdapter({
      client,
      notionalUsd: config.notionalUsd,
      venues,
      pollMs: config.ethereum.pollMs,
      logger: deps.logger,
      clock: deps.clock,
      random: deps.random,
    }),
  ];
}

/**
 * Adapters for one chain in the configured mode. In live mode the CEX adapters are views on the
 * shared connections in `deps.cex` (create them once with createSharedCexFeeds and pass the same
 * object for both chains); without `deps.cex` this call opens its own connections.
 */
export function createAdaptersFor(
  chain: Chain,
  config: FeedsConfig,
  deps: RegistryDeps = {},
): FeedAdapter[] {
  const random = deps.random ?? Math.random;
  switch (config.mode) {
    case 'simulated':
      return [
        new SimulatedAdapter(chain, {
          seed: simSeedFor(chain, config, random),
          tickIntervalMs: config.simTickMs,
          notionalUsd: config.notionalUsd,
          clock: deps.clock,
          logger: deps.logger,
        }),
      ];
    case 'replay': {
      if (config.replay === undefined)
        throw new FeedConfigError('replay mode requires replay.file');
      return [
        new ReplayAdapter(chain, {
          file: config.replay.file,
          root: config.replay.root,
          speed: config.replay.speed,
          loop: config.replay.loop,
          clock: deps.clock,
          logger: deps.logger,
        }),
      ];
    }
    case 'live': {
      const cex = deps.cex ?? createSharedCexFeeds(config, deps);
      const adapters: FeedAdapter[] = [];
      for (const venue of config.cex.venues) {
        const feed = cex[venue];
        if (feed !== undefined) adapters.push(feed.adapterFor(chain));
      }
      adapters.push(
        ...(chain === 'solana' ? solanaAdapters(config, deps) : ethereumAdapters(config, deps)),
      );
      return adapters;
    }
  }
}

/** FeedManager for one chain wired to the registry and the environment policy. */
export function createFeedManager(
  chain: Chain,
  config: FeedsConfig,
  deps: RegistryDeps = {},
  overrides: Partial<FeedManagerOptions> = {},
): FeedManager {
  return new FeedManager(chain, {
    env: config.env,
    mode: config.mode,
    fallback: config.fallback,
    allowSimulatedInProd: config.allowSimulatedInProd,
    adapters: (c) => createAdaptersFor(c, config, deps),
    fallbackAdapter: (c) =>
      new SimulatedAdapter(c, {
        seed: simSeedFor(c, config, deps.random ?? Math.random),
        tickIntervalMs: config.simTickMs,
        notionalUsd: config.notionalUsd,
        clock: deps.clock,
        logger: deps.logger,
      }),
    staleAfterMs: config.staleAfterMs,
    simSeed: config.simSeed,
    logger: deps.logger,
    clock: deps.clock,
    random: deps.random,
    ...overrides,
  });
}
