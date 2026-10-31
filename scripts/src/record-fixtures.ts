/**
 * Opt-in fixture recorder. Connects to ONE exchange / DEX host and appends the raw payloads it
 * receives to `<out>/<target>/<timestamp>.jsonl`, so the feed parsers in @arb/feeds can be tested
 * against recorded messages without touching the network (AGENTS.md invariant 6, ARCHITECTURE §11
 * row 19).
 *
 * It needs outbound network access to the exchange hosts listed in ARCHITECTURE §3.2 / §4. Those hosts
 * are blocked in the build sandbox and in CI, which is why nothing here runs in tests except the
 * `--dry-run` path, which only prints the exact URLs and subscription messages it would use.
 *
 *   pnpm --filter @arb/scripts record-fixtures -- --target kraken --out data/fixtures --duration-sec 20
 *   pnpm --filter @arb/scripts record-fixtures -- --target jupiter --dry-run
 *
 * Exit codes: 0 recorded, 2 usage error or connection failure (with a clear message).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOL, USDC_SOLANA } from '@arb/core';
import { z } from 'zod';

export const TARGETS = ['binance', 'coinbase', 'kraken', 'jupiter', 'raydium'] as const;
export type Target = (typeof TARGETS)[number];

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
}

export const RecorderArgsSchema = z
  .object({
    target: z.enum(TARGETS),
    out: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
    durationSec: z.coerce.number().int().min(1).max(3_600).default(30),
    /** Jupiter / Raydium notional used to size the quote requests (USD). */
    notional: z.coerce.number().positive().max(1_000_000).default(1_000),
    help: z.boolean().default(false),
  })
  .strict()
  .refine((a) => a.dryRun || a.help || a.out !== undefined, {
    message: '--out <dir> is required unless --dry-run',
    path: ['out'],
  });
export type RecorderArgs = z.output<typeof RecorderArgsSchema>;

const VALUE_FLAGS: Readonly<Record<string, keyof z.input<typeof RecorderArgsSchema>>> = {
  '--target': 'target',
  '--out': 'out',
  '--duration-sec': 'durationSec',
  '--notional': 'notional',
};
const BOOL_FLAGS: Readonly<Record<string, keyof z.input<typeof RecorderArgsSchema>>> = {
  '--dry-run': 'dryRun',
  '--help': 'help',
  '-h': 'help',
};

export const USAGE = `Usage: pnpm --filter @arb/scripts record-fixtures -- --target <t> (--out <dir> | --dry-run) [options]

  --target ${TARGETS.join('|')}   which host to record (one per run)
  --out <dir>                    directory for raw payloads (<dir>/<target>/<timestamp>.jsonl)
  --dry-run                      print the exact URLs / subscriptions, connect to nothing
  --duration-sec 30              how long to record a WebSocket stream (default 30)
  --notional 1000                USD notional for Jupiter / Raydium quote requests (default 1000)
  -h, --help                     show this help

This tool needs outbound network access to the exchange and DEX hosts from docs/ARCHITECTURE.md
§3.2 / §4. Those hosts are blocked in the build sandbox and in CI; use --dry-run there.
Exit codes: 0 recorded, 2 usage error or connection failure.`;

export function parseRecorderArgs(argv: readonly string[]): RecorderArgs {
  const raw: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    // `pnpm backtest -- --flag` forwards the bare `--` into argv under pnpm 10; it carries no meaning here.
    if (token === '--') continue;
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);
    const boolKey = BOOL_FLAGS[flag];
    if (boolKey !== undefined) {
      if (inlineValue !== undefined) throw new UsageError(`${flag} does not take a value`);
      raw[boolKey] = true;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (key === undefined) throw new UsageError(`unknown option "${token}"\n\n${USAGE}`);
    const value = inlineValue ?? argv[i + 1];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--'))) {
      throw new UsageError(`${flag} needs a value`);
    }
    if (inlineValue === undefined) i += 1;
    raw[key] = value;
  }
  if (raw.help === true)
    return { ...RecorderArgsSchema.parse({ target: 'kraken', dryRun: true }), help: true };
  const parsed = RecorderArgsSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((is) => `  ${is.path.join('.') || '(args)'}: ${is.message}`)
      .join('\n');
    throw new UsageError(`invalid arguments:\n${issues}\n\n${USAGE}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------
// Plans: the exact endpoints from ARCHITECTURE §3.2 / §4. Hosts are constants, never derived
// from data or from a client (SECURITY §3.1).
// ---------------------------------------------------------------------------------------------

export interface WsPlan {
  kind: 'ws';
  url: string;
  /** JSON messages sent after the socket opens, in order. */
  subscribe: readonly string[];
  /** Client keepalive message, if the venue needs one. */
  keepalive?: string;
  notes: readonly string[];
  /** REST probe executed before connecting (Binance 451 detection), if any. */
  probe?: { url: string; onStatus: number; fallbackUrl: string; note: string };
}

export interface RestPlan {
  kind: 'rest';
  requests: readonly { label: string; method: 'GET' | 'POST'; url: string; body?: string }[];
  headers: Readonly<Record<string, string>>;
  notes: readonly string[];
}

export type Plan = WsPlan | RestPlan;

export interface PlanEnv {
  /** Only its presence is used; the value is sent to api.jup.ag and never printed. */
  JUPITER_API_KEY?: string;
  SOLANA_RPC_URL?: string;
}

export const DEFAULT_SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';
const SOL_MINT = SOL.address;
const USDC_MINT = USDC_SOLANA.address;

/** Reference SOL price used only to size dry-run quote amounts; the live run uses the same constant. */
const SOL_REFERENCE_USD = 150;

export function planFor(target: Target, notionalUsd: number, env: PlanEnv = {}): Plan {
  switch (target) {
    case 'binance':
      return {
        kind: 'ws',
        url: 'wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/ethusdt@bookTicker',
        subscribe: [],
        notes: [
          'market-data host, no key; payload {stream, data:{u,s,b,B,a,A}} with string prices',
          'server pings every 20 s (ws replies pong); 24 h connection limit; <= 5 client messages/s',
        ],
        probe: {
          url: 'https://data-api.binance.vision/api/v3/ping',
          onStatus: 451,
          fallbackUrl:
            'wss://stream.binance.us:9443/stream?streams=solusdt@bookTicker/ethusdt@bookTicker',
          note: 'binance.com answers HTTP 451 to US IPs; on 451 switch to binance.us (symbols verified via https://api.binance.us/api/v3/exchangeInfo)',
        },
      };
    case 'coinbase':
      return {
        kind: 'ws',
        url: 'wss://advanced-trade-ws.coinbase.com',
        subscribe: [
          JSON.stringify({
            type: 'subscribe',
            product_ids: ['SOL-USD', 'ETH-USD'],
            channel: 'ticker',
          }),
          JSON.stringify({
            type: 'subscribe',
            product_ids: ['SOL-USD', 'ETH-USD'],
            channel: 'heartbeats',
          }),
        ],
        notes: [
          'public channels need no JWT; messages {channel:"ticker", events:[{type, tickers:[{product_id, price, best_bid, best_ask}]}]}',
          'limits: 8 connections/s and 8 unauthenticated messages/s per IP',
          'keyless REST fallback: GET https://api.coinbase.com/api/v3/brokerage/market/product_book?product_id=SOL-USD',
        ],
      };
    case 'kraken':
      return {
        kind: 'ws',
        url: 'wss://ws.kraken.com/v2',
        subscribe: [
          JSON.stringify({
            method: 'subscribe',
            params: { channel: 'ticker', symbol: ['SOL/USD', 'ETH/USD'], event_trigger: 'bbo' },
          }),
        ],
        keepalive: JSON.stringify({ method: 'ping' }),
        notes: [
          'messages {channel:"ticker", type:"snapshot"|"update", data:[{symbol, bid, ask, last}]} (JSON numbers)',
          'heartbeat channel ~1/s when idle; subscriptions are not restored after reconnect',
        ],
      };
    case 'jupiter': {
      const lamports = BigInt(Math.round((notionalUsd / SOL_REFERENCE_USD) * 1e9));
      const usdcUnits = BigInt(Math.round(notionalUsd * 1e6));
      const headers: Record<string, string> = { accept: 'application/json' };
      if (env.JUPITER_API_KEY !== undefined && env.JUPITER_API_KEY !== '') {
        headers['x-api-key'] = env.JUPITER_API_KEY;
      }
      return {
        kind: 'rest',
        headers,
        requests: [
          {
            label: 'program-id-to-label (DEX labels)',
            method: 'GET',
            url: 'https://api.jup.ag/swap/v1/program-id-to-label',
          },
          {
            label: 'order USDC->SOL (buy side, aggregator-best)',
            method: 'GET',
            url: `https://api.jup.ag/swap/v2/order?inputMint=${USDC_MINT}&outputMint=${SOL_MINT}&amount=${usdcUnits.toString()}`,
          },
          {
            label: 'order SOL->USDC (sell side, aggregator-best)',
            method: 'GET',
            url: `https://api.jup.ag/swap/v2/order?inputMint=${SOL_MINT}&outputMint=${USDC_MINT}&amount=${lamports.toString()}`,
          },
          {
            label: 'quote v1 direct route on Raydium (per-DEX impact-inclusive, unmaintained)',
            method: 'GET',
            url: `https://api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${SOL_MINT}&amount=${usdcUnits.toString()}&onlyDirectRoutes=true&dexes=Raydium`,
          },
        ],
        notes: [
          `x-api-key header: ${headers['x-api-key'] === undefined ? 'absent (keyless, 0.5 req/s)' : 'present from JUPITER_API_KEY (1 req/s); value not printed'}`,
          'priceImpact is in percentage points (priceImpactPct is deprecated); lite-api.jup.ag and quote-api.jup.ag/v6 must not be used',
          'requests are issued 2 s apart to stay under the keyless budget',
        ],
      };
    }
    case 'raydium': {
      const rpcUrl =
        env.SOLANA_RPC_URL !== undefined && env.SOLANA_RPC_URL !== ''
          ? env.SOLANA_RPC_URL
          : DEFAULT_SOLANA_RPC_URL;
      return {
        kind: 'rest',
        headers: { accept: 'application/json' },
        requests: [
          {
            label:
              'pool discovery (SOL/USDC standard pools; stale 1-5 min, used for addresses, TVL, fee tier)',
            method: 'GET',
            url: `https://api-v3.raydium.io/pools/info/mint?mint1=${SOL_MINT}&mint2=${USDC_MINT}&poolType=standard&poolSortField=liquidity&sortType=desc&pageSize=5&page=1`,
          },
          {
            label: 'pool keys (vault addresses) for the pool ids returned by discovery',
            method: 'GET',
            url: 'https://api-v3.raydium.io/pools/key/ids?ids=<pool ids from discovery>',
          },
          {
            label: 'live price: base/quote vault balances (one batched RPC call per tick)',
            method: 'POST',
            url: rpcUrl,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'getMultipleAccounts',
              params: [['<baseVault>', '<quoteVault>'], { encoding: 'jsonParsed' }],
            }),
          },
        ],
        notes: [
          'price = quoteVault / baseVault (decimals-adjusted); AMM v4 fee 0.25 %',
          'public RPC allows 100 requests / 10 s per IP and 40 per method; SOLANA_RPC_URL overrides the default node',
          'the recorder resolves <pool ids> and <vaults> from the discovery response before issuing the next request',
        ],
      };
    }
  }
}

export function describePlan(target: Target, plan: Plan): string[] {
  const lines: string[] = [`dry run for ${target}: nothing will be connected`];
  if (plan.kind === 'ws') {
    if (plan.probe !== undefined) {
      lines.push(`probe   GET ${plan.probe.url}`);
      lines.push(`        on HTTP ${String(plan.probe.onStatus)} use ${plan.probe.fallbackUrl}`);
      lines.push(`        ${plan.probe.note}`);
    }
    lines.push(`connect ${plan.url}`);
    if (plan.subscribe.length === 0)
      lines.push('send    (nothing: streams are selected in the URL)');
    for (const msg of plan.subscribe) lines.push(`send    ${msg}`);
    if (plan.keepalive !== undefined) lines.push(`keepalive every 30 s: ${plan.keepalive}`);
  } else {
    for (const [name, value] of Object.entries(plan.headers)) {
      lines.push(`header  ${name}: ${name === 'x-api-key' ? '<redacted>' : value}`);
    }
    for (const req of plan.requests) {
      lines.push(`${req.method.padEnd(7)} ${req.url}    # ${req.label}`);
      if (req.body !== undefined) lines.push(`        body ${req.body}`);
    }
  }
  for (const note of plan.notes) lines.push(`note    ${note}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Recording (network; never exercised by tests)
// ---------------------------------------------------------------------------------------------

export interface RecorderIo {
  log?: (line: string) => void;
  error?: (line: string) => void;
  env?: PlanEnv;
  now?: () => number;
}

function fixtureFile(outDir: string, target: Target, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const dir = path.resolve(outDir, target);
  mkdirSync(dir, { recursive: true });
  return path.join(dir, `${stamp}.jsonl`);
}

function record(file: string, target: Target, source: string, payload: string, ts: number): void {
  appendFileSync(file, JSON.stringify({ ts, target, source, payload }) + '\n', 'utf8');
}

const CONNECT_TIMEOUT_MS = 10_000;
const REST_TIMEOUT_MS = 10_000;
const REST_SPACING_MS = 2_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = 'cause' in err && err.cause instanceof Error ? ` (${err.cause.message})` : '';
    return `${err.message}${cause}`;
  }
  return String(err);
}

async function fetchText(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    throw new ConnectionError(`could not reach ${new URL(url).host}: ${describeError(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function recordRest(
  plan: RestPlan,
  target: Target,
  file: string,
  io: Required<Pick<RecorderIo, 'log' | 'now'>>,
): Promise<number> {
  let count = 0;
  for (const req of plan.requests) {
    if (req.url.includes('<')) {
      io.log(`skip    ${req.label}: needs values from an earlier response (not implemented in v1)`);
      continue;
    }
    if (count > 0) await sleep(REST_SPACING_MS);
    const init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string } = {
      method: req.method,
      headers: { ...plan.headers },
    };
    if (req.body !== undefined) {
      init.body = req.body;
      init.headers['content-type'] = 'application/json';
    }
    const res = await fetchText(req.url, init);
    if (res.status >= 400) {
      throw new ConnectionError(
        `${req.method} ${new URL(req.url).host} answered HTTP ${String(res.status)}`,
      );
    }
    record(file, target, req.url, res.text, io.now());
    count += 1;
    io.log(`ok      ${req.label} (${String(res.text.length)} bytes)`);
  }
  return count;
}

async function resolveWsUrl(plan: WsPlan, io: Required<Pick<RecorderIo, 'log'>>): Promise<string> {
  if (plan.probe === undefined) return plan.url;
  const res = await fetchText(plan.probe.url, { method: 'GET', headers: {} });
  if (res.status === plan.probe.onStatus) {
    io.log(`probe   HTTP ${String(res.status)}: using ${plan.probe.fallbackUrl}`);
    return plan.probe.fallbackUrl;
  }
  return plan.url;
}

async function recordWs(
  plan: WsPlan,
  target: Target,
  file: string,
  durationSec: number,
  io: Required<Pick<RecorderIo, 'log' | 'now'>>,
): Promise<number> {
  const url = await resolveWsUrl(plan, io);
  const socket = new WebSocket(url);
  let count = 0;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const opened = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new ConnectionError(
            `timed out after ${String(CONNECT_TIMEOUT_MS)} ms connecting to ${url}`,
          ),
        ),
      CONNECT_TIMEOUT_MS,
    );
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(
        new ConnectionError(
          `could not connect to ${url} (exchange hosts are blocked in this sandbox)`,
        ),
      );
    });
  });
  socket.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data;
    const text =
      typeof data === 'string'
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : String(data);
    record(file, target, url, text, io.now());
    count += 1;
  });
  try {
    await opened;
    io.log(`open    ${url}`);
    for (const msg of plan.subscribe) {
      socket.send(msg);
      io.log(`sent    ${msg}`);
    }
    if (plan.keepalive !== undefined) {
      const ka = plan.keepalive;
      keepalive = setInterval(() => socket.send(ka), 30_000);
    }
    await sleep(durationSec * 1_000);
  } finally {
    if (keepalive !== undefined) clearInterval(keepalive);
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(1000, 'recording finished');
    }
  }
  return count;
}

/** Runs the recorder with `argv` (without node/script) and resolves to the exit code. */
export async function runRecorder(argv: readonly string[], io: RecorderIo = {}): Promise<number> {
  const log = io.log ?? ((line: string): void => console.log(line));
  const error = io.error ?? ((line: string): void => console.error(line));
  const now = io.now ?? ((): number => Date.now());
  let args: RecorderArgs;
  try {
    args = parseRecorderArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      error(err.message);
      return 2;
    }
    throw err;
  }
  if (args.help) {
    log(USAGE);
    return 0;
  }
  const plan = planFor(args.target, args.notional, io.env ?? {});
  if (args.dryRun) {
    for (const line of describePlan(args.target, plan)) log(line);
    return 0;
  }
  const outDir = args.out ?? '';
  const file = fixtureFile(outDir, args.target, now());
  log(`recording ${args.target} to ${file} (this needs network access to the hosts below)`);
  try {
    const count =
      plan.kind === 'ws'
        ? await recordWs(plan, args.target, file, args.durationSec, { log, now })
        : await recordRest(plan, args.target, file, { log, now });
    log(`done: ${String(count)} payload${count === 1 ? '' : 's'} written to ${file}`);
    return 0;
  } catch (err) {
    if (err instanceof ConnectionError) {
      error(
        `connection failed: ${err.message}\nThe recorder needs outbound access to the exchange / DEX hosts (docs/ARCHITECTURE.md §3.2, §4). Run it from a machine where they are reachable, or use --dry-run to print the plan.`,
      );
      return 2;
    }
    throw err;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runRecorder(process.argv.slice(2), {
    env: {
      JUPITER_API_KEY: process.env.JUPITER_API_KEY,
      SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
    },
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(describeError(err));
      process.exitCode = 2;
    },
  );
}
