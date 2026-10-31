import { describe, expect, it } from 'vitest';
import {
  TARGETS,
  UsageError,
  describePlan,
  parseRecorderArgs,
  planFor,
  runRecorder,
} from './record-fixtures.js';

/** Every call goes through runRecorder with --dry-run or a usage error: nothing opens a socket. */
async function dryRun(
  argv: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runRecorder([...argv, '--dry-run'], {
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    env,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('record-fixtures argument parsing', () => {
  it('requires --target and (--out or --dry-run)', () => {
    expect(() => parseRecorderArgs([])).toThrow(UsageError);
    expect(() => parseRecorderArgs(['--target', 'kraken'])).toThrow(UsageError);
    expect(() => parseRecorderArgs(['--target', 'bitfinex', '--dry-run'])).toThrow(UsageError);
    expect(() => parseRecorderArgs(['--target', 'kraken', '--out'])).toThrow(UsageError);
    expect(() =>
      parseRecorderArgs(['--target', 'kraken', '--out', 'x', '--duration-sec', '0']),
    ).toThrow(UsageError);
    expect(parseRecorderArgs(['--', '--target', 'kraken', '--dry-run'])).toMatchObject({
      target: 'kraken',
      dryRun: true,
      durationSec: 30,
      notional: 1_000,
    });
    expect(
      parseRecorderArgs(['--target=jupiter', '--out=data/fixtures', '--duration-sec=5']),
    ).toMatchObject({
      target: 'jupiter',
      out: 'data/fixtures',
      durationSec: 5,
    });
  });

  it('exits 2 with usage on bad arguments and 0 on --help', async () => {
    const err: string[] = [];
    const out: string[] = [];
    expect(await runRecorder(['--target', 'kraken'], { error: (l) => err.push(l) })).toBe(2);
    expect(err.join('\n')).toContain('--out <dir> is required unless --dry-run');
    expect(await runRecorder(['--help'], { log: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('needs outbound network access');
  });
});

describe('record-fixtures dry run prints the exact endpoints from ARCHITECTURE §3.2 / §4', () => {
  it('binance: market-data stream URL, 451 probe and binance.us fallback', async () => {
    const r = await dryRun(['--target', 'binance']);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      'connect wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/ethusdt@bookTicker',
    );
    expect(r.out).toContain('probe   GET https://data-api.binance.vision/api/v3/ping');
    expect(r.out).toContain(
      'on HTTP 451 use wss://stream.binance.us:9443/stream?streams=solusdt@bookTicker/ethusdt@bookTicker',
    );
  });

  it('coinbase: advanced-trade socket with ticker and heartbeats subscriptions', async () => {
    const r = await dryRun(['--target', 'coinbase']);
    expect(r.out).toContain('connect wss://advanced-trade-ws.coinbase.com');
    expect(r.out).toContain(
      'send    {"type":"subscribe","product_ids":["SOL-USD","ETH-USD"],"channel":"ticker"}',
    );
    expect(r.out).toContain(
      'send    {"type":"subscribe","product_ids":["SOL-USD","ETH-USD"],"channel":"heartbeats"}',
    );
    expect(r.out).toContain('product_book?product_id=SOL-USD');
  });

  it('kraken: v2 socket, bbo ticker subscription and ping keepalive', async () => {
    const r = await dryRun(['--target', 'kraken']);
    expect(r.out).toContain('connect wss://ws.kraken.com/v2');
    expect(r.out).toContain(
      'send    {"method":"subscribe","params":{"channel":"ticker","symbol":["SOL/USD","ETH/USD"],"event_trigger":"bbo"}}',
    );
    expect(r.out).toContain('keepalive every 30 s: {"method":"ping"}');
  });

  it('jupiter: labels, v2 order both directions, v1 direct quote; key presence only, never the value', async () => {
    const keyless = await dryRun(['--target', 'jupiter', '--notional', '1500']);
    expect(keyless.out).toContain('GET     https://api.jup.ag/swap/v1/program-id-to-label');
    expect(keyless.out).toContain(
      'https://api.jup.ag/swap/v2/order?inputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&outputMint=So11111111111111111111111111111111111111112&amount=1500000000',
    );
    expect(keyless.out).toContain(
      'https://api.jup.ag/swap/v2/order?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=10000000000',
    );
    expect(keyless.out).toContain('onlyDirectRoutes=true&dexes=Raydium');
    expect(keyless.out).toContain('x-api-key header: absent');
    expect(keyless.out).not.toContain('lite-api.jup.ag/');
    expect(keyless.out).not.toContain('quote-api.jup.ag/v6/');

    const secret = 'jup-test-key-do-not-print';
    const keyed = await dryRun(['--target', 'jupiter'], { JUPITER_API_KEY: secret });
    expect(keyed.out).toContain('x-api-key header: present');
    expect(keyed.out).toContain('header  x-api-key: <redacted>');
    expect(keyed.out).not.toContain(secret);
  });

  it('raydium: v3 pool discovery, pool keys and a getMultipleAccounts RPC call on the configured node', async () => {
    const r = await dryRun(['--target', 'raydium']);
    expect(r.out).toContain(
      'https://api-v3.raydium.io/pools/info/mint?mint1=So11111111111111111111111111111111111111112&mint2=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&poolType=standard',
    );
    expect(r.out).toContain('https://api-v3.raydium.io/pools/key/ids?ids=');
    expect(r.out).toContain('POST    https://api.mainnet-beta.solana.com');
    expect(r.out).toContain('"method":"getMultipleAccounts"');
    const own = await dryRun(['--target', 'raydium'], {
      SOLANA_RPC_URL: 'https://rpc.example.internal',
    });
    expect(own.out).toContain('POST    https://rpc.example.internal');
  });

  it('every target has a plan and a non-empty description, and no plan touches a deprecated host', () => {
    for (const target of TARGETS) {
      const plan = planFor(target, 1_000);
      const text = describePlan(target, plan).join('\n');
      expect(text.length).toBeGreaterThan(50);
      expect(text).toContain(`dry run for ${target}`);
      const urls = plan.kind === 'ws' ? [plan.url] : plan.requests.map((q) => q.url);
      for (const u of urls) {
        expect(u.startsWith('wss://') || u.startsWith('https://')).toBe(true);
        expect(u).not.toMatch(/lite-api\.jup\.ag|quote-api\.jup\.ag/);
      }
    }
  });
});
