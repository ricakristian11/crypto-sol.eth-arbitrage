/**
 * Environment configuration (docs/ENVIRONMENTS.md). Parsed once at boot with zod; every rule of the
 * "Rules enforced in code" section lives here and fails fast with one aggregated, readable message.
 * This module never imports `@arb/llm` (prod must not load it), and `publicConfig()` never exposes keys.
 */
import net from 'node:net';
import path from 'node:path';
import {
  CEX_VENUE_IDS,
  CHAINS,
  GATE_MODES,
  type Chain,
  type GateMode,
  type LlmStatusWireSchema,
  type PublicConfigWire,
} from '@arb/core';
import {
  APP_ENVS,
  ETHEREUM_DEX_VENUES,
  FEED_FALLBACKS,
  FEED_MODES,
  FeedsConfigSchema,
  SOLANA_DEX_VENUE_IDS,
  type AppEnv,
  type FeedsConfig,
} from '@arb/feeds';
import { z } from 'zod';

export const API_VERSION = '0.1.0';

/** `LlmStatusWireSchema` has no exported inferred type in core; derive it here. */
export type LlmStatusWire = z.infer<typeof LlmStatusWireSchema>;

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LLM_PROVIDERS = ['anthropic', 'mock', 'off'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export const LLM_EFFORTS = ['low', 'medium', 'high'] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];

/** Variables read from the environment; everything else is ignored. */
export const ENV_KEYS = [
  'APP_ENV',
  'PORT',
  'HOST',
  'LOG_LEVEL',
  'CORS_ORIGIN',
  'ACTIVE_CHAIN',
  'TICK_INTERVAL_MS',
  'HISTORY_MINUTES',
  'HISTORY_DIR',
  'HISTORY_RETENTION_DAYS',
  'DATA_DIR',
  'PATTERNS_FILE',
  'WEB_DIST',
  'TRUST_PROXY',
  'WS_MAX_CONNECTIONS',
  'WS_MAX_CONNECTIONS_PER_IP',
  'SIM_SEED',
  'ALLOW_SIMULATED_IN_PROD',
  'LLM_ENABLED',
  'FEEDS',
  'FEEDS_FALLBACK',
  'REPLAY_FILE',
  'REPLAY_SPEED',
  'CEX_VENUES',
  'SOLANA_RPC_URL',
  'SOLANA_VENUES',
  'JUPITER_API_KEY',
  'JUPITER_POLL_MS',
  'SOLANA_JITO_TIP_LAMPORTS',
  'ETH_RPC_URL',
  'ETH_VENUES',
  'ETH_POLL_MS',
  'NOTIONAL_USD',
  'MIN_NET_BPS',
  'GATE_MODE',
  'LR_THRESHOLD_BPS',
  'AUTO_TRADE',
  'SEED_QUOTE_USD',
  'SEED_BASE_USD',
  'LLM_PROVIDER',
  'LLM_MODEL',
  'LLM_EFFORT',
  'LLM_DAILY_BUDGET_USD',
  'LLM_MIN_SAMPLES',
  'LLM_MINE_INTERVAL_MIN',
  'ANTHROPIC_API_KEY',
] as const;
export type EnvKey = (typeof ENV_KEYS)[number];

/** Variables where an empty string is a meaningful value ("off") rather than "unset". */
const EMPTY_MEANS_OFF: ReadonlySet<EnvKey> = new Set<EnvKey>(['HISTORY_DIR', 'PATTERNS_FILE']);

export type EnvSource = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    const n = issues.length;
    super(
      `invalid configuration (${String(n)} issue${n === 1 ? '' : 's'}):\n${issues
        .map((i) => `  - ${i}`)
        .join('\n')}`,
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export interface StrategyConfig {
  notionalUsd: number;
  minNetBps: number;
  gateMode: GateMode;
  lrThresholdBps: number;
  autoTrade: boolean;
  seedQuoteUsd: number;
  seedBaseUsd: number;
}

export interface LlmConfig {
  /** `APP_ENV !== 'prod' && LLM_PROVIDER !== 'off'`; never forced on. */
  enabled: boolean;
  provider: LlmProvider;
  /** Checked against the allow-list by the orchestrator (dev/beta) after the package is loaded. */
  model: string;
  effort: LlmEffort;
  dailyBudgetUsd: number;
  minSamples: number;
  mineIntervalMin: number;
  /** Present only when the Anthropic provider is enabled; never logged or exposed. */
  apiKey: string | null;
}

export interface WsConfig {
  maxConnections: number;
  maxConnectionsPerIp: number;
}

export interface AppConfig {
  env: AppEnv;
  port: number;
  host: string;
  logLevel: LogLevel;
  /** `'*'` (dev only) or the list of allowed origins. */
  corsOrigin: '*' | string[];
  activeChain: Chain;
  tickIntervalMs: number;
  historyMinutes: number;
  /** Ring-buffer length derived from HISTORY_MINUTES and TICK_INTERVAL_MS. */
  historyLen: number;
  /** Absolute data root; HISTORY_DIR, REPLAY_FILE and PATTERNS_FILE must stay inside it. */
  dataDir: string;
  historyDir: string | null;
  /** Days of recorder files kept in `historyDir`; 0 = keep forever. */
  historyRetentionDays: number;
  patternsFile: string | null;
  webDist: string | null;
  trustProxy: false | string[];
  ws: WsConfig;
  simSeed: number | null;
  feeds: FeedsConfig;
  strategy: StrategyConfig;
  llm: LlmConfig;
  /** Alias of `llm.enabled` (docs/ENVIRONMENTS.md: `LLM_ENABLED` is derived). */
  llmEnabled: boolean;
}

export const MAX_HISTORY_LEN = 100_000;

const int = (): z.ZodCoercedNumber => z.coerce.number().int();
const num = (): z.ZodCoercedNumber => z.coerce.number();
const bool = (): ReturnType<typeof z.stringbool> => z.stringbool();

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

const listOf = <const T extends readonly [string, ...string[]]>(values: T, dflt: string) =>
  z
    .string()
    .default(dflt)
    .transform(splitList)
    .pipe(z.array(z.enum(values)).min(1));

const urlString = z.string().min(1).max(2048);

/** Keeps the known variables only; empty strings mean "unset" unless the variable is an on/off path. */
export function pickEnv(source: EnvSource): Partial<Record<EnvKey, string>> {
  const out: Partial<Record<EnvKey, string>> = {};
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (value === '' && !EMPTY_MEANS_OFF.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function schemaFor(env: AppEnv) {
  const dev = env === 'dev';
  const prod = env === 'prod';
  return z.object({
    APP_ENV: z.enum(APP_ENVS).default('dev'),
    PORT: int().min(1).max(65_535).default(8787),
    HOST: z.string().min(1).max(255).default('0.0.0.0'),
    LOG_LEVEL: z.enum(LOG_LEVELS).default(dev ? 'debug' : 'info'),
    CORS_ORIGIN: z.string().min(1).max(4096).optional(),
    ACTIVE_CHAIN: z.enum(CHAINS).default('solana'),
    TICK_INTERVAL_MS: int().min(100).max(60_000).default(1_000),
    HISTORY_MINUTES: int()
      .min(1)
      .max(24 * 60)
      .default(120),
    // Unset = derived from DATA_DIR (`<DATA_DIR>/history`, `<DATA_DIR>/patterns.json`); '' = off.
    HISTORY_DIR: z.string().max(4096).optional(),
    HISTORY_RETENTION_DAYS: int().min(0).max(3_650).default(7),
    DATA_DIR: z.string().min(1).max(4096).default('data'),
    PATTERNS_FILE: z.string().max(4096).optional(),
    WEB_DIST: z.string().min(1).max(4096).optional(),
    TRUST_PROXY: z.string().max(4096).optional(),
    WS_MAX_CONNECTIONS: int().min(1).max(10_000).default(100),
    WS_MAX_CONNECTIONS_PER_IP: int().min(1).max(10_000).default(5),
    SIM_SEED: int()
      .min(0)
      .max(2 ** 32 - 1)
      .optional(),
    ALLOW_SIMULATED_IN_PROD: bool().default(false),
    LLM_ENABLED: bool().optional(),
    FEEDS: z.enum(FEED_MODES).default(dev ? 'simulated' : 'live'),
    FEEDS_FALLBACK: z.enum(FEED_FALLBACKS).default(prod ? 'none' : 'simulated'),
    REPLAY_FILE: z.string().min(1).max(4096).optional(),
    REPLAY_SPEED: num().positive().max(10_000).default(1),
    CEX_VENUES: listOf(CEX_VENUE_IDS, CEX_VENUE_IDS.join(',')),
    SOLANA_RPC_URL: urlString.default('https://api.mainnet-beta.solana.com'),
    SOLANA_VENUES: listOf(SOLANA_DEX_VENUE_IDS, SOLANA_DEX_VENUE_IDS.join(',')),
    JUPITER_API_KEY: z.string().min(1).max(256).optional(),
    JUPITER_POLL_MS: int().min(100).max(600_000).default(4_000),
    SOLANA_JITO_TIP_LAMPORTS: int().min(0).max(1_000_000_000).default(100_000),
    ETH_RPC_URL: z
      .string()
      .default('https://ethereum-rpc.publicnode.com')
      .transform(splitList)
      .pipe(z.array(urlString).min(1).max(10)),
    ETH_VENUES: listOf(ETHEREUM_DEX_VENUES, ETHEREUM_DEX_VENUES.join(',')),
    ETH_POLL_MS: int().min(100).max(600_000).default(12_000),
    NOTIONAL_USD: num().min(1).max(1_000_000).default(1_000),
    MIN_NET_BPS: num().min(0).max(10_000).default(5),
    GATE_MODE: z.enum(GATE_MODES).default(prod ? 'lr' : 'lr-or-rules'),
    LR_THRESHOLD_BPS: num().min(-1_000).max(1_000).default(2),
    AUTO_TRADE: bool().default(true),
    SEED_QUOTE_USD: num().positive().max(100_000_000).default(5_000),
    SEED_BASE_USD: num().min(0).max(100_000_000).default(5_000),
    LLM_PROVIDER: z
      .enum(LLM_PROVIDERS)
      .default(dev ? 'mock' : env === 'beta' ? 'anthropic' : 'off'),
    LLM_MODEL: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9.-]*$/, 'model ids are lowercase letters, digits, dots and dashes')
      .default('claude-opus-5-5'),
    LLM_EFFORT: z.enum(LLM_EFFORTS).default('high'),
    LLM_DAILY_BUDGET_USD: num().min(0).max(10_000).default(5),
    LLM_MIN_SAMPLES: int().min(1).max(1_000_000).default(20),
    LLM_MINE_INTERVAL_MIN: int()
      .min(0)
      .max(7 * 24 * 60)
      .default(0),
    ANTHROPIC_API_KEY: z.string().min(1).max(512).optional(),
  });
}

type RawConfig = z.output<ReturnType<typeof schemaFor>>;

function issueText(issue: z.core.$ZodIssue): string {
  const where = issue.path.map((p) => String(p)).join('.');
  return where === '' ? issue.message : `${where}: ${issue.message}`;
}

/** A browser origin: scheme + host (+ port), no path, no credentials, no wildcard. */
function isOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.origin === value
  );
}

function insideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * One TRUST_PROXY entry: an IPv4/IPv6 address, optionally with a prefix length. Mirrors what
 * Fastify's proxy-addr compiles (it throws on anything else, including a zero prefix), so a typo
 * is reported here with the variable name instead of crashing buildServer with a bare TypeError.
 */
function isProxyEntry(entry: string): boolean {
  const slash = entry.lastIndexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  // No zone ids (`fe80::1%eth0`): a forwarded address never carries one.
  const family = address.includes('%') ? 0 : net.isIP(address);
  if (family === 0) return false;
  if (slash === -1) return true;
  const prefix = entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  return bits >= 1 && bits <= (family === 4 ? 32 : 128);
}

/** Resolved data locations: `null` = switched off with an empty string. */
interface DataPaths {
  dataDir: string;
  historyDir: string | null;
  patternsFile: string | null;
}

/**
 * HISTORY_DIR and PATTERNS_FILE default to locations inside DATA_DIR, so moving the root alone
 * moves them with it; explicit values are resolved against cwd like every other path.
 */
function resolveDataPaths(raw: RawConfig, cwd: string): DataPaths {
  const dataDir = path.resolve(cwd, raw.DATA_DIR);
  const under = (value: string | undefined, name: string): string | null => {
    if (value === undefined) return path.join(dataDir, name);
    return value === '' ? null : path.resolve(cwd, value);
  };
  return {
    dataDir,
    historyDir: under(raw.HISTORY_DIR, 'history'),
    patternsFile: under(raw.PATTERNS_FILE, 'patterns.json'),
  };
}

/** Cross-variable rules of docs/ENVIRONMENTS.md and docs/SECURITY.md §3. */
function crossChecks(raw: RawConfig, paths: DataPaths, cwd: string): string[] {
  const { dataDir } = paths;
  const issues: string[] = [];
  const env = raw.APP_ENV;
  const llmEnabled = env !== 'prod' && raw.LLM_PROVIDER !== 'off';

  if (env === 'prod' && raw.LLM_ENABLED === true) {
    issues.push(
      'LLM_ENABLED: cannot be forced on in prod (it is derived from APP_ENV and LLM_PROVIDER)',
    );
  }
  if (env !== 'dev') {
    if (raw.CORS_ORIGIN === undefined) {
      issues.push(`CORS_ORIGIN: required when APP_ENV=${env}`);
    } else {
      const origins = splitList(raw.CORS_ORIGIN);
      if (origins.length === 0 || origins.some((o) => o.includes('*'))) {
        issues.push(`CORS_ORIGIN: '*' is not allowed when APP_ENV=${env}`);
      }
      for (const origin of origins) {
        if (!origin.includes('*') && !isOrigin(origin)) {
          issues.push(`CORS_ORIGIN: '${origin}' is not a valid origin (scheme://host[:port])`);
        }
      }
    }
  } else if (raw.CORS_ORIGIN !== undefined && raw.CORS_ORIGIN !== '*') {
    for (const origin of splitList(raw.CORS_ORIGIN)) {
      if (!isOrigin(origin)) issues.push(`CORS_ORIGIN: '${origin}' is not a valid origin`);
    }
  }
  if (env === 'prod' && raw.FEEDS === 'simulated' && !raw.ALLOW_SIMULATED_IN_PROD) {
    issues.push('FEEDS: simulated is rejected in prod unless ALLOW_SIMULATED_IN_PROD=true');
  }
  if (env === 'prod' && raw.FEEDS === 'replay' && !raw.ALLOW_SIMULATED_IN_PROD) {
    issues.push('FEEDS: replay is rejected in prod unless ALLOW_SIMULATED_IN_PROD=true');
  }
  if (env === 'prod' && raw.FEEDS_FALLBACK !== 'none') {
    issues.push('FEEDS_FALLBACK: prod never substitutes data; must be none');
  }
  if (raw.FEEDS === 'replay' && raw.REPLAY_FILE === undefined) {
    issues.push('REPLAY_FILE: required when FEEDS=replay');
  }
  if (raw.REPLAY_FILE !== undefined && !insideRoot(path.resolve(cwd, raw.REPLAY_FILE), dataDir)) {
    issues.push(`REPLAY_FILE: must be inside DATA_DIR (${dataDir})`);
  }
  if (paths.historyDir !== null && !insideRoot(paths.historyDir, dataDir)) {
    issues.push(`HISTORY_DIR: must be inside DATA_DIR (${dataDir})`);
  }
  if (paths.patternsFile !== null && !insideRoot(paths.patternsFile, dataDir)) {
    issues.push(`PATTERNS_FILE: must be inside DATA_DIR (${dataDir})`);
  }
  if (llmEnabled && raw.LLM_PROVIDER === 'anthropic' && raw.ANTHROPIC_API_KEY === undefined) {
    issues.push('ANTHROPIC_API_KEY: required when LLM_PROVIDER=anthropic');
  }
  if (raw.TRUST_PROXY !== undefined) {
    for (const entry of splitList(raw.TRUST_PROXY)) {
      if (!isProxyEntry(entry)) {
        issues.push(
          `TRUST_PROXY: '${entry}' is not an IP address or CIDR (prefix 1-32 for IPv4, 1-128 for IPv6)`,
        );
      }
    }
  }
  return issues;
}

/**
 * Cross-variable rules the feeds schema checks again (it is also used on its own); `crossChecks`
 * already reported each of them under its variable name, so the duplicate is dropped.
 */
const FEEDS_ISSUES_COVERED_BY_CROSS_CHECKS: readonly RegExp[] = [
  /^prod never substitutes data/,
  /^mode simulated in prod/,
  /^mode replay in prod/,
  /^mode replay requires/,
];

export interface LoadConfigOptions {
  /** Base for relative paths (default `process.cwd()`). */
  cwd?: string;
}

/**
 * Parses the environment into an AppConfig or throws a ConfigError listing every problem.
 * Defaults depend on APP_ENV, so APP_ENV is parsed first and the full schema is built for it.
 */
export function loadConfig(source: EnvSource, options: LoadConfigOptions = {}): AppConfig {
  const cwd = options.cwd ?? process.cwd();
  const picked = pickEnv(source);
  const envParse = z.enum(APP_ENVS).default('dev').safeParse(picked.APP_ENV);
  if (!envParse.success) {
    throw new ConfigError(envParse.error.issues.map((i) => `APP_ENV: ${i.message}`));
  }
  const env = envParse.data;
  const parsed = schemaFor(env).safeParse(picked);
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map(issueText));
  const raw = parsed.data;

  const paths = resolveDataPaths(raw, cwd);
  const { dataDir } = paths;
  const issues = crossChecks(raw, paths, cwd);
  const llmEnabled = env !== 'prod' && raw.LLM_PROVIDER !== 'off';

  const feedsParse = FeedsConfigSchema.safeParse({
    env,
    mode: raw.FEEDS,
    fallback: raw.FEEDS_FALLBACK,
    allowSimulatedInProd: raw.ALLOW_SIMULATED_IN_PROD,
    notionalUsd: raw.NOTIONAL_USD,
    simSeed: raw.SIM_SEED,
    simTickMs: raw.TICK_INTERVAL_MS,
    replay:
      raw.FEEDS === 'replay' && raw.REPLAY_FILE !== undefined
        ? {
            file: path.resolve(cwd, raw.REPLAY_FILE),
            root: dataDir,
            speed: raw.REPLAY_SPEED,
          }
        : undefined,
    cex: { venues: raw.CEX_VENUES },
    solana: {
      rpcUrl: raw.SOLANA_RPC_URL,
      venues: raw.SOLANA_VENUES,
      jupiterApiKey: raw.JUPITER_API_KEY,
      jupiterPollMs: raw.JUPITER_POLL_MS,
      jitoTipLamports: raw.SOLANA_JITO_TIP_LAMPORTS,
    },
    ethereum: { rpcUrls: raw.ETH_RPC_URL, venues: raw.ETH_VENUES, pollMs: raw.ETH_POLL_MS },
  });
  if (!feedsParse.success) {
    issues.push(
      ...feedsParse.error.issues
        .filter((i) => !FEEDS_ISSUES_COVERED_BY_CROSS_CHECKS.some((re) => re.test(i.message)))
        .map((i) => `feeds: ${issueText(i)}`),
    );
  }
  if (issues.length > 0 || !feedsParse.success) throw new ConfigError(issues);

  const historyLen = Math.min(
    MAX_HISTORY_LEN,
    Math.max(60, Math.ceil((raw.HISTORY_MINUTES * 60_000) / raw.TICK_INTERVAL_MS)),
  );
  const corsOrigin: '*' | string[] =
    raw.CORS_ORIGIN === undefined || raw.CORS_ORIGIN === '*' ? '*' : splitList(raw.CORS_ORIGIN);
  const provider: LlmProvider = env === 'prod' ? 'off' : raw.LLM_PROVIDER;

  return {
    env,
    port: raw.PORT,
    host: raw.HOST,
    logLevel: raw.LOG_LEVEL,
    corsOrigin,
    activeChain: raw.ACTIVE_CHAIN,
    tickIntervalMs: raw.TICK_INTERVAL_MS,
    historyMinutes: raw.HISTORY_MINUTES,
    historyLen,
    dataDir,
    historyDir: paths.historyDir,
    historyRetentionDays: raw.HISTORY_RETENTION_DAYS,
    patternsFile: paths.patternsFile,
    webDist: raw.WEB_DIST === undefined ? null : path.resolve(cwd, raw.WEB_DIST),
    trustProxy: raw.TRUST_PROXY === undefined ? false : splitList(raw.TRUST_PROXY),
    ws: {
      maxConnections: raw.WS_MAX_CONNECTIONS,
      maxConnectionsPerIp: raw.WS_MAX_CONNECTIONS_PER_IP,
    },
    simSeed: raw.SIM_SEED ?? null,
    feeds: feedsParse.data,
    strategy: {
      notionalUsd: raw.NOTIONAL_USD,
      minNetBps: raw.MIN_NET_BPS,
      // ENVIRONMENTS.md: the gate mode is forced to `lr` in prod whatever the variable says.
      gateMode: env === 'prod' ? 'lr' : raw.GATE_MODE,
      lrThresholdBps: raw.LR_THRESHOLD_BPS,
      autoTrade: raw.AUTO_TRADE,
      seedQuoteUsd: raw.SEED_QUOTE_USD,
      seedBaseUsd: raw.SEED_BASE_USD,
    },
    llm: {
      enabled: llmEnabled,
      provider,
      model: raw.LLM_MODEL,
      effort: raw.LLM_EFFORT,
      dailyBudgetUsd: raw.LLM_DAILY_BUDGET_USD,
      minSamples: raw.LLM_MIN_SAMPLES,
      mineIntervalMin: raw.LLM_MINE_INTERVAL_MIN,
      apiKey: llmEnabled && provider === 'anthropic' ? (raw.ANTHROPIC_API_KEY ?? null) : null,
    },
    llmEnabled,
  };
}

export interface PublicConfigRuntime {
  activeChain?: Chain;
  llm?: Partial<LlmStatusWire>;
}

/** GET /api/config payload: no keys, no URLs, no paths (docs/SECURITY.md §3.9). */
export function publicConfig(
  config: AppConfig,
  runtime: PublicConfigRuntime = {},
): PublicConfigWire {
  return {
    env: config.env,
    chains: [...CHAINS],
    activeChain: runtime.activeChain ?? config.activeChain,
    notionalUsd: config.strategy.notionalUsd,
    minNetBps: config.strategy.minNetBps,
    lrThresholdBps: config.strategy.lrThresholdBps,
    gateMode: config.strategy.gateMode,
    llm: {
      enabled: config.llm.enabled,
      provider: config.llm.enabled ? config.llm.provider : 'off',
      selectedModel: runtime.llm?.selectedModel ?? (config.llm.enabled ? config.llm.model : null),
      allowedModels: runtime.llm?.allowedModels ?? [],
    },
  };
}

/**
 * What the boot log prints: no secret values, only whether a key is present (SECURITY §3.9).
 * `envFiles` are the labels of the `.env` files that were read (`loadEnvFiles`), never their paths
 * or contents; `none` means the configuration came from the process environment alone.
 */
export function bootSummary(
  config: AppConfig,
  envFiles: readonly string[] = [],
): Record<string, string | number | boolean> {
  // No `env` here: the logger adds it to every line, and a second copy is a duplicate JSON key.
  return {
    envFiles: envFiles.length === 0 ? 'none' : envFiles.join(', '),
    port: config.port,
    host: config.host,
    feeds: config.feeds.mode,
    feedsFallback: config.feeds.fallback,
    activeChain: config.activeChain,
    tickIntervalMs: config.tickIntervalMs,
    gateMode: config.strategy.gateMode,
    llmEnabled: config.llm.enabled,
    llmProvider: config.llm.provider,
    llmModel: config.llm.enabled ? config.llm.model : 'n/a',
    anthropicKeyPresent: config.llm.apiKey !== null,
    jupiterKeyPresent: config.feeds.solana.jupiterApiKey !== undefined,
    historyRecording: config.historyDir !== null,
    historyRetentionDays: config.historyRetentionDays,
    patternsPersistence: config.patternsFile !== null,
    staticDashboard: config.webDist !== null,
  };
}
