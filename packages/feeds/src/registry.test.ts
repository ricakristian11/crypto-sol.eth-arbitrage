import { CHAINS } from '@arb/core';
import { describe, expect, it } from 'vitest';
import type { CexFeed } from './cex/common.js';
import { createEthereumClient } from './dex/ethereum/client.js';
import type { SolanaRpcLike } from './dex/solana/rpc.js';
import { FeedConfigError } from './errors.js';
import {
  FeedsConfigSchema,
  createAdaptersFor,
  createFeedManager,
  createSharedCexFeeds,
  isPrivateHost,
  parseFeedsConfig,
} from './registry.js';
import { ReplayAdapter } from './replay/replayAdapter.js';
import { SimulatedAdapter } from './sim/simulatedAdapter.js';
import { createFakeClock } from './testing/fakeClock.js';
import { createFakeFetch } from './testing/fakeFetch.js';
import { createFakeSocketHub } from './testing/fakeWebSocket.js';
import { custom } from 'viem';

describe('FeedsConfigSchema', () => {
  it('applies defaults and is strict', () => {
    const config = parseFeedsConfig({ env: 'dev', mode: 'simulated', fallback: 'simulated' });
    expect(config.notionalUsd).toBe(1_000);
    expect(config.cex.venues).toEqual(['binance', 'coinbase', 'kraken']);
    expect(config.solana.venues).toEqual(['raydium', 'orca', 'meteora', 'jupiter']);
    expect(config.solana.rpcUrl).toBe('https://api.mainnet-beta.solana.com');
    expect(config.ethereum.rpcUrls).toEqual(['https://ethereum-rpc.publicnode.com']);
    expect(config.ethereum.pollMs).toBe(12_000);
    expect(() =>
      parseFeedsConfig({ env: 'dev', mode: 'simulated', fallback: 'simulated', extra: 1 }),
    ).toThrow(FeedConfigError);
    expect(
      FeedsConfigSchema.safeParse({
        env: 'dev',
        mode: 'live',
        fallback: 'none',
        cex: { venues: ['bybit'] },
      }).success,
    ).toBe(false);
  });

  it('enforces the environment policy and URL rules', () => {
    expect(() => parseFeedsConfig({ env: 'prod', mode: 'live', fallback: 'simulated' })).toThrow(
      /never substitutes/,
    );
    expect(() => parseFeedsConfig({ env: 'prod', mode: 'simulated', fallback: 'none' })).toThrow(
      /allowSimulatedInProd/,
    );
    expect(() =>
      parseFeedsConfig({
        env: 'prod',
        mode: 'simulated',
        fallback: 'none',
        allowSimulatedInProd: true,
      }),
    ).not.toThrow();
    expect(() => parseFeedsConfig({ env: 'dev', mode: 'replay', fallback: 'none' })).toThrow(
      /replay\.file/,
    );
    // Replayed data is not live data: prod needs the same explicit override as simulated mode.
    const replay = { file: '/data/replay/x.jsonl' };
    expect(() =>
      parseFeedsConfig({ env: 'prod', mode: 'replay', fallback: 'none', replay }),
    ).toThrow(/mode replay in prod requires allowSimulatedInProd/);
    expect(() =>
      parseFeedsConfig({
        env: 'prod',
        mode: 'replay',
        fallback: 'none',
        replay,
        allowSimulatedInProd: true,
      }),
    ).not.toThrow();
    const http = { solana: { rpcUrl: 'http://127.0.0.1:8899' } };
    expect(() =>
      parseFeedsConfig({ env: 'dev', mode: 'live', fallback: 'none', ...http }),
    ).not.toThrow();
    // Outside dev plain HTTP is accepted towards a private host only (see isPrivateHost below).
    expect(() =>
      parseFeedsConfig({ env: 'beta', mode: 'live', fallback: 'simulated', ...http }),
    ).not.toThrow();
    expect(() =>
      parseFeedsConfig({
        env: 'beta',
        mode: 'live',
        fallback: 'simulated',
        solana: { rpcUrl: 'http://rpc.example.com:8899' },
      }),
    ).toThrow(/protocol/);
    expect(() =>
      parseFeedsConfig({
        env: 'dev',
        mode: 'live',
        fallback: 'none',
        ethereum: { rpcUrls: ['https://u:p@rpc.example.com'] },
      }),
    ).toThrow(/credentials/);
    expect(() =>
      parseFeedsConfig({
        env: 'dev',
        mode: 'live',
        fallback: 'none',
        ethereum: { rpcUrls: ['nope'] },
      }),
    ).toThrow(/invalid URL/);
  });
});

describe('createAdaptersFor', () => {
  it('builds a deterministic simulated adapter per chain', () => {
    const config = parseFeedsConfig({
      env: 'dev',
      mode: 'simulated',
      fallback: 'none',
      simSeed: 42,
    });
    const [sol] = createAdaptersFor('solana', config);
    const [eth] = createAdaptersFor('ethereum', config);
    expect(sol).toBeInstanceOf(SimulatedAdapter);
    expect(eth).toBeInstanceOf(SimulatedAdapter);
    expect((sol as SimulatedAdapter).simulator.seed).toBe(
      (createAdaptersFor('solana', config)[0] as SimulatedAdapter).simulator.seed,
    );
    expect((sol as SimulatedAdapter).simulator.seed).not.toBe(
      (eth as SimulatedAdapter).simulator.seed,
    );
  });

  it('builds a replay adapter from replay.file', () => {
    const config = parseFeedsConfig({
      env: 'dev',
      mode: 'replay',
      fallback: 'none',
      replay: { file: 'data/history/solana.jsonl', speed: 4 },
    });
    const [adapter] = createAdaptersFor('solana', config);
    expect(adapter).toBeInstanceOf(ReplayAdapter);
    expect((adapter as ReplayAdapter).speed).toBe(4);
  });

  it('wires live adapters from the venue lists, sharing one CEX connection across chains', () => {
    const config = parseFeedsConfig({
      env: 'dev',
      mode: 'live',
      fallback: 'simulated',
      cex: { venues: ['binance', 'kraken'] },
      solana: { venues: ['raydium', 'jupiter'], jupiterApiKey: 'k' },
      ethereum: { venues: ['uniswap-v3-500', 'curve-tricrypto'] },
    });
    const solanaRpc: SolanaRpcLike = {
      getMultipleAccounts: () => Promise.resolve([]),
      getRecentPrioritizationFees: () => Promise.resolve([]),
    };
    const ethereumClient = createEthereumClient({
      transport: custom({ request: () => Promise.reject(new Error('offline')) }),
    });
    const deps = {
      clock: createFakeClock(),
      fetch: createFakeFetch().fetch,
      createSocket: createFakeSocketHub().factory,
      solanaRpc,
      ethereumClient,
    };
    const cex = createSharedCexFeeds(config, deps);
    expect(Object.keys(cex).sort()).toEqual(['binance', 'kraken']);
    const byChain = Object.fromEntries(
      CHAINS.map((chain) => [chain, createAdaptersFor(chain, config, { ...deps, cex })]),
    );
    expect(byChain.solana?.map((a) => a.id)).toEqual([
      'binance',
      'kraken',
      'solana-onchain',
      'jupiter',
    ]);
    expect(byChain.ethereum?.map((a) => a.id)).toEqual(['binance', 'kraken', 'ethereum-dex']);
    expect(byChain.solana?.every((a) => a.chain === 'solana')).toBe(true);
    expect(byChain.solana?.find((a) => a.id === 'solana-onchain')?.venues).toEqual(['raydium']);
    expect(byChain.ethereum?.find((a) => a.id === 'ethereum-dex')?.venues).toEqual([
      'uniswap-v3-500',
      'curve-tricrypto',
    ]);
    // without a shared set each call opens its own connections, so the views differ
    const own = createAdaptersFor('solana', config, deps);
    expect(own.map((a) => a.id)).toEqual(['binance', 'kraken', 'solana-onchain', 'jupiter']);
    const feed: CexFeed | undefined = cex.binance;
    expect(feed?.venue).toBe('binance');
  });

  it('createFeedManager carries the environment policy', () => {
    const config = parseFeedsConfig({
      env: 'beta',
      mode: 'live',
      fallback: 'simulated',
      simSeed: 1,
    });
    const manager = createFeedManager('solana', config, { clock: createFakeClock() });
    expect(manager.env).toBe('beta');
    expect(manager.fallback).toBe('simulated');
    const prod = parseFeedsConfig({ env: 'prod', mode: 'live', fallback: 'none' });
    expect(createFeedManager('ethereum', prod).fallback).toBe('none');
    expect(() => createFeedManager('ethereum', prod, {}, { fallback: 'simulated' })).toThrow(
      FeedConfigError,
    );
  });
});

describe('isPrivateHost', () => {
  it('accepts loopback, RFC 1918, unique-local IPv6 and *.internal, and nothing public', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '10.0.1.5',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '::1',
      '[fd12:3456:789a::1]',
      'solana-rpc.internal',
      'ETH-RPC.Internal',
    ]) {
      expect(isPrivateHost(host), host).toBe(true);
    }
    for (const host of [
      '8.8.8.8',
      '172.15.0.1',
      '172.32.0.1',
      '192.169.0.1',
      '11.0.0.1',
      '999.1.1.1',
      'rpc.example.com',
      'internal.example.com',
      'evil-internal',
      '[2001:db8::1]',
    ]) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });

  it('lets beta and prod use plain HTTP towards a private node only', () => {
    const base = { mode: 'live', fallback: 'none' } as const;
    for (const env of ['beta', 'prod'] as const) {
      expect(() =>
        parseFeedsConfig({
          ...base,
          env,
          solana: { rpcUrl: 'http://10.0.1.5:8899' },
          ethereum: { rpcUrls: ['http://eth-rpc.internal:8545'] },
        }),
      ).not.toThrow();
      expect(() =>
        parseFeedsConfig({ ...base, env, solana: { rpcUrl: 'http://rpc.example.com:8899' } }),
      ).toThrow(/solana\.rpcUrl: protocol must be https:/);
      expect(() =>
        parseFeedsConfig({ ...base, env, ethereum: { rpcUrls: ['http://1.2.3.4:8545'] } }),
      ).toThrow(/ethereum\.rpcUrls\[0\]: protocol must be https:/);
    }
    expect(() =>
      parseFeedsConfig({ ...base, env: 'dev', solana: { rpcUrl: 'http://rpc.example.com:8899' } }),
    ).not.toThrow();
  });
});
