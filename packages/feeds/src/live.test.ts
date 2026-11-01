import { describe, expect, it } from 'vitest';
import { createBinanceFeed } from './cex/binance.js';
import { createCoinbaseFeed } from './cex/coinbase.js';
import { createKrakenFeed } from './cex/kraken.js';
import type { CexFeed } from './cex/common.js';
import { EthereumDexAdapter } from './dex/ethereum/adapter.js';
import { createEthereumClient } from './dex/ethereum/client.js';
import { PoolDiscovery } from './dex/solana/discovery.js';
import { SolanaOnchainAdapter } from './dex/solana/onchain.js';
import { createSolanaRpcClient } from './dex/solana/rpc.js';
import { createRecordingSink } from './testing/fakeSink.js';

/**
 * Opt-in smoke test against the real endpoints (ARCHITECTURE §11 row 19: adapter drift is caught
 * here, not in CI). Run with: LIVE_FEEDS=1 pnpm --filter @arb/feeds exec vitest run live
 * Optional: SOLANA_RPC_URL, ETH_RPC_URL. Skipped unless LIVE_FEEDS=1.
 */
const LIVE = process.env.LIVE_FEEDS === '1';
const WAIT_MS = 15_000;

async function waitFor(predicate: () => boolean, timeoutMs = WAIT_MS): Promise<boolean> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

describe.skipIf(!LIVE)('live feeds smoke (LIVE_FEEDS=1)', () => {
  const cexFeeds: [string, () => CexFeed][] = [
    ['binance', () => createBinanceFeed({ notionalUsd: 1_000 })],
    ['coinbase', () => createCoinbaseFeed({ notionalUsd: 1_000 })],
    ['kraken', () => createKrakenFeed({ notionalUsd: 1_000 })],
  ];

  for (const [name, make] of cexFeeds) {
    it(`${name} delivers SOL and ETH quotes`, { timeout: WAIT_MS + 5_000 }, async () => {
      const feed = make();
      const solana = createRecordingSink();
      const ethereum = createRecordingSink();
      await feed.adapterFor('solana').start(solana);
      await feed.adapterFor('ethereum').start(ethereum);
      const ok = await waitFor(() => solana.quotes.length > 0 && ethereum.quotes.length > 0);
      await Promise.all([feed.adapterFor('solana').stop(), feed.adapterFor('ethereum').stop()]);
      expect(ok).toBe(true);
      expect(solana.latest(name)?.mid).toBeGreaterThan(0);
      expect(ethereum.latest(name)?.mid).toBeGreaterThan(solana.latest(name)?.mid ?? 0);
      expect(feed.stats.parseErrors).toBe(0);
    });
  }

  it(
    'solana on-chain pools decode and price near each other',
    { timeout: WAIT_MS + 5_000 },
    async () => {
      const rpc = createSolanaRpcClient({
        url: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
      });
      const adapter = new SolanaOnchainAdapter({
        rpc,
        discovery: new PoolDiscovery(),
        notionalUsd: 1_000,
      });
      const sink = createRecordingSink();
      await adapter.start(sink);
      const ok = await waitFor(() => new Set(sink.quotes.map((q) => q.venue)).size === 3);
      await adapter.stop();
      expect(ok).toBe(true);
      const mids = ['raydium', 'orca', 'meteora'].map((v) => sink.latest(v)?.mid ?? 0);
      expect(Math.max(...mids) / Math.min(...mids)).toBeLessThan(1.02);
      expect(sink.fees.length).toBeGreaterThan(0);
    },
  );

  it('ethereum venues quote within 2 % of each other', { timeout: WAIT_MS + 5_000 }, async () => {
    const urls = (process.env.ETH_RPC_URL ?? 'https://ethereum-rpc.publicnode.com').split(',');
    const adapter = new EthereumDexAdapter({
      client: createEthereumClient({ urls }),
      notionalUsd: 1_000,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    const ok = await waitFor(() => new Set(sink.quotes.map((q) => q.venue)).size === 4);
    await adapter.stop();
    expect(ok).toBe(true);
    const mids = sink.quotes.map((q) => q.mid);
    expect(Math.max(...mids) / Math.min(...mids)).toBeLessThan(1.02);
  });
});
